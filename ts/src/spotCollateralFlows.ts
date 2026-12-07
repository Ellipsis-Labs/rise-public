import type { PhoenixInstructionClient } from "@/core/clientTypes";
import { clientPhoenixInstructionAddresses } from "@/core/constants";
import {
  buildCreateAssociatedTokenAccountIdempotentSync,
  fetchRequiredAccounts,
  type RequiredAccounts,
} from "@/core/helpers";
import {
  buildSyncNativeIx,
  buildTransferNativeSolFromChildToParentIx,
  buildTransferNativeSolIx,
  buildWithdrawNativeSolIx,
} from "@/core/ixBuilders/NativeSol";
import { buildReallocTraderIx } from "@/core/ixBuilders/ReallocTrader";
import {
  buildSyncSpotIx,
  buildTransferSpotFromChildToParentIx,
  buildTransferSpotIx,
  buildWithdrawSpotIx,
  buildWithdrawSpotWithFeeIx,
} from "@/core/ixBuilders/Spot";
import {
  getAssociatedTokenAccountAddress,
  getPhoenixTraderSubaccountAddress,
  getPhoenixTraderTokenAccountAddress,
  getPhoenixTraderWalletAddress,
} from "@/pdas";
import type {
  Authority,
  InstructionsWithAccountsAndData,
  MintAddress,
  TokenAccountAddress,
  TraderAddress,
} from "@/primitives";
import type { Address } from "@solana/kit";

/**
 * A spot collateral asset: native SOL, or an SPL token identified by its mint.
 * Quote collateral (USDC) has its own flows.
 */
export type SpotCollateralFlowAsset = "SOL" | { mint: MintAddress };

/**
 * What a spot collateral withdrawal takes out, in the asset's native units
 * (lamports for SOL).
 *
 * - `allExcess`: every uncounted unit, leaving accounted collateral in place.
 *   Margin-free.
 * - `withExcess`: `amount`, spending uncounted excess first and then accounted
 *   collateral.
 * - `withoutExcess`: `amount` of accounted collateral, leaving excess in place.
 */
export type SpotCollateralWithdrawAction =
  | { kind: "allExcess" }
  | { kind: "withExcess"; amount: bigint }
  | { kind: "withoutExcess"; amount: bigint };

const isNativeSol = (asset: SpotCollateralFlowAsset): asset is "SOL" =>
  asset === "SOL";

const assetLabel = (asset: SpotCollateralFlowAsset): string =>
  isNativeSol(asset) ? "SOL" : asset.mint;

const traderSubaccount = (
  client: PhoenixInstructionClient,
  authority: Authority,
  traderPdaIndex: number,
  subaccountIndex: number
): Promise<TraderAddress> =>
  getPhoenixTraderSubaccountAddress({
    authority,
    traderPdaIndex,
    subaccountIndex,
    phoenixProgramAddress: client.addresses.phoenixProgramAddress,
  });

const syncIx = (
  client: PhoenixInstructionClient,
  required: RequiredAccounts,
  asset: SpotCollateralFlowAsset,
  traderAccount: TraderAddress
):
  Promise<InstructionsWithAccountsAndData> | InstructionsWithAccountsAndData =>
  isNativeSol(asset)
    ? buildSyncNativeIx({
        ...clientPhoenixInstructionAddresses(client),
        traderAccount,
        globalTraderIndex: required.globalTraderIndexAddresses,
        activeTraderBuffer: required.arenaAddresses,
      })
    : buildSyncSpotIx({
        ...clientPhoenixInstructionAddresses(client),
        traderAccount,
        mint: asset.mint,
        perpAssetMap: required.perpAssetMapKey,
        globalTraderIndex: required.globalTraderIndexAddresses,
        activeTraderBuffer: required.arenaAddresses,
      });

// ---------------------------------------------------------------------------
// Withdraw
// ---------------------------------------------------------------------------

export interface WithdrawSpotCollateralFlowParams {
  /** The trader's wallet authority. Spot withdrawals cannot be signed by a
   * position authority. */
  authority: Authority;
  asset: SpotCollateralFlowAsset;
  action: SpotCollateralWithdrawAction;
  traderPdaIndex?: number;
  /** Defaults to the cross-margin subaccount (`0`). */
  subaccountIndex?: number;
  /**
   * Where the withdrawal goes. For SOL, a system account (default
   * `authority`). For an SPL asset, a token account of the asset's mint
   * (default `authority`'s associated token account).
   */
  destination?: Address;
  /**
   * SPL only: owner of a custom `destination` token account. Required with
   * `destination` when `createDestinationAta` is `true`.
   */
  destinationOwner?: Address;
  /**
   * SPL only: idempotently create the destination ATA first. Defaults to
   * `true` when `destination` is omitted, `false` otherwise.
   */
  createDestinationAta?: boolean;
  /** SPL only: charge the configured withdrawal fee from quote collateral
   * (`WithdrawSpotWithFee`). */
  withFee?: boolean;
  /** Pays rent for a created destination ATA. Defaults to `authority`. */
  payer?: Authority;
}

export interface WithdrawSpotCollateralFlowInstructions {
  createDestinationAta?: InstructionsWithAccountsAndData;
  withdraw: InstructionsWithAccountsAndData;
}

export interface WithdrawSpotCollateralFlowResult {
  instructions: InstructionsWithAccountsAndData[];
  named: WithdrawSpotCollateralFlowInstructions;
  traderAccount: TraderAddress;
  destination: Address;
}

const withdrawIxs = async (
  params: WithdrawSpotCollateralFlowParams,
  client: PhoenixInstructionClient,
  required: RequiredAccounts,
  traderAccount: TraderAddress
): Promise<WithdrawSpotCollateralFlowResult> => {
  const { authority, asset, action } = params;
  if (action.kind !== "allExcess" && action.amount <= 0n) {
    throw new Error("Withdraw amount must be greater than 0");
  }

  if (isNativeSol(asset)) {
    if (params.withFee) {
      throw new Error("withFee applies to SPL spot withdrawals only");
    }
    const destination = params.destination ?? authority;
    const withdraw = buildWithdrawNativeSolIx({
      ...clientPhoenixInstructionAddresses(client),
      trader: authority,
      traderAccount,
      perpAssetMap: required.perpAssetMapKey,
      destination,
      withdrawQueue: required.withdrawQueueKey,
      globalTraderIndex: required.globalTraderIndexAddresses,
      activeTraderBuffer: required.arenaAddresses,
      action:
        action.kind === "allExcess"
          ? action
          : { kind: action.kind, lamports: action.amount },
    });
    return {
      instructions: [withdraw],
      named: { withdraw },
      traderAccount,
      destination,
    };
  }

  const destination =
    (params.destination as TokenAccountAddress | undefined) ??
    (await getPhoenixTraderTokenAccountAddress(authority, asset.mint));
  const destinationOwner =
    params.destination === undefined
      ? authority
      : (params.destinationOwner as Authority | undefined);
  let createDestinationAta: InstructionsWithAccountsAndData | undefined;
  if (params.createDestinationAta ?? params.destination === undefined) {
    if (destinationOwner === undefined) {
      throw new Error(
        "createDestinationAta with a custom destination requires destinationOwner"
      );
    }
    // The default destination is the authority's ATA by construction; only a
    // custom one needs checking against its owner.
    if (
      params.destination !== undefined &&
      (await getAssociatedTokenAccountAddress(destinationOwner, asset.mint)) !==
        destination
    ) {
      throw new Error(
        `destination ${destination} is not the associated token account of ${destinationOwner} for ${asset.mint}`
      );
    }
    createDestinationAta = buildCreateAssociatedTokenAccountIdempotentSync({
      payer: params.payer ?? authority,
      ataAddress: destination,
      owner: destinationOwner,
      mint: asset.mint,
    });
  }
  const build = params.withFee
    ? buildWithdrawSpotWithFeeIx
    : buildWithdrawSpotIx;
  const withdraw = await build({
    ...clientPhoenixInstructionAddresses(client),
    trader: authority,
    traderAccount,
    mint: asset.mint,
    perpAssetMap: required.perpAssetMapKey,
    destination,
    withdrawQueue: required.withdrawQueueKey,
    globalTraderIndex: required.globalTraderIndexAddresses,
    activeTraderBuffer: required.arenaAddresses,
    action,
  });
  return {
    instructions: [
      ...(createDestinationAta ? [createDestinationAta] : []),
      withdraw,
    ],
    named: { createDestinationAta, withdraw },
    traderAccount,
    destination,
  };
};

/**
 * Withdraw native SOL or SPL spot collateral from a cross or isolated
 * subaccount.
 *
 * Spot withdrawals are never queued: when the exchange-wide withdrawal
 * throttle cannot absorb the withdrawal's value, the instruction fails.
 * Excess-only (`allExcess`) withdrawals bypass the throttle and margin check.
 */
export const buildWithdrawSpotCollateralFlow = async (
  params: WithdrawSpotCollateralFlowParams,
  client: PhoenixInstructionClient
): Promise<WithdrawSpotCollateralFlowResult> => {
  const [required, traderAccount] = await Promise.all([
    fetchRequiredAccounts(client),
    traderSubaccount(
      client,
      params.authority,
      params.traderPdaIndex ?? 0,
      params.subaccountIndex ?? 0
    ),
  ]);
  return withdrawIxs(params, client, required, traderAccount);
};

// ---------------------------------------------------------------------------
// Sweep excess
// ---------------------------------------------------------------------------

export type SweepExcessCollateralFlowParams = Omit<
  WithdrawSpotCollateralFlowParams,
  "action" | "withFee"
>;

export interface SweepExcessCollateralFlowInstructions {
  /** Reserves the map entry the sync may add. */
  reallocTrader: InstructionsWithAccountsAndData;
  sync: InstructionsWithAccountsAndData;
  createDestinationAta?: InstructionsWithAccountsAndData;
  withdrawExcess: InstructionsWithAccountsAndData;
}

export interface SweepExcessCollateralFlowResult {
  instructions: InstructionsWithAccountsAndData[];
  named: SweepExcessCollateralFlowInstructions;
  traderAccount: TraderAddress;
  destination: Address;
}

/**
 * Settle uncounted spot collateral in a cross or isolated subaccount:
 * `ReallocTrader` reserves room for a new balance entry, then
 * `SyncNative`/`SyncSpot` credits whatever the per-trader and global
 * caps allow, then an `allExcess` withdrawal returns what is still uncounted
 * to `destination`. Neither step is margin checked.
 */
export const buildSweepExcessCollateralFlow = async (
  params: SweepExcessCollateralFlowParams,
  client: PhoenixInstructionClient
): Promise<SweepExcessCollateralFlowResult> => {
  const [required, traderAccount] = await Promise.all([
    fetchRequiredAccounts(client),
    traderSubaccount(
      client,
      params.authority,
      params.traderPdaIndex ?? 0,
      params.subaccountIndex ?? 0
    ),
  ]);
  const reallocTrader = buildReallocTraderIx({
    ...clientPhoenixInstructionAddresses(client),
    payer: params.payer ?? params.authority,
    trader: params.authority,
    traderAccount,
  });
  const sync = await syncIx(client, required, params.asset, traderAccount);
  const withdrawal = await withdrawIxs(
    { ...params, action: { kind: "allExcess" } },
    client,
    required,
    traderAccount
  );
  return {
    instructions: [reallocTrader, sync, ...withdrawal.instructions],
    named: {
      reallocTrader,
      sync,
      createDestinationAta: withdrawal.named.createDestinationAta,
      withdrawExcess: withdrawal.named.withdraw,
    },
    traderAccount,
    destination: withdrawal.destination,
  };
};

// ---------------------------------------------------------------------------
// Deposit sink
// ---------------------------------------------------------------------------

export interface SpotDepositSinkFlowParams {
  /** The trader's wallet authority. */
  authority: Authority;
  asset: SpotCollateralFlowAsset;
  traderPdaIndex?: number;
  /** Defaults to the cross-margin subaccount (`0`). */
  subaccountIndex?: number;
  /** Pays rent for `ReallocTrader` and the custody ATA. Defaults to
   * `authority`. */
  payer?: Authority;
  /**
   * Leave out `ReallocTrader`, for a trader whose map capacity an earlier
   * transaction already reserved, as sponsored transactions require.
   */
  traderCapacityPrepared?: boolean;
}

export interface SpotDepositSinkFlowInstructions {
  /** Absent when `traderCapacityPrepared` is `true`. */
  reallocTrader?: InstructionsWithAccountsAndData;
  /** SPL only: idempotent create of the custody ATA. */
  createCustodyAta?: InstructionsWithAccountsAndData;
  /** `SyncNative` for SOL, `SyncSpot` for an SPL asset. */
  sync: InstructionsWithAccountsAndData;
}

export interface SpotDepositSinkFlowResult {
  /**
   * Where the deposit must land: the trader account for SOL (lamports), or
   * the custody ATA of the trader's wallet PDA for an SPL asset (tokens).
   */
  destination: Address;
  /** The trader (sub)account the deposit is credited to. */
  traderAccount: TraderAddress;
  /** Run before the instructions that deliver the deposit. */
  beforeInstructions: InstructionsWithAccountsAndData[];
  /** Run after them, in the same transaction, to credit the deposit. */
  afterInstructions: InstructionsWithAccountsAndData[];
  named: SpotDepositSinkFlowInstructions;
}

/**
 * The instructions around a spot collateral deposit whose amount is not known
 * when the transaction is built, such as the output of a swap or bridge.
 * Place the instructions that send the asset to `destination` between
 * `beforeInstructions` and `afterInstructions`; the sync then credits
 * whatever arrived.
 *
 * As with `buildNativeSolDepositFlow` and `buildSpotDepositFlow`, the sync
 * clamps against the per-trader and exchange-wide caps and leaves the rest
 * uncounted, and registering the trader stays with the caller.
 */
export const buildSpotDepositSinkFlow = async (
  params: SpotDepositSinkFlowParams,
  client: PhoenixInstructionClient
): Promise<SpotDepositSinkFlowResult> => {
  const { authority, asset } = params;
  const payer = params.payer ?? authority;
  const [required, traderAccount] = await Promise.all([
    fetchRequiredAccounts(client),
    traderSubaccount(
      client,
      authority,
      params.traderPdaIndex ?? 0,
      params.subaccountIndex ?? 0
    ),
  ]);
  const reallocTrader = params.traderCapacityPrepared
    ? undefined
    : buildReallocTraderIx({
        ...clientPhoenixInstructionAddresses(client),
        payer,
        trader: authority,
        traderAccount,
      });
  let destination: Address = traderAccount;
  let createCustodyAta: InstructionsWithAccountsAndData | undefined;
  if (!isNativeSol(asset)) {
    const wallet = await getPhoenixTraderWalletAddress(
      traderAccount,
      client.addresses.phoenixProgramAddress
    );
    destination = await getAssociatedTokenAccountAddress(wallet, asset.mint);
    createCustodyAta = buildCreateAssociatedTokenAccountIdempotentSync({
      payer,
      ataAddress: destination,
      owner: wallet,
      mint: asset.mint,
    });
  }
  const sync = await syncIx(client, required, asset, traderAccount);
  return {
    destination,
    traderAccount,
    beforeInstructions: [
      ...(reallocTrader ? [reallocTrader] : []),
      ...(createCustodyAta ? [createCustodyAta] : []),
    ],
    afterInstructions: [sync],
    named: { reallocTrader, createCustodyAta, sync },
  };
};

// ---------------------------------------------------------------------------
// Transfer between subaccounts
// ---------------------------------------------------------------------------

export interface TransferSpotCollateralFlowParams {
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
  asset: SpotCollateralFlowAsset;
  traderPdaIndex?: number;
  srcSubaccountIndex: number;
  dstSubaccountIndex: number;
  /**
   * Native units to move. Omit only for an isolated → cross (`0`) transfer to
   * sweep the child's entire balance of the asset with
   * `Transfer*FromChildToParent`, which is a silent no-op unless the child is
   * flat (no position, orders, or splines, and non-negative quote).
   */
  amount?: bigint;
  /** Pays rent for account growth and the destination custody ATA. Defaults
   * to the transfer signer. */
  payer?: Authority;
  /**
   * Isolated → cross sweeps only (`amount` omitted): subaccount 0 already has
   * room for the asset's balance entry, so `ReallocTrader` is left out.
   * `ReallocTrader` needs an active exchange, while the sweep itself also runs
   * during maintenance. Defaults to `false`.
   */
  parentCapacityPrepared?: boolean;
}

export interface TransferSpotCollateralFlowInstructions {
  /** Reserves a map entry on the destination. Absent only when
   * `parentCapacityPrepared` is set. */
  reallocTrader?: InstructionsWithAccountsAndData;
  /** SPL only: idempotent create of the destination custody ATA. */
  createDestinationCustodyAta?: InstructionsWithAccountsAndData;
  transfer: InstructionsWithAccountsAndData;
}

export interface TransferSpotCollateralFlowResult {
  instructions: InstructionsWithAccountsAndData[];
  named: TransferSpotCollateralFlowInstructions;
  srcTraderAccount: TraderAddress;
  dstTraderAccount: TraderAddress;
}

/** Values a multi-leg caller resolves once and shares across legs. */
interface TransferContext {
  required: RequiredAccounts;
  srcTraderAccount: TraderAddress;
  dstTraderAccount: TraderAddress;
  /** The destination's trader wallet; derived when an SPL leg needs it. */
  dstWallet?: Address;
  /** The destination custody ATA is known to exist, for example because an
   * earlier leg in the same flow spent from it; skip its idempotent create. */
  dstCustodyAtaPrepared?: boolean;
}

const transferContext = async (
  params: Pick<
    TransferSpotCollateralFlowParams,
    "authority" | "traderPdaIndex" | "srcSubaccountIndex" | "dstSubaccountIndex"
  >,
  client: PhoenixInstructionClient,
  required: RequiredAccounts,
  needsDstWallet: boolean
): Promise<TransferContext> => {
  const traderPdaIndex = params.traderPdaIndex ?? 0;
  const [srcTraderAccount, dstTraderAccount] = await Promise.all([
    traderSubaccount(
      client,
      params.authority,
      traderPdaIndex,
      params.srcSubaccountIndex
    ),
    traderSubaccount(
      client,
      params.authority,
      traderPdaIndex,
      params.dstSubaccountIndex
    ),
  ]);
  return {
    required,
    srcTraderAccount,
    dstTraderAccount,
    dstWallet: needsDstWallet
      ? await getPhoenixTraderWalletAddress(
          dstTraderAccount,
          client.addresses.phoenixProgramAddress
        )
      : undefined,
  };
};

const transferIxs = async (
  params: TransferSpotCollateralFlowParams,
  client: PhoenixInstructionClient,
  context: TransferContext
): Promise<TransferSpotCollateralFlowResult> => {
  const {
    authority,
    positionAuthority,
    permissionAddress,
    asset,
    srcSubaccountIndex,
    dstSubaccountIndex,
    amount,
    parentCapacityPrepared = false,
  } = params;
  const { required, srcTraderAccount, dstTraderAccount } = context;
  if (srcSubaccountIndex === dstSubaccountIndex) {
    throw new Error("Source and destination subaccounts must differ");
  }
  const sweepChild = amount === undefined;
  if (sweepChild && (srcSubaccountIndex === 0 || dstSubaccountIndex !== 0)) {
    throw new Error(
      "amount is required unless sweeping an isolated subaccount into subaccount 0"
    );
  }
  if (amount !== undefined && amount <= 0n) {
    throw new Error("Transfer amount must be greater than 0");
  }
  if (parentCapacityPrepared && !sweepChild) {
    throw new Error(
      "parentCapacityPrepared applies to isolated → cross sweeps (amount omitted) only"
    );
  }

  const signer = positionAuthority ?? authority;
  const payer = params.payer ?? signer;
  const shared = {
    ...clientPhoenixInstructionAddresses(client),
    trader: signer,
    perpAssetMap: required.perpAssetMapKey,
    globalTraderIndex: required.globalTraderIndexAddresses,
    activeTraderBuffer: required.arenaAddresses,
  };

  // A credit can add a map entry to the destination, including a child →
  // parent sweep when the parent never held the asset or evicted its
  // zero-balance entry; reserve the slot first. A no-op when the account
  // already has room.
  const reallocTrader = parentCapacityPrepared
    ? undefined
    : buildReallocTraderIx({
        ...clientPhoenixInstructionAddresses(client),
        payer,
        trader: authority,
        traderAccount: dstTraderAccount,
      });

  let createDestinationCustodyAta: InstructionsWithAccountsAndData | undefined;
  if (!isNativeSol(asset) && !context.dstCustodyAtaPrepared) {
    const wallet =
      context.dstWallet ??
      (await getPhoenixTraderWalletAddress(
        dstTraderAccount,
        client.addresses.phoenixProgramAddress
      ));
    const custody = await getAssociatedTokenAccountAddress(wallet, asset.mint);
    createDestinationCustodyAta =
      buildCreateAssociatedTokenAccountIdempotentSync({
        payer,
        ataAddress: custody,
        owner: wallet,
        mint: asset.mint,
      });
  }

  let transfer: InstructionsWithAccountsAndData;
  if (amount === undefined) {
    transfer = isNativeSol(asset)
      ? buildTransferNativeSolFromChildToParentIx({
          ...shared,
          childTraderAccount: srcTraderAccount,
          parentTraderAccount: dstTraderAccount,
        })
      : await buildTransferSpotFromChildToParentIx({
          ...shared,
          mint: asset.mint,
          childTraderAccount: srcTraderAccount,
          parentTraderAccount: dstTraderAccount,
        });
  } else {
    transfer = isNativeSol(asset)
      ? buildTransferNativeSolIx({
          ...shared,
          srcTraderAccount,
          dstTraderAccount,
          permissionAccount: permissionAddress,
          lamports: amount,
        })
      : await buildTransferSpotIx({
          ...shared,
          mint: asset.mint,
          srcTraderAccount,
          dstTraderAccount,
          permissionAccount: permissionAddress,
          amount,
        });
  }

  return {
    instructions: [
      ...(reallocTrader ? [reallocTrader] : []),
      ...(createDestinationCustodyAta ? [createDestinationCustodyAta] : []),
      transfer,
    ],
    named: { reallocTrader, createDestinationCustodyAta, transfer },
    srcTraderAccount,
    dstTraderAccount,
  };
};

/**
 * Move native SOL or SPL spot collateral between two subaccounts of one
 * trader PDA: cross → isolated to fund an isolated position, isolated →
 * cross to return it, or between any two subaccounts with an explicit
 * `amount`.
 *
 * Amount transfers are margin checked on the source, and the destination is
 * rejected (not clamped) if the credit exceeds its per-trader cap.
 */
export const buildTransferSpotCollateralFlow = async (
  params: TransferSpotCollateralFlowParams,
  client: PhoenixInstructionClient
): Promise<TransferSpotCollateralFlowResult> =>
  transferIxs(
    params,
    client,
    await transferContext(
      params,
      client,
      await fetchRequiredAccounts(client),
      false
    )
  );

/** One spot collateral leg moved into an isolated subaccount with an order. */
export interface SpotCollateralTransferLeg {
  asset: SpotCollateralFlowAsset;
  /** Native units (lamports for SOL). */
  amount: bigint;
}

/**
 * Cross → isolated spot transfers that fund an isolated order, in leg order.
 * Each leg reserves a destination map entry, creates the custody ATA for SPL
 * assets, and transfers.
 */
export const buildSpotCollateralFundingIxs = async (
  params: {
    authority: Authority;
    positionAuthority?: Authority;
    permissionAddress?: Address;
    traderPdaIndex: number;
    dstSubaccountIndex: number;
    legs: readonly SpotCollateralTransferLeg[];
    payer?: Authority;
    /** Exchange accounts the calling flow already resolved. */
    required?: RequiredAccounts;
  },
  client: PhoenixInstructionClient
): Promise<InstructionsWithAccountsAndData[]> => {
  if (params.legs.length === 0) {
    return [];
  }
  if (params.dstSubaccountIndex === 0) {
    throw new Error(
      "spotCollateralTransfers fund isolated subaccounts only; the order targets subaccount 0"
    );
  }
  const context = await transferContext(
    { ...params, srcSubaccountIndex: 0 },
    client,
    params.required ?? (await fetchRequiredAccounts(client)),
    params.legs.some((leg) => !isNativeSol(leg.asset))
  );
  const flows = await Promise.all(
    params.legs.map((leg) =>
      transferIxs(
        {
          authority: params.authority,
          positionAuthority: params.positionAuthority,
          permissionAddress: params.permissionAddress,
          asset: leg.asset,
          traderPdaIndex: params.traderPdaIndex,
          srcSubaccountIndex: 0,
          dstSubaccountIndex: params.dstSubaccountIndex,
          amount: leg.amount,
          payer: params.payer,
        },
        client,
        context
      )
    )
  );
  return flows.flatMap((flow) => flow.instructions);
};

/**
 * Isolated → cross sweeps for each spot asset, in asset order. Each is a
 * silent no-op on-chain while the child is not flat or holds none of the
 * asset.
 */
export const buildSpotCollateralSweepToParentIxs = async (
  params: {
    authority: Authority;
    positionAuthority?: Authority;
    traderPdaIndex: number;
    childSubaccountIndex: number;
    assets: readonly SpotCollateralFlowAsset[];
    payer?: Authority;
    /** Leave out `ReallocTrader`; see
     * {@link TransferSpotCollateralFlowParams.parentCapacityPrepared}. */
    parentCapacityPrepared?: boolean;
    /** Subaccount 0's custody ATA exists for every SPL asset in `assets`
     * (for example, it funded the child in the same flow); leave out its
     * idempotent create. */
    parentCustodyAtaPrepared?: boolean;
    /** Exchange accounts the calling flow already resolved. */
    required?: RequiredAccounts;
  },
  client: PhoenixInstructionClient
): Promise<InstructionsWithAccountsAndData[]> => {
  if (params.assets.length === 0) {
    return [];
  }
  if (params.childSubaccountIndex === 0) {
    throw new Error("Cannot sweep subaccount 0 into itself");
  }
  const seen = new Set<string>();
  for (const asset of params.assets) {
    const label = assetLabel(asset);
    if (seen.has(label)) {
      throw new Error(`Duplicate spot collateral asset ${label}`);
    }
    seen.add(label);
  }
  const context: TransferContext = {
    ...(await transferContext(
      {
        authority: params.authority,
        traderPdaIndex: params.traderPdaIndex,
        srcSubaccountIndex: params.childSubaccountIndex,
        dstSubaccountIndex: 0,
      },
      client,
      params.required ?? (await fetchRequiredAccounts(client)),
      !params.parentCustodyAtaPrepared &&
        params.assets.some((asset) => !isNativeSol(asset))
    )),
    dstCustodyAtaPrepared: params.parentCustodyAtaPrepared,
  };
  const flows = await Promise.all(
    params.assets.map((asset) =>
      transferIxs(
        {
          authority: params.authority,
          positionAuthority: params.positionAuthority,
          asset,
          traderPdaIndex: params.traderPdaIndex,
          srcSubaccountIndex: params.childSubaccountIndex,
          dstSubaccountIndex: 0,
          payer: params.payer,
          parentCapacityPrepared: params.parentCapacityPrepared,
        },
        client,
        context
      )
    )
  );
  return flows.flatMap((flow) => flow.instructions);
};

const NATIVE_SOL_ASSET_INDEX = 0xffff0000;

/**
 * The spot assets with a nonzero balance, as flow assets: native SOL as
 * `"SOL"`, SPL assets by the mint in the collateral registry
 * (`GET /v1/collateral/assets` or the exchange snapshot's `spotCollaterals`).
 * Pass a subaccount's trader-state `spotCollaterals` as `balances`.
 */
export const spotCollateralFlowAssetsFromBalances = (
  balances: readonly { assetIndex: number; balance: string | bigint }[],
  registry: readonly {
    assetIndex: number;
    symbol: string;
    spot?: { mint?: string | null } | null;
  }[]
): SpotCollateralFlowAsset[] =>
  balances.flatMap<SpotCollateralFlowAsset>(({ assetIndex, balance }) => {
    if (BigInt(balance) <= 0n) {
      return [];
    }
    if (assetIndex === NATIVE_SOL_ASSET_INDEX) {
      return ["SOL"];
    }
    const entry = registry.find((asset) => asset.assetIndex === assetIndex);
    const mint = entry?.spot?.mint;
    if (!mint) {
      throw new Error(
        `Spot collateral asset ${assetIndex} has no mint in the collateral registry`
      );
    }
    return [{ mint: mint as MintAddress }];
  });
