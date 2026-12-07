import { fetchPermission, fetchPerpAssetMap } from "@/accounts";
import {
  type PhoenixAccountExistenceClient,
  type PhoenixInstructionClient,
  type PhoenixMarketDataClient,
} from "@/core/clientTypes";
import { OrderFlags, SelfTradeBehavior } from "@/primitives/OrderPacket";
import {
  allocateIsolatedSubaccount,
  buildCreateAssociatedTokenAccountIdempotent,
  buildCreateAssociatedTokenAccountIdempotentSync,
  buildSplTokenApprove,
  buildSplTokenTransfer,
  DEFAULT_MARKET_ORDER_SLIPPAGE,
  fetchRequiredAccounts,
  fetchSubaccountForAsset,
  getMarketMetadataForSymbol,
} from "@/core/helpers";
import { clientPhoenixInstructionAddresses } from "@/core/constants";
import {
  buildCreatePermissionIx,
  buildSetPermissionIx,
  DEPOSIT_PERMISSION,
} from "@/core/permissionInstructions";
import { buildSyncNativeIx } from "@/core/ixBuilders/NativeSol";
import { buildReallocTraderIx } from "@/core/ixBuilders/ReallocTrader";
import { buildSyncSpotIx } from "@/core/ixBuilders/Spot";
import { buildTransferSolIx } from "@/core/ixBuilders/SystemTransferSol";
import {
  buildCancelAll,
  buildDepositFunds,
  buildEmberDeposit,
  buildEmberWithdraw,
  buildRegisterTrader,
  buildSyncParentToChild,
  buildTransferCollateral,
  buildTransferCollateralChildToParent,
  buildWithdrawFunds,
  buildWithdrawToTargetLeverage,
} from "@/builders";
import {
  type Authority,
  MarginType,
  type MarketAddress,
  type MintAddress,
  type PerpAssetMapAddress,
  baseLots,
  quoteLots,
  Side,
  type Symbol,
  type Ticks,
  type BaseLots,
  type QuoteLots,
  type InstructionsWithAccountsAndData,
  type TokenAccountAddress,
  type TraderAddress,
} from "@/primitives";
import {
  getAssociatedTokenAccountAddress,
  getPhoenixConditionalOrdersAddress,
  getPhoenixPermissionAddress,
  getPhoenixSplineCollectionAddress,
  getPhoenixTraderSubaccountAddress,
  getPhoenixTraderTokenAccountAddress,
  getPhoenixTraderWalletAddress,
} from "@/pdas";
import {
  buildFlameDepositToPhoenixIx,
  deriveFlameDepositAddresses,
} from "@/flame";
import { orderPriceUsdToTicksWithMarketParams } from "@/units";
import { address, type Address } from "@solana/kit";
import { buildPlaceLimitOrderIx } from "./core/ixBuilders/PlaceLimitOrder";
import { buildCreateConditionalOrdersAccountIx } from "./core/ixBuilders/CreateConditionalOrdersAccount";
import { buildPlaceLimitOrderWithConditionalsIx } from "./core/ixBuilders/PlaceLimitOrderWithConditionals";
import {
  normalizeTriggerOrderParams,
  type TriggerOrderParamsInput,
} from "./conditionalOrders";
import { buildPlaceMarketOrderIx } from "./core/ixBuilders/PlaceMarketOrder";
import {
  buildPlaceMultiLimitOrderIx,
  buildPlaceMultiLimitOrderV2Ix,
} from "./core/ixBuilders/PlaceMultiLimitOrder";
import { buildPlacePostOnlyOrderIx } from "./core/ixBuilders/PlacePostOnlyOrder";
import {
  chunkScaleLevelsForTx,
  MAX_SCALE_SET_ID,
  scaleLevelsToMultipleOrderPacket,
  scaleLevelsToMultipleOrderPacketV2,
  type ScaleOrderLevel,
} from "./scaleOrders";
import { isFlightClient } from "./flight/client.js";
import {
  buildSpotCollateralFundingIxs,
  buildSpotCollateralSweepToParentIxs,
  type SpotCollateralFlowAsset,
  type SpotCollateralTransferLeg,
} from "./spotCollateralFlows";

const ALLOW_ESCROW_REQUEST_PERMISSION = 1n << 8n;

type SponsorshipUserIdentifier = {
  userId?: string;
  userPubkey?: Authority;
};

interface BaseDepositFlowParams {
  authority: Authority;
  amount: bigint;
  traderPdaIndex?: number;
}

type SponsoredDepositFlowParams = BaseDepositFlowParams &
  SponsorshipUserIdentifier & {
    feePayer: Authority;
    sponsorshipToken: string;
  };

interface NonSponsoredDepositFlowParams extends BaseDepositFlowParams {
  feePayer?: null;
}

export type DepositFlowParams =
  SponsoredDepositFlowParams | NonSponsoredDepositFlowParams;

export interface DepositFlowInstructions {
  createAta: InstructionsWithAccountsAndData;
  emberDeposit: InstructionsWithAccountsAndData;
  depositFunds: InstructionsWithAccountsAndData;
}

export interface DepositFlowResult {
  instructions: InstructionsWithAccountsAndData[];
  named: DepositFlowInstructions;
}

export type FlameDepositFundingFlowParams = DepositFlowParams;

export interface FlameDepositFundingFlowInstructions {
  createProxyAta: InstructionsWithAccountsAndData;
  transferUsdcToProxy: InstructionsWithAccountsAndData;
}

export interface FlameDepositFundingFlowResult {
  instructions: InstructionsWithAccountsAndData[];
  named: FlameDepositFundingFlowInstructions;
  proxyAuthority: Authority;
  depositAddress: TokenAccountAddress;
  proxyAta: TokenAccountAddress;
  traderPdaIndex: number;
}

export type FlameAtomicDepositFlowParams = BaseDepositFlowParams &
  SponsorshipUserIdentifier & {
    feePayer: Authority;
    sponsorshipToken: string;
  };

export interface FlameAtomicDepositFlowInstructions extends FlameDepositFundingFlowInstructions {
  createPermission: InstructionsWithAccountsAndData;
  setPermission: InstructionsWithAccountsAndData;
  depositToPhoenix: InstructionsWithAccountsAndData;
}

export interface FlameAtomicDepositFlowResult {
  instructions: InstructionsWithAccountsAndData[];
  named: FlameAtomicDepositFlowInstructions;
  proxyAuthority: Authority;
  depositAddress: TokenAccountAddress;
  proxyAta: TokenAccountAddress;
  traderPdaIndex: number;
  traderSubaccountIndex: number;
}

/**
 * Native SOL deposits have no deposit instruction of their own: a System
 * transfer lands lamports in the trader account, and a following `SyncNative`
 * accounts them as collateral. The ordering is load-bearing — the sync must run
 * after the transfer in the same transaction, and the sponsorship service
 * rejects a sponsored transfer whose destination is not targeted by a later
 * `SyncNative`.
 */
interface BaseNativeSolDepositFlowParams {
  authority: Authority;
  /** Deposit amount in lamports. */
  lamports: bigint;
  traderPdaIndex?: number;
  /** Defaults to the cross-margin subaccount (`0`). */
  subaccountIndex?: number;
}

type SponsorableDepositParams<B> =
  | (B &
      SponsorshipUserIdentifier & {
        feePayer: Authority;
        sponsorshipToken: string;
        /** Complete wallet-paid ReallocTrader preparation before sponsorship. */
        traderCapacityPrepared: true;
      })
  | (B & { feePayer?: null });

/** Returns whether the deposit is sponsored. */
const assertCapacityPrepared = (
  params: SponsorableDepositParams<object>,
  label: string
): boolean => {
  const sponsored = params.feePayer != null;
  if (
    sponsored &&
    !(
      "traderCapacityPrepared" in params &&
      params.traderCapacityPrepared === true
    )
  ) {
    throw new Error(
      `Sponsored ${label} deposits require traderCapacityPrepared: true after wallet-paid ReallocTrader preparation`
    );
  }
  return sponsored;
};

export type NativeSolDepositFlowParams =
  SponsorableDepositParams<BaseNativeSolDepositFlowParams>;

export interface NativeSolDepositFlowInstructions {
  /** Included for wallet-paid flows; sponsored flows require prior preparation. */
  reallocTrader?: InstructionsWithAccountsAndData;
  transferSol: InstructionsWithAccountsAndData;
  syncNative: InstructionsWithAccountsAndData;
}

export interface NativeSolDepositFlowResult {
  instructions: InstructionsWithAccountsAndData[];
  named: NativeSolDepositFlowInstructions;
  /** The trader (sub)account the lamports were sent to and synced against. */
  traderAccount: TraderAddress;
}

const resolveFlowPayer = (params: {
  authority: Authority;
  feePayer?: Authority | null;
}): Authority => {
  const sponsorOverride = process.env.PHOENIX_TEST_SPONSOR_FEE_PAYER;
  return params.feePayer != null
    ? sponsorOverride
      ? (address(sponsorOverride) as Authority)
      : params.feePayer
    : params.authority;
};

interface BaseWithdrawFlowParams {
  authority: Authority;
  amount: bigint;
  /** Charge the configured withdrawal fee from quote collateral
   * (`WithdrawFundsWithFee`). Defaults to `false`. */
  withFee?: boolean;
}

type SponsoredWithdrawFlowParams = BaseWithdrawFlowParams &
  SponsorshipUserIdentifier & {
    feePayer: Authority;
    sponsorshipToken: string;
  };

interface NonSponsoredWithdrawFlowParams extends BaseWithdrawFlowParams {
  feePayer?: null;
}

export type WithdrawFlowParams =
  SponsoredWithdrawFlowParams | NonSponsoredWithdrawFlowParams;

export interface WithdrawFlowInstructions {
  createPhoenixAta: InstructionsWithAccountsAndData;
  approveToken: InstructionsWithAccountsAndData;
  createUsdcAta: InstructionsWithAccountsAndData;
  withdrawFunds: InstructionsWithAccountsAndData;
  emberWithdraw: InstructionsWithAccountsAndData;
}

export interface WithdrawFlowResult {
  instructions: InstructionsWithAccountsAndData[];
  named: WithdrawFlowInstructions;
}

export interface TransferCollateralFlowParams {
  authority: Authority;
  /** Signs the transfer instead of `authority`: either the trader's
   * registered position authority or a key delegated through a permission
   * account (see `permissionAddress`). */
  positionAuthority?: Authority;
  /**
   * Permission account for a `positionAuthority` delegated through a
   * permission account: `getPhoenixPermissionAddress(authority,
   * positionAuthority)`. Omit it when `positionAuthority` is the trader's
   * registered position authority, which needs none. Not derived
   * automatically, since the two cases cannot be told apart offline.
   */
  permissionAddress?: Address;
  traderPdaIndex?: number;
  srcSubaccountIndex: number;
  dstSubaccountIndex: number;
  amount: bigint;
  /**
   * Pays rent if the destination account grows. Defaults to the transfer
   * signer: `positionAuthority` when set, otherwise `authority`.
   */
  payer?: Authority;
}

export interface TransferCollateralFlowInstructions {
  /** Present when moving collateral from subaccount 0 to an isolated subaccount. */
  reallocTrader?: InstructionsWithAccountsAndData;
  transferCollateral: InstructionsWithAccountsAndData;
}

export interface TransferCollateralFlowResult {
  instructions: InstructionsWithAccountsAndData[];
  named: TransferCollateralFlowInstructions;
}

export interface PlaceLimitOrderFlowParams {
  authority: Authority;
  positionAuthority?: Authority;
  symbol: Symbol;
  side: Side;
  priceInTicks: Ticks;
  numBaseLots: BaseLots;
  marginType: MarginType;
  transferAmount?: bigint;
  subaccountIndex?: number;
  pdaIndex?: number;
  isReduceOnly?: boolean;
  isPostOnly?: boolean;
  slide?: boolean;
  skipTransferToParent?: boolean;
  targetLeverageBps?: bigint;
  /**
   * Isolated only: native SOL or SPL spot collateral moved from subaccount 0
   * into the isolated subaccount before the order, alongside any USDC
   * `transferAmount`. Unless `skipTransferToParent` is set, the same assets
   * are swept back after the order, which is a no-op while the child holds a
   * position or orders.
   */
  spotCollateralTransfers?: SpotCollateralTransferLeg[];
  /**
   * Permission account authorizing `positionAuthority` to move collateral
   * between subaccounts. Required for funding transfers a position authority
   * signs.
   */
  permissionAddress?: Address;
  /**
   * Pays rent for `ReallocTrader` and spot custody ATAs. Defaults to the
   * signer: `positionAuthority` when set, otherwise `authority`.
   */
  payer?: Authority;
  /**
   * Isolated only: sync parent (cross) state into the child before funding
   * it, as `buildPlaceMultiLimitOrderFlow` does.
   */
  syncParentToChild?: boolean;
  /**
   * Isolated only, with an explicit `subaccountIndex`: check whether the
   * subaccount exists and, when it does not, register it and sync parent →
   * child before funding. Needs a client with `accountExists`. Without
   * `subaccountIndex`, an isolated order always picks or registers its child
   * this way when the client has `accountExists`.
   */
  registerIfMissing?: boolean;
}

export interface PlaceLimitOrderFlowInstructions {
  /** Isolated-only: registers the child subaccount when it does not exist yet. */
  registerTrader?: InstructionsWithAccountsAndData;
  /**
   * Isolated-only, with `syncParentToChild` or a registered child: syncs
   * parent state into the child.
   */
  syncParentToChild?: InstructionsWithAccountsAndData;
  /** Isolated-only: reserves a map entry on the child before funding it. */
  reallocTrader?: InstructionsWithAccountsAndData;
  transferCollateral?: InstructionsWithAccountsAndData;
  /** Spot collateral funding legs, in `spotCollateralTransfers` order. */
  transferSpotCollateral?: InstructionsWithAccountsAndData[];
  placeLimitOrder: InstructionsWithAccountsAndData;
  withdrawToTargetLeverage?: InstructionsWithAccountsAndData;
  transferCollateralChildToParent?: InstructionsWithAccountsAndData;
  /** Spot collateral sweeps back to subaccount 0. */
  transferSpotCollateralChildToParent?: InstructionsWithAccountsAndData[];
}

export interface PlaceLimitOrderFlowResult {
  instructions: InstructionsWithAccountsAndData[];
  named: PlaceLimitOrderFlowInstructions;
  subaccountIndex: number;
}

export interface PlaceMarketOrderFlowParams {
  authority: Authority;
  positionAuthority?: Authority;
  symbol: Symbol;
  side: Side;
  numBaseLots: BaseLots;
  marginType: MarginType;
  transferAmount?: bigint;
  subaccountIndex?: number;
  pdaIndex?: number;
  isReduceOnly?: boolean;
  priceInTicksLimit?: Ticks;
  minBaseLotsToFill?: BaseLots;
  minQuoteLotsToFill?: QuoteLots;
  skipTransferToParent?: boolean;
  targetLeverageBps?: bigint;
  /**
   * Isolated only: native SOL or SPL spot collateral moved from subaccount 0
   * into the isolated subaccount before the order, alongside any USDC
   * `transferAmount`. Unless `skipTransferToParent` is set, the same assets
   * are swept back after the order, which is a no-op while the child holds a
   * position or orders.
   */
  spotCollateralTransfers?: SpotCollateralTransferLeg[];
  /**
   * Permission account authorizing `positionAuthority` to move collateral
   * between subaccounts. Required for funding transfers a position authority
   * signs.
   */
  permissionAddress?: Address;
  /**
   * Pays rent for `ReallocTrader` and spot custody ATAs. Defaults to the
   * signer: `positionAuthority` when set, otherwise `authority`.
   */
  payer?: Authority;
  /**
   * Isolated only: sync parent (cross) state into the child before funding
   * it, as `buildPlaceMultiLimitOrderFlow` does.
   */
  syncParentToChild?: boolean;
  /**
   * Isolated only, with an explicit `subaccountIndex`: check whether the
   * subaccount exists and, when it does not, register it and sync parent →
   * child before funding. Needs a client with `accountExists`. Without
   * `subaccountIndex`, an isolated order always picks or registers its child
   * this way when the client has `accountExists`.
   */
  registerIfMissing?: boolean;
}

export interface PlaceMarketOrderFlowInstructions {
  /** Isolated-only: registers the child subaccount when it does not exist yet. */
  registerTrader?: InstructionsWithAccountsAndData;
  /**
   * Isolated-only, with `syncParentToChild` or a registered child: syncs
   * parent state into the child.
   */
  syncParentToChild?: InstructionsWithAccountsAndData;
  /** Isolated-only: reserves a map entry on the child before funding it. */
  reallocTrader?: InstructionsWithAccountsAndData;
  transferCollateral?: InstructionsWithAccountsAndData;
  /** Spot collateral funding legs, in `spotCollateralTransfers` order. */
  transferSpotCollateral?: InstructionsWithAccountsAndData[];
  placeMarketOrder: InstructionsWithAccountsAndData;
  withdrawToTargetLeverage?: InstructionsWithAccountsAndData;
  transferCollateralChildToParent?: InstructionsWithAccountsAndData;
  /** Spot collateral sweeps back to subaccount 0. */
  transferSpotCollateralChildToParent?: InstructionsWithAccountsAndData[];
}

export interface PlaceMarketOrderFlowResult {
  instructions: InstructionsWithAccountsAndData[];
  named: PlaceMarketOrderFlowInstructions;
  subaccountIndex: number;
}

/**
 * A limit order with attached take-profit / stop-loss triggers, plus the
 * isolated funding and sweep options of `PlaceLimitOrderFlowParams`. The
 * program rejects reduce-only orders with attached triggers. Build the
 * triggers with `buildTakeProfitStopLossTriggerOrders`; at least one is
 * required.
 */
export interface PlaceLimitOrderWithConditionalsFlowParams extends Omit<
  PlaceLimitOrderFlowParams,
  "isReduceOnly"
> {
  greaterTriggerOrder?: TriggerOrderParamsInput | null;
  lessTriggerOrder?: TriggerOrderParamsInput | null;
  /**
   * Create the trader's conditional orders account before the placement,
   * which fails without it. `payer` pays its rent. When omitted, the flow
   * creates it for a child it registers, and otherwise when the client has
   * `accountExists` and the account is missing. `false` never creates it.
   */
  createConditionalOrdersAccount?: boolean;
}

export interface PlaceLimitOrderWithConditionalsFlowInstructions {
  /** Isolated-only: registers the child subaccount when it does not exist yet. */
  registerTrader?: InstructionsWithAccountsAndData;
  /**
   * Isolated-only, with `syncParentToChild` or a registered child: syncs
   * parent state into the child.
   */
  syncParentToChild?: InstructionsWithAccountsAndData;
  /** Isolated-only: reserves a map entry on the child before funding it. */
  reallocTrader?: InstructionsWithAccountsAndData;
  transferCollateral?: InstructionsWithAccountsAndData;
  /** Spot collateral funding legs, in `spotCollateralTransfers` order. */
  transferSpotCollateral?: InstructionsWithAccountsAndData[];
  /** Creates the trader's conditional orders account when it is missing. */
  createConditionalOrdersAccount?: InstructionsWithAccountsAndData;
  placeLimitOrderWithConditionals: InstructionsWithAccountsAndData;
  withdrawToTargetLeverage?: InstructionsWithAccountsAndData;
  transferCollateralChildToParent?: InstructionsWithAccountsAndData;
  /** Spot collateral sweeps back to subaccount 0. */
  transferSpotCollateralChildToParent?: InstructionsWithAccountsAndData[];
}

export interface PlaceLimitOrderWithConditionalsFlowResult {
  instructions: InstructionsWithAccountsAndData[];
  named: PlaceLimitOrderWithConditionalsFlowInstructions;
  subaccountIndex: number;
}

export interface PlaceMultiLimitOrderFlowParams {
  authority: Authority;
  positionAuthority?: Authority;
  /**
   * Sponsor fee payer. Isolated-only: when a fresh child subaccount must be
   * registered, this account pays the trader-account rent and signs the
   * register instruction (matching the backend `place-isolated-*` endpoints)
   * unless `payer` is set.
   */
  feePayer?: Authority | null;
  symbol: Symbol;
  side: Side;
  /** Pre-computed ladder levels (e.g. from `computeScaleOrderLevels`). */
  levels: ScaleOrderLevel[];
  marginType: MarginType;
  /** Collateral to move into the isolated child before placing (cross ignores). */
  transferAmount?: bigint;
  /**
   * Isolated only: native SOL or SPL spot collateral moved from subaccount 0
   * into the child in the first batch, after any USDC `transferAmount`.
   * Unless `skipTransferToParent` is set, the same assets are swept back in
   * the last batch, which is a no-op while the child holds a position or
   * orders.
   */
  spotCollateralTransfers?: SpotCollateralTransferLeg[];
  /**
   * Permission account authorizing `positionAuthority` to move collateral
   * between subaccounts. Required for funding transfers a position authority
   * signs.
   */
  permissionAddress?: Address;
  /**
   * Pays rent for and signs `RegisterTrader`, and pays rent for
   * `ReallocTrader` and spot custody ATAs. Defaults to `feePayer` when set,
   * otherwise the signer: `positionAuthority` when set, otherwise `authority`.
   */
  payer?: Authority;
  subaccountIndex?: number;
  pdaIndex?: number;
  slide?: boolean;
  clientOrderId?: bigint | null;
  /**
   * Max sub-orders per transaction; defaults to `DEFAULT_MAX_ORDERS_PER_TX`,
   * or `DEFAULT_MAX_ORDERS_PER_TX_V2` on the V2 instruction path.
   */
  maxOrdersPerTx?: number;
  skipTransferToParent?: boolean;
  targetLeverageBps?: bigint;
  /**
   * Caller-assigned ladder id in `1..=127`, stamped onto every resting leg.
   * Setting this (non-zero) or `reduceOnly` routes the batch through
   * `place_multi_limit_order_v2`. The caller owns uniqueness — a duplicate id
   * among the trader's resting orders on this market fails the whole batch
   * on-chain. A tagged ladder must fit one transaction unless
   * `scaleSetContinuation` opts in to spanning several.
   */
  scaleSetId?: number;
  /** Marks every leg of the ladder reduce-only. Also routes through `place_multi_limit_order_v2`. */
  reduceOnly?: boolean;
  /**
   * Opts a tagged ladder (`scaleSetId` set) into spanning more than one
   * transaction. Batch 0 carries the plain id; batches 1..N carry
   * `id | 0x80` (the continuation bit), which skips the on-chain duplicate-id
   * check for that batch only. Rise never submits, so the caller must submit
   * batches in order and wait for each to **confirm** — not just for sponsor
   * acceptance — before sending the next: a continuation landing before its
   * plain batch makes the plain batch fail as a duplicate. A failed batch k
   * leaves batches < k resting (and, for isolated margin, the child funded
   * but not yet swept); rise does not retry or roll back. Requires a program
   * build that recognizes the continuation bit — an opted-in caller against
   * an older program gets a ladder split across two distinct ids (e.g. 7 and
   * 135) with no error.
   */
  scaleSetContinuation?: boolean;
}

export interface PlaceMultiLimitOrderFlowBatchInstructions {
  /** Isolated-only: registers the child subaccount when it does not exist yet. */
  registerTrader?: InstructionsWithAccountsAndData;
  /** Isolated-only: syncs parent (cross) state into the child before funding. */
  syncParentToChild?: InstructionsWithAccountsAndData;
  /** Isolated-only: reserves a map entry on the child before funding it. */
  reallocTrader?: InstructionsWithAccountsAndData;
  transferCollateral?: InstructionsWithAccountsAndData;
  /** Spot collateral funding legs, in `spotCollateralTransfers` order. */
  transferSpotCollateral?: InstructionsWithAccountsAndData[];
  placeMultiLimitOrder: InstructionsWithAccountsAndData;
  withdrawToTargetLeverage?: InstructionsWithAccountsAndData;
  transferCollateralChildToParent?: InstructionsWithAccountsAndData;
  /** Spot collateral sweeps back to subaccount 0. */
  transferSpotCollateralChildToParent?: InstructionsWithAccountsAndData[];
}

/**
 * One transaction's worth of instructions. A large ladder spans several
 * batches; the caller submits each batch as its own transaction (adding a
 * compute-budget instruction sized to the order count). Batches are NOT atomic
 * across transactions — a later failure can leave a partial ladder, and for
 * isolated margin, collateral funded but not yet swept back.
 */
export interface PlaceMultiLimitOrderFlowBatch {
  instructions: InstructionsWithAccountsAndData[];
  named: PlaceMultiLimitOrderFlowBatchInstructions;
  /** 0-based position of this batch in `batches`. */
  index: number;
  /** Total batch count; equal for every batch in the result. */
  total: number;
  /** Whether this batch's `placeMultiLimitOrder` packet carries the continuation bit. */
  scaleSetContinuation: boolean;
}

export interface PlaceMultiLimitOrderFlowResult {
  batches: PlaceMultiLimitOrderFlowBatch[];
  subaccountIndex: number;
}

const uniqueSpotAssets = (
  legs: readonly SpotCollateralTransferLeg[]
): SpotCollateralFlowAsset[] => {
  const byKey = new Map<string, SpotCollateralFlowAsset>();
  for (const { asset } of legs) {
    byKey.set(asset === "SOL" ? "SOL" : asset.mint, asset);
  }
  return [...byKey.values()];
};

const validatePlaceMarketOrderFlowMinimums = ({
  numBaseLots,
  minBaseLotsToFill,
  minQuoteLotsToFill,
}: Pick<
  PlaceMarketOrderFlowParams,
  "numBaseLots" | "minBaseLotsToFill" | "minQuoteLotsToFill"
>) => {
  if (minBaseLotsToFill !== undefined && minBaseLotsToFill < 0n) {
    throw new Error(
      `minBaseLotsToFill must be non-negative, got ${minBaseLotsToFill.toString()}`
    );
  }

  if (minQuoteLotsToFill !== undefined && minQuoteLotsToFill < 0n) {
    throw new Error(
      `minQuoteLotsToFill must be non-negative, got ${minQuoteLotsToFill.toString()}`
    );
  }

  if (minBaseLotsToFill !== undefined && minBaseLotsToFill > numBaseLots) {
    throw new Error(
      `minBaseLotsToFill must be <= numBaseLots, got minBaseLotsToFill=${minBaseLotsToFill.toString()} and numBaseLots=${numBaseLots.toString()}`
    );
  }
};

export interface GrantEscrowPermissionFlowParams {
  permissionAuthority: Address;
  delegatedKey: Address;
  payer?: Address;
  expiresAtTimestamp?: bigint | null;
  allowedSignerActions?: bigint | null;
}

export interface GrantEscrowPermissionFlowInstructions {
  createPermission?: InstructionsWithAccountsAndData;
  setPermission: InstructionsWithAccountsAndData;
}

export interface GrantEscrowPermissionFlowResult {
  instructions: InstructionsWithAccountsAndData[];
  named: GrantEscrowPermissionFlowInstructions;
  permissionPda: Address;
}

export interface RevokeEscrowPermissionFlowParams {
  permissionAuthority: Address;
  delegatedKey: Address;
}

export interface RevokeEscrowPermissionFlowInstructions {
  setPermission: InstructionsWithAccountsAndData;
}

export interface RevokeEscrowPermissionFlowResult {
  instructions: InstructionsWithAccountsAndData[];
  named: RevokeEscrowPermissionFlowInstructions;
  permissionPda: Address;
}

export const buildDepositFlow = async (
  params: DepositFlowParams,
  client: PhoenixInstructionClient
): Promise<DepositFlowResult> => {
  const { authority, amount, traderPdaIndex = 0 } = params;
  const { canonicalTokenMintKey: phoenixMint } =
    await fetchRequiredAccounts(client);

  const payer = resolveFlowPayer(params);

  const [createAta, emberDeposit, depositFunds] = await Promise.all([
    buildCreateAssociatedTokenAccountIdempotent({
      payer,
      owner: authority,
      mint: phoenixMint,
    }),
    buildEmberDeposit({ authority, amount }, client),
    buildDepositFunds({ authority, amount }, client, traderPdaIndex),
  ]);

  return {
    instructions: [createAta, emberDeposit, depositFunds],
    named: {
      createAta,
      emberDeposit,
      depositFunds,
    },
  };
};

export const buildFlameDepositFundingFlow = async (
  params: FlameDepositFundingFlowParams,
  client: PhoenixInstructionClient
): Promise<FlameDepositFundingFlowResult> => {
  const { authority, amount, traderPdaIndex = 0 } = params;
  const payer = resolveFlowPayer(params);
  const { depositAddress, proxyAuthority, proxyAta } =
    await deriveFlameDepositAddresses({
      userAuthority: authority,
      traderPdaIndex,
      mintAddress: client.addresses.usdcMintAddress,
      phoenixProgramAddress: client.addresses.phoenixProgramAddress,
    });
  const userUsdcAta = await getPhoenixTraderTokenAccountAddress(
    authority,
    client.addresses.usdcMintAddress
  );

  const createProxyAta = buildCreateAssociatedTokenAccountIdempotentSync({
    payer,
    ataAddress: proxyAta,
    owner: proxyAuthority,
    mint: client.addresses.usdcMintAddress,
  });
  const transferUsdcToProxy = buildSplTokenTransfer({
    owner: authority,
    sourceTokenAccount: userUsdcAta,
    destinationTokenAccount: proxyAta,
    amount,
  });

  return {
    instructions: [createProxyAta, transferUsdcToProxy],
    named: {
      createProxyAta,
      transferUsdcToProxy,
    },
    proxyAuthority,
    depositAddress,
    proxyAta,
    traderPdaIndex,
  };
};

export const buildFlameAtomicDepositFlow = async (
  params: FlameAtomicDepositFlowParams,
  client: PhoenixInstructionClient
): Promise<FlameAtomicDepositFlowResult> => {
  const { authority, traderPdaIndex = 0 } = params;
  const requestedTraderSubaccountIndex = (
    params as FlameAtomicDepositFlowParams & { traderSubaccountIndex?: number }
  ).traderSubaccountIndex;
  if (
    requestedTraderSubaccountIndex != null &&
    requestedTraderSubaccountIndex !== 0
  ) {
    throw new Error(
      "Flame atomic deposit sponsorship only supports traderSubaccountIndex 0"
    );
  }
  const traderSubaccountIndex = 0;
  const payer = resolveFlowPayer(params);
  // The sponsor fee payer cranks the deposit so wallets holding no SOL can
  // deposit: the crank fronts rent for the transient proxy Phoenix ATA and is
  // refunded by the same instruction's close, so net sponsor spend is zero.
  const crank = payer;
  const [
    { canonicalTokenMintKey, arenaAddresses, globalTraderIndexAddresses },
    funding,
  ] = await Promise.all([
    fetchRequiredAccounts(client),
    buildFlameDepositFundingFlow(params, client),
  ]);
  const phoenixAddresses = clientPhoenixInstructionAddresses(client);
  const permissionPda = await getPhoenixPermissionAddress(
    authority,
    funding.proxyAuthority,
    client.addresses.phoenixProgramAddress
  );
  const createPermission = buildCreatePermissionIx({
    ...phoenixAddresses,
    payer,
    permissionAuthority: authority,
    delegatedKey: funding.proxyAuthority,
    permissionPda,
  });
  const setPermission = buildSetPermissionIx({
    ...phoenixAddresses,
    permissionAuthority: authority,
    delegatedKey: funding.proxyAuthority,
    permissionPda,
    permission: DEPOSIT_PERMISSION,
    expiresAtTimestamp: null,
    allowedSignerActions: null,
  });
  const depositToPhoenix = await buildFlameDepositToPhoenixIx({
    crank,
    userAuthority: authority,
    inputMint: client.addresses.usdcMintAddress,
    outputMint: canonicalTokenMintKey,
    globalTraderIndex: globalTraderIndexAddresses,
    activeTraderBuffer: arenaAddresses,
    traderPdaIndex,
    traderSubaccountIndex,
    phoenixProgramAddress: client.addresses.phoenixProgramAddress,
    logAuthorityAddress: client.addresses.logAuthorityAddress,
    globalConfigurationAddress: client.addresses.globalConfigurationAddress,
  });

  return {
    instructions: [
      funding.named.createProxyAta,
      funding.named.transferUsdcToProxy,
      createPermission,
      setPermission,
      depositToPhoenix,
    ],
    named: {
      createProxyAta: funding.named.createProxyAta,
      transferUsdcToProxy: funding.named.transferUsdcToProxy,
      createPermission,
      setPermission,
      depositToPhoenix,
    },
    proxyAuthority: funding.proxyAuthority,
    depositAddress: funding.depositAddress,
    proxyAta: funding.proxyAta,
    traderPdaIndex,
    traderSubaccountIndex,
  };
};

/**
 * Deposit native SOL as spot collateral: reserve map capacity with
 * `ReallocTrader`, transfer `lamports`, then account them with `SyncNative`.
 * Reallocation preserves the position limit and can reserve one extra entry;
 * `authority` pays its rent before the deposit transfer, preserving the deposit
 * principal. Already sufficient capacity is a no-op.
 *
 * Mirrors `buildDepositFlow`: register-if-needed stays with the caller (compose
 * `buildRegisterTrader` *before* these instructions when the trader account
 * does not exist yet). Sponsored deposits require a wallet-paid
 * `buildReallocTraderIx` preparation transaction followed by
 * `traderCapacityPrepared: true`; their sponsored transaction contains only the
 * transfer and sync.
 * The transfer is always signed and funded by `authority` — sponsorship covers
 * the network fee only, never the deposited lamports.
 *
 * The credited amount can be less than `lamports`: `SyncNative` clamps, rather
 * than rejects, against the per-trader and exchange-wide caps, and consumes any
 * pre-existing unaccounted lamports first. Size deposits with
 * `nativeSolCollateralHeadroomLamports` (and report credits with
 * `attributedNativeSolDepositLamports`), passing the trader's per-trader cap
 * from trader state's `maxBalance`, so nothing lands uncounted.
 */
export const buildNativeSolDepositFlow = async (
  params: NativeSolDepositFlowParams,
  client: PhoenixInstructionClient
): Promise<NativeSolDepositFlowResult> => {
  const {
    authority,
    lamports,
    traderPdaIndex = 0,
    subaccountIndex = 0,
  } = params;
  if (lamports <= 0n) {
    throw new Error("Deposit amount must be greater than 0");
  }
  const sponsored = assertCapacityPrepared(params, "native SOL");

  const [{ arenaAddresses, globalTraderIndexAddresses }, traderAccount] =
    await Promise.all([
      fetchRequiredAccounts(client),
      getPhoenixTraderSubaccountAddress({
        authority,
        traderPdaIndex,
        subaccountIndex,
        phoenixProgramAddress: client.addresses.phoenixProgramAddress,
      }),
    ]);

  const reallocTrader = sponsored
    ? undefined
    : buildReallocTraderIx({
        ...clientPhoenixInstructionAddresses(client),
        payer: authority,
        trader: authority,
        traderAccount,
      });
  const transferSol = buildTransferSolIx({
    source: authority,
    destination: traderAccount,
    lamports,
  });
  const syncNative = buildSyncNativeIx({
    ...clientPhoenixInstructionAddresses(client),
    traderAccount,
    globalTraderIndex: globalTraderIndexAddresses,
    activeTraderBuffer: arenaAddresses,
  });

  return {
    instructions: [
      ...(reallocTrader ? [reallocTrader] : []),
      transferSol,
      syncNative,
    ],
    named: {
      reallocTrader,
      transferSol,
      syncNative,
    },
    traderAccount,
  };
};

/**
 * SPL spot deposits have no deposit instruction of their own: an SPL transfer
 * lands tokens in the custody ATA of the trader's wallet PDA, and a following
 * `SyncSpot` accounts them as collateral. The ordering is load-bearing — the
 * sync must run after the transfer in the same transaction.
 */
interface BaseSpotDepositFlowParams {
  authority: Authority;
  /** The spot asset's mint. */
  mint: MintAddress;
  /** Deposit amount in the token's base units. */
  amount: bigint;
  /**
   * Token account funding the deposit; must be owned by `authority`. Defaults
   * to the authority's associated token account for `mint`.
   */
  sourceTokenAccount?: TokenAccountAddress;
  traderPdaIndex?: number;
  /** Defaults to the cross-margin subaccount (`0`). */
  subaccountIndex?: number;
}

export type SpotDepositFlowParams =
  SponsorableDepositParams<BaseSpotDepositFlowParams>;

export interface SpotDepositFlowInstructions {
  /** Included for wallet-paid flows; sponsored flows require prior preparation. */
  reallocTrader?: InstructionsWithAccountsAndData;
  /** Idempotent create of the custody ATA; a no-op when it already exists. */
  createCustodyAta: InstructionsWithAccountsAndData;
  transferTokens: InstructionsWithAccountsAndData;
  syncSpot: InstructionsWithAccountsAndData;
}

export interface SpotDepositFlowResult {
  instructions: InstructionsWithAccountsAndData[];
  named: SpotDepositFlowInstructions;
  /** The trader (sub)account the tokens were credited against. */
  traderAccount: TraderAddress;
  /** The wallet-PDA custody ATA the tokens were sent to. */
  custodyTokenAccount: TokenAccountAddress;
}

/**
 * Deposit an SPL token as spot collateral: reserve map capacity with
 * `ReallocTrader`, idempotently create the wallet-PDA custody ATA, transfer
 * `amount` into it, then `SyncSpot` to account the balance.
 *
 * Mirrors `buildNativeSolDepositFlow`: register-if-needed stays with the
 * caller, and sponsored deposits require a wallet-paid `buildReallocTraderIx`
 * preparation transaction followed by `traderCapacityPrepared: true`. The token
 * transfer is always signed and funded by `authority` — sponsorship covers the
 * network fee (and any custody-ATA rent, via `feePayer`), never the deposited
 * tokens.
 *
 * The credited amount can be less than `amount`: `SyncSpot` clamps, rather
 * than rejects, against the per-trader and exchange-wide caps, and consumes
 * any pre-existing unaccounted tokens first. Whatever the clamp leaves over
 * stays in the custody ATA as uncounted excess, recoverable by a later sync
 * once headroom frees up. Size deposits with `spotCollateralHeadroom` (and
 * report credits with `attributedSpotDeposit`), passing `spotSyncDelta` of the
 * custody ATA and the trader's per-trader cap from trader state's `maxBalance`.
 */
export const buildSpotDepositFlow = async (
  params: SpotDepositFlowParams,
  client: PhoenixInstructionClient
): Promise<SpotDepositFlowResult> => {
  const {
    authority,
    mint,
    amount,
    traderPdaIndex = 0,
    subaccountIndex = 0,
  } = params;
  if (amount <= 0n) {
    throw new Error("Deposit amount must be greater than 0");
  }
  const sponsored = assertCapacityPrepared(params, "spot");

  const [
    { arenaAddresses, globalTraderIndexAddresses, perpAssetMapKey },
    traderAccount,
  ] = await Promise.all([
    fetchRequiredAccounts(client),
    getPhoenixTraderSubaccountAddress({
      authority,
      traderPdaIndex,
      subaccountIndex,
      phoenixProgramAddress: client.addresses.phoenixProgramAddress,
    }),
  ]);
  const wallet = await getPhoenixTraderWalletAddress(
    traderAccount,
    client.addresses.phoenixProgramAddress
  );
  const [custodyTokenAccount, defaultSourceTokenAccount] = await Promise.all([
    getAssociatedTokenAccountAddress(wallet, mint),
    getPhoenixTraderTokenAccountAddress(authority, mint),
  ]);
  const sourceTokenAccount =
    params.sourceTokenAccount ?? defaultSourceTokenAccount;

  const reallocTrader = sponsored
    ? undefined
    : buildReallocTraderIx({
        ...clientPhoenixInstructionAddresses(client),
        payer: authority,
        trader: authority,
        traderAccount,
      });
  const createCustodyAta = buildCreateAssociatedTokenAccountIdempotentSync({
    payer: resolveFlowPayer(params),
    ataAddress: custodyTokenAccount,
    owner: wallet,
    mint,
  });
  const transferTokens = buildSplTokenTransfer({
    owner: authority,
    sourceTokenAccount,
    destinationTokenAccount: custodyTokenAccount,
    amount,
  });
  const syncSpot = await buildSyncSpotIx({
    ...clientPhoenixInstructionAddresses(client),
    traderAccount,
    mint,
    perpAssetMap: perpAssetMapKey,
    globalTraderIndex: globalTraderIndexAddresses,
    activeTraderBuffer: arenaAddresses,
  });

  return {
    instructions: [
      ...(reallocTrader ? [reallocTrader] : []),
      createCustodyAta,
      transferTokens,
      syncSpot,
    ],
    named: {
      reallocTrader,
      createCustodyAta,
      transferTokens,
      syncSpot,
    },
    traderAccount,
    custodyTokenAccount,
  };
};

export const buildWithdrawFlow = async (
  params: WithdrawFlowParams,
  client: PhoenixInstructionClient
): Promise<WithdrawFlowResult> => {
  const { authority, amount, withFee = false } = params;
  const { canonicalTokenMintKey: phoenixMint } =
    await fetchRequiredAccounts(client);

  const payer = resolveFlowPayer(params);

  const [
    phoenixAta,
    createPhoenixAta,
    createUsdcAta,
    withdrawIx,
    emberWithdraw,
  ] = await Promise.all([
    getPhoenixTraderTokenAccountAddress(authority, phoenixMint),
    buildCreateAssociatedTokenAccountIdempotent({
      payer,
      owner: authority,
      mint: phoenixMint,
    }),
    buildCreateAssociatedTokenAccountIdempotent({
      payer,
      owner: authority,
      mint: client.addresses.usdcMintAddress,
    }),
    buildWithdrawFunds({ authority, amount, withFee }, client),
    buildEmberWithdraw({ authority, amount }, client),
  ]);

  const approve = buildSplTokenApprove({
    owner: authority,
    tokenAccount: phoenixAta,
    delegate: client.addresses.emberStateAddress,
    amount,
  });

  return {
    instructions: [
      createPhoenixAta,
      approve,
      createUsdcAta,
      withdrawIx,
      emberWithdraw,
    ],
    named: {
      createPhoenixAta,
      approveToken: approve,
      createUsdcAta,
      withdrawFunds: withdrawIx,
      emberWithdraw,
    },
  };
};

const resolveMarketMetadata = async (
  marketSymbol: Symbol,
  perpAssetMapKey: PerpAssetMapAddress,
  client: PhoenixInstructionClient
): Promise<{
  assetId: number;
  marketAccount: MarketAddress;
  availableSymbols: string[];
}> => {
  const cached = await getMarketMetadataForSymbol(marketSymbol, client).catch(
    () => null
  );
  if (cached) {
    const snapshot = client.exchange?.snapshot();
    return {
      assetId: Number(cached.assetId),
      marketAccount: cached.marketAddress,
      availableSymbols: snapshot?.markets.map((market) => market.symbol) ?? [],
    };
  }

  const perpAssetMap = await fetchPerpAssetMap({
    client,
    address: perpAssetMapKey,
  });

  let assetId: number | undefined;
  let marketAccount: MarketAddress | undefined;

  for (const { key, value } of perpAssetMap.metadata.entries) {
    if (key.toLowerCase() !== marketSymbol.toLowerCase()) {
      continue;
    }
    assetId = Number(value.staticMarketParams.assetId);
    marketAccount = value.staticMarketParams.marketAccount;
    break;
  }

  if (assetId === undefined || !marketAccount) {
    throw new Error(
      `Market not found for symbol: ${marketSymbol}. Available symbols: ${Array.from(
        perpAssetMap.metadata.entries,
        ({ key }) => key
      ).join(", ")}`
    );
  }

  return {
    assetId,
    marketAccount,
    availableSymbols: Array.from(
      perpAssetMap.metadata.entries,
      ({ key }) => key
    ),
  };
};

const resolveSubaccount = async (
  client: PhoenixInstructionClient,
  perpAssetMapKey: PerpAssetMapAddress,
  authority: Authority,
  marketSymbol: Symbol,
  marginType: MarginType,
  explicitSubaccountIndex: number | undefined,
  transferAmount: bigint | undefined,
  pdaIndex: number
) => {
  if (
    marginType === MarginType.Cross &&
    explicitSubaccountIndex === undefined
  ) {
    throw new Error(
      "For cross margin orders, you must specify subaccountIndex. Use index 0 for the default cross margin account."
    );
  }

  if (explicitSubaccountIndex !== undefined) {
    if (marginType === MarginType.Cross && explicitSubaccountIndex !== 0) {
      throw new Error(
        `Cross margin orders use subaccountIndex 0; got ${explicitSubaccountIndex}`
      );
    }
    if (
      marginType === MarginType.Isolated &&
      !(
        Number.isInteger(explicitSubaccountIndex) &&
        explicitSubaccountIndex >= 1 &&
        explicitSubaccountIndex <= 255
      )
    ) {
      throw new Error(
        `Isolated margin orders need an isolated subaccountIndex (1..=255); got ${explicitSubaccountIndex}`
      );
    }
  }

  if (
    marginType === MarginType.Isolated &&
    explicitSubaccountIndex === undefined &&
    transferAmount === undefined
  ) {
    throw new Error(
      "transfer_amount is required for isolated accounts when subaccount_index is not specified. This ensures you have sufficient margin for your position."
    );
  }

  const { assetId, marketAccount } = await resolveMarketMetadata(
    marketSymbol,
    perpAssetMapKey,
    client
  );

  if (explicitSubaccountIndex !== undefined) {
    return {
      subaccountIndex: explicitSubaccountIndex,
      subaccountAddress: await getPhoenixTraderSubaccountAddress({
        authority,
        traderPdaIndex: pdaIndex,
        subaccountIndex: explicitSubaccountIndex,
        phoenixProgramAddress: client.addresses.phoenixProgramAddress,
      }),
      assetId,
      marketAccount,
    };
  }

  const subaccountInfo = await fetchSubaccountForAsset(
    client,
    authority,
    pdaIndex,
    marginType,
    assetId
  );

  return {
    subaccountIndex: subaccountInfo.index,
    subaccountAddress: subaccountInfo.address,
    assetId,
    marketAccount,
  };
};

/**
 * Whether a single-order flow's client also implements `accountExists`,
 * which lets an isolated flow pick or register its child subaccount. Without
 * it, an omitted isolated `subaccountIndex` resolves to an existing
 * subaccount only.
 */
const canCheckAccountExistence = <C extends PhoenixInstructionClient>(
  client: C
): client is C & PhoenixAccountExistenceClient =>
  typeof (client as Partial<PhoenixAccountExistenceClient>).accountExists ===
  "function";

/**
 * Resolve the subaccount of a single-order flow and whether it must be
 * registered first. An isolated order without `subaccountIndex` allocates a
 * child like `buildPlaceMultiLimitOrderFlow`; an explicit index is checked
 * for existence only with `registerIfMissing`.
 */
const resolveOrderFlowSubaccount = async (
  client: PhoenixInstructionClient,
  perpAssetMapKey: PerpAssetMapAddress,
  params: {
    authority: Authority;
    marketSymbol: Symbol;
    marginType: MarginType;
    explicitSubaccountIndex: number | undefined;
    fundingAmount: bigint | undefined;
    pdaIndex: number;
    registerIfMissing: boolean;
  }
): Promise<{
  subaccountIndex: number;
  subaccountAddress: TraderAddress;
  marketAccount: MarketAddress;
  needsRegistration: boolean;
}> => {
  const {
    authority,
    marketSymbol,
    marginType,
    explicitSubaccountIndex,
    fundingAmount,
    pdaIndex,
  } = params;
  const isIsolated = marginType === MarginType.Isolated;

  if (
    isIsolated &&
    explicitSubaccountIndex === undefined &&
    canCheckAccountExistence(client)
  ) {
    if (fundingAmount === undefined) {
      throw new Error(
        "transfer_amount is required for isolated accounts when subaccount_index is not specified. This ensures you have sufficient margin for your position."
      );
    }
    const metadata = await resolveMarketMetadata(
      marketSymbol,
      perpAssetMapKey,
      client
    );
    const allocation = await allocateIsolatedSubaccount(
      client,
      authority,
      pdaIndex,
      metadata.assetId
    );
    return {
      subaccountIndex: allocation.index,
      subaccountAddress: allocation.address,
      marketAccount: metadata.marketAccount,
      needsRegistration: allocation.needsRegistration,
    };
  }

  const resolved = await resolveSubaccount(
    client,
    perpAssetMapKey,
    authority,
    marketSymbol,
    marginType,
    explicitSubaccountIndex,
    fundingAmount,
    pdaIndex
  );
  let needsRegistration = false;
  if (
    params.registerIfMissing &&
    isIsolated &&
    explicitSubaccountIndex !== undefined &&
    resolved.subaccountIndex > 0
  ) {
    if (!canCheckAccountExistence(client)) {
      throw new Error(
        "registerIfMissing requires a client that implements accountExists"
      );
    }
    needsRegistration = !(await client.accountExists(
      resolved.subaccountAddress
    ));
  }
  return {
    subaccountIndex: resolved.subaccountIndex,
    subaccountAddress: resolved.subaccountAddress,
    marketAccount: resolved.marketAccount,
    needsRegistration,
  };
};

interface OrderFlowSetupInstructions {
  registerTrader?: InstructionsWithAccountsAndData;
  syncParentToChild?: InstructionsWithAccountsAndData;
  reallocTrader?: InstructionsWithAccountsAndData;
  transferCollateral?: InstructionsWithAccountsAndData;
  transferSpotCollateral?: InstructionsWithAccountsAndData[];
}

interface OrderFlowTeardownInstructions {
  withdrawToTargetLeverage?: InstructionsWithAccountsAndData;
  transferCollateralChildToParent?: InstructionsWithAccountsAndData;
  transferSpotCollateralChildToParent?: InstructionsWithAccountsAndData[];
}

interface OrderFlowContext {
  client: PhoenixInstructionClient;
  required: Awaited<ReturnType<typeof fetchRequiredAccounts>>;
  authority: Authority;
  positionAuthority: Authority | undefined;
  permissionAddress: Address | undefined;
  payer: Authority;
  pdaIndex: number;
  subaccountIndex: number;
  spotCollateralTransfers: SpotCollateralTransferLeg[];
}

/**
 * Instructions before a single-order placement: register a new child (rent
 * and signature from `payer`), sync parent → child, then fund it with USDC
 * and spot collateral.
 */
const buildOrderFlowSetup = async (
  context: OrderFlowContext & {
    subaccountAddress: TraderAddress;
    needsRegistration: boolean;
    syncParentToChild: boolean;
    transferAmount: bigint | undefined;
  }
): Promise<{
  instructions: InstructionsWithAccountsAndData[];
  named: OrderFlowSetupInstructions;
}> => {
  const {
    client,
    authority,
    positionAuthority,
    permissionAddress,
    payer,
    pdaIndex,
    subaccountIndex,
    subaccountAddress,
    transferAmount,
    spotCollateralTransfers,
  } = context;
  const instructions: InstructionsWithAccountsAndData[] = [];
  const named: OrderFlowSetupInstructions = {};

  if (context.needsRegistration) {
    if (!canCheckAccountExistence(client)) {
      throw new Error(
        "Registering an isolated subaccount requires a client that implements accountExists"
      );
    }
    const registerIx = await buildRegisterTrader(
      {
        authority,
        marginType: MarginType.Isolated,
        traderPdaIndex: pdaIndex,
        traderSubaccountIndex: subaccountIndex,
        // `payer` pays rent and signs, so a sponsored session where
        // `authority` never signs needs no extra signer. The token only
        // selects the sponsored variant; the builder ignores it.
        feePayer: payer,
        sponsorshipToken: "",
      },
      client
    );
    instructions.push(registerIx);
    named.registerTrader = registerIx;
  }

  if (
    (context.syncParentToChild || context.needsRegistration) &&
    subaccountIndex > 0
  ) {
    const syncIx = await buildSyncParentToChild(
      {
        traderWallet: authority,
        traderPdaIndex: pdaIndex,
        traderSubaccountIndex: subaccountIndex,
      },
      client
    );
    instructions.push(syncIx);
    named.syncParentToChild = syncIx;
  }

  if (transferAmount !== undefined && transferAmount > 0n) {
    // Funding the child can add a map entry to it; reserve the slot first.
    // A no-op when the account already has room.
    const reallocIx = buildReallocTraderIx({
      ...clientPhoenixInstructionAddresses(client),
      payer,
      trader: authority,
      traderAccount: subaccountAddress,
    });
    instructions.push(reallocIx);
    named.reallocTrader = reallocIx;

    const transferIx = await buildTransferCollateral(
      {
        authority,
        positionAuthority,
        permissionAddress,
        srcSubaccountIndex: 0,
        dstSubaccountIndex: subaccountIndex,
        traderPdaIndex: pdaIndex,
        amount: transferAmount,
      },
      client
    );
    instructions.push(transferIx);
    named.transferCollateral = transferIx;
  }

  if (spotCollateralTransfers.length > 0) {
    const spotIxs = await buildSpotCollateralFundingIxs(
      {
        authority,
        positionAuthority,
        permissionAddress,
        traderPdaIndex: pdaIndex,
        dstSubaccountIndex: subaccountIndex,
        legs: spotCollateralTransfers,
        payer,
        required: context.required,
      },
      client
    );
    instructions.push(...spotIxs);
    named.transferSpotCollateral = spotIxs;
  }

  return { instructions, named };
};

/**
 * Instructions after a single-order placement on an isolated child: an
 * optional leverage-targeted withdrawal, then the USDC and spot sweeps back
 * to subaccount 0 unless `skipTransferToParent`.
 */
const buildOrderFlowTeardown = async (
  context: OrderFlowContext & {
    targetLeverageBps: bigint | undefined;
    skipTransferToParent: boolean;
  }
): Promise<{
  instructions: InstructionsWithAccountsAndData[];
  named: OrderFlowTeardownInstructions;
}> => {
  const {
    client,
    authority,
    positionAuthority,
    permissionAddress,
    payer,
    pdaIndex,
    subaccountIndex,
    targetLeverageBps,
    spotCollateralTransfers,
  } = context;
  const instructions: InstructionsWithAccountsAndData[] = [];
  const named: OrderFlowTeardownInstructions = {};

  if (targetLeverageBps !== undefined && subaccountIndex > 0) {
    const withdrawToTargetLeverageIx = await buildWithdrawToTargetLeverage(
      {
        authority,
        positionAuthority,
        permissionAddress,
        traderPdaIndex: pdaIndex,
        childSubaccountIndex: subaccountIndex,
        targetLeverageBps,
      },
      client
    );
    instructions.push(withdrawToTargetLeverageIx);
    named.withdrawToTargetLeverage = withdrawToTargetLeverageIx;
  }

  if (!context.skipTransferToParent && subaccountIndex > 0) {
    const transferToParentIx = await buildTransferCollateralChildToParent(
      {
        authority,
        positionAuthority,
        traderPdaIndex: pdaIndex,
        childSubaccountIndex: subaccountIndex,
      },
      client
    );
    instructions.push(transferToParentIx);
    named.transferCollateralChildToParent = transferToParentIx;

    if (spotCollateralTransfers.length > 0) {
      const sweepIxs = await buildSpotCollateralSweepToParentIxs(
        {
          authority,
          positionAuthority,
          traderPdaIndex: pdaIndex,
          childSubaccountIndex: subaccountIndex,
          assets: uniqueSpotAssets(spotCollateralTransfers),
          payer,
          // Every swept SPL asset funded the child from subaccount 0's
          // custody ATA, so that ATA exists.
          parentCustodyAtaPrepared: true,
          required: context.required,
        },
        client
      );
      instructions.push(...sweepIxs);
      named.transferSpotCollateralChildToParent = sweepIxs;
    }
  }

  return { instructions, named };
};

/**
 * Move quote collateral between two subaccounts of one trader PDA.
 *
 * A transfer from subaccount 0 to an isolated subaccount can add a map entry
 * to the destination, so `ReallocTrader` reserves the slot first. It is a
 * no-op when the account already has room.
 */
export const buildTransferCollateralFlow = async (
  params: TransferCollateralFlowParams,
  client: PhoenixInstructionClient
): Promise<TransferCollateralFlowResult> => {
  const {
    authority,
    positionAuthority,
    permissionAddress,
    traderPdaIndex = 0,
    srcSubaccountIndex,
    dstSubaccountIndex,
    amount,
  } = params;

  const fundsIsolatedSubaccount =
    srcSubaccountIndex === 0 && dstSubaccountIndex !== 0;
  const reallocTrader = fundsIsolatedSubaccount
    ? buildReallocTraderIx({
        ...clientPhoenixInstructionAddresses(client),
        payer: params.payer ?? positionAuthority ?? authority,
        trader: authority,
        traderAccount: await getPhoenixTraderSubaccountAddress({
          authority,
          traderPdaIndex,
          subaccountIndex: dstSubaccountIndex,
          phoenixProgramAddress: client.addresses.phoenixProgramAddress,
        }),
      })
    : undefined;

  const transferCollateral = await buildTransferCollateral(
    {
      authority,
      positionAuthority,
      permissionAddress,
      traderPdaIndex,
      srcSubaccountIndex,
      dstSubaccountIndex,
      amount,
    },
    client
  );

  return {
    instructions: [
      ...(reallocTrader ? [reallocTrader] : []),
      transferCollateral,
    ],
    named: { reallocTrader, transferCollateral },
  };
};

export const buildPlaceLimitOrderFlow = async (
  params: PlaceLimitOrderFlowParams,
  client: PhoenixInstructionClient
): Promise<PlaceLimitOrderFlowResult> => {
  const {
    authority,
    positionAuthority,
    symbol: marketSymbol,
    side,
    priceInTicks,
    numBaseLots,
    marginType,
    transferAmount,
    subaccountIndex: explicitSubaccountIndex,
    pdaIndex = 0,
    isReduceOnly,
    isPostOnly,
    slide = false,
    skipTransferToParent = false,
    targetLeverageBps,
    spotCollateralTransfers = [],
    permissionAddress,
    syncParentToChild = false,
    registerIfMissing = false,
  } = params;
  const payer = params.payer ?? positionAuthority ?? authority;

  const required = await fetchRequiredAccounts(client);
  const { perpAssetMapKey, arenaAddresses, globalTraderIndexAddresses } =
    required;
  const {
    subaccountIndex,
    subaccountAddress,
    marketAccount,
    needsRegistration,
  } = await resolveOrderFlowSubaccount(client, perpAssetMapKey, {
    authority,
    marketSymbol,
    marginType,
    explicitSubaccountIndex,
    fundingAmount:
      transferAmount ?? (spotCollateralTransfers.length > 0 ? 0n : undefined),
    pdaIndex,
    registerIfMissing,
  });

  const context: OrderFlowContext = {
    client,
    required,
    authority,
    positionAuthority,
    permissionAddress,
    payer,
    pdaIndex,
    subaccountIndex,
    spotCollateralTransfers,
  };
  const setup = await buildOrderFlowSetup({
    ...context,
    subaccountAddress,
    needsRegistration,
    syncParentToChild,
    transferAmount,
  });

  const splineCollection = await getPhoenixSplineCollectionAddress(
    marketAccount,
    client.addresses.phoenixProgramAddress
  );
  const orderFlags = isReduceOnly ? OrderFlags.ReduceOnly : OrderFlags.None;

  // Effective signer of the placement instruction; the Flight wrap must name
  // the same wallet and take the position-authority path whenever it is not
  // the owner.
  const signer = positionAuthority ?? authority;

  const placeOrderIx = isPostOnly
    ? buildPlacePostOnlyOrderIx({
        ...clientPhoenixInstructionAddresses(client),
        trader: signer,
        traderAccount: subaccountAddress,
        perpAssetMap: perpAssetMapKey,
        orderbook: marketAccount,
        splineCollection,
        activeTraderBuffer: arenaAddresses,
        globalTraderIndex: globalTraderIndexAddresses,
        orderPacket: {
          side,
          priceInTicks,
          numBaseLots,
          clientOrderId: 0n,
          slide,
          lastValidSlot: null,
          orderFlags,
          cancelExisting: false,
        },
      })
    : buildPlaceLimitOrderIx({
        ...clientPhoenixInstructionAddresses(client),
        trader: signer,
        traderAccount: subaccountAddress,
        perpAssetMap: perpAssetMapKey,
        orderbook: marketAccount,
        splineCollection,
        activeTraderBuffer: arenaAddresses,
        globalTraderIndex: globalTraderIndexAddresses,
        orderPacket: {
          side,
          priceInTicks,
          numBaseLots,
          selfTradeBehavior: SelfTradeBehavior.CancelProvide,
          matchLimit: null,
          clientOrderId: 0n,
          lastValidSlot: null,
          orderFlags,
          cancelExisting: false,
        },
      });

  const maybeWrappedIx = isFlightClient(client)
    ? await client.tryWrapOrderInstruction(
        placeOrderIx,
        signer,
        signer !== authority
      )
    : placeOrderIx;

  const teardown = await buildOrderFlowTeardown({
    ...context,
    targetLeverageBps,
    skipTransferToParent,
  });

  return {
    instructions: [
      ...setup.instructions,
      maybeWrappedIx,
      ...teardown.instructions,
    ],
    named: {
      ...setup.named,
      placeLimitOrder: maybeWrappedIx,
      ...teardown.named,
    },
    subaccountIndex,
  };
};

export const buildPlaceMarketOrderFlow = async (
  params: PlaceMarketOrderFlowParams,
  client: PhoenixInstructionClient & PhoenixMarketDataClient
): Promise<PlaceMarketOrderFlowResult> => {
  const {
    authority,
    positionAuthority,
    symbol: marketSymbol,
    side,
    numBaseLots,
    marginType,
    transferAmount,
    subaccountIndex: explicitSubaccountIndex,
    pdaIndex = 0,
    isReduceOnly,
    priceInTicksLimit,
    minBaseLotsToFill,
    minQuoteLotsToFill,
    skipTransferToParent = false,
    targetLeverageBps,
    spotCollateralTransfers = [],
    permissionAddress,
    syncParentToChild = false,
    registerIfMissing = false,
  } = params;
  const payer = params.payer ?? positionAuthority ?? authority;

  validatePlaceMarketOrderFlowMinimums({
    numBaseLots,
    minBaseLotsToFill,
    minQuoteLotsToFill,
  });

  const required = await fetchRequiredAccounts(client);
  const { perpAssetMapKey, arenaAddresses, globalTraderIndexAddresses } =
    required;
  const {
    subaccountIndex,
    subaccountAddress,
    marketAccount,
    needsRegistration,
  } = await resolveOrderFlowSubaccount(client, perpAssetMapKey, {
    authority,
    marketSymbol,
    marginType,
    explicitSubaccountIndex,
    fundingAmount:
      transferAmount ?? (spotCollateralTransfers.length > 0 ? 0n : undefined),
    pdaIndex,
    registerIfMissing,
  });

  const context: OrderFlowContext = {
    client,
    required,
    authority,
    positionAuthority,
    permissionAddress,
    payer,
    pdaIndex,
    subaccountIndex,
    spotCollateralTransfers,
  };
  const setup = await buildOrderFlowSetup({
    ...context,
    subaccountAddress,
    needsRegistration,
    syncParentToChild,
    transferAmount,
  });

  const splineCollection = await getPhoenixSplineCollectionAddress(
    marketAccount,
    client.addresses.phoenixProgramAddress
  );

  let resolvedPriceInTicks = priceInTicksLimit ?? null;
  if (resolvedPriceInTicks === null) {
    const marketView = await client.markets.getMarket(marketSymbol);
    const orderbook = marketView.market.l2Orderbook;
    const mid = orderbook.mid;

    if (mid === undefined || mid === null) {
      throw new Error(
        `No mid price available for ${marketSymbol}; cannot compute market order limit`
      );
    }

    const limitPriceUsd =
      side === Side.Bid
        ? mid * (1 + DEFAULT_MARKET_ORDER_SLIPPAGE)
        : mid * (1 - DEFAULT_MARKET_ORDER_SLIPPAGE);
    const { tickSizeInQuoteLotsPerBaseLot: tickSize, baseLotsDecimals } =
      marketView.market.units;
    resolvedPriceInTicks = orderPriceUsdToTicksWithMarketParams(
      limitPriceUsd,
      { tickSize, baseLotsDecimals },
      side
    );
  }

  // Effective signer of the placement instruction; the Flight wrap must name
  // the same wallet and take the position-authority path whenever it is not
  // the owner.
  const signer = positionAuthority ?? authority;

  const placeOrderIx = buildPlaceMarketOrderIx({
    ...clientPhoenixInstructionAddresses(client),
    trader: signer,
    traderAccount: subaccountAddress,
    perpAssetMap: perpAssetMapKey,
    orderbook: marketAccount,
    splineCollection,
    activeTraderBuffer: arenaAddresses,
    globalTraderIndex: globalTraderIndexAddresses,
    orderPacket: {
      side,
      priceInTicks: resolvedPriceInTicks,
      numBaseLots,
      numQuoteLots: null,
      minBaseLotsToFill: minBaseLotsToFill ?? numBaseLots,
      minQuoteLotsToFill: minQuoteLotsToFill ?? quoteLots(1),
      selfTradeBehavior: SelfTradeBehavior.Abort,
      matchLimit: null,
      clientOrderId: 0n,
      lastValidSlot: null,
      orderFlags: isReduceOnly ? OrderFlags.ReduceOnly : OrderFlags.None,
      cancelExisting: false,
    },
  });

  const maybeWrappedIx = isFlightClient(client)
    ? await client.tryWrapOrderInstruction(
        placeOrderIx,
        signer,
        signer !== authority
      )
    : placeOrderIx;

  const teardown = await buildOrderFlowTeardown({
    ...context,
    targetLeverageBps,
    skipTransferToParent,
  });

  return {
    instructions: [
      ...setup.instructions,
      maybeWrappedIx,
      ...teardown.instructions,
    ],
    named: {
      ...setup.named,
      placeMarketOrder: maybeWrappedIx,
      ...teardown.named,
    },
    subaccountIndex,
  };
};

/**
 * `buildPlaceLimitOrderFlow` with take-profit / stop-loss triggers attached
 * to the order through `PlaceLimitOrderWithConditionals`. `payer` also pays
 * rent for the trader's conditional orders account.
 */
export const buildPlaceLimitOrderWithConditionalsFlow = async (
  params: PlaceLimitOrderWithConditionalsFlowParams,
  client: PhoenixInstructionClient
): Promise<PlaceLimitOrderWithConditionalsFlowResult> => {
  const {
    authority,
    positionAuthority,
    symbol: marketSymbol,
    side,
    priceInTicks,
    numBaseLots,
    marginType,
    transferAmount,
    subaccountIndex: explicitSubaccountIndex,
    pdaIndex = 0,
    isPostOnly,
    slide = false,
    skipTransferToParent = false,
    targetLeverageBps,
    spotCollateralTransfers = [],
    permissionAddress,
    syncParentToChild = false,
    registerIfMissing = false,
  } = params;
  const payer = params.payer ?? positionAuthority ?? authority;
  const greaterTriggerOrder = normalizeTriggerOrderParams(
    params.greaterTriggerOrder
  );
  const lessTriggerOrder = normalizeTriggerOrderParams(params.lessTriggerOrder);

  const required = await fetchRequiredAccounts(client);
  const { perpAssetMapKey, arenaAddresses, globalTraderIndexAddresses } =
    required;
  const {
    subaccountIndex,
    subaccountAddress,
    marketAccount,
    needsRegistration,
  } = await resolveOrderFlowSubaccount(client, perpAssetMapKey, {
    authority,
    marketSymbol,
    marginType,
    explicitSubaccountIndex,
    fundingAmount:
      transferAmount ?? (spotCollateralTransfers.length > 0 ? 0n : undefined),
    pdaIndex,
    registerIfMissing,
  });

  const context: OrderFlowContext = {
    client,
    required,
    authority,
    positionAuthority,
    permissionAddress,
    payer,
    pdaIndex,
    subaccountIndex,
    spotCollateralTransfers,
  };
  const setup = await buildOrderFlowSetup({
    ...context,
    subaccountAddress,
    needsRegistration,
    syncParentToChild,
    transferAmount,
  });

  const [splineCollection, traderConditionalOrders] = await Promise.all([
    getPhoenixSplineCollectionAddress(
      marketAccount,
      client.addresses.phoenixProgramAddress
    ),
    getPhoenixConditionalOrdersAddress({
      traderAccount: subaccountAddress,
      phoenixProgramAddress: client.addresses.phoenixProgramAddress,
    }),
  ]);

  // Effective signer of the placement instruction; the Flight wrap must name
  // the same wallet and take the position-authority path whenever it is not
  // the owner.
  const signer = positionAuthority ?? authority;

  let createConditionalOrdersAccount = params.createConditionalOrdersAccount;
  if (createConditionalOrdersAccount === undefined) {
    if (needsRegistration) {
      createConditionalOrdersAccount = true;
    } else if (canCheckAccountExistence(client)) {
      createConditionalOrdersAccount = !(await client.accountExists(
        traderConditionalOrders
      ));
    } else {
      createConditionalOrdersAccount = false;
    }
  }
  const createConditionalOrdersAccountIx = createConditionalOrdersAccount
    ? buildCreateConditionalOrdersAccountIx({
        ...clientPhoenixInstructionAddresses(client),
        payer,
        traderWallet: signer,
        traderAccount: subaccountAddress,
        traderConditionalOrders,
        capacity: 32,
      })
    : undefined;

  const placeOrderIx = buildPlaceLimitOrderWithConditionalsIx({
    ...clientPhoenixInstructionAddresses(client),
    traderWallet: signer,
    traderAccount: subaccountAddress,
    perpAssetMap: perpAssetMapKey,
    globalTraderIndex: globalTraderIndexAddresses,
    activeTraderBuffer: arenaAddresses,
    orderbook: marketAccount,
    splineCollection,
    payer,
    traderConditionalOrders,
    orderPacket: isPostOnly
      ? {
          __kind: "PostOnly",
          side,
          priceInTicks,
          numBaseLots,
          clientOrderId: 0n,
          slide,
          lastValidSlot: null,
          orderFlags: OrderFlags.None,
          cancelExisting: false,
        }
      : {
          __kind: "Limit",
          side,
          priceInTicks,
          numBaseLots,
          selfTradeBehavior: SelfTradeBehavior.CancelProvide,
          matchLimit: null,
          clientOrderId: 0n,
          lastValidSlot: null,
          orderFlags: OrderFlags.None,
          cancelExisting: false,
        },
    greaterTriggerOrder,
    lessTriggerOrder,
  });

  const maybeWrappedIx = isFlightClient(client)
    ? await client.tryWrapOrderInstruction(
        placeOrderIx,
        signer,
        signer !== authority
      )
    : placeOrderIx;

  const teardown = await buildOrderFlowTeardown({
    ...context,
    targetLeverageBps,
    skipTransferToParent,
  });

  return {
    instructions: [
      ...setup.instructions,
      ...(createConditionalOrdersAccountIx
        ? [createConditionalOrdersAccountIx]
        : []),
      maybeWrappedIx,
      ...teardown.instructions,
    ],
    named: {
      ...setup.named,
      createConditionalOrdersAccount: createConditionalOrdersAccountIx,
      placeLimitOrderWithConditionals: maybeWrappedIx,
      ...teardown.named,
    },
    subaccountIndex,
  };
};

/**
 * Build a scale (multi-limit) order: a laddered set of PostOnly limit orders
 * placed via `place_multi_limit_order`. Works for both cross (subaccount 0) and
 * isolated margin.
 *
 * **Cross** targets subaccount 0 directly and may span several transaction
 * batches (a full 64-order side does not fit one transaction); the caller
 * submits each batch in order.
 *
 * **Isolated** mirrors the backend `place-isolated-*` endpoints: it allocates
 * (and, when missing, registers) the child subaccount, syncs parent → child,
 * funds the child (USDC, then any `spotCollateralTransfers`), places the
 * ladder, then sweeps the child back to the parent.
 * The register/sync/fund setup lands in the first batch and the sweep in the
 * last, so a single-batch ladder is fully atomic. Larger isolated ladders may
 * span several batches (like cross); batches are NOT atomic across
 * transactions, so a mid-batch failure can leave a partial ladder and
 * collateral funded-but-not-yet-swept. Callers that
 * need atomicity should keep isolated ladders to a single batch (size the order
 * count to `maxOrdersPerTx`).
 *
 * A tagged ladder (`scaleSetId` set) that needs more than one batch requires
 * `scaleSetContinuation: true` — see that field's doc for the submission
 * contract (in-order, confirm-then-advance).
 */
export const buildPlaceMultiLimitOrderFlow = async (
  params: PlaceMultiLimitOrderFlowParams,
  client: PhoenixInstructionClient &
    PhoenixMarketDataClient &
    PhoenixAccountExistenceClient
): Promise<PlaceMultiLimitOrderFlowResult> => {
  const {
    authority,
    positionAuthority,
    symbol: marketSymbol,
    side,
    levels,
    marginType,
    transferAmount,
    subaccountIndex: explicitSubaccountIndex,
    pdaIndex = 0,
    slide = false,
    clientOrderId = null,
    maxOrdersPerTx,
    skipTransferToParent = false,
    targetLeverageBps,
    scaleSetId,
    reduceOnly = false,
    scaleSetContinuation: continuationOptIn = false,
    spotCollateralTransfers = [],
    permissionAddress,
  } = params;
  const payer =
    params.payer ??
    (params.feePayer != null
      ? resolveFlowPayer(params)
      : (positionAuthority ?? authority));

  if (
    scaleSetId !== undefined &&
    (!Number.isInteger(scaleSetId) ||
      scaleSetId < 0 ||
      scaleSetId > MAX_SCALE_SET_ID)
  ) {
    throw new Error(
      `scaleSetId must be an integer in 0..=${MAX_SCALE_SET_ID}; got ${scaleSetId}`
    );
  }

  const hasScaleSetId = (scaleSetId ?? 0) !== 0;
  if (continuationOptIn && !hasScaleSetId) {
    throw new Error("scaleSetContinuation requires a nonzero scaleSetId");
  }
  // Mirrors `uses_v2_instruction()` in the Rust SDK (sdk/programs/eternal).
  const usesV2Instruction = hasScaleSetId || reduceOnly;

  const placeableLevels = levels.filter((level) => level.sizeBaseLots > 0);
  if (placeableLevels.length === 0) {
    throw new Error("Scale order has no levels with positive size");
  }

  const required = await fetchRequiredAccounts(client);
  const { perpAssetMapKey, arenaAddresses, globalTraderIndexAddresses } =
    required;

  const isIsolated = marginType === MarginType.Isolated;

  let subaccountIndex: number;
  let subaccountAddress: TraderAddress;
  let marketAccount: MarketAddress;
  let needsRegistration = false;

  if (isIsolated && explicitSubaccountIndex === undefined) {
    if (
      (transferAmount === undefined || transferAmount <= 0n) &&
      spotCollateralTransfers.length === 0
    ) {
      throw new Error(
        "transfer_amount (> 0) or spotCollateralTransfers is required for isolated scale orders when subaccount_index is not specified. " +
          "It funds the isolated child subaccount."
      );
    }
    const metadata = await resolveMarketMetadata(
      marketSymbol,
      perpAssetMapKey,
      client
    );
    marketAccount = metadata.marketAccount;
    const allocation = await allocateIsolatedSubaccount(
      client,
      authority,
      pdaIndex,
      metadata.assetId
    );
    subaccountIndex = allocation.index;
    subaccountAddress = allocation.address;
    needsRegistration = allocation.needsRegistration;
  } else {
    const resolved = await resolveSubaccount(
      client,
      perpAssetMapKey,
      authority,
      marketSymbol,
      marginType,
      explicitSubaccountIndex,
      transferAmount,
      pdaIndex
    );
    subaccountIndex = resolved.subaccountIndex;
    subaccountAddress = resolved.subaccountAddress;
    marketAccount = resolved.marketAccount;
  }

  const splineCollection = await getPhoenixSplineCollectionAddress(
    marketAccount,
    client.addresses.phoenixProgramAddress
  );

  const registerIx =
    isIsolated && needsRegistration
      ? await buildRegisterTrader(
          {
            authority,
            marginType: MarginType.Isolated,
            traderPdaIndex: pdaIndex,
            traderSubaccountIndex: subaccountIndex,
            // Rent payer + register signer: `payer`, so sponsored sessions
            // (where `authority` never signs) don't add an unsatisfiable third
            // required signer; the token is a type-level discriminator only,
            // unused by the builder.
            feePayer: payer,
            sponsorshipToken: "",
          },
          client
        )
      : undefined;

  const syncIx = isIsolated
    ? await buildSyncParentToChild(
        {
          traderWallet: authority,
          traderPdaIndex: pdaIndex,
          traderSubaccountIndex: subaccountIndex,
        },
        client
      )
    : undefined;

  // Funding the child can add a map entry to it; reserve the slot first. A
  // no-op when the account already has room.
  const reallocIx =
    transferAmount !== undefined && transferAmount > 0n
      ? buildReallocTraderIx({
          ...clientPhoenixInstructionAddresses(client),
          payer,
          trader: authority,
          traderAccount: subaccountAddress,
        })
      : undefined;

  const transferIx =
    transferAmount !== undefined && transferAmount > 0n
      ? await buildTransferCollateral(
          {
            authority,
            positionAuthority,
            permissionAddress,
            srcSubaccountIndex: 0,
            dstSubaccountIndex: subaccountIndex,
            traderPdaIndex: pdaIndex,
            amount: transferAmount,
          },
          client
        )
      : undefined;

  const spotFundingIxs = await buildSpotCollateralFundingIxs(
    {
      authority,
      positionAuthority,
      permissionAddress,
      traderPdaIndex: pdaIndex,
      dstSubaccountIndex: subaccountIndex,
      legs: spotCollateralTransfers,
      payer,
      required,
    },
    client
  );

  const sweepIx =
    !skipTransferToParent && subaccountIndex > 0
      ? await buildTransferCollateralChildToParent(
          {
            authority,
            positionAuthority,
            traderPdaIndex: pdaIndex,
            childSubaccountIndex: subaccountIndex,
          },
          client
        )
      : undefined;

  const spotSweepIxs =
    sweepIx !== undefined
      ? await buildSpotCollateralSweepToParentIxs(
          {
            authority,
            positionAuthority,
            traderPdaIndex: pdaIndex,
            childSubaccountIndex: subaccountIndex,
            assets: uniqueSpotAssets(spotCollateralTransfers),
            payer,
            // Every swept SPL asset funded the child from subaccount 0's
            // custody ATA, so that ATA exists.
            parentCustodyAtaPrepared: true,
            required,
          },
          client
        )
      : [];

  const withdrawToTargetLeverageIx =
    targetLeverageBps !== undefined && subaccountIndex > 0
      ? await buildWithdrawToTargetLeverage(
          {
            authority,
            positionAuthority,
            permissionAddress,
            traderPdaIndex: pdaIndex,
            childSubaccountIndex: subaccountIndex,
            targetLeverageBps,
          },
          client
        )
      : undefined;

  const chunks = chunkScaleLevelsForTx(placeableLevels, {
    maxOrdersPerTx,
    usesV2Instruction,
  });

  // A scale_set_id cannot span transactions unless the caller opts in: the
  // on-chain duplicate-id check (`reject_duplicate_scale_set_id`) would
  // otherwise reject every batch after the first.
  if (hasScaleSetId && chunks.length > 1 && !continuationOptIn) {
    throw new Error(
      `A scaleSetId cannot span transactions; got ${chunks.length} chunks for ${placeableLevels.length} orders. Raise maxOrdersPerTx or reduce the order count so the ladder fits one transaction, or pass scaleSetContinuation: true to opt in (requires an upgraded program).`
    );
  }

  const batches: PlaceMultiLimitOrderFlowBatch[] = [];

  // Effective signer of the placement instructions. Multi-limit orders are
  // not Flight-routable today, so the wrap below is a passthrough; the
  // signer is still named for uniformity with the other flows.
  const signer = positionAuthority ?? authority;

  const commonPlaceIxParams = {
    ...clientPhoenixInstructionAddresses(client),
    trader: signer,
    traderAccount: subaccountAddress,
    perpAssetMap: perpAssetMapKey,
    orderbook: marketAccount,
    splineCollection,
    activeTraderBuffer: arenaAddresses,
    globalTraderIndex: globalTraderIndexAddresses,
  };

  for (let i = 0; i < chunks.length; i++) {
    const placeIx = usesV2Instruction
      ? buildPlaceMultiLimitOrderV2Ix({
          ...commonPlaceIxParams,
          multipleOrderPacket: scaleLevelsToMultipleOrderPacketV2(
            chunks[i],
            side,
            {
              slide,
              reduceOnly,
              clientOrderId,
              scaleSetId,
              scaleSetContinuation: hasScaleSetId && i > 0,
            }
          ),
        })
      : buildPlaceMultiLimitOrderIx({
          ...commonPlaceIxParams,
          multipleOrderPacket: scaleLevelsToMultipleOrderPacket(
            chunks[i],
            side,
            { slide, clientOrderId }
          ),
        });

    const placeMultiLimitOrder = isFlightClient(client)
      ? await client.tryWrapOrderInstruction(
          placeIx,
          signer,
          signer !== authority
        )
      : placeIx;

    const instructions: InstructionsWithAccountsAndData[] = [];
    const named: PlaceMultiLimitOrderFlowBatchInstructions = {
      placeMultiLimitOrder,
    };

    if (i === 0) {
      // Isolated setup runs once, before the first placement: register (if
      // new) → sync parent→child → reserve a slot → fund the child.
      if (registerIx !== undefined) {
        instructions.push(registerIx);
        named.registerTrader = registerIx;
      }
      if (syncIx !== undefined) {
        instructions.push(syncIx);
        named.syncParentToChild = syncIx;
      }
      if (reallocIx !== undefined) {
        instructions.push(reallocIx);
        named.reallocTrader = reallocIx;
      }
      if (transferIx !== undefined) {
        instructions.push(transferIx);
        named.transferCollateral = transferIx;
      }
      if (spotFundingIxs.length > 0) {
        instructions.push(...spotFundingIxs);
        named.transferSpotCollateral = spotFundingIxs;
      }
    }
    instructions.push(placeMultiLimitOrder);
    if (i === chunks.length - 1 && withdrawToTargetLeverageIx !== undefined) {
      instructions.push(withdrawToTargetLeverageIx);
      named.withdrawToTargetLeverage = withdrawToTargetLeverageIx;
    }
    if (i === chunks.length - 1 && sweepIx !== undefined) {
      instructions.push(sweepIx);
      named.transferCollateralChildToParent = sweepIx;
      if (spotSweepIxs.length > 0) {
        instructions.push(...spotSweepIxs);
        named.transferSpotCollateralChildToParent = spotSweepIxs;
      }
    }

    batches.push({
      instructions,
      named,
      index: i,
      total: chunks.length,
      scaleSetContinuation: hasScaleSetId && i > 0,
    });
  }

  return { batches, subaccountIndex };
};

export const buildGrantEscrowPermissionFlow = async (
  params: GrantEscrowPermissionFlowParams,
  client: PhoenixInstructionClient & PhoenixAccountExistenceClient
): Promise<GrantEscrowPermissionFlowResult> => {
  const permissionPda = await getPhoenixPermissionAddress(
    params.permissionAuthority,
    params.delegatedKey,
    client.addresses.phoenixProgramAddress
  );

  const instructions: InstructionsWithAccountsAndData[] = [];
  let createPermission: InstructionsWithAccountsAndData | undefined;
  let currentPermission = 0n;

  if (!(await client.accountExists(permissionPda))) {
    createPermission = buildCreatePermissionIx({
      ...clientPhoenixInstructionAddresses(client),
      payer: params.payer ?? params.permissionAuthority,
      permissionAuthority: params.permissionAuthority,
      delegatedKey: params.delegatedKey,
      permissionPda,
    });
    instructions.push(createPermission);
  } else {
    const current = await fetchPermission({ client, address: permissionPda });
    currentPermission = current.permission;
  }

  const setPermission = buildSetPermissionIx({
    ...clientPhoenixInstructionAddresses(client),
    permissionAuthority: params.permissionAuthority,
    delegatedKey: params.delegatedKey,
    permissionPda,
    permission: currentPermission | ALLOW_ESCROW_REQUEST_PERMISSION,
    expiresAtTimestamp: params.expiresAtTimestamp ?? null,
    allowedSignerActions: params.allowedSignerActions ?? null,
  });
  instructions.push(setPermission);

  return {
    instructions,
    named: { createPermission, setPermission },
    permissionPda,
  };
};

export const buildRevokeEscrowPermissionFlow = async (
  params: RevokeEscrowPermissionFlowParams,
  client: PhoenixInstructionClient
): Promise<RevokeEscrowPermissionFlowResult> => {
  const permissionPda = await getPhoenixPermissionAddress(
    params.permissionAuthority,
    params.delegatedKey,
    client.addresses.phoenixProgramAddress
  );
  const current = await fetchPermission({ client, address: permissionPda });

  const setPermission = buildSetPermissionIx({
    ...clientPhoenixInstructionAddresses(client),
    permissionAuthority: params.permissionAuthority,
    delegatedKey: params.delegatedKey,
    permissionPda,
    permission: current.permission & ~ALLOW_ESCROW_REQUEST_PERMISSION,
    expiresAtTimestamp:
      current.expiresAtTimestamp < 0n ? null : current.expiresAtTimestamp,
    allowedSignerActions:
      current.allowedSignerActions < 0n ? null : current.allowedSignerActions,
  });

  return {
    instructions: [setPermission],
    named: { setPermission },
    permissionPda,
  };
};

export interface CloseAndSweepIsolatedSubaccountFlowParams {
  authority: Authority;
  positionAuthority?: Authority;
  pdaIndex?: number;
  /** The isolated subaccount to close and sweep (`1..=255`). */
  subaccountIndex: number;
  /**
   * Reduce-only market order that closes the isolated position. Omit when the
   * position is already closed. `side` is the closing side (`Ask` for a
   * long), and `numBaseLots` the position size.
   */
  close?: {
    symbol: Symbol;
    side: Side;
    numBaseLots: BaseLots;
    priceInTicksLimit?: Ticks;
    /**
     * Fill floors for the close. Both default to `0`, so a partial fill
     * closes what the book allows instead of failing the whole transaction.
     */
    minBaseLotsToFill?: BaseLots;
    minQuoteLotsToFill?: QuoteLots;
  };
  /**
   * Spot collateral held by the subaccount to sweep back to subaccount 0, for
   * example from `spotCollateralFlowAssetsFromBalances`. USDC is always
   * swept.
   */
  spotAssets?: SpotCollateralFlowAsset[];
  /** Pays rent for parent account growth and custody ATAs. Defaults to the
   * signer: `positionAuthority` when set, otherwise `authority`. */
  payer?: Authority;
  /** Sync parent (cross) state into the child before anything else. */
  syncParentToChild?: boolean;
  /**
   * Subaccount 0 already has room for every swept asset's balance entry, so
   * the spot sweeps leave out `ReallocTrader`, which needs an active
   * exchange; the sweeps themselves also run during maintenance. Defaults to
   * `false`.
   */
  parentCapacityPrepared?: boolean;
  /**
   * Cancel every resting order in this market before the close. Resting
   * orders keep the child from being flat, which turns every sweep into a
   * silent no-op.
   */
  cancelAllSymbol?: Symbol;
  /**
   * Cancel instructions to run in place of `cancelAllSymbol`, after the
   * parent → child sync and before the close, for example cancels across
   * several markets. Cannot be combined with `cancelAllSymbol`.
   */
  cancelInstructions?: readonly InstructionsWithAccountsAndData[];
  /**
   * Quote lots to move from subaccount 0 to the child after the close and
   * before the USDC sweep, which returns any excess; spot sweeps are silent
   * no-ops while the child's USDC balance is negative. Use
   * `quoteDebtToCoverQuoteLots` on the child's margin inputs; it leaves out
   * PnL the close itself realizes. Must be non-negative; `0n` or omitted
   * adds no transfer.
   */
  coverQuoteDebtQuoteLots?: bigint;
  /**
   * Permission account authorizing `positionAuthority` to move collateral
   * between subaccounts. Required for `coverQuoteDebtQuoteLots` signed by a
   * position authority.
   */
  permissionAddress?: Address;
}

export interface CloseAndSweepIsolatedSubaccountFlowInstructions {
  syncParentToChild?: InstructionsWithAccountsAndData;
  cancelAll?: InstructionsWithAccountsAndData;
  /** `cancelInstructions`, when passed. */
  cancelInstructions?: InstructionsWithAccountsAndData[];
  closePosition?: InstructionsWithAccountsAndData;
  /**
   * Reserves a map entry on the child for the quote-debt cover, which needs
   * one when subaccount 0 holds a locked deposit.
   */
  reallocChildForQuoteDebt?: InstructionsWithAccountsAndData;
  /** Parent → child USDC transfer of `coverQuoteDebtQuoteLots`. */
  coverQuoteDebt?: InstructionsWithAccountsAndData;
  transferSpotCollateralChildToParent: InstructionsWithAccountsAndData[];
  transferCollateralChildToParent: InstructionsWithAccountsAndData;
}

export interface CloseAndSweepIsolatedSubaccountFlowResult {
  instructions: InstructionsWithAccountsAndData[];
  named: CloseAndSweepIsolatedSubaccountFlowInstructions;
  subaccountIndex: number;
}

/**
 * Close an isolated position and return all of the subaccount's collateral
 * to cross margin (subaccount 0) in one transaction: a reduce-only market
 * order, then the USDC sweep, which settles funding and locked deposits, then
 * a child → parent sweep of each spot asset. `syncParentToChild` and
 * `cancelAllSymbol` (or `cancelInstructions`) prepend a parent → child sync
 * and the cancels.
 *
 * Every sweep is a silent no-op while the child still has a position, open
 * orders, or splines, so cancel resting orders first (`cancelAllSymbol`); if
 * the close does not fully fill, the collateral stays in the child. Spot
 * sweeps are also no-ops while the child's USDC balance is negative;
 * `coverQuoteDebtQuoteLots` covers that from subaccount 0 before the USDC
 * sweep, after a `ReallocTrader` on the child. Each SPL mint in `spotAssets`
 * must have a custody ATA on the child (it does once the child has held the
 * asset).
 */
export const buildCloseAndSweepIsolatedSubaccountFlow = async (
  params: CloseAndSweepIsolatedSubaccountFlowParams,
  client: PhoenixInstructionClient & PhoenixMarketDataClient
): Promise<CloseAndSweepIsolatedSubaccountFlowResult> => {
  const {
    authority,
    positionAuthority,
    pdaIndex = 0,
    subaccountIndex,
    close,
    spotAssets = [],
    syncParentToChild = false,
    cancelAllSymbol,
    parentCapacityPrepared,
    coverQuoteDebtQuoteLots = 0n,
    permissionAddress,
  } = params;
  if (
    cancelAllSymbol !== undefined &&
    params.cancelInstructions !== undefined
  ) {
    throw new Error(
      "Pass either cancelAllSymbol or cancelInstructions, not both"
    );
  }
  if (coverQuoteDebtQuoteLots < 0n) {
    throw new Error(
      `coverQuoteDebtQuoteLots must be non-negative, got ${coverQuoteDebtQuoteLots.toString()}`
    );
  }
  // Out-of-range indices would truncate to a different subaccount when the
  // PDA seed is encoded.
  if (
    !Number.isInteger(subaccountIndex) ||
    subaccountIndex < 1 ||
    subaccountIndex > 255
  ) {
    throw new Error(
      "buildCloseAndSweepIsolatedSubaccountFlow targets an isolated subaccount (1..=255)"
    );
  }

  const instructions: InstructionsWithAccountsAndData[] = [];
  const syncIx = syncParentToChild
    ? await buildSyncParentToChild(
        {
          traderWallet: authority,
          traderPdaIndex: pdaIndex,
          traderSubaccountIndex: subaccountIndex,
        },
        client
      )
    : undefined;
  if (syncIx) {
    instructions.push(syncIx);
  }
  const cancelAll =
    cancelAllSymbol === undefined
      ? undefined
      : await buildCancelAll(
          { authority, positionAuthority, symbol: cancelAllSymbol },
          client,
          pdaIndex,
          subaccountIndex
        );
  if (cancelAll) {
    instructions.push(cancelAll);
  }
  const cancelInstructions = params.cancelInstructions && [
    ...params.cancelInstructions,
  ];
  if (cancelInstructions) {
    instructions.push(...cancelInstructions);
  }
  let closePosition: InstructionsWithAccountsAndData | undefined;
  if (close) {
    const closeFlow = await buildPlaceMarketOrderFlow(
      {
        authority,
        positionAuthority,
        symbol: close.symbol,
        side: close.side,
        numBaseLots: close.numBaseLots,
        priceInTicksLimit: close.priceInTicksLimit,
        minBaseLotsToFill: close.minBaseLotsToFill ?? baseLots(0n),
        minQuoteLotsToFill: close.minQuoteLotsToFill ?? quoteLots(0n),
        marginType: MarginType.Isolated,
        subaccountIndex,
        pdaIndex,
        isReduceOnly: true,
        skipTransferToParent: true,
      },
      client
    );
    closePosition = closeFlow.named.placeMarketOrder;
    instructions.push(closePosition);
  }

  const payer = params.payer ?? positionAuthority ?? authority;
  let reallocChildForQuoteDebt: InstructionsWithAccountsAndData | undefined;
  let coverQuoteDebt: InstructionsWithAccountsAndData | undefined;
  if (coverQuoteDebtQuoteLots > 0n) {
    // A transfer out of a subaccount holding a locked deposit adds a lock
    // entry to the child, which fails without a free map slot.
    reallocChildForQuoteDebt = buildReallocTraderIx({
      ...clientPhoenixInstructionAddresses(client),
      payer,
      trader: authority,
      traderAccount: await getPhoenixTraderSubaccountAddress({
        authority,
        traderPdaIndex: pdaIndex,
        subaccountIndex,
        phoenixProgramAddress: client.addresses.phoenixProgramAddress,
      }),
    });
    coverQuoteDebt = await buildTransferCollateral(
      {
        authority,
        positionAuthority,
        permissionAddress,
        traderPdaIndex: pdaIndex,
        srcSubaccountIndex: 0,
        dstSubaccountIndex: subaccountIndex,
        amount: coverQuoteDebtQuoteLots,
      },
      client
    );
    instructions.push(reallocChildForQuoteDebt, coverQuoteDebt);
  }

  // After the cover, so USDC beyond the debt returns to subaccount 0 and the
  // spot sweeps see a non-negative child balance.
  const transferCollateralChildToParent =
    await buildTransferCollateralChildToParent(
      {
        authority,
        positionAuthority,
        traderPdaIndex: pdaIndex,
        childSubaccountIndex: subaccountIndex,
      },
      client
    );
  instructions.push(transferCollateralChildToParent);

  const transferSpotCollateralChildToParent =
    await buildSpotCollateralSweepToParentIxs(
      {
        authority,
        positionAuthority,
        traderPdaIndex: pdaIndex,
        childSubaccountIndex: subaccountIndex,
        assets: spotAssets,
        payer,
        parentCapacityPrepared,
      },
      client
    );
  instructions.push(...transferSpotCollateralChildToParent);

  return {
    instructions,
    named: {
      syncParentToChild: syncIx,
      cancelAll,
      cancelInstructions,
      closePosition,
      reallocChildForQuoteDebt,
      coverQuoteDebt,
      transferSpotCollateralChildToParent,
      transferCollateralChildToParent,
    },
    subaccountIndex,
  };
};
