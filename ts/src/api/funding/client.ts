import type { HttpTransport } from "@/http/transport";
import { get } from "@/http/transport";
import type { ParamValue, RequestSignalOptions } from "@/http/transport";
import { withRequestSignal } from "@/api/utils/requestOptions";
import type {
  FundingHourlyHistoryResponse,
  FundingHourlyRequest,
  FundingOverviewRequest,
  FundingOverviewResponse,
  FundingOverviewSeries,
  FundingRateHistoryRequest,
  FundingRateHistoryResponse,
  TraderFundingHistoryRequest,
  TraderFundingHistoryResponse,
} from "./types";
import {
  FundingHourlyHistoryResponseSchema,
  FundingOverviewResponseSchema,
  FundingOverviewSeriesSchema,
  FundingRateHistoryResponseSchema,
  TraderFundingHistoryResponseSchema,
} from "./types";

const setDefinedParam = (
  params: Record<string, ParamValue>,
  key: string,
  value: ParamValue
) => {
  if (value !== undefined) {
    params[key] = value;
  }
};

const buildFundingRateHistoryQuery = (
  request?: FundingRateHistoryRequest
): Record<string, ParamValue> | undefined => {
  if (!request) return undefined;

  const params: Record<string, ParamValue> = {};

  setDefinedParam(params, "startTime", request.startTime);
  setDefinedParam(params, "endTime", request.endTime);
  setDefinedParam(params, "limit", request.limit);

  return Object.keys(params).length > 0 ? params : undefined;
};

const buildFundingOverviewQuery = (
  request?: FundingOverviewRequest
): Record<string, ParamValue> | undefined => {
  if (!request) return undefined;

  const params: Record<string, ParamValue> = {};

  setDefinedParam(params, "startTime", request.startTime);
  setDefinedParam(params, "endTime", request.endTime);
  setDefinedParam(params, "perMarketLimit", request.perMarketLimit);

  return Object.keys(params).length > 0 ? params : undefined;
};

export class V1FundingClient {
  constructor(private readonly http: HttpTransport) {}

  async getUserFundingHourly(
    userPubkey: string,
    request?: FundingHourlyRequest,
    options?: RequestSignalOptions
  ): Promise<FundingHourlyHistoryResponse> {
    const params: Record<string, ParamValue> = {};

    setDefinedParam(params, "symbol", request?.symbol);
    setDefinedParam(params, "limit", request?.limit);
    setDefinedParam(params, "cursor", request?.cursor);
    setDefinedParam(params, "traderPdaIndex", request?.traderPdaIndex);

    return get(
      this.http,
      `/v1/users/${encodeURIComponent(userPubkey)}/funding-hourly`,
      FundingHourlyHistoryResponseSchema,
      withRequestSignal(
        { params: Object.keys(params).length > 0 ? params : undefined },
        options
      )
    );
  }

  async getTraderFundingHistory(
    authority: string,
    request?: TraderFundingHistoryRequest,
    options?: RequestSignalOptions
  ): Promise<TraderFundingHistoryResponse> {
    const params: Record<string, ParamValue> = {};

    setDefinedParam(params, "traderPdaIndex", request?.pdaIndex);
    setDefinedParam(params, "symbol", request?.symbol);
    setDefinedParam(params, "startTime", request?.startTime);
    setDefinedParam(params, "endTime", request?.endTime);
    setDefinedParam(params, "limit", request?.limit);
    setDefinedParam(params, "cursor", request?.cursor);
    setDefinedParam(params, "resolution", request?.resolution);

    return get(
      this.http,
      `/v1/trader/${encodeURIComponent(authority)}/funding-history`,
      TraderFundingHistoryResponseSchema,
      withRequestSignal(
        { params: Object.keys(params).length > 0 ? params : undefined },
        options
      )
    );
  }

  async getFundingRateHistory(
    symbol: string,
    request?: FundingRateHistoryRequest,
    options?: RequestSignalOptions
  ): Promise<FundingRateHistoryResponse> {
    return get(
      this.http,
      `/v1/funding/${encodeURIComponent(symbol)}/rates`,
      FundingRateHistoryResponseSchema,
      withRequestSignal(
        { params: buildFundingRateHistoryQuery(request) },
        options
      )
    );
  }

  async getFundingOverview(
    request?: FundingOverviewRequest,
    options?: RequestSignalOptions
  ): Promise<FundingOverviewResponse> {
    return get(
      this.http,
      "/v1/funding/overview",
      FundingOverviewResponseSchema,
      withRequestSignal({ params: buildFundingOverviewQuery(request) }, options)
    );
  }

  async getFundingOverviewBySymbol(
    symbol: string,
    request?: FundingOverviewRequest,
    options?: RequestSignalOptions
  ): Promise<FundingOverviewSeries> {
    return get(
      this.http,
      `/v1/funding/overview/${encodeURIComponent(symbol)}`,
      FundingOverviewSeriesSchema,
      withRequestSignal({ params: buildFundingOverviewQuery(request) }, options)
    );
  }
}
