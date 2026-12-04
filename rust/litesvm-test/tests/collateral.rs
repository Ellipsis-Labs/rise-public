use phoenix_rise_litesvm_test::{
    CollateralConfig, CollateralError, SdkLocalnetContext, find_sdk_localnet_program_paths,
    sdk_localnet_vm_required,
};
#[test]
fn collateral_assets_can_be_held_together_and_price_moves_change_margin() {
    let paths = find_sdk_localnet_program_paths();
    assert!(
        paths.is_some() || !sdk_localnet_vm_required(),
        "Phoenix SBF artifacts required"
    );
    let Some(paths) = paths else {
        return;
    };
    let mut exchange = SdkLocalnetContext::builder(paths).build().unwrap();
    let taker = exchange.actor("taker0");
    exchange
        .fund_collateral(&taker, "SOL", 10_000_000_000)
        .unwrap();
    exchange
        .deposit_collateral(&taker, "SOL", 10_000_000_000)
        .unwrap();
    exchange
        .fund_collateral(&taker, "cbBTC", 100_000_000)
        .unwrap();
    exchange
        .deposit_collateral(&taker, "cbBTC", 100_000_000)
        .unwrap();
    let metadata = exchange.metadata().unwrap();
    let params = metadata.spot_collateral_params();
    assert_eq!(
        params
            .iter()
            .find(|p| p.symbol == "SOL")
            .unwrap()
            .curr_global_balance,
        10_000_000_000
    );
    assert_eq!(
        params
            .iter()
            .find(|p| p.symbol == "cbBTC")
            .unwrap()
            .curr_global_balance,
        100_000_000
    );
    assert!(
        exchange
            .add_collateral(CollateralConfig::new("SOL", 9, 150.0))
            .is_err()
    );
    let before = exchange
        .margin(&taker)
        .unwrap()
        .effective_collateral_quote_lots;
    exchange.set_collateral_price("cbBTC", 50_000.0).unwrap();
    let metadata = exchange.metadata().unwrap();
    let pricing = &metadata
        .spot_collateral_params()
        .iter()
        .find(|p| p.symbol == "cbBTC")
        .unwrap()
        .pricing;
    let phoenix_rise_math::SpotCollateralPricing::Oracle(price) = pricing else {
        panic!("expected independent collateral price")
    };
    assert_eq!(price.ticks.as_inner(), 50_000_000);
    let after = exchange
        .margin(&taker)
        .unwrap()
        .effective_collateral_quote_lots;
    assert_eq!(before - after, 40_000_000_000); // 1 BTC loses $50k, valued with a 20% discount.
    exchange.set_collateral_price("SOL", 100.0).unwrap();
    assert_eq!(
        after
            - exchange
                .margin(&taker)
                .unwrap()
                .effective_collateral_quote_lots,
        400_000_000
    );
    exchange
        .withdraw_collateral(&taker, "cbBTC", 50_000_000)
        .unwrap();
    exchange
        .withdraw_collateral(&taker, "SOL", 5_000_000_000)
        .unwrap();
    // An unrepresentable initial spot mantissa must be rejected before the
    // symbol or mint is registered, so a corrected retry can use the name.
    assert!(
        exchange
            .add_collateral(CollateralConfig::new("TEST", 6, 5_000_000.0))
            .is_err()
    );
    exchange
        .add_collateral(CollateralConfig::new("TEST", 6, 2.0))
        .unwrap();
    assert!(exchange.set_collateral_price("TEST", 5_000_000.0).is_err());
    exchange.set_collateral_price("TEST", 3.0).unwrap();
    assert_eq!(
        exchange
            .collateral_asset("TEST")
            .unwrap()
            .metadata
            .oracle_price()
            .unwrap()
            .ticks()
            .as_inner(),
        3000
    );
    exchange
        .fund_collateral(&taker, "TEST", 10_000_000)
        .unwrap();
    exchange
        .deposit_collateral(&taker, "TEST", 10_000_000)
        .unwrap();
    let before = exchange.margin(&taker).unwrap().collateral_quote_lots;
    exchange
        .fund_collateral(&taker, "USDC", 100_000_000)
        .unwrap();
    exchange
        .deposit_collateral(&taker, "USDC", 100_000_000)
        .unwrap();
    assert_eq!(
        exchange.margin(&taker).unwrap().collateral_quote_lots - before,
        100_000_000
    );
    let withdrawn = exchange
        .withdraw_collateral(&taker, "USDC", 100_000_000)
        .unwrap();
    assert!(!withdrawn.events().instructions.is_empty());

    // Collateral helper failures expose decoded LocalnetTransactionError
    // fields.
    let err = exchange
        .withdraw_collateral(&taker, "SOL", 999_000_000_000)
        .unwrap_err();
    let CollateralError::Transaction(tx_err) = err else {
        panic!("expected decoded transaction error, got {err:?}");
    };
    assert!(tx_err.error_name().is_some());
}
