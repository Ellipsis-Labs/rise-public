/**
 * Isolated-subaccount lifecycle funded with spot collateral:
 *
 * 1. fund: move SOL (and optionally an SPL token) from cross subaccount 0
 *    into isolated subaccount N and place a limit order there, in one
 *    transaction;
 * 2. monitor: live isolated margin and liquidation price;
 * 3. close: reduce-only close, then sweep SOL, SPL, and USDC back to
 *    subaccount 0, in one transaction;
 * 4. withdraw: take the SOL back out of subaccount 0.
 *
 * Builds instructions only; sign and send each step with your wallet. The
 * isolated subaccount must already be registered.
 *
 * Run with:
 *   bun examples/15-isolated-subaccount-multicollateral.ts <AUTHORITY> <SYMBOL> <SUBACCOUNT_INDEX> <SOL_LAMPORTS> [SPL_MINT SPL_AMOUNT]
 *
 * Environment:
 *   PHOENIX_API_URL           API base URL (default https://perp-api.phoenix.trade)
 *   FLIGHT_BUILDER_AUTHORITY  optional; route orders through Flight with this
 *                             builder so they pay its builder fee
 *   FLIGHT_FEE_BPS_OVERRIDE   optional builder fee override in basis points;
 *                             requires FLIGHT_BUILDER_AUTHORITY
 *   CLOSE_LIMIT_PRICE_USD     optional worst price the close may execute at:
 *                             the lowest sell price or the highest buy price
 *   CLOSE_SLIPPAGE_BPS        without CLOSE_LIMIT_PRICE_USD, the worst close
 *                             price is the mark price moved this many basis
 *                             points against the close (default 200 = 2%)
 *
 * With `flight` configured on `createPhoenixClient`, the opening order inside
 * `client.ixs.buildPlaceLimitOrderFlow` and the reduce-only close inside
 * `buildCloseAndSweepIsolatedSubaccount` are Flight proxy instructions. Spot
 * collateral transfers, sweeps, and withdrawals are native Phoenix
 * instructions either way. Without `flight`, every instruction is native
 * Phoenix and no builder fee is charged.
 */

import {
  MarginMarketParamsStore,
  MarginType,
  Side,
  baseLots,
  connectMulticollateralMarginFeed,
  createExchangeMarginClient,
  createPhoenixClient,
  latestMarketStatsPriceSource,
  priceUsdToTicksWithMarketParams,
  quoteLotsToUsd,
  symbol,
  ticks,
  type Authority,
  type InstructionsWithAccountsAndData,
  type MintAddress,
  type SpotCollateralFlowAsset,
} from "@/index";
import { address } from "@solana/kit";

const [authorityArg, symbolArg, subaccountArg, lamportsArg, mintArg, splArg] =
  process.argv.slice(2);
if (!authorityArg || !symbolArg || !subaccountArg || !lamportsArg) {
  console.error(
    "Usage: bun examples/15-isolated-subaccount-multicollateral.ts <AUTHORITY> <SYMBOL> <SUBACCOUNT_INDEX> <SOL_LAMPORTS> [SPL_MINT SPL_AMOUNT]"
  );
  process.exit(1);
}
const authority = address(authorityArg) as Authority;
const subaccountIndex = Number(subaccountArg);
if (!Number.isInteger(subaccountIndex) || subaccountIndex < 1) {
  throw new Error("SUBACCOUNT_INDEX must be an isolated subaccount (1..=255)");
}
const spl =
  mintArg && splArg
    ? { mint: address(mintArg) as MintAddress, amount: BigInt(splArg) }
    : undefined;

const builderAuthorityArg = process.env.FLIGHT_BUILDER_AUTHORITY;
const feeBpsOverrideArg = process.env.FLIGHT_FEE_BPS_OVERRIDE;
if (feeBpsOverrideArg !== undefined && !builderAuthorityArg) {
  throw new Error("FLIGHT_FEE_BPS_OVERRIDE requires FLIGHT_BUILDER_AUTHORITY");
}
const feeBpsOverride =
  feeBpsOverrideArg === undefined ? undefined : BigInt(feeBpsOverrideArg);
const flight = builderAuthorityArg
  ? {
      builderAuthority: address(builderAuthorityArg) as Authority,
      ...(feeBpsOverride !== undefined ? { feeBpsOverride } : {}),
    }
  : undefined;

const closeLimitPriceUsd = process.env.CLOSE_LIMIT_PRICE_USD;
const closeSlippageBps = BigInt(process.env.CLOSE_SLIPPAGE_BPS ?? "200");
if (closeSlippageBps < 0n || closeSlippageBps >= 10_000n) {
  throw new Error("CLOSE_SLIPPAGE_BPS must be in 0..10000");
}

const BPS = 10_000n;
// Order prices are u32 ticks on-chain.
const MAX_PRICE_IN_TICKS = 0xffff_ffffn;

/**
 * Worst price the close may execute at, in ticks: CLOSE_LIMIT_PRICE_USD, or
 * the mark price moved CLOSE_SLIPPAGE_BPS against the close. Both round
 * toward the mark so the limit never loosens past the requested tolerance.
 */
const closeLimitTicks = (
  closeSide: Side,
  markPriceUsd: number,
  marketParams: { tickSize: number | string | bigint; baseLotsDecimals: number }
): bigint => {
  const isSell = closeSide === Side.Ask;
  let limit: bigint;
  if (closeLimitPriceUsd !== undefined) {
    limit = BigInt(
      priceUsdToTicksWithMarketParams(
        closeLimitPriceUsd,
        marketParams,
        isSell ? "ceil" : "floor"
      )
    );
  } else {
    const markTicks = BigInt(
      priceUsdToTicksWithMarketParams(String(markPriceUsd), marketParams)
    );
    limit = isSell
      ? (markTicks * (BPS - closeSlippageBps) + BPS - 1n) / BPS
      : (markTicks * (BPS + closeSlippageBps)) / BPS;
  }
  if (limit < 1n || limit > MAX_PRICE_IN_TICKS) {
    throw new Error(
      `close limit ${limit} ticks is outside 1..=${MAX_PRICE_IN_TICKS}`
    );
  }
  return limit;
};

const summarize = (ixs: readonly InstructionsWithAccountsAndData[]) =>
  ixs.map((ix) => `${ix.programAddress} (${ix.accounts.length} accounts)`);

async function main() {
  const client = createPhoenixClient({
    apiUrl: process.env.PHOENIX_API_URL ?? "https://perp-api.phoenix.trade",
    ws: { connectMode: "eager" },
    // Omit `flight` for native Phoenix orders without builder fees.
    ...(flight ? { flight } : {}),
  });
  const streams = client.streams;
  if (!streams) throw new Error("WebSocket streams are disabled");

  console.log(
    flight
      ? `Flight builder ${flight.builderAuthority}: the opening order and the closing order are Flight proxy instructions; collateral transfers, sweeps, and withdrawals stay native Phoenix`
      : "No Flight builder: every instruction is native Phoenix"
  );

  try {
    const snapshot = await client.exchange.ready();
    const exchangeMarket = snapshot.markets.find(
      (candidate) => candidate.symbol.toLowerCase() === symbolArg.toLowerCase()
    );
    if (!exchangeMarket) throw new Error(`Unknown market ${symbolArg}`);
    const market = { symbol: symbol(exchangeMarket.symbol) };

    // 1. Fund the isolated subaccount and place the order atomically: move
    // the spot collateral parent → child, place the order (a Flight proxy
    // instruction when `flight` is configured), and keep the collateral in
    // the child to back the position.
    const orderPacket = await client.orderPackets.buildLimitOrderPacket({
      symbol: market.symbol,
      side: Side.Bid,
      priceUsd: "100",
      baseUnits: "0.1",
    });
    const open = await client.ixs.buildPlaceLimitOrderFlow({
      authority,
      symbol: market.symbol,
      side: orderPacket.side,
      priceInTicks: orderPacket.priceInTicks,
      numBaseLots: orderPacket.numBaseLots,
      marginType: MarginType.Isolated,
      subaccountIndex,
      spotCollateralTransfers: [
        { asset: "SOL", amount: BigInt(lamportsArg) },
        ...(spl ? [{ asset: { mint: spl.mint }, amount: spl.amount }] : []),
      ],
      // The sweep back would be a no-op once the order rests or fills.
      skipTransferToParent: true,
    });
    console.log("1. fund + order tx:", summarize(open.instructions));

    // 2. Live isolated margin and liquidation price.
    const feed = connectMulticollateralMarginFeed({
      ws: streams,
      traderStateApi: client.api.traders(),
      paramsStore: new MarginMarketParamsStore({
        client: createExchangeMarginClient(client.exchange),
        priceSource: latestMarketStatsPriceSource(client.api.markets()),
        ttlMs: Number.POSITIVE_INFINITY,
      }),
      authority,
      onError: (error) => console.error("stream error:", error),
    });
    try {
      await feed.ready();
      const margin = feed.getSubaccountMargin(subaccountIndex);
      console.log(
        "2. isolated margin:",
        margin
          ? {
              riskState: margin.margin.riskState,
              effectiveCollateralUsd: quoteLotsToUsd(
                BigInt(margin.margin.effectiveCollateralQuoteLots)
              ),
              spotCollaterals: margin.spotCollaterals?.map((spot) => ({
                symbol: spot.symbol,
                balance: spot.balance,
              })),
              liquidation: feed
                .getSubaccountLiquidationPrices(subaccountIndex)
                ?.positions.map((position) => position.liquidationPriceUsd),
            }
          : "subaccount not funded yet"
      );

      // 3. Close and sweep everything back to cross. The close size comes
      // from the live position. Resting orders keep the child from being
      // flat, which turns every sweep into a silent no-op, so `cancelAllSymbol`
      // cancels them first. With `flight`, only `named.closePosition` is
      // Flight-wrapped; the USDC and spot sweeps stay native Phoenix.
      const position = feed.traderState.position(
        subaccountIndex,
        market.symbol
      );
      const size = BigInt(position?.basePositionLots ?? "0");
      let closeOrder;
      if (size !== 0n) {
        const closeSide = size > 0n ? Side.Ask : Side.Bid;
        const { markets: stats } = await client.api
          .markets()
          .getLatestMarketsStats();
        const markPriceUsd = stats.find(
          (row) => row.symbol === market.symbol
        )?.mark_price;
        if (markPriceUsd === undefined) {
          throw new Error(`No mark price for ${market.symbol}`);
        }
        closeOrder = {
          symbol: market.symbol,
          side: closeSide,
          numBaseLots: baseLots(size > 0n ? size : -size),
          priceInTicksLimit: ticks(
            closeLimitTicks(closeSide, markPriceUsd, exchangeMarket)
          ),
        };
      }
      const spotAssets: SpotCollateralFlowAsset[] = [
        "SOL",
        ...(spl ? [{ mint: spl.mint }] : []),
      ];
      const close = await client.ixs.buildCloseAndSweepIsolatedSubaccount({
        authority,
        subaccountIndex,
        spotAssets,
        cancelAllSymbol: market.symbol,
        ...(closeOrder ? { close: closeOrder } : {}),
      });
      console.log("3. close + sweep tx:", summarize(close.instructions));
    } finally {
      feed.close();
    }

    // 4. Withdraw the SOL from cross margin to the wallet. Sweeps that cannot
    // run are no-ops rather than errors, so after the close-and-sweep lands,
    // confirm the child has no orders, no position, and zero USDC and spot
    // balances (and that cross received them) before withdrawing.
    const withdraw = await client.ixs.buildWithdrawSpotCollateral({
      authority,
      asset: "SOL",
      action: { kind: "withExcess", amount: BigInt(lamportsArg) },
    });
    console.log("4. withdraw tx:", summarize(withdraw.instructions));
  } finally {
    client.dispose();
  }
}

void main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
