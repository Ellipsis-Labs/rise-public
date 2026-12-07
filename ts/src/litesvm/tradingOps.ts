import {
  AccountRole,
  address,
  getBase58Decoder,
  type Address,
} from "@solana/kit";
import { decodeTrader } from "@/accounts";
import type { PhoenixInstructionAddresses } from "@/core/constants";
import { buildCancelAllIx } from "@/core/ixBuilders/CancelAll";
import { buildDelegateTraderIx } from "@/core/ixBuilders/DelegateTrader";
import { buildPlaceLimitOrderIx } from "@/core/ixBuilders/PlaceLimitOrder";
import { buildPlaceMarketOrderIx } from "@/core/ixBuilders/PlaceMarketOrder";
import { buildPlacePostOnlyOrderIx } from "@/core/ixBuilders/PlacePostOnlyOrder";
import { buildRegisterTraderIx } from "@/core/ixBuilders/RegisterTrader";
import { buildSyncParentToChildIx } from "@/core/ixBuilders/SyncParentToChild";
import { buildTransferCollateralIx } from "@/core/ixBuilders/TransferCollateral";
import { buildProxyInstructionIx } from "@/flight";
import {
  buildHawkeyeViewMarginForAssetIx,
  buildHawkeyeViewMarginIx,
  decodeHawkeyeReturnData,
  HAWKEYE_PROGRAM_ADDRESS,
  type HawkeyeAssetReturn,
  type HawkeyeMarginReturn,
  type HawkeyeReturnData,
  type HawkeyeTraderViewAccounts,
} from "@/hawkeye";
import { getPhoenixTraderAddress } from "@/pdas";
import type { Side } from "@/primitives";
import {
  baseLots,
  OrderFlags,
  quoteLots,
  SelfTradeBehavior,
  type ActiveTraderBufferAddressArray,
  type Authority,
  type GlobalConfigurationAddress,
  type GlobalTraderIndexAddressArray,
  type LogAuthorityAddress,
  type MarketAddress,
  type PerpAssetMapAddress,
  type PhoenixProgramAddress,
  type SplineCollectionAddress,
  type TraderAddress,
} from "@/primitives";
import {
  baseUnitsToBaseLotsWithMarketParams,
  orderPriceUsdToTicksWithMarketParams,
  usdToQuoteLots,
} from "@/units";
import { readLocalnetMetadata } from "./configurationOps";
import { LocalnetTransactionError, TradingError } from "./errors";
import type { FixtureActor } from "./fixture";
import type { SdkLocalnetInstruction, SentTransaction } from "./transactions";
import type {
  LocalnetContextInternals,
  OrderOptions,
  OrderSize,
} from "./types";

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

const resolveOrderFlags = (options: OrderOptions): OrderFlags => {
  if (options.orderFlags !== undefined) {
    return options.orderFlags;
  }
  return options.reduceOnly ? OrderFlags.ReduceOnly : OrderFlags.None;
};

const isWritableRole = (role: AccountRole): boolean =>
  role === AccountRole.WRITABLE || role === AccountRole.WRITABLE_SIGNER;

const isSignerRole = (role: AccountRole): boolean =>
  role === AccountRole.READONLY_SIGNER || role === AccountRole.WRITABLE_SIGNER;

const sendTrading = async (
  ctx: LocalnetContextInternals,
  instructions: readonly SdkLocalnetInstruction[],
  feePayerSeed: string
): Promise<SentTransaction> => {
  try {
    return await ctx.trySendAs(instructions, feePayerSeed);
  } catch (error) {
    if (error instanceof LocalnetTransactionError) {
      throw TradingError.fromTransaction(error);
    }
    throw error;
  }
};

const sendTradingAsActor = async (
  ctx: LocalnetContextInternals,
  instructions: readonly SdkLocalnetInstruction[],
  actor: FixtureActor
): Promise<SentTransaction> => {
  try {
    return await ctx.trySend(instructions, actor);
  } catch (error) {
    if (error instanceof LocalnetTransactionError) {
      throw TradingError.fromTransaction(error);
    }
    throw error;
  }
};

export const limitOrderWithOp = async (
  ctx: LocalnetContextInternals,
  actor: FixtureActor,
  symbol: string,
  side: Side,
  size: OrderSize,
  priceUsd: number,
  options: OrderOptions = {}
): Promise<SdkLocalnetInstruction> => {
  if (
    options.postOnly !== undefined &&
    options.selfTradeBehavior !== undefined
  ) {
    throw new TradingError(
      "invalid_input",
      "postOnly is incompatible with selfTradeBehavior"
    );
  }
  const signer = (options.signer ?? address(actor.pubkey)) as Authority;
  const metadata = await readLocalnetMetadata(ctx, false);
  const market = metadata.getMarket(symbol);
  const params = metadata.getMarketParams(symbol);
  if (!market || !params) {
    throw new TradingError(
      "missing_market",
      `market ${symbol} is not present in the exchange`
    );
  }
  const lots =
    size.kind === "baseUnits"
      ? baseUnitsToBaseLotsWithMarketParams(size.value, params)
      : size.value;
  if (lots === 0n) {
    throw new TradingError("invalid_input", "size is below one base lot");
  }
  const priceInTicks = orderPriceUsdToTicksWithMarketParams(
    priceUsd,
    params,
    side
  );
  const a = contextAddresses(ctx);
  const orderFlags = resolveOrderFlags(options);
  const common = {
    ...a,
    trader: signer,
    traderAccount: address(actor.traderAccount) as TraderAddress,
    perpAssetMap: metadata.keys.perpAssetMap as PerpAssetMapAddress,
    orderbook: market.marketPubkey as MarketAddress,
    splineCollection: market.splinePubkey as SplineCollectionAddress,
    globalTraderIndex: [
      ...metadata.keys.globalTraderIndex,
    ] as GlobalTraderIndexAddressArray,
    activeTraderBuffer: [
      ...metadata.keys.activeTraderBuffer,
    ] as ActiveTraderBufferAddressArray,
  };
  if (options.postOnly !== undefined) {
    return buildPlacePostOnlyOrderIx({
      ...common,
      orderPacket: {
        side,
        priceInTicks,
        numBaseLots: baseLots(lots),
        clientOrderId: options.clientOrderId ?? 0n,
        slide: options.postOnly,
        lastValidSlot: options.lastValidSlot ?? null,
        orderFlags,
        cancelExisting: options.cancelExisting ?? false,
      },
    });
  }
  return buildPlaceLimitOrderIx({
    ...common,
    orderPacket: {
      side,
      priceInTicks,
      numBaseLots: baseLots(lots),
      selfTradeBehavior: options.selfTradeBehavior ?? SelfTradeBehavior.Abort,
      matchLimit: null,
      clientOrderId: options.clientOrderId ?? 0n,
      lastValidSlot: options.lastValidSlot ?? null,
      orderFlags,
      cancelExisting: options.cancelExisting ?? false,
    },
  });
};

export const marketOrderWithOp = async (
  ctx: LocalnetContextInternals,
  actor: FixtureActor,
  symbol: string,
  side: Side,
  size: OrderSize,
  priceUsd: number,
  options: OrderOptions = {}
): Promise<SdkLocalnetInstruction> => {
  if (options.postOnly !== undefined) {
    throw new TradingError(
      "invalid_input",
      "postOnly applies only to limit orders"
    );
  }
  const signer = (options.signer ?? address(actor.pubkey)) as Authority;
  const metadata = await readLocalnetMetadata(ctx, false);
  const market = metadata.getMarket(symbol);
  const params = metadata.getMarketParams(symbol);
  if (!market || !params) {
    throw new TradingError(
      "missing_market",
      `market ${symbol} is not present in the exchange`
    );
  }
  const lots =
    size.kind === "baseUnits"
      ? baseUnitsToBaseLotsWithMarketParams(size.value, params)
      : size.value;
  if (lots === 0n) {
    throw new TradingError("invalid_input", "size is below one base lot");
  }
  const priceInTicks = orderPriceUsdToTicksWithMarketParams(
    priceUsd,
    params,
    side
  );
  const a = contextAddresses(ctx);
  return buildPlaceMarketOrderIx({
    ...a,
    trader: signer,
    traderAccount: address(actor.traderAccount) as TraderAddress,
    perpAssetMap: metadata.keys.perpAssetMap as PerpAssetMapAddress,
    orderbook: market.marketPubkey as MarketAddress,
    splineCollection: market.splinePubkey as SplineCollectionAddress,
    globalTraderIndex: [
      ...metadata.keys.globalTraderIndex,
    ] as GlobalTraderIndexAddressArray,
    activeTraderBuffer: [
      ...metadata.keys.activeTraderBuffer,
    ] as ActiveTraderBufferAddressArray,
    orderPacket: {
      side,
      priceInTicks,
      numBaseLots: baseLots(lots),
      numQuoteLots: null,
      minBaseLotsToFill: baseLots(options.minBaseLotsToFill ?? 1n),
      minQuoteLotsToFill: quoteLots(0n),
      selfTradeBehavior: options.selfTradeBehavior ?? SelfTradeBehavior.Abort,
      matchLimit: null,
      clientOrderId: options.clientOrderId ?? 0n,
      lastValidSlot: options.lastValidSlot ?? null,
      orderFlags: resolveOrderFlags(options),
      cancelExisting: options.cancelExisting ?? false,
    },
  });
};

export const cancelAllAsOp = async (
  ctx: LocalnetContextInternals,
  signer: Address,
  actor: FixtureActor,
  symbol: string
): Promise<SdkLocalnetInstruction> => {
  const metadata = await readLocalnetMetadata(ctx, false);
  const market = metadata.getMarket(symbol);
  if (!market) {
    throw new TradingError(
      "missing_market",
      `market ${symbol} is not present in the exchange`
    );
  }
  const a = contextAddresses(ctx);
  return buildCancelAllIx({
    ...a,
    traderWallet: signer as Authority,
    traderAccount: address(actor.traderAccount) as TraderAddress,
    perpAssetMap: metadata.keys.perpAssetMap as PerpAssetMapAddress,
    orderbook: market.marketPubkey as MarketAddress,
    splineCollection: market.splinePubkey as SplineCollectionAddress,
    globalTraderIndex: [
      ...metadata.keys.globalTraderIndex,
    ] as GlobalTraderIndexAddressArray,
    activeTraderBuffer: [
      ...metadata.keys.activeTraderBuffer,
    ] as ActiveTraderBufferAddressArray,
  });
};

export const withBuilderFeeOverrideOp = async (
  ctx: LocalnetContextInternals,
  builder: FixtureActor,
  instruction: SdkLocalnetInstruction,
  feeBpsOverride?: bigint
): Promise<SdkLocalnetInstruction> => {
  const program = address(
    ctx.fixture.programs.phoenixEternal
  ) as PhoenixProgramAddress;
  const ixProgram = String(instruction.programAddress ?? "");
  if (ixProgram !== program) {
    throw new TradingError(
      "invalid_input",
      "Flight requires a Phoenix instruction"
    );
  }
  let matchedSignerAndOwner: readonly [Address, Address] | null = null;
  for (const meta of instruction.accounts) {
    if (!isWritableRole(meta.role)) {
      continue;
    }
    const account = ctx.vm.getAccount(meta.address);
    if (
      !account ||
      !("data" in account) ||
      account.programAddress !== program
    ) {
      continue;
    }
    let trader;
    try {
      trader = decodeTrader(Uint8Array.from(account.data));
    } catch {
      continue;
    }
    const owner = trader.authority;
    const positionAuthority = trader.positionAuthority;
    const signerMeta = instruction.accounts.find(
      (candidate) =>
        isSignerRole(candidate.role) &&
        (candidate.address === owner || candidate.address === positionAuthority)
    );
    if (signerMeta) {
      matchedSignerAndOwner = [signerMeta.address, owner];
      break;
    }
  }
  if (!matchedSignerAndOwner) {
    throw new TradingError(
      "invalid_input",
      "instruction has no trader with an owner or position-authority signer"
    );
  }
  const [traderWallet, owner] = matchedSignerAndOwner;
  let rootAuthority: Authority | undefined;
  if (traderWallet !== owner) {
    const metadata = await readLocalnetMetadata(ctx, false);
    rootAuthority = metadata.keys.currentAuthorities.rootAuthority as Authority;
  }
  return buildProxyInstructionIx({
    phoenixProgramAddress: program,
    builderAuthority: address(builder.pubkey) as Authority,
    builderTraderAccount: address(builder.traderAccount) as TraderAddress,
    traderWallet: traderWallet as Authority,
    innerInstruction: {
      programAddress: program,
      accounts: instruction.accounts,
      data: instruction.data,
    },
    ...(rootAuthority !== undefined ? { rootAuthority } : {}),
    ...(feeBpsOverride !== undefined ? { feeBpsOverride } : {}),
  });
};

export const delegatePositionAuthorityOp = async (
  ctx: LocalnetContextInternals,
  actor: FixtureActor,
  positionAuthority: Address
): Promise<SentTransaction> => {
  const a = contextAddresses(ctx);
  const ix = buildDelegateTraderIx({
    ...a,
    traderWallet: address(actor.pubkey) as Authority,
    traderAccount: address(actor.traderAccount) as TraderAddress,
    newPositionAuthority: positionAuthority,
  });
  return sendTradingAsActor(ctx, [ix], actor);
};

export const openFundedChildOp = async (
  ctx: LocalnetContextInternals,
  parent: FixtureActor,
  subaccountIndex: number,
  collateralUsd: number
): Promise<FixtureActor> => {
  if (parent.subaccountIndex !== 0 || subaccountIndex === 0) {
    throw new TradingError(
      "invalid_input",
      "requires a cross-margin parent and nonzero child index"
    );
  }
  const amount = usdToQuoteLots(collateralUsd);
  if (amount === 0n) {
    throw new TradingError("invalid_input", "child funding must be positive");
  }
  const wallet = address(parent.pubkey) as Authority;
  const parentKey = address(parent.traderAccount) as TraderAddress;
  const a = contextAddresses(ctx);
  const parentAccount = ctx.vm.getAccount(parentKey);
  if (!parentAccount || !("data" in parentAccount)) {
    throw new TradingError(
      "missing_account",
      `account ${parentKey} is not present in LiteSVM`
    );
  }
  const parentTrader = decodeTrader(Uint8Array.from(parentAccount.data));
  const pdaIndex = parentTrader.traderPdaIndex;
  const childKey = await getPhoenixTraderAddress(
    wallet,
    pdaIndex,
    subaccountIndex,
    a.programAddress
  );
  const metadata = await readLocalnetMetadata(ctx, false);
  const gti = [
    ...metadata.keys.globalTraderIndex,
  ] as GlobalTraderIndexAddressArray;
  const atb = [
    ...metadata.keys.activeTraderBuffer,
  ] as ActiveTraderBufferAddressArray;
  const ixs: SdkLocalnetInstruction[] = [
    buildRegisterTraderIx({
      ...a,
      payer: ctx.getSigner("payer").address as Authority,
      trader: wallet,
      traderAccount: childKey,
      maxPositions: 1n,
      traderPdaIndex: pdaIndex,
      traderSubaccountIndex: subaccountIndex,
      disableCollateralSweep: true,
    }),
    buildSyncParentToChildIx({
      ...a,
      traderWallet: wallet,
      parentTraderAccount: parentKey,
      childTraderAccount: childKey,
      globalTraderIndex: gti,
    }),
    buildTransferCollateralIx({
      ...a,
      trader: wallet,
      srcTraderAccount: parentKey,
      dstTraderAccount: childKey,
      perpAssetMap: metadata.keys.perpAssetMap as PerpAssetMapAddress,
      globalTraderIndex: gti,
      activeTraderBuffer: atb,
      amount,
    }),
  ];
  await sendTrading(ctx, ixs, "payer");
  return {
    ...parent,
    name: `${parent.name}:${subaccountIndex}`,
    traderAccount: childKey,
    subaccountIndex,
    initialUsdcAtoms: 0,
    phoenixDepositAtoms: Number(amount),
  };
};

const traderViewAccounts = async (
  ctx: LocalnetContextInternals,
  actor: FixtureActor
): Promise<HawkeyeTraderViewAccounts> => {
  const metadata = await readLocalnetMetadata(ctx, false);
  return {
    phoenixProgramAddress: address(
      ctx.fixture.programs.phoenixEternal
    ) as PhoenixProgramAddress,
    globalConfigurationAddress: metadata.keys
      .globalConfig as GlobalConfigurationAddress,
    globalTraderIndex: [
      ...metadata.keys.globalTraderIndex,
    ] as GlobalTraderIndexAddressArray,
    activeTraderBuffer: [
      ...metadata.keys.activeTraderBuffer,
    ] as ActiveTraderBufferAddressArray,
    perpAssetMap: metadata.keys.perpAssetMap as PerpAssetMapAddress,
    traderAccount: address(actor.traderAccount) as TraderAddress,
  };
};

const decodeHawkeyeView = (result: SentTransaction): HawkeyeReturnData => {
  const returnData = result.metadata.returnData();
  const programIdBytes = returnData.programId();
  const programId = getBase58Decoder().decode(programIdBytes);
  if (programId !== HAWKEYE_PROGRAM_ADDRESS) {
    throw new TradingError("invalid_input", "missing Hawkeye return data");
  }
  return decodeHawkeyeReturnData(new Uint8Array(returnData.data()));
};

export const marginOp = async (
  ctx: LocalnetContextInternals,
  actor: FixtureActor
): Promise<HawkeyeMarginReturn> => {
  const ix = buildHawkeyeViewMarginIx(await traderViewAccounts(ctx, actor));
  const result = await sendTrading(ctx, [ix], "payer");
  const decoded = decodeHawkeyeView(result);
  if (decoded.kind !== "view_margin") {
    throw new TradingError("invalid_input", "unexpected Hawkeye return kind");
  }
  return decoded;
};

export const positionOp = async (
  ctx: LocalnetContextInternals,
  actor: FixtureActor,
  symbol: string
): Promise<HawkeyeAssetReturn> => {
  const metadata = await readLocalnetMetadata(ctx, false);
  const market = metadata.getMarket(symbol);
  if (!market) {
    throw new TradingError(
      "missing_market",
      `market ${symbol} is not present in the exchange`
    );
  }
  const ix = buildHawkeyeViewMarginForAssetIx({
    ...(await traderViewAccounts(ctx, actor)),
    assetId: market.assetId,
  });
  const result = await sendTrading(ctx, [ix], "payer");
  const decoded = decodeHawkeyeView(result);
  if (decoded.kind !== "view_margin_for_asset") {
    throw new TradingError("invalid_input", "unexpected Hawkeye return kind");
  }
  return decoded;
};
