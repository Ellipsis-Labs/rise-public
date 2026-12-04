//! Build SDK margin inputs from account bytes, independently of Hawkeye's
//! result, and compare them with the real on-chain risk implementation.
use phoenix_rise_ix::admin::{LeverageTier, RiskFactors};
use phoenix_rise_ix::types::Side;
use phoenix_rise_litesvm_test::{
    FixtureActor, FixtureOraclePriceUpdate, FixturePrice, LocalnetConfigError, SdkLocalnetContext,
    find_sdk_localnet_program_paths, sdk_localnet_vm_required,
};
use phoenix_rise_math::{QuoteLots, TraderPortfolioMargin};

fn exchange() -> Option<SdkLocalnetContext> {
    let paths = find_sdk_localnet_program_paths();
    assert!(
        paths.is_some() || !sdk_localnet_vm_required(),
        "Phoenix SBF artifacts required"
    );
    paths.map(|paths| SdkLocalnetContext::builder(paths).build().unwrap())
}

fn assert_margin_parity(
    exchange: &mut SdkLocalnetContext,
    actor: &FixtureActor,
) -> TraderPortfolioMargin {
    let metadata = exchange.metadata().unwrap();
    assert_eq!(
        metadata.initialized_market_count(),
        metadata.exchange().markets.len()
    );
    let portfolio = exchange.portfolio(actor, &metadata).unwrap();
    let actual = portfolio.compute_margin(&metadata).unwrap();
    let expected = exchange.margin(actor).unwrap();
    assert_eq!(
        actual.quote_lot_collateral.as_inner(),
        expected.collateral_quote_lots
    );
    assert_eq!(
        actual.effective_collateral().as_inner(),
        expected.effective_collateral_quote_lots
    );
    assert_eq!(
        actual.effective_collateral().as_inner() - actual.initial_margin().as_inner() as i64,
        expected.free_collateral_quote_lots
    );
    assert_eq!(
        actual.calculate_withdrawable_collateral().unwrap(),
        expected.withdrawable_collateral_quote_lots
    );
    assert_eq!(
        actual.margin.initial_margin.as_inner(),
        expected.initial_margin_quote_lots
    );
    assert_eq!(
        actual.margin.maintenance_margin.as_inner(),
        expected.maintenance_margin_quote_lots
    );
    assert_eq!(
        actual.margin.cancel_margin.as_inner(),
        expected.cancel_margin_quote_lots
    );
    assert_eq!(
        actual.margin.backstop_requirement.as_inner(),
        expected.backstop_margin_quote_lots
    );
    assert_eq!(
        actual.margin.high_risk_margin.as_inner(),
        expected.high_risk_margin_quote_lots
    );
    assert_eq!(
        actual.margin.unrealized_pnl.as_inner(),
        expected.unrealized_pnl_quote_lots
    );
    assert_eq!(
        actual.margin.discounted_unrealized_pnl.as_inner(),
        expected.discounted_unrealized_pnl_quote_lots
    );
    assert_eq!(
        actual.margin.unsettled_funding.as_inner(),
        expected.unsettled_funding_quote_lots
    );
    assert_eq!(actual.risk_tier().unwrap() as u8, expected.risk_tier);
    for (symbol, position) in &actual.positions {
        let view = exchange.position(actor, symbol).unwrap();
        assert_eq!(
            metadata
                .get_perp_asset_metadata(symbol)
                .unwrap()
                .mark_price
                .as_inner(),
            view.mark_price_ticks
        );
        assert_eq!(
            position.margin.unrealized_pnl.as_inner(),
            view.unrealized_pnl_quote_lots
        );
        assert_eq!(
            position.margin.unsettled_funding.as_inner(),
            view.unsettled_funding_quote_lots
        );
    }
    actual
}

#[test]
fn sdk_margin_matches_hawkeye_after_fills_orders_risk_and_collateral_changes() {
    let Some(mut exchange) = exchange() else {
        return;
    };
    let actor = exchange.actor("taker0");
    assert_margin_parity(&mut exchange, &actor);
    for (symbol, side, size, price) in [
        ("SOL", Side::Bid, 2.0, 151.0),
        ("BTC", Side::Ask, 0.01, 99_000.0),
    ] {
        let order = exchange
            .market_order(&actor, symbol, side, size, price)
            .unwrap();
        exchange.try_send(vec![order], &actor).unwrap();
    }
    let filled = assert_margin_parity(&mut exchange, &actor);
    assert_eq!(
        filled.positions["SOL"]
            .position
            .unwrap()
            .base_lot_position
            .as_inner(),
        200
    );
    assert_eq!(
        filled.positions["BTC"]
            .position
            .unwrap()
            .base_lot_position
            .as_inner(),
        -100
    );
    exchange.set_mark_price("SOL", 170.0).unwrap();
    exchange.set_mark_price("BTC", 105_000.0).unwrap();
    assert_margin_parity(&mut exchange, &actor);
    let order = exchange
        .limit_order(&actor, "SOL", Side::Bid, 3.0, 160.0)
        .unwrap();
    exchange.try_send(vec![order], &actor).unwrap();
    assert!(
        assert_margin_parity(&mut exchange, &actor)
            .margin
            .limit_order_margin
            > QuoteLots::ZERO
    );
    exchange
        .set_leverage_tiers(
            "SOL",
            [
                LeverageTier {
                    upper_bound_size: 250,
                    max_leverage: 10,
                    limit_order_risk_factor: 7000,
                },
                LeverageTier {
                    upper_bound_size: 1000,
                    max_leverage: 5,
                    limit_order_risk_factor: 8000,
                },
                LeverageTier {
                    upper_bound_size: 10_000,
                    max_leverage: 3,
                    limit_order_risk_factor: 9000,
                },
                LeverageTier {
                    upper_bound_size: 1_000_000,
                    max_leverage: 2,
                    limit_order_risk_factor: 10_000,
                },
            ],
        )
        .unwrap();
    exchange
        .set_risk_factors(
            "SOL",
            RiskFactors {
                maintenance_bps: 6000,
                backstop_bps: 4000,
                high_risk_bps: 1500,
            },
        )
        .unwrap();
    assert_margin_parity(&mut exchange, &actor);
    for (symbol, amount) in [("SOL", 10_000_000_000), ("cbBTC", 100_000_000)] {
        exchange.fund_collateral(&actor, symbol, amount).unwrap();
        exchange.deposit_collateral(&actor, symbol, amount).unwrap();
    }
    let before = assert_margin_parity(&mut exchange, &actor);
    assert_eq!(
        before.discounted_spot_collateral().as_inner(),
        81_360_000_000
    );
    exchange.set_collateral_price("cbBTC", 50_000.0).unwrap();
    exchange.set_collateral_price("SOL", 100.0).unwrap();
    let after = assert_margin_parity(&mut exchange, &actor);
    assert_eq!(
        after.discounted_spot_collateral().as_inner(),
        40_800_000_000
    );
}

#[test]
fn sdk_margin_preserves_live_funding_and_isolated_positions() {
    let Some(mut exchange) = exchange() else {
        return;
    };
    let parent = exchange.actor("taker0");
    let child = exchange.open_funded_child(&parent, 1, 1000.0).unwrap();
    let order = exchange
        .market_order(&child, "SOL", Side::Bid, 1.0, 151.0)
        .unwrap();
    exchange.try_send(vec![order], &child).unwrap();
    assert_margin_parity(&mut exchange, &child);
    let update = FixtureOraclePriceUpdate::new(
        "SOL",
        Some(FixturePrice::from_usd(153.0)),
        FixturePrice::from_usd(150.0),
    );
    exchange.advance_time(1).unwrap();
    exchange.update_oracle_prices(std::slice::from_ref(&update));
    let interval = exchange
        .metadata()
        .unwrap()
        .get_market("SOL")
        .unwrap()
        .funding_interval_seconds;
    exchange.advance_time(u64::from(interval)).unwrap();
    exchange.update_oracle_prices(&[update]);
    let margin = assert_margin_parity(&mut exchange, &child);
    assert_ne!(
        margin.margin.unsettled_funding.as_inner(),
        0,
        "test must exercise unsettled funding"
    );
    assert_margin_parity(&mut exchange, &parent);
}

#[test]
fn margin_metadata_rejects_stale_collateral_until_prices_are_refreshed() {
    let Some(mut exchange) = exchange() else {
        return;
    };
    exchange.svm.warp_to_slot(1_000_001);
    assert!(matches!(
        exchange.metadata(),
        Err(LocalnetConfigError::StaleCollateralPrice { .. })
    ));
    // Unused collateral must not prevent constructing instructions or asking
    // Phoenix for a USDC-funded trader's own margin. Refresh only the market
    // the trader will use; SOL and cbBTC stay stale throughout these calls.
    let taker = exchange.actor("taker0");
    exchange.set_mark_price("BTC", 100_000.0).unwrap();
    let bid = exchange
        .limit_order(&taker, "BTC", Side::Bid, 0.001, 99_000.0)
        .unwrap();
    exchange.try_send(vec![bid], &taker).unwrap();
    let buy = exchange
        .market_order(&taker, "BTC", Side::Bid, 0.001, 101_000.0)
        .unwrap();
    exchange.try_send(vec![buy], &taker).unwrap();
    assert_eq!(exchange.position(&taker, "BTC").unwrap().base_lots, 10);
    assert!(exchange.margin(&taker).unwrap().initial_margin_quote_lots > 0);
    assert!(matches!(
        exchange.metadata(),
        Err(LocalnetConfigError::StaleCollateralPrice { .. })
    ));
    assert!(exchange.metadata_unchecked().is_ok());
    exchange.set_collateral_price("SOL", 150.0).unwrap();
    assert!(
        matches!(exchange.metadata(), Err(LocalnetConfigError::StaleCollateralPrice { symbol, .. }) if symbol == "cbBTC")
    );
    exchange.set_collateral_price("cbBTC", 100_000.0).unwrap();
    assert!(exchange.metadata().is_ok());

    // Warping again makes every oracle stale; refresh_all_prices restores full
    // margin metadata in one transaction without changing prices.
    exchange.svm.warp_to_slot(2_000_002);
    assert!(matches!(
        exchange.metadata(),
        Err(LocalnetConfigError::StaleCollateralPrice { .. })
    ));
    exchange.refresh_all_prices().unwrap();
    assert_margin_parity(&mut exchange, &taker);
}
