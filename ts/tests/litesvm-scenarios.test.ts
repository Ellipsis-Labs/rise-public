import { address } from "@solana/kit";
import { describe, expect, it } from "vitest";
import {
  CommodityMarketState,
  Side,
  createOilMarketConfigBuilder,
  decodeOrderbook,
} from "../src";
import {
  LocalnetTransactionError,
  SdkLocalnetBuilder,
  SplineLiquidity,
  TICKS_UPPER_BOUND,
  findSdkLocalnetProgramPaths,
  fixturePriceFromUsd,
  isSdkLocalnetVmRequired,
} from "../src/litesvm";

const programPaths = findSdkLocalnetProgramPaths();
const vmIt = programPaths || isSdkLocalnetVmRequired() ? it : it.skip;

describe("LiteSVM RWA commodity after-hours and reopen scenarios", () => {
  vmIt(
    "enforces after-hours execution bands, supports force-cancel and radius updates, and restores trading on reopen -> open",
    async () => {
      if (!programPaths) {
        throw new Error("protocol SBF artifacts required");
      }
      const exchange = await new SdkLocalnetBuilder(programPaths)
        .marketWithPrice(
          createOilMarketConfigBuilder()
            .baseLotDecimals(2)
            .afterHoursRadiusBps(500n)
            .build(),
          fixturePriceFromUsd(80.0)
        )
        // Keep spline quotes beyond the band to test rejection before partial fill.
        .splineLiquidity("OIL", SplineLiquidity.default().spreadBps(600))
        .build();

      const taker = exchange.getActor("taker0");
      const expiry = exchange.vm.getClock().unixTimestamp + 60n;
      await exchange.setAfterHours("OIL", 80.0, expiry);
      expect((await exchange.metadata()).executionBand("OIL")).toEqual([
        76.0, 84.0,
      ]);

      const outsideAsk = await exchange.limitOrder(
        taker,
        "OIL",
        Side.Ask,
        1.0,
        75.99
      );
      try {
        await exchange.trySend([outsideAsk], taker);
        throw new Error("expected OrderOutsideExecutionPriceBand");
      } catch (error) {
        expect(error).toBeInstanceOf(LocalnetTransactionError);
        expect((error as LocalnetTransactionError).errorName()).toBe(
          "OrderOutsideExecutionPriceBand"
        );
      }

      const insideBid = await exchange.limitOrder(
        taker,
        "OIL",
        Side.Bid,
        1.0,
        83.99
      );
      await exchange.trySend([insideBid], taker);

      // Narrowing radius puts resting $83.99 bid outside $79.20..$80.80 so any keeper can force-cancel it.
      await exchange.setAfterHoursRadiusBps("OIL", 100n);
      const keeper = exchange.getActor("taker1");
      const forced = await exchange.forceCancelAfterHours(taker, "OIL", keeper);
      expect(forced.events().instructions.length).toBeGreaterThan(0);

      const oilBook = decodeOrderbook(
        exchange.accountData(address(exchange.getMarket("OIL").orderbook))
      );
      expect(oilBook.bids.length).toBe(0);

      await exchange.setAfterHoursRadiusBps("OIL", 500n);
      const outsideBid = await exchange.limitOrder(
        taker,
        "OIL",
        Side.Bid,
        1.0,
        84.01
      );
      try {
        await exchange.trySend([outsideBid], taker);
        throw new Error("expected OrderOutsideExecutionPriceBand");
      } catch (error) {
        expect((error as LocalnetTransactionError).errorName()).toBe(
          "OrderOutsideExecutionPriceBand"
        );
      }

      await exchange.setAfterHoursRadiusBps("OIL", 1000n);
      expect((await exchange.metadata()).executionBand("OIL")).toEqual([
        72.0, 88.0,
      ]);

      // Spline ask starts at $84.80; widening upper bound from $84 to $88 allows execution.
      const buy = await exchange.marketOrder(taker, "OIL", Side.Bid, 1.0, 85.0);
      await exchange.trySend([buy], taker);
      expect((await exchange.position(taker, "OIL")).baseLots).toBe(100n);

      exchange.advanceTime(61n);
      expect(exchange.vm.getClock().unixTimestamp).toBeGreaterThan(expiry);

      await exchange.setReopen("OIL");
      let metadata = await exchange.metadata();
      expect(metadata.commodity("OIL")?.state).toBe(
        CommodityMarketState.Reopen
      );
      expect(metadata.getMarket("OIL")?.marketStatus).toBe("PostOnly");

      await exchange.setOpen("OIL");
      metadata = await exchange.metadata();
      expect(metadata.executionBand("OIL")).toBeNull();
      expect(metadata.getMarket("OIL")?.marketStatus).toBe("Active");

      const postOpenBid = await exchange.limitOrder(
        taker,
        "OIL",
        Side.Bid,
        1.0,
        84.01
      );
      await exchange.trySend([postOpenBid], taker);

      // Baseline + radius must clamp cleanly to Phoenix's u32 tick upper bound.
      await exchange.setAfterHours("OIL", 4_200_000.0, expiry + 120n);
      metadata = await exchange.metadata();
      expect(metadata.commodity("OIL")?.executionBandTicks).toEqual([
        3_780_000_000n,
        TICKS_UPPER_BOUND,
      ]);
      expect(metadata.executionBand("OIL")).toEqual([
        3_780_000.0, 4_294_967.295,
      ]);
      expect(metadata.getMarket("OIL")?.indexPriceTicks).toBe(3_780_000_000n);
    }
  );
});
