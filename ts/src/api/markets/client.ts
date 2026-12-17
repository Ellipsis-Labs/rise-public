import type { HttpTransport, RequestSignalOptions } from "@/http/transport";
import { get } from "@/http/transport";
import {
  type MarketSparklinesQuery,
  MarketSparklinesQuerySchema,
  type MarketSparklinesResponse,
  MarketSparklinesResponseSchema,
} from "@/api/markets/sparklines";
import type {
  CommodityMarketCalendarResponse,
  LatestMarketStatsResponse,
  LatestMarketsStatsResponse,
  MarketStatsHistoryParams,
  MarketStatsHistoryResponse,
  MarketCalendarRecord,
  MarketCalendarResponse,
  NextCommodityMarketTransition,
  NextMarketCalendarTransition,
} from "./types";
import {
  CommodityMarketCalendarResponseSchema,
  LatestMarketStatsResponseSchema,
  LatestMarketsStatsResponseSchema,
  MarketStatsHistoryResponseSchema,
  MarketCalendarRecordSchema,
  MarketCalendarResponseSchema,
  NextCommodityMarketTransitionSchema,
  NextMarketCalendarTransitionSchema,
} from "./types";
import { compactParams } from "@/api/utils/query";
import { withRequestSignal } from "@/api/utils/requestOptions";
import type { ExchangeMarketConfig } from "@/api/exchange";
import { ExchangeMarketConfigSchema } from "@/api/exchange";

export class V1MarketsClient {
  constructor(private http: HttpTransport) {}

  async getMarkets(
    options?: RequestSignalOptions
  ): Promise<ExchangeMarketConfig[]> {
    return get(
      this.http,
      "/v1/view/exchange/markets",
      ExchangeMarketConfigSchema.array(),
      withRequestSignal(undefined, options)
    );
  }

  async getMarket(
    symbol: string,
    options?: RequestSignalOptions
  ): Promise<ExchangeMarketConfig> {
    return get(
      this.http,
      `/v1/view/exchange/market/${encodeURIComponent(symbol)}`,
      ExchangeMarketConfigSchema,
      withRequestSignal(undefined, options)
    );
  }

  async getMarketStatsHistory(
    symbol: string,
    params?: MarketStatsHistoryParams,
    options?: RequestSignalOptions
  ): Promise<MarketStatsHistoryResponse> {
    return get(
      this.http,
      `/v1/market/${encodeURIComponent(symbol)}/stats`,
      MarketStatsHistoryResponseSchema,
      withRequestSignal({ params: compactParams(params) }, options)
    );
  }

  async getLatestMarketStats(
    symbol: string,
    options?: RequestSignalOptions
  ): Promise<LatestMarketStatsResponse> {
    return get(
      this.http,
      `/v1/market/${encodeURIComponent(symbol)}/stats/latest`,
      LatestMarketStatsResponseSchema,
      withRequestSignal(undefined, options)
    );
  }

  async getLatestMarketsStats(
    options?: RequestSignalOptions
  ): Promise<LatestMarketsStatsResponse> {
    return get(
      this.http,
      "/v1/markets/stats/latest",
      LatestMarketsStatsResponseSchema,
      withRequestSignal(undefined, options)
    );
  }

  async getSparklines(
    query: MarketSparklinesQuery,
    options?: RequestSignalOptions
  ): Promise<MarketSparklinesResponse> {
    const { symbols } = MarketSparklinesQuerySchema.parse(query);
    return get(
      this.http,
      "/v1/markets/sparklines",
      MarketSparklinesResponseSchema,
      withRequestSignal({ params: { symbols: symbols.join(",") } }, options)
    );
  }

  async getNextMarketCalendarTransition(
    symbol: string,
    options?: RequestSignalOptions
  ): Promise<NextMarketCalendarTransition> {
    return get(
      this.http,
      `/v1/market/${encodeURIComponent(symbol)}/next-market-calendar-transition`,
      NextMarketCalendarTransitionSchema,
      withRequestSignal(undefined, options)
    );
  }

  async getNextCommodityMarketTransition(
    options?: RequestSignalOptions
  ): Promise<NextCommodityMarketTransition> {
    return get(
      this.http,
      "/v1/market/next-commodity-market-transition",
      NextCommodityMarketTransitionSchema,
      withRequestSignal(undefined, options)
    );
  }

  async getMarketCalendar(
    symbol: string,
    options?: RequestSignalOptions
  ): Promise<MarketCalendarResponse> {
    return get(
      this.http,
      `/v1/market/${encodeURIComponent(symbol)}/market-calendar`,
      MarketCalendarResponseSchema,
      withRequestSignal(undefined, options)
    );
  }

  async getMarketCalendarById(
    marketCalendarId: string,
    options?: RequestSignalOptions
  ): Promise<MarketCalendarRecord> {
    return get(
      this.http,
      `/v1/market-calendar/${encodeURIComponent(marketCalendarId)}`,
      MarketCalendarRecordSchema,
      withRequestSignal(undefined, options)
    );
  }

  async getCommodityMarketCalendar(
    options?: RequestSignalOptions
  ): Promise<CommodityMarketCalendarResponse> {
    return get(
      this.http,
      "/v1/market/commodity-calendar",
      CommodityMarketCalendarResponseSchema,
      withRequestSignal(undefined, options)
    );
  }
}
