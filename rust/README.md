# Rust Rise SDK

This directory is the Rust SDK workspace for Phoenix perpetuals. Its crates are
published to crates.io: the `phoenix-rise` facade crate exposes the ergonomic
SDK surface, while the account, ix, math, types, and API crates can be used
independently by CPI integrations, API-only callers, and math consumers.

Protocol and product docs: [docs.phoenix.trade](https://docs.phoenix.trade/).

For spline integrations, start with [spline onboarding](docs/spline-onboarding.md)
and [transaction event indexing](docs/event-indexing.md). Runnable examples:

```bash
PHOENIX_RPC_URL=https://your-solana-rpc.example.com \
  cargo run -p phoenix-rise --example fetch_spline_state --features tx-builder -- \
  <TRADER_ACCOUNT_PUBKEY>
cargo run -p phoenix-rise --example index_transaction_events --features events,serde
```

[`fetch_spline_state`](sdk/examples/fetch_spline_state.rs) reads GTI/ATB accounts
and prints active state; [`index_transaction_events`](sdk/examples/index_transaction_events.rs)
runs an offline CPI demo or reads a normalized transaction file. Neither example
submits transactions.

## Package Structure

```text
rust/
├── Cargo.toml               # workspace manifest and shared dependency table
├── README.md                # Canonical Rust package guide
├── AGENTS.md                # Pointer to this README and examples
├── accounts/                # phoenix-rise-accounts package
├── api/                     # phoenix-rise-api package
├── cli/                     # phoenix-rise-cli package
├── core/                    # phoenix-rise-core package
├── events/                  # phoenix-rise-events package
├── ix/                      # phoenix-rise-ix package
├── math/                    # phoenix-rise-math package
├── sdk/                     # phoenix-rise facade package
│   ├── examples/            # runnable SDK examples
│   ├── src/                 # facade exports and transaction helpers
│   └── tests/               # facade integration tests
├── litesvm-test/            # phoenix-rise-litesvm-test fixture/helper package
└── types/                   # phoenix-rise-types package
```

## Package Targets

- [`phoenix-rise`](sdk/README.md): facade crate imported as `phoenix_rise`,
  exposing the high-level SDK surface and optional lower-level crate reexports
- [`phoenix-rise-accounts`](accounts/README.md): borrowed Phoenix account views,
  optional owned readers, account discriminators, PDA helpers, and account
  layout helpers
- [`phoenix-rise-ix`](ix/README.md): Phoenix, Ember, Flight, and Hawkeye
  instruction builders, account metas, CPI helpers, and ix payloads
- [`phoenix-rise-math`](math/README.md): pure market math, margin and risk
  calculations, funding helpers, price conversions, and quantity wrappers
- [`phoenix-rise-events`](events/README.md): Phoenix market event parsing from
  `Log` and `LogEventLengths` batches
- [`phoenix-rise-types`](types/README.md): owned/materialized API, websocket,
  trader, market, and account snapshot types
- [`phoenix-rise-api`](api/README.md): HTTP, websocket, auth, exchange-cache,
  Flight, Hawkeye, and transport clients
- [`phoenix-rise-core`](core/README.md): off-chain account fetchers, order
  tickets, and transaction builders
- [`phoenix-rise-cli`](cli/README.md): CLI for HTTP API calls, websocket probes,
  RPC account deserialization, and PerpAssetMap metadata inspection
- [`phoenix-rise-litesvm-test`](litesvm-test/README.md): LiteSVM fixture and
  configurable exchange builders for testing Rise program integrations;
  supports custom markets and configuration updates alongside canonical fixtures

## Changelog

Public Rust SDK changelog:
<https://github.com/Ellipsis-Labs/rise-public/blob/master/rust/CHANGELOG.md>.

## Main SDK Surfaces

### `PhoenixHttpClient`

Typed REST access without the reconnecting live runtime.

- Exchange and market data: `exchange()`, `markets()`, `candles()`;
  `markets()` includes `get_market_view` and `get_price_history`
- Trader and history routes: `traders()`, `orders()`, `trades()`,
  `positions()`, `collateral()`, `funding()`; `traders()` includes
  `get_trader_state_snapshot` (every subaccount of one trader PDA with optional
  margin/risk at the response's slot and slot index) and
  `get_trader_order_history_v2`. Margin is HTTP-only: each subaccount has
  `margin` on success or `marginError: "margin_unavailable"` on computation
  failure, without withholding positions or orders. Older servers may omit
  both fields; WebSocket trader-state payloads are unchanged. The unreleased
  `get_trader_views` helper and duplicate `traderViews` response field were
  removed; consume `get_trader_state_snapshot().snapshot.subaccounts` instead.
- Invite activation: `invite()`
- Public constructors: `PhoenixHttpClient::new_from_env()` and
  `PhoenixHttpClient::builder(...)`
- Auth-enabled constructor: `PhoenixHttpClient::new_from_env_with_auth()`
- Externally owned bearer tokens: pass `ExternalBearer::new()` to
  `builder(...).with_session_manager(...)` and install tokens with
  `set_access_token`. New instances and instances reset with `clear()` send
  anonymous requests. Installed tokens are sent as-is, even after local expiry
  (opaque tokens and JWTs without `jti` are accepted), with no automatic refresh.
  A 401 is reported as `PhoenixHttpError::Authentication`, preserving the
  server's error code and message without retrying or recording a refresh failure.

#### Market sparklines

Fetch up to 500 symbols in one request. Each market appears once, in the order
first requested. Only `Ok` series carry points. Each point is a UTC bucket start
in Unix milliseconds and a mark close. There are up to 48 half-hour buckets
over 24 hours, and the current close can still change.

```rust
use phoenix_rise::api::{PhoenixHttpClient, PhoenixHttpError};

async fn show_sparklines(client: &PhoenixHttpClient) -> Result<(), PhoenixHttpError> {
    let batch = client.markets().get_sparklines(&["BTC", "ETH"]).await?;
    for row in batch.series {
        println!("{} {:?} {:?}", row.symbol, row.status, row.points);
    }
    Ok(())
}
```

#### Atomic isolated market entry with TP/SL v2

Opt in with `PlaceIsolatedMarketOrderV2Request` and
`build_isolated_market_order_tx_v2_with_request()` (or
`build_isolated_market_order_tx_enhanced_v2_with_request()`) on the HTTP client
or `orders()`. Existing `PlaceIsolatedMarketOrderRequest` struct literals and
request methods remain source-compatible on the legacy request shape. HTTP
endpoints and JSON field names are unchanged.

Pass `size_percent: Some(100)` with `greater_trigger`, `less_trigger`, or both;
do not combine with `tp_sl`. Requires a backend release containing PRO-829.

### `PhoenixWSClient`

Direct typed websocket subscriptions without the reconnecting client.

- `subscribe_to_all_mids()`
- `subscribe_to_funding_rate(symbol)`
- `subscribe_to_l2_book(symbol)`
- `subscribe_to_mark_price(symbol)`
- `subscribe_to_fills(Option<symbol>)`
- `subscribe_to_orderbook(symbol)`
- `subscribe_to_market(symbol)` (rides the one-symbol `marketStatsV2`
  channel; `mid_price` is `None` when the book has no midpoint)
- `subscribe_to_trades(symbol)`
- `subscribe_to_candles(symbol, timeframe)`
- `subscribe_to_trader_state(authority)`
- `subscribe_to_trader_state_with_pda(authority, trader_pda_index)`

Build a client with `PhoenixWSClient::builder(ws_url)` and
`with_connection_status()`, `with_auth(http_client)`,
`with_heartbeat(WsHeartbeatConfig)` and (with the `opentelemetry` feature)
`with_trace_context_provider(..)`; the `new*`/`from_env*` constructors use
the defaults. `WsHeartbeatConfig::default()` sends a client ping after 30 s of
inbound silence and reports `WsConnectionStatus::Disconnected("idle
timeout: ...")` after 90 s, so a half-open socket is detected. Ordinary
disconnects and idle timeouts are terminal: the client does not reconnect on
its own. The exception is a client built with `with_auth`, which refreshes and
reconnects when the server closes the socket for recoverable authentication
reasons.

`subscription_event_receiver()` reports the server's real
`subscribed`/`unsubscribed` statuses and attributes each rejection to the
subscription it rejects (using the server's echo when present). A rejected
or server-ended subscription's receiver yields `None`. An older server-ended
status leaves a pending replacement open. Responses for different subscriptions
may interleave without imposing global request order, but an error echo identifies
only a subscription, not an attempt. If multiple same-key pending operations or
an ended context plus a pending retry could own an echoed error, the client
reports `Disconnected("subscription response mismatch: ...")` and closes the
socket and all receivers rather than guessing. The error event retains the echoed
subscription. Legacy errors without an echo require a single possible owner
across all subscriptions; ambiguous legacy errors are emitted unattributed before
the same terminal disconnect.

The exchange cache subscription requests JSON snapshots explicitly; the server's
default for raw `exchange` subscriptions is `base64+zstd`.

Collateral asset registry (`SharedExchangeCacheStore::spot_collaterals()`, or
`PhoenixHttpClient::collateral().get_assets()`):

- Lists every registered asset, including inactive ones. An asset accepts
  deposits only when `spot` is `Some` and `spot.is_active`; the quote asset
  (USDC) has no `spot`.
- `spot.mint` is the SPL mint; native SOL has none. The USDC mint is on exchange
  state (`usdc_mint`), not the registry.
- `SpotCollateralsUpdated` deltas carry the complete registry and replace the
  prior list.
- Trader-state `spot_collaterals[].max_balance` is that trader's effective cap;
  the exchange-wide cap (`max_global_balance - curr_global_balance`) may bind
  first.

### `PhoenixClient`

High-level client combining HTTP bootstrap with a reconnecting live subscription
runtime.

- Bootstraps exchange metadata over HTTP
- Reconnects websocket subscriptions automatically
- Exposes `subscribe(...)` over `PhoenixSubscription`
- Emits typed `PhoenixClientEvent` updates
- `PhoenixSubscription::all_subaccounts_margin(authority, pda_index)` tracks
  margin for every cross (`0`) and isolated (`1..=255`) subaccount of a trader
  PDA from one subscription, emitting `SubaccountMarginsUpdate`

### `PhoenixTxBuilder`

Local Solana instruction construction from cached metadata (instead of
server-assisted order helpers).

- Cross-margin order placement: `place_market_order(...)`,
  `place_limit_order(...)`
- Cancellation helpers: `build_cancel_orders(...)`,
  `build_cancel_all_orders(...)`, `build_cancel_up_to(...)`,
  `build_cancel_bracket_leg(...)`
- Maintenance helpers: `build_uncross_crank(...)`
- Trader and collateral flows: `build_register_trader(...)`,
  `build_deposit_funds(...)`, `build_withdraw_funds(...)`,
  `build_transfer_collateral(...)`, `build_sync_parent_to_child(...)`
- Isolated helpers: `build_isolated_market_order(...)`,
  `build_isolated_limit_order(...)`; `IsolatedCollateralFlow` funds the
  isolated subaccount with USDC, native SOL or SPL collateral (or a
  `Combined` mix) in the same transaction
- Spot collateral (native SOL and SPL): `build_deposit_native_sol(...)`,
  `build_deposit_spot(...)`, `build_withdraw_native_sol(...)`,
  `build_withdraw_spot(...)`, `build_sweep_excess_collateral(...)`,
  `build_transfer_spot_collateral(...)`,
  `build_transfer_spot_collateral_child_to_parent(...)`, and
  `build_close_and_sweep_isolated_subaccount(...)`; the `_with_options`
  variants take `SpotSweepOptions`

## Multicollateral

Collateral can be held in USDC, native SOL, and SPL spot assets. Spot
collateral is valued at the pricing perp market's index price (or the asset's
own oracle price) and haircut along a balance-dependent discount curve.

Margin needs four inputs. Either subscribe to all four websocket channels, or
replace `exchange` with RPC reads:

| Input                                               | Websocket (recommended) | RPC hybrid                                                                             |
| --------------------------------------------------- | ----------------------- | -------------------------------------------------------------------------------------- |
| Market configs                                      | `exchange`              | `GET /exchange`                                                                        |
| Spot collateral risk parameters                     | `exchange`              | global configuration + perp asset map via `spot_collateral_sources_from_on_chain(...)` |
| Global balances, standalone spot prices             | `spotCollateralStats`   | `spotCollateralStats` (optional) or periodic RPC reads                                 |
| Perp mark and index prices                          | `marketStatsV2`         | `marketStatsV2` (required)                                                             |
| Balances, positions and orders for every subaccount | `traderState`           | `traderState` (required)                                                               |

`PhoenixClient` with `PhoenixSubscription::all_subaccounts_margin(...)` wires
the websocket option end to end. To wire it yourself, build `PhoenixMetadata`
with `PhoenixMetadata::from_exchange_snapshot(...)` and feed it
`apply_exchange_message(...)`, `apply_market_stats_v2(...)` and
`apply_spot_collateral_stats(...)`.

Spot deposits are credited by a sync that clamps to the per-trader and
exchange-wide caps; the rest stays as uncounted excess. Size deposits with
`phoenix_rise::math::spot_collateral_headroom(...)` and report credit with
`attributed_spot_deposit(...)`. `TraderPortfolioMargin::max_withdrawable_spot_collateral(...)`
bounds spot withdrawals by margin, and `project_collateral_swap(...)` with
`is_collateral_swap_allowed(...)` checks a swap before signing.

| Example                                  | What it shows                                                                        |
| ---------------------------------------- | ------------------------------------------------------------------------------------ |
| `multicollateral_margin_live.rs`         | Live cross and isolated margin, discounts, max withdrawable spot, liquidation prices |
| `multicollateral_rpc_hybrid.rs`          | Spot parameters from RPC plus `traderState` and `marketStatsV2`                      |
| `deposit_and_sweep_collateral.rs`        | Cap headroom, SOL/SPL deposits, sync and excess sweep                                |
| `isolated_subaccount_multicollateral.rs` | Fund an isolated order with SOL/SPL, inspect margin, close and sweep back, withdraw  |
| `swap_collateral.rs`                     | Swap between USDC, SOL and SPL with a pre-flight margin check                        |
| `collateral_history_v2.rs`               | Accepted collateral, paginated mixed history, lifetime totals                        |

### Isolated flows with or without Flight builder fees

`build_isolated_limit_order`, `build_isolated_market_order` and
`build_close_and_sweep_isolated_subaccount` return native Phoenix instructions,
so by default no builder fee is charged. To charge a Flight builder fee, map
[`PhoenixFlightClient::try_wrap_order_instruction`](#phoenixflightclient) over
the bundle. It wraps only the order placements (the opening order and the
reduce-only closing market orders); collateral transfers, reallocs, cancels and
sweeps pass through unchanged.

```rust
let close = builder
    .build_close_and_sweep_isolated_subaccount(&trader, subaccount_index, true)?
    .into_iter()
    .map(|ix| flight.try_wrap_order_instruction(ix, authority, false))
    .collect::<Result<Vec<_>, _>>()?;
```

`isolated_subaccount_multicollateral.rs` does this when
`FLIGHT_BUILDER_AUTHORITY` is set.

Spot sweeps are silent no-ops while the child's USDC balance is negative, for
example after funding settles against it.
`build_close_and_sweep_isolated_subaccount_with_options` with
`SpotSweepOptions::default().with_cover_quote_debt_from_parent(true)` moves
that debt from the parent to the child before the spot sweeps, and fails with
`PhoenixTxBuilderError::InsufficientParentCollateral` when the parent snapshot
cannot cover it:

```rust
use phoenix_rise::core::SpotSweepOptions;

let close = builder.build_close_and_sweep_isolated_subaccount_with_options(
    &trader,
    subaccount_index,
    true,
    SpotSweepOptions::default().with_cover_quote_debt_from_parent(true),
)?;
```

### `PhoenixFlightClient`

Wrap supported Phoenix placement instructions through Flight with
`try_wrap_order_instruction(ix, signer, use_position_authority)`.
`use_position_authority` declares the signer kind and alone decides whether to
append the collateral-transfer tail — never the wrapped instruction's
discriminant. Set it iff `signer` is the trader's position authority (a delegate
key) rather than the owner, i.e.
`position_authority.is_some_and(|pa| pa != owner)`. Owner-signed orders
(including owner-signed `PlaceMarketOrderDelegated`) leave it `false` and carry
no tail. Position-authority wraps append the collateral-transfer accounts with
the permission PDA derived from the current Phoenix root authority.

The root authority is resolved at wrap time from the `SharedExchangeCacheStore`
passed to `PhoenixFlightClient::from_exchange_store(...)`, picking up on-chain
root-authority rotations automatically. Obtain the store from the websocket
client:

```rust
let ws = PhoenixWSClient::new_from_env()?;
// Resolves once the first snapshot is applied; the client owns the
// subscription pump, so keep `ws` alive — dropping it stops updates.
let exchange_store = ws.exchange_store().await?;
let flight = PhoenixFlightClient::from_exchange_store(
    builder_authority,
    builder_pda_index,
    builder_subaccount_index,
    exchange_store,
);
```

`exchange_store()` is memoized: repeated calls return the same store backed by
one exchange subscription, with no separate pump guard to hold. It has no
internal timeout — wrap it in `tokio::time::timeout` if the initial snapshot may
not arrive. For custom stores, construct
`SharedExchangeCacheStore::new(snapshot)` (seeded from
`PhoenixHttpClient::get_exchange_snapshot()`) or
`SharedExchangeCacheStore::new_empty()`, feed it via
`PhoenixWSClient::subscribe_to_exchange_cache`, and keep the returned pump
handle alive. Clients built with `PhoenixFlightClient::new(...)` carry no store,
so position-authority wraps fail with `MissingRootAuthority`.

Builder fee overrides support two modes: set a client-level default with
`with_fee_bps_override(...)` (applied by `try_wrap_order_instruction`), or pass
a per-call override to `try_wrap_order_instruction_with_fee_bps_override(...)`
(which takes precedence over the client default). Either mode wraps routable
orders in Flight's `proxy_instruction_with_fee_override` variant instead of
using the builder's registered fee.

> **Use embedded wallets for Flight integrations.** Provision an embedded wallet
> per user rather than routing Flight orders through the user's raw/external
> wallet. A raw wallet shares its Phoenix trader state across every dapp the
> user trades on, causing positions, balances, and orders to bleed across
> integrations. Embedded wallets isolate per-integration state.

## Crate Internals By Area

### `accounts/src/`

- Raw views for Phoenix account data: `trader.rs`, `perp_asset_map.rs`,
  `global_config.rs`, `permission.rs`, `conditional_orders.rs`,
  `stop_losses.rs`, and withdrawal/escrow layouts
- `owned/`: optional serde-backed owned account readers for off-chain decoding
- `discriminants.rs`: account discriminator constants
- `common.rs`: shared parsing and account-data helpers

### `ix/src/`

- Order placement: `limit_order.rs`, `market_order.rs`, `multi_limit_order.rs`
- Order cancellation: `cancel_orders.rs`, `cancel_stop_loss.rs`
- Conditional orders: `conditional_order.rs`
- Collateral and funding flows: `deposit_funds.rs`, `withdraw_funds.rs`,
  `transfer_collateral.rs`, `sync_parent_to_child.rs`
- Account lifecycle: `register_trader.rs`, `create_ata.rs`, `spl_approve.rs`
- Ember conversions: `ember_deposit.rs`, `ember_withdraw.rs`
- Flight-specific builders: `flight/register_builder.rs`,
  `flight/update_fee.rs`, `flight/set_onboarder_signer.rs`,
  `flight/onboard_trader.rs`, and proxy helpers
- Hawkeye view instructions and return-data decoding: `hawkeye.rs`

### `math/src/`

- Price and lot conversions: `market_math.rs`, `price.rs`
- Margin and risk: `margin.rs`, `margin_calc.rs`, `risk.rs`, `leverage_tiers.rs`
- Portfolio state: `portfolio.rs`, `trader_position.rs`, `limit_order_state.rs`
- Spot collateral: `spot_collateral.rs` (valuation, max withdrawable),
  `spot_collateral_caps.rs` (headroom, sync deltas, deposit attribution),
  `collateral_swap.rs` (swap projection and margin check)
- Quantity wrappers: `quantities/`

### `types/src/`

- Exchange and market payloads: `exchange.rs`, `exchange_ws.rs`, `market.rs`,
  `market_state.rs`, `market_stats.rs`, `l2book.rs`, `candles.rs`, `trades.rs`,
  `price.rs`
- Trader payloads: `trader.rs`, `trader_http.rs`, `order_history_v2.rs`
- Shared protocol types: `auth.rs`, `core.rs`, `ix.rs`, `service_accounts.rs`,
  `ws.rs`

### `api/src/`

- `http_client.rs`: `PhoenixHttpClient` plus auth-aware builder
- `ws_client.rs`: low-level typed websocket client
- `client.rs`: reconnecting high-level `PhoenixClient`
- `flight_client.rs`: Flight wrapper for supported order instructions
- `hawkeye_client.rs`: Hawkeye simulation helpers
- `auth.rs`, `auth_lifecycle.rs`, `auth_signers.rs`: session storage, login
  flows, and signer abstractions
- `exchange_cache.rs`: exchange metadata storage and change events
- `routes/`: REST route client modules

### `core/src/`

- `account_client.rs`: fetcher trait and account-data decoding client
- `tx_builder.rs`: metadata-backed transaction builder;
  `tx_builder/spot_collateral.rs` holds the native SOL and SPL collateral flows
- `onchain_margin.rs`: spot collateral parameters and margin portfolios from
  on-chain accounts
- `order_tickets.rs`: typed tickets consumed by `PhoenixTxBuilder`
- `hawkeye_client.rs`: Hawkeye simulation helpers

### `sdk/src/`

- `lib.rs`: facade exports for the split crates and high-level SDK types

## Features

- `phoenix-rise`
  - `default = ["api", "ws", "sdk", "tx-builder"]`: HTTP/websocket clients,
    account fetchers, transaction builders, account views, instruction builders,
    and math
  - `sdk`: account views, instruction builders, math, and domain types without
    API transport or RPC dependencies
  - `api`: `phoenix-rise-api` typed HTTP/auth clients and API route helpers
  - `ws`: websocket clients and live trader-state helpers on top of `api`
  - `tx-builder`: local transaction builder helpers, RPC-backed bracket flows,
    and account fetchers via `phoenix-rise-core`
  - `core`: compatibility alias for `tx-builder`
  - `events`: market event parsing and core adapters for RPC and
    Yellowstone-style transaction instruction streams
  - `cpi`: program-friendly facade profile for account byte decoders,
    instruction layouts, and Pinocchio CPI helpers without API, RPC, websocket,
    math, type DTO, or `solana-instruction` dependencies
  - `types-sdk`: compatibility alias for `types`, which enables the
    client-side owned DTOs from `phoenix-rise-types`
  - `solana-keypair`, `ed25519-dalek`: compatibility aliases for `api`
  - `opentelemetry`: API trace propagation and trace headers
  - `serde`: JSON serialization for account views, instruction params, math
    wrappers, and API DTOs
  - `utoipa`: OpenAPI schema derivations for API types

## Examples

Reference examples in `rust/sdk/examples/`:

- HTTP and auth: `http_client.rs`, `register_trader.rs`
- WebSocket subscriptions: `subscribe_trader_state.rs`,
  `subscribe_market_stats.rs`, `subscribe_l2_book.rs`, `subscribe_candles.rs`,
  `subscribe_trades.rs`, `ws_debug_cli.rs`
- Transaction building and trading: `send_limit_order.rs`,
  `send_market_order.rs`, `send_flight_market_order.rs`, `cancel_order.rs`,
  `cancel_stop_loss.rs`, `deposit_funds.rs`, `referral_activation_tx.rs`,
  `builder_onboarding_tx.rs`, `onboard_trader_delegated.rs`
- Isolated flows: `isolated_limit_order.rs`, `isolated_market_order_client.rs`,
  `isolated_market_order_server.rs`
- Broader reference flows: `phoenix_client.rs`, `market_maker.rs`,
  `compute_trader_margin.rs`, `fetch_on_chain_accounts.rs`
- Multicollateral: `multicollateral_margin_live.rs`,
  `multicollateral_rpc_hybrid.rs`, `deposit_and_sweep_collateral.rs`,
  `isolated_subaccount_multicollateral.rs`, `swap_collateral.rs`,
  `collateral_history_v2.rs` (see [Multicollateral](#multicollateral))

## Solana Dependency Compatibility

Rise uses Solana transaction/message 4.x and transaction-error 3.x types. Its
Agave RPC dependencies accept 4.2.2 through 4.3.x; Agave 4.4 switches those
public types to incompatible major versions. Keep `solana-rpc-client`,
`solana-rpc-client-api`, and `solana-transaction-status-client-types` on the
same supported release line when adding direct dependencies to an integration.

CI checks published API compatibility against crates.io. Current crates use
fresh dependency resolution, independently of this workspace's `Cargo.lock`.
Registry baselines use the lockfile shipped in each checksum-verified crate
archive, so later upstream dependency breaks cannot change the release's build.
Published source and feature definitions remain unchanged. From the repository
root, run:

```bash
uv run --script .github/scripts/rise_rust_semver.py
```

## Build And Run

Run from `rust/`:

```bash
cargo build
cargo test

# Common env vars:
# PHOENIX_API_URL=https://perp-api.phoenix.trade
# PHOENIX_WS_URL=wss://perp-api.phoenix.trade/v1/ws

cargo run -p phoenix-rise --example http_client --features api
cargo run -p phoenix-rise --example subscribe_l2_book --features ws -- SOL
cargo run -p phoenix-rise --example subscribe_trader_state --features ws
cargo run -p phoenix-rise --example referral_activation_tx --features api,tx-builder,solana-keypair -- \
    REFERRAL_CODE --trader-keypair-path ~/.config/solana/id.json
cargo run -p phoenix-rise --example builder_onboarding_tx --features api -- \
    --fee-payer-keypair-path ~/.config/solana/id.json \
    [--trader-authority <TRADER_AUTHORITY_PUBKEY>]
cargo run -p phoenix-rise --example send_market_order --features api,tx-builder -- SOL
cargo run -p phoenix-rise --example send_flight_market_order --features api,tx-builder -- \
    Builder1111111111111111111111111111111111 0 0 SOL bid 67

cargo run -p phoenix-rise-cli -- --json market list
cargo run -p phoenix-rise-cli -- --rpc-url http://localhost:8899 --json rpc account \
    --address <ACCOUNT_PUBKEY> --account-type perp-asset-map
cargo run -p phoenix-rise-cli -- --rpc-url http://localhost:8899 --json rpc perp-asset \
    --perp-asset-map <PERP_ASSET_MAP_PUBKEY> --symbol SOL
```

`referral_activation_tx` calls `/v1/referral/activate-tx` when the user has a
referral code. `builder_onboarding_tx` calls `/v1/exchange/build-register-ixs`
and `/v1/exchange/send-register-ixs` to register a trader authority pubkey
without a referral code; only the fee payer signs locally before the API adds
the onboarder signature. `--fee-payer-keypair-path` defaults to
`~/.config/solana/id.json`; `--trader-authority` is optional and defaults to the
fee payer's pubkey.

### Trader-state triggers

`SubaccountState::triggers` holds the canonical trigger rows keyed by market,
including markets without an open position. Each row exposes legacy TP/SL and
advanced conditional TP/SL (attached order sequence, sizing, fill progress, and
percentage sizing). Snapshots replace this map; deltas update or remove
individual markets. Position rows retain the compatibility trigger fields
returned by the API, and missing lists in older payloads default to empty.

Initialize the trigger fields when constructing `Position`,
`TraderStatePositionRow`, or trader-state subaccount snapshot/delta structs
directly.
