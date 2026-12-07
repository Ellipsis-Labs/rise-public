import type { LiteSVM } from "litesvm";
import type { Address, TransactionSigner } from "@solana/kit";
import type { CommodityMarketState } from "@/core/ixBuilders/Admin";
import type { TickRegionParams } from "@/core/ixBuilders/Spline";
import { MAX_SPLINE_REGIONS } from "@/core/ixBuilders/Spline";
import type {
  MarketParams,
  SpotCollateralParams,
  SubaccountMarginInputs,
  SubaccountMarginResult,
} from "@/margin";
import { createMarginCalculator } from "@/margin";
import type { OrderFlags, SelfTradeBehavior } from "@/primitives";
import {
  ticksToUsdWithMarketParams,
  type OrderPacketMarketParams,
} from "@/units";
import { LocalnetLiquidityError } from "./errors";
import {
  TICKS_UPPER_BOUND,
  type FixtureActor,
  type SdkLocalnetFixture,
} from "./fixture";
import type { SdkLocalnetProgramPaths } from "./programs";
import type { SdkLocalnetInstruction, SentTransaction } from "./transactions";

export { TICKS_UPPER_BOUND };

export interface SdkLocalnetSigners {
  all: TransactionSigner[];
  bySeed: Map<string, TransactionSigner>;
  byName: Map<string, TransactionSigner>;
  byAddress: Map<string, TransactionSigner>;
}

/**
 * Optional risk and oracle parameters for a local spot collateral asset.
 * Omitted fields use the localnet defaults: caps of one million (per trader)
 * and ten million (global) whole tokens, a flat 20% margin discount, a 5%
 * liquidation discount, 5 bps slippage, a 100-token liquidation size, 10 USD
 * buffers, and a 1,000,000-slot stale threshold.
 *
 * Balances and sizes are native units, discounts and slippage are basis
 * points, and the two buffers are quote lots.
 */
export interface CollateralConfigOptions {
  readonly maxPerTraderBalance?: bigint;
  readonly maxGlobalBalance?: bigint;
  /** Margin discount at a zero balance. */
  readonly minMarginDiscountBps?: number;
  /** Margin discount at `maxGlobalBalance`. */
  readonly maxMarginDiscountBps?: number;
  readonly maxLiquidationDiscountBps?: number;
  readonly minLiquidationSlippageBps?: number;
  readonly maxLiquidationSize?: bigint;
  readonly postLiquidationBuffer?: bigint;
  readonly quoteLotCollateralShortfallBuffer?: bigint;
  /** Slots after which the local oracle price stops valuing collateral. */
  readonly staleThresholdSlots?: bigint;
  /**
   * Perp market that prices the source asset. The local asset is always
   * priced by its own oracle at `priceUsd`; this records where it came from.
   */
  readonly perpMarketSymbol?: string;
  /** Mint of the source asset. The local asset gets a fresh, mintable mint. */
  readonly sourceMint?: string;
}

/** A locally minted SPL collateral asset with its own movable USD price. */
export class CollateralConfig {
  public readonly symbol: string;
  public readonly decimals: number;
  public readonly priceUsd: number;
  public readonly options?: CollateralConfigOptions;

  public constructor(
    symbol: string,
    decimals: number,
    priceUsd: number,
    options: CollateralConfigOptions = {}
  ) {
    this.symbol = symbol;
    this.decimals = decimals;
    this.priceUsd = priceUsd;
    this.options = options;
  }
}

/** Symmetric spline liquidity, with density expressed in base lots per tick. */
export class SplineLiquidity {
  public readonly spreadBpsValue: number;
  public readonly depthBpsValue: number;
  public readonly regionsValue: number;
  public readonly densityValue: number;

  public constructor(
    spreadBps: number = 10,
    depthBps: number = 200,
    regions: number = 2,
    density: number = 100
  ) {
    this.spreadBpsValue = spreadBps;
    this.depthBpsValue = depthBps;
    this.regionsValue = regions;
    this.densityValue = density;
  }

  public static default(): SplineLiquidity {
    return new SplineLiquidity();
  }

  /** Distance from the mid to the first quote on each side. */
  public spreadBps(value: number): SplineLiquidity {
    return new SplineLiquidity(
      value,
      this.depthBpsValue,
      this.regionsValue,
      this.densityValue
    );
  }

  /** Width of the quoted range on each side, beyond the spread. */
  public depthBps(value: number): SplineLiquidity {
    return new SplineLiquidity(
      this.spreadBpsValue,
      value,
      this.regionsValue,
      this.densityValue
    );
  }

  public regions(value: number): SplineLiquidity {
    return new SplineLiquidity(
      this.spreadBpsValue,
      this.depthBpsValue,
      value,
      this.densityValue
    );
  }

  public baseLotsPerTick(value: number): SplineLiquidity {
    return new SplineLiquidity(
      this.spreadBpsValue,
      this.depthBpsValue,
      this.regionsValue,
      value
    );
  }

  public tickRegions(mid: bigint): TickRegionParams[] {
    if (
      !Number.isInteger(this.regionsValue) ||
      this.regionsValue <= 0 ||
      this.regionsValue > MAX_SPLINE_REGIONS ||
      !Number.isInteger(this.densityValue) ||
      this.densityValue <= 0 ||
      !Number.isInteger(this.depthBpsValue) ||
      this.depthBpsValue <= 0 ||
      !Number.isInteger(this.spreadBpsValue) ||
      this.spreadBpsValue < 0 ||
      BigInt(this.spreadBpsValue) + BigInt(this.depthBpsValue) >= 10_000n
    ) {
      throw new LocalnetLiquidityError(
        "invalid",
        "positive depth and density, 1..=maximum regions, and spread + depth below 10000 bps are required"
      );
    }
    const maxU64 = 0xffff_ffff_ffff_ffffn;
    const rawStart = (mid * BigInt(this.spreadBpsValue)) / 10_000n;
    if (rawStart > maxU64) {
      throw new LocalnetLiquidityError("invalid", "spread overflows ticks");
    }
    const start = rawStart > 1n ? rawStart : 1n;
    const rawWidth = (mid * BigInt(this.depthBpsValue)) / 10_000n;
    if (rawWidth > maxU64) {
      throw new LocalnetLiquidityError("invalid", "depth overflows ticks");
    }
    const regionsBig = BigInt(this.regionsValue);
    const width = rawWidth > regionsBig ? rawWidth : regionsBig;
    if (start + width >= mid) {
      throw new LocalnetLiquidityError(
        "invalid",
        "liquidity range reaches zero price"
      );
    }
    const out: TickRegionParams[] = [];
    for (let i = 0; i < this.regionsValue; i++) {
      const startOffset = start + (width * BigInt(i)) / regionsBig;
      const endOffset = start + (width * BigInt(i + 1)) / regionsBig;
      out.push({
        startOffset,
        endOffset,
        density: this.densityValue,
        topLevelHiddenTakeSize: 0,
        lifespan: maxU64,
      });
    }
    return out;
  }
}

/** Resting maker levels on each side of the mark. */
export class MakerLiquidity {
  public readonly spreadBpsValue: number;
  public readonly spacingBpsValue: number;
  public readonly levelsValue: number;
  public readonly baseSizeValue: number;
  public readonly templateLevels: ReadonlyArray<
    readonly [number, number]
  > | null;

  public constructor(
    spreadBps: number = 50,
    spacingBps: number = 50,
    levels: number = 2,
    baseSize: number = 1.0,
    templateLevels: ReadonlyArray<readonly [number, number]> | null = null
  ) {
    this.spreadBpsValue = spreadBps;
    this.spacingBpsValue = spacingBps;
    this.levelsValue = levels;
    this.baseSizeValue = baseSize;
    this.templateLevels = templateLevels;
  }

  public static default(): MakerLiquidity {
    return new MakerLiquidity();
  }

  public spreadBps(value: number): MakerLiquidity {
    return new MakerLiquidity(
      value,
      this.spacingBpsValue,
      this.levelsValue,
      this.baseSizeValue,
      this.templateLevels
    );
  }

  public spacingBps(value: number): MakerLiquidity {
    return new MakerLiquidity(
      this.spreadBpsValue,
      value,
      this.levelsValue,
      this.baseSizeValue,
      this.templateLevels
    );
  }

  public levels(value: number): MakerLiquidity {
    return new MakerLiquidity(
      this.spreadBpsValue,
      this.spacingBpsValue,
      value,
      this.baseSizeValue,
      this.templateLevels
    );
  }

  public baseSize(value: number): MakerLiquidity {
    return new MakerLiquidity(
      this.spreadBpsValue,
      this.spacingBpsValue,
      this.levelsValue,
      value,
      this.templateLevels
    );
  }

  public validate(): void {
    if (
      !Number.isInteger(this.levelsValue) ||
      this.levelsValue <= 0 ||
      this.levelsValue > 4 ||
      !Number.isFinite(this.baseSizeValue) ||
      this.baseSizeValue <= 0 ||
      !Number.isInteger(this.spreadBpsValue) ||
      this.spreadBpsValue <= 0 ||
      !Number.isInteger(this.spacingBpsValue) ||
      this.spacingBpsValue < 0 ||
      BigInt(this.spreadBpsValue) +
        BigInt(this.spacingBpsValue) * BigInt(this.levelsValue - 1) >=
        10_000n
    ) {
      throw new LocalnetLiquidityError(
        "invalid",
        "maker requires 1..=4 levels, positive size/spread, and prices above zero"
      );
    }
  }
}

/** Order quantity expressed in base units (rounded down to lots) or exact base lots. */
export type OrderSize =
  | { readonly kind: "baseUnits"; readonly value: number }
  | { readonly kind: "baseLots"; readonly value: bigint };

export const orderSizeBaseUnits = (value: number): OrderSize => ({
  kind: "baseUnits",
  value,
});

export const orderSizeBaseLots = (value: bigint): OrderSize => ({
  kind: "baseLots",
  value,
});

/**
 * Optional signer, flags, and execution controls for `limitOrderWith` and
 * `marketOrderWith`.
 */
export interface OrderOptions {
  /** Override the signing authority (e.g. primary `positionAuthority` or consumer PDA). */
  readonly signer?: Address;
  /** Convenience flag for `OrderFlags.ReduceOnly`. */
  readonly reduceOnly?: boolean;
  /** Explicit order flags (takes precedence over `reduceOnly` when both are provided). */
  readonly orderFlags?: OrderFlags;
  /** Minimum base lots that must fill on a market (IOC) order. Defaults to `1n`. */
  readonly minBaseLotsToFill?: bigint;
  /** Place a limit order as post-only (`false` rejects crossing prices; `true` slides to top of book). */
  readonly postOnly?: boolean;
  readonly selfTradeBehavior?: SelfTradeBehavior;
  readonly clientOrderId?: bigint;
  readonly lastValidSlot?: bigint;
  readonly cancelExisting?: boolean;
}

/** Current commodity trading state and execution band, read from VM accounts. */
export interface CommodityMetadata {
  readonly state: CommodityMarketState;
  readonly afterHoursRadiusBps: bigint;
  readonly lastKnownIndexPriceTicks: bigint | null;
  readonly lastIndexExpiryTimestamp: bigint;
  readonly executionBandTicks: readonly [bigint, bigint] | null;
}

export interface LocalnetAuthoritySet {
  readonly rootAuthority: Address;
  readonly riskAuthority: Address;
  readonly marketAuthority: Address;
  readonly oracleAuthority: Address;
}

export interface LocalnetExchangeKeys {
  readonly programId: Address;
  readonly globalConfig: Address;
  readonly currentAuthorities: LocalnetAuthoritySet;
  readonly pendingAuthorities: LocalnetAuthoritySet;
  readonly canonicalMint: Address;
  readonly globalVault: Address;
  readonly perpAssetMap: Address;
  readonly globalTraderIndex: readonly Address[];
  readonly activeTraderBuffer: readonly Address[];
  readonly withdrawQueue: Address;
}

export type LocalnetMarketStatusName =
  "Uninitialized" | "Active" | "PostOnly" | "Paused" | "Closed" | "Tombstoned";

export interface LocalnetMarketMetadata {
  readonly symbol: string;
  readonly assetId: number;
  readonly marketStatus: LocalnetMarketStatusName;
  readonly marketPubkey: Address;
  readonly splinePubkey: Address;
  readonly tickSize: bigint;
  readonly baseLotDecimals: number;
  readonly markPriceTicks: bigint;
  readonly indexPriceTicks: bigint;
  readonly cumulativeFundingRate: bigint;
  readonly takerFeeMicro: number;
  readonly makerFeeMicro: number;
  readonly takerFee: number;
  readonly makerFee: number;
  readonly leverageTiers: readonly {
    readonly upperBoundSize: bigint;
    readonly maxLeverage: bigint;
    readonly limitOrderRiskFactorBps: bigint;
  }[];
  readonly riskFactors: {
    readonly maintenanceBps: number;
    readonly backstopBps: number;
    readonly highRiskBps: number;
    readonly cancelOrderBps: number;
    readonly upnlBps: number;
    readonly upnlForWithdrawalsBps: number;
  };
  readonly fundingIntervalSeconds: number;
  readonly fundingPeriodSeconds: number;
  readonly maxFundingRatePerInterval: bigint;
  readonly openInterestCapBaseLots: bigint;
  readonly maxLiquidationSizeBaseLots: bigint;
  readonly isolatedOnly: boolean;
  readonly marginParams: MarketParams;
}

/** Live exchange, market, collateral, and commodity metadata read directly from LiteSVM accounts. */
export class LocalnetMetadata {
  public readonly keys: LocalnetExchangeKeys;
  public readonly markets: ReadonlyMap<string, LocalnetMarketMetadata>;
  public readonly spotCollateralParams: readonly SpotCollateralParams[];
  public readonly commodities: ReadonlyMap<string, CommodityMetadata>;
  public readonly slot: bigint;

  public constructor(params: {
    keys: LocalnetExchangeKeys;
    markets: ReadonlyMap<string, LocalnetMarketMetadata>;
    spotCollateralParams: readonly SpotCollateralParams[];
    commodities: ReadonlyMap<string, CommodityMetadata>;
    slot: bigint;
  }) {
    this.keys = params.keys;
    this.markets = params.markets;
    this.spotCollateralParams = params.spotCollateralParams;
    this.commodities = params.commodities;
    this.slot = params.slot;
  }

  public get initializedMarketCount(): number {
    return this.markets.size;
  }

  public getMarket(symbol: string): LocalnetMarketMetadata | undefined {
    return this.markets.get(symbol);
  }

  public getMarketParams(symbol: string): OrderPacketMarketParams | undefined {
    const market = this.markets.get(symbol);
    if (!market) {
      return undefined;
    }
    return {
      tickSize: market.tickSize,
      baseLotsDecimals: market.baseLotDecimals,
    };
  }

  public marketParamsList(): MarketParams[] {
    return Array.from(this.markets.values()).map((m) => m.marginParams);
  }

  public commodity(symbol: string): CommodityMetadata | undefined {
    return this.commodities.get(symbol);
  }

  /**
   * The executable after-hours band in USD; absent for an open market.
   *
   * Note that this can still return a numeric band after
   * `lastIndexExpiryTimestamp` has passed, while on-chain order placement
   * rejects orders once the index expires.
   */
  public executionBand(symbol: string): readonly [number, number] | null {
    const commodity = this.commodities.get(symbol);
    const params = this.getMarketParams(symbol);
    if (!commodity?.executionBandTicks || !params) {
      return null;
    }
    const [low, high] = commodity.executionBandTicks;
    return [
      ticksToUsdWithMarketParams(low, params),
      ticksToUsdWithMarketParams(high, params),
    ];
  }
}

/**
 * Decoded live trader portfolio ready for offline margin computation via
 * `computeMargin(metadata)`.
 */
export class LocalnetPortfolio {
  public readonly authority: Address;
  public readonly traderPdaIndex: number;
  public readonly subaccountIndex: number;
  public readonly inputs: SubaccountMarginInputs;

  public constructor(params: {
    authority: Address;
    traderPdaIndex: number;
    subaccountIndex: number;
    inputs: SubaccountMarginInputs;
  }) {
    this.authority = params.authority;
    this.traderPdaIndex = params.traderPdaIndex;
    this.subaccountIndex = params.subaccountIndex;
    this.inputs = params.inputs;
  }

  public computeMargin(metadata: LocalnetMetadata): SubaccountMarginResult {
    return createMarginCalculator(metadata.marketParamsList(), [
      ...metadata.spotCollateralParams,
    ]).computeSubaccountMarginFromInputs(this.inputs);
  }
}

/** Internal context contract shared across litesvm operation modules (keeps the module graph acyclic). */
export interface LocalnetContextInternals {
  readonly fixture: SdkLocalnetFixture;
  readonly vm: LiteSVM;
  readonly programPaths: SdkLocalnetProgramPaths;
  readonly signers: SdkLocalnetSigners;
  readonly makerLiquidity: Map<string, MakerLiquidity>;
  readonly makerProfiles: Map<string, MakerLiquidity>;
  readonly removedSplines: Set<string>;
  getSigner(identifier: string): TransactionSigner;
  hasSigner(addressOrSeed: string): boolean;
  registeredSignerAddress(seed: string): Address | undefined;
  addSigner(seed: string, initialLamports: bigint): Promise<Address>;
  getActor(name: string): FixtureActor;
  fakeUsdcMint(): Address;
  phoenixCollateralMint(): Address;
  nextFixtureOracleUpdateTimestamp(): bigint;
  trySend(
    instructions: readonly SdkLocalnetInstruction[],
    actor: FixtureActor
  ): Promise<SentTransaction>;
  trySendAs(
    instructions: readonly SdkLocalnetInstruction[],
    feePayerSeed: string
  ): Promise<SentTransaction>;
}
