import { address, type Address } from "@solana/kit";
import {
  decodeGlobalConfiguration,
  decodePerpAssetMap,
  type PerpAssetMap,
  type SpotCollateralAsset,
} from "@/accounts";
import {
  CollateralAssetsResponseSchema,
  type CollateralAssetMetadata,
  type CollateralAssetsResponse,
} from "@/api/collateral/types";
import { DEFAULT_PHOENIX_API_URL } from "@/apiUrl";
import { decodeBase64ToBytes } from "@/base64";
import { NATIVE_SOL_ASSET_INDEX } from "@/margin";
import { getPhoenixGlobalConfigurationAddress } from "@/pdas";
import { QUOTE_LOTS_PER_USD, pow10, ticksToUsdWithMarketParams } from "@/units";
import { computeIndexPrice } from "./configurationOps";
import { CollateralError } from "./errors";
import { CollateralConfig } from "./types";

/** Selects and prices the mainnet spot collateral assets to clone. */
export interface CloneCollateralFilterOptions {
  /**
   * Symbols to clone, matched case-insensitively. A listed symbol that is not
   * an active SPL spot collateral asset is an error. Omit to clone every
   * active SPL asset.
   */
  readonly symbols?: readonly string[];
  /** Initial local USD prices by symbol (case-insensitive), replacing the source price. */
  readonly priceOverridesUsd?: Readonly<Record<string, number>>;
}

/** Options for `collateralConfigsFromPerpAssetMap`. */
export interface PerpAssetMapCloneOptions extends CloneCollateralFilterOptions {
  /**
   * Slot the `PerpAssetMap` was read at. Perp-priced assets take the median
   * of the oracle samples that are fresh at this slot when they meet the
   * market's quorum. Defaults to `0`, which treats every sample as fresh.
   */
  readonly slot?: bigint | number;
}

export type FetchLike = (
  input: string,
  init?: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
  }
) => Promise<{
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
}>;

interface CloneSourceCommonOptions extends CloneCollateralFilterOptions {
  /** Fetch implementation; defaults to the global `fetch`. */
  readonly fetch?: FetchLike;
}

/** Read the `PerpAssetMap` account from a Solana RPC node. */
export interface CloneFromRpcOptions extends CloneSourceCommonOptions {
  readonly rpcUrl: string;
  /** Defaults to the map named by the Phoenix global configuration account. */
  readonly perpAssetMapAddress?: string;
}

/** Read `/v1/collateral/assets` from the Phoenix API. */
export interface CloneFromApiOptions extends CloneSourceCommonOptions {
  /** Phoenix API base URL; defaults to `https://perp-api.phoenix.trade`. */
  readonly apiUrl?: string;
}

export type CloneMainnetSpotCollateralsOptions =
  CloneFromRpcOptions | CloneFromApiOptions;

const RESERVED_LOCAL_SYMBOLS = new Set(["SOL", "USDC"]);

interface CloneCandidate {
  readonly symbol: string;
  readonly decimals: number;
  /** `null` when the source has no usable price. */
  readonly priceUsd: number | null;
  readonly options: CollateralConfig["options"];
}

const lowerKeyed = <V>(
  record: Readonly<Record<string, V>> | undefined
): Map<string, V> =>
  new Map(
    Object.entries(record ?? {}).map(([key, value]) => [
      key.toLowerCase(),
      value,
    ])
  );

/** USD per whole token for a price quoted per synthetic base lot. */
const spotOraclePriceUsd = (
  ticks: bigint,
  tickSize: bigint,
  baseLotDecimals: number
): number | null => {
  if (ticks === 0n || tickSize === 0n) {
    return null;
  }
  const quoteLotsPerBaseLot = ticks * tickSize;
  return baseLotDecimals >= 0
    ? Number(quoteLotsPerBaseLot * pow10(baseLotDecimals)) /
        Number(QUOTE_LOTS_PER_USD)
    : Number(quoteLotsPerBaseLot) /
        (Number(pow10(-baseLotDecimals)) * Number(QUOTE_LOTS_PER_USD));
};

const selectConfigs = (
  candidates: readonly CloneCandidate[],
  options: CloneCollateralFilterOptions
): CollateralConfig[] => {
  const overrides = lowerKeyed(options.priceOverridesUsd);
  let selected = candidates;
  if (options.symbols) {
    const wanted = new Set(options.symbols.map((s) => s.toLowerCase()));
    selected = candidates.filter((c) => wanted.has(c.symbol.toLowerCase()));
    const found = new Set(selected.map((c) => c.symbol.toLowerCase()));
    const missing = options.symbols.filter((s) => !found.has(s.toLowerCase()));
    if (missing.length > 0) {
      throw new CollateralError(
        "missing_asset",
        `no active SPL spot collateral named ${missing.join(", ")}`
      );
    }
  }
  return selected.map((candidate) => {
    const priceUsd =
      overrides.get(candidate.symbol.toLowerCase()) ?? candidate.priceUsd;
    if (priceUsd === null) {
      throw new CollateralError(
        "invalid",
        `collateral ${candidate.symbol} has no source price; pass priceOverridesUsd`
      );
    }
    return new CollateralConfig(
      candidate.symbol,
      candidate.decimals,
      priceUsd,
      candidate.options
    );
  });
};

const isClonable = (symbol: string, assetIndex: number): boolean =>
  assetIndex !== NATIVE_SOL_ASSET_INDEX &&
  !RESERVED_LOCAL_SYMBOLS.has(symbol.toUpperCase());

/**
 * Convert the active SPL spot collateral assets in a decoded `PerpAssetMap`
 * into local `CollateralConfig`s with the same symbol, decimals, risk
 * parameters, and stale threshold. Prices come from the asset's own oracle or,
 * for perp-priced assets, the linked market's index price.
 */
export const collateralConfigsFromPerpAssetMap = (
  perpAssetMap: PerpAssetMap,
  options: PerpAssetMapCloneOptions = {}
): CollateralConfig[] => {
  const slot = BigInt(options.slot ?? 0n);
  const markets = new Map(
    perpAssetMap.metadata.entries.map(({ key, value }) => [
      value.staticMarketParams.assetId,
      { symbol: String(key), meta: value },
    ])
  );
  const candidates = perpAssetMap.spotCollaterals
    .filter(
      (asset: SpotCollateralAsset) =>
        asset.metadata.isActive &&
        isClonable(String(asset.symbol), asset.assetIndex)
    )
    .map((asset): CloneCandidate => {
      const symbol = String(asset.symbol);
      const meta = asset.metadata;
      let priceUsd: number | null = null;
      let perpMarketSymbol: string | undefined;
      if (meta.hasPerpAsset) {
        const market = markets.get(meta.perpAssetIndex);
        if (!market) {
          throw new CollateralError(
            "account",
            `collateral ${symbol} references unknown perp asset ${meta.perpAssetIndex}`
          );
        }
        perpMarketSymbol = market.symbol;
        const params = market.meta.staticMarketParams;
        const index = computeIndexPrice(market.meta, slot).ticks;
        const ticks =
          index !== 0n ? index : market.meta.oraclePrice.markPrice.price.ticks;
        priceUsd =
          ticks === 0n || params.tickSize === 0n
            ? null
            : ticksToUsdWithMarketParams(ticks, {
                tickSize: params.tickSize,
                baseLotsDecimals: params.baseLotDecimals,
              });
      } else if (meta.oraclePrice) {
        priceUsd = spotOraclePriceUsd(
          meta.oraclePrice.ticks,
          meta.oraclePrice.tickSize,
          meta.oraclePrice.baseLotDecimals
        );
      }
      return {
        symbol,
        decimals: meta.decimals,
        priceUsd,
        options: {
          maxPerTraderBalance: meta.maxPerTraderBalance,
          maxGlobalBalance: meta.maxGlobalBalance,
          minMarginDiscountBps: meta.minMarginDiscountBps,
          maxMarginDiscountBps: meta.maxMarginDiscountBps,
          maxLiquidationDiscountBps: meta.maxLiquidationDiscountBps,
          minLiquidationSlippageBps: meta.minLiquidationSlippageBps,
          maxLiquidationSize: meta.maxLiquidationSize,
          postLiquidationBuffer: BigInt(meta.postLiquidationBuffer),
          quoteLotCollateralShortfallBuffer: BigInt(
            meta.quoteLotCollateralShortfallBuffer
          ),
          staleThresholdSlots: meta.oraclePrice?.staleThresholdSlots,
          perpMarketSymbol,
          sourceMint: meta.mintAddress,
        },
      };
    });
  return selectConfigs(candidates, options);
};

/**
 * Convert `/v1/collateral/assets` entries into local `CollateralConfig`s with
 * the same symbol, decimals, risk parameters, and stale threshold. The API
 * does not report a price for perp-priced assets or the two liquidation
 * buffers; perp-priced assets need `priceOverridesUsd`, and the buffers use
 * the localnet defaults.
 */
export const collateralConfigsFromApiAssets = (
  assets: CollateralAssetsResponse | readonly CollateralAssetMetadata[],
  options: CloneCollateralFilterOptions = {}
): CollateralConfig[] => {
  const list = "assets" in assets ? assets.assets : assets;
  const candidates = list.flatMap((asset): CloneCandidate[] => {
    const spot = asset.spot;
    if (
      !spot?.isActive ||
      !spot.mint ||
      !isClonable(asset.symbol, asset.assetIndex)
    ) {
      return [];
    }
    const oracle = spot.oraclePrice;
    return [
      {
        symbol: asset.symbol,
        decimals: asset.decimals,
        priceUsd:
          spot.perpAssetIndex == null && oracle
            ? spotOraclePriceUsd(
                oracle.ticks,
                oracle.tickSize,
                oracle.baseLotDecimals
              )
            : null,
        options: {
          maxPerTraderBalance: spot.maxPerTraderBalance,
          maxGlobalBalance: spot.maxGlobalBalance,
          minMarginDiscountBps: spot.minMarginDiscountBps,
          maxMarginDiscountBps: spot.maxMarginDiscountBps,
          maxLiquidationDiscountBps: spot.maxLiquidationDiscountBps,
          minLiquidationSlippageBps: spot.minLiquidationSlippageBps,
          maxLiquidationSize: spot.maxLiquidationSize,
          staleThresholdSlots: oracle?.staleThresholdSlots,
          perpMarketSymbol: spot.perpMarketSymbol ?? undefined,
          sourceMint: spot.mint,
        },
      },
    ];
  });
  return selectConfigs(candidates, options);
};

const requireFetch = (fetchImpl: FetchLike | undefined): FetchLike => {
  if (fetchImpl) {
    return fetchImpl;
  }
  if (typeof globalThis.fetch !== "function") {
    throw new CollateralError("fetch", "no fetch implementation available");
  }
  return globalThis.fetch.bind(globalThis) as FetchLike;
};

/**
 * Errors carry only `operation`, the HTTP status, and static text. An RPC URL
 * can hold an API key in its path or query string, and the fetch exception or
 * response body may echo that URL, so neither is kept as `cause`.
 */
const fetchJson = async (
  fetchImpl: FetchLike,
  operation: string,
  url: string,
  init?: Parameters<FetchLike>[1]
): Promise<unknown> => {
  let response;
  try {
    response = await fetchImpl(url, init);
  } catch {
    throw new CollateralError("fetch", `${operation} request failed`);
  }
  if (!response.ok) {
    throw new CollateralError(
      "fetch",
      `${operation} returned HTTP ${response.status}`
    );
  }
  try {
    return await response.json();
  } catch {
    throw new CollateralError(
      "fetch",
      `${operation} returned a response that is not JSON`
    );
  }
};

interface AccountData {
  readonly data: Uint8Array;
  readonly slot: bigint;
}

const fetchAccountData = async (
  fetchImpl: FetchLike,
  rpcUrl: string,
  account: Address
): Promise<AccountData> => {
  const body = (await fetchJson(fetchImpl, "RPC getAccountInfo", rpcUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "getAccountInfo",
      params: [account, { encoding: "base64" }],
    }),
  })) as {
    result?: {
      context?: { slot?: number };
      value?: { data?: unknown } | null;
    };
    error?: { code?: unknown };
  };
  if (body.error) {
    // The provider's error message can echo the request URL, so only its
    // numeric code is reported.
    const code = body.error.code;
    throw new CollateralError(
      "fetch",
      `getAccountInfo ${account} failed with JSON-RPC error` +
        (Number.isInteger(code) ? ` ${code as number}` : "")
    );
  }
  const data = body.result?.value?.data;
  if (
    !Array.isArray(data) ||
    typeof data[0] !== "string" ||
    data[1] !== "base64"
  ) {
    throw new CollateralError("account", `account ${account} not found`);
  }
  return {
    data: decodeBase64ToBytes(data[0]),
    slot: BigInt(body.result?.context?.slot ?? 0),
  };
};

const loadPerpAssetMap = async (
  fetchImpl: FetchLike,
  options: CloneFromRpcOptions
): Promise<{ readonly map: PerpAssetMap; readonly slot: bigint }> => {
  let mapAddress: Address;
  if (options.perpAssetMapAddress) {
    mapAddress = address(options.perpAssetMapAddress);
  } else {
    const globalConfig = await getPhoenixGlobalConfigurationAddress();
    mapAddress = decodeGlobalConfiguration(
      (await fetchAccountData(fetchImpl, options.rpcUrl, globalConfig)).data
    ).perpAssetMapKey;
  }
  const { data, slot } = await fetchAccountData(
    fetchImpl,
    options.rpcUrl,
    mapAddress
  );
  try {
    return { map: decodePerpAssetMap(data), slot };
  } catch (error) {
    throw new CollateralError(
      "account",
      `account ${mapAddress} is not a PerpAssetMap`,
      { cause: error }
    );
  }
};

/**
 * Fetch mainnet spot collateral configurations and convert them into local
 * `CollateralConfig`s for `SdkLocalnetContext.builder(paths).collaterals(...)`
 * or `context.addCollateral(...)`.
 *
 * With `rpcUrl`, reads the on-chain `PerpAssetMap`; otherwise reads
 * `/v1/collateral/assets` from `apiUrl`.
 */
export const cloneMainnetSpotCollaterals = async (
  options: CloneMainnetSpotCollateralsOptions = {}
): Promise<CollateralConfig[]> => {
  const fetchImpl = requireFetch(options.fetch);
  if ("rpcUrl" in options) {
    const { map, slot } = await loadPerpAssetMap(fetchImpl, options);
    return collateralConfigsFromPerpAssetMap(map, { ...options, slot });
  }
  const base = (options.apiUrl ?? DEFAULT_PHOENIX_API_URL).replace(/\/+$/, "");
  const operation = "GET /v1/collateral/assets";
  const parsed = CollateralAssetsResponseSchema.safeParse(
    await fetchJson(fetchImpl, operation, `${base}/v1/collateral/assets`)
  );
  if (!parsed.success) {
    throw new CollateralError(
      "fetch",
      `${operation} returned an unexpected response`,
      { cause: parsed.error }
    );
  }
  return collateralConfigsFromApiAssets(parsed.data, options);
};
