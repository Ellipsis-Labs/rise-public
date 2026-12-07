/**
 * Live margin without the `exchange` stream: spot collateral risk config is
 * read from the `GlobalConfiguration` and `PerpAssetMap` accounts over Solana
 * RPC, while `traderState` and `marketStatsV2` stay on WebSocket.
 *
 * - `traderState` is still required for live balances, positions, and orders
 *   of every subaccount.
 * - `marketStatsV2` is still required: perp-linked spot collateral such as
 *   SOL is valued at its perp market's index price, which the accounts do not
 *   hold.
 * - `spotCollateralStats` keeps `currGlobalBalance` (exchange-wide deposit
 *   headroom) current between account reads; pass --no-stats to rely on
 *   periodic RPC reads alone. The margin discount depends only on each
 *   trader's own balance against `maxGlobalBalance`.
 *
 * Run with:
 *   bun examples/13-multicollateral-rpc-hybrid.ts <AUTHORITY> [TRADER_PDA_INDEX] [--isolated N] [--no-stats] [--refresh-ms MS]
 *
 * Without --refresh-ms the example prints margin once and exits. With it, the
 * example keeps running, re-reads the accounts every MS milliseconds, and
 * prints margin as inputs change until Ctrl-C.
 *
 * Environment:
 *   PHOENIX_API_URL   API base URL (default https://perp-api.phoenix.trade)
 *   SOLANA_RPC_URL    RPC URL (default https://api.mainnet-beta.solana.com)
 */

import {
  MarginMarketParamsStore,
  collateralAssetsFromOnChain,
  connectMulticollateralMarginFeed,
  createExchangeMarginClient,
  createPhoenixClient,
  latestMarketStatsPriceSource,
  quoteLotsToUsd,
  spotCollateralParamsFromOnChain,
  type MulticollateralMarginFeed,
  type PhoenixClient,
} from "@/index";

const args = process.argv.slice(2);
const flag = (name: string): string | undefined => {
  const index = args.indexOf(name);
  return index === -1 ? undefined : args[index + 1];
};
const positional = args.filter(
  (arg, index) =>
    !arg.startsWith("--") &&
    !["--isolated", "--refresh-ms"].includes(args[index - 1] ?? "")
);
const [authority, pdaIndexArg] = positional;
if (!authority) {
  console.error(
    "Usage: bun examples/13-multicollateral-rpc-hybrid.ts <AUTHORITY> [TRADER_PDA_INDEX] [--isolated N] [--no-stats] [--refresh-ms MS]"
  );
  process.exit(1);
}
const traderPdaIndex = Number(pdaIndexArg ?? "0");
const isolatedIndex = flag("--isolated");
const useStats = !args.includes("--no-stats");
const refreshMs = Number(flag("--refresh-ms") ?? "0");

/** Read the spot collateral registry from chain. */
const readRegistry = async (client: PhoenixClient) => {
  const [globalConfig, perpAssetMap] = await Promise.all([
    client.rpc.exchange.getGlobalConfiguration(),
    client.rpc.exchange.getPerpAssetMap(),
  ]);
  return { globalConfig, perpAssetMap };
};

async function main() {
  const client = createPhoenixClient({
    apiUrl: process.env.PHOENIX_API_URL ?? "https://perp-api.phoenix.trade",
    rpcUrl: process.env.SOLANA_RPC_URL ?? "https://api.mainnet-beta.solana.com",
    ws: { connectMode: "eager" },
    // Exchange metadata (market configs) is read over RPC, not the stream.
    exchangeMetadata: { priority: "rpc", stream: false },
  });
  // The eager WebSocket is open from here on, so every exit path below,
  // including an RPC failure, must reach `finally`.
  let feed: MulticollateralMarginFeed | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  try {
    const streams = client.streams;
    if (!streams) throw new Error("WebSocket streams are disabled");

    // Market leverage tiers and risk factors come from RPC-backed exchange
    // metadata; the spot collateral registry is applied below from the same
    // accounts.
    const paramsStore = new MarginMarketParamsStore({
      client: { markets: createExchangeMarginClient(client.exchange).markets },
      priceSource: latestMarketStatsPriceSource(client.api.markets()),
      ttlMs: Number.POSITIVE_INFINITY,
    });

    const registry = await readRegistry(client);
    console.log(
      "On-chain spot collateral params:",
      spotCollateralParamsFromOnChain(registry).map((params) => ({
        symbol: params.symbol,
        pricedBy: params.perpSymbol ?? "own oracle",
        currGlobalBalance: params.currGlobalBalance.toString(),
        maxGlobalBalance: params.maxGlobalBalance.toString(),
      }))
    );
    // Safe before the params store's first refresh: it is applied once
    // markets load.
    paramsStore.updateSpotCollaterals({
      assets: collateralAssetsFromOnChain(
        registry.globalConfig,
        registry.perpAssetMap
      ),
    });

    const liveFeed = connectMulticollateralMarginFeed({
      ws: {
        traderState: streams.traderState,
        marketStatsV2: streams.marketStatsV2,
        ...(useStats
          ? { spotCollateralStats: streams.spotCollateralStats }
          : {}),
      },
      traderStateApi: client.api.traders(),
      paramsStore,
      authority,
      traderPdaIndex,
      useExchangeStream: false,
      onError: (error) => console.error("stream error:", error),
    });
    feed = liveFeed;

    if (refreshMs > 0) {
      timer = setInterval(() => {
        void readRegistry(client)
          .then(({ globalConfig, perpAssetMap }) =>
            paramsStore.updateSpotCollaterals({
              assets: collateralAssetsFromOnChain(globalConfig, perpAssetMap),
            })
          )
          .catch((error: unknown) => console.error("RPC refresh:", error));
      }, refreshMs);
    }

    const print = () => {
      const indices =
        isolatedIndex === undefined
          ? liveFeed.subaccountIndices()
          : [Number(isolatedIndex)];
      for (const index of indices) {
        const margin = liveFeed.getSubaccountMargin(index);
        if (!margin) {
          console.log(`subaccount ${index}: not found`);
          continue;
        }
        console.log(`subaccount ${index}`, {
          riskState: margin.margin.riskState,
          effectiveCollateralUsd: quoteLotsToUsd(
            BigInt(margin.margin.effectiveCollateralQuoteLots)
          ),
          initialMarginUsd: quoteLotsToUsd(
            BigInt(margin.margin.initialMarginQuoteLots)
          ),
          spotDiscountedUsd: quoteLotsToUsd(
            BigInt(margin.margin.spotCollateralDiscountedQuoteLots ?? "0")
          ),
          liquidationPrices: liveFeed
            .getSubaccountLiquidationPrices(index)
            ?.positions.map((position) => ({
              symbol: position.symbol,
              liquidationPriceUsd: position.liquidationPriceUsd,
            })),
        });
      }
    };

    await liveFeed.ready();
    print();
    if (refreshMs > 0) {
      // Keep running so the periodic RPC reads apply; print at most once a
      // second as inputs change. Ctrl-C exits.
      let pending = false;
      liveFeed.onUpdate(() => {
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
    if (timer) clearInterval(timer);
    feed?.close();
    client.dispose();
  }
}

void main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
