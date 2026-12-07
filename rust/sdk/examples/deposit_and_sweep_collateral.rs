//! Example: deposit native SOL or an SPL spot collateral asset, check cap
//! headroom first, and sweep uncounted excess.
//!
//! Spot collateral has no deposit instruction of its own. A deposit sends
//! tokens to the trader (lamports into the trader account, SPL tokens into the
//! trader wallet PDA's custody ATA) and a permissionless sync credits them,
//! clamped to the per-trader and exchange-wide caps. Anything above the caps
//! stays as uncounted excess with no margin value, so size deposits with
//! `spot_collateral_headroom` and sweep excess back out with
//! `build_sweep_excess_collateral`.
//!
//! The example builds the transactions and prints their instructions; sign
//! and send them with the authority's wallet.
//!
//! Run with:
//!   PHOENIX_AUTHORITY=<WALLET_PUBKEY> PHOENIX_RPC_URL=<RPC_URL> \
//!   cargo run -p phoenix-rise --example deposit_and_sweep_collateral -- SOL
//! 0.5
//!
//! The first argument is a collateral symbol from `/v1/collateral/assets`.
//! Optional: `PHOENIX_SUBACCOUNT` (default 0; isolated subaccounts work the
//! same way).

use std::str::FromStr;

use phoenix_rise::api::PhoenixHttpClient;
use phoenix_rise::core::{PhoenixAccountClient, PhoenixMetadata, PhoenixTxBuilder, TraderKey};
use phoenix_rise::ix::prelude::{
    SpotCollateralToken, get_associated_token_address, get_trader_wallet_address,
};
use phoenix_rise::math::{
    NATIVE_SOL_ASSET_INDEX, SpotCollateralHeadroomParams, attributed_spot_deposit,
    native_sol_sync_delta_lamports, spot_collateral_headroom, spot_sync_delta,
};
use solana_instruction::Instruction;
use solana_pubkey::Pubkey;
use solana_rpc_client::rpc_client::RpcClient;

const DEFAULT_RPC_URL: &str = "https://api.mainnet-beta.solana.com";

/// What the RPC reports about the trader's holdings of one asset.
struct OnChainHoldings {
    accounted: u64,
    max_balance_override: Option<u64>,
    sync_delta: i128,
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let args = std::env::args().collect::<Vec<_>>();
    let (Some(symbol), Some(amount_ui)) = (args.get(1), args.get(2)) else {
        eprintln!("Usage: deposit_and_sweep_collateral <SYMBOL> <AMOUNT>");
        std::process::exit(1);
    };
    let amount_ui: f64 = amount_ui.parse()?;
    let authority = Pubkey::from_str(&std::env::var("PHOENIX_AUTHORITY")?)?;
    let subaccount: u8 = std::env::var("PHOENIX_SUBACCOUNT")
        .ok()
        .and_then(|value| value.parse().ok())
        .unwrap_or(0);
    let rpc_url = std::env::var("PHOENIX_RPC_URL").unwrap_or_else(|_| DEFAULT_RPC_URL.into());

    // The exchange snapshot carries the spot collateral registry.
    let http = PhoenixHttpClient::new_from_env()?;
    let metadata = PhoenixMetadata::from_exchange_snapshot(&http.get_exchange_snapshot().await?)?;
    let params = metadata
        .spot_collateral_params()
        .iter()
        .find(|params| params.symbol.eq_ignore_ascii_case(symbol))
        .ok_or_else(|| format!("{symbol} is not an active spot collateral"))?
        .clone();
    let builder = PhoenixTxBuilder::new(&metadata);
    let token = builder.spot_collateral_token(params.asset_index)?;
    let amount = (amount_ui * 10f64.powi(params.decimals as i32)).round() as u64;
    let trader_pda = TraderKey::new_with_idx(authority, 0, subaccount).pda();

    let holdings = {
        let asset_index = params.asset_index;
        tokio::task::spawn_blocking(move || read_holdings(&rpc_url, trader_pda, asset_index, token))
            .await??
    };
    let headroom_params = SpotCollateralHeadroomParams {
        caps: (&params).into(),
        trader_balance: holdings.accounted,
        // A trader-specific cap only applies when it raises the default.
        trader_max_balance: holdings
            .max_balance_override
            .map(|cap| cap.max(params.max_per_trader_balance)),
        trader_sync_delta: holdings.sync_delta,
    };
    let headroom = spot_collateral_headroom(&headroom_params);
    let credited = attributed_spot_deposit(&headroom_params, amount);
    println!(
        "{} subaccount {subaccount}: accounted {} native units, pending sync delta {}",
        params.symbol, holdings.accounted, holdings.sync_delta
    );
    println!(
        "Global {}/{}; deposit headroom {headroom}; depositing {amount} credits {credited}",
        params.curr_global_balance, params.max_global_balance
    );
    if credited < amount {
        println!(
            "Warning: {} native units would land as uncounted excess",
            amount - credited
        );
    }

    let deposit = match token {
        SpotCollateralToken::NativeSol => {
            builder.build_deposit_native_sol(authority, trader_pda, amount)?
        }
        SpotCollateralToken::Spl { mint } => {
            builder.build_deposit_spot(authority, trader_pda, mint, None, amount)?
        }
    };
    print_instructions("Deposit", &deposit);

    let sweep = builder.build_sweep_excess_collateral(authority, trader_pda, token)?;
    print_instructions("Sync and sweep excess", &sweep);
    Ok(())
}

fn read_holdings(
    rpc_url: &str,
    trader_pda: Pubkey,
    asset_index: u32,
    token: SpotCollateralToken,
) -> Result<OnChainHoldings, String> {
    let rpc = RpcClient::new(rpc_url.to_string());
    let (accounted, max_override) =
        match PhoenixAccountClient::new(RpcClient::new(rpc_url.to_string()))
            .fetch_trader_snapshot(&trader_pda)
        {
            Ok(snapshot) => snapshot
                .spot_collaterals()
                .iter()
                .find(|spot| spot.asset_index == asset_index)
                .map_or((0, None), |spot| {
                    (spot.balance, spot.max_per_trader_balance_override)
                }),
            // A trader that does not exist yet holds nothing.
            Err(_) => (0, None),
        };
    let sync_delta = match token {
        SpotCollateralToken::NativeSol if asset_index == NATIVE_SOL_ASSET_INDEX => {
            match rpc.get_account(&trader_pda) {
                Ok(account) => {
                    let rent = rpc
                        .get_minimum_balance_for_rent_exemption(account.data.len())
                        .map_err(|error| error.to_string())?;
                    native_sol_sync_delta_lamports(account.lamports, accounted, rent)
                }
                Err(_) => 0,
            }
        }
        SpotCollateralToken::NativeSol => 0,
        SpotCollateralToken::Spl { mint } => {
            let wallet = get_trader_wallet_address(&trader_pda).map_err(|e| e.to_string())?;
            let custody =
                get_associated_token_address(&wallet, &mint).map_err(|e| e.to_string())?;
            let custody_amount = rpc
                .get_token_account_balance(&custody)
                .ok()
                .and_then(|balance| balance.amount.parse().ok())
                .unwrap_or(0);
            spot_sync_delta(custody_amount, accounted)
        }
    };
    Ok(OnChainHoldings {
        accounted,
        max_balance_override: max_override,
        sync_delta,
    })
}

fn print_instructions(label: &str, instructions: &[Instruction]) {
    println!("\n{label}: {} instructions", instructions.len());
    for (index, instruction) in instructions.iter().enumerate() {
        println!(
            "  {index}: program {} ({} accounts, {} data bytes)",
            instruction.program_id,
            instruction.accounts.len(),
            instruction.data.len()
        );
    }
}
