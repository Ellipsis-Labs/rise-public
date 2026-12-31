/**
 * Spot collateral valuation.
 *
 * Spot collateral is collateral held in an asset other than the quote token.
 * Its margin value is the balance marked at either the bound perp market's
 * **index** price (not its mark price) or, for an asset not bound to a perp,
 * the asset's own oracle price, haircut by a balance-dependent discount curve:
 *
 * ```text
 * nativeUnitsPerBaseLot = 10^(decimals - baseLotDecimals)
 * priceQuoteLotsPerBaseLot = priceTicks * tickSize
 * notional   = floor(balance * priceQuoteLotsPerBaseLot / nativeUnitsPerBaseLot)
 * retainedBps(b) = (10000 - minMarginDiscountBps)
 *                - floor((maxMarginDiscountBps - minMarginDiscountBps)
 *                        * min(b, maxGlobalBalance) / maxGlobalBalance)
 * discounted = floor(notional * retainedBps / 10000)
 * ```
 *
 * Both floors are load bearing, and `retainedBps` floors the interpolation
 * term, which rounds at most 1 bps in the trader's favour. The discount
 * denominator is the exchange-wide cap while the numerator is the trader's own
 * balance, so another trader's deposit never changes your haircut.
 *
 * Spot collateral adds to effective collateral and portfolio value. It never
 * adds a margin requirement, and it is excluded from effective collateral for
 * *quote* withdrawals because it cannot back one.
 */

/**
 * Index of native SOL's entry in the trader position map (`0xFFFF0000`).
 *
 * Native SOL predates the dedicated spot-position index range and lives in the
 * trader header extension, so it has its own reserved key.
 */
export const NATIVE_SOL_ASSET_INDEX = 0xffff0000;

import type { CollateralAssetsResponse } from "@/api/collateral/types";
import type {
  MarketParams,
  SpotCollateralParams,
  SubaccountMarginInputs,
  SubaccountMarginResult,
} from "./types";
import { ticksToUsdWithMarketParams } from "@/units";
import { applyBps } from "./math";

const BPS_DENOMINATOR = 10_000n;

/** Why a spot collateral balance could not be valued. */
export type SpotCollateralValuationFailure =
  /** No index price was supplied, or it was zero. Rise cannot derive the index
   * price itself — it is a median over the market's oracles — so it must be
   * provided, and must never silently fall back to the mark price. */
  | "missingIndexPrice"
  /** The asset has fewer decimals than the perp market's base lot, so native
   * units cannot be converted into base lots. */
  | "negativeDecimalsDifference"
  /** A zero global cap, or a minimum discount above the maximum. */
  | "invalidDiscountCurve"
  /** The perp market that prices this asset is not in the market set. */
  | "unknownPerpMarket";

export interface SpotCollateralPrice {
  /** Index price in quote lots per base lot. */
  priceQuoteLotsPerBaseLot: bigint;
  /** Native units in one base lot. */
  nativeUnitsPerBaseLot: bigint;
}

type SpotCollateralPriceParams = Pick<SpotCollateralParams, "decimals">;
type SpotCollateralDiscountParams = Pick<
  SpotCollateralParams,
  "maxGlobalBalance" | "minMarginDiscountBps" | "maxMarginDiscountBps"
>;

export class SpotCollateralValuationError extends Error {
  constructor(readonly failure: SpotCollateralValuationFailure) {
    super(`spot collateral valuation failed: ${failure}`);
    this.name = "SpotCollateralValuationError";
  }
}

/**
 * Resolve the index price of one base lot and the native units it contains.
 */
export const spotCollateralPrice = (
  params: SpotCollateralPriceParams,
  indexPriceTicks: bigint | undefined,
  tickSize: bigint,
  baseLotDecimals: number
): SpotCollateralPrice => {
  if (indexPriceTicks === undefined || indexPriceTicks === 0n) {
    throw new SpotCollateralValuationError("missingIndexPrice");
  }

  const difference = params.decimals - baseLotDecimals;
  if (difference < 0) {
    throw new SpotCollateralValuationError("negativeDecimalsDifference");
  }

  return {
    priceQuoteLotsPerBaseLot: indexPriceTicks * tickSize,
    nativeUnitsPerBaseLot: 10n ** BigInt(difference),
  };
};

/**
 * Undiscounted value of a balance, in quote lots.
 *
 * A single floor over the whole balance, so sub-base-lot dust keeps its value
 * instead of being truncated away.
 */
export const notionalSpotCollateral = (
  price: SpotCollateralPrice,
  balance: bigint
): bigint => {
  if (balance === 0n) {
    return 0n;
  }
  if (price.nativeUnitsPerBaseLot === 0n) {
    throw new SpotCollateralValuationError("negativeDecimalsDifference");
  }
  return (
    (balance * price.priceQuoteLotsPerBaseLot) / price.nativeUnitsPerBaseLot
  );
};

/**
 * Fraction of notional value retained after the margin haircut, in basis
 * points, for a trader holding `balance`.
 *
 * This is a *retained* multiplier, not a haircut: a configured
 * `minMarginDiscountBps` of 500 means 9,500 bps of value is retained at a zero
 * balance.
 */
export const marginRetainedBps = (
  params: SpotCollateralDiscountParams,
  balance: bigint
): bigint => {
  const maxBalance = params.maxGlobalBalance;
  const minDiscount = BigInt(params.minMarginDiscountBps);
  const maxDiscount = BigInt(params.maxMarginDiscountBps);

  if (
    maxBalance === 0n ||
    minDiscount > maxDiscount ||
    maxDiscount > BPS_DENOMINATOR
  ) {
    throw new SpotCollateralValuationError("invalidDiscountCurve");
  }

  const upper = BPS_DENOMINATOR - minDiscount;
  const lower = BPS_DENOMINATOR - maxDiscount;
  const target = balance < maxBalance ? balance : maxBalance;

  if (target === 0n) {
    return upper;
  }
  if (target === maxBalance) {
    return lower;
  }
  // Line through (0, upper) and (maxBalance, lower), evaluated at `target`. The
  // subtracted term floors, so the result rounds up: at most 1 bps in the
  // trader's favour.
  return upper - ((upper - lower) * target) / maxBalance;
};

/**
 * Value of a balance after the margin haircut, in quote lots. This is the term
 * spot collateral contributes to effective collateral.
 */
export const discountedSpotCollateral = (
  params: SpotCollateralParams,
  price: SpotCollateralPrice,
  balance: bigint
): bigint =>
  applyBps(
    notionalSpotCollateral(price, balance),
    marginRetainedBps(params, balance)
  );

/**
 * Maximum spot collateral (native units) withdrawable while post-withdrawal
 * effective collateral still covers the initial margin.
 *
 * Positions are fixed across the withdrawal, so the initial margin is unchanged
 * and the binding constraint reduces to
 * `effectiveCollateral >= initialMargin`. Returns zero when the account is not
 * currently healthy, matching the on-chain rule that forbids reducing
 * collateral from an unhealthy or underwater state.
 */
export const maxWithdrawableSpotCollateral = (
  nonSpotEffectiveCollateral: bigint,
  initialMargin: bigint,
  balance: bigint,
  params: SpotCollateralParams,
  price: SpotCollateralPrice
): bigint => {
  // Non-spot collateral alone covers the requirement: the whole balance is free.
  if (nonSpotEffectiveCollateral >= initialMargin) {
    return balance;
  }
  // Even the full balance cannot cover it, so the account is unhealthy and
  // nothing may be withdrawn.
  if (
    nonSpotEffectiveCollateral +
      discountedSpotCollateral(params, price, balance) <
    initialMargin
  ) {
    return 0n;
  }

  // Binary-search the smallest balance to retain such that
  // `nonSpotEc + discounted(retained) >= initialMargin`. The discounted value is
  // monotonic non-decreasing in balance under any valid curve.
  let lo = 0n;
  let hi = balance;
  while (lo < hi) {
    const mid = lo + (hi - lo) / 2n;
    if (
      nonSpotEffectiveCollateral +
        discountedSpotCollateral(params, price, mid) >=
      initialMargin
    ) {
      hi = mid;
    } else {
      lo = mid + 1n;
    }
  }
  return balance - lo;
};

/** Optional inputs to `maxWithdrawableSpotCollateralFromMargin`. */
export interface MaxWithdrawableSpotCollateralOptions {
  /** Quote withdrawal fee in quote lots, debited from quote collateral. */
  withdrawalFeeQuoteLots?: bigint;
}

/**
 * `maxWithdrawableSpotCollateral` for the asset at `assetIndex`, taking the
 * other collateral from a computed subaccount margin: withdrawal effective
 * collateral (quote balance with the withdrawal uPnL discount) plus every
 * other spot asset's discounted value, against the initial margin. Returns
 * `0n` when the subaccount holds none of the asset.
 *
 * `params` and `price` are the asset's discount curve and current price, as
 * for `discountedSpotCollateral`.
 *
 * The bound is the one the program checks for spot withdrawals: initial margin
 * (not the stricter withdrawal initial margin used for quote withdrawals)
 * against effective collateral with the withdrawal uPnL discount.
 * `options.withdrawalFeeQuoteLots` is a quote withdrawal fee charged from the
 * quote collateral under the same check (`withdrawSpotWithFee`); it defaults
 * to `0n` and must be non-negative.
 */
export const maxWithdrawableSpotCollateralFromMargin = (
  marginResult: SubaccountMarginResult,
  assetIndex: number,
  params: SpotCollateralParams,
  price: SpotCollateralPrice,
  options: MaxWithdrawableSpotCollateralOptions = {}
): bigint => {
  const withdrawalFeeQuoteLots = options.withdrawalFeeQuoteLots ?? 0n;
  if (withdrawalFeeQuoteLots < 0n) {
    throw new RangeError("withdrawalFeeQuoteLots must be non-negative");
  }
  const spot = marginResult.spotCollaterals?.find(
    (entry) => entry.assetIndex === assetIndex
  );
  const balance = spot === undefined ? 0n : BigInt(spot.balance);
  if (spot === undefined || balance <= 0n) {
    return 0n;
  }
  const { margin } = marginResult;
  const otherEffectiveCollateral =
    BigInt(margin.effectiveCollateralForWithdrawalsQuoteLots) +
    BigInt(margin.spotCollateralDiscountedQuoteLots ?? "0") -
    BigInt(margin.fillLossQuoteLots) -
    BigInt(spot.discountedQuoteLots) -
    withdrawalFeeQuoteLots;
  return maxWithdrawableSpotCollateral(
    otherEffectiveCollateral,
    BigInt(margin.initialMarginQuoteLots),
    balance,
    params,
    price
  );
};

/**
 * Minimum native units (lamports for SOL) to add to `existingBalance` so the
 * added discounted value, `discounted(existing + amount) -
 * discounted(existing)`, reaches `targetQuoteLots`: the exact inverse of
 * `discountedSpotCollateral`, for sizing a spot deposit that covers a margin
 * shortfall. Returns `0n` for a non-positive target and `null` when no amount
 * reaches it (a curve that retains nothing at the cap).
 *
 * Assumes the discounted value never decreases as the balance grows, as
 * `maxWithdrawableSpotCollateral` does; every curve with
 * `2 * maxMarginDiscountBps <= 10_000 + minMarginDiscountBps` satisfies it.
 */
export const spotCollateralAmountForDiscountedQuoteLots = (
  params: SpotCollateralParams,
  price: SpotCollateralPrice,
  targetQuoteLots: bigint,
  existingBalance: bigint = 0n
): bigint | null => {
  if (targetQuoteLots <= 0n) {
    return 0n;
  }
  if (existingBalance < 0n) {
    throw new RangeError("existingBalance must be non-negative");
  }
  if (
    price.priceQuoteLotsPerBaseLot <= 0n ||
    price.nativeUnitsPerBaseLot <= 0n
  ) {
    return null;
  }
  const base = discountedSpotCollateral(params, price, existingBalance);
  const reaches = (amount: bigint): boolean =>
    discountedSpotCollateral(params, price, existingBalance + amount) - base >=
    targetQuoteLots;

  // Past the global cap the value grows linearly, so doubling past the cap
  // either reaches the target or never will.
  const capReachedAt =
    params.maxGlobalBalance > existingBalance
      ? params.maxGlobalBalance - existingBalance
      : 0n;
  let hi = 1n;
  while (!reaches(hi)) {
    if (
      hi > capReachedAt &&
      marginRetainedBps(params, existingBalance + hi) === 0n
    ) {
      return null;
    }
    hi *= 2n;
  }
  let lo = hi / 2n;
  // `lo` never reaches the target (or is zero); find the first amount that does.
  while (lo + 1n < hi) {
    const mid = lo + (hi - lo) / 2n;
    if (reaches(mid)) {
      hi = mid;
    } else {
      lo = mid;
    }
  }
  return hi;
};

/**
 * Why a held spot asset does or does not count toward margin:
 * - `eligible`: valued at its current price;
 * - `missing_registry`: the asset index is not in the spot collateral
 *   registry;
 * - `inactive`: the registry lists the asset as inactive;
 * - `missing_price`: the asset counts toward margin but has no usable price
 *   (no index price for its perp market, or an unset oracle price);
 * - `oracle_disabled`: the asset's standalone oracle is disabled.
 */
export type SpotCollateralAssetStatus =
  | "eligible"
  | "missing_registry"
  | "inactive"
  | "missing_price"
  | "oracle_disabled";

/** What prices a spot collateral asset. */
export type SpotCollateralPriceSource = "perp_market" | "standalone_oracle";

/** One held spot asset in a `SubaccountSpotCollateralValuation`. */
export interface SubaccountSpotCollateralAsset {
  assetIndex: number;
  /** `null` when neither the params nor the registry know the asset. */
  symbol: string | null;
  /** Native-unit decimals; `null` when the asset is unknown. */
  decimals: number | null;
  /** Balance in the asset's native units. */
  balanceAtoms: bigint;
  status: SpotCollateralAssetStatus;
  /** `null` when the asset's pricing is unknown. */
  priceSource: SpotCollateralPriceSource | null;
  /** Price of one whole token in USD; `null` unless `eligible`. */
  priceUsd: number | null;
  /** Undiscounted value; `null` unless `eligible`. */
  notionalQuoteLots: bigint | null;
  /** Share of notional retained after the margin haircut; `null` unless
   * `eligible`. */
  retainedBps: number | null;
  /** Value counted toward effective collateral; `null` unless `eligible`. */
  discountedQuoteLots: bigint | null;
}

/** Spot collateral of one subaccount, asset by asset. */
export interface SubaccountSpotCollateralValuation {
  /** Every asset with a nonzero balance, in ascending `assetIndex` order. */
  assets: SubaccountSpotCollateralAsset[];
  /** Whether any held asset is not `eligible`, so the totals leave out part
   * of the subaccount's holdings. */
  hasUnvaluedAssets: boolean;
  /** Sum of `notionalQuoteLots` over eligible assets. */
  totalNotionalQuoteLots: bigint;
  /** Sum of `discountedQuoteLots` over eligible assets. */
  totalDiscountedQuoteLots: bigint;
}

export interface EvaluateSubaccountSpotCollateralInput {
  /** The subaccount's spot balances, e.g. trader-state `marginInputs`. Only
   * `spotCollateralBalances` and `nativeSolCollateralLamports` are read. */
  subaccount: Pick<
    SubaccountMarginInputs,
    "spotCollateralBalances" | "nativeSolCollateralLamports"
  >;
  /** Spot collateral that counts toward margin, e.g.
   * `MarginMarketParamsSnapshot.spotCollaterals`. */
  spotCollaterals: readonly SpotCollateralParams[];
  /** Markets whose index price values perp-bound assets, e.g.
   * `MarginMarketParamsSnapshot.paramsBySymbol`. */
  paramsBySymbol: Readonly<Record<string, MarketParams>>;
  /**
   * The full registry, e.g. `MarginMarketParamsStore.spotCollateralRegistry()`,
   * to tell inactive and oracle-disabled assets apart from unknown ones.
   * Without it, every asset outside `spotCollaterals` is `missing_registry`.
   */
  registry?: Pick<CollateralAssetsResponse, "assets">;
  /** Assets whose standalone oracle is disabled, e.g.
   * `MarginMarketParamsStore.disabledOracleAssetIndices()`. */
  disabledOracleAssetIndices?: ReadonlySet<number>;
}

const heldSpotBalances = (
  subaccount: EvaluateSubaccountSpotCollateralInput["subaccount"]
): Map<number, bigint> => {
  const balances = new Map<number, bigint>();
  for (const [key, raw] of Object.entries(
    subaccount.spotCollateralBalances ?? {}
  )) {
    balances.set(Number(key), BigInt(raw));
  }
  if (
    !balances.has(NATIVE_SOL_ASSET_INDEX) &&
    subaccount.nativeSolCollateralLamports !== undefined
  ) {
    balances.set(
      NATIVE_SOL_ASSET_INDEX,
      BigInt(subaccount.nativeSolCollateralLamports)
    );
  }
  return balances;
};

const marketForSymbol = (
  paramsBySymbol: Readonly<Record<string, MarketParams>>,
  symbol: string
): MarketParams | undefined =>
  Object.hasOwn(paramsBySymbol, symbol)
    ? paramsBySymbol[symbol]
    : Object.values(paramsBySymbol).find((market) => market.symbol === symbol);

/** The asset's price, or `null` when it has none usable. */
const resolveSpotPrice = (
  params: SpotCollateralParams,
  paramsBySymbol: Readonly<Record<string, MarketParams>>
): {
  price: SpotCollateralPrice;
  ticks: bigint;
  tickSize: bigint;
  baseLotDecimals: number;
} | null => {
  let ticks: bigint | undefined;
  let tickSize: bigint;
  let baseLotDecimals: number;
  if (params.oraclePrice) {
    ({ ticks, tickSize, baseLotDecimals } = params.oraclePrice);
  } else {
    const market = marketForSymbol(
      paramsBySymbol,
      params.perpSymbol ?? params.symbol
    );
    if (!market?.indexPriceTicks) {
      return null;
    }
    ticks = BigInt(market.indexPriceTicks);
    tickSize = BigInt(market.tickSize);
    baseLotDecimals = market.baseLotDecimals;
  }
  if (ticks <= 0n || params.decimals < baseLotDecimals) {
    return null;
  }
  return {
    price: spotCollateralPrice(params, ticks, tickSize, baseLotDecimals),
    ticks,
    tickSize,
    baseLotDecimals,
  };
};

/**
 * Value every spot asset a subaccount holds, reporting the assets that do not
 * count toward margin instead of dropping them.
 *
 * Eligible assets are valued as the margin calculator values them, so the
 * totals match `SubaccountMarginResult.margin.spotCollateral*QuoteLots` for
 * the same params. Throws `SpotCollateralValuationError` for an invalid
 * discount curve, as the calculator does.
 */
export const evaluateSubaccountSpotCollateral = (
  input: EvaluateSubaccountSpotCollateralInput
): SubaccountSpotCollateralValuation => {
  const paramsByAsset = new Map<number, SpotCollateralParams>();
  for (const params of input.spotCollaterals) {
    if (!paramsByAsset.has(params.assetIndex)) {
      paramsByAsset.set(params.assetIndex, params);
    }
  }
  const registryByAsset = new Map(
    (input.registry?.assets ?? []).map((asset) => [asset.assetIndex, asset])
  );

  const assets: SubaccountSpotCollateralAsset[] = [];
  let totalNotionalQuoteLots = 0n;
  let totalDiscountedQuoteLots = 0n;
  const balances = [...heldSpotBalances(input.subaccount)].sort(
    ([left], [right]) => left - right
  );
  for (const [assetIndex, balanceAtoms] of balances) {
    if (balanceAtoms === 0n) {
      continue;
    }
    const params = paramsByAsset.get(assetIndex);
    const registered = registryByAsset.get(assetIndex);
    const unvalued = {
      priceUsd: null,
      notionalQuoteLots: null,
      retainedBps: null,
      discountedQuoteLots: null,
    };
    if (!params) {
      const spot = registered?.spot;
      let status: SpotCollateralAssetStatus;
      if (!registered) {
        status = "missing_registry";
      } else if (!spot?.isActive) {
        status = "inactive";
      } else if (input.disabledOracleAssetIndices?.has(assetIndex)) {
        status = "oracle_disabled";
      } else {
        status = "missing_price";
      }
      let priceSource: SpotCollateralPriceSource | null = null;
      if (spot?.perpAssetIndex != null) {
        priceSource = "perp_market";
      } else if (spot?.oraclePrice) {
        priceSource = "standalone_oracle";
      }
      assets.push({
        assetIndex,
        symbol: registered?.symbol ?? null,
        decimals: registered?.decimals ?? null,
        balanceAtoms,
        status,
        priceSource,
        ...unvalued,
      });
      continue;
    }

    const priceSource: SpotCollateralPriceSource = params.oraclePrice
      ? "standalone_oracle"
      : "perp_market";
    const base = {
      assetIndex,
      symbol: params.symbol,
      decimals: params.decimals,
      balanceAtoms,
      priceSource,
    };
    const resolved = resolveSpotPrice(params, input.paramsBySymbol);
    if (!resolved) {
      assets.push({ ...base, status: "missing_price", ...unvalued });
      continue;
    }
    const { price, ticks, tickSize, baseLotDecimals } = resolved;
    const notionalQuoteLots = notionalSpotCollateral(price, balanceAtoms);
    const retainedBps = marginRetainedBps(params, balanceAtoms);
    const discountedQuoteLots = applyBps(notionalQuoteLots, retainedBps);
    totalNotionalQuoteLots += notionalQuoteLots;
    totalDiscountedQuoteLots += discountedQuoteLots;
    assets.push({
      ...base,
      status: "eligible",
      priceUsd: ticksToUsdWithMarketParams(ticks, {
        tickSize,
        baseLotsDecimals: baseLotDecimals,
      }),
      notionalQuoteLots,
      retainedBps: Number(retainedBps),
      discountedQuoteLots,
    });
  }

  return {
    assets,
    hasUnvaluedAssets: assets.some((asset) => asset.status !== "eligible"),
    totalNotionalQuoteLots,
    totalDiscountedQuoteLots,
  };
};
