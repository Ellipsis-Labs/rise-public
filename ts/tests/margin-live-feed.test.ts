import { describe, expect, it } from "vitest";
import type { ExchangeSnapshotView } from "@/api/exchange/types";
import type {
  LatestMarketsStatsResponse,
  MarketResponse,
} from "@/api/markets/types";
import { createPhoenixClient } from "@/client";
import type { TraderStateSnapshotResponse } from "@/api/traders/traderState";
import {
  connectMulticollateralMarginFeed,
  MarginMarketParamsStore,
  type SpotCollateralParams,
} from "@/margin";
import { symbol } from "@/primitives/Symbol";
import type { MarketSummary } from "@/types";
import { ExchangeCacheSequenceError } from "@/exchange-cache/store";
import {
  tagStreamConnection,
  trackLiveStreamConnection,
} from "@/internal/_streamConnection";
import type { ExchangeMsg } from "@/ws/adapters/exchange";
import type { MarketStatsV2Update } from "@/ws/adapters/market-stats-v2";
import type { SpotCollateralStatsUpdate } from "@/ws/adapters/spot-collateral-stats/wire";
import type { TraderStateUpdate } from "@/ws/adapters/trader-state";

const NATIVE_SOL = 0xffff0000;
const tokenAmount = { value: 0, decimals: 0, ui: "0" };

// One base lot is one SOL and a tick is one quote lot, so a price of $P is
// P * 1_000_000 ticks.
const solMarket: MarketSummary = {
  symbol: symbol("SOL"),
  assetId: 1,
  marketStatus: "active",
  units: { tickSizeInQuoteLotsPerBaseLot: 1, baseLotsDecimals: 0 },
  fees: { takerFeeMicro: 0, makerFeeMicro: 0 },
  openInterest: tokenAmount,
  openInterestCap: tokenAmount,
  leverageTiers: [
    { maxLeverage: 10, maxSizeBaseLots: 1_000, limitOrderRiskFactor: 6_000 },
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
    upnlForWithdrawals: 10_000,
    cancelOrder: 7_000,
  },
  isolatedOnly: false,
};

const traderSnapshot: TraderStateSnapshotResponse = {
  authority: "authority-1",
  traderPdaIndex: 0,
  slot: 10,
  slotIndex: 0,
  snapshot: {
    version: 1,
    subaccounts: [
      {
        subaccountIndex: 0,
        sequence: 1,
        collateral: "1000000",
        positions: [],
        orders: [],
        splines: [],
        triggers: [],
      },
      {
        subaccountIndex: 3,
        sequence: 1,
        collateral: "50000000",
        // 1 SOL of spot collateral in the isolated subaccount.
        spotCollaterals: [
          {
            assetIndex: NATIVE_SOL,
            symbol: "SOL",
            balance: "1000000000",
            decimals: 9,
          },
        ],
        positions: [
          {
            symbol: "SOL",
            positionSequenceNumber: "1",
            basePositionLots: "1",
            entryPriceTicks: "100000000",
            virtualQuotePositionLots: "-100000000",
            unsettledFundingQuoteLots: "0",
            accumulatedFundingQuoteLots: "0",
            takeProfitTriggers: [],
            stopLossTriggers: [],
            conditionalTakeProfitTriggers: [],
            conditionalStopLossTriggers: [],
          },
        ],
        orders: [],
        splines: [],
        triggers: [],
      },
    ],
  },
} as unknown as TraderStateSnapshotResponse;

/** An async-iterable port fed by `push`, ending when its signal aborts. */
const pushPort = <T>() => {
  const queue: T[] = [];
  let wake: (() => void) | null = null;
  const port = async function* (...args: unknown[]): AsyncIterable<T> {
    const signal = args.find(
      (arg): arg is AbortSignal => arg instanceof AbortSignal
    );
    while (!signal?.aborted) {
      if (queue.length === 0) {
        await new Promise<void>((resolve) => {
          wake = resolve;
          signal?.addEventListener("abort", () => resolve(), { once: true });
        });
      }
      while (queue.length > 0) yield queue.shift()!;
    }
  };
  return {
    port,
    push: (value: T) => {
      queue.push(value);
      wake?.();
      wake = null;
    },
  };
};

/** The live `traderState` baseline matching `traderSnapshot`. */
const traderStateBaseline = (): TraderStateUpdate =>
  ({
    authority: traderSnapshot.authority,
    traderPdaIndex: traderSnapshot.traderPdaIndex,
    slot: BigInt(traderSnapshot.slot),
    messageType: "snapshot",
    subaccounts: traderSnapshot.snapshot.subaccounts,
    deltas: [],
  }) as unknown as TraderStateUpdate;

/** A `traderState` port that has already queued its live baseline. */
const liveTraderState = () => {
  const stream = pushPort<TraderStateUpdate>();
  stream.push(traderStateBaseline());
  return stream;
};

const statsUpdate = (priceUsd: number): MarketStatsV2Update =>
  ({
    stats: [
      {
        symbol: "SOL",
        stats: { markPrice: priceUsd, oraclePrice: priceUsd },
      },
    ],
  }) as unknown as MarketStatsV2Update;

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("connectMulticollateralMarginFeed", () => {
  it("values every subaccount at stream prices, including prices that arrive before market params load", async () => {
    let releaseMarkets!: () => void;
    const marketsLoaded = new Promise<void>((resolve) => {
      releaseMarkets = resolve;
    });
    const paramsStore = new MarginMarketParamsStore({
      client: {
        markets: {
          async getMarkets() {
            await marketsLoaded;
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
              assets: [
                {
                  assetIndex: NATIVE_SOL,
                  symbol: "SOL",
                  decimals: 9,
                  spot: {
                    isActive: true,
                    perpAssetIndex: 1,
                    maxPerTraderBalance: 1_000_000_000_000n,
                    maxGlobalBalance: 1_000_000_000_000n,
                    currGlobalBalance: 0n,
                    minMarginDiscountBps: 0,
                    maxMarginDiscountBps: 0,
                    maxLiquidationDiscountBps: 0,
                    minLiquidationSlippageBps: 0,
                    maxLiquidationSize: 0n,
                  },
                },
              ],
            };
          },
        },
      },
    });
    const marketStats = pushPort<MarketStatsV2Update>();
    const traderStream = liveTraderState();
    const errors: unknown[] = [];
    const subscribedSelectors: unknown[] = [];

    const feed = connectMulticollateralMarginFeed({
      ws: {
        marketStatsV2: (selector, signal) => {
          subscribedSelectors.push(selector);
          return marketStats.port(selector, signal);
        },
        traderState: traderStream.port,
      },
      traderStateApi: { getTraderStateSnapshot: async () => traderSnapshot },
      paramsStore,
      authority: "authority-1",
      onError: (error) => errors.push(error),
    });
    try {
      marketStats.push(statsUpdate(110));
      await flush();
      releaseMarkets();
      await feed.ready();

      // A symbol filter would leave markets the trader later touches, and
      // spot collateral priced by other perp markets, without live prices.
      expect(subscribedSelectors).toEqual([undefined]);
      expect(feed.subaccountIndices()).toEqual([0, 3]);
      expect(
        feed.getSubaccountMargin(0)?.margin.collateralBalanceQuoteLots
      ).toBe("1000000");
      const isolated = feed.getSubaccountMargin(3);
      // Long 1 SOL from $100, marked at $110.
      expect(isolated?.margin.unrealizedPnlQuoteLots).toBe("10000000");
      // 1 SOL of collateral at the $110 index price.
      expect(isolated?.margin.spotCollateralNotionalQuoteLots).toBe(
        "110000000"
      );
      expect(feed.getSubaccountLiquidationPrices(3)?.positions).toHaveLength(1);

      const updates: string[] = [];
      feed.onUpdate((source) => updates.push(source));
      marketStats.push(statsUpdate(120));
      await flush();
      expect(updates).toContain("params");
      expect(feed.getSubaccountMargin(3)?.margin.unrealizedPnlQuoteLots).toBe(
        "20000000"
      );
      expect(errors).toEqual([]);
    } finally {
      feed.close();
    }
  });

  it("keeps live spotCollateralStats balances when an unrelated exchange delta arrives", async () => {
    const JITO = 0xfffe0001;
    const jitoAsset = (currGlobalBalance: bigint) => ({
      assetIndex: JITO,
      symbol: "JitoSOL",
      decimals: 9,
      spot: {
        isActive: true,
        maxPerTraderBalance: 1_000_000_000_000n,
        maxGlobalBalance: 10_000_000_000_000n,
        currGlobalBalance,
        minMarginDiscountBps: 500,
        maxMarginDiscountBps: 1_000,
        maxLiquidationDiscountBps: 1_000,
        minLiquidationSlippageBps: 100,
        maxLiquidationSize: 1_000_000_000n,
        oraclePrice: {
          ticks: 100_000_000n,
          tickSize: 1n,
          baseLotDecimals: 0,
          lastUpdateSlot: 10n,
        },
      },
    });
    const paramsStore = new MarginMarketParamsStore({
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
            return { slot: 10n, assets: [jitoAsset(1_000_000_000n)] };
          },
        },
      },
    });
    const exchangeStream = pushPort<ExchangeMsg>();
    const spotStats = pushPort<SpotCollateralStatsUpdate>();
    const errors: unknown[] = [];
    const feed = connectMulticollateralMarginFeed({
      ws: {
        marketStatsV2: pushPort<MarketStatsV2Update>().port,
        traderState: liveTraderState().port,
        spotCollateralStats: spotStats.port,
        exchange: (signal) =>
          Object.assign(exchangeStream.port(signal), { refresh: () => {} }),
      },
      traderStateApi: { getTraderStateSnapshot: async () => traderSnapshot },
      paramsStore,
      authority: "authority-1",
      onError: (error) => errors.push(error),
    });
    const jitoParams = () =>
      feed.params()?.spotCollaterals.find((spot) => spot.assetIndex === JITO);
    try {
      await feed.ready();
      exchangeStream.push({
        channel: "exchange",
        messageType: "snapshot",
        version: 1,
        sequenceNumber: 1n,
        slot: 11n,
        slotIndex: 0,
        reason: "snapshot",
        exchange: {
          globalTraderIndex: [],
          activeTraderBuffer: [],
          exchangeStatusBits: 129,
          exchangeStatusFeatures: ["initialized", "active"],
          runningState: "active",
          active: true,
          gated: false,
          withdrawalsAvailable: true,
        },
        markets: [],
        spotCollaterals: [jitoAsset(1_000_000_000n)],
      } as unknown as ExchangeMsg);
      await flush();
      spotStats.push({
        slot: 12n,
        slotIndex: 0,
        assets: [
          {
            assetIndex: JITO,
            symbol: "JitoSOL",
            decimals: 9,
            maxGlobalBalance: 10_000_000_000_000n,
            currGlobalBalance: 5_000_000_000n,
            remainingGlobalBalance: 9_995_000_000_000n,
          },
        ],
      });
      await flush();
      expect(jitoParams()?.currGlobalBalance).toBe(5_000_000_000n);

      // The cached registry still carries the snapshot's balance; a delta that
      // does not touch it must not replay it over the newer stream value.
      exchangeStream.push({
        channel: "exchange",
        messageType: "delta",
        version: 1,
        sequenceNumber: 2n,
        slot: 13n,
        slotIndex: 0,
        ops: [{ kind: "unknown", originalKind: "future", payload: {} }],
      });
      await flush();
      expect(jitoParams()?.currGlobalBalance).toBe(5_000_000_000n);
      expect(errors).toEqual([]);
    } finally {
      feed.close();
    }
  });

  describe("stream updates", () => {
    const btcMarket: MarketSummary = {
      ...solMarket,
      symbol: symbol("BTC"),
      assetId: 2,
    };
    const priceStore = (markets: MarketSummary[] = [solMarket]) =>
      new MarginMarketParamsStore({
        client: {
          markets: {
            async getMarkets() {
              return { slot: 10, markets };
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
                slot: 10n,
                assets: [
                  {
                    assetIndex: NATIVE_SOL,
                    symbol: "SOL",
                    decimals: 9,
                    spot: {
                      isActive: true,
                      perpAssetIndex: 1,
                      maxPerTraderBalance: 1_000_000_000_000n,
                      maxGlobalBalance: 1_000_000_000_000n,
                      currGlobalBalance: 0n,
                      minMarginDiscountBps: 0,
                      maxMarginDiscountBps: 0,
                      maxLiquidationDiscountBps: 0,
                      minLiquidationSlippageBps: 0,
                      maxLiquidationSize: 0n,
                    },
                  },
                ],
              };
            },
          },
        },
      });
    const waitUntil = async (predicate: () => boolean): Promise<void> => {
      for (let i = 0; i < 50 && !predicate(); i += 1) await flush();
      expect(predicate()).toBe(true);
    };
    // The exchange-stream view of `solMarket` at the given max leverage.
    const exchangeSolMarket = (maxLeverage: number) => ({
      symbol: "SOL",
      assetId: 1,
      marketStatus: "active",
      marketPubkey: "sol-market",
      tickSize: 1,
      baseLotsDecimals: 0,
      takerFee: 0,
      makerFee: 0,
      leverageTiers: [
        { maxLeverage, maxSizeBaseLots: 1_000n, limitOrderRiskFactor: 60 },
      ],
      riskFactors: {
        maintenance: 50,
        backstop: 20,
        highRisk: 10,
        upnl: 100,
        upnlForWithdrawals: 100,
        cancelOrder: 70,
      },
      isolatedOnly: false,
    });
    const exchangeSnapshot = (sequenceNumber: bigint): ExchangeMsg =>
      ({
        channel: "exchange",
        messageType: "snapshot",
        version: 1,
        sequenceNumber,
        slot: 11n,
        slotIndex: 0,
        reason: "snapshot",
        exchange: {
          globalTraderIndex: [],
          activeTraderBuffer: [],
          exchangeStatusBits: 129,
          exchangeStatusFeatures: ["initialized", "active"],
          runningState: "active",
          active: true,
          gated: false,
          withdrawalsAvailable: true,
        },
        markets: [exchangeSolMarket(10)],
      }) as unknown as ExchangeMsg;
    const unknownDelta = (sequenceNumber: bigint): ExchangeMsg => ({
      channel: "exchange",
      messageType: "delta",
      version: 1,
      sequenceNumber,
      slot: 12n,
      slotIndex: 0,
      ops: [{ kind: "unknown", originalKind: "future", payload: {} }],
    });

    it("applies an exchange leverage-tier update to margin immediately", async () => {
      const exchangeStream = pushPort<ExchangeMsg>();
      const errors: unknown[] = [];
      const feed = connectMulticollateralMarginFeed({
        ws: {
          marketStatsV2: pushPort<MarketStatsV2Update>().port,
          traderState: liveTraderState().port,
          exchange: (signal) =>
            Object.assign(exchangeStream.port(signal), { refresh: () => {} }),
        },
        traderStateApi: { getTraderStateSnapshot: async () => traderSnapshot },
        paramsStore: priceStore(),
        authority: "authority-1",
        onError: (error) => errors.push(error),
      });
      try {
        await feed.ready();
        exchangeStream.push(exchangeSnapshot(1n));
        await flush();
        // 1 SOL at $100: 10x needs $10 of initial margin.
        expect(feed.getSubaccountMargin(3)?.margin.initialMarginQuoteLots).toBe(
          "10000000"
        );

        exchangeStream.push({
          channel: "exchange",
          messageType: "delta",
          version: 1,
          sequenceNumber: 2n,
          slot: 12n,
          slotIndex: 0,
          ops: [
            {
              kind: "marketParameterUpdated",
              symbol: "SOL",
              update: {
                kind: "leverageTiersUpdated",
                previous: exchangeSolMarket(10).leverageTiers,
                new: exchangeSolMarket(2).leverageTiers,
              },
            },
          ],
        } as unknown as ExchangeMsg);
        await flush();
        // 2x needs $50.
        expect(feed.getSubaccountMargin(3)?.margin.initialMarginQuoteLots).toBe(
          "50000000"
        );
        expect(errors).toEqual([]);
      } finally {
        feed.close();
      }
    });

    it("refreshes the exchange stream once per sequence gap until its snapshot arrives", async () => {
      const exchangeStream = pushPort<ExchangeMsg>();
      let refreshes = 0;
      const errors: unknown[] = [];
      const feed = connectMulticollateralMarginFeed({
        ws: {
          marketStatsV2: pushPort<MarketStatsV2Update>().port,
          traderState: liveTraderState().port,
          exchange: (signal) =>
            Object.assign(exchangeStream.port(signal), {
              refresh: () => {
                refreshes += 1;
              },
            }),
        },
        traderStateApi: { getTraderStateSnapshot: async () => traderSnapshot },
        paramsStore: priceStore(),
        authority: "authority-1",
        onError: (error) => errors.push(error),
      });
      try {
        await feed.ready();
        exchangeStream.push(exchangeSnapshot(1n));
        exchangeStream.push(unknownDelta(5n));
        exchangeStream.push(unknownDelta(6n));
        exchangeStream.push(unknownDelta(7n));
        await flush();
        expect(refreshes).toBe(1);
        expect(errors).toHaveLength(1);
        expect(errors[0]).toBeInstanceOf(ExchangeCacheSequenceError);
        expect(feed.unhealthyStreams()).toContain("exchange");

        exchangeStream.push(exchangeSnapshot(10n));
        await flush();
        expect(feed.unhealthyStreams()).not.toContain("exchange");
        exchangeStream.push(unknownDelta(12n));
        await flush();
        expect(refreshes).toBe(2);
      } finally {
        feed.close();
      }
    });

    it("reports a failed marketStatsV2 stream as unhealthy and recovers on resubscribe", async () => {
      const retried = pushPort<MarketStatsV2Update>();
      let subscriptions = 0;
      const errors: unknown[] = [];
      const feed = connectMulticollateralMarginFeed({
        ws: {
          marketStatsV2: (selector, signal) => {
            subscriptions += 1;
            if (subscriptions === 1) {
              return (async function* () {
                yield statsUpdate(110);
                throw new Error("socket closed");
              })();
            }
            return retried.port(selector, signal);
          },
          traderState: liveTraderState().port,
        },
        traderStateApi: { getTraderStateSnapshot: async () => traderSnapshot },
        paramsStore: priceStore(),
        authority: "authority-1",
        onError: (error) => errors.push(error),
        streamRetry: { initialDelayMs: 0 },
      });
      try {
        await feed.ready();
        await waitUntil(() => subscriptions === 2);
        expect(errors).toEqual([new Error("socket closed")]);
        expect(feed.isHealthy()).toBe(false);
        expect(feed.unhealthyStreams()).toEqual(["marketStatsV2"]);

        retried.push(statsUpdate(120));
        await waitUntil(() => feed.isHealthy());
        expect(feed.getSubaccountMargin(3)?.margin.unrealizedPnlQuoteLots).toBe(
          "20000000"
        );
      } finally {
        feed.close();
      }
    });

    it("reports a dropped marketStatsV2 socket as unhealthy until the new connection delivers a baseline", async () => {
      const marketStats = pushPort<MarketStatsV2Update>();
      let disconnect: (() => void) | undefined;
      // The transport's socket, as `createUpdateStream` counts them.
      let liveConnection = 0;
      const drop = (): void => {
        disconnect?.();
        liveConnection += 1;
      };
      const feed = connectMulticollateralMarginFeed({
        ws: {
          marketStatsV2: (selector, signal) =>
            trackLiveStreamConnection(
              Object.assign(marketStats.port(selector, signal), {
                onTransportDisconnect: (listener: () => void) => {
                  disconnect = listener;
                  return () => {
                    disconnect = undefined;
                  };
                },
              }),
              () => liveConnection
            ),
          traderState: liveTraderState().port,
        },
        traderStateApi: { getTraderStateSnapshot: async () => traderSnapshot },
        paramsStore: priceStore(),
        authority: "authority-1",
      });
      const health: string[] = [];
      feed.onUpdate((source) => {
        if (source === "health") health.push(String(feed.isHealthy()));
      });
      try {
        await feed.ready();
        marketStats.push(tagStreamConnection(statsUpdate(110), 0));
        await waitUntil(() => feed.isHealthy());

        // The stream stays open across the drop, so nothing else reports it.
        drop();
        expect(feed.isHealthy()).toBe(false);
        expect(feed.unhealthyStreams()).toEqual(["marketStatsV2"]);
        expect(health.at(-1)).toBe("false");

        // A frame the old socket queued before it dropped is not a baseline
        // from the new connection.
        marketStats.push(tagStreamConnection(statsUpdate(115), 0));
        await flush();
        expect(feed.isHealthy()).toBe(false);

        // Connection 1 queues a baseline and drops before the feed reads it,
        // so the feed never saw a frame from connection 1 before the drop.
        marketStats.push(tagStreamConnection(statsUpdate(118), 1));
        drop();
        await flush();
        expect(feed.isHealthy()).toBe(false);

        marketStats.push(tagStreamConnection(statsUpdate(120), 2));
        await waitUntil(() => feed.isHealthy());
        expect(feed.unhealthyStreams()).toEqual([]);
      } finally {
        feed.close();
      }
    });

    it("reports a dropped traderState socket as unhealthy while every price stream stays live", async () => {
      const marketStats = pushPort<MarketStatsV2Update>();
      const spotStats = pushPort<SpotCollateralStatsUpdate>();
      const exchangeStream = pushPort<ExchangeMsg>();
      const traderStream = pushPort<TraderStateUpdate>();
      let disconnect: (() => void) | undefined;
      let liveConnection = 0;
      const feed = connectMulticollateralMarginFeed({
        ws: {
          marketStatsV2: marketStats.port,
          spotCollateralStats: spotStats.port,
          exchange: (signal) =>
            Object.assign(exchangeStream.port(signal), { refresh: () => {} }),
          traderState: (...args) =>
            trackLiveStreamConnection(
              Object.assign(traderStream.port(...args), {
                onTransportDisconnect: (listener: () => void) => {
                  disconnect = listener;
                  return () => {
                    disconnect = undefined;
                  };
                },
              }),
              () => liveConnection
            ),
        },
        traderStateApi: { getTraderStateSnapshot: async () => traderSnapshot },
        paramsStore: priceStore(),
        authority: "authority-1",
      });
      const health: string[] = [];
      feed.onUpdate((source) => {
        if (source === "health") health.push(String(feed.isHealthy()));
      });
      try {
        await feed.ready();
        marketStats.push(statsUpdate(110));
        spotStats.push({ slot: 11n, slotIndex: 0, assets: [] });
        exchangeStream.push(exchangeSnapshot(1n));
        await flush();
        // The trader stream has not sent its live baseline yet.
        expect(feed.isHealthy()).toBe(false);
        expect(feed.unhealthyStreams()).toEqual(["traderState"]);

        traderStream.push(tagStreamConnection(traderStateBaseline(), 0));
        await waitUntil(() => feed.isHealthy());
        expect(health.at(-1)).toBe("true");
        const margin = feed.getSubaccountMargin(3);

        disconnect?.();
        liveConnection += 1;
        expect(feed.isHealthy()).toBe(false);
        expect(feed.unhealthyStreams()).toEqual(["traderState"]);
        expect(health.at(-1)).toBe("false");
        // A health change alone does not invalidate cached margins.
        expect(feed.getSubaccountMargin(3)).toBe(margin);

        traderStream.push(tagStreamConnection(traderStateBaseline(), 1));
        await waitUntil(() => feed.isHealthy());
        expect(feed.unhealthyStreams()).toEqual([]);
        expect(health.slice(-2)).toEqual(["false", "true"]);
      } finally {
        feed.close();
      }
    });

    // A delta the dropped socket had queued reached the manager after the
    // drop, set trader state live again, and the feed reported healthy
    // margins from balances no reconnected snapshot had confirmed.
    it("keeps a dropped traderState socket unhealthy until the new connection's snapshot", async () => {
      const marketStats = pushPort<MarketStatsV2Update>();
      const traderStream = pushPort<TraderStateUpdate>();
      let disconnect: (() => void) | undefined;
      let liveConnection = 0;
      const feed = connectMulticollateralMarginFeed({
        ws: {
          marketStatsV2: marketStats.port,
          traderState: (...args) =>
            trackLiveStreamConnection(
              Object.assign(traderStream.port(...args), {
                onTransportDisconnect: (listener: () => void) => {
                  disconnect = listener;
                  return () => {
                    disconnect = undefined;
                  };
                },
              }),
              () => liveConnection
            ),
        },
        traderStateApi: { getTraderStateSnapshot: async () => traderSnapshot },
        paramsStore: priceStore(),
        authority: "authority-1",
      });
      const collateralDelta = (collateral: string): TraderStateUpdate =>
        ({
          authority: "authority-1",
          traderPdaIndex: 0,
          slot: 12n,
          messageType: "delta",
          version: 1,
          subaccounts: [],
          deltas: [
            {
              subaccountIndex: 0,
              sequence: 2,
              collateral,
              positions: [],
              orders: [],
              splines: [],
              triggers: [],
              tradeHistory: [],
              orderHistory: [],
            },
          ],
        }) as unknown as TraderStateUpdate;
      const crossCollateral = () =>
        feed.getSubaccountMargin(0)?.margin.collateralBalanceQuoteLots;
      try {
        await feed.ready();
        marketStats.push(statsUpdate(110));
        traderStream.push(tagStreamConnection(traderStateBaseline(), 0));
        await waitUntil(() => feed.isHealthy());

        disconnect?.();
        liveConnection += 1;
        // One delta tagged by the dropped socket, one from a transport that
        // cannot say which socket sent it.
        traderStream.push(tagStreamConnection(collateralDelta("2000000"), 0));
        traderStream.push(collateralDelta("3000000"));
        await flush();
        await flush();
        expect(feed.isHealthy()).toBe(false);
        expect(feed.unhealthyStreams()).toEqual(["traderState"]);
        expect(crossCollateral()).toBe("1000000");

        traderStream.push(tagStreamConnection(traderStateBaseline(), 1));
        await waitUntil(() => feed.isHealthy());
        expect(crossCollateral()).toBe("1000000");
      } finally {
        feed.close();
      }
    });

    it("reopens a disconnect-aware stream without connection ids so a frame queued before the drop cannot restore health", async () => {
      const queued: MarketStatsV2Update[] = [];
      let opens = 0;
      let disconnect: (() => void) | undefined;
      const reopened = pushPort<MarketStatsV2Update>();
      const feed = connectMulticollateralMarginFeed({
        ws: {
          marketStatsV2: (selector, signal) => {
            opens += 1;
            const values =
              opens === 1
                ? (async function* () {
                    // Delivers one baseline, then holds a frame the old
                    // socket queued until the feed asks for it.
                    yield statsUpdate(110);
                    await new Promise<void>((resolve) => {
                      waitForQueued = resolve;
                    });
                    yield* queued;
                  })()
                : reopened.port(selector, signal);
            return Object.assign(values, {
              onTransportDisconnect: (listener: () => void) => {
                disconnect = listener;
                return () => {
                  disconnect = undefined;
                };
              },
            });
          },
          traderState: liveTraderState().port,
        },
        traderStateApi: { getTraderStateSnapshot: async () => traderSnapshot },
        paramsStore: priceStore(),
        authority: "authority-1",
        streamRetry: { initialDelayMs: 60_000 },
      });
      let waitForQueued: (() => void) | undefined;
      try {
        await feed.ready();
        await waitUntil(() => feed.isHealthy());

        queued.push(statsUpdate(115));
        disconnect?.();
        waitForQueued?.();
        await flush();
        expect(feed.isHealthy()).toBe(false);
        // Reopened at once, not after the retry backoff.
        await waitUntil(() => opens === 2);
        expect(feed.isHealthy()).toBe(false);
        expect(feed.getSubaccountMargin(3)?.margin.unrealizedPnlQuoteLots).toBe(
          "10000000"
        );

        reopened.push(statsUpdate(120));
        await waitUntil(() => feed.isHealthy());
      } finally {
        feed.close();
      }
    });

    it("reopens a disconnect-aware stream without connection ids when the old iterator never yields again", async () => {
      let opens = 0;
      let disconnect: (() => void) | undefined;
      const reopened = pushPort<MarketStatsV2Update>();
      const feed = connectMulticollateralMarginFeed({
        ws: {
          marketStatsV2: (selector, signal) => {
            opens += 1;
            const values =
              opens === 1
                ? (async function* () {
                    yield statsUpdate(110);
                    // The dropped socket stays silent and ignores abort.
                    await new Promise<never>(() => undefined);
                  })()
                : reopened.port(selector, signal);
            return Object.assign(values, {
              onTransportDisconnect: (listener: () => void) => {
                disconnect = listener;
                return () => {
                  disconnect = undefined;
                };
              },
            });
          },
          traderState: liveTraderState().port,
        },
        traderStateApi: { getTraderStateSnapshot: async () => traderSnapshot },
        paramsStore: priceStore(),
        authority: "authority-1",
        streamRetry: { initialDelayMs: 60_000 },
      });
      try {
        await feed.ready();
        await waitUntil(() => feed.isHealthy());

        disconnect?.();
        await waitUntil(() => opens === 2);
        expect(feed.isHealthy()).toBe(false);

        reopened.push(statsUpdate(120));
        await waitUntil(() => feed.isHealthy());
      } finally {
        feed.close();
      }
    });

    // A funding-only tick left prices unchanged, which the params store
    // drops, so margin kept the trader snapshot's unsettled funding.
    it("moves unsettled funding on a funding-only tick from the trader snapshot value", async () => {
      const marketStats = pushPort<MarketStatsV2Update>();
      const feed = connectMulticollateralMarginFeed({
        ws: {
          marketStatsV2: marketStats.port,
          traderState: liveTraderState().port,
        },
        traderStateApi: { getTraderStateSnapshot: async () => traderSnapshot },
        paramsStore: priceStore(),
        authority: "authority-1",
      });
      const withFunding = (cumulativeFunding: string): MarketStatsV2Update =>
        ({
          stats: [
            {
              symbol: "SOL",
              stats: {
                markPrice: 100,
                oraclePrice: 100,
                cumulativeFundingQuoteLotsPerBaseLot: cumulativeFunding,
              },
            },
          ],
        }) as unknown as MarketStatsV2Update;
      const unsettledFunding = () =>
        feed.getSubaccountMargin(3)?.margin.unsettledFundingQuoteLots;
      try {
        await feed.ready();
        // The snapshot's 1 SOL long reported no unsettled funding at this
        // accumulator.
        marketStats.push(withFunding("-250"));
        await flush();
        expect(unsettledFunding()).toBe("0");

        const updates: string[] = [];
        feed.onUpdate((source) => updates.push(source));
        // The accumulator rises by 250 per base lot: the long owes 250.
        marketStats.push(withFunding("0"));
        await flush();
        expect(updates).toEqual(["params"]);
        expect(unsettledFunding()).toBe("-250");
      } finally {
        feed.close();
      }
    });

    it("keeps cached margins that a tick cannot change", async () => {
      const marketStats = pushPort<MarketStatsV2Update>();
      const spotStats = pushPort<SpotCollateralStatsUpdate>();
      const feed = connectMulticollateralMarginFeed({
        ws: {
          marketStatsV2: marketStats.port,
          traderState: liveTraderState().port,
          spotCollateralStats: spotStats.port,
        },
        traderStateApi: { getTraderStateSnapshot: async () => traderSnapshot },
        paramsStore: priceStore([solMarket, btcMarket]),
        authority: "authority-1",
      });
      const price = (symbol: string, priceUsd: number): MarketStatsV2Update =>
        ({
          stats: [
            { symbol, stats: { markPrice: priceUsd, oraclePrice: priceUsd } },
          ],
        }) as unknown as MarketStatsV2Update;
      try {
        await feed.ready();
        const cash = feed.getSubaccountMargin(0);
        const solHolder = feed.getSubaccountMargin(3);
        const updates: string[] = [];
        feed.onUpdate((source) => updates.push(source));

        // (a) The current prices again.
        marketStats.push(price("SOL", 100));
        await flush();
        expect(updates).not.toContain("params");
        expect(feed.getSubaccountMargin(0)).toBe(cash);
        expect(feed.getSubaccountMargin(3)).toBe(solHolder);

        // (b) Only the exchange-wide SOL balance moves.
        spotStats.push({
          slot: 11n,
          slotIndex: 0,
          assets: [
            {
              assetIndex: NATIVE_SOL,
              symbol: "SOL",
              decimals: 9,
              maxGlobalBalance: 1_000_000_000_000n,
              currGlobalBalance: 7_000_000_000n,
              remainingGlobalBalance: 993_000_000_000n,
            },
          ],
        });
        await flush();
        expect(
          feed
            .params()
            ?.spotCollaterals.find((spot) => spot.assetIndex === NATIVE_SOL)
            ?.currGlobalBalance
        ).toBe(7_000_000_000n);
        expect(feed.getSubaccountMargin(0)).toBe(cash);
        expect(feed.getSubaccountMargin(3)).toBe(solHolder);

        // (c) A BTC tick reprices neither subaccount; a SOL tick reprices
        // only the SOL holder. The calculator renormalizes only BTC.
        const solNormalized = feed.calculator()?.markets.SOL;
        marketStats.push(price("BTC", 50_000));
        await flush();
        expect(feed.calculator()?.markets.SOL).toBe(solNormalized);
        expect(feed.params()?.paramsBySymbol.BTC?.markPriceTicks).toBe(
          "50000000000"
        );
        expect(feed.getSubaccountMargin(0)).toBe(cash);
        expect(feed.getSubaccountMargin(3)).toBe(solHolder);

        marketStats.push(price("SOL", 120));
        await flush();
        expect(feed.getSubaccountMargin(0)).toBe(cash);
        expect(feed.getSubaccountMargin(3)).not.toBe(solHolder);
        expect(feed.getSubaccountMargin(3)?.margin.unrealizedPnlQuoteLots).toBe(
          "20000000"
        );
      } finally {
        feed.close();
      }
    });

    it("keeps the cached margin of subaccounts a trader delta does not touch", async () => {
      const traderStream = liveTraderState();
      const feed = connectMulticollateralMarginFeed({
        ws: {
          marketStatsV2: pushPort<MarketStatsV2Update>().port,
          traderState: traderStream.port,
        },
        traderStateApi: { getTraderStateSnapshot: async () => traderSnapshot },
        paramsStore: priceStore(),
        authority: "authority-1",
      });
      try {
        await feed.ready();
        expect(
          feed.getSubaccountMargin(0)?.margin.collateralBalanceQuoteLots
        ).toBe("1000000");
        const solHolder = feed.getSubaccountMargin(3);

        traderStream.push({
          authority: traderSnapshot.authority,
          traderPdaIndex: traderSnapshot.traderPdaIndex,
          slot: 11n,
          messageType: "delta",
          subaccounts: [],
          deltas: [
            {
              subaccountIndex: 0,
              sequence: 2,
              collateral: "2000000",
              positions: [],
              orders: [],
              splines: [],
              triggers: [],
            },
          ],
        } as unknown as TraderStateUpdate);
        await flush();

        expect(
          feed.getSubaccountMargin(0)?.margin.collateralBalanceQuoteLots
        ).toBe("2000000");
        expect(feed.getSubaccountMargin(3)).toBe(solHolder);
      } finally {
        feed.close();
      }
    });

    it("values each held spot asset of a subaccount at the feed's params", async () => {
      const feed = connectMulticollateralMarginFeed({
        ws: {
          marketStatsV2: pushPort<MarketStatsV2Update>().port,
          traderState: liveTraderState().port,
        },
        traderStateApi: { getTraderStateSnapshot: async () => traderSnapshot },
        paramsStore: priceStore(),
        authority: "authority-1",
      });
      try {
        await feed.ready();
        const valuation = feed.getSubaccountSpotCollateralValuation(3);
        // 1 SOL at $100 with no discount.
        expect(valuation?.assets).toEqual([
          {
            assetIndex: NATIVE_SOL,
            symbol: "SOL",
            decimals: 9,
            balanceAtoms: 1_000_000_000n,
            status: "eligible",
            priceSource: "perp_market",
            priceUsd: 100,
            notionalQuoteLots: 100_000_000n,
            retainedBps: 10_000,
            discountedQuoteLots: 100_000_000n,
          },
        ]);
        expect(valuation?.hasUnvaluedAssets).toBe(false);
        expect(feed.getSubaccountSpotCollateralValuation(0)?.assets).toEqual(
          []
        );
      } finally {
        feed.close();
      }
    });

    it("values spot collateral with marginOptions.spotCollateralParams in place of the feed's params, as margin does", async () => {
      const openFeed = (spotCollateralParams: SpotCollateralParams[]) =>
        connectMulticollateralMarginFeed({
          ws: {
            marketStatsV2: pushPort<MarketStatsV2Update>().port,
            traderState: liveTraderState().port,
          },
          traderStateApi: {
            getTraderStateSnapshot: async () => traderSnapshot,
          },
          paramsStore: priceStore(),
          authority: "authority-1",
          marginOptions: { spotCollateralParams },
        });
      // A 10% haircut where the feed's params have none.
      const haircut = openFeed([
        {
          assetIndex: NATIVE_SOL,
          symbol: "SOL",
          perpSymbol: "SOL",
          decimals: 9,
          maxPerTraderBalance: 1_000_000_000_000n,
          maxGlobalBalance: 1_000_000_000_000n,
          currGlobalBalance: 0n,
          minMarginDiscountBps: 1_000,
          maxMarginDiscountBps: 1_000,
        },
      ]);
      // No spot collateral counts, though the registry lists SOL as active.
      const none = openFeed([]);
      try {
        await Promise.all([haircut.ready(), none.ready()]);
        const discounted = haircut.getSubaccountSpotCollateralValuation(3);
        expect(discounted?.assets.map((asset) => asset.retainedBps)).toEqual([
          9_000,
        ]);
        expect(discounted?.totalDiscountedQuoteLots).toBe(90_000_000n);
        expect(
          haircut.getSubaccountMargin(3)?.margin
            .spotCollateralDiscountedQuoteLots
        ).toBe("90000000");

        const excluded = none.getSubaccountSpotCollateralValuation(3);
        expect(excluded?.assets.map((asset) => asset.status)).toEqual([
          "missing_price",
        ]);
        expect(excluded?.totalDiscountedQuoteLots).toBe(0n);
        expect(
          none.getSubaccountMargin(3)?.margin.spotCollateralDiscountedQuoteLots
        ).toBeUndefined();
      } finally {
        haircut.close();
        none.close();
      }
    });
  });
});

describe("connectMulticollateralMarginFeed from a client", () => {
  const exchangeSnapshot = {
    slot: 10n,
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
            maxLeverage: 10,
            maxSizeBaseLots: 1_000n,
            limitOrderRiskFactor: 6_000,
          },
        ],
        riskFactors: {
          maintenance: 50,
          backstop: 20,
          highRisk: 10,
          upnl: 100,
          upnlForWithdrawals: 100,
          cancelOrder: 70,
        },
        isolatedOnly: false,
      },
    ],
    spotCollaterals: [
      {
        assetIndex: NATIVE_SOL,
        symbol: "SOL",
        decimals: 9,
        spot: {
          isActive: true,
          perpAssetIndex: 1,
          maxPerTraderBalance: 1_000_000_000_000n,
          maxGlobalBalance: 1_000_000_000_000n,
          currGlobalBalance: 0n,
          minMarginDiscountBps: 0,
          maxMarginDiscountBps: 0,
          maxLiquidationDiscountBps: 0,
          minLiquidationSlippageBps: 0,
          maxLiquidationSize: 0n,
        },
      },
    ],
  } as unknown as ExchangeSnapshotView;

  const fakeClient = () => {
    const marketStats = pushPort<MarketStatsV2Update>();
    const traderStream = liveTraderState();
    return {
      marketStats,
      streams: {
        marketStatsV2: marketStats.port,
        traderState: traderStream.port,
      },
      exchange: { ready: async () => exchangeSnapshot },
      api: {
        markets: () => ({
          getLatestMarketsStats: async () =>
            ({
              markets: [{ symbol: "SOL", mark_price: 100, oracle_price: 100 }],
            }) as unknown as LatestMarketsStatsResponse,
        }),
        traders: () => ({
          getTraderStateSnapshot: async () => traderSnapshot,
        }),
      },
    };
  };

  /** Subaccount 3 at the latest-stats $100, then at a $110 stream price. */
  const expectLivePrices = async (
    feed: ReturnType<typeof connectMulticollateralMarginFeed>,
    marketStats: ReturnType<typeof pushPort<MarketStatsV2Update>>
  ) => {
    await feed.ready();
    expect(feed.subaccountIndices()).toEqual([0, 3]);
    expect(
      feed.getSubaccountMargin(3)?.margin.spotCollateralNotionalQuoteLots
    ).toBe("100000000");
    marketStats.push(statsUpdate(110));
    await flush();
    const isolated = feed.getSubaccountMargin(3);
    expect(isolated?.margin.unrealizedPnlQuoteLots).toBe("10000000");
    expect(isolated?.margin.spotCollateralNotionalQuoteLots).toBe("110000000");
  };

  it("builds the params store and trader state from the client", async () => {
    const { marketStats, ...client } = fakeClient();
    const feed = connectMulticollateralMarginFeed({
      client,
      authority: "authority-1",
    });
    try {
      await expectLivePrices(feed, marketStats);
    } finally {
      feed.close();
    }
  });

  it("is a PhoenixClient method over that client's streams and APIs", async () => {
    const { marketStats, ...parts } = fakeClient();
    const client = createPhoenixClient({ ws: false });
    // The method reads the client's members when called.
    Object.assign(client, parts);
    const feed = client.connectMulticollateralMarginFeed({
      authority: "authority-1",
    });
    try {
      await expectLivePrices(feed, marketStats);
    } finally {
      feed.close();
      client.dispose();
    }
  });

  it("names the disabled WebSocket streams instead of failing later", () => {
    const client = createPhoenixClient({ ws: false });
    try {
      expect(() =>
        client.connectMulticollateralMarginFeed({ authority: "authority-1" })
      ).toThrow(/WebSocket streams.*disabled \(ws: false\)/);
      const { streams: _streams, ...withoutStreams } = fakeClient();
      expect(() =>
        connectMulticollateralMarginFeed({
          client: withoutStreams,
          authority: "authority-1",
        })
      ).toThrow(/disabled \(ws: false\)/);
    } finally {
      client.dispose();
    }
  });
});
