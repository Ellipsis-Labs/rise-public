import { getBase58Encoder, type Address } from "@solana/kit";

const SYSTEM_DEFAULT_ADDRESS = "11111111111111111111111111111111";
const MAX_U32 = 0xffff_ffffn;
const MAX_U64 = 0xffff_ffff_ffff_ffffn;
const MAX_WITHDRAWAL_FEE_QUOTE_LOTS = 4_078_560n;

export type ConfigErrorKind =
  "invalid_symbol" | "invalid_field" | "empty_update" | "address_derivation";

/** Error thrown when constructing an invalid exchange administration instruction. */
export class ConfigError extends Error {
  public readonly kind: ConfigErrorKind;
  public readonly field?: string;
  public readonly reason?: string;

  public constructor(
    kind: ConfigErrorKind,
    message: string,
    field?: string,
    reason?: string
  ) {
    super(message);
    this.name = "ConfigError";
    this.kind = kind;
    this.field = field;
    this.reason = reason;
  }

  public static invalidSymbol(): ConfigError {
    return new ConfigError(
      "invalid_symbol",
      "symbol must contain 1 to 16 ASCII bytes and no NUL bytes"
    );
  }

  public static invalidField(field: string, reason: string): ConfigError {
    return new ConfigError(
      "invalid_field",
      `invalid configuration field ${field}: ${reason}`,
      field,
      reason
    );
  }

  public static emptyUpdate(): ConfigError {
    return new ConfigError(
      "empty_update",
      "at least one configuration change is required"
    );
  }

  public static addressDerivation(): ConfigError {
    return new ConfigError(
      "address_derivation",
      "could not derive configuration account address"
    );
  }
}

export const encodeAdminSymbolBytes = (symbol: string): Uint8Array => {
  if (symbol.length === 0 || symbol.length > 16) {
    throw ConfigError.invalidSymbol();
  }
  const out = new Uint8Array(16);
  for (let i = 0; i < symbol.length; i++) {
    const code = symbol.charCodeAt(i);
    if (code === 0 || code > 0x7f) {
      throw ConfigError.invalidSymbol();
    }
    out[i] = code;
  }
  return out;
};

/** Existing accounts supplied when initializing an exchange. */
export interface ExchangeAccounts {
  readonly canonicalTokenMint: Address;
  readonly perpAssetMap: Address;
  readonly withdrawQueue: Address;
}

/** Accounts identifying a market and its exchange asset map. */
export interface MarketAccounts {
  readonly perpAssetMap: Address;
  readonly orderbook: Address;
}

/**
 * Initial exchange capacity and withdrawal budgets.
 *
 * Defaults allocate up to 1,024 nodes per arena in batches of 64. Budgets are
 * expressed in quote lots (one million quote lots per quote token).
 */
export interface AdminExchangeConfig {
  readonly globalTraderIndexNumNodesPerArena: number;
  readonly activeTraderBufferNumNodesPerArena: number;
  readonly multiArenaNumAdditionalNodes: number;
  readonly withdrawThrottleMaxBudget: bigint;
  readonly withdrawThrottleReplenishAmountPerSlot: bigint;
}

export const DEFAULT_EXCHANGE_CONFIG: AdminExchangeConfig = {
  globalTraderIndexNumNodesPerArena: 1024,
  activeTraderBufferNumNodesPerArena: 1024,
  multiArenaNumAdditionalNodes: 64,
  withdrawThrottleMaxBudget: 100_000_000_000_000n,
  withdrawThrottleReplenishAmountPerSlot: 1_000_000_000_000n,
};

export const validateExchangeConfig = (config: AdminExchangeConfig): void => {
  assertU32(
    "global_trader_index_num_nodes_per_arena",
    config.globalTraderIndexNumNodesPerArena
  );
  assertU32(
    "active_trader_buffer_num_nodes_per_arena",
    config.activeTraderBufferNumNodesPerArena
  );
  assertU32(
    "multi_arena_num_additional_nodes",
    config.multiArenaNumAdditionalNodes
  );
  assertU64("withdraw_throttle_max_budget", config.withdrawThrottleMaxBudget);
  assertU64(
    "withdraw_throttle_replenish_amount_per_slot",
    config.withdrawThrottleReplenishAmountPerSlot
  );

  if (
    config.multiArenaNumAdditionalNodes === 0 ||
    config.globalTraderIndexNumNodesPerArena <
      config.multiArenaNumAdditionalNodes ||
    config.activeTraderBufferNumNodesPerArena <
      config.multiArenaNumAdditionalNodes
  ) {
    throw ConfigError.invalidField(
      "arena_capacity",
      "growth must be positive and fit within each arena"
    );
  }
};

export class ExchangeConfigBuilder {
  private config: AdminExchangeConfig = { ...DEFAULT_EXCHANGE_CONFIG };

  public globalTraderIndexNumNodesPerArena(capacity: number): this {
    this.config = {
      ...this.config,
      globalTraderIndexNumNodesPerArena: capacity,
    };
    return this;
  }

  public activeTraderBufferNumNodesPerArena(capacity: number): this {
    this.config = {
      ...this.config,
      activeTraderBufferNumNodesPerArena: capacity,
    };
    return this;
  }

  public multiArenaNumAdditionalNodes(growth: number): this {
    this.config = { ...this.config, multiArenaNumAdditionalNodes: growth };
    return this;
  }

  public withdrawThrottleMaxBudget(budget: bigint): this {
    this.config = { ...this.config, withdrawThrottleMaxBudget: budget };
    return this;
  }

  public withdrawThrottleReplenishAmountPerSlot(amount: bigint): this {
    this.config = {
      ...this.config,
      withdrawThrottleReplenishAmountPerSlot: amount,
    };
    return this;
  }

  public build(): AdminExchangeConfig {
    validateExchangeConfig(this.config);
    return { ...this.config };
  }
}

export const createExchangeConfigBuilder = (): ExchangeConfigBuilder =>
  new ExchangeConfigBuilder();

/** Market-wide fee rates in millionths; negative maker rates are rebates. */
export interface AdminMarketFees {
  readonly takerFeeMicro: number;
  readonly makerFeeMicro: number;
}

export const DEFAULT_MARKET_FEES: AdminMarketFees = {
  takerFeeMicro: 0,
  makerFeeMicro: 0,
};

export const validateMarketFees = (fees: AdminMarketFees): void => {
  if (fees === null || fees === undefined || typeof fees !== "object") {
    throw ConfigError.invalidField("fees", "must be an object");
  }
  assertU32("fees.taker_fee_micro", fees.takerFeeMicro);
  assertI32("fees.maker_fee_micro", fees.makerFeeMicro);
};

/** Maximum leverage for positions up to `upperBoundSize` base lots. */
export interface AdminLeverageTier {
  readonly upperBoundSize: bigint;
  readonly maxLeverage: bigint;
  /** Limit-order risk factor in basis points (0 to 10,000). */
  readonly limitOrderRiskFactor: bigint;
}

export type AdminLeverageTiers = readonly [
  AdminLeverageTier,
  AdminLeverageTier,
  AdminLeverageTier,
  AdminLeverageTier,
];

/** Liquidation thresholds in basis points, ordered from greatest to least. */
export interface AdminRiskFactors {
  readonly maintenanceBps: number;
  readonly backstopBps: number;
  readonly highRiskBps: number;
}

export const DEFAULT_RISK_FACTORS: AdminRiskFactors = {
  maintenanceBps: 6700,
  backstopBps: 5000,
  highRiskBps: 2000,
};

export const validateRiskFactors = (factors: AdminRiskFactors): void => {
  assertU16("risk_factors.maintenance_bps", factors.maintenanceBps);
  assertU16("risk_factors.backstop_bps", factors.backstopBps);
  assertU16("risk_factors.high_risk_bps", factors.highRiskBps);
  if (
    factors.highRiskBps === 0 ||
    factors.highRiskBps > factors.backstopBps ||
    factors.backstopBps > factors.maintenanceBps ||
    factors.maintenanceBps > 10_000
  ) {
    throw ConfigError.invalidField(
      "risk_factors",
      "require 0 < high_risk <= backstop <= maintenance <= 10000"
    );
  }
};

/** Market states supported by the exchange administration API. */
export enum AdminMarketStatus {
  Active = 1,
  PostOnly = 2,
  Paused = 3,
}

/** Withdrawal updates; omitted/null fields retain their current values. */
export interface WithdrawalConfig {
  readonly depositCooldownPeriodInSlots?: bigint | null;
  /** Immediate withdrawal fee in quote lots. */
  readonly withdrawalFee?: bigint | null;
  /** Queued withdrawal fee in quote lots. */
  readonly enqueueingFee?: bigint | null;
}

export const validateWithdrawalConfig = (config: WithdrawalConfig): void => {
  const cooldown = config.depositCooldownPeriodInSlots ?? null;
  const withdrawalFee = config.withdrawalFee ?? null;
  const enqueueingFee = config.enqueueingFee ?? null;
  if (cooldown === null && withdrawalFee === null && enqueueingFee === null) {
    throw ConfigError.emptyUpdate();
  }
  if (cooldown !== null) {
    assertU64("deposit_cooldown_period_in_slots", cooldown);
  }
  for (const [field, fee] of [
    ["withdrawal_fee", withdrawalFee],
    ["enqueueing_fee", enqueueingFee],
  ] as const) {
    if (fee !== null) {
      assertU64(field, fee);
      if (fee > MAX_WITHDRAWAL_FEE_QUOTE_LOTS) {
        throw ConfigError.invalidField(
          field,
          "must not exceed 4078560 quote lots"
        );
      }
    }
  }
};

/** Withdrawal budget updates in quote lots; omitted/null fields remain unchanged. */
export interface WithdrawalRateLimits {
  readonly maxBudget?: bigint | null;
  readonly replenishAmountPerSlot?: bigint | null;
}

export const validateWithdrawalRateLimits = (
  limits: WithdrawalRateLimits
): void => {
  const maxBudget = limits.maxBudget ?? null;
  const replenish = limits.replenishAmountPerSlot ?? null;
  if (maxBudget === null && replenish === null) {
    throw ConfigError.emptyUpdate();
  }
  if (maxBudget !== null) {
    assertU64("max_budget", maxBudget);
  }
  if (replenish !== null) {
    assertU64("replenish_amount_per_slot", replenish);
  }
};

/** Configuration for a newly created perpetual market. */
export interface MarketConfig {
  readonly symbol: string;
  readonly tickSizeInQuoteLotsPerBaseLot: bigint;
  readonly baseLotDecimals: number;
  readonly fees: AdminMarketFees;
  readonly leverageTiers: AdminLeverageTiers;
  readonly isolatedOnly: boolean;
  readonly commodity: boolean;
  readonly afterHoursRadiusBps: bigint;
  readonly riskFactors: AdminRiskFactors;
  readonly cancelOrderRiskFactor: number;
  readonly maxLiquidationSize: bigint;
  readonly openInterestCap: bigint;
  readonly upnlRiskFactor: bigint;
  readonly upnlRiskFactorForWithdrawals: bigint;
  /** `null` selects the signer used to create the market as its oracle. */
  readonly oracles: readonly Address[] | null;
}

export const DEFAULT_LEVERAGE_TIERS: AdminLeverageTiers = [
  {
    upperBoundSize: 100_000n,
    maxLeverage: 20n,
    limitOrderRiskFactor: 10_000n,
  },
  {
    upperBoundSize: 500_000n,
    maxLeverage: 10n,
    limitOrderRiskFactor: 10_000n,
  },
  {
    upperBoundSize: 1_000_000n,
    maxLeverage: 5n,
    limitOrderRiskFactor: 10_000n,
  },
  {
    upperBoundSize: 10_000_000n,
    maxLeverage: 2n,
    limitOrderRiskFactor: 10_000n,
  },
];

export const validateBaseLots = (field: string, value: bigint): void => {
  if (value < 0n || value > MAX_U32) {
    throw ConfigError.invalidField(
      field,
      "must not exceed 4294967295 base lots"
    );
  }
};

export const validateLeverageTiers = (tiers: AdminLeverageTiers): void => {
  if (tiers.length !== 4) {
    throw ConfigError.invalidField("leverage_tiers", "must have 4 tiers");
  }
  for (const tier of tiers) {
    validateBaseLots("leverage_tiers.upper_bound_size", tier.upperBoundSize);
    assertU64("leverage_tiers.max_leverage", tier.maxLeverage);
    assertU64(
      "leverage_tiers.limit_order_risk_factor",
      tier.limitOrderRiskFactor
    );
    if (
      tier.upperBoundSize === 0n ||
      tier.maxLeverage === 0n ||
      tier.limitOrderRiskFactor > 10_000n
    ) {
      throw ConfigError.invalidField(
        "leverage_tiers",
        "bounds and leverage must be positive; risk factor must be <= 10000"
      );
    }
  }
  for (let i = 0; i < 3; i++) {
    const prev = tiers[i];
    const next = tiers[i + 1];
    if (
      next.upperBoundSize <= prev.upperBoundSize ||
      next.maxLeverage > prev.maxLeverage ||
      next.limitOrderRiskFactor < prev.limitOrderRiskFactor
    ) {
      throw ConfigError.invalidField(
        "leverage_tiers",
        "bounds must increase, leverage must not increase, and risk factors must not decrease"
      );
    }
  }
};

export const validateAfterHoursRadius = (bps: bigint): void => {
  assertU64("after_hours_radius_bps", bps);
  if (bps > 10_000n) {
    throw ConfigError.invalidField(
      "after_hours_radius_bps",
      "must be at most 10000"
    );
  }
};

export const validateMarketConfig = (config: MarketConfig): void => {
  encodeAdminSymbolBytes(config.symbol);
  if (
    config.tickSizeInQuoteLotsPerBaseLot < 1n ||
    config.tickSizeInQuoteLotsPerBaseLot > 10_000n
  ) {
    throw ConfigError.invalidField("tick_size", "must be in 1..=10000");
  }
  if (
    !Number.isInteger(config.baseLotDecimals) ||
    config.baseLotDecimals < -9 ||
    config.baseLotDecimals > 9
  ) {
    throw ConfigError.invalidField("base_lot_decimals", "must be in -9..=9");
  }
  validateMarketFees(config.fees);
  validateAfterHoursRadius(config.afterHoursRadiusBps);
  validateLeverageTiers(config.leverageTiers);
  validateRiskFactors(config.riskFactors);
  assertU16("cancel_order_risk_factor", config.cancelOrderRiskFactor);
  if (
    config.cancelOrderRiskFactor < config.riskFactors.maintenanceBps ||
    config.cancelOrderRiskFactor > 10_000
  ) {
    throw ConfigError.invalidField(
      "cancel_order_risk_factor",
      "must be between maintenance and 10000"
    );
  }
  validateBaseLots("max_liquidation_size", config.maxLiquidationSize);
  if (config.maxLiquidationSize === 0n) {
    throw ConfigError.invalidField("max_liquidation_size", "must be positive");
  }
  validateBaseLots("open_interest_cap", config.openInterestCap);
  assertU64("upnl_risk_factor", config.upnlRiskFactor);
  assertU64(
    "upnl_risk_factor_for_withdrawals",
    config.upnlRiskFactorForWithdrawals
  );
  if (
    config.upnlRiskFactor > 10_000n ||
    config.upnlRiskFactorForWithdrawals > config.upnlRiskFactor
  ) {
    throw ConfigError.invalidField(
      "upnl_risk_factor",
      "require withdrawal factor <= margin factor <= 10000"
    );
  }
  if (config.oracles !== null) {
    if (config.oracles.length === 0 || config.oracles.length > 5) {
      throw ConfigError.invalidField(
        "oracles",
        "must contain 1 to 5 oracle signers"
      );
    }
    const seen = new Set<string>();
    for (const oracle of config.oracles) {
      if (oracle === SYSTEM_DEFAULT_ADDRESS || seen.has(oracle)) {
        throw ConfigError.invalidField(
          "oracles",
          "oracle signers must be nonzero and distinct"
        );
      }
      seen.add(oracle);
    }
  }
};

export const withMarketOracles = (
  config: MarketConfig,
  oracles: readonly Address[]
): MarketConfig => {
  const updated: MarketConfig = { ...config, oracles: [...oracles] };
  validateMarketConfig(updated);
  return updated;
};

export class MarketConfigBuilder {
  private config: MarketConfig = {
    symbol: "",
    tickSizeInQuoteLotsPerBaseLot: 10n,
    baseLotDecimals: 2,
    fees: { ...DEFAULT_MARKET_FEES },
    leverageTiers: DEFAULT_LEVERAGE_TIERS.map((tier) => ({
      ...tier,
    })) as unknown as AdminLeverageTiers,
    isolatedOnly: false,
    commodity: false,
    afterHoursRadiusBps: 0n,
    riskFactors: { ...DEFAULT_RISK_FACTORS },
    cancelOrderRiskFactor: 7000,
    maxLiquidationSize: 100_000n,
    openInterestCap: MAX_U32,
    upnlRiskFactor: 10_000n,
    upnlRiskFactorForWithdrawals: 0n,
    oracles: null,
  };

  public symbol(symbol: string): this {
    this.config = { ...this.config, symbol };
    return this;
  }

  public tickSizeInQuoteLotsPerBaseLot(tickSize: bigint | number): this {
    this.config = {
      ...this.config,
      tickSizeInQuoteLotsPerBaseLot: BigInt(tickSize),
    };
    return this;
  }

  /** Set base-lot precision in Phoenix's supported range of -9 through 9. */
  public baseLotDecimals(decimals: number): this {
    this.config = { ...this.config, baseLotDecimals: decimals };
    return this;
  }

  public fees(fees: AdminMarketFees): this {
    this.config = { ...this.config, fees: { ...fees } };
    return this;
  }

  public leverageTiers(tiers: AdminLeverageTiers): this {
    this.config = {
      ...this.config,
      leverageTiers: tiers.map((tier) => ({
        ...tier,
      })) as unknown as AdminLeverageTiers,
    };
    return this;
  }

  public commodity(commodity: boolean): this {
    this.config = { ...this.config, commodity };
    return this;
  }

  public afterHoursRadiusBps(bps: bigint | number): this {
    this.config = { ...this.config, afterHoursRadiusBps: BigInt(bps) };
    return this;
  }

  public isolatedOnly(isolatedOnly: boolean): this {
    this.config = { ...this.config, isolatedOnly };
    return this;
  }

  public riskFactors(factors: AdminRiskFactors): this {
    this.config = { ...this.config, riskFactors: { ...factors } };
    return this;
  }

  public cancelOrderRiskFactor(factor: number): this {
    this.config = { ...this.config, cancelOrderRiskFactor: factor };
    return this;
  }

  public maxLiquidationSize(size: bigint | number): this {
    this.config = { ...this.config, maxLiquidationSize: BigInt(size) };
    return this;
  }

  public openInterestCap(cap: bigint | number): this {
    this.config = { ...this.config, openInterestCap: BigInt(cap) };
    return this;
  }

  public upnlRiskFactor(factor: bigint | number): this {
    this.config = { ...this.config, upnlRiskFactor: BigInt(factor) };
    return this;
  }

  public upnlRiskFactorForWithdrawals(factor: bigint | number): this {
    this.config = {
      ...this.config,
      upnlRiskFactorForWithdrawals: BigInt(factor),
    };
    return this;
  }

  public oracles(oracles: readonly Address[]): this {
    this.config = { ...this.config, oracles: [...oracles] };
    return this;
  }

  public build(): MarketConfig {
    validateMarketConfig(this.config);
    return {
      ...this.config,
      fees: { ...this.config.fees },
      riskFactors: { ...this.config.riskFactors },
      leverageTiers: this.config.leverageTiers.map((tier) => ({
        ...tier,
      })) as unknown as AdminLeverageTiers,
      oracles: this.config.oracles ? [...this.config.oracles] : null,
    };
  }
}

export const createMarketConfigBuilder = (): MarketConfigBuilder =>
  new MarketConfigBuilder();

/** An equity-like RWA market preset with a 5% after-hours band. */
export const createEquityMarketConfigBuilder = (): MarketConfigBuilder =>
  new MarketConfigBuilder()
    .symbol("EQUITY")
    .commodity(true)
    .afterHoursRadiusBps(500n);

/** An oil-like RWA market preset with a 5% after-hours band. */
export const createOilMarketConfigBuilder = (): MarketConfigBuilder =>
  new MarketConfigBuilder()
    .symbol("OIL")
    .commodity(true)
    .afterHoursRadiusBps(500n);

export const serializeAddMarketPayload = (
  config: MarketConfig,
  authority: Address
): Uint8Array => {
  const parts: Uint8Array[] = [];
  const pushU8 = (v: number): void => {
    parts.push(new Uint8Array([v & 0xff]));
  };
  const pushI8 = (v: number): void => {
    const b = new Uint8Array(1);
    new DataView(b.buffer).setInt8(0, v);
    parts.push(b);
  };
  const pushU16 = (v: number): void => {
    const b = new Uint8Array(2);
    new DataView(b.buffer).setUint16(0, v, true);
    parts.push(b);
  };
  const pushU32 = (v: number): void => {
    const b = new Uint8Array(4);
    new DataView(b.buffer).setUint32(0, v, true);
    parts.push(b);
  };
  const pushI32 = (v: number): void => {
    const b = new Uint8Array(4);
    new DataView(b.buffer).setInt32(0, v, true);
    parts.push(b);
  };
  const pushU64 = (v: bigint): void => {
    const b = new Uint8Array(8);
    new DataView(b.buffer).setBigUint64(0, v, true);
    parts.push(b);
  };

  parts.push(encodeAdminSymbolBytes(config.symbol));
  for (const tier of config.leverageTiers) {
    pushU64(tier.upperBoundSize);
    pushU64(tier.maxLeverage);
    pushU64(tier.limitOrderRiskFactor);
  }
  pushU8(config.isolatedOnly ? 1 : 0);
  pushU8(config.commodity ? 1 : 0);
  pushU64(config.tickSizeInQuoteLotsPerBaseLot);
  pushI8(config.baseLotDecimals);
  pushU32(config.fees.takerFeeMicro);
  pushI32(config.fees.makerFeeMicro);
  pushU64(config.upnlRiskFactor);
  pushU64(config.upnlRiskFactorForWithdrawals);
  pushU16(config.riskFactors.maintenanceBps);
  pushU16(config.riskFactors.backstopBps);
  pushU16(config.riskFactors.highRiskBps);
  pushU16(config.cancelOrderRiskFactor);
  pushU64(config.maxLiquidationSize);

  const transferFeeTiers: ReadonlyArray<readonly [bigint, number]> = [
    [100_000n, 100],
    [500_000n, 200],
    [1_000_000n, 300],
    [10_000_000n, 400],
  ];
  for (const [positionSizeLimit, feeRate] of transferFeeTiers) {
    pushU64(positionSizeLimit);
    pushU16(feeRate);
    parts.push(new Uint8Array(6));
  }

  pushU64(config.openInterestCap);
  // Mark-price defaults: EMA period and radii, then source weights.
  pushU64(375n);
  pushU64(1000n);
  pushU64(1000n);
  pushU64(100n);
  pushU64(100n);
  pushU64(100n);

  const oracles = config.oracles ?? [authority];
  const base58 = getBase58Encoder();
  pushU32(oracles.length);
  for (const oracle of oracles) {
    parts.push(new Uint8Array(base58.encode(oracle)));
  }

  pushU16(500);
  pushU8(1);
  pushU8(0);
  pushU8(0);
  // Select Phoenix's default price-validity and funding configuration.
  pushU8(0); // Option::<u8>::None
  pushU8(10);
  pushU8(0); // Option::<u64>::None
  pushU8(0); // Option::<u64>::None
  pushU8(0); // Option::<i64>::None
  pushU64(config.afterHoursRadiusBps);

  return concatBytes(parts);
};

export const concatBytes = (parts: readonly Uint8Array[]): Uint8Array => {
  let total = 0;
  for (const part of parts) {
    total += part.length;
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
};

const assertU16 = (field: string, value: number): void => {
  if (!Number.isInteger(value) || value < 0 || value > 0xffff) {
    throw ConfigError.invalidField(field, "must fit in u16");
  }
};

const assertU32 = (field: string, value: number): void => {
  if (!Number.isInteger(value) || value < 0 || value > 0xffff_ffff) {
    throw ConfigError.invalidField(field, "must fit in u32");
  }
};

const assertI32 = (field: string, value: number): void => {
  if (!Number.isInteger(value) || value < -0x8000_0000 || value > 0x7fff_ffff) {
    throw ConfigError.invalidField(field, "must fit in i32");
  }
};

const assertU64 = (field: string, value: bigint): void => {
  if (value < 0n || value > MAX_U64) {
    throw ConfigError.invalidField(field, "must fit in u64");
  }
};
