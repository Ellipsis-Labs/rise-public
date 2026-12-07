import { address } from "@solana/kit";
import { describe, expect, it } from "vitest";
import { Side, decodeOrderbook } from "../src";
import {
  MakerLiquidity,
  SdkLocalnetContext,
  SplineLiquidity,
  findSdkLocalnetProgramPaths,
  isSdkLocalnetVmRequired,
  loadDefaultSdkLocalnetFixture,
} from "../src/litesvm";

const programPaths = findSdkLocalnetProgramPaths();
const vmIt = programPaths || isSdkLocalnetVmRequired() ? it : it.skip;

const buildDefaultExchange = async (): Promise<SdkLocalnetContext> => {
  if (!programPaths) {
    throw new Error("Phoenix SBF artifacts required");
  }
  return SdkLocalnetContext.builder(programPaths)
    .makerLiquidity("SOL", MakerLiquidity.default().spreadBps(5).levels(1))
    .build();
};

const assertRepricingPreservesUserBid = async (
  exchange: SdkLocalnetContext
): Promise<void> => {
  const taker = exchange.getActor("taker0");
  await exchange.setMarkPrice("SOL", 140.0);
  const metadata = await exchange.metadata();
  expect(metadata.getMarket("SOL")?.marketStatus).toBe("Active");
  expect((await exchange.position(taker, "SOL")).baseLots).toBe(0n);

  const market = exchange.getMarket("SOL");
  const book = decodeOrderbook(exchange.accountData(address(market.orderbook)));
  const remaining = book.bids
    .filter((entry) => entry.orderId.priceInTicks === 149_000n)
    .reduce((sum, entry) => sum + entry.order.numBaseLotsRemaining, 0n);
  expect(remaining).toBe(100n);
  expect(book.asks[0]?.orderId.priceInTicks).toBe(149_001n);
};

describe("LiteSVM default exchange and liquidity helpers", () => {
  vmIt(
    "slides managed maker orders behind user resting orders without taking",
    async () => {
      const exchange = await buildDefaultExchange();
      await exchange.maker().placeLevels("SOL");
      const taker = exchange.getActor("taker0");
      const order = await exchange.limitOrder(
        taker,
        "SOL",
        Side.Bid,
        1.0,
        149.0
      );
      await exchange.trySend([order], taker);
      await assertRepricingPreservesUserBid(exchange);
    }
  );

  vmIt(
    "keeps canonical fixture maker levels on moveMarketPriceUsd and slides safely on setMarkPrice",
    async () => {
      if (!programPaths) {
        throw new Error("Phoenix SBF artifacts required");
      }
      const exchange = await SdkLocalnetContext.create(
        loadDefaultSdkLocalnetFixture(),
        programPaths
      );
      await exchange.executeSetup();
      const taker = exchange.getActor("taker0");
      const order = await exchange.limitOrder(
        taker,
        "SOL",
        Side.Bid,
        1.0,
        149.0
      );
      await exchange.trySend([order], taker);
      await exchange.moveMarketPriceUsd("SOL", 140.0);

      const market = exchange.getMarket("SOL");
      const book = decodeOrderbook(
        exchange.accountData(address(market.orderbook))
      );
      expect(book.bids[0]?.orderId.priceInTicks).toBe(149_500n);
      expect(book.asks[0]?.orderId.priceInTicks).toBe(150_500n);
      await assertRepricingPreservesUserBid(exchange);
    }
  );

  vmIt(
    "fills generated splines, recenters resting levels, and supports removing/restoring spline liquidity",
    async () => {
      const exchange = await buildDefaultExchange();
      const taker = exchange.getActor("taker0");
      expect((await exchange.margin(taker)).collateralQuoteLots).toBe(
        1_000_000_000_000n
      );

      const sol = await exchange.marketOrder(
        taker,
        "SOL",
        Side.Bid,
        1.0,
        151.0
      );
      await exchange.trySend([sol], taker);
      expect((await exchange.position(taker, "SOL")).baseLots).toBe(100n);

      const btc = await exchange.marketOrder(
        taker,
        "BTC",
        Side.Bid,
        0.001,
        101_000.0
      );
      await exchange.trySend([btc], taker);
      expect((await exchange.position(taker, "BTC")).baseLots).toBe(10n);

      await exchange.maker().placeLevels("SOL");
      await exchange.setMarkPrice("SOL", 120.0);
      const market = exchange.getMarket("SOL");
      let book = decodeOrderbook(
        exchange.accountData(address(market.orderbook))
      );
      expect(book.bids.length).toBe(1);
      expect(book.asks.length).toBe(1);
      expect(book.bids[0]?.orderId.priceInTicks).toBe(119_940n);
      expect(book.asks[0]?.orderId.priceInTicks).toBe(120_060n);
      expect(
        (await exchange.position(taker, "SOL")).unrealizedPnlQuoteLots
      ).toBeLessThan(0n);

      const canceled = await exchange.maker().cancelLevels("SOL");
      expect(canceled.events().instructions.length).toBeGreaterThan(0);
      book = decodeOrderbook(exchange.accountData(address(market.orderbook)));
      expect([book.bids.length, book.asks.length]).toEqual([0, 0]);

      await expect(exchange.setMarkPrice("SOL", Number.NaN)).rejects.toThrow();
      await expect(exchange.setMarkPrice("MISSING", 1.0)).rejects.toThrow();

      // Removing spline liquidity empties the market across mark moves until restored.
      await exchange.removeSplineLiquidity("SOL");
      const moved = await exchange.setMarkPrice("SOL", 115.0);
      expect(moved.events().instructions.length).toBeGreaterThan(0);

      const emptyBuy = await exchange.marketOrder(
        taker,
        "SOL",
        Side.Bid,
        1.0,
        130.0
      );
      await expect(exchange.trySend([emptyBuy], taker)).rejects.toMatchObject({
        name: "LocalnetTransactionError",
      });
      try {
        await exchange.trySend([emptyBuy], taker);
        throw new Error("expected OrderIocMinimumNotMet");
      } catch (error) {
        expect((error as { errorName: () => string | null }).errorName()).toBe(
          "OrderIocMinimumNotMet"
        );
      }

      await exchange.setSplineLiquidity(
        "SOL",
        SplineLiquidity.default()
          .spreadBps(25)
          .depthBps(100)
          .baseLotsPerTick(50)
      );
      const buy = await exchange.marketOrder(
        taker,
        "SOL",
        Side.Bid,
        1.0,
        120.0
      );
      await exchange.trySend([buy], taker);
      expect((await exchange.position(taker, "SOL")).baseLots).toBe(200n);
    }
  );
});
