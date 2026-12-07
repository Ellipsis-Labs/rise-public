# Phoenix Rise API

`phoenix-rise-api` provides typed Phoenix HTTP, auth, exchange-cache, Flight,
Hawkeye, and optional websocket clients.

Most users should start with [`phoenix-rise`](../sdk/README.md) and enable the
`api` feature. Protocol documentation lives at
[docs.phoenix.trade](https://docs.phoenix.trade/).

## Use This Crate When

- You need typed REST clients without the SDK facade.
- You need typed websocket clients via the `ws` feature.
- You need auth, session, or service-account login helpers.
- You build an off-chain service that does not need the full SDK facade.

## Common Entry Points

- `PhoenixHttpClient`
- `PhoenixWSClient` (`ws`)
- `PhoenixClient` (`ws`)
- `PhoenixFlightClient`

`PhoenixHttpClient::candles().get_candles_v2(...)` supports explicit millisecond
windows, cursor pagination, mark-price OHLC, external-source metadata,
partial-bar control, and finality. It defaults to 1,000 bars per page and
accepts page sizes up to 10,000. `get_candles(...)` stays on the legacy endpoint
to preserve its array response, millisecond timestamps, exchange-only default,
server-relative finalized window, and 2,500-bar server limit.

### Order History V2

Use `orders().get_user_order_history_v2(...)` for wallet-authority history or
`orders().get_trader_order_history_v2(...)` for a trader PDA. Both accept
`OrderHistoryV2QueryParams` and return flat packets, including TWAP children.
`get_user_organized_order_history_v2(...)` and
`get_trader_organized_order_history_v2(...)` return terminal TWAP parents with
nested children in `data.twap_orders`, plus standalone orders in
`data.single_orders`. The page limit counts parents and standalone orders, not
nested children.

All v2 methods are also available on `PhoenixHttpClient`. Treat cursors as
opaque and start without a cursor when switching views. Legacy Order History
methods are unchanged. Live `OrderHistoryDelta` rows retain optional
`parent_order_id` and `parent_order_type` fields; struct-literal callers must
initialize them (usually `None`).

### Multicollateral Margin

`PhoenixSubscription::all_subaccounts_margin(authority, pda_index)` subscribes
to `traderState`, all-market `marketStatsV2`, `spotCollateralStats` and
`exchange`, and emits `PhoenixClientEvent::SubaccountMarginsUpdate` with a
`TraderPortfolioMargin` for every cross and isolated subaccount it can value.

To drive the same inputs from your own streams, build metadata with
`PhoenixMetadata::from_exchange_snapshot(...)` and apply
`apply_exchange_message(...)`, `apply_market_stats_v2(...)` and
`apply_spot_collateral_stats(...)`. `set_spot_collateral_sources(...)` (or
`set_spot_collateral_params(...)`) accepts parameters read from on-chain
accounts instead; `apply_exchange_message(...)` also keeps markets added,
updated or deleted after bootstrap in sync.
`PhoenixExchangeCacheStore::apply_spot_collateral_stats(...)` patches cached
global balances and standalone oracle prices.

### Collateral History V2

`collateral().get_all_user_collateral_history_v2(...)` and
`get_all_trader_collateral_history_v2(...)` follow `next_cursor` until the last
page or an optional event cap, waiting 100 ms plus up to 50 ms of jitter
between pages. The `*_with_options` variants take a
`CollateralHistoryPaginationOptions` to change or disable that pacing.
`CollateralEventV2::category_kind()` returns a
typed `CollateralEventCategory`, with `Unknown` for categories newer than the
SDK. See `sdk/examples/collateral_history_v2.rs`.

## Crate Links

[`phoenix-rise`](../sdk/README.md) | [`phoenix-rise-types`](../types/README.md)
| [`phoenix-rise-core`](../core/README.md) |
[`phoenix-rise-cli`](../cli/README.md)
