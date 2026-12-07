//! Multi-asset collateral history and lifetime totals.

use serde::{Deserialize, Serialize};

/// A single event in the mixed collateral history timeline.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CollateralEventV2 {
    /// Solana slot when the event occurred.
    pub slot: i64,
    /// Index within the slot.
    pub slot_index: i32,
    /// Event index for ordering within the slot.
    pub event_index: i32,
    /// Trader PDA index (usually 0).
    pub trader_pda_index: i32,
    /// Trader subaccount index.
    pub trader_subaccount_index: i32,
    /// On-chain `AssetIndex` of the collateral asset (e.g. 4294967295 for the
    /// quote asset / USDC, 4294901760 for native SOL).
    pub asset_index: i64,
    /// Asset symbol (e.g. `SOL`, `USDC`) from the collateral asset registry.
    pub symbol: String,
    /// Unified classification: `deposit`, `withdrawal`, `transfer`, `swap`, or
    /// `liquidation`.
    pub category: String,
    /// Signed amount in the asset's native units (outflows negative). The sign
    /// is the direction.
    pub amount: i64,
    /// Signed event-time USD value of the deposited or withdrawn amount.
    /// None for unpriced flows, other event categories, or older responses.
    pub value_usd: Option<f64>,
    /// Balance after this event, native units of the asset.
    pub balance_after: i64,
    /// Uncounted native units beyond `amount` (spot only: clamped-off credit or
    /// swept excess). Zero for quote events.
    pub excess: i64,
    /// Transaction signature, absent when unavailable.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub signature: Option<String>,
    /// Event timestamp (ISO 8601).
    pub timestamp: chrono::DateTime<chrono::Utc>,
}

/// Classification of a [`CollateralEventV2`], parsed from its `category`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum CollateralEventCategory {
    Deposit,
    Withdrawal,
    Transfer,
    Swap,
    Liquidation,
    /// A category this SDK version does not recognize.
    #[serde(other)]
    Unknown,
}

impl CollateralEventCategory {
    /// Parse a wire `category` string; unrecognized values map to
    /// [`Self::Unknown`].
    pub fn parse(category: &str) -> Self {
        match category {
            "deposit" => Self::Deposit,
            "withdrawal" => Self::Withdrawal,
            "transfer" => Self::Transfer,
            "swap" => Self::Swap,
            "liquidation" => Self::Liquidation,
            _ => Self::Unknown,
        }
    }
}

impl CollateralEventV2 {
    /// Typed [`Self::category`].
    pub fn category_kind(&self) -> CollateralEventCategory {
        CollateralEventCategory::parse(&self.category)
    }
}

/// Response for mixed collateral history queries.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CollateralHistoryV2Response {
    /// The data payload (events, newest first).
    pub data: Vec<CollateralEventV2>,
    /// Cursor for fetching older results.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub next_cursor: Option<String>,
    /// Cursor for fetching newer results.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub prev_cursor: Option<String>,
    /// Whether there are more results in the requested direction.
    pub has_more: bool,
}

/// One direction (deposits or withdrawals) of a single collateral asset.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CollateralFlowTotal {
    /// Native units of the asset moved in this direction, as a positive
    /// magnitude (same scale as `CollateralEventV2::amount`).
    pub amount: i64,
    /// Quote-unit (USD) value: each event valued at its own event-time price.
    pub value: f64,
}

/// Deposit and withdrawal totals for one collateral asset.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CollateralAssetTotals {
    /// On-chain `AssetIndex` of the collateral asset.
    pub asset_index: i64,
    /// Asset symbol from the asset registry.
    pub symbol: String,
    /// Native decimals of the asset.
    pub decimals: i32,
    pub deposited: CollateralFlowTotal,
    pub withdrawn: CollateralFlowTotal,
    /// Number of deposit or withdrawal events for this asset that had no
    /// event-time price and are excluded from `deposited.value` /
    /// `withdrawn.value`.
    #[serde(default)]
    pub unpriced_events: u64,
}

/// Lifetime deposit and withdrawal totals for a user across all subaccounts
/// and collateral assets. Spot deposits and withdrawals use the linked market
/// index or standalone oracle price at the event. Quote flows are valued 1:1.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CollateralTotalsResponse {
    /// Sum of `assets[].deposited.value`.
    pub total_deposited: f64,
    /// Sum of `assets[].withdrawn.value`.
    pub total_withdrawn: f64,
    /// Per-asset breakdown; only assets with at least one deposit or
    /// withdrawal appear.
    pub assets: Vec<CollateralAssetTotals>,
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn categories_parse_and_tolerate_new_values() {
        assert_eq!(
            CollateralEventCategory::parse("withdrawal"),
            CollateralEventCategory::Withdrawal
        );
        assert_eq!(
            CollateralEventCategory::parse("rebate"),
            CollateralEventCategory::Unknown
        );
        assert_eq!(
            serde_json::from_str::<CollateralEventCategory>("\"rebate\"").unwrap(),
            CollateralEventCategory::Unknown
        );
    }

    #[test]
    fn decodes_signed_zero_and_unavailable_values_alongside_legacy_events() {
        let mut row = json!({
            "slot": 10, "slotIndex": 1, "eventIndex": 2,
            "traderPdaIndex": 0, "traderSubaccountIndex": 0,
            "assetIndex": 4294901760_i64, "symbol": "SOL", "category": "withdrawal",
            "amount": -250_000_000, "balanceAfter": 1_750_000_000, "excess": 0,
            "timestamp": "2026-09-01T00:00:00Z"
        });
        let legacy: CollateralEventV2 = serde_json::from_value(row.clone()).unwrap();
        assert_eq!(legacy.value_usd, None);
        for expected in [Some(-31.25), Some(0.0), None] {
            row["valueUsd"] = json!(expected);
            let event: CollateralEventV2 = serde_json::from_value(row.clone()).unwrap();
            assert_eq!(event.value_usd, expected);
        }
    }
}
