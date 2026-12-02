import type { MarketResponse } from "@/api/markets/types";
import type { CollateralAssetsResponse } from "@/api/collateral/types";
import type { SpotCollateralStatsUpdate } from "@/ws/adapters/spot-collateral-stats/wire";
import { PhoenixHttpError } from "@/errors";
import type { MarketsResponse, MarketSummary } from "@/types";
import { createMarginCalculator, type MarginCalculator } from "./compute";
import type { MarketParamsBySymbol } from "./compute";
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

const pricesForMarkets = (
  markets: MarketSummary[],
  prices: Record<string, number | string | null>
): Record<string, number | string | null> => {
  const canonicalPrices: Record<string, number | string | null> = {};
  for (const market of markets) {
    const price = getMarketPrice(prices, market.symbol);
    if (price !== undefined) canonicalPrices[market.symbol] = price;
  }
  return canonicalPrices;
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
 * oracle price) are skipped; an *active* asset referencing an unknown market throws — that is a
 * live server contradicting itself, not an old one.
 */
export const spotCollateralParamsFromAssets = (
  spotCollaterals: CollateralAssetsResponse,
  symbolsByAssetId: ReadonlyMap<number, string>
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
    } else if (spot.oraclePrice) {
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
  oracleSlots: Map<number, bigint>
): SpotCollateralParams[] => {
  let changed = false;
  const byAssetIndex = new Map(
    update.assets.map((asset) => [asset.assetIndex, asset])
  );
  const nextSpotCollaterals = collaterals.map((spot) => {
    const stats = byAssetIndex.get(spot.assetIndex);
    if (!stats) {
      return spot;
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
      return spot;
    }
    changed = true;
    return {
      ...spot,
      maxGlobalBalance: stats.maxGlobalBalance,
      currGlobalBalance: stats.currGlobalBalance,
      ...(nextOracle ? { oraclePrice: nextOracle } : {}),
    };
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
  private lastMarkPrices: Record<string, number | string | null> = {};
  private lastIndexPrices: Record<string, number | string | null> = {};
  private lastSpotCollaterals: SpotCollateralParams[] = [];
  private spotCollateralRegistrySlot?: bigint;
  private spotCollateralOracleSlots = new Map<number, bigint>();
  private lastSpotCollateralStats?: SpotCollateralStatsUpdate;
  private listeners = new Set<(snapshot: MarginMarketParamsSnapshot) => void>();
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
   */
  updateMarkPrices(
    markPricesBySymbol: Record<string, number | string | null>
  ): void {
    const markets = this.requireMarkets();
    this.rebuildSnapshot(
      {
        ...this.lastMarkPrices,
        ...pricesForMarkets(markets, markPricesBySymbol),
      },
      this.lastIndexPrices
    );
  }

  /**
   * Merge partial index prices, which value perp-priced spot collateral
   * (native SOL and perp-linked SPL assets). Same key rules as
   * `updateMarkPrices`.
   */
  updateIndexPrices(
    indexPricesBySymbol: Record<string, number | string | null>
  ): void {
    const markets = this.requireMarkets();
    this.rebuildSnapshot(this.lastMarkPrices, {
      ...this.lastIndexPrices,
      ...pricesForMarkets(markets, indexPricesBySymbol),
    });
  }

  /**
   * Replace the spot collateral registry, e.g. from an exchange
   * `spotCollaterals` update. Oracle-priced assets carry their price here.
   *
   * Cached `spotCollateralStats` are replayed only when the incoming response
   * carries an explicit `slot` at or before the cached stats slot; slotless
   * responses keep their config and balances. Standalone quotes with a known
   * update slot are compared separately.
   */
  updateSpotCollaterals(spotCollaterals: CollateralAssetsResponse): void {
    if (
      this.applySpotCollateralRegistry(spotCollaterals, this.requireMarkets())
    ) {
      this.rebuildSnapshot(this.lastMarkPrices, this.lastIndexPrices);
    }
  }

  /**
   * Apply live balances and standalone oracle prices from a
   * `spotCollateralStats` WebSocket batch.
   */
  updateSpotCollateralStats(update: SpotCollateralStatsUpdate): void {
    this.requireMarkets();
    const previous = this.lastSpotCollateralStats;
    if (
      (this.spotCollateralRegistrySlot !== undefined &&
        update.slot < this.spotCollateralRegistrySlot) ||
      (previous &&
        (update.slot < previous.slot ||
          (update.slot === previous.slot &&
            update.slotIndex <= previous.slotIndex)))
    ) {
      return;
    }
    this.lastSpotCollateralStats = update;
    const next = mergeSpotCollateralStats(
      this.lastSpotCollaterals,
      update,
      this.spotCollateralOracleSlots
    );
    if (next === this.lastSpotCollaterals) {
      return;
    }
    this.lastSpotCollaterals = next;
    this.rebuildSnapshot(this.lastMarkPrices, this.lastIndexPrices);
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
    const collaterals = spotCollateralParamsFromAssets(
      response,
      symbolsByAssetId(markets)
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
      const incomingSlot = registryOracleSlots.get(assetIndex);
      if (!oraclePrice || incomingSlot === undefined) {
        continue;
      }
      const currentSlot = this.spotCollateralOracleSlots.get(assetIndex);
      if (currentSlot !== undefined && incomingSlot < currentSlot) {
        const previous = this.lastSpotCollaterals.find(
          (spot) => spot.assetIndex === assetIndex
        )?.oraclePrice;
        if (previous) {
          collateral.oraclePrice = previous;
          oracleSlots.set(assetIndex, currentSlot);
          continue;
        }
      }
      oracleSlots.set(assetIndex, incomingSlot);
    }
    const stats = this.lastSpotCollateralStats;
    // The registry has no slot index. On equal slots, keep the stream values,
    // but never replay cached stats over a slotless update.
    this.lastSpotCollaterals =
      stats && response.slot !== undefined && stats.slot >= response.slot
        ? mergeSpotCollateralStats(collaterals, stats, oracleSlots)
        : collaterals;
    this.spotCollateralOracleSlots = oracleSlots;
    this.spotCollateralRegistrySlot =
      response.slot ?? this.spotCollateralRegistrySlot;
    return true;
  }

  private requireMarkets(): MarketSummary[] {
    if (!this.lastMarkets) {
      throw new Error("Market summaries have not been loaded yet");
    }
    return this.lastMarkets;
  }

  private rebuildSnapshot(
    markPrices: Record<string, number | string | null>,
    indexPrices: Record<string, number | string | null>
  ): void {
    const paramsBySymbol = buildMarketParamsBySymbol(
      this.requireMarkets(),
      markPrices,
      {
        missingPriceBehavior: this.missingPriceBehavior,
        indexPricesBySymbol: indexPrices,
      }
    );
    this.lastMarkPrices = markPrices;
    this.lastIndexPrices = indexPrices;
    this.updateSnapshot(
      paramsBySymbol,
      this.lastSpotCollaterals,
      this.lastSnapshot?.slot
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

    const nextMarkPrices = pricesForMarkets(markets, markPricesBySymbol);
    const nextIndexPrices = pricesForMarkets(markets, indexPricesBySymbol);
    const paramsBySymbol = buildMarketParamsBySymbol(markets, nextMarkPrices, {
      missingPriceBehavior: this.missingPriceBehavior,
      indexPricesBySymbol: nextIndexPrices,
    });
    this.applySpotCollateralRegistry(spotCollaterals, markets);
    this.lastMarkets = markets;
    this.lastMarkPrices = nextMarkPrices;
    this.lastIndexPrices = nextIndexPrices;
    return this.updateSnapshot(
      paramsBySymbol,
      this.lastSpotCollaterals,
      marketsResponse.slot
    );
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
