import type { HttpTransport, RequestSignalOptions } from "@/http/transport";
import { get } from "@/http/transport";
import { compactParams } from "@/api/utils/query";
import { withRequestSignal } from "@/api/utils/requestOptions";
import type { OrderbookQueryParams, OrderbookView } from "./types";
import { OrderbookViewSchema } from "./types";

export class V1OrderbookClient {
  constructor(private readonly http: HttpTransport) {}

  async getOrderbook(
    symbol: string,
    params?: OrderbookQueryParams,
    options?: RequestSignalOptions
  ): Promise<OrderbookView> {
    return get(
      this.http,
      `/v1/view/orderbook/${encodeURIComponent(symbol)}`,
      OrderbookViewSchema,
      withRequestSignal({ params: compactParams(params) }, options)
    );
  }
}
