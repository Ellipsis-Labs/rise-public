import type { EscrowAction } from "@/core/ixBuilders/CreateEscrowRequest";
import type { AcceptEscrowRequestIx } from "@/core/ixBuilders/AcceptEscrowRequest";
import type { CancelAllIx } from "@/core/ixBuilders/CancelAll";
import type { CancelOrdersByIdIx } from "@/core/ixBuilders/CancelOrdersById";
import type { CancelStopLossIx } from "@/core/ixBuilders/CancelStopLoss";
import type { CancelUpToIx } from "@/core/ixBuilders/CancelUpTo";
import type { CreateConditionalOrdersAccountIx } from "@/core/ixBuilders/CreateConditionalOrdersAccount";
import type { CreateEscrowRequestIx } from "@/core/ixBuilders/CreateEscrowRequest";
import type { DelegateTraderIx } from "@/core/ixBuilders/DelegateTrader";
import type { DepositFundsIx } from "@/core/ixBuilders/DepositFunds";
import type { EmberDepositIx } from "@/core/ixBuilders/EmberDeposit";
import type { EmberWithdrawIx } from "@/core/ixBuilders/EmberWithdraw";
import type { PlaceAttachedConditionalOrderIx } from "@/core/ixBuilders/PlaceAttachedConditionalOrder";
import type { PlaceLimitOrderIx } from "@/core/ixBuilders/PlaceLimitOrder";
import type { PlaceLimitOrderWithConditionalsIx } from "@/core/ixBuilders/PlaceLimitOrderWithConditionals";
import type { PlacePositionConditionalOrderIx } from "@/core/ixBuilders/PlacePositionConditionalOrder";
import type { PlaceMarketOrderIx } from "@/core/ixBuilders/PlaceMarketOrder";
import type { PlaceMarketOrderDelegatedIx } from "@/core/ixBuilders/PlaceMarketOrderDelegated";
import type { PlacePostOnlyOrderIx } from "@/core/ixBuilders/PlacePostOnlyOrder";
import type { PlaceStopLossIx } from "@/core/ixBuilders/PlaceStopLoss";
import type { RegisterTraderIx } from "@/core/ixBuilders/RegisterTrader";
import type { OnboardTraderDelegatedIx } from "@/core/ixBuilders/OnboardTraderDelegated";
import type { SyncParentToChildIx } from "@/core/ixBuilders/SyncParentToChild";
import type { TransferCollateralChildToParentIx } from "@/core/ixBuilders/TransferCollateralChildToParent";
import type { TransferCollateralIx } from "@/core/ixBuilders/TransferCollateral";
import type { UncrossCrankIx } from "@/core/ixBuilders/UncrossCrank";
import type { WithdrawFundsIx } from "@/core/ixBuilders/WithdrawFunds";
import type { WithdrawToTargetLeverageIx } from "@/core/ixBuilders/WithdrawToTargetLeverage";
import type { HawkeyeIx } from "@/hawkeye";
import type {
  CloseAndSweepIsolatedSubaccountFlowParams,
  CloseAndSweepIsolatedSubaccountFlowResult,
  NativeSolDepositFlowParams,
  NativeSolDepositFlowResult,
  PlaceLimitOrderFlowParams,
  PlaceLimitOrderFlowResult,
  PlaceLimitOrderWithConditionalsFlowParams,
  PlaceLimitOrderWithConditionalsFlowResult,
  PlaceMarketOrderFlowParams,
  PlaceMarketOrderFlowResult,
  PlaceMultiLimitOrderFlowParams,
  PlaceMultiLimitOrderFlowResult,
  SpotDepositFlowParams,
  SpotDepositFlowResult,
} from "@/flows";
import type {
  SpotDepositSinkFlowParams,
  SpotDepositSinkFlowResult,
  SweepExcessCollateralFlowParams,
  SweepExcessCollateralFlowResult,
  TransferSpotCollateralFlowParams,
  TransferSpotCollateralFlowResult,
  WithdrawSpotCollateralFlowParams,
  WithdrawSpotCollateralFlowResult,
} from "@/spotCollateralFlows";
import type { PhoenixOrderPacketBuilders } from "@/orderPackets";
import type {
  ActiveTraderBufferAddressArray,
  Authority,
  BaseLots,
  CancelId,
  ConditionalOrderPacket,
  Direction,
  EmberStateAddress,
  EmberVaultAddress,
  FIFOOrderId,
  GlobalConfigurationAddress,
  GlobalVaultAddress,
  GlobalTraderIndexAddressArray,
  LogAuthorityAddress,
  MarginType,
  MarketAddress,
  MintAddress,
  PerpAssetMapAddress,
  PhoenixProgramAddress,
  PostOnlyOrderPacket,
  Side,
  SplineCollectionAddress,
  StopLossOrderKind,
  Symbol,
  Ticks,
  TokenAccountAddress,
  TraderAddress,
  WithdrawQueueAddress,
} from "@/primitives";
import type { InstructionsWithAccountsAndData } from "@/primitives/_utilityTypes";
import type { TraderPreferenceKind } from "@/accounts/Trader/preferences";
import type {
  ImmediateOrCancelOrderPacket,
  LimitOrderPacket,
  MultipleOrderPacket,
} from "@/primitives/OrderPacket";
import type { Address } from "@solana/kit";
import type { TriggerOrderParamsInput } from "../conditionalOrders";

export interface ResolvedPlaceOrderContext {
  exchange: {
    phoenixProgramAddress: PhoenixProgramAddress;
    logAuthorityAddress: LogAuthorityAddress;
    globalConfigurationAddress: GlobalConfigurationAddress;
    perpAssetMap: PerpAssetMapAddress;
    globalTraderIndex: GlobalTraderIndexAddressArray;
    activeTraderBuffer: ActiveTraderBufferAddressArray;
  };
  market: {
    marketAddress: MarketAddress;
    splineCollection: SplineCollectionAddress;
  };
  trader: {
    authority: Authority;
    funder?: Authority;
    positionAuthority?: Authority;
    traderAccount: TraderAddress;
  };
}

export interface BuildPlaceLimitOrderIxResolvedInput extends ResolvedPlaceOrderContext {
  orderPacket: LimitOrderPacket;
}

export interface BuildPlaceMarketOrderIxResolvedInput extends ResolvedPlaceOrderContext {
  orderPacket: ImmediateOrCancelOrderPacket;
}

export interface BuildPlaceMarketOrderDelegatedIxResolvedInput extends ResolvedPlaceOrderContext {
  orderPacket: ImmediateOrCancelOrderPacket;
  traderWallet?: Authority;
  permissionAccount?: Address;
}

export interface BuildPlaceMultiLimitOrderIxResolvedInput extends ResolvedPlaceOrderContext {
  multipleOrderPacket: MultipleOrderPacket;
}

export interface BuildPlacePostOnlyOrderIxResolvedInput extends ResolvedPlaceOrderContext {
  orderPacket: PostOnlyOrderPacket;
}

export type BuildCancelAllIxResolvedInput = ResolvedPlaceOrderContext;

export interface BuildCancelOrdersByIdIxResolvedInput extends ResolvedPlaceOrderContext {
  orderIds: CancelId[];
}

export interface BuildCancelUpToIxResolvedInput extends ResolvedPlaceOrderContext {
  side: Side;
  numOrdersToCancel?: bigint | number | null;
  tickLimit?: bigint | null;
}

export interface BuildUncrossCrankIxResolvedInput {
  exchange: ResolvedPlaceOrderContext["exchange"];
  market: ResolvedPlaceOrderContext["market"];
  matchLimit?: bigint | number;
}

export interface BuildPlaceStopLossIxResolvedInput extends ResolvedPlaceOrderContext {
  stopLossAccount: Address;
  triggerPrice: bigint;
  executionPrice: bigint;
  tradeSide: Side;
  executionDirection: Direction;
  orderKind: StopLossOrderKind;
}

export interface ClientPlaceOrderInput<TPacket> {
  /** Trader account owner; the trader PDA always derives from this key. */
  authority: Authority;
  /**
   * Wallet that signs the placement instruction when the trader's position
   * authority signs on the owner's behalf; the effective signer is
   * `positionAuthority ?? authority` (mirroring the API server DTOs). The
   * trader PDA still derives from `authority`, and Flight wraps take the
   * position-authority path automatically whenever the effective signer
   * differs from `authority` — callers never pick that path manually.
   */
  positionAuthority?: Authority;
  symbol: Symbol;
  orderPacket: TPacket;
  traderPdaIndex?: number;
  traderSubaccountIndex?: number;
}

export interface ClientPlaceMarketOrderDelegatedInput extends ClientPlaceOrderInput<ImmediateOrCancelOrderPacket> {
  /**
   * Wallet that signs the delegated instruction; defaults to
   * `positionAuthority ?? authority`.
   *
   * @deprecated Use `positionAuthority` instead — it is the shared spelling
   * of the delegated signer across all placement inputs.
   */
  traderWallet?: Authority;
  permissionAccount?: Address;
}

export interface ClientCancelAllInput {
  authority: Authority;
  positionAuthority?: Authority;
  symbol: Symbol;
  traderPdaIndex?: number;
  traderSubaccountIndex?: number;
}

export type ClientCancelOrdersByIdOrder =
  | {
      priceInTicks: Ticks | bigint | number | string;
      price?: never;
      orderSequenceNumber: string | number | bigint;
    }
  | {
      /** @deprecated Prefer priceInTicks when cancelling an order from trader state. */
      price: number | bigint;
      priceInTicks?: never;
      orderSequenceNumber: string | number | bigint;
    };

export interface ClientCancelOrdersByIdInput extends ClientCancelAllInput {
  orders: ClientCancelOrdersByIdOrder[];
}

export interface ClientCancelUpToInput extends ClientCancelAllInput {
  side: Side;
  numOrdersToCancel?: bigint | number | null;
  tickLimit?: bigint | null;
}

export interface ClientUncrossCrankInput {
  symbol: Symbol;
  matchLimit?: bigint | number;
}

export interface ClientCancelStopLossInput {
  authority: Authority;
  funder?: Authority;
  symbol: Symbol;
  executionDirection: Direction;
  traderPdaIndex?: number;
  traderSubaccountIndex?: number;
}

export interface ClientAcceptEscrowRequestInput {
  senderAuthority: Authority;
  receiverAuthority: Authority;
  /** Signer; defaults to `receiverAuthority`. Pass the trader's position authority when delegated. */
  receiverWallet?: Authority;
  senderPdaIndex?: number;
  senderSubaccountIndex?: number;
  receiverPdaIndex?: number;
  receiverSubaccountIndex?: number;
}

export interface ClientCreateEscrowRequestInput {
  senderAuthority: Authority;
  receiverAuthority: Authority;
  actions: EscrowAction[];
  senderPdaIndex?: number;
  senderSubaccountIndex?: number;
  receiverPdaIndex?: number;
  receiverSubaccountIndex?: number;
  lastValidSlot?: bigint | null;
}

export interface ClientDelegateTraderInput {
  traderWallet: Authority;
  traderPdaIndex: number;
  traderSubaccountIndex: number;
  newPositionAuthority: Address;
}

export interface ClientOnboardTraderDelegatedInput {
  /** Delegated onboarder signer. */
  authority: Authority;
  /** Trader authority whose trader account will be onboarded. */
  traderAuthority: Authority;
  permissionAccount: Address;
  traderPdaIndex?: number;
  traderSubaccountIndex?: number;
}

export interface ClientCreateConditionalOrdersAccountInput {
  authority: Authority;
  positionAuthority?: Authority;
  payer?: Authority;
  capacity?: number;
  traderPdaIndex?: number;
  traderSubaccountIndex?: number;
}

export interface ClientDepositInput {
  authority: Authority;
  amount: bigint;
  feePayer?: Authority;
  permissionAddress?: Address;
  traderPdaIndex?: number;
  traderSubaccountIndex?: number;
}

export interface ClientWithdrawInput {
  authority: Authority;
  amount: bigint;
  feePayer?: Authority;
  traderPdaIndex?: number;
  traderSubaccountIndex?: number;
  /** Emit `WithdrawFundsWithFee` instead of `WithdrawFunds`. */
  withFee?: boolean;
}

export interface ClientTransferCollateralInput {
  authority: Authority;
  positionAuthority?: Authority;
  permissionAddress?: Address;
  traderPdaIndex: number;
  srcSubaccountIndex: number;
  dstSubaccountIndex: number;
  amount: bigint;
}

export interface ClientTransferCollateralChildToParentInput {
  authority: Authority;
  positionAuthority?: Authority;
  traderPdaIndex: number;
  childSubaccountIndex: number;
}

export interface ClientWithdrawToTargetLeverageInput {
  authority: Authority;
  positionAuthority?: Authority;
  permissionAddress?: Address;
  traderPdaIndex: number;
  childSubaccountIndex: number;
  targetLeverageBps: bigint;
}

export interface ClientPlaceStopLossInput {
  authority: Authority;
  positionAuthority?: Authority;
  payer?: Authority;
  symbol: Symbol;
  triggerPrice: bigint;
  executionPrice?: bigint;
  slippageBps?: number | null;
  tradeSide: Side;
  executionDirection: Direction;
  orderKind: StopLossOrderKind;
  traderPdaIndex?: number;
  traderSubaccountIndex?: number;
}

export interface ClientPlacePositionConditionalOrderInput {
  authority: Authority;
  positionAuthority?: Authority;
  payer?: Authority;
  symbol: Symbol;
  greaterTriggerOrder?: TriggerOrderParamsInput | null;
  lessTriggerOrder?: TriggerOrderParamsInput | null;
  sizeBaseLots?: BaseLots | null;
  sizePercent?: number | null;
  traderPdaIndex?: number;
  traderSubaccountIndex?: number;
}

export interface ClientPlaceAttachedConditionalOrderInput {
  authority: Authority;
  positionAuthority?: Authority;
  payer?: Authority;
  symbol: Symbol;
  orderId: FIFOOrderId;
  greaterTriggerOrder?: TriggerOrderParamsInput | null;
  lessTriggerOrder?: TriggerOrderParamsInput | null;
  traderPdaIndex?: number;
  traderSubaccountIndex?: number;
}

export interface ClientPlaceLimitOrderWithConditionalsInput {
  /** Trader account owner; the trader PDA always derives from this key. */
  authority: Authority;
  /**
   * Wallet that signs the instruction when the trader's position authority
   * signs on the owner's behalf; the effective signer is
   * `positionAuthority ?? authority`. When it differs from `authority`, the
   * Flight wrap takes the position-authority path automatically.
   */
  positionAuthority?: Authority;
  payer?: Authority;
  symbol: Symbol;
  orderPacket: ConditionalOrderPacket;
  slot?: bigint;
  greaterTriggerOrder?: TriggerOrderParamsInput | null;
  lessTriggerOrder?: TriggerOrderParamsInput | null;
  traderPdaIndex?: number;
  traderSubaccountIndex?: number;
}

export type ClientHawkeyeTraderInput =
  | {
      authority: Authority;
      traderAccount?: never;
      traderPdaIndex?: number;
      traderSubaccountIndex?: number;
    }
  | {
      authority?: never;
      traderAccount: TraderAddress;
      traderPdaIndex?: never;
      traderSubaccountIndex?: never;
    };

export type ClientHawkeyeTraderAssetInput = ClientHawkeyeTraderInput & {
  assetId?: number;
  symbol?: Symbol;
};

export interface ClientHawkeyeBboInput {
  symbol: Symbol;
}

interface BaseBuildRegisterTraderParams {
  authority: Authority;
  marginType: MarginType;
  traderPdaIndex?: number;
  traderSubaccountIndex?: number;
  traderPreferenceBits?: number;
  traderPreferences?: readonly TraderPreferenceKind[];
  disableCollateralSweep?: boolean;
}

type SponsoredBuildRegisterTraderParams = BaseBuildRegisterTraderParams & {
  userId?: string;
  userPubkey?: Authority;
  feePayer: Authority;
  sponsorshipToken: string;
};

interface NonSponsoredBuildRegisterTraderParams extends BaseBuildRegisterTraderParams {
  feePayer?: null;
}

export type BuildRegisterTraderParams =
  SponsoredBuildRegisterTraderParams | NonSponsoredBuildRegisterTraderParams;

export interface ClientSyncParentToChildInput {
  traderWallet: Authority;
  traderPdaIndex: number;
  traderSubaccountIndex: number;
}

export interface ResolvedCancelStopLossIxInput {
  exchange: {
    phoenixProgramAddress: PhoenixProgramAddress;
    logAuthorityAddress: LogAuthorityAddress;
    globalConfigurationAddress: GlobalConfigurationAddress;
  };
  trader: {
    authority: Authority;
    funder?: Authority;
    traderAccount: TraderAddress;
    stopLossAccount: Address;
  };
  executionDirection: Direction;
}

export interface ResolvedAcceptEscrowRequestIxInput {
  exchange: {
    phoenixProgramAddress: PhoenixProgramAddress;
    logAuthorityAddress: LogAuthorityAddress;
    globalConfigurationAddress: GlobalConfigurationAddress;
    perpAssetMap: PerpAssetMapAddress;
    globalTraderIndex: GlobalTraderIndexAddressArray;
    activeTraderBuffer: ActiveTraderBufferAddressArray;
  };
  sender: {
    authority: Authority;
    traderAccount: TraderAddress;
  };
  receiver: {
    wallet: Authority;
    traderAccount: TraderAddress;
    escrowAddress: Address;
  };
}

export interface ResolvedCreateEscrowRequestIxInput {
  exchange: {
    phoenixProgramAddress: PhoenixProgramAddress;
    logAuthorityAddress: LogAuthorityAddress;
    globalConfigurationAddress: GlobalConfigurationAddress;
    perpAssetMap: PerpAssetMapAddress;
    globalTraderIndex: GlobalTraderIndexAddressArray;
    activeTraderBuffer: ActiveTraderBufferAddressArray;
  };
  sender: {
    authority: Authority;
    traderAccount: TraderAddress;
    traderPdaIndex: number;
    traderSubaccountIndex: number;
  };
  receiver: {
    authority: Authority;
    traderAccount: TraderAddress;
    escrowAddress: Address;
    permissionAddress: Address;
    traderPdaIndex: number;
    traderSubaccountIndex: number;
  };
  actions: EscrowAction[];
  lastValidSlot?: bigint | null;
}

export interface ResolvedDelegateTraderIxInput {
  exchange: {
    phoenixProgramAddress: PhoenixProgramAddress;
    logAuthorityAddress?: LogAuthorityAddress;
    globalConfigurationAddress?: GlobalConfigurationAddress;
  };
  trader: {
    authority: Authority;
    traderAccount: TraderAddress;
  };
  newPositionAuthority: Address;
}

export interface ResolvedRegisterTraderIxInput {
  exchange: {
    phoenixProgramAddress: PhoenixProgramAddress;
    logAuthorityAddress: LogAuthorityAddress;
    globalConfigurationAddress: GlobalConfigurationAddress;
  };
  trader: {
    payer: Authority;
    authority: Authority;
    traderAccount: TraderAddress;
  };
  maxPositions: bigint;
  traderPreferenceBits?: number;
  traderPreferences?: readonly TraderPreferenceKind[];
  disableCollateralSweep?: boolean;
  traderPdaIndex: number;
  traderSubaccountIndex: number;
}

export interface ResolvedOnboardTraderDelegatedIxInput {
  exchange: {
    phoenixProgramAddress: PhoenixProgramAddress;
    logAuthorityAddress: LogAuthorityAddress;
    globalConfigurationAddress: GlobalConfigurationAddress;
    globalTraderIndex: GlobalTraderIndexAddressArray;
    activeTraderBuffer: ActiveTraderBufferAddressArray;
  };
  trader: {
    authority: Authority;
    permissionAccount: Address;
    traderAccount: TraderAddress;
  };
}

export interface ResolvedSyncParentToChildIxInput {
  exchange: {
    phoenixProgramAddress: PhoenixProgramAddress;
    logAuthorityAddress: LogAuthorityAddress;
    globalConfigurationAddress: GlobalConfigurationAddress;
    globalTraderIndex: GlobalTraderIndexAddressArray;
  };
  trader: {
    authority: Authority;
    parentTraderAccount: TraderAddress;
    childTraderAccount: TraderAddress;
  };
}

export interface ResolvedDepositFundsIxInput {
  exchange: {
    phoenixProgramAddress: PhoenixProgramAddress;
    logAuthorityAddress: LogAuthorityAddress;
    globalConfigurationAddress: GlobalConfigurationAddress;
    canonicalMint: MintAddress;
    globalVault: GlobalVaultAddress;
    globalTraderIndex: GlobalTraderIndexAddressArray;
    activeTraderBuffer: ActiveTraderBufferAddressArray;
  };
  trader: {
    authority: Authority;
    traderAccount: TraderAddress;
    traderTokenAccount: TokenAccountAddress;
    permissionAddress?: Address;
  };
  amount: bigint;
}

export interface ResolvedWithdrawFundsIxInput {
  exchange: {
    phoenixProgramAddress: PhoenixProgramAddress;
    logAuthorityAddress: LogAuthorityAddress;
    globalConfigurationAddress: GlobalConfigurationAddress;
    canonicalMint: MintAddress;
    perpAssetMap: PerpAssetMapAddress;
    globalVault: GlobalVaultAddress;
    withdrawQueue: WithdrawQueueAddress;
    globalTraderIndex: GlobalTraderIndexAddressArray;
    activeTraderBuffer: ActiveTraderBufferAddressArray;
  };
  trader: {
    authority: Authority;
    traderAccount: TraderAddress;
    destinationTokenAccount: TokenAccountAddress;
  };
  amount: bigint;
  /** Emit `WithdrawFundsWithFee` instead of `WithdrawFunds`. */
  withFee?: boolean;
}

export interface ResolvedTransferCollateralIxInput {
  exchange: {
    phoenixProgramAddress: PhoenixProgramAddress;
    logAuthorityAddress: LogAuthorityAddress;
    globalConfigurationAddress: GlobalConfigurationAddress;
    perpAssetMap: PerpAssetMapAddress;
    globalTraderIndex: GlobalTraderIndexAddressArray;
    activeTraderBuffer: ActiveTraderBufferAddressArray;
  };
  trader: {
    authority: Authority;
    positionAuthority?: Authority;
    permissionAddress?: Address;
    srcTraderAccount: TraderAddress;
    dstTraderAccount: TraderAddress;
  };
  amount: bigint;
}

export interface ResolvedWithdrawToTargetLeverageIxInput extends Omit<
  ResolvedTransferCollateralIxInput,
  "amount"
> {
  targetLeverageBps: bigint;
}

export interface ResolvedTransferCollateralChildToParentIxInput {
  exchange: {
    phoenixProgramAddress: PhoenixProgramAddress;
    logAuthorityAddress: LogAuthorityAddress;
    globalConfigurationAddress: GlobalConfigurationAddress;
    perpAssetMap: PerpAssetMapAddress;
    globalTraderIndex: GlobalTraderIndexAddressArray;
    activeTraderBuffer: ActiveTraderBufferAddressArray;
  };
  trader: {
    authority: Authority;
    positionAuthority?: Authority;
    childTraderAccount: TraderAddress;
    parentTraderAccount: TraderAddress;
  };
}

export interface ResolvedEmberDepositIxInput {
  exchange: {
    usdcMint: MintAddress;
    canonicalMint: MintAddress;
    emberState: EmberStateAddress;
    emberVault: EmberVaultAddress;
  };
  trader: {
    authority: Authority;
    usdcTokenAccount: TokenAccountAddress;
    phoenixTokenAccount: TokenAccountAddress;
  };
  amount: bigint;
}

export interface ResolvedEmberWithdrawIxInput {
  exchange: {
    usdcMint: MintAddress;
    canonicalMint: MintAddress;
    emberState: EmberStateAddress;
    emberVault: EmberVaultAddress;
  };
  trader: {
    authority: Authority;
    usdcTokenAccount: TokenAccountAddress;
    phoenixTokenAccount: TokenAccountAddress;
  };
  amount: bigint | null;
}

export interface BuildDepositIxsResolvedInput {
  feePayer?: Authority;
  exchange: {
    phoenixProgramAddress: PhoenixProgramAddress;
    logAuthorityAddress: LogAuthorityAddress;
    globalConfigurationAddress: GlobalConfigurationAddress;
    canonicalMint: MintAddress;
    usdcMint: MintAddress;
    globalVault: GlobalVaultAddress;
    globalTraderIndex: GlobalTraderIndexAddressArray;
    activeTraderBuffer: ActiveTraderBufferAddressArray;
    emberState: EmberStateAddress;
    emberVault: EmberVaultAddress;
  };
  trader: {
    authority: Authority;
    traderAccount: TraderAddress;
    usdcTokenAccount: TokenAccountAddress;
    phoenixTokenAccount: TokenAccountAddress;
  };
  amount: bigint;
}

export interface BuildWithdrawIxsResolvedInput {
  feePayer?: Authority;
  exchange: {
    phoenixProgramAddress: PhoenixProgramAddress;
    logAuthorityAddress: LogAuthorityAddress;
    globalConfigurationAddress: GlobalConfigurationAddress;
    canonicalMint: MintAddress;
    usdcMint: MintAddress;
    perpAssetMap: PerpAssetMapAddress;
    globalVault: GlobalVaultAddress;
    withdrawQueue: WithdrawQueueAddress;
    globalTraderIndex: GlobalTraderIndexAddressArray;
    activeTraderBuffer: ActiveTraderBufferAddressArray;
    emberState: EmberStateAddress;
    emberVault: EmberVaultAddress;
  };
  trader: {
    authority: Authority;
    traderAccount: TraderAddress;
    usdcTokenAccount: TokenAccountAddress;
    phoenixTokenAccount: TokenAccountAddress;
  };
  amount: bigint;
  /** Emit `WithdrawFundsWithFee` instead of `WithdrawFunds`. */
  withFee?: boolean;
}

export interface DepositIxsResult {
  instructions: InstructionsWithAccountsAndData[];
  named: {
    createPhoenixAta: InstructionsWithAccountsAndData;
    emberDeposit: EmberDepositIx;
    depositFunds: DepositFundsIx;
  };
}

export interface WithdrawIxsResult {
  instructions: InstructionsWithAccountsAndData[];
  named: {
    createPhoenixAta: InstructionsWithAccountsAndData;
    approveToken: InstructionsWithAccountsAndData;
    createUsdcAta: InstructionsWithAccountsAndData;
    withdrawFunds: WithdrawFundsIx;
    emberWithdraw: EmberWithdrawIx;
  };
}

/**
 * `buildCloseAndSweepIsolatedSubaccountFlow` input for `PhoenixIxClient`,
 * which has no market-data client to derive a close price from.
 */
export type ClientCloseAndSweepIsolatedSubaccountInput = Omit<
  CloseAndSweepIsolatedSubaccountFlowParams,
  "close"
> & {
  close?: NonNullable<CloseAndSweepIsolatedSubaccountFlowParams["close"]> & {
    priceInTicksLimit: Ticks;
  };
};

/**
 * `buildPlaceMarketOrderFlow` input for `PhoenixIxClient`, which has no
 * market-data client to derive a slippage limit from.
 */
export type ClientPlaceMarketOrderFlowInput = PlaceMarketOrderFlowParams & {
  priceInTicksLimit: Ticks;
};

/**
 * Composite order flows on `PhoenixIxClient`: isolated register/sync/fund,
 * the placement, then the sweep back to subaccount 0. With `flight`
 * configured on the client, only the placement instruction is wrapped in a
 * Flight proxy; every other instruction stays native Phoenix. An isolated
 * flow without `subaccountIndex`, or with `registerIfMissing`, reads
 * accounts and needs `rpc` on the client.
 */
export interface PhoenixIxOrderFlows {
  /** See `buildPlaceLimitOrderFlow`. */
  buildPlaceLimitOrderFlow(
    params: PlaceLimitOrderFlowParams
  ): Promise<PlaceLimitOrderFlowResult>;
  /** See `buildPlaceLimitOrderWithConditionalsFlow`. */
  buildPlaceLimitOrderWithConditionalsFlow(
    params: PlaceLimitOrderWithConditionalsFlowParams
  ): Promise<PlaceLimitOrderWithConditionalsFlowResult>;
  /** See `buildPlaceMarketOrderFlow`. */
  buildPlaceMarketOrderFlow(
    params: ClientPlaceMarketOrderFlowInput
  ): Promise<PlaceMarketOrderFlowResult>;
  /**
   * See `buildPlaceMultiLimitOrderFlow`. An isolated ladder without
   * `subaccountIndex` allocates a child, which needs `rpc` on the client.
   */
  buildPlaceMultiLimitOrderFlow(
    params: PlaceMultiLimitOrderFlowParams
  ): Promise<PlaceMultiLimitOrderFlowResult>;
}

/**
 * Multi-instruction spot collateral flows on `PhoenixIxClient`. Each returns
 * the flow's ordered `instructions` for one transaction plus `named` handles.
 * Exchange accounts come from the client's exchange metadata.
 */
export interface PhoenixIxSpotCollateralFlows {
  /** See `buildNativeSolDepositFlow`. */
  buildNativeSolDeposit(
    params: NativeSolDepositFlowParams
  ): Promise<NativeSolDepositFlowResult>;
  /** See `buildSpotDepositFlow`. */
  buildSpotDeposit(
    params: SpotDepositFlowParams
  ): Promise<SpotDepositFlowResult>;
  /** See `buildSpotDepositSinkFlow`. */
  buildSpotDepositSink(
    params: SpotDepositSinkFlowParams
  ): Promise<SpotDepositSinkFlowResult>;
  /** See `buildWithdrawSpotCollateralFlow`. */
  buildWithdrawSpotCollateral(
    params: WithdrawSpotCollateralFlowParams
  ): Promise<WithdrawSpotCollateralFlowResult>;
  /** See `buildSweepExcessCollateralFlow`. */
  buildSweepExcessCollateral(
    params: SweepExcessCollateralFlowParams
  ): Promise<SweepExcessCollateralFlowResult>;
  /** See `buildTransferSpotCollateralFlow`. */
  buildTransferSpotCollateral(
    params: TransferSpotCollateralFlowParams
  ): Promise<TransferSpotCollateralFlowResult>;
  /** See `buildCloseAndSweepIsolatedSubaccountFlow`. */
  buildCloseAndSweepIsolatedSubaccount(
    params: ClientCloseAndSweepIsolatedSubaccountInput
  ): Promise<CloseAndSweepIsolatedSubaccountFlowResult>;
}

export type PhoenixIxOperations = Omit<
  PhoenixIxClient,
  keyof PhoenixIxSpotCollateralFlows | keyof PhoenixIxOrderFlows
>;

export interface PhoenixIxClient
  extends PhoenixIxSpotCollateralFlows, PhoenixIxOrderFlows {
  orderPackets: PhoenixOrderPacketBuilders;
  buildCancelAll(params: ClientCancelAllInput): Promise<CancelAllIx>;
  buildCancelOrdersById(
    params: ClientCancelOrdersByIdInput
  ): Promise<CancelOrdersByIdIx>;
  buildCancelUpTo(params: ClientCancelUpToInput): Promise<CancelUpToIx>;
  buildUncrossCrank(params: ClientUncrossCrankInput): Promise<UncrossCrankIx>;
  /** @deprecated Legacy stop-loss account. Use the top-level `buildCancelConditionalOrder`. */
  buildCancelStopLoss(
    params: ClientCancelStopLossInput
  ): Promise<CancelStopLossIx>;
  buildCreateConditionalOrdersAccount(
    params: ClientCreateConditionalOrdersAccountInput
  ): Promise<CreateConditionalOrdersAccountIx>;
  buildAcceptEscrowRequest(
    params: ClientAcceptEscrowRequestInput
  ): Promise<AcceptEscrowRequestIx>;
  buildCreateEscrowRequest(
    params: ClientCreateEscrowRequestInput
  ): Promise<CreateEscrowRequestIx>;
  buildDelegateTrader(
    params: ClientDelegateTraderInput
  ): Promise<DelegateTraderIx>;
  buildOnboardTraderDelegated(
    params: ClientOnboardTraderDelegatedInput
  ): Promise<OnboardTraderDelegatedIx>;
  buildPlaceLimitOrder(
    params: ClientPlaceOrderInput<LimitOrderPacket>
  ): Promise<PlaceLimitOrderIx>;
  buildPlaceMarketOrder(
    params: ClientPlaceOrderInput<ImmediateOrCancelOrderPacket>
  ): Promise<PlaceMarketOrderIx>;
  buildPlaceMarketOrderDelegated(
    params: ClientPlaceMarketOrderDelegatedInput
  ): Promise<PlaceMarketOrderDelegatedIx>;
  buildPlacePositionConditionalOrder(
    params: ClientPlacePositionConditionalOrderInput
  ): Promise<PlacePositionConditionalOrderIx>;
  buildPlaceAttachedConditionalOrder(
    params: ClientPlaceAttachedConditionalOrderInput
  ): Promise<PlaceAttachedConditionalOrderIx>;
  buildPlaceLimitOrderWithConditionals(
    params: ClientPlaceLimitOrderWithConditionalsInput
  ): Promise<PlaceLimitOrderWithConditionalsIx>;
  buildPlacePostOnlyOrder(
    params: ClientPlaceOrderInput<PostOnlyOrderPacket>
  ): Promise<PlacePostOnlyOrderIx>;
  placeLimitOrder(
    params: ClientPlaceOrderInput<LimitOrderPacket>
  ): Promise<PlaceLimitOrderIx>;
  placeMarketOrder(
    params: ClientPlaceOrderInput<ImmediateOrCancelOrderPacket>
  ): Promise<PlaceMarketOrderIx>;
  placeMarketOrderDelegated(
    params: ClientPlaceMarketOrderDelegatedInput
  ): Promise<PlaceMarketOrderDelegatedIx>;
  placePositionConditionalOrder(
    params: ClientPlacePositionConditionalOrderInput
  ): Promise<PlacePositionConditionalOrderIx>;
  placePostOnlyOrder(
    params: ClientPlaceOrderInput<PostOnlyOrderPacket>
  ): Promise<PlacePostOnlyOrderIx>;
  buildDepositFunds(params: ClientDepositInput): Promise<DepositFundsIx>;
  buildWithdrawFunds(params: ClientWithdrawInput): Promise<WithdrawFundsIx>;
  buildTransferCollateral(
    params: ClientTransferCollateralInput
  ): Promise<TransferCollateralIx>;
  buildTransferCollateralChildToParent(
    params: ClientTransferCollateralChildToParentInput
  ): Promise<TransferCollateralChildToParentIx>;
  buildWithdrawToTargetLeverage(
    params: ClientWithdrawToTargetLeverageInput
  ): Promise<WithdrawToTargetLeverageIx>;
  buildEmberDeposit(params: ClientDepositInput): Promise<EmberDepositIx>;
  buildEmberWithdraw(params: ClientWithdrawInput): Promise<EmberWithdrawIx>;
  /** @deprecated Legacy stop-loss account. Use {@link buildPlacePositionConditionalOrder}. */
  buildPlaceStopLoss(
    params: ClientPlaceStopLossInput
  ): Promise<PlaceStopLossIx>;
  buildRegisterTrader(
    params: BuildRegisterTraderParams
  ): Promise<RegisterTraderIx>;
  buildSyncParentToChild(
    params: ClientSyncParentToChildInput
  ): Promise<SyncParentToChildIx>;
  buildDepositIxs(params: ClientDepositInput): Promise<DepositIxsResult>;
  buildWithdrawIxs(params: ClientWithdrawInput): Promise<WithdrawIxsResult>;
  buildHawkeyeViewMargin(params: ClientHawkeyeTraderInput): Promise<HawkeyeIx>;
  buildHawkeyeViewMarginForAsset(
    params: ClientHawkeyeTraderAssetInput
  ): Promise<HawkeyeIx>;
  buildHawkeyeViewLiquidationPrice(
    params: ClientHawkeyeTraderAssetInput
  ): Promise<HawkeyeIx>;
  buildHawkeyeViewBbo(params: ClientHawkeyeBboInput): Promise<HawkeyeIx>;
  buildHawkeyeViewFunding(
    params: ClientHawkeyeTraderAssetInput
  ): Promise<HawkeyeIx>;
}
