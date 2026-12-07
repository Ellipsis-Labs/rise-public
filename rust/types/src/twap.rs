use serde::{Deserialize, Serialize};

/// Active TWAP snapshot for a trader PDA.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "utoipa", derive(utoipa::ToSchema))]
#[serde(rename_all = "camelCase")]
pub struct TwapSnapshot {
    pub authority: String,
    pub trader_pda_index: u8,
    pub slot: u64,
    pub accounts: Vec<TwapAccountSnapshot>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub terminal_events: Vec<TwapTerminalEvent>,
    /// Live WebSocket completions, emitted after the final child executes.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub completed_events: Vec<TwapCompletionEvent>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "utoipa", derive(utoipa::ToSchema))]
#[serde(rename_all = "camelCase")]
pub struct TwapTerminalEvent {
    pub event_id: String,
    pub twap_account: String,
    pub order_sequence_number: u64,
    pub error_code: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "utoipa", derive(utoipa::ToSchema))]
#[serde(rename_all = "camelCase")]
pub struct TwapCompletionEvent {
    pub event_id: String,
    pub twap_account: String,
    pub order_sequence_number: u64,
    /// Cumulative filled base lots as a decimal string.
    pub base_lots_filled: String,
    /// Quote paid on buys or received on sells, including the effect of taker
    /// fees.
    pub quote_cash_flow_lots: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "utoipa", derive(utoipa::ToSchema))]
#[serde(rename_all = "camelCase")]
pub struct TwapAccountSnapshot {
    pub twap_account: String,
    pub trader_subaccount_index: u8,
    pub asset_id: u32,
    pub sequence_number: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub order: Option<TwapOrderSnapshot>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "utoipa", derive(utoipa::ToSchema))]
#[serde(rename_all = "camelCase")]
pub struct TwapOrderSnapshot {
    pub trader_account: String,
    pub trader_authority: String,
    pub trader_pda_index: u8,
    pub trader_subaccount_index: u8,
    pub asset_id: u32,
    pub order_sequence_number: u64,
    pub cooldown_slots: u64,
    /// Total executions, including additional dust executions.
    pub n_child_orders: u64,
    /// Additional dust executions. Zero also covers legacy final-child dust.
    /// Omitted by older servers.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub n_dust_orders: Option<u64>,
    /// Size of each dust execution in base lots; null when unavailable.
    pub dust_order_size: Option<u64>,
    pub child_orders_executed: u64,
    pub child_orders_remaining: u64,
    /// Cumulative quote lots filled across executed child orders.
    pub quote_lots_filled: u64,
    /// Cumulative base lots filled across executed child orders.
    pub base_lots_filled: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub slot_submitted: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub start_unix_timestamp: Option<i64>,
    /// Exact decimal representation of lastValidSlot.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_valid_slot_exact: Option<String>,
    pub due_slot: u64,
    pub last_executed_slot: u64,
    pub last_valid_slot: u64,
    pub latest_sequence_number: u64,
    pub child_order_max_slippage_bps: Option<u64>,
    pub child_order_min_price_in_ticks: Option<u64>,
    pub child_order_max_price_in_ticks: Option<u64>,
    pub child_order_collateral_quote_lots_to_transfer: Option<u64>,
    pub transfer_collateral_account_count: u8,
    pub side: Option<String>,
    pub price_in_ticks: Option<u64>,
    pub num_base_lots: Option<u64>,
    pub num_quote_lots: Option<u64>,
    pub min_base_lots_to_fill: Option<u64>,
    pub min_quote_lots_to_fill: Option<u64>,
    pub self_trade_behavior: Option<String>,
    pub match_limit: Option<u64>,
    pub client_order_id: Option<String>,
    pub last_valid_slot_from_packet: Option<u64>,
    pub order_flags: Option<u8>,
    pub cancel_existing: Option<bool>,
}

/// Filters for a trader's TWAP accounts. The PDA index defaults to zero.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TwapOrdersQueryParams {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub trader_pda_index: Option<u8>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub trader_subaccount_index: Option<u8>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub asset_id: Option<u32>,
}

#[cfg(test)]
mod tests {
    use super::{TwapOrdersQueryParams, TwapSnapshot};

    #[test]
    fn snapshot_preserves_dust_parameters_and_accepts_older_servers() {
        let mut payload: serde_json::Value =
            serde_json::from_str(include_str!("../../../ts/tests/mocks/twap-snapshot.json"))
                .unwrap();
        for (count, size) in [(0, Some(0)), (0, Some(7)), (2, Some(7)), (2, None)] {
            payload["accounts"][0]["order"]["nDustOrders"] = serde_json::json!(count);
            payload["accounts"][0]["order"]["dustOrderSize"] = serde_json::json!(size);
            let snapshot: TwapSnapshot = serde_json::from_value(payload.clone()).unwrap();
            let order = snapshot.accounts[0].order.as_ref().unwrap();
            assert_eq!(order.n_child_orders, 5);
            assert_eq!(order.n_dust_orders, Some(count));
            assert_eq!(order.dust_order_size, size);
            assert!(snapshot.terminal_events.is_empty());
            assert_eq!(serde_json::to_value(snapshot).unwrap(), payload);
        }
        let order = payload["accounts"][0]["order"].as_object_mut().unwrap();
        order.remove("nDustOrders");
        order.remove("dustOrderSize");
        let snapshot: TwapSnapshot = serde_json::from_value(payload).unwrap();
        let order = snapshot.accounts[0].order.as_ref().unwrap();
        assert_eq!(order.n_dust_orders, None);
        assert_eq!(order.dust_order_size, None);
    }

    #[test]
    fn snapshot_round_trips_terminal_events() {
        for error_code in [
            "CANCELLED_INSUFFICIENT_MARGIN",
            "CANCELLED_INSUFFICIENT_FUNDS",
            "CANCELLED_POSITION_NOT_REDUCIBLE",
            "EXPIRED_INCOMPLETE",
            "FUTURE_SERVER_ERROR_CODE",
        ] {
            let mut payload: serde_json::Value =
                serde_json::from_str(include_str!("../../../ts/tests/mocks/twap-snapshot.json"))
                    .unwrap();
            payload["terminalEvents"] = serde_json::json!([
                {
                    "eventId": "event-1",
                    "twapAccount": "11111111111111111111111111111113",
                    "orderSequenceNumber": 0,
                    "errorCode": error_code
                }
            ]);
            let snapshot: TwapSnapshot = serde_json::from_value(payload.clone()).unwrap();

            assert_eq!(serde_json::to_value(snapshot).unwrap(), payload);
        }
    }

    #[test]
    fn snapshot_omits_empty_terminal_events() {
        let mut payload: serde_json::Value =
            serde_json::from_str(include_str!("../../../ts/tests/mocks/twap-snapshot.json"))
                .unwrap();
        payload["terminalEvents"] = serde_json::json!([]);

        let snapshot: TwapSnapshot = serde_json::from_value(payload.clone()).unwrap();

        assert!(snapshot.terminal_events.is_empty());
        payload.as_object_mut().unwrap().remove("terminalEvents");
        assert_eq!(serde_json::to_value(snapshot).unwrap(), payload);
    }

    #[test]
    fn snapshot_rejects_invalid_terminal_event_fields() {
        let payload = serde_json::json!({
            "authority": "11111111111111111111111111111112",
            "traderPdaIndex": 0,
            "slot": 1000,
            "accounts": [],
            "terminalEvents": [{
                "eventId": "event-1",
                "twapAccount": "11111111111111111111111111111113",
                "orderSequenceNumber": 0,
                "errorCode": "EXPIRED_INCOMPLETE"
            }]
        });
        for (field, value) in [
            ("eventId", serde_json::json!(1)),
            ("twapAccount", serde_json::json!(1)),
            ("orderSequenceNumber", serde_json::json!("0")),
            ("errorCode", serde_json::json!(1)),
            ("errorCode", serde_json::Value::Null),
        ] {
            let mut invalid = payload.clone();
            invalid["terminalEvents"][0][field] = value;
            assert!(serde_json::from_value::<TwapSnapshot>(invalid).is_err());
        }
        for field in ["eventId", "twapAccount", "orderSequenceNumber", "errorCode"] {
            let mut invalid = payload.clone();
            invalid["terminalEvents"][0]
                .as_object_mut()
                .unwrap()
                .remove(field);
            assert!(serde_json::from_value::<TwapSnapshot>(invalid).is_err());
        }
    }

    #[test]
    fn query_uses_camel_case_and_preserves_zero_filters() {
        assert_eq!(
            serde_urlencoded::to_string(TwapOrdersQueryParams::default()).unwrap(),
            ""
        );
        let query = TwapOrdersQueryParams {
            trader_pda_index: Some(0),
            trader_subaccount_index: Some(0),
            asset_id: Some(0),
        };
        assert_eq!(
            serde_urlencoded::to_string(query).unwrap(),
            "traderPdaIndex=0&traderSubaccountIndex=0&assetId=0"
        );
    }
}
