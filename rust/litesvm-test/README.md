# Phoenix Rise LiteSVM Test

`phoenix-rise-litesvm-test` provides Rise fixtures and LiteSVM localnet helpers
for SDK tests.

Most users should start with [`phoenix-rise`](../sdk/README.md). Protocol
documentation lives at [docs.phoenix.trade](https://docs.phoenix.trade/).

## Use This Crate When

- You test an integration against canonical Rise fixtures.
- You need the LiteSVM helpers used by the Rise SDK test suite.
- You need fixture coverage without internal Phoenix repository dependencies.

Use this crate only in tests and integration harnesses, not in production
runtime code.

## Configure an Exchange

Use `SdkLocalnetContext::builder(program_paths)` to initialize an exchange
with SOL and BTC markets, executable spline liquidity, and funded test traders.
The builder executes Phoenix and Ember instructions and provisions delegated
oracle and conditional-order executor permissions. `.market(...)` overrides a
default market of the same symbol or adds another market.

```rust
use phoenix_rise_ix::admin::{MarketConfig, MarketFees, MarketStatus, WithdrawalConfig};
use phoenix_rise_litesvm_test::{SdkLocalnetContext, find_sdk_localnet_program_paths};

let paths = find_sdk_localnet_program_paths().expect("Phoenix and Ember SBF artifacts");
let market = MarketConfig::builder()
    .symbol("SOL")
    .base_lot_decimals(2)
    .tick_size_in_quote_lots_per_base_lot(10)
    .fees(MarketFees { taker_fee_micro: 500, maker_fee_micro: 0 })
    .open_interest_cap(1_000_000)
    .build()?;

let mut context = SdkLocalnetContext::builder(paths)
    .market(market)
    .build()?;

context.set_market_status("SOL", MarketStatus::PostOnly)?;
context.set_withdrawal_parameters(WithdrawalConfig {
    deposit_cooldown_period_in_slots: Some(20),
    ..WithdrawalConfig::default()
})?;
let metadata = context.metadata()?;
```

`build()` returns an initialized context; do not call `execute_setup()` on it.
Use `.extra_program(SdkLocalnetProgram::new(program_id, path))` to load your
consumer program into the same VM. Add these packages as dev-dependencies
of your program's test harness.

Each actor receives and deposits 1,000,000 USDC and has all trader capabilities.
The generated exchange has no deposit cooldown. It includes `orderbookTrader`,
`taker0`, `taker1`, and a separate spline owner per market. Use
`add_actor(name, deposit_usdc_atoms)` to provision additional wallet actors with
custom USDC balances, or `add_pda_trader(authority, deposit_usdc_atoms)` to
register and fund a trader owned by a program PDA without requiring the PDA to
sign (you can derive trader PDAs directly with
`phoenix_rise_ix::constants::get_trader_address` or
`phoenix_rise_accounts::pda::derive_trader_address`). Conditional orders use the
permissioned signer seed `stop-loss-executor`; it is not an actor name. Any
funded trader can place a trigger.

Use `.market_with_price(config, FixturePrice { value, expo })` for an initial
price exactly representable in thousandths of a USD (local price helpers such as
`set_mark_price` and `set_collateral_price` quantize USD floats to thousandths
of a USD, i.e. `expo = 3`). Configure spline spread, depth, region count and
density with `.spline_liquidity(symbol, profile)`, or adjust/pull spline
liquidity at runtime with `set_spline_liquidity(symbol, profile)` and
`remove_spline_liquidity(symbol)`. Resting book liquidity is optional:

```rust
context.maker().place_levels("SOL")?;
context.set_mark_price("SOL", 120.0)?; // oracle mark/spot, spline and maker levels
context.maker().cancel_levels("SOL")?;
```

`set_mark_price`, `maker().place_levels*`, `maker().cancel_levels`,
`set_spline_liquidity`, and `remove_spline_liquidity` return
`Result<SentTransaction, LocalnetLiquidityError>` so callers can inspect decoded
`.events()` and `LocalnetTransactionError` diagnostics (`error_name()`,
`error_code()`, `instruction_index()`). Configure book levels through
`MakerLiquidity`; `set_mark_price` re-centers levels managed by `maker()` in the
same transaction as the oracle and spline updates (while keeping removed splines
disabled until `set_spline_liquidity` is called). Managed levels use sliding
post-only orders so repricing cannot take a user's resting order. The legacy
`move_market_price_usd` helper preserves its unit-returning API and moves only
oracle and spline prices, leaving resting book liquidity in place.

After setup, use `set_market_fees`, `set_market_status`, `set_leverage_tiers`,
`set_isolated_only`, `set_open_interest_cap`, `set_risk_factors`,
`set_withdrawal_parameters`, and `set_withdrawal_rate_limits` to change the
running exchange. All of these return
`Result<SentTransaction, LocalnetConfigError>` with decoded events and
`LocalnetTransactionError` diagnostics when Phoenix rejects a change. Market
precision is chosen when creating a market.

`move_market_price_usd`, `update_oracle_prices_at`, and
`update_spline_price_ticks` work with both generated and canonical fixtures.
Use `context.svm.warp_to_slot(...)` for slot-based scenarios. Read
`context.metadata()` after updates to obtain current fees, status, leverage,
risk, funding, and market precision directly from VM accounts, including
changes sent through your own instructions. Use `context.metadata_unchecked()`
when you need live addresses or market precision without enforcing collateral
oracle freshness, or call `context.refresh_all_prices()?` after warping slots
to re-publish all active perp and standalone spot collateral oracle prices.

For explicit account selection or transaction composition, use
[`phoenix_rise_ix::admin::ExchangeAdminBuilder`](../ix/README.md#exchange-administration)
directly and pass its instructions to `try_send_instructions_with_metadata`
with the required exchange authority signers.

## Trading and Results

Order helpers take a symbol, side, base-unit size and USD price. Use
`post_only_order` / `post_only_order_as` for non-sliding post-only orders,
`cancel_all` / `cancel_all_as` to clear a market's resting orders, and
`limit_order_with` / `market_order_with` with `OrderSize` (`BaseUnits` or exact
`BaseLots`) and `OrderOptions` (`reduce_only`, `min_base_lots_to_fill`,
`post_only`, `signer`, etc.). Use the returned instruction directly, wrap it
with Flight, or pass it to your own consumer.

```rust
use phoenix_rise_ix::types::Side;
let taker = context.actor("taker0");
let order = context.market_order(&taker, "SOL", Side::Bid, 1.0, 125.0)?;
let sent = context.try_send(vec![order], &taker)?;
let decoded = sent.events(); // instruction paths, events and decoding failures
let position = context.position(&taker, "SOL")?;
let margin = context.margin(&taker)?;
```

Failures expose `error_name()`, `error_code()`, `instruction_index()`, decoded
program context, and original LiteSVM metadata. Unknown errors remain unknown.
The existing raw `try_send_instructions_with_metadata` method remains available.

Generated exchanges initialize Flight with a 100 bps fee cap; override it with
`.flight_max_fee_cap_bps(cap)` before `build()`. Use
`try_setup_flight_builder(actor, cap, fee)` plus `with_builder_fee` to register
a builder and wrap an inner Phoenix instruction. The requested cap must match
the initialized cap or setup returns `FlightSetupError::FeeCapMismatch`.
Legacy `init_flight` and `setup_flight_builder` wrappers panic on setup errors.
`delegate_position_authority`, `market_order_as` and
`reset_position_authority` exercise delegated wallets or consumer-program PDAs.
Each Phoenix trader header stores a single `position_authority`, so delegating
to a new key replaces the previous delegate until reset. A PDA must sign through
the consumer's CPI; it is not a VM wallet signer. `open_funded_child` registers,
syncs and funds an isolated child subaccount.

`set_trader_fees` accepts `TraderFeeOverrides`: Phoenix's signed fee multipliers,
not absolute market fees in micro units. These instructions require the market
authority. The harness supplies that signer only for its local exchange.

## Check Margin Math

[`tests/margin_parity.rs`](tests/margin_parity.rs) is a complete example of
comparing Rise's offline margin math with Hawkeye running in LiteSVM. Use
`context.portfolio(&actor, &metadata)` to build a `TraderPortfolio` from live
VM accounts (trader header, global trader index, active trader buffer,
orderbooks, and spot collateral balances).

After your consumer program has executed its Phoenix CPI:

```rust
let metadata = context.metadata()?;
let portfolio = context.portfolio(&taker, &metadata)?;
let calculated = portfolio.compute_margin(&metadata)?;
let on_chain = context.margin(&taker)?;
assert_eq!(
    calculated.effective_collateral().as_inner(),
    on_chain.effective_collateral_quote_lots,
);
assert_eq!(
    calculated.calculate_withdrawable_collateral()?,
    on_chain.withdrawable_collateral_quote_lots,
);
```

`metadata()` includes current integer mark/index prices, cumulative funding,
leverage and risk parameters. Read it again after changing prices or settings;
an existing snapshot does not update itself. Hot positions and quote collateral
must come from the active trader buffer and global trader index, since the
trader account can contain older copies. Hawkeye's margin and position helpers
read live state without settling funding.

After advancing slots, `metadata()` rejects stale active collateral with
`LocalnetConfigError::StaleCollateralPrice`. Refresh the affected linked perp
or independent collateral oracle, for example with `set_collateral_price` or
`refresh_all_prices()`, before reading another snapshot. This prevents offline
calculations from crediting stale collateral at full value when Phoenix applies
different freshness rules to margin and withdrawals. `metadata_unchecked()`,
order, scenario and Hawkeye helpers read configuration without this
SDK-snapshot freshness gate; Phoenix applies the relevant freshness rules when
their instructions execute.

## Collateral

Generated exchanges enable native SOL and cbBTC collateral alongside USDC.
`fund_collateral`, `deposit_collateral`, `withdraw_collateral`, and
`set_collateral_price` return `Result<SentTransaction, CollateralError>` with
decoded `.events()` and `LocalnetTransactionError` failures. Funding, deposit,
and withdrawal helpers take an actor, asset symbol and amount in that asset's
native atoms. USDC has six decimals, SOL nine, and cbBTC eight. USDC
withdrawals land in the actor's Phoenix quote collateral token account; Ember
redemption is a separate operation.

```rust
context.fund_collateral(&taker, "cbBTC", 100_000_000)?;
context.deposit_collateral(&taker, "cbBTC", 100_000_000)?;
context.set_collateral_price("cbBTC", 50_000.0)?;
let margin = context.margin(&taker)?;
```

`add_collateral(CollateralConfig::new(symbol, decimals, price_usd))` installs
another test SPL asset with an independent price. `set_collateral_price("SOL", ...)`
updates SOL's spot oracle input. Phoenix may recompute the composite SOL perp
mark from that input; the helper does not move spline or resting book liquidity.

## Conditional and After-hours Orders

Create a trader's conditional account with `create_conditional_orders_account`,
place a full-position trigger with `place_stop_loss` or `place_take_profit`, move
the mark, and call `execute_conditional_orders`. The convenience triggers use
IOC execution without a price limit; use the instruction builder for explicit
slippage limits.

`execute_conditional_orders` executes the first crossed entry per call, so a
full-position close cannot invalidate another queued execution.
Use `execute_conditional_order(actor, symbol, index, direction)` to ping and
submit a specific trigger without a client-side crossing check, or use the
standalone `ping_conditional_orders(actor, symbol)` and
`execute_conditional_order_unchecked(actor, symbol, index, direction)` helpers
when you want ping cleanup and execution in separate transactions. Conditional
order indices range from 1 through 191.

`MarketConfig::equity()` and `MarketConfig::oil()` provide commodity presets.
`set_after_hours(symbol, index_price_usd, expiry_timestamp)`, `set_reopen`, and
`set_open` change the session state. `set_after_hours_radius_bps` changes the
band; `force_cancel_after_hours(trader, symbol, keeper)` cancels a trader's
resting orders outside the band; `metadata()?.commodity(symbol)` and
`metadata()?.execution_band(symbol)` read its live state and USD limits. Note
that `execution_band()` can still return a numeric band after
`last_index_expiry_timestamp` has passed, while on-chain order placement rejects
expired indices. `advance_time(seconds)` advances Unix time for expiry tests
independently of slot timers.

Phoenix rejects resting bids above the upper bound and asks below the lower
bound with `OrderOutsideExecutionPriceBand`. Passive bids below the lower bound
and asks above the upper bound may rest; execution remains constrained by the band.

## Existing Fixtures

The canonical fixture remains available without changes to its JSON or setup:

```rust
let fixture = phoenix_rise_litesvm_test::default_sdk_localnet_fixture()?;
let mut context = SdkLocalnetContext::new(fixture, paths);
context.execute_setup();
```

It includes BTC/ETH/SOL markets and seeded liquidity. The configuration
methods above also work on this context. Fixture fields describe the preset;
editing them does not regenerate its serialized setup transactions. Use
configuration instructions to change the exchange and `context.metadata()`
to read its current state. `phoenix_metadata_from_fixture` remains available
for callers that need the original fixture-derived metadata.

## Program Artifacts and Tests

Provide compatible Phoenix, Ember, Hawkeye and Flight SBF artifacts via
`RISE_SDK_LOCALNET_ETERNAL_SO`, `RISE_SDK_LOCALNET_EMBER_SO`,
`RISE_SDK_LOCALNET_HAWKEYE_SO` and `RISE_SDK_LOCALNET_FLIGHT_SO`, or use the
existing artifact discovery directories. Generated exchanges require Flight;
margin and position helpers require Hawkeye. The builder loads the same program
artifacts as the fixture context.

From the Rust workspace, run the configuration integration tests with:

```bash
RISE_SDK_LOCALNET_REQUIRE_PROGRAMS=1 cargo nextest run \
  -p phoenix-rise-litesvm-test
```

## Crate Links

[`phoenix-rise`](../sdk/README.md) |
[`phoenix-rise-accounts`](../accounts/README.md) |
[`phoenix-rise-ix`](../ix/README.md) |
[`phoenix-rise-events`](../events/README.md)
