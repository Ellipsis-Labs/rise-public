/**
 * Accepted collateral, multi-asset collateral history, and lifetime totals
 * for one user.
 *
 * 1. `GET /v1/collateral/assets`: accepted collateral with display metadata.
 * 2. `getAllUserCollateralHistoryV2`: every deposit, withdrawal, transfer,
 *    swap, and liquidation event across quote and spot assets, paginated,
 *    optionally filtered to one subaccount or category.
 * 3. `getUserCollateralTotals`: lifetime deposits and withdrawals per asset.
 *
 * Run with:
 *   bun examples/17-collateral-history-v2.ts <USER_PUBKEY> [--subaccount N] [--category deposit|withdrawal|transfer|swap|liquidation] [--max-pages N]
 *
 * Environment:
 *   PHOENIX_API_URL   API base URL (default https://perp-api.phoenix.trade)
 */

import {
  createPhoenixClient,
  type CollateralEventCategory,
  type CollateralEventV2,
} from "@/index";

const args = process.argv.slice(2);
const flag = (name: string): string | undefined => {
  const index = args.indexOf(name);
  return index === -1 ? undefined : args[index + 1];
};
const user = args[0];
if (!user || user.startsWith("--")) {
  console.error(
    "Usage: bun examples/17-collateral-history-v2.ts <USER_PUBKEY> [--subaccount N] [--category CATEGORY] [--max-pages N]"
  );
  process.exit(1);
}
const subaccount = flag("--subaccount");
const category = flag("--category") as CollateralEventCategory | undefined;
const maxPages = Number(flag("--max-pages") ?? "10");

/**
 * USD value at event time. Only deposits and withdrawals are priced; a null
 * there means the price was missing. Other categories never carry a value.
 */
const formatValueUsd = (event: CollateralEventV2): string => {
  if (event.valueUsd != null) return `$${event.valueUsd.toFixed(2)}`;
  return event.category === "deposit" || event.category === "withdrawal"
    ? "unpriced"
    : "n/a";
};

const formatAmount = (event: CollateralEventV2, decimals: number): string =>
  (event.amount / 10 ** decimals).toLocaleString(undefined, {
    maximumFractionDigits: decimals,
  });

async function main() {
  const client = createPhoenixClient({
    apiUrl: process.env.PHOENIX_API_URL ?? "https://perp-api.phoenix.trade",
    ws: false,
    exchangeMetadata: { stream: false },
  });
  try {
    const collateral = client.api.collateral();

    const { assets } = await collateral.getAssets();
    console.log(
      "Accepted collateral:",
      assets.map((asset) => ({
        assetIndex: asset.assetIndex,
        symbol: asset.metadata?.displaySymbol ?? asset.symbol,
        decimals: asset.decimals,
        active: asset.spot ? asset.spot.isActive : true,
        perpMarket: asset.spot?.perpMarketSymbol ?? null,
        logo: asset.metadata?.logoUri ?? null,
      }))
    );
    const decimalsByAsset = new Map(
      assets.map((asset) => [asset.assetIndex, asset.decimals])
    );

    const events = await collateral.getAllUserCollateralHistoryV2(user, {
      pageSize: 500,
      maxPages,
      ...(subaccount === undefined
        ? {}
        : { subaccountIndex: Number(subaccount) }),
      ...(category === undefined ? {} : { category }),
    });
    console.log(`\n${events.length} events (newest first):`);
    for (const event of events.slice(0, 25)) {
      console.log(
        new Date(event.timestamp).toISOString(),
        event.category.padEnd(11),
        `sub ${event.traderSubaccountIndex}`.padEnd(7),
        event.symbol.padEnd(6),
        formatAmount(event, decimalsByAsset.get(event.assetIndex) ?? 0),
        formatValueUsd(event),
        event.signature ?? ""
      );
    }

    const totals = await collateral.getUserCollateralTotals(user);
    console.log("\nLifetime totals (USD at event time):", {
      deposited: totals.totalDeposited,
      withdrawn: totals.totalWithdrawn,
      assets: totals.assets.map((asset) => ({
        symbol: asset.symbol,
        deposited: asset.deposited.amount / 10 ** asset.decimals,
        withdrawn: asset.withdrawn.amount / 10 ** asset.decimals,
        unpricedEvents: asset.unpricedEvents ?? 0,
      })),
    });
  } finally {
    client.dispose();
  }
}

void main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
