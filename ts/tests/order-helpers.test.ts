import { describe, expect, it } from "vitest";
import {
  discountedSpotCollateral,
  estimateOrderComputeUnitLimit,
  settledQuoteCollateralQuoteLots,
  spotCollateralAmountForDiscountedQuoteLots,
  type SpotCollateralParams,
} from "@/index";

describe("estimateOrderComputeUnitLimit", () => {
  it("rounds up to 10k CU and clamps between the floor and the 1.4M cap", () => {
    // 200_000 + 1_250 * 8 + 14_000 * 3 = 252_000, under the default floor.
    expect(
      estimateOrderComputeUnitLimit({ activeMarketCount: 8, positionCount: 3 })
    ).toBe(500_000);
    // 200_000 + 1_250 * 10 + 14_000 * 30 = 632_500 -> 640_000.
    expect(
      estimateOrderComputeUnitLimit({
        activeMarketCount: 10,
        positionCount: 30,
      })
    ).toBe(640_000);
    expect(
      estimateOrderComputeUnitLimit({
        activeMarketCount: 8,
        positionCount: 3,
        minimumComputeUnitLimit: 0,
      })
    ).toBe(260_000);
    expect(
      estimateOrderComputeUnitLimit({
        activeMarketCount: 50,
        positionCount: 100,
      })
    ).toBe(1_400_000);
    expect(() =>
      estimateOrderComputeUnitLimit({ activeMarketCount: -1, positionCount: 0 })
    ).toThrow("activeMarketCount");
  });
});

describe("settledQuoteCollateralQuoteLots", () => {
  it("adds every position's unsettled funding, which can make it negative", () => {
    const position = (unsettledFundingQuoteLots: string) => ({
      basePositionLots: "1",
      virtualQuotePositionLots: "-1",
      entryPriceTicks: "1",
      unsettledFundingQuoteLots,
      accumulatedFundingQuoteLots: "0",
    });
    expect(
      settledQuoteCollateralQuoteLots({
        collateralBalanceQuoteLots: "1000",
        markets: [
          { symbol: "SOL", position: position("-300") },
          { symbol: "BTC", position: position("50") },
          { symbol: "ETH" },
        ],
      })
    ).toBe(750n);
    expect(
      settledQuoteCollateralQuoteLots({
        collateralBalanceQuoteLots: "100",
        markets: [{ symbol: "SOL", position: position("-300") }],
      })
    ).toBe(-200n);
  });
});

describe("spotCollateralAmountForDiscountedQuoteLots", () => {
  // SOL at $50: one base lot is 1e6 lamports at 50_000 quote lots. Retention
  // runs from 9500 bps at zero balance to 8000 bps at the 10 SOL cap.
  const params = {
    assetIndex: 0xffff0000,
    symbol: "SOL",
    decimals: 9,
    maxPerTraderBalance: 10_000_000_000n,
    maxGlobalBalance: 10_000_000_000n,
    currGlobalBalance: 0n,
    minMarginDiscountBps: 500,
    maxMarginDiscountBps: 2000,
  } satisfies SpotCollateralParams;
  const price = {
    priceQuoteLotsPerBaseLot: 50_000n,
    nativeUnitsPerBaseLot: 1_000_000n,
  };

  it("returns the smallest deposit whose added discounted value reaches the target", () => {
    // 1 SOL is worth 50_000_000 at 9350 bps = 46_750_000, but the retained
    // bps round in the trader's favour: just under 1 SOL already retains
    // 9351 bps, so 999_893_060 lamports (49_994_653 notional) suffice.
    expect(
      spotCollateralAmountForDiscountedQuoteLots(params, price, 46_750_000n)
    ).toBe(999_893_060n);
    // Past the cap, retention is a flat 8000 bps: 400_000_000 at the cap plus
    // 1 SOL at 40_000_000.
    expect(
      spotCollateralAmountForDiscountedQuoteLots(params, price, 440_000_000n)
    ).toBe(11_000_000_000n);
    expect(spotCollateralAmountForDiscountedQuoteLots(params, price, 0n)).toBe(
      0n
    );
  });

  it("is minimal: one lamport less falls short", () => {
    for (const target of [1n, 12_345_678n, 99_999_999n]) {
      const amount = spotCollateralAmountForDiscountedQuoteLots(
        params,
        price,
        target,
        3_000_000_000n
      );
      expect(amount).not.toBeNull();
      const base = discountedSpotCollateral(params, price, 3_000_000_000n);
      const added = (lamports: bigint) =>
        discountedSpotCollateral(params, price, 3_000_000_000n + lamports) -
        base;
      expect(added(amount!)).toBeGreaterThanOrEqual(target);
      expect(added(amount! - 1n)).toBeLessThan(target);
    }
  });

  it("returns null when the curve retains nothing past the cap", () => {
    expect(
      spotCollateralAmountForDiscountedQuoteLots(
        {
          ...params,
          minMarginDiscountBps: 10_000,
          maxMarginDiscountBps: 10_000,
        },
        price,
        1n
      )
    ).toBeNull();
  });
});
