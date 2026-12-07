import { address, type Address } from "@solana/kit";
import { decodeConditionalOrderCollection } from "@/accounts";
import type { PhoenixInstructionAddresses } from "@/core/constants";
import {
  CommodityMarketState,
  ConfigError,
  ExchangeAdminBuilder,
  type CommodityStateUpdate,
  type MarketAccounts,
  type TraderFeeOverrides,
} from "@/core/ixBuilders/Admin";
import {
  buildExecuteConditionalOrdersIx,
  buildPingConditionalOrdersIx,
  type ConditionalOrderKeeperAccounts,
} from "@/core/ixBuilders/ConditionalOrderKeeper";
import { buildCreateConditionalOrdersAccountIx } from "@/core/ixBuilders/CreateConditionalOrdersAccount";
import { buildPlacePositionConditionalOrderIx } from "@/core/ixBuilders/PlacePositionConditionalOrder";
import { getPhoenixConditionalOrdersAddress } from "@/pdas";
import {
  Direction,
  Side,
  StopLossOrderKind,
  ticks,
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
  type TriggerOrderParams,
} from "@/primitives";
import { priceUsdToTicksWithMarketParams } from "@/units";
import { readLocalnetMetadata } from "./configurationOps";
import { LocalnetTransactionError, TradingError } from "./errors";
import type { FixtureActor } from "./fixture";
import { positionOp } from "./tradingOps";
import type { SdkLocalnetInstruction, SentTransaction } from "./transactions";
import { TICKS_UPPER_BOUND, type LocalnetContextInternals } from "./types";

const MAX_I64 = 0x7fff_ffff_ffff_ffffn;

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

const scenarioAdmin = (
  ctx: LocalnetContextInternals,
  authority: Address
): ExchangeAdminBuilder =>
  ExchangeAdminBuilder.withAddresses(authority, contextAddresses(ctx));

const buildScenarioConfigInstruction = async <T>(
  build: () => T | Promise<T>
): Promise<T> => {
  try {
    return await build();
  } catch (error) {
    if (error instanceof ConfigError) {
      throw new TradingError("configuration", error.message, { cause: error });
    }
    throw error;
  }
};

const sendScenarioAs = async (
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

const sendScenario = async (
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

export const setTraderFeesOp = async (
  ctx: LocalnetContextInternals,
  actor: FixtureActor,
  fees: TraderFeeOverrides
): Promise<SentTransaction> => {
  const metadata = await readLocalnetMetadata(ctx, false);
  const admin = scenarioAdmin(
    ctx,
    metadata.keys.currentAuthorities.marketAuthority
  );
  const ix = await buildScenarioConfigInstruction(() =>
    admin.updateTraderFees(
      address(actor.traderAccount),
      metadata.keys.globalTraderIndex,
      fees
    )
  );
  return sendScenarioAs(ctx, [ix], "payer");
};

const setCommodityStateOp = async (
  ctx: LocalnetContextInternals,
  symbol: string,
  update: CommodityStateUpdate
): Promise<SentTransaction> => {
  const metadata = await readLocalnetMetadata(ctx, false);
  const market = metadata.getMarket(symbol);
  if (!market) {
    throw new TradingError(
      "missing_market",
      `market ${symbol} is not present in the exchange`
    );
  }
  const admin = scenarioAdmin(
    ctx,
    metadata.keys.currentAuthorities.marketAuthority
  );
  const accounts: MarketAccounts = {
    perpAssetMap: metadata.keys.perpAssetMap,
    orderbook: market.marketPubkey,
  };
  const ix = await buildScenarioConfigInstruction(() =>
    admin.updateCommodityMarketState(
      accounts,
      metadata.keys.globalTraderIndex,
      metadata.keys.activeTraderBuffer,
      update
    )
  );
  return sendScenarioAs(ctx, [ix], "payer");
};

export const setAfterHoursOp = async (
  ctx: LocalnetContextInternals,
  symbol: string,
  indexPriceUsd: number,
  expiryTimestamp: bigint
): Promise<SentTransaction> => {
  const metadata = await readLocalnetMetadata(ctx, false);
  const params = metadata.getMarketParams(symbol);
  if (!params) {
    throw new TradingError(
      "missing_market",
      `market ${symbol} is not present in the exchange`
    );
  }
  const priceTicks = priceUsdToTicksWithMarketParams(indexPriceUsd, params);
  return setCommodityStateOp(ctx, symbol, {
    state: CommodityMarketState.AfterHours,
    lastKnownIndexPrice: priceTicks,
    lastIndexExpiryTimestamp: expiryTimestamp,
    emaPeriodSlots: null,
  });
};

export const setReopenOp = async (
  ctx: LocalnetContextInternals,
  symbol: string
): Promise<SentTransaction> =>
  setCommodityStateOp(ctx, symbol, {
    state: CommodityMarketState.Reopen,
    lastKnownIndexPrice: null,
    lastIndexExpiryTimestamp: 0n,
    emaPeriodSlots: null,
  });

export const setOpenOp = async (
  ctx: LocalnetContextInternals,
  symbol: string
): Promise<SentTransaction> =>
  setCommodityStateOp(ctx, symbol, {
    state: CommodityMarketState.Active,
    lastKnownIndexPrice: null,
    lastIndexExpiryTimestamp: 0n,
    emaPeriodSlots: null,
  });

export const setAfterHoursRadiusBpsOp = async (
  ctx: LocalnetContextInternals,
  symbol: string,
  bps: bigint
): Promise<SentTransaction> => {
  const metadata = await readLocalnetMetadata(ctx, false);
  const admin = scenarioAdmin(
    ctx,
    metadata.keys.currentAuthorities.riskAuthority
  );
  const ix = await buildScenarioConfigInstruction(() =>
    admin.updateAfterHoursRadius(metadata.keys.perpAssetMap, symbol, bps)
  );
  return sendScenarioAs(ctx, [ix], "payer");
};

export const forceCancelAfterHoursOp = async (
  ctx: LocalnetContextInternals,
  trader: FixtureActor,
  symbol: string,
  keeper: FixtureActor
): Promise<SentTransaction> => {
  const metadata = await readLocalnetMetadata(ctx, false);
  const market = metadata.getMarket(symbol);
  if (!market) {
    throw new TradingError(
      "missing_market",
      `market ${symbol} is not present in the exchange`
    );
  }
  const admin = scenarioAdmin(ctx, address(keeper.pubkey));
  const ix = await buildScenarioConfigInstruction(() =>
    admin.forceCancelAfterHours(
      {
        perpAssetMap: metadata.keys.perpAssetMap,
        orderbook: market.marketPubkey,
      },
      address(trader.traderAccount),
      metadata.keys.globalTraderIndex,
      metadata.keys.activeTraderBuffer
    )
  );
  return sendScenario(ctx, [ix], keeper);
};

export const advanceTimeOp = (
  ctx: LocalnetContextInternals,
  seconds: bigint
): void => {
  if (seconds < 0n || seconds > MAX_I64) {
    throw new TradingError(
      "invalid_input",
      "time increment must be a non-negative i64"
    );
  }
  const clock = ctx.vm.getClock();
  const next = clock.unixTimestamp + seconds;
  if (next > MAX_I64) {
    throw new TradingError("invalid_input", "clock timestamp overflow");
  }
  clock.unixTimestamp = next;
  ctx.vm.setClock(clock);
};

export const createConditionalOrdersAccountOp = async (
  ctx: LocalnetContextInternals,
  actor: FixtureActor
): Promise<SentTransaction> => {
  const a = contextAddresses(ctx);
  const traderAccount = address(actor.traderAccount) as TraderAddress;
  const traderConditionalOrders = await getPhoenixConditionalOrdersAddress({
    traderAccount,
    phoenixProgramAddress: a.programAddress,
  });
  const ix = buildCreateConditionalOrdersAccountIx({
    ...a,
    payer: ctx.getSigner("payer").address as Authority,
    traderWallet: address(actor.pubkey) as Authority,
    traderAccount,
    traderConditionalOrders,
    capacity: 16,
  });
  return sendScenarioAs(ctx, [ix], "payer");
};

export const placePositionTriggerOp = async (
  ctx: LocalnetContextInternals,
  actor: FixtureActor,
  symbol: string,
  triggerUsd: number,
  takeProfit: boolean
): Promise<SentTransaction> => {
  const position = await positionOp(ctx, actor, symbol);
  if (position.baseLots === 0n) {
    throw new TradingError(
      "invalid_input",
      "conditional order requires an open position"
    );
  }
  const isLong = position.baseLots > 0n;
  const greater = isLong === takeProfit;
  const direction = greater ? Direction.GreaterThan : Direction.LessThan;
  const side = isLong ? Side.Ask : Side.Bid;
  const metadata = await readLocalnetMetadata(ctx, false);
  const market = metadata.getMarket(symbol);
  const params = metadata.getMarketParams(symbol);
  if (!market || !params) {
    throw new TradingError(
      "missing_market",
      `market ${symbol} is not present in the exchange`
    );
  }
  const triggerTicks = priceUsdToTicksWithMarketParams(triggerUsd, params);
  const trigger: TriggerOrderParams = {
    triggerDirection: direction,
    tradeSide: side,
    orderKind: StopLossOrderKind.IOC,
    triggerPrice: triggerTicks,
    executionPrice: ticks(isLong ? 1n : TICKS_UPPER_BOUND),
  };
  const a = contextAddresses(ctx);
  const traderAccount = address(actor.traderAccount) as TraderAddress;
  const traderConditionalOrders = await getPhoenixConditionalOrdersAddress({
    traderAccount,
    phoenixProgramAddress: a.programAddress,
  });
  const ix = buildPlacePositionConditionalOrderIx({
    ...a,
    payer: ctx.getSigner("payer").address as Authority,
    traderWallet: address(actor.pubkey) as Authority,
    traderAccount,
    traderConditionalOrders,
    perpAssetMap: metadata.keys.perpAssetMap as PerpAssetMapAddress,
    orderbook: market.marketPubkey as MarketAddress,
    splineCollection: market.splinePubkey as SplineCollectionAddress,
    globalTraderIndex: [
      ...metadata.keys.globalTraderIndex,
    ] as GlobalTraderIndexAddressArray,
    activeTraderBuffer: [
      ...metadata.keys.activeTraderBuffer,
    ] as ActiveTraderBufferAddressArray,
    assetId: market.assetId,
    greaterTriggerOrder: greater ? trigger : null,
    lessTriggerOrder: greater ? null : trigger,
    sizeBaseLots: null,
    sizePercent: 100,
  });
  return sendScenarioAs(ctx, [ix], "payer");
};

const conditionalOrderKeeperAccounts = async (
  ctx: LocalnetContextInternals,
  actor: FixtureActor,
  symbol: string
): Promise<ConditionalOrderKeeperAccounts> => {
  const metadata = await readLocalnetMetadata(ctx, false);
  const market = metadata.getMarket(symbol);
  if (!market) {
    throw new TradingError(
      "missing_market",
      `market ${symbol} is not present in the exchange`
    );
  }
  const a = contextAddresses(ctx);
  return {
    ...a,
    signer: ctx.getSigner("stop-loss-executor").address as Authority,
    marketAuthority: metadata.keys.currentAuthorities
      .marketAuthority as Authority,
    traderAccount: address(actor.traderAccount) as TraderAddress,
    perpAssetMap: metadata.keys.perpAssetMap as PerpAssetMapAddress,
    orderbook: market.marketPubkey as MarketAddress,
    globalTraderIndex: [
      ...metadata.keys.globalTraderIndex,
    ] as GlobalTraderIndexAddressArray,
    activeTraderBuffer: [
      ...metadata.keys.activeTraderBuffer,
    ] as ActiveTraderBufferAddressArray,
  };
};

export const executeConditionalOrdersOp = async (
  ctx: LocalnetContextInternals,
  actor: FixtureActor,
  symbol: string
): Promise<SentTransaction> => {
  const position = await positionOp(ctx, actor, symbol);
  const a = contextAddresses(ctx);
  const traderAccount = address(actor.traderAccount) as TraderAddress;
  const conditionalKey = await getPhoenixConditionalOrdersAddress({
    traderAccount,
    phoenixProgramAddress: a.programAddress,
  });
  const account = ctx.vm.getAccount(conditionalKey);
  if (!account || !("data" in account)) {
    throw new TradingError(
      "missing_account",
      `account ${conditionalKey} is not present in LiteSVM`
    );
  }
  const collection = decodeConditionalOrderCollection(
    Uint8Array.from(account.data)
  );
  const accounts = await conditionalOrderKeeperAccounts(ctx, actor, symbol);
  const ixs: SdkLocalnetInstruction[] = [
    await buildPingConditionalOrdersIx(accounts),
  ];
  outer: for (let index = 0; index < collection.orders.length; index++) {
    const order = collection.orders[index];
    if (order.assetId !== position.assetId || !order.isActive) {
      continue;
    }
    const candidates: ReadonlyArray<
      readonly [typeof order.greaterTriggerOrder, Direction]
    > = [
      [order.greaterTriggerOrder, Direction.GreaterThan],
      [order.lessTriggerOrder, Direction.LessThan],
    ];
    for (const [trigger, direction] of candidates) {
      const crossed =
        direction === Direction.GreaterThan
          ? position.markPriceTicks >= trigger.triggerPrice
          : position.markPriceTicks <= trigger.triggerPrice;
      if (trigger.isActive && crossed) {
        if (index > 255) {
          throw new TradingError(
            "invalid_input",
            "conditional order index exceeds u8"
          );
        }
        ixs.push(
          await buildExecuteConditionalOrdersIx(accounts, index, direction)
        );
        break outer;
      }
    }
  }
  if (ixs.length === 1) {
    throw new TradingError(
      "invalid_input",
      "no conditional order trigger crossed"
    );
  }
  return sendScenarioAs(ctx, ixs, "stop-loss-executor");
};

export const pingConditionalOrdersOp = async (
  ctx: LocalnetContextInternals,
  actor: FixtureActor,
  symbol: string
): Promise<SentTransaction> => {
  const accounts = await conditionalOrderKeeperAccounts(ctx, actor, symbol);
  const ping = await buildPingConditionalOrdersIx(accounts);
  return sendScenarioAs(ctx, [ping], "stop-loss-executor");
};

export const executeConditionalOrderUncheckedOp = async (
  ctx: LocalnetContextInternals,
  actor: FixtureActor,
  symbol: string,
  index: number,
  direction: Direction
): Promise<SentTransaction> => {
  const accounts = await conditionalOrderKeeperAccounts(ctx, actor, symbol);
  const execute = await buildExecuteConditionalOrdersIx(
    accounts,
    index,
    direction
  );
  return sendScenarioAs(ctx, [execute], "stop-loss-executor");
};

export const executeConditionalOrderOp = async (
  ctx: LocalnetContextInternals,
  actor: FixtureActor,
  symbol: string,
  index: number,
  direction: Direction
): Promise<SentTransaction> => {
  const accounts = await conditionalOrderKeeperAccounts(ctx, actor, symbol);
  const [ping, execute] = await Promise.all([
    buildPingConditionalOrdersIx(accounts),
    buildExecuteConditionalOrdersIx(accounts, index, direction),
  ]);
  return sendScenarioAs(ctx, [ping, execute], "stop-loss-executor");
};
