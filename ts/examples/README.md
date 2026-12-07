# Rise TS Examples

Runnable TypeScript examples for `@ellipsis-labs/rise`.

Pass route-style symbols like `SOL` or `BTC` for `SYMBOL`, not `SOL-PERP`. The
ix-building example resolves `SOL` vs `SOL-PERP` from exchange metadata.

## Quick Start

### 01-http-client.ts

Minimal HTTP client setup mirroring `rust/sdk/examples/http_client.rs`.

```bash
bun examples/01-http-client.ts [TRADER_PUBKEY]
```

### 02-ws-fills.ts

Minimal WebSocket setup mirroring `rust/sdk/examples/subscribe_trades.rs`.

```bash
bun examples/02-ws-fills.ts [SYMBOL]
```

### 03-build-limit-order-ix.ts

Loads exchange metadata, builds a limit-order packet, and builds a
place-limit-order instruction.

```bash
bun examples/03-build-limit-order-ix.ts [AUTHORITY_PUBKEY] [SYMBOL]
```

Omitting `AUTHORITY_PUBKEY` defaults to the all-ones System Program address,
since instruction building only needs an authority address.

### 04-trader-state-store.ts

Creates a `TraderState` store from `createPhoenixClient(...)`, retains the
resource to subscribe via `client.streams.traderState(...)`, and reads live
store values.

```bash
bun examples/04-trader-state-store.ts [AUTHORITY_PUBKEY] [TRADER_PDA_INDEX] [--watch]
```

Omitting `AUTHORITY_PUBKEY` defaults to the all-ones System Program address.
Exits after the first live update unless `--watch` is passed (`Ctrl+C` to stop).

### 05-cancel-all-conditional-orders.ts

Loads a trader's conditional-orders account and batch-submits cancel
instructions for every active trigger leg.

```bash
bun examples/05-cancel-all-conditional-orders.ts <AUTHORITY_PUBKEY> [options]
```

Running without arguments prints safety guidance instead of submitting live
transactions.

### 06-flight-market-order.ts

Configures `createPhoenixClient(...)` with a builder authority and builds a
Flight-routed market-order instruction that credits builder fees to the builder
trader account. Builds the instruction only; the Rust counterpart in
`rust/sdk/examples/send_flight_market_order.rs` also submits it.

```bash
bun examples/06-flight-market-order.ts <BUILDER_AUTHORITY> <TRADER_AUTHORITY> <SYMBOL> <bid|ask> <NUM_BASE_LOTS> [PRICE_LIMIT_TICKS]
```

### 07-onboard-trader-delegated.ts

Loads a trader-onboarder keypair, derives its permission PDA from the current
risk authority, registers the trader account if needed, and submits the
delegated onboarding instruction.

```bash
bun examples/07-onboard-trader-delegated.ts <TRADER_AUTHORITY> [options]
```

Running without arguments prints safety guidance instead of submitting live
transactions.

### 08-delegated-trader-management-onboarding.ts

External team flow: Phoenix grants `user_key` a trader-onboarding permission
budget, and `user_key` signs the transaction that registers and onboards a
trader.

```bash
bun examples/08-delegated-trader-management-onboarding.ts <TRADER_AUTHORITY> [options]
```

Pass `--grant-manager-keypair-path` and `--grant-uses N` to run the Phoenix-side
`SetPermissionDelegated` grant before the onboarding transaction.

### 09-referral-activation-tx.ts

Builds and submits the `/v1/referral/activate-tx` transaction signed by the
trader authority keypair. Includes `register_trader` before delegated onboarding
when the trader account is missing, or delegated onboarding alone when it
already exists.

```bash
PHOENIX_API_URL=http://127.0.0.1:8080 PHOENIX_RPC_URL=<RPC_URL> \
bun examples/09-referral-activation-tx.ts <REFERRAL_CODE> [TRADER_KEYPAIR_PATH]
```

### 10-builder-onboarding-tx.ts

Registers and onboards a trader without a referral code via
`/v1/exchange/build-register-ixs` and `/v1/exchange/send-register-ixs`. Takes
the trader authority as a public key and signs locally only with the fee payer;
the API validates, adds the onboarder signature, simulates, and submits the
transaction. `--fee-payer-keypair-path` defaults to `~/.config/solana/id.json`;
`--trader-authority` defaults to the fee payer's public key.

```text
PHOENIX_API_URL=http://127.0.0.1:8080 PHOENIX_RPC_URL=<RPC_URL> \
bun examples/10-builder-onboarding-tx.ts \
  [--fee-payer-keypair-path <PATH>] \
  [--trader-authority <TRADER_AUTHORITY_PUBKEY>]
```

### 11-accept-escrow-request.ts

Loads exchange metadata and builds an accept-escrow-request instruction that
claims a pending escrow request from `SENDER_AUTHORITY` into
`RECEIVER_AUTHORITY`'s trader account. It prints the instruction without
sending it.

```bash
bun examples/11-accept-escrow-request.ts <RECEIVER_AUTHORITY> <SENDER_AUTHORITY> [RECEIVER_WALLET]
```

For a delegated trader, pass the position authority as `RECEIVER_WALLET`; it
signs in place of `RECEIVER_AUTHORITY`.

## Multicollateral

Examples 12–17 read `PHOENIX_API_URL` (default `https://perp-api.phoenix.trade`);
13 also reads `SOLANA_RPC_URL`. Examples 14–16 only build instructions or
transactions and print a summary: nothing is signed or sent. Sign and send
them with your own wallet.

### 12-multicollateral-margin-live.ts

Live cross and isolated margin for every subaccount from the `exchange`,
`spotCollateralStats`, `marketStatsV2`, and `traderState` streams: buying
power, spot margin discounts, maximum withdrawable spot collateral, and
liquidation prices.

```bash
bun examples/12-multicollateral-margin-live.ts <AUTHORITY> [TRADER_PDA_INDEX] [--watch]
```

### 13-multicollateral-rpc-hybrid.ts

Live margin with exchange configuration and the spot collateral registry read
from the `GlobalConfiguration` and `PerpAssetMap` accounts over RPC, plus the
`traderState` and `marketStatsV2` streams. `--no-stats` drops
`spotCollateralStats`. Without `--refresh-ms` it prints margin once and exits;
with `--refresh-ms MS` it keeps running, re-reads the accounts every `MS`
milliseconds, and prints margin as inputs change until Ctrl-C.

```bash
bun examples/13-multicollateral-rpc-hybrid.ts <AUTHORITY> [TRADER_PDA_INDEX] [--isolated N] [--no-stats] [--refresh-ms MS]
```

### 14-deposit-and-sweep-collateral.ts

Checks per-trader and global headroom, builds a SOL or SPL deposit sized to
it, and builds the excess sweep (sync, then withdraw what stays uncounted).

```bash
bun examples/14-deposit-and-sweep-collateral.ts <AUTHORITY> <SOL|MINT> <AMOUNT_NATIVE_UNITS> [SUBACCOUNT_INDEX]
```

### 15-isolated-subaccount-multicollateral.ts

Isolated subaccount lifecycle: fund with SOL (and optionally an SPL token) and
place an order, read live isolated margin and liquidation price, close and
sweep everything back to subaccount 0, then withdraw.

```bash
bun examples/15-isolated-subaccount-multicollateral.ts <AUTHORITY> <SYMBOL> <SUBACCOUNT_INDEX> <SOL_LAMPORTS> [SPL_MINT SPL_AMOUNT]
```

Optional environment:

- `FLIGHT_BUILDER_AUTHORITY`: route orders through Flight with this builder.
  The opening limit order and the reduce-only close become Flight proxy
  instructions that pay the builder fee; spot collateral transfers, sweeps,
  and the withdrawal stay native Phoenix instructions. Unset, every
  instruction is native Phoenix and no builder fee is charged.
- `FLIGHT_FEE_BPS_OVERRIDE`: builder fee in basis points for Flight's
  fee-override proxy instruction. Requires `FLIGHT_BUILDER_AUTHORITY`.

```bash
FLIGHT_BUILDER_AUTHORITY=<BUILDER_AUTHORITY> FLIGHT_FEE_BPS_OVERRIDE=5 \
  bun examples/15-isolated-subaccount-multicollateral.ts <AUTHORITY> <SYMBOL> <SUBACCOUNT_INDEX> <SOL_LAMPORTS>
```

### 16-swap-collateral.ts

Pre-flight margin check with `projectCollateralSwap` and
`isCollateralSwapAllowed`, then `buildValidatedSwapTransaction`, for any pair
of USDC, SOL, and SPL collateral in subaccount 0.

```bash
bun examples/16-swap-collateral.ts <AUTHORITY> <usdc|sol|MINT> <usdc|sol|MINT> <AMOUNT_IN_NATIVE_UNITS> [MIN_OUT_NATIVE_UNITS]
```

### 17-collateral-history-v2.ts

Accepted collateral from `GET /v1/collateral/assets`, paginated collateral
history V2 with optional subaccount and category filters, and lifetime totals.

```bash
bun examples/17-collateral-history-v2.ts <USER_PUBKEY> [--subaccount N] [--category CATEGORY] [--max-pages N]
```

## Larger Demos

### phoenix-client-example.ts

Broader HTTP API walkthrough covering markets, trader views, history routes, and
PnL queries.

```bash
bun examples/phoenix-client-example.ts [TRADER_PUBKEY]
```

### phoenix-ws-example.ts

Interactive WebSocket demo covering the built-in stream adapters.

```bash
bun examples/phoenix-ws-example.ts <CHANNEL> [ARGS...]
```

### read-spline-state.ts

Decode GTI and ATB raw binary account dumps and join a trader's active state by
its GTI node pointer. Pass the trader account address, not its wallet authority.
All registered overflow accounts are required in arena-index order. The files
must include their account headers.

```bash
bun examples/read-spline-state.ts \
  --gti gti.bin --gti gti-arena-1.bin \
  --atb atb.bin --atb atb-arena-1.bin \
  --trader <TRADER_ACCOUNT_ADDRESS>
```

This example only reads files. Obtain a consistent snapshot from accounts owned
by the intended Phoenix program. Active state can change independently of the
trader account's cold state; a missing GTI entry means the Trader account is the
source to inspect. See the [spline onboarding guide](../../rust/docs/spline-onboarding.md)
for the full integration flow.
