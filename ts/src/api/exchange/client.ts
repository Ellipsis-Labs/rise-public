import type { HttpTransport, RequestSignalOptions } from "@/http/transport";
import { get, post } from "@/http/transport";
import { withRequestSignal } from "@/api/utils/requestOptions";
import type {
  BuildRegisterIxsRequest,
  BuildRegisterIxsResponse,
  ExchangeConfig,
  ExchangeKeys,
  ExchangeMarketConfig,
  ExchangeSnapshotView,
  ExchangeStatusView,
  SendRegisterIxsRequest,
  SendRegisterIxsResponse,
} from "./types";
import {
  BuildRegisterIxsRequestSchema,
  BuildRegisterIxsResponseSchema,
  ExchangeConfigSchema,
  ExchangeKeysSchema,
  ExchangeMarketConfigSchema,
  ExchangeSnapshotViewSchema,
  ExchangeStatusViewSchema,
  SendRegisterIxsRequestSchema,
  SendRegisterIxsResponseSchema,
} from "./types";

export class V1ExchangeClient {
  constructor(private http: HttpTransport) {}

  async getExchange(options?: RequestSignalOptions): Promise<ExchangeConfig> {
    return get(
      this.http,
      "/v1/view/exchange",
      ExchangeConfigSchema,
      withRequestSignal(undefined, options)
    );
  }

  async getSnapshot(
    options?: RequestSignalOptions
  ): Promise<ExchangeSnapshotView> {
    return get(
      this.http,
      "/v1/exchange/snapshot",
      ExchangeSnapshotViewSchema,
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

  async getStatus(options?: RequestSignalOptions): Promise<ExchangeStatusView> {
    return get(
      this.http,
      "/v1/view/exchange/status",
      ExchangeStatusViewSchema,
      withRequestSignal(undefined, options)
    );
  }

  async getKeys(options?: RequestSignalOptions): Promise<ExchangeKeys> {
    return get(
      this.http,
      "/v1/view/exchange/keys",
      ExchangeKeysSchema,
      withRequestSignal(undefined, options)
    );
  }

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

  async buildRegisterIxs(
    request: BuildRegisterIxsRequest,
    options?: RequestSignalOptions
  ): Promise<BuildRegisterIxsResponse> {
    const payload = BuildRegisterIxsRequestSchema.parse(request);
    return post(
      this.http,
      "/v1/exchange/build-register-ixs",
      BuildRegisterIxsResponseSchema,
      payload,
      withRequestSignal(undefined, options)
    );
  }

  async sendRegisterIxs(
    request: SendRegisterIxsRequest,
    options?: RequestSignalOptions
  ): Promise<SendRegisterIxsResponse> {
    const payload = SendRegisterIxsRequestSchema.parse(request);
    return post(
      this.http,
      "/v1/exchange/send-register-ixs",
      SendRegisterIxsResponseSchema,
      payload,
      withRequestSignal(undefined, options)
    );
  }
}
