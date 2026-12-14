import {
  afterEach,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
  type Mock,
} from "vitest";

import { V1CandlesClient } from "@/api/candles";
import { V1CollateralClient } from "@/api/collateral";
import { V1ExchangeClient } from "@/api/exchange";
import { V1FundingClient } from "@/api/funding";
import { V1InviteClient } from "@/api/invite";
import { V1MarketsClient } from "@/api/markets";
import { V1NotificationsClient } from "@/api/notifications";
import { V1OrderbookClient } from "@/api/orderbook";
import { V1OrdersClient } from "@/api/orders";
import { V1PositionsClient } from "@/api/positions";
import { V1TradersClient } from "@/api/traders";
import { V1TradesClient } from "@/api/trades";
import type {
  HttpTransport,
  RequestOptions,
  RequestSignalOptions,
} from "@/http";
import { PhoenixHttpClient } from "@/index";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const AUTHORITY = "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM";
const SYMBOL = "SOL";
const CANDLES_V2_QUERY = { timeframe: "1m", from: 0, to: 60_000 };

const abortError = (): Error => {
  const error = new Error("The operation was aborted");
  error.name = "AbortError";
  return error;
};

const deferred = <T>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
};

const jsonResponse = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

/** Settles only when `signal` aborts; without a signal it never settles. */
const pendingUntilAborted = (
  signal?: AbortSignal,
  error: Error = abortError()
): Promise<Response> =>
  new Promise<Response>((_resolve, reject) => {
    signal?.addEventListener("abort", () => reject(error), { once: true });
  });

interface Clients {
  candles: V1CandlesClient;
  markets: V1MarketsClient;
  traders: V1TradersClient;
  collateral: V1CollateralClient;
  positions: V1PositionsClient;
  orders: V1OrdersClient;
  trades: V1TradesClient;
  funding: V1FundingClient;
  orderbook: V1OrderbookClient;
  exchange: V1ExchangeClient;
  notifications: V1NotificationsClient;
  invite: V1InviteClient;
}

const createClients = (http: HttpTransport): Clients => ({
  candles: new V1CandlesClient(http),
  markets: new V1MarketsClient(http),
  traders: new V1TradersClient(http),
  collateral: new V1CollateralClient(http),
  positions: new V1PositionsClient(http),
  orders: new V1OrdersClient(http),
  trades: new V1TradesClient(http),
  funding: new V1FundingClient(http),
  orderbook: new V1OrderbookClient(http),
  exchange: new V1ExchangeClient(http),
  notifications: new V1NotificationsClient(http),
  invite: new V1InviteClient(http),
});

type RouteCall = (
  clients: Clients,
  options?: RequestSignalOptions
) => Promise<unknown>;

const order = { authority: AUTHORITY, symbol: SYMBOL, side: "buy" };
const trigger = { side: "sell", triggerPrice: 120 };
const limitOrder = { ...order, priceInTicks: 100, numBaseLots: 1 };
const marketOrder = { ...order, numBaseLots: 1 };
const conditionalTarget = {
  authority: AUTHORITY,
  traderPdaIndex: 0,
  symbol: SYMBOL,
};

/** Every typed route method, with the number of HTTP requests it starts. */
const ROUTE_CALLS: [name: string, call: RouteCall, requests?: number][] = [
  ["candles.getCandles", (c, o) => c.candles.getCandles(SYMBOL, undefined, o)],
  [
    "candles.getCandlesV2",
    (c, o) => c.candles.getCandlesV2(SYMBOL, CANDLES_V2_QUERY, o),
  ],
  ["markets.getMarkets", (c, o) => c.markets.getMarkets(o)],
  ["markets.getMarket", (c, o) => c.markets.getMarket(SYMBOL, o)],
  [
    "markets.getMarketStatsHistory",
    (c, o) => c.markets.getMarketStatsHistory(SYMBOL, undefined, o),
  ],
  [
    "markets.getLatestMarketStats",
    (c, o) => c.markets.getLatestMarketStats(SYMBOL, o),
  ],
  [
    "markets.getLatestMarketsStats",
    (c, o) => c.markets.getLatestMarketsStats(o),
  ],
  [
    "markets.getNextMarketCalendarTransition",
    (c, o) => c.markets.getNextMarketCalendarTransition(SYMBOL, o),
  ],
  [
    "markets.getNextCommodityMarketTransition",
    (c, o) => c.markets.getNextCommodityMarketTransition(o),
  ],
  [
    "markets.getMarketCalendar",
    (c, o) => c.markets.getMarketCalendar(SYMBOL, o),
  ],
  [
    "markets.getMarketCalendarById",
    (c, o) => c.markets.getMarketCalendarById("calendar", o),
  ],
  [
    "markets.getCommodityMarketCalendar",
    (c, o) => c.markets.getCommodityMarketCalendar(o),
  ],
  ["traders.getTwap", (c, o) => c.traders.getTwap(AUTHORITY, undefined, o)],
  ["traders.getTrader", (c, o) => c.traders.getTrader(AUTHORITY, o)],
  [
    "traders.getTraderSubaccount",
    (c, o) => c.traders.getTraderSubaccount(AUTHORITY, 0, 1, o),
  ],
  [
    "traders.getTraderStateSnapshot",
    (c, o) => c.traders.getTraderStateSnapshot(AUTHORITY, undefined, o),
  ],
  ["traders.getTraderPnl", (c, o) => c.traders.getTraderPnl(AUTHORITY, {}, o)],
  [
    "traders.getTraderPortfolioValues",
    (c, o) =>
      c.traders.getTraderPortfolioValues(AUTHORITY, { resolution: "1h" }, o),
  ],
  [
    "traders.getTraderPnlValues",
    (c, o) => c.traders.getTraderPnlValues(AUTHORITY, {}, o),
  ],
  [
    "traders.getTraderCapabilities",
    (c, o) => c.traders.getTraderCapabilities(o),
  ],
  [
    "traders.getTraderMarketPnl",
    (c, o) => c.traders.getTraderMarketPnl(AUTHORITY, undefined, o),
  ],
  [
    "collateral.buildSwapTransaction",
    (c, o) =>
      c.collateral.buildSwapTransaction(
        {
          authority: AUTHORITY,
          assetIn: "sol",
          assetOut: "quote",
          quantity: 1,
        },
        o
      ),
  ],
  ["collateral.getAssets", (c, o) => c.collateral.getAssets(o)],
  [
    "collateral.getUserCollateralTotals",
    (c, o) => c.collateral.getUserCollateralTotals(AUTHORITY, o),
  ],
  [
    "collateral.getUserCollateralHistory",
    (c, o) => c.collateral.getUserCollateralHistory(AUTHORITY, undefined, o),
  ],
  [
    "collateral.getTraderCollateralHistory",
    (c, o) => c.collateral.getTraderCollateralHistory(AUTHORITY, undefined, o),
  ],
  [
    "collateral.getTraderPdaCollateralHistory",
    (c, o) =>
      c.collateral.getTraderPdaCollateralHistory(AUTHORITY, undefined, o),
  ],
  [
    "collateral.getUserCollateralHistoryV2",
    (c, o) =>
      c.collateral.getUserCollateralHistoryV2(AUTHORITY, { limit: 10 }, o),
  ],
  [
    "collateral.getTraderCollateralHistoryV2",
    (c, o) =>
      c.collateral.getTraderCollateralHistoryV2(AUTHORITY, { limit: 10 }, o),
  ],
  [
    "collateral.getTraderPdaCollateralHistoryV2",
    (c, o) =>
      c.collateral.getTraderPdaCollateralHistoryV2(AUTHORITY, { limit: 10 }, o),
  ],
  [
    "collateral.getAllUserCollateralHistory",
    (c, o) =>
      c.collateral.getAllUserCollateralHistory(AUTHORITY, 10, undefined, {
        ...o,
      }),
  ],
  [
    "collateral.getAllTraderCollateralHistory",
    (c, o) =>
      c.collateral.getAllTraderCollateralHistory(AUTHORITY, 10, undefined, {
        ...o,
      }),
  ],
  [
    "collateral.getAllTraderPdaCollateralHistory",
    (c, o) =>
      c.collateral.getAllTraderPdaCollateralHistory(AUTHORITY, 10, undefined, {
        ...o,
      }),
  ],
  [
    "collateral.getAllUserCollateralHistoryV2",
    (c, o) => c.collateral.getAllUserCollateralHistoryV2(AUTHORITY, { ...o }),
  ],
  [
    "collateral.getAllTraderCollateralHistoryV2",
    (c, o) =>
      c.collateral.getAllTraderCollateralHistoryV2(AUTHORITY, {
        ...o,
        pdaIndex: 1,
      }),
  ],
  [
    "collateral.getAllTraderPdaCollateralHistoryV2",
    (c, o) =>
      c.collateral.getAllTraderPdaCollateralHistoryV2(AUTHORITY, { ...o }),
  ],
  [
    "positions.getUserPositions",
    (c, o) => c.positions.getUserPositions(AUTHORITY, { traderPdaIndex: 0 }, o),
  ],
  [
    "positions.getUserPosition",
    (c, o) => c.positions.getUserPosition(AUTHORITY, "position", 0, o),
  ],
  ["positions.getPosition", (c, o) => c.positions.getPosition("position", o)],
  [
    "positions.getUserPositionEvents",
    (c, o) =>
      c.positions.getUserPositionEvents(
        AUTHORITY,
        "position",
        { traderPdaIndex: 0 },
        o
      ),
  ],
  [
    "positions.getUserPositionTrades",
    (c, o) =>
      c.positions.getUserPositionTrades(
        AUTHORITY,
        "position",
        { traderPdaIndex: 0 },
        o
      ),
  ],
  [
    "positions.getUserPositionSeries",
    (c, o) =>
      c.positions.getUserPositionSeries(
        AUTHORITY,
        "position",
        { traderPdaIndex: 0 },
        o
      ),
  ],
  [
    "orders.getTraderOrderHistory",
    (c, o) => c.orders.getTraderOrderHistory(AUTHORITY, undefined, o),
  ],
  [
    "orders.getTraderOrderHistoryV2",
    (c, o) => c.orders.getTraderOrderHistoryV2(AUTHORITY, undefined, o),
  ],
  [
    "orders.getTraderOrderHistoryV2 (organized)",
    (c, o) =>
      c.orders.getTraderOrderHistoryV2(
        AUTHORITY,
        { organizeTwapOrders: true },
        o
      ),
  ],
  [
    "orders.getTwapChildOrders",
    (c, o) => c.orders.getTwapChildOrders("parent", { limit: 10 }, o),
  ],
  [
    "orders.cancelConditionalOrder",
    (c, o) =>
      c.orders.cancelConditionalOrder(
        {
          ...conditionalTarget,
          conditionalOrderIndex: 1,
          executionDirection: "less_than",
        },
        o
      ),
  ],
  [
    "orders.placeStopLossOrder",
    (c, o) =>
      c.orders.placeStopLossOrder(
        {
          ...conditionalTarget,
          side: "buy",
          stopLossTriggerPrice: 95,
          stopLossExecutionPrice: 94,
        },
        o
      ),
  ],
  [
    "orders.cancelStopLossOrder",
    (c, o) =>
      c.orders.cancelStopLossOrder(
        { ...conditionalTarget, executionDirection: "less_than" },
        o
      ),
  ],
  [
    "orders.placeAttachedConditionalOrder",
    (c, o) =>
      c.orders.placeAttachedConditionalOrder(
        {
          ...conditionalTarget,
          orderSequenceNumber: "42",
          orderPriceInTicks: 100,
          lessTrigger: trigger,
        },
        o
      ),
  ],
  [
    "orders.placePositionConditionalOrder",
    (c, o) =>
      c.orders.placePositionConditionalOrder(
        { ...conditionalTarget, sizePercent: 50, lessTrigger: trigger },
        o
      ),
  ],
  [
    "orders.placeIsolatedLimitOrder",
    (c, o) => c.orders.placeIsolatedLimitOrder(limitOrder, o),
  ],
  [
    "orders.placeIsolatedLimitOrderWithConditionals",
    (c, o) =>
      c.orders.placeIsolatedLimitOrderWithConditionals(
        { ...limitOrder, greaterTrigger: trigger },
        o
      ),
  ],
  [
    "orders.placeIsolatedLimitOrderEnhanced",
    (c, o) => c.orders.placeIsolatedLimitOrderEnhanced(limitOrder, o),
  ],
  [
    "orders.placeIsolatedMarketOrder",
    (c, o) => c.orders.placeIsolatedMarketOrder(marketOrder, o),
  ],
  [
    "orders.placeIsolatedMarketOrderEnhanced",
    (c, o) => c.orders.placeIsolatedMarketOrderEnhanced(marketOrder, o),
  ],
  [
    "trades.getUserLiquidationHistory",
    (c, o) => c.trades.getUserLiquidationHistory(AUTHORITY, undefined, o),
  ],
  [
    "trades.getTraderTradesHistory",
    (c, o) => c.trades.getTraderTradesHistory(AUTHORITY, undefined, o),
  ],
  [
    "trades.getTraderTradeHistoryV2",
    (c, o) => c.trades.getTraderTradeHistoryV2(AUTHORITY, undefined, o),
  ],
  [
    "trades.getMarketFills",
    (c, o) => c.trades.getMarketFills(SYMBOL, undefined, o),
  ],
  [
    "funding.getUserFundingHourly",
    (c, o) => c.funding.getUserFundingHourly(AUTHORITY, undefined, o),
  ],
  [
    "funding.getTraderFundingHistory",
    (c, o) => c.funding.getTraderFundingHistory(AUTHORITY, undefined, o),
  ],
  [
    "funding.getFundingRateHistory",
    (c, o) => c.funding.getFundingRateHistory(SYMBOL, undefined, o),
  ],
  [
    "funding.getFundingOverview",
    (c, o) => c.funding.getFundingOverview(undefined, o),
  ],
  [
    "funding.getFundingOverviewBySymbol",
    (c, o) => c.funding.getFundingOverviewBySymbol(SYMBOL, undefined, o),
  ],
  [
    "orderbook.getOrderbook",
    (c, o) => c.orderbook.getOrderbook(SYMBOL, undefined, o),
  ],
  ["exchange.getExchange", (c, o) => c.exchange.getExchange(o)],
  ["exchange.getSnapshot", (c, o) => c.exchange.getSnapshot(o)],
  ["exchange.getMarket", (c, o) => c.exchange.getMarket(SYMBOL, o)],
  ["exchange.getStatus", (c, o) => c.exchange.getStatus(o)],
  ["exchange.getKeys", (c, o) => c.exchange.getKeys(o)],
  ["exchange.getMarkets", (c, o) => c.exchange.getMarkets(o)],
  [
    "exchange.buildRegisterIxs",
    (c, o) =>
      c.exchange.buildRegisterIxs(
        { traderAuthority: AUTHORITY, txFeePayer: AUTHORITY },
        o
      ),
  ],
  [
    "exchange.sendRegisterIxs",
    (c, o) =>
      c.exchange.sendRegisterIxs(
        {
          transaction: "AQ==",
          traderAuthority: AUTHORITY,
          txFeePayer: AUTHORITY,
        },
        o
      ),
  ],
  [
    "notifications.getNotificationsByTrader",
    (c, o) => c.notifications.getNotificationsByTrader(AUTHORITY, undefined, o),
  ],
  [
    "notifications.ackUpToTimestamp",
    (c, o) =>
      c.notifications.ackUpToTimestamp(
        AUTHORITY,
        { beforeTimestamp: "2026-01-01T00:00:00Z" },
        o
      ),
  ],
  [
    "notifications.ackNotifications",
    (c, o) =>
      c.notifications.ackNotifications(
        AUTHORITY,
        { items: [{ type: "admin", id: 1 }] },
        o
      ),
  ],
  ["invite.checkWallet", (c, o) => c.invite.checkWallet(AUTHORITY, o)],
  [
    "invite.activateReferral",
    (c, o) =>
      c.invite.activateReferral(
        { authority: AUTHORITY, referral_code: "code" },
        o
      ),
  ],
  [
    "invite.getReferralActivationPermission",
    (c, o) => c.invite.getReferralActivationPermission(o),
  ],
  [
    "invite.activateReferralTx",
    (c, o) =>
      c.invite.activateReferralTx(
        {
          referral_code: "code",
          trader_authority: AUTHORITY,
          recent_blockhash: "11111111111111111111111111111111",
          transaction: "AQ==",
        },
        o
      ),
  ],
  [
    "invite.buildActivateReferralTxRequest",
    (c, o) =>
      c.invite.buildActivateReferralTxRequest(
        {
          referralCode: "code",
          traderAuthority: AUTHORITY,
          recentBlockhash: "11111111111111111111111111111111",
          signTransaction: () => {
            throw new Error("not reached");
          },
        },
        o
      ),
    2,
  ],
];

/** Records each request's options and fails it, so no response is parsed. */
const recordingTransport = () => {
  const requests: (RequestOptions | undefined)[] = [];
  const stopped = new Error("request stopped by test transport");
  const http: HttpTransport = {
    fetch: async (_method, _endpoint, options) => {
      requests.push(options);
      throw stopped;
    },
  };
  return { http, requests, stopped };
};

describe("typed route clients forward the caller's AbortSignal", () => {
  it.each(ROUTE_CALLS)(
    "%s passes signal to every request",
    async (_name, call, count = 1) => {
      const { http, requests, stopped } = recordingTransport();
      const { signal } = new AbortController();

      await expect(call(createClients(http), { signal })).rejects.toBe(stopped);

      expect(requests).toHaveLength(count);
      for (const options of requests) {
        expect(options?.signal).toBe(signal);
      }
    }
  );

  it.each(ROUTE_CALLS)(
    "%s adds no signal key when none is passed",
    async (_name, call, count = 1) => {
      const { http, requests, stopped } = recordingTransport();

      await expect(call(createClients(http))).rejects.toBe(stopped);

      expect(requests).toHaveLength(count);
      for (const options of requests) {
        expect(options === undefined || !("signal" in options)).toBe(true);
      }
    }
  );

  it("keeps required auth on referral activation and rethrows the abort unwrapped", async () => {
    const requests: (RequestOptions | undefined)[] = [];
    const aborted = abortError();
    const invite = new V1InviteClient({
      fetch: async (_method, _endpoint, options) => {
        requests.push(options);
        return pendingUntilAborted(options?.signal, aborted);
      },
    });
    const controller = new AbortController();

    const activation = invite.activateReferral(
      { authority: AUTHORITY, referral_code: "code" },
      { signal: controller.signal }
    );
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    controller.abort();

    await expect(activation).rejects.toBe(aborted);
    expect(requests).toEqual([{ auth: "required", signal: controller.signal }]);
  });

  it("rejects getTraderSubaccount with the abort instead of returning null", async () => {
    const fetch = vi.fn<HttpTransport["fetch"]>(
      async (_method, _endpoint, options) =>
        pendingUntilAborted(options?.signal)
    );
    const traders = new V1TradersClient({ fetch });
    const controller = new AbortController();

    const lookup = traders.getTraderSubaccount(AUTHORITY, 0, 1, {
      signal: controller.signal,
    });
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    controller.abort();

    await expect(lookup).rejects.toMatchObject({ name: "AbortError" });
  });
});

describe("collateral history scans cancel the page in flight", () => {
  it.each([
    [
      "getAllUserCollateralHistory",
      (collateral: V1CollateralClient, signal: AbortSignal) =>
        collateral.getAllUserCollateralHistory(AUTHORITY, 10, undefined, {
          pageDelayMs: 0,
          pageJitterMs: 0,
          signal,
        }),
    ],
    [
      "getAllUserCollateralHistoryV2",
      (collateral: V1CollateralClient, signal: AbortSignal) =>
        collateral.getAllUserCollateralHistoryV2(AUTHORITY, {
          pageDelayMs: 0,
          pageJitterMs: 0,
          signal,
        }),
    ],
  ])("%s rejects when aborted during a page request", async (_name, scan) => {
    const fetch: Mock<HttpTransport["fetch"]> = vi.fn<HttpTransport["fetch"]>(
      async (_method, _endpoint, options) =>
        fetch.mock.calls.length === 1
          ? jsonResponse({ data: [], nextCursor: "page-2", hasMore: true })
          : pendingUntilAborted(options?.signal)
    );
    const controller = new AbortController();

    const events = scan(new V1CollateralClient({ fetch }), controller.signal);
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
    controller.abort();

    await expect(events).rejects.toMatchObject({ name: "AbortError" });
    expect(fetch).toHaveBeenCalledTimes(2);
  });
});

describe("PhoenixHttpClient cancels a candles V2 request", () => {
  const getCandlesV2 = (client: PhoenixHttpClient, signal: AbortSignal) =>
    client.candles().getCandlesV2(SYMBOL, CANDLES_V2_QUERY, { signal });

  it("rejects a pre-aborted signal without calling fetch", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    const controller = new AbortController();
    controller.abort();

    await expect(
      getCandlesV2(
        new PhoenixHttpClient({ apiUrl: "https://example.com" }),
        controller.signal
      )
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("aborts the fetch in flight", async () => {
    const fetchSpy = vi.fn(async (_url: string, init?: RequestInit) =>
      pendingUntilAborted(init?.signal ?? undefined)
    );
    vi.stubGlobal("fetch", fetchSpy);
    const controller = new AbortController();

    const request = getCandlesV2(
      new PhoenixHttpClient({ apiUrl: "https://example.com" }),
      controller.signal
    );
    await vi.waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(1));
    controller.abort();

    await expect(request).rejects.toMatchObject({ name: "AbortError" });
  });

  it("stops a 429 retry wait without a second attempt", async () => {
    const fetchSpy = vi.fn(
      async () =>
        new Response(JSON.stringify({ error: "rate_limited" }), {
          status: 429,
          headers: { "retry-after": "30" },
        })
    );
    vi.stubGlobal("fetch", fetchSpy);
    const controller = new AbortController();
    const client = new PhoenixHttpClient({
      apiUrl: "https://example.com",
      rateLimitRetry: { maxRetries: 2, maxTotalWaitMs: 60_000 },
    });

    const request = getCandlesV2(client, controller.signal);
    await vi.waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(1));
    controller.abort();

    await expect(request).rejects.toMatchObject({ name: "AbortError" });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("stops reading the body when AbortSignal.any is unavailable", async () => {
    const anyDescriptor = Object.getOwnPropertyDescriptor(AbortSignal, "any");
    Object.defineProperty(AbortSignal, "any", {
      configurable: true,
      value: undefined,
    });
    onTestFinished(() => {
      if (anyDescriptor)
        Object.defineProperty(AbortSignal, "any", anyDescriptor);
    });
    const encoder = new TextEncoder();
    const finalChunk = deferred<void>();
    const responded = deferred<void>();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        const body = new ReadableStream<Uint8Array>({
          start(stream) {
            stream.enqueue(encoder.encode('{"symbol":"SOL",'));
            void finalChunk.promise.then(() => stream.close());
          },
        });
        responded.resolve();
        return new Response(body, {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      })
    );
    const controller = new AbortController();

    const request = getCandlesV2(
      new PhoenixHttpClient({ apiUrl: "https://example.com" }),
      controller.signal
    );
    await responded.promise;
    await new Promise((resolve) => setTimeout(resolve, 0));
    controller.abort();

    await expect(request).rejects.toMatchObject({ name: "AbortError" });
    finalChunk.resolve();
  });
});
