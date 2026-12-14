import type { HttpTransport } from "@/http/transport";
import { get } from "@/http/transport";
import type { ParamValue, RequestSignalOptions } from "@/http/transport";
import { withRequestSignal } from "@/api/utils/requestOptions";
import type {
  FillsResponse,
  MarketFillsResponse,
  MarketTradeHistoryRequest,
  TradeHistoryRequest,
  TradeHistoryV2Response,
  UserLiquidationHistoryRequest,
  UserLiquidationHistoryResponse,
} from "./types";
import {
  FillsResponseSchema,
  MarketFillsResponseSchema,
  TradeHistoryV2ResponseSchema,
  UserLiquidationHistoryResponseSchema,
} from "./types";

const buildTradeHistoryQuery = (
  request?: TradeHistoryRequest
): Record<string, ParamValue> | undefined => {
  if (!request) return undefined;

  const params: Record<string, ParamValue> = {};

  if (request.pdaIndex !== undefined) params.pdaIndex = request.pdaIndex;
  if (request.marketSymbol) params.marketSymbol = request.marketSymbol;
  if (request.limit !== undefined) params.limit = request.limit;
  if (request.cursor) params.cursor = request.cursor;
  if (request.privyId) params.privyId = request.privyId;

  return Object.keys(params).length > 0 ? params : undefined;
};

const buildMarketTradeHistoryQuery = (
  request?: MarketTradeHistoryRequest
): Record<string, ParamValue> | undefined => {
  if (!request) return undefined;

  const params: Record<string, ParamValue> = {};

  if (request.limit !== undefined) params.limit = request.limit;
  if (request.cursor) params.cursor = request.cursor;
  if (request.startTime !== undefined) params.startTime = request.startTime;
  if (request.endTime !== undefined) params.endTime = request.endTime;

  return Object.keys(params).length > 0 ? params : undefined;
};

const buildUserLiquidationHistoryQuery = (
  request?: UserLiquidationHistoryRequest
): Record<string, ParamValue> | undefined => {
  if (!request) return undefined;

  const params: Record<string, ParamValue> = {};

  if (request.pdaIndex !== undefined) params.pdaIndex = request.pdaIndex;
  if (request.subaccountIndex !== undefined)
    params.subaccountIndex = request.subaccountIndex;
  if (request.symbol) params.symbol = request.symbol;
  if (request.limit !== undefined) params.limit = request.limit;
  if (request.cursor) params.cursor = request.cursor;

  return Object.keys(params).length > 0 ? params : undefined;
};

const buildTradeHistoryV2Query = (
  request?: TradeHistoryRequest
): Record<string, ParamValue> | undefined => {
  if (!request) return undefined;

  const params: Record<string, ParamValue> = {};

  if (request.marketSymbol) params.market_symbol = request.marketSymbol;
  if (request.limit !== undefined) params.limit = request.limit;
  if (request.cursor) params.cursor = request.cursor;
  if (request.privyId) params.privy_id = request.privyId;

  return Object.keys(params).length > 0 ? params : undefined;
};

export class V1TradesClient {
  constructor(private readonly http: HttpTransport) {}

  async getUserLiquidationHistory(
    userPubkey: string,
    request?: UserLiquidationHistoryRequest,
    options?: RequestSignalOptions
  ): Promise<UserLiquidationHistoryResponse> {
    return get(
      this.http,
      `/v1/users/${encodeURIComponent(userPubkey)}/liquidation-history`,
      UserLiquidationHistoryResponseSchema,
      withRequestSignal(
        { params: buildUserLiquidationHistoryQuery(request) },
        options
      )
    );
  }

  async getTraderTradesHistory(
    authority: string,
    request?: TradeHistoryRequest,
    options?: RequestSignalOptions
  ): Promise<FillsResponse> {
    return get(
      this.http,
      `/v1/trader/${encodeURIComponent(authority)}/trades-history`,
      FillsResponseSchema,
      withRequestSignal({ params: buildTradeHistoryQuery(request) }, options)
    );
  }

  async getTraderTradeHistoryV2(
    traderPubkey: string,
    request?: TradeHistoryRequest,
    options?: RequestSignalOptions
  ): Promise<TradeHistoryV2Response> {
    return get(
      this.http,
      `/v1/traders/${encodeURIComponent(traderPubkey)}/trades_v2`,
      TradeHistoryV2ResponseSchema,
      withRequestSignal({ params: buildTradeHistoryV2Query(request) }, options)
    );
  }

  async getMarketFills(
    symbol: string,
    request?: MarketTradeHistoryRequest,
    options?: RequestSignalOptions
  ): Promise<MarketFillsResponse> {
    return get(
      this.http,
      `/v1/trades/${encodeURIComponent(symbol)}/fills`,
      MarketFillsResponseSchema,
      withRequestSignal(
        { params: buildMarketTradeHistoryQuery(request) },
        options
      )
    );
  }
}
