import { describe, expect, it, vi } from "vitest";
import type { MarketResponse } from "@/api/markets/types";
import { MarginMarketParamsStore } from "@/margin";
import { symbol } from "@/primitives/Symbol";
import type { MarketSummary } from "@/types";
import { createSpotCollateralStatsAdapter } from "@/ws/adapters/spot-collateral-stats/adapter";
import { createSpotCollateralStatsPlugin } from "@/ws/adapters/spot-collateral-stats/plugin";
import {
  spotCollateralStatsBalancesToUi,
  spotOraclePriceToUsd,
} from "@/ws/adapters/spot-collateral-stats/wire";
import type { WsClient } from "@/ws/types";

interface RecordedSub {
  key: string;
  subscription: Record<string, unknown>;
  onMessage: (message: unknown) => void;
}

const createMockWsClient = () => {
  const subscriptions: RecordedSub[] = [];
  const ws = {
    subscribe: (
      key: string,
      subscription: Record<string, unknown>,
      onMessage: (message: unknown) => void
    ) => {
      subscriptions.push({ key, subscription, onMessage });
      return () => undefined;
    },
  } as unknown as WsClient;
  return { ws, subscriptions };
};

const tokenAmount = { value: 0, decimals: 0, ui: "0" };
const solMarket: MarketSummary = {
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

describe("spotCollateralStats websocket adapter", () => {
  it.each([false, true])("parses future data (strict %s)", async (strict) => {
    const { ws, subscriptions } = createMockWsClient();
    const adapter = createSpotCollateralStatsAdapter(ws, undefined, strict);
    const stream = adapter();
    const next = stream[Symbol.asyncIterator]().next();

    expect(subscriptions[0]?.subscription).toEqual({
      type: "subscribe",
      subscription: { channel: "spotCollateralStats" },
    });

    subscriptions[0]!.onMessage({
      channel: "spotCollateralStats",
      slot: 382910445,
      slotIndex: 12,
      assets: [
        {
          assetIndex: 4294901760,
          symbol: "SOL",
          decimals: 9,
          perpAssetIndex: 1,
          maxGlobalBalance: "50000000000000",
          currGlobalBalance: "12345000000000",
          remainingGlobalBalance: "37655000000000",
          oraclePrice: null,
        },
        {
          assetIndex: 4294836225,
          symbol: "JitoSOL",
          decimals: 9,
          maxGlobalBalance: "10000000000000",
          currGlobalBalance: "2500000000000",
          remainingGlobalBalance: "7500000000000",
          oraclePrice: {
            ticks: "185420000",
            tickSize: "1",
            baseLotDecimals: 0,
            lastUpdateSlot: 382910440,
            lastUpdateTimestamp: 1733068800,
            staleThresholdSlots: 150,
            hardStaleMultiplier: 10,
          },
        },
      ],
      events: [
        {
          kind: "paramsChanged",
          assetIndex: 4294836225,
          symbol: "JitoSOL",
          slot: 382910445,
          slotIndex: 12,
          changes: [
            {
              field: "maxGlobalBalance",
              before: "5000000000000",
              after: "10000000000000",
            },
            {
              field: "futureParamField",
              before: 1,
              after: 2,
            },
          ],
        },
        {
          kind: "futureEventKind",
          assetIndex: 4294836225,
        },
      ],
    });

    await expect(next).resolves.toEqual({
      done: false,
      value: {
        slot: 382910445n,
        slotIndex: 12,
        assets: [
          {
            assetIndex: 4294901760,
            symbol: "SOL",
            decimals: 9,
            perpAssetIndex: 1,
            maxGlobalBalance: 50_000_000_000_000n,
            currGlobalBalance: 12_345_000_000_000n,
            remainingGlobalBalance: 37_655_000_000_000n,
            oraclePrice: null,
          },
          {
            assetIndex: 4294836225,
            symbol: "JitoSOL",
            decimals: 9,
            maxGlobalBalance: 10_000_000_000_000n,
            currGlobalBalance: 2_500_000_000_000n,
            remainingGlobalBalance: 7_500_000_000_000n,
            oraclePrice: {
              ticks: 185_420_000n,
              tickSize: 1n,
              baseLotDecimals: 0,
              lastUpdateSlot: 382910440n,
              lastUpdateTimestamp: 1733068800n,
              staleThresholdSlots: 150n,
              hardStaleMultiplier: 10,
            },
          },
        ],
        events: [
          {
            kind: "paramsChanged",
            assetIndex: 4294836225,
            symbol: "JitoSOL",
            slot: 382910445n,
            slotIndex: 12,
            changes: [
              {
                field: "maxGlobalBalance",
                before: 5_000_000_000_000n,
                after: 10_000_000_000_000n,
              },
              {
                field: "futureParamField",
                before: 1,
                after: 2,
              },
            ],
          },
          {
            kind: "futureEventKind",
            assetIndex: 4294836225,
          },
        ],
      },
    });
  });

  it("routes spotCollateralStats frames through its plugin", async () => {
    const plugin = createSpotCollateralStatsPlugin();
    const onMsg = vi.fn();
    const registry = new Map([["spotCollateralStats", { onMsg }]]);

    const frame = {
      channel: "spotCollateralStats",
      slot: 100,
      slotIndex: 0,
      assets: [],
    };
    expect(plugin.validate(frame)).toBe(true);
    await plugin.handle(frame, registry);
    expect(onMsg).toHaveBeenCalledWith(frame);
  });

  it("keeps the latest collateral values across stream batches and registry refreshes", async () => {
    let registrySlot = 10n;
    let minMarginDiscountBps = 500;
    const store = new MarginMarketParamsStore({
      client: {
        markets: {
          async getMarkets() {
            return { slot: 10, markets: [solMarket] };
          },
          async getMarket() {
            return {
              slot: 10,
              market: {
                markPrice: { price: 100, slot: 10 },
                spotPrice: { price: 100, slot: 10 },
              },
            } as unknown as MarketResponse;
          },
        },
        collateral: {
          async getAssets() {
            return {
              slot: registrySlot,
              assets: [
                {
                  assetIndex: 0xfffe0001,
                  symbol: "JitoSOL",
                  decimals: 9,
                  spot: {
                    isActive: true,
                    maxPerTraderBalance: 1_000_000_000_000n,
                    maxGlobalBalance: 10_000_000_000_000n,
                    currGlobalBalance: 1_000_000_000_000n,
                    minMarginDiscountBps,
                    maxMarginDiscountBps: 1_000,
                    maxLiquidationDiscountBps: 1_000,
                    minLiquidationSlippageBps: 100,
                    maxLiquidationSize: 1_000_000_000n,
                    oraclePrice: {
                      ticks: 170_000_000n,
                      tickSize: 1n,
                      baseLotDecimals: 0,
                      lastUpdateSlot: registrySlot,
                    },
                  },
                },
              ],
            };
          },
        },
      },
    });

    await store.refresh();
    const latest = {
      slot: 15n,
      slotIndex: 1,
      assets: [
        {
          assetIndex: 0xfffe0001,
          symbol: "JitoSOL",
          decimals: 9,
          maxGlobalBalance: 20_000_000_000_000n,
          currGlobalBalance: 3_000_000_000_000n,
          remainingGlobalBalance: 17_000_000_000_000n,
          oraclePrice: {
            ticks: 185_420_000n,
            tickSize: 1n,
            baseLotDecimals: 0,
            lastUpdateSlot: 14n,
            staleThresholdSlots: 150n,
            hardStaleMultiplier: 10,
          },
        },
      ],
    };
    store.updateSpotCollateralStats(latest);

    store.updateSpotCollateralStats({
      ...latest,
      slotIndex: 0,
      assets: [
        {
          ...latest.assets[0]!,
          maxGlobalBalance: 11_000_000_000_000n,
          currGlobalBalance: 2_000_000_000_000n,
          oraclePrice: {
            ticks: 171_000_000n,
            tickSize: 1n,
            baseLotDecimals: 0,
          },
        },
      ],
    });
    expect((await store.getSnapshot()).spotCollaterals[0]).toMatchObject({
      maxGlobalBalance: 20_000_000_000_000n,
      currGlobalBalance: 3_000_000_000_000n,
      oraclePrice: { ticks: 185_420_000n },
    });

    registrySlot = 14n;
    minMarginDiscountBps = 600;
    const snapshot = await store.refresh();
    expect(snapshot.spotCollaterals[0]).toMatchObject({
      minMarginDiscountBps: 600,
      maxGlobalBalance: 20_000_000_000_000n,
      currGlobalBalance: 3_000_000_000_000n,
      oraclePrice: {
        ticks: 185_420_000n,
        tickSize: 1n,
        baseLotDecimals: 0,
      },
    });

    const slotlessRegistry = {
      assets: [
        {
          assetIndex: 0xfffe0001,
          symbol: "JitoSOL",
          decimals: 9,
          spot: {
            isActive: true,
            maxPerTraderBalance: 1_000_000_000_000n,
            maxGlobalBalance: 10_000_000_000_000n,
            currGlobalBalance: 1_000_000_000_000n,
            minMarginDiscountBps: 500,
            maxMarginDiscountBps: 1_000,
            maxLiquidationDiscountBps: 1_000,
            minLiquidationSlippageBps: 100,
            maxLiquidationSize: 1_000_000_000n,
            oraclePrice: {
              ticks: 199_000_000n,
              lastUpdateSlot: 13n,
              tickSize: 1n,
              baseLotDecimals: 0,
            },
          },
        },
      ],
    };
    // A slotless registry cannot be ordered against the stats batch at slot
    // 15, so its older balances must not rewind the batch's balances.
    store.updateSpotCollaterals(slotlessRegistry);
    expect((await store.getSnapshot()).spotCollaterals[0]).toMatchObject({
      minMarginDiscountBps: 500,
      maxGlobalBalance: 20_000_000_000_000n,
      currGlobalBalance: 3_000_000_000_000n,
      oraclePrice: { ticks: 185_420_000n },
    });

    slotlessRegistry.assets[0]!.spot.oraclePrice.lastUpdateSlot = 15n;
    store.updateSpotCollaterals(slotlessRegistry);
    store.updateSpotCollateralStats({
      ...latest,
      slotIndex: 2,
    });
    expect((await store.getSnapshot()).spotCollaterals[0]).toMatchObject({
      currGlobalBalance: 3_000_000_000_000n,
      oraclePrice: { ticks: 199_000_000n },
    });

    registrySlot = 16n;
    await store.refresh();
    store.updateSpotCollateralStats({
      ...latest,
      slotIndex: 3,
    });
    expect((await store.getSnapshot()).spotCollaterals[0]).toMatchObject({
      maxGlobalBalance: 10_000_000_000_000n,
      currGlobalBalance: 1_000_000_000_000n,
      oraclePrice: { ticks: 170_000_000n },
    });
  });

  it("converts spot oracle prices and native balances to UI/USD units", () => {
    expect(
      spotOraclePriceToUsd({
        ticks: 185_420_000n,
        tickSize: 1n,
        baseLotDecimals: 0,
      })
    ).toBe(185.42);
    expect(
      spotOraclePriceToUsd({
        ticks: 185_420n,
        tickSize: 10n,
        baseLotDecimals: 2,
      })
    ).toBe(185.42);
    expect(
      spotCollateralStatsBalancesToUi({
        decimals: 9,
        maxGlobalBalance: 10_000_000_000_000n,
        currGlobalBalance: 2_500_000_000_000n,
        remainingGlobalBalance: 7_500_000_000_000n,
      })
    ).toEqual({
      maxGlobalBalance: 10_000,
      currGlobalBalance: 2_500,
      remainingGlobalBalance: 7_500,
    });
  });
});
