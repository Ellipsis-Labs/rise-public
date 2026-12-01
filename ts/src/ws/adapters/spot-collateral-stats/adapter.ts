import { createUpdateStream } from "@/ws/adapters/_utils";
import type { WsClient } from "@/ws/types";
import { applyStrictModeRecursive } from "@/ws/zodStrictMode";
import type { SpotCollateralStatsPort } from "./ports";
import {
  SpotCollateralStatsMsgSchema,
  type SpotCollateralStatsMsg,
  type SpotCollateralStatsUpdate,
} from "./wire";

export type SpotCollateralStatsAdapter = SpotCollateralStatsPort;

export interface SpotCollateralStatsAdapterOptions {
  buffer?: number;
}

export const createSpotCollateralStatsAdapter = (
  ws: WsClient,
  opts?: SpotCollateralStatsAdapterOptions,
  strictMode?: boolean
): SpotCollateralStatsAdapter => {
  const schema = strictMode
    ? applyStrictModeRecursive(SpotCollateralStatsMsgSchema)
    : SpotCollateralStatsMsgSchema;

  return createUpdateStream<
    SpotCollateralStatsMsg,
    SpotCollateralStatsUpdate,
    []
  >(
    ws,
    {
      channel: "spotCollateralStats",
      schema,
      buildKey: () => "spotCollateralStats",
      buildSubParams: () => ({}),
      processMessage: (message) => ({
        slot: message.slot,
        slotIndex: message.slotIndex,
        assets: message.assets,
        ...(message.events === undefined ? {} : { events: message.events }),
      }),
      schemaErrorMessage: "Failed to parse SpotCollateralStats message",
    },
    opts
  );
};
