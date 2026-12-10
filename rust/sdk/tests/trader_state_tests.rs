//! Tests for the Trader state container.

use phoenix_rise::api::{Trader, TraderKey};
use phoenix_rise::math::SignedQuoteLots;
use phoenix_rise::types::prelude::{
    CapabilityAccess, CooldownStatus, Side, TraderCapabilitiesView, TraderStateCapabilities,
    TraderStateDelta, TraderStateLimitOrderEvent, TraderStateMarketLimitOrderEvent,
    TraderStatePayload, TraderStatePositionDelta, TraderStatePositionRow,
    TraderStatePositionSnapshot, TraderStateRowChangeKind, TraderStateServerMessage,
    TraderStateSnapshot, TraderStateStopLossTrigger, TraderStateSubaccountDelta,
    TraderStateSubaccountSnapshot, TraderStateTakeProfitTrigger, TraderStateTrigger,
};
use rust_decimal::Decimal;
use solana_pubkey::Pubkey;

fn make_capabilities() -> TraderStateCapabilities {
    TraderStateCapabilities {
        flags: 63,
        state: "active".to_string(),
        capabilities: TraderCapabilitiesView {
            place_limit_order: CapabilityAccess {
                immediate: true,
                via_cold_activation: true,
            },
            place_market_order: CapabilityAccess {
                immediate: true,
                via_cold_activation: true,
            },
            risk_increasing_trade: CapabilityAccess {
                immediate: true,
                via_cold_activation: true,
            },
            risk_reducing_trade: CapabilityAccess {
                immediate: true,
                via_cold_activation: true,
            },
            deposit_collateral: CapabilityAccess {
                immediate: true,
                via_cold_activation: true,
            },
            withdraw_collateral: CapabilityAccess {
                immediate: true,
                via_cold_activation: true,
            },
        },
    }
}

fn make_position_row(base_lots: i64, entry_price: &str) -> TraderStatePositionRow {
    TraderStatePositionRow {
        position_sequence_number: "1".to_string(),
        base_position_lots: base_lots.to_string(),
        entry_price_ticks: "1000".to_string(),
        entry_price_usd: entry_price.to_string(),
        virtual_quote_position_lots: "0".to_string(),
        unsettled_funding_quote_lots: "0".to_string(),
        accumulated_funding_quote_lots: "0".to_string(),
        take_profit_triggers: vec![],
        stop_loss_triggers: vec![],
        conditional_take_profit_triggers: vec![],
        conditional_stop_loss_triggers: vec![],
    }
}

#[test]
fn test_apply_snapshot() {
    let key = TraderKey::new(Pubkey::new_unique());
    let mut trader = Trader::new(key.clone());

    // Create a snapshot message
    let snapshot = TraderStateSnapshot {
        version: 1,
        capabilities: make_capabilities(),
        maker_fee_override_multiplier: 0.9,
        taker_fee_override_multiplier: 1.1,
        subaccounts: vec![TraderStateSubaccountSnapshot {
            margin: None,
            margin_error: None,
            escrow_requests: Vec::new(),
            locked_deposit: None,
            triggers: vec![],
            subaccount_index: 0,
            sequence: 100,
            collateral: "1000".to_string(),
            spot_collaterals: Vec::new(),
            capabilities: Some(make_capabilities()),
            cooldown_status: None,
            positions: vec![TraderStatePositionSnapshot {
                symbol: "SOL".to_string(),
                position: make_position_row(100, "150.25"),
            }],
            orders: vec![],
            splines: vec![],
        }],
    };

    let msg = TraderStateServerMessage {
        authority: key.authority_string(),
        trader_pda_index: 0,
        slot: 12345,
        slot_index: None,
        content: TraderStatePayload::Snapshot(snapshot),
    };

    // Apply the snapshot
    trader.apply_update(&msg);

    // Verify state
    assert_eq!(trader.last_slot, 12345);
    assert_eq!(trader.maker_fee_override_multiplier, 0.9);
    assert_eq!(trader.taker_fee_override_multiplier, 1.1);

    let collateral = trader.total_collateral();
    assert_eq!(collateral, 1000);

    let positions = trader.all_positions();
    assert_eq!(positions.len(), 1);
    assert_eq!(positions[0].symbol, "SOL");
    assert_eq!(positions[0].base_position_lots, 100);

    let subaccount = trader.primary_subaccount().unwrap();
    assert_eq!(subaccount.sequence, 100);
}

#[test]
fn test_apply_delta_updates_position() {
    let key = TraderKey::new(Pubkey::new_unique());
    let mut trader = Trader::new(key.clone());

    // First apply a snapshot
    let snapshot = TraderStateSnapshot {
        version: 1,
        capabilities: make_capabilities(),
        maker_fee_override_multiplier: 1.0,
        taker_fee_override_multiplier: 1.0,
        subaccounts: vec![TraderStateSubaccountSnapshot {
            margin: None,
            margin_error: None,
            escrow_requests: Vec::new(),
            locked_deposit: None,
            triggers: vec![],
            subaccount_index: 0,
            sequence: 100,
            collateral: "1000".to_string(),
            spot_collaterals: Vec::new(),
            capabilities: Some(make_capabilities()),
            cooldown_status: None,
            positions: vec![TraderStatePositionSnapshot {
                symbol: "SOL".to_string(),
                position: make_position_row(100, "150.00"),
            }],
            orders: vec![],
            splines: vec![],
        }],
    };

    trader.apply_update(&TraderStateServerMessage {
        authority: key.authority_string(),
        trader_pda_index: 0,
        slot: 12345,
        slot_index: None,
        content: TraderStatePayload::Snapshot(snapshot),
    });

    // Now apply a delta that updates the position
    let delta = TraderStateDelta {
        deltas: vec![TraderStateSubaccountDelta {
            escrow_requests: None,
            locked_deposit: None,
            triggers: vec![],
            subaccount_index: 0,
            sequence: 101,
            collateral: "1050".to_string(),
            spot_collaterals: Vec::new(),
            capabilities: None,
            cooldown_status: None,
            positions: vec![TraderStatePositionDelta {
                symbol: "SOL".to_string(),
                change: TraderStateRowChangeKind::Updated,
                position: Some(make_position_row(200, "155.00")),
            }],
            orders: vec![],
            splines: vec![],
            trade_history: vec![],
            order_history: vec![],
        }],
    };

    trader.apply_update(&TraderStateServerMessage {
        authority: key.authority_string(),
        trader_pda_index: 0,
        slot: 12346,
        slot_index: None,
        content: TraderStatePayload::Delta(delta),
    });

    // Verify updates
    let subaccount = trader.primary_subaccount().unwrap();
    assert_eq!(subaccount.sequence, 101);
    assert_eq!(subaccount.collateral, 1050);

    let positions = trader.all_positions();
    assert_eq!(positions.len(), 1);
    assert_eq!(positions[0].base_position_lots, 200);
    assert_eq!(positions[0].entry_price_usd, Decimal::new(15500, 2)); // 155.00
}

#[test]
fn test_apply_delta_closes_position() {
    let key = TraderKey::new(Pubkey::new_unique());
    let mut trader = Trader::new(key.clone());

    // First apply a snapshot with a position
    let snapshot = TraderStateSnapshot {
        version: 1,
        capabilities: make_capabilities(),
        maker_fee_override_multiplier: 1.0,
        taker_fee_override_multiplier: 1.0,
        subaccounts: vec![TraderStateSubaccountSnapshot {
            margin: None,
            margin_error: None,
            escrow_requests: Vec::new(),
            locked_deposit: None,
            triggers: vec![],
            subaccount_index: 0,
            sequence: 100,
            collateral: "1000".to_string(),
            spot_collaterals: Vec::new(),
            capabilities: Some(make_capabilities()),
            cooldown_status: None,
            positions: vec![TraderStatePositionSnapshot {
                symbol: "SOL".to_string(),
                position: make_position_row(100, "150.00"),
            }],
            orders: vec![],
            splines: vec![],
        }],
    };

    trader.apply_update(&TraderStateServerMessage {
        authority: key.authority_string(),
        trader_pda_index: 0,
        slot: 12345,
        slot_index: None,
        content: TraderStatePayload::Snapshot(snapshot),
    });

    assert_eq!(trader.all_positions().len(), 1);

    // Apply delta that closes the position
    let delta = TraderStateDelta {
        deltas: vec![TraderStateSubaccountDelta {
            escrow_requests: None,
            locked_deposit: None,
            triggers: vec![],
            subaccount_index: 0,
            sequence: 101,
            collateral: "1100".to_string(),
            spot_collaterals: Vec::new(),
            capabilities: None,
            cooldown_status: None,
            positions: vec![TraderStatePositionDelta {
                symbol: "SOL".to_string(),
                change: TraderStateRowChangeKind::Closed,
                position: None,
            }],
            orders: vec![],
            splines: vec![],
            trade_history: vec![],
            order_history: vec![],
        }],
    };

    trader.apply_update(&TraderStateServerMessage {
        authority: key.authority_string(),
        trader_pda_index: 0,
        slot: 12346,
        slot_index: None,
        content: TraderStatePayload::Delta(delta),
    });

    // Position should be removed
    assert_eq!(trader.all_positions().len(), 0);
    assert_eq!(trader.total_collateral(), 1100);
}

#[test]
fn test_stale_delta_ignored() {
    let key = TraderKey::new(Pubkey::new_unique());
    let mut trader = Trader::new(key.clone());

    // Apply snapshot with sequence 100
    let snapshot = TraderStateSnapshot {
        version: 1,
        capabilities: make_capabilities(),
        maker_fee_override_multiplier: 1.0,
        taker_fee_override_multiplier: 1.0,
        subaccounts: vec![TraderStateSubaccountSnapshot {
            margin: None,
            margin_error: None,
            escrow_requests: Vec::new(),
            locked_deposit: None,
            triggers: vec![],
            subaccount_index: 0,
            sequence: 100,
            collateral: "1000".to_string(),
            spot_collaterals: Vec::new(),
            capabilities: Some(make_capabilities()),
            cooldown_status: None,
            positions: vec![],
            orders: vec![],
            splines: vec![],
        }],
    };

    trader.apply_update(&TraderStateServerMessage {
        authority: key.authority_string(),
        trader_pda_index: 0,
        slot: 12345,
        slot_index: None,
        content: TraderStatePayload::Snapshot(snapshot),
    });

    // Try to apply a stale delta with sequence 99
    let delta = TraderStateDelta {
        deltas: vec![TraderStateSubaccountDelta {
            escrow_requests: None,
            locked_deposit: None,
            triggers: vec![],
            subaccount_index: 0,
            sequence: 99, // Stale!
            collateral: "999".to_string(),
            spot_collaterals: Vec::new(),
            capabilities: None,
            cooldown_status: None,
            positions: vec![],
            orders: vec![],
            splines: vec![],
            trade_history: vec![],
            order_history: vec![],
        }],
    };

    trader.apply_update(&TraderStateServerMessage {
        authority: key.authority_string(),
        trader_pda_index: 0,
        slot: 12346,
        slot_index: None,
        content: TraderStatePayload::Delta(delta),
    });

    // Collateral should NOT be updated since delta was stale
    let subaccount = trader.primary_subaccount().unwrap();
    assert_eq!(subaccount.sequence, 100);
    assert_eq!(subaccount.collateral, 1000);
}

#[test]
fn test_multiple_subaccounts() {
    let key = TraderKey::new(Pubkey::new_unique());
    let mut trader = Trader::new(key.clone());

    // Create snapshot with multiple subaccounts
    let snapshot = TraderStateSnapshot {
        version: 1,
        capabilities: make_capabilities(),
        maker_fee_override_multiplier: 1.0,
        taker_fee_override_multiplier: 1.0,
        subaccounts: vec![
            TraderStateSubaccountSnapshot {
                margin: None,
                margin_error: None,
                escrow_requests: Vec::new(),
                locked_deposit: None,
                triggers: vec![],
                subaccount_index: 0,
                sequence: 100,
                collateral: "1000".to_string(),
                spot_collaterals: Vec::new(),
                capabilities: Some(make_capabilities()),
                cooldown_status: None,
                positions: vec![],
                orders: vec![],
                splines: vec![],
            },
            TraderStateSubaccountSnapshot {
                margin: None,
                margin_error: None,
                escrow_requests: Vec::new(),
                locked_deposit: None,
                triggers: vec![],
                subaccount_index: 1,
                sequence: 50,
                collateral: "500".to_string(),
                spot_collaterals: Vec::new(),
                capabilities: Some(make_capabilities()),
                cooldown_status: None,
                positions: vec![],
                orders: vec![],
                splines: vec![],
            },
        ],
    };

    trader.apply_update(&TraderStateServerMessage {
        authority: key.authority_string(),
        trader_pda_index: 0,
        slot: 12345,
        slot_index: None,
        content: TraderStatePayload::Snapshot(snapshot),
    });

    // Verify both subaccounts
    assert_eq!(trader.subaccounts.len(), 2);
    assert_eq!(trader.total_collateral(), 1500);

    let sub0 = trader.subaccount(0).unwrap();
    assert_eq!(sub0.collateral, 1000);

    let sub1 = trader.subaccount(1).unwrap();
    assert_eq!(sub1.collateral, 500);
}

#[test]
fn test_cooldown_status_snapshot_and_delta() {
    let key = TraderKey::new(Pubkey::new_unique());
    let mut trader = Trader::new(key.clone());

    let snapshot = TraderStateSnapshot {
        version: 1,
        capabilities: make_capabilities(),
        maker_fee_override_multiplier: 1.0,
        taker_fee_override_multiplier: 1.0,
        subaccounts: vec![TraderStateSubaccountSnapshot {
            margin: None,
            margin_error: None,
            escrow_requests: Vec::new(),
            locked_deposit: None,
            triggers: vec![],
            subaccount_index: 0,
            sequence: 100,
            collateral: "1000".to_string(),
            spot_collaterals: Vec::new(),
            capabilities: Some(make_capabilities()),
            cooldown_status: Some(CooldownStatus {
                last_deposit_slot: 1_000,
                cooldown_period_in_slots: 200,
            }),
            positions: vec![],
            orders: vec![],
            splines: vec![],
        }],
    };

    trader.apply_update(&TraderStateServerMessage {
        authority: key.authority_string(),
        trader_pda_index: 0,
        slot: 12345,
        slot_index: None,
        content: TraderStatePayload::Snapshot(snapshot),
    });

    let sub = trader.subaccount(0).unwrap();
    let initial = sub.cooldown_status.as_ref().unwrap();
    assert_eq!(initial.last_deposit_slot, 1_000);
    assert_eq!(initial.cooldown_period_in_slots, 200);

    // Missing cooldown_status in delta should preserve existing value.
    let delta_preserve = TraderStateDelta {
        deltas: vec![TraderStateSubaccountDelta {
            escrow_requests: None,
            locked_deposit: None,
            triggers: vec![],
            subaccount_index: 0,
            sequence: 101,
            collateral: "1100".to_string(),
            spot_collaterals: Vec::new(),
            capabilities: None,
            cooldown_status: None,
            positions: vec![],
            orders: vec![],
            splines: vec![],
            trade_history: vec![],
            order_history: vec![],
        }],
    };

    trader.apply_update(&TraderStateServerMessage {
        authority: key.authority_string(),
        trader_pda_index: 0,
        slot: 12346,
        slot_index: None,
        content: TraderStatePayload::Delta(delta_preserve),
    });

    let sub = trader.subaccount(0).unwrap();
    let preserved = sub.cooldown_status.as_ref().unwrap();
    assert_eq!(preserved.last_deposit_slot, 1_000);

    // Present cooldown_status in delta should replace existing value.
    let delta_update = TraderStateDelta {
        deltas: vec![TraderStateSubaccountDelta {
            escrow_requests: None,
            locked_deposit: None,
            triggers: vec![],
            subaccount_index: 0,
            sequence: 102,
            collateral: "1200".to_string(),
            spot_collaterals: Vec::new(),
            capabilities: None,
            cooldown_status: Some(CooldownStatus {
                last_deposit_slot: 1_500,
                cooldown_period_in_slots: 300,
            }),
            positions: vec![],
            orders: vec![],
            splines: vec![],
            trade_history: vec![],
            order_history: vec![],
        }],
    };

    trader.apply_update(&TraderStateServerMessage {
        authority: key.authority_string(),
        trader_pda_index: 0,
        slot: 12347,
        slot_index: None,
        content: TraderStatePayload::Delta(delta_update),
    });

    let sub = trader.subaccount(0).unwrap();
    let updated = sub.cooldown_status.as_ref().unwrap();
    assert_eq!(updated.last_deposit_slot, 1_500);
    assert_eq!(updated.cooldown_period_in_slots, 300);
}

#[test]
fn trader_state_cache_preserves_triggers_and_conditional_order_metadata() {
    let key = TraderKey::new(Pubkey::new_unique());
    let mut trader = Trader::new(key.clone());

    let mut position = make_position_row(100, "150.25");
    position.stop_loss_triggers = vec![TraderStateStopLossTrigger {
        stop_loss_id: "sl-1".to_string(),
        trigger: TraderStateTrigger {
            trigger_price_ticks: "1400".to_string(),
            execution_price_ticks: "1390".to_string(),
            side: Side::Ask,
            kind: "ioc".to_string(),
        },
        status: "open".to_string(),
    }];
    position.take_profit_triggers = vec![TraderStateTakeProfitTrigger {
        take_profit_id: "tp-1".to_string(),
        trigger: TraderStateTrigger {
            trigger_price_ticks: "1700".to_string(),
            execution_price_ticks: "1700".to_string(),
            side: Side::Ask,
            kind: "limit".to_string(),
        },
        status: "open".to_string(),
    }];

    let snapshot = TraderStateSnapshot {
        version: 1,
        capabilities: make_capabilities(),
        maker_fee_override_multiplier: 1.0,
        taker_fee_override_multiplier: 1.0,
        subaccounts: vec![TraderStateSubaccountSnapshot {
            margin: None,
            margin_error: None,
            escrow_requests: Vec::new(),
            locked_deposit: None,
            triggers: vec![],
            subaccount_index: 0,
            sequence: 100,
            collateral: "1000".to_string(),
            spot_collaterals: Vec::new(),
            capabilities: Some(make_capabilities()),
            cooldown_status: None,
            positions: vec![TraderStatePositionSnapshot {
                symbol: "SOL".to_string(),
                position,
            }],
            orders: vec![TraderStateLimitOrderEvent {
                symbol: "SOL".to_string(),
                orders: vec![TraderStateMarketLimitOrderEvent {
                    change: None,
                    order_sequence_number: "42".to_string(),
                    side: Side::Bid,
                    order_type: "limit".to_string(),
                    conditional_kind: Some("takeProfit".to_string()),
                    price_ticks: "1600".to_string(),
                    price_usd: "160.00".to_string(),
                    size_remaining_lots: "5".to_string(),
                    initial_size_lots: "10".to_string(),
                    reduce_only: true,
                    is_stop_loss: false,
                    scale_set_id: None,
                    status: "open".to_string(),
                }],
            }],
            splines: vec![],
        }],
    };

    trader.apply_update(&TraderStateServerMessage {
        authority: key.authority_string(),
        trader_pda_index: 0,
        slot: 12345,
        slot_index: None,
        content: TraderStatePayload::Snapshot(snapshot),
    });

    let position = trader.all_positions()[0];
    assert_eq!(position.stop_loss_triggers[0].stop_loss_id, "sl-1");
    assert_eq!(position.take_profit_triggers[0].take_profit_id, "tp-1");

    let order = trader.all_orders()[0];
    assert_eq!(order.conditional_kind.as_deref(), Some("takeProfit"));
    assert!(order.reduce_only);
}

#[test]
fn isolated_subaccount_selection_is_deterministic() {
    let key = TraderKey::new(Pubkey::new_unique());
    let mut trader = Trader::new(key.clone());

    let snapshot = TraderStateSnapshot {
        version: 1,
        capabilities: make_capabilities(),
        maker_fee_override_multiplier: 1.0,
        taker_fee_override_multiplier: 1.0,
        subaccounts: vec![
            TraderStateSubaccountSnapshot {
                margin: None,
                margin_error: None,
                escrow_requests: Vec::new(),
                locked_deposit: None,
                triggers: vec![],
                subaccount_index: 5,
                sequence: 100,
                collateral: "10".to_string(),
                spot_collaterals: Vec::new(),
                capabilities: Some(make_capabilities()),
                cooldown_status: None,
                positions: vec![TraderStatePositionSnapshot {
                    symbol: "SOL".to_string(),
                    position: make_position_row(10, "150.25"),
                }],
                orders: vec![],
                splines: vec![],
            },
            TraderStateSubaccountSnapshot {
                margin: None,
                margin_error: None,
                escrow_requests: Vec::new(),
                locked_deposit: None,
                triggers: vec![],
                subaccount_index: 2,
                sequence: 100,
                collateral: "10".to_string(),
                spot_collaterals: Vec::new(),
                capabilities: Some(make_capabilities()),
                cooldown_status: None,
                positions: vec![TraderStatePositionSnapshot {
                    symbol: "SOL".to_string(),
                    position: make_position_row(5, "150.25"),
                }],
                orders: vec![],
                splines: vec![],
            },
            TraderStateSubaccountSnapshot {
                margin: None,
                margin_error: None,
                escrow_requests: Vec::new(),
                locked_deposit: None,
                triggers: vec![],
                subaccount_index: 4,
                sequence: 100,
                collateral: "500".to_string(),
                spot_collaterals: Vec::new(),
                capabilities: Some(make_capabilities()),
                cooldown_status: None,
                positions: vec![],
                orders: vec![],
                splines: vec![],
            },
        ],
    };

    trader.apply_update(&TraderStateServerMessage {
        authority: key.authority_string(),
        trader_pda_index: 0,
        slot: 12345,
        slot_index: None,
        content: TraderStatePayload::Snapshot(snapshot),
    });

    let selected = trader.isolated_subaccount_for_asset("SOL").unwrap();
    assert_eq!(selected.subaccount_index, 2);
}

#[test]
fn isolated_empty_subaccount_ties_choose_lowest_index() {
    let key = TraderKey::new(Pubkey::new_unique());
    let mut trader = Trader::new(key.clone());

    let snapshot = TraderStateSnapshot {
        version: 1,
        capabilities: make_capabilities(),
        maker_fee_override_multiplier: 1.0,
        taker_fee_override_multiplier: 1.0,
        subaccounts: vec![
            TraderStateSubaccountSnapshot {
                margin: None,
                margin_error: None,
                escrow_requests: Vec::new(),
                locked_deposit: None,
                triggers: vec![],
                subaccount_index: 7,
                sequence: 100,
                collateral: "500".to_string(),
                spot_collaterals: Vec::new(),
                capabilities: Some(make_capabilities()),
                cooldown_status: None,
                positions: vec![],
                orders: vec![],
                splines: vec![],
            },
            TraderStateSubaccountSnapshot {
                margin: None,
                margin_error: None,
                escrow_requests: Vec::new(),
                locked_deposit: None,
                triggers: vec![],
                subaccount_index: 4,
                sequence: 100,
                collateral: "500".to_string(),
                spot_collaterals: Vec::new(),
                capabilities: Some(make_capabilities()),
                cooldown_status: None,
                positions: vec![],
                orders: vec![],
                splines: vec![],
            },
        ],
    };

    trader.apply_update(&TraderStateServerMessage {
        authority: key.authority_string(),
        trader_pda_index: 0,
        slot: 12345,
        slot_index: None,
        content: TraderStatePayload::Snapshot(snapshot),
    });

    let selected = trader.isolated_subaccount_for_asset("BTC").unwrap();
    assert_eq!(selected.subaccount_index, 4);
}

#[test]
fn trader_position_conversion_preserves_sequence_and_accumulated_funding() {
    let mut row = make_position_row(100, "150.25");
    row.position_sequence_number = "9".to_string();
    row.virtual_quote_position_lots = "-12345".to_string();
    row.accumulated_funding_quote_lots = "-456".to_string();

    let position = phoenix_rise::api::Position {
        symbol: "SOL".to_string(),
        position_sequence_number: row.position_sequence_number.parse().unwrap(),
        base_position_lots: row.base_position_lots.parse().unwrap(),
        entry_price_ticks: row.entry_price_ticks.parse().unwrap(),
        entry_price_usd: Decimal::new(15025, 2),
        virtual_quote_position_lots: row.virtual_quote_position_lots.parse().unwrap(),
        unsettled_funding_quote_lots: row.unsettled_funding_quote_lots.parse().unwrap(),
        accumulated_funding_quote_lots: row.accumulated_funding_quote_lots.parse().unwrap(),
        cumulative_funding_snapshot: None,
        take_profit_triggers: vec![],
        stop_loss_triggers: vec![],
        conditional_take_profit_triggers: vec![],
        conditional_stop_loss_triggers: vec![],
    };

    let margin_position = position.to_trader_position();
    assert_eq!(margin_position.position_sequence_number.as_u8(), 9);
    assert_eq!(
        SignedQuoteLots::from(margin_position.accumulated_funding_for_active_position).as_inner(),
        -456
    );
}

#[test]
fn advanced_triggers_survive_wire_decoding_and_cache_updates() {
    use serde_json::json;
    let key = TraderKey::new(Pubkey::new_unique());
    let mut trader = Trader::new(key.clone());
    let trigger = json!({
        "triggerPriceTicks": "1400", "executionPriceTicks": "1390",
        "side": "ask", "kind": "ioc", "attachedOrderSequenceNumber": "18446744073709551615",
        "maxSizeLots": "100", "fillableSizeLots": "75", "filledSizeLots": "25",
        "usePercent": true, "percent": 50
    });
    let rows = json!({
        "takeProfitTriggers": [], "stopLossTriggers": [],
        "conditionalTakeProfitTriggers": [{"conditionalTakeProfitId": "ctp-1", "trigger": trigger, "status": "open"}],
        "conditionalStopLossTriggers": [{"conditionalStopLossId": "csl-1", "trigger": trigger, "status": "open"}]
    });
    let mut position = serde_json::to_value(make_position_row(100, "150.25")).unwrap();
    position
        .as_object_mut()
        .unwrap()
        .extend(rows.as_object().unwrap().clone());
    position["symbol"] = json!("SOL");
    let mut canonical = rows.clone();
    canonical["symbol"] = json!("BTC"); // Triggers can exist without a position.
    let snapshot = json!({
        "authority": key.authority_string(), "traderPdaIndex": 0, "slot": 1,
        "messageType": "snapshot", "version": 1, "capabilities": make_capabilities(),
        "makerFeeOverrideMultiplier": 1.0, "takerFeeOverrideMultiplier": 1.0,
        "subaccounts": [{"subaccountIndex": 0, "sequence": 1, "collateral": "0",
            "positions": [position], "triggers": [canonical]}]
    });
    let message: TraderStateServerMessage = serde_json::from_value(snapshot).unwrap();
    trader.apply_update(&message);
    let sub = trader.subaccount(0).unwrap();
    let pos = &sub.positions["SOL"];
    assert_eq!(
        serde_json::to_value(&pos.conditional_take_profit_triggers).unwrap(),
        rows["conditionalTakeProfitTriggers"]
    );
    assert_eq!(
        serde_json::to_value(&pos.conditional_stop_loss_triggers).unwrap(),
        rows["conditionalStopLossTriggers"]
    );
    assert_eq!(serde_json::to_value(&sub.triggers["BTC"]).unwrap(), rows);
    assert!(!sub.positions.contains_key("BTC"));

    let delta = |sequence, changes| {
        serde_json::from_value::<TraderStateServerMessage>(json!({
            "authority": key.authority_string(), "traderPdaIndex": 0, "slot": sequence,
            "messageType": "delta", "deltas": [{"subaccountIndex": 0, "sequence": sequence,
                "collateral": "0", "triggers": changes}]
        }))
        .unwrap()
    };
    trader.apply_update(&delta(2, json!([])));
    assert!(trader.subaccount(0).unwrap().triggers.contains_key("BTC"));
    let mut updated = rows.clone();
    updated["conditionalStopLossTriggers"][0]["trigger"]["fillableSizeLots"] = json!("50");
    updated["conditionalTakeProfitTriggers"][0]["trigger"]
        .as_object_mut()
        .unwrap()
        .remove("attachedOrderSequenceNumber");
    trader.apply_update(&delta(
        3,
        json!([{"symbol": "BTC", "change": "updated", "triggers": updated}]),
    ));
    assert_eq!(
        serde_json::to_value(&trader.subaccount(0).unwrap().triggers["BTC"]).unwrap(),
        updated
    );
    trader.apply_update(&delta(2, json!([{"symbol": "BTC", "change": "closed"}])));
    assert!(trader.subaccount(0).unwrap().triggers.contains_key("BTC"));
    trader.apply_update(&delta(4, json!([{"symbol": "BTC", "change": "closed"}])));
    assert!(trader.subaccount(0).unwrap().triggers.is_empty());

    // Position compatibility fields are replaced by position deltas too.
    let mut position_update = serde_json::to_value(delta(5, json!([]))).unwrap();
    position_update["deltas"][0]["positions"] = json!([{
        "symbol": "SOL", "change": "updated", "position": make_position_row(50, "150.25")
    }]);
    trader.apply_update(&serde_json::from_value(position_update).unwrap());
    let pos = &trader.subaccount(0).unwrap().positions["SOL"];
    assert!(pos.conditional_take_profit_triggers.is_empty());
    assert!(pos.conditional_stop_loss_triggers.is_empty());
    trader.apply_update(&message);
    assert!(!trader.subaccount(0).unwrap().triggers.is_empty());

    // A replacement snapshot lacking the new optional fields clears old state.
    let mut legacy = serde_json::to_value(message).unwrap();
    legacy["subaccounts"][0]
        .as_object_mut()
        .unwrap()
        .remove("triggers");
    let row = legacy["subaccounts"][0]["positions"][0]
        .as_object_mut()
        .unwrap();
    row.remove("conditionalTakeProfitTriggers");
    row.remove("conditionalStopLossTriggers");
    trader.apply_update(&serde_json::from_value(legacy).unwrap());
    let sub = trader.subaccount(0).unwrap();
    assert!(sub.triggers.is_empty());
    assert!(
        sub.positions["SOL"]
            .conditional_take_profit_triggers
            .is_empty()
    );
    assert!(
        sub.positions["SOL"]
            .conditional_stop_loss_triggers
            .is_empty()
    );
}
