//! Example: isolated-subaccount lifecycle funded with native SOL and SPL
//! collateral.
//!
//! 1. Fund an isolated subaccount from cross margin with native SOL (and an SPL
//!    asset when `PHOENIX_SPOT_MINT` is set) and place an isolated limit order,
//!    in one transaction.
//! 2. Inspect live margin for every isolated subaccount.
//! 3. Close each isolated subaccount: cancel orders, close positions, and
//!    return USDC, native SOL and SPL collateral to cross margin.
//! 4. Withdraw native SOL from cross margin to the wallet.
//!
//! The example builds each transaction and prints its instructions; sign and
//! send them with the authority's wallet. Steps 3 and 4 act on the trader's
//! state when the example starts, not on the order built in step 1.
//!
//! Run with:
//!   PHOENIX_AUTHORITY=<WALLET_PUBKEY> \
//!   cargo run -p phoenix-rise --example isolated_subaccount_multicollateral --
//! SOL 0.25
//!
//! Arguments: market symbol (default SOL) and native SOL to move into the
//! isolated subaccount (default 0.25). Optional: `PHOENIX_SPOT_MINT` and
//! `PHOENIX_SPOT_AMOUNT` (native units) to also move an SPL asset.
//!
//! Flight builder fees (optional): set `FLIGHT_BUILDER_AUTHORITY` to route the
//! order placements in steps 1 and 3 through a registered Flight builder, with
//! optional `FLIGHT_BUILDER_PDA_INDEX` and `FLIGHT_BUILDER_SUBACCOUNT_INDEX`
//! (default 0) and `FLIGHT_FEE_BPS_OVERRIDE`. Without
//! `FLIGHT_BUILDER_AUTHORITY` every instruction goes to Phoenix directly and
//! no builder fee is charged.

use std::str::FromStr;

use phoenix_rise::api::{PhoenixFlightClient, PhoenixHttpClient, PhoenixWSClient};
use phoenix_rise::core::{PhoenixMetadata, PhoenixTxBuilder, Trader, TraderKey};
use phoenix_rise::ix::prelude::{
    IsolatedCollateralFlow, SpotCollateralToken, WithdrawNativeSolAction,
};
use phoenix_rise::ix::types::Side;
use solana_instruction::Instruction;
use solana_pubkey::Pubkey;

const LAMPORTS_PER_SOL: f64 = 1_000_000_000.0;
const QUOTE_LOTS_PER_USDC: f64 = 1_000_000.0;

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let args = std::env::args().collect::<Vec<_>>();
    let symbol = args.get(1).cloned().unwrap_or_else(|| "SOL".to_string());
    let sol: f64 = args.get(2).map_or(Ok(0.25), |value| value.parse())?;
    let lamports = (sol * LAMPORTS_PER_SOL).round() as u64;
    let authority = Pubkey::from_str(&std::env::var("PHOENIX_AUTHORITY")?)?;
    let flight_config = FlightConfig::from_env()?;

    let http = PhoenixHttpClient::new_from_env()?;
    let mut metadata =
        PhoenixMetadata::from_exchange_snapshot(&http.get_exchange_snapshot().await?)?;

    // One price batch and one trader snapshot are enough to build and value.
    let ws = PhoenixWSClient::new_from_env()?;
    let (mut stats_rx, _stats) = ws.subscribe_to_market_stats_v2(None)?;
    let (mut trader_rx, _trader) = ws.subscribe_to_trader_state_with_pda(&authority, 0)?;
    let stats = stats_rx.recv().await.ok_or("marketStatsV2 closed")?;
    metadata.apply_market_stats_v2(&stats);
    let mut trader = Trader::new(TraderKey::new(authority));
    trader.apply_update(&trader_rx.recv().await.ok_or("traderState closed")?);

    let builder = PhoenixTxBuilder::new(&metadata);

    // `try_wrap_order_instruction` wraps only order placements (here the
    // isolated limit order and the reduce-only closing market orders) in a
    // Flight `proxy_instruction`; collateral transfers, reallocs, cancels and
    // sweeps pass through unchanged and still go to Phoenix. The authority
    // signs its own orders, so no position-authority tail is needed.
    let flight = match flight_config {
        Some(config) => Some(config.into_client(ws.exchange_store().await?)),
        None => None,
    };
    match &flight {
        Some(flight) => println!(
            "Flight builder {} (trader account {}): order placements are wrapped for builder fees",
            flight.builder_authority,
            flight.builder_trader_account()
        ),
        None => {
            println!("No FLIGHT_BUILDER_AUTHORITY: native Phoenix instructions, no builder fee")
        }
    }
    let route = |ixs: Vec<Instruction>| -> Result<Vec<Instruction>, Box<dyn std::error::Error>> {
        match &flight {
            Some(flight) => Ok(ixs
                .into_iter()
                .map(|ix| flight.try_wrap_order_instruction(ix, authority, false))
                .collect::<Result<_, _>>()?),
            None => Ok(ixs),
        }
    };

    // 1. Fund with spot collateral and place an isolated bid 10% below index.
    let mut flows = vec![IsolatedCollateralFlow::TransferSpotFromCrossMargin {
        token: SpotCollateralToken::NativeSol,
        amount: lamports,
    }];
    if let (Ok(mint), Ok(amount)) = (
        std::env::var("PHOENIX_SPOT_MINT"),
        std::env::var("PHOENIX_SPOT_AMOUNT"),
    ) {
        flows.push(IsolatedCollateralFlow::TransferSpotFromCrossMargin {
            token: SpotCollateralToken::Spl {
                mint: Pubkey::from_str(&mint)?,
            },
            amount: amount.parse()?,
        });
    }
    let index_price = metadata
        .get_index_price(&symbol)
        .zip(metadata.get_market_calculator(&symbol))
        .map(|(ticks, calculator)| calculator.ticks_to_price(ticks))
        .ok_or_else(|| format!("no index price for {symbol}"))?;
    let order = builder.build_isolated_limit_order(
        &trader,
        &symbol,
        Side::Bid,
        index_price * 0.9,
        1,
        Some(IsolatedCollateralFlow::Combined(flows)),
        false,
    )?;
    let order = route(order)?;
    print_instructions("1. Fund isolated subaccount and place order", &order);

    // 2. Live isolated margin.
    println!("\n2. Isolated subaccount margin");
    let mut isolated = trader
        .subaccounts
        .keys()
        .copied()
        .filter(|index| *index != 0)
        .collect::<Vec<_>>();
    isolated.sort_unstable();
    for index in &isolated {
        let margin = trader.subaccounts[index]
            .to_trader_portfolio_with_metadata(&metadata)
            .compute_margin(&metadata);
        match margin {
            Ok(margin) => println!(
                "  subaccount {index}: effective collateral ${:.2}, initial margin ${:.2}, spot \
                 value ${:.2}, risk {:?}",
                margin.effective_collateral().as_inner() as f64 / QUOTE_LOTS_PER_USDC,
                margin.initial_margin().as_inner() as f64 / QUOTE_LOTS_PER_USDC,
                margin.discounted_spot_collateral().as_inner() as f64 / QUOTE_LOTS_PER_USDC,
                margin.risk_state(),
            ),
            Err(error) => println!("  subaccount {index}: margin unavailable: {error}"),
        }
    }

    // 3. Close and sweep every isolated subaccount back to cross margin.
    for index in &isolated {
        let close =
            route(builder.build_close_and_sweep_isolated_subaccount(&trader, *index, true)?)?;
        print_instructions(&format!("3. Close and sweep subaccount {index}"), &close);
    }

    // 4. Withdraw native SOL from cross margin, spending excess first.
    let withdraw = builder.build_withdraw_native_sol(
        authority,
        trader.key.pda(),
        None,
        WithdrawNativeSolAction::WithExcess { amount: lamports },
    )?;
    print_instructions("4. Withdraw native SOL", &withdraw);
    Ok(())
}

/// Optional Flight builder identity read from the environment.
struct FlightConfig {
    builder_authority: Pubkey,
    builder_pda_index: u8,
    builder_subaccount_index: u8,
    fee_bps_override: Option<u64>,
}

impl FlightConfig {
    fn from_env() -> Result<Option<Self>, Box<dyn std::error::Error>> {
        let fee_bps_override = optional_env("FLIGHT_FEE_BPS_OVERRIDE")?;
        let Ok(builder_authority) = std::env::var("FLIGHT_BUILDER_AUTHORITY") else {
            if fee_bps_override.is_some() {
                return Err("FLIGHT_FEE_BPS_OVERRIDE requires FLIGHT_BUILDER_AUTHORITY".into());
            }
            return Ok(None);
        };
        Ok(Some(Self {
            builder_authority: Pubkey::from_str(&builder_authority)?,
            builder_pda_index: optional_env("FLIGHT_BUILDER_PDA_INDEX")?.unwrap_or(0),
            builder_subaccount_index: optional_env("FLIGHT_BUILDER_SUBACCOUNT_INDEX")?.unwrap_or(0),
            fee_bps_override,
        }))
    }

    fn into_client(
        self,
        store: phoenix_rise::api::SharedExchangeCacheStore,
    ) -> PhoenixFlightClient {
        let client = PhoenixFlightClient::from_exchange_store(
            self.builder_authority,
            self.builder_pda_index,
            self.builder_subaccount_index,
            store,
        );
        match self.fee_bps_override {
            Some(fee_bps) => client.with_fee_bps_override(fee_bps),
            None => client,
        }
    }
}

fn optional_env<T>(name: &str) -> Result<Option<T>, Box<dyn std::error::Error>>
where
    T: FromStr,
    T::Err: std::fmt::Display,
{
    match std::env::var(name) {
        Ok(value) => value
            .parse()
            .map(Some)
            .map_err(|error| format!("invalid {name} {value:?}: {error}").into()),
        Err(_) => Ok(None),
    }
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
