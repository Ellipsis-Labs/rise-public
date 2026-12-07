import { describe, expect, it } from "vitest";
import type { CollateralAssetMetadata } from "@/api/collateral/types";
import {
  buildSubaccountMarginInputsFromSnapshot,
  computeSubaccountProjectedLiquidationFromMargin,
  createMarginCalculator,
  evaluateSubaccountSpotCollateral,
  type MarketParams,
  maxWithdrawableSpotCollateralFromMargin,
  type SpotCollateralParams,
  spotCollateralParamsFromAssets,
  spotCollateralPrice,
} from "@/margin";

// SOL market: tickSize 10, baseLotDecimals 3, mark 5000 ticks. One base lot =
// 1e6 lamports and prices at 5000 * 10 = 50_000 quote lots, so 1 SOL
// (1e9 lamports = 1000 base lots) = 50_000_000 quote lots ($50).
const solMarketParams: MarketParams = {
  symbol: "SOL",
  assetId: 1,
  markPriceTicks: "5000",
  tickSize: "10",
  baseLotDecimals: 3,
  leverageTiers: [
    {
      upperBoundSize: "1000",
      maxLeverage: "10",
      limitOrderRiskFactorBps: "0",
    },
  ],
  riskFactors: {
    maintenanceMarginFactorBps: "500",
    backstopMarginFactorBps: "1000",
    highRiskMarginFactorBps: "2000",
  },
  cancelOrderRiskFactorBps: "500",
  upnlRiskFactor: "10000",
  upnlRiskFactorForWithdrawals: "10000",
  isolatedOnly: false,
};

// Discount curve: 5% at zero balance -> 20% at the 10 SOL global cap
// (retention 9500 -> 8000 bps).
const solSpotInput = {
  assetIndex: 4294901760,
  symbol: "SOL",
  indexPriceTicks: "5000",
  balance: "2000000000", // 2 SOL
  decimals: 9,
  maxGlobalBalance: "10000000000", // 10 SOL
  minMarginDiscountBps: 500,
  maxMarginDiscountBps: 2000,
};

describe("margin spot collateral valuation", () => {
  const calculator = createMarginCalculator([solMarketParams]);

  it("requires an index only for funded SOL, never the mark", () => {
    for (const indexPriceTicks of [undefined, "0"]) {
      expect(() =>
        calculator.computeSubaccountMarginFromInputs({
          subaccountIndex: 0,
          collateralBalanceQuoteLots: "0",
          markets: [],
          spotCollaterals: [{ ...solSpotInput, indexPriceTicks }],
        })
      ).toThrow(/index/i);
    }
    const empty = createMarginCalculator([]).computeSubaccountMarginFromInputs({
      subaccountIndex: 0,
      collateralBalanceQuoteLots: "1000000",
      markets: [],
      spotCollaterals: [
        { ...solSpotInput, balance: "0", indexPriceTicks: undefined },
      ],
    });
    expect(empty.margin.effectiveCollateralQuoteLots).toBe("1000000");
  });

  it.each([0, 1])(
    "ignores zero SOL collateral during liquidation for subaccount %i",
    (subaccountIndex) => {
      const inputs = {
        subaccountIndex,
        collateralBalanceQuoteLots: "10000000",
        markets: [
          {
            symbol: "SOL",
            position: {
              basePositionLots: "1000",
              virtualQuotePositionLots: "-50000000",
              entryPriceTicks: "5000",
              unsettledFundingQuoteLots: "0",
              accumulatedFundingQuoteLots: "0",
            },
          },
        ],
      };
      const baseline =
        calculator.computeSubaccountLiquidationPricesFromInputs(inputs);
      expect(baseline.positions[0]?.liquidationPriceTicks).toBe("4020");
      for (const indexPriceTicks of ["5000", undefined]) {
        const withZeroSpot = {
          ...inputs,
          spotCollaterals: [
            {
              ...solSpotInput,
              balance: "0",
              indexPriceTicks,
            },
          ],
        };
        expect(
          calculator.computeSubaccountLiquidationPricesFromInputs(withZeroSpot)
        ).toEqual(baseline);
        const projected = computeSubaccountProjectedLiquidationFromMargin(
          calculator.computeSubaccountMarginFromInputs(withZeroSpot),
          calculator.markets
        );
        expect(projected.positions[0]?.liquidationPriceTicks).toBe("4020");
      }
    }
  );

  it("adds discounted spot to effective collateral and notional to portfolio value", () => {
    const margin = calculator.computeSubaccountMarginFromInputs({
      subaccountIndex: 0,
      collateralBalanceQuoteLots: "1000000",
      markets: [],
      spotCollaterals: [solSpotInput],
    });

    // notional: 2000 base lots * 50_000 = 100_000_000.
    // retention at 2/10 of the cap: 9500 - 1500 * 2/10 = 9200 bps.
    expect(margin.margin.spotCollateralNotionalQuoteLots).toBe("100000000");
    expect(margin.margin.spotCollateralDiscountedQuoteLots).toBe("92000000");
    expect(margin.margin.portfolioValueQuoteLots).toBe("101000000");
    expect(margin.margin.effectiveCollateralQuoteLots).toBe("93000000");
    // Spot stays out of the quote-side withdrawal collateral (the payout cap).
    expect(margin.margin.effectiveCollateralForWithdrawalsQuoteLots).toBe(
      "1000000"
    );
    // With no margin requirement the withdrawable amount is the quote balance,
    // not the spot on top of it.
    expect(margin.margin.withdrawableQuoteCollateralQuoteLots).toBe("1000000");
    expect(margin.margin.withdrawableQuoteCollateralPreLockQuoteLots).toBe(
      "1000000"
    );
    expect(margin.spotCollaterals).toEqual([
      {
        assetIndex: 4294901760,
        symbol: "SOL",
        pricingMarketSymbol: "SOL",
        balance: "2000000000",
        nativeUnitsPerBaseLot: "1000000",
        retainedBps: "9200",
        notionalQuoteLots: "100000000",
        discountedQuoteLots: "92000000",
      },
    ]);
  });

  it("values sub-base-lot dust with truncating division", () => {
    const margin = calculator.computeSubaccountMarginFromInputs({
      subaccountIndex: 0,
      collateralBalanceQuoteLots: "0",
      markets: [],
      spotCollaterals: [
        { ...solSpotInput, balance: "1500000500" }, // 1.5 SOL + 500 lamports
      ],
    });

    // 1500 base lots * 50_000 + floor(500 * 50_000 / 1e6) = 75_000_000 + 25.
    expect(margin.margin.spotCollateralNotionalQuoteLots).toBe("75000025");
  });

  it("uses the curve endpoints at zero balance and at the global cap", () => {
    const atCap = calculator.computeSubaccountMarginFromInputs({
      subaccountIndex: 0,
      collateralBalanceQuoteLots: "0",
      markets: [],
      spotCollaterals: [{ ...solSpotInput, balance: "10000000000" }],
    });
    // 10 SOL notional 500_000_000, retention at the cap = 8000 bps.
    expect(atCap.margin.spotCollateralDiscountedQuoteLots).toBe("400000000");

    const empty = calculator.computeSubaccountMarginFromInputs({
      subaccountIndex: 0,
      collateralBalanceQuoteLots: "0",
      markets: [],
      spotCollaterals: [{ ...solSpotInput, balance: "0" }],
    });
    expect(empty.margin.spotCollateralNotionalQuoteLots).toBe("0");
    expect(empty.margin.spotCollateralDiscountedQuoteLots).toBe("0");
  });

  it("prefers an explicit index price over the market mark", () => {
    const margin = calculator.computeSubaccountMarginFromInputs({
      subaccountIndex: 0,
      collateralBalanceQuoteLots: "0",
      markets: [],
      spotCollaterals: [{ ...solSpotInput, indexPriceTicks: "6000" }],
    });
    // 2000 base lots * 6000 * 10 = 120_000_000.
    expect(margin.margin.spotCollateralNotionalQuoteLots).toBe("120000000");
  });

  it("omits the spot fields when no spot collaterals are supplied", () => {
    const margin = calculator.computeSubaccountMarginFromInputs({
      subaccountIndex: 0,
      collateralBalanceQuoteLots: "1000000",
      markets: [],
    });
    expect(margin.margin.spotCollateralNotionalQuoteLots).toBeUndefined();
    expect(margin.margin.spotCollateralDiscountedQuoteLots).toBeUndefined();
    expect(margin.spotCollaterals).toBeUndefined();
    expect(margin.margin.effectiveCollateralQuoteLots).toBe("1000000");
  });

  it("values snapshot balances through the calculator's spot params", () => {
    // The trader-state manager builds inputs without asset params; the
    // calculator's registry must still value the balance.
    const calculatorWithSpot = createMarginCalculator(
      [{ ...solMarketParams, indexPriceTicks: "5000" }],
      spotCollateralParamsFromAssets(
        {
          assets: [
            {
              assetIndex: 4294901760,
              symbol: "SOL",
              decimals: 9,
              spot: {
                isActive: true,
                perpAssetIndex: 1,
                maxPerTraderBalance: 10_000_000_000n,
                maxGlobalBalance: 10_000_000_000n,
                currGlobalBalance: 2_000_000_000n,
                minMarginDiscountBps: 500,
                maxMarginDiscountBps: 2000,
                maxLiquidationDiscountBps: 0,
                minLiquidationSlippageBps: 0,
                maxLiquidationSize: 0n,
              },
            },
          ],
        },
        new Map([[1, "SOL"]])
      )
    );
    const inputs = buildSubaccountMarginInputsFromSnapshot({
      subaccountIndex: 0,
      collateral: "1000000",
      spotCollaterals: [
        { assetIndex: 4294901760, symbol: "SOL", balance: "2000000000" },
        // Not in the calculator's registry -> left unvalued, not an error.
        { assetIndex: 4294901761, symbol: "XYZ", balance: "5" },
      ],
    });

    const margin = calculatorWithSpot.computeSubaccountMarginFromInputs(inputs);
    expect(margin.spotCollaterals).toHaveLength(1);
    expect(margin.margin.effectiveCollateralQuoteLots).toBe("93000000");

    // Simulations must value the same balances through the calculator's
    // params rather than dropping the spot collateral.
    const simulation = calculatorWithSpot.simulateMargin({
      subaccount: inputs,
      actions: [],
    });
    expect(simulation.before.margin.effectiveCollateralQuoteLots).toBe(
      "93000000"
    );
    expect(simulation.after.margin.effectiveCollateralQuoteLots).toBe(
      "93000000"
    );
    const scenarios = calculatorWithSpot.simulateMarginScenarios({
      subaccount: inputs,
      scenarios: [{ label: "noop", actions: [] }],
    });
    expect(
      scenarios.scenarios[0]?.simulation.after.margin
        .spotCollateralDiscountedQuoteLots
    ).toBe("92000000");
    const fill = calculatorWithSpot.simulatePositionFill({
      subaccount: inputs,
      symbol: "SOL",
      side: "bid",
      baseLots: "1",
      priceTicks: "5000",
    });
    expect(fill.margin.margin.spotCollateralDiscountedQuoteLots).toBe(
      "92000000"
    );
  });

  it("reprices spot collateral along the liquidation price path", () => {
    const liquidationCalculator = createMarginCalculator(
      [
        {
          ...solMarketParams,
          indexPriceTicks: "5000",
          riskFactors: {
            ...solMarketParams.riskFactors,
            maintenanceMarginFactorBps: "5000",
          },
        },
      ],
      [
        {
          assetIndex: 4294901760,
          symbol: "SOL",
          perpSymbol: "SOL",
          decimals: 9,
          maxPerTraderBalance: 10_000_000_000n,
          maxGlobalBalance: 10_000_000_000n,
          currGlobalBalance: 2_000_000_000n,
          minMarginDiscountBps: 500,
          maxMarginDiscountBps: 2000,
        },
      ]
    );
    const inputs = {
      subaccountIndex: 0,
      collateralBalanceQuoteLots: "-20000000",
      nativeSolCollateralLamports: "2000000000",
      markets: [
        {
          symbol: "SOL",
          position: {
            basePositionLots: "1000",
            virtualQuotePositionLots: "-50000000",
            entryPriceTicks: "5000",
            unsettledFundingQuoteLots: "0",
            accumulatedFundingQuoteLots: "0",
          },
        },
      ],
    };
    const result =
      liquidationCalculator.computeSubaccountLiquidationPricesFromInputs(
        inputs
      );

    const liquidationTicks = Number(result.positions[0]?.liquidationPriceTicks);
    // Revaluing the two SOL of collateral at each candidate price produces a
    // lower boundary near $25 rather than treating its current $92 value as
    // fixed throughout the search.
    expect(liquidationTicks).toBeGreaterThan(2500);
    expect(liquidationTicks).toBeLessThan(2600);

    const margin =
      liquidationCalculator.computeSubaccountMarginFromInputs(inputs);
    const projected = computeSubaccountProjectedLiquidationFromMargin(
      margin,
      liquidationCalculator.markets
    );
    expect(projected.positions[0]?.staticLiquidationPriceTicks).toBe(
      result.positions[0]?.liquidationPriceTicks
    );
    expect(projected.positions[0]?.liquidationPriceTicks).toBe(
      result.positions[0]?.liquidationPriceTicks
    );
  });

  it("values an oracle-priced asset at a constant price", () => {
    // Same scale and price as the SOL market, but priced by the asset's own
    // oracle rather than bound to the market.
    const spotCollaterals = spotCollateralParamsFromAssets(
      {
        assets: [
          {
            assetIndex: 0xfffe0001,
            symbol: "JitoSOL",
            decimals: 9,
            spot: {
              isActive: true,
              perpAssetIndex: null,
              maxPerTraderBalance: 10_000_000_000n,
              maxGlobalBalance: 10_000_000_000n,
              currGlobalBalance: 2_000_000_000n,
              minMarginDiscountBps: 500,
              maxMarginDiscountBps: 2000,
              maxLiquidationDiscountBps: 0,
              minLiquidationSlippageBps: 0,
              maxLiquidationSize: 0n,
              oraclePrice: {
                ticks: 5000n,
                tickSize: 10n,
                baseLotDecimals: 3,
              },
            },
          },
        ],
      },
      new Map([[1, "SOL"]])
    );
    const calculator = createMarginCalculator(
      [
        {
          ...solMarketParams,
          indexPriceTicks: "5000",
          riskFactors: {
            ...solMarketParams.riskFactors,
            maintenanceMarginFactorBps: "5000",
          },
        },
      ],
      spotCollaterals
    );
    const inputs = {
      subaccountIndex: 0,
      collateralBalanceQuoteLots: "-20000000",
      spotCollateralBalances: { [String(0xfffe0001)]: "2000000000" },
      markets: [
        {
          symbol: "SOL",
          position: {
            basePositionLots: "1000",
            virtualQuotePositionLots: "-50000000",
            entryPriceTicks: "5000",
            unsettledFundingQuoteLots: "0",
            accumulatedFundingQuoteLots: "0",
          },
        },
      ],
    };

    const margin = calculator.computeSubaccountMarginFromInputs(inputs);
    expect(margin.spotCollaterals?.[0]?.pricingMarketSymbol).toBeUndefined();
    expect(margin.spotCollaterals?.[0]?.discountedQuoteLots).toBe("92000000");

    // The collateral keeps its $92 value as SOL falls, so the boundary sits
    // below the ~$25 of the market-priced case above.
    const liquidationTicks = Number(
      calculator.computeSubaccountLiquidationPricesFromInputs(inputs)
        .positions[0]?.liquidationPriceTicks
    );
    expect(liquidationTicks).toBeLessThan(2500);

    // An unset oracle price values the holding at zero instead of throwing.
    const unpriced = calculator.computeSubaccountMarginFromInputs({
      ...inputs,
      spotCollaterals: [
        {
          assetIndex: 0xfffe0001,
          symbol: "JitoSOL",
          balance: "2000000000",
          decimals: 9,
          oraclePrice: { ticks: "0", tickSize: "10", baseLotDecimals: 3 },
          maxGlobalBalance: "10000000000",
          minMarginDiscountBps: 500,
          maxMarginDiscountBps: 2000,
        },
      ],
    });
    expect(unpriced.spotCollaterals?.[0]?.balance).toBe("2000000000");
    expect(unpriced.spotCollaterals?.[0]?.notionalQuoteLots).toBe("0");
  });
});

describe("isolated margin simulation with spot collateral", () => {
  const calculator = createMarginCalculator([solMarketParams]);
  // Long 1 SOL (1000 base lots) at the 5000-tick mark, so uPnL is zero.
  const solLong = {
    symbol: "SOL",
    position: {
      basePositionLots: "1000",
      virtualQuotePositionLots: "-50000000",
      entryPriceTicks: "5000",
      unsettledFundingQuoteLots: "0",
      accumulatedFundingQuoteLots: "0",
    },
  };
  const isolatedWithSol = {
    subaccountIndex: 3,
    collateralBalanceQuoteLots: "10000000",
    markets: [solLong],
    spotCollaterals: [solSpotInput],
  };

  it("keeps an isolated subaccount's own spot collateral in margin and liquidation prices", () => {
    const result = calculator.simulateMargin({
      subaccount: isolatedWithSol,
      marginMode: "isolated",
      isolatedSymbol: "SOL",
      actions: [],
    });
    // 10_000_000 USDC + 2 SOL discounted to 9200 bps of 100_000_000.
    expect(result.after.margin.spotCollateralDiscountedQuoteLots).toBe(
      "92000000"
    );
    expect(result.after.margin.effectiveCollateralQuoteLots).toBe("102000000");
    // Without the SOL collateral this position liquidates at 4020 ticks.
    const liquidationTicks = BigInt(
      result.liquidationPrices.positions[0]?.liquidationPriceTicks ?? "4020"
    );
    expect(liquidationTicks).toBeLessThan(4020n);
  });

  it("starts a child projected from cross inputs with only the spot collateral moved into it", () => {
    const fromCross = { ...isolatedWithSol, subaccountIndex: 0 };
    const empty = calculator.simulateMargin({
      subaccount: fromCross,
      marginMode: "isolated",
      isolatedSymbol: "SOL",
      actions: [],
    });
    expect(empty.after.margin.effectiveCollateralQuoteLots).toBe("10000000");

    const funded = calculator.simulateMargin({
      subaccount: fromCross,
      marginMode: "isolated",
      isolatedSymbol: "SOL",
      isolatedSpotCollateralBalances: { "4294901760": "1000000000" },
      actions: [],
    });
    // 1 SOL: 50_000_000 notional at 9500 - 1500 * 1/10 = 9350 bps.
    expect(funded.after.margin.spotCollateralDiscountedQuoteLots).toBe(
      "46750000"
    );
    expect(funded.after.margin.effectiveCollateralQuoteLots).toBe("56750000");
  });

  it("adjusts spot collateral balances and rejects a negative result", () => {
    const deposit = calculator.simulateMargin({
      subaccount: isolatedWithSol,
      marginMode: "isolated",
      isolatedSymbol: "SOL",
      actions: [
        {
          type: "adjustSpotCollateral",
          assetIndex: 4294901760,
          amountDelta: "1000000000",
        },
      ],
    });
    expect(deposit.actionReports).toEqual([
      {
        type: "adjustSpotCollateral",
        assetIndex: 4294901760,
        amountDelta: "1000000000",
        previousBalance: "2000000000",
        newBalance: "3000000000",
      },
    ]);
    // 3 SOL: 150_000_000 notional at 9500 - 1500 * 3/10 = 9050 bps.
    expect(deposit.after.margin.spotCollateralDiscountedQuoteLots).toBe(
      "135750000"
    );
    expect(deposit.delta.effectiveCollateralQuoteLots).toBe("43750000");
    // The caller's inputs are untouched.
    expect(isolatedWithSol.spotCollaterals[0]?.balance).toBe("2000000000");

    const sweep = calculator.simulateMargin({
      subaccount: { ...isolatedWithSol, subaccountIndex: 0 },
      marginMode: "cross",
      actions: [
        {
          type: "adjustSpotCollateral",
          assetIndex: 4294901760,
          amountDelta: "-2000000000",
        },
      ],
    });
    expect(sweep.after.margin.effectiveCollateralQuoteLots).toBe("10000000");

    expect(() =>
      calculator.simulateMargin({
        subaccount: isolatedWithSol,
        marginMode: "isolated",
        isolatedSymbol: "SOL",
        actions: [
          {
            type: "adjustSpotCollateral",
            assetIndex: 4294901760,
            amountDelta: "-2000000001",
          },
        ],
      })
    ).toThrow("cannot go negative");
  });

  // An oracle-priced asset on the same curve as SOL: 1 JitoSOL = 50_000_000
  // notional, 9350 bps retained at 1/10 of the cap = 46_750_000 discounted.
  const jitoSolAssetIndex = 0xfffe0001;
  const calculatorWithJitoSol = createMarginCalculator(
    [solMarketParams],
    [
      {
        assetIndex: jitoSolAssetIndex,
        symbol: "JitoSOL",
        oraclePrice: { ticks: 5000n, tickSize: 10n, baseLotDecimals: 3 },
        decimals: 9,
        maxPerTraderBalance: 10_000_000_000n,
        maxGlobalBalance: 10_000_000_000n,
        currGlobalBalance: 0n,
        minMarginDiscountBps: 500,
        maxMarginDiscountBps: 2000,
      },
    ]
  );
  const addJitoSol = {
    type: "adjustSpotCollateral",
    assetIndex: jitoSolAssetIndex,
    amountDelta: "1000000000",
  } as const;

  it("values a moved-in asset that subaccount.spotCollaterals does not list from spotCollateralParams", () => {
    for (const spotCollaterals of [[], [solSpotInput]]) {
      const result = calculatorWithJitoSol.simulateMargin({
        subaccount: { ...isolatedWithSol, subaccountIndex: 0, spotCollaterals },
        marginMode: "isolated",
        isolatedSymbol: "SOL",
        isolatedSpotCollateralBalances: {
          [String(jitoSolAssetIndex)]: "1000000000",
        },
        actions: [],
      });
      expect(result.after.margin.spotCollateralDiscountedQuoteLots).toBe(
        "46750000"
      );
    }
  });

  it("adds an asset the subaccount does not hold yet, valued from params or the projected cross inputs", () => {
    // 2 SOL (92_000_000) stays; 1 JitoSOL is valued from spotCollateralParams.
    const fromParams = calculatorWithJitoSol.simulateMargin({
      subaccount: isolatedWithSol,
      marginMode: "isolated",
      isolatedSymbol: "SOL",
      actions: [addJitoSol],
    });
    expect(fromParams.after.margin.spotCollateralDiscountedQuoteLots).toBe(
      "138750000"
    );

    // A child projected from cross inputs drops the cross SOL balance but
    // still values SOL moved into it with the cross entry's metadata.
    const fromCross = calculator.simulateMargin({
      subaccount: { ...isolatedWithSol, subaccountIndex: 0 },
      marginMode: "isolated",
      isolatedSymbol: "SOL",
      actions: [
        {
          type: "adjustSpotCollateral",
          assetIndex: 4294901760,
          amountDelta: "1000000000",
        },
      ],
    });
    expect(fromCross.after.margin.spotCollateralDiscountedQuoteLots).toBe(
      "46750000"
    );
  });

  it("refuses to add an asset nothing can value instead of valuing it at zero", () => {
    expect(() =>
      calculator.simulateMargin({
        subaccount: {
          subaccountIndex: 3,
          collateralBalanceQuoteLots: "10000000",
          markets: [solLong],
        },
        marginMode: "isolated",
        isolatedSymbol: "SOL",
        actions: [addJitoSol],
      })
    ).toThrow("can value it");
  });

  it("adjusts native SOL held through the lamports shorthand", () => {
    const calculatorWithSpot = createMarginCalculator(
      [{ ...solMarketParams, indexPriceTicks: "5000" }],
      [
        {
          assetIndex: 4294901760,
          symbol: "SOL",
          perpSymbol: "SOL",
          decimals: 9,
          maxPerTraderBalance: 10_000_000_000n,
          maxGlobalBalance: 10_000_000_000n,
          currGlobalBalance: 0n,
          minMarginDiscountBps: 500,
          maxMarginDiscountBps: 2000,
        },
      ]
    );
    const result = calculatorWithSpot.simulateMargin({
      subaccount: {
        subaccountIndex: 2,
        collateralBalanceQuoteLots: "0",
        markets: [solLong],
        nativeSolCollateralLamports: "2000000000",
      },
      marginMode: "isolated",
      isolatedSymbol: "SOL",
      actions: [
        {
          type: "adjustSpotCollateral",
          assetIndex: 4294901760,
          amountDelta: "1000000000",
        },
      ],
    });
    expect(result.before.margin.spotCollateralDiscountedQuoteLots).toBe(
      "92000000"
    );
    expect(result.after.margin.spotCollateralDiscountedQuoteLots).toBe(
      "135750000"
    );
  });
});

describe("maxWithdrawableSpotCollateralFromMargin", () => {
  // Flat 10% discount: 1 SOL is 50_000_000 notional, 45_000_000 discounted.
  const flatSol = {
    ...solSpotInput,
    minMarginDiscountBps: 1000,
    maxMarginDiscountBps: 1000,
  };
  const params: SpotCollateralParams = {
    assetIndex: flatSol.assetIndex,
    symbol: "SOL",
    perpSymbol: "SOL",
    decimals: 9,
    maxPerTraderBalance: 1_000_000_000_000n,
    maxGlobalBalance: 10_000_000_000n,
    currGlobalBalance: 0n,
    minMarginDiscountBps: 1000,
    maxMarginDiscountBps: 1000,
  };
  const price = spotCollateralPrice(params, 5000n, 10n, 3);
  // Long 10 SOL from $45, marked at $50: 50_000_000 uPnL against
  // 50_000_000 initial margin, counted in full for trading but at 10% for
  // withdrawals.
  const calculator = createMarginCalculator([
    {
      ...solMarketParams,
      leverageTiers: [
        {
          upperBoundSize: "100000",
          maxLeverage: "10",
          limitOrderRiskFactorBps: "0",
        },
      ],
      upnlRiskFactor: "10000",
      upnlRiskFactorForWithdrawals: "1000",
    },
  ]);
  const margin = calculator.computeSubaccountMarginFromInputs({
    subaccountIndex: 0,
    collateralBalanceQuoteLots: "0",
    markets: [
      {
        symbol: "SOL",
        position: {
          basePositionLots: "10000",
          virtualQuotePositionLots: "-450000000",
          entryPriceTicks: "4500",
          unsettledFundingQuoteLots: "0",
          accumulatedFundingQuoteLots: "0",
        },
      },
    ],
    spotCollaterals: [flatSol],
  });

  it("checks the withdrawal against withdrawal uPnL, not trading uPnL", () => {
    expect(margin.margin.initialMarginQuoteLots).toBe("50000000");
    expect(margin.margin.discountedUnrealizedPnlQuoteLots).toBe("50000000");
    // Trading uPnL alone would free the whole 2 SOL; the 5_000_000 withdrawal
    // uPnL needs 1 SOL (45_000_000) retained.
    expect(
      maxWithdrawableSpotCollateralFromMargin(
        margin,
        params.assetIndex,
        params,
        price
      )
    ).toBe(1_000_000_000n);
  });

  it("charges a withdrawal fee against the collateral that backs the margin", () => {
    // A 9_000_000 fee raises the retained discounted value to 54_000_000:
    // 1.2 SOL stays, 0.8 SOL is free.
    expect(
      maxWithdrawableSpotCollateralFromMargin(
        margin,
        params.assetIndex,
        params,
        price,
        { withdrawalFeeQuoteLots: 9_000_000n }
      )
    ).toBe(800_000_000n);
    expect(() =>
      maxWithdrawableSpotCollateralFromMargin(
        margin,
        params.assetIndex,
        params,
        price,
        { withdrawalFeeQuoteLots: -1n }
      )
    ).toThrow(RangeError);
  });

  it("returns zero for an asset the subaccount does not hold", () => {
    expect(
      maxWithdrawableSpotCollateralFromMargin(
        margin,
        params.assetIndex + 1,
        { ...params, assetIndex: params.assetIndex + 1 },
        price
      )
    ).toBe(0n);
  });
});

describe("evaluateSubaccountSpotCollateral", () => {
  const NATIVE_SOL = 0xffff0000;
  const solParams: SpotCollateralParams = {
    assetIndex: NATIVE_SOL,
    symbol: "SOL",
    perpSymbol: "SOL",
    decimals: 9,
    maxPerTraderBalance: 100_000_000_000n,
    maxGlobalBalance: 10_000_000_000n,
    currGlobalBalance: 0n,
    minMarginDiscountBps: 500,
    maxMarginDiscountBps: 2000,
  };
  // $2 per whole token: one base lot is one token (10^6 atoms).
  const oracleParams: SpotCollateralParams = {
    assetIndex: 5,
    symbol: "ORA",
    oraclePrice: { ticks: 2_000_000n, tickSize: 1n, baseLotDecimals: 0 },
    decimals: 6,
    maxPerTraderBalance: 1_000_000_000_000n,
    maxGlobalBalance: 1_000_000_000_000n,
    currGlobalBalance: 0n,
    minMarginDiscountBps: 1000,
    maxMarginDiscountBps: 1000,
  };
  const unpricedOracleParams: SpotCollateralParams = {
    ...oracleParams,
    assetIndex: 6,
    symbol: "NOP",
    oraclePrice: { ticks: 0n, tickSize: 1n, baseLotDecimals: 0 },
  };
  const registryAsset = (
    assetIndex: number,
    symbol: string,
    spot: { isActive: boolean; oracle: boolean }
  ): CollateralAssetMetadata => ({
    assetIndex,
    symbol,
    decimals: 6,
    spot: {
      isActive: spot.isActive,
      maxPerTraderBalance: 1n,
      maxGlobalBalance: 1n,
      currGlobalBalance: 0n,
      minMarginDiscountBps: 0,
      maxMarginDiscountBps: 0,
      maxLiquidationDiscountBps: 0,
      minLiquidationSlippageBps: 0,
      maxLiquidationSize: 0n,
      ...(spot.oracle
        ? {
            oraclePrice: {
              ticks: 1n,
              tickSize: 1n,
              baseLotDecimals: 0,
              staleThresholdSlots: 0n,
            },
          }
        : { perpAssetIndex: 1 }),
    },
  });
  const spotCollaterals = [solParams, oracleParams, unpricedOracleParams];
  const subaccount = {
    spotCollateralBalances: {
      [String(NATIVE_SOL)]: "2000000000", // 2 SOL
      "5": "3000000", // 3 ORA
      "6": "4000000",
      "7": "1",
      "8": "2",
      "99": "3",
      "100": "0",
    },
  };
  const solWithIndex = { ...solMarketParams, indexPriceTicks: "5000" };

  it("values eligible assets and reports every other held asset with its reason", () => {
    const valuation = evaluateSubaccountSpotCollateral({
      subaccount,
      spotCollaterals,
      paramsBySymbol: { SOL: solWithIndex },
      registry: {
        assets: [
          registryAsset(7, "OFF", { isActive: false, oracle: false }),
          registryAsset(8, "DIS", { isActive: true, oracle: true }),
        ],
      },
      disabledOracleAssetIndices: new Set([8]),
    });

    const unvalued = {
      priceUsd: null,
      notionalQuoteLots: null,
      retainedBps: null,
      discountedQuoteLots: null,
    };
    expect(valuation.assets).toEqual([
      {
        assetIndex: 5,
        symbol: "ORA",
        decimals: 6,
        balanceAtoms: 3_000_000n,
        status: "eligible",
        priceSource: "standalone_oracle",
        priceUsd: 2,
        notionalQuoteLots: 6_000_000n,
        retainedBps: 9000,
        discountedQuoteLots: 5_400_000n,
      },
      {
        assetIndex: 6,
        symbol: "NOP",
        decimals: 6,
        balanceAtoms: 4_000_000n,
        status: "missing_price",
        priceSource: "standalone_oracle",
        ...unvalued,
      },
      {
        assetIndex: 7,
        symbol: "OFF",
        decimals: 6,
        balanceAtoms: 1n,
        status: "inactive",
        priceSource: "perp_market",
        ...unvalued,
      },
      {
        assetIndex: 8,
        symbol: "DIS",
        decimals: 6,
        balanceAtoms: 2n,
        status: "oracle_disabled",
        priceSource: "standalone_oracle",
        ...unvalued,
      },
      {
        assetIndex: 99,
        symbol: null,
        decimals: null,
        balanceAtoms: 3n,
        status: "missing_registry",
        priceSource: null,
        ...unvalued,
      },
      {
        // 2 SOL at $50: retention 9500 - 1500 * 2/10 = 9200 bps.
        assetIndex: NATIVE_SOL,
        symbol: "SOL",
        decimals: 9,
        balanceAtoms: 2_000_000_000n,
        status: "eligible",
        priceSource: "perp_market",
        priceUsd: 50,
        notionalQuoteLots: 100_000_000n,
        retainedBps: 9200,
        discountedQuoteLots: 92_000_000n,
      },
    ]);
    expect(valuation.hasUnvaluedAssets).toBe(true);
    expect(valuation.totalNotionalQuoteLots).toBe(106_000_000n);
    expect(valuation.totalDiscountedQuoteLots).toBe(97_400_000n);

    // The margin calculator counts the same eligible value.
    const margin = createMarginCalculator(
      [solWithIndex],
      spotCollaterals
    ).computeSubaccountMarginFromInputs({
      subaccountIndex: 0,
      collateralBalanceQuoteLots: "0",
      markets: [],
      ...subaccount,
    });
    expect(margin.margin.spotCollateralDiscountedQuoteLots).toBe("97400000");
  });

  it("reports a perp-priced asset without an index price, and unknown holdings without a registry", () => {
    const valuation = evaluateSubaccountSpotCollateral({
      subaccount: {
        nativeSolCollateralLamports: "1000000000",
        spotCollateralBalances: { "7": "1" },
      },
      spotCollaterals,
      paramsBySymbol: { SOL: solMarketParams },
    });
    expect(
      valuation.assets.map(({ assetIndex, status }) => ({
        assetIndex,
        status,
      }))
    ).toEqual([
      { assetIndex: 7, status: "missing_registry" },
      { assetIndex: NATIVE_SOL, status: "missing_price" },
    ]);
    expect(valuation.hasUnvaluedAssets).toBe(true);
    expect(valuation.totalDiscountedQuoteLots).toBe(0n);
  });

  it("prices a token whose base lot holds 100 tokens (negative baseLotDecimals)", () => {
    // One base lot is 10^(6 - -2) atoms = 100 tokens at 200_000_000 quote
    // lots ($200), so $2 per token.
    const lotParams: SpotCollateralParams = {
      ...oracleParams,
      oraclePrice: {
        ticks: 200_000_000n,
        tickSize: 1n,
        baseLotDecimals: -2,
      },
    };
    const balances = { spotCollateralBalances: { "5": "300000000" } }; // 300
    const valuation = evaluateSubaccountSpotCollateral({
      subaccount: balances,
      spotCollaterals: [lotParams],
      paramsBySymbol: {},
    });
    expect(valuation.assets).toEqual([
      {
        assetIndex: 5,
        symbol: "ORA",
        decimals: 6,
        balanceAtoms: 300_000_000n,
        status: "eligible",
        priceSource: "standalone_oracle",
        priceUsd: 2,
        notionalQuoteLots: 600_000_000n,
        retainedBps: 9000,
        discountedQuoteLots: 540_000_000n,
      },
    ]);
    expect(valuation.totalNotionalQuoteLots).toBe(600_000_000n);
    expect(valuation.totalDiscountedQuoteLots).toBe(540_000_000n);
  });

  it("prices an asset without perpSymbol from the market named by its symbol, as margin does", () => {
    const { perpSymbol: _perpSymbol, ...bySymbol } = solParams;
    const valuation = evaluateSubaccountSpotCollateral({
      subaccount: { nativeSolCollateralLamports: "2000000000" },
      spotCollaterals: [bySymbol],
      paramsBySymbol: { SOL: solWithIndex },
    });
    // 2 SOL at $50: retention 9500 - 1500 * 2/10 = 9200 bps.
    expect(valuation.assets).toEqual([
      {
        assetIndex: NATIVE_SOL,
        symbol: "SOL",
        decimals: 9,
        balanceAtoms: 2_000_000_000n,
        status: "eligible",
        priceSource: "perp_market",
        priceUsd: 50,
        notionalQuoteLots: 100_000_000n,
        retainedBps: 9200,
        discountedQuoteLots: 92_000_000n,
      },
    ]);
    const margin = createMarginCalculator(
      [solWithIndex],
      [bySymbol]
    ).computeSubaccountMarginFromInputs({
      subaccountIndex: 0,
      collateralBalanceQuoteLots: "0",
      markets: [],
      nativeSolCollateralLamports: "2000000000",
    });
    expect(margin.margin.spotCollateralDiscountedQuoteLots).toBe("92000000");
  });
});
