//! Exchange configuration types for Phoenix API.
//!
//! These types represent exchange-level configuration including authority keys,
//! global config, and market configurations for order construction.

use std::collections::HashMap;

use chrono::{DateTime, NaiveDate, Utc};
use phoenix_rise_math::{
    BasisPoints, QuoteLotsPerBaseLotPerTick, SpotCollateralParams, SpotCollateralPricing,
    SpotPrice, Ticks,
};
use serde::{Deserialize, Serialize};

use crate::js_safe_ints::{JsSafeI64, JsSafeU64};
use crate::market::MarketStatus;

// ============================================================================
// Authority and Keys
// ============================================================================

/// Authority set containing all authority pubkeys.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AuthoritySetView {
    pub root_authority: String,
    pub risk_authority: String,
    pub market_authority: String,
    pub oracle_authority: String,
}

/// Exchange key-address response.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExchangeKeysView {
    /// The active Phoenix program ID for this exchange environment.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub program_id: Option<String>,
    pub global_config: String,
    pub current_authorities: AuthoritySetView,
    pub pending_authorities: AuthoritySetView,
    pub canonical_mint: String,
    pub global_vault: String,
    pub perp_asset_map: String,
    pub global_trader_index: Vec<String>,
    pub active_trader_buffer: Vec<String>,
    pub withdraw_queue: String,
}

// ============================================================================
// Exchange-specific Types (f64 percentages)
// ============================================================================

/// Leverage tier with risk factors as f64 percentages.
/// Used by the `/exchange` endpoint.
#[derive(Debug, Copy, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExchangeLeverageTier {
    pub max_leverage: f64,
    pub max_size_base_lots: u64,
    /// The limit order risk factor as a percentage (e.g., 60.0 = 60%).
    pub limit_order_risk_factor: f64,
    /// The limit order risk factor in basis points (e.g., 6000 = 60%).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub limit_order_risk_factor_bps: Option<u16>,
}

/// Risk factors as f64 percentages.
/// Used by the `/exchange` endpoint.
#[derive(Debug, Default, Copy, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExchangeRiskFactors {
    /// Maintenance margin risk factor as a percentage (e.g., 50.0 = 50%).
    pub maintenance: f64,
    /// Maintenance margin risk factor in basis points (e.g., 5000 = 50%).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub maintenance_bps: Option<u16>,
    /// Backstop liquidation risk factor as a percentage.
    pub backstop: f64,
    /// Backstop liquidation risk factor in basis points.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub backstop_bps: Option<u16>,
    /// High risk threshold as a percentage.
    pub high_risk: f64,
    /// High risk threshold in basis points.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub high_risk_bps: Option<u16>,
    /// Risk factor for positive unrealized PnL penalty as a percentage.
    pub upnl: f64,
    /// Risk factor for positive unrealized PnL penalty in basis points.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub upnl_bps: Option<u16>,
    /// Risk factor for positive unrealized PnL penalty during withdrawals as a
    /// percentage.
    pub upnl_for_withdrawals: f64,
    /// Risk factor for positive unrealized PnL penalty during withdrawals in
    /// basis points.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub upnl_for_withdrawals_bps: Option<u16>,
    /// Cancel order risk factor as a percentage.
    pub cancel_order: f64,
    /// Cancel order risk factor in basis points.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cancel_order_bps: Option<u16>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MarketCalendar {
    pub id: String,
    pub description: String,
    pub calendar_uri: String,
    pub content_sha256: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_market_transition_utc: Option<DateTime<Utc>>,
}

/// Reporting session for an earnings announcement; this is not an exact time.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum EarningsTime {
    /// After market close.
    Amc,
    /// Before market open.
    Bmo,
}

/// Earnings reporting date with an optional before-open or after-close session.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
pub struct EarningsDate {
    /// Reporting date in YYYY-MM-DD format.
    pub date: NaiveDate,
    /// Null when the reporting session is unknown.
    pub time: Option<EarningsTime>,
}

/// Asset class of a market's underlying.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
#[non_exhaustive]
pub enum AssetClass {
    Crypto,
    Equities,
    Commodities,
    Other,
    /// A class not recognized by this client version.
    #[serde(other)]
    Unknown,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MarketPublicMetadata {
    /// Known earnings timestamps in ascending order; date-only values use
    /// midnight UTC. Clients select upcoming dates relative to their
    /// current time.
    #[serde(default)]
    pub earnings_dates: Vec<DateTime<Utc>>,
    /// Reporting dates and sessions in ascending order, retained through the
    /// reporting date in America/New_York. An empty array means no known dates.
    #[serde(default)]
    pub earnings_dates_v2: Vec<EarningsDate>,
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub search_aliases: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub classifications: Vec<String>,
    #[serde(default)]
    pub logo_uri: Option<String>,
    #[serde(default)]
    pub coin_gecko_id: Option<String>,
    #[serde(default)]
    pub coin_market_cap_id: Option<i64>,
    #[serde(default)]
    pub tokens_xyz_asset_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub calendar: Option<MarketCalendar>,
    #[serde(default)]
    pub display_color: Option<String>,
    /// Circulating supply or shares outstanding in underlying asset units.
    #[serde(default)]
    pub circulating_supply: Option<f64>,
    /// Null when the market is unclassified.
    #[serde(default)]
    pub asset_class: Option<AssetClass>,
}

// ============================================================================
// Exchange Configuration
// ============================================================================

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MarketStatsSnapshot {
    pub slot: u64,
    pub slot_index: u32,
    pub open_interest_base_lots: JsSafeU64,
    pub funding_start_interval_timestamp: JsSafeU64,
    pub cumulative_funding_rate: JsSafeI64,
}

/// Static market configuration without live data like prices or open interest.
/// Used by the `/exchange` endpoint to return market parameters.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExchangeMarketConfig {
    pub symbol: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub display_name: Option<String>,
    pub asset_id: u32,
    pub market_status: MarketStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub metadata: Option<MarketPublicMetadata>,
    /// The orderbook account pubkey (base58 encoded).
    pub market_pubkey: String,
    /// The spline collection PDA (derived from market_pubkey).
    pub spline_pubkey: String,
    pub tick_size: u64,
    pub base_lots_decimals: i8,
    /// Taker fee as a decimal (e.g., 0.0005 = 0.05%).
    pub taker_fee: f64,
    /// Maker fee as a decimal (can be negative for rebates).
    pub maker_fee: f64,
    pub leverage_tiers: Vec<ExchangeLeverageTier>,
    pub risk_factors: ExchangeRiskFactors,
    pub funding_interval_seconds: u32,
    pub funding_period_seconds: u32,
    pub max_funding_rate_per_interval: f64,
    pub open_interest_cap_base_lots: JsSafeU64,
    pub max_liquidation_size_base_lots: JsSafeU64,
    /// Whether this market only supports isolated margin positions.
    pub isolated_only: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stats_snapshot: Option<MarketStatsSnapshot>,
}

/// Raw response from the `/exchange` endpoint.
/// Markets are returned as a Vec from the server.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExchangeResponse {
    pub keys: ExchangeKeysView,
    pub markets: Vec<ExchangeMarketConfig>,
}

/// One accepted collateral asset returned by `/v1/collateral/assets`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CollateralAssetMetadata {
    pub asset_index: i64,
    pub symbol: String,
    pub decimals: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub spot: Option<SpotAssetConfig>,
    #[serde(
        default,
        deserialize_with = "collateral_presentation",
        skip_serializing_if = "Option::is_none"
    )]
    pub metadata: Option<CollateralAssetPublicMetadata>,
}

/// Optional presentation. Financial identity always comes from the registry
/// row.
#[derive(Debug, Default, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[cfg_attr(feature = "utoipa", derive(utoipa::ToSchema))]
#[serde(rename_all = "camelCase")]
pub struct CollateralAssetPublicMetadata {
    #[serde(
        default,
        deserialize_with = "presentation_string",
        skip_serializing_if = "Option::is_none"
    )]
    pub display_symbol: Option<String>,
    #[serde(
        default,
        deserialize_with = "presentation_string",
        skip_serializing_if = "Option::is_none"
    )]
    pub logo_uri: Option<String>,
    #[serde(
        default,
        deserialize_with = "presentation_string",
        skip_serializing_if = "Option::is_none"
    )]
    pub display_color: Option<String>,
}

fn presentation_string<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<String>, D::Error> {
    let value = serde_json::Value::deserialize(deserializer)?;
    Ok(value.as_str().map(str::to_owned))
}

fn collateral_presentation<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<CollateralAssetPublicMetadata>, D::Error> {
    let value = serde_json::Value::deserialize(deserializer)?;
    let Ok(mut metadata) = serde_json::from_value::<CollateralAssetPublicMetadata>(value) else {
        return Ok(None);
    };
    metadata.display_symbol = metadata.display_symbol.filter(|value| {
        !value.is_empty()
            && value.trim() == value
            && value.chars().count() <= 32
            && !value
                .chars()
                .any(|ch| ch.is_control() || matches!(ch, '<' | '>'))
    });
    metadata.display_color = metadata.display_color.filter(|value| {
        value.len() == 7
            && value.starts_with('#')
            && value[1..].bytes().all(|ch| ch.is_ascii_hexdigit())
    });
    metadata.logo_uri = metadata.logo_uri.filter(|value| {
        value.len() <= 2048
            && !value
                .chars()
                .any(|ch| ch.is_control() || ch.is_whitespace())
            && url::Url::parse(value).is_ok_and(|url| {
                url.scheme() == "https"
                    && url.username().is_empty()
                    && url.password().is_none()
                    && url.port().is_none()
                    && matches!(
                        url.host_str(),
                        Some("phoenixcdn.trade" | "beta.phoenixcdn.trade")
                    )
            })
    });
    Ok(Some(metadata))
}

impl CollateralAssetMetadata {
    /// The margin engine's view of this asset, or `None` when it does not
    /// currently count toward margin (the quote asset, an inactive spot asset,
    /// or one with neither a perp market nor an oracle price).
    ///
    /// This is the **canonical** DTO → [`SpotCollateralParams`] conversion:
    /// the two types deliberately differ (wire integers vs math quantities,
    /// liquidation bounds the margin engine never reads, and the perp symbol,
    /// which is a join through the market map rather than a wire field), and
    /// every consumer should go through here so the shapes cannot drift apart
    /// silently.
    ///
    /// `resolve_perp_symbol` maps `spot.perp_asset_index` to a market symbol.
    /// Returning `None` from it is an *error* — an active collateral asset
    /// referencing an unknown market is a live server contradicting itself —
    /// not a skip.
    pub fn margin_params(
        &self,
        resolve_perp_symbol: impl FnOnce(u32) -> Option<String>,
    ) -> Result<Option<SpotCollateralParams>, String> {
        let Some(spot) = &self.spot else {
            return Ok(None);
        };
        if !spot.is_active {
            return Ok(None);
        }
        let pricing = match (spot.perp_asset_index, &spot.oracle_price) {
            (Some(perp_asset_index), _) => SpotCollateralPricing::Perp {
                symbol: resolve_perp_symbol(perp_asset_index)
                    .or_else(|| spot.perp_market_symbol.clone())
                    .ok_or_else(|| {
                        format!(
                            "Collateral {} references unknown perp asset {perp_asset_index}",
                            self.symbol
                        )
                    })?,
            },
            // A zero stale threshold disables the oracle: the program values
            // the asset at nothing, whatever price it stores.
            (None, Some(oracle)) if oracle.is_disabled() => return Ok(None),
            (None, Some(oracle)) => SpotCollateralPricing::Oracle(SpotPrice {
                ticks: Ticks::new(oracle.ticks.into_inner()),
                tick_size: QuoteLotsPerBaseLotPerTick::new(oracle.tick_size.into_inner()),
                base_lot_decimals: oracle.base_lot_decimals,
            }),
            (None, None) => return Ok(None),
        };
        Ok(Some(SpotCollateralParams {
            asset_index: u32::try_from(self.asset_index)
                .map_err(|_| format!("Invalid collateral asset index: {}", self.asset_index))?,
            symbol: self.symbol.clone(),
            pricing,
            decimals: self.decimals,
            max_per_trader_balance: spot.max_per_trader_balance.into_inner(),
            max_global_balance: spot.max_global_balance.into_inner(),
            curr_global_balance: spot.curr_global_balance.into_inner(),
            min_margin_discount: BasisPoints::new(spot.min_margin_discount_bps.into()),
            max_margin_discount: BasisPoints::new(spot.max_margin_discount_bps.into()),
        }))
    }
}

/// Live risk configuration for a non-quote collateral asset.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SpotAssetConfig {
    /// SPL Token mint; absent for native SOL.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mint: Option<String>,
    pub is_active: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub perp_asset_index: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub perp_market_symbol: Option<String>,
    pub max_per_trader_balance: JsSafeU64,
    pub max_global_balance: JsSafeU64,
    pub curr_global_balance: JsSafeU64,
    pub min_margin_discount_bps: u32,
    pub max_margin_discount_bps: u32,
    pub max_liquidation_discount_bps: u32,
    pub min_liquidation_slippage_bps: u32,
    pub max_liquidation_size: JsSafeU64,
    /// The asset's own oracle price. Present only for assets not priced by a
    /// perp market (`perp_asset_index` absent) whose price scale is set.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub oracle_price: Option<SpotOraclePriceView>,
}

/// Oracle price of a spot collateral asset, quoted per synthetic base lot:
/// one base lot (`10^(decimals - base_lot_decimals)` native units) is worth
/// `ticks * tick_size` quote lots.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SpotOraclePriceView {
    pub ticks: JsSafeU64,
    pub tick_size: JsSafeU64,
    pub base_lot_decimals: i8,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_update_slot: Option<JsSafeU64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_update_timestamp: Option<JsSafeU64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stale_threshold_slots: Option<JsSafeU64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hard_stale_multiplier: Option<u8>,
}

impl SpotOraclePriceView {
    /// Convert this oracle price to USD (`quote` units, 6 decimals):
    /// `ticks * tick_size * 10^base_lot_decimals / 10^6`.
    pub fn price_usd(&self) -> f64 {
        let ticks = self.ticks.into_inner() as f64;
        let tick_size = self.tick_size.into_inner() as f64;
        ticks * tick_size * 10f64.powi(i32::from(self.base_lot_decimals)) / 1_000_000.0
    }

    /// Whether the stale threshold is explicitly zero, which disables this
    /// oracle price. An absent threshold is unknown, not disabled.
    pub fn is_disabled(&self) -> bool {
        self.stale_threshold_slots
            .is_some_and(|threshold| threshold.into_inner() == 0)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CollateralAssetsResponse {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub slot: Option<JsSafeU64>,
    pub assets: Vec<CollateralAssetMetadata>,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ExchangeStatusView {
    pub active: bool,
    pub gated: bool,
    #[serde(default = "default_withdrawals_available")]
    pub withdrawals_available: bool,
}

// TODO: remove me when the migrations are finished
fn default_withdrawals_available() -> bool {
    true
}

/// Exchange configuration containing keys and market configs.
///
/// This struct is populated by querying the Phoenix API for exchange keys
/// and market info for supported symbols. Markets are stored in a HashMap
/// for efficient lookup by symbol.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExchangeView {
    pub keys: ExchangeKeysView,
    pub markets: HashMap<String, ExchangeMarketConfig>,
}

impl ExchangeView {
    /// Get market configuration by symbol (case-insensitive).
    pub fn get_market(&self, symbol: &str) -> Option<&ExchangeMarketConfig> {
        if let Some(market) = self.markets.get(symbol) {
            return Some(market);
        }
        let mut matches = self
            .markets
            .values()
            .filter(|market| market.symbol.eq_ignore_ascii_case(symbol));
        let market = matches.next()?;
        matches.next().is_none().then_some(market)
    }
}

impl From<ExchangeResponse> for ExchangeView {
    fn from(response: ExchangeResponse) -> Self {
        let markets = response
            .markets
            .into_iter()
            .map(|m| (m.symbol.clone(), m))
            .collect();
        Self {
            keys: response.keys,
            markets,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A zero stale threshold used to leave the stored price counting toward
    /// margin although the program values the asset at nothing.
    #[test]
    fn zero_stale_threshold_disables_a_standalone_oracle_price() {
        let asset = |stale_threshold_slots: Option<u64>| -> CollateralAssetMetadata {
            serde_json::from_value(serde_json::json!({
                "assetIndex": 0xFFFE_0003_u32,
                "symbol": "JUP",
                "decimals": 6,
                "spot": {
                    "isActive": true,
                    "maxPerTraderBalance": 10, "maxGlobalBalance": 20,
                    "currGlobalBalance": 3, "minMarginDiscountBps": 500,
                    "maxMarginDiscountBps": 1000, "maxLiquidationDiscountBps": 0,
                    "minLiquidationSlippageBps": 0, "maxLiquidationSize": 5,
                    "oraclePrice": {
                        "ticks": 1234, "tickSize": 1, "baseLotDecimals": 2,
                        "staleThresholdSlots": stale_threshold_slots,
                    },
                },
            }))
            .unwrap()
        };
        assert_eq!(asset(Some(0)).margin_params(|_| None).unwrap(), None);
        for threshold in [None, Some(150)] {
            let params = asset(threshold).margin_params(|_| None).unwrap().unwrap();
            assert!(matches!(params.pricing, SpotCollateralPricing::Oracle(_)));
        }
    }

    #[test]
    fn exchange_status_defaults_missing_withdrawals_available_to_true() {
        let view: ExchangeStatusView = serde_json::from_value(serde_json::json!({
            "active": true,
            "gated": false,
        }))
        .unwrap();

        assert!(view.withdrawals_available);
    }

    #[test]
    fn market_public_metadata_defaults_missing_collection_fields() {
        let metadata: MarketPublicMetadata =
            serde_json::from_value(serde_json::json!({ "name": "Gold" })).unwrap();
        assert!(metadata.earnings_dates_v2.is_empty());
        let dated: MarketPublicMetadata = serde_json::from_value(serde_json::json!({
            "earningsDates": ["2026-10-20T00:00:00Z"],
            "earningsDatesV2": [
                {"date": "2026-10-20", "time": "amc"},
                {"date": "2027-01-20", "time": null}
            ]
        }))
        .unwrap();
        assert_eq!(dated.earnings_dates_v2[0].time, Some(EarningsTime::Amc));
        assert_eq!(dated.earnings_dates_v2[1].time, None);
        assert_eq!(
            serde_json::to_value(dated).unwrap()["earningsDatesV2"][1],
            serde_json::json!({"date": "2027-01-20", "time": null})
        );
        assert!(metadata.search_aliases.is_empty());
        assert!(metadata.classifications.is_empty());
        let empty_json = serde_json::to_value(&metadata).unwrap();
        assert!(empty_json.get("classifications").is_none());

        let json = serde_json::to_value(MarketPublicMetadata {
            earnings_dates: Vec::new(),
            earnings_dates_v2: Vec::new(),
            name: Some("Gold".to_string()),
            description: None,
            search_aliases: vec!["XAU".to_string()],
            classifications: vec!["pre-ipo".to_string(), "new-listing".to_string()],
            logo_uri: None,
            coin_gecko_id: None,
            coin_market_cap_id: None,
            tokens_xyz_asset_id: None,
            calendar: None,
            display_color: None,
            circulating_supply: None,
            asset_class: None,
        })
        .unwrap();
        assert_eq!(json["searchAliases"], serde_json::json!(["XAU"]));
        assert_eq!(
            json["classifications"],
            serde_json::json!(["pre-ipo", "new-listing"])
        );
    }

    #[test]
    fn test_deserialize_exchange_keys_view() {
        let json = r#"{
            "programId": "Program1111111111111111111111111111111111",
            "globalConfig": "11111111111111111111111111111111",
            "currentAuthorities": {
                "rootAuthority": "22222222222222222222222222222222",
                "riskAuthority": "33333333333333333333333333333333",
                "marketAuthority": "44444444444444444444444444444444",
                "oracleAuthority": "55555555555555555555555555555555"
            },
            "pendingAuthorities": {
                "rootAuthority": "66666666666666666666666666666666",
                "riskAuthority": "77777777777777777777777777777777",
                "marketAuthority": "88888888888888888888888888888888",
                "oracleAuthority": "99999999999999999999999999999999"
            },
            "canonicalMint": "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
            "globalVault": "BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB",
            "perpAssetMap": "CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC",
            "globalTraderIndex": ["idx1", "idx2"],
            "activeTraderBuffer": ["buf1", "buf2"],
            "withdrawQueue": "DDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDD"
        }"#;

        let view: ExchangeKeysView = serde_json::from_str(json).unwrap();
        assert_eq!(
            view.program_id.as_deref(),
            Some("Program1111111111111111111111111111111111")
        );
        assert_eq!(view.global_config, "11111111111111111111111111111111");
        assert_eq!(
            view.current_authorities.root_authority,
            "22222222222222222222222222222222"
        );
        assert_eq!(view.global_trader_index.len(), 2);
    }

    #[test]
    fn test_fee_fields() {
        let config = ExchangeMarketConfig {
            symbol: "SOL".to_string(),
            display_name: None,
            asset_id: 0,
            market_status: MarketStatus::Active,
            metadata: None,
            market_pubkey: "test".to_string(),
            spline_pubkey: "test".to_string(),
            tick_size: 1,
            base_lots_decimals: 6,
            taker_fee: 0.0005,  // 0.05%
            maker_fee: -0.0001, // -0.01% (rebate)
            leverage_tiers: vec![],
            risk_factors: ExchangeRiskFactors::default(),
            funding_interval_seconds: 3600,
            funding_period_seconds: 86400,
            max_funding_rate_per_interval: 0.001,
            open_interest_cap_base_lots: 1_000_000_u64.into(),
            max_liquidation_size_base_lots: 10_000_u64.into(),
            isolated_only: false,
            stats_snapshot: None,
        };

        assert!((config.taker_fee - 0.0005).abs() < 1e-10);
        assert!((config.maker_fee - (-0.0001)).abs() < 1e-10);
    }

    #[test]
    fn test_get_market_case_insensitive() {
        let mut markets = HashMap::new();
        markets.insert(
            "SOL".to_string(),
            ExchangeMarketConfig {
                symbol: "SOL".to_string(),
                display_name: None,
                asset_id: 0,
                market_status: MarketStatus::Active,
                metadata: None,
                market_pubkey: "test".to_string(),
                spline_pubkey: "test".to_string(),
                tick_size: 1,
                base_lots_decimals: 6,
                taker_fee: 0.0005,
                maker_fee: 0.0,
                leverage_tiers: vec![],
                risk_factors: ExchangeRiskFactors::default(),
                funding_interval_seconds: 3600,
                funding_period_seconds: 86400,
                max_funding_rate_per_interval: 0.001,
                open_interest_cap_base_lots: 1_000_000_u64.into(),
                max_liquidation_size_base_lots: 10_000_u64.into(),
                isolated_only: false,
                stats_snapshot: None,
            },
        );
        let mut mixed_case = markets["SOL"].clone();
        mixed_case.symbol = "kBONK".to_string();
        markets.insert(mixed_case.symbol.clone(), mixed_case);

        let view = ExchangeView {
            keys: ExchangeKeysView {
                program_id: None,
                global_config: "test".to_string(),
                current_authorities: AuthoritySetView {
                    root_authority: "test".to_string(),
                    risk_authority: "test".to_string(),
                    market_authority: "test".to_string(),
                    oracle_authority: "test".to_string(),
                },
                pending_authorities: AuthoritySetView {
                    root_authority: "test".to_string(),
                    risk_authority: "test".to_string(),
                    market_authority: "test".to_string(),
                    oracle_authority: "test".to_string(),
                },
                canonical_mint: "test".to_string(),
                global_vault: "test".to_string(),
                perp_asset_map: "test".to_string(),
                global_trader_index: vec![],
                active_trader_buffer: vec![],
                withdraw_queue: "test".to_string(),
            },
            markets,
        };

        assert!(view.get_market("SOL").is_some());
        assert!(view.get_market("sol").is_some());
        assert!(view.get_market("Sol").is_some());
        for symbol in ["kBONK", "kbonk", "KBONK"] {
            assert_eq!(view.get_market(symbol).unwrap().symbol, "kBONK");
        }
        assert!(view.get_market("BTC").is_none());
    }
    #[test]
    fn damaged_presentation_does_not_discard_financial_identity_or_valid_fields() {
        let row: CollateralAssetMetadata = serde_json::from_value(serde_json::json!({
            "assetIndex": 4294869091i64, "symbol": "wHYPE", "decimals": 9,
            "metadata": { "displaySymbol": "HYPE", "logoUri": 12, "displayColor": "#50D2C1", "future": true }
        })).unwrap();
        assert_eq!(row.symbol, "wHYPE");
        assert_eq!(row.decimals, 9);
        let metadata = row.metadata.unwrap();
        assert_eq!(metadata.display_symbol.as_deref(), Some("HYPE"));
        assert_eq!(metadata.display_color.as_deref(), Some("#50D2C1"));
        assert!(metadata.logo_uri.is_none());
        for presentation in [serde_json::json!(false), serde_json::Value::Null] {
            let row: CollateralAssetMetadata = serde_json::from_value(serde_json::json!({
                "assetIndex": 4294869091i64, "symbol": "wHYPE", "decimals": 9, "metadata": presentation
            })).unwrap();
            assert!(row.metadata.is_none());
        }
    }
}
