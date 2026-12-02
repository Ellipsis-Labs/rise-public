//! WebSocket protocol types for Phoenix API.
//!
//! These types handle subscription management, client/server message
//! envelopes, and error responses.

use std::collections::HashMap;

use serde::{Deserialize, Serialize};

use crate::candles::{CandleData, Timeframe};
use crate::exchange::SpotOraclePriceView;
use crate::exchange_ws::{ExchangeMessage, ExchangeSnapshotEncoding};
use crate::js_safe_ints::JsSafeU64;
use crate::market::{L2BookUpdate, L2Orderbook, MarketStatsUpdate};
use crate::trader::TraderStateServerMessage;
use crate::trades::{TradesMessage, TradesSubscriptionRequest};

// ============================================================================
// Subscription Types
// ============================================================================

/// Subscription request for the funding-rate channel.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Hash)]
#[serde(rename_all = "camelCase")]
pub struct FundingRateSubscriptionRequest {
    /// Market symbol (e.g., "SOL" or "BTC")
    pub symbol: String,
}

/// Subscription request for the orderbook channel.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Hash)]
#[serde(rename_all = "camelCase")]
pub struct OrderbookSubscriptionRequest {
    /// Market symbol (e.g., "SOL" or "BTC")
    pub symbol: String,
    /// Opt in to receive the full orderbook during commodities after-hours,
    /// bypassing the tradeable execution price band filter. Filtered and
    /// unfiltered subscribers receive independent snapshot streams.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bypass_execution_band: Option<bool>,
}

/// Subscription request for the l2Book channel.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Hash)]
#[serde(rename_all = "camelCase")]
pub struct L2OrderbookSubscriptionRequest {
    /// Market symbol (e.g., "SOL" or "BTC")
    pub coin: String,
    /// Opt in to receive the full orderbook during commodities after-hours,
    /// bypassing the tradeable execution price band filter. Filtered and
    /// unfiltered subscribers receive independent snapshot streams.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bypass_execution_band: Option<bool>,
}

/// Subscription request for the markPrice channel.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Hash)]
#[serde(rename_all = "camelCase")]
pub struct MarkPriceSubscriptionRequest {
    /// Market symbol (e.g., "SOL" or "BTC")
    pub symbol: String,
}

/// Subscription request for the fills channel.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Hash)]
#[serde(rename_all = "camelCase")]
pub struct FillsSubscriptionRequest {
    /// Market symbol to filter fills (e.g., "SOL"); `None` receives every
    /// market.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub market_symbol: Option<String>,
}

/// Subscription request for the trader-state channel.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Hash)]
#[serde(rename_all = "camelCase")]
pub struct TraderStateSubscriptionRequest {
    pub authority: String,
    pub trader_pda_index: u8,
}

/// Subscription request for the market channel.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Hash)]
#[serde(rename_all = "camelCase")]
pub struct MarketSubscriptionRequest {
    /// Market symbol (e.g., "SOL" or "BTC")
    pub symbol: String,
}

/// Subscription request for batched market statistics.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Hash)]
#[serde(rename_all = "camelCase")]
pub struct MarketStatsV2SubscriptionRequest {
    /// Canonical market symbols to include. Omit to subscribe to all markets.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub symbols: Option<Vec<String>>,
}

/// Subscription request for the candles channel.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Hash)]
#[serde(rename_all = "camelCase")]
pub struct CandlesSubscriptionRequest {
    pub symbol: String,
    pub timeframe: Timeframe,
}

/// Subscription request for the exchange snapshot/delta channel.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq, Hash)]
#[serde(rename_all = "camelCase")]
pub struct ExchangeSubscriptionRequest {
    /// Snapshot encoding. When omitted, the server defaults to
    /// `base64+zstd`; clients that cannot decode zstd should request
    /// [`ExchangeSnapshotEncoding::Json`] explicitly.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub encoding: Option<ExchangeSnapshotEncoding>,
}

/// Subscription request from client.
#[derive(Debug, Clone, Serialize, Deserialize, Hash, Eq, PartialEq)]
#[serde(tag = "channel")]
pub enum SubscriptionRequest {
    #[serde(rename = "allMids")]
    AllMids,
    #[serde(rename = "fundingRate")]
    FundingRate(FundingRateSubscriptionRequest),
    #[serde(rename = "orderbook")]
    Orderbook(OrderbookSubscriptionRequest),
    #[serde(rename = "l2Book")]
    L2Book(L2OrderbookSubscriptionRequest),
    #[serde(rename = "markPrice")]
    MarkPrice(MarkPriceSubscriptionRequest),
    #[serde(rename = "fills")]
    Fills(FillsSubscriptionRequest),
    #[serde(rename = "traderState")]
    TraderState(TraderStateSubscriptionRequest),
    #[serde(rename = "market")]
    Market(MarketSubscriptionRequest),
    #[serde(rename = "marketStatsV2")]
    MarketStatsV2(MarketStatsV2SubscriptionRequest),
    #[serde(rename = "spotCollateralStats")]
    SpotCollateralStats,
    #[serde(rename = "trades")]
    Trades(TradesSubscriptionRequest),
    #[serde(rename = "candles")]
    Candles(CandlesSubscriptionRequest),
    #[serde(rename = "exchange")]
    Exchange(ExchangeSubscriptionRequest),
    /// Other subscription types exist but are not used by this SDK.
    #[serde(other)]
    Other,
}

// ============================================================================
// Client Messages
// ============================================================================

/// WebSocket message types from client to server.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", tag = "type")]
pub enum ClientMessage {
    #[serde(rename = "subscribe")]
    Subscribe { subscription: SubscriptionRequest },
    #[serde(rename = "unsubscribe")]
    Unsubscribe { subscription: SubscriptionRequest },
}

// ============================================================================
// Server Messages
// ============================================================================

/// Mid price snapshot for all markets.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AllMidsData {
    pub mids: HashMap<String, f64>,
    pub slot: u64,
    pub slot_index: u32,
}

/// Funding rate update for a market.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FundingRateMessage {
    pub symbol: String,
    pub funding: f64,
}

/// One market's statistics in a V2 batch.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct MarketStatsV2Data {
    /// Cumulative funding in signed quote lots per base lot, as a decimal
    /// integer.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cumulative_funding_quote_lots_per_base_lot: Option<String>,
    pub symbol: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub display_name: Option<String>,
    /// Unix timestamp in seconds.
    pub timestamp: u64,
    pub open_interest: f64,
    pub mark_price: f64,
    /// Current orderbook midpoint. Omitted when the orderbook has no midpoint.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mid_price: Option<f64>,
    pub oracle_price: f64,
    /// Oldest slot in the newest quorum of oracle updates behind
    /// `oraclePrice`; its age is the batch `slot` minus this, in slots.
    /// Omitted until the market has a full oracle quorum.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub oracle_price_slot: Option<u64>,
    /// Last slot in which `markPrice` was updated on-chain; its age is
    /// the batch `slot` minus this, in slots. Omitted once the
    /// market is closed and `markPrice` is final.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mark_price_slot: Option<u64>,
    pub prev_day_mark_price: f64,
    pub day_volume_usd: f64,
    pub day_volume_base: f64,
    pub current_funding_rate: f64,
    pub eight_hour_funding_rate: f64,
    pub annualized_funding_rate: f64,
}

impl MarketStatsV2Data {
    fn legacy_market_stats_update(&self) -> MarketStatsUpdate {
        MarketStatsUpdate {
            cumulative_funding_quote_lots_per_base_lot: self
                .cumulative_funding_quote_lots_per_base_lot
                .clone(),
            symbol: self.symbol.clone(),
            open_interest: self.open_interest,
            mark_price: self.mark_price,
            mid_price: self.mid_price,
            oracle_price: self.oracle_price,
            prev_day_mark_price: self.prev_day_mark_price,
            day_volume_usd: self.day_volume_usd,
            funding_rate: self.current_funding_rate,
        }
    }
}

/// Batched market statistics from one server refresh cycle.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct MarketStatsV2Update {
    /// Canonical subscription filter. Omitted for an all-markets subscription.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub symbols: Option<Vec<String>>,
    /// Latest chain slot the server had processed when this batch was sent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub slot: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub slot_index: Option<u32>,
    pub stats: Vec<MarketStatsV2Data>,
}

impl MarketStatsV2Update {
    /// Adapt a one-symbol V2 batch to the legacy `market` update shape.
    ///
    /// Returns `None` unless the batch is filtered to exactly one symbol and
    /// carries an entry for it. An entry without a midpoint adapts to
    /// `mid_price: None`.
    pub fn legacy_market_stats_update(&self) -> Option<MarketStatsUpdate> {
        let [symbol] = self.symbols.as_deref()? else {
            return None;
        };
        self.stats
            .iter()
            .find(|update| update.symbol == *symbol)
            .map(MarketStatsV2Data::legacy_market_stats_update)
    }
}

/// Live dynamic state for one active spot collateral asset in a
/// `spotCollateralStats` batch.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SpotCollateralStatsData {
    pub asset_index: i64,
    pub symbol: String,
    pub decimals: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub perp_asset_index: Option<u32>,
    pub max_global_balance: JsSafeU64,
    pub curr_global_balance: JsSafeU64,
    pub remaining_global_balance: JsSafeU64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub oracle_price: Option<SpotOraclePriceView>,
}

impl SpotCollateralStatsData {
    /// Convert a native-unit amount of this asset to UI units using `decimals`.
    pub fn native_to_ui(&self, amount: u64) -> f64 {
        amount as f64 / 10f64.powi(self.decimals as i32)
    }

    /// Max global balance in UI units.
    pub fn max_global_balance_ui(&self) -> f64 {
        self.native_to_ui(self.max_global_balance.into_inner())
    }

    /// Current global balance in UI units.
    pub fn curr_global_balance_ui(&self) -> f64 {
        self.native_to_ui(self.curr_global_balance.into_inner())
    }

    /// Remaining global balance capacity in UI units.
    pub fn remaining_global_balance_ui(&self) -> f64 {
        self.native_to_ui(self.remaining_global_balance.into_inner())
    }

    /// Standalone oracle price in USD, when present.
    pub fn oracle_price_usd(&self) -> Option<f64> {
        self.oracle_price
            .as_ref()
            .map(SpotOraclePriceView::price_usd)
    }
}

/// One parameter transition observed on a spot collateral asset between ticks.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "field", rename_all = "camelCase")]
pub enum SpotCollateralParamChange {
    IsActive {
        before: bool,
        after: bool,
    },
    PerpAssetIndex {
        before: Option<u32>,
        after: Option<u32>,
    },
    MaxPerTraderBalance {
        before: JsSafeU64,
        after: JsSafeU64,
    },
    MaxGlobalBalance {
        before: JsSafeU64,
        after: JsSafeU64,
    },
    MinMarginDiscountBps {
        before: u32,
        after: u32,
    },
    MaxMarginDiscountBps {
        before: u32,
        after: u32,
    },
    MaxLiquidationDiscountBps {
        before: u32,
        after: u32,
    },
    MinLiquidationSlippageBps {
        before: u32,
        after: u32,
    },
    MaxLiquidationSize {
        before: JsSafeU64,
        after: JsSafeU64,
    },
    StaleThresholdSlots {
        before: Option<JsSafeU64>,
        after: Option<JsSafeU64>,
    },
    HardStaleMultiplier {
        before: Option<u8>,
        after: Option<u8>,
    },
    TickSize {
        before: Option<JsSafeU64>,
        after: Option<JsSafeU64>,
    },
    BaseLotDecimals {
        before: Option<i8>,
        after: Option<i8>,
    },
    /// Unknown parameter field added by a newer server version.
    #[serde(other)]
    Other,
}

/// Optional lifecycle or parameter-change events attached to a
/// `spotCollateralStats` batch.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum SpotCollateralStatsEvent {
    #[serde(rename_all = "camelCase")]
    AssetAdded {
        asset_index: i64,
        symbol: String,
        slot: u64,
        slot_index: u32,
    },
    #[serde(rename_all = "camelCase")]
    ParamsChanged {
        asset_index: i64,
        symbol: String,
        slot: u64,
        slot_index: u32,
        changes: Vec<SpotCollateralParamChange>,
    },
    /// Unknown event kind added by a newer server version.
    #[serde(other)]
    Other,
}

/// Batched spot collateral stats from one server refresh cycle.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SpotCollateralStatsUpdate {
    pub slot: u64,
    pub slot_index: u32,
    pub assets: Vec<SpotCollateralStatsData>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub events: Option<Vec<SpotCollateralStatsEvent>>,
}

/// L2 orderbook snapshot from the l2Book channel.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct L2BookMessage {
    pub coin: String,
    /// Unix timestamp in seconds.
    pub timestamp: u64,
    pub slot: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub slot_index: Option<u32>,
    pub bids: Vec<(f64, f64)>,
    pub asks: Vec<(f64, f64)>,
    /// True when the snapshot bypasses the commodities after-hours
    /// execution-price-band filter. Clients that subscribe to both
    /// modes for the same symbol use this to route messages.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub bypass_execution_band: bool,
}

impl From<&L2BookMessage> for L2BookUpdate {
    fn from(msg: &L2BookMessage) -> Self {
        Self {
            symbol: msg.coin.clone(),
            orderbook: L2Orderbook {
                bids: msg.bids.clone(),
                asks: msg.asks.clone(),
                mid: None,
            },
            bypass_execution_band: msg.bypass_execution_band,
        }
    }
}

/// Mark price update from the markPrice channel.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct MarkPriceUpdate {
    pub slot: u64,
    pub slot_index: u32,
    pub symbol: String,
    pub mark_price: f64,
}

/// A single fill from the fills channel.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FillRecord {
    pub market_symbol: String,
    pub base_qty: String,
    pub quote_qty: String,
    pub price: String,
    /// ISO 8601 datetime.
    pub timestamp: String,
    pub transaction_signature: String,
    pub instruction_type: String,
}

/// Batch of fills for one market from the fills channel.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FillsMessage {
    pub symbol: String,
    pub fills: Vec<FillRecord>,
}

/// WebSocket message types from server to client.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "channel")]
#[serde(rename_all = "camelCase")]
pub enum ServerMessage {
    #[serde(rename = "allMids")]
    AllMids(AllMidsData),
    #[serde(rename = "fundingRate")]
    FundingRate(FundingRateMessage),
    #[serde(rename = "orderbook")]
    Orderbook(L2BookUpdate),
    #[serde(rename = "l2Book")]
    L2Book(L2BookMessage),
    #[serde(rename = "markPrice")]
    MarkPrice(MarkPriceUpdate),
    #[serde(rename = "fills")]
    Fills(FillsMessage),
    #[serde(rename = "traderState")]
    TraderState(TraderStateServerMessage),
    #[serde(rename = "market")]
    Market(MarketStatsUpdate),
    #[serde(rename = "marketStatsV2")]
    MarketStatsV2(MarketStatsV2Update),
    #[serde(rename = "spotCollateralStats")]
    SpotCollateralStats(SpotCollateralStatsUpdate),
    #[serde(rename = "trades")]
    Trades(TradesMessage),
    #[serde(rename = "candle", alias = "candles")]
    Candles(CandleData),
    #[serde(rename = "exchange")]
    Exchange(ExchangeMessage),
    #[serde(rename = "error")]
    Error(ErrorMessage),
    #[serde(rename = "subscriptionStatus")]
    SubscriptionStatus(SubscriptionStatusMessage),
    /// Other message types exist but are not used by this SDK.
    #[serde(other)]
    Other,
}

/// Subscription confirmed message from server.
/// Expected format: `{"type":"subscriptionConfirmed","subscription":{...}}`
///
/// The Phoenix server never sends this frame; acknowledgements arrive as
/// [`ServerMessage::SubscriptionStatus`].
#[deprecated(note = "the server never sends this frame; use ServerMessage::SubscriptionStatus")]
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename = "subscriptionConfirmed")]
pub struct SubscriptionConfirmedMessage {
    pub subscription: SubscriptionRequest,
}

/// Subscription status message from server.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SubscriptionStatusMessage {
    pub status: String,
    pub subscription: SubscriptionRequest,
    pub client_id: String,
}

/// Subscription error message from server.
/// Expected format:
/// `{"type":"subscriptionError","subscription":{...},"code":"...","message":"..
/// ."}`
///
/// The Phoenix server never sends this frame; rejections arrive as
/// [`ServerMessage::Error`].
#[deprecated(note = "the server never sends this frame; use ServerMessage::Error")]
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename = "subscriptionError")]
pub struct SubscriptionErrorMessage {
    pub subscription: SubscriptionRequest,
    pub code: String,
    pub message: String,
}

/// Error message from server.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ErrorMessage {
    pub error: String,
    pub code: u16,
    /// The subscribe or unsubscribe request this error rejects, when the
    /// server echoes it. Absent for errors not tied to a subscription request
    /// and from servers that do not echo it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub subscription: Option<SubscriptionRequest>,
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::exchange_ws::{
        AuthoritySet, ExchangeDeltaMessage, ExchangeDeltaOp, ExchangeRunningState,
        ExchangeSnapshotMessage, ExchangeSnapshotReason, ExchangeStateSnapshot,
    };

    fn sample_exchange_state_snapshot() -> ExchangeStateSnapshot {
        ExchangeStateSnapshot {
            program_id: "program".to_string(),
            global_config: "global-config".to_string(),
            current_authorities: AuthoritySet {
                root_authority: "root".to_string(),
                risk_authority: "risk".to_string(),
                market_authority: "market".to_string(),
                oracle_authority: "oracle".to_string(),
                adl_authority: "adl".to_string(),
                cancel_authority: "cancel".to_string(),
                backstop_authority: "backstop".to_string(),
            },
            canonical_mint: "canonical".to_string(),
            usdc_mint: "usdc".to_string(),
            global_vault: "vault".to_string(),
            perp_asset_map: "perp-map".to_string(),
            global_trader_index: vec!["gti-0".to_string()],
            active_trader_buffer: vec!["atb-0".to_string()],
            withdraw_queue: "withdraw-queue".to_string(),
            pending_withdraw_throttle_replenishment: 0_u64.into(),
            exchange_status_bits: 129,
            exchange_status_features: vec!["initialized".to_string(), "active".to_string()],
            running_state: ExchangeRunningState::Active,
            active: true,
            gated: false,
            withdrawals_available: true,
        }
    }

    #[test]
    fn test_exchange_subscription_request_round_trip() {
        let msg = ClientMessage::Subscribe {
            subscription: SubscriptionRequest::Exchange(ExchangeSubscriptionRequest {
                encoding: Some(ExchangeSnapshotEncoding::Json),
            }),
        };

        let value = serde_json::to_value(&msg).unwrap();
        assert_eq!(value["type"], "subscribe");
        assert_eq!(value["subscription"]["channel"], "exchange");
        assert_eq!(value["subscription"]["encoding"], "json");

        let decoded: ClientMessage = serde_json::from_value(value).unwrap();
        let ClientMessage::Subscribe {
            subscription: SubscriptionRequest::Exchange(request),
        } = decoded
        else {
            panic!("Expected exchange subscribe message");
        };
        assert_eq!(request.encoding, Some(ExchangeSnapshotEncoding::Json));
    }

    #[test]
    fn test_exchange_subscription_request_omits_missing_encoding() {
        let subscription = SubscriptionRequest::Exchange(ExchangeSubscriptionRequest::default());

        let value = serde_json::to_value(&subscription).unwrap();
        assert_eq!(value["channel"], "exchange");
        assert!(value.get("encoding").is_none());

        let decoded: SubscriptionRequest =
            serde_json::from_value(serde_json::json!({ "channel": "exchange" })).unwrap();
        assert_eq!(decoded, subscription);
    }

    #[test]
    fn test_exchange_snapshot_server_message_round_trip() {
        let message = ServerMessage::Exchange(ExchangeMessage::Snapshot(Box::new(
            ExchangeSnapshotMessage {
                version: 1,
                sequence_number: 10u64.into(),
                slot: 42,
                slot_index: 7,
                reason: ExchangeSnapshotReason::Snapshot,
                exchange: sample_exchange_state_snapshot(),
                markets: Vec::new(),
                spot_collaterals: Vec::new(),
            },
        )));

        let value = serde_json::to_value(&message).unwrap();
        assert_eq!(value["channel"], "exchange");
        assert_eq!(value["messageType"], "snapshot");
        // JsSafeU64 serializes as a string for JS number-precision safety.
        assert_eq!(value["sequenceNumber"], "10");

        let decoded: ServerMessage = serde_json::from_value(value).unwrap();
        let ServerMessage::Exchange(ExchangeMessage::Snapshot(snapshot)) = decoded else {
            panic!("Expected exchange snapshot message");
        };
        assert_eq!(snapshot.sequence_number, 10u64);
        assert_eq!(snapshot.exchange.current_authorities.root_authority, "root");
    }

    #[test]
    fn test_exchange_delta_server_message_round_trip() {
        let message = ServerMessage::Exchange(ExchangeMessage::Delta(ExchangeDeltaMessage {
            version: 1,
            sequence_number: 11u64.into(),
            slot: 43,
            slot_index: 0,
            ops: vec![ExchangeDeltaOp::ExchangeKeysUpdated {
                exchange: sample_exchange_state_snapshot(),
            }],
        }));

        let value = serde_json::to_value(&message).unwrap();
        assert_eq!(value["channel"], "exchange");
        assert_eq!(value["messageType"], "delta");
        assert_eq!(value["ops"][0]["kind"], "exchangeKeysUpdated");

        let decoded: ServerMessage = serde_json::from_value(value).unwrap();
        let ServerMessage::Exchange(ExchangeMessage::Delta(delta)) = decoded else {
            panic!("Expected exchange delta message");
        };
        assert_eq!(delta.sequence_number, 11u64);
        assert!(matches!(
            delta.ops.as_slice(),
            [ExchangeDeltaOp::ExchangeKeysUpdated { .. }]
        ));
    }

    #[test]
    fn test_deserialize_client_message() {
        let json = r#"{
            "type": "subscribe",
            "subscription": {
                "channel": "traderState",
                "authority": "ABC123",
                "traderPdaIndex": 0
            }
        }"#;

        let msg: ClientMessage = serde_json::from_str(json).unwrap();
        assert!(matches!(msg, ClientMessage::Subscribe { .. }));
    }

    #[test]
    fn test_serialize_client_message() {
        let msg = ClientMessage::Subscribe {
            subscription: SubscriptionRequest::TraderState(TraderStateSubscriptionRequest {
                authority: "ABC123".to_string(),
                trader_pda_index: 0,
            }),
        };

        let json = serde_json::to_string(&msg).unwrap();
        assert!(json.contains("subscribe"));
        assert!(json.contains("traderState"));
    }

    #[test]
    fn test_deserialize_subscription_status_message() {
        let json = r#"{
            "channel": "subscriptionStatus",
            "status": "subscribed",
            "clientId": "client-1",
            "subscription": {
                "channel": "traderState",
                "authority": "ABC123",
                "traderPdaIndex": 0
            }
        }"#;

        let msg: ServerMessage = serde_json::from_str(json).unwrap();
        let ServerMessage::SubscriptionStatus(status) = msg else {
            panic!("Expected subscriptionStatus message");
        };
        assert_eq!(status.status, "subscribed");
        assert_eq!(status.client_id, "client-1");
        assert!(matches!(
            status.subscription,
            SubscriptionRequest::TraderState(TraderStateSubscriptionRequest {
                trader_pda_index: 0,
                ..
            })
        ));
    }

    #[test]
    fn test_orderbook_subscription_request() {
        let msg = ClientMessage::Subscribe {
            subscription: SubscriptionRequest::Orderbook(OrderbookSubscriptionRequest {
                symbol: "SOL".to_string(),
                bypass_execution_band: None,
            }),
        };

        let json = serde_json::to_string(&msg).unwrap();
        assert!(json.contains("subscribe"));
        assert!(json.contains("orderbook"));
        assert!(json.contains("SOL"));
    }

    #[test]
    fn test_deserialize_orderbook_server_message() {
        let json = r#"{
            "channel": "orderbook",
            "symbol": "SOL",
            "orderbook": {
                "bids": [[150.25, 100.0], [150.20, 200.0]],
                "asks": [[150.30, 150.0], [150.35, 250.0]],
                "mid": 150.275
            }
        }"#;

        let msg: ServerMessage = serde_json::from_str(json).unwrap();
        if let ServerMessage::Orderbook(update) = msg {
            assert_eq!(update.symbol, "SOL");
            assert_eq!(update.orderbook.bids.len(), 2);
            assert_eq!(update.orderbook.asks.len(), 2);
            assert_eq!(update.orderbook.mid, Some(150.275));
        } else {
            panic!("Expected Orderbook message");
        }
    }

    #[test]
    fn test_l2_book_mark_price_and_fills_subscription_requests() {
        let l2_book = SubscriptionRequest::L2Book(L2OrderbookSubscriptionRequest {
            coin: "SOL".to_string(),
            bypass_execution_band: Some(true),
        });
        assert_eq!(
            serde_json::to_value(l2_book).unwrap(),
            serde_json::json!({
                "channel": "l2Book",
                "coin": "SOL",
                "bypassExecutionBand": true
            })
        );
        let mark_price = SubscriptionRequest::MarkPrice(MarkPriceSubscriptionRequest {
            symbol: "SOL".to_string(),
        });
        assert_eq!(
            serde_json::to_value(mark_price).unwrap(),
            serde_json::json!({ "channel": "markPrice", "symbol": "SOL" })
        );
        let fills = SubscriptionRequest::Fills(FillsSubscriptionRequest {
            market_symbol: Some("SOL".to_string()),
        });
        assert_eq!(
            serde_json::to_value(fills).unwrap(),
            serde_json::json!({ "channel": "fills", "marketSymbol": "SOL" })
        );
        let all_fills = SubscriptionRequest::Fills(FillsSubscriptionRequest {
            market_symbol: None,
        });
        assert_eq!(
            serde_json::to_value(all_fills).unwrap(),
            serde_json::json!({ "channel": "fills" })
        );
    }

    #[test]
    fn test_deserialize_funding_rate_server_message() {
        let json = r#"{
            "channel": "fundingRate",
            "symbol": "SOL",
            "funding": 0.0125
        }"#;

        let msg: ServerMessage = serde_json::from_str(json).unwrap();
        if let ServerMessage::FundingRate(update) = msg {
            assert_eq!(update.symbol, "SOL");
            assert_eq!(update.funding, 0.0125);
        } else {
            panic!("Expected FundingRate message");
        }
    }

    #[test]
    fn test_deserialize_trades_server_message() {
        let json = r#"{
            "channel": "trades",
            "symbol": "SOL",
            "trades": [{
                "slot": "123456789",
                "slotIndex": 5,
                "timestamp": "1775578550",
                "symbol": "SOL",
                "taker": "ABC123pubkey",
                "tradeSequenceNumber": "100",
                "side": "bid",
                "baseLotsFilled": "1000",
                "quoteLotsFilled": "150000",
                "feeInQuoteLots": "30",
                "baseAmount": 10.0,
                "quoteAmount": 1500.0,
                "numFills": 2
            }]
        }"#;

        let msg: ServerMessage = serde_json::from_str(json).unwrap();
        if let ServerMessage::Trades(update) = msg {
            assert_eq!(update.symbol, "SOL");
            assert_eq!(update.trades.len(), 1);
        } else {
            panic!("Expected Trades message");
        }
    }

    #[test]
    fn test_serialize_candles_subscription_request() {
        let req = CandlesSubscriptionRequest {
            symbol: "SOL".to_string(),
            timeframe: Timeframe::Minute1,
        };

        let json = serde_json::to_string(&req).unwrap();
        assert!(json.contains("\"symbol\":\"SOL\""));
        assert!(json.contains("\"timeframe\":\"1m\""));
    }

    #[test]
    fn test_deserialize_candle_server_message() {
        let json = r#"{
            "channel": "candle",
            "symbol": "SOL",
            "timeframe": "1m",
            "candle": {
                "time": 1776801600,
                "open": 85.0,
                "high": 85.5,
                "low": 84.9,
                "close": 85.2
            }
        }"#;

        let msg: ServerMessage = serde_json::from_str(json).unwrap();
        if let ServerMessage::Candles(update) = msg {
            assert_eq!(update.symbol, "SOL");
            assert_eq!(update.timeframe, "1m");
            assert_eq!(update.candle.close, 85.2);
        } else {
            panic!("Expected Candles message");
        }
    }

    #[test]
    fn test_market_stats_v2_wire_contract() {
        let all =
            SubscriptionRequest::MarketStatsV2(MarketStatsV2SubscriptionRequest { symbols: None });
        assert_eq!(
            serde_json::to_value(all).unwrap(),
            serde_json::json!({ "channel": "marketStatsV2" })
        );

        let filtered = SubscriptionRequest::MarketStatsV2(MarketStatsV2SubscriptionRequest {
            symbols: Some(vec!["BTC-PERP".to_string(), "SOL-PERP".to_string()]),
        });
        assert_eq!(
            serde_json::to_value(filtered).unwrap(),
            serde_json::json!({
                "channel": "marketStatsV2",
                "symbols": ["BTC-PERP", "SOL-PERP"]
            })
        );

        let message: ServerMessage = serde_json::from_value(serde_json::json!({
            "channel": "marketStatsV2",
            "symbols": ["SOL-PERP"],
            "slot": 100,
            "slotIndex": 3,
            "stats": [{
                "symbol": "SOL-PERP",
                "timestamp": 1,
                "openInterest": 2.0,
                "markPrice": 3.0,
                "midPrice": 3.5,
                "oraclePrice": 4.0,
                "oraclePriceSlot": 98,
                "prevDayMarkPrice": 5.0,
                "dayVolumeUsd": 6.0,
                "dayVolumeBase": 7.0,
                "currentFundingRate": 8.0,
                "eightHourFundingRate": 9.0,
                "annualizedFundingRate": 10.0
            }]
        }))
        .unwrap();
        let ServerMessage::MarketStatsV2(message) = message else {
            panic!("expected MarketStatsV2 message");
        };
        assert_eq!(message.symbols, Some(vec!["SOL-PERP".to_string()]));
        assert_eq!(message.stats[0].mark_price, 3.0);
        assert_eq!(message.stats[0].mid_price, Some(3.5));
        assert_eq!(message.slot, Some(100));
        assert_eq!(message.slot_index, Some(3));
        assert_eq!(message.stats[0].oracle_price_slot, Some(98));
        assert_eq!(message.stats[0].mark_price_slot, None);
        assert_eq!(
            message.stats[0].cumulative_funding_quote_lots_per_base_lot,
            None
        );
        let mut enriched = message;
        enriched.stats[0].cumulative_funding_quote_lots_per_base_lot =
            Some("-9007199254740993".to_string());
        let wire = serde_json::to_value(&enriched).unwrap();
        assert_eq!(
            wire["stats"][0]["cumulativeFundingQuoteLotsPerBaseLot"],
            "-9007199254740993"
        );
        assert!(wire["stats"][0].get("slot").is_none());
        assert!(wire["stats"][0].get("slotIndex").is_none());
        let decoded: MarketStatsV2Update = serde_json::from_value(wire).unwrap();
        let legacy = decoded.legacy_market_stats_update().unwrap();
        assert_eq!(
            legacy.cumulative_funding_quote_lots_per_base_lot.as_deref(),
            Some("-9007199254740993")
        );
        let legacy_wire = serde_json::to_value(&legacy).unwrap();
        assert!(legacy_wire.get("slot").is_none());
        assert!(legacy_wire.get("slotIndex").is_none());
        let legacy_decoded: MarketStatsUpdate = serde_json::from_value(legacy_wire).unwrap();
        assert_eq!(
            legacy_decoded.cumulative_funding_quote_lots_per_base_lot,
            legacy.cumulative_funding_quote_lots_per_base_lot
        );
    }

    #[test]
    fn error_message_accepts_frames_with_and_without_echo() {
        let ServerMessage::Error(plain) =
            serde_json::from_str(r#"{"channel":"error","error":"bad","code":400}"#).unwrap()
        else {
            panic!("expected error message");
        };
        assert_eq!(plain.subscription, None);
        assert!(
            serde_json::to_value(&plain)
                .unwrap()
                .get("subscription")
                .is_none()
        );

        let ServerMessage::Error(echoed) = serde_json::from_str(
            r#"{"channel":"error","error":"bad","code":403,"subscription":{"channel":"traderState","authority":"A","traderPdaIndex":1}}"#,
        )
        .unwrap() else {
            panic!("expected error message");
        };
        assert_eq!(
            echoed.subscription,
            Some(SubscriptionRequest::TraderState(
                TraderStateSubscriptionRequest {
                    authority: "A".to_string(),
                    trader_pda_index: 1,
                }
            ))
        );
    }

    #[test]
    fn market_stats_v2_legacy_adapter_keeps_entries_without_mid() {
        let update: MarketStatsV2Update = serde_json::from_value(serde_json::json!({
            "symbols": ["SOL"],
            "stats": [{
                "symbol": "SOL",
                "timestamp": 1,
                "openInterest": 2.0,
                "markPrice": 3.0,
                "oraclePrice": 4.0,
                "prevDayMarkPrice": 5.0,
                "dayVolumeUsd": 6.0,
                "dayVolumeBase": 7.0,
                "currentFundingRate": 8.0,
                "eightHourFundingRate": 9.0,
                "annualizedFundingRate": 10.0
            }]
        }))
        .unwrap();
        let legacy = update
            .legacy_market_stats_update()
            .expect("entry without mid should adapt");
        assert_eq!(legacy.mid_price, None);
        assert_eq!(legacy.mark_price, 3.0);
    }

    #[test]
    fn spot_collateral_stats_deserializes_known_and_future_events() {
        let message: ServerMessage = serde_json::from_value(serde_json::json!({
            "channel": "spotCollateralStats",
            "slot": 382910445,
            "slotIndex": 12,
            "assets": [{
                "assetIndex": 4294836225i64,
                "symbol": "JitoSOL",
                "decimals": 9,
                "maxGlobalBalance": "10000000000000",
                "currGlobalBalance": "2500000000000",
                "remainingGlobalBalance": "7500000000000",
                "oraclePrice": {
                    "ticks": "185420000",
                    "tickSize": "1",
                    "baseLotDecimals": 0,
                    "lastUpdateSlot": 382910440,
                    "lastUpdateTimestamp": 1733068800,
                    "staleThresholdSlots": 150,
                    "hardStaleMultiplier": 10
                }
            }],
            "events": [
                {
                    "kind": "paramsChanged",
                    "assetIndex": 4294836225i64,
                    "symbol": "JitoSOL",
                    "slot": 382910445,
                    "slotIndex": 12,
                    "changes": [
                        { "field": "maxGlobalBalance", "before": "5000000000000", "after": "10000000000000" },
                        { "field": "futureParamField", "before": 1, "after": 2 }
                    ]
                },
                {
                    "kind": "futureEventKind",
                    "assetIndex": 4294836225i64
                }
            ]
        }))
        .unwrap();

        let ServerMessage::SpotCollateralStats(update) = message else {
            panic!("expected SpotCollateralStats message");
        };
        assert_eq!(update.slot, 382910445);
        assert_eq!(update.slot_index, 12);
        assert_eq!(update.assets.len(), 1);
        assert_eq!(update.assets[0].symbol, "JitoSOL");
        assert_eq!(update.assets[0].decimals, 9);
        assert_eq!(update.assets[0].max_global_balance_ui(), 10_000.0);
        assert_eq!(update.assets[0].curr_global_balance_ui(), 2_500.0);
        assert_eq!(update.assets[0].remaining_global_balance_ui(), 7_500.0);
        assert_eq!(update.assets[0].oracle_price_usd(), Some(185.42));
        assert_eq!(
            update.assets[0]
                .oracle_price
                .as_ref()
                .and_then(|o| o.last_update_slot)
                .map(u64::from),
            Some(382910440)
        );
        let events = update.events.expect("events present");
        assert_eq!(events.len(), 2);
        assert_eq!(
            events[0],
            SpotCollateralStatsEvent::ParamsChanged {
                asset_index: 4294836225,
                symbol: "JitoSOL".to_string(),
                slot: 382910445,
                slot_index: 12,
                changes: vec![
                    SpotCollateralParamChange::MaxGlobalBalance {
                        before: JsSafeU64::from(5_000_000_000_000),
                        after: JsSafeU64::from(10_000_000_000_000),
                    },
                    SpotCollateralParamChange::Other,
                ],
            }
        );
        assert_eq!(events[1], SpotCollateralStatsEvent::Other);
    }
}
