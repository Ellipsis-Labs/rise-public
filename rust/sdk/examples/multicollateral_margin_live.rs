//! Example: live cross and isolated margin with spot collateral.
//!
//! One `PhoenixSubscription::all_subaccounts_margin` subscription combines
//! four websocket channels:
//!
//! - `traderState`: balances, positions and orders for every subaccount of the
//!   trader PDA (`0` is cross margin, `1..=255` are isolated);
//! - `marketStatsV2`: batched mark and index prices for every market;
//! - `spotCollateralStats`: live global balances and standalone spot oracle
//!   prices;
//! - `exchange`: the spot collateral registry and its risk parameters.
//!
//! For each update it prints, per subaccount, effective collateral, initial
//! margin, risk state, withdrawable USDC, each spot collateral's effective
//! discount and maximum withdrawable amount, and projected liquidation prices.
//!
//! Run with:
//!   PHOENIX_AUTHORITY=<WALLET_PUBKEY> \
//!   cargo run -p phoenix-rise --example multicollateral_margin_live
//!
//! Optional: `PHOENIX_TRADER_PDA_INDEX` (default 0), `MAX_UPDATES` (default
//! 5).

use std::str::FromStr;

use phoenix_rise::api::{PhoenixClient, PhoenixClientEvent, PhoenixMetadata, PhoenixSubscription};
use phoenix_rise::math::TraderPortfolioMargin;
use solana_pubkey::Pubkey;

/// Quote lots per USDC.
const QUOTE_LOTS_PER_USDC: f64 = 1_000_000.0;

fn env_or<T: FromStr>(name: &str, default: T) -> T {
    std::env::var(name)
        .ok()
        .and_then(|value| value.parse().ok())
        .unwrap_or(default)
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let authority = Pubkey::from_str(&std::env::var("PHOENIX_AUTHORITY")?)?;
    let trader_pda_index: u8 = env_or("PHOENIX_TRADER_PDA_INDEX", 0);
    let max_updates: usize = env_or("MAX_UPDATES", 5);

    let client = PhoenixClient::new_from_env().await?;
    let (mut events, _subscription) = client
        .subscribe(PhoenixSubscription::all_subaccounts_margin(
            authority,
            trader_pda_index,
        ))
        .await?;

    let mut updates = 0;
    while let Some(event) = events.recv().await {
        let PhoenixClientEvent::SubaccountMarginsUpdate {
            margins,
            trigger,
            metadata,
            trader,
            ..
        } = event
        else {
            continue;
        };
        updates += 1;
        println!(
            "\n=== Update {updates} ({} subaccounts, {} with margin) trigger: {} ===",
            trader.subaccounts.len(),
            margins.len(),
            trigger_name(&trigger)
        );
        for (subaccount_index, margin) in &margins {
            print_subaccount(*subaccount_index, margin, &metadata);
        }
        if updates >= max_updates {
            break;
        }
    }

    client.shutdown();
    Ok(())
}

fn trigger_name(trigger: &phoenix_rise::api::MarginTrigger) -> &'static str {
    use phoenix_rise::api::MarginTrigger;
    match trigger {
        MarginTrigger::Trader(_) => "traderState",
        MarginTrigger::Market(_) => "market",
        MarginTrigger::MarketStatsV2(_) => "marketStatsV2",
        MarginTrigger::SpotCollateralsUpdated => "spot collateral",
    }
}

fn usdc(quote_lots: i64) -> f64 {
    quote_lots as f64 / QUOTE_LOTS_PER_USDC
}

fn print_subaccount(index: u8, margin: &TraderPortfolioMargin, metadata: &PhoenixMetadata) {
    let kind = if index == 0 { "cross" } else { "isolated" };
    let withdrawable = margin
        .calculate_withdrawable_collateral()
        .map(|lots| format!("${:.2}", lots as f64 / QUOTE_LOTS_PER_USDC))
        .unwrap_or_else(|error| format!("unavailable ({error:?})"));
    println!(
        "subaccount {index} ({kind}): effective collateral ${:.2}, initial margin ${:.2}, risk \
         {:?}, withdrawable USDC {withdrawable}",
        usdc(margin.effective_collateral().as_inner()),
        usdc(margin.initial_margin().as_inner() as i64),
        margin.risk_state(),
    );

    for spot in &margin.spot_collaterals {
        let discount_bps = 10_000u64.saturating_sub(spot.retained_bps.as_inner());
        // Spot withdrawals are bounded by margin, not only by the balance.
        let max_withdrawable = metadata
            .spot_collateral_params()
            .iter()
            .find(|params| params.asset_index == spot.asset_index)
            .zip(
                metadata
                    .spot_collateral_input(spot.asset_index, spot.balance)
                    .and_then(|input| input.price),
            )
            .and_then(|(params, price)| {
                margin.max_withdrawable_spot_collateral(params, price).ok()
            });
        println!(
            "  {:<6} balance {} native units, value ${:.2} (after {discount_bps} bps discount), \
             max withdrawable {}",
            spot.symbol,
            spot.balance,
            usdc(spot.discounted.as_inner() as i64),
            max_withdrawable.map_or_else(|| "unpriced".to_string(), |amount| amount.to_string()),
        );
    }

    if let Ok(liquidations) = margin.projected_liquidation_prices(metadata) {
        for (symbol, liquidation) in liquidations {
            let price = liquidation
                .liquidation_price_ticks
                .zip(metadata.get_market_calculator(&symbol))
                .map(|(ticks, calculator)| calculator.ticks_to_price(ticks));
            match price {
                Some(price) => println!("  {symbol} projected liquidation price ${price:.4}"),
                None => println!("  {symbol} has no liquidation price"),
            }
        }
    }
}
