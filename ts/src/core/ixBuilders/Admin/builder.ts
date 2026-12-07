import {
  getPhoenixInstructionAddresses,
  SPL_TOKEN_PROGRAM_ADDRESS,
  SYSTEM_PROGRAM_ADDRESS,
  type PhoenixInstructionAddresses,
} from "@/core/constants";
import { DISCRIMINANTS } from "@/core/discriminants";
import {
  generateReadonlyAccount,
  generateReadonlySignerAccount,
  generateWritableAccount,
  generateWritableSignerAccount,
} from "@/core/utils/accountMeta";
import { getOptionToNullEncoder } from "@/core/utils/optionCodec";
import {
  getPhoenixActiveTraderBufferAddress,
  getPhoenixGlobalTraderIndexAddress,
  getPhoenixGlobalVaultAddress,
  getPhoenixPermissionAddress,
  getPhoenixSplineCollectionAddress,
} from "@/pdas";
import type {
  InstructionsWithAccountsAndData,
  MarketAddress,
  MintAddress,
} from "@/primitives";
import {
  getI64Encoder,
  getI8Encoder,
  getI32Encoder,
  getStructEncoder,
  getU8Encoder,
  getU16Encoder,
  getU32Encoder,
  getU64Encoder,
  type AccountMeta,
  type Address,
  type ReadonlyUint8Array,
} from "@solana/kit";
import {
  validateCommodityStateUpdate,
  validatePermissionConfig,
  validateTraderFeeOverrides,
  type CommodityStateUpdate,
  type PermissionConfig,
  type TraderFeeOverrides,
} from "./controls";
import {
  concatBytes,
  ConfigError,
  encodeAdminSymbolBytes,
  serializeAddMarketPayload,
  validateAfterHoursRadius,
  validateBaseLots,
  validateExchangeConfig,
  validateLeverageTiers,
  validateMarketConfig,
  validateMarketFees,
  validateRiskFactors,
  validateWithdrawalConfig,
  validateWithdrawalRateLimits,
  type AdminExchangeConfig,
  type AdminLeverageTiers,
  type AdminMarketFees,
  type AdminMarketStatus,
  type AdminRiskFactors,
  type ExchangeAccounts,
  type MarketAccounts,
  type MarketConfig,
  type WithdrawalConfig,
  type WithdrawalRateLimits,
} from "./params";

/**
 * Builds exchange administration instructions for a direct authority signer.
 *
 * The signer must hold the exchange authority required by each instruction.
 */
export class ExchangeAdminBuilder {
  public readonly authority: Address;
  public readonly addresses: PhoenixInstructionAddresses;

  public constructor(
    authority: Address,
    addresses: PhoenixInstructionAddresses = getPhoenixInstructionAddresses()
  ) {
    this.authority = authority;
    this.addresses = addresses;
  }

  public static withAddresses(
    authority: Address,
    addresses: PhoenixInstructionAddresses
  ): ExchangeAdminBuilder {
    return new ExchangeAdminBuilder(authority, addresses);
  }

  /**
   * Initialize an empty exchange. The payer becomes its current authority.
   *
   * The quote mint must already exist with six decimals. Allocate the perp
   * asset map and withdrawal queue with Phoenix ownership before this
   * instruction; the remaining accounts are created by Phoenix.
   */
  public async initializeExchange(
    accounts: ExchangeAccounts,
    config: AdminExchangeConfig
  ): Promise<InstructionsWithAccountsAndData> {
    validateExchangeConfig(config);
    const [globalVault, globalTraderIndex, activeTraderBuffer] =
      await Promise.all([
        getPhoenixGlobalVaultAddress(
          accounts.canonicalTokenMint as MintAddress,
          this.addresses.programAddress
        ),
        getPhoenixGlobalTraderIndexAddress(0, this.addresses.programAddress),
        getPhoenixActiveTraderBufferAddress(0, this.addresses.programAddress),
      ]);

    const payload = getStructEncoder([
      ["globalTraderIndexNumNodesPerArena", getU32Encoder()],
      ["activeTraderBufferNumNodesPerArena", getU32Encoder()],
      ["multiArenaNumAdditionalNodes", getU32Encoder()],
      ["withdrawThrottleMaxBudget", getU64Encoder()],
      ["withdrawThrottleReplenishAmountPerSlot", getU64Encoder()],
    ]).encode(config);

    const metas: AccountMeta[] = [
      ...this.logAccounts(),
      generateWritableAccount(this.addresses.globalConfigurationAddress),
      generateWritableSignerAccount(this.authority),
      generateWritableAccount(globalVault),
      generateReadonlyAccount(accounts.canonicalTokenMint),
      generateWritableAccount(globalTraderIndex),
      generateWritableAccount(activeTraderBuffer),
      generateWritableAccount(accounts.perpAssetMap),
      generateWritableAccount(accounts.withdrawQueue),
      generateReadonlyAccount(SYSTEM_PROGRAM_ADDRESS),
      generateReadonlyAccount(SPL_TOKEN_PROGRAM_ADDRESS),
    ];

    return this.buildInstruction(DISCRIMINANTS.REBIRTH, metas, payload);
  }

  /**
   * Add a market in `PostOnly` status. Allocate the orderbook with Phoenix
   * ownership first. The spline collection is created by Phoenix.
   */
  public async addMarket(
    accounts: MarketAccounts,
    config: MarketConfig
  ): Promise<InstructionsWithAccountsAndData> {
    validateMarketConfig(config);
    const spline = await getPhoenixSplineCollectionAddress(
      accounts.orderbook as MarketAddress,
      this.addresses.programAddress
    );
    const metas: AccountMeta[] = [
      ...this.authorityAccounts(false),
      generateWritableAccount(accounts.perpAssetMap),
      generateWritableAccount(accounts.orderbook),
      generateWritableAccount(spline),
      generateReadonlyAccount(SYSTEM_PROGRAM_ADDRESS),
    ];
    const payload = serializeAddMarketPayload(config, this.authority);
    return this.buildInstruction(DISCRIMINANTS.ADD_MARKET, metas, payload);
  }

  /** Change a market between trading, post-only, and paused states. */
  public setMarketStatus(
    accounts: MarketAccounts,
    status: AdminMarketStatus
  ): InstructionsWithAccountsAndData {
    const metas: AccountMeta[] = [
      ...this.authorityAccounts(false),
      generateWritableAccount(accounts.orderbook),
      generateWritableAccount(accounts.perpAssetMap),
    ];
    const payload = getU8Encoder().encode(status);
    return this.buildInstruction(
      DISCRIMINANTS.CHANGE_MARKET_STATUS,
      metas,
      payload
    );
  }

  /** Set the default fees for all traders using this market's defaults. */
  public updateMarketFees(
    orderbook: Address,
    fees: AdminMarketFees
  ): InstructionsWithAccountsAndData {
    validateMarketFees(fees);
    const metas: AccountMeta[] = [
      ...this.authorityAccounts(false),
      generateWritableAccount(orderbook),
    ];
    const payload = getStructEncoder([
      ["takerFeeMicro", getOptionToNullEncoder(getU32Encoder())],
      ["makerFeeMicro", getOptionToNullEncoder(getI32Encoder())],
    ]).encode({
      takerFeeMicro: fees.takerFeeMicro,
      makerFeeMicro: fees.makerFeeMicro,
    });
    return this.buildInstruction(
      DISCRIMINANTS.UPDATE_MARKET_FEES,
      metas,
      payload
    );
  }

  public updateLeverageTiers(
    perpAssetMap: Address,
    symbol: string,
    tiers: AdminLeverageTiers
  ): InstructionsWithAccountsAndData {
    validateLeverageTiers(tiers);
    const tierEncoder = getStructEncoder([
      ["upperBoundSize", getU64Encoder()],
      ["maxLeverage", getU64Encoder()],
      ["limitOrderRiskFactor", getU64Encoder()],
    ]);
    const payload = concatBytes(
      tiers.map((tier) => new Uint8Array(tierEncoder.encode(tier)))
    );
    return this.marketUpdate(
      DISCRIMINANTS.UPDATE_PERP_LEVERAGE_TIERS,
      perpAssetMap,
      symbol,
      payload
    );
  }

  public updateIsolatedOnly(
    perpAssetMap: Address,
    symbol: string,
    isolatedOnly: boolean
  ): InstructionsWithAccountsAndData {
    return this.marketUpdate(
      DISCRIMINANTS.UPDATE_PERP_ISOLATED_ONLY,
      perpAssetMap,
      symbol,
      new Uint8Array([isolatedOnly ? 1 : 0])
    );
  }

  /** Set a market's cap in base lots; zero prevents open-interest growth. */
  public updateOpenInterestCap(
    perpAssetMap: Address,
    symbol: string,
    openInterestCap: bigint
  ): InstructionsWithAccountsAndData {
    validateBaseLots("open_interest_cap", openInterestCap);
    return this.marketUpdate(
      DISCRIMINANTS.UPDATE_PERP_OPEN_INTEREST_CAP,
      perpAssetMap,
      symbol,
      new Uint8Array(getU64Encoder().encode(openInterestCap))
    );
  }

  /**
   * Set liquidation thresholds. Phoenix also checks them against the
   * market's existing cancellation threshold.
   */
  public updateRiskFactors(
    perpAssetMap: Address,
    symbol: string,
    factors: AdminRiskFactors
  ): InstructionsWithAccountsAndData {
    validateRiskFactors(factors);
    const payload = getStructEncoder([
      ["maintenanceBps", getU16Encoder()],
      ["backstopBps", getU16Encoder()],
      ["highRiskBps", getU16Encoder()],
    ]).encode(factors);
    return this.marketUpdate(
      DISCRIMINANTS.UPDATE_PERP_RISK_FACTORS,
      perpAssetMap,
      symbol,
      new Uint8Array(payload)
    );
  }

  /** Update withdrawal cooldown and fees; `null`/omitted preserves the current value. */
  public updateWithdrawalParameters(
    withdrawQueue: Address,
    config: WithdrawalConfig
  ): InstructionsWithAccountsAndData {
    validateWithdrawalConfig(config);
    const metas: AccountMeta[] = [
      ...this.authorityAccounts(true),
      generateWritableAccount(withdrawQueue),
    ];
    const payload = getStructEncoder([
      ["depositCooldownPeriodInSlots", getOptionToNullEncoder(getU64Encoder())],
      ["withdrawalFee", getOptionToNullEncoder(getU64Encoder())],
      ["enqueueingFee", getOptionToNullEncoder(getU64Encoder())],
    ]).encode({
      depositCooldownPeriodInSlots: config.depositCooldownPeriodInSlots ?? null,
      withdrawalFee: config.withdrawalFee ?? null,
      enqueueingFee: config.enqueueingFee ?? null,
    });
    return this.buildInstruction(
      DISCRIMINANTS.UPDATE_WITHDRAW_PARAMETERS,
      metas,
      payload
    );
  }

  /** Update withdrawal budget and refill rate in quote lots. */
  public updateWithdrawalRateLimits(
    withdrawQueue: Address,
    limits: WithdrawalRateLimits
  ): InstructionsWithAccountsAndData {
    validateWithdrawalRateLimits(limits);
    const metas: AccountMeta[] = [
      ...this.authorityAccounts(false),
      generateWritableAccount(withdrawQueue),
    ];
    const payload = getStructEncoder([
      ["maxBudget", getOptionToNullEncoder(getU64Encoder())],
      ["replenishAmountPerSlot", getOptionToNullEncoder(getU64Encoder())],
    ]).encode({
      maxBudget: limits.maxBudget ?? null,
      replenishAmountPerSlot: limits.replenishAmountPerSlot ?? null,
    });
    return this.buildInstruction(
      DISCRIMINANTS.UPDATE_WITHDRAW_RATE_LIMITS,
      metas,
      payload
    );
  }

  /** Override a trader's fees. Requires market authority. */
  public updateTraderFees(
    trader: Address,
    globalTraderIndex: readonly Address[],
    fees: TraderFeeOverrides
  ): InstructionsWithAccountsAndData {
    if (globalTraderIndex.length === 0) {
      throw ConfigError.invalidField(
        "global_trader_index",
        "must include the header"
      );
    }
    validateTraderFeeOverrides(fees);
    const metas: AccountMeta[] = [
      ...this.authorityAccounts(false),
      generateWritableAccount(trader),
      ...globalTraderIndex.map((key) => generateWritableAccount(key)),
    ];
    const payload = getStructEncoder([
      ["makerFeeOverrideMultiplier", getI8Encoder()],
      ["takerFeeOverrideMultiplier", getI8Encoder()],
    ]).encode(fees);
    return this.buildInstruction(
      DISCRIMINANTS.UPDATE_TRADER_FEES,
      metas,
      payload
    );
  }

  /** Create the authority/user permission PDA without granting any permission. */
  public async createPermission(
    payer: Address,
    user: Address
  ): Promise<InstructionsWithAccountsAndData> {
    const permissionPda = await getPhoenixPermissionAddress(
      this.authority,
      user,
      this.addresses.programAddress
    );
    const metas: AccountMeta[] = [
      ...this.logAccounts(),
      generateWritableSignerAccount(payer),
      generateWritableAccount(permissionPda),
      generateReadonlyAccount(this.authority),
      generateReadonlyAccount(user),
      generateReadonlyAccount(SYSTEM_PROGRAM_ADDRESS),
    ];
    return this.buildInstruction(
      DISCRIMINANTS.CREATE_PERMISSION,
      metas,
      new Uint8Array(0)
    );
  }

  /** Grant permission bits using the permission account's authority signer. */
  public async setPermission(
    user: Address,
    config: PermissionConfig
  ): Promise<InstructionsWithAccountsAndData> {
    validatePermissionConfig(config);
    const permissionPda = await getPhoenixPermissionAddress(
      this.authority,
      user,
      this.addresses.programAddress
    );
    const metas: AccountMeta[] = [
      ...this.logAccounts(),
      generateWritableAccount(permissionPda),
      generateReadonlySignerAccount(this.authority),
      generateReadonlyAccount(user),
    ];
    const payload = getStructEncoder([
      ["permission", getU64Encoder()],
      ["expiresAtTimestamp", getOptionToNullEncoder(getI64Encoder())],
      ["allowedSignerActions", getOptionToNullEncoder(getI64Encoder())],
    ]).encode({
      permission: config.permission,
      expiresAtTimestamp: config.expiresAtTimestamp ?? null,
      allowedSignerActions: config.allowedSignerActions ?? null,
    });
    return this.buildInstruction(DISCRIMINANTS.SET_PERMISSION, metas, payload);
  }

  /** Clear selected permission bits. Requires root authority. */
  public async revokePermission(
    targetAuthority: Address,
    user: Address,
    flags: bigint
  ): Promise<InstructionsWithAccountsAndData> {
    const permissionPda = await getPhoenixPermissionAddress(
      targetAuthority,
      user,
      this.addresses.programAddress
    );
    const metas: AccountMeta[] = [
      ...this.authorityAccounts(false),
      generateWritableAccount(permissionPda),
    ];
    const payload = getU64Encoder().encode(flags);
    return this.buildInstruction(
      DISCRIMINANTS.REVOKE_PERMISSION,
      metas,
      payload
    );
  }

  /** Transition an RWA session. Requires market authority. */
  public async updateCommodityMarketState(
    market: MarketAccounts,
    globalTraderIndex: readonly Address[],
    activeTraderBuffer: readonly Address[],
    update: CommodityStateUpdate
  ): Promise<InstructionsWithAccountsAndData> {
    validateCommodityStateUpdate(update);
    validateTraderIndices(globalTraderIndex, activeTraderBuffer);
    const spline = await getPhoenixSplineCollectionAddress(
      market.orderbook as MarketAddress,
      this.addresses.programAddress
    );
    const metas: AccountMeta[] = [
      ...this.authorityAccounts(false),
      generateWritableAccount(market.perpAssetMap),
      ...globalTraderIndex.map((key) => generateWritableAccount(key)),
      ...activeTraderBuffer.map((key) => generateWritableAccount(key)),
      generateWritableAccount(market.orderbook),
      generateWritableAccount(spline),
    ];
    const payload = getStructEncoder([
      ["state", getU8Encoder()],
      ["lastKnownIndexPrice", getOptionToNullEncoder(getU64Encoder())],
      ["lastIndexExpiryTimestamp", getU64Encoder()],
      ["emaPeriodSlots", getOptionToNullEncoder(getU64Encoder())],
    ]).encode({
      state: update.state,
      lastKnownIndexPrice: update.lastKnownIndexPrice ?? null,
      lastIndexExpiryTimestamp: update.lastIndexExpiryTimestamp,
      emaPeriodSlots: update.emaPeriodSlots ?? null,
    });
    return this.buildInstruction(
      DISCRIMINANTS.UPDATE_COMMODITY_MARKET_STATE,
      metas,
      payload
    );
  }

  /**
   * Update the RWA execution-band radius, preserving other mark-price
   * parameters. Requires risk authority.
   */
  public updateAfterHoursRadius(
    perpAssetMap: Address,
    symbol: string,
    bps: bigint
  ): InstructionsWithAccountsAndData {
    validateAfterHoursRadius(bps);
    // 15 Option fields in Borsh order; only field index 3 (commodities_after_hours_radius_bps) is Some(u64).
    const payload = concatBytes([
      new Uint8Array([0, 0, 0, 1]),
      new Uint8Array(getU64Encoder().encode(bps)),
      new Uint8Array(11),
    ]);
    return this.marketUpdate(
      DISCRIMINANTS.UPDATE_PERP_MARK_PRICE_PARAMETERS,
      perpAssetMap,
      symbol,
      payload
    );
  }

  /** Cancel a trader's orders outside the after-hours execution band. */
  public async forceCancelAfterHours(
    market: MarketAccounts,
    trader: Address,
    globalTraderIndex: readonly Address[],
    activeTraderBuffer: readonly Address[]
  ): Promise<InstructionsWithAccountsAndData> {
    validateTraderIndices(globalTraderIndex, activeTraderBuffer);
    const spline = await getPhoenixSplineCollectionAddress(
      market.orderbook as MarketAddress,
      this.addresses.programAddress
    );
    const metas: AccountMeta[] = [
      ...this.logAccounts(),
      generateWritableAccount(this.addresses.globalConfigurationAddress),
      generateReadonlySignerAccount(this.authority),
      generateWritableAccount(trader),
      generateWritableAccount(market.perpAssetMap),
      ...globalTraderIndex.map((key) => generateWritableAccount(key)),
      ...activeTraderBuffer.map((key) => generateWritableAccount(key)),
      generateWritableAccount(market.orderbook),
      generateWritableAccount(spline),
    ];
    return this.buildInstruction(
      DISCRIMINANTS.FORCE_CANCEL_AFTER_HOURS,
      metas,
      new Uint8Array(0)
    );
  }

  private marketUpdate(
    discriminant: Uint8Array,
    perpAssetMap: Address,
    symbol: string,
    valueBytes: Uint8Array
  ): InstructionsWithAccountsAndData {
    const metas: AccountMeta[] = [
      ...this.authorityAccounts(false),
      generateWritableAccount(perpAssetMap),
    ];
    const payload = concatBytes([encodeAdminSymbolBytes(symbol), valueBytes]);
    return this.buildInstruction(discriminant, metas, payload);
  }

  private logAccounts(): AccountMeta[] {
    return [
      generateReadonlyAccount(this.addresses.programAddress),
      generateReadonlyAccount(this.addresses.logAuthorityAddress),
    ];
  }

  private authorityAccounts(globalWritable: boolean): AccountMeta[] {
    return [
      ...this.logAccounts(),
      globalWritable
        ? generateWritableAccount(this.addresses.globalConfigurationAddress)
        : generateReadonlyAccount(this.addresses.globalConfigurationAddress),
      generateReadonlySignerAccount(this.authority),
      generateWritableAccount(this.authority),
    ];
  }

  private buildInstruction(
    discriminant: Uint8Array,
    accounts: AccountMeta[],
    payload: ReadonlyUint8Array
  ): InstructionsWithAccountsAndData {
    return {
      programAddress: this.addresses.programAddress,
      accounts,
      data: concatBytes([discriminant, Uint8Array.from(payload)]),
    };
  }
}

export const createExchangeAdminBuilder = (
  authority: Address,
  addresses?: PhoenixInstructionAddresses
): ExchangeAdminBuilder => new ExchangeAdminBuilder(authority, addresses);

const validateTraderIndices = (
  globalTraderIndex: readonly Address[],
  activeTraderBuffer: readonly Address[]
): void => {
  if (globalTraderIndex.length === 0 || activeTraderBuffer.length === 0) {
    throw ConfigError.invalidField(
      "trader_indices",
      "must include both index headers"
    );
  }
};
