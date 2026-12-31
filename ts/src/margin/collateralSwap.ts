import type { CollateralAssetMetadata } from "@/api/collateral/types";
import type { TraderStateLockedDeposit } from "@/api/traders/traderState";
import { attributedSpotDeposit } from "./spotCollateralCaps";
import { computeRiskState } from "./compute";
import type { MarginTotals, SubaccountMarginResult } from "./types";

/** Virtual identifier for quote collateral, separate from on-chain asset indices. */
export const QUOTE_COLLATERAL_ASSET_INDEX = -1;

export type CollateralSwapAsset = Pick<
  CollateralAssetMetadata,
  "assetIndex" | "symbol" | "decimals"
> & { mint?: string };

export interface SpotCollateralBalanceAtoms extends Pick<
  CollateralSwapAsset,
  "assetIndex" | "symbol" | "decimals"
> {
  balance: bigint;
  maxBalance?: bigint;
}

export interface CollateralSwapAccount {
  subaccountIndex: number;
  collateralQuoteLots: bigint;
  spotCollaterals?: SpotCollateralBalanceAtoms[];
}

const USDC_COLLATERAL_SWAP_ASSET = {
  assetIndex: QUOTE_COLLATERAL_ASSET_INDEX,
  symbol: "USDC",
  decimals: 6,
};

export const getSwapCollateral = (
  subaccount: CollateralSwapAccount | undefined,
  asset: CollateralSwapAsset,
  unsettledFundingQuoteLots = 0n
): SpotCollateralBalanceAtoms | undefined => {
  if (subaccount === undefined) return undefined;
  if (asset.assetIndex === QUOTE_COLLATERAL_ASSET_INDEX) {
    return {
      ...USDC_COLLATERAL_SWAP_ASSET,
      balance: subaccount.collateralQuoteLots + unsettledFundingQuoteLots,
    };
  }

  return subaccount.spotCollaterals?.find(
    ({ assetIndex, symbol, decimals }) =>
      assetIndex === asset.assetIndex &&
      symbol === asset.symbol &&
      decimals === asset.decimals
  );
};

/** Swaps credit the measured output subject to the destination's collateral caps. */
const getCollateralSwapCredit = (
  subaccount: CollateralSwapAccount,
  asset: CollateralSwapAsset,
  amount: bigint,
  assets: readonly CollateralAssetMetadata[]
): bigint | null => {
  if (asset.assetIndex === QUOTE_COLLATERAL_ASSET_INDEX) return amount;
  const metadata = assets.find(
    (candidate) => candidate.assetIndex === asset.assetIndex
  )?.spot;
  if (metadata?.isActive !== true) return null;
  const balance = getSwapCollateral(subaccount, asset);

  return attributedSpotDeposit({
    metadata,
    traderBalance: balance?.balance ?? 0n,
    traderMaxBalance: balance?.maxBalance,
    depositAmount: amount,
  });
};

/** Debit the input and credit the protected minimum in the destination asset. */
export const projectCollateralSwap = ({
  subaccount,
  asset,
  destinationAsset,
  amountInAtoms,
  minAmountOutAtoms,
  assets,
  unsettledFundingQuoteLots = 0n,
}: {
  subaccount: CollateralSwapAccount | undefined;
  asset: CollateralSwapAsset;
  destinationAsset: CollateralSwapAsset;
  amountInAtoms: bigint;
  minAmountOutAtoms: bigint;
  assets: readonly CollateralAssetMetadata[];
  unsettledFundingQuoteLots?: bigint;
}): CollateralSwapAccount | null => {
  const input = getSwapCollateral(subaccount, asset, unsettledFundingQuoteLots);
  if (
    subaccount === undefined ||
    subaccount.subaccountIndex !== 0 ||
    input === undefined ||
    destinationAsset.assetIndex === asset.assetIndex ||
    typeof amountInAtoms !== "bigint" ||
    amountInAtoms <= 0n ||
    typeof minAmountOutAtoms !== "bigint" ||
    minAmountOutAtoms <= 0n ||
    amountInAtoms > input.balance
  ) {
    return null;
  }

  const minimumOutput = getCollateralSwapCredit(
    subaccount,
    destinationAsset,
    minAmountOutAtoms,
    assets
  );
  if (minimumOutput === null) return null;
  const collateralQuoteLots =
    subaccount.collateralQuoteLots +
    (asset.assetIndex === QUOTE_COLLATERAL_ASSET_INDEX ? -amountInAtoms : 0n) +
    (destinationAsset.assetIndex === QUOTE_COLLATERAL_ASSET_INDEX
      ? minimumOutput
      : 0n);
  if (
    destinationAsset.assetIndex === QUOTE_COLLATERAL_ASSET_INDEX &&
    collateralQuoteLots + unsettledFundingQuoteLots < 0n
  ) {
    return null;
  }

  const destination = getSwapCollateral(subaccount, destinationAsset);
  const spotCollaterals = (subaccount.spotCollaterals ?? []).map(
    (collateral) => {
      if (collateral === destination) {
        return { ...collateral, balance: collateral.balance + minimumOutput };
      }
      return collateral === input
        ? {
            ...collateral,
            balance: collateral.balance - amountInAtoms,
          }
        : collateral;
    }
  );
  if (
    destinationAsset.assetIndex !== QUOTE_COLLATERAL_ASSET_INDEX &&
    destination === undefined
  ) {
    const { assetIndex, decimals, symbol } = destinationAsset;
    spotCollaterals.push({
      assetIndex,
      decimals,
      symbol,
      balance: minimumOutput,
    });
  }

  return {
    ...subaccount,
    collateralQuoteLots,
    spotCollaterals,
  };
};

type MarginTransitionState = Pick<
  MarginTotals,
  "effectiveCollateralQuoteLots" | "initialMarginQuoteLots" | "riskState"
>;

/** Exact quote-lot comparison following the protocol margin-state transition rules. */
export const isMarginTransitionAllowed = (
  before: MarginTransitionState,
  after: MarginTransitionState
): boolean => {
  const preEffectiveCollateral = BigInt(before.effectiveCollateralQuoteLots);
  const preInitialMargin = BigInt(before.initialMarginQuoteLots);
  const postEffectiveCollateral = BigInt(after.effectiveCollateralQuoteLots);
  const postInitialMargin = BigInt(after.initialMarginQuoteLots);
  const preRiskState = before.riskState;
  const postRiskState = after.riskState;

  if (preRiskState === "underwater") {
    if (postInitialMargin > preInitialMargin) return false;
    if (postRiskState !== "underwater") return true;

    return postEffectiveCollateral >= preEffectiveCollateral;
  }

  if (postRiskState === "underwater") return false;

  if (preRiskState === "zeroCollateralNoPositions") return false;

  if (postRiskState === "zeroCollateralNoPositions") return true;

  if (preRiskState === "healthy") return postRiskState === "healthy";

  if (postRiskState === "healthy") return true;

  if (postInitialMargin > preInitialMargin) return false;
  if (postEffectiveCollateral === 0n && postInitialMargin > 0n) return false;

  return (
    preInitialMargin * postEffectiveCollateral >=
    postInitialMargin * preEffectiveCollateral
  );
};

// Swaps use withdrawal PnL credit with the normal initial-margin requirement.
const getSwapMarginState = (margin: MarginTotals): MarginTotals => {
  const collateral =
    BigInt(margin.effectiveCollateralForWithdrawalsQuoteLots) +
    BigInt(margin.spotCollateralDiscountedQuoteLots ?? "0") -
    BigInt(margin.fillLossQuoteLots);

  return {
    ...margin,
    effectiveCollateralQuoteLots: String(collateral),
    riskState: computeRiskState(
      BigInt(margin.initialMarginQuoteLots),
      collateral
    ),
  };
};

/** Protocol margin and locked-reserve checks after both swap legs are accounted. */
export const isCollateralSwapAllowed = ({
  before,
  after,
  lockedDeposit,
}: {
  before: SubaccountMarginResult;
  after: SubaccountMarginResult;
  lockedDeposit?: TraderStateLockedDeposit | null;
}): boolean => {
  const remaining =
    BigInt(lockedDeposit?.lockedQuoteLots ?? "0") -
    BigInt(lockedDeposit?.consumedQuoteLots ?? "0");
  let remainingLock = remaining > 0n ? remaining : 0n;
  // Funding settles before the reserve check, and each market's loss consumes the lock.
  for (const { unsettledFundingQuoteLots } of before.marketMargins) {
    const funding = BigInt(unsettledFundingQuoteLots);
    if (funding < 0n) remainingLock += funding;
  }
  return (
    BigInt(after.margin.withdrawableQuoteCollateralPreLockQuoteLots ?? "0") >=
      remainingLock &&
    isMarginTransitionAllowed(
      getSwapMarginState(before.margin),
      getSwapMarginState(after.margin)
    )
  );
};
