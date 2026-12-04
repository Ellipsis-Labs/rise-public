use phoenix_rise_accounts::orderbook::Orderbook;
use phoenix_rise_events::MarketEvent;
use phoenix_rise_ix::admin::{MarketConfig, MarketFees, TraderFeeOverrides};
use phoenix_rise_ix::types::Side;
use phoenix_rise_litesvm_test::{
    MakerLiquidity, OrderOptions, OrderSize, SdkLocalnetBuilder, SdkLocalnetContext,
    find_sdk_localnet_program_paths, parse_pubkey, sdk_localnet_vm_required,
};
use solana_instruction::error::InstructionError;

fn exchange() -> Option<SdkLocalnetContext> {
    let paths = find_sdk_localnet_program_paths();
    assert!(
        paths.is_some() || !sdk_localnet_vm_required(),
        "protocol SBF artifacts required"
    );
    paths.map(|paths| {
        SdkLocalnetBuilder::new(paths)
            .market(
                MarketConfig::builder()
                    .symbol("SOL")
                    .base_lot_decimals(2)
                    .build()
                    .unwrap(),
            )
            .maker_liquidity(
                "SOL",
                MakerLiquidity::default()
                    .spread_bps(5)
                    .levels(1)
                    .base_size(10.0),
            )
            .build()
            .unwrap()
    })
}

#[test]
fn owner_and_delegated_orders_charge_builder_fee_and_reset_revokes_access() {
    let Some(mut exchange) = exchange() else {
        return;
    };
    let taker = exchange.actor("taker0");
    let builder = exchange
        .try_setup_flight_builder("orderbookTrader", 100, 10)
        .unwrap();
    exchange.maker().place_levels("SOL").unwrap();
    let order = exchange
        .market_order(&taker, "SOL", Side::Bid, 1.0, 110.0)
        .unwrap();
    exchange.try_send(vec![order], &taker).unwrap();
    assert_eq!(exchange.position(&taker, "SOL").unwrap().base_lots, 100);
    let delegate = exchange.add_signer("integration-delegate", 1_000_000_000);
    exchange
        .delegate_position_authority(&taker, delegate)
        .unwrap();
    let order = exchange
        .market_order_as(delegate, &taker, "SOL", Side::Bid, 1.0, 110.0)
        .unwrap();
    let wrapped = exchange.with_builder_fee(&builder, order).unwrap();
    let before = exchange.margin(&builder).unwrap().collateral_quote_lots;
    let sent = exchange.try_send(vec![wrapped], &taker).unwrap();
    assert!(
        sent.events()
            .instructions
            .iter()
            .flat_map(|ix| &ix.events)
            .any(|event| matches!(
                event,
                MarketEvent::OrderFilled(_) | MarketEvent::SplineFilled(_)
            ))
    );
    assert_eq!(exchange.position(&taker, "SOL").unwrap().base_lots, 200);
    // One SOL at $100.05, charged 10 bps in builder fees.
    assert_eq!(
        exchange.margin(&builder).unwrap().collateral_quote_lots - before,
        100_050
    );
    exchange.reset_position_authority(&taker).unwrap();
    let order = exchange
        .market_order_as(delegate, &taker, "SOL", Side::Bid, 1.0, 110.0)
        .unwrap();
    let error = exchange.try_send(vec![order], &taker).unwrap_err();
    assert_eq!(
        error.parsed.as_ref().unwrap().error,
        InstructionError::IncorrectAuthority
    );
    exchange
        .set_market_fees(
            "SOL",
            MarketFees {
                taker_fee_micro: 200,
                maker_fee_micro: 100,
            },
        )
        .unwrap();
    exchange
        .set_trader_fees(
            &taker,
            TraderFeeOverrides {
                maker_fee_override_multiplier: 0,
                taker_fee_override_multiplier: 5,
            },
        )
        .unwrap();
    exchange
        .set_trader_fees(
            &builder,
            TraderFeeOverrides {
                maker_fee_override_multiplier: -10,
                taker_fee_override_multiplier: 0,
            },
        )
        .unwrap();
    exchange.maker().place_levels("SOL").unwrap();
    let before_taker = exchange.margin(&taker).unwrap().collateral_quote_lots;
    let before_builder = exchange.margin(&builder).unwrap().collateral_quote_lots;
    let order = exchange
        .market_order(&taker, "SOL", Side::Bid, 1.0, 110.0)
        .unwrap();
    let wrapped = exchange.with_builder_fee(&builder, order).unwrap();
    let sent = exchange.try_send(vec![wrapped], &taker).unwrap();
    // 200 micro × 1.5 = 300 micro: $100.05 × 0.0003 = $0.030015.
    let events = sent.events();
    let trade = events
        .instructions
        .iter()
        .flat_map(|ix| &ix.events)
        .find_map(|event| {
            if let MarketEvent::TradeSummary(summary) = event {
                Some((
                    summary.quote_lots_filled.as_inner(),
                    summary.fee_in_quote_lots.as_inner(),
                ))
            } else {
                None
            }
        });
    assert_eq!(trade, Some((100_050_000, 30_015)));
    assert!(events.instructions.iter().flat_map(|ix| &ix.events).any(|event| {
        matches!(event, MarketEvent::OrderFilled(fill) if fill.maker_fee_rate.as_inner() == 0)
    }));
    // Flight charges 10 bps on the CPI quote debit, including the protocol fee:
    // floor((100_050_000 + 30_015) / 1_000) = 100_080 quote lots.
    assert_eq!(
        exchange.margin(&builder).unwrap().collateral_quote_lots - before_builder,
        100_080
    );
    assert_eq!(
        before_taker - exchange.margin(&taker).unwrap().collateral_quote_lots,
        130_095
    );
    let child = exchange.open_funded_child(&taker, 1, 500.0).unwrap();
    assert_eq!(
        exchange.margin(&child).unwrap().collateral_quote_lots,
        500_000_000
    );
    assert!(
        exchange
            .margin(&child)
            .unwrap()
            .withdrawable_collateral_quote_lots
            > 0
    );

    // PostOnly rests non-crossing quotes, rejects crossing quotes, cancel_all
    // removes them, and ReduceOnly + BaseLots closes an exact position without
    // flipping side.
    let crossing_post_only = exchange
        .post_only_order(&taker, "SOL", Side::Bid, 1.0, 105.0)
        .unwrap();
    let crossing_err = exchange
        .try_send(vec![crossing_post_only], &taker)
        .unwrap_err();
    assert_eq!(crossing_err.error_name(), Some("OrderPostOnlyCross"));

    let resting = exchange
        .post_only_order(&taker, "SOL", Side::Bid, 1.0, 95.0)
        .unwrap();
    exchange.try_send(vec![resting], &taker).unwrap();
    let cancel = exchange.cancel_all(&taker, "SOL").unwrap();
    exchange.try_send(vec![cancel], &taker).unwrap();
    let market = exchange.market("SOL");
    let book_data = exchange.account_data(&parse_pubkey(&market.orderbook).unwrap());
    let book = Orderbook::try_from_account_bytes(&book_data).unwrap();
    assert!(
        book.bid_orders()
            .all(|entry| entry.price_in_ticks().as_inner() != 95_000),
        "cancel_all must remove taker's resting post-only bid"
    );

    let open_lots = exchange.position(&taker, "SOL").unwrap().base_lots;
    assert!(open_lots > 0);
    let close = exchange
        .market_order_with(
            &taker,
            "SOL",
            Side::Ask,
            OrderSize::BaseLots(open_lots.unsigned_abs()),
            90.0,
            OrderOptions::default().reduce_only(true),
        )
        .unwrap();
    exchange.try_send(vec![close], &taker).unwrap();
    assert_eq!(exchange.position(&taker, "SOL").unwrap().base_lots, 0);

    // A reduce-only IOC order on a flat position must fail to fill rather than
    // opening a reverse position.
    let reduce_when_flat = exchange
        .market_order_with(
            &taker,
            "SOL",
            Side::Ask,
            OrderSize::BaseLots(10),
            90.0,
            OrderOptions::default().reduce_only(true),
        )
        .unwrap();
    let flat_err = exchange
        .try_send(vec![reduce_when_flat], &taker)
        .unwrap_err();
    assert_eq!(
        flat_err.error_name(),
        Some("OrderReduceOnlyIncreaseExposure")
    );
}

#[test]
fn stop_loss_closes_position_at_exact_trigger_and_emits_event() {
    let Some(mut exchange) = exchange() else {
        return;
    };
    let taker = exchange.actor("taker0");
    let order = exchange
        .market_order(&taker, "SOL", Side::Bid, 1.0, 110.0)
        .unwrap();
    exchange.try_send(vec![order], &taker).unwrap();
    exchange.create_conditional_orders_account(&taker).unwrap();
    exchange.place_stop_loss(&taker, "SOL", 90.0).unwrap();
    exchange.set_mark_price("SOL", 90.0).unwrap();
    let sent = exchange.execute_conditional_orders(&taker, "SOL").unwrap();
    assert_eq!(exchange.position(&taker, "SOL").unwrap().base_lots, 0);
    assert!(
        sent.events()
            .instructions
            .iter()
            .flat_map(|ix| &ix.events)
            .any(|event| matches!(event, MarketEvent::TriggerOrderExecuted(_)))
    );
}
