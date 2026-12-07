import { GLOBAL_FEATURE_NATIVE_SOL_COLLATERALS } from "@/accounts";
import type {
  GlobalConfiguration,
  PerpAssetMap,
  SpotCollateralMetadata,
} from "@/accounts";
import type { CollateralAssetMetadata } from "@/api/collateral/types";

const QUOTE_ASSET_INDEX = 0xffffffff;
const NATIVE_SOL_ASSET_INDEX = 0xffff0000;
const ZERO_MINT_ADDRESS = "11111111111111111111111111111111";

/** Perp market symbol by asset id. */
export type PerpSymbolsByAssetId =
  ReadonlyMap<number, string> | Readonly<Record<number, string>>;

/**
 * `marketsByAssetId` as a map, defaulting to the market symbols registered in
 * `perpAssetMap`.
 */
export const perpSymbolsByAssetId = (
  perpAssetMap: PerpAssetMap,
  marketsByAssetId?: PerpSymbolsByAssetId
): ReadonlyMap<number, string> => {
  if (marketsByAssetId === undefined) {
    return new Map(
      perpAssetMap.metadata.entries.map(({ key, value }) => [
        Number(value.staticMarketParams.assetId),
        String(key),
      ])
    );
  }
  if (marketsByAssetId instanceof Map) {
    return marketsByAssetId;
  }
  return new Map(
    Object.entries(marketsByAssetId).map(([assetId, symbol]) => [
      Number(assetId),
      symbol,
    ])
  );
};

const toCollateralAsset = (
  assetIndex: number,
  symbol: string,
  metadata: SpotCollateralMetadata,
  isActive: boolean,
  symbols: ReadonlyMap<number, string>
): CollateralAssetMetadata => {
  const perpMarketSymbol = metadata.hasPerpAsset
    ? symbols.get(metadata.perpAssetIndex)
    : undefined;
  return {
    assetIndex,
    symbol,
    decimals: metadata.decimals,
    spot: {
      ...(metadata.mintAddress === ZERO_MINT_ADDRESS
        ? {}
        : { mint: metadata.mintAddress }),
      isActive,
      ...(metadata.hasPerpAsset
        ? { perpAssetIndex: metadata.perpAssetIndex }
        : {}),
      ...(perpMarketSymbol === undefined ? {} : { perpMarketSymbol }),
      maxPerTraderBalance: metadata.maxPerTraderBalance,
      maxGlobalBalance: metadata.maxGlobalBalance,
      currGlobalBalance: metadata.currGlobalBalance,
      minMarginDiscountBps: metadata.minMarginDiscountBps,
      maxMarginDiscountBps: metadata.maxMarginDiscountBps,
      maxLiquidationDiscountBps: metadata.maxLiquidationDiscountBps,
      minLiquidationSlippageBps: metadata.minLiquidationSlippageBps,
      maxLiquidationSize: metadata.maxLiquidationSize,
      // A zero stale threshold disables the price on-chain
      // (`SpotAssetPriceComponent::price_and_capacity`), so the asset is
      // unvalued whatever price is stored. The zero threshold is kept so a
      // later registry that omits the threshold cannot re-enable it.
      ...(metadata.oraclePrice &&
      (metadata.oraclePrice.tickSize !== 0n ||
        metadata.oraclePrice.staleThresholdSlots === 0n)
        ? {
            oraclePrice: {
              ticks: metadata.oraclePrice.ticks,
              tickSize: metadata.oraclePrice.tickSize,
              baseLotDecimals: metadata.oraclePrice.baseLotDecimals,
              lastUpdateSlot: metadata.oraclePrice.lastUpdateSlot,
              staleThresholdSlots: metadata.oraclePrice.staleThresholdSlots,
            },
          }
        : {}),
    },
  };
};

/**
 * The collateral asset registry, in the shape `GET /v1/collateral/assets`
 * serves, decoded from the `GlobalConfiguration` and `PerpAssetMap` accounts:
 * the quote asset, native SOL, then every registered SPL spot asset. Native
 * SOL counts only while its feature bit is set, its metadata is active, and
 * its pricing perp exists.
 *
 * `marketsByAssetId` names the perp market that prices each perp-linked asset
 * (`spot.perpMarketSymbol`); it defaults to the market symbols registered in
 * `perpAssetMap`. Oracle prices keep their `lastUpdateSlot`, so stale reads
 * cannot overwrite newer `spotCollateralStats` prices.
 */
export const collateralAssetsFromOnChain = (
  globalConfiguration: GlobalConfiguration,
  perpAssetMap: PerpAssetMap,
  marketsByAssetId?: PerpSymbolsByAssetId
): CollateralAssetMetadata[] => {
  const symbols = perpSymbolsByAssetId(perpAssetMap, marketsByAssetId);
  const nativeSol = globalConfiguration.nativeSolSpotMetadata;
  const nativeSolActive =
    (globalConfiguration.featureSet & GLOBAL_FEATURE_NATIVE_SOL_COLLATERALS) !==
      0 &&
    nativeSol.isActive &&
    nativeSol.hasPerpAsset &&
    perpAssetMap.metadata.entries.some(
      ({ value }) =>
        value.staticMarketParams.assetId === nativeSol.perpAssetIndex
    );
  return [
    { assetIndex: QUOTE_ASSET_INDEX, symbol: "USDC", decimals: 6 },
    toCollateralAsset(
      NATIVE_SOL_ASSET_INDEX,
      "SOL",
      nativeSol,
      nativeSolActive,
      symbols
    ),
    ...perpAssetMap.spotCollaterals
      .filter(({ assetIndex }) => assetIndex !== NATIVE_SOL_ASSET_INDEX)
      .map(({ assetIndex, symbol, metadata }) =>
        toCollateralAsset(
          assetIndex,
          String(symbol),
          metadata,
          metadata.isActive,
          symbols
        )
      ),
  ];
};
