use phoenix_rise_accounts::orderbook::Orderbook;
use phoenix_rise_ix::types::Side;
use phoenix_rise_litesvm_test::{
    MakerLiquidity, SdkLocalnetContext, SplineLiquidity, default_sdk_localnet_fixture,
    find_sdk_localnet_program_paths, parse_pubkey, sdk_localnet_vm_required,
};
fn exchange() -> Option<SdkLocalnetContext> {
    let paths = find_sdk_localnet_program_paths();
    assert!(
        paths.is_some() || !sdk_localnet_vm_required(),
        "Phoenix SBF artifacts required"
    );
    paths.map(|p| {
        SdkLocalnetContext::builder(p)
            .maker_liquidity("SOL", MakerLiquidity::default().spread_bps(5).levels(1))
            .build()
            .unwrap()
    })
}

fn assert_repricing_preserves_user_bid(exchange: &mut SdkLocalnetContext) {
    let taker = exchange.actor("taker0");
    exchange.set_mark_price("SOL", 140.0).unwrap();
    assert_eq!(
        exchange
            .metadata()
            .unwrap()
            .get_market("SOL")
            .unwrap()
            .market_status,
        phoenix_rise_api::types::prelude::MarketStatus::Active
    );
    assert_eq!(exchange.position(&taker, "SOL").unwrap().base_lots, 0);
    let market = exchange.market("SOL");
    let bytes = exchange.account_data(&parse_pubkey(&market.orderbook).unwrap());
    let book = Orderbook::try_from_account_bytes(&bytes).unwrap();
    let remaining = book
        .bid_orders()
        .filter(|entry| entry.price_in_ticks().as_inner() == 149_000)
        .map(|entry| entry.num_base_lots_remaining().as_inner())
        .sum::<u64>();
    assert_eq!(
        remaining, 100,
        "maker repricing must leave the user's 1 SOL bid resting"
    );
    assert_eq!(
        book.best_ask().unwrap().price_in_ticks().as_inner(),
        149_001
    );
}

#[test]
fn managed_maker_repricing_slides_behind_user_orders_without_taking() {
    let Some(mut exchange) = exchange() else {
        return;
    };
    exchange.maker().place_levels("SOL").unwrap();
    let taker = exchange.actor("taker0");
    let order = exchange
        .limit_order(&taker, "SOL", Side::Bid, 1.0, 149.0)
        .unwrap();
    exchange.try_send(vec![order], &taker).unwrap();
    assert_repricing_preserves_user_bid(&mut exchange);
}

#[test]
fn canonical_price_helper_keeps_maker_levels_and_combined_repricing_never_takes() {
    let paths = find_sdk_localnet_program_paths();
    assert!(
        paths.is_some() || !sdk_localnet_vm_required(),
        "Phoenix SBF artifacts required"
    );
    let Some(paths) = paths else {
        return;
    };
    let mut exchange = SdkLocalnetContext::new(default_sdk_localnet_fixture().unwrap(), paths);
    exchange.execute_setup();
    let taker = exchange.actor("taker0");
    let order = exchange
        .limit_order(&taker, "SOL", Side::Bid, 1.0, 149.0)
        .unwrap();
    exchange.try_send(vec![order], &taker).unwrap();
    exchange.move_market_price_usd("SOL", 140.0);
    let market = exchange.market("SOL");
    let bytes = exchange.account_data(&parse_pubkey(&market.orderbook).unwrap());
    let book = Orderbook::try_from_account_bytes(&bytes).unwrap();
    assert_eq!(
        book.best_bid().unwrap().price_in_ticks().as_inner(),
        149_500
    );
    assert_eq!(
        book.best_ask().unwrap().price_in_ticks().as_inner(),
        150_500
    );
    assert_repricing_preserves_user_bid(&mut exchange);
}
#[test]
fn generated_splines_fill_orders_and_price_moves_recenter_resting_liquidity() {
    let Some(mut exchange) = exchange() else {
        return;
    };
    let taker = exchange.actor("taker0");
    assert_eq!(
        exchange.margin(&taker).unwrap().collateral_quote_lots,
        1_000_000_000_000
    );
    let sol = exchange
        .market_order(&taker, "SOL", Side::Bid, 1.0, 151.0)
        .unwrap();
    exchange.try_send(vec![sol], &taker).unwrap();
    assert_eq!(exchange.position(&taker, "SOL").unwrap().base_lots, 100);
    let btc = exchange
        .market_order(&taker, "BTC", Side::Bid, 0.001, 101_000.0)
        .unwrap();
    exchange.try_send(vec![btc], &taker).unwrap();
    assert_eq!(exchange.position(&taker, "BTC").unwrap().base_lots, 10);
    exchange.maker().place_levels("SOL").unwrap();
    exchange.set_mark_price("SOL", 120.0).unwrap();
    let market = exchange.market("SOL");
    let data = exchange.account_data(&parse_pubkey(&market.orderbook).unwrap());
    let book = Orderbook::try_from_account_bytes(&data).unwrap();
    assert_eq!(book.num_bids(), 1);
    assert_eq!(book.num_asks(), 1);
    assert_eq!(
        book.best_bid().unwrap().price_in_ticks().as_inner(),
        119_940
    );
    assert_eq!(
        book.best_ask().unwrap().price_in_ticks().as_inner(),
        120_060
    );
    assert!(
        exchange
            .position(&taker, "SOL")
            .unwrap()
            .unrealized_pnl_quote_lots
            < 0
    );
    let canceled = exchange.maker().cancel_levels("SOL").unwrap();
    assert!(!canceled.events().instructions.is_empty());
    let data = exchange.account_data(&parse_pubkey(&market.orderbook).unwrap());
    let book = Orderbook::try_from_account_bytes(&data).unwrap();
    assert_eq!((book.num_bids(), book.num_asks()), (0, 0));
    assert!(exchange.set_mark_price("SOL", f64::NAN).is_err());
    assert!(exchange.set_mark_price("MISSING", 1.0).is_err());

    // Removing spline liquidity empties the market even across mark moves,
    // until set_spline_liquidity restores quoting.
    exchange.remove_spline_liquidity("SOL").unwrap();
    let moved = exchange.set_mark_price("SOL", 115.0).unwrap();
    assert!(!moved.events().instructions.is_empty());
    let empty_buy = exchange
        .market_order(&taker, "SOL", Side::Bid, 1.0, 130.0)
        .unwrap();
    let err = exchange.try_send(vec![empty_buy], &taker).unwrap_err();
    assert_eq!(err.error_name(), Some("OrderIocMinimumNotMet"));

    exchange
        .set_spline_liquidity(
            "SOL",
            SplineLiquidity::default()
                .spread_bps(25)
                .depth_bps(100)
                .base_lots_per_tick(50),
        )
        .unwrap();
    let buy = exchange
        .market_order(&taker, "SOL", Side::Bid, 1.0, 120.0)
        .unwrap();
    exchange.try_send(vec![buy], &taker).unwrap();
    assert_eq!(exchange.position(&taker, "SOL").unwrap().base_lots, 200);
}
