import { address, isSignerRole } from "@solana/kit";
import { describe, expect, it } from "vitest";
import type { PhoenixInstructionClient } from "@/core/clientTypes";
import { SPL_ATA_PROGRAM_ADDRESS } from "@/core/constants";
import { DISCRIMINANTS } from "@/core/discriminants";
import { encodeWithdrawNativeSol } from "@/core/ixBuilders/NativeSol";
import { getPlaceMarketOrderDecoder } from "@/core/ixBuilders/PlaceMarketOrder";
import { getTransferCollateralDecoder } from "@/core/ixBuilders/TransferCollateral";
import { encodeWithdrawSpot } from "@/core/ixBuilders/Spot";
import type { PhoenixExchangeMetadata } from "@/exchange-cache";
import {
  buildCloseAndSweepIsolatedSubaccountFlow,
  buildPlaceLimitOrderFlow,
  buildPlaceLimitOrderWithConditionalsFlow,
  buildPlaceMarketOrderFlow,
  buildPlaceMultiLimitOrderFlow,
} from "@/flows";
import { buildTakeProfitStopLossTriggerOrders } from "@/conditionalOrders";
import { quoteDebtToCoverQuoteLots } from "@/margin";
import { getPhoenixConditionalOrdersAddress } from "@/pdas";
import {
  getAssociatedTokenAccountAddress,
  getPhoenixTraderSubaccountAddress,
  getPhoenixTraderWalletAddress,
} from "@/pdas";
import {
  baseLots,
  MarginType,
  quoteLots,
  Side,
  symbol,
  ticks,
  type Authority,
  type InstructionsWithAccountsAndData,
  type MintAddress,
  type PhoenixProgramAddress,
} from "@/primitives";
import {
  buildSpotDepositSinkFlow,
  buildSweepExcessCollateralFlow,
  buildTransferSpotCollateralFlow,
  buildWithdrawSpotCollateralFlow,
  spotCollateralFlowAssetsFromBalances,
} from "@/spotCollateralFlows";

const phoenixProgramAddress = address(
  "phDEVv4w6BcfkLrLNeXr8HhhgQxnxziVGXpGPcaadMf"
) as PhoenixProgramAddress;
const authority = address(
  "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"
) as Authority;
const mint = address(
  "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN"
) as MintAddress;
const marketAccount = address("9n4nbM75f5Ui33ZbPYXn59EwSgE8CGsHtAeTH5YFeJ9E");
const delegate = address(
  "Stake11111111111111111111111111111111111111"
) as Authority;
const permissionAddress = address(
  "Vote111111111111111111111111111111111111111"
);

const exchangeSnapshot = {
  markets: [{ symbol: "SOL" }],
  exchange: {
    canonicalMint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
    perpAssetMap: "perp-asset-map",
    globalTraderIndex: ["gti-0"],
    activeTraderBuffer: ["atb-0"],
    withdrawQueue: "withdraw-queue",
  },
};

const client = {
  addresses: {
    phoenixProgramAddress,
    logAuthorityAddress: "log-authority",
    globalConfigurationAddress: "global-config",
  },
  fetchAccount: async () => ({ data: new Uint8Array() }),
  exchange: {
    ready: async () => exchangeSnapshot,
    snapshot: () => exchangeSnapshot,
    instructionContext: (requested: string) =>
      requested === "SOL"
        ? {
            market: {
              marketPubkey: marketAccount,
              assetId: 0,
              tickSize: 1,
              baseLotsDecimals: 3,
              splinePubkey: "spline-address",
            },
          }
        : undefined,
  } as unknown as PhoenixExchangeMetadata,
} as unknown as PhoenixInstructionClient;

const startsWith = (data: Uint8Array, prefix: ArrayLike<number>): boolean =>
  Array.from(prefix).every((byte, index) => data[index] === byte);

const DISCRIMINANT_NAMES = Object.entries(DISCRIMINANTS)
  // Longest prefixes first so a discriminant never shadows a longer one.
  .sort(([, a], [, b]) => b.length - a.length);

/** Name each instruction by its discriminant, or the ATA program. */
const kinds = (ixs: readonly InstructionsWithAccountsAndData[]): string[] =>
  ixs.map((ix) => {
    if (ix.programAddress === SPL_ATA_PROGRAM_ADDRESS) return "CREATE_ATA";
    const data = new Uint8Array(ix.data as ArrayLike<number>);
    return (
      DISCRIMINANT_NAMES.find(([, prefix]) => startsWith(data, prefix))?.[0] ??
      "UNKNOWN"
    );
  });

const subaccount = (subaccountIndex: number) =>
  getPhoenixTraderSubaccountAddress({
    authority,
    traderPdaIndex: 0,
    subaccountIndex,
    phoenixProgramAddress,
  });

const custodyOf = async (subaccountIndex: number) => {
  const wallet = await getPhoenixTraderWalletAddress(
    await subaccount(subaccountIndex),
    phoenixProgramAddress
  );
  return {
    wallet,
    ata: await getAssociatedTokenAccountAddress(wallet, mint),
  };
};

const addresses = (ix: InstructionsWithAccountsAndData | undefined) =>
  ix?.accounts.map((account) => account.address) ?? [];

const signers = (ixs: readonly InstructionsWithAccountsAndData[]) =>
  new Set(
    ixs.flatMap((ix) =>
      ix.accounts
        .filter((account) => isSignerRole(account.role))
        .map((account) => account.address)
    )
  );

describe("spot collateral transfer flow", () => {
  it("funds an isolated subaccount with SPL: reserve the child slot, create its custody ATA, then move tokens parent → child", async () => {
    const flow = await buildTransferSpotCollateralFlow(
      {
        authority,
        asset: { mint },
        srcSubaccountIndex: 0,
        dstSubaccountIndex: 3,
        amount: 5_000_000n,
      },
      client
    );
    const [parent, child] = await Promise.all([subaccount(0), subaccount(3)]);
    const [parentCustody, childCustody] = await Promise.all([
      custodyOf(0),
      custodyOf(3),
    ]);

    expect(kinds(flow.instructions)).toEqual([
      "REALLOC_TRADER",
      "CREATE_ATA",
      "TRANSFER_SPOT",
    ]);
    expect(addresses(flow.named.reallocTrader)).toContain(child);
    expect(addresses(flow.named.reallocTrader)).not.toContain(parent);
    // ATA create: [payer, ata, owner, mint, ...].
    expect(
      addresses(flow.named.createDestinationCustodyAta).slice(1, 3)
    ).toEqual([childCustody.ata, childCustody.wallet]);
    // TransferSpot moves tokens from the source custody ATA to the destination
    // custody ATA, debiting the source trader account.
    const transfer = addresses(flow.named.transfer);
    expect(transfer.indexOf(parentCustody.ata)).toBeLessThan(
      transfer.indexOf(childCustody.ata)
    );
    expect(transfer.indexOf(parent)).toBeLessThan(transfer.indexOf(child));
  });

  it("sweeps a flat isolated subaccount's SOL back with TransferNativeSolFromChildToParent when no amount is given", async () => {
    const flow = await buildTransferSpotCollateralFlow(
      {
        authority,
        asset: "SOL",
        srcSubaccountIndex: 4,
        dstSubaccountIndex: 0,
      },
      client
    );
    // The parent may never have held SOL, or may have evicted its
    // zero-balance entry, so the sweep can add a map entry to it.
    expect(kinds(flow.instructions)).toEqual([
      "REALLOC_TRADER",
      "TRANSFER_NATIVE_SOL_FROM_CHILD_TO_PARENT",
    ]);
    expect(addresses(flow.named.reallocTrader)).toContain(await subaccount(0));
    expect(addresses(flow.named.reallocTrader)).not.toContain(
      await subaccount(4)
    );
    const accounts = addresses(flow.named.transfer);
    expect(accounts.indexOf(await subaccount(4))).toBeLessThan(
      accounts.indexOf(await subaccount(0))
    );
  });

  it("rejects an amount-less transfer that is not an isolated → cross sweep", async () => {
    await expect(
      buildTransferSpotCollateralFlow(
        {
          authority,
          asset: "SOL",
          srcSubaccountIndex: 0,
          dstSubaccountIndex: 2,
        },
        client
      )
    ).rejects.toThrow("amount is required");
  });
});

describe("spot collateral deposit sink flow", () => {
  const sponsor = address(
    "SysvarRent111111111111111111111111111111111"
  ) as Authority;

  it("reserves capacity before a SOL deposit into the trader account and syncs it after", async () => {
    const flow = await buildSpotDepositSinkFlow(
      { authority, asset: "SOL" },
      client
    );
    expect(kinds(flow.beforeInstructions)).toEqual(["REALLOC_TRADER"]);
    expect(kinds(flow.afterInstructions)).toEqual(["SYNC_NATIVE"]);
    expect(flow.traderAccount).toBe(await subaccount(0));
    // Lamports must land in the account `SyncNative` credits.
    expect(flow.destination).toBe(flow.traderAccount);
    expect(addresses(flow.named.sync)).toContain(flow.traderAccount);
  });

  it("leaves ReallocTrader out of a prepared SOL sink", async () => {
    const flow = await buildSpotDepositSinkFlow(
      {
        authority,
        asset: "SOL",
        payer: sponsor,
        traderCapacityPrepared: true,
        subaccountIndex: 3,
      },
      client
    );
    expect(flow.beforeInstructions).toEqual([]);
    expect(kinds(flow.afterInstructions)).toEqual(["SYNC_NATIVE"]);
    expect(flow.destination).toBe(await subaccount(3));
  });

  it("creates the wallet-PDA custody ATA as the SPL destination and syncs it after", async () => {
    const flow = await buildSpotDepositSinkFlow(
      { authority, asset: { mint } },
      client
    );
    expect(kinds(flow.beforeInstructions)).toEqual([
      "REALLOC_TRADER",
      "CREATE_ATA",
    ]);
    expect(kinds(flow.afterInstructions)).toEqual(["SYNC_SPOT"]);
    const custody = await custodyOf(0);
    expect(flow.destination).toBe(custody.ata);
    // ATA create: [payer, ata, owner, mint, ...].
    expect(addresses(flow.named.createCustodyAta).slice(0, 3)).toEqual([
      authority,
      custody.ata,
      custody.wallet,
    ]);
    expect(signers([flow.named.reallocTrader!])).toContain(authority);
  });

  it("charges a prepared SPL sink's custody ATA to the sponsor", async () => {
    const flow = await buildSpotDepositSinkFlow(
      {
        authority,
        asset: { mint },
        payer: sponsor,
        traderCapacityPrepared: true,
        subaccountIndex: 3,
      },
      client
    );
    expect(kinds(flow.beforeInstructions)).toEqual(["CREATE_ATA"]);
    expect(kinds(flow.afterInstructions)).toEqual(["SYNC_SPOT"]);
    const custody = await custodyOf(3);
    expect(flow.destination).toBe(custody.ata);
    expect(addresses(flow.named.createCustodyAta)[0]).toBe(sponsor);
    expect(addresses(flow.named.sync)).toContain(await subaccount(3));
  });
});

describe("spot collateral withdraw and sweep flows", () => {
  it("encodes a SOL withExcess withdrawal amount as lamports", async () => {
    const flow = await buildWithdrawSpotCollateralFlow(
      {
        authority,
        asset: "SOL",
        action: { kind: "withExcess", amount: 1_500_000_000n },
        subaccountIndex: 2,
      },
      client
    );
    expect(flow.instructions).toHaveLength(1);
    expect(flow.destination).toBe(authority);
    expect(flow.traderAccount).toBe(await subaccount(2));
    expect(new Uint8Array(flow.named.withdraw.data as Uint8Array)).toEqual(
      encodeWithdrawNativeSol({ kind: "withExcess", lamports: 1_500_000_000n })
    );
  });

  it("reserves a map entry and syncs before withdrawing all remaining SPL excess to the authority's ATA", async () => {
    const flow = await buildSweepExcessCollateralFlow(
      { authority, asset: { mint } },
      client
    );
    // A first sync of an asset adds a map entry to the trader account.
    expect(kinds(flow.instructions)).toEqual([
      "REALLOC_TRADER",
      "SYNC_SPOT",
      "CREATE_ATA",
      "WITHDRAW_SPOT",
    ]);
    expect(
      new Uint8Array(flow.named.withdrawExcess.data as Uint8Array)
    ).toEqual(encodeWithdrawSpot({ kind: "allExcess" }));
    expect(addresses(flow.named.withdrawExcess)).toContain(flow.destination);
    expect(addresses(flow.named.reallocTrader)).toContain(flow.traderAccount);
  });

  it("requires the owner of a custom SPL destination before creating its ATA", async () => {
    const owner = delegate;
    const destination = await getAssociatedTokenAccountAddress(owner, mint);
    await expect(
      buildWithdrawSpotCollateralFlow(
        {
          authority,
          asset: { mint },
          action: { kind: "allExcess" },
          destination,
          createDestinationAta: true,
        },
        client
      )
    ).rejects.toThrow("requires destinationOwner");

    const flow = await buildWithdrawSpotCollateralFlow(
      {
        authority,
        asset: { mint },
        action: { kind: "allExcess" },
        destination,
        destinationOwner: owner,
        createDestinationAta: true,
      },
      client
    );
    // ATA create: [payer, ata, owner, mint, ...].
    expect(addresses(flow.named.createDestinationAta).slice(0, 3)).toEqual([
      authority,
      destination,
      owner,
    ]);
  });
});

describe("isolated order flows funded with spot collateral", () => {
  it("funds the child before the order and sweeps spot after the USDC sweep", async () => {
    const flow = await buildPlaceLimitOrderFlow(
      {
        authority,
        symbol: symbol("SOL"),
        side: Side.Bid,
        priceInTicks: ticks(100),
        numBaseLots: baseLots(10),
        marginType: MarginType.Isolated,
        subaccountIndex: 5,
        spotCollateralTransfers: [
          { asset: "SOL", amount: 2_000_000_000n },
          { asset: { mint }, amount: 7_000_000n },
        ],
      },
      client
    );
    expect(kinds(flow.instructions)).toEqual([
      "REALLOC_TRADER",
      "TRANSFER_NATIVE_SOL",
      "REALLOC_TRADER",
      "CREATE_ATA",
      "TRANSFER_SPOT",
      "PLACE_LIMIT_ORDER",
      "TRANSFER_COLLATERAL_CHILD_TO_PARENT",
      "REALLOC_TRADER",
      "TRANSFER_NATIVE_SOL_FROM_CHILD_TO_PARENT",
      "REALLOC_TRADER",
      "TRANSFER_SPOT_FROM_CHILD_TO_PARENT",
    ]);
    expect(flow.subaccountIndex).toBe(5);
  });

  // The parent custody ATA funded the child, so it exists; re-creating it in
  // the sweep adds a redundant payer-funded instruction, which sponsored
  // transactions do not accept.
  it("leaves the parent custody ATA create out of the sweep in every SPL-funded order flow", async () => {
    const payer = address(
      "SysvarRent111111111111111111111111111111111"
    ) as Authority;
    const funded = {
      authority,
      payer,
      symbol: symbol("SOL"),
      side: Side.Bid,
      numBaseLots: baseLots(10),
      marginType: MarginType.Isolated,
      subaccountIndex: 5,
      spotCollateralTransfers: [{ asset: { mint }, amount: 7_000_000n }],
    } as const;
    const [limit, market, ladder] = await Promise.all([
      buildPlaceLimitOrderFlow({ ...funded, priceInTicks: ticks(100) }, client),
      buildPlaceMarketOrderFlow(
        { ...funded, priceInTicksLimit: ticks(110) },
        client as Parameters<typeof buildPlaceMarketOrderFlow>[1]
      ),
      buildPlaceMultiLimitOrderFlow(
        {
          ...funded,
          levels: [
            { index: 0, priceUsd: 100, priceInTicks: 100n, sizeBaseLots: 10 },
          ] as Parameters<typeof buildPlaceMultiLimitOrderFlow>[0]["levels"],
        },
        client as Parameters<typeof buildPlaceMultiLimitOrderFlow>[1]
      ),
    ]);
    const [parentCustody, childCustody] = await Promise.all([
      custodyOf(0),
      custodyOf(5),
    ]);
    for (const named of [limit.named, market.named, ladder.batches[0].named]) {
      expect(kinds(named.transferSpotCollateralChildToParent ?? [])).toEqual([
        "REALLOC_TRADER",
        "TRANSFER_SPOT_FROM_CHILD_TO_PARENT",
      ]);
    }
    for (const instructions of [
      limit.instructions,
      market.instructions,
      ladder.batches[0].instructions,
    ]) {
      // ATA create: [payer, ata, owner, mint, ...]. Only the child's custody
      // ATA, which the funding leg may be first to need, is created.
      const created = instructions
        .filter((ix) => ix.programAddress === SPL_ATA_PROGRAM_ADDRESS)
        .map((ix) => addresses(ix)[1]);
      expect(created).toEqual([childCustody.ata]);
      expect(created).not.toContain(parentCustody.ata);
    }
  });

  it("lets a position authority sign delegated funded orders without the owner", async () => {
    const funded = {
      authority,
      positionAuthority: delegate,
      permissionAddress,
      symbol: symbol("SOL"),
      side: Side.Bid,
      numBaseLots: baseLots(10),
      marginType: MarginType.Isolated,
      subaccountIndex: 5,
      transferAmount: 1_000_000n,
      spotCollateralTransfers: [{ asset: { mint }, amount: 7_000_000n }],
    } as const;
    const [limit, market] = await Promise.all([
      buildPlaceLimitOrderFlow({ ...funded, priceInTicks: ticks(100) }, client),
      buildPlaceMarketOrderFlow(
        { ...funded, priceInTicksLimit: ticks(110) },
        client as Parameters<typeof buildPlaceMarketOrderFlow>[1]
      ),
    ]);
    for (const flow of [limit, market]) {
      expect(kinds(flow.instructions)).toContain("REALLOC_TRADER");
      expect(kinds(flow.instructions)).toContain("CREATE_ATA");
      const flowSigners = signers(flow.instructions);
      expect(flowSigners).toContain(delegate);
      expect(flowSigners).not.toContain(authority);
    }
  });

  it("rejects a close-and-sweep subaccount index outside 1..=255 before deriving its PDA", async () => {
    // 257 would encode as seed byte 1 and close subaccount 1 instead.
    for (const subaccountIndex of [0, -1, 1.5, 257]) {
      await expect(
        buildCloseAndSweepIsolatedSubaccountFlow(
          { authority, subaccountIndex },
          client as Parameters<
            typeof buildCloseAndSweepIsolatedSubaccountFlow
          >[1]
        )
      ).rejects.toThrow("isolated subaccount (1..=255)");
    }
  });

  it("closes with zero fill floors so a partial reduce-only fill does not revert the CancelAll and sweeps", async () => {
    const closeAndSweep = (
      close: Parameters<
        typeof buildCloseAndSweepIsolatedSubaccountFlow
      >[0]["close"]
    ) =>
      buildCloseAndSweepIsolatedSubaccountFlow(
        {
          authority,
          subaccountIndex: 5,
          cancelAllSymbol: symbol("SOL"),
          close,
        },
        client as Parameters<typeof buildCloseAndSweepIsolatedSubaccountFlow>[1]
      );
    const close = {
      symbol: symbol("SOL"),
      side: Side.Ask,
      numBaseLots: baseLots(10),
      priceInTicksLimit: ticks(90),
    };
    const packet = (flow: Awaited<ReturnType<typeof closeAndSweep>>) =>
      getPlaceMarketOrderDecoder().decode(
        new Uint8Array(flow.named.closePosition!.data as Uint8Array)
      );

    const defaults = packet(await closeAndSweep(close));
    expect(defaults.minBaseLotsToFill).toBe(0n);
    expect(defaults.minQuoteLotsToFill).toBe(0n);
    expect(defaults.numBaseLots).toBe(10n);

    const overridden = packet(
      await closeAndSweep({
        ...close,
        minBaseLotsToFill: baseLots(4),
        minQuoteLotsToFill: quoteLots(7),
      })
    );
    expect(overridden.minBaseLotsToFill).toBe(4n);
    expect(overridden.minQuoteLotsToFill).toBe(7n);
  });

  // ReallocTrader needs an active exchange; the sweeps also run during
  // maintenance, so a caller with a prepared parent must be able to drop it.
  it("leaves ReallocTrader out of spot sweeps when the parent is prepared", async () => {
    const transfer = await buildTransferSpotCollateralFlow(
      {
        authority,
        asset: { mint },
        srcSubaccountIndex: 4,
        dstSubaccountIndex: 0,
        parentCapacityPrepared: true,
      },
      client
    );
    expect(kinds(transfer.instructions)).toEqual([
      "CREATE_ATA",
      "TRANSFER_SPOT_FROM_CHILD_TO_PARENT",
    ]);
    expect(transfer.named.reallocTrader).toBeUndefined();

    const closeAndSweep = await buildCloseAndSweepIsolatedSubaccountFlow(
      {
        authority,
        subaccountIndex: 5,
        spotAssets: ["SOL", { mint }],
        parentCapacityPrepared: true,
      },
      client as Parameters<typeof buildCloseAndSweepIsolatedSubaccountFlow>[1]
    );
    expect(kinds(closeAndSweep.instructions)).toEqual([
      "TRANSFER_COLLATERAL_CHILD_TO_PARENT",
      "TRANSFER_NATIVE_SOL_FROM_CHILD_TO_PARENT",
      "CREATE_ATA",
      "TRANSFER_SPOT_FROM_CHILD_TO_PARENT",
    ]);

    // Amount transfers credit a destination that may need a new entry.
    await expect(
      buildTransferSpotCollateralFlow(
        {
          authority,
          asset: "SOL",
          srcSubaccountIndex: 0,
          dstSubaccountIndex: 4,
          amount: 1n,
          parentCapacityPrepared: true,
        },
        client
      )
    ).rejects.toThrow("parentCapacityPrepared");
  });

  it("closes and sweeps USDC before spot, keeping the owner off delegated sweeps", async () => {
    const flow = await buildCloseAndSweepIsolatedSubaccountFlow(
      {
        authority,
        positionAuthority: delegate,
        subaccountIndex: 5,
        spotAssets: ["SOL", { mint }],
      },
      client as Parameters<typeof buildCloseAndSweepIsolatedSubaccountFlow>[1]
    );
    expect(kinds(flow.instructions)).toEqual([
      "TRANSFER_COLLATERAL_CHILD_TO_PARENT",
      "REALLOC_TRADER",
      "TRANSFER_NATIVE_SOL_FROM_CHILD_TO_PARENT",
      "REALLOC_TRADER",
      "CREATE_ATA",
      "TRANSFER_SPOT_FROM_CHILD_TO_PARENT",
    ]);
    expect(signers(flow.instructions)).not.toContain(authority);
  });

  it("cancels resting orders before the close so the sweeps can run", async () => {
    const flow = await buildCloseAndSweepIsolatedSubaccountFlow(
      {
        authority,
        subaccountIndex: 5,
        syncParentToChild: true,
        cancelAllSymbol: symbol("SOL"),
        close: {
          symbol: symbol("SOL"),
          side: Side.Ask,
          numBaseLots: baseLots(10),
          priceInTicksLimit: ticks(90),
        },
        spotAssets: ["SOL"],
      },
      client as Parameters<typeof buildCloseAndSweepIsolatedSubaccountFlow>[1]
    );
    expect(kinds(flow.instructions)).toEqual([
      "SYNC_PARENT_TO_CHILD",
      "CANCEL_ALL",
      "PLACE_MARKET_ORDER",
      "TRANSFER_COLLATERAL_CHILD_TO_PARENT",
      "REALLOC_TRADER",
      "TRANSFER_NATIVE_SOL_FROM_CHILD_TO_PARENT",
    ]);
    // CancelAll must target the child, not subaccount 0.
    expect(addresses(flow.named.cancelAll)).toContain(await subaccount(5));
    expect(addresses(flow.named.cancelAll)).not.toContain(await subaccount(0));
  });

  it("runs custom cancel instructions in place of CancelAll, after the sync and before the close", async () => {
    const cancel = (tag: number): InstructionsWithAccountsAndData => ({
      programAddress: phoenixProgramAddress,
      accounts: [],
      data: new Uint8Array([tag]),
    });
    const cancels = [cancel(1), cancel(2)];
    const flow = await buildCloseAndSweepIsolatedSubaccountFlow(
      {
        authority,
        subaccountIndex: 5,
        syncParentToChild: true,
        cancelInstructions: cancels,
        close: {
          symbol: symbol("SOL"),
          side: Side.Ask,
          numBaseLots: baseLots(10),
          priceInTicksLimit: ticks(90),
        },
      },
      client as Parameters<typeof buildCloseAndSweepIsolatedSubaccountFlow>[1]
    );
    expect(kinds(flow.instructions)).toEqual([
      "SYNC_PARENT_TO_CHILD",
      "UNKNOWN",
      "UNKNOWN",
      "PLACE_MARKET_ORDER",
      "TRANSFER_COLLATERAL_CHILD_TO_PARENT",
    ]);
    expect(flow.instructions[1]).toBe(cancels[0]);
    expect(flow.instructions[2]).toBe(cancels[1]);
    expect(flow.named.cancelInstructions).toEqual(cancels);
    expect(flow.named.cancelAll).toBeUndefined();
  });

  it("rejects cancelAllSymbol together with cancelInstructions", async () => {
    await expect(
      buildCloseAndSweepIsolatedSubaccountFlow(
        {
          authority,
          subaccountIndex: 5,
          cancelAllSymbol: symbol("SOL"),
          cancelInstructions: [],
        },
        client as Parameters<typeof buildCloseAndSweepIsolatedSubaccountFlow>[1]
      )
    ).rejects.toThrow(
      "Pass either cancelAllSymbol or cancelInstructions, not both"
    );
  });

  it("syncs the child first and charges rent to an explicit payer", async () => {
    const payer = address(
      "SysvarRent111111111111111111111111111111111"
    ) as Authority;
    const flow = await buildPlaceLimitOrderFlow(
      {
        authority,
        positionAuthority: delegate,
        permissionAddress,
        payer,
        syncParentToChild: true,
        symbol: symbol("SOL"),
        side: Side.Bid,
        priceInTicks: ticks(100),
        numBaseLots: baseLots(10),
        marginType: MarginType.Isolated,
        subaccountIndex: 5,
        transferAmount: 1_000_000n,
        spotCollateralTransfers: [{ asset: { mint }, amount: 7_000_000n }],
        skipTransferToParent: true,
      },
      client
    );
    expect(kinds(flow.instructions)).toEqual([
      "SYNC_PARENT_TO_CHILD",
      "REALLOC_TRADER",
      "TRANSFER_COLLATERAL",
      "REALLOC_TRADER",
      "CREATE_ATA",
      "TRANSFER_SPOT",
      "PLACE_LIMIT_ORDER",
    ]);
    expect(signers([flow.named.reallocTrader!])).toContain(payer);
    // ATA create: [payer, ata, owner, mint, ...].
    expect(addresses(flow.named.transferSpotCollateral?.[1])[0]).toBe(payer);
    // A delegated transfer without its permission account fails on-chain.
    expect(addresses(flow.named.transferCollateral)).toContain(
      permissionAddress
    );
    expect(addresses(flow.named.transferSpotCollateral?.[2])).toContain(
      permissionAddress
    );
  });

  it("funds an isolated ladder with spot collateral in the first batch and sweeps it in the last", async () => {
    const levels = [0, 1, 2].map((index) => ({
      index,
      priceUsd: 100 + index,
      priceInTicks: BigInt(100 + index),
      sizeBaseLots: 10,
    }));
    const flow = await buildPlaceMultiLimitOrderFlow(
      {
        authority,
        symbol: symbol("SOL"),
        side: Side.Bid,
        levels: levels as Parameters<
          typeof buildPlaceMultiLimitOrderFlow
        >[0]["levels"],
        marginType: MarginType.Isolated,
        subaccountIndex: 5,
        maxOrdersPerTx: 2,
        spotCollateralTransfers: [{ asset: "SOL", amount: 2_000_000_000n }],
      },
      client as Parameters<typeof buildPlaceMultiLimitOrderFlow>[1]
    );
    expect(flow.batches.map((batch) => kinds(batch.instructions))).toEqual([
      [
        "SYNC_PARENT_TO_CHILD",
        "REALLOC_TRADER",
        "TRANSFER_NATIVE_SOL",
        "PLACE_MULTI_LIMIT_ORDER",
      ],
      [
        "PLACE_MULTI_LIMIT_ORDER",
        "TRANSFER_COLLATERAL_CHILD_TO_PARENT",
        "REALLOC_TRADER",
        "TRANSFER_NATIVE_SOL_FROM_CHILD_TO_PARENT",
      ],
    ]);
  });

  it("refuses spot funding for a cross order", async () => {
    await expect(
      buildPlaceLimitOrderFlow(
        {
          authority,
          symbol: symbol("SOL"),
          side: Side.Bid,
          priceInTicks: ticks(100),
          numBaseLots: baseLots(10),
          marginType: MarginType.Cross,
          subaccountIndex: 0,
          spotCollateralTransfers: [{ asset: "SOL", amount: 1n }],
        },
        client
      )
    ).rejects.toThrow("isolated subaccounts only");
  });
});

describe("isolated order flows signed by a position authority", () => {
  const ladder = [
    { index: 0, priceUsd: 100, priceInTicks: 100n, sizeBaseLots: 10 },
  ] as Parameters<typeof buildPlaceMultiLimitOrderFlow>[0]["levels"];

  it("passes the permission account to WithdrawToTargetLeverage in every order flow", async () => {
    const delegated = {
      authority,
      positionAuthority: delegate,
      permissionAddress,
      targetLeverageBps: 50_000n,
      symbol: symbol("SOL"),
      side: Side.Bid,
      marginType: MarginType.Isolated,
      subaccountIndex: 5,
      skipTransferToParent: true,
    } as const;
    const [limit, market, multi] = await Promise.all([
      buildPlaceLimitOrderFlow(
        {
          ...delegated,
          priceInTicks: ticks(100),
          numBaseLots: baseLots(10),
        },
        client
      ),
      buildPlaceMarketOrderFlow(
        {
          ...delegated,
          priceInTicksLimit: ticks(110),
          numBaseLots: baseLots(10),
        },
        client as Parameters<typeof buildPlaceMarketOrderFlow>[1]
      ),
      buildPlaceMultiLimitOrderFlow(
        { ...delegated, levels: ladder },
        client as Parameters<typeof buildPlaceMultiLimitOrderFlow>[1]
      ),
    ]);
    for (const named of [limit.named, market.named, multi.batches[0]?.named]) {
      // A delegated withdraw without its permission account fails on-chain.
      expect(addresses(named?.withdrawToTargetLeverage)).toContain(
        permissionAddress
      );
    }
  });

  it("charges a fresh child's RegisterTrader to payer, falling back to the position authority", async () => {
    // No account exists, so the ladder registers subaccount 1.
    const registeringClient = {
      ...client,
      accountExists: async () => false,
    } as unknown as Parameters<typeof buildPlaceMultiLimitOrderFlow>[1];
    const payer = address(
      "SysvarRent111111111111111111111111111111111"
    ) as Authority;
    const order = {
      authority,
      positionAuthority: delegate,
      permissionAddress,
      symbol: symbol("SOL"),
      side: Side.Bid,
      marginType: MarginType.Isolated,
      levels: ladder,
      transferAmount: 1_000_000n,
    } as const;
    for (const [params, expected] of [
      [{ ...order, payer }, payer],
      [order, delegate],
    ] as const) {
      const flow = await buildPlaceMultiLimitOrderFlow(
        params,
        registeringClient
      );
      expect(flow.subaccountIndex).toBe(1);
      const register = flow.batches[0]?.named.registerTrader;
      expect(register).toBeDefined();
      const registerSigners = signers([register!]);
      expect(registerSigners).toContain(expected);
      // The owner never signs a delegated session.
      expect(registerSigners).not.toContain(authority);
    }
  });
});

describe("isolated single-order flows register a missing child", () => {
  const existenceClient = (exists: boolean) => {
    const checked: string[] = [];
    return {
      checked,
      client: {
        ...client,
        accountExists: async (account: string) => {
          checked.push(account);
          return exists;
        },
      } as unknown as Parameters<typeof buildPlaceMarketOrderFlow>[1],
    };
  };
  const funded = {
    authority,
    symbol: symbol("SOL"),
    side: Side.Bid,
    numBaseLots: baseLots(10),
    marginType: MarginType.Isolated,
    transferAmount: 1_000_000n,
    spotCollateralTransfers: [{ asset: "SOL" as const, amount: 2n }],
  };
  const buildBoth = (
    order: Partial<Parameters<typeof buildPlaceLimitOrderFlow>[0]>,
    flowClient: Parameters<typeof buildPlaceMarketOrderFlow>[1]
  ) =>
    Promise.all([
      buildPlaceLimitOrderFlow(
        { ...funded, ...order, priceInTicks: ticks(100) },
        flowClient
      ),
      buildPlaceMarketOrderFlow(
        { ...funded, ...order, priceInTicksLimit: ticks(110) },
        flowClient
      ),
    ]);
  const setupKinds = [
    "REGISTER_TRADER",
    "SYNC_PARENT_TO_CHILD",
    "REALLOC_TRADER",
    "TRANSFER_COLLATERAL",
    "REALLOC_TRADER",
    "TRANSFER_NATIVE_SOL",
  ];

  // Without registration, an isolated order for a trader with no free child
  // funds and places against an account that does not exist.
  it("allocates and registers a child when subaccountIndex is omitted", async () => {
    const { client: flowClient } = existenceClient(false);
    // `syncParentToChild` must not add a second sync.
    const [limit, market] = await buildBoth(
      { syncParentToChild: true },
      flowClient
    );
    for (const [flow, placement] of [
      [limit, "PLACE_LIMIT_ORDER"],
      [market, "PLACE_MARKET_ORDER"],
    ] as const) {
      expect(flow.subaccountIndex).toBe(1);
      expect(kinds(flow.instructions)).toEqual([
        ...setupKinds,
        placement,
        "TRANSFER_COLLATERAL_CHILD_TO_PARENT",
        "REALLOC_TRADER",
        "TRANSFER_NATIVE_SOL_FROM_CHILD_TO_PARENT",
      ]);
      expect(flow.named.registerTrader).toBe(flow.instructions[0]);
      expect(addresses(flow.named.registerTrader)).toContain(
        await subaccount(1)
      );
    }
  });

  it("registers an explicit missing subaccount with registerIfMissing", async () => {
    const { client: flowClient, checked } = existenceClient(false);
    const [limit, market] = await buildBoth(
      { subaccountIndex: 4, registerIfMissing: true },
      flowClient
    );
    for (const flow of [limit, market]) {
      expect(flow.subaccountIndex).toBe(4);
      expect(kinds(flow.instructions).slice(0, setupKinds.length)).toEqual(
        setupKinds
      );
      expect(addresses(flow.named.registerTrader)).toContain(
        await subaccount(4)
      );
    }
    expect(checked).toContain(await subaccount(4));

    const registered = existenceClient(true);
    const [existing] = await buildBoth(
      { subaccountIndex: 4, registerIfMissing: true },
      registered.client
    );
    expect(existing.named.registerTrader).toBeUndefined();
    expect(existing.named.syncParentToChild).toBeUndefined();
  });

  // Subaccount 0 is the cross-margin parent: an isolated order placed there
  // would margin against all of the parent's collateral. 256 would wrap to
  // seed byte 0 and 1.5 or -1 to some other subaccount.
  it("rejects an isolated order whose explicit subaccountIndex is not in 1..=255", async () => {
    const { client: flowClient, checked } = existenceClient(false);
    for (const subaccountIndex of [0, 256, -1, 1.5]) {
      await expect(
        buildPlaceLimitOrderWithConditionalsFlow(
          {
            ...funded,
            priceInTicks: ticks(100),
            subaccountIndex,
            registerIfMissing: true,
          },
          flowClient
        )
      ).rejects.toThrow("isolated subaccountIndex (1..=255)");
    }
    expect(checked).toEqual([]);
  });

  it("rejects a cross order whose explicit subaccountIndex is not 0", async () => {
    await expect(
      buildPlaceLimitOrderFlow(
        {
          authority,
          symbol: symbol("SOL"),
          side: Side.Bid,
          numBaseLots: baseLots(10),
          priceInTicks: ticks(100),
          marginType: MarginType.Cross,
          subaccountIndex: 3,
        },
        client
      )
    ).rejects.toThrow("Cross margin orders use subaccountIndex 0");
  });

  it("does no existence check for an explicit subaccount without registerIfMissing", async () => {
    const { client: flowClient, checked } = existenceClient(false);
    const [limit, market] = await buildBoth({ subaccountIndex: 4 }, flowClient);
    expect(checked).toEqual([]);
    for (const flow of [limit, market]) {
      expect(kinds(flow.instructions)[0]).toBe("REALLOC_TRADER");
      expect(flow.named.registerTrader).toBeUndefined();
    }
  });
});

describe("close-and-sweep quote debt cover", () => {
  it("sizes the cover from collateral plus unsettled funding", () => {
    const inputs = (collateral: string, funding: string) => ({
      collateralBalanceQuoteLots: collateral,
      markets: [
        {
          symbol: "SOL",
          position: { unsettledFundingQuoteLots: funding } as never,
        },
      ],
    });
    expect(quoteDebtToCoverQuoteLots(inputs("-1500", "-500"))).toBe(2_000n);
    // Funding owed to the trader settles the debt down.
    expect(quoteDebtToCoverQuoteLots(inputs("-1500", "1500"))).toBe(0n);
    expect(quoteDebtToCoverQuoteLots(inputs("10", "0"))).toBe(0n);
  });

  // Spot sweeps no-op while the child's USDC is negative, so without the
  // cover the spot collateral stays stranded in the child. A cover after the
  // USDC sweep would leave any excess cover in the flat child, and without
  // ReallocTrader(child) the cover fails with NoLockedDepositSlot when
  // subaccount 0 holds a locked deposit, reverting the close and sweeps.
  it("reallocs the child and moves the debt parent → child before the USDC and spot sweeps", async () => {
    const flow = await buildCloseAndSweepIsolatedSubaccountFlow(
      {
        authority,
        positionAuthority: delegate,
        permissionAddress,
        subaccountIndex: 5,
        spotAssets: ["SOL"],
        coverQuoteDebtQuoteLots: 2_000n,
      },
      client as Parameters<typeof buildCloseAndSweepIsolatedSubaccountFlow>[1]
    );
    expect(kinds(flow.instructions)).toEqual([
      "REALLOC_TRADER",
      "TRANSFER_COLLATERAL",
      "TRANSFER_COLLATERAL_CHILD_TO_PARENT",
      "REALLOC_TRADER",
      "TRANSFER_NATIVE_SOL_FROM_CHILD_TO_PARENT",
    ]);
    const realloc = flow.named.reallocChildForQuoteDebt;
    expect(realloc).toBe(flow.instructions[0]);
    expect(addresses(realloc)).toContain(await subaccount(5));
    expect(addresses(realloc)).not.toContain(await subaccount(0));
    const cover = flow.named.coverQuoteDebt;
    expect(cover).toBe(flow.instructions[1]);
    expect(
      getTransferCollateralDecoder().decode(
        new Uint8Array(cover!.data as ArrayLike<number>)
      )
    ).toBe(2_000n);
    const accounts = addresses(cover);
    expect(accounts.indexOf(await subaccount(0))).toBeLessThan(
      accounts.indexOf(await subaccount(5))
    );
    expect(accounts).toContain(permissionAddress);

    await expect(
      buildCloseAndSweepIsolatedSubaccountFlow(
        { authority, subaccountIndex: 5, coverQuoteDebtQuoteLots: -1n },
        client as Parameters<typeof buildCloseAndSweepIsolatedSubaccountFlow>[1]
      )
    ).rejects.toThrow("coverQuoteDebtQuoteLots must be non-negative");
  });
});

describe("limit order with conditionals flow", () => {
  const triggers = buildTakeProfitStopLossTriggerOrders({
    primarySide: Side.Bid,
    takeProfitPrice: ticks(120),
    stopLossPrice: ticks(90),
  });

  it("funds the child with spot, places the order with TP/SL attached, then sweeps", async () => {
    const flow = await buildPlaceLimitOrderWithConditionalsFlow(
      {
        authority,
        symbol: symbol("SOL"),
        side: Side.Bid,
        priceInTicks: ticks(100),
        numBaseLots: baseLots(10),
        marginType: MarginType.Isolated,
        subaccountIndex: 5,
        spotCollateralTransfers: [{ asset: "SOL", amount: 2_000_000_000n }],
        ...triggers,
      },
      client
    );
    expect(kinds(flow.instructions)).toEqual([
      "REALLOC_TRADER",
      "TRANSFER_NATIVE_SOL",
      "PLACE_LIMIT_ORDER_WITH_CONDITIONALS",
      "TRANSFER_COLLATERAL_CHILD_TO_PARENT",
      "REALLOC_TRADER",
      "TRANSFER_NATIVE_SOL_FROM_CHILD_TO_PARENT",
    ]);
    // The order and its triggers belong to the funded child.
    const child = await subaccount(5);
    const placement = addresses(flow.named.placeLimitOrderWithConditionals);
    expect(placement).toContain(child);
    expect(placement).toContain(
      await getPhoenixConditionalOrdersAddress({
        traderAccount: child,
        phoenixProgramAddress,
      })
    );
  });
});

describe("limit order with conditionals flow creates a missing conditional orders account", () => {
  const order = {
    authority,
    symbol: symbol("SOL"),
    side: Side.Bid,
    priceInTicks: ticks(100),
    numBaseLots: baseLots(10),
    marginType: MarginType.Isolated,
    ...buildTakeProfitStopLossTriggerOrders({
      primarySide: Side.Bid,
      takeProfitPrice: ticks(120),
      stopLossPrice: ticks(90),
    }),
  };
  const existenceClient = (missing: (account: string) => boolean) =>
    ({
      ...client,
      accountExists: async (account: string) => !missing(account),
    }) as unknown as PhoenixInstructionClient;
  const conditionalOrdersOf = async (subaccountIndex: number) =>
    getPhoenixConditionalOrdersAddress({
      traderAccount: await subaccount(subaccountIndex),
      phoenixProgramAddress,
    });

  // PlaceLimitOrderWithConditionals loads the conditional orders account and
  // fails when it does not exist, which is always true for a child the flow
  // registers.
  it("creates it for a newly registered child before the placement", async () => {
    const flow = await buildPlaceLimitOrderWithConditionalsFlow(
      { ...order, transferAmount: 1_000_000n, payer: delegate },
      existenceClient(() => true)
    );
    expect(flow.subaccountIndex).toBe(1);
    expect(kinds(flow.instructions).slice(0, 6)).toEqual([
      "REGISTER_TRADER",
      "SYNC_PARENT_TO_CHILD",
      "REALLOC_TRADER",
      "TRANSFER_COLLATERAL",
      "CREATE_CONDITIONAL_ORDERS_ACCOUNT",
      "PLACE_LIMIT_ORDER_WITH_CONDITIONALS",
    ]);
    const create = flow.named.createConditionalOrdersAccount;
    expect(create).toBe(flow.instructions[4]);
    expect(create?.programAddress).toBe(phoenixProgramAddress);
    expect(addresses(create)).toContain(await conditionalOrdersOf(1));
    expect(signers([create!])).toEqual(new Set([delegate]));
  });

  it("creates it for an existing trader only when it is missing", async () => {
    const conditionalOrders = await conditionalOrdersOf(5);
    const existing = { ...order, subaccountIndex: 5 };
    const missing = await buildPlaceLimitOrderWithConditionalsFlow(
      existing,
      existenceClient((account) => account === conditionalOrders)
    );
    expect(missing.named.registerTrader).toBeUndefined();
    expect(kinds(missing.instructions).slice(0, 2)).toEqual([
      "CREATE_CONDITIONAL_ORDERS_ACCOUNT",
      "PLACE_LIMIT_ORDER_WITH_CONDITIONALS",
    ]);
    expect(addresses(missing.named.createConditionalOrdersAccount)).toContain(
      conditionalOrders
    );

    const present = await buildPlaceLimitOrderWithConditionalsFlow(
      existing,
      existenceClient(() => false)
    );
    expect(present.named.createConditionalOrdersAccount).toBeUndefined();
    expect(kinds(present.instructions)).not.toContain(
      "CREATE_CONDITIONAL_ORDERS_ACCOUNT"
    );
  });
});

describe("spotCollateralFlowAssetsFromBalances", () => {
  it("maps held balances to flow assets and skips empty ones", () => {
    expect(
      spotCollateralFlowAssetsFromBalances(
        [
          { assetIndex: 0xffff0000, balance: "10" },
          { assetIndex: 0xfffe0001, balance: "0" },
          { assetIndex: 0xfffe0002, balance: "3" },
        ],
        [
          { assetIndex: 0xfffe0001, symbol: "A", spot: { mint: "unused" } },
          { assetIndex: 0xfffe0002, symbol: "B", spot: { mint } },
        ]
      )
    ).toEqual(["SOL", { mint }]);
  });
});
