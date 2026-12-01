import { describe, expect, it } from "vitest";
import {
  buildNormalizedMarketParamsBySymbol,
  computeSubaccountMarginFromInputs,
  isCollateralSwapAllowed,
  projectCollateralSwap,
  type CollateralSwapAccount,
  type MarketParams,
  type SubaccountMarginInputs,
} from "@/margin";

const asset = { assetIndex: 0xffff0000, symbol: "SOL", decimals: 9 };
const quoteAsset = { assetIndex: -1, symbol: "USDC", decimals: 6 };
const market: MarketParams = {
  symbol: "SOL",
  assetId: 1,
  baseLotDecimals: 2,
  tickSize: "100",
  markPriceTicks: "15000",
  leverageTiers: [
    {
      upperBoundSize: "1000",
      maxLeverage: "100",
      limitOrderRiskFactorBps: "9000",
    },
  ],
  riskFactors: {
    maintenanceMarginFactorBps: "5000",
    backstopMarginFactorBps: "2000",
    highRiskMarginFactorBps: "1000",
  },
  cancelOrderRiskFactorBps: "7500",
  upnlRiskFactor: "8000",
  upnlRiskFactorForWithdrawals: "5000",
  isolatedOnly: false,
};
const markets = buildNormalizedMarketParamsBySymbol([market]);
const metadata = {
  isActive: true,
  maxPerTraderBalance: 1_000_000_000n,
  maxGlobalBalance: 10_000_000_000_000n,
  currGlobalBalance: 0n,
  minMarginDiscountBps: 2000,
  maxMarginDiscountBps: 2000,
  maxLiquidationDiscountBps: 0,
  minLiquidationSlippageBps: 0,
  maxLiquidationSize: 1_000_000_000n,
};
const calculate = (
  balances: CollateralSwapAccount,
  inputs: SubaccountMarginInputs
) =>
  computeSubaccountMarginFromInputs(
    {
      ...inputs,
      collateralBalanceQuoteLots: String(balances.collateralQuoteLots),
      spotCollaterals: (balances.spotCollaterals ?? [])
        .filter(({ balance }) => balance > 0n)
        .map(({ balance }) => ({
          ...asset,
          balance: String(balance),
          pricingMarketSymbol: "SOL",
          indexPriceTicks: "15000",
          maxGlobalBalance: String(metadata.maxGlobalBalance),
          minMarginDiscountBps: 2000,
          maxMarginDiscountBps: 2000,
        })),
    },
    markets
  );
const preview = ({
  collateral,
  inputs,
  amountIn = 7_500_000n,
  minimumOutput,
  cap = metadata.maxPerTraderBalance,
}: {
  collateral: bigint;
  inputs: SubaccountMarginInputs;
  amountIn?: bigint;
  minimumOutput: bigint;
  cap?: bigint;
}) => {
  const balances = {
    subaccountIndex: 0,
    collateralQuoteLots: collateral,
    spotCollaterals: [],
  };
  const projected = projectCollateralSwap({
    subaccount: balances,
    asset: quoteAsset,
    destinationAsset: asset,
    amountInAtoms: amountIn,
    minAmountOutAtoms: minimumOutput,
    assets: [{ ...asset, spot: { ...metadata, maxPerTraderBalance: cap } }],
    unsettledFundingQuoteLots: inputs.markets.reduce(
      (sum, { position }) =>
        sum + BigInt(position?.unsettledFundingQuoteLots ?? "0"),
      0n
    ),
  });
  if (projected === null) throw new Error("Expected a valid swap projection");
  const before = calculate(balances, inputs);
  const after = calculate(projected, inputs);
  return {
    before,
    after,
    isAllowed: isCollateralSwapAllowed({
      before,
      after,
      lockedDeposit: inputs.lockedDeposit,
    }),
  };
};
const positionInputs = (entryTicks = "15000"): SubaccountMarginInputs => ({
  subaccountIndex: 0,
  collateralBalanceQuoteLots: "9000000",
  markets: [
    {
      symbol: "SOL",
      position: {
        basePositionLots: "500",
        virtualQuotePositionLots: String(-500n * BigInt(entryTicks) * 100n),
        entryPriceTicks: entryTicks,
        unsettledFundingQuoteLots: "0",
        accumulatedFundingQuoteLots: "0",
      },
    },
  ],
});

const fundingMarket = (
  funding: string
): SubaccountMarginInputs["markets"][number] => ({
  symbol: "SOL",
  position: {
    basePositionLots: "0",
    virtualQuotePositionLots: "0",
    entryPriceTicks: "15000",
    unsettledFundingQuoteLots: funding,
    accumulatedFundingQuoteLots: "0",
  },
});

describe("collateral swap eligibility", () => {
  it.each([
    { minimumOutput: 50_000_000n, cap: 1_000_000_000n, allowed: true },
    { minimumOutput: 49_500_000n, cap: 1_000_000_000n, allowed: false },
    { minimumOutput: 50_000_000n, cap: 40_000_000n, allowed: false },
  ])(
    "uses protected output $minimumOutput under the destination cap $cap",
    ({ minimumOutput, cap, allowed }) => {
      const result = preview({
        collateral: 9_000_000n,
        inputs: positionInputs(),
        minimumOutput,
        cap,
      });
      expect(result.isAllowed).toBe(allowed);
      expect(result.after.margin.initialMarginQuoteLots).toBe("7500000");
    }
  );

  it.each([
    {
      collateral: -100_000_000n,
      funding: 0n,
      minimumOutput: 99_999_999n,
      allowed: false,
    },
    {
      collateral: -100_000_000n,
      funding: 0n,
      minimumOutput: 100_000_000n,
      allowed: true,
    },
    {
      collateral: 0n,
      funding: -100_000_000n,
      minimumOutput: 99_999_999n,
      allowed: false,
    },
    {
      collateral: -110_000_000n,
      funding: 10_000_000n,
      minimumOutput: 100_000_000n,
      allowed: true,
    },
  ])(
    "requires the USDC minimum to clear settled debt ($collateral, $funding, $minimumOutput)",
    ({ collateral, funding, minimumOutput, allowed }) => {
      const balances: CollateralSwapAccount = {
        subaccountIndex: 0,
        collateralQuoteLots: collateral,
        spotCollaterals: [{ ...asset, balance: 10_000_000_000n }],
      };
      const inputs: SubaccountMarginInputs = {
        subaccountIndex: 0,
        collateralBalanceQuoteLots: String(collateral),
        markets: [fundingMarket(String(funding))],
      };
      const before = calculate(balances, inputs);
      expect(before.margin.riskState).toBe("healthy");
      const projected = projectCollateralSwap({
        subaccount: balances,
        asset,
        destinationAsset: quoteAsset,
        amountInAtoms: 1_000_000_000n,
        minAmountOutAtoms: minimumOutput,
        assets: [{ ...asset, spot: metadata }],
        unsettledFundingQuoteLots: funding,
      });
      expect(projected !== null).toBe(allowed);
      if (projected !== null) {
        expect(
          isCollateralSwapAllowed({
            before,
            after: calculate(projected, inputs),
          })
        ).toBe(true);
      }
    }
  );

  it("rejects a swap that trading PnL credit would incorrectly allow", () => {
    const { before, after, isAllowed } = preview({
      collateral: 6_000_000n,
      inputs: positionInputs("14900"),
      amountIn: 6_000_000n,
      minimumOutput: 39_600_000n,
    });
    expect(before.margin.effectiveCollateralQuoteLots).toBe("10000000");
    expect(after.margin.effectiveCollateralQuoteLots).toBe("8752000");
    expect(after.margin.effectiveCollateralForWithdrawalsQuoteLots).toBe(
      "2500000"
    );
    expect(isAllowed).toBe(false);
  });

  it.each([
    { consumed: "0", funding: "0", collateral: 100_000_000n, allowed: false },
    {
      consumed: "50000000",
      funding: "0",
      collateral: 100_000_000n,
      allowed: true,
    },
    {
      consumed: "0",
      funding: "-100000000",
      collateral: 150_000_000n,
      allowed: true,
    },
    {
      consumed: "0",
      funding: "-10000000",
      collateral: 100_000_000n,
      allowed: false,
    },
  ])(
    "preserves the reserve after $consumed consumed and $funding funding",
    ({ consumed, funding, collateral, allowed }) => {
      const inputs: SubaccountMarginInputs = {
        subaccountIndex: 0,
        collateralBalanceQuoteLots: String(collateral),
        lockedDeposit: {
          lockedQuoteLots: "100000000",
          consumedQuoteLots: consumed,
        },
        markets: [fundingMarket(funding)],
      };
      const result = preview({
        collateral,
        inputs,
        amountIn: 50_000_000n,
        minimumOutput: 330_000_000n,
      });
      expect(result.after.margin.initialMarginQuoteLots).toBe("0");
      expect(result.isAllowed).toBe(allowed);
    }
  );
});
