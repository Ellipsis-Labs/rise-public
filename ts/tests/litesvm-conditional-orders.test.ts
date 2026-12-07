import { describe, expect, it } from "vitest";
import { Direction, Side, createMarketConfigBuilder } from "../src";
import {
  SdkLocalnetBuilder,
  TradingError,
  decodeTriggerOrderExecutedEvent,
  decodeTriggerOrderPlacedEvent,
  findSdkLocalnetProgramPaths,
  isSdkLocalnetVmRequired,
  type SdkLocalnetContext,
} from "../src/litesvm";

const programPaths = findSdkLocalnetProgramPaths();
const vmIt = programPaths || isSdkLocalnetVmRequired() ? it : it.skip;

const buildConditionalExchange = async (): Promise<SdkLocalnetContext> => {
  if (!programPaths) {
    throw new Error("protocol SBF artifacts required");
  }
  return new SdkLocalnetBuilder(programPaths)
    .market(
      createMarketConfigBuilder().symbol("SOL").baseLotDecimals(2).build()
    )
    .build();
};

describe("LiteSVM conditional-order keeper helpers", () => {
  vmIt(
    "rejects uncrossed short stop-loss on-chain (batched and standalone) then buys to close",
    async () => {
      const exchange = await buildConditionalExchange();
      const taker = exchange.getActor("taker0");
      const openShort = await exchange.marketOrder(
        taker,
        "SOL",
        Side.Ask,
        1.0,
        90.0
      );
      await exchange.trySend([openShort], taker);
      expect((await exchange.position(taker, "SOL")).baseLots).toBe(-100n);

      await exchange.createConditionalOrdersAccount(taker);
      const placed = await exchange.placeStopLoss(taker, "SOL", 110.0);
      const placedEvent = placed
        .events()
        .instructions.flatMap((ix) => ix.events)
        .find((e) => e.eventType === "TriggerOrderPlaced");
      expect(placedEvent).toBeDefined();
      const decodedPlaced = decodeTriggerOrderPlacedEvent(placedEvent!);
      expect(decodedPlaced).not.toBeNull();
      const index = decodedPlaced!.conditionalOrderIndex;

      try {
        await exchange.executeConditionalOrder(
          taker,
          "SOL",
          index,
          Direction.GreaterThan
        );
        throw new Error("expected StopLossTriggerNotMet");
      } catch (error) {
        expect(error).toBeInstanceOf(TradingError);
        const tradingErr = error as TradingError;
        expect(tradingErr.code).toBe("transaction");
        expect(tradingErr.transactionError?.errorName()).toBe(
          "StopLossTriggerNotMet"
        );
        expect(tradingErr.transactionError?.instructionIndex()).toBe(1);
      }

      // Standalone ping and unchecked execute report instruction index 0 on rejection.
      await exchange.pingConditionalOrders(taker, "SOL");
      try {
        await exchange.executeConditionalOrderUnchecked(
          taker,
          "SOL",
          index,
          Direction.GreaterThan
        );
        throw new Error("expected StopLossTriggerNotMet");
      } catch (error) {
        expect(error).toBeInstanceOf(TradingError);
        const tradingErr = error as TradingError;
        expect(tradingErr.transactionError?.errorName()).toBe(
          "StopLossTriggerNotMet"
        );
        expect(tradingErr.transactionError?.instructionIndex()).toBe(0);
      }

      await exchange.setMarkPrice("SOL", 115.0);
      const sent = await exchange.executeConditionalOrders(taker, "SOL");
      expect((await exchange.position(taker, "SOL")).baseLots).toBe(0n);
      const executedEvent = sent
        .events()
        .instructions.flatMap((ix) => ix.events)
        .find((e) => e.eventType === "TriggerOrderExecuted");
      expect(executedEvent).toBeDefined();
      expect(
        decodeTriggerOrderExecutedEvent(executedEvent!)?.conditionalOrderIndex
      ).toBe(index);
    }
  );

  vmIt(
    "executes a short take-profit buying to close after mark falls through trigger",
    async () => {
      const exchange = await buildConditionalExchange();
      const taker = exchange.getActor("taker0");
      const openShort = await exchange.marketOrder(
        taker,
        "SOL",
        Side.Ask,
        1.0,
        90.0
      );
      await exchange.trySend([openShort], taker);
      expect((await exchange.position(taker, "SOL")).baseLots).toBe(-100n);

      await exchange.createConditionalOrdersAccount(taker);
      await exchange.placeTakeProfit(taker, "SOL", 90.0);
      await exchange.setMarkPrice("SOL", 85.0);

      const sent = await exchange.executeConditionalOrders(taker, "SOL");
      expect((await exchange.position(taker, "SOL")).baseLots).toBe(0n);
      const executedEvent = sent
        .events()
        .instructions.flatMap((ix) => ix.events)
        .find((e) => e.eventType === "TriggerOrderExecuted");
      expect(executedEvent).toBeDefined();
      expect(decodeTriggerOrderExecutedEvent(executedEvent!)).not.toBeNull();
    }
  );

  vmIt(
    "executes at most one crossed full-position stop per call so the second stop does not roll back the close",
    async () => {
      const exchange = await buildConditionalExchange();
      const taker = exchange.getActor("taker0");
      const openLong = await exchange.marketOrder(
        taker,
        "SOL",
        Side.Bid,
        1.0,
        110.0
      );
      await exchange.trySend([openLong], taker);

      await exchange.createConditionalOrdersAccount(taker);
      await exchange.placeStopLoss(taker, "SOL", 95.0);
      await exchange.placeStopLoss(taker, "SOL", 90.0);
      await exchange.setMarkPrice("SOL", 85.0);

      const sent = await exchange.executeConditionalOrders(taker, "SOL");
      expect((await exchange.position(taker, "SOL")).baseLots).toBe(0n);
      const executedCount = sent
        .events()
        .instructions.flatMap((ix) => ix.events)
        .filter((e) => e.eventType === "TriggerOrderExecuted").length;
      expect(executedCount).toBe(1);
    }
  );
});
