/**
 * Live cross and isolated margin for every subaccount of one trader PDA,
 * backed by four WebSocket streams:
 *
 * - `exchange`: spot collateral registry and risk config
 * - `spotCollateralStats`: live global balances (exchange-wide deposit
 *   headroom) and standalone oracle prices
 * - `marketStatsV2`: perp mark and oracle (index) prices
 * - `traderState`: balances, positions, and orders for subaccounts 0..=255
 *
 * Prints buying power, effective spot margin discounts, the most of each spot
 * asset that can be withdrawn, and liquidation prices.
 *
 * Run with:
 *   bun examples/12-multicollateral-margin-live.ts <AUTHORITY> [TRADER_PDA_INDEX] [--watch]
 *
 * Environment:
 *   PHOENIX_API_URL   API base URL (default https://perp-api.phoenix.trade)
 */

import {
  BPS_DENOMINATOR,
  createPhoenixClient,
  maxWithdrawableSpotCollateralFromMargin,
  quoteLotsToUsd,
  spotCollateralPrice,
  type MarginMarketParamsSnapshot,
  type MulticollateralMarginFeed,
  type SpotCollateralParams,
  type SpotCollateralPrice,
  type SubaccountMarginResult,
} from "@/index";

const args = process.argv.slice(2);
const watch = args.includes("--watch");
const [authority, pdaIndexArg] = args.filter((arg) => arg !== "--watch");
if (!authority) {
  console.error(
    "Usage: bun examples/12-multicollateral-margin-live.ts <AUTHORITY> [TRADER_PDA_INDEX] [--watch]"
  );
  process.exit(1);
}
const traderPdaIndex = Number(pdaIndexArg ?? "0");

/** Price of one base lot of a spot asset, from its perp index or own oracle. */
const priceOf = (
  spot: SpotCollateralParams,
  params: MarginMarketParamsSnapshot
): SpotCollateralPrice | null => {
  if (spot.oraclePrice) {
    const { ticks, tickSize, baseLotDecimals } = spot.oraclePrice;
    return spotCollateralPrice(spot, ticks, tickSize, baseLotDecimals);
  }
  const market = spot.perpSymbol
    ? params.paramsBySymbol[spot.perpSymbol]
    : undefined;
  if (!market?.indexPriceTicks) return null;
  return spotCollateralPrice(
    spot,
    BigInt(market.indexPriceTicks),
    BigInt(market.tickSize),
    market.baseLotDecimals
  );
};

const describeSubaccount = (
  feed: MulticollateralMarginFeed,
  margin: SubaccountMarginResult
): void => {
  const totals = margin.margin;
  const effective = BigInt(totals.effectiveCollateralQuoteLots);
  const initial = BigInt(totals.initialMarginQuoteLots);
  const label =
    margin.subaccountIndex === 0
      ? "cross (0)"
      : `isolated (${margin.subaccountIndex})`;
  console.log(`\n${label}: ${totals.riskState} / ${totals.riskTier}`);
  console.log({
    effectiveCollateralUsd: quoteLotsToUsd(effective),
    initialMarginUsd: quoteLotsToUsd(initial),
    buyingPowerUsd: quoteLotsToUsd(effective - initial),
    withdrawableUsdcUsd: quoteLotsToUsd(
      BigInt(totals.withdrawableQuoteCollateralQuoteLots)
    ),
  });

  // Spot withdrawals are margin-checked like the program's
  // WithdrawSpotCollateral: withdrawal effective collateral (uPnL with the
  // withdrawal discount) plus every other spot asset's discounted value.
  const params = feed.params();
  for (const spot of margin.spotCollaterals ?? []) {
    const spotParams = params?.spotCollaterals.find(
      (candidate) => candidate.assetIndex === spot.assetIndex
    );
    const price = spotParams && params ? priceOf(spotParams, params) : null;
    const withdrawable =
      spotParams && price
        ? maxWithdrawableSpotCollateralFromMargin(
            margin,
            spot.assetIndex,
            spotParams,
            price
          )
        : null;
    console.log(`  ${spot.symbol}`, {
      balance: spot.balance,
      notionalUsd: quoteLotsToUsd(BigInt(spot.notionalQuoteLots)),
      marginDiscountBps: Number(BPS_DENOMINATOR) - Number(spot.retainedBps),
      maxWithdrawable: withdrawable?.toString() ?? "unpriced",
    });
  }

  for (const position of feed.getSubaccountLiquidationPrices(
    margin.subaccountIndex
  )?.positions ?? []) {
    console.log(`  ${position.symbol} liquidation`, {
      size: position.basePositionUnits,
      entryUsd: position.entryPriceUsd,
      liquidationUsd: position.liquidationPriceUsd,
    });
  }
};

async function main() {
  const client = createPhoenixClient({
    apiUrl: process.env.PHOENIX_API_URL ?? "https://perp-api.phoenix.trade",
    ws: { connectMode: "eager" },
  });

  // Markets and the spot collateral registry come from exchange metadata,
  // prices from one stats call; the client's streams keep both current.
  const feed = client.connectMulticollateralMarginFeed({
    authority,
    traderPdaIndex,
    onError: (error) => console.error("stream error:", error),
  });

  const print = () => {
    for (const margin of feed.getAllSubaccountMargins()) {
      describeSubaccount(feed, margin);
    }
  };

  try {
    await feed.ready();
    print();
    if (watch) {
      let pending = false;
      feed.onUpdate(() => {
        if (pending) return;
        pending = true;
        setTimeout(() => {
          pending = false;
          console.log(`\n--- ${new Date().toISOString()} ---`);
          print();
        }, 1_000);
      });
      await new Promise<void>((resolve) => process.once("SIGINT", resolve));
    }
  } finally {
    feed.close();
    client.dispose();
  }
}

void main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
