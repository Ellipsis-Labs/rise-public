import { describe, expect, it } from "vitest";
import {
  GLOBAL_FEATURE_NATIVE_SOL_COLLATERALS,
  type GlobalConfiguration,
  type PerpAssetMap,
  type SpotCollateralMetadata,
} from "@/accounts";
import {
  MarginMarketParamsStore,
  collateralAssetsFromOnChain,
  createMarginCalculator,
  spotCollateralParamsFromExchangeSnapshot,
  spotCollateralParamsFromOnChain,
} from "@/margin";

const ZERO_MINT = "11111111111111111111111111111111";
const JUP_MINT = "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN";

const metadata = (
  overrides: Partial<SpotCollateralMetadata>
): SpotCollateralMetadata =>
  ({
    mintAddress: ZERO_MINT,
    decimals: 9,
    perpAssetIndex: 0,
    maxPerTraderBalance: 1_000n,
    maxGlobalBalance: 10_000n,
    currGlobalBalance: 2_500n,
    minMarginDiscountBps: 500,
    maxMarginDiscountBps: 1_500,
    maxLiquidationDiscountBps: 1_000,
    minLiquidationSlippageBps: 100,
    maxLiquidationSize: 100n,
    oraclePrice: null,
    isActive: true,
    hasPerpAsset: false,
    ...overrides,
  }) as SpotCollateralMetadata;

const globalConfig = (featureSet: number): GlobalConfiguration =>
  ({
    featureSet,
    nativeSolSpotMetadata: metadata({ perpAssetIndex: 7, hasPerpAsset: true }),
  }) as unknown as GlobalConfiguration;

const perpAssetMap = {
  metadata: {
    entries: [{ key: "SOL", value: { staticMarketParams: { assetId: 7 } } }],
  },
  spotCollaterals: [
    {
      assetIndex: 0xfffe0001,
      symbol: "JUP",
      metadata: metadata({
        mintAddress: JUP_MINT,
        decimals: 6,
        oraclePrice: {
          ticks: 4_200n,
          tickSize: 10n,
          baseLotDecimals: 2,
          lastUpdateSlot: 321n,
          staleThresholdSlots: 150n,
        } as SpotCollateralMetadata["oraclePrice"],
      }),
    },
    {
      assetIndex: 0xfffe0002,
      symbol: "OFF",
      metadata: metadata({ mintAddress: JUP_MINT, isActive: false }),
    },
  ],
} as unknown as PerpAssetMap;

describe("spot collateral params from on-chain accounts", () => {
  it("prices native SOL through its perp market and SPL assets through their own oracle", () => {
    const params = spotCollateralParamsFromOnChain({
      globalConfig: globalConfig(GLOBAL_FEATURE_NATIVE_SOL_COLLATERALS),
      perpAssetMap,
    });

    expect(params).toEqual([
      {
        assetIndex: 0xffff0000,
        symbol: "SOL",
        perpSymbol: "SOL",
        decimals: 9,
        maxPerTraderBalance: 1_000n,
        maxGlobalBalance: 10_000n,
        currGlobalBalance: 2_500n,
        minMarginDiscountBps: 500,
        maxMarginDiscountBps: 1_500,
      },
      {
        assetIndex: 0xfffe0001,
        symbol: "JUP",
        oraclePrice: { ticks: 4_200n, tickSize: 10n, baseLotDecimals: 2 },
        decimals: 6,
        maxPerTraderBalance: 1_000n,
        maxGlobalBalance: 10_000n,
        currGlobalBalance: 2_500n,
        minMarginDiscountBps: 500,
        maxMarginDiscountBps: 1_500,
      },
    ]);
  });

  it("drops native SOL while the exchange feature bit is off and honours symbol overrides", () => {
    const params = spotCollateralParamsFromOnChain({
      globalConfig: globalConfig(0),
      perpAssetMap,
      marketsByAssetId: { 7: "SOL-PERP" },
    });
    expect(params.map((param) => param.symbol)).toEqual(["JUP"]);

    const withSol = spotCollateralParamsFromOnChain({
      globalConfig: globalConfig(GLOBAL_FEATURE_NATIVE_SOL_COLLATERALS),
      perpAssetMap,
      marketsByAssetId: new Map([[7, "SOL-PERP"]]),
    });
    expect(withSol[0]?.perpSymbol).toBe("SOL-PERP");
  });

  it("keeps oracle update slots and names the pricing perp in the decoded registry", () => {
    const [, sol, jup] = collateralAssetsFromOnChain(
      globalConfig(GLOBAL_FEATURE_NATIVE_SOL_COLLATERALS),
      perpAssetMap,
      { 7: "SOL-PERP" }
    );
    // Without the slot, a stale RPC read would overwrite a newer stream quote.
    expect(jup?.spot?.oraclePrice).toEqual({
      ticks: 4_200n,
      tickSize: 10n,
      baseLotDecimals: 2,
      lastUpdateSlot: 321n,
      staleThresholdSlots: 150n,
    });
    expect(jup?.spot?.perpMarketSymbol).toBeUndefined();
    expect(sol?.spot?.perpMarketSymbol).toBe("SOL-PERP");
  });

  it("resolves perp-linked assets through an exchange snapshot's markets", () => {
    const params = spotCollateralParamsFromExchangeSnapshot({
      markets: [{ symbol: "SOL", assetId: 7 }] as never,
      spotCollaterals: [
        { assetIndex: 0xffffffff, symbol: "USDC", decimals: 6 },
        {
          assetIndex: 0xffff0000,
          symbol: "SOL",
          decimals: 9,
          spot: {
            isActive: true,
            perpAssetIndex: 7,
            maxPerTraderBalance: 1n,
            maxGlobalBalance: 2n,
            currGlobalBalance: 1n,
            minMarginDiscountBps: 0,
            maxMarginDiscountBps: 0,
            maxLiquidationDiscountBps: 0,
            minLiquidationSlippageBps: 0,
            maxLiquidationSize: 0n,
          },
        },
      ],
    });
    expect(params).toEqual([
      expect.objectContaining({ assetIndex: 0xffff0000, perpSymbol: "SOL" }),
    ]);
  });
});

describe("disabled standalone oracle prices", () => {
  const withThreshold = (staleThresholdSlots: bigint) =>
    ({
      ...perpAssetMap,
      spotCollaterals: [
        {
          assetIndex: 0xfffe0001,
          symbol: "JUP",
          metadata: metadata({
            mintAddress: JUP_MINT,
            decimals: 6,
            minMarginDiscountBps: 0,
            maxMarginDiscountBps: 0,
            oraclePrice: {
              ticks: 4_200n,
              tickSize: 10n,
              baseLotDecimals: 2,
              lastUpdateSlot: 321n,
              staleThresholdSlots,
            } as SpotCollateralMetadata["oraclePrice"],
          }),
        },
      ],
    }) as unknown as PerpAssetMap;
  const jupInputs = {
    subaccountIndex: 0,
    collateralBalanceQuoteLots: "0",
    markets: [],
    // 1 JUP = 100 base lots of 42_000 quote lots each.
    spotCollateralBalances: { [0xfffe0001]: "1000000" },
  };

  it("values an asset with a zero stale threshold at nothing despite a positive stored price", () => {
    const margin = (staleThresholdSlots: bigint) =>
      createMarginCalculator(
        [],
        spotCollateralParamsFromOnChain({
          globalConfig: globalConfig(0),
          perpAssetMap: withThreshold(staleThresholdSlots),
        })
      ).computeSubaccountMarginFromInputs(jupInputs).margin;

    expect(margin(150n).effectiveCollateralQuoteLots).toBe("4200000");
    expect(margin(0n).effectiveCollateralQuoteLots).toBe("0");
    const [, , jup] = collateralAssetsFromOnChain(
      globalConfig(0),
      withThreshold(0n)
    );
    expect(jup?.spot?.oraclePrice?.staleThresholdSlots).toBe(0n);
  });

  // The RPC registry dropped a disabled oracle's price and with it the zero
  // threshold, so the next `exchange` registry, which omits the threshold,
  // valued the asset at its stored price again.
  it("keeps an RPC-disabled oracle unvalued after a registry that omits the threshold", async () => {
    const rpcAssets = collateralAssetsFromOnChain(
      globalConfig(0),
      withThreshold(0n)
    );
    const store = new MarginMarketParamsStore({
      client: {
        markets: {
          getMarkets: async () => ({ slot: 100, markets: [] }),
          getMarket: async () => {
            throw new Error("Unexpected detail request");
          },
        },
        collateral: {
          getAssets: async () => ({ slot: 100n, assets: rpcAssets }),
        },
      },
      priceSource: {
        getMarkPrices: async () => ({}),
        getIndexPrices: async () => ({}),
      },
    });
    await store.refresh();
    const jup = rpcAssets[2];
    if (!jup?.spot) throw new Error("expected the JUP asset");
    store.updateSpotCollaterals({
      slot: 110n,
      assets: [
        {
          ...jup,
          spot: {
            ...jup.spot,
            oraclePrice: { ticks: 4_200n, tickSize: 10n, baseLotDecimals: 2 },
          },
        },
      ],
    });

    const margin = (
      await store.getCalculator()
    ).computeSubaccountMarginFromInputs(jupInputs).margin;
    expect(margin.effectiveCollateralQuoteLots).toBe("0");
  });
});
