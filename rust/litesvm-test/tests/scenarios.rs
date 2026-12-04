use phoenix_rise_accounts::orderbook::Orderbook;
use phoenix_rise_api::types::prelude::MarketStatus;
use phoenix_rise_ix::admin::{CommodityMarketState, MarketConfig};
use phoenix_rise_ix::types::Side;
use phoenix_rise_litesvm_test::{
    FixturePrice, SdkLocalnetBuilder, SplineLiquidity, find_sdk_localnet_program_paths,
    parse_pubkey, sdk_localnet_vm_required,
};
use solana_clock::Clock;

#[test]
fn after_hours_enforces_index_band_and_reopen_then_active_restores_trading() {
    let paths = find_sdk_localnet_program_paths();
    assert!(
        paths.is_some() || !sdk_localnet_vm_required(),
        "protocol SBF artifacts required"
    );
    let Some(paths) = paths else {
        return;
    };
    let mut exchange = SdkLocalnetBuilder::new(paths)
        .market_with_price(
            MarketConfig::oil()
                .base_lot_decimals(2)
                .after_hours_radius_bps(500)
                .build()
                .unwrap(),
            FixturePrice::from_usd(80.0),
        )
        // Keep spline quotes beyond the band to test rejection before any partial fill.
        .spline_liquidity("OIL", SplineLiquidity::default().spread_bps(600))
        .build()
        .unwrap();
    let taker = exchange.actor("taker0");
    let clock: Clock = exchange.svm.get_sysvar();
    let expiry = u64::try_from(clock.unix_timestamp).unwrap() + 60;
    exchange.set_after_hours("OIL", 80.0, expiry).unwrap();
    assert_eq!(
        exchange.metadata().unwrap().execution_band("OIL"),
        Some((76.0, 84.0))
    );
    let outside_ask = exchange
        .limit_order(&taker, "OIL", Side::Ask, 1.0, 75.99)
        .unwrap();
    let failure = exchange.try_send(vec![outside_ask], &taker).unwrap_err();
    assert_eq!(failure.error_name(), Some("OrderOutsideExecutionPriceBand"));
    let inside = exchange
        .limit_order(&taker, "OIL", Side::Bid, 1.0, 83.99)
        .unwrap();
    exchange.try_send(vec![inside], &taker).unwrap();
    // Narrowing the radius places the resting $83.99 bid outside the new
    // $79.20..$80.80 band so any keeper can force-cancel it.
    exchange.set_after_hours_radius_bps("OIL", 100).unwrap();
    let keeper = exchange.actor("taker1");
    let forced = exchange
        .force_cancel_after_hours(&taker, "OIL", &keeper)
        .unwrap();
    assert!(!forced.events().instructions.is_empty());
    let oil_book_key = parse_pubkey(&exchange.market("OIL").orderbook).unwrap();
    let oil_book_bytes = exchange.account_data(&oil_book_key);
    let oil_book = Orderbook::try_from_account_bytes(&oil_book_bytes).unwrap();
    assert_eq!(oil_book.num_bids(), 0);
    exchange.set_after_hours_radius_bps("OIL", 500).unwrap();
    let outside = exchange
        .limit_order(&taker, "OIL", Side::Bid, 1.0, 84.01)
        .unwrap();
    let failure = exchange.try_send(vec![outside], &taker).unwrap_err();
    assert_eq!(failure.error_name(), Some("OrderOutsideExecutionPriceBand"));
    exchange.set_after_hours_radius_bps("OIL", 1000).unwrap();
    assert_eq!(
        exchange.metadata().unwrap().execution_band("OIL"),
        Some((72.0, 88.0))
    );
    // The spline ask starts at $84.80: widening the upper bound from $84
    // to $88 makes this execution possible.
    let buy = exchange
        .market_order(&taker, "OIL", Side::Bid, 1.0, 85.0)
        .unwrap();
    exchange.try_send(vec![buy], &taker).unwrap();
    assert_eq!(exchange.position(&taker, "OIL").unwrap().base_lots, 100);
    exchange.advance_time(61).unwrap();
    assert!(exchange.svm.get_sysvar::<Clock>().unix_timestamp > expiry as i64);
    exchange.set_reopen("OIL").unwrap();
    let metadata = exchange.metadata().unwrap();
    assert_eq!(
        metadata.commodity("OIL").unwrap().state,
        CommodityMarketState::Reopen
    );
    assert_eq!(
        metadata.get_market("OIL").unwrap().market_status,
        MarketStatus::PostOnly
    );
    exchange.set_open("OIL").unwrap();
    let metadata = exchange.metadata().unwrap();
    assert_eq!(metadata.execution_band("OIL"), None);
    assert_eq!(
        metadata.get_market("OIL").unwrap().market_status,
        MarketStatus::Active
    );
    let outside = exchange
        .limit_order(&taker, "OIL", Side::Bid, 1.0, 84.01)
        .unwrap();
    exchange.try_send(vec![outside], &taker).unwrap();

    // The u64 baseline-plus-radius arithmetic must still obey Phoenix's
    // u32 tick bound. Each OIL tick is $0.001 at this market's precision.
    exchange
        .set_after_hours("OIL", 4_200_000.0, expiry + 120)
        .unwrap();
    let metadata = exchange.metadata().unwrap();
    assert_eq!(
        metadata.commodity("OIL").unwrap().execution_band_ticks,
        Some((3_780_000_000, u64::from(u32::MAX)))
    );
    assert_eq!(
        metadata.execution_band("OIL"),
        Some((3_780_000.0, 4_294_967.295))
    );
    assert_eq!(
        metadata.get_index_price("OIL").unwrap().as_inner(),
        3_780_000_000
    );
}
