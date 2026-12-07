# `@ellipsis-labs/rise/litesvm`

`@ellipsis-labs/rise/litesvm` provides Rise fixtures, configurable exchange
builders, and LiteSVM localnet helpers for TypeScript integration tests.

Use this subpath only in tests and integration harnesses, not in browser or
React Native runtime code. Install `litesvm` (`^1.4.0`) as a dev-dependency in
your test project.

## Configure an Exchange

Use `SdkLocalnetContext.builder(programPaths)` to initialize an exchange with
SOL and BTC markets, executable spline liquidity, SOL and cbBTC collateral,
Flight, and funded test traders. The builder executes real Phoenix and Ember
instructions and provisions delegated oracle, conditional-order executor, and
Flight collateral-transfer permissions. `.market(...)` overrides a default
market of the same symbol or adds another market.

```ts
import {
  AdminMarketStatus,
  createMarketConfigBuilder,
} from "@ellipsis-labs/rise";
import {
  SdkLocalnetContext,
  findSdkLocalnetProgramPaths,
} from "@ellipsis-labs/rise/litesvm";

const paths = findSdkLocalnetProgramPaths()!;
const market = createMarketConfigBuilder()
  .symbol("SOL")
  .baseLotDecimals(2)
  .tickSizeInQuoteLotsPerBaseLot(10n)
  .fees({ takerFeeMicro: 500, makerFeeMicro: 0 })
  .openInterestCap(1_000_000n)
  .build();

const context = await SdkLocalnetContext.builder(paths).market(market).build();

await context.setMarketStatus("SOL", AdminMarketStatus.PostOnly);
await context.setWithdrawalParameters({
  depositCooldownPeriodInSlots: 20n,
});
const metadata = await context.metadata();
```

`build()` returns an initialized context; do not call `executeSetup()` on it.
Use `.extraProgram({ programId, path })` to load your consumer program into the
same VM before initialization.

Each actor receives and deposits 1,000,000 USDC and has all trader capabilities.
The generated exchange has no deposit cooldown. It includes `orderbookTrader`,
`taker0`, `taker1`, and a separate spline owner per market. Use
`addActor(name, depositUsdcAtoms)` to provision additional wallet actors with
custom USDC balances, or `addPdaTrader(authority, depositUsdcAtoms)` to
register and fund a trader owned by a program PDA without requiring the PDA to
sign (derive trader PDAs with `getPhoenixTraderAddress`). Conditional orders
use the permissioned signer seed `stop-loss-executor`; it is not an actor name.

Use `.marketWithPrice(config, { value, expo })` for an initial price exactly
representable in thousandths of a USD. Configure spline spread, depth, region
count, and density with `.splineLiquidity(symbol, profile)`, or adjust/pull
spline liquidity at runtime with `setSplineLiquidity(symbol, profile)` and
`removeSplineLiquidity(symbol)`. Resting book liquidity is optional:

```ts
await context.maker().placeLevels("SOL");
await context.setMarkPrice("SOL", 120.0); // oracle mark/spot, spline and maker levels
await context.maker().cancelLevels("SOL");
```

`setMarkPrice`, `maker().placeLevels*`, `maker().cancelLevels`,
`setSplineLiquidity`, and `removeSplineLiquidity` return `SentTransaction` so
callers can inspect decoded `.events()` and `LocalnetTransactionError`
diagnostics (`errorName()`, `errorCode()`, `instructionIndex()`). Managed
levels use sliding post-only orders so repricing cannot take a user's resting
order.

After setup, use `setMarketFees`, `setMarketStatus`, `setLeverageTiers`,
`setIsolatedOnly`, `setOpenInterestCap`, `setRiskFactors`,
`setWithdrawalParameters`, and `setWithdrawalRateLimits` to mutate the running
exchange. Read `await context.metadata()` after updates to obtain current fees,
status, leverage, risk, funding, and market precision directly from VM
accounts. Use `await context.metadataUnchecked()` when you need live metadata
without enforcing collateral oracle freshness, or call
`await context.refreshAllPrices()` after warping slots.

For explicit account selection or transaction composition, use
`ExchangeAdminBuilder` from `@ellipsis-labs/rise` directly and pass its
instructions to `trySendAs` with the required exchange authority signers.

## Trading and Results

Order helpers take a symbol, side, base-unit size, and USD price. Use
`postOnlyOrder` / `postOnlyOrderAs` for non-sliding post-only orders,
`cancelAll` / `cancelAllAs` to clear a market's resting orders, and
`limitOrderWith` / `marketOrderWith` with `orderSizeBaseUnits` /
`orderSizeBaseLots` and `OrderOptions` (`reduceOnly`, `minBaseLotsToFill`,
`postOnly`, `signer`, etc.).

```ts
import { Side } from "@ellipsis-labs/rise";

const taker = context.getActor("taker0");
const order = await context.marketOrder(taker, "SOL", Side.Bid, 1.0, 125.0);
const sent = await context.trySend([order], taker);
const decoded = sent.events(); // instruction paths, events, and decoding failures
const position = await context.position(taker, "SOL");
const margin = await context.margin(taker);
```

Failures throw `LocalnetTransactionError` (or domain errors exposing
`.transactionError`), with `errorName()`, `errorCode()`, `instructionIndex()`,
decoded program context, and original LiteSVM metadata.

Generated exchanges initialize Flight with a 100 bps fee cap; override it with
`.flightMaxFeeCapBps(cap)` before `build()`. Use
`trySetupFlightBuilder(actorName, cap, fee)` plus `withBuilderFee` (or
`withBuilderFeeOverride`) to register a builder and wrap an inner Phoenix
instruction. Use `delegatePositionAuthority`, `marketOrderAs`, and
`resetPositionAuthority` to exercise delegated wallets or consumer-program
PDAs. Use `openFundedChild` to register, sync, and fund an isolated child
subaccount.

## Check Margin Math

Use `context.portfolio(actor, metadata)` to build a `LocalnetPortfolio` from
live VM accounts (trader header, global trader index, active trader buffer,
orderbooks, and spot collateral balances), and call
`portfolio.computeMargin(metadata)` to compare offline margin math directly
against Hawkeye:

```ts
const metadata = await context.metadata();
const portfolio = context.portfolio(taker, metadata);
const calculated = portfolio.computeMargin(metadata);
const onChain = await context.margin(taker);
```

After advancing slots (`context.vm.warpToSlot(...)`), `metadata()` rejects
stale active collateral with `LocalnetConfigError` (`code: "stale_collateral_price"`).
Refresh prices with `setCollateralPrice` or `refreshAllPrices()` before reading
another snapshot.

## Collateral

Generated exchanges enable native SOL and cbBTC collateral alongside USDC.
Funding, deposit, and withdrawal helpers take an actor, asset symbol, and
amount in that asset's native atoms (USDC 6 decimals, SOL 9, cbBTC 8):

```ts
await context.fundCollateral(taker, "cbBTC", 100_000_000n);
await context.depositCollateral(taker, "cbBTC", 100_000_000n);
await context.setCollateralPrice("cbBTC", 50_000.0);
const margin = await context.margin(taker);
```

`addCollateral(new CollateralConfig(symbol, decimals, priceUsd))` installs
another test SPL asset with an independent price.

## Conditional and After-hours Orders

Create a trader's conditional account with `createConditionalOrdersAccount`,
place a full-position trigger with `placeStopLoss` or `placeTakeProfit`, move
the mark, and call `executeConditionalOrders`. Use `pingConditionalOrders`,
`executeConditionalOrder`, and `executeConditionalOrderUnchecked` for explicit
trigger index control and negative tests.

`createEquityMarketConfigBuilder()` and `createOilMarketConfigBuilder()`
provide commodity presets. `setAfterHours`, `setReopen`, `setOpen`,
`setAfterHoursRadiusBps`, `forceCancelAfterHours`, `advanceTime`,
`metadata.commodity(symbol)`, and `metadata.executionBand(symbol)` drive and
inspect RWA trading sessions.

## Program Artifacts and Tests

Provide compatible Phoenix, Ember, Hawkeye, Flight, and optional Flicker SBF
artifacts (`phoenix_eternal.so`, `phoenix_ember_program.so`,
`phoenix_hawkeye.so`, `phoenix_flight.so`, `phoenix_flicker.so`) via
`RISE_SDK_LOCALNET_ETERNAL_SO`, `RISE_SDK_LOCALNET_EMBER_SO`,
`RISE_SDK_LOCALNET_HAWKEYE_SO`, `RISE_SDK_LOCALNET_FLIGHT_SO`, and
`RISE_SDK_LOCALNET_FLICKER_SO` (or `PHOENIX_REPO_ROOT` / standard target
discovery directories).

> **Note:** `PHOENIX_MAINNET_BPF_PROGRAMS=1` cached mainnet BPF mode is
> currently Rust-only (`phoenix-rise-litesvm-test`). Setting it in TypeScript
> throws rather than silently loading local binaries.

Run the localnet integration suite from `rise/ts`:

```bash
RISE_SDK_LOCALNET_REQUIRE_PROGRAMS=1 bun run test:sdk-localnet:ci
```
