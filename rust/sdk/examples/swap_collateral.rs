//! Example: swap between collateral assets with a pre-flight margin check.
//!
//! Supported pairs are native SOL, USDC and SPL spot collateral in any
//! direction (`SOL <-> USDC`, `SPL <-> USDC`, `SPL <-> SOL`, `SPL <-> SPL`).
//! The example:
//!
//! 1. requests an unsigned swap transaction from `POST /v1/ix/swap`;
//! 2. projects the cross-margin subaccount after debiting the input and
//!    crediting the quote's minimum output (capped by the destination's
//!    collateral caps);
//! 3. checks the transition with `is_collateral_swap_allowed`, the same rule
//!    the program enforces.
//!
//! The check covers the quoted amounts only. Before signing, decode the
//! returned transaction and verify that it spends the requested input asset
//! and amount and enforces your minimum output.
//!
//! `POST /v1/ix/swap` requires an authenticated API client. The example uses
//! `PhoenixHttpClient::new_from_env_with_auth`, which accepts any one of:
//!
//! - an existing session: `PHOENIX_ACCESS_TOKEN` with `PHOENIX_POP_KEY`,
//!   optionally `PHOENIX_REFRESH_TOKEN`;
//! - a service-account credential file: `PHOENIX_SERVICE_ACCOUNT_CREDENTIAL`,
//!   or its fields in `PHOENIX_SERVICE_ACCOUNT_CLIENT_ID`,
//!   `PHOENIX_SERVICE_ACCOUNT_KEY_ID` and
//!   `PHOENIX_SERVICE_ACCOUNT_PRIVATE_KEY`;
//! - a service account whose key is a Solana keypair: `PHOENIX_AUTH_CLIENT_ID`
//!   (optionally `PHOENIX_AUTH_KEY_ID`) with `PHOENIX_AUTH_KEYPAIR_PATH`
//!   (falling back to `SOLANA_KEYPAIR_PATH`, then the default Solana CLI
//!   keypair). A keypair path without `PHOENIX_AUTH_CLIENT_ID` fails, because
//!   the login challenge needs the client id.
//!
//! Run with:
//!   PHOENIX_AUTHORITY=<WALLET_PUBKEY> \
//!   PHOENIX_SERVICE_ACCOUNT_CREDENTIAL=/path/to/service-account.json \
//!   cargo run -p phoenix-rise --example swap_collateral -- SOL USDC 100000000
//!
//! Assets are `SOL`, `USDC`, or an SPL mint address. The amount is in native
//! units of the input asset (lamports, USDC atoms, or mint atoms). Set
//! `PHOENIX_SWAP_TRANSACTION_VERSION=1` to request a Solana v1 (SIMD-0385)
//! swap transaction instead of the default v0.

use std::str::FromStr;

use phoenix_rise::api::{PhoenixHttpClient, PhoenixWSClient, SwapTransactionVersion};
use phoenix_rise::core::{PhoenixMetadata, Trader, TraderKey};
use phoenix_rise::math::{
    CollateralSwap, CollateralSwapAsset, NATIVE_SOL_ASSET_INDEX, is_collateral_swap_allowed,
    project_collateral_swap,
};
use phoenix_rise::types::swap::{BuildSwapTransactionRequest, SwapAsset};
use solana_pubkey::Pubkey;

const QUOTE_LOTS_PER_USDC: f64 = 1_000_000.0;

fn parse_asset(
    value: &str,
    metadata: &PhoenixMetadata,
) -> Result<(SwapAsset, CollateralSwapAsset), String> {
    match value.to_ascii_uppercase().as_str() {
        "USDC" => Ok((SwapAsset::Quote, CollateralSwapAsset::Quote)),
        "SOL" => Ok((
            SwapAsset::Sol,
            CollateralSwapAsset::Spot {
                asset_index: NATIVE_SOL_ASSET_INDEX,
            },
        )),
        _ => {
            let asset_index = metadata
                .spot_collateral_params()
                .iter()
                .map(|params| params.asset_index)
                .find(|index| metadata.spot_collateral_mint(*index) == Some(value))
                .ok_or_else(|| format!("{value} is not an active spot collateral mint"))?;
            Ok((
                SwapAsset::Spot(value.to_string()),
                CollateralSwapAsset::Spot { asset_index },
            ))
        }
    }
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let args = std::env::args().collect::<Vec<_>>();
    let (Some(from), Some(to), Some(amount)) = (args.get(1), args.get(2), args.get(3)) else {
        eprintln!("Usage: swap_collateral <FROM> <TO> <AMOUNT_NATIVE_UNITS>");
        std::process::exit(1);
    };
    let amount_in: u64 = amount.parse()?;
    let authority = Pubkey::from_str(&std::env::var("PHOENIX_AUTHORITY")?)?;

    let mut http = PhoenixHttpClient::new_from_env_with_auth()?;
    if let Ok(raw_version) = std::env::var("PHOENIX_SWAP_TRANSACTION_VERSION") {
        let trimmed = raw_version.trim();
        if !trimmed.is_empty() {
            let parsed = trimmed.parse::<u8>().map_err(|e| {
                format!("invalid PHOENIX_SWAP_TRANSACTION_VERSION '{trimmed}': {e}")
            })?;
            http.set_swap_transaction_version(Some(SwapTransactionVersion::try_from(parsed)?));
        }
    }
    let mut metadata =
        PhoenixMetadata::from_exchange_snapshot(&http.get_exchange_snapshot().await?)?;
    let (asset_in, input) = parse_asset(from, &metadata)?;
    let (asset_out, output) = parse_asset(to, &metadata)?;

    let ws = PhoenixWSClient::new_from_env()?;
    let (mut stats_rx, _stats) = ws.subscribe_to_market_stats_v2(None)?;
    let (mut trader_rx, _trader) = ws.subscribe_to_trader_state_with_pda(&authority, 0)?;
    metadata.apply_market_stats_v2(&stats_rx.recv().await.ok_or("marketStatsV2 closed")?);
    let mut trader = Trader::new(TraderKey::new(authority));
    trader.apply_update(&trader_rx.recv().await.ok_or("traderState closed")?);
    let cross = trader
        .subaccount(0)
        .ok_or("the trader has no cross-margin account")?;

    let quote = http
        .collateral()
        .build_swap_transaction(&BuildSwapTransactionRequest {
            authority: authority.to_string(),
            position_authority: None,
            asset_in,
            asset_out,
            amount_atoms: Some(amount_in),
            quantity: None,
            trader_pda_index: Some(0),
            trader_subaccount_index: Some(0),
            fee_payer: None,
            slippage_bps: None,
            venue: None,
            collateral_amount_atoms: None,
            compute_unit_price_micro_lamports: None,
            transaction_version: None,
        })
        .await?;
    println!(
        "Quote from {}: {} in -> expected {} / minimum {} out, impact {} bps",
        quote.venue,
        quote.swap_native_amount_in_atoms,
        quote.expected_amount_out_atoms,
        quote.min_amount_out_atoms,
        quote.price_impact_bps,
    );

    let before_portfolio = cross.to_trader_portfolio_with_metadata(&metadata);
    let before = before_portfolio.compute_margin(&metadata)?;
    let output_index = match output {
        CollateralSwapAsset::Spot { asset_index } => Some(asset_index),
        CollateralSwapAsset::Quote => None,
    };
    let swap = CollateralSwap {
        input,
        output,
        amount_in: quote.swap_native_amount_in_atoms,
        min_amount_out: quote.min_amount_out_atoms,
        unsettled_funding: before.margin.unsettled_funding,
        output_trader_max_balance: output_index.and_then(|index| {
            cross
                .spot_collaterals
                .get(&index)
                .and_then(|spot| spot.max_balance)
        }),
        output_index_price: output_index
            .and_then(|index| metadata.spot_collateral_input(index, 0))
            .and_then(|input| input.price),
    };
    let after_portfolio =
        project_collateral_swap(&before_portfolio, &swap, metadata.spot_collateral_params())
            .map_err(|error| format!("swap rejected before margin: {error:?}"))?;
    let after = after_portfolio.compute_margin(&metadata)?;

    println!(
        "Effective collateral ${:.2} -> ${:.2}; initial margin ${:.2}",
        before.effective_collateral().as_inner() as f64 / QUOTE_LOTS_PER_USDC,
        after.effective_collateral().as_inner() as f64 / QUOTE_LOTS_PER_USDC,
        after.initial_margin().as_inner() as f64 / QUOTE_LOTS_PER_USDC,
    );
    // The projection uses only the quote's fields. It does not show that the
    // API-compiled transaction spends `input`, swaps `amount_in`, or enforces
    // `min_amount_out`.
    if is_collateral_swap_allowed(&before, &after)? {
        println!(
            "Projected margin check passed for the quoted amounts. Before signing the unsigned \
             v{} transaction ({} base64 chars, valid until block height {}), decode it and verify \
             that its instructions spend {} atoms of the requested input asset and enforce a \
             minimum output of at least {} atoms.",
            quote.transaction_version,
            quote.transaction.len(),
            quote.last_valid_block_height,
            quote.swap_native_amount_in_atoms,
            quote.min_amount_out_atoms,
        );
    } else {
        println!("Swap would fail the margin check on-chain; do not send it.");
    }
    Ok(())
}
