import { describe, expect, it } from "vitest";

import { V1CandlesClient } from "@/api/candles";
import { V1CollateralClient } from "@/api/collateral";
import { V1ExchangeClient } from "@/api/exchange";
import { V1FundingClient } from "@/api/funding";
import { V1InviteClient } from "@/api/invite";
import {
  LatestMarketStatsResponseSchema,
  LatestMarketsStatsResponseSchema,
  V1MarketsClient,
} from "@/api/markets";
import { V1OrdersClient } from "@/api/orders";
import { V1TradersClient } from "@/api/traders";
import { TraderStateMarginSchema } from "@/api/traders/traderState";
import { V1TradesClient } from "@/api/trades";
import { PhoenixHttpError } from "@/errors";
import { getPhoenixTraderSubaccountAddress } from "@/pdas";
import type { Authority } from "@/primitives";
import type { HttpTransport, QueryParams, RequestOptions } from "@/http";

interface RequestRecord {
  method: string;
  endpoint: string;
  params?: QueryParams;
  body?: unknown;
  auth?: RequestOptions["auth"];
}

const buildRiskActionPriceValidityRules = (
  fill: "ignore" | "require" | "forbid" = "ignore"
): ("ignore" | "require" | "forbid")[][][] =>
  Array.from({ length: 8 }, () =>
    Array.from({ length: 4 }, () => Array.from({ length: 8 }, () => fill))
  );

const EXCHANGE_CONFIG_RESPONSE = {
  keys: {
    globalConfig: "global-config",
    currentAuthorities: {
      rootAuthority: "root",
      riskAuthority: "risk",
      marketAuthority: "market",
      oracleAuthority: "oracle",
      adlAuthority: "adl",
      cancelAuthority: "cancel",
      backstopAuthority: "backstop",
    },
    pendingAuthorities: {
      rootAuthority: "root",
      riskAuthority: "risk",
      marketAuthority: "market",
      oracleAuthority: "oracle",
      adlAuthority: "adl",
      cancelAuthority: "cancel",
      backstopAuthority: "backstop",
    },
    canonicalMint: "mint",
    globalVault: "vault",
    perpAssetMap: "perp-asset-map",
    globalTraderIndex: ["global-trader-index-0", "global-trader-index-1"],
    activeTraderBuffer: ["active-trader-buffer-0", "active-trader-buffer-1"],
    withdrawQueue: "withdraw-queue",
  },
  markets: [],
};

const EXCHANGE_MARKET_RESPONSE = {
  symbol: "SOL",
  assetId: 1,
  marketStatus: "active",
  marketPubkey: "market-pubkey",
  splinePubkey: "spline-pubkey",
  tickSize: 1,
  baseLotsDecimals: 0,
  takerFee: 0,
  makerFee: 0,
  leverageTiers: [],
  riskFactors: {
    maintenance: 1,
    backstop: 1,
    highRisk: 1,
    upnl: 1,
    upnlForWithdrawals: 1,
    cancelOrder: 1,
  },
  fundingIntervalSeconds: 1,
  fundingPeriodSeconds: 1,
  maxFundingRatePerInterval: 1,
  maxFundingRatePerIntervalPercentage: 1,
  openInterestCapBaseLots: "1",
  maxLiquidationSizeBaseLots: "1",
  isolatedOnly: false,
};

const LATEST_MARKET_STATS_RESPONSE = {
  symbol: "SOL",
  timestamp_ms: "1710000000000",
  mark_price: 63787,
  oracle_price: 63819,
  prev_day_mark_price: 63863,
  open_interest: 1128481,
  day_volume_usd: 1404717,
  day_volume_base: 22.4,
  current_funding_rate: -0.0019,
  eight_hour_funding_rate: -0.0152,
  annualized_funding_rate: -0.6935,
};

const LATEST_MARKETS_STATS_RESPONSE = {
  markets: [
    LATEST_MARKET_STATS_RESPONSE,
    {
      ...LATEST_MARKET_STATS_RESPONSE,
      symbol: "BTC-PERP",
      timestamp_ms: "1710000001000",
    },
  ],
};

const EXCHANGE_SNAPSHOT_RESPONSE = {
  version: 1,
  slot: "42",
  slotIndex: 7,
  exchange: {
    programId: "program-id",
    globalConfig: "global-config",
    currentAuthorities: EXCHANGE_CONFIG_RESPONSE.keys.currentAuthorities,
    canonicalMint: "mint",
    usdcMint: "usdc-mint",
    globalVault: "vault",
    perpAssetMap: "perp-asset-map",
    globalTraderIndex: ["global-trader-index-0", "global-trader-index-1"],
    activeTraderBuffer: ["active-trader-buffer-0", "active-trader-buffer-1"],
    withdrawQueue: "withdraw-queue",
    exchangeStatusBits: 129,
    exchangeStatusFeatures: ["initialized", "active"],
    active: true,
    gated: false,
  },
  markets: [
    {
      ...EXCHANGE_MARKET_RESPONSE,
      leverageTiers: [
        {
          maxLeverage: 20,
          maxSizeBaseLots: "1000",
          limitOrderRiskFactor: 250,
        },
      ],
      fundingConfig: {
        fundingIntervalSeconds: 1,
        fundingPeriodSeconds: 1,
        maxFundingRatePerInterval: 1,
      },
      openInterestCapBaseLots: "1",
      maxLiquidationSizeBaseLots: "1",
      markPriceParameters: {
        emaPeriodSlots: "1",
        emaDiffRadius: "1",
        bookPriceRadius: "1",
        commoditiesAfterHoursRadius: "0",
        adjustedExchangeSpotPriceWeight: "1",
        bookPriceWeight: "1",
        exchangePerpPriceWeight: "1",
        spotPriceStaleThreshold: "1",
        bookPriceStaleThreshold: "1",
        perpPriceStaleThreshold: "1",
        riskActionPriceValidityRules: buildRiskActionPriceValidityRules(),
        oracleDivergenceRadius: 1,
        minOracleResponses: 1,
      },
    },
  ],
};

const TRADER_CAPABILITIES = {
  placeLimitOrder: { immediate: true, viaColdActivation: false },
  placeMarketOrder: { immediate: true, viaColdActivation: false },
  riskIncreasingTrade: { immediate: true, viaColdActivation: false },
  riskReducingTrade: { immediate: true, viaColdActivation: false },
  depositCollateral: { immediate: true, viaColdActivation: false },
  withdrawCollateral: { immediate: true, viaColdActivation: false },
};

const TOKEN_AMOUNT = {
  value: 0,
  decimals: 0,
  ui: "0",
};

const TRADER_VIEW_RESPONSE = {
  flags: 0,
  state: "active",
  capabilities: TRADER_CAPABILITIES,
  slot: 1,
  slotIndex: 2,
  traderKey: "trader-pubkey",
  traderPdaIndex: 0,
  traderSubaccountIndex: 0,
  authority: "authority",
  collateralBalance: TOKEN_AMOUNT,
  effectiveCollateral: TOKEN_AMOUNT,
  effectiveCollateralForWithdrawals: TOKEN_AMOUNT,
  unrealizedPnl: TOKEN_AMOUNT,
  discountedUnrealizedPnl: TOKEN_AMOUNT,
  unsettledFundingOwed: TOKEN_AMOUNT,
  accumulatedFunding: TOKEN_AMOUNT,
  portfolioValue: TOKEN_AMOUNT,
  maintenanceMargin: TOKEN_AMOUNT,
  cancelMargin: TOKEN_AMOUNT,
  initialMargin: TOKEN_AMOUNT,
  initialMarginForWithdrawals: TOKEN_AMOUNT,
  riskState: "healthy",
  riskTier: "safe",
  positions: [],
  limitOrders: {},
  maxPositions: 0,
  lastDepositSlot: 0,
  isInActiveTraders: false,
  makerFeeOverrideMultiplier: 1,
  takerFeeOverrideMultiplier: 1,
};

const TRADER_STATE_MARGIN_RESPONSE = {
  effectiveCollateral: TOKEN_AMOUNT,
  effectiveCollateralForWithdrawals: TOKEN_AMOUNT,
  withdrawableQuoteCollateral: TOKEN_AMOUNT,
  lockedDepositRemaining: TOKEN_AMOUNT,
  unrealizedPnl: TOKEN_AMOUNT,
  discountedUnrealizedPnl: TOKEN_AMOUNT,
  unsettledFundingOwed: TOKEN_AMOUNT,
  accumulatedFunding: TOKEN_AMOUNT,
  portfolioValue: TOKEN_AMOUNT,
  maintenanceMargin: TOKEN_AMOUNT,
  cancelMargin: TOKEN_AMOUNT,
  initialMargin: TOKEN_AMOUNT,
  initialMarginForWithdrawals: TOKEN_AMOUNT,
  riskState: "healthy",
  riskTier: "safe",
  positions: {
    "SOL-PERP": {
      positionValue: { value: 1250000, decimals: 6, ui: "1.25" },
      positionInitialMargin: TOKEN_AMOUNT,
      initialMargin: TOKEN_AMOUNT,
      maintenanceMargin: TOKEN_AMOUNT,
      backstopMargin: TOKEN_AMOUNT,
      limitOrderMargin: TOKEN_AMOUNT,
      liquidationPrice: TOKEN_AMOUNT,
    },
  },
};

const createTransport = (
  responses: Map<string, unknown>,
  records: RequestRecord[]
): HttpTransport => ({
  fetch: async (
    method: string,
    endpoint: string,
    options?: RequestOptions,
    body?: unknown
  ) => {
    const record: RequestRecord = {
      method,
      endpoint,
      params: options?.params,
      body,
    };
    if (options?.auth !== undefined) {
      record.auth = options.auth;
    }
    records.push(record);

    return new Response(JSON.stringify(responses.get(endpoint)), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  },
});

describe("public client route mapping", () => {
  it("accepts snapshot responses from servers without margin enrichment", async () => {
    const transport = createTransport(
      new Map<string, unknown>([
        [
          "/v1/trader/state/authority",
          {
            authority: "authority",
            traderPdaIndex: 0,
            slot: 1,
            slotIndex: 2,
            snapshot: {
              version: 1,
              capabilities: {
                flags: 1,
                state: "active",
                capabilities: TRADER_CAPABILITIES,
              },
              makerFeeOverrideMultiplier: 1,
              takerFeeOverrideMultiplier: 1,
              subaccounts: [
                { subaccountIndex: 0, sequence: 1, collateral: "1000" },
              ],
            },
          },
        ],
      ]),
      []
    );
    const response = await new V1TradersClient(
      transport
    ).getTraderStateSnapshot("authority");
    expect(response.snapshot.subaccounts[0]).toMatchObject({
      subaccountIndex: 0,
      collateral: "1000",
      positions: [],
      orders: [],
    });
    expect(response.snapshot.subaccounts[0]).not.toHaveProperty("margin");
    expect(response.snapshot.subaccounts[0]).not.toHaveProperty("marginError");
  });

  it("validates margin values using shared token and risk schemas", () => {
    expect(TraderStateMarginSchema.parse(TRADER_STATE_MARGIN_RESPONSE)).toEqual(
      TRADER_STATE_MARGIN_RESPONSE
    );
    expect(
      TraderStateMarginSchema.safeParse({
        ...TRADER_STATE_MARGIN_RESPONSE,
        effectiveCollateral: "1.25",
      }).success
    ).toBe(false);
    expect(
      TraderStateMarginSchema.safeParse({
        ...TRADER_STATE_MARGIN_RESPONSE,
        riskState: "invalid",
      }).success
    ).toBe(false);
    expect(
      TraderStateMarginSchema.safeParse({
        ...TRADER_STATE_MARGIN_RESPONSE,
        riskTier: "invalid",
      }).success
    ).toBe(false);
    expect(
      TraderStateMarginSchema.safeParse({
        ...TRADER_STATE_MARGIN_RESPONSE,
        positions: { "SOL-PERP": { positionValue: TOKEN_AMOUNT } },
      }).success
    ).toBe(false);
  });

  it("parses optional exchange market stats snapshots", async () => {
    const records: RequestRecord[] = [];
    const responses = new Map<string, unknown>([
      [
        "/v1/view/exchange/markets",
        [
          {
            ...EXCHANGE_MARKET_RESPONSE,
            statsSnapshot: {
              slot: 123,
              slotIndex: 4,
              openInterestBaseLots: 12345,
              fundingStartIntervalTimestamp: "1700000000",
              cumulativeFundingRate: "-42",
            },
          },
        ],
      ],
    ]);
    const transport = createTransport(responses, records);
    const exchange = new V1ExchangeClient(transport);

    const [market] = await exchange.getMarkets();

    expect(market?.statsSnapshot).toEqual({
      slot: 123,
      slotIndex: 4,
      openInterestBaseLots: "12345",
      fundingStartIntervalTimestamp: "1700000000",
      cumulativeFundingRate: "-42",
    });

    responses.set("/v1/view/exchange/markets", [EXCHANGE_MARKET_RESPONSE]);
    const markets = new V1MarketsClient(transport);
    const [legacyMarket] = await markets.getMarkets();

    expect(legacyMarket?.statsSnapshot).toBeUndefined();
  });

  it("uses the public exchange and market routes", async () => {
    const records: RequestRecord[] = [];
    const transport = createTransport(
      new Map<string, unknown>([
        ["/v1/view/exchange", EXCHANGE_CONFIG_RESPONSE],
        ["/v1/exchange/snapshot", EXCHANGE_SNAPSHOT_RESPONSE],
        ["/v1/view/exchange/market/SOL", EXCHANGE_MARKET_RESPONSE],
        ["/v1/view/exchange/status", { active: true, gated: false }],
        ["/v1/view/exchange/keys", EXCHANGE_CONFIG_RESPONSE.keys],
        ["/v1/view/exchange/markets", [EXCHANGE_MARKET_RESPONSE]],
        [
          "/v1/market/SOL/stats",
          {
            market_id: 1,
            symbol: "SOL",
            timeframe: null,
            stats: [],
          },
        ],
        ["/v1/market/SOL/stats/latest", LATEST_MARKET_STATS_RESPONSE],
        ["/v1/markets/stats/latest", LATEST_MARKETS_STATS_RESPONSE],
        [
          "/v1/market/next-commodity-market-transition",
          {
            market: "cme_commodities",
            loadedAt: "2026-04-24T12:00:00Z",
            utcNextTransition: "2026-04-24T21:00:00Z",
            nextMarketState: "afterHours",
            currentState: "open",
          },
        ],
        [
          "/v1/market/XAU/next-market-calendar-transition",
          {
            market: "XAU",
            marketCalendarId: "cme_commodities",
            calendarUri:
              "https://phoenixcdn.trade/calendars/cme_commodities.toml",
            loadedAt: "2026-04-24T12:00:00Z",
            utcNextTransition: "2026-04-24T21:00:00Z",
            nextMarketState: "afterHours",
            currentState: "open",
          },
        ],
        [
          "/v1/market/commodity-calendar",
          {
            market: "cme_commodities",
            loadedAt: "2026-04-24T12:00:00Z",
            rawJson: "{}",
            calendar: {
              weeklySchedule: {},
              dateOverrides: {},
            },
          },
        ],
        [
          "/v1/market/SMSN/market-calendar",
          {
            market: "SMSN",
            marketCalendarId: "korea_equities",
            kind: "equities",
            description: "Korean equities",
            calendarUri:
              "https://phoenixcdn.trade/calendars/korea_equities.json",
            contentSha256:
              "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
            loadedAt: "2026-04-24T12:00:00Z",
            rawJson: "{}",
            calendar: {
              timezone: "Asia/Seoul",
              weeklySchedule: {},
              dateOverrides: {},
            },
          },
        ],
      ]),
      records
    );

    const exchange = new V1ExchangeClient(transport);
    const markets = new V1MarketsClient(transport);

    await exchange.getExchange();
    const snapshot = await exchange.getSnapshot();
    await exchange.getMarket("SOL");
    const status = await exchange.getStatus();
    await exchange.getKeys();
    await exchange.getMarkets();
    await markets.getMarkets();
    await markets.getMarket("SOL");
    await markets.getMarketStatsHistory("SOL", { limit: 25 });
    const latestStats = await markets.getLatestMarketStats("SOL");
    const latestMarketsStats = await markets.getLatestMarketsStats();
    await markets.getNextCommodityMarketTransition();
    await markets.getNextMarketCalendarTransition("XAU");
    await markets.getCommodityMarketCalendar();
    const calendar = await markets.getMarketCalendar("SMSN");
    expect(calendar.calendar?.timezone).toBe("Asia/Seoul");

    expect(snapshot.exchange.withdrawalsAvailable).toBe(true);
    expect(status.withdrawalsAvailable).toBe(true);
    expect(latestStats.timestamp_ms).toBe(1_710_000_000_000n);
    expect(latestMarketsStats.markets[1]?.timestamp_ms).toBe(
      1_710_000_001_000n
    );

    expect(records).toEqual([
      {
        method: "GET",
        endpoint: "/v1/view/exchange",
        params: undefined,
        body: undefined,
      },
      {
        method: "GET",
        endpoint: "/v1/exchange/snapshot",
        params: undefined,
        body: undefined,
      },
      {
        method: "GET",
        endpoint: "/v1/view/exchange/market/SOL",
        params: undefined,
        body: undefined,
      },
      {
        method: "GET",
        endpoint: "/v1/view/exchange/status",
        params: undefined,
        body: undefined,
      },
      {
        method: "GET",
        endpoint: "/v1/view/exchange/keys",
        params: undefined,
        body: undefined,
      },
      {
        method: "GET",
        endpoint: "/v1/view/exchange/markets",
        params: undefined,
        body: undefined,
      },
      {
        method: "GET",
        endpoint: "/v1/view/exchange/markets",
        params: undefined,
        body: undefined,
      },
      {
        method: "GET",
        endpoint: "/v1/view/exchange/market/SOL",
        params: undefined,
        body: undefined,
      },
      {
        method: "GET",
        endpoint: "/v1/market/SOL/stats",
        params: { limit: 25 },
        body: undefined,
      },
      {
        method: "GET",
        endpoint: "/v1/market/SOL/stats/latest",
        params: undefined,
        body: undefined,
      },
      {
        method: "GET",
        endpoint: "/v1/markets/stats/latest",
        params: undefined,
        body: undefined,
      },
      {
        method: "GET",
        endpoint: "/v1/market/next-commodity-market-transition",
        params: undefined,
        body: undefined,
      },
      {
        method: "GET",
        endpoint: "/v1/market/XAU/next-market-calendar-transition",
        params: undefined,
        body: undefined,
      },
      {
        method: "GET",
        endpoint: "/v1/market/commodity-calendar",
        params: undefined,
        body: undefined,
      },
      {
        method: "GET",
        endpoint: "/v1/market/SMSN/market-calendar",
        params: undefined,
        body: undefined,
      },
    ]);
  });

  it("parses latest market stats timestamp_ms like other big integer fields", () => {
    const parsed = LatestMarketStatsResponseSchema.parse(
      LATEST_MARKET_STATS_RESPONSE
    );
    expect(parsed.timestamp_ms).toBe(1_710_000_000_000n);
    const parsedCollection = LatestMarketsStatsResponseSchema.parse(
      LATEST_MARKETS_STATS_RESPONSE
    );
    expect(parsedCollection.markets[1]?.timestamp_ms).toBe(1_710_000_001_000n);
    expect(
      LatestMarketStatsResponseSchema.safeParse({
        ...LATEST_MARKET_STATS_RESPONSE,
        timestamp_ms: 1_710_000_000_000,
      }).success
    ).toBe(true);
    expect(
      LatestMarketStatsResponseSchema.safeParse({
        ...LATEST_MARKET_STATS_RESPONSE,
        timestamp_ms: 1_710_000_000_000n,
      }).success
    ).toBe(true);
    expect(
      LatestMarketStatsResponseSchema.safeParse({
        ...LATEST_MARKET_STATS_RESPONSE,
        timestamp_ms: 1_710_000_000_000.5,
      }).success
    ).toBe(false);
    expect(
      LatestMarketStatsResponseSchema.safeParse({
        ...LATEST_MARKET_STATS_RESPONSE,
        timestamp_ms: String(Number.MAX_SAFE_INTEGER + 1),
      }).success
    ).toBe(true);
    expect(
      LatestMarketStatsResponseSchema.safeParse({
        ...LATEST_MARKET_STATS_RESPONSE,
        timestamp_ms: Number.MAX_SAFE_INTEGER + 1,
      }).success
    ).toBe(false);
  });

  it("uses the public trader, history, and candle routes", async () => {
    const records: RequestRecord[] = [];
    const transport = createTransport(
      new Map<string, unknown>([
        ["/v1/view/trader/trader-pubkey", TRADER_VIEW_RESPONSE],
        ["/v1/view/trader-capabilities", { capabilities: [] }],
        [
          "/v1/trader/state/authority",
          {
            authority: "authority",
            traderPdaIndex: 0,
            slot: 1,
            slotIndex: 2,
            snapshot: {
              version: 1,
              capabilities: {
                flags: 1,
                state: "active",
                capabilities: {
                  placeLimitOrder: {
                    immediate: true,
                    viaColdActivation: false,
                  },
                  placeMarketOrder: {
                    immediate: true,
                    viaColdActivation: false,
                  },
                  riskIncreasingTrade: {
                    immediate: true,
                    viaColdActivation: false,
                  },
                  riskReducingTrade: {
                    immediate: true,
                    viaColdActivation: false,
                  },
                  depositCollateral: {
                    immediate: true,
                    viaColdActivation: false,
                  },
                  withdrawCollateral: {
                    immediate: true,
                    viaColdActivation: false,
                  },
                },
              },
              makerFeeOverrideMultiplier: 1,
              takerFeeOverrideMultiplier: 1,
              subaccounts: [
                {
                  subaccountIndex: 0,
                  sequence: 1,
                  collateral: "1000",
                  margin: TRADER_STATE_MARGIN_RESPONSE,
                },
                {
                  subaccountIndex: 1,
                  sequence: 2,
                  collateral: "500",
                  marginError: "margin_unavailable",
                },
              ],
            },
          },
        ],
        [
          "/v1/users/authority/pnl",
          [
            {
              timestamp: 1,
              startTime: 1,
              endTime: 2,
              cumulativePnl: 3,
              unrealizedPnl: 4,
              cumulativeFundingPayment: 5,
              cumulativeTakerFee: 6,
              cumulativeMakerFee: 7,
            },
          ],
        ],
        [
          "/v1/traders/trader-pubkey/collateral-history",
          { data: [], nextCursor: null, prevCursor: null, hasMore: false },
        ],
        [
          "/v1/users/user-pubkey/collateral-history",
          { data: [], nextCursor: null, prevCursor: null, hasMore: false },
        ],
        [
          "/v1/users/user-pubkey/liquidation-history",
          { data: [], nextCursor: null, prevCursor: null, hasMore: false },
        ],
        [
          "/v1/trader/authority/funding-history",
          { events: [], nextCursor: null, prevCursor: null, hasMore: false },
        ],
        [
          "/v1/users/user-pubkey/funding-hourly",
          { events: [], nextCursor: null, prevCursor: null, hasMore: false },
        ],
        [
          "/v1/trader/authority/order-history",
          { data: [], nextCursor: null, prevCursor: null, hasMore: false },
        ],
        [
          "/v1/traders/trader-pubkey/orders_v2",
          { data: [], nextCursor: null, prevCursor: null, hasMore: false },
        ],
        [
          "/v1/trader/authority/trades-history",
          { data: [], nextCursor: null, prevCursor: null, hasMore: false },
        ],
        [
          "/v1/trades/SOL/fills",
          {
            data: [
              {
                marketSymbol: "SOL",
                baseQty: "1",
                quoteQty: "10",
                price: "10",
                timestamp: "123",
                transactionSignature: "fill-sig",
                instructionType: "Fill",
              },
            ],
            nextCursor: null,
            prevCursor: null,
            hasMore: false,
          },
        ],
        [
          "/v1/traders/trader-pubkey/trades_v2",
          { data: [], nextCursor: null, prevCursor: null, hasMore: false },
        ],
        [
          "/v1/traders/trader-pubkey/portfolio-values",
          [
            {
              timestamp: 1,
              startTime: 1,
              endTime: 2,
              value: 3,
              positions: null,
            },
          ],
        ],
        [
          "/v1/traders/trader-pubkey/pnl",
          [
            {
              timestamp: 1,
              startTime: 1,
              endTime: 2,
              cumulativePnl: 3,
              unrealizedPnl: 4,
              cumulativeFundingPayment: 5,
              cumulativeTakerFee: 6,
              cumulativeMakerFee: 7,
            },
          ],
        ],
        [
          "/v1/candles/SOL",
          [
            {
              time: 60_000,
              open: 1,
              high: 2,
              low: 1,
              close: 2,
              volume: 3,
              tradeCount: 4,
            },
          ],
        ],
        [
          "/v1/funding/SOL/rates",
          {
            marketId: 1,
            symbol: "SOL",
            rates: [],
          },
        ],
        [
          "/v1/funding/overview",
          {
            series: [],
          },
        ],
        [
          "/v1/funding/overview/SOL",
          {
            marketId: 1,
            symbol: "SOL",
            points: [],
          },
        ],
        [
          "/v1/invite/check/wallet-abc",
          {
            whitelisted: false,
            whitelisted_at: null,
            invite_code_used: null,
          },
        ],
        [
          "/v1/referral/activate",
          {
            trader_pda: "trader-pda-123",
          },
        ],
        [
          "/v1/referral/activation-permission",
          {
            trader_onboarder: "onboarder-pubkey",
            risk_authority: "risk-authority",
            permission_account: "permission-account",
          },
        ],
        [
          "/v1/referral/activate-tx",
          {
            signature: "tx-signature",
            trader_pda: "trader-pda-456",
            referral_code: "ref-789",
            status: "submitted",
          },
        ],
        [
          "/v1/exchange/build-register-ixs",
          {
            instructions: [
              {
                data: [1, 2, 3],
                keys: [
                  {
                    pubkey: "fee-payer-abc",
                    isSigner: true,
                    isWritable: true,
                  },
                ],
                programId: "program-abc",
              },
            ],
            traderPda: "trader-pda-789",
            traderOnboarder: "onboarder-pubkey",
            txFeePayer: "fee-payer-abc",
            maxPositions: 128,
            includeRegisterTrader: true,
          },
        ],
        [
          "/v1/exchange/send-register-ixs",
          {
            signature: "tx-signature-789",
            traderPda: "trader-pda-789",
            traderOnboarder: "onboarder-pubkey",
            txFeePayer: "fee-payer-abc",
            maxPositions: 128,
            includeRegisterTrader: true,
          },
        ],
      ]),
      records
    );

    const traders = new V1TradersClient(transport);
    const collateral = new V1CollateralClient(transport);
    const funding = new V1FundingClient(transport);
    const exchange = new V1ExchangeClient(transport);
    const invite = new V1InviteClient(transport);
    const orders = new V1OrdersClient(transport);
    const trades = new V1TradesClient(transport);
    const candles = new V1CandlesClient(transport);

    const traderView = await traders.getTrader("trader-pubkey");
    await traders.getTraderCapabilities();
    const traderSnapshot = await traders.getTraderStateSnapshot("authority", {
      traderPdaIndex: 0,
    });
    const [healthySubaccount, failedSubaccount] =
      traderSnapshot.snapshot.subaccounts;
    expect(healthySubaccount?.margin?.effectiveCollateral).toEqual(
      traderView.effectiveCollateral
    );
    expect(healthySubaccount?.margin?.riskState).toBe(traderView.riskState);
    expect(healthySubaccount?.margin?.riskTier).toBe(traderView.riskTier);
    expect(
      healthySubaccount?.margin?.positions["SOL-PERP"].positionValue
    ).toEqual({
      value: 1250000,
      decimals: 6,
      ui: "1.25",
    });
    expect(healthySubaccount?.marginError).toBeUndefined();
    expect(failedSubaccount).toMatchObject({
      subaccountIndex: 1,
      sequence: 2,
      collateral: "500",
      marginError: "margin_unavailable",
      positions: [],
      orders: [],
    });
    expect(failedSubaccount?.margin).toBeUndefined();
    expect(traderSnapshot.snapshot.capabilities.state).toBe("active");
    const userPnl = await traders.getTraderPnl("authority", {
      resolution: "1h",
      limit: 10,
    });
    await collateral.getTraderPdaCollateralHistory("trader-pubkey", {
      limit: 10,
    });
    await collateral.getUserCollateralHistory("user-pubkey", {
      limit: 5,
      nextCursor: "next-cursor",
    });
    await trades.getUserLiquidationHistory("user-pubkey", {
      pdaIndex: 1,
      subaccountIndex: 2,
      symbol: "SOL-PERP",
      limit: 25,
      cursor: "liq-cursor",
    });
    await funding.getTraderFundingHistory("authority", {
      pdaIndex: 0,
      limit: 10,
      symbol: "SOL",
    });
    await funding.getUserFundingHourly("user-pubkey", {
      symbol: "SOL",
      limit: 5,
      cursor: "funding-cursor",
      traderPdaIndex: 2,
    });
    await funding.getFundingRateHistory("SOL", {
      startTime: 0,
      endTime: 0,
      limit: 25,
    });
    await funding.getFundingOverview({
      startTime: 0,
      endTime: 0,
      perMarketLimit: 10,
    });
    await funding.getFundingOverviewBySymbol("SOL", {
      startTime: 0,
      endTime: 0,
      perMarketLimit: 10,
    });
    await orders.getTraderOrderHistory("authority", {
      traderPdaIndex: 0,
      limit: 10,
      marketSymbol: "SOL",
      orderStatus: "open",
    });
    await orders.getTraderOrderHistoryV2("trader-pubkey", {
      marketSymbol: "SOL",
      limit: 5,
      cursor: "orders-v2-cursor",
      startTime: new Date("2025-01-01T00:00:00.000Z"),
      endTime: new Date("2025-01-02T00:00:00.000Z"),
    });
    await trades.getTraderTradesHistory("authority", {
      pdaIndex: 0,
      limit: 10,
      marketSymbol: "SOL",
    });
    const marketFills = await trades.getMarketFills("SOL", {
      limit: 3,
      cursor: "fills-cursor",
      startTime: 1_700_000_000_000,
      endTime: 1_700_000_060_000,
    });
    await trades.getTraderTradeHistoryV2("trader-pubkey", {
      marketSymbol: "SOL",
      limit: 5,
      cursor: "trades-v2-cursor",
      privyId: "privy-id",
    });
    await traders.getTraderPortfolioValues("trader-pubkey", {
      resolution: "1h",
      limit: 10,
    });
    const traderPnl = await traders.getTraderPnlValues("trader-pubkey", {
      limit: 10,
    });
    await candles.getCandles("SOL", {
      timeframe: "1m",
      startTime: 0,
      endTime: 60_000,
      limit: 100,
    });
    await invite.checkWallet("wallet-abc");
    await invite.activateReferral({
      authority: "authority-abc",
      referral_code: "ref-789",
    });
    await invite.getReferralActivationPermission();
    await invite.activateReferralTx({
      referral_code: "ref-789",
      trader_authority: "authority-abc",
      trader_pda_index: 1,
      trader_subaccount_index: 2,
      recent_blockhash: "recent-blockhash",
      transaction: "base64-transaction",
    });
    await exchange.buildRegisterIxs({
      traderAuthority: "authority-abc",
      txFeePayer: "fee-payer-abc",
      maxPositions: 128,
    });
    await exchange.sendRegisterIxs({
      transaction: "base64-transaction",
      traderAuthority: "authority-abc",
      txFeePayer: "fee-payer-abc",
      maxPositions: 128,
      traderPdaIndex: 0,
      traderSubaccountIndex: 0,
    });

    expect(marketFills.data[0]?.timestamp).toBe(123);
    expect(userPnl[0]?.cumulativeMakerFee).toBe(7);
    expect(traderPnl[0]?.cumulativeMakerFee).toBe(7);
    expect(traderView.verifyCapabilities()).toBe(true);

    expect(records).toEqual([
      {
        method: "GET",
        endpoint: "/v1/view/trader/trader-pubkey",
        params: undefined,
        body: undefined,
      },
      {
        method: "GET",
        endpoint: "/v1/view/trader-capabilities",
        params: undefined,
        body: undefined,
      },
      {
        method: "GET",
        endpoint: "/v1/trader/state/authority",
        params: { traderPdaIndex: 0 },
        body: undefined,
      },
      {
        method: "GET",
        endpoint: "/v1/users/authority/pnl",
        params: { resolution: "1h", limit: 10 },
        body: undefined,
      },
      {
        method: "GET",
        endpoint: "/v1/traders/trader-pubkey/collateral-history",
        params: { limit: 10 },
        body: undefined,
      },
      {
        method: "GET",
        endpoint: "/v1/users/user-pubkey/collateral-history",
        params: { limit: 5, nextCursor: "next-cursor" },
        body: undefined,
      },
      {
        method: "GET",
        endpoint: "/v1/users/user-pubkey/liquidation-history",
        params: {
          pdaIndex: 1,
          subaccountIndex: 2,
          symbol: "SOL-PERP",
          limit: 25,
          cursor: "liq-cursor",
        },
        body: undefined,
      },
      {
        method: "GET",
        endpoint: "/v1/trader/authority/funding-history",
        params: { traderPdaIndex: 0, symbol: "SOL", limit: 10 },
        body: undefined,
      },
      {
        method: "GET",
        endpoint: "/v1/users/user-pubkey/funding-hourly",
        params: {
          symbol: "SOL",
          limit: 5,
          cursor: "funding-cursor",
          traderPdaIndex: 2,
        },
        body: undefined,
      },
      {
        method: "GET",
        endpoint: "/v1/funding/SOL/rates",
        params: {
          startTime: 0,
          endTime: 0,
          limit: 25,
        },
        body: undefined,
      },
      {
        method: "GET",
        endpoint: "/v1/funding/overview",
        params: {
          startTime: 0,
          endTime: 0,
          perMarketLimit: 10,
        },
        body: undefined,
      },
      {
        method: "GET",
        endpoint: "/v1/funding/overview/SOL",
        params: {
          startTime: 0,
          endTime: 0,
          perMarketLimit: 10,
        },
        body: undefined,
      },
      {
        method: "GET",
        endpoint: "/v1/trader/authority/order-history",
        params: {
          traderPdaIndex: 0,
          marketSymbol: "SOL",
          limit: 10,
          orderStatus: "open",
        },
        body: undefined,
      },
      {
        method: "GET",
        endpoint: "/v1/traders/trader-pubkey/orders_v2",
        params: {
          market_symbol: "SOL",
          limit: 5,
          cursor: "orders-v2-cursor",
          start_time: "2025-01-01T00:00:00.000Z",
          end_time: "2025-01-02T00:00:00.000Z",
        },
        body: undefined,
      },
      {
        method: "GET",
        endpoint: "/v1/trader/authority/trades-history",
        params: { pdaIndex: 0, marketSymbol: "SOL", limit: 10 },
        body: undefined,
      },
      {
        method: "GET",
        endpoint: "/v1/trades/SOL/fills",
        params: {
          limit: 3,
          cursor: "fills-cursor",
          startTime: 1_700_000_000_000,
          endTime: 1_700_000_060_000,
        },
        body: undefined,
      },
      {
        method: "GET",
        endpoint: "/v1/traders/trader-pubkey/trades_v2",
        params: {
          market_symbol: "SOL",
          limit: 5,
          cursor: "trades-v2-cursor",
          privy_id: "privy-id",
        },
        body: undefined,
      },
      {
        method: "GET",
        endpoint: "/v1/traders/trader-pubkey/portfolio-values",
        params: { resolution: "1h", limit: 10 },
        body: undefined,
      },
      {
        method: "GET",
        endpoint: "/v1/traders/trader-pubkey/pnl",
        params: { limit: 10 },
        body: undefined,
      },
      {
        method: "GET",
        endpoint: "/v1/candles/SOL",
        params: {
          timeframe: "1m",
          startTime: 0,
          endTime: 60_000,
          limit: 100,
        },
        body: undefined,
      },
      {
        method: "GET",
        endpoint: "/v1/invite/check/wallet-abc",
        params: undefined,
        body: undefined,
      },
      {
        method: "POST",
        endpoint: "/v1/referral/activate",
        params: undefined,
        body: {
          authority: "authority-abc",
          referral_code: "ref-789",
        },
        auth: "required",
      },
      {
        method: "GET",
        endpoint: "/v1/referral/activation-permission",
        params: undefined,
        body: undefined,
      },
      {
        method: "POST",
        endpoint: "/v1/referral/activate-tx",
        params: undefined,
        body: {
          referral_code: "ref-789",
          trader_authority: "authority-abc",
          trader_pda_index: 1,
          trader_subaccount_index: 2,
          recent_blockhash: "recent-blockhash",
          transaction: "base64-transaction",
        },
      },
      {
        method: "POST",
        endpoint: "/v1/exchange/build-register-ixs",
        params: undefined,
        body: {
          traderAuthority: "authority-abc",
          txFeePayer: "fee-payer-abc",
          maxPositions: 128,
        },
      },
      {
        method: "POST",
        endpoint: "/v1/exchange/send-register-ixs",
        params: undefined,
        body: {
          transaction: "base64-transaction",
          traderAuthority: "authority-abc",
          txFeePayer: "fee-payer-abc",
          maxPositions: 128,
          traderPdaIndex: 0,
          traderSubaccountIndex: 0,
        },
      },
    ]);
  });

  it("uses the Phoenix-compatible market fills route", async () => {
    const records: RequestRecord[] = [];
    const transport = createTransport(
      new Map<string, unknown>([
        [
          "/v1/trades/SILVER/fills",
          { data: [], nextCursor: null, prevCursor: null, hasMore: false },
        ],
      ]),
      records
    );

    const trades = new V1TradesClient(transport);

    await trades.getMarketFills("SILVER", { limit: 250 });

    expect(records).toEqual([
      {
        method: "GET",
        endpoint: "/v1/trades/SILVER/fills",
        params: { limit: 250 },
        body: undefined,
      },
    ]);
  });

  it("keeps legacy authority-based trader collateral history calls working", async () => {
    const records: RequestRecord[] = [];
    const transport = createTransport(
      new Map<string, unknown>([
        [
          "/v1/trader/authority/collateral-history",
          { data: [], nextCursor: null, prevCursor: null, hasMore: false },
        ],
      ]),
      records
    );

    const collateral = new V1CollateralClient(transport);

    await collateral.getTraderCollateralHistory("authority", {
      pdaIndex: 0,
      limit: 25,
    });

    expect(records).toEqual([
      {
        method: "GET",
        endpoint: "/v1/trader/authority/collateral-history",
        params: { pdaIndex: 0, limit: 25 },
        body: undefined,
      },
    ]);
  });

  it("keeps default legacy trader collateral history calls authority-based", async () => {
    const records: RequestRecord[] = [];
    const transport = createTransport(
      new Map<string, unknown>([
        [
          "/v1/trader/authority/collateral-history",
          { data: [], nextCursor: null, prevCursor: null, hasMore: false },
        ],
      ]),
      records
    );

    const collateral = new V1CollateralClient(transport);

    await collateral.getTraderCollateralHistory("authority", {
      limit: 25,
    });

    expect(records).toEqual([
      {
        method: "GET",
        endpoint: "/v1/trader/authority/collateral-history",
        params: { limit: 25 },
        body: undefined,
      },
    ]);
  });

  it("uses the explicit trader-PDA collateral history route", async () => {
    const records: RequestRecord[] = [];
    const transport = createTransport(
      new Map<string, unknown>([
        [
          "/v1/traders/trader-pubkey/collateral-history",
          { data: [], nextCursor: null, prevCursor: null, hasMore: false },
        ],
      ]),
      records
    );

    const collateral = new V1CollateralClient(transport);

    await collateral.getTraderPdaCollateralHistory("trader-pubkey", {
      limit: 25,
    });

    expect(records).toEqual([
      {
        method: "GET",
        endpoint: "/v1/traders/trader-pubkey/collateral-history",
        params: { limit: 25 },
        body: undefined,
      },
    ]);
  });

  it("explains that referral activation requires user auth", async () => {
    const invite = new V1InviteClient({
      fetch: async (method, endpoint, options, body) => {
        expect(method).toBe("POST");
        expect(endpoint).toBe("/v1/referral/activate");
        expect(options?.auth).toBe("required");
        expect(body).toEqual({
          authority: "authority-abc",
          referral_code: "ref-789",
        });

        return new Response(
          JSON.stringify({
            error: "missing_access_token",
            message: "missing access token",
          }),
          {
            status: 401,
            headers: { "content-type": "application/json" },
          }
        );
      },
    });

    let error: unknown;
    try {
      await invite.activateReferral({
        authority: "authority-abc",
        referral_code: "ref-789",
      });
    } catch (caught) {
      error = caught;
    }

    expect(error).toBeInstanceOf(PhoenixHttpError);
    const httpError = error as PhoenixHttpError;
    expect(httpError.status).toBe(401);
    expect(httpError.code).toBe("missing_access_token");
    expect(httpError.message).toContain(
      "Referral activation requires an authenticated user session for the authority wallet"
    );
  });

  it("uses the server-built instruction routes", async () => {
    const records: RequestRecord[] = [];
    const transport = createTransport(
      new Map<string, unknown>([
        [
          "/v1/ix/place-isolated-limit-order",
          [
            {
              data: [1, 2, 3],
              keys: [
                {
                  pubkey: "11111111111111111111111111111111",
                  isSigner: false,
                  isWritable: false,
                },
              ],
              programId: "11111111111111111111111111111111",
            },
          ],
        ],
        [
          "/v1/ix/place-isolated-market-order",
          [
            {
              data: [4, 5, 6],
              keys: [
                {
                  pubkey: "11111111111111111111111111111111",
                  isSigner: true,
                  isWritable: true,
                },
              ],
              programId: "11111111111111111111111111111111",
            },
          ],
        ],
        [
          "/v1/ix/place-isolated-limit-order-with-conditionals",
          [
            {
              data: [16, 17, 18],
              keys: [
                {
                  pubkey: "11111111111111111111111111111111",
                  isSigner: true,
                  isWritable: true,
                },
              ],
              programId: "11111111111111111111111111111111",
            },
          ],
        ],
        [
          "/v1/ix/place-stop-loss-order",
          [
            {
              data: [19, 20, 21],
              keys: [
                {
                  pubkey: "11111111111111111111111111111111",
                  isSigner: true,
                  isWritable: true,
                },
              ],
              programId: "11111111111111111111111111111111",
            },
          ],
        ],
        [
          "/v1/ix/cancel-stop-loss-order",
          [
            {
              data: [22, 23, 24],
              keys: [
                {
                  pubkey: "11111111111111111111111111111111",
                  isSigner: true,
                  isWritable: false,
                },
              ],
              programId: "11111111111111111111111111111111",
            },
          ],
        ],
        [
          "/v1/ix/place-attached-conditional-order",
          [
            {
              data: [25, 26, 27],
              keys: [
                {
                  pubkey: "11111111111111111111111111111111",
                  isSigner: false,
                  isWritable: true,
                },
              ],
              programId: "11111111111111111111111111111111",
            },
          ],
        ],
        [
          "/v1/ix/place-position-conditional-order",
          [
            {
              data: [28, 29, 30],
              keys: [
                {
                  pubkey: "11111111111111111111111111111111",
                  isSigner: false,
                  isWritable: false,
                },
              ],
              programId: "11111111111111111111111111111111",
            },
          ],
        ],
        [
          "/v1/ix/place-isolated-limit-order-enhanced",
          {
            instructions: [
              {
                data: [7, 8, 9],
                keys: [
                  {
                    pubkey: "11111111111111111111111111111111",
                    isSigner: false,
                    isWritable: true,
                  },
                ],
                programId: "11111111111111111111111111111111",
              },
            ],
            estimatedLiquidationPriceUsd: 74.54,
          },
        ],
        [
          "/v1/ix/place-isolated-market-order-enhanced",
          {
            instructions: [
              {
                data: [10, 11, 12],
                keys: [
                  {
                    pubkey: "11111111111111111111111111111111",
                    isSigner: true,
                    isWritable: false,
                  },
                ],
                programId: "11111111111111111111111111111111",
              },
            ],
            estimatedLiquidationPriceUsd: 73.3,
          },
        ],
        [
          "/v1/ix/cancel-conditional-order",
          [
            {
              data: [13, 14, 15],
              keys: [
                {
                  pubkey: "11111111111111111111111111111111",
                  isSigner: true,
                  isWritable: true,
                },
              ],
              programId: "11111111111111111111111111111111",
            },
          ],
        ],
      ]),
      records
    );

    const orders = new V1OrdersClient(transport);

    const limitIxs = await orders.placeIsolatedLimitOrder({
      authority: "authority",
      symbol: "SOL",
      side: "buy",
      numBaseLots: 1,
    });
    const marketIxs = await orders.placeIsolatedMarketOrder({
      authority: "authority",
      symbol: "SOL",
      side: "sell",
      numBaseLots: 2,
    });
    const limitWithConditionalsIxs =
      await orders.placeIsolatedLimitOrderWithConditionals({
        authority: "authority",
        symbol: "SOL",
        side: "buy",
        price: 100,
        quantity: 1,
        greaterTrigger: {
          side: "sell",
          triggerPrice: 120,
          executionPrice: 119,
          orderKind: "limit",
        },
      });
    const stopLossIxs = await orders.placeStopLossOrder({
      authority: "authority",
      traderPdaIndex: 0,
      symbol: "SOL",
      side: "sell",
      stopLossTriggerPrice: 90,
      stopLossExecutionPrice: 89,
      orderKind: "ioc",
    });
    const cancelStopLossIxs = await orders.cancelStopLossOrder({
      authority: "authority",
      traderPdaIndex: 0,
      symbol: "SOL",
      executionDirection: "less_than",
    });
    const attachedConditionalIxs = await orders.placeAttachedConditionalOrder({
      authority: "authority",
      traderPdaIndex: 0,
      symbol: "SOL",
      orderSequenceNumber: "42",
      orderPriceInTicks: 1234,
      greaterTrigger: {
        side: "sell",
        triggerPriceInTicks: 1500,
      },
    });
    const positionConditionalIxs = await orders.placePositionConditionalOrder({
      authority: "authority",
      traderPdaIndex: 0,
      symbol: "SOL",
      sizePercent: 50,
      lessTrigger: {
        side: "buy",
        triggerPrice: 80,
        executionPrice: null,
      },
    });
    const enhancedLimitResult = await orders.placeIsolatedLimitOrderEnhanced({
      authority: "authority",
      symbol: "SOL",
      side: "buy",
      numBaseLots: 3,
    });
    const enhancedMarketResult = await orders.placeIsolatedMarketOrderEnhanced({
      authority: "authority",
      symbol: "SOL",
      side: "sell",
      numBaseLots: 4,
    });
    const cancelIxs = await orders.cancelConditionalOrder({
      authority: "authority",
      traderPdaIndex: 0,
      symbol: "SOL",
      conditionalOrderIndex: 7,
      executionDirection: "greater_than",
    });

    expect(limitIxs).toHaveLength(1);
    expect(marketIxs).toHaveLength(1);
    expect(limitWithConditionalsIxs).toHaveLength(1);
    expect(stopLossIxs).toHaveLength(1);
    expect(cancelStopLossIxs).toHaveLength(1);
    expect(attachedConditionalIxs).toHaveLength(1);
    expect(positionConditionalIxs).toHaveLength(1);
    expect(enhancedLimitResult.instructions).toHaveLength(1);
    expect(enhancedMarketResult.instructions).toHaveLength(1);
    expect(cancelIxs).toHaveLength(1);
    expect(enhancedLimitResult.estimatedLiquidationPriceUsd).toBe(74.54);
    expect(enhancedMarketResult.estimatedLiquidationPriceUsd).toBe(73.3);
    expect(records).toEqual([
      {
        method: "POST",
        endpoint: "/v1/ix/place-isolated-limit-order",
        params: undefined,
        body: {
          authority: "authority",
          symbol: "SOL",
          side: "buy",
          numBaseLots: 1,
        },
      },
      {
        method: "POST",
        endpoint: "/v1/ix/place-isolated-market-order",
        params: undefined,
        body: {
          authority: "authority",
          symbol: "SOL",
          side: "sell",
          numBaseLots: 2,
        },
      },
      {
        method: "POST",
        endpoint: "/v1/ix/place-isolated-limit-order-with-conditionals",
        params: undefined,
        body: {
          authority: "authority",
          symbol: "SOL",
          side: "buy",
          price: 100,
          quantity: 1,
          greaterTrigger: {
            side: "sell",
            triggerPrice: 120,
            executionPrice: 119,
            orderKind: "limit",
          },
        },
      },
      {
        method: "POST",
        endpoint: "/v1/ix/place-stop-loss-order",
        params: undefined,
        body: {
          authority: "authority",
          traderPdaIndex: 0,
          symbol: "SOL",
          side: "sell",
          stopLossTriggerPrice: 90,
          stopLossExecutionPrice: 89,
          orderKind: "ioc",
        },
      },
      {
        method: "POST",
        endpoint: "/v1/ix/cancel-stop-loss-order",
        params: undefined,
        body: {
          authority: "authority",
          traderPdaIndex: 0,
          symbol: "SOL",
          executionDirection: "less_than",
        },
      },
      {
        method: "POST",
        endpoint: "/v1/ix/place-attached-conditional-order",
        params: undefined,
        body: {
          authority: "authority",
          traderPdaIndex: 0,
          symbol: "SOL",
          orderSequenceNumber: "42",
          orderPriceInTicks: 1234,
          greaterTrigger: {
            side: "sell",
            triggerPriceInTicks: 1500,
          },
        },
      },
      {
        method: "POST",
        endpoint: "/v1/ix/place-position-conditional-order",
        params: undefined,
        body: {
          authority: "authority",
          traderPdaIndex: 0,
          symbol: "SOL",
          sizePercent: 50,
          lessTrigger: {
            side: "buy",
            triggerPrice: 80,
            executionPrice: null,
          },
        },
      },
      {
        method: "POST",
        endpoint: "/v1/ix/place-isolated-limit-order-enhanced",
        params: undefined,
        body: {
          authority: "authority",
          symbol: "SOL",
          side: "buy",
          numBaseLots: 3,
        },
      },
      {
        method: "POST",
        endpoint: "/v1/ix/place-isolated-market-order-enhanced",
        params: undefined,
        body: {
          authority: "authority",
          symbol: "SOL",
          side: "sell",
          numBaseLots: 4,
        },
      },
      {
        method: "POST",
        endpoint: "/v1/ix/cancel-conditional-order",
        params: undefined,
        body: {
          authority: "authority",
          traderPdaIndex: 0,
          symbol: "SOL",
          conditionalOrderIndex: 7,
          executionDirection: "greater_than",
        },
      },
    ]);
  });
});

describe("V1TradersClient.getTraderSubaccount", () => {
  const authority = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";

  const tradersReturning = (
    status: number,
    body: unknown,
    endpoints: string[]
  ): V1TradersClient =>
    new V1TradersClient({
      fetch: async (_method, endpoint) => {
        endpoints.push(endpoint);
        return new Response(JSON.stringify(body), {
          status,
          headers: { "content-type": "application/json" },
        });
      },
    });

  it("looks up the derived subaccount PDA and maps missing or uninitialized accounts to null", async () => {
    const pda = await getPhoenixTraderSubaccountAddress({
      authority: authority as Authority,
      traderPdaIndex: 1,
      subaccountIndex: 7,
    });

    const endpoints: string[] = [];
    const found = await tradersReturning(
      200,
      TRADER_VIEW_RESPONSE,
      endpoints
    ).getTraderSubaccount(authority, 1, 7);
    expect(endpoints).toEqual([`/v1/view/trader/${pda}`]);
    expect(found?.state).toBe("active");

    await expect(
      tradersReturning(
        200,
        { ...TRADER_VIEW_RESPONSE, state: "uninitialized" },
        []
      ).getTraderSubaccount(authority, 1, 7)
    ).resolves.toBeNull();
    await expect(
      tradersReturning(
        404,
        { error: "Trader not found" },
        []
      ).getTraderSubaccount(authority, 1, 7)
    ).resolves.toBeNull();
    await expect(
      tradersReturning(500, { error: "boom" }, []).getTraderSubaccount(
        authority,
        1,
        7
      )
    ).rejects.toThrow();
  });
});
