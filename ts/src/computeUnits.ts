const DEFAULT_MINIMUM_ORDER_COMPUTE_UNIT_LIMIT = 500_000;
const MAX_COMPUTE_UNIT_LIMIT = 1_400_000;
const BASE_ORDER_COMPUTE_UNITS = 200_000;
const COMPUTE_UNITS_PER_ACTIVE_MARKET = 1_250;
const COMPUTE_UNITS_PER_POSITION = 14_000;
const COMPUTE_UNIT_LIMIT_ROUNDING = 10_000;

export interface EstimateOrderComputeUnitLimitParams {
  /** Markets the exchange has active; margin checks walk each one. */
  activeMarketCount: number;
  /** Open positions on the subaccount placing the order. */
  positionCount: number;
  /** Floor for the estimate. Defaults to 500,000. */
  minimumComputeUnitLimit?: number;
}

/**
 * Compute-unit limit for an order-placement transaction:
 * `200_000 + 1_250 * activeMarketCount + 14_000 * positionCount`, rounded up
 * to a multiple of 10,000 and clamped to
 * `[minimumComputeUnitLimit, 1_400_000]`.
 */
export const estimateOrderComputeUnitLimit = ({
  activeMarketCount,
  positionCount,
  minimumComputeUnitLimit = DEFAULT_MINIMUM_ORDER_COMPUTE_UNIT_LIMIT,
}: EstimateOrderComputeUnitLimitParams): number => {
  for (const [name, value] of [
    ["activeMarketCount", activeMarketCount],
    ["positionCount", positionCount],
    ["minimumComputeUnitLimit", minimumComputeUnitLimit],
  ] as const) {
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new RangeError(`${name} must be a non-negative integer`);
    }
  }
  const estimate =
    Math.ceil(
      (BASE_ORDER_COMPUTE_UNITS +
        COMPUTE_UNITS_PER_ACTIVE_MARKET * activeMarketCount +
        COMPUTE_UNITS_PER_POSITION * positionCount) /
        COMPUTE_UNIT_LIMIT_ROUNDING
    ) * COMPUTE_UNIT_LIMIT_ROUNDING;
  return Math.min(
    MAX_COMPUTE_UNIT_LIMIT,
    Math.max(minimumComputeUnitLimit, estimate)
  );
};
