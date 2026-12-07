//! Exchange metadata caching for Phoenix SDK.

use std::collections::{HashMap, HashSet};

use phoenix_rise_math::{
    BaseLots, BasisPoints, Constant, LeverageTier, LeverageTiers, MarketCalculator,
    PerpAssetMetadata, PerpMetadataProvider, QuoteLotsPerBaseLotPerTick, SignedQuoteLotsPerBaseLot,
    SpotCollateralInput, SpotCollateralParams, SpotCollateralPricing, SpotPrice, Ticks,
};

use crate::exchange_cache::{apply_risk_tier_bps, percent_to_basis_points};
use crate::types::prelude::{
    CollateralAssetMetadata, CollateralAssetsResponse, ExchangeDeltaOp, ExchangeKeysView,
    ExchangeLeverageTier, ExchangeMarketConfig, ExchangeMarketParameterUpdate, ExchangeMessage,
    ExchangeResponse, ExchangeSnapshotView, ExchangeView, MarketStatsUpdate, MarketStatsV2Update,
    MarketStatus, SpotCollateralStatsUpdate, SpotOraclePriceView,
};

/// Spot collateral parameters for one asset read from a source other than
/// the API registry, such as the on-chain global configuration and perp
/// asset map, with the data the registry would otherwise supply.
#[derive(Debug, Clone, PartialEq)]
pub struct SpotCollateralSource {
    pub params: SpotCollateralParams,
    /// SPL mint (base58); `None` for native SOL.
    pub mint: Option<String>,
    /// Slot of the standalone oracle price in `params.pricing`, if
    /// oracle-priced. Later `spotCollateralStats` prices older than this are
    /// ignored.
    pub oracle_last_update_slot: Option<u64>,
}

/// Spot collateral read from a source other than the API registry, for
/// [`PhoenixMetadata::set_spot_collateral_sources`].
#[derive(Debug, Clone, Default, PartialEq)]
pub struct SpotCollateralSources {
    /// Assets that count toward margin.
    pub sources: Vec<SpotCollateralSource>,
    /// Asset indices whose standalone oracle has a zero stale threshold, so
    /// they value at zero. A later registry update that omits the threshold
    /// (the `exchange` channel strips it) cannot re-enable them.
    pub disabled_oracle_assets: Vec<u32>,
}

/// Consolidated exchange metadata for Phoenix SDK.
#[derive(Debug, Clone)]
pub struct PhoenixMetadata {
    exchange: ExchangeView,
    market_calculators: HashMap<String, MarketCalculator>,
    perp_asset_metadata: HashMap<String, PerpAssetMetadata>,
    observed_funding: HashMap<String, SignedQuoteLotsPerBaseLot>,
    index_prices: HashMap<String, Ticks>,
    isolated_only_markets: HashSet<String>,
    spot_collateral_params: Vec<SpotCollateralParams>,
    spot_collateral_registry_position: Option<(u64, u32)>,
    spot_collateral_oracle_slots: HashMap<u32, u64>,
    /// Oracle-priced assets last seen with a zero stale threshold. A registry
    /// that omits the threshold (the `exchange` channel strips it) cannot
    /// re-enable them; an explicit positive threshold does.
    spot_collateral_disabled_oracles: OracleThresholds,
    /// Parameters of disabled standalone-oracle assets, kept out of
    /// `spot_collateral_params` so they value at zero, and restored when a
    /// stats batch re-enables the oracle without a registry update.
    spot_collateral_disabled_params: HashMap<u32, SpotCollateralParams>,
    last_spot_collateral_stats: Option<SpotCollateralStatsUpdate>,
    spot_collateral_mints: HashMap<u32, String>,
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
            observed_funding: HashMap::new(),
            index_prices: HashMap::new(),
            isolated_only_markets,
            spot_collateral_params: Vec::new(),
            spot_collateral_registry_position: None,
            spot_collateral_oracle_slots: HashMap::new(),
            spot_collateral_disabled_oracles: OracleThresholds::default(),
            spot_collateral_disabled_params: HashMap::new(),
            last_spot_collateral_stats: None,
            spot_collateral_mints: HashMap::new(),
        }
    }

    /// Build metadata from an `exchange` websocket snapshot or an
    /// RPC-backed [`ExchangeSnapshotView`], including its spot collateral
    /// registry.
    ///
    /// Perp prices are not part of the snapshot; apply `marketStatsV2` (or
    /// `market`) updates before computing margin.
    pub fn from_exchange_snapshot(snapshot: &ExchangeSnapshotView) -> Result<Self, String> {
        let mut metadata = Self::new(ExchangeResponse::from(snapshot.clone()).into());
        metadata.apply_spot_collateral_registry(
            snapshot.spot_collaterals.clone(),
            Some((snapshot.slot, snapshot.slot_index)),
        )?;
        Ok(metadata)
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
        let mut mints = HashMap::new();
        let mut disabled_oracles = self.spot_collateral_disabled_oracles.clone();
        let mut disabled_params = HashMap::new();
        for asset in &assets {
            let asset_index = u32::try_from(asset.asset_index).ok();
            if let (Some(asset_index), Some(mint)) = (
                asset_index,
                asset.spot.as_ref().and_then(|spot| spot.mint.clone()),
            ) {
                mints.insert(asset_index, mint);
            }
            let oracle = asset
                .spot
                .as_ref()
                .and_then(|spot| spot.oracle_price.as_ref());
            if let Some(asset_index) = asset_index {
                disabled_oracles.record(asset_index, oracle, position);
            }
            // The DTO owns the canonical conversion; this crate only supplies
            // the perp-index → symbol join from its market map.
            if let Some(mut entry) = asset.margin_params(|perp_asset_index| {
                self.exchange
                    .markets
                    .values()
                    .find(|market| market.asset_id == perp_asset_index)
                    .map(|market| market.symbol.clone())
            })? {
                if let SpotCollateralPricing::Oracle(price) = &mut entry.pricing {
                    if disabled_oracles.contains(entry.asset_index) {
                        disabled_params.insert(entry.asset_index, entry);
                        continue;
                    }
                    let incoming_slot = oracle
                        .and_then(|oracle| oracle.last_update_slot)
                        .map(|slot| slot.into_inner());
                    let previous = self
                        .spot_collateral_oracle_slots
                        .get(&entry.asset_index)
                        .copied()
                        .zip(
                            self.spot_collateral_params
                                .iter()
                                .find(|params| params.asset_index == entry.asset_index)
                                .and_then(|params| match params.pricing {
                                    SpotCollateralPricing::Oracle(previous) => Some(previous),
                                    SpotCollateralPricing::Perp { .. } => None,
                                }),
                        );
                    // A slotless price (the `exchange` channel strips the
                    // slot) or an older one never replaces a slotted price.
                    match (incoming_slot, previous) {
                        (incoming, Some((current_slot, previous_price)))
                            if incoming.is_none_or(|incoming| incoming < current_slot) =>
                        {
                            *price = previous_price;
                            oracle_slots.insert(entry.asset_index, current_slot);
                        }
                        (Some(incoming), _) => {
                            oracle_slots.insert(entry.asset_index, incoming);
                        }
                        (None, _) => {}
                    }
                }
                params.push(entry);
            }
        }
        // A registry without a position cannot be ordered against the last
        // stats batch, so the batch's live balances are kept.
        if let Some(stats) = &self.last_spot_collateral_stats
            && position.is_none_or(|position| (stats.slot, stats.slot_index) >= position)
        {
            Self::merge_spot_collateral_stats(
                &mut params,
                stats,
                &mut oracle_slots,
                &mut disabled_oracles,
                &mut disabled_params,
            );
        }
        self.spot_collateral_oracle_slots = oracle_slots;
        self.spot_collateral_disabled_oracles = disabled_oracles;
        self.spot_collateral_disabled_params = disabled_params;
        self.spot_collateral_mints = mints;
        self.spot_collateral_registry_position =
            position.or(self.spot_collateral_registry_position);
        let changed = self.spot_collateral_params != params;
        self.spot_collateral_params = params;
        Ok(changed)
    }

    /// Apply an `exchange` channel message.
    ///
    /// Snapshots replace the market set; market deltas add, update or delete
    /// markets, keeping calculators, isolated-only flags and margin metadata
    /// in sync. Snapshots and `spotCollateralsUpdated` deltas replace the spot
    /// collateral registry. Returns `true` if the spot collateral parameters
    /// changed.
    pub fn apply_exchange_message(&mut self, message: ExchangeMessage) -> Result<bool, String> {
        match message {
            ExchangeMessage::Snapshot(snapshot) => {
                if !snapshot.markets.is_empty() {
                    let incoming = snapshot
                        .markets
                        .iter()
                        .map(ExchangeMarketConfig::from)
                        .collect::<Vec<_>>();
                    let incoming_symbols = incoming
                        .iter()
                        .map(|config| config.symbol.to_ascii_lowercase())
                        .collect::<HashSet<_>>();
                    let removed = self
                        .exchange
                        .markets
                        .values()
                        .filter(|market| {
                            !incoming_symbols.contains(&market.symbol.to_ascii_lowercase())
                        })
                        .map(|market| market.symbol.clone())
                        .collect::<Vec<_>>();
                    for symbol in removed {
                        self.remove_market(&symbol);
                    }
                    // Resolve each incoming symbol through one normalized map
                    // rather than `get_market`'s case-insensitive scan.
                    // Ambiguous case variants resolve to no previous market,
                    // as `get_market` does.
                    let mut keys_by_lowercase = HashMap::<String, Option<String>>::new();
                    for (key, market) in &self.exchange.markets {
                        keys_by_lowercase
                            .entry(market.symbol.to_ascii_lowercase())
                            .and_modify(|existing| *existing = None)
                            .or_insert_with(|| Some(key.clone()));
                    }
                    for config in incoming {
                        let lowercase = config.symbol.to_ascii_lowercase();
                        let previous = self
                            .exchange
                            .markets
                            .get(&config.symbol)
                            .or_else(|| {
                                keys_by_lowercase
                                    .get(&lowercase)
                                    .and_then(Option::as_ref)
                                    .and_then(|key| self.exchange.markets.get(key))
                            })
                            .cloned();
                        let key = config.symbol.clone();
                        self.upsert_market_over(config, previous)?;
                        keys_by_lowercase.insert(lowercase, Some(key));
                    }
                }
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
                let mut assets = None;
                for op in delta.ops {
                    match op {
                        ExchangeDeltaOp::SpotCollateralsUpdated { assets: next } => {
                            assets = Some(next);
                        }
                        ExchangeDeltaOp::MarketAdded { market } => {
                            self.upsert_market(ExchangeMarketConfig::from(&market))?;
                        }
                        ExchangeDeltaOp::MarketParameterUpdated { symbol, update } => {
                            self.update_market(&symbol, |config| {
                                apply_market_parameter_update(config, &update)
                            })?;
                        }
                        ExchangeDeltaOp::MarketStatusChanged {
                            symbol,
                            new_market_status,
                            ..
                        } => {
                            self.update_market(&symbol, |config| {
                                config.market_status = new_market_status
                            })?;
                        }
                        ExchangeDeltaOp::MarketClosed { symbol, .. } => {
                            self.update_market(&symbol, |config| {
                                config.market_status = MarketStatus::Closed
                            })?;
                        }
                        ExchangeDeltaOp::MarketTombstoned { symbol, .. } => {
                            self.update_market(&symbol, |config| {
                                config.market_status = MarketStatus::Tombstoned
                            })?;
                        }
                        ExchangeDeltaOp::MarketMetadataUpdated { symbol, metadata } => {
                            self.update_market(&symbol, |config| config.metadata = metadata)?;
                        }
                        ExchangeDeltaOp::MarketDeleted { symbol, .. } => {
                            if let Some(symbol) =
                                self.get_market(&symbol).map(|market| market.symbol.clone())
                            {
                                self.remove_market(&symbol);
                            }
                        }
                        ExchangeDeltaOp::ExchangeKeysUpdated { .. }
                        | ExchangeDeltaOp::ExchangeStatusChanged { .. }
                        | ExchangeDeltaOp::Unknown => {}
                    }
                }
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

    /// Insert or replace a market's configuration and its derived state.
    /// Margin metadata already built from market stats is rebuilt at its
    /// current mark price; if the price scale changed, it and the index price
    /// are dropped until the next stats update, since prices in ticks no
    /// longer apply.
    fn upsert_market(&mut self, config: ExchangeMarketConfig) -> Result<(), String> {
        let previous = self.exchange.get_market(&config.symbol).cloned();
        self.upsert_market_over(config, previous)
    }

    /// [`Self::upsert_market`] with the market it replaces already resolved.
    fn upsert_market_over(
        &mut self,
        mut config: ExchangeMarketConfig,
        previous: Option<ExchangeMarketConfig>,
    ) -> Result<(), String> {
        let mut observed_funding = None;
        let mut perp_metadata = None;
        let mut index_price = None;
        if let Some(previous) = &previous {
            if previous.tick_size == config.tick_size
                && previous.base_lots_decimals == config.base_lots_decimals
            {
                perp_metadata = self
                    .perp_asset_metadata
                    .get(&previous.symbol)
                    .map(|existing| {
                        perp_asset_metadata_from_config(&config, existing.mark_price).map(
                            |mut metadata| {
                                // Config deltas carry no funding; keep the
                                // live accumulator from market stats.
                                metadata.cumulative_funding_rate = existing.cumulative_funding_rate;
                                metadata
                            },
                        )
                    })
                    .transpose()?;
                observed_funding = self.observed_funding.get(&previous.symbol).copied();
                index_price = self.index_prices.get(&previous.symbol).copied();
            }
            if config.stats_snapshot.is_none() {
                config.stats_snapshot = previous.stats_snapshot.clone();
            }
            self.remove_market(&previous.symbol);
        }
        let symbol = config.symbol.clone();
        self.market_calculators.insert(
            symbol.clone(),
            MarketCalculator::new(
                config.base_lots_decimals,
                QuoteLotsPerBaseLotPerTick::new(config.tick_size),
            ),
        );
        if config.isolated_only {
            self.isolated_only_markets.insert(symbol.clone());
        }
        if let Some(rate) = observed_funding {
            self.observed_funding.insert(symbol.clone(), rate);
        }
        if let Some(metadata) = perp_metadata {
            self.perp_asset_metadata.insert(symbol.clone(), metadata);
        }
        if let Some(price) = index_price {
            self.index_prices.insert(symbol.clone(), price);
        }
        self.exchange.markets.insert(symbol, config);
        Ok(())
    }

    fn update_market(
        &mut self,
        symbol: &str,
        update: impl FnOnce(&mut ExchangeMarketConfig),
    ) -> Result<(), String> {
        let Some(mut config) = self.exchange.get_market(symbol).cloned() else {
            return Ok(());
        };
        update(&mut config);
        self.upsert_market(config)
    }

    /// Remove a market by its canonical symbol.
    fn remove_market(&mut self, symbol: &str) {
        // Markets are keyed by canonical symbol; scan only for a view built
        // with other keys.
        if self.exchange.markets.remove(symbol).is_none() {
            self.exchange
                .markets
                .retain(|_, market| market.symbol != symbol);
        }
        self.market_calculators.remove(symbol);
        self.isolated_only_markets.remove(symbol);
        self.perp_asset_metadata.remove(symbol);
        self.observed_funding.remove(symbol);
        self.index_prices.remove(symbol);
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
            // Prices and balances are stale, but an explicit oracle threshold
            // newer than the last one recorded still applies.
            return self.apply_spot_collateral_thresholds(update);
        }
        let changed = Self::merge_spot_collateral_stats(
            &mut self.spot_collateral_params,
            update,
            &mut self.spot_collateral_oracle_slots,
            &mut self.spot_collateral_disabled_oracles,
            &mut self.spot_collateral_disabled_params,
        );
        self.last_spot_collateral_stats = Some(update.clone());
        changed
    }

    fn apply_spot_collateral_thresholds(&mut self, update: &SpotCollateralStatsUpdate) -> bool {
        let mut changed = false;
        for stats in &update.assets {
            let Ok(asset_index) = u32::try_from(stats.asset_index) else {
                continue;
            };
            self.spot_collateral_disabled_oracles.record(
                asset_index,
                stats.oracle_price.as_ref(),
                Some((update.slot, update.slot_index)),
            );
            changed |= Self::park_or_restore_oracle(
                &mut self.spot_collateral_params,
                asset_index,
                &mut self.spot_collateral_oracle_slots,
                &self.spot_collateral_disabled_oracles,
                &mut self.spot_collateral_disabled_params,
            );
        }
        changed
    }

    /// Move an oracle-priced asset out of `collaterals` while its oracle is
    /// disabled, so it values at zero, and back once it is re-enabled.
    /// Returns `true` if `collaterals` changed.
    fn park_or_restore_oracle(
        collaterals: &mut Vec<SpotCollateralParams>,
        asset_index: u32,
        oracle_slots: &mut HashMap<u32, u64>,
        disabled_oracles: &OracleThresholds,
        disabled_params: &mut HashMap<u32, SpotCollateralParams>,
    ) -> bool {
        if disabled_oracles.contains(asset_index) {
            if let Some(position) = collaterals.iter().position(|entry| {
                entry.asset_index == asset_index
                    && matches!(entry.pricing, SpotCollateralPricing::Oracle(_))
            }) {
                disabled_params.insert(asset_index, collaterals.remove(position));
                oracle_slots.remove(&asset_index);
                return true;
            }
        } else if let Some(entry) = disabled_params.remove(&asset_index) {
            collaterals.push(entry);
            return true;
        }
        false
    }

    fn merge_spot_collateral_stats(
        collaterals: &mut Vec<SpotCollateralParams>,
        update: &SpotCollateralStatsUpdate,
        oracle_slots: &mut HashMap<u32, u64>,
        disabled_oracles: &mut OracleThresholds,
        disabled_params: &mut HashMap<u32, SpotCollateralParams>,
    ) -> bool {
        let mut changed = false;
        for stats in &update.assets {
            let Ok(asset_index) = u32::try_from(stats.asset_index) else {
                continue;
            };
            disabled_oracles.record(
                asset_index,
                stats.oracle_price.as_ref(),
                Some((update.slot, update.slot_index)),
            );
            changed |= Self::park_or_restore_oracle(
                collaterals,
                asset_index,
                oracle_slots,
                disabled_oracles,
                disabled_params,
            );
            if disabled_params.contains_key(&asset_index) {
                // A disabled standalone oracle leaves the asset unvalued until
                // an explicit positive threshold re-enables it.
                continue;
            }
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

    /// Replace the spot collateral parameters with ones read from another
    /// source, such as the on-chain global configuration and perp asset map.
    /// Returns `true` if they changed.
    ///
    /// Later registry snapshots, deltas or REST responses replace these again;
    /// later `spotCollateralStats` batches patch them. Registry mints are kept
    /// for assets still present; use [`Self::set_spot_collateral_sources`] to
    /// also set mints and oracle price slots.
    pub fn set_spot_collateral_params(&mut self, params: Vec<SpotCollateralParams>) -> bool {
        let mints = std::mem::take(&mut self.spot_collateral_mints)
            .into_iter()
            .filter(|(asset_index, _)| params.iter().any(|p| p.asset_index == *asset_index))
            .collect();
        self.replace_spot_collateral_params(params, mints, HashMap::new())
    }

    /// Replace the spot collateral parameters, mints, oracle price slots and
    /// disabled standalone oracles with ones read from another source, such as
    /// `spot_collateral_sources_from_on_chain` in the core crate. Returns
    /// `true` if the parameters changed.
    ///
    /// Ordering against earlier registry and `spotCollateralStats` data is
    /// reset: later registry snapshots, deltas or REST responses replace these
    /// again, and later `spotCollateralStats` batches patch them.
    pub fn set_spot_collateral_sources(&mut self, sources: SpotCollateralSources) -> bool {
        let SpotCollateralSources {
            sources,
            disabled_oracle_assets,
        } = sources;
        let mut params = Vec::with_capacity(sources.len());
        let mut mints = HashMap::new();
        let mut oracle_slots = HashMap::new();
        for source in sources {
            if let Some(mint) = source.mint {
                mints.insert(source.params.asset_index, mint);
            }
            if let (SpotCollateralPricing::Oracle(_), Some(slot)) =
                (&source.params.pricing, source.oracle_last_update_slot)
            {
                oracle_slots.insert(source.params.asset_index, slot);
            }
            params.push(source.params);
        }
        let changed = self.replace_spot_collateral_params(params, mints, oracle_slots);
        self.spot_collateral_disabled_oracles = OracleThresholds::unordered(disabled_oracle_assets);
        changed
    }

    fn replace_spot_collateral_params(
        &mut self,
        params: Vec<SpotCollateralParams>,
        mints: HashMap<u32, String>,
        oracle_slots: HashMap<u32, u64>,
    ) -> bool {
        let changed = self.spot_collateral_params != params;
        self.spot_collateral_params = params;
        self.spot_collateral_mints = mints;
        self.spot_collateral_oracle_slots = oracle_slots;
        self.spot_collateral_disabled_oracles.clear();
        self.spot_collateral_disabled_params.clear();
        self.last_spot_collateral_stats = None;
        self.spot_collateral_registry_position = None;
        changed
    }

    /// SPL mint (base58) of a spot collateral asset from the registry, or
    /// `None` for native SOL or an unknown asset.
    pub fn spot_collateral_mint(&self, asset_index: u32) -> Option<&str> {
        self.spot_collateral_mints
            .get(&asset_index)
            .map(String::as_str)
    }

    /// Margin valuation input for `balance` native units of a spot collateral
    /// asset: the discount curve from the registry and its current price
    /// (the pricing perp's index price, or the asset's own oracle price).
    ///
    /// Returns `None` for an asset without parameters. A perp-priced asset
    /// whose market has no index price yet gets `price: None`, which values it
    /// at zero.
    pub fn spot_collateral_input(
        &self,
        asset_index: u32,
        balance: u64,
    ) -> Option<SpotCollateralInput> {
        let params = self
            .spot_collateral_params
            .iter()
            .find(|params| params.asset_index == asset_index)?;
        let decimals = u8::try_from(params.decimals).ok()?;
        let min_margin_discount_bps = u16::try_from(params.min_margin_discount.as_inner()).ok()?;
        let max_margin_discount_bps = u16::try_from(params.max_margin_discount.as_inner()).ok()?;
        let (perp_symbol, price) = match &params.pricing {
            SpotCollateralPricing::Perp { symbol } => (
                Some(symbol.clone()),
                self.get_index_price(symbol)
                    .zip(self.get_perp_asset_metadata(symbol))
                    .map(|(ticks, market)| SpotPrice {
                        ticks,
                        tick_size: market.tick_size(),
                        base_lot_decimals: market.base_lot_decimals(),
                    }),
            ),
            SpotCollateralPricing::Oracle(price) => (None, Some(*price)),
        };
        Some(SpotCollateralInput {
            asset_index,
            symbol: params.symbol.clone(),
            perp_symbol,
            price,
            balance,
            decimals,
            max_global_balance: params.max_global_balance,
            min_margin_discount_bps,
            max_margin_discount_bps,
        })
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

    pub(crate) fn reset_observed_funding(&mut self) {
        self.observed_funding.clear();
    }

    pub(crate) fn observed_funding(&self, symbol: &str) -> Option<SignedQuoteLotsPerBaseLot> {
        self.observed_funding
            .get(&self.get_market(symbol)?.symbol)
            .copied()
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
        let cumulative_funding = cumulative_funding_from_stats(stats)?;

        if let Some(metadata) = self.perp_asset_metadata.get_mut(&symbol) {
            let mark_price_ticks = calc
                .price_to_ticks(stats.mark_price)
                .map_err(|e| format!("Failed to convert mark price: {:?}", e))?;
            metadata.set_mark_price(mark_price_ticks);
            if let Some(cumulative_funding) = cumulative_funding {
                metadata.cumulative_funding_rate = cumulative_funding;
            }
        } else {
            let mut metadata = perp_asset_metadata_from_exchange_config(config, stats, calc)?;
            if let Some(cumulative_funding) = cumulative_funding.or_else(|| {
                config.stats_snapshot.as_ref().map(|snapshot| {
                    SignedQuoteLotsPerBaseLot::new(snapshot.cumulative_funding_rate.as_inner())
                })
            }) {
                metadata.cumulative_funding_rate = cumulative_funding;
            }
            self.perp_asset_metadata.insert(symbol.clone(), metadata);
        }
        if let Some(rate) = cumulative_funding {
            self.observed_funding.insert(symbol.clone(), rate);
        }
        self.index_prices.insert(symbol, index_price_ticks);

        Ok(())
    }

    /// Apply mark and index prices from a batched `marketStatsV2` update.
    ///
    /// Entries for unknown symbols are skipped. Returns `true` if any market's
    /// prices were applied.
    pub fn apply_market_stats_v2(&mut self, update: &MarketStatsV2Update) -> bool {
        let mut applied = false;
        for stats in &update.stats {
            let legacy = MarketStatsUpdate {
                cumulative_funding_quote_lots_per_base_lot: stats
                    .cumulative_funding_quote_lots_per_base_lot
                    .clone(),
                symbol: stats.symbol.clone(),
                open_interest: stats.open_interest,
                mark_price: stats.mark_price,
                mid_price: stats.mid_price,
                oracle_price: stats.oracle_price,
                prev_day_mark_price: stats.prev_day_mark_price,
                day_volume_usd: stats.day_volume_usd,
                funding_rate: stats.current_funding_rate,
            };
            if self.exchange.get_market(&legacy.symbol).is_none() {
                continue;
            }
            match self.apply_market_stats(&legacy) {
                Ok(()) => applied = true,
                Err(error) => tracing::warn!(
                    symbol = %legacy.symbol,
                    error = %error,
                    "Failed to apply marketStatsV2 update"
                ),
            }
        }
        applied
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

/// The market's cumulative funding accumulator from a stats update, if it
/// carries one.
/// Which standalone oracles are disabled, with the `(slot, slot_index)` each
/// asset's newest explicit stale threshold was read at.
#[derive(Debug, Clone, Default)]
struct OracleThresholds {
    disabled: HashSet<u32>,
    positions: HashMap<u32, (u64, u32)>,
}

impl OracleThresholds {
    /// Disabled assets with no known position, so any later threshold applies.
    fn unordered(disabled: impl IntoIterator<Item = u32>) -> Self {
        Self {
            disabled: disabled.into_iter().collect(),
            positions: HashMap::new(),
        }
    }

    fn contains(&self, asset_index: u32) -> bool {
        self.disabled.contains(&asset_index)
    }

    fn clear(&mut self) {
        self.disabled.clear();
        self.positions.clear();
    }

    /// Record an asset's threshold unless one read at a later position is
    /// already known. Only an explicit threshold changes the state: zero
    /// disables the oracle, a positive value enables it. A threshold without a
    /// position cannot be ordered and always applies.
    fn record(
        &mut self,
        asset_index: u32,
        oracle: Option<&SpotOraclePriceView>,
        position: Option<(u64, u32)>,
    ) {
        let Some(threshold) = oracle.and_then(|oracle| oracle.stale_threshold_slots) else {
            return;
        };
        if let (Some(incoming), Some(current)) = (position, self.positions.get(&asset_index))
            && incoming < *current
        {
            return;
        }
        if threshold.into_inner() == 0 {
            self.disabled.insert(asset_index);
        } else {
            self.disabled.remove(&asset_index);
        }
        match position {
            Some(position) => self.positions.insert(asset_index, position),
            None => self.positions.remove(&asset_index),
        };
    }
}

fn cumulative_funding_from_stats(
    stats: &MarketStatsUpdate,
) -> Result<Option<SignedQuoteLotsPerBaseLot>, String> {
    stats
        .cumulative_funding_quote_lots_per_base_lot
        .as_deref()
        .map(|raw| {
            raw.trim()
                .parse::<i64>()
                .map(SignedQuoteLotsPerBaseLot::new)
                .map_err(|e| {
                    format!(
                        "Invalid cumulative funding for {}: {raw:?}: {e}",
                        stats.symbol
                    )
                })
        })
        .transpose()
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
    perp_asset_metadata_from_config(config, mark_price_ticks)
}

fn perp_asset_metadata_from_config(
    config: &ExchangeMarketConfig,
    mark_price_ticks: Ticks,
) -> Result<PerpAssetMetadata, String> {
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

fn apply_market_parameter_update(
    config: &mut ExchangeMarketConfig,
    update: &ExchangeMarketParameterUpdate,
) {
    match update {
        ExchangeMarketParameterUpdate::CancelRiskFactorUpdated { new, new_bps, .. } => {
            config.risk_factors.cancel_order = *new;
            config.risk_factors.cancel_order_bps =
                (*new_bps).or_else(|| percent_to_basis_points(*new));
        }
        ExchangeMarketParameterUpdate::IsolatedOnlyUpdated { new, .. } => {
            config.isolated_only = *new;
        }
        ExchangeMarketParameterUpdate::LeverageTiersUpdated { new, .. } => {
            config.leverage_tiers = new.iter().map(ExchangeLeverageTier::from).collect();
        }
        ExchangeMarketParameterUpdate::OpenInterestCapUpdated { new_base_lots, .. } => {
            config.open_interest_cap_base_lots = *new_base_lots;
        }
        ExchangeMarketParameterUpdate::MaxLiquidationSizeUpdated { new_base_lots, .. } => {
            config.max_liquidation_size_base_lots = *new_base_lots;
        }
        ExchangeMarketParameterUpdate::RiskFactorsUpdated { new_bps, .. } => {
            apply_risk_tier_bps(&mut config.risk_factors, *new_bps);
        }
        ExchangeMarketParameterUpdate::UpnlRiskFactorUpdated { new, new_bps, .. } => {
            config.risk_factors.upnl = *new;
            config.risk_factors.upnl_bps = (*new_bps).or_else(|| percent_to_basis_points(*new));
        }
        ExchangeMarketParameterUpdate::UpnlRiskFactorForWithdrawalsUpdated {
            new, new_bps, ..
        } => {
            config.risk_factors.upnl_for_withdrawals = *new;
            config.risk_factors.upnl_for_withdrawals_bps =
                (*new_bps).or_else(|| percent_to_basis_points(*new));
        }
        ExchangeMarketParameterUpdate::FundingParametersUpdated { new, .. } => {
            config.funding_interval_seconds =
                u32::try_from(new.funding_interval_seconds).unwrap_or(u32::MAX);
            config.funding_period_seconds =
                u32::try_from(new.funding_period_seconds).unwrap_or(u32::MAX);
            config.max_funding_rate_per_interval = new.max_funding_rate_per_interval as f64;
        }
        ExchangeMarketParameterUpdate::MarketFeesUpdated { new, .. } => {
            config.taker_fee = new.taker_fee;
            config.maker_fee = new.maker_fee;
        }
        ExchangeMarketParameterUpdate::DisplayNameUpdated { new, .. } => {
            config.display_name = new.clone();
        }
        ExchangeMarketParameterUpdate::MarkPriceParametersUpdated { .. }
        | ExchangeMarketParameterUpdate::CommodityMetadataUpdated { .. }
        | ExchangeMarketParameterUpdate::Unknown => {}
    }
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
        // A REST response without a slot cannot be ordered against the stats
        // batch, so neither its balances nor its older quote apply.
        assert!(!metadata.apply_spot_collaterals(slotless.clone()).unwrap());
        let params = &metadata.spot_collateral_params()[0];
        assert_eq!(params.max_global_balance, 20_000_000_000);
        assert_eq!(params.curr_global_balance, 3_000_000_000);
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

    fn market_stats_v2(symbol: &str, mark: f64, oracle: f64) -> MarketStatsV2Update {
        MarketStatsV2Update {
            symbols: None,
            slot: Some(10),
            slot_index: Some(0),
            stats: vec![crate::types::prelude::MarketStatsV2Data {
                cumulative_funding_quote_lots_per_base_lot: None,
                symbol: symbol.to_string(),
                display_name: None,
                timestamp: 0,
                open_interest: 0.0,
                mark_price: mark,
                mid_price: None,
                oracle_price: oracle,
                oracle_price_slot: None,
                mark_price_slot: None,
                prev_day_mark_price: mark,
                day_volume_usd: 0.0,
                day_volume_base: 0.0,
                current_funding_rate: 0.0,
                eight_hour_funding_rate: 0.0,
                annualized_funding_rate: 0.0,
            }],
        }
    }

    /// Batched stats must price margin exactly like per-market `market`
    /// updates; without them spot collateral linked to a perp stays unpriced.
    #[test]
    fn market_stats_v2_applies_mark_and_index_prices() {
        let mut metadata = PhoenixMetadata::new(exchange_view());
        let mut update = market_stats_v2("sol-perp", 121.0, 120.0);
        update
            .stats
            .push(market_stats_v2("UNKNOWN", 1.0, 1.0).stats.remove(0));

        // $120 at a tick size of 1 quote lot per base lot (6 quote decimals).
        assert!(metadata.apply_market_stats_v2(&update));
        assert_eq!(
            metadata.get_index_price("SOL-PERP"),
            Some(Ticks::new(120_000_000))
        );
        assert_eq!(
            metadata
                .get_perp_asset_metadata("SOL-PERP")
                .map(|market| market.mark_price),
            Some(Ticks::new(121_000_000))
        );

        assert!(!metadata.apply_market_stats_v2(&market_stats_v2("UNKNOWN", 1.0, 1.0)));
    }

    /// Counts `WARN` events, so a test can tell a reported failure from a
    /// silently dropped one.
    #[derive(Clone, Default)]
    struct WarnCounter(std::sync::Arc<std::sync::atomic::AtomicUsize>);

    impl<S: tracing::Subscriber> tracing_subscriber::Layer<S> for WarnCounter {
        fn on_event(
            &self,
            event: &tracing::Event<'_>,
            _ctx: tracing_subscriber::layer::Context<'_, S>,
        ) {
            if *event.metadata().level() == tracing::Level::WARN {
                self.0.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            }
        }
    }

    /// A stats entry for a known market that cannot be converted was dropped
    /// as silently as one for an unknown symbol, hiding bad prices.
    #[test]
    fn market_stats_v2_reports_conversion_failures_but_not_unknown_symbols() {
        use tracing_subscriber::layer::SubscriberExt;

        let warnings = WarnCounter::default();
        let subscriber = tracing_subscriber::registry().with(warnings.clone());
        let count = || warnings.0.load(std::sync::atomic::Ordering::SeqCst);
        tracing::subscriber::with_default(subscriber, || {
            let mut metadata = PhoenixMetadata::new(exchange_view());
            assert!(!metadata.apply_market_stats_v2(&market_stats_v2("UNKNOWN", 1.0, 1.0)));
            assert_eq!(count(), 0);

            // A zero price has no tick representation.
            assert!(!metadata.apply_market_stats_v2(&market_stats_v2("SOL-PERP", 0.0, 0.0)));
            assert_eq!(count(), 1);
        });
    }

    const ORACLE_ASSET: u32 = 0xFFFE_0003;

    fn oracle_view(ticks: u64, slot: Option<u64>) -> SpotOraclePriceView {
        SpotOraclePriceView {
            ticks: ticks.into(),
            tick_size: 1u64.into(),
            base_lot_decimals: 2,
            last_update_slot: slot.map(JsSafeU64::from),
            last_update_timestamp: None,
            stale_threshold_slots: Some(150u64.into()),
            hard_stale_multiplier: None,
        }
    }

    fn oracle_asset(ticks: u64, slot: Option<u64>) -> CollateralAssetMetadata {
        CollateralAssetMetadata {
            metadata: None,
            asset_index: i64::from(ORACLE_ASSET),
            symbol: "JUP".to_string(),
            decimals: 6,
            spot: Some(SpotAssetConfig {
                is_active: true,
                mint: Some("jup-mint".to_string()),
                perp_asset_index: None,
                perp_market_symbol: None,
                max_per_trader_balance: 10.into(),
                max_global_balance: 20.into(),
                curr_global_balance: 3.into(),
                min_margin_discount_bps: 500,
                max_margin_discount_bps: 1_000,
                max_liquidation_discount_bps: 0,
                min_liquidation_slippage_bps: 0,
                max_liquidation_size: 5.into(),
                oracle_price: Some(oracle_view(ticks, slot)),
            }),
        }
    }

    fn oracle_stats(
        slot: u64,
        slot_index: u32,
        ticks: u64,
        oracle_slot: u64,
    ) -> SpotCollateralStatsUpdate {
        SpotCollateralStatsUpdate {
            slot,
            slot_index,
            assets: vec![crate::types::prelude::SpotCollateralStatsData {
                asset_index: i64::from(ORACLE_ASSET),
                symbol: "JUP".to_string(),
                decimals: 6,
                perp_asset_index: None,
                max_global_balance: 40.into(),
                curr_global_balance: 7.into(),
                remaining_global_balance: 33.into(),
                oracle_price: Some(oracle_view(ticks, Some(oracle_slot))),
            }],
            events: None,
        }
    }

    fn oracle_ticks(metadata: &PhoenixMetadata) -> u64 {
        match metadata.spot_collateral_params()[0].pricing {
            SpotCollateralPricing::Oracle(price) => price.ticks.as_inner(),
            SpotCollateralPricing::Perp { .. } => panic!("expected an oracle-priced asset"),
        }
    }

    fn exchange_snapshot_message(
        slot: u64,
        spot_collaterals: Vec<CollateralAssetMetadata>,
    ) -> ExchangeMessage {
        let snapshot = crate::exchange_cache::tests::build_snapshot(slot, 0);
        ExchangeMessage::Snapshot(Box::new(crate::types::prelude::ExchangeSnapshotMessage {
            version: snapshot.version,
            sequence_number: 1.into(),
            slot,
            slot_index: 0,
            reason: crate::types::exchange_ws::ExchangeSnapshotReason::Snapshot,
            exchange: snapshot.exchange,
            markets: snapshot.markets,
            spot_collaterals,
        }))
    }

    /// The `exchange` channel strips oracle slots, so its slotless quote used
    /// to overwrite a fresher price from `spotCollateralStats`.
    #[test]
    fn slotless_exchange_registry_keeps_slotted_stats_oracle_price() {
        let mut metadata = PhoenixMetadata::new(exchange_view());
        metadata
            .apply_spot_collaterals(CollateralAssetsResponse {
                slot: Some(100.into()),
                assets: vec![oracle_asset(1_234, Some(100))],
            })
            .unwrap();
        assert!(metadata.apply_spot_collateral_stats(&oracle_stats(105, 0, 1_500, 104)));

        metadata
            .apply_exchange_message(exchange_snapshot_message(
                110,
                vec![oracle_asset(1_800, None)],
            ))
            .unwrap();
        assert_eq!(oracle_ticks(&metadata), 1_500);

        metadata
            .apply_exchange_message(ExchangeMessage::Delta(ExchangeDeltaMessage {
                version: 1,
                sequence_number: 2.into(),
                slot: 111,
                slot_index: 0,
                ops: vec![ExchangeDeltaOp::SpotCollateralsUpdated {
                    assets: vec![oracle_asset(1_900, None)],
                }],
            }))
            .unwrap();
        assert_eq!(oracle_ticks(&metadata), 1_500);
        // A later stats quote still applies on top of the preserved slot.
        assert!(metadata.apply_spot_collateral_stats(&oracle_stats(112, 0, 1_600, 111)));
        assert_eq!(oracle_ticks(&metadata), 1_600);
    }

    fn oracle_asset_with_threshold(
        ticks: u64,
        stale_threshold_slots: Option<u64>,
    ) -> CollateralAssetMetadata {
        let mut asset = oracle_asset(ticks, None);
        if let Some(oracle) = asset
            .spot
            .as_mut()
            .and_then(|spot| spot.oracle_price.as_mut())
        {
            oracle.stale_threshold_slots = stale_threshold_slots.map(JsSafeU64::from);
        }
        asset
    }

    /// The `exchange` channel strips the stale threshold, so its snapshot used
    /// to restore an oracle price that a zero threshold had disabled.
    #[test]
    fn thresholdless_exchange_registry_cannot_restore_a_disabled_oracle() {
        let mut metadata = PhoenixMetadata::new(exchange_view());
        metadata
            .apply_spot_collaterals(CollateralAssetsResponse {
                slot: Some(100.into()),
                assets: vec![oracle_asset_with_threshold(1_234, Some(0))],
            })
            .unwrap();
        assert!(metadata.spot_collateral_params().is_empty());

        metadata
            .apply_exchange_message(exchange_snapshot_message(
                110,
                vec![oracle_asset_with_threshold(1_800, None)],
            ))
            .unwrap();
        assert!(metadata.spot_collateral_params().is_empty());

        // An explicit positive threshold re-enables it.
        metadata
            .apply_spot_collaterals(CollateralAssetsResponse {
                slot: Some(120.into()),
                assets: vec![oracle_asset_with_threshold(1_900, Some(150))],
            })
            .unwrap();
        assert_eq!(oracle_ticks(&metadata), 1_900);

        // Disabled again by a stats batch, then a thresholdless delta.
        let mut stats = oracle_stats(125, 0, 2_000, 124);
        stats.assets[0]
            .oracle_price
            .as_mut()
            .unwrap()
            .stale_threshold_slots = Some(0u64.into());
        assert!(metadata.apply_spot_collateral_stats(&stats));
        assert!(metadata.spot_collateral_params().is_empty());
        metadata
            .apply_exchange_message(ExchangeMessage::Delta(ExchangeDeltaMessage {
                version: 1,
                sequence_number: 2.into(),
                slot: 130,
                slot_index: 0,
                ops: vec![ExchangeDeltaOp::SpotCollateralsUpdated {
                    assets: vec![oracle_asset_with_threshold(2_100, None)],
                }],
            }))
            .unwrap();
        assert!(metadata.spot_collateral_params().is_empty());
    }

    /// Disabling a standalone oracle through stats dropped the asset's
    /// parameters, so a later threshold-only stats batch had nothing to
    /// re-enable and the asset stayed at zero.
    #[test]
    fn stats_threshold_reenables_an_oracle_that_stats_disabled() {
        let mut metadata = PhoenixMetadata::new(exchange_view());
        metadata
            .apply_spot_collaterals(CollateralAssetsResponse {
                slot: Some(100.into()),
                assets: vec![oracle_asset_with_threshold(1_234, Some(150))],
            })
            .unwrap();
        let stats_with_threshold = |slot: u64, ticks: u64, threshold: u64| {
            let mut stats = oracle_stats(slot, 0, ticks, slot - 1);
            stats.assets[0]
                .oracle_price
                .as_mut()
                .unwrap()
                .stale_threshold_slots = Some(threshold.into());
            stats
        };

        assert!(metadata.apply_spot_collateral_stats(&stats_with_threshold(105, 1_500, 0)));
        assert!(metadata.spot_collateral_params().is_empty());

        assert!(metadata.apply_spot_collateral_stats(&stats_with_threshold(110, 1_600, 150)));
        assert_eq!(metadata.spot_collateral_params().len(), 1);
        assert_eq!(oracle_ticks(&metadata), 1_600);
        assert!(
            metadata
                .spot_collateral_input(ORACLE_ASSET, 1_000)
                .and_then(|input| input.price)
                .is_some()
        );
    }

    /// A stats batch older than the registry was dropped before its zero
    /// threshold was recorded, so a thresholdless `exchange` registry read
    /// later kept valuing the disabled asset.
    #[test]
    fn older_stats_threshold_disables_an_oracle_after_a_thresholdless_registry() {
        let mut metadata = PhoenixMetadata::new(exchange_view());
        metadata
            .apply_exchange_message(exchange_snapshot_message(
                12,
                vec![oracle_asset_with_threshold(1_234, None)],
            ))
            .unwrap();
        assert!(
            metadata
                .spot_collateral_input(ORACLE_ASSET, 1_000)
                .is_some()
        );

        let mut stats = oracle_stats(11, 0, 1_500, 10);
        stats.assets[0]
            .oracle_price
            .as_mut()
            .unwrap()
            .stale_threshold_slots = Some(0u64.into());
        assert!(metadata.apply_spot_collateral_stats(&stats));
        assert!(
            metadata
                .spot_collateral_input(ORACLE_ASSET, 1_000)
                .is_none()
        );
    }

    /// An RPC refresh used to drop the disabled-oracle state: on-chain
    /// sources omitted zero-threshold assets and the refresh cleared the set,
    /// so a thresholdless `exchange` delta priced the asset again.
    #[test]
    fn rpc_refresh_keeps_on_chain_disabled_oracle_through_thresholdless_delta() {
        let mut metadata = PhoenixMetadata::new(exchange_view());
        metadata
            .apply_spot_collaterals(CollateralAssetsResponse {
                slot: Some(100.into()),
                assets: vec![oracle_asset_with_threshold(1_234, Some(150))],
            })
            .unwrap();
        assert!(
            metadata
                .spot_collateral_input(ORACLE_ASSET, 1_000)
                .is_some()
        );

        // On chain the threshold is now zero, so the asset has no source.
        assert!(metadata.set_spot_collateral_sources(SpotCollateralSources {
            sources: Vec::new(),
            disabled_oracle_assets: vec![ORACLE_ASSET],
        }));
        metadata
            .apply_exchange_message(ExchangeMessage::Delta(ExchangeDeltaMessage {
                version: 1,
                sequence_number: 2.into(),
                slot: 130,
                slot_index: 0,
                ops: vec![ExchangeDeltaOp::SpotCollateralsUpdated {
                    assets: vec![oracle_asset_with_threshold(2_100, None)],
                }],
            }))
            .unwrap();
        assert!(
            metadata
                .spot_collateral_input(ORACLE_ASSET, 1_000)
                .is_none()
        );
    }

    /// An RPC refresh used to keep the registry and stats positions, so later
    /// stats batches were dropped as older, and left mints unset so builders
    /// could not resolve SPL assets.
    #[test]
    fn rpc_spot_collateral_refresh_resets_ordering_and_sets_mints() {
        let mut metadata = PhoenixMetadata::new(exchange_view());
        metadata
            .apply_spot_collaterals(CollateralAssetsResponse {
                slot: Some(100.into()),
                assets: vec![oracle_asset(1_234, Some(100))],
            })
            .unwrap();
        assert!(metadata.apply_spot_collateral_stats(&oracle_stats(105, 0, 1_500, 104)));

        let mut params = metadata.spot_collateral_params()[0].clone();
        params.max_global_balance = 20;
        params.curr_global_balance = 3;
        params.pricing = SpotCollateralPricing::Oracle(SpotPrice {
            ticks: Ticks::new(2_000),
            tick_size: QuoteLotsPerBaseLotPerTick::new(1),
            base_lot_decimals: 2,
        });
        assert!(metadata.set_spot_collateral_sources(SpotCollateralSources {
            sources: vec![SpotCollateralSource {
                params,
                mint: Some("rpc-mint".to_string()),
                oracle_last_update_slot: Some(55),
            }],
            disabled_oracle_assets: Vec::new(),
        }));
        assert_eq!(
            metadata.spot_collateral_mint(ORACLE_ASSET),
            Some("rpc-mint")
        );
        assert_eq!(oracle_ticks(&metadata), 2_000);

        // Stats at an RPC-era slot apply; a quote older than the RPC read does
        // not.
        assert!(metadata.apply_spot_collateral_stats(&oracle_stats(60, 0, 2_100, 50)));
        assert_eq!(metadata.spot_collateral_params()[0].max_global_balance, 40);
        assert_eq!(oracle_ticks(&metadata), 2_000);
        assert!(metadata.apply_spot_collateral_stats(&oracle_stats(61, 0, 2_200, 58)));
        assert_eq!(oracle_ticks(&metadata), 2_200);
    }

    /// Markets listed or changed after bootstrap were ignored, so their stats
    /// were dropped and margin ran on stale risk parameters.
    #[test]
    fn exchange_market_deltas_update_markets_and_margin_metadata() {
        let mut metadata = PhoenixMetadata::new(exchange_view());
        let mut market = crate::exchange_cache::tests::build_snapshot(1, 0)
            .markets
            .remove(0);
        market.symbol = "ETH-PERP".to_string();
        market.asset_id = 2;
        market.market_pubkey = "eth-market".to_string();
        market.isolated_only = true;
        market.leverage_tiers = [(20, 1_000u64), (10, 2_000), (5, 3_000), (2, 4_000)]
            .into_iter()
            .map(
                |(max_leverage, max_size)| crate::types::prelude::ExchangeWsLeverageTier {
                    max_leverage,
                    max_size_base_lots: max_size.into(),
                    limit_order_risk_factor: 2_500,
                },
            )
            .collect();
        let delta = |sequence: u64, op: ExchangeDeltaOp| {
            ExchangeMessage::Delta(ExchangeDeltaMessage {
                version: 1,
                sequence_number: sequence.into(),
                slot: sequence,
                slot_index: 0,
                ops: vec![op],
            })
        };

        metadata
            .apply_exchange_message(delta(1, ExchangeDeltaOp::MarketAdded { market }))
            .unwrap();
        assert!(metadata.is_isolated_only("ETH-PERP"));
        assert!(metadata.apply_market_stats_v2(&market_stats_v2("ETH-PERP", 2_000.0, 1_990.0)));
        let mark = metadata
            .get_perp_asset_metadata("ETH-PERP")
            .unwrap()
            .mark_price;
        assert_eq!(
            metadata
                .get_perp_asset_metadata("ETH-PERP")
                .unwrap()
                .upnl_risk_factor_for_withdrawals,
            100
        );

        for update in [
            ExchangeMarketParameterUpdate::UpnlRiskFactorForWithdrawalsUpdated {
                previous: 1.0,
                new: 50.0,
                previous_bps: Some(100),
                new_bps: Some(5_000),
            },
            ExchangeMarketParameterUpdate::IsolatedOnlyUpdated {
                previous: true,
                new: false,
            },
            ExchangeMarketParameterUpdate::RiskFactorsUpdated {
                previous_bps: [5_000, 4_000, 3_000],
                new_bps: [4_500, 3_500, 2_500],
            },
        ] {
            metadata
                .apply_exchange_message(delta(
                    2,
                    ExchangeDeltaOp::MarketParameterUpdated {
                        symbol: "eth-perp".to_string(),
                        update,
                    },
                ))
                .unwrap();
        }
        let eth = metadata.get_perp_asset_metadata("ETH-PERP").unwrap();
        assert_eq!(eth.upnl_risk_factor_for_withdrawals, 5_000);
        assert_eq!(eth.risk_factors, [4_500, 3_500, 2_500]);
        assert_eq!(eth.mark_price, mark);
        assert!(!metadata.is_isolated_only("ETH-PERP"));

        metadata
            .apply_exchange_message(delta(
                3,
                ExchangeDeltaOp::MarketDeleted {
                    symbol: "ETH-PERP".to_string(),
                    asset_id: 2,
                },
            ))
            .unwrap();
        assert!(metadata.get_market("ETH-PERP").is_none());
        assert!(metadata.get_perp_asset_metadata("ETH-PERP").is_none());
        assert!(!metadata.apply_market_stats_v2(&market_stats_v2("ETH-PERP", 2_000.0, 1_990.0)));
        assert!(metadata.get_market("SOL-PERP").is_some());
    }

    /// Config deltas rebuilt margin metadata with a zero funding accumulator,
    /// so a position whose snapshot matched the market showed funding it was
    /// never owed.
    #[test]
    fn cumulative_funding_survives_market_config_updates() {
        let mut metadata = PhoenixMetadata::new(exchange_view());
        let mut stats = market_stats_v2("SOL-PERP", 100.0, 100.0);
        stats.stats[0].cumulative_funding_quote_lots_per_base_lot = Some("-250".to_string());
        assert!(metadata.apply_market_stats_v2(&stats));
        metadata
            .apply_exchange_message(ExchangeMessage::Delta(ExchangeDeltaMessage {
                version: 1,
                sequence_number: 1.into(),
                slot: 11,
                slot_index: 0,
                ops: vec![ExchangeDeltaOp::MarketParameterUpdated {
                    symbol: "SOL-PERP".to_string(),
                    update: ExchangeMarketParameterUpdate::IsolatedOnlyUpdated {
                        previous: false,
                        new: true,
                    },
                }],
            }))
            .unwrap();
        assert!(metadata.is_isolated_only("SOL-PERP"));
        assert_eq!(
            metadata
                .get_perp_asset_metadata("SOL-PERP")
                .unwrap()
                .cumulative_funding_rate,
            SignedQuoteLotsPerBaseLot::new(-250)
        );

        let portfolio = phoenix_rise_math::TraderPortfolio::builder()
            .quote_lot_collateral(phoenix_rise_math::SignedQuoteLots::new(1_000_000_000))
            .position(
                "SOL-PERP",
                phoenix_rise_math::TraderPosition {
                    base_lot_position: phoenix_rise_math::SignedBaseLots::new(1),
                    virtual_quote_lot_position: phoenix_rise_math::SignedQuoteLots::new(-100),
                    cumulative_funding_snapshot: SignedQuoteLotsPerBaseLot::new(-250),
                    ..Default::default()
                },
            )
            .build();
        let margin = portfolio.compute_margin(&metadata).unwrap();
        assert_eq!(
            margin.margin.unsettled_funding,
            phoenix_rise_math::SignedQuoteLots::ZERO
        );
    }

    #[test]
    fn exchange_snapshot_builds_markets_and_spot_collateral_registry() {
        let snapshot = crate::exchange_cache::tests::build_snapshot(5, 0);
        let metadata = PhoenixMetadata::from_exchange_snapshot(&snapshot).unwrap();

        assert!(metadata.get_market("SOL-PERP").is_some());
        let [params] = metadata.spot_collateral_params() else {
            panic!("expected one spot collateral asset");
        };
        assert_eq!(params.asset_index, 0xffff_0000);
        assert_eq!(params.curr_global_balance, 500_000_000);
        // Joined through the perp asset id, not the display symbol.
        assert_eq!(
            params.pricing,
            SpotCollateralPricing::Perp {
                symbol: "SOL-PERP".to_string()
            }
        );
    }
}
