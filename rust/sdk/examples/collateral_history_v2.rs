//! Example: discover accepted collateral, page through mixed collateral
//! history, and print lifetime deposit and withdrawal totals.
//!
//! Run with:
//!   PHOENIX_AUTHORITY=<WALLET_PUBKEY> \
//!   cargo run -p phoenix-rise --example collateral_history_v2
//!
//! Optional: `PHOENIX_SUBACCOUNT` to show only one subaccount's events,
//! `MAX_EVENTS` (default 500).

use std::collections::BTreeMap;
use std::str::FromStr;

use phoenix_rise::api::PhoenixHttpClient;
use phoenix_rise::types::collateral::CollateralEventCategory;
use solana_pubkey::Pubkey;

const PAGE_SIZE: i64 = 100;

/// USD value at event time. Only deposits and withdrawals are priced; `None`
/// there means the price was missing. Other categories never carry a value.
fn format_value_usd(value_usd: Option<f64>, category: CollateralEventCategory) -> String {
    match (value_usd, category) {
        (Some(value), _) => format!("${value:.2}"),
        (None, CollateralEventCategory::Deposit | CollateralEventCategory::Withdrawal) => {
            "unpriced".into()
        }
        (None, _) => "n/a".into(),
    }
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let authority = Pubkey::from_str(&std::env::var("PHOENIX_AUTHORITY")?)?;
    let subaccount: Option<i32> = std::env::var("PHOENIX_SUBACCOUNT")
        .ok()
        .and_then(|value| value.parse().ok());
    let max_events: usize = std::env::var("MAX_EVENTS")
        .ok()
        .and_then(|value| value.parse().ok())
        .unwrap_or(500);

    let http = PhoenixHttpClient::new_from_env()?;
    let collateral = http.collateral();

    println!("=== Accepted collateral ===");
    let mut decimals = BTreeMap::new();
    for asset in collateral.get_assets().await?.assets {
        decimals.insert(asset.asset_index, asset.decimals);
        let (mint, pricing) = asset
            .spot
            .as_ref()
            .map_or(("quote", "1:1".to_string()), |spot| {
                (
                    spot.mint.as_deref().unwrap_or("native SOL"),
                    spot.perp_market_symbol.as_ref().map_or_else(
                        || "own oracle".to_string(),
                        |symbol| format!("{symbol} index"),
                    ),
                )
            });
        println!(
            "  {:<6} asset {:#x} decimals {} mint {mint} priced by {pricing}",
            asset.symbol, asset.asset_index, asset.decimals
        );
    }

    let events = collateral
        .get_all_user_collateral_history_v2(&authority, PAGE_SIZE, Some(max_events))
        .await?;
    let mut counts: BTreeMap<(i32, String), usize> = BTreeMap::new();
    println!("\n=== Collateral history ({} events) ===", events.len());
    for event in events
        .iter()
        .filter(|event| subaccount.is_none_or(|index| event.trader_subaccount_index == index))
    {
        let category = event.category_kind();
        *counts
            .entry((event.trader_subaccount_index, format!("{category:?}")))
            .or_default() += 1;
        if matches!(category, CollateralEventCategory::Unknown) {
            continue;
        }
        let scale = 10f64.powi(decimals.get(&event.asset_index).copied().unwrap_or(0) as i32);
        println!(
            "  {} sub {:>3} {:<11} {:>14.6} {:<6} {:>12} balance {:.6}",
            event.timestamp.format("%Y-%m-%d %H:%M"),
            event.trader_subaccount_index,
            format!("{category:?}"),
            event.amount as f64 / scale,
            event.symbol,
            format_value_usd(event.value_usd, category),
            event.balance_after as f64 / scale,
        );
    }
    println!("\nEvents by subaccount and category:");
    for ((subaccount, category), count) in counts {
        println!("  subaccount {subaccount:>3} {category:<11} {count}");
    }

    let totals = collateral.get_user_collateral_totals(&authority).await?;
    println!(
        "\n=== Lifetime totals: deposited ${:.2}, withdrawn ${:.2} ===",
        totals.total_deposited, totals.total_withdrawn
    );
    for asset in totals.assets {
        println!(
            "  {:<6} deposited ${:.2}, withdrawn ${:.2}, unpriced events {}",
            asset.symbol, asset.deposited.value, asset.withdrawn.value, asset.unpriced_events
        );
    }
    Ok(())
}
