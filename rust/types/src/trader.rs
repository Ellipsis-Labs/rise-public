//! Trader-state snapshot and WebSocket synchronization types.
//!
//! Snapshots and deltas carry positions, orders, splines, trade history, and
//! capabilities. HTTP snapshots additionally include optional per-subaccount
//! margin and risk data, which is absent from WebSocket snapshots.
//!
//! For other HTTP API types (views, history), see [`crate::trader_http`].

use std::collections::HashMap;

use serde::{Deserialize, Serialize};

use crate::core::{Decimal, Side};
use crate::js_safe_ints::JsSafeU64;
use crate::market::{RiskState, RiskTier};

// ============================================================================
// State Envelope Types
// ============================================================================

/// Complete server message envelope for trader-state updates.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TraderStateServerMessage {
    pub authority: String,
    pub trader_pda_index: u8,
    pub slot: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub slot_index: Option<u32>,
    #[serde(flatten)]
    pub content: TraderStatePayload,
}

/// Trader-state payload variants.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(tag = "messageType", rename_all = "camelCase")]
pub enum TraderStatePayload {
    #[serde(rename = "snapshot")]
    Snapshot(TraderStateSnapshot),
    #[serde(rename = "delta")]
    Delta(TraderStateDelta),
}

/// REST response for `GET /v1/trader/state/{authority}`: the snapshot of one
/// trader PDA under an authority.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TraderStateSnapshotResponse {
    /// Trader authority public key.
    pub authority: String,
    /// Trader PDA index under the authority.
    pub trader_pda_index: u8,
    /// Solana slot for this snapshot.
    pub slot: u64,
    /// Slot-local index used for deterministic ordering.
    pub slot_index: u32,
    /// Full trader-state snapshot, including every registered subaccount.
    pub snapshot: TraderStateSnapshot,
}

/// Snapshot payload covering every subaccount belonging to a trader PDA.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TraderStateSnapshot {
    pub version: u32,
    pub capabilities: TraderStateCapabilities,
    pub maker_fee_override_multiplier: f64,
    pub taker_fee_override_multiplier: f64,
    pub subaccounts: Vec<TraderStateSubaccountSnapshot>,
}

/// Batch of row-level deltas grouped by subaccount.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TraderStateDelta {
    pub deltas: Vec<TraderStateSubaccountDelta>,
}

// ============================================================================
// Subaccount Types
// ============================================================================

/// Raw spot collateral balance row (native units, no valuation). The list is
/// always the complete current set for the subaccount; an empty list means no
/// spot collateral.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TraderStateSpotCollateralSnapshot {
    pub asset_index: u32,
    pub symbol: String,
    /// Balance in the asset's native units (lamports for SOL), as a decimal
    /// integer string.
    pub balance: String,
    /// Native-unit decimals of the asset (9 for native SOL).
    pub decimals: u8,
    /// Effective cap on this trader's counted balance of the asset, in native
    /// units, as a decimal integer string. Includes any trader-specific limit
    /// and is always greater than zero. Deposits beyond `maxBalance -
    /// balance` are not credited; the exchange-wide limit may bind first.
    /// Absent from API servers that predate this field.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_balance: Option<String>,
}

/// Complete subaccount view contained in a snapshot.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TraderStateSubaccountSnapshot {
    pub subaccount_index: u8,
    pub sequence: u64,
    /// Quote collateral balance.
    pub collateral: String,
    #[serde(default)]
    pub spot_collaterals: Vec<TraderStateSpotCollateralSnapshot>,
    /// Complete current lock entry in quote lots. Zero amounts clear a previous
    /// lock. Absent on older servers.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub locked_deposit: Option<TraderStateLockedDeposit>,
    /// Complete current set of pending escrow requests addressed to this
    /// subaccount, ordered by sequence number.
    #[serde(default)]
    pub escrow_requests: Vec<TraderStateEscrowRequest>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub capabilities: Option<TraderStateCapabilities>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cooldown_status: Option<CooldownStatus>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub positions: Vec<TraderStatePositionSnapshot>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub orders: Vec<TraderStateLimitOrderEvent>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub splines: Vec<TraderStateSplineSnapshot>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub triggers: Vec<TraderStateTriggerSnapshot>,
    /// HTTP-only margin and risk values from the same state as this snapshot.
    /// Absent on WebSocket snapshots and when margin calculation fails.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub margin: Option<TraderStateMargin>,
    /// HTTP-only stable error code, `margin_unavailable`, when this
    /// subaccount's margin cannot be calculated. Other subaccounts remain
    /// available.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub margin_error: Option<String>,
}

/// HTTP-only margin and risk values for a subaccount, without duplicating its
/// identity, positions, orders, or fees.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TraderStateMargin {
    pub effective_collateral: Decimal,
    pub effective_collateral_for_withdrawals: Decimal,
    pub withdrawable_quote_collateral: Decimal,
    pub locked_deposit_remaining: Decimal,
    pub unrealized_pnl: Decimal,
    pub discounted_unrealized_pnl: Decimal,
    pub unsettled_funding_owed: Decimal,
    pub accumulated_funding: Decimal,
    pub portfolio_value: Decimal,
    pub maintenance_margin: Decimal,
    pub cancel_margin: Decimal,
    pub initial_margin: Decimal,
    pub initial_margin_for_withdrawals: Decimal,
    pub risk_state: RiskState,
    pub risk_tier: RiskTier,
    /// Position margin values keyed by market symbol.
    pub positions: HashMap<String, TraderStatePositionMargin>,
}

/// HTTP-only margin values for one position, keyed by symbol in its
/// subaccount's margin payload.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TraderStatePositionMargin {
    pub position_value: Decimal,
    pub position_initial_margin: Decimal,
    pub initial_margin: Decimal,
    pub maintenance_margin: Decimal,
    pub backstop_margin: Decimal,
    pub limit_order_margin: Decimal,
    pub liquidation_price: Decimal,
}

/// Current subaccount lock. The cross-margin entry owns the grant; isolated
/// entries hold snapshots and must not be added to the total granted amount.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TraderStateLockedDeposit {
    /// Original amount of the current entry, in quote lots (not lifetime
    /// grants).
    pub locked_quote_lots: JsSafeU64,
    /// Consumed amount of this entry, in quote lots.
    pub consumed_quote_lots: JsSafeU64,
}

/// Escrow action carried by a pending request. Amounts are raw on-chain
/// units (quote lots for cash and locked deposits).
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", tag = "kind")]
pub enum TraderStateEscrowAction {
    Noop,
    Cash {
        amount: JsSafeU64,
    },
    LockedDeposit {
        amount: JsSafeU64,
    },
    /// An action this SDK cannot interpret. Requests containing it must not
    /// be treated as having only the effects of their known actions.
    #[serde(other)]
    Unknown,
}

/// Pending escrow request addressed to a subaccount.
///
/// It is removed from the list once `expiration_slot` has passed.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TraderStateEscrowRequest {
    /// Sequence number of the request in the receiver's escrow account.
    pub sequence_number: JsSafeU64,
    /// Sender authority public key.
    pub sender_authority: String,
    pub sender_pda_index: u8,
    pub sender_subaccount_index: u8,
    /// Slots after `initial_slot` the request stays acceptable; `None` never
    /// expires.
    pub expiration_offset: Option<u32>,
    /// Slot the request was created at.
    pub initial_slot: JsSafeU64,
    /// Last slot at which the request can be accepted (inclusive),
    /// `initial_slot + expiration_offset`; `None` never expires.
    pub expiration_slot: Option<JsSafeU64>,
    /// Non-Noop actions only.
    pub actions: Vec<TraderStateEscrowAction>,
}

impl TraderStateEscrowRequest {
    pub fn is_expired(&self, current_slot: u64) -> bool {
        self.expiration_slot
            .is_some_and(|expiration_slot| current_slot > *expiration_slot)
    }
}

/// Row-level delta set for a specific subaccount.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TraderStateSubaccountDelta {
    pub subaccount_index: u8,
    pub sequence: u64,
    /// Quote collateral balance. Carries the full current value, not a diff.
    pub collateral: String,
    #[serde(default)]
    pub spot_collaterals: Vec<TraderStateSpotCollateralSnapshot>,
    /// Complete current lock entry in quote lots. Zero amounts clear a previous
    /// lock. Absent on older servers.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub locked_deposit: Option<TraderStateLockedDeposit>,
    /// Complete current set of pending escrow requests addressed to this
    /// subaccount, ordered by sequence number. Present only when the set
    /// changed; an empty list clears previous requests.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub escrow_requests: Option<Vec<TraderStateEscrowRequest>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub capabilities: Option<TraderStateCapabilities>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cooldown_status: Option<CooldownStatus>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub positions: Vec<TraderStatePositionDelta>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub orders: Vec<TraderStateLimitOrderEvent>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub splines: Vec<TraderStateSplineDelta>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub triggers: Vec<TraderStateTriggerDelta>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub trade_history: Vec<TradeHistoryDelta>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub order_history: Vec<OrderHistoryDelta>,
}

// ============================================================================
// Position Types
// ============================================================================

/// Snapshot entry keyed by market symbol.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TraderStatePositionSnapshot {
    pub symbol: String,
    #[serde(flatten)]
    pub position: TraderStatePositionRow,
}

/// Position row used for snapshots and deltas.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TraderStatePositionRow {
    pub position_sequence_number: String,
    pub base_position_lots: String,
    pub entry_price_ticks: String,
    pub entry_price_usd: String,
    pub virtual_quote_position_lots: String,
    pub unsettled_funding_quote_lots: String,
    pub accumulated_funding_quote_lots: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub take_profit_triggers: Vec<TraderStateTakeProfitTrigger>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub stop_loss_triggers: Vec<TraderStateStopLossTrigger>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub conditional_take_profit_triggers: Vec<TraderStateConditionalTakeProfitTrigger>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub conditional_stop_loss_triggers: Vec<TraderStateConditionalStopLossTrigger>,
}

/// Trigger configuration for TP/SL orders.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TraderStateTrigger {
    pub trigger_price_ticks: String,
    pub execution_price_ticks: String,
    pub side: Side,
    pub kind: String,
}

/// Position delta grouped by symbol.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TraderStatePositionDelta {
    pub symbol: String,
    pub change: TraderStateRowChangeKind,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub position: Option<TraderStatePositionRow>,
}

/// Change indicator used for row-level deltas.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum TraderStateRowChangeKind {
    Updated,
    Closed,
}

/// Stop-loss trigger rows scoped to a position.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TraderStateStopLossTrigger {
    pub stop_loss_id: String,
    pub trigger: TraderStateTrigger,
    pub status: String,
}

/// Take-profit trigger rows scoped to a position.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TraderStateTakeProfitTrigger {
    pub take_profit_id: String,
    pub trigger: TraderStateTrigger,
    pub status: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TraderStateConditionalTrigger {
    /// Base trigger configuration.
    #[serde(flatten)]
    pub trigger: TraderStateTrigger,
    /// Attached order sequence number when present.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub attached_order_sequence_number: Option<String>,
    /// Max trigger size in base lots.
    pub max_size_lots: String,
    /// Remaining fillable trigger size in base lots.
    pub fillable_size_lots: String,
    /// Filled trigger size in base lots.
    pub filled_size_lots: String,
    /// Whether trigger sizing uses a percentage of margin.
    pub use_percent: bool,
    /// Percentage used when `use_percent` is true.
    pub percent: u8,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TraderStateConditionalStopLossTrigger {
    /// Conditional stop-loss trigger identifier.
    pub conditional_stop_loss_id: String,
    /// Trigger configuration and conditional metadata.
    pub trigger: TraderStateConditionalTrigger,
    /// Trigger status.
    pub status: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TraderStateConditionalTakeProfitTrigger {
    /// Conditional take-profit trigger identifier.
    pub conditional_take_profit_id: String,
    /// Trigger configuration and conditional metadata.
    pub trigger: TraderStateConditionalTrigger,
    /// Trigger status.
    pub status: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TraderStateTriggerSnapshot {
    /// Market symbol for this trigger group.
    pub symbol: String,
    /// Trigger rows for the symbol.
    #[serde(flatten)]
    pub triggers: TraderStateTriggerRow,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TraderStateTriggerRow {
    /// Configured take-profit triggers.
    #[serde(default)]
    pub take_profit_triggers: Vec<TraderStateTakeProfitTrigger>,
    /// Configured stop-loss triggers.
    #[serde(default)]
    pub stop_loss_triggers: Vec<TraderStateStopLossTrigger>,
    /// Configured conditional take-profit triggers.
    #[serde(default)]
    pub conditional_take_profit_triggers: Vec<TraderStateConditionalTakeProfitTrigger>,
    /// Configured conditional stop-loss triggers.
    #[serde(default)]
    pub conditional_stop_loss_triggers: Vec<TraderStateConditionalStopLossTrigger>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TraderStateTriggerDelta {
    /// Market symbol for this trigger delta.
    pub symbol: String,
    /// Row-level change kind.
    pub change: TraderStateRowChangeKind,
    /// Updated trigger row; absent when closed.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub triggers: Option<TraderStateTriggerRow>,
}

// ============================================================================
// Order Types
// ============================================================================

/// Order grouping used for snapshots/deltas.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TraderStateLimitOrderEvent {
    pub symbol: String,
    pub orders: Vec<TraderStateMarketLimitOrderEvent>,
}

/// Detailed limit order representation.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TraderStateMarketLimitOrderEvent {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub change: Option<TraderStateRowChangeKind>,
    pub order_sequence_number: String,
    pub side: Side,
    pub order_type: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub conditional_kind: Option<String>,
    pub price_ticks: String,
    pub price_usd: String,
    pub size_remaining_lots: String,
    pub initial_size_lots: String,
    pub reduce_only: bool,
    #[serde(default)]
    pub is_stop_loss: bool,
    /// Client-assigned scale set id (1-127; historical rows may carry legacy
    /// ids >= 128) when the order was placed as part of a scale (ladder)
    /// order batch.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scale_set_id: Option<u8>,
    pub status: String,
}

// ============================================================================
// Spline Types
// ============================================================================

/// Spline snapshot grouped by market symbol.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TraderStateSplineSnapshot {
    pub symbol: String,
    #[serde(flatten)]
    pub spline: TraderStateSplineRow,
}

/// Spline row containing the spline parameters and fill state.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TraderStateSplineRow {
    pub mid_price_ticks: String,
    pub bid_filled_amount_lots: String,
    pub ask_filled_amount_lots: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub bid_regions: Vec<TraderStateTickRegion>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub ask_regions: Vec<TraderStateTickRegion>,
}

/// Tick region for spline configuration.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TraderStateTickRegion {
    pub start_price_ticks: String,
    pub end_price_ticks: String,
    pub density_lots_per_tick: String,
    pub total_size_lots: String,
    pub filled_size_lots: String,
}

/// Spline delta for row-level changes.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TraderStateSplineDelta {
    pub symbol: String,
    pub change: TraderStateRowChangeKind,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub spline: Option<TraderStateSplineRow>,
}

/// Trade history row generated from PnL events.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TradeHistoryDelta {
    pub signature: String,
    /// Deterministic UUID v3 derived from the raw fill coordinates.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fill_id: Option<String>,
    /// Opaque identifier shared by fills from the same parent TWAP order.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_twap_id: Option<String>,
    pub timestamp: u64,
    pub slot: i64,
    pub slot_index: i32,
    pub instruction_index: i32,
    pub event_index: i32,
    pub market: String,
    pub instruction_type: String,
    pub trade_type: String,
    pub base_qty_before: String,
    pub base_qty_after: String,
    pub size: String,
    pub liquidity: String,
    pub price: String,
    pub fee: String,
    pub realized_pnl: String,
}

/// Order history row generated from market order packets.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct OrderHistoryDelta {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_order_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_order_type: Option<String>,
    pub timestamp: u64,
    pub slot: u64,
    pub slot_index: u32,
    pub instruction_index: u32,
    pub event_index: u32,
    pub market: String,
    pub instruction_type: String,
    pub order_type: String,
    pub status: String,
    pub size: String,
    pub price: String,
    pub filled_size: String,
}

// ============================================================================
// Capabilities Types
// ============================================================================

/// Withdrawal cooldown status for a trader PDA.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CooldownStatus {
    pub last_deposit_slot: u64,
    pub cooldown_period_in_slots: u64,
}

/// Trader capability flags and derived views.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TraderStateCapabilities {
    /// Raw capability flags as a bitmask integer.
    pub flags: u16,
    /// Activity state as a string (e.g., "active", "reduceOnly",
    /// "liquidatable").
    pub state: String,
    /// Capability access levels for various actions.
    pub capabilities: TraderCapabilitiesView,
}

/// Human-readable capabilities derived from flags.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TraderCapabilitiesView {
    pub place_limit_order: CapabilityAccess,
    pub place_market_order: CapabilityAccess,
    pub risk_increasing_trade: CapabilityAccess,
    pub risk_reducing_trade: CapabilityAccess,
    pub deposit_collateral: CapabilityAccess,
    pub withdraw_collateral: CapabilityAccess,
}

/// Capability access levels.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CapabilityAccess {
    #[serde(default)]
    pub immediate: bool,
    #[serde(default)]
    pub via_cold_activation: bool,
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn websocket_subaccount_snapshot_omits_http_only_margin() {
        let subaccount: TraderStateSubaccountSnapshot = serde_json::from_value(json!({
            "subaccountIndex": 0,
            "sequence": 1,
            "collateral": "1000"
        }))
        .unwrap();

        assert_eq!(subaccount.margin, None);
        assert_eq!(subaccount.margin_error, None);
        let serialized = serde_json::to_value(subaccount).unwrap();
        assert!(serialized.get("margin").is_none());
        assert!(serialized.get("marginError").is_none());
    }

    #[test]
    fn margin_failure_round_trips_without_a_margin_payload() {
        let subaccount: TraderStateSubaccountSnapshot = serde_json::from_value(json!({
            "subaccountIndex": 3,
            "sequence": 11,
            "collateral": "250",
            "marginError": "margin_unavailable"
        }))
        .unwrap();

        assert_eq!(subaccount.margin, None);
        assert_eq!(
            subaccount.margin_error.as_deref(),
            Some("margin_unavailable")
        );
        let serialized = serde_json::to_value(subaccount).unwrap();
        assert!(serialized.get("margin").is_none());
        assert_eq!(serialized["marginError"], "margin_unavailable");
    }

    #[test]
    fn unknown_escrow_actions_do_not_drop_known_trader_deltas() {
        let message: TraderStateServerMessage = serde_json::from_value(json!({
            "authority": "authority", "traderPdaIndex": 0, "slot": 11,
            "messageType": "delta",
            "deltas": [{
                "subaccountIndex": 0, "sequence": 2, "collateral": "105",
                "futureDeltaField": {"value": "200"},
                "escrowRequests": [{
                    "sequenceNumber": "7", "senderAuthority": "sender",
                    "senderPdaIndex": 0, "senderSubaccountIndex": 0,
                    "expirationOffset": null, "initialSlot": "10", "expirationSlot": null,
                    "actions": [
                        {"kind": "futureEscrowAction", "amount": "200"},
                        {"kind": "cash", "amount": "5"}
                    ]
                }]
            }]
        }))
        .unwrap();
        let TraderStatePayload::Delta(delta) = message.content else {
            panic!("expected a trader delta");
        };
        assert_eq!(delta.deltas[0].sequence, 2);
        assert_eq!(delta.deltas[0].collateral, "105");
        assert_eq!(
            delta.deltas[0].escrow_requests.as_ref().unwrap()[0].actions,
            vec![
                TraderStateEscrowAction::Unknown,
                TraderStateEscrowAction::Cash { amount: 5.into() }
            ]
        );
    }

    #[test]
    fn malformed_known_escrow_actions_are_not_treated_as_unknown() {
        for action in [
            json!({"kind": "cash"}),
            json!({"kind": "lockedDeposit", "amount": {}}),
            json!({"kind": 123, "amount": 5}),
            json!({"amount": 5}),
            json!(null),
        ] {
            assert!(serde_json::from_value::<TraderStateEscrowAction>(action).is_err());
        }
    }

    #[test]
    fn test_deserialize_trader_state_snapshot() {
        let json = r#"{
            "authority": "ABC123",
            "traderPdaIndex": 0,
            "slot": 12345,
            "messageType": "snapshot",
            "version": 1,
            "capabilities": {
                "flags": 63,
                "state": "active",
                "capabilities": {
                    "placeLimitOrder": {"immediate": true},
                    "placeMarketOrder": {"immediate": true},
                    "riskIncreasingTrade": {"immediate": true},
                    "riskReducingTrade": {"immediate": true},
                    "depositCollateral": {"immediate": true},
                    "withdrawCollateral": {"immediate": true}
                }
            },
            "makerFeeOverrideMultiplier": 1.0,
            "takerFeeOverrideMultiplier": 1.0,
            "subaccounts": []
        }"#;

        let msg: TraderStateServerMessage = serde_json::from_str(json).unwrap();
        assert_eq!(msg.authority, "ABC123");
        assert_eq!(msg.slot, 12345);
        assert!(matches!(msg.content, TraderStatePayload::Snapshot(_)));
    }

    #[test]
    fn locked_deposit_amounts_preserve_u64_precision_and_reject_invalid_input() {
        let value = json!({ "lockedQuoteLots": "18446744073709551615", "consumedQuoteLots": "9007199254740993" });
        let lock: TraderStateLockedDeposit = serde_json::from_value(value.clone()).unwrap();
        assert_eq!(lock.locked_quote_lots.into_inner(), u64::MAX);
        assert_eq!(lock.consumed_quote_lots.into_inner(), 9_007_199_254_740_993);
        assert_eq!(serde_json::to_value(lock).unwrap(), value);
        for invalid in ["-1", "18446744073709551616", "invalid"] {
            assert!(
                serde_json::from_value::<TraderStateLockedDeposit>(json!({
                    "lockedQuoteLots": invalid, "consumedQuoteLots": "0"
                }))
                .is_err()
            );
        }
    }

    #[test]
    fn test_deserialize_trader_state_delta_trade_history_fill_id() {
        let json = json!({
            "authority": "ABC123",
            "traderPdaIndex": 0,
            "slot": 12346,
            "messageType": "delta",
            "deltas": [{
                "subaccountIndex": 0,
                "sequence": 101,
                "collateral": "1000",
                "positions": [],
                "orders": [],
                "splines": [],
                "tradeHistory": [{
                    "signature": "test_signature",
                    "fillId": "43148c7f-1389-34f5-99f0-c7296f5858c2",
                    "timestamp": 1000,
                    "slot": 100,
                    "slotIndex": 1,
                    "instructionIndex": 2,
                    "eventIndex": 3,
                    "market": "SOL-PERP",
                    "instructionType": "PlaceMarketOrder",
                    "tradeType": "market",
                    "baseQtyBefore": "0",
                    "baseQtyAfter": "1",
                    "size": "1",
                    "liquidity": "taker",
                    "price": "150",
                    "fee": "0.1",
                    "realizedPnl": "1"
                }],
                "orderHistory": []
            }]
        });

        let msg: TraderStateServerMessage = serde_json::from_value(json).unwrap();

        let TraderStatePayload::Delta(delta) = msg.content else {
            panic!("expected delta payload");
        };

        assert_eq!(
            delta.deltas[0].trade_history[0].fill_id,
            Some("43148c7f-1389-34f5-99f0-c7296f5858c2".to_string())
        );
    }

    #[test]
    fn test_deserialize_trade_history_delta_parent_twap_id() {
        let mut json = json!({
            "signature": "test_signature",
            "timestamp": 1000,
            "slot": 100,
            "slotIndex": 1,
            "instructionIndex": 2,
            "eventIndex": 3,
            "market": "SOL-PERP",
            "instructionType": "PlaceMarketOrder",
            "tradeType": "market",
            "baseQtyBefore": "0",
            "baseQtyAfter": "1",
            "size": "1",
            "liquidity": "taker",
            "price": "150",
            "fee": "0.1",
            "realizedPnl": "1",
            "parentTwapId": "twap-account:42"
        });

        let delta: TradeHistoryDelta = serde_json::from_value(json.clone()).unwrap();
        assert_eq!(delta.parent_twap_id.as_deref(), Some("twap-account:42"));

        json.as_object_mut().unwrap().remove("parentTwapId");
        let delta: TradeHistoryDelta = serde_json::from_value(json).unwrap();
        assert_eq!(delta.parent_twap_id, None);
    }

    #[test]
    fn order_history_delta_preserves_optional_parent_attribution() {
        let mut payload = json!({
            "timestamp": 1000,
            "slot": 100,
            "slotIndex": 1,
            "instructionIndex": 2,
            "eventIndex": 3,
            "market": "SOL",
            "instructionType": "ExecuteTwapOrder",
            "orderType": "market",
            "status": "filled",
            "size": "1",
            "price": "150",
            "filledSize": "1",
            "parentOrderId": "twap-account:42",
            "parentOrderType": "twap"
        });

        for absent_fields in [
            &[][..],
            &["parentOrderId"][..],
            &["parentOrderId", "parentOrderType"][..],
        ] {
            for field in absent_fields {
                payload.as_object_mut().unwrap().remove(*field);
            }

            let delta: OrderHistoryDelta = serde_json::from_value(payload.clone()).unwrap();
            let serialized = serde_json::to_value(delta).unwrap();

            assert_eq!(serialized["parentOrderId"], payload["parentOrderId"]);
            assert_eq!(serialized["parentOrderType"], payload["parentOrderType"]);
        }
    }
}
