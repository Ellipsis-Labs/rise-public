//! Example: multicollateral margin from Solana RPC plus two websocket streams.
//!
//! Instead of the `exchange` websocket channel, spot collateral risk
//! parameters are read from the on-chain global configuration (native SOL) and
//! perp asset map (SPL assets). The websocket is still required for:
//!
//! - `traderState`: live balances, positions and orders for every subaccount;
//! - `marketStatsV2`: perp index prices, which value perp-linked spot
//!   collateral such as native SOL, and mark prices for positions.
//!
//! `spotCollateralStats` is optional here; it keeps `currGlobalBalance` (cap
//! headroom) and standalone oracle prices fresh between RPC refreshes.
//!
//! The example also prints the margin of one subaccount computed purely from
//! an on-chain trader snapshot.
//!
//! Run with:
//!   PHOENIX_AUTHORITY=<WALLET_PUBKEY> PHOENIX_RPC_URL=<RPC_URL> \
//!   cargo run -p phoenix-rise --example multicollateral_rpc_hybrid
//!
//! Optional: `PHOENIX_SUBACCOUNT` (default 1, the subaccount read over RPC),
//! `MAX_UPDATES` (default 5).

use std::str::FromStr;

use phoenix_rise::accounts::global_config::GlobalConfig;
use phoenix_rise::accounts::perp_asset_map::PerpAssetMap;
use phoenix_rise::api::{PhoenixHttpClient, PhoenixWSClient};
use phoenix_rise::core::{
    PhoenixAccountClient, PhoenixMetadata, Trader, TraderKey, perp_symbol_resolver,
    spot_collateral_sources_from_on_chain,
};
use solana_pubkey::Pubkey;
use solana_rpc_client::rpc_client::RpcClient;

const DEFAULT_RPC_URL: &str = "https://api.mainnet-beta.solana.com";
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
    let subaccount: u8 = env_or("PHOENIX_SUBACCOUNT", 1);
    let max_updates: usize = env_or("MAX_UPDATES", 5);
    let rpc_url = std::env::var("PHOENIX_RPC_URL").unwrap_or_else(|_| DEFAULT_RPC_URL.into());

    // Market configs still come from the exchange REST endpoint.
    let http = PhoenixHttpClient::new_from_env()?;
    let mut metadata = PhoenixMetadata::new(http.get_exchange().await?.into());
    let global_config_key = Pubkey::from_str(&metadata.keys().global_config)?;
    let perp_asset_map_key = Pubkey::from_str(&metadata.keys().perp_asset_map)?;
    let trader_key = TraderKey::new_with_idx(authority, 0, subaccount);
    let trader_pda = trader_key.pda();

    // The blocking RPC client must run off the async runtime.
    let (global_config_data, perp_asset_map_data, snapshot) =
        tokio::task::spawn_blocking(move || {
            let rpc = RpcClient::new(rpc_url);
            let global_config = rpc.get_account_data(&global_config_key);
            let perp_asset_map = rpc.get_account_data(&perp_asset_map_key);
            let snapshot = PhoenixAccountClient::new(rpc).fetch_trader_snapshot(&trader_pda);
            (global_config, perp_asset_map, snapshot)
        })
        .await?;
    let global_config = GlobalConfig::try_from_account_bytes(&global_config_data?)?;
    let perp_asset_map_data = perp_asset_map_data?;
    let perp_asset_map = PerpAssetMap::try_from_account_bytes(&perp_asset_map_data)?;
    // Sources carry SPL mints, oracle slots and disabled standalone oracles
    // along with the parameters, so builders can resolve spot collateral by
    // asset index.
    let sources = spot_collateral_sources_from_on_chain(
        &global_config,
        &perp_asset_map,
        perp_symbol_resolver(&metadata),
    )?;
    println!("On-chain spot collateral parameters:");
    for params in sources.sources.iter().map(|source| &source.params) {
        println!(
            "  {:<6} asset {:#x} discount {}..{} bps, global {}/{} ({:?})",
            params.symbol,
            params.asset_index,
            params.min_margin_discount.as_inner(),
            params.max_margin_discount.as_inner(),
            params.curr_global_balance,
            params.max_global_balance,
            params.pricing,
        );
    }
    metadata.set_spot_collateral_sources(sources);

    let ws = PhoenixWSClient::new_from_env()?;
    let (mut stats_rx, _stats) = ws.subscribe_to_market_stats_v2(None)?;
    let (mut spot_rx, _spot) = ws.subscribe_to_spot_collateral_stats()?;
    let (mut trader_rx, _trader) = ws.subscribe_to_trader_state_with_pda(&authority, 0)?;

    // Prices are needed before any margin can be computed.
    if let Some(update) = stats_rx.recv().await {
        metadata.apply_market_stats_v2(&update);
    }
    match snapshot {
        Ok(snapshot) => {
            let margin = snapshot
                .to_trader_portfolio(&metadata)
                .compute_margin(&metadata)?;
            println!(
                "\nRPC snapshot of subaccount {subaccount} at slot {}: effective collateral \
                 ${:.2}, initial margin ${:.2}",
                snapshot.context_slot(),
                margin.effective_collateral().as_inner() as f64 / QUOTE_LOTS_PER_USDC,
                margin.initial_margin().as_inner() as f64 / QUOTE_LOTS_PER_USDC,
            );
        }
        Err(error) => println!("\nNo on-chain snapshot for subaccount {subaccount}: {error}"),
    }

    let mut trader = Trader::new(TraderKey::new(authority));
    let mut updates = 0;
    while updates < max_updates {
        tokio::select! {
            Some(update) = stats_rx.recv() => {
                metadata.apply_market_stats_v2(&update);
            }
            Some(update) = spot_rx.recv() => {
                metadata.apply_spot_collateral_stats(&update);
            }
            Some(update) = trader_rx.recv() => {
                trader.apply_update(&update);
                updates += 1;
                println!("\n=== traderState update {updates} (slot {}) ===", update.slot);
                let mut indices = trader.subaccounts.keys().copied().collect::<Vec<_>>();
                indices.sort_unstable();
                for index in indices {
                    let subaccount = &trader.subaccounts[&index];
                    match subaccount
                        .to_trader_portfolio_with_metadata(&metadata)
                        .compute_margin(&metadata)
                    {
                        Ok(margin) => println!(
                            "  subaccount {index}: effective collateral ${:.2}, initial margin \
                             ${:.2}, risk {:?}",
                            margin.effective_collateral().as_inner() as f64 / QUOTE_LOTS_PER_USDC,
                            margin.initial_margin().as_inner() as f64 / QUOTE_LOTS_PER_USDC,
                            margin.risk_state(),
                        ),
                        Err(error) => println!("  subaccount {index}: margin unavailable: {error}"),
                    }
                }
            }
            else => break,
        }
    }
    Ok(())
}
