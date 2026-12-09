import { maxBigInt, minBigInt, toBigInt } from "./math";
import type {
  LimitOrderMarginInput,
  LimitOrderMarginState,
  SubaccountMarginInputs,
} from "./types";

const isActiveOrder = (order: LimitOrderMarginInput): boolean =>
  order.status ? order.status === "active" : true;

/**
 * Aggregate active orders into a `LimitOrderMarginState`.
 *
 * `basePositionLots` is the signed base-lot position; reduce-only totals are
 * capped by the position they can actually reduce (a reduce-only ask can only
 * reduce a long, a reduce-only bid only a short), mirroring the canonical
 * `From<&TraderPositionState>`. Without the cap a large reduce-only order
 * against a small opposite position would over-reserve adverse-fill margin.
 */
export const buildLimitOrderMarginStateFromOrders = (
  orders: LimitOrderMarginInput[],
  basePositionLots: bigint = 0n
): LimitOrderMarginState =>
  buildLimitOrderMarginStateFromOrdersInternal(orders, basePositionLots);

export const buildLimitOrderMarginStateFromOrdersAtMark = (
  orders: LimitOrderMarginInput[],
  basePositionLots: bigint = 0n,
  markPriceTicks: bigint
): LimitOrderMarginState =>
  buildLimitOrderMarginStateFromOrdersInternal(
    orders,
    basePositionLots,
    markPriceTicks
  );

const buildLimitOrderMarginStateFromOrdersInternal = (
  orders: LimitOrderMarginInput[],
  basePositionLots: bigint,
  markPriceTicks?: bigint
): LimitOrderMarginState => {
  let totalNonReduceOnlyBidBaseLots = 0n;
  let totalNonReduceOnlyAskBaseLots = 0n;
  let totalReduceOnlyBidBaseLots = 0n;
  let totalReduceOnlyAskBaseLots = 0n;
  let highestBid = 0n;
  let lowestAsk = 0n;
  let numBidOrders = 0;
  let numAskOrders = 0;

  for (const order of orders) {
    if (!isActiveOrder(order)) {
      continue;
    }
    const size = toBigInt(order.sizeRemainingLots);
    const priceTicks = toBigInt(order.priceTicks);
    if (order.side === "bid") {
      numBidOrders += 1;
      if (
        (markPriceTicks === undefined || priceTicks > markPriceTicks) &&
        priceTicks > highestBid
      ) {
        highestBid = priceTicks;
      }
      if (order.reduceOnly) {
        totalReduceOnlyBidBaseLots += size;
      } else {
        totalNonReduceOnlyBidBaseLots += size;
      }
    } else {
      numAskOrders += 1;
      if (
        (markPriceTicks === undefined || priceTicks < markPriceTicks) &&
        (lowestAsk === 0n || priceTicks < lowestAsk)
      ) {
        lowestAsk = priceTicks;
      }
      if (order.reduceOnly) {
        totalReduceOnlyAskBaseLots += size;
      } else {
        totalNonReduceOnlyAskBaseLots += size;
      }
    }
  }

  // A reduce-only ask can only reduce a long position; a reduce-only bid only a
  // short. Cap each reduce-only total by the reducible position size.
  const reducibleLong = basePositionLots > 0n ? basePositionLots : 0n;
  const reducibleShort = basePositionLots < 0n ? -basePositionLots : 0n;
  const cappedReduceOnlyAskBaseLots = minBigInt(
    totalReduceOnlyAskBaseLots,
    reducibleLong
  );
  const cappedReduceOnlyBidBaseLots = minBigInt(
    totalReduceOnlyBidBaseLots,
    reducibleShort
  );

  return {
    numAskOrders,
    numBidOrders,
    lowestAsk: lowestAsk.toString(),
    highestBid: highestBid.toString(),
    totalNonReduceOnlyAskBaseLots: totalNonReduceOnlyAskBaseLots.toString(),
    totalReduceOnlyAskBaseLots: cappedReduceOnlyAskBaseLots.toString(),
    totalNonReduceOnlyBidBaseLots: totalNonReduceOnlyBidBaseLots.toString(),
    totalReduceOnlyBidBaseLots: cappedReduceOnlyBidBaseLots.toString(),
  };
};

/**
 * Quote collateral after every position's unsettled funding settles, in quote
 * lots: `collateralBalanceQuoteLots + sum(unsettledFundingQuoteLots)`. This is
 * the USDC balance a withdrawal, transfer, or child → parent sweep acts on,
 * since each settles funding first. Negative when funding owed exceeds the
 * balance.
 */
export const settledQuoteCollateralQuoteLots = (
  subaccount: Pick<
    SubaccountMarginInputs,
    "collateralBalanceQuoteLots" | "markets"
  >
): bigint =>
  subaccount.markets.reduce(
    (total, market) =>
      total + toBigInt(market.position?.unsettledFundingQuoteLots ?? "0"),
    toBigInt(subaccount.collateralBalanceQuoteLots)
  );

/**
 * Quote lots that cover a negative settled quote balance
 * (`settledQuoteCollateralQuoteLots`), or `0n` when it is not negative. Spot
 * collateral sweeps from an isolated child are silent no-ops while that
 * balance is negative; pass this as `coverQuoteDebtQuoteLots` to
 * `buildCloseAndSweepIsolatedSubaccountFlow` to cover it from subaccount 0
 * first.
 */
export const quoteDebtToCoverQuoteLots = (
  subaccount: Pick<
    SubaccountMarginInputs,
    "collateralBalanceQuoteLots" | "markets"
  >
): bigint => {
  const settled = settledQuoteCollateralQuoteLots(subaccount);
  return settled < 0n ? -settled : 0n;
};

/** Undefined for an order that is not on the book yet. */
const bookSequenceNumber = (
  order: LimitOrderMarginInput
): bigint | undefined =>
  /^\d+$/.test(order.orderSequenceNumber)
    ? BigInt(order.orderSequenceNumber)
    : undefined;

/** Walk each side in matching order, including FIFO ties. */
export const orderedPositionBounds = (
  orders: LimitOrderMarginInput[],
  position: bigint
): { maxLong: bigint; maxShort: bigint } => {
  let maxLong = maxBigInt(position, 0n);
  let minShort = minBigInt(position, 0n);
  for (const side of ["bid", "ask"] as const) {
    const direction = side === "bid" ? -1 : 1;
    const sorted = orders
      .filter((order) => isActiveOrder(order) && order.side === side)
      .sort((a, b) => {
        const price = toBigInt(a.priceTicks) - toBigInt(b.priceTicks);
        if (price !== 0n) return (price < 0n ? -1 : 1) * direction;
        const aSequence = bookSequenceNumber(a);
        const bSequence = bookSequenceNumber(b);
        // A new order joins the back of its price level on either side. The
        // sort is stable, so several of them keep the order they were given.
        if (aSequence === undefined || bSequence === undefined) {
          return (
            Number(aSequence === undefined) - Number(bSequence === undefined)
          );
        }
        const fifo = aSequence - bSequence;
        return fifo === 0n ? 0 : (fifo < 0n ? -1 : 1) * direction;
      });
    let current = position;
    for (const order of sorted) {
      const size = toBigInt(order.sizeRemainingLots);
      if (size < 0n) throw new Error("Order quantity cannot be negative");
      const capacity = maxBigInt(side === "bid" ? -current : current, 0n);
      const filled = order.reduceOnly ? minBigInt(size, capacity) : size;
      current += side === "bid" ? filled : -filled;
      maxLong = maxBigInt(maxLong, current);
      minShort = minBigInt(minShort, current);
    }
  }
  return { maxLong, maxShort: -minShort };
};
