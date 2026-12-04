use phoenix_rise_accounts::global_config::GlobalConfig;
use phoenix_rise_accounts::pda::derive_trader_address;
use phoenix_rise_accounts::withdraw_queue::WithdrawQueueHeader;
use phoenix_rise_ix::admin::{
    MarketConfig, MarketFees, MarketStatus, RiskFactors, WithdrawalConfig, WithdrawalRateLimits,
};
use phoenix_rise_ix::constants::get_trader_address;
use phoenix_rise_litesvm_test::{
    LocalnetConfigError, SdkLocalnetBuilder, SdkLocalnetProgramPaths,
    find_sdk_localnet_program_paths, parse_pubkey, sdk_localnet_vm_required,
};
use solana_pubkey::Pubkey;

fn programs() -> Option<SdkLocalnetProgramPaths> {
    let paths = find_sdk_localnet_program_paths();
    assert!(
        paths.is_some() || !sdk_localnet_vm_required(),
        "Phoenix/Ember SBF programs are required"
    );
    if paths.is_none() {
        eprintln!("skipping configuration tests: Phoenix/Ember SBF artifacts are unavailable");
    }
    paths
}

#[test]
fn custom_configuration_is_applied_to_accounts_and_live_metadata() {
    let Some(programs) = programs() else {
        return;
    };
    let market = MarketConfig::builder()
        .symbol("CUSTOM")
        .base_lot_decimals(3)
        .tick_size_in_quote_lots_per_base_lot(25)
        .isolated_only(true)
        .fees(MarketFees {
            taker_fee_micro: 400,
            maker_fee_micro: -100,
        })
        .open_interest_cap(300_000)
        .build()
        .unwrap();
    let mut context = SdkLocalnetBuilder::new(programs)
        .market(market)
        .build()
        .unwrap();
    let metadata = context.metadata().unwrap();
    assert_eq!(metadata.exchange().markets.len(), 3);
    let market = metadata.get_market("CUSTOM").unwrap();
    assert_eq!((market.base_lots_decimals, market.tick_size), (3, 25));
    assert!(market.isolated_only);
    assert_eq!(market.taker_fee, 0.0004);
    assert_eq!(market.maker_fee, -0.0001);
    assert_eq!(market.leverage_tiers[0].max_leverage, 20.0);
    assert_eq!(market.risk_factors.maintenance_bps, Some(6700));

    context
        .set_market_fees(
            "CUSTOM",
            MarketFees {
                taker_fee_micro: 750,
                maker_fee_micro: 0,
            },
        )
        .unwrap();
    context
        .set_market_status("CUSTOM", MarketStatus::Paused)
        .unwrap();
    context.set_open_interest_cap("CUSTOM", 123_456).unwrap();
    context
        .set_risk_factors(
            "CUSTOM",
            RiskFactors {
                maintenance_bps: 6000,
                backstop_bps: 4500,
                high_risk_bps: 1000,
            },
        )
        .unwrap();
    context
        .set_withdrawal_parameters(WithdrawalConfig {
            deposit_cooldown_period_in_slots: Some(23),
            withdrawal_fee: Some(17),
            enqueueing_fee: Some(11),
        })
        .unwrap();
    context
        .set_withdrawal_rate_limits(WithdrawalRateLimits {
            max_budget: Some(90_000_000),
            replenish_amount_per_slot: Some(8_000_000),
        })
        .unwrap();

    let metadata = context.metadata().unwrap();
    let market = metadata.get_market("CUSTOM").unwrap();
    assert_eq!(market.taker_fee, 0.00075);
    assert_eq!(market.maker_fee, 0.0);
    assert_eq!(
        market.market_status,
        phoenix_rise_api::types::prelude::MarketStatus::Paused
    );
    assert_eq!(u64::from(market.open_interest_cap_base_lots), 123_456);
    assert_eq!(market.risk_factors.maintenance_bps, Some(6000));
    let global_data =
        context.account_data(&parse_pubkey(&context.fixture.addresses.global_config).unwrap());
    let global = GlobalConfig::try_from_account_bytes(&global_data).unwrap();
    assert_eq!(global.deposit_cooldown_period_in_slots(), 23);
    let queue_data =
        context.account_data(&parse_pubkey(&context.fixture.addresses.withdraw_queue).unwrap());
    let queue = WithdrawQueueHeader::try_from_account_bytes(&queue_data).unwrap();
    assert_eq!(queue.withdrawal_fee().as_inner(), 17);
    assert_eq!(queue.enqueueing_fee().as_inner(), 11);
    assert_eq!(
        queue.withdraw_throttle().max_budget().as_inner(),
        90_000_000
    );
    assert_eq!(
        queue
            .withdraw_throttle()
            .replenish_amount_per_slot()
            .as_inner(),
        8_000_000
    );

    let activated = context
        .set_market_status("CUSTOM", MarketStatus::Active)
        .unwrap();
    assert!(!activated.events().instructions.is_empty());
    context.move_market_price_usd("CUSTOM", 125.0);

    // Dynamic actors start with exact requested USDC collateral and
    // capabilities.
    let depositor = context.add_actor("vaultDepositor", 10_000_000).unwrap();
    assert_eq!(
        context.margin(&depositor).unwrap().collateral_quote_lots,
        10_000_000
    );
    assert!(matches!(
        context.add_actor("vaultDepositor", 0),
        Err(LocalnetConfigError::DuplicateActor(_))
    ));

    // PDA traders register and fund without the PDA signing, while preserving
    // any active deposit cooldown configured on the exchange.
    let (vault_pda, _) = Pubkey::find_program_address(
        &[b"vault"],
        &parse_pubkey(&context.fixture.programs.phoenix_eternal).unwrap(),
    );
    let pda_actor = context.add_pda_trader(vault_pda, 25_000_000).unwrap();
    let expected_trader = get_trader_address(&vault_pda, 0, 0);
    assert_eq!(
        expected_trader,
        derive_trader_address(
            &parse_pubkey(&context.fixture.programs.phoenix_eternal).unwrap(),
            &vault_pda,
            0,
            0
        )
    );
    assert_eq!(pda_actor.trader_account, expected_trader.to_string());
    assert_eq!(
        context.margin(&pda_actor).unwrap().collateral_quote_lots,
        25_000_000
    );
    let global_data =
        context.account_data(&parse_pubkey(&context.fixture.addresses.global_config).unwrap());
    let global = GlobalConfig::try_from_account_bytes(&global_data).unwrap();
    assert_eq!(global.deposit_cooldown_period_in_slots(), 23);
    // A PDA actor is never registered as an EOA signer.
    assert!(context.try_send(vec![], &pda_actor).is_err());
}
