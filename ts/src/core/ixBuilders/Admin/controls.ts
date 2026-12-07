import { ConfigError } from "./params";

/**
 * Per-trader fee override multipliers in Phoenix's signed on-chain encoding.
 * The effective rate is the market rate times `(10 + multiplier) / 10`: zero
 * keeps the market rate and -10 removes it. These are not absolute micro rates.
 */
export interface TraderFeeOverrides {
  readonly makerFeeOverrideMultiplier: number;
  readonly takerFeeOverrideMultiplier: number;
}

/** Permission bits and optional expiry/action budget for a delegated signer. */
export interface PermissionConfig {
  readonly permission: bigint;
  /** Unix seconds; nonnegative values update the expiry and `null`/omitted preserves it. */
  readonly expiresAtTimestamp?: bigint | null;
  /** Positive action budget, or `null`/omitted for unlimited actions. */
  readonly allowedSignerActions?: bigint | null;
}

export enum CommodityMarketState {
  Active = 0,
  AfterHours = 1,
  Reopen = 2,
}

/** RWA session transition. Prices are ticks and expiry is Unix seconds. */
export interface CommodityStateUpdate {
  readonly state: CommodityMarketState;
  readonly lastKnownIndexPrice?: bigint | null;
  readonly lastIndexExpiryTimestamp: bigint;
  readonly emaPeriodSlots?: bigint | null;
}

export const validatePermissionConfig = (config: PermissionConfig): void => {
  if (config.permission < 0n || config.permission > 0xffff_ffff_ffff_ffffn) {
    throw ConfigError.invalidField("permission", "must fit in u64");
  }
  const expiresAt = config.expiresAtTimestamp ?? null;
  if (expiresAt !== null && expiresAt < 0n) {
    throw ConfigError.invalidField(
      "expires_at_timestamp",
      "must be nonnegative"
    );
  }
  const allowedActions = config.allowedSignerActions ?? null;
  if (allowedActions !== null && allowedActions <= 0n) {
    throw ConfigError.invalidField(
      "allowed_signer_actions",
      "must be positive; use null for unlimited actions"
    );
  }
};

export const validateCommodityStateUpdate = (
  update: CommodityStateUpdate
): void => {
  const lastPrice = update.lastKnownIndexPrice ?? null;
  const emaPeriod = update.emaPeriodSlots ?? null;
  if (
    (update.state === CommodityMarketState.Active && lastPrice !== null) ||
    (update.state === CommodityMarketState.AfterHours && lastPrice === null) ||
    lastPrice === 0n ||
    (lastPrice !== null) !== (update.lastIndexExpiryTimestamp !== 0n) ||
    emaPeriod === 0n
  ) {
    throw ConfigError.invalidField(
      "commodity_state",
      "requires a positive price and expiry in after-hours, clears both in active, and a positive EMA period"
    );
  }
};

export const validateTraderFeeOverrides = (fees: TraderFeeOverrides): void => {
  for (const [field, value] of [
    ["maker_fee_override_multiplier", fees.makerFeeOverrideMultiplier],
    ["taker_fee_override_multiplier", fees.takerFeeOverrideMultiplier],
  ] as const) {
    if (!Number.isInteger(value) || value < -128 || value > 127) {
      throw ConfigError.invalidField(field, "must fit in i8");
    }
  }
};
