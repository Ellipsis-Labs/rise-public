//! Single-file example: test your program's Phoenix CPI against a custom
//! exchange.
//!
//! This uses the example program's market-order instruction as the program
//! under test. Replace its program ID, SBF path, and instruction construction
//! with your program's client code; the Phoenix setup and configuration helpers
//! stay the same. The example program also reads margin through Hawkeye, so it
//! needs that SBF.
//!
//! From `rise/`, build the consumer and run with compatible protocol artifacts:
//! ```sh
//! cargo build-sbf --arch v3 --manifest-path programs/example-program/Cargo.toml
//! RISE_SDK_LOCALNET_ETERNAL_SO=/path/to/phoenix_eternal.so \
//! RISE_SDK_LOCALNET_EMBER_SO=/path/to/phoenix_ember_program.so \
//! RISE_SDK_LOCALNET_HAWKEYE_SO=/path/to/phoenix_hawkeye.so \
//! RISE_SDK_LOCALNET_FLIGHT_SO=/path/to/phoenix_flight.so \
//! PHOENIX_MAINNET_BPF_PROGRAMS=0 RISE_SDK_LOCALNET_REQUIRE_PROGRAMS=1 \
//! cargo nextest run --manifest-path programs/example-program/Cargo.toml \
//!   --test configuration --no-capture
//! ```
//! `RISE_EXAMPLE_PROGRAM_SO` overrides the consumer artifact path. The required
//! programs flag makes missing artifacts a failure instead of skipping the
//! test. All dev-dependencies are already declared in this example program's
//! Cargo.toml.

use std::path::PathBuf;

use phoenix_rise::ix::admin::{MarketConfig, MarketFees, MarketStatus};
use phoenix_rise::ix::constants::compute_discriminant;
use phoenix_rise::ix::hawkeye::HAWKEYE_PROGRAM_ID;
use phoenix_rise::ix::types::{OrderFlags, SelfTradeBehavior, Side};
use phoenix_rise_litesvm_test::{
    FixturePrice, SdkLocalnetContext, SdkLocalnetProgram, find_sdk_localnet_program_paths,
    mainnet_bpf_programs_enabled, parse_pubkey, parse_pubkeys, sdk_localnet_vm_required,
};
use rise_example_program::MarketOrderCpiParams;
use solana_compute_budget_interface::ComputeBudgetInstruction;
use solana_instruction::{AccountMeta, Instruction};
use solana_pubkey::Pubkey;

#[test]
fn market_configuration_controls_consumer_cpi_execution() {
    // 1. Load real SBF programs into the same VM. No validator or RPC is
    //    needed.
    let consumer_path = std::env::var_os("RISE_EXAMPLE_PROGRAM_SO")
        .map(PathBuf::from)
        .unwrap_or_else(|| {
            PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("target/deploy/rise_example_program.so")
        });
    let programs = find_sdk_localnet_program_paths()
        .filter(|paths| paths.hawkeye.is_some() || mainnet_bpf_programs_enabled());
    if programs.is_none() || !consumer_path.is_file() {
        assert!(
            !sdk_localnet_vm_required(),
            "missing Phoenix, Ember, Hawkeye, or consumer SBF; see the commands above this test"
        );
        eprintln!("skipping configuration example: build/provide the SBF artifacts first");
        return;
    }
    let consumer_program = Pubkey::new_from_array(rise_example_program::ID);

    // 2. Override the default SOL market; BTC remains available. A base lot is
    //    0.01 SOL;
    // with six quote decimals and tick size 10, a tick is $0.001 per SOL.
    let sol = MarketConfig::builder()
        .symbol("SOL")
        .base_lot_decimals(2)
        .tick_size_in_quote_lots_per_base_lot(10)
        .fees(MarketFees {
            taker_fee_micro: 500, // 5 bps, applied to the whole market.
            maker_fee_micro: 0,
        })
        .open_interest_cap(10_000)
        .build()
        .unwrap();
    let mut context = SdkLocalnetContext::builder(programs.unwrap())
        .market_with_price(
            sol,
            FixturePrice {
                value: 100_000,
                expo: 3,
            },
        )
        .extra_program(SdkLocalnetProgram::new(consumer_program, consumer_path))
        .build()
        .expect("initialize the custom Phoenix exchange");
    // build() executes setup and funds orderbookTrader, taker0, and taker1.
    // Do not call execute_setup() again on this context.

    // Read current market IDs and addresses from the VM, without assuming the
    // asset IDs or market layout of a particular serialized fixture.
    let metadata = context.metadata().unwrap();
    let keys = &metadata.exchange().keys;
    let market = metadata.get_market("SOL").unwrap();
    let phoenix_program = parse_pubkey(&context.fixture.programs.phoenix_eternal).unwrap();
    let log_authority = parse_pubkey(&context.fixture.addresses.log_authority).unwrap();
    let global_config = parse_pubkey(&keys.global_config).unwrap();
    let perp_asset_map = parse_pubkey(&keys.perp_asset_map).unwrap();
    let orderbook = parse_pubkey(&market.market_pubkey).unwrap();
    let spline = parse_pubkey(&market.spline_pubkey).unwrap();
    let global_trader_index = parse_pubkeys(&keys.global_trader_index);
    let active_trader_buffer = parse_pubkeys(&keys.active_trader_buffer);
    let taker = context.actor("taker0");
    let taker_authority = context.actor_pubkey("taker0");
    let taker_account = context.actor_trader("taker0");

    // 3. Add resting maker levels in one call. The first ask is $100.05,
    // inside the default spline spread, so this trade fills against the book.
    context
        .maker()
        .place_levels_with(
            "SOL",
            phoenix_rise_litesvm_test::liquidity::MakerLiquidity::default()
                .spread_bps(5)
                .levels(1),
        )
        .unwrap();

    // 4. Construct an instruction addressed to the consumer program, which
    // performs the Phoenix CPI. Replace this block with your program's client.
    // Require the full 1 SOL fill so a successful no-op cannot pass this test.
    let params = MarketOrderCpiParams {
        side: Side::Bid,
        price_in_ticks: Some(100_050),
        num_base_lots: 100,
        num_quote_lots: None,
        min_base_lots_to_fill: 100,
        min_quote_lots_to_fill: 0,
        self_trade_behavior: SelfTradeBehavior::CancelProvide,
        match_limit: None,
        client_order_id: 1,
        last_valid_slot: None,
        order_flags: OrderFlags::None,
        cancel_existing: false,
        global_trader_index_count: global_trader_index.len().try_into().unwrap(),
        active_trader_buffer_count: active_trader_buffer.len().try_into().unwrap(),
    };
    let mut accounts = vec![
        AccountMeta::new_readonly(phoenix_program, false),
        AccountMeta::new_readonly(HAWKEYE_PROGRAM_ID, false),
        AccountMeta::new_readonly(log_authority, false),
        AccountMeta::new(global_config, false),
        AccountMeta::new_readonly(taker_authority, true),
        AccountMeta::new(taker_account, false),
        AccountMeta::new(perp_asset_map, false),
        AccountMeta::new(orderbook, false),
        AccountMeta::new(spline, false),
    ];
    accounts.extend(
        global_trader_index
            .iter()
            .chain(&active_trader_buffer)
            .map(|key| AccountMeta::new(*key, false)),
    );
    let mut data = compute_discriminant("global:place_market_order_and_log_return").to_vec();
    data.extend(borsh::to_vec(&params).unwrap());
    let buy = vec![
        ComputeBudgetInstruction::set_compute_unit_limit(1_400_000),
        Instruction {
            program_id: consumer_program,
            accounts,
            data,
        },
    ];

    // 5. Test a configuration-dependent failure through the consumer's CPI.
    context
        .set_market_status("SOL", MarketStatus::PostOnly)
        .unwrap();
    let failure = context
        .try_send(buy.clone(), &taker)
        .expect_err("a market-order CPI must reject a post-only market");
    assert_eq!(failure.error_name(), Some("MarketStateDisallowsAction"));
    assert_eq!(failure.error_code(), Some(0x2101));
    assert_eq!(failure.instruction_index(), Some(1));

    // Change the running exchange through an instruction, then retry the same
    // consumer request. The harness signs with its local configuration
    // authority.
    context
        .set_market_status("SOL", MarketStatus::Active)
        .unwrap();
    let sent = context
        .try_send(buy, &taker)
        .expect("consumer buys one SOL");
    assert!(
        sent.events()
            .instructions
            .iter()
            .any(|ix| !ix.events.is_empty())
    );

    // 6. Assert the resulting position, not just transaction success or logs.
    // Hawkeye includes active trader state that may not yet be in the cold
    // account.
    let position = context.position(&taker, "SOL").unwrap();
    assert_eq!(position.base_lots, 100); // Long 1 SOL.
    assert_eq!(position.entry_price_quote_lots_per_base_lot, 1_000_500); // $100.05 / SOL.
}
