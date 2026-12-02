import type { SpotCollateralStatsUpdate } from "./wire";

export type SpotCollateralStatsPort = (
  signal?: AbortSignal
) => AsyncIterable<SpotCollateralStatsUpdate>;
