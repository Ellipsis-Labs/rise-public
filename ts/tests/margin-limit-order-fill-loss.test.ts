import { describe, expect, it } from "vitest";
import {
  computeDraftOrderMarginRequirementFromInputs,
  createMarginCalculator,
} from "@/margin";
import type { MarketParams } from "@/margin";

// Mirrors the canonical Rust test
// `adverse_fill_loss_is_left_out_of_initial_margin`
// (program-core/exchange/src/margin.rs): tick size 10, mark price 100 ticks
// (= 1000 quote lots per base lot), flat 10x leverage, 100% limit-order risk
// factor so the leverage-based order margin is undiscounted.
const fillLossMarketParams = (): MarketParams => ({
  symbol: "TEST-PERP",
  assetId: 1,
  markPriceTicks: "100",
  tickSize: "10",
  baseLotDecimals: 0,
  leverageTiers: [
    {
      upperBoundSize: "1000000",
      maxLeverage: "10",
      limitOrderRiskFactorBps: "10000",
    },
  ],
  riskFactors: {
    maintenanceMarginFactorBps: "5000",
    backstopMarginFactorBps: "4000",
    highRiskMarginFactorBps: "3000",
  },
  cancelOrderRiskFactorBps: "5500",
  upnlRiskFactor: "5000",
  upnlRiskFactorForWithdrawals: "7500",
  isolatedOnly: false,
});

type TestOrder = {
  side: "bid" | "ask";
  priceTicks: string;
  sizeRemainingLots: string;
  reduceOnly: boolean;
};

const computeMargin = (orders: TestOrder[]) => {
  const calculator = createMarginCalculator([fillLossMarketParams()]);
  const result = calculator.computeSubaccountMarginFromInputs({
    subaccountIndex: 0,
    collateralBalanceQuoteLots: "0",
    markets: [
      {
        symbol: "TEST-PERP",
        limitOrders: orders.map((order, index) => ({
          orderSequenceNumber: String(index),
          side: order.side,
          priceTicks: order.priceTicks,
          sizeRemainingLots: order.sizeRemainingLots,
          initialSizeLots: order.sizeRemainingLots,
          reduceOnly: order.reduceOnly,
        })),
      },
    ],
  });
  return result.margin;
};

const order = (side: "bid" | "ask", priceTicks: string): TestOrder => ({
  side,
  priceTicks,
  sizeRemainingLots: "10",
  reduceOnly: false,
});

describe("resting order fill loss", () => {
  // Ten lots bid at 200 lose 10 * (2000 - 1000) = 10_000 and ten lots
  // offered at 50 lose 10 * (1000 - 500) = 5_000. With both resting only one
  // side can fill adversely, so the loss is 10_000, not the 15_000 sum. The
  // orders' initial margin is 1_000 either way.
  it.each([
    { orders: [order("bid", "200")], fillLoss: "10000", ec: "-10000" },
    { orders: [order("ask", "50")], fillLoss: "5000", ec: "-5000" },
    {
      orders: [order("bid", "50"), order("ask", "200")],
      fillLoss: "0",
      ec: "0",
    },
    {
      orders: [order("bid", "200"), order("ask", "50")],
      fillLoss: "10000",
      ec: "-10000",
    },
  ])(
    "comes off effective collateral, not initial margin: $orders",
    ({ orders, fillLoss, ec }) => {
      const margin = computeMargin(orders);
      expect(margin.initialMarginQuoteLots).toBe("1000");
      expect(margin.fillLossQuoteLots).toBe(fillLoss);
      expect(margin.effectiveCollateralQuoteLots).toBe(ec);
    }
  );
});

const computeMarginWithPosition = (
  basePositionLots: string,
  orders: TestOrder[]
) => {
  const calculator = createMarginCalculator([fillLossMarketParams()]);
  const result = calculator.computeSubaccountMarginFromInputs({
    subaccountIndex: 0,
    collateralBalanceQuoteLots: "0",
    markets: [
      {
        symbol: "TEST-PERP",
        position: {
          basePositionLots,
          virtualQuotePositionLots: "0",
          entryPriceTicks: "0",
          unsettledFundingQuoteLots: "0",
          accumulatedFundingQuoteLots: "0",
        },
        limitOrders: orders.map((order, index) => ({
          orderSequenceNumber: String(index),
          side: order.side,
          priceTicks: order.priceTicks,
          sizeRemainingLots: order.sizeRemainingLots,
          initialSizeLots: order.sizeRemainingLots,
          reduceOnly: order.reduceOnly,
        })),
      },
    ],
  });
  return result.margin;
};

describe("reduce-only fill-loss capping by opposite position", () => {
  it("reserves an ordinary reversal after a capped reduce-only close", () => {
    for (const side of ["ask", "bid"] as const) {
      const margin = computeMarginWithPosition(side === "ask" ? "5" : "-5", [
        {
          side,
          priceTicks: "100",
          sizeRemainingLots: "1000",
          reduceOnly: true,
        },
        {
          side,
          priceTicks: "100",
          sizeRemainingLots: "10",
          reduceOnly: false,
        },
      ]);
      // Five RO lots close the position; the ordinary order opens ten lots.
      expect(margin.initialMarginQuoteLots).toBe("1000");
    }
  });

  it("caps a huge reduce-only order to the small opposite position", () => {
    // Long 5 lots with a reduce-only ask of 1_000 lots at 50 ticks. Only 5 lots
    // can actually reduce the long, so the fill loss is 5 * (1000 - 500) =
    // 2_500. Uncapped it would be 500_000.
    const margin = computeMarginWithPosition("5", [
      {
        side: "ask",
        priceTicks: "50",
        sizeRemainingLots: "1000",
        reduceOnly: true,
      },
    ]);
    expect(margin.fillLossQuoteLots).toBe("2500");
  });

  it("charges no fill loss for a reduce-only order on the position's own side", () => {
    // Long 5 lots with a reduce-only bid: a bid would increase the long, so it
    // is capped to zero.
    const margin = computeMarginWithPosition("5", [
      {
        side: "bid",
        priceTicks: "200",
        sizeRemainingLots: "1000",
        reduceOnly: true,
      },
    ]);
    expect(margin.fillLossQuoteLots).toBe("0");
  });

  it("charges the full fill loss when reduce-only fits within the position", () => {
    // Short 10 lots with a reduce-only bid of 10 lots at 200 ticks: not
    // capped, so the fill loss is 10 * (2000 - 1000) = 10_000.
    const margin = computeMarginWithPosition("-10", [
      {
        side: "bid",
        priceTicks: "200",
        sizeRemainingLots: "10",
        reduceOnly: true,
      },
    ]);
    expect(margin.fillLossQuoteLots).toBe("10000");
  });
});

it("uses FIFO trading exposure only for the supplied market and keeps withdrawal reserves", () => {
  const params = fillLossMarketParams();
  params.leverageTiers[0].limitOrderRiskFactorBps = "5000";
  const calculator = createMarginCalculator([params]);
  // The later order of each pair either has a book sequence number or is not
  // on the book yet. An order that is not on the book joins the back of its
  // price level; ranking it first, or failing to rank it, breaks these cases.
  for (const [roFirst, laterId] of [
    [true, "2"],
    [false, "2"],
    [true, "not-on-the-book"],
    [false, "not-on-the-book"],
  ] as const) {
    const market = {
      symbol: params.symbol,
      position: {
        basePositionLots: "10",
        virtualQuotePositionLots: "-10000",
        entryPriceTicks: "100",
        unsettledFundingQuoteLots: "0",
        accumulatedFundingQuoteLots: "0",
      },
      limitOrders: [
        {
          orderSequenceNumber: roFirst ? "1" : laterId,
          side: "ask" as const,
          priceTicks: "99",
          sizeRemainingLots: "10",
          initialSizeLots: "10",
          reduceOnly: true,
        },
        {
          orderSequenceNumber: roFirst ? laterId : "1",
          side: "ask" as const,
          priceTicks: "99",
          sizeRemainingLots: "20",
          initialSizeLots: "20",
          reduceOnly: false,
        },
      ],
    };
    const inputs = {
      subaccountIndex: 0,
      collateralBalanceQuoteLots: "10000",
      markets: [market],
    };
    const ordered = calculator.computeSubaccountMarginFromInputs(inputs, {
      tradingMarketSymbol: params.symbol,
    });
    const aggregate = calculator.computeSubaccountMarginFromInputs(inputs);
    // Position margin 1_000 plus discounted reversal margin 500 when the RO
    // close ranks first; withdrawals charge the undiscounted 1_000.
    expect(ordered.margin.initialMarginQuoteLots).toBe(
      roFirst ? "1500" : "1000"
    );
    expect(ordered.margin.initialMarginForWithdrawalsQuoteLots).toBe("2000");
    expect(aggregate.margin.initialMarginQuoteLots).toBe("1500");
  }
});

it("prices a draft order as the newest order at its price", () => {
  // Long 10 with an ordinary ask of 20 at 99. A reduce-only draft ask of 10
  // at 99 joins behind it: the 20 closes the long and opens a short first, so
  // the draft adds no exposure. It still adds fill loss against the mark of
  // 100: 10 lots * 1 tick * 10 quote lots per tick = 100. Ranked ahead
  // of the 20 it would also add the 500 that separates the orderings above.
  const params = fillLossMarketParams();
  params.leverageTiers[0].limitOrderRiskFactorBps = "5000";
  const requirement = computeDraftOrderMarginRequirementFromInputs({
    subaccount: {
      subaccountIndex: 0,
      collateralBalanceQuoteLots: "10000",
      markets: [
        {
          symbol: params.symbol,
          position: {
            basePositionLots: "10",
            virtualQuotePositionLots: "-10000",
            entryPriceTicks: "100",
            unsettledFundingQuoteLots: "0",
            accumulatedFundingQuoteLots: "0",
          },
          limitOrders: [
            {
              orderSequenceNumber: "1",
              side: "ask",
              priceTicks: "99",
              sizeRemainingLots: "20",
              initialSizeLots: "20",
              reduceOnly: false,
            },
          ],
        },
      ],
    },
    markets: [params],
    draftOrder: {
      symbol: params.symbol,
      side: "ask",
      orderType: "limit",
      priceTicks: "99",
      sizeBaseLots: "10",
      reduceOnly: true,
    },
    options: { tradingMarketSymbol: params.symbol },
  });
  expect(requirement.protocolMarginRequirementQuoteLots).toBe("100");
});
