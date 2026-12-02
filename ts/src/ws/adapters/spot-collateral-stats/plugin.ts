import type { MessageHandlerPlugin } from "@/ws/plugins/types";
import type { Subscription } from "@/ws/types";
import { isRecord } from "../_utils/messageUtils";

const SPOT_COLLATERAL_STATS_KEY = "spotCollateralStats";

export const createSpotCollateralStatsPlugin = (): MessageHandlerPlugin => ({
  channel: "spotCollateralStats",
  validate: (message: unknown): boolean =>
    isRecord(message) && Array.isArray(message.assets),
  getKey: (): string => SPOT_COLLATERAL_STATS_KEY,
  handle: async (
    message: unknown,
    registry: Map<string, Subscription>
  ): Promise<void> => {
    registry.get(SPOT_COLLATERAL_STATS_KEY)?.onMsg(message);
  },
});
