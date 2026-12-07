import { describe, expect, it } from "vitest";
import type { ExchangeSnapshotView } from "@/api/exchange/types";
import type {
  LatestMarketsStatsResponse,
  MarketResponse,
} from "@/api/markets/types";
import { PhoenixHttpError } from "@/errors";
import {
  MarginMarketParamsStore,
  type MarginMarketParamsSnapshot,
  priceUsdToTicks,
  buildMarketParamsBySymbol,
  buildMarketParamsFromSummary,
  createExchangeMarginClient,
  latestMarketStatsPriceSource,
} from "@/margin";
import { symbol } from "@/primitives/Symbol";
import type { MarketSummary } from "@/types";

const tokenAmount = { value: 0, decimals: 0, ui: "0" };
const market: MarketSummary = {
  symbol: symbol("SOL-PERP"),
  assetId: 1,
  marketStatus: "active",
  units: {
    tickSizeInQuoteLotsPerBaseLot: 1,
    baseLotsDecimals: 0,
  },
  fees: { takerFeeMicro: 0, makerFeeMicro: 0 },
  openInterest: tokenAmount,
  openInterestCap: tokenAmount,
  leverageTiers: [
    {
      maxLeverage: 20,
      maxSizeBaseLots: 1_000,
      limitOrderRiskFactor: 6_000,
    },
  ],
  fundingIntervalInSlots: 0,
  fundingPeriodInSlots: 0,
  fundingStartIntervalSlot: 0,
  cumulativeFundingRate: 0,
  maxLiquidationSize: tokenAmount,
  riskFactors: {
    maintenance: 5_000,
    backstop: 2_000,
    highRisk: 1_000,
    upnl: 10_000,
    upnlForWithdrawals: 100,
    cancelOrder: 7_000,
  },
  isolatedOnly: false,
};

describe("margin market params store", () => {
  it("converts sub-micro USD prices without truncating precision", () => {
    expect(
      priceUsdToTicks("0.000009706", {
        baseLotsDecimals: -4,
        tickSizeInQuoteLotsPerBaseLot: 1,
      })
    ).toBe("97060");
    expect(
      priceUsdToTicks("0.0000005", {
        baseLotsDecimals: 0,
        tickSizeInQuoteLotsPerBaseLot: 1,
      })
    ).toBe("1");
  });

  it("discovers index prices and active spot collateral from public APIs", async () => {
    let getMarketCalls = 0;
    const client = {
      markets: {
        async getMarkets() {
          return { slot: 10, markets: [market] };
        },
        async getMarket() {
          getMarketCalls += 1;
          return {
            slot: 10,
            market: {
              markPrice: { price: 100, slot: 10 },
              spotPrice: { price: 90, slot: 10 },
            },
          } as unknown as MarketResponse;
        },
      },
      collateral: {
        async getAssets() {
          return {
            assets: [
              {
                assetIndex: 0xffff0000,
                symbol: "SOL",
                decimals: 9,
                spot: {
                  isActive: true,
                  perpAssetIndex: 1,
                  maxPerTraderBalance: 1_000_000_000_000n,
                  maxGlobalBalance: 10_000_000_000_000n,
                  currGlobalBalance: 1_000_000_000n,
                  minMarginDiscountBps: 500,
                  maxMarginDiscountBps: 1_000,
                  maxLiquidationDiscountBps: 1_000,
                  minLiquidationSlippageBps: 100,
                  maxLiquidationSize: 1_000_000_000n,
                },
              },
            ],
          };
        },
      },
    };
    const store = new MarginMarketParamsStore({ client });

    const snapshot = await store.getSnapshot();
    expect(snapshot.paramsBySymbol["SOL-PERP"]?.markPriceTicks).toBe(
      "100000000"
    );
    expect(snapshot.paramsBySymbol["SOL-PERP"]?.indexPriceTicks).toBe(
      "90000000"
    );
    expect(getMarketCalls).toBe(1);
    expect(snapshot.spotCollaterals).toEqual([
      expect.objectContaining({
        assetIndex: 0xffff0000,
        symbol: "SOL",
        perpSymbol: "SOL-PERP",
      }),
    ]);

    const calculator = await store.getCalculator();
    const margin = calculator.computeSubaccountMarginFromInputs({
      subaccountIndex: 0,
      collateralBalanceQuoteLots: "0",
      nativeSolCollateralLamports: "1000000000",
      markets: [],
    });
    expect(
      BigInt(margin.margin.spotCollateralDiscountedQuoteLots ?? "0")
    ).toBeGreaterThan(0n);

    // Live updates between refreshes: index prices move without touching
    // marks, and a registry update replaces the spot collateral params.
    store.updateIndexPrices({ "SOL-PERP": 45 });
    const updated = await store.getSnapshot();
    expect(updated.paramsBySymbol["SOL-PERP"]?.indexPriceTicks).toBe(
      "45000000"
    );
    expect(updated.paramsBySymbol["SOL-PERP"]?.markPriceTicks).toBe(
      "100000000"
    );
    store.updateSpotCollaterals({ assets: [] });
    expect((await store.getSnapshot()).spotCollaterals).toEqual([]);
  });

  it("degrades to zero spot collateral when the assets endpoint does not exist", async () => {
    // Servers that predate /v1/collateral/assets must not take the whole
    // market-params refresh down: mark and index prices still flow, and spot
    // collateral is valued at zero (fail-open to under-valuation).
    const client = {
      markets: {
        async getMarkets() {
          return { slot: 10, markets: [market] };
        },
        async getMarket() {
          return {
            slot: 10,
            market: {
              markPrice: { price: 100, slot: 10 },
              spotPrice: { price: 90, slot: 10 },
            },
          } as unknown as MarketResponse;
        },
      },
      collateral: {
        async getAssets(): Promise<never> {
          throw new PhoenixHttpError(404, "Not Found");
        },
      },
    };
    const store = new MarginMarketParamsStore({ client });

    const snapshot = await store.getSnapshot();
    expect(snapshot.paramsBySymbol["SOL-PERP"]?.markPriceTicks).toBe(
      "100000000"
    );
    expect(snapshot.paramsBySymbol["SOL-PERP"]?.indexPriceTicks).toBe(
      "90000000"
    );
    expect(snapshot.spotCollaterals).toEqual([]);

    const calculator = await store.getCalculator();
    const margin = calculator.computeSubaccountMarginFromInputs({
      subaccountIndex: 0,
      collateralBalanceQuoteLots: "0",
      nativeSolCollateralLamports: "1000000000",
      markets: [],
    });
    expect(margin.margin.spotCollateralDiscountedQuoteLots).toBeUndefined();
    expect(margin.spotCollaterals).toBeUndefined();

    // Any other failure must surface instead of valuing spot at zero.
    client.collateral.getAssets = async (): Promise<never> => {
      throw new PhoenixHttpError(500, "Internal Server Error");
    };
    await expect(store.refresh()).rejects.toThrow("Internal Server Error");
  });
});

const mixedMarkets = [
  market,
  { ...market, symbol: symbol("kBONK"), assetId: 2 },
];
const mixedClient = {
  markets: {
    getMarkets: async () => ({ slot: 10, markets: mixedMarkets }),
    getMarket: async (): Promise<MarketResponse> => {
      throw new Error("Unexpected detail request");
    },
  },
};
const mixedPrices = {
  getMarkPrices: async () => ({ "sol-perp": 100, KBONK: 2 }),
  getIndexPrices: async () => ({ "sol-perp": 90, kbonk: 1 }),
};

it("builds canonical margin symbols from mixed-case mark and index prices", () => {
  const result = buildMarketParamsBySymbol(
    mixedMarkets,
    { "sol-perp": 100, " KBONK ": 2 },
    {
      indexPricesBySymbol: { "SOL-perp": 90, kbonk: 1 },
    }
  );
  expect(Object.keys(result)).toEqual(["SOL-PERP", "kBONK"]);
  expect(result.kBONK).toMatchObject({
    symbol: "kBONK",
    markPriceTicks: "2000000",
    indexPriceTicks: "1000000",
  });
  expect(
    buildMarketParamsFromSummary(market, 100, {
      indexPricesBySymbol: { "sol-perp": 90 },
    })?.indexPriceTicks
  ).toBe("90000000");
});

it.each(["skip", "zero", "error"] as const)(
  "merges partial prices and handles explicit null with %s",
  async (missingPriceBehavior) => {
    const store = new MarginMarketParamsStore({
      client: mixedClient,
      priceSource: mixedPrices,
      missingPriceBehavior,
    });
    await store.refresh();
    store.updateMarkPrices({ kbonk: 3 });
    store.updateMarkPrices({ "SOL-perp": 110 });
    const before = await store.getSnapshot();
    expect(before.paramsBySymbol.kBONK).toMatchObject({
      markPriceTicks: "3000000",
      indexPriceTicks: "1000000",
    });
    expect(before.paramsBySymbol["SOL-PERP"]).toMatchObject({
      markPriceTicks: "110000000",
      indexPriceTicks: "90000000",
    });
    if (missingPriceBehavior === "error") {
      expect(() => store.updateMarkPrices({ KBONK: null })).toThrow(
        "Missing mark price for kBONK"
      );
      expect(await store.getSnapshot()).toBe(before);
    } else {
      store.updateMarkPrices({ KBONK: null });
      expect(
        (await store.getSnapshot()).paramsBySymbol.kBONK?.markPriceTicks
      ).toBe(missingPriceBehavior === "zero" ? "0" : undefined);
    }
    store.updateMarkPrices({ "sol-perp": 120 });
    const next = await store.getSnapshot();
    expect(next.paramsBySymbol["SOL-PERP"]?.indexPriceTicks).toBe("90000000");
    expect(next.paramsBySymbol.kBONK?.markPriceTicks).toBe(
      missingPriceBehavior === "error"
        ? "3000000"
        : missingPriceBehavior === "zero"
          ? "0"
          : undefined
    );
  }
);

it.each([true, false])(
  "prefers exact canonical prices regardless of insertion order (canonical first: %s)",
  (canonicalFirst) => {
    const prices = canonicalFirst
      ? { kBONK: 2, KBONK: 9 }
      : { KBONK: 9, kBONK: 2 };
    const result = buildMarketParamsBySymbol([mixedMarkets[1]], prices, {
      indexPricesBySymbol: prices,
    });
    expect(Object.keys(result)).toEqual(["kBONK"]);
    expect(result.kBONK).toMatchObject({
      markPriceTicks: "2000000",
      indexPriceTicks: "2000000",
    });
    expect(prices.kBONK).toBe(2);
    expect(prices.KBONK).toBe(9);
  }
);

it("honors exact null prices instead of falling back to an alias", () => {
  expect(
    buildMarketParamsBySymbol(
      [mixedMarkets[1]],
      { kBONK: null, KBONK: 9 },
      { missingPriceBehavior: "skip" }
    )
  ).toEqual({});
  const result = buildMarketParamsBySymbol(
    [mixedMarkets[1]],
    { kBONK: 2 },
    { indexPricesBySymbol: { kBONK: null, KBONK: 9 } }
  );
  expect(result.kBONK.indexPriceTicks).toBeUndefined();
});

it.each(["mark", "index"] as const)(
  "rejects ambiguous %s aliases without changing the last successful state",
  async (priceKind) => {
    let ambiguous = false;
    const aliases = { KBONK: 2, kbonk: 9 };
    const store = new MarginMarketParamsStore({
      client: mixedClient,
      priceSource: {
        getMarkPrices: async () =>
          ambiguous && priceKind === "mark"
            ? { "SOL-PERP": 100, ...aliases }
            : { "SOL-PERP": 100, kBONK: 2 },
        getIndexPrices: async () =>
          ambiguous && priceKind === "index" ? aliases : { kBONK: 1 },
      },
    });
    const before = await store.refresh();
    expect(() => store.updateMarkPrices(aliases)).toThrow(
      "Ambiguous price aliases for kBONK"
    );
    expect(await store.getSnapshot()).toBe(before);
    ambiguous = true;
    await expect(store.refresh()).rejects.toThrow(
      "Ambiguous price aliases for kBONK"
    );
    expect(await store.getSnapshot()).toBe(before);
    store.updateMarkPrices({ " KBONK ": 3, unknown: 9 });
    const after = await store.getSnapshot();
    expect(Object.keys(after.paramsBySymbol)).toEqual(["SOL-PERP", "kBONK"]);
    expect(after.paramsBySymbol.kBONK).toMatchObject({
      markPriceTicks: "3000000",
      indexPriceTicks: "1000000",
    });
    expect(after.paramsBySymbol["SOL-PERP"].markPriceTicks).toBe("100000000");
  }
);

describe("margin market params store stream updates before the first load", () => {
  const solRegistryAsset = {
    assetIndex: 0xffff0000,
    symbol: "SOL",
    decimals: 9,
    spot: {
      isActive: true,
      perpAssetIndex: 1,
      maxPerTraderBalance: 1_000_000_000_000n,
      maxGlobalBalance: 10_000_000_000_000n,
      currGlobalBalance: 1_000_000_000n,
      minMarginDiscountBps: 500,
      maxMarginDiscountBps: 1_000,
      maxLiquidationDiscountBps: 1_000,
      minLiquidationSlippageBps: 100,
      maxLiquidationSize: 1_000_000_000n,
    },
  };

  const jitoRegistryAsset = (oraclePrice: {
    ticks: bigint;
    lastUpdateSlot?: bigint;
  }) => ({
    assetIndex: 0xfffe0001,
    symbol: "JitoSOL",
    decimals: 9,
    spot: {
      ...solRegistryAsset.spot,
      perpAssetIndex: undefined,
      oraclePrice: { ...oraclePrice, tickSize: 1n, baseLotDecimals: 0 },
    },
  });

  it("holds frames received during the first refresh and applies them over the HTTP response", async () => {
    let releaseMarkets!: () => void;
    const marketsLoaded = new Promise<void>((resolve) => {
      releaseMarkets = resolve;
    });
    const client = {
      markets: {
        async getMarkets() {
          await marketsLoaded;
          return { slot: 10, markets: [market] };
        },
        async getMarket() {
          return {
            slot: 10,
            market: {
              markPrice: { price: 100, slot: 10 },
              spotPrice: { price: 90, slot: 10 },
            },
          } as unknown as MarketResponse;
        },
      },
      collateral: {
        async getAssets() {
          return { slot: 5n, assets: [solRegistryAsset] };
        },
      },
    };
    const store = new MarginMarketParamsStore({ client });
    const notified: MarginMarketParamsSnapshot[] = [];
    store.subscribe((snapshot) => notified.push(snapshot));
    const refreshed = store.refresh();

    // A WebSocket client typically connects before the HTTP load finishes.
    // The registry arrives first; a burst of price ticks must not evict it.
    store.updateSpotCollaterals({
      slot: 7n,
      assets: [solRegistryAsset, jitoRegistryAsset({ ticks: 150_000_000n })],
    });
    for (let tick = 0; tick < 2_000; tick += 1) {
      store.updatePrices({ "SOL-PERP": 100 + tick }, { "sol-perp": 91 });
    }
    store.updateMarkPrices({ "SOL-PERP": 120 });
    store.updateSpotCollateralStats({
      slot: 8n,
      slotIndex: 0,
      assets: [
        {
          assetIndex: 0xffff0000,
          symbol: "SOL",
          decimals: 9,
          perpAssetIndex: 1,
          maxGlobalBalance: 10_000_000_000_000n,
          currGlobalBalance: 4_000_000_000_000n,
          remainingGlobalBalance: 6_000_000_000_000n,
        },
      ],
    });

    releaseMarkets();
    const snapshot = await refreshed;
    expect(snapshot.paramsBySymbol["SOL-PERP"]?.markPriceTicks).toBe(
      "120000000"
    );
    expect(snapshot.spotCollaterals.map((spot) => spot.symbol)).toEqual([
      "SOL",
      "JitoSOL",
    ]);
    expect(snapshot.spotCollaterals[0]?.currGlobalBalance).toBe(
      4_000_000_000_000n
    );
    expect(snapshot.paramsBySymbol["SOL-PERP"]?.indexPriceTicks).toBe(
      "91000000"
    );
    // Subscribers see one snapshot with every held update applied.
    expect(notified).toEqual([snapshot]);
  });

  it("applies held stats newer than the registry and keeps a slotted oracle quote over an undated one", async () => {
    const store = new MarginMarketParamsStore({
      client: {
        markets: {
          async getMarkets() {
            return { slot: 10, markets: [market] };
          },
          async getMarket() {
            return {
              slot: 10,
              market: {
                markPrice: { price: 100, slot: 10 },
                spotPrice: { price: 90, slot: 10 },
              },
            } as unknown as MarketResponse;
          },
        },
        collateral: {
          async getAssets() {
            return { slot: 5n, assets: [solRegistryAsset] };
          },
        },
      },
    });
    store.updateSpotCollateralStats({
      slot: 6n,
      slotIndex: 0,
      assets: [
        {
          assetIndex: 0xffff0000,
          symbol: "SOL",
          decimals: 9,
          perpAssetIndex: 1,
          maxGlobalBalance: 10_000_000_000_000n,
          currGlobalBalance: 4_000_000_000_000n,
          remainingGlobalBalance: 6_000_000_000_000n,
        },
      ],
    });
    const loaded = await store.refresh();
    expect(loaded.spotCollaterals[0]?.currGlobalBalance).toBe(
      4_000_000_000_000n
    );

    store.updateSpotCollaterals({
      slot: 8n,
      assets: [jitoRegistryAsset({ ticks: 150_000_000n, lastUpdateSlot: 8n })],
    });
    // An exchange snapshot or older registry without oracle lastUpdateSlot
    // cannot prove its oracle quote is newer even when snapshot.slot advances.
    store.updateSpotCollaterals({
      slot: 10n,
      assets: [jitoRegistryAsset({ ticks: 120_000_000n })],
    });
    const jito = (await store.getSnapshot()).spotCollaterals.find(
      (spot) => spot.symbol === "JitoSOL"
    );
    expect(jito?.oraclePrice?.ticks).toBe(150_000_000n);
  });
});

describe("exchange-backed margin params", () => {
  it("builds params from an exchange snapshot and one stats call, converting percent risk factors to bps", async () => {
    const snapshot = {
      slot: 42n,
      markets: [
        {
          symbol: "SOL",
          assetId: 1,
          marketStatus: "active",
          tickSize: 1,
          baseLotsDecimals: 0,
          takerFee: 0,
          makerFee: 0,
          leverageTiers: [
            {
              maxLeverage: 20,
              maxSizeBaseLots: 1_000n,
              limitOrderRiskFactor: 6_000,
            },
          ],
          riskFactors: {
            maintenance: 50,
            backstop: 20,
            highRisk: 10,
            upnl: 100,
            upnlForWithdrawals: 1,
            cancelOrder: 70,
          },
          isolatedOnly: false,
        },
      ],
      spotCollaterals: [
        {
          assetIndex: 0xffff0000,
          symbol: "SOL",
          decimals: 9,
          spot: {
            isActive: true,
            perpAssetIndex: 1,
            maxPerTraderBalance: 1n,
            maxGlobalBalance: 10n,
            currGlobalBalance: 3n,
            minMarginDiscountBps: 0,
            maxMarginDiscountBps: 0,
            maxLiquidationDiscountBps: 0,
            minLiquidationSlippageBps: 0,
            maxLiquidationSize: 0n,
          },
        },
      ],
    } as unknown as ExchangeSnapshotView;
    let statsCalls = 0;
    const store = new MarginMarketParamsStore({
      client: createExchangeMarginClient({ ready: async () => snapshot }),
      priceSource: latestMarketStatsPriceSource({
        async getLatestMarketsStats() {
          statsCalls += 1;
          return {
            markets: [{ symbol: "SOL", mark_price: 100, oracle_price: 99 }],
          } as unknown as LatestMarketsStatsResponse;
        },
      }),
    });

    const params = await store.refresh();
    expect(statsCalls).toBe(1);
    expect(params.slot).toBe(42);
    expect(params.paramsBySymbol.SOL).toMatchObject({
      markPriceTicks: "100000000",
      indexPriceTicks: "99000000",
      riskFactors: {
        maintenanceMarginFactorBps: "5000",
        backstopMarginFactorBps: "2000",
        highRiskMarginFactorBps: "1000",
      },
    });
    expect(params.spotCollaterals).toEqual([
      expect.objectContaining({ perpSymbol: "SOL", currGlobalBalance: 3n }),
    ]);
  });
});

describe("margin market params store updates", () => {
  const priceClient = {
    markets: {
      getMarkets: async () => ({ slot: 10, markets: mixedMarkets }),
      getMarket: async (): Promise<MarketResponse> => {
        throw new Error("Unexpected detail request");
      },
    },
  };
  const prices = {
    getMarkPrices: async () => ({ "SOL-PERP": 100, kBONK: 2 }),
    getIndexPrices: async () => ({ "SOL-PERP": 90, kBONK: 1 }),
  };

  it("does not notify or replace params when a tick repeats the current prices", async () => {
    const store = new MarginMarketParamsStore({
      client: priceClient,
      priceSource: prices,
    });
    const loaded = await store.refresh();
    const notified: MarginMarketParamsSnapshot[] = [];
    store.subscribe((snapshot) => notified.push(snapshot));

    // Same values, and a string spelling that resolves to the same ticks.
    store.updatePrices({ "SOL-PERP": 100, kBONK: 2 }, { "SOL-PERP": 90 });
    store.updateMarkPrices({ "SOL-PERP": "100.0" });
    expect(notified).toEqual([]);
    expect(await store.getSnapshot()).toBe(loaded);

    store.updateMarkPrices({ kBONK: 3 });
    expect(notified).toHaveLength(1);
    expect(notified[0]?.paramsBySymbol["SOL-PERP"]).toBe(
      loaded.paramsBySymbol["SOL-PERP"]
    );
    expect(notified[0]?.paramsBySymbol.kBONK?.markPriceTicks).toBe("3000000");
  });

  it("applies leverage-tier changes and new markets from updateMarkets", async () => {
    const store = new MarginMarketParamsStore({
      client: priceClient,
      priceSource: prices,
    });
    const loaded = await store.refresh();
    const notified: MarginMarketParamsSnapshot[] = [];
    store.subscribe((snapshot) => notified.push(snapshot));

    store.updateMarkets(mixedMarkets);
    expect(notified).toEqual([]);

    const ethMarket = { ...market, symbol: symbol("ETH-PERP"), assetId: 3 };
    store.updateMarkets([
      {
        ...market,
        leverageTiers: [
          {
            maxLeverage: 2,
            maxSizeBaseLots: 1_000,
            limitOrderRiskFactor: 6_000,
          },
        ],
      },
      ethMarket,
    ]);
    const updated = notified.at(-1);
    expect(
      updated?.paramsBySymbol["SOL-PERP"]?.leverageTiers[0]?.maxLeverage
    ).toBe("2");
    // kBONK was removed; ETH-PERP joins once it has a price.
    expect(Object.keys(updated?.paramsBySymbol ?? {})).toEqual(["SOL-PERP"]);
    expect(loaded.paramsBySymbol.kBONK).toBeDefined();

    store.updatePrices({ "ETH-PERP": 3_000 }, { "ETH-PERP": 2_990 });
    expect(notified.at(-1)?.paramsBySymbol["ETH-PERP"]?.markPriceTicks).toBe(
      "3000000000"
    );
  });

  const JUP = 0xfffe0001;
  const jupAsset = (staleThresholdSlots?: bigint) => ({
    assetIndex: JUP,
    symbol: "JUP",
    decimals: 6,
    spot: {
      isActive: true,
      maxPerTraderBalance: 1_000_000_000n,
      maxGlobalBalance: 1_000_000_000n,
      currGlobalBalance: 0n,
      minMarginDiscountBps: 0,
      maxMarginDiscountBps: 0,
      maxLiquidationDiscountBps: 0,
      minLiquidationSlippageBps: 0,
      maxLiquidationSize: 0n,
      oraclePrice: {
        ticks: 4_200n,
        tickSize: 10n,
        baseLotDecimals: 2,
        lastUpdateSlot: 10n,
        ...(staleThresholdSlots === undefined ? {} : { staleThresholdSlots }),
      },
    },
  });
  const jupStats = (
    slot: bigint,
    staleThresholdSlots?: bigint
  ): Parameters<MarginMarketParamsStore["updateSpotCollateralStats"]>[0] => ({
    slot,
    slotIndex: 0,
    assets: [
      {
        assetIndex: JUP,
        symbol: "JUP",
        decimals: 6,
        maxGlobalBalance: 1_000_000_000n,
        currGlobalBalance: 0n,
        remainingGlobalBalance: 1_000_000_000n,
        oraclePrice: {
          ticks: 5_000n,
          tickSize: 10n,
          baseLotDecimals: 2,
          lastUpdateSlot: slot,
          ...(staleThresholdSlots === undefined ? {} : { staleThresholdSlots }),
        },
      },
    ],
  });
  it("never lets a stats tick restore a standalone oracle price disabled by a zero stale threshold", async () => {
    let registry = jupAsset(0n);
    const store = new MarginMarketParamsStore({
      client: {
        ...priceClient,
        collateral: {
          getAssets: async () => ({ slot: 10n, assets: [registry] }),
        },
      },
      priceSource: prices,
    });
    const jup = async () =>
      (await store.getSnapshot()).spotCollaterals.find(
        (spot) => spot.assetIndex === JUP
      );

    await store.refresh();
    expect(await jup()).toBeUndefined();
    store.updateSpotCollateralStats(jupStats(11n));
    expect(await jup()).toBeUndefined();

    // Enabled by the registry, then disabled by a stats tick.
    registry = jupAsset(150n);
    await store.refresh();
    // The cached slot-11 stats quote is newer than the registry's.
    expect((await jup())?.oraclePrice?.ticks).toBe(5_000n);
    store.updateSpotCollateralStats(jupStats(12n, 0n));
    expect(await jup()).toBeUndefined();
    store.updateSpotCollateralStats(jupStats(13n));
    expect(await jup()).toBeUndefined();

    // The `exchange` stream strips the threshold; its registry used to
    // restore the disabled price. Only an explicit positive one re-enables.
    store.updateSpotCollaterals({ slot: 14n, assets: [jupAsset()] });
    expect(await jup()).toBeUndefined();
    store.updateSpotCollaterals({ slot: 15n, assets: [jupAsset(150n)] });
    expect((await jup())?.oraclePrice?.ticks).toBe(4_200n);
  });

  // Disabling an oracle through stats deleted the asset's params, so a later
  // threshold-only stats batch had nothing to re-enable and it stayed at 0.
  it("restores an oracle that stats disabled when stats re-enable it", async () => {
    const store = new MarginMarketParamsStore({
      client: {
        ...priceClient,
        collateral: {
          getAssets: async () => ({ slot: 10n, assets: [jupAsset(150n)] }),
        },
      },
      priceSource: prices,
    });
    const pricedJup = async () =>
      (await store.getSnapshot()).spotCollaterals.filter(
        (spot) => spot.assetIndex === JUP && spot.oraclePrice
      );

    await store.refresh();
    expect(await pricedJup()).toHaveLength(1);
    store.updateSpotCollateralStats(jupStats(11n, 0n));
    expect(await pricedJup()).toHaveLength(0);
    store.updateSpotCollateralStats(jupStats(12n, 150n));
    const restored = await pricedJup();
    expect(restored).toHaveLength(1);
    expect(restored[0]?.oraclePrice?.ticks).toBe(5_000n);
  });

  it("keeps an oracle disabled by held stats older than a held thresholdless registry", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const store = new MarginMarketParamsStore({
      client: {
        markets: {
          ...priceClient.markets,
          getMarkets: async () => {
            await gate;
            return priceClient.markets.getMarkets();
          },
        },
        collateral: {
          getAssets: async () => ({ slot: 10n, assets: [jupAsset(150n)] }),
        },
      },
      priceSource: prices,
    });
    const refreshing = store.refresh();
    // Slot-11 stats disable the oracle; the slot-12 `exchange` registry has
    // no threshold. Replay applied the registry and then skipped the older
    // stats batch, valuing the disabled asset.
    store.updateSpotCollateralStats(jupStats(11n, 0n));
    store.updateSpotCollaterals({ slot: 12n, assets: [jupAsset()] });
    release();
    const snapshot = await refreshing;

    expect(
      snapshot.spotCollaterals.find((spot) => spot.assetIndex === JUP)
    ).toBeUndefined();
    const margin = (
      await store.getCalculator()
    ).computeSubaccountMarginFromInputs({
      subaccountIndex: 0,
      collateralBalanceQuoteLots: "0",
      spotCollateralBalances: { [String(JUP)]: "1000000" },
      markets: [],
    });
    expect(BigInt(margin.margin.spotCollateralDiscountedQuoteLots ?? "0")).toBe(
      0n
    );
  });

  const solCollateral = {
    assetIndex: 0xffff0000,
    symbol: "SOL",
    decimals: 9,
    spot: {
      isActive: true,
      perpAssetIndex: 1,
      maxPerTraderBalance: 1_000_000_000_000n,
      maxGlobalBalance: 10_000_000_000_000n,
      currGlobalBalance: 1_000_000_000n,
      minMarginDiscountBps: 500,
      maxMarginDiscountBps: 1_000,
      maxLiquidationDiscountBps: 1_000,
      minLiquidationSlippageBps: 100,
      maxLiquidationSize: 1_000_000_000n,
    },
  };
  const ethMarket = { ...market, symbol: symbol("ETH-PERP"), assetId: 3 };
  const ethCollateral = {
    ...solCollateral,
    assetIndex: 0xfffe0003,
    symbol: "wETH",
    spot: { ...solCollateral.spot, perpAssetIndex: 3 },
  };
  const twoXSol = {
    ...market,
    leverageTiers: [
      { maxLeverage: 2, maxSizeBaseLots: 1_000, limitOrderRiskFactor: 6_000 },
    ],
  };
  const gatedClient = () => {
    let gate = Promise.resolve();
    let release = () => {};
    return {
      hold: () => {
        gate = new Promise((resolve) => {
          release = resolve;
        });
      },
      release: () => release(),
      client: {
        markets: {
          getMarkets: async () => {
            await gate;
            return { slot: 10, markets: [market] };
          },
          getMarket: priceClient.markets.getMarket,
        },
        collateral: {
          getAssets: async () => ({ slot: 10n, assets: [solCollateral] }),
        },
      },
    };
  };

  it("keeps a live leverage-tier change that arrives while a later refresh is in flight", async () => {
    const http = gatedClient();
    const store = new MarginMarketParamsStore({
      client: http.client,
      priceSource: prices,
    });
    await store.refresh();

    http.hold();
    const refreshing = store.refresh();
    // The exchange stream tightens SOL to 2x; the HTTP response, read
    // before it, still says 20x and used to undo it.
    store.updateMarkets([twoXSol]);
    http.release();
    const snapshot = await refreshing;
    expect(
      snapshot.paramsBySymbol["SOL-PERP"]?.leverageTiers[0]?.maxLeverage
    ).toBe("2");
  });

  it("keeps a live price for a market added while a later refresh is in flight", async () => {
    const http = gatedClient();
    const store = new MarginMarketParamsStore({
      client: http.client,
      priceSource: prices,
    });
    await store.refresh();

    http.hold();
    const refreshing = store.refresh();
    // The refresh keeps ETH-PERP from the live market list but used to drop
    // its first price, which only the stream had.
    store.updateMarkets([market, ethMarket]);
    store.updatePrices({ "ETH-PERP": 3_000 }, {});
    http.release();
    const snapshot = await refreshing;
    expect(snapshot.paramsBySymbol["ETH-PERP"]?.markPriceTicks).toBe(
      "3000000000"
    );
  });

  it("keeps a held live price when a later update during the refresh is rejected", async () => {
    const http = gatedClient();
    const store = new MarginMarketParamsStore({
      client: http.client,
      priceSource: prices,
      missingPriceBehavior: "error",
    });
    await store.refresh();

    http.hold();
    const refreshing = store.refresh();
    store.updatePrices({ "SOL-PERP": 150 }, {});
    // Rejected to its caller; it used to replace the held 150 and fail the
    // replay, leaving the refresh's older 100.
    expect(() => store.updatePrices({ "SOL-PERP": null }, {})).toThrow(
      "Missing mark price for SOL-PERP"
    );
    http.release();
    const snapshot = await refreshing;
    expect(snapshot.paramsBySymbol["SOL-PERP"]?.markPriceTicks).toBe(
      "150000000"
    );
  });

  it("replays the canonical price, not an alias, from one update during the refresh", async () => {
    const http = gatedClient();
    const store = new MarginMarketParamsStore({
      client: http.client,
      priceSource: prices,
    });
    await store.refresh();

    http.hold();
    const refreshing = store.refresh();
    // The live update publishes the exact key; the held alias used to
    // replace it and win on replay.
    store.updatePrices({ "SOL-PERP": 150, "sol-perp": 999 }, {});
    expect(
      (await store.getSnapshot()).paramsBySymbol["SOL-PERP"]?.markPriceTicks
    ).toBe("150000000");
    http.release();
    const snapshot = await refreshing;
    expect(snapshot.paramsBySymbol["SOL-PERP"]?.markPriceTicks).toBe(
      "150000000"
    );
  });

  it("resolves a held registry against markets held during the first refresh", async () => {
    const http = gatedClient();
    http.hold();
    const store = new MarginMarketParamsStore({
      client: http.client,
      priceSource: prices,
    });
    const refreshing = store.refresh();
    // The held registry references ETH-PERP, which only the held market
    // list has; it used to fail against the HTTP market list.
    store.updateMarkets([market, ethMarket]);
    store.updateSpotCollaterals({
      slot: 11n,
      assets: [solCollateral, ethCollateral],
    });
    store.updatePrices({ "ETH-PERP": 3_000 }, { "ETH-PERP": 2_990 });
    http.release();
    const snapshot = await refreshing;
    expect(Object.keys(snapshot.paramsBySymbol)).toEqual([
      "SOL-PERP",
      "ETH-PERP",
    ]);
    expect(snapshot.spotCollaterals.map((spot) => spot.perpSymbol)).toEqual([
      "SOL-PERP",
      "ETH-PERP",
    ]);
  });

  it("applies a registry update while a market awaits its first price", async () => {
    const store = new MarginMarketParamsStore({
      client: {
        ...priceClient,
        collateral: {
          getAssets: async () => ({
            slot: 10n,
            assets: [
              solCollateral,
              {
                ...solCollateral,
                assetIndex: 0xfffe0002,
                symbol: "BONK",
                spot: { ...solCollateral.spot, perpAssetIndex: 2 },
              },
            ],
          }),
        },
      },
      priceSource: prices,
    });
    await store.refresh();
    store.updateMarkets([...mixedMarkets, ethMarket]);
    const { paramsBySymbol } = await store.getSnapshot();

    // Rebuilding every market's params used to throw on the unpriced
    // ETH-PERP, leaving BONK in the registry.
    store.updateSpotCollaterals({ slot: 11n, assets: [solCollateral] });
    const snapshot = await store.getSnapshot();
    expect(snapshot.spotCollaterals.map((spot) => spot.symbol)).toEqual([
      "SOL",
    ]);
    expect(snapshot.paramsBySymbol).toBe(paramsBySymbol);
  });
});

describe("exchange-backed margin client", () => {
  it("reads the live exchange snapshot on each refresh, not the first one", async () => {
    const bootstrap = {
      slot: 10n,
      markets: [],
      spotCollaterals: [],
    } as unknown as ExchangeSnapshotView;
    let live = bootstrap;
    const client = createExchangeMarginClient({
      ready: async () => bootstrap,
      snapshot: () => live,
    });

    live = {
      slot: 20n,
      markets: [
        {
          symbol: "SOL",
          assetId: 1,
          marketStatus: "active",
          tickSize: 1,
          baseLotsDecimals: 0,
          takerFee: 0,
          makerFee: 0,
          leverageTiers: [
            {
              maxLeverage: 2,
              maxSizeBaseLots: 1_000n,
              limitOrderRiskFactor: 60,
            },
          ],
          riskFactors: {
            maintenance: 50,
            backstop: 20,
            highRisk: 10,
            upnl: 100,
            upnlForWithdrawals: 1,
            cancelOrder: 70,
          },
          isolatedOnly: false,
        },
      ],
      spotCollaterals: [
        { assetIndex: 0xffffffff, symbol: "USDC", decimals: 6 },
      ],
    } as unknown as ExchangeSnapshotView;

    const markets = await client.markets.getMarkets();
    expect(markets.slot).toBe(20);
    expect(
      markets.markets.map((entry) => entry.leverageTiers[0]?.maxLeverage)
    ).toEqual([2]);
    const collateral = client.collateral as {
      getAssets(): Promise<{ slot?: bigint; assets: unknown[] }>;
    };
    const assets = await collateral.getAssets();
    expect(assets.slot).toBe(20n);
    expect(assets.assets).toHaveLength(1);
  });
});
