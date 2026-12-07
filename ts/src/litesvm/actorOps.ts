import { address, type Address } from "@solana/kit";
import { decodeGlobalConfiguration } from "@/accounts";
import type { PhoenixInstructionAddresses } from "@/core/constants";
import { ExchangeAdminBuilder } from "@/core/ixBuilders/Admin";
import { buildDepositFundsIx } from "@/core/ixBuilders/DepositFunds";
import { buildEmberDepositIx } from "@/core/ixBuilders/EmberDeposit";
import { buildRegisterTraderIx } from "@/core/ixBuilders/RegisterTrader";
import { buildTransferCollateralIx } from "@/core/ixBuilders/TransferCollateral";
import {
  getAssociatedTokenAccountAddress,
  getPhoenixTraderAddress,
} from "@/pdas";
import type {
  ActiveTraderBufferAddressArray,
  Authority,
  EmberStateAddress,
  EmberVaultAddress,
  GlobalConfigurationAddress,
  GlobalTraderIndexAddressArray,
  GlobalVaultAddress,
  LogAuthorityAddress,
  MintAddress,
  PerpAssetMapAddress,
  PhoenixProgramAddress,
  TokenAccountAddress,
  TraderAddress,
} from "@/primitives";
import { LocalnetConfigError, LocalnetTransactionError } from "./errors";
import type { FixtureActor } from "./fixture";
import {
  buildCreateAtaIdempotentIx,
  buildSetTraderCapabilitiesDelegatedIx,
  buildSplMintToIx,
} from "./instructions";
import type { SdkLocalnetInstruction } from "./transactions";
import type { LocalnetContextInternals } from "./types";

const ACTOR_SOL_AIRDROP_LAMPORTS = 10_000_000_000n;
const PDA_FUNDER_SEED = "pda-trader-funder";

export const ALL_TRADER_CAPABILITIES = (): string[] => [
  "deposit",
  "withdraw",
  "limit",
  "market",
  "riskIncrease",
  "riskReduce",
];

const contextAddresses = (
  ctx: LocalnetContextInternals
): PhoenixInstructionAddresses => ({
  programAddress: address(
    ctx.fixture.programs.phoenixEternal
  ) as PhoenixProgramAddress,
  logAuthorityAddress: address(
    ctx.fixture.addresses.logAuthority
  ) as LogAuthorityAddress,
  globalConfigurationAddress: address(
    ctx.fixture.addresses.globalConfig
  ) as GlobalConfigurationAddress,
});

export const buildCapabilitiesIx = (
  ctx: LocalnetContextInternals,
  trader: Address
): SdkLocalnetInstruction =>
  buildSetTraderCapabilitiesDelegatedIx({
    addresses: contextAddresses(ctx),
    payer: ctx.getSigner("payer").address,
    trader,
    globalTraderIndex: ctx.fixture.addresses.globalTraderIndex.map((k) =>
      address(k)
    ),
    activeTraderBuffer: ctx.fixture.addresses.activeTraderBuffer.map((k) =>
      address(k)
    ),
  });

const sendConfigTx = async (
  ctx: LocalnetContextInternals,
  ixs: readonly SdkLocalnetInstruction[]
): Promise<void> => {
  try {
    await ctx.trySendAs(ixs, "payer");
  } catch (error) {
    if (error instanceof LocalnetTransactionError) {
      throw LocalnetConfigError.fromTransaction(error);
    }
    throw error;
  }
};

export const addActorOp = async (
  ctx: LocalnetContextInternals,
  name: string,
  depositUsdcAtoms: bigint
): Promise<FixtureActor> => {
  if (name.length === 0) {
    throw new LocalnetConfigError(
      "invalid_actor",
      "actor name cannot be empty"
    );
  }
  if (ctx.fixture.actors.some((actor) => actor.name === name)) {
    throw new LocalnetConfigError(
      "duplicate_actor",
      `actor ${name} already exists in the context`
    );
  }
  const seed = `actor:${name}`;
  if (ctx.registeredSignerAddress(seed) !== undefined) {
    throw new LocalnetConfigError(
      "duplicate_actor",
      `actor ${name} already exists in the context`
    );
  }

  const authority = (await ctx.addSigner(
    seed,
    ACTOR_SOL_AIRDROP_LAMPORTS
  )) as Authority;
  const a = contextAddresses(ctx);
  const payer = ctx.getSigner("payer").address as Authority;
  const fakeUsdc = ctx.fakeUsdcMint() as MintAddress;
  const collateral = ctx.phoenixCollateralMint() as MintAddress;
  const [trader, usdcAccount, collateralAccount, createUsdcAta, createColAta] =
    await Promise.all([
      getPhoenixTraderAddress(authority, 0, 0, a.programAddress),
      getAssociatedTokenAccountAddress(authority, fakeUsdc),
      getAssociatedTokenAccountAddress(authority, collateral),
      buildCreateAtaIdempotentIx(payer, authority, fakeUsdc),
      buildCreateAtaIdempotentIx(payer, authority, collateral),
    ]);

  const gti = ctx.fixture.addresses.globalTraderIndex.map((k) =>
    address(k)
  ) as GlobalTraderIndexAddressArray;
  const atb = ctx.fixture.addresses.activeTraderBuffer.map((k) =>
    address(k)
  ) as ActiveTraderBufferAddressArray;

  const instructions: SdkLocalnetInstruction[] = [
    createUsdcAta,
    createColAta,
    buildRegisterTraderIx({
      ...a,
      payer,
      trader: authority,
      traderAccount: trader,
      maxPositions: 128n,
      traderPdaIndex: 0,
      traderSubaccountIndex: 0,
    }),
    buildCapabilitiesIx(ctx, trader),
  ];

  if (depositUsdcAtoms > 0n) {
    instructions.push(
      buildSplMintToIx(fakeUsdc, usdcAccount, payer, depositUsdcAtoms),
      buildEmberDepositIx({
        owner: authority,
        inputMint: fakeUsdc,
        outputMint: collateral,
        inputTokenAccount: usdcAccount,
        outputTokenAccount: collateralAccount,
        emberState: address(
          ctx.fixture.addresses.emberState
        ) as EmberStateAddress,
        emberVault: address(
          ctx.fixture.addresses.emberVault
        ) as EmberVaultAddress,
        amount: depositUsdcAtoms,
      }),
      buildDepositFundsIx({
        ...a,
        trader: authority,
        traderAccount: trader,
        mint: collateral,
        globalVault: address(
          ctx.fixture.addresses.globalVault
        ) as GlobalVaultAddress,
        traderTokenAccount: collateralAccount,
        globalTraderIndex: gti,
        activeTraderBuffer: atb,
        amount: depositUsdcAtoms,
      })
    );
  }

  await sendConfigTx(ctx, instructions);

  ctx.fixture.signers.push({
    name: seed,
    role: "trader",
    seed,
    pubkey: authority,
    initialLamports: Number(ACTOR_SOL_AIRDROP_LAMPORTS),
  });
  const fixtureActor: FixtureActor = {
    name,
    signer: seed,
    seed,
    pubkey: authority,
    traderAccount: trader,
    fakeUsdcTokenAccount: usdcAccount,
    phoenixTokenAccount: collateralAccount,
    subaccountIndex: 0,
    initialUsdcAtoms: Number(depositUsdcAtoms),
    phoenixDepositAtoms: Number(depositUsdcAtoms),
    capabilities: ALL_TRADER_CAPABILITIES(),
  };
  ctx.fixture.actors.push(fixtureActor);
  return { ...fixtureActor };
};

export const addPdaTraderOp = async (
  ctx: LocalnetContextInternals,
  authority: Address,
  depositUsdcAtoms: bigint
): Promise<FixtureActor> => {
  const a = contextAddresses(ctx);
  const trader = await getPhoenixTraderAddress(
    authority as Authority,
    0,
    0,
    a.programAddress
  );
  const existing = ctx.vm.getAccount(trader);
  if (
    (existing && "data" in existing) ||
    ctx.fixture.actors.some((actor) => actor.traderAccount === trader)
  ) {
    throw new LocalnetConfigError(
      "duplicate_actor",
      `actor ${authority} already exists in the context`
    );
  }

  const payer = ctx.getSigner("payer").address as Authority;
  const fakeUsdc = ctx.fakeUsdcMint() as MintAddress;
  const collateral = ctx.phoenixCollateralMint() as MintAddress;
  const [usdcAccount, collateralAccount, createUsdcAta, createColAta] =
    await Promise.all([
      getAssociatedTokenAccountAddress(authority, fakeUsdc),
      getAssociatedTokenAccountAddress(authority, collateral),
      buildCreateAtaIdempotentIx(payer, authority, fakeUsdc),
      buildCreateAtaIdempotentIx(payer, authority, collateral),
    ]);

  await sendConfigTx(ctx, [
    createUsdcAta,
    createColAta,
    buildRegisterTraderIx({
      ...a,
      payer,
      trader: authority as Authority,
      traderAccount: trader,
      maxPositions: 128n,
      traderPdaIndex: 0,
      traderSubaccountIndex: 0,
    }),
    buildCapabilitiesIx(ctx, trader),
  ]);

  if (depositUsdcAtoms > 0n) {
    await fundPdaTraderUsdc(ctx, trader, depositUsdcAtoms);
  }

  const fixtureActor: FixtureActor = {
    name: `pda:${authority}`,
    signer: "",
    seed: "",
    pubkey: authority,
    traderAccount: trader,
    fakeUsdcTokenAccount: usdcAccount,
    phoenixTokenAccount: collateralAccount,
    subaccountIndex: 0,
    initialUsdcAtoms: Number(depositUsdcAtoms),
    phoenixDepositAtoms: Number(depositUsdcAtoms),
    capabilities: ALL_TRADER_CAPABILITIES(),
  };
  ctx.fixture.actors.push(fixtureActor);
  return { ...fixtureActor };
};

const fundPdaTraderUsdc = async (
  ctx: LocalnetContextInternals,
  destinationTrader: TraderAddress,
  amount: bigint
): Promise<void> => {
  const a = contextAddresses(ctx);
  const payer = ctx.getSigner("payer").address as Authority;
  const fakeUsdc = ctx.fakeUsdcMint() as MintAddress;
  const collateral = ctx.phoenixCollateralMint() as MintAddress;
  const funder = (ctx.registeredSignerAddress(PDA_FUNDER_SEED) ??
    (await ctx.addSigner(
      PDA_FUNDER_SEED,
      ACTOR_SOL_AIRDROP_LAMPORTS
    ))) as Authority;
  const [funderTrader, funderUsdc, funderCollateral] = await Promise.all([
    getPhoenixTraderAddress(funder, 0, 0, a.programAddress),
    getAssociatedTokenAccountAddress(funder, fakeUsdc),
    getAssociatedTokenAccountAddress(funder, collateral),
  ]);

  const existingFunder = ctx.vm.getAccount(funderTrader);
  if (!existingFunder || !("data" in existingFunder)) {
    const [createUsdcAta, createColAta] = await Promise.all([
      buildCreateAtaIdempotentIx(payer, funder, fakeUsdc),
      buildCreateAtaIdempotentIx(payer, funder, collateral),
    ]);
    await sendConfigTx(ctx, [
      createUsdcAta,
      createColAta,
      buildRegisterTraderIx({
        ...a,
        payer,
        trader: funder,
        traderAccount: funderTrader,
        maxPositions: 128n,
        traderPdaIndex: 0,
        traderSubaccountIndex: 0,
      }),
      buildCapabilitiesIx(ctx, funderTrader),
    ]);
  }

  const globalAccount = ctx.vm.getAccount(a.globalConfigurationAddress);
  if (!globalAccount || !("data" in globalAccount)) {
    throw new LocalnetConfigError(
      "missing_account",
      `account ${a.globalConfigurationAddress} is not present in LiteSVM`
    );
  }
  const global = decodeGlobalConfiguration(Uint8Array.from(globalAccount.data));
  const oldCooldown = global.depositCooldownPeriodInSlots;
  const riskAdmin = ExchangeAdminBuilder.withAddresses(
    global.currentAuthorities.riskAuthority,
    a
  );

  const gti = ctx.fixture.addresses.globalTraderIndex.map((k) =>
    address(k)
  ) as GlobalTraderIndexAddressArray;
  const atb = ctx.fixture.addresses.activeTraderBuffer.map((k) =>
    address(k)
  ) as ActiveTraderBufferAddressArray;

  const ixs: SdkLocalnetInstruction[] = [
    buildSplMintToIx(fakeUsdc, funderUsdc, payer, amount),
    buildEmberDepositIx({
      owner: funder,
      inputMint: fakeUsdc,
      outputMint: collateral,
      inputTokenAccount: funderUsdc as TokenAccountAddress,
      outputTokenAccount: funderCollateral as TokenAccountAddress,
      emberState: address(
        ctx.fixture.addresses.emberState
      ) as EmberStateAddress,
      emberVault: address(
        ctx.fixture.addresses.emberVault
      ) as EmberVaultAddress,
      amount,
    }),
    buildDepositFundsIx({
      ...a,
      trader: funder,
      traderAccount: funderTrader,
      mint: collateral,
      globalVault: address(
        ctx.fixture.addresses.globalVault
      ) as GlobalVaultAddress,
      traderTokenAccount: funderCollateral as TokenAccountAddress,
      globalTraderIndex: gti,
      activeTraderBuffer: atb,
      amount,
    }),
  ];

  if (oldCooldown > 0n) {
    ixs.push(
      riskAdmin.updateWithdrawalParameters(global.withdrawQueueKey, {
        depositCooldownPeriodInSlots: 0n,
      })
    );
  }
  ixs.push(
    buildTransferCollateralIx({
      ...a,
      trader: funder,
      srcTraderAccount: funderTrader,
      dstTraderAccount: destinationTrader,
      perpAssetMap: address(
        ctx.fixture.addresses.perpAssetMap
      ) as PerpAssetMapAddress,
      globalTraderIndex: gti,
      activeTraderBuffer: atb,
      amount,
    })
  );
  if (oldCooldown > 0n) {
    ixs.push(
      riskAdmin.updateWithdrawalParameters(global.withdrawQueueKey, {
        depositCooldownPeriodInSlots: oldCooldown,
      })
    );
  }
  await sendConfigTx(ctx, ixs);
};
