import type { TwapOrdersQueryParams, TwapSnapshot } from "./twap";
import { TwapSnapshotSchema } from "./twap";
import type { HttpTransport } from "@/http/transport";
import type { ParamValue, RequestSignalOptions } from "@/http/transport";
import { get } from "@/http/transport";
import { withRequestSignal } from "@/api/utils/requestOptions";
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
    request?: TwapOrdersQueryParams,
    options?: RequestSignalOptions
  ): Promise<TwapSnapshot> {
    return get(
      this.http,
      `/v1/trader/${encodeURIComponent(authority)}/twap`,
      TwapSnapshotSchema,
      withRequestSignal(
        { params: request ? { ...request } : undefined },
        options
      )
    );
  }

  async getTrader(
    pubkey: string,
    options?: RequestSignalOptions
  ): Promise<TraderView> {
    return get(
      this.http,
      `/v1/view/trader/${pubkey}`,
      TraderViewSchema,
      withRequestSignal(undefined, options)
    );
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
    options?: {
      phoenixProgramAddress?: PhoenixProgramAddress;
    } & RequestSignalOptions
  ): Promise<TraderView | null> {
    const traderKey = await getPhoenixTraderSubaccountAddress({
      authority: address(authority) as Authority,
      traderPdaIndex: pdaIndex,
      subaccountIndex,
      phoenixProgramAddress: options?.phoenixProgramAddress,
    });
    try {
      const trader = await this.getTrader(traderKey, {
        signal: options?.signal,
      });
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
    request?: { traderPdaIndex?: number },
    options?: RequestSignalOptions
  ): Promise<TraderStateSnapshotResponse> {
    const params: Record<string, ParamValue> | undefined =
      request?.traderPdaIndex !== undefined
        ? { traderPdaIndex: request.traderPdaIndex }
        : undefined;

    return get(
      this.http,
      `/v1/trader/state/${encodeURIComponent(authority)}`,
      TraderStateSnapshotResponseSchema,
      withRequestSignal({ params }, options)
    );
  }

  async getTraderPnl(
    authority: string,
    request: PnlValuesRequest,
    options?: RequestSignalOptions
  ): Promise<PnlDataPoint[]> {
    return get(
      this.http,
      `/v1/users/${encodeURIComponent(authority)}/pnl`,
      PnlDataPointSchema.array(),
      withRequestSignal(
        { params: buildHistoricalValuesQuery(request) },
        options
      )
    );
  }

  async getTraderPortfolioValues(
    traderPubkey: string,
    request: HistoricalValuesRequest,
    options?: RequestSignalOptions
  ): Promise<PortfolioValueDataPoint[]> {
    return get(
      this.http,
      `/v1/traders/${encodeURIComponent(traderPubkey)}/portfolio-values`,
      PortfolioValueDataPointSchema.array(),
      withRequestSignal(
        { params: buildHistoricalValuesQuery(request) },
        options
      )
    );
  }

  async getTraderPnlValues(
    traderPubkey: string,
    request: PnlValuesRequest,
    options?: RequestSignalOptions
  ): Promise<PnlDataPoint[]> {
    return get(
      this.http,
      `/v1/traders/${encodeURIComponent(traderPubkey)}/pnl`,
      PnlDataPointSchema.array(),
      withRequestSignal(
        { params: buildHistoricalValuesQuery(request) },
        options
      )
    );
  }

  async getTraderCapabilities(
    options?: RequestSignalOptions
  ): Promise<TraderCapabilitiesMetadata> {
    return get(
      this.http,
      "/v1/view/trader-capabilities",
      TraderCapabilitiesMetadataSchema,
      withRequestSignal(undefined, options)
    );
  }

  async getTraderMarketPnl(
    traderPubkey: string,
    request?: TraderMarketPnLQueryParams,
    options?: RequestSignalOptions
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
      withRequestSignal({ params }, options)
    );
  }
}
