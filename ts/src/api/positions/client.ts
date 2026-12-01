import type { HttpTransport } from "@/http/transport";
import { get } from "@/http/transport";
import { compactParams } from "@/api/utils/query";
import type {
  PositionEventsResponse,
  PositionListRequest,
  PositionListResponse,
  PositionPageRequest,
  PositionSeries,
  PositionSeriesRequest,
  PositionSummary,
  PositionTradesResponse,
} from "./types";
import {
  PositionEventsResponseSchema,
  PositionListResponseSchema,
  PositionSeriesSchema,
  PositionSummarySchema,
  PositionTradesResponseSchema,
} from "./types";

const userPositionPath = (
  userPubkey: string,
  positionId: string,
  suffix = ""
): string =>
  `/v1/users/${encodeURIComponent(userPubkey)}/positions/${encodeURIComponent(positionId)}${suffix}`;

export class V1PositionsClient {
  constructor(private readonly http: HttpTransport) {}

  /**
   * Positions of one of the user's traders: open ones first, newest opened
   * first, then closed ones, newest closed first.
   */
  async getUserPositions(
    userPubkey: string,
    request: PositionListRequest
  ): Promise<PositionListResponse> {
    const { at, ...rest } = request;
    return get(
      this.http,
      `/v1/users/${encodeURIComponent(userPubkey)}/positions`,
      PositionListResponseSchema,
      {
        params: compactParams({
          ...rest,
          at: at
            ? `${at.trade.slot}-${at.trade.slotIndex}-${at.trade.eventIndex}`
            : undefined,
          atSubaccountIndex: at?.subaccountIndex,
          atMarketSymbol: at?.marketSymbol,
        }),
      }
    );
  }

  /** One position of one of the user's traders. */
  async getUserPosition(
    userPubkey: string,
    positionId: string,
    traderPdaIndex: number
  ): Promise<PositionSummary> {
    return get(
      this.http,
      userPositionPath(userPubkey, positionId),
      PositionSummarySchema,
      { params: { traderPdaIndex } }
    );
  }

  /** One position by id alone, whichever user's trader holds it. */
  async getPosition(positionId: string): Promise<PositionSummary> {
    return get(
      this.http,
      `/v1/positions/${encodeURIComponent(positionId)}`,
      PositionSummarySchema
    );
  }

  /** Events of one position, oldest first. */
  async getUserPositionEvents(
    userPubkey: string,
    positionId: string,
    request: PositionPageRequest
  ): Promise<PositionEventsResponse> {
    return get(
      this.http,
      userPositionPath(userPubkey, positionId, "/events"),
      PositionEventsResponseSchema,
      { params: compactParams(request) }
    );
  }

  /** Trades of one position, oldest first. */
  async getUserPositionTrades(
    userPubkey: string,
    positionId: string,
    request: PositionPageRequest
  ): Promise<PositionTradesResponse> {
    return get(
      this.http,
      userPositionPath(userPubkey, positionId, "/trades"),
      PositionTradesResponseSchema,
      { params: compactParams(request) }
    );
  }

  /** One position sampled over its life. */
  async getUserPositionSeries(
    userPubkey: string,
    positionId: string,
    request: PositionSeriesRequest
  ): Promise<PositionSeries> {
    return get(
      this.http,
      userPositionPath(userPubkey, positionId, "/series"),
      PositionSeriesSchema,
      { params: compactParams(request) }
    );
  }
}
