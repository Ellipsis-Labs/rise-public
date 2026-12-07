import type { TwapOrdersQueryParams, TwapSnapshot } from "./twap";
import { TwapSnapshotSchema } from "./twap";
import type { HttpTransport } from "@/http/transport";
import type { ParamValue } from "@/http/transport";
import { get } from "@/http/transport";
import { PhoenixHttpError } from "@/errors";
import { getPhoenixTraderSubaccountAddress } from "@/pdas";
import type { Authority, PhoenixProgramAddress } from "@/primitives";
import { address } from "@solana/kit";
import type { TraderStateSnapshotResponse } from "./traderState";
import type {
  HistoricalValuesRequest,
  PnlDataPoint,
  PnlValuesRequest,
  PortfolioValueDataPoint,
  TraderCapabilitiesMetadata,
  TraderMarketPnLQueryParams,
  TraderMarketPnLSeries,
  TraderView,
} from "./types";
import {
  PnlDataPointSchema,
  PortfolioValueDataPointSchema,
  TraderCapabilitiesMetadataSchema,
  TraderMarketPnLSeriesSchema,
  TraderViewSchema,
} from "./types";
import { TraderStateSnapshotResponseSchema } from "./traderState";

const buildHistoricalValuesQuery = (
  request: PnlValuesRequest
): Record<string, ParamValue> => {
  const params: Record<string, ParamValue> = {};

  if (request.resolution !== undefined) params.resolution = request.resolution;
  if (request.startTime !== undefined) params.startTime = request.startTime;
  if (request.endTime !== undefined) params.endTime = request.endTime;
  if (request.limit !== undefined) params.limit = request.limit;
  if (request.includeEarliest !== undefined) {
    params.includeEarliest = request.includeEarliest;
  }
  if (request.includeLatest !== undefined) {
    params.includeLatest = request.includeLatest;
  }

  return params;
};

export class V1TradersClient {
  constructor(private http: HttpTransport) {}

  /** Returns the trader's TWAP accounts, including dust execution parameters. */
  async getTwap(
    authority: string,
    request?: TwapOrdersQueryParams
  ): Promise<TwapSnapshot> {
    return get(
      this.http,
      `/v1/trader/${encodeURIComponent(authority)}/twap`,
      TwapSnapshotSchema,
      { params: request ? { ...request } : undefined }
    );
  }

  async getTrader(pubkey: string): Promise<TraderView> {
    return get(this.http, `/v1/view/trader/${pubkey}`, TraderViewSchema);
  }

  /**
   * The trader account for one subaccount of `authority`'s trader PDA
   * (`subaccountIndex` 0 is cross margin, `1..=255` are isolated), or `null`
   * when that account does not exist or is uninitialized.
   *
   * `phoenixProgramAddress` defaults to the mainnet Phoenix program; pass it
   * when targeting another deployment.
   */
  async getTraderSubaccount(
    authority: string,
    pdaIndex: number,
    subaccountIndex: number,
    options?: { phoenixProgramAddress?: PhoenixProgramAddress }
  ): Promise<TraderView | null> {
    const traderKey = await getPhoenixTraderSubaccountAddress({
      authority: address(authority) as Authority,
      traderPdaIndex: pdaIndex,
      subaccountIndex,
      phoenixProgramAddress: options?.phoenixProgramAddress,
    });
    try {
      const trader = await this.getTrader(traderKey);
      return trader.state.toLowerCase() === "uninitialized" ? null : trader;
    } catch (error) {
      if (error instanceof PhoenixHttpError && error.status === 404) {
        return null;
      }
      throw error;
    }
  }

  async getTraderStateSnapshot(
    authority: string,
    request?: { traderPdaIndex?: number }
  ): Promise<TraderStateSnapshotResponse> {
    const params: Record<string, ParamValue> | undefined =
      request?.traderPdaIndex !== undefined
        ? { traderPdaIndex: request.traderPdaIndex }
        : undefined;

    return get(
      this.http,
      `/v1/trader/state/${encodeURIComponent(authority)}`,
      TraderStateSnapshotResponseSchema,
      { params }
    );
  }

  async getTraderPnl(
    authority: string,
    request: PnlValuesRequest
  ): Promise<PnlDataPoint[]> {
    return get(
      this.http,
      `/v1/users/${encodeURIComponent(authority)}/pnl`,
      PnlDataPointSchema.array(),
      { params: buildHistoricalValuesQuery(request) }
    );
  }

  async getTraderPortfolioValues(
    traderPubkey: string,
    request: HistoricalValuesRequest
  ): Promise<PortfolioValueDataPoint[]> {
    return get(
      this.http,
      `/v1/traders/${encodeURIComponent(traderPubkey)}/portfolio-values`,
      PortfolioValueDataPointSchema.array(),
      { params: buildHistoricalValuesQuery(request) }
    );
  }

  async getTraderPnlValues(
    traderPubkey: string,
    request: PnlValuesRequest
  ): Promise<PnlDataPoint[]> {
    return get(
      this.http,
      `/v1/traders/${encodeURIComponent(traderPubkey)}/pnl`,
      PnlDataPointSchema.array(),
      { params: buildHistoricalValuesQuery(request) }
    );
  }

  async getTraderCapabilities(): Promise<TraderCapabilitiesMetadata> {
    return get(
      this.http,
      "/v1/view/trader-capabilities",
      TraderCapabilitiesMetadataSchema
    );
  }

  async getTraderMarketPnl(
    traderPubkey: string,
    request?: TraderMarketPnLQueryParams
  ): Promise<TraderMarketPnLSeries[]> {
    const params: Record<string, ParamValue> | undefined = request
      ? {
          resolution: request.resolution,
          ...(request.startTime !== undefined
            ? { startTime: request.startTime }
            : {}),
          ...(request.endTime !== undefined
            ? { endTime: request.endTime }
            : {}),
          ...(request.limit !== undefined ? { limit: request.limit } : {}),
          ...(request.symbols && request.symbols.length > 0
            ? { symbols: request.symbols }
            : {}),
        }
      : undefined;

    return get(
      this.http,
      `/v1/traders/${encodeURIComponent(traderPubkey)}/pnl/markets`,
      TraderMarketPnLSeriesSchema.array(),
      { params }
    );
  }
}
