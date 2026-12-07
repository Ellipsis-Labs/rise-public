import { describe, expect, it } from "vitest";
import { Side, type SubaccountMarginResult } from "../src";
import {
  LocalnetConfigError,
  SdkLocalnetContext,
  findSdkLocalnetProgramPaths,
  fixturePriceFromUsd,
  isSdkLocalnetVmRequired,
  type FixtureActor,
} from "../src/litesvm";

const programPaths = findSdkLocalnetProgramPaths();
const vmIt = programPaths || isSdkLocalnetVmRequired() ? it : it.skip;

const RISK_TIER_CODE: Record<string, number> = {
  safe: 0,
  atRisk: 1,
  cancellable: 2,
  liquidatable: 3,
  backstopLiquidatable: 4,
  highRisk: 5,
};

const buildParityExchange = async (): Promise<SdkLocalnetContext> => {
  if (!programPaths) {
    throw new Error("Phoenix SBF artifacts required");
  }
  return SdkLocalnetContext.builder(programPaths).build();
};

const assertMarginParity = async (
  exchange: SdkLocalnetContext,
  actor: FixtureActor
): Promise<SubaccountMarginResult> => {
  const metadata = await exchange.metadata();
  expect(metadata.initializedMarketCount).toBe(metadata.markets.size);

  const portfolio = exchange.portfolio(actor, metadata);
  const actual = portfolio.computeMargin(metadata);
  const expected = await exchange.margin(actor);

  expect(BigInt(actual.margin.collateralBalanceQuoteLots)).toBe(
    expected.collateralQuoteLots
  );
  expect(BigInt(actual.margin.effectiveCollateralQuoteLots)).toBe(
    expected.effectiveCollateralQuoteLots
  );
  expect(
    BigInt(actual.margin.effectiveCollateralQuoteLots) -
      BigInt(actual.margin.initialMarginQuoteLots)
  ).toBe(expected.freeCollateralQuoteLots);
  expect(BigInt(actual.margin.withdrawableQuoteCollateralQuoteLots)).toBe(
    expected.withdrawableCollateralQuoteLots
  );
  expect(BigInt(actual.margin.initialMarginQuoteLots)).toBe(
    expected.initialMarginQuoteLots
  );
  expect(BigInt(actual.margin.maintenanceMarginQuoteLots)).toBe(
    expected.maintenanceMarginQuoteLots
  );
  expect(BigInt(actual.margin.cancelMarginQuoteLots)).toBe(
    expected.cancelMarginQuoteLots
  );
  expect(BigInt(actual.margin.backstopMarginQuoteLots)).toBe(
    expected.backstopMarginQuoteLots
  );
  expect(BigInt(actual.margin.highRiskMarginQuoteLots)).toBe(
    expected.highRiskMarginQuoteLots
  );
  expect(BigInt(actual.margin.unrealizedPnlQuoteLots)).toBe(
    expected.unrealizedPnlQuoteLots
  );
  expect(BigInt(actual.margin.discountedUnrealizedPnlQuoteLots)).toBe(
    expected.discountedUnrealizedPnlQuoteLots
  );
  expect(BigInt(actual.margin.unsettledFundingQuoteLots)).toBe(
    expected.unsettledFundingQuoteLots
  );
  expect(RISK_TIER_CODE[actual.margin.riskTier]).toBe(expected.riskTier.code);

  for (const marketMargin of actual.marketMargins) {
    const view = await exchange.position(actor, marketMargin.symbol);
    expect(metadata.getMarket(marketMargin.symbol)?.markPriceTicks).toBe(
      view.markPriceTicks
    );
    expect(BigInt(marketMargin.unrealizedPnlQuoteLots)).toBe(
      view.unrealizedPnlQuoteLots
    );
    expect(BigInt(marketMargin.unsettledFundingQuoteLots)).toBe(
      view.unsettledFundingQuoteLots
    );
  }
  return actual;
};

describe("LiteSVM offline margin parity with Hawkeye", () => {
  vmIt(
    "matches Hawkeye exactly across fills, resting orders, leverage/risk updates, and multi-collateral price moves",
    async () => {
      const exchange = await buildParityExchange();
      const actor = exchange.getActor("taker0");
      await assertMarginParity(exchange, actor);

      for (const [symbol, side, size, price] of [
        ["SOL", Side.Bid, 2.0, 151.0],
        ["BTC", Side.Ask, 0.01, 99_000.0],
      ] as const) {
        const order = await exchange.marketOrder(
          actor,
          symbol,
          side,
          size,
          price
        );
        await exchange.trySend([order], actor);
      }

      const filled = await assertMarginParity(exchange, actor);
      expect(
        BigInt(
          filled.marketMargins.find((m) => m.symbol === "SOL")!.basePositionLots
        )
      ).toBe(200n);
      expect(
        BigInt(
          filled.marketMargins.find((m) => m.symbol === "BTC")!.basePositionLots
        )
      ).toBe(-100n);

      await exchange.setMarkPrice("SOL", 170.0);
      await exchange.setMarkPrice("BTC", 105_000.0);
      await assertMarginParity(exchange, actor);

      const bid = await exchange.limitOrder(actor, "SOL", Side.Bid, 3.0, 160.0);
      await exchange.trySend([bid], actor);
      const withLimit = await assertMarginParity(exchange, actor);
      expect(
        BigInt(withLimit.margin.limitOrderMarginQuoteLots)
      ).toBeGreaterThan(0n);

      await exchange.setLeverageTiers("SOL", [
        {
          upperBoundSize: 250n,
          maxLeverage: 10n,
          limitOrderRiskFactor: 7000n,
        },
        {
          upperBoundSize: 1000n,
          maxLeverage: 5n,
          limitOrderRiskFactor: 8000n,
        },
        {
          upperBoundSize: 10_000n,
          maxLeverage: 3n,
          limitOrderRiskFactor: 9000n,
        },
        {
          upperBoundSize: 1_000_000n,
          maxLeverage: 2n,
          limitOrderRiskFactor: 10_000n,
        },
      ]);
      await exchange.setRiskFactors("SOL", {
        maintenanceBps: 6000,
        backstopBps: 4000,
        highRiskBps: 1500,
      });
      await assertMarginParity(exchange, actor);

      for (const [symbol, amount] of [
        ["SOL", 10_000_000_000n],
        ["cbBTC", 100_000_000n],
      ] as const) {
        await exchange.fundCollateral(actor, symbol, amount);
        await exchange.depositCollateral(actor, symbol, amount);
      }

      const before = await assertMarginParity(exchange, actor);
      expect(
        BigInt(before.margin.spotCollateralDiscountedQuoteLots ?? "0")
      ).toBe(81_360_000_000n);

      await exchange.setCollateralPrice("cbBTC", 50_000.0);
      await exchange.setCollateralPrice("SOL", 100.0);
      const after = await assertMarginParity(exchange, actor);
      expect(
        BigInt(after.margin.spotCollateralDiscountedQuoteLots ?? "0")
      ).toBe(40_800_000_000n);
    }
  );

  vmIt(
    "preserves live unsettled funding and isolated subaccount margin parity",
    async () => {
      const exchange = await buildParityExchange();
      const parent = exchange.getActor("taker0");
      const child = await exchange.openFundedChild(parent, 1, 1000.0);

      const order = await exchange.marketOrder(
        child,
        "SOL",
        Side.Bid,
        1.0,
        151.0
      );
      await exchange.trySend([order], child);
      await assertMarginParity(exchange, child);

      const update = {
        symbol: "SOL",
        newExchangePerpPrice: fixturePriceFromUsd(153.0),
        newExchangeSpotPrice: fixturePriceFromUsd(150.0),
      };
      exchange.advanceTime(1n);
      await exchange.updateOraclePrices([update]);
      const interval = (await exchange.metadata()).getMarket(
        "SOL"
      )!.fundingIntervalSeconds;
      exchange.advanceTime(BigInt(interval));
      await exchange.updateOraclePrices([update]);

      const margin = await assertMarginParity(exchange, child);
      expect(BigInt(margin.margin.unsettledFundingQuoteLots)).not.toBe(0n);
      await assertMarginParity(exchange, parent);
    }
  );

  vmIt(
    "rejects stale collateral metadata after warping slots until prices are refreshed",
    async () => {
      const exchange = await buildParityExchange();
      exchange.vm.warpToSlot(1_000_001n);
      await expect(exchange.metadata()).rejects.toMatchObject({
        name: "LocalnetConfigError",
        code: "stale_collateral_price",
      });

      // Unused collateral must not block trading or Hawkeye views on BTC.
      const taker = exchange.getActor("taker0");
      await exchange.setMarkPrice("BTC", 100_000.0);
      const bid = await exchange.limitOrder(
        taker,
        "BTC",
        Side.Bid,
        0.001,
        99_000.0
      );
      await exchange.trySend([bid], taker);
      const buy = await exchange.marketOrder(
        taker,
        "BTC",
        Side.Bid,
        0.001,
        101_000.0
      );
      await exchange.trySend([buy], taker);
      expect((await exchange.position(taker, "BTC")).baseLots).toBe(10n);
      expect(
        (await exchange.margin(taker)).initialMarginQuoteLots
      ).toBeGreaterThan(0n);

      await expect(exchange.metadata()).rejects.toBeInstanceOf(
        LocalnetConfigError
      );
      await expect(exchange.metadataUnchecked()).resolves.toBeDefined();

      await exchange.setCollateralPrice("SOL", 150.0);
      await expect(exchange.metadata()).rejects.toMatchObject({
        name: "LocalnetConfigError",
        code: "stale_collateral_price",
        symbol: "cbBTC",
      });

      await exchange.setCollateralPrice("cbBTC", 100_000.0);
      await expect(exchange.metadata()).resolves.toBeDefined();

      // Warping again makes every oracle stale; refreshAllPrices restores full metadata.
      exchange.vm.warpToSlot(2_000_002n);
      await expect(exchange.metadata()).rejects.toMatchObject({
        code: "stale_collateral_price",
      });
      await exchange.refreshAllPrices();
      await assertMarginParity(exchange, taker);
    }
  );
});
