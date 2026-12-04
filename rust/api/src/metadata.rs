//! Exchange metadata caching for Phoenix SDK.

use std::collections::{HashMap, HashSet};

use phoenix_rise_math::{
    BaseLots, BasisPoints, Constant, LeverageTier, LeverageTiers, MarketCalculator,
    PerpAssetMetadata, PerpMetadataProvider, QuoteLotsPerBaseLotPerTick, SpotCollateralParams,
    SpotCollateralPricing, SpotPrice, Ticks,
};

use crate::types::prelude::{
    CollateralAssetMetadata, CollateralAssetsResponse, ExchangeDeltaOp, ExchangeKeysView,
    ExchangeLeverageTier, ExchangeMarketConfig, ExchangeMessage, ExchangeView, MarketStatsUpdate,
    SpotCollateralStatsUpdate,
};

/// Consolidated exchange metadata for Phoenix SDK.
#[derive(Debug, Clone)]
pub struct PhoenixMetadata {
    exchange: ExchangeView,
    market_calculators: HashMap<String, MarketCalculator>,
    perp_asset_metadata: HashMap<String, PerpAssetMetadata>,
    index_prices: HashMap<String, Ticks>,
    isolated_only_markets: HashSet<String>,
    spot_collateral_params: Vec<SpotCollateralParams>,
    spot_collateral_registry_position: Option<(u64, u32)>,
    spot_collateral_oracle_slots: HashMap<u32, u64>,
    last_spot_collateral_stats: Option<SpotCollateralStatsUpdate>,
}

impl PhoenixMetadata {
    pub fn new(exchange: ExchangeView) -> Self {
        let mut market_calculators = HashMap::new();
        let mut isolated_only_markets = HashSet::new();

        for (symbol, config) in &exchange.markets {
            let calc = MarketCalculator::new(
                config.base_lots_decimals,
                QuoteLotsPerBaseLotPerTick::new(config.tick_size),
            );
            market_calculators.insert(symbol.clone(), calc);
            if config.isolated_only {
                isolated_only_markets.insert(symbol.clone());
            }
        }

        Self {
            exchange,
            market_calculators,
            perp_asset_metadata: HashMap::new(),
            index_prices: HashMap::new(),
            isolated_only_markets,
            spot_collateral_params: Vec::new(),
            spot_collateral_registry_position: None,
            spot_collateral_oracle_slots: HashMap::new(),
            last_spot_collateral_stats: None,
        }
    }

    pub fn apply_spot_collaterals(
        &mut self,
        response: CollateralAssetsResponse,
    ) -> Result<bool, String> {
        // REST gives a slot without an index. The stream wins ties in that
        // slot.
        self.apply_spot_collateral_registry(
            response.assets,
            response.slot.map(|slot| (slot.into_inner(), 0)),
        )
    }

    fn apply_spot_collateral_registry(
        &mut self,
        assets: Vec<CollateralAssetMetadata>,
        position: Option<(u64, u32)>,
    ) -> Result<bool, String> {
        if let (Some(incoming), Some(current)) = (position, self.spot_collateral_registry_position)
            && incoming < current
        {
            return Ok(false);
        }
        let mut params = Vec::new();
        let mut oracle_slots = HashMap::new();
        for asset in &assets {
            // The DTO owns the canonical conversion; this crate only supplies
            // the perp-index → symbol join from its market map.
            if let Some(mut entry) = asset.margin_params(|perp_asset_index| {
                self.exchange
                    .markets
                    .values()
                    .find(|market| market.asset_id == perp_asset_index)
                    .map(|market| market.symbol.clone())
            })? {
                if let SpotCollateralPricing::Oracle(price) = &mut entry.pricing
                    && let Some(incoming_slot) = asset
                        .spot
                        .as_ref()
                        .and_then(|spot| spot.oracle_price.as_ref())
                        .and_then(|oracle| oracle.last_update_slot)
                        .map(|slot| slot.into_inner())
                {
                    let mut slot = incoming_slot;
                    if let Some(&current_slot) =
                        self.spot_collateral_oracle_slots.get(&entry.asset_index)
                        && incoming_slot < current_slot
                        && let Some(SpotCollateralPricing::Oracle(previous)) = self
                            .spot_collateral_params
                            .iter()
                            .find(|params| params.asset_index == entry.asset_index)
                            .map(|params| &params.pricing)
                    {
                        *price = *previous;
                        slot = current_slot;
                    }
                    oracle_slots.insert(entry.asset_index, slot);
                }
                params.push(entry);
            }
        }
        if let Some(stats) = &self.last_spot_collateral_stats
            && position.is_some_and(|position| (stats.slot, stats.slot_index) >= position)
        {
            Self::merge_spot_collateral_stats(&mut params, stats, &mut oracle_slots);
        }
        self.spot_collateral_oracle_slots = oracle_slots;
        self.spot_collateral_registry_position =
            position.or(self.spot_collateral_registry_position);
        let changed = self.spot_collateral_params != params;
        self.spot_collateral_params = params;
        Ok(changed)
    }

    pub(crate) fn apply_exchange_message(
        &mut self,
        message: ExchangeMessage,
    ) -> Result<bool, String> {
        match message {
            ExchangeMessage::Snapshot(snapshot) => {
                // Older websocket servers omit this field and deserialize it
                // as empty; keep the HTTP bootstrap metadata in that case.
                if snapshot.spot_collaterals.is_empty() {
                    return Ok(false);
                }
                self.apply_spot_collateral_registry(
                    snapshot.spot_collaterals,
                    Some((snapshot.slot, snapshot.slot_index)),
                )
            }
            ExchangeMessage::Delta(delta) => {
                let assets = delta.ops.into_iter().rev().find_map(|op| match op {
                    ExchangeDeltaOp::SpotCollateralsUpdated { assets } => Some(assets),
                    _ => None,
                });
                match assets {
                    Some(assets) => self.apply_spot_collateral_registry(
                        assets,
                        Some((delta.slot, delta.slot_index)),
                    ),
                    None => Ok(false),
                }
            }
            ExchangeMessage::EncodedSnapshot(_) => Ok(false),
        }
    }

    /// Apply live balances and standalone oracle prices from a
    /// `spotCollateralStats` batch. Returns `true` if any tracked spot
    /// collateral parameter changed.
    pub fn apply_spot_collateral_stats(&mut self, update: &SpotCollateralStatsUpdate) -> bool {
        let position = (update.slot, update.slot_index);
        if self
            .spot_collateral_registry_position
            .is_some_and(|registry_position| position < registry_position)
            || self
                .last_spot_collateral_stats
                .as_ref()
                .is_some_and(|previous| position <= (previous.slot, previous.slot_index))
        {
            return false;
        }
        let changed = Self::merge_spot_collateral_stats(
            &mut self.spot_collateral_params,
            update,
            &mut self.spot_collateral_oracle_slots,
        );
        self.last_spot_collateral_stats = Some(update.clone());
        changed
    }

    fn merge_spot_collateral_stats(
        collaterals: &mut [SpotCollateralParams],
        update: &SpotCollateralStatsUpdate,
        oracle_slots: &mut HashMap<u32, u64>,
    ) -> bool {
        let mut changed = false;
        for stats in &update.assets {
            let Ok(asset_index) = u32::try_from(stats.asset_index) else {
                continue;
            };
            let Some(params) = collaterals
                .iter_mut()
                .find(|entry| entry.asset_index == asset_index)
            else {
                continue;
            };
            let max_global = stats.max_global_balance.into_inner();
            let curr_global = stats.curr_global_balance.into_inner();
            if params.max_global_balance != max_global {
                params.max_global_balance = max_global;
                changed = true;
            }
            if params.curr_global_balance != curr_global {
                params.curr_global_balance = curr_global;
                changed = true;
            }
            if let (SpotCollateralPricing::Oracle(existing), Some(oracle)) =
                (&mut params.pricing, &stats.oracle_price)
            {
                let incoming_slot = oracle.last_update_slot.map(|slot| slot.into_inner());
                if let (Some(incoming), Some(&current)) =
                    (incoming_slot, oracle_slots.get(&asset_index))
                    && incoming < current
                {
                    continue;
                }
                if let Some(slot) = incoming_slot {
                    oracle_slots.insert(asset_index, slot);
                } else {
                    oracle_slots.remove(&asset_index);
                }
                let next = SpotPrice {
                    ticks: Ticks::new(oracle.ticks.into_inner()),
                    tick_size: QuoteLotsPerBaseLotPerTick::new(oracle.tick_size.into_inner()),
                    base_lot_decimals: oracle.base_lot_decimals,
                };
                if *existing != next {
                    *existing = next;
                    changed = true;
                }
            }
        }
        changed
    }

    pub fn exchange(&self) -> &ExchangeView {
        &self.exchange
    }

    pub fn keys(&self) -> &ExchangeKeysView {
        &self.exchange.keys
    }

    pub fn get_market(&self, symbol: &str) -> Option<&ExchangeMarketConfig> {
        self.exchange.get_market(symbol)
    }

    pub fn is_isolated_only(&self, symbol: &str) -> bool {
        self.get_market(symbol)
            .is_some_and(|market| self.isolated_only_markets.contains(&market.symbol))
    }

    pub fn get_market_calculator(&self, symbol: &str) -> Option<&MarketCalculator> {
        self.get_market(symbol)
            .and_then(|market| self.market_calculators.get(&market.symbol))
    }

    pub fn get_perp_asset_metadata(&self, symbol: &str) -> Option<&PerpAssetMetadata> {
        self.get_market(symbol)
            .and_then(|market| self.perp_asset_metadata.get(&market.symbol))
    }

    pub fn get_perp_asset_metadata_mut(&mut self, symbol: &str) -> Option<&mut PerpAssetMetadata> {
        let symbol = &self.exchange.get_market(symbol)?.symbol;
        self.perp_asset_metadata.get_mut(symbol)
    }

    pub fn get_index_price(&self, symbol: &str) -> Option<Ticks> {
        self.get_market(symbol)
            .and_then(|market| self.index_prices.get(&market.symbol).copied())
    }

    pub fn all_perp_asset_metadata(&self) -> &HashMap<String, PerpAssetMetadata> {
        &self.perp_asset_metadata
    }

    pub fn all_perp_asset_metadata_mut(&mut self) -> &mut HashMap<String, PerpAssetMetadata> {
        &mut self.perp_asset_metadata
    }

    pub fn symbols(&self) -> impl Iterator<Item = &String> {
        self.exchange.markets.keys()
    }

    pub fn spot_collateral_params(&self) -> &[SpotCollateralParams] {
        &self.spot_collateral_params
    }

    pub fn collateral_pricing_symbols(&self) -> impl Iterator<Item = &str> {
        self.spot_collateral_params
            .iter()
            .filter_map(|params| params.pricing.perp_symbol())
    }

    /// Apply an account-derived market snapshot without converting integer
    /// prices or funding through floating point. The market must already be
    /// present in the exchange with the same identity and lot sizes.
    ///
    /// As with market-stat updates, these are valuation inputs. Oracle
    /// freshness and collateral-capacity checks remain the caller's concern.
    pub fn apply_market_snapshot(
        &mut self,
        mut metadata: PerpAssetMetadata,
        index_price: Ticks,
    ) -> Result<(), String> {
        let config = self
            .exchange
            .get_market(&metadata.symbol)
            .ok_or_else(|| format!("Unknown symbol: {}", metadata.symbol))?;
        if metadata.asset_id != u64::from(config.asset_id)
            || metadata.base_lot_decimals != config.base_lots_decimals
            || metadata.tick_size.as_inner() != config.tick_size
        {
            return Err(format!(
                "Market snapshot identity or lot sizes differ for {}",
                metadata.symbol
            ));
        }
        metadata.symbol = config.symbol.clone();
        self.index_prices
            .insert(metadata.symbol.clone(), index_price);
        self.perp_asset_metadata
            .insert(metadata.symbol.clone(), metadata);
        Ok(())
    }

    pub fn apply_market_stats(&mut self, stats: &MarketStatsUpdate) -> Result<(), String> {
        let config = self
            .exchange
            .get_market(&stats.symbol)
            .ok_or_else(|| format!("Unknown symbol: {}", stats.symbol))?;
        let symbol = config.symbol.clone();
        let calc = self
            .market_calculators
            .get(&symbol)
            .ok_or_else(|| format!("Missing calculator for: {}", symbol))?;
        let index_price_ticks = calc
            .price_to_ticks(stats.oracle_price)
            .map_err(|e| format!("Failed to convert index price: {:?}", e))?;

        if let Some(metadata) = self.perp_asset_metadata.get_mut(&symbol) {
            let mark_price_ticks = calc
                .price_to_ticks(stats.mark_price)
                .map_err(|e| format!("Failed to convert mark price: {:?}", e))?;
            metadata.set_mark_price(mark_price_ticks);
        } else {
            let metadata = perp_asset_metadata_from_exchange_config(config, stats, calc)?;
            self.perp_asset_metadata.insert(symbol.clone(), metadata);
        }
        self.index_prices.insert(symbol, index_price_ticks);

        Ok(())
    }

    pub fn has_perp_asset_metadata(&self, symbol: &str) -> bool {
        self.get_perp_asset_metadata(symbol).is_some()
    }

    pub fn initialized_market_count(&self) -> usize {
        self.perp_asset_metadata.len()
    }
}

impl PerpMetadataProvider for PhoenixMetadata {
    fn get_perp_metadata(&self, symbol: &str) -> Option<&PerpAssetMetadata> {
        self.get_perp_asset_metadata(symbol)
    }

    fn get_all_markets(&self) -> Vec<String> {
        self.perp_asset_metadata.keys().cloned().collect()
    }
}

/// Build PerpAssetMetadata from exchange config and market stats.
fn perp_asset_metadata_from_exchange_config(
    config: &ExchangeMarketConfig,
    stats: &MarketStatsUpdate,
    calc: &MarketCalculator,
) -> Result<PerpAssetMetadata, String> {
    let mark_price_ticks = calc
        .price_to_ticks(stats.mark_price)
        .map_err(|e| format!("Failed to convert mark price: {:?}", e))?;
    let leverage_tiers = convert_leverage_tiers(&config.leverage_tiers)?;

    let risk_factors = [
        risk_factor_bps_or_percent_to_bps(
            config.risk_factors.maintenance_bps,
            config.risk_factors.maintenance,
            "maintenance",
        )?,
        risk_factor_bps_or_percent_to_bps(
            config.risk_factors.backstop_bps,
            config.risk_factors.backstop,
            "backstop",
        )?,
        risk_factor_bps_or_percent_to_bps(
            config.risk_factors.high_risk_bps,
            config.risk_factors.high_risk,
            "high_risk",
        )?,
    ];

    let cancel_order_risk_factor = risk_factor_bps_or_percent_to_bps(
        config.risk_factors.cancel_order_bps,
        config.risk_factors.cancel_order,
        "cancel_order",
    )?;
    let upnl_risk_factor = risk_factor_bps_or_percent_to_bps(
        config.risk_factors.upnl_bps,
        config.risk_factors.upnl,
        "upnl",
    )?;
    let upnl_risk_factor_for_withdrawals = risk_factor_bps_or_percent_to_bps(
        config.risk_factors.upnl_for_withdrawals_bps,
        config.risk_factors.upnl_for_withdrawals,
        "upnl_for_withdrawals",
    )?;

    let tick_size = QuoteLotsPerBaseLotPerTick::new(config.tick_size);

    Ok(PerpAssetMetadata::new(
        config.symbol.clone(),
        config.asset_id as u64,
        config.base_lots_decimals as i8,
        mark_price_ticks,
        tick_size,
        leverage_tiers,
        risk_factors,
        cancel_order_risk_factor,
        upnl_risk_factor,
        upnl_risk_factor_for_withdrawals,
    ))
}

/// Convert Exchange API leverage tiers to margin calculation leverage tiers.
fn convert_leverage_tiers(api_tiers: &[ExchangeLeverageTier]) -> Result<LeverageTiers, String> {
    if api_tiers.len() != 4 {
        return Err(format!(
            "Expected exactly 4 leverage tiers, got {}",
            api_tiers.len()
        ));
    }

    let convert_tier = |tier: &ExchangeLeverageTier| -> Result<LeverageTier, String> {
        Ok(LeverageTier {
            upper_bound_size: BaseLots::new(tier.max_size_base_lots),
            max_leverage: Constant::new(tier.max_leverage as u64),
            limit_order_risk_factor: BasisPoints::new(risk_factor_bps_or_percent_to_bps(
                tier.limit_order_risk_factor_bps,
                tier.limit_order_risk_factor,
                "leverage_tier.limit_order_risk_factor",
            )? as u64),
        })
    };

    let tiers: [LeverageTier; 4] = [
        convert_tier(&api_tiers[0])?,
        convert_tier(&api_tiers[1])?,
        convert_tier(&api_tiers[2])?,
        convert_tier(&api_tiers[3])?,
    ];

    LeverageTiers::new(tiers).map_err(|e| e.to_string())
}

fn risk_factor_bps_or_percent_to_bps(
    value_bps: Option<u16>,
    value_percent: f64,
    field: &str,
) -> Result<u16, String> {
    if let Some(value_bps) = value_bps {
        if value_bps > 10_000 {
            return Err(format!(
                "{field} risk factor must be at most 10000 bps, got {value_bps}",
            ));
        }
        return Ok(value_bps);
    }

    risk_factor_percent_to_bps(value_percent, field)
}

fn risk_factor_percent_to_bps(value: f64, field: &str) -> Result<u16, String> {
    if !value.is_finite() {
        return Err(format!("{field} risk factor is not finite"));
    }
    if value < 0.0 || value > 100.0 {
        return Err(format!(
            "{field} risk factor must be between 0 and 100 percent, got {value}",
        ));
    }

    let basis_points = value * 100.0;
    let rounded = basis_points.round();
    if (rounded - basis_points).abs() > 1e-9 {
        return Err(format!(
            "{field} risk factor must resolve to an integer basis point value, got {value}",
        ));
    }

    Ok(rounded as u16)
}

#[cfg(test)]
mod tests {
    use phoenix_rise_math::{SpotCollateralPricing, SpotPrice};

    use super::*;
    use crate::types::prelude::{
        AuthoritySetView, CollateralAssetMetadata, CollateralAssetsResponse, ExchangeDeltaMessage,
        ExchangeKeysView, ExchangeRiskFactors, ExchangeView, JsSafeU64, MarketStatus,
        SpotAssetConfig, SpotOraclePriceView,
    };

    fn market_config() -> ExchangeMarketConfig {
        ExchangeMarketConfig {
            symbol: "SOL-PERP".to_string(),
            display_name: None,
            asset_id: 1,
            market_status: MarketStatus::Active,
            metadata: None,
            market_pubkey: "market".to_string(),
            spline_pubkey: "spline".to_string(),
            tick_size: 1,
            base_lots_decimals: 0,
            taker_fee: 0.0,
            maker_fee: 0.0,
            leverage_tiers: vec![
                ExchangeLeverageTier {
                    max_leverage: 20.0,
                    max_size_base_lots: 1_000,
                    limit_order_risk_factor: 60.0,
                    limit_order_risk_factor_bps: Some(6_000),
                },
                ExchangeLeverageTier {
                    max_leverage: 10.0,
                    max_size_base_lots: 2_000,
                    limit_order_risk_factor: 70.0,
                    limit_order_risk_factor_bps: Some(7_000),
                },
                ExchangeLeverageTier {
                    max_leverage: 5.0,
                    max_size_base_lots: 3_000,
                    limit_order_risk_factor: 80.0,
                    limit_order_risk_factor_bps: Some(8_000),
                },
                ExchangeLeverageTier {
                    max_leverage: 2.0,
                    max_size_base_lots: 4_000,
                    limit_order_risk_factor: 100.0,
                    limit_order_risk_factor_bps: Some(10_000),
                },
            ],
            risk_factors: ExchangeRiskFactors {
                maintenance: 50.0,
                maintenance_bps: Some(5_000),
                backstop: 20.0,
                backstop_bps: Some(2_000),
                high_risk: 10.0,
                high_risk_bps: Some(1_000),
                upnl: 100.0,
                upnl_bps: Some(10_000),
                upnl_for_withdrawals: 1.0,
                upnl_for_withdrawals_bps: Some(100),
                cancel_order: 70.0,
                cancel_order_bps: Some(7_000),
            },
            funding_interval_seconds: 3_600,
            funding_period_seconds: 86_400,
            max_funding_rate_per_interval: 0.0,
            open_interest_cap_base_lots: 1_000_000_u64.into(),
            max_liquidation_size_base_lots: 10_000_u64.into(),
            isolated_only: false,
            stats_snapshot: None,
        }
    }

    fn market_stats() -> MarketStatsUpdate {
        MarketStatsUpdate {
            cumulative_funding_quote_lots_per_base_lot: None,
            symbol: "SOL-PERP".to_string(),
            open_interest: 0.0,
            mark_price: 121.0,
            mid_price: Some(121.0),
            oracle_price: 121.0,
            prev_day_mark_price: 121.0,
            day_volume_usd: 0.0,
            funding_rate: 0.0,
        }
    }

    fn exchange_view() -> ExchangeView {
        let authorities = AuthoritySetView {
            root_authority: "root".to_string(),
            risk_authority: "risk".to_string(),
            market_authority: "market-authority".to_string(),
            oracle_authority: "oracle".to_string(),
        };
        ExchangeView {
            keys: ExchangeKeysView {
                program_id: None,
                global_config: "global-config".to_string(),
                current_authorities: authorities.clone(),
                pending_authorities: authorities,
                canonical_mint: "mint".to_string(),
                global_vault: "vault".to_string(),
                perp_asset_map: "perp-map".to_string(),
                global_trader_index: vec!["gti".to_string()],
                active_trader_buffer: vec!["atb".to_string()],
                withdraw_queue: "withdraw-queue".to_string(),
            },
            markets: [("SOL-PERP".to_string(), market_config())]
                .into_iter()
                .collect(),
        }
    }

    #[test]
    fn account_market_snapshot_preserves_units_and_rejects_incompatible_identity() {
        let mut metadata = PhoenixMetadata::new(exchange_view());
        let mut snapshot = PerpAssetMetadata {
            symbol: "sol-perp".into(),
            asset_id: 1,
            base_lot_decimals: 0,
            tick_size: QuoteLotsPerBaseLotPerTick::new(1),
            mark_price: Ticks::new(123_456_789),
            cumulative_funding_rate: phoenix_rise_math::SignedQuoteLotsPerBaseLot::new(
                9_007_199_254_740_993,
            ),
            ..PerpAssetMetadata::default()
        };
        metadata
            .apply_market_snapshot(snapshot.clone(), Ticks::new(123_456_788))
            .unwrap();
        let market = metadata.get_perp_asset_metadata("SOL-PERP").unwrap();
        assert_eq!(market.symbol, "SOL-PERP");
        assert_eq!(market.mark_price.as_inner(), 123_456_789);
        assert_eq!(
            market.cumulative_funding_rate.as_inner(),
            9_007_199_254_740_993
        );
        assert_eq!(
            metadata.get_index_price("SOL-PERP").unwrap().as_inner(),
            123_456_788
        );
        snapshot.tick_size = QuoteLotsPerBaseLotPerTick::new(10);
        assert!(
            metadata
                .apply_market_snapshot(snapshot, Ticks::new(1))
                .is_err()
        );
        assert_eq!(
            metadata.get_index_price("SOL-PERP").unwrap().as_inner(),
            123_456_788
        );
    }

    #[test]
    fn mixed_case_market_metadata_uses_canonical_symbol() {
        let mut exchange = exchange_view();
        let mut market = market_config();
        market.symbol = "kBONK".to_string();
        market.isolated_only = true;
        exchange.markets.insert(market.symbol.clone(), market);
        let mut metadata = PhoenixMetadata::new(exchange);

        for symbol in ["kBONK", "kbonk", "KBONK"] {
            assert_eq!(metadata.get_market(symbol).unwrap().symbol, "kBONK");
            assert!(metadata.get_market_calculator(symbol).is_some());
            assert!(metadata.is_isolated_only(symbol));
        }

        let mut stats = market_stats();
        stats.symbol = "KBONK".to_string();
        metadata.apply_market_stats(&stats).unwrap();
        for symbol in ["kBONK", "kbonk", "KBONK"] {
            assert!(metadata.has_perp_asset_metadata(symbol));
            assert!(metadata.get_perp_asset_metadata_mut(symbol).is_some());
            assert!(metadata.get_index_price(symbol).is_some());
        }
        assert!(metadata.perp_asset_metadata.contains_key("kBONK"));
        assert!(!metadata.perp_asset_metadata.contains_key("KBONK"));
    }

    #[test]
    fn exchange_config_risk_factors_convert_percentages_to_basis_points() {
        let config = market_config();
        let calc = MarketCalculator::new(
            config.base_lots_decimals,
            QuoteLotsPerBaseLotPerTick::new(config.tick_size),
        );
        let metadata =
            perp_asset_metadata_from_exchange_config(&config, &market_stats(), &calc).unwrap();

        assert_eq!(metadata.risk_factors, [5_000, 2_000, 1_000]);
        assert_eq!(metadata.cancel_order_risk_factor, 7_000);
        assert_eq!(metadata.upnl_risk_factor, 10_000);
        assert_eq!(metadata.upnl_risk_factor_for_withdrawals, 100);
        assert_eq!(
            metadata
                .leverage_tiers()
                .get_limit_order_risk_factor(BaseLots::new(1)),
            BasisPoints::new(6_000)
        );
    }

    #[test]
    fn collateral_registry_builds_the_spot_margin_context() {
        let mut metadata = PhoenixMetadata::new(exchange_view());
        let mut response = CollateralAssetsResponse {
            slot: None,
            assets: vec![CollateralAssetMetadata {
                metadata: None,
                asset_index: 0xffff_0000,
                symbol: "SOL".to_string(),
                decimals: 9,
                spot: Some(SpotAssetConfig {
                    is_active: false,
                    mint: None,
                    perp_asset_index: Some(1),
                    perp_market_symbol: None,
                    max_per_trader_balance: JsSafeU64::from(10),
                    max_global_balance: JsSafeU64::from(20),
                    curr_global_balance: JsSafeU64::from(3),
                    min_margin_discount_bps: 500,
                    max_margin_discount_bps: 1_000,
                    max_liquidation_discount_bps: 0,
                    min_liquidation_slippage_bps: 0,
                    max_liquidation_size: JsSafeU64::from(5),
                    oracle_price: None,
                }),
            }],
        };

        assert!(!metadata.apply_spot_collaterals(response.clone()).unwrap());
        assert!(metadata.spot_collateral_params().is_empty());

        response.assets[0].spot.as_mut().unwrap().is_active = true;
        assert!(metadata.apply_spot_collaterals(response.clone()).unwrap());

        let spot = metadata.spot_collateral_params();
        assert_eq!(spot.len(), 1);
        assert_eq!(spot[0].asset_index, 0xffff_0000);
        assert_eq!(
            spot[0].pricing,
            SpotCollateralPricing::Perp {
                symbol: "SOL-PERP".to_string()
            }
        );
        assert_eq!(spot[0].min_margin_discount, BasisPoints::new(500));
        assert_eq!(
            metadata.collateral_pricing_symbols().collect::<Vec<_>>(),
            vec!["SOL-PERP"]
        );

        assert!(!metadata.apply_spot_collaterals(response.clone()).unwrap());
        response.assets[0]
            .spot
            .as_mut()
            .unwrap()
            .min_margin_discount_bps = 600;
        assert!(
            metadata
                .apply_exchange_message(ExchangeMessage::Delta(ExchangeDeltaMessage {
                    version: 1,
                    sequence_number: JsSafeU64::from(1),
                    slot: 1,
                    slot_index: 0,
                    ops: vec![ExchangeDeltaOp::SpotCollateralsUpdated {
                        assets: response.assets.clone(),
                    }],
                }))
                .unwrap()
        );
        assert_eq!(
            metadata.spot_collateral_params()[0].min_margin_discount,
            BasisPoints::new(600)
        );

        // An asset not bound to a perp is valued at its own oracle price.
        let spot = response.assets[0].spot.as_mut().unwrap();
        spot.perp_asset_index = None;
        spot.oracle_price = Some(SpotOraclePriceView {
            ticks: JsSafeU64::from(1_234),
            tick_size: JsSafeU64::from(1),
            base_lot_decimals: 2,
            last_update_slot: Some(JsSafeU64::from(100)),
            last_update_timestamp: Some(JsSafeU64::from(1_733_068_800)),
            stale_threshold_slots: Some(JsSafeU64::from(150)),
            hard_stale_multiplier: Some(10),
        });
        response.slot = Some(JsSafeU64::from(100));
        assert!(metadata.apply_spot_collaterals(response.clone()).unwrap());
        assert_eq!(
            metadata.spot_collateral_params()[0].pricing,
            SpotCollateralPricing::Oracle(SpotPrice {
                ticks: Ticks::new(1_234),
                tick_size: QuoteLotsPerBaseLotPerTick::new(1),
                base_lot_decimals: 2,
            })
        );
        assert_eq!(metadata.collateral_pricing_symbols().count(), 0);

        let stats_update = crate::types::prelude::SpotCollateralStatsUpdate {
            slot: 105,
            slot_index: 2,
            assets: vec![crate::types::prelude::SpotCollateralStatsData {
                asset_index: 0xFFFF_0000,
                symbol: "SOL".to_string(),
                decimals: 9,
                perp_asset_index: None,
                max_global_balance: JsSafeU64::from(20_000_000_000),
                curr_global_balance: JsSafeU64::from(3_000_000_000),
                remaining_global_balance: JsSafeU64::from(17_000_000_000),
                oracle_price: Some(SpotOraclePriceView {
                    ticks: JsSafeU64::from(1_500),
                    tick_size: JsSafeU64::from(1),
                    base_lot_decimals: 2,
                    last_update_slot: Some(JsSafeU64::from(104)),
                    last_update_timestamp: Some(JsSafeU64::from(1_733_068_805)),
                    stale_threshold_slots: Some(JsSafeU64::from(150)),
                    hard_stale_multiplier: Some(10),
                }),
            }],
            events: None,
        };
        assert!(metadata.apply_spot_collateral_stats(&stats_update));
        assert_eq!(
            metadata.spot_collateral_params()[0].max_global_balance,
            20_000_000_000
        );
        assert_eq!(
            metadata.spot_collateral_params()[0].curr_global_balance,
            3_000_000_000
        );
        assert_eq!(
            metadata.spot_collateral_params()[0].pricing,
            SpotCollateralPricing::Oracle(SpotPrice {
                ticks: Ticks::new(1_500),
                tick_size: QuoteLotsPerBaseLotPerTick::new(1),
                base_lot_decimals: 2,
            })
        );
        assert!(!metadata.apply_spot_collateral_stats(&stats_update));

        let mut older_stats = stats_update;
        older_stats.slot_index = 1;
        older_stats.assets[0].max_global_balance = 25.into();
        older_stats.assets[0].curr_global_balance = 4.into();
        older_stats.assets[0].oracle_price.as_mut().unwrap().ticks = 1_300.into();
        assert!(!metadata.apply_spot_collateral_stats(&older_stats));

        response.assets[0]
            .spot
            .as_mut()
            .unwrap()
            .min_margin_discount_bps = 650;
        assert!(
            metadata
                .apply_exchange_message(ExchangeMessage::Delta(ExchangeDeltaMessage {
                    version: 1,
                    sequence_number: 2.into(),
                    slot: 105,
                    slot_index: 1,
                    ops: vec![ExchangeDeltaOp::SpotCollateralsUpdated {
                        assets: response.assets.clone(),
                    }],
                }))
                .unwrap()
        );
        let [params] = metadata.spot_collateral_params() else {
            panic!("expected one spot collateral asset");
        };
        assert_eq!(params.min_margin_discount, BasisPoints::new(650));
        assert_eq!(params.max_global_balance, 20_000_000_000);
        assert_eq!(params.curr_global_balance, 3_000_000_000);
        assert!(
            matches!(params.pricing, SpotCollateralPricing::Oracle(price) if price.ticks == Ticks::new(1_500))
        );

        let mut slotless = response.clone();
        slotless.slot = None;
        let quote = slotless.assets[0]
            .spot
            .as_mut()
            .unwrap()
            .oracle_price
            .as_mut()
            .unwrap();
        quote.ticks = 1_800.into();
        assert!(metadata.apply_spot_collaterals(slotless.clone()).unwrap());
        let params = &metadata.spot_collateral_params()[0];
        assert_eq!(params.max_global_balance, 20);
        assert!(
            matches!(params.pricing, SpotCollateralPricing::Oracle(price) if price.ticks == Ticks::new(1_500))
        );

        slotless.assets[0]
            .spot
            .as_mut()
            .unwrap()
            .oracle_price
            .as_mut()
            .unwrap()
            .last_update_slot = Some(105.into());
        assert!(metadata.apply_spot_collaterals(slotless).unwrap());
        older_stats.slot_index = 3;
        assert!(metadata.apply_spot_collateral_stats(&older_stats));
        let params = &metadata.spot_collateral_params()[0];
        assert_eq!(params.max_global_balance, 25);
        assert!(
            matches!(params.pricing, SpotCollateralPricing::Oracle(price) if price.ticks == Ticks::new(1_800))
        );

        response.slot = Some(106.into());
        assert!(metadata.apply_spot_collaterals(response).unwrap());
        older_stats.slot_index = 4;
        assert!(!metadata.apply_spot_collateral_stats(&older_stats));
        assert_eq!(metadata.spot_collateral_params()[0].max_global_balance, 20);
    }

    #[test]
    fn rejects_out_of_range_risk_factor_values() {
        let mut config = market_config();
        config.risk_factors.maintenance_bps = None;
        config.risk_factors.maintenance = 500.0;
        let calc = MarketCalculator::new(
            config.base_lots_decimals,
            QuoteLotsPerBaseLotPerTick::new(config.tick_size),
        );
        let err =
            perp_asset_metadata_from_exchange_config(&config, &market_stats(), &calc).unwrap_err();

        assert!(err.contains("maintenance risk factor must be between 0 and 100 percent"));
    }

    #[test]
    fn exchange_config_prefers_basis_point_risk_factors() {
        let mut config = market_config();
        config.risk_factors.maintenance = 0.5;
        config.risk_factors.maintenance_bps = Some(5_000);
        config.leverage_tiers[0].limit_order_risk_factor = 0.6;
        config.leverage_tiers[0].limit_order_risk_factor_bps = Some(6_000);
        let calc = MarketCalculator::new(
            config.base_lots_decimals,
            QuoteLotsPerBaseLotPerTick::new(config.tick_size),
        );
        let metadata =
            perp_asset_metadata_from_exchange_config(&config, &market_stats(), &calc).unwrap();

        assert_eq!(metadata.risk_factors[0], 5_000);
        assert_eq!(
            metadata
                .leverage_tiers()
                .get_limit_order_risk_factor(BaseLots::new(1)),
            BasisPoints::new(6_000)
        );
    }
}
