import type { GlobalConfiguration, PerpAssetMap } from "@/accounts";
import type { ExchangeSnapshotView } from "@/api/exchange/types";
import type { MarketResponse } from "@/api/markets/types";
import type {
  CollateralAssetsResponse,
  SpotOraclePrice,
} from "@/api/collateral/types";
import type { SpotCollateralStatsUpdate } from "@/ws/adapters/spot-collateral-stats/wire";
import { PhoenixHttpError } from "@/errors";
import type { MarketsResponse, MarketSummary } from "@/types";
import { createMarginCalculator, type MarginCalculator } from "./compute";
import type { MarketParamsBySymbol } from "./compute";
import {
  collateralAssetsFromOnChain,
  perpSymbolsByAssetId,
  type PerpSymbolsByAssetId,
} from "./onChainSpotCollateral";
import type { MarketParams, SpotCollateralParams } from "./types";

export type MissingPriceBehavior = "error" | "skip" | "zero";

export interface MarketParamsBuildOptions {
  missingPriceBehavior?: MissingPriceBehavior;
  indexPricesBySymbol?: Record<string, number | string | null>;
}

export interface MarginMarketsClient {
  getMarkets(): Promise<MarketsResponse>;
  getMarket(symbol: string): Promise<MarketResponse>;
}

export interface MarginClientWithMarketsProperty {
  markets: MarginMarketsClient;
  collateral?: MarginCollateralClient | (() => MarginCollateralClient);
}

export interface MarginClientWithMarketsMethod {
  markets(): MarginMarketsClient;
  collateral?: MarginCollateralClient | (() => MarginCollateralClient);
}

export interface MarginCollateralClient {
  getAssets(): Promise<CollateralAssetsResponse>;
}

export type MarginClient =
  MarginClientWithMarketsProperty | MarginClientWithMarketsMethod;

export interface MarketPriceSource<
  ClientType extends MarginClient = MarginClient,
> {
  getMarkPrices(
    symbols: string[],
    client: ClientType
  ): Promise<Record<string, number | string | null>>;
  getIndexPrices?(
    symbols: string[],
    client: ClientType
  ): Promise<Record<string, number | string | null>>;
  getPrices?(
    symbols: string[],
    client: ClientType
  ): Promise<{
    markPricesBySymbol: Record<string, number | string | null>;
    indexPricesBySymbol: Record<string, number | string | null>;
  }>;
}

export interface MarginMarketParamsSnapshot {
  paramsBySymbol: MarketParamsBySymbol;
  spotCollaterals: SpotCollateralParams[];
  updatedAt: number;
  slot?: number;
}

export interface MarginMarketParamsStoreOptions<
  ClientType extends MarginClient = MarginClient,
> {
  client: ClientType;
  ttlMs?: number;
  autoRefreshIntervalMs?: number;
  missingPriceBehavior?: MissingPriceBehavior;
  priceSource?: MarketPriceSource<ClientType>;
  now?: () => number;
}

const DEFAULT_TTL_MS = 30_000;

/**
 * Prices held before the first load, keyed by normalized symbol so a later
 * alias of the same market replaces the earlier one instead of becoming
 * ambiguous.
 */
type PendingPrices = Map<
  string,
  { symbol: string; price: number | string | null }
>;

const holdPrices = (
  pending: PendingPrices,
  prices: Record<string, number | string | null>
): void => {
  for (const [symbol, price] of Object.entries(prices)) {
    pending.set(symbol.trim().toLowerCase(), { symbol, price });
  }
};

const pendingPricesRecord = (
  pending: PendingPrices
): Record<string, number | string | null> =>
  Object.fromEntries(
    [...pending.values()].map(({ symbol, price }) => [symbol, price])
  );

const isStatsBefore = (
  update: Pick<SpotCollateralStatsUpdate, "slot" | "slotIndex">,
  other: Pick<SpotCollateralStatsUpdate, "slot" | "slotIndex">
): boolean =>
  update.slot < other.slot ||
  (update.slot === other.slot && update.slotIndex < other.slotIndex);

const QUOTE_LOTS_PER_USD = 1_000_000n;
const RISK_FACTOR_BPS_MAX = 10_000;

const resolveMarketsClient = (client: MarginClient): MarginMarketsClient => {
  if ("markets" in client) {
    return typeof client.markets === "function"
      ? client.markets()
      : client.markets;
  }

  throw new Error("Margin client does not expose public market endpoints");
};

const resolveCollateralClient = (
  client: MarginClient
): MarginCollateralClient | undefined => {
  const collateral = client.collateral;
  return typeof collateral === "function" ? collateral() : collateral;
};

const expandScientificNotation = (value: string): string => {
  const match = value
    .trim()
    .toLowerCase()
    .match(/^([+-]?)(\d+)(?:\.(\d*))?e([+-]?\d+)$/);

  if (!match) {
    return value;
  }

  const sign = match[1] ?? "";
  const integerPart = match[2] ?? "0";
  const fractionalPart = match[3] ?? "";
  const exponent = Number(match[4]);

  const digits = `${integerPart}${fractionalPart}`;
  const decimalIndex = integerPart.length + exponent;

  if (decimalIndex <= 0) {
    return `${sign}0.${"0".repeat(-decimalIndex)}${digits}`;
  }

  if (decimalIndex >= digits.length) {
    return `${sign}${digits}${"0".repeat(decimalIndex - digits.length)}`;
  }

  return `${sign}${digits.slice(0, decimalIndex)}.${digits.slice(decimalIndex)}`;
};

const parseDecimalRatio = (
  value: number | string
): { numerator: bigint; denominator: bigint } => {
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new Error("mark price is not finite");
    }
    return parseDecimalRatio(value.toString());
  }

  const normalized = expandScientificNotation(value);
  const trimmed = normalized.trim();
  if (!trimmed) {
    throw new Error("mark price is empty");
  }

  let sign = 1n;
  let digits = trimmed;
  if (digits.startsWith("+")) {
    digits = digits.slice(1);
  } else if (digits.startsWith("-")) {
    sign = -1n;
    digits = digits.slice(1);
  }

  const match = digits.match(/^(\d+)(?:\.(\d*))?$/);
  if (!match) {
    throw new Error(`invalid mark price: ${value}`);
  }
  const whole = match[1] ?? "0";
  const fraction = match[2] ?? "";
  const denominator = 10n ** BigInt(fraction.length);
  const numerator = BigInt(`${whole}${fraction}` || "0");
  return { numerator: sign * numerator, denominator };
};

export const priceUsdToTicks = (
  priceUsd: number | string,
  units: { baseLotsDecimals: number; tickSizeInQuoteLotsPerBaseLot: number }
): string => {
  const price = parseDecimalRatio(priceUsd);
  if (price.numerator < 0n) {
    throw new Error("mark price must be non-negative");
  }
  const tickSize = BigInt(units.tickSizeInQuoteLotsPerBaseLot);
  if (tickSize === 0n) {
    throw new Error("tick size denominator is zero");
  }

  const scale = 10n ** BigInt(Math.abs(units.baseLotsDecimals));
  let numerator = price.numerator * QUOTE_LOTS_PER_USD;
  let denominator = price.denominator * tickSize;

  if (units.baseLotsDecimals >= 0) {
    denominator *= scale;
  } else {
    numerator *= scale;
  }

  return ((2n * numerator + denominator) / (2n * denominator)).toString();
};

const riskFactorBpsToMarginBps = (value: number, field: string): string => {
  if (!Number.isFinite(value)) {
    throw new Error(`${field} risk factor is not finite`);
  }
  if (value < 0) {
    throw new Error(`${field} risk factor must be non-negative`);
  }

  const basisPoints = value;
  if (basisPoints > RISK_FACTOR_BPS_MAX) {
    throw new Error(
      `${field} risk factor must be at most ${RISK_FACTOR_BPS_MAX} bps`
    );
  }

  const rounded = Math.round(basisPoints);
  if (Math.abs(rounded - basisPoints) > 1e-9) {
    throw new Error(`${field} risk factor must resolve to whole bps`);
  }

  return rounded.toString();
};

const getMarketPrice = (
  prices: Record<string, number | string | null> | undefined,
  symbol: string
): number | string | null | undefined => {
  if (!prices) return undefined;
  if (Object.hasOwn(prices, symbol)) return prices[symbol];

  const lookup = symbol.trim().toLowerCase();
  const matches = Object.keys(prices).filter(
    (key) => key.trim().toLowerCase() === lookup
  );
  if (matches.length > 1) {
    throw new Error(
      `Ambiguous price aliases for ${symbol}: ${matches.join(", ")}`
    );
  }
  return matches[0] === undefined ? undefined : prices[matches[0]];
};

/** Canonical market symbols by normalized (trimmed, lowercased) symbol. */
type MarketSymbolIndex = ReadonlyMap<string, readonly string[]>;

const normalizePriceKey = (symbol: string): string =>
  symbol.trim().toLowerCase();

const marketSymbolIndex = (
  markets: readonly MarketSummary[]
): MarketSymbolIndex => {
  const index = new Map<string, string[]>();
  for (const market of markets) {
    const symbol = String(market.symbol);
    const key = normalizePriceKey(symbol);
    const symbols = index.get(key);
    if (symbols) {
      symbols.push(symbol);
    } else {
      index.set(key, [symbol]);
    }
  }
  return index;
};

/**
 * `prices` re-keyed by canonical market symbol, in one pass over `prices`.
 * Same rules as `getMarketPrice`: an exact key wins, otherwise a single alias
 * that normalizes to the symbol; several aliases are ambiguous.
 */
const pricesForMarkets = (
  index: MarketSymbolIndex,
  prices: Record<string, number | string | null>
): Record<string, number | string | null> => {
  const canonicalPrices: Record<string, number | string | null> = {};
  const aliases = new Map<string, string[]>();
  for (const key of Object.keys(prices)) {
    const symbols = index.get(normalizePriceKey(key));
    if (!symbols) continue;
    for (const symbol of symbols) {
      if (key === symbol) {
        canonicalPrices[symbol] = prices[key];
        continue;
      }
      const keys = aliases.get(symbol);
      if (keys) {
        keys.push(key);
      } else {
        aliases.set(symbol, [key]);
      }
    }
  }
  for (const [symbol, keys] of aliases) {
    if (Object.hasOwn(canonicalPrices, symbol)) continue;
    if (keys.length > 1) {
      throw new Error(
        `Ambiguous price aliases for ${symbol}: ${keys.join(", ")}`
      );
    }
    canonicalPrices[symbol] = prices[keys[0]];
  }
  return canonicalPrices;
};

/**
 * Prices to hold for an in-flight refresh: `canonicalPrices` (already
 * resolved against `index`) plus raw keys that match no current market, which
 * the refresh may add.
 */
const pricesToHold = (
  index: MarketSymbolIndex,
  prices: Record<string, number | string | null>,
  canonicalPrices: Record<string, number | string | null>
): Record<string, number | string | null> => {
  const held: Record<string, number | string | null> = {};
  for (const [key, price] of Object.entries(prices)) {
    if (!index.has(normalizePriceKey(key))) held[key] = price;
  }
  return Object.assign(held, canonicalPrices);
};

/** Deep equality over the plain JSON-like values `MarketParams` holds. */
const samePlainValue = (left: unknown, right: unknown): boolean => {
  if (left === right) return true;
  if (
    typeof left !== "object" ||
    typeof right !== "object" ||
    left === null ||
    right === null ||
    Array.isArray(left) !== Array.isArray(right)
  ) {
    return false;
  }
  const leftKeys = Object.keys(left);
  if (leftKeys.length !== Object.keys(right).length) return false;
  return leftKeys.every(
    (key) =>
      Object.hasOwn(right, key) &&
      samePlainValue(
        (left as Record<string, unknown>)[key],
        (right as Record<string, unknown>)[key]
      )
  );
};

/**
 * A standalone oracle price whose stale threshold is zero is disabled: the
 * program values the asset at nothing (`SpotAssetPriceComponent::
 * price_and_capacity`), whatever price it stores.
 */
const isDisabledOraclePrice = (
  oraclePrice: Pick<SpotOraclePrice, "staleThresholdSlots"> | null | undefined
): boolean => oraclePrice?.staleThresholdSlots === 0n;

/**
 * Where an explicit stale threshold was read. Stats order by
 * `(slot, slotIndex)`; a registry has no slot index and orders before stats of
 * the same slot. A slotless registry cannot be ordered and always applies.
 */
interface OracleThreshold {
  disabled: boolean;
  slot?: bigint;
  slotIndex: number;
}

/**
 * Record an asset's standalone oracle threshold unless a newer one is already
 * known. Only an explicit threshold counts: zero disables the oracle, a
 * positive value enables it. An absent threshold (the `exchange` stream strips
 * it) leaves the state unchanged.
 */
const recordOracleThreshold = (
  thresholds: Map<number, OracleThreshold>,
  assetIndex: number,
  oraclePrice: Pick<SpotOraclePrice, "staleThresholdSlots"> | null | undefined,
  position: Omit<OracleThreshold, "disabled">
): void => {
  const threshold = oraclePrice?.staleThresholdSlots;
  if (threshold === undefined) return;
  setOracleThreshold(thresholds, assetIndex, {
    disabled: threshold === 0n,
    ...position,
  });
};

const setOracleThreshold = (
  thresholds: Map<number, OracleThreshold>,
  assetIndex: number,
  next: OracleThreshold
): void => {
  const current = thresholds.get(assetIndex);
  if (
    current?.slot !== undefined &&
    next.slot !== undefined &&
    (next.slot < current.slot ||
      (next.slot === current.slot && next.slotIndex < current.slotIndex))
  ) {
    return;
  }
  thresholds.set(assetIndex, next);
};

const REGISTRY_SLOT_INDEX = -1;

const recordRegistryThresholds = (
  thresholds: Map<number, OracleThreshold>,
  response: CollateralAssetsResponse
): void => {
  for (const asset of response.assets) {
    recordOracleThreshold(
      thresholds,
      asset.assetIndex,
      asset.spot?.oraclePrice,
      {
        slot: response.slot,
        slotIndex: REGISTRY_SLOT_INDEX,
      }
    );
  }
};

const recordStatsThresholds = (
  thresholds: Map<number, OracleThreshold>,
  update: SpotCollateralStatsUpdate
): void => {
  for (const asset of update.assets) {
    recordOracleThreshold(thresholds, asset.assetIndex, asset.oraclePrice, {
      slot: update.slot,
      slotIndex: update.slotIndex,
    });
  }
};

const disabledOracleAssets = (
  thresholds: ReadonlyMap<number, OracleThreshold>
): Set<number> =>
  new Set(
    [...thresholds].flatMap(([assetIndex, { disabled }]) =>
      disabled ? [assetIndex] : []
    )
  );

/**
 * `collaterals` without oracle-priced assets whose oracle is disabled. The
 * removed params move to `parked`, so a later explicit positive threshold can
 * restore them without a registry update.
 */
const withoutDisabledOracles = (
  collaterals: SpotCollateralParams[],
  disabledOracles: ReadonlySet<number>,
  parked: Map<number, SpotCollateralParams>
): SpotCollateralParams[] => {
  const kept = collaterals.filter((collateral) => {
    if (
      !collateral.oraclePrice ||
      !disabledOracles.has(collateral.assetIndex)
    ) {
      return true;
    }
    parked.set(collateral.assetIndex, collateral);
    return false;
  });
  return kept.length === collaterals.length ? collaterals : kept;
};

export const buildMarketParamsFromSummary = (
  market: MarketSummary,
  markPriceUsd: number | string | null | undefined,
  opts?: MarketParamsBuildOptions
): MarketParams | null => {
  const missingPriceBehavior = opts?.missingPriceBehavior ?? "error";

  if (markPriceUsd === null || markPriceUsd === undefined) {
    if (missingPriceBehavior === "skip") {
      return null;
    }
    if (missingPriceBehavior === "zero") {
      markPriceUsd = 0;
    } else {
      throw new Error(`Missing mark price for ${String(market.symbol)}`);
    }
  }

  const indexPrice = getMarketPrice(opts?.indexPricesBySymbol, market.symbol);
  return {
    symbol: market.symbol,
    assetId: market.assetId,
    markPriceTicks: priceUsdToTicks(markPriceUsd, market.units),
    ...(indexPrice == null
      ? {}
      : { indexPriceTicks: priceUsdToTicks(indexPrice, market.units) }),
    tickSize: market.units.tickSizeInQuoteLotsPerBaseLot.toString(),
    baseLotDecimals: market.units.baseLotsDecimals,
    leverageTiers: market.leverageTiers.map((tier) => ({
      upperBoundSize: tier.maxSizeBaseLots.toString(),
      maxLeverage: tier.maxLeverage.toString(),
      limitOrderRiskFactorBps: riskFactorBpsToMarginBps(
        tier.limitOrderRiskFactor,
        "leverage_tier.limit_order_risk_factor"
      ),
    })),
    riskFactors: {
      maintenanceMarginFactorBps: riskFactorBpsToMarginBps(
        market.riskFactors.maintenance,
        "maintenance"
      ),
      backstopMarginFactorBps: riskFactorBpsToMarginBps(
        market.riskFactors.backstop,
        "backstop"
      ),
      highRiskMarginFactorBps: riskFactorBpsToMarginBps(
        market.riskFactors.highRisk,
        "high_risk"
      ),
    },
    cancelOrderRiskFactorBps: riskFactorBpsToMarginBps(
      market.riskFactors.cancelOrder,
      "cancel_order"
    ),
    upnlRiskFactor: riskFactorBpsToMarginBps(market.riskFactors.upnl, "upnl"),
    upnlRiskFactorForWithdrawals: riskFactorBpsToMarginBps(
      market.riskFactors.upnlForWithdrawals,
      "upnl_for_withdrawals"
    ),
    isolatedOnly: market.isolatedOnly,
  };
};

export const buildMarketParamsBySymbol = (
  markets: MarketSummary[],
  markPricesBySymbol: Record<string, number | string | null>,
  opts?: MarketParamsBuildOptions
): MarketParamsBySymbol => {
  const paramsBySymbol: MarketParamsBySymbol = {};
  for (const market of markets) {
    const symbol = String(market.symbol);
    const params = buildMarketParamsFromSummary(
      market,
      getMarketPrice(markPricesBySymbol, symbol),
      opts
    );
    if (!params) {
      continue;
    }
    paramsBySymbol[symbol] = params;
  }
  return paramsBySymbol;
};

const getDefaultPrices = async (
  symbols: string[],
  client: MarginClient
): Promise<{
  markPricesBySymbol: Record<string, number | string | null>;
  indexPricesBySymbol: Record<string, number | string | null>;
}> => {
  const marketsClient = resolveMarketsClient(client);
  const entries = await Promise.all(
    symbols.map(async (symbol) => {
      const market = await marketsClient.getMarket(symbol);
      return [
        symbol,
        market.market.markPrice?.price ?? null,
        market.market.spotPrice?.price ?? null,
      ] as const;
    })
  );
  return {
    markPricesBySymbol: Object.fromEntries(
      entries.map(([symbol, markPrice]) => [symbol, markPrice])
    ),
    indexPricesBySymbol: Object.fromEntries(
      entries.map(([symbol, , indexPrice]) => [symbol, indexPrice])
    ),
  };
};

/**
 * The margin engine's view of the `/v1/collateral/assets` registry.
 *
 * This is the **canonical** DTO → `SpotCollateralParams` conversion: the two
 * shapes deliberately differ (wire fields the margin engine never reads, and
 * `perpSymbol`, which is a join through the market map rather than a wire
 * field), and every consumer should go through here so they cannot drift
 * apart silently. Assets that do not currently count toward margin (the quote
 * asset, inactive spot assets, or ones with neither a perp market nor an
 * enabled oracle price) are skipped; an *active* asset referencing an unknown market throws — that is a
 * live server contradicting itself, not an old one.
 */
export const spotCollateralParamsFromAssets = (
  spotCollaterals: CollateralAssetsResponse,
  symbolsByAssetId: ReadonlyMap<number, string>
): SpotCollateralParams[] =>
  convertSpotCollateralAssets(spotCollaterals, symbolsByAssetId, false);

/**
 * `spotCollateralParamsFromAssets`, optionally keeping oracle-priced assets
 * whose oracle is disabled so the store can hold them out of valuation until
 * the oracle is re-enabled.
 */
const convertSpotCollateralAssets = (
  spotCollaterals: CollateralAssetsResponse,
  symbolsByAssetId: ReadonlyMap<number, string>,
  keepDisabledOracles: boolean
): SpotCollateralParams[] =>
  spotCollaterals.assets.flatMap((asset) => {
    const spot = asset.spot;
    if (!spot?.isActive) {
      return [];
    }
    let pricing: Pick<SpotCollateralParams, "perpSymbol" | "oraclePrice">;
    if (spot.perpAssetIndex != null) {
      const perpSymbol = symbolsByAssetId.get(spot.perpAssetIndex);
      if (!perpSymbol) {
        throw new Error(
          `Collateral ${asset.symbol} references unknown perp asset ${spot.perpAssetIndex}`
        );
      }
      pricing = { perpSymbol };
    } else if (
      spot.oraclePrice &&
      (keepDisabledOracles || !isDisabledOraclePrice(spot.oraclePrice))
    ) {
      const { ticks, tickSize, baseLotDecimals } = spot.oraclePrice;
      pricing = { oraclePrice: { ticks, tickSize, baseLotDecimals } };
    } else {
      return [];
    }
    return [
      {
        assetIndex: asset.assetIndex,
        symbol: asset.symbol,
        ...pricing,
        decimals: asset.decimals,
        maxPerTraderBalance: spot.maxPerTraderBalance,
        maxGlobalBalance: spot.maxGlobalBalance,
        currGlobalBalance: spot.currGlobalBalance,
        minMarginDiscountBps: spot.minMarginDiscountBps,
        maxMarginDiscountBps: spot.maxMarginDiscountBps,
      },
    ];
  });

const mergeSpotCollateralStats = (
  collaterals: SpotCollateralParams[],
  update: SpotCollateralStatsUpdate,
  oracleSlots: Map<number, bigint>,
  disabledOracles: ReadonlySet<number>,
  parked: Map<number, SpotCollateralParams>
): SpotCollateralParams[] => {
  let changed = false;
  const byAssetIndex = new Map(
    update.assets.map((asset) => [asset.assetIndex, asset])
  );
  // An oracle re-enabled by an explicit positive threshold brings back the
  // params parked when it was disabled; this batch then prices it.
  const restored: SpotCollateralParams[] = [];
  for (const [assetIndex, spot] of parked) {
    if (byAssetIndex.has(assetIndex) && !disabledOracles.has(assetIndex)) {
      parked.delete(assetIndex);
      oracleSlots.delete(assetIndex);
      restored.push(spot);
      changed = true;
    }
  }
  const candidates =
    restored.length === 0 ? collaterals : [...collaterals, ...restored];
  const nextSpotCollaterals = candidates.flatMap((spot) => {
    const stats = byAssetIndex.get(spot.assetIndex);
    if (!stats) {
      return [spot];
    }
    if (spot.oraclePrice && disabledOracles.has(spot.assetIndex)) {
      // A disabled standalone oracle leaves the asset unvalued until an
      // explicit positive threshold re-enables it.
      changed = true;
      oracleSlots.delete(spot.assetIndex);
      parked.set(spot.assetIndex, spot);
      return [];
    }
    let nextOracle = spot.oraclePrice;
    if (nextOracle && stats.oraclePrice) {
      const { ticks, tickSize, baseLotDecimals, lastUpdateSlot } =
        stats.oraclePrice;
      const currentSlot = oracleSlots.get(spot.assetIndex);
      if (
        lastUpdateSlot === undefined ||
        currentSlot === undefined ||
        lastUpdateSlot >= currentSlot
      ) {
        nextOracle = { ticks, tickSize, baseLotDecimals };
        if (lastUpdateSlot === undefined) {
          oracleSlots.delete(spot.assetIndex);
        } else {
          oracleSlots.set(spot.assetIndex, lastUpdateSlot);
        }
      }
    }
    const oracleChanged =
      nextOracle?.ticks !== spot.oraclePrice?.ticks ||
      nextOracle?.tickSize !== spot.oraclePrice?.tickSize ||
      nextOracle?.baseLotDecimals !== spot.oraclePrice?.baseLotDecimals;
    if (
      spot.maxGlobalBalance === stats.maxGlobalBalance &&
      spot.currGlobalBalance === stats.currGlobalBalance &&
      !oracleChanged
    ) {
      return [spot];
    }
    changed = true;
    return [
      {
        ...spot,
        maxGlobalBalance: stats.maxGlobalBalance,
        currGlobalBalance: stats.currGlobalBalance,
        ...(nextOracle ? { oraclePrice: nextOracle } : {}),
      },
    ];
  });
  return changed ? nextSpotCollaterals : collaterals;
};

const symbolsByAssetId = (
  markets: readonly MarketSummary[]
): Map<number, string> =>
  new Map(markets.map((market) => [market.assetId, String(market.symbol)]));

const defaultPriceSource: MarketPriceSource = {
  async getMarkPrices(symbols, client) {
    return (await getDefaultPrices(symbols, client)).markPricesBySymbol;
  },
  async getIndexPrices(symbols, client) {
    return (await getDefaultPrices(symbols, client)).indexPricesBySymbol;
  },
  async getPrices(symbols, client) {
    return getDefaultPrices(symbols, client);
  },
};

export class MarginMarketParamsStore<
  ClientType extends MarginClient = MarginClient,
> {
  private client: ClientType;
  private ttlMs: number;
  private autoRefreshIntervalMs?: number;
  private priceSource: MarketPriceSource<ClientType>;
  private missingPriceBehavior: MissingPriceBehavior;
  private now: () => number;
  private refreshPromise: Promise<MarginMarketParamsSnapshot> | null = null;
  private lastSnapshot: MarginMarketParamsSnapshot | null = null;
  private lastMarkets: MarketSummary[] | null = null;
  private lastMarketsBySymbol = new Map<string, MarketSummary>();
  private lastMarketSymbolIndex: MarketSymbolIndex = new Map();
  private lastMarkPrices: Record<string, number | string | null> = {};
  private lastIndexPrices: Record<string, number | string | null> = {};
  private lastSpotCollaterals: SpotCollateralParams[] = [];
  private spotCollateralRegistrySlot?: bigint;
  private spotCollateralOracleSlots = new Map<number, bigint>();
  /**
   * The newest explicit stale threshold per oracle-priced asset, whichever
   * update carried it. A zero threshold leaves the asset unvalued, even under
   * a newer registry update that omits the threshold.
   */
  private oracleThresholds = new Map<number, OracleThreshold>();
  /** Params of oracle-priced assets held out while their oracle is disabled. */
  private disabledSpotCollaterals = new Map<number, SpotCollateralParams>();
  private lastSpotCollateralRegistry?: CollateralAssetsResponse;
  private lastSpotCollateralStats?: SpotCollateralStatsUpdate;
  private listeners = new Set<(snapshot: MarginMarketParamsSnapshot) => void>();
  // Stream updates received before the first load, coalesced per kind so
  // frequent price ticks cannot crowd out a registry or stats update. Prices
  // are also held while a later `refresh()` is in flight.
  private pendingMarkPrices: PendingPrices = new Map();
  private pendingIndexPrices: PendingPrices = new Map();
  private pendingSpotCollaterals?: CollateralAssetsResponse;
  private pendingSpotCollateralStats?: SpotCollateralStatsUpdate;
  /**
   * Explicit thresholds from every registry and stats update held before the
   * first load, not only the newest of each kind: a held stats batch can be
   * older than a held registry, or replaced by one without the asset.
   */
  private pendingOracleThresholds = new Map<number, OracleThreshold>();
  /**
   * The latest `updateMarkets` list received before the first load or while
   * a `refresh()` is in flight; the refresh applies it over its older HTTP
   * markets.
   */
  private pendingMarkets?: MarketSummary[];
  private refreshInFlight = false;
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(opts: MarginMarketParamsStoreOptions<ClientType>) {
    this.client = opts.client;
    this.ttlMs = opts.ttlMs ?? DEFAULT_TTL_MS;
    this.autoRefreshIntervalMs = opts.autoRefreshIntervalMs;
    this.priceSource = opts.priceSource ?? defaultPriceSource;
    this.missingPriceBehavior = opts.missingPriceBehavior ?? "error";
    this.now = opts.now ?? Date.now;

    if (this.autoRefreshIntervalMs !== undefined) {
      this.startAutoRefresh();
    }
  }

  subscribe(
    listener: (snapshot: MarginMarketParamsSnapshot) => void
  ): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  async getMarketParamsBySymbol(): Promise<MarketParamsBySymbol> {
    const snapshot = await this.getSnapshot();
    return snapshot.paramsBySymbol;
  }

  /**
   * A calculator over the current snapshot. The calculator is immutable: later
   * refreshes and `update*` calls do not change it, so reacquire one after
   * each update (e.g. from a `subscribe` listener).
   */
  async getCalculator(): Promise<MarginCalculator> {
    const snapshot = await this.getSnapshot();
    return createMarginCalculator(
      Object.values(snapshot.paramsBySymbol),
      snapshot.spotCollaterals
    );
  }

  /**
   * The newest spot collateral registry applied, including assets that do not
   * count toward margin, or `undefined` before one loads. Balances and oracle
   * prices may be older than `spotCollaterals`, which stream updates keep
   * current.
   */
  spotCollateralRegistry(): CollateralAssetsResponse | undefined {
    return this.lastSpotCollateralRegistry;
  }

  /** Oracle-priced assets left out of `spotCollaterals` because their oracle
   * is disabled. */
  disabledOracleAssetIndices(): ReadonlySet<number> {
    return new Set(this.disabledSpotCollaterals.keys());
  }

  async getSnapshot(): Promise<MarginMarketParamsSnapshot> {
    if (this.lastSnapshot && !this.isExpired()) {
      return this.lastSnapshot;
    }
    return this.refresh();
  }

  async refresh(): Promise<MarginMarketParamsSnapshot> {
    if (this.refreshPromise) {
      return this.refreshPromise;
    }

    this.refreshPromise = this.refreshInternal().finally(() => {
      this.refreshPromise = null;
    });

    return this.refreshPromise;
  }

  /**
   * Merge partial prices under canonical market symbols. Exact keys take
   * precedence; ambiguous aliases are rejected. Explicit null follows
   * missingPriceBehavior.
   *
   * This and the other `update*` methods may be called before the first
   * `refresh()` resolves. Updates received earlier are held, keeping the
   * latest price per symbol and the newest registry and stats, and applied on
   * top of the first load before it notifies subscribers.
   */
  updateMarkPrices(
    markPricesBySymbol: Record<string, number | string | null>
  ): void {
    this.updatePrices(markPricesBySymbol, {});
  }

  /**
   * Merge partial index prices, which value perp-priced spot collateral
   * (native SOL and perp-linked SPL assets). Same key rules as
   * `updateMarkPrices`.
   */
  updateIndexPrices(
    indexPricesBySymbol: Record<string, number | string | null>
  ): void {
    this.updatePrices({}, indexPricesBySymbol);
  }

  /**
   * Merge mark and index prices in one update, so subscribers never see one
   * applied without the other. Same key rules as `updateMarkPrices`.
   */
  updatePrices(
    markPricesBySymbol: Record<string, number | string | null>,
    indexPricesBySymbol: Record<string, number | string | null>
  ): void {
    if (!this.lastMarkets) {
      holdPrices(this.pendingMarkPrices, markPricesBySymbol);
      holdPrices(this.pendingIndexPrices, indexPricesBySymbol);
      return;
    }
    const markUpdates = pricesForMarkets(
      this.lastMarketSymbolIndex,
      markPricesBySymbol
    );
    const indexUpdates = pricesForMarkets(
      this.lastMarketSymbolIndex,
      indexPricesBySymbol
    );
    const touched = new Set<string>();
    for (const [symbol, price] of Object.entries(markUpdates)) {
      if (this.lastMarkPrices[symbol] !== price) touched.add(symbol);
    }
    for (const [symbol, price] of Object.entries(indexUpdates)) {
      if (this.lastIndexPrices[symbol] !== price) touched.add(symbol);
    }
    if (touched.size === 0) {
      this.holdDuringRefresh(
        markPricesBySymbol,
        indexPricesBySymbol,
        markUpdates,
        indexUpdates
      );
      return;
    }
    const markPrices = { ...this.lastMarkPrices, ...markUpdates };
    const indexPrices = { ...this.lastIndexPrices, ...indexUpdates };
    const current = this.lastSnapshot?.paramsBySymbol ?? {};
    let paramsBySymbol: MarketParamsBySymbol | null = null;
    for (const symbol of touched) {
      const market = this.lastMarketsBySymbol.get(symbol);
      // A market added without a price joins once its mark price arrives.
      if (!market || !Object.hasOwn(markPrices, symbol)) continue;
      const next = buildMarketParamsFromSummary(market, markPrices[symbol], {
        missingPriceBehavior: this.missingPriceBehavior,
        indexPricesBySymbol: Object.hasOwn(indexPrices, symbol)
          ? { [symbol]: indexPrices[symbol] }
          : undefined,
      });
      const previous = current[symbol];
      if (
        next && previous
          ? next.markPriceTicks === previous.markPriceTicks &&
            next.indexPriceTicks === previous.indexPriceTicks
          : !next && !previous
      ) {
        continue;
      }
      paramsBySymbol ??= { ...current };
      if (next) {
        paramsBySymbol[symbol] = next;
      } else {
        delete paramsBySymbol[symbol];
      }
    }
    this.holdDuringRefresh(
      markPricesBySymbol,
      indexPricesBySymbol,
      markUpdates,
      indexUpdates
    );
    this.lastMarkPrices = markPrices;
    this.lastIndexPrices = indexPrices;
    if (paramsBySymbol) {
      this.updateSnapshot(
        paramsBySymbol,
        this.lastSpotCollaterals,
        this.lastSnapshot?.slot
      );
    }
  }

  private holdDuringRefresh(
    markPricesBySymbol: Record<string, number | string | null>,
    indexPricesBySymbol: Record<string, number | string | null>,
    markUpdates: Record<string, number | string | null>,
    indexUpdates: Record<string, number | string | null>
  ): void {
    if (!this.refreshInFlight) return;
    // The in-flight refresh replaces prices with its older HTTP response;
    // it replays these on top, including for markets it adds. Only an
    // update that passed validation is held, under canonical symbols so a
    // held alias cannot override them.
    holdPrices(
      this.pendingMarkPrices,
      pricesToHold(this.lastMarketSymbolIndex, markPricesBySymbol, markUpdates)
    );
    holdPrices(
      this.pendingIndexPrices,
      pricesToHold(
        this.lastMarketSymbolIndex,
        indexPricesBySymbol,
        indexUpdates
      )
    );
  }

  /**
   * Replace the market list, e.g. from `exchange` stream market additions,
   * removals, and risk or leverage-tier updates. Markets whose margin params
   * are unchanged keep their `paramsBySymbol` entry; subscribers are notified
   * only when an entry changed. A market without a price yet is left out
   * until one arrives.
   */
  updateMarkets(markets: readonly MarketSummary[]): void {
    if (!this.lastMarkets) {
      this.pendingMarkets = [...markets];
      return;
    }
    const nextMarkets = [...markets];
    const paramsBySymbol = this.paramsForMarkets(nextMarkets);
    const current = this.lastSnapshot?.paramsBySymbol ?? {};
    this.setMarkets(nextMarkets);
    if (this.refreshInFlight) {
      this.pendingMarkets = nextMarkets;
    }
    let changed =
      Object.keys(current).length !== Object.keys(paramsBySymbol).length;
    for (const [symbol, params] of Object.entries(paramsBySymbol)) {
      const previous = current[symbol];
      if (previous && samePlainValue(previous, params)) {
        paramsBySymbol[symbol] = previous;
      } else {
        changed = true;
      }
    }
    if (changed) {
      this.updateSnapshot(
        paramsBySymbol,
        this.lastSpotCollaterals,
        this.lastSnapshot?.slot
      );
    }
  }

  /**
   * Replace the spot collateral registry, e.g. from an exchange
   * `spotCollaterals` update. Oracle-priced assets carry their price here.
   *
   * Cached `spotCollateralStats` are replayed only when the incoming response
   * carries an explicit `slot` at or before the cached stats slot; slotless
   * responses keep their config and balances. Standalone quotes with a known
   * update slot are compared separately; an undated quote never replaces a
   * slotted one. A standalone quote whose `staleThresholdSlots` is zero is
   * disabled and leaves its asset unvalued until an update carries a positive
   * threshold; an update that omits the threshold does not re-enable it.
   */
  updateSpotCollaterals(spotCollaterals: CollateralAssetsResponse): void {
    if (!this.lastMarkets) {
      recordRegistryThresholds(this.pendingOracleThresholds, spotCollaterals);
      const pending = this.pendingSpotCollaterals;
      if (
        pending?.slot === undefined ||
        spotCollaterals.slot === undefined ||
        spotCollaterals.slot >= pending.slot
      ) {
        this.pendingSpotCollaterals = spotCollaterals;
      }
      return;
    }
    if (
      this.applySpotCollateralRegistry(spotCollaterals, this.lastMarkets) &&
      this.lastSnapshot
    ) {
      this.updateSnapshot(
        this.lastSnapshot.paramsBySymbol,
        this.lastSpotCollaterals,
        this.lastSnapshot.slot
      );
    }
  }

  /**
   * Apply live balances and standalone oracle prices from a
   * `spotCollateralStats` WebSocket batch.
   */
  updateSpotCollateralStats(update: SpotCollateralStatsUpdate): void {
    if (!this.lastMarkets) {
      recordStatsThresholds(this.pendingOracleThresholds, update);
      const pending = this.pendingSpotCollateralStats;
      if (!pending || !isStatsBefore(update, pending)) {
        this.pendingSpotCollateralStats = update;
      }
      return;
    }
    if (this.applySpotCollateralStats(update) && this.lastSnapshot) {
      this.updateSnapshot(
        this.lastSnapshot.paramsBySymbol,
        this.lastSpotCollaterals,
        this.lastSnapshot.slot
      );
    }
  }

  startAutoRefresh(): void {
    if (this.timer || this.autoRefreshIntervalMs === undefined) {
      return;
    }
    this.timer = setInterval(() => {
      void this.refresh().catch(() => undefined);
    }, this.autoRefreshIntervalMs);
  }

  stopAutoRefresh(): void {
    if (!this.timer) {
      return;
    }
    clearInterval(this.timer);
    this.timer = null;
  }

  /** Returns true when the spot collateral params changed. */
  private applySpotCollateralStats(update: SpotCollateralStatsUpdate): boolean {
    const previous = this.lastSpotCollateralStats;
    // A redelivered batch already recorded its thresholds and balances.
    if (
      previous &&
      update.slot === previous.slot &&
      update.slotIndex === previous.slotIndex
    ) {
      return false;
    }
    recordStatsThresholds(this.oracleThresholds, update);
    const disabledOracles = disabledOracleAssets(this.oracleThresholds);
    if (
      (this.spotCollateralRegistrySlot !== undefined &&
        update.slot < this.spotCollateralRegistrySlot) ||
      (previous && isStatsBefore(update, previous))
    ) {
      // Balances and prices are stale, but a disabling threshold newer than
      // any other explicit one still applies.
      const next = withoutDisabledOracles(
        this.lastSpotCollaterals,
        disabledOracles,
        this.disabledSpotCollaterals
      );
      if (next === this.lastSpotCollaterals) {
        return false;
      }
      for (const collateral of this.lastSpotCollaterals) {
        if (!next.includes(collateral)) {
          this.spotCollateralOracleSlots.delete(collateral.assetIndex);
        }
      }
      this.lastSpotCollaterals = next;
      return true;
    }
    this.lastSpotCollateralStats = update;
    const next = mergeSpotCollateralStats(
      this.lastSpotCollaterals,
      update,
      this.spotCollateralOracleSlots,
      disabledOracles,
      this.disabledSpotCollaterals
    );
    if (next === this.lastSpotCollaterals) {
      return false;
    }
    this.lastSpotCollaterals = next;
    return true;
  }

  private applySpotCollateralRegistry(
    response: CollateralAssetsResponse,
    markets: MarketSummary[]
  ): boolean {
    if (
      response.slot !== undefined &&
      this.spotCollateralRegistrySlot !== undefined &&
      response.slot < this.spotCollateralRegistrySlot
    ) {
      return false;
    }
    const thresholds = new Map(this.oracleThresholds);
    recordRegistryThresholds(thresholds, response);
    const disabledOracles = disabledOracleAssets(thresholds);
    const parked = new Map<number, SpotCollateralParams>();
    const collaterals = withoutDisabledOracles(
      convertSpotCollateralAssets(response, symbolsByAssetId(markets), true),
      disabledOracles,
      parked
    );
    const registryOracleSlots = new Map(
      response.assets.map((asset) => [
        asset.assetIndex,
        asset.spot?.oraclePrice?.lastUpdateSlot,
      ])
    );
    const oracleSlots = new Map<number, bigint>();
    for (const collateral of collaterals) {
      const { assetIndex, oraclePrice } = collateral;
      if (!oraclePrice) {
        continue;
      }
      // An undated oracle quote (e.g. from the `exchange` stream, which strips
      // `lastUpdateSlot`) cannot be ordered against a slotted quote, so keep
      // the existing slotted quote.
      const incomingSlot = registryOracleSlots.get(assetIndex);
      const currentSlot = this.spotCollateralOracleSlots.get(assetIndex);
      if (
        currentSlot !== undefined &&
        (incomingSlot === undefined || incomingSlot < currentSlot)
      ) {
        const previous = this.lastSpotCollaterals.find(
          (spot) => spot.assetIndex === assetIndex
        )?.oraclePrice;
        if (previous) {
          collateral.oraclePrice = previous;
          oracleSlots.set(assetIndex, currentSlot);
          continue;
        }
      }
      if (incomingSlot !== undefined) {
        oracleSlots.set(assetIndex, incomingSlot);
      }
    }
    const stats = this.lastSpotCollateralStats;
    // The registry has no slot index. On equal slots, keep the stream values.
    // A slotless registry cannot be ordered against the last stats batch, so
    // the batch's live balances are kept.
    this.lastSpotCollaterals =
      stats && (response.slot === undefined || stats.slot >= response.slot)
        ? mergeSpotCollateralStats(
            collaterals,
            stats,
            oracleSlots,
            disabledOracles,
            parked
          )
        : collaterals;
    this.spotCollateralOracleSlots = oracleSlots;
    this.oracleThresholds = thresholds;
    this.disabledSpotCollaterals = parked;
    this.lastSpotCollateralRegistry = response;
    this.spotCollateralRegistrySlot =
      response.slot ?? this.spotCollateralRegistrySlot;
    return true;
  }

  private setMarkets(markets: MarketSummary[]): void {
    this.lastMarkets = markets;
    this.lastMarketsBySymbol = new Map(
      markets.map((market) => [String(market.symbol), market])
    );
    this.lastMarketSymbolIndex = marketSymbolIndex(markets);
  }

  /**
   * Params for `markets` at the last prices. Markets with no price at all are
   * left out rather than failing the update.
   */
  private paramsForMarkets(markets: MarketSummary[]): MarketParamsBySymbol {
    const index = marketSymbolIndex(markets);
    const markPrices = pricesForMarkets(index, this.lastMarkPrices);
    const indexPrices = pricesForMarkets(index, this.lastIndexPrices);
    return buildMarketParamsBySymbol(
      markets.filter((market) => Object.hasOwn(markPrices, market.symbol)),
      markPrices,
      {
        missingPriceBehavior: this.missingPriceBehavior,
        indexPricesBySymbol: indexPrices,
      }
    );
  }

  private isExpired(): boolean {
    if (!this.lastSnapshot) {
      return true;
    }
    if (!Number.isFinite(this.ttlMs)) {
      return false;
    }
    return this.now() - this.lastSnapshot.updatedAt > this.ttlMs;
  }

  private async refreshInternal(): Promise<MarginMarketParamsSnapshot> {
    this.refreshInFlight = true;
    try {
      return await this.loadSnapshot();
    } finally {
      this.refreshInFlight = false;
      // After the first load, live `updateMarkets` and `updatePrices` calls
      // already applied; the copies kept for a failed refresh are no longer
      // needed.
      if (this.lastMarkets) {
        this.pendingMarkets = undefined;
        this.pendingMarkPrices = new Map();
        this.pendingIndexPrices = new Map();
      }
    }
  }

  private async loadSnapshot(): Promise<MarginMarketParamsSnapshot> {
    const marketsClient = resolveMarketsClient(this.client);
    const marketsResponse = await marketsClient.getMarkets();
    const markets = marketsResponse.markets;
    const symbols = markets.map((market) => String(market.symbol));
    const collateralClient = resolveCollateralClient(this.client);
    const prices = this.priceSource.getPrices
      ? this.priceSource.getPrices(symbols, this.client)
      : Promise.all([
          this.priceSource.getMarkPrices(symbols, this.client),
          this.priceSource.getIndexPrices?.(symbols, this.client) ??
            Promise.resolve({}),
        ]).then(([markPricesBySymbol, indexPricesBySymbol]) => ({
          markPricesBySymbol,
          indexPricesBySymbol,
        }));
    const [{ markPricesBySymbol, indexPricesBySymbol }, spotCollaterals] =
      await Promise.all([
        prices,
        // Servers that predate /v1/collateral/assets (404) have no spot
        // collateral to value. Any other failure fails the refresh, keeping
        // the previous snapshot, rather than silently valuing spot at zero.
        collateralClient
          ?.getAssets()
          .catch((error: unknown): CollateralAssetsResponse => {
            if (error instanceof PhoenixHttpError && error.status === 404) {
              return { assets: [] };
            }
            throw error;
          }) ?? Promise.resolve<CollateralAssetsResponse>({ assets: [] }),
      ]);

    // Stream updates that arrived while the load was in flight are newer
    // than the HTTP response, so they apply on top of it before the one
    // notification. An invalid held update would have thrown to its caller;
    // the rest still apply and `refresh()` surfaces the first failure.
    let pendingError: Error | undefined;
    const holdError = (error: unknown): void => {
      pendingError ??=
        error instanceof Error ? error : new Error(String(error));
    };
    const pendingMarkets = this.pendingMarkets;
    const pendingMarkPrices = pendingPricesRecord(this.pendingMarkPrices);
    const pendingIndexPrices = pendingPricesRecord(this.pendingIndexPrices);
    const pendingSpotCollaterals = this.pendingSpotCollaterals;
    const pendingSpotCollateralStats = this.pendingSpotCollateralStats;
    const pendingOracleThresholds = this.pendingOracleThresholds;

    // Held markets (e.g. a live leverage-tier change) replace the HTTP list
    // first, so held prices and registries resolve against them. Markets
    // without a price are left out, as `updateMarkets` does.
    const paramsAt = (
      activeMarkets: MarketSummary[],
      index: MarketSymbolIndex,
      markPrices: Record<string, number | string | null>,
      indexPrices: Record<string, number | string | null>
    ) => {
      const nextMarkPrices = pricesForMarkets(index, markPrices);
      const nextIndexPrices = pricesForMarkets(index, indexPrices);
      const paramsBySymbol = buildMarketParamsBySymbol(
        activeMarkets === pendingMarkets
          ? activeMarkets.filter((market) =>
              Object.hasOwn(nextMarkPrices, market.symbol)
            )
          : activeMarkets,
        nextMarkPrices,
        {
          missingPriceBehavior: this.missingPriceBehavior,
          indexPricesBySymbol: nextIndexPrices,
        }
      );
      return { paramsBySymbol, nextMarkPrices, nextIndexPrices };
    };
    let activeMarkets = markets;
    let index = marketSymbolIndex(markets);
    let loaded: ReturnType<typeof paramsAt> | undefined;
    if (pendingMarkets) {
      try {
        const pendingIndex = marketSymbolIndex(pendingMarkets);
        loaded = paramsAt(
          pendingMarkets,
          pendingIndex,
          markPricesBySymbol,
          indexPricesBySymbol
        );
        activeMarkets = pendingMarkets;
        index = pendingIndex;
      } catch (error) {
        holdError(error);
      }
    }
    loaded ??= paramsAt(
      markets,
      index,
      markPricesBySymbol,
      indexPricesBySymbol
    );
    let { paramsBySymbol, nextMarkPrices, nextIndexPrices } = loaded;
    this.applySpotCollateralRegistry(spotCollaterals, activeMarkets);
    // The HTTP response is valid; held updates are consumed from here on.
    this.pendingMarkets = undefined;
    this.pendingMarkPrices = new Map();
    this.pendingIndexPrices = new Map();
    this.pendingSpotCollaterals = undefined;
    this.pendingSpotCollateralStats = undefined;
    this.pendingOracleThresholds = new Map();
    // Held thresholds are newer than the HTTP registry; record them before
    // the held registry and stats replay, which skip updates older than the
    // registry slot.
    for (const [assetIndex, threshold] of pendingOracleThresholds) {
      setOracleThreshold(this.oracleThresholds, assetIndex, threshold);
    }
    this.lastSpotCollaterals = withoutDisabledOracles(
      this.lastSpotCollaterals,
      disabledOracleAssets(this.oracleThresholds),
      this.disabledSpotCollaterals
    );

    if (
      Object.keys(pendingMarkPrices).length > 0 ||
      Object.keys(pendingIndexPrices).length > 0
    ) {
      try {
        ({ paramsBySymbol, nextMarkPrices, nextIndexPrices } = paramsAt(
          activeMarkets,
          index,
          {
            ...nextMarkPrices,
            ...pricesForMarkets(index, pendingMarkPrices),
          },
          {
            ...nextIndexPrices,
            ...pricesForMarkets(index, pendingIndexPrices),
          }
        ));
      } catch (error) {
        holdError(error);
      }
    }
    if (pendingSpotCollaterals) {
      try {
        this.applySpotCollateralRegistry(pendingSpotCollaterals, activeMarkets);
      } catch (error) {
        holdError(error);
      }
    }
    if (pendingSpotCollateralStats) {
      this.applySpotCollateralStats(pendingSpotCollateralStats);
    }

    this.setMarkets(activeMarkets);
    this.lastMarkPrices = nextMarkPrices;
    this.lastIndexPrices = nextIndexPrices;
    const snapshot = this.updateSnapshot(
      paramsBySymbol,
      this.lastSpotCollaterals,
      marketsResponse.slot
    );
    if (pendingError) {
      throw pendingError;
    }
    return snapshot;
  }

  private updateSnapshot(
    paramsBySymbol: MarketParamsBySymbol,
    spotCollaterals: SpotCollateralParams[],
    slot: number | undefined
  ): MarginMarketParamsSnapshot {
    const snapshot = {
      paramsBySymbol,
      spotCollaterals,
      updatedAt: this.now(),
      slot,
    };
    this.lastSnapshot = snapshot;
    for (const listener of this.listeners) {
      listener(snapshot);
    }
    return snapshot;
  }
}

/**
 * Spot collateral margin params from an exchange snapshot — the `exchange`
 * WebSocket snapshot or `PhoenixExchangeMetadata.snapshot()`, whether backed
 * by the API or by RPC. Perp-linked assets resolve their pricing market
 * through the snapshot's markets.
 */
export const spotCollateralParamsFromExchangeSnapshot = (
  snapshot: Pick<ExchangeSnapshotView, "markets" | "spotCollaterals">
): SpotCollateralParams[] =>
  spotCollateralParamsFromAssets(
    { assets: [...(snapshot.spotCollaterals ?? [])] },
    new Map(snapshot.markets.map((market) => [market.assetId, market.symbol]))
  );

export interface SpotCollateralParamsFromOnChainInput {
  globalConfig: GlobalConfiguration;
  perpAssetMap: PerpAssetMap;
  /**
   * Perp market symbol by asset id, used to price perp-linked assets. Defaults
   * to the market symbols registered in `perpAssetMap`. Pass the symbols your
   * price source keys on (for example `marketStatsV2` symbols) when they
   * differ.
   */
  marketsByAssetId?: PerpSymbolsByAssetId;
}

/**
 * Spot collateral margin params decoded straight from the
 * `GlobalConfiguration` and `PerpAssetMap` accounts, for integrators that read
 * exchange configuration over RPC instead of the `exchange` stream.
 *
 * `currGlobalBalance` is as of the account read; apply `spotCollateralStats`
 * updates (or re-read the accounts) to keep exchange-wide deposit headroom
 * current. The margin discount depends only on the trader's own balance
 * against `maxGlobalBalance`.
 */
export const spotCollateralParamsFromOnChain = ({
  globalConfig,
  perpAssetMap,
  marketsByAssetId,
}: SpotCollateralParamsFromOnChainInput): SpotCollateralParams[] => {
  const symbols = perpSymbolsByAssetId(perpAssetMap, marketsByAssetId);
  return spotCollateralParamsFromAssets(
    {
      assets: collateralAssetsFromOnChain(globalConfig, perpAssetMap, symbols),
    },
    symbols
  );
};
