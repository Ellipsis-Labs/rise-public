import { address } from "@solana/kit";
import { describe, expect, it } from "vitest";
import { Side, createMarketConfigBuilder, decodeOrderbook } from "../src";
import {
  LocalnetTransactionError,
  MakerLiquidity,
  SdkLocalnetBuilder,
  findSdkLocalnetProgramPaths,
  isSdkLocalnetVmRequired,
  orderSizeBaseLots,
  type SdkLocalnetContext,
} from "../src/litesvm";

const programPaths = findSdkLocalnetProgramPaths();
const vmIt = programPaths || isSdkLocalnetVmRequired() ? it : it.skip;

const buildTradingExchange = async (): Promise<SdkLocalnetContext> => {
  if (!programPaths) {
    throw new Error("protocol SBF artifacts required");
  }
  return new SdkLocalnetBuilder(programPaths)
    .market(
      createMarketConfigBuilder().symbol("SOL").baseLotDecimals(2).build()
    )
    .makerLiquidity(
      "SOL",
      MakerLiquidity.default().spreadBps(5).levels(1).baseSize(10.0)
    )
    .build();
};

describe("LiteSVM trading, delegation, fees, and Flight builder fee helpers", () => {
  vmIt(
    "charges builder fees on owner and delegated orders, revokes access on reset, and exercises post-only/cancel/reduce-only",
    async () => {
      const exchange = await buildTradingExchange();
      const taker = exchange.getActor("taker0");
      const builder = await exchange.trySetupFlightBuilder(
        "orderbookTrader",
        100n,
        10n
      );
      await exchange.maker().placeLevels("SOL");

      const firstOrder = await exchange.marketOrder(
        taker,
        "SOL",
        Side.Bid,
        1.0,
        110.0
      );
      await exchange.trySend([firstOrder], taker);
      expect((await exchange.position(taker, "SOL")).baseLots).toBe(100n);

      const delegate = await exchange.addSigner(
        "integration-delegate",
        1_000_000_000n
      );
      await exchange.delegatePositionAuthority(taker, delegate);

      const delegatedOrder = await exchange.marketOrderAs(
        delegate,
        taker,
        "SOL",
        Side.Bid,
        1.0,
        110.0
      );
      const wrappedDelegated = await exchange.withBuilderFee(
        builder,
        delegatedOrder
      );
      const builderBefore = (await exchange.margin(builder))
        .collateralQuoteLots;
      const sent = await exchange.trySend([wrappedDelegated], taker);
      expect(
        sent
          .events()
          .instructions.flatMap((ix) => ix.events)
          .some(
            (e) =>
              e.eventType === "OrderFilled" || e.eventType === "SplineFilled"
          )
      ).toBe(true);
      expect((await exchange.position(taker, "SOL")).baseLots).toBe(200n);
      // 1 SOL at $100.05, charged 10 bps in builder fees = 100,050 quote lots.
      expect(
        (await exchange.margin(builder)).collateralQuoteLots - builderBefore
      ).toBe(100_050n);

      await exchange.resetPositionAuthority(taker);
      const revokedOrder = await exchange.marketOrderAs(
        delegate,
        taker,
        "SOL",
        Side.Bid,
        1.0,
        110.0
      );
      try {
        await exchange.trySend([revokedOrder], taker);
        throw new Error("expected IncorrectAuthority");
      } catch (error) {
        expect(error).toBeInstanceOf(LocalnetTransactionError);
        expect((error as LocalnetTransactionError).parsed?.error).toBe(
          "IncorrectAuthority"
        );
      }

      await exchange.setMarketFees("SOL", {
        takerFeeMicro: 200,
        makerFeeMicro: 100,
      });
      await exchange.setTraderFees(taker, {
        makerFeeOverrideMultiplier: 0,
        takerFeeOverrideMultiplier: 5,
      });
      await exchange.setTraderFees(builder, {
        makerFeeOverrideMultiplier: -10,
        takerFeeOverrideMultiplier: 0,
      });
      await exchange.maker().placeLevels("SOL");

      const beforeTaker = (await exchange.margin(taker)).collateralQuoteLots;
      const beforeBuilder = (await exchange.margin(builder))
        .collateralQuoteLots;
      const ownerOrder = await exchange.marketOrder(
        taker,
        "SOL",
        Side.Bid,
        1.0,
        110.0
      );
      const wrappedOwner = await exchange.withBuilderFee(builder, ownerOrder);
      const sentFees = await exchange.trySend([wrappedOwner], taker);
      const allEvents = sentFees
        .events()
        .instructions.flatMap((ix) => ix.events);

      // 200 micro * 1.5 = 300 micro: $100.05 * 0.0003 = $0.030015 (30,015 quote lots)
      const tradeSummary = allEvents.find(
        (e) => e.eventType === "TradeSummary"
      );
      expect(tradeSummary).toBeDefined();
      const summaryView = new DataView(
        tradeSummary!.data.buffer,
        tradeSummary!.data.byteOffset
      );
      expect(summaryView.getBigUint64(58, true)).toBe(100_050_000n);
      expect(summaryView.getBigUint64(66, true)).toBe(30_015n);

      const makerFill = allEvents.find((e) => e.eventType === "OrderFilled");
      expect(makerFill).toBeDefined();
      const fillView = new DataView(
        makerFill!.data.buffer,
        makerFill!.data.byteOffset
      );
      expect(fillView.getInt32(74, true)).toBe(0);

      // Flight charges 10 bps on CPI quote debit including protocol fee:
      // floor((100_050_000 + 30_015) / 1_000) = 100_080 quote lots.
      expect(
        (await exchange.margin(builder)).collateralQuoteLots - beforeBuilder
      ).toBe(100_080n);
      expect(
        beforeTaker - (await exchange.margin(taker)).collateralQuoteLots
      ).toBe(130_095n);

      // Funded isolated child subaccount.
      const child = await exchange.openFundedChild(taker, 1, 500.0);
      const childMargin = await exchange.margin(child);
      expect(childMargin.collateralQuoteLots).toBe(500_000_000n);
      expect(childMargin.withdrawableCollateralQuoteLots).toBeGreaterThan(0n);

      // PostOnly rejects crossing quotes, rests non-crossing quotes, cancelAll removes them.
      const crossingPostOnly = await exchange.postOnlyOrder(
        taker,
        "SOL",
        Side.Bid,
        1.0,
        105.0
      );
      try {
        await exchange.trySend([crossingPostOnly], taker);
        throw new Error("expected OrderPostOnlyCross");
      } catch (error) {
        expect((error as LocalnetTransactionError).errorName()).toBe(
          "OrderPostOnlyCross"
        );
      }

      const resting = await exchange.postOnlyOrder(
        taker,
        "SOL",
        Side.Bid,
        1.0,
        95.0
      );
      await exchange.trySend([resting], taker);
      const cancel = await exchange.cancelAll(taker, "SOL");
      await exchange.trySend([cancel], taker);
      const market = exchange.getMarket("SOL");
      const book = decodeOrderbook(
        exchange.accountData(address(market.orderbook))
      );
      expect(
        book.bids.every((entry) => entry.orderId.priceInTicks !== 95_000n)
      ).toBe(true);

      // ReduceOnly + BaseLots closes exact position without flipping side.
      const openLots = (await exchange.position(taker, "SOL")).baseLots;
      expect(openLots).toBeGreaterThan(0n);
      const close = await exchange.marketOrderWith(
        taker,
        "SOL",
        Side.Ask,
        orderSizeBaseLots(openLots < 0n ? -openLots : openLots),
        90.0,
        { reduceOnly: true }
      );
      await exchange.trySend([close], taker);
      expect((await exchange.position(taker, "SOL")).baseLots).toBe(0n);

      // Reduce-only IOC when flat fails rather than opening a reverse position.
      const reduceFlat = await exchange.marketOrderWith(
        taker,
        "SOL",
        Side.Ask,
        orderSizeBaseLots(10n),
        90.0,
        { reduceOnly: true }
      );
      try {
        await exchange.trySend([reduceFlat], taker);
        throw new Error("expected OrderReduceOnlyIncreaseExposure");
      } catch (error) {
        expect((error as LocalnetTransactionError).errorName()).toBe(
          "OrderReduceOnlyIncreaseExposure"
        );
      }
    }
  );

  vmIt(
    "closes a long position via stop-loss at exact trigger and emits TriggerOrderExecuted",
    async () => {
      const exchange = await buildTradingExchange();
      const taker = exchange.getActor("taker0");
      const order = await exchange.marketOrder(
        taker,
        "SOL",
        Side.Bid,
        1.0,
        110.0
      );
      await exchange.trySend([order], taker);
      await exchange.createConditionalOrdersAccount(taker);
      await exchange.placeStopLoss(taker, "SOL", 90.0);
      await exchange.setMarkPrice("SOL", 90.0);
      const sent = await exchange.executeConditionalOrders(taker, "SOL");
      expect((await exchange.position(taker, "SOL")).baseLots).toBe(0n);
      expect(
        sent
          .events()
          .instructions.flatMap((ix) => ix.events)
          .some((e) => e.eventType === "TriggerOrderExecuted")
      ).toBe(true);
    }
  );
});
