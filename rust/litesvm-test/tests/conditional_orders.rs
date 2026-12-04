use phoenix_rise_events::MarketEvent;
use phoenix_rise_ix::admin::MarketConfig;
use phoenix_rise_ix::types::{Direction, Side};
use phoenix_rise_litesvm_test::{
    SdkLocalnetBuilder, SdkLocalnetContext, TradingError, find_sdk_localnet_program_paths,
    sdk_localnet_vm_required,
};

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
            .build()
            .unwrap()
    })
}

#[test]
fn short_stop_loss_rejects_uncrossed_trigger_on_chain_then_buys_to_close() {
    let Some(mut exchange) = exchange() else {
        return;
    };
    let taker = exchange.actor("taker0");
    let order = exchange
        .market_order(&taker, "SOL", Side::Ask, 1.0, 90.0)
        .unwrap();
    exchange.try_send(vec![order], &taker).unwrap();
    assert_eq!(exchange.position(&taker, "SOL").unwrap().base_lots, -100);
    exchange.create_conditional_orders_account(&taker).unwrap();
    let placed = exchange.place_stop_loss(&taker, "SOL", 110.0).unwrap();
    let index = placed
        .events()
        .instructions
        .iter()
        .flat_map(|ix| &ix.events)
        .find_map(|event| match event {
            MarketEvent::TriggerOrderPlaced(event) => Some(event.conditional_order_index),
            _ => None,
        })
        .expect("stop-loss placement emits its conditional-order index");

    let failure = exchange
        .execute_conditional_order(&taker, "SOL", index, Direction::GreaterThan)
        .unwrap_err();
    let TradingError::Transaction(failure) = failure else {
        panic!("expected an on-chain rejection, got {failure:?}");
    };
    assert_eq!(failure.error_name(), Some("StopLossTriggerNotMet"));
    assert_eq!(failure.instruction_index(), Some(1));

    // Standalone keeper helpers run ping and execute in separate transactions
    // so an execution rejection reports instruction index 0 without rolling
    // back ping cleanup.
    exchange.ping_conditional_orders(&taker, "SOL").unwrap();
    let failure = exchange
        .execute_conditional_order_unchecked(&taker, "SOL", index, Direction::GreaterThan)
        .unwrap_err();
    let TradingError::Transaction(failure) = failure else {
        panic!("expected an on-chain rejection, got {failure:?}");
    };
    assert_eq!(failure.error_name(), Some("StopLossTriggerNotMet"));
    assert_eq!(failure.instruction_index(), Some(0));

    exchange.set_mark_price("SOL", 115.0).unwrap();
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

#[test]
fn short_take_profit_buys_to_close_after_mark_falls_through_trigger() {
    let Some(mut exchange) = exchange() else {
        return;
    };
    let taker = exchange.actor("taker0");
    let order = exchange
        .market_order(&taker, "SOL", Side::Ask, 1.0, 90.0)
        .unwrap();
    exchange.try_send(vec![order], &taker).unwrap();
    assert_eq!(exchange.position(&taker, "SOL").unwrap().base_lots, -100);
    exchange.create_conditional_orders_account(&taker).unwrap();
    exchange.place_take_profit(&taker, "SOL", 90.0).unwrap();
    exchange.set_mark_price("SOL", 85.0).unwrap();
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

#[test]
fn multiple_crossed_full_position_stops_do_not_roll_back_the_close() {
    let Some(mut exchange) = exchange() else {
        return;
    };
    let taker = exchange.actor("taker0");
    let order = exchange
        .market_order(&taker, "SOL", Side::Bid, 1.0, 110.0)
        .unwrap();
    exchange.try_send(vec![order], &taker).unwrap();
    exchange.create_conditional_orders_account(&taker).unwrap();
    exchange.place_stop_loss(&taker, "SOL", 95.0).unwrap();
    exchange.place_stop_loss(&taker, "SOL", 90.0).unwrap();
    exchange.set_mark_price("SOL", 85.0).unwrap();

    let sent = exchange.execute_conditional_orders(&taker, "SOL").unwrap();
    assert_eq!(exchange.position(&taker, "SOL").unwrap().base_lots, 0);
    assert_eq!(
        sent.events()
            .instructions
            .iter()
            .flat_map(|ix| &ix.events)
            .filter(|event| matches!(event, MarketEvent::TriggerOrderExecuted(_)))
            .count(),
        1,
        "the second stop must not execute against the position closed by the first"
    );
}
