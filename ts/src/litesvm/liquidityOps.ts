import { address } from "@solana/kit";
import { decodeSplineCollection } from "@/accounts";
import type { PhoenixInstructionAddresses } from "@/core/constants";
import {
  AdminMarketStatus,
  ExchangeAdminBuilder,
  type MarketAccounts,
} from "@/core/ixBuilders/Admin";
import { buildCancelAllIx } from "@/core/ixBuilders/CancelAll";
import { buildPlacePostOnlyOrderIx } from "@/core/ixBuilders/PlacePostOnlyOrder";
import {
  buildUpdateSplineParametersWithOrderingIx,
  buildUpdateSplinePriceIx,
  type SplineUpdateAccounts,
} from "@/core/ixBuilders/Spline";
import {
  OrderFlags,
  Side,
  baseLots,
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
} from "@/units";
import { readLocalnetMetadata } from "./configurationOps";
import { LocalnetLiquidityError, LocalnetTransactionError } from "./errors";
import {
  decodeFixtureInstruction,
  fixturePriceToTicks,
  markAndSpotOracleUpdate,
  type FixtureActor,
  type FixturePrice,
} from "./fixture";
import {
  encodeOraclePriceUpdateData,
  encodeSplinePriceUpdateData,
} from "./instructions";
import type { SdkLocalnetInstruction, SentTransaction } from "./transactions";
import {
  MakerLiquidity,
  type LocalnetContextInternals,
  type SplineLiquidity,
} from "./types";

const MAX_U64 = 0xffff_ffff_ffff_ffffn;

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

const sendLiquidity = async (
  ctx: LocalnetContextInternals,
  instructions: readonly SdkLocalnetInstruction[],
  feePayerSeed: string
): Promise<SentTransaction> => {
  try {
    return await ctx.trySendAs(instructions, feePayerSeed);
  } catch (error) {
    if (error instanceof LocalnetTransactionError) {
      throw LocalnetLiquidityError.fromTransaction(error);
    }
    throw error;
  }
};

const findFixtureInstruction = (
  ctx: LocalnetContextInternals,
  transactionName: string,
  instructionName: string
): SdkLocalnetInstruction => {
  const tx = [
    ...ctx.fixture.setupTransactions,
    ...ctx.fixture.actionTemplates,
  ].find((t) => t.name === transactionName);
  const ix = tx?.instructions.find((i) => i.name === instructionName);
  if (!ix) {
    throw new LocalnetLiquidityError(
      "missing_instruction",
      `missing setup instruction ${instructionName}`
    );
  }
  return decodeFixtureInstruction(ix);
};

const splineActor = (
  ctx: LocalnetContextInternals,
  symbol: string
): FixtureActor => {
  const perMarket = `splineTrader:${symbol}`;
  const found =
    ctx.fixture.actors.find((actor) => actor.name === perMarket) ??
    ctx.fixture.actors.find((actor) => actor.name === "splineTrader");
  if (!found) {
    throw new LocalnetLiquidityError(
      "invalid",
      "market has no registered spline trader actor"
    );
  }
  return { ...found };
};

const makerPostOnlyOrder = async (
  ctx: LocalnetContextInternals,
  actor: FixtureActor,
  symbol: string,
  side: Side,
  size: number,
  priceUsd: number
): Promise<SdkLocalnetInstruction> => {
  const metadata = await readLocalnetMetadata(ctx, false);
  const market = metadata.getMarket(symbol);
  const params = metadata.getMarketParams(symbol);
  if (!market || !params) {
    throw new LocalnetLiquidityError(
      "missing_market",
      `market ${symbol} is not present in the exchange`
    );
  }
  const lots = baseUnitsToBaseLotsWithMarketParams(size, params);
  if (lots === 0n) {
    throw new LocalnetLiquidityError(
      "invalid",
      "maker size is below one base lot"
    );
  }
  const priceInTicks = orderPriceUsdToTicksWithMarketParams(
    priceUsd,
    params,
    side
  );
  const a = contextAddresses(ctx);
  return buildPlacePostOnlyOrderIx({
    ...a,
    trader: address(actor.pubkey) as Authority,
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
      clientOrderId: 0n,
      slide: true,
      lastValidSlot: null,
      orderFlags: OrderFlags.None,
      cancelExisting: false,
    },
  });
};

const makerInstructions = async (
  ctx: LocalnetContextInternals,
  symbol: string,
  priceUsd: number,
  profile: MakerLiquidity | null
): Promise<SdkLocalnetInstruction[]> => {
  const actor = ctx.getActor("orderbookTrader");
  const market = ctx.fixture.markets.find((m) => m.symbol === symbol);
  if (!market) {
    throw new LocalnetLiquidityError(
      "missing_market",
      `market ${symbol} is not present in the exchange`
    );
  }
  const a = contextAddresses(ctx);
  const ixs: SdkLocalnetInstruction[] = [
    buildCancelAllIx({
      ...a,
      traderWallet: address(actor.pubkey) as Authority,
      traderAccount: address(actor.traderAccount) as TraderAddress,
      perpAssetMap: address(
        ctx.fixture.addresses.perpAssetMap
      ) as PerpAssetMapAddress,
      orderbook: address(market.orderbook) as MarketAddress,
      splineCollection: address(market.spline) as SplineCollectionAddress,
      globalTraderIndex: ctx.fixture.addresses.globalTraderIndex.map((k) =>
        address(k)
      ) as GlobalTraderIndexAddressArray,
      activeTraderBuffer: ctx.fixture.addresses.activeTraderBuffer.map((k) =>
        address(k)
      ) as ActiveTraderBufferAddressArray,
    }),
  ];
  if (profile !== null) {
    if (profile.templateLevels !== null) {
      for (const [offset, size] of profile.templateLevels) {
        ixs.push(
          await makerPostOnlyOrder(
            ctx,
            actor,
            symbol,
            offset < 0 ? Side.Bid : Side.Ask,
            size,
            priceUsd * (1 + offset)
          )
        );
      }
      return ixs;
    }
    for (let level = 0; level < profile.levelsValue; level++) {
      const spread =
        (profile.spreadBpsValue + profile.spacingBpsValue * level) / 10_000;
      ixs.push(
        await makerPostOnlyOrder(
          ctx,
          actor,
          symbol,
          Side.Bid,
          profile.baseSizeValue,
          priceUsd * (1 - spread)
        )
      );
      ixs.push(
        await makerPostOnlyOrder(
          ctx,
          actor,
          symbol,
          Side.Ask,
          profile.baseSizeValue,
          priceUsd * (1 + spread)
        )
      );
    }
  }
  return ixs;
};

const makerOnlyInstructions = async (
  ctx: LocalnetContextInternals,
  symbol: string,
  instructions: readonly SdkLocalnetInstruction[]
): Promise<SdkLocalnetInstruction[]> => {
  const metadata = await readLocalnetMetadata(ctx, false);
  const market = metadata.getMarket(symbol);
  if (!market) {
    throw new LocalnetLiquidityError(
      "missing_market",
      `market ${symbol} is not present in the exchange`
    );
  }
  if (market.marketStatus !== "Active") {
    return [...instructions];
  }
  const admin = ExchangeAdminBuilder.withAddresses(
    metadata.keys.currentAuthorities.marketAuthority,
    contextAddresses(ctx)
  );
  const accounts: MarketAccounts = {
    perpAssetMap: metadata.keys.perpAssetMap,
    orderbook: market.marketPubkey,
  };
  // PostOnly placement still uncrosses existing spline/book quotes first.
  // Keep the whole scenario transaction non-crossing while quotes move.
  return [
    admin.setMarketStatus(accounts, AdminMarketStatus.PostOnly),
    ...instructions,
    admin.setMarketStatus(accounts, AdminMarketStatus.Active),
  ];
};

export const trackFixtureMakerLevelsOp = (
  ctx: LocalnetContextInternals
): void => {
  for (const market of ctx.fixture.markets) {
    const mid = Number(market.initialMarkPriceAtoms) / 1000;
    const rawLevels = [...market.liquidity.bids, ...market.liquidity.asks];
    const template: Array<readonly [number, number]> = [];
    let valid = true;
    for (const level of rawLevels) {
      const priceUsd = Number.parseFloat(level.priceUsd);
      const baseQty = Number.parseFloat(level.baseQuantity);
      if (!Number.isFinite(priceUsd) || !Number.isFinite(baseQty)) {
        valid = false;
        break;
      }
      template.push([priceUsd / mid - 1, baseQty]);
    }
    if (valid && template.length > 0) {
      ctx.makerLiquidity.set(
        market.symbol,
        new MakerLiquidity(50, 50, 2, 1.0, template)
      );
    }
  }
};

export const placeMakerLevelsOp = async (
  ctx: LocalnetContextInternals,
  symbol: string,
  profile?: MakerLiquidity
): Promise<SentTransaction> => {
  const resolved =
    profile ?? ctx.makerProfiles.get(symbol) ?? MakerLiquidity.default();
  resolved.validate();
  const market = ctx.fixture.markets.find((m) => m.symbol === symbol);
  if (!market) {
    throw new LocalnetLiquidityError(
      "missing_market",
      `market ${symbol} is not present in the exchange`
    );
  }
  const price = Number(market.initialMarkPriceAtoms) / 1000;
  const rawIxs = await makerInstructions(ctx, symbol, price, resolved);
  const ixs = await makerOnlyInstructions(ctx, symbol, rawIxs);
  const result = await sendLiquidity(ctx, ixs, "orderbook-trader");
  ctx.makerLiquidity.set(symbol, resolved);
  return result;
};

export const cancelMakerLevelsOp = async (
  ctx: LocalnetContextInternals,
  symbol: string
): Promise<SentTransaction> => {
  const ixs = await makerInstructions(ctx, symbol, 1.0, null);
  const result = await sendLiquidity(ctx, ixs, "orderbook-trader");
  ctx.makerLiquidity.delete(symbol);
  return result;
};

export const setSplineLiquidityOp = async (
  ctx: LocalnetContextInternals,
  symbol: string,
  profile: SplineLiquidity
): Promise<SentTransaction> => {
  const market = ctx.fixture.markets.find((m) => m.symbol === symbol);
  if (!market) {
    throw new LocalnetLiquidityError(
      "missing_market",
      `market ${symbol} is not present in the exchange`
    );
  }
  const splineKey = address(market.spline) as SplineCollectionAddress;
  const owner = splineActor(ctx, symbol);
  const ownerPubkey = address(owner.pubkey) as Authority;
  const ownerTrader = address(owner.traderAccount) as TraderAddress;
  const splineAccount = ctx.vm.getAccount(splineKey);
  if (!splineAccount || !("data" in splineAccount)) {
    throw new LocalnetLiquidityError(
      "missing_market",
      `market ${symbol} is not present in the exchange`
    );
  }
  const collection = decodeSplineCollection(
    Uint8Array.from(splineAccount.data)
  );
  const matched = collection.splines.find((s) => s.trader === ownerTrader);
  if (!matched) {
    throw new LocalnetLiquidityError(
      "invalid",
      "spline trader is not registered in spline collection"
    );
  }
  const nextSeq =
    matched.userParameterSequenceNumber < MAX_U64
      ? matched.userParameterSequenceNumber + 1n
      : MAX_U64;
  const currentMid: bigint = matched.midPrice;
  let midTicks: bigint = currentMid;
  if (midTicks === 0n) {
    const metadata = await readLocalnetMetadata(ctx, false);
    const mark = metadata.getMarket(symbol)?.markPriceTicks ?? 0n;
    if (mark > 0n) {
      midTicks = mark;
    } else {
      const computed = fixturePriceToTicks(
        { value: BigInt(market.initialMarkPriceAtoms), expo: 3 },
        BigInt(market.tickSizeInQuoteLotsPerBaseLot),
        market.baseLotDecimals,
        6
      );
      midTicks = computed > 1n ? computed : 1n;
    }
  }
  const regions = profile.tickRegions(midTicks);
  const a = contextAddresses(ctx);
  const accounts: SplineUpdateAccounts = {
    ...a,
    signer: ownerPubkey,
    traderAccount: ownerTrader,
    splineCollection: splineKey,
  };
  const ixs: SdkLocalnetInstruction[] = [
    buildUpdateSplineParametersWithOrderingIx(accounts, {
      bidRegions: [...regions],
      askRegions: [...regions],
      refreshRegions: true,
      userSequenceNumber: nextSeq,
    }),
  ];
  if (currentMid === 0n || ctx.removedSplines.has(symbol)) {
    ixs.push(
      buildUpdateSplinePriceIx(accounts, {
        newMidPrice: midTicks,
        userUpdateSlot: null,
        refreshRegions: true,
      })
    );
  }
  const result = await sendLiquidity(ctx, ixs, owner.seed);
  ctx.removedSplines.delete(symbol);
  return result;
};

export const removeSplineLiquidityOp = async (
  ctx: LocalnetContextInternals,
  symbol: string
): Promise<SentTransaction> => {
  const market = ctx.fixture.markets.find((m) => m.symbol === symbol);
  if (!market) {
    throw new LocalnetLiquidityError(
      "missing_market",
      `market ${symbol} is not present in the exchange`
    );
  }
  const splineKey = address(market.spline) as SplineCollectionAddress;
  const owner = splineActor(ctx, symbol);
  const a = contextAddresses(ctx);
  const ix = buildUpdateSplinePriceIx(
    {
      ...a,
      signer: address(owner.pubkey) as Authority,
      traderAccount: address(owner.traderAccount) as TraderAddress,
      splineCollection: splineKey,
    },
    {
      newMidPrice: 0n,
      userUpdateSlot: null,
      refreshRegions: true,
    }
  );
  const result = await sendLiquidity(ctx, [ix], owner.seed);
  ctx.removedSplines.add(symbol);
  return result;
};

export const setMarkPriceOp = async (
  ctx: LocalnetContextInternals,
  symbol: string,
  priceUsd: number
): Promise<SentTransaction> => {
  if (
    !Number.isFinite(priceUsd) ||
    priceUsd <= 0 ||
    priceUsd * 1000 >= Number(MAX_U64)
  ) {
    throw new LocalnetLiquidityError(
      "invalid",
      "price must be finite, positive, and representable in USD thousandths"
    );
  }
  const price: FixturePrice = {
    value: BigInt(Math.round(priceUsd * 1000)),
    expo: 3,
  };
  const market = ctx.fixture.markets.find((m) => m.symbol === symbol);
  if (!market) {
    throw new LocalnetLiquidityError(
      "missing_market",
      `market ${symbol} is not present in the exchange`
    );
  }
  let ticks: bigint;
  try {
    ticks = fixturePriceToTicks(
      price,
      BigInt(market.tickSizeInQuoteLotsPerBaseLot),
      market.baseLotDecimals,
      6
    );
  } catch (error) {
    throw new LocalnetLiquidityError(
      "invalid",
      "price cannot be represented by market ticks",
      { cause: error }
    );
  }
  if (ticks === 0n) {
    throw new LocalnetLiquidityError("invalid", "price is below one tick");
  }
  const oracleTemplate = findFixtureInstruction(
    ctx,
    "oracleSetPrices",
    "updateOraclePrices"
  );
  const splineIx = ctx.removedSplines.has(symbol)
    ? null
    : {
        ...findFixtureInstruction(
          ctx,
          "splineUpdatePrices",
          `update${symbol}SplinePrice`
        ),
        data: encodeSplinePriceUpdateData(ticks),
      };
  const timestamp = ctx.nextFixtureOracleUpdateTimestamp();
  const oracleIx: SdkLocalnetInstruction = {
    ...oracleTemplate,
    data: encodeOraclePriceUpdateData(timestamp, [
      markAndSpotOracleUpdate(symbol, price),
    ]),
  };
  let ixs: SdkLocalnetInstruction[] = [oracleIx];
  if (splineIx !== null) {
    ixs.push(splineIx);
  }
  const makerProfile = ctx.makerLiquidity.get(symbol);
  if (makerProfile) {
    const makerIxs = await makerInstructions(
      ctx,
      symbol,
      priceUsd,
      makerProfile
    );
    ixs = await makerOnlyInstructions(ctx, symbol, [...ixs, ...makerIxs]);
  }
  const result = await sendLiquidity(ctx, ixs, "payer");
  market.initialMarkPriceAtoms = Number(price.value);
  market.initialSpotPriceAtoms = Number(price.value);
  return result;
};
