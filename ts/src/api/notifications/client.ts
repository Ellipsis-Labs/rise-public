import z from "zod";
import type { HttpTransport, RequestSignalOptions } from "@/http/transport";
import { get, post } from "@/http/transport";
import { compactParams } from "@/api/utils/query";
import { withRequestSignal } from "@/api/utils/requestOptions";
import {
  AckNotificationsBodySchema,
  GetNotificationsResponseSchema,
  type AckBeforeTimestampBody,
  type AckNotificationsBody,
  type GetNotificationsQuery,
  type GetNotificationsResponse,
} from "./types";

export class V1NotificationsClient {
  constructor(private readonly httpClient: HttpTransport) {}

  async getNotificationsByTrader(
    traderPubkey: string,
    query?: GetNotificationsQuery,
    options?: RequestSignalOptions
  ): Promise<GetNotificationsResponse> {
    return get(
      this.httpClient,
      `/v1/traders/${encodeURIComponent(traderPubkey)}/notifications`,
      GetNotificationsResponseSchema,
      withRequestSignal(
        { params: compactParams(query as Record<string, unknown>) },
        options
      )
    );
  }

  async ackUpToTimestamp(
    traderPubkey: string,
    body: AckBeforeTimestampBody,
    options?: RequestSignalOptions
  ): Promise<{ ok: boolean }> {
    return post(
      this.httpClient,
      `/v1/traders/${encodeURIComponent(traderPubkey)}/notifications/ack/up-to`,
      z.object({ ok: z.boolean() }),
      body,
      withRequestSignal(undefined, options)
    );
  }

  async ackNotifications(
    traderPubkey: string,
    body: AckNotificationsBody,
    options?: RequestSignalOptions
  ): Promise<{ ok: boolean }> {
    return post(
      this.httpClient,
      `/v1/traders/${encodeURIComponent(traderPubkey)}/notifications/ack/notifications`,
      z.object({ ok: z.boolean() }),
      AckNotificationsBodySchema.parse(body),
      withRequestSignal(undefined, options)
    );
  }
}
