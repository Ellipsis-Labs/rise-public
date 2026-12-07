use std::collections::HashMap;
use std::str::FromStr;
use std::sync::Arc;

use parking_lot::{Mutex, RwLock};
use phoenix_rise_types::exchange::{ExchangeRiskFactors, SpotOraclePriceView};
use phoenix_rise_types::prelude::{
    CollateralAssetMetadata, ExchangeDeltaMessage, ExchangeDeltaOp, ExchangeMarketParameterUpdate,
    ExchangeMarketSnapshot, ExchangeSnapshotMessage, ExchangeSnapshotView, ExchangeStateSnapshot,
    JsSafeU64, MarketPublicMetadata, MarketStatus, SpotCollateralStatsUpdate,
};
use solana_pubkey::Pubkey;
use thiserror::Error;
use tokio::sync::watch;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ExchangeCacheSnapshotSource {
    Http,
    Websocket,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ExchangeCacheExchangeChangeKind {
    Keys,
    Status,
    SpotCollaterals,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ExchangeCacheMarketChangeKind {
    Status,
    Closed,
    Tombstoned,
    CancelRiskFactor,
    IsolatedOnly,
    LeverageTiers,
    MarkPriceParameters,
    OpenInterestCap,
    MaxLiquidationSize,
    RiskFactors,
    UpnlRiskFactor,
    UpnlRiskFactorForWithdrawals,
    FundingParameters,
    MarketFees,
    CommodityMetadata,
    DisplayName,
    Metadata,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ExchangeCacheEvent {
    SnapshotApplied {
        source: ExchangeCacheSnapshotSource,
        slot: u64,
        slot_index: u32,
        market_count: usize,
    },
    ExchangeUpdated {
        change: ExchangeCacheExchangeChangeKind,
        slot: u64,
        slot_index: u32,
    },
    MarketAdded {
        symbol: String,
        slot: u64,
        slot_index: u32,
    },
    MarketUpdated {
        symbol: String,
        change: ExchangeCacheMarketChangeKind,
        slot: u64,
        slot_index: u32,
    },
    MarketRemoved {
        symbol: String,
        asset_id: u32,
        slot: u64,
        slot_index: u32,
    },
}

#[derive(Debug, Error, Clone, PartialEq, Eq)]
pub enum ExchangeCacheApplyError {
    #[error("exchange delta {found} cannot be applied before a sequenced snapshot")]
    MissingSequenceBaseline { found: u64 },

    #[error("exchange delta sequence gap: expected {expected} but received {found}")]
    SequenceGap { expected: u64, found: u64 },
}

#[derive(Debug, Clone, Copy)]
pub struct ExchangeInstructionContext<'a> {
    pub exchange: &'a ExchangeStateSnapshot,
    pub market: &'a ExchangeMarketSnapshot,
}

#[derive(Debug, Clone)]
pub struct PhoenixExchangeCacheStore {
    snapshot: ExchangeSnapshotView,
    markets_by_symbol: HashMap<String, usize>,
    markets_by_asset_id: HashMap<u32, usize>,
    markets_by_pubkey: HashMap<String, usize>,
    spot_collaterals_by_asset_index: HashMap<i64, usize>,
    spot_oracle_prices_by_asset_index: HashMap<i64, SpotOraclePriceView>,
    /// `(slot, slot_index)` the cached spot collateral registry is current
    /// as of: the last snapshot or `SpotCollateralsUpdated` delta. Unrelated
    /// deltas do not advance it.
    spot_collaterals_position: (u64, u32),
    /// Latest `spotCollateralStats` global balances per asset, re-applied
    /// over registry data older than
    /// [`Self::last_spot_collateral_stats_position`].
    spot_collateral_balances_by_asset_index: HashMap<i64, SpotCollateralBalances>,
    last_spot_collateral_stats_position: Option<(u64, u32)>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct SpotCollateralBalances {
    curr_global_balance: JsSafeU64,
    max_global_balance: JsSafeU64,
}

impl PhoenixExchangeCacheStore {
    pub fn new(initial_snapshot: ExchangeSnapshotView) -> Self {
        Self::from_snapshot(initial_snapshot)
    }

    pub fn snapshot(&self) -> &ExchangeSnapshotView {
        &self.snapshot
    }

    pub fn spot_collaterals(&self) -> &[CollateralAssetMetadata] {
        &self.snapshot.spot_collaterals
    }

    pub fn spot_collateral_by_asset_index(
        &self,
        asset_index: i64,
    ) -> Option<&CollateralAssetMetadata> {
        self.spot_collaterals_by_asset_index
            .get(&asset_index)
            .and_then(|index| self.snapshot.spot_collaterals.get(*index))
    }

    pub fn spot_oracle_price(&self, asset_index: i64) -> Option<&SpotOraclePriceView> {
        self.spot_oracle_prices_by_asset_index.get(&asset_index)
    }

    pub fn spot_oracle_prices(&self) -> &HashMap<i64, SpotOraclePriceView> {
        &self.spot_oracle_prices_by_asset_index
    }

    /// Patch cached standalone spot oracle prices per `asset_index` without
    /// replacing untouched entries. Returns the number of assets whose cached
    /// price actually changed.
    pub fn apply_spot_oracle_prices(
        &mut self,
        updates: impl IntoIterator<Item = (i64, SpotOraclePriceView)>,
    ) -> usize {
        let mut changed = 0usize;
        for (asset_index, price) in updates {
            if let Some(current) = self.spot_oracle_prices_by_asset_index.get(&asset_index) {
                if current == &price || is_older_spot_oracle_price(current, &price) {
                    continue;
                }
            }
            self.spot_oracle_prices_by_asset_index
                .insert(asset_index, price.clone());
            if let Some(&idx) = self.spot_collaterals_by_asset_index.get(&asset_index)
                && let Some(asset) = self.snapshot.spot_collaterals.get_mut(idx)
                && let Some(spot) = asset.spot.as_mut()
            {
                spot.oracle_price = Some(price);
            }
            changed += 1;
        }
        changed
    }

    /// Apply a `spotCollateralStats` batch: patch `curr_global_balance`,
    /// `max_global_balance` and standalone oracle prices on the cached spot
    /// collaterals. Returns the number of assets whose cached state changed.
    ///
    /// Balances from a batch older than the cached spot collateral registry,
    /// or not newer than the last applied batch, are ignored; oracle prices
    /// are ordered by their own update slot. Applied balances are kept and
    /// re-applied over later snapshots that are older than this batch.
    pub fn apply_spot_collateral_stats(&mut self, update: &SpotCollateralStatsUpdate) -> usize {
        let position = (update.slot, update.slot_index);
        let balances_are_current = position >= self.spot_collaterals_position
            && self
                .last_spot_collateral_stats_position
                .is_none_or(|previous| position > previous);
        let mut changed = std::collections::HashSet::new();
        if balances_are_current {
            self.last_spot_collateral_stats_position = Some(position);
            for stats in &update.assets {
                self.spot_collateral_balances_by_asset_index.insert(
                    stats.asset_index,
                    SpotCollateralBalances {
                        curr_global_balance: stats.curr_global_balance,
                        max_global_balance: stats.max_global_balance,
                    },
                );
            }
            for stats in &update.assets {
                let Some(spot) = self
                    .spot_collaterals_by_asset_index
                    .get(&stats.asset_index)
                    .and_then(|index| self.snapshot.spot_collaterals.get_mut(*index))
                    .and_then(|asset| asset.spot.as_mut())
                else {
                    continue;
                };
                if spot.curr_global_balance != stats.curr_global_balance
                    || spot.max_global_balance != stats.max_global_balance
                {
                    spot.curr_global_balance = stats.curr_global_balance;
                    spot.max_global_balance = stats.max_global_balance;
                    changed.insert(stats.asset_index);
                }
            }
        }
        let prices = update
            .assets
            .iter()
            .filter_map(|asset| {
                asset
                    .oracle_price
                    .clone()
                    .map(|price| (asset.asset_index, price))
            })
            .collect::<Vec<_>>();
        for (asset_index, price) in prices {
            if self.apply_spot_oracle_prices([(asset_index, price)]) > 0 {
                changed.insert(asset_index);
            }
        }
        changed.len()
    }

    pub fn market(&self, symbol: &str) -> Option<&ExchangeMarketSnapshot> {
        self.markets_by_symbol
            .get(&normalize_symbol(symbol))
            .and_then(|index| self.snapshot.markets.get(*index))
    }

    pub fn market_by_asset_id(&self, asset_id: u32) -> Option<&ExchangeMarketSnapshot> {
        self.markets_by_asset_id
            .get(&asset_id)
            .and_then(|index| self.snapshot.markets.get(*index))
    }

    pub fn market_by_pubkey(&self, pubkey: &str) -> Option<&ExchangeMarketSnapshot> {
        self.markets_by_pubkey
            .get(pubkey)
            .and_then(|index| self.snapshot.markets.get(*index))
    }

    pub fn market_metadata(&self, symbol: &str) -> Option<&MarketPublicMetadata> {
        self.market(symbol)
            .and_then(|market| market.metadata.as_ref())
    }

    pub fn market_metadata_by_asset_id(&self, asset_id: u32) -> Option<&MarketPublicMetadata> {
        self.market_by_asset_id(asset_id)
            .and_then(|market| market.metadata.as_ref())
    }

    pub fn market_metadata_by_pubkey(&self, pubkey: &str) -> Option<&MarketPublicMetadata> {
        self.market_by_pubkey(pubkey)
            .and_then(|market| market.metadata.as_ref())
    }

    pub fn instruction_context(&self, symbol: &str) -> Option<ExchangeInstructionContext<'_>> {
        let market = self.market(symbol)?;
        Some(ExchangeInstructionContext {
            exchange: &self.snapshot.exchange,
            market,
        })
    }

    pub fn apply_snapshot(
        &mut self,
        snapshot: ExchangeSnapshotView,
        source: ExchangeCacheSnapshotSource,
    ) -> Vec<ExchangeCacheEvent> {
        let spot_collaterals_position = (snapshot.slot, snapshot.slot_index);
        self.replace_snapshot(snapshot, spot_collaterals_position);
        vec![ExchangeCacheEvent::SnapshotApplied {
            source,
            slot: self.snapshot.slot,
            slot_index: self.snapshot.slot_index,
            market_count: self.snapshot.markets.len(),
        }]
    }

    pub fn apply_snapshot_message(
        &mut self,
        message: &ExchangeSnapshotMessage,
    ) -> Vec<ExchangeCacheEvent> {
        self.apply_snapshot(
            ExchangeSnapshotView::from(message),
            ExchangeCacheSnapshotSource::Websocket,
        )
    }

    pub fn apply_delta(
        &mut self,
        delta: &ExchangeDeltaMessage,
    ) -> Result<Vec<ExchangeCacheEvent>, ExchangeCacheApplyError> {
        let previous_sequence = self
            .snapshot
            .sequence_number
            .map(|sequence| sequence.into_inner())
            .ok_or(ExchangeCacheApplyError::MissingSequenceBaseline {
                found: delta.sequence_number.into_inner(),
            })?;
        let expected_sequence = previous_sequence + 1;
        let actual_sequence = delta.sequence_number.into_inner();
        if actual_sequence != expected_sequence {
            return Err(ExchangeCacheApplyError::SequenceGap {
                expected: expected_sequence,
                found: actual_sequence,
            });
        }

        let mut next_snapshot = self.snapshot.clone();
        let mut spot_collaterals_position = self.spot_collaterals_position;
        let mut events = Vec::with_capacity(delta.ops.len() + 1);
        next_snapshot.version = delta.version;
        next_snapshot.sequence_number = Some(delta.sequence_number);
        next_snapshot.slot = delta.slot;
        next_snapshot.slot_index = delta.slot_index;

        for op in &delta.ops {
            match op {
                ExchangeDeltaOp::ExchangeKeysUpdated { exchange } => {
                    next_snapshot.exchange = exchange.clone();
                    events.push(ExchangeCacheEvent::ExchangeUpdated {
                        change: ExchangeCacheExchangeChangeKind::Keys,
                        slot: delta.slot,
                        slot_index: delta.slot_index,
                    });
                }
                ExchangeDeltaOp::ExchangeStatusChanged {
                    new_bits,
                    new_features,
                    running_state,
                    active,
                    gated,
                    withdrawals_available,
                    ..
                } => {
                    next_snapshot.exchange.exchange_status_bits = *new_bits;
                    next_snapshot.exchange.exchange_status_features = new_features.clone();
                    next_snapshot.exchange.running_state = *running_state;
                    next_snapshot.exchange.active = *active;
                    next_snapshot.exchange.gated = *gated;
                    next_snapshot.exchange.withdrawals_available = *withdrawals_available;
                    events.push(ExchangeCacheEvent::ExchangeUpdated {
                        change: ExchangeCacheExchangeChangeKind::Status,
                        slot: delta.slot,
                        slot_index: delta.slot_index,
                    });
                }
                ExchangeDeltaOp::SpotCollateralsUpdated { assets } => {
                    next_snapshot.spot_collaterals = assets.clone();
                    spot_collaterals_position = (delta.slot, delta.slot_index);
                    events.push(ExchangeCacheEvent::ExchangeUpdated {
                        change: ExchangeCacheExchangeChangeKind::SpotCollaterals,
                        slot: delta.slot,
                        slot_index: delta.slot_index,
                    });
                }
                ExchangeDeltaOp::MarketAdded { market } => {
                    upsert_market(&mut next_snapshot.markets, market.clone());
                    events.push(ExchangeCacheEvent::MarketAdded {
                        symbol: market.symbol.clone(),
                        slot: delta.slot,
                        slot_index: delta.slot_index,
                    });
                }
                ExchangeDeltaOp::MarketStatusChanged {
                    symbol,
                    new_market_status,
                    ..
                } => {
                    if let Some(market) = find_market_mut(&mut next_snapshot.markets, symbol) {
                        market.market_status = *new_market_status;
                    }
                    events.push(ExchangeCacheEvent::MarketUpdated {
                        symbol: symbol.clone(),
                        change: ExchangeCacheMarketChangeKind::Status,
                        slot: delta.slot,
                        slot_index: delta.slot_index,
                    });
                }
                ExchangeDeltaOp::MarketClosed { symbol, .. } => {
                    if let Some(market) = find_market_mut(&mut next_snapshot.markets, symbol) {
                        market.market_status = MarketStatus::Closed;
                    }
                    events.push(ExchangeCacheEvent::MarketUpdated {
                        symbol: symbol.clone(),
                        change: ExchangeCacheMarketChangeKind::Closed,
                        slot: delta.slot,
                        slot_index: delta.slot_index,
                    });
                }
                ExchangeDeltaOp::MarketTombstoned { symbol, .. } => {
                    if let Some(market) = find_market_mut(&mut next_snapshot.markets, symbol) {
                        market.market_status = MarketStatus::Tombstoned;
                    }
                    events.push(ExchangeCacheEvent::MarketUpdated {
                        symbol: symbol.clone(),
                        change: ExchangeCacheMarketChangeKind::Tombstoned,
                        slot: delta.slot,
                        slot_index: delta.slot_index,
                    });
                }
                ExchangeDeltaOp::MarketDeleted { symbol, asset_id } => {
                    next_snapshot.markets.retain(|market| {
                        normalize_symbol(&market.symbol) != normalize_symbol(symbol)
                    });
                    events.push(ExchangeCacheEvent::MarketRemoved {
                        symbol: symbol.clone(),
                        asset_id: *asset_id,
                        slot: delta.slot,
                        slot_index: delta.slot_index,
                    });
                }
                ExchangeDeltaOp::MarketParameterUpdated { symbol, update } => {
                    if let Some(change) = market_change_kind(update) {
                        if let Some(market) = find_market_mut(&mut next_snapshot.markets, symbol) {
                            apply_market_parameter_update(market, update);
                        }
                        events.push(ExchangeCacheEvent::MarketUpdated {
                            symbol: symbol.clone(),
                            change,
                            slot: delta.slot,
                            slot_index: delta.slot_index,
                        });
                    }
                }
                ExchangeDeltaOp::MarketMetadataUpdated { symbol, metadata } => {
                    if let Some(market) = find_market_mut(&mut next_snapshot.markets, symbol) {
                        market.metadata = metadata.clone();
                    }
                    events.push(ExchangeCacheEvent::MarketUpdated {
                        symbol: symbol.clone(),
                        change: ExchangeCacheMarketChangeKind::Metadata,
                        slot: delta.slot,
                        slot_index: delta.slot_index,
                    });
                }
                ExchangeDeltaOp::Unknown => {}
            }
        }

        self.replace_snapshot(next_snapshot, spot_collaterals_position);
        events.insert(
            0,
            ExchangeCacheEvent::SnapshotApplied {
                source: ExchangeCacheSnapshotSource::Websocket,
                slot: self.snapshot.slot,
                slot_index: self.snapshot.slot_index,
                market_count: self.snapshot.markets.len(),
            },
        );
        Ok(events)
    }

    fn from_snapshot(mut snapshot: ExchangeSnapshotView) -> Self {
        sort_markets(&mut snapshot.markets);
        let spot_collaterals_position = (snapshot.slot, snapshot.slot_index);

        let mut markets_by_symbol = HashMap::with_capacity(snapshot.markets.len());
        let mut markets_by_asset_id = HashMap::with_capacity(snapshot.markets.len());
        let mut markets_by_pubkey = HashMap::with_capacity(snapshot.markets.len());

        for (index, market) in snapshot.markets.iter().enumerate() {
            markets_by_symbol.insert(normalize_symbol(&market.symbol), index);
            markets_by_asset_id.insert(market.asset_id, index);
            markets_by_pubkey.insert(market.market_pubkey.clone(), index);
        }

        let mut spot_collaterals_by_asset_index =
            HashMap::with_capacity(snapshot.spot_collaterals.len());
        let mut spot_oracle_prices_by_asset_index = HashMap::new();
        for (index, asset) in snapshot.spot_collaterals.iter().enumerate() {
            spot_collaterals_by_asset_index.insert(asset.asset_index, index);
            if let Some(price) = asset.spot.as_ref().and_then(|s| s.oracle_price.clone()) {
                spot_oracle_prices_by_asset_index.insert(asset.asset_index, price);
            }
        }

        Self {
            snapshot,
            markets_by_symbol,
            markets_by_asset_id,
            markets_by_pubkey,
            spot_collaterals_by_asset_index,
            spot_oracle_prices_by_asset_index,
            spot_collaterals_position,
            spot_collateral_balances_by_asset_index: HashMap::new(),
            last_spot_collateral_stats_position: None,
        }
    }

    /// Replace the cached snapshot, whose spot collateral registry is current
    /// as of `spot_collaterals_position`. Fresher cached oracle prices and
    /// `spotCollateralStats` balances are carried over so an older registry
    /// cannot rewind them.
    fn replace_snapshot(
        &mut self,
        mut snapshot: ExchangeSnapshotView,
        spot_collaterals_position: (u64, u32),
    ) {
        let balances_are_newer = self
            .last_spot_collateral_stats_position
            .is_some_and(|stats| stats >= spot_collaterals_position);
        if balances_are_newer {
            for asset in &mut snapshot.spot_collaterals {
                if let (Some(balances), Some(spot)) = (
                    self.spot_collateral_balances_by_asset_index
                        .get(&asset.asset_index),
                    asset.spot.as_mut(),
                ) {
                    spot.curr_global_balance = balances.curr_global_balance;
                    spot.max_global_balance = balances.max_global_balance;
                }
            }
        }
        for asset in &mut snapshot.spot_collaterals {
            let Some(current) = self
                .spot_oracle_prices_by_asset_index
                .get(&asset.asset_index)
            else {
                continue;
            };
            let Some(spot) = asset.spot.as_mut() else {
                continue;
            };
            let preserve = match &spot.oracle_price {
                None => true,
                Some(incoming) => is_older_spot_oracle_price(current, incoming),
            };
            if preserve {
                spot.oracle_price = Some(current.clone());
            }
        }
        let last_spot_collateral_stats_position = self.last_spot_collateral_stats_position;
        let balances = std::mem::take(&mut self.spot_collateral_balances_by_asset_index);
        *self = Self::from_snapshot(snapshot);
        self.spot_collaterals_position = spot_collaterals_position;
        self.spot_collateral_balances_by_asset_index = balances;
        self.last_spot_collateral_stats_position = last_spot_collateral_stats_position;
    }
}

fn is_older_spot_oracle_price(
    current: &SpotOraclePriceView,
    incoming: &SpotOraclePriceView,
) -> bool {
    let Some(curr_slot) = current.last_update_slot else {
        return false;
    };
    match incoming.last_update_slot {
        None => true,
        Some(next_slot) => next_slot.into_inner() < curr_slot.into_inner(),
    }
}

/// Cloneable, thread-safe handle around a live [`PhoenixExchangeCacheStore`].
///
/// Intended to be shared between a websocket pump that applies exchange
/// snapshots/deltas and consumers that read live exchange state at use time,
/// such as [`crate::PhoenixFlightClient`] resolving the current Phoenix root
/// authority.
///
/// Obtain it from `PhoenixWSClient::exchange_store()`, which owns the
/// subscription pump and returns the store already populated. The store can
/// also start empty ([`Self::new_empty`]) and reports no data (e.g.
/// [`Self::root_authority`] returns `None`) until the first snapshot is
/// applied.
#[derive(Debug, Clone)]
pub struct SharedExchangeCacheStore {
    inner: Arc<SharedExchangeCacheStoreInner>,
}

#[derive(Debug)]
struct SharedExchangeCacheStoreInner {
    store: RwLock<Option<PhoenixExchangeCacheStore>>,
    /// Latest `spotCollateralStats` update received before the first
    /// snapshot, replayed once the store is populated. Locked only while
    /// `store` is write-locked.
    pending_spot_collateral_stats: Mutex<Option<SpotCollateralStatsUpdate>>,
    /// Latched to `true` once the first snapshot has been applied.
    populated_tx: watch::Sender<bool>,
}

impl SharedExchangeCacheStore {
    /// Store pre-seeded with `initial_snapshot` (e.g. from
    /// `PhoenixHttpClient::get_exchange_snapshot`).
    ///
    /// This is the secondary path for tests and advanced setups that manage
    /// their own snapshot feed; prefer `PhoenixWSClient::exchange_store()`,
    /// which creates, feeds, and populates the store for you.
    pub fn new(initial_snapshot: ExchangeSnapshotView) -> Self {
        Self::from_store(PhoenixExchangeCacheStore::new(initial_snapshot))
    }

    /// Empty store awaiting its first snapshot. Read accessors return `None`
    /// and [`Self::apply_delta`] fails with
    /// [`ExchangeCacheApplyError::MissingSequenceBaseline`] until a snapshot
    /// is applied.
    pub fn new_empty() -> Self {
        Self {
            inner: Arc::new(SharedExchangeCacheStoreInner {
                store: RwLock::new(None),
                pending_spot_collateral_stats: Mutex::new(None),
                populated_tx: watch::channel(false).0,
            }),
        }
    }

    pub fn from_store(store: PhoenixExchangeCacheStore) -> Self {
        Self {
            inner: Arc::new(SharedExchangeCacheStoreInner {
                store: RwLock::new(Some(store)),
                pending_spot_collateral_stats: Mutex::new(None),
                populated_tx: watch::channel(true).0,
            }),
        }
    }

    /// True once at least one snapshot has been applied (stores created via
    /// [`Self::new`] or [`Self::from_store`] start populated).
    pub fn is_populated(&self) -> bool {
        *self.inner.populated_tx.borrow()
    }

    /// Wait until at least one snapshot has been applied; returns
    /// immediately when the store is already populated.
    ///
    /// There is no internal timeout: if no snapshot ever arrives (e.g. the
    /// feeding pump stopped), this future never resolves. Wrap it in
    /// `tokio::time::timeout` to bound the wait.
    pub async fn wait_until_populated(&self) {
        let mut populated_rx = self.inner.populated_tx.subscribe();
        // `wait_for` only fails when the sender is dropped, which cannot
        // happen while `self` holds it.
        let _ = populated_rx.wait_for(|populated| *populated).await;
    }

    /// True when both handles point at the same underlying store.
    pub fn ptr_eq(&self, other: &Self) -> bool {
        Arc::ptr_eq(&self.inner, &other.inner)
    }

    /// Run `f` against the current store contents under the read lock, or
    /// return `None` while the store is still awaiting its first snapshot.
    pub fn with_store<R>(&self, f: impl FnOnce(&PhoenixExchangeCacheStore) -> R) -> Option<R> {
        self.inner.store.read().as_ref().map(f)
    }

    /// Clone of the current exchange snapshot, or `None` while the store is
    /// still awaiting its first snapshot.
    pub fn snapshot(&self) -> Option<ExchangeSnapshotView> {
        self.inner
            .store
            .read()
            .as_ref()
            .map(|store| store.snapshot().clone())
    }

    pub fn spot_collaterals(&self) -> Option<Vec<CollateralAssetMetadata>> {
        self.inner
            .store
            .read()
            .as_ref()
            .map(|store| store.spot_collaterals().to_vec())
    }

    pub fn spot_collateral_by_asset_index(
        &self,
        asset_index: i64,
    ) -> Option<CollateralAssetMetadata> {
        self.inner
            .store
            .read()
            .as_ref()
            .and_then(|store| store.spot_collateral_by_asset_index(asset_index).cloned())
    }

    pub fn spot_oracle_price(&self, asset_index: i64) -> Option<SpotOraclePriceView> {
        self.inner
            .store
            .read()
            .as_ref()
            .and_then(|store| store.spot_oracle_price(asset_index).cloned())
    }

    pub fn spot_oracle_prices(&self) -> HashMap<i64, SpotOraclePriceView> {
        self.inner
            .store
            .read()
            .as_ref()
            .map(|store| store.spot_oracle_prices().clone())
            .unwrap_or_default()
    }

    pub fn apply_spot_oracle_prices(
        &self,
        updates: impl IntoIterator<Item = (i64, SpotOraclePriceView)>,
    ) -> usize {
        let mut guard = self.inner.store.write();
        guard
            .as_mut()
            .map(|store| store.apply_spot_oracle_prices(updates))
            .unwrap_or(0)
    }

    /// Apply a `spotCollateralStats` update. Before the first snapshot the
    /// latest update is buffered, replayed when the snapshot arrives, and
    /// this returns zero.
    pub fn apply_spot_collateral_stats(&self, update: &SpotCollateralStatsUpdate) -> usize {
        let mut guard = self.inner.store.write();
        match guard.as_mut() {
            Some(store) => store.apply_spot_collateral_stats(update),
            None => {
                let mut pending = self.inner.pending_spot_collateral_stats.lock();
                let is_newer = pending.as_ref().is_none_or(|buffered| {
                    (update.slot, update.slot_index) > (buffered.slot, buffered.slot_index)
                });
                if is_newer {
                    *pending = Some(update.clone());
                }
                0
            }
        }
    }

    /// The current Phoenix root authority, or `None` when the store has not
    /// applied a snapshot yet or the authority is unset or not a valid
    /// pubkey.
    pub fn root_authority(&self) -> Option<Pubkey> {
        let guard = self.inner.store.read();
        let store = guard.as_ref()?;
        Pubkey::from_str(&store.snapshot().exchange.current_authorities.root_authority).ok()
    }

    pub fn apply_snapshot(
        &self,
        snapshot: ExchangeSnapshotView,
        source: ExchangeCacheSnapshotSource,
    ) -> Vec<ExchangeCacheEvent> {
        let events = {
            let mut guard = self.inner.store.write();
            match guard.as_mut() {
                Some(store) => store.apply_snapshot(snapshot, source),
                None => {
                    let mut store = PhoenixExchangeCacheStore::new(snapshot);
                    if let Some(update) = self.inner.pending_spot_collateral_stats.lock().take() {
                        store.apply_spot_collateral_stats(&update);
                    }
                    let events = vec![ExchangeCacheEvent::SnapshotApplied {
                        source,
                        slot: store.snapshot().slot,
                        slot_index: store.snapshot().slot_index,
                        market_count: store.snapshot().markets.len(),
                    }];
                    *guard = Some(store);
                    events
                }
            }
        };
        self.inner.populated_tx.send_if_modified(|populated| {
            let was_unpopulated = !*populated;
            *populated = true;
            was_unpopulated
        });
        events
    }

    pub fn apply_snapshot_message(
        &self,
        message: &ExchangeSnapshotMessage,
    ) -> Vec<ExchangeCacheEvent> {
        self.apply_snapshot(
            ExchangeSnapshotView::from(message),
            ExchangeCacheSnapshotSource::Websocket,
        )
    }

    pub fn apply_delta(
        &self,
        delta: &ExchangeDeltaMessage,
    ) -> Result<Vec<ExchangeCacheEvent>, ExchangeCacheApplyError> {
        self.inner
            .store
            .write()
            .as_mut()
            .ok_or(ExchangeCacheApplyError::MissingSequenceBaseline {
                found: delta.sequence_number.into_inner(),
            })?
            .apply_delta(delta)
    }
}

impl From<PhoenixExchangeCacheStore> for SharedExchangeCacheStore {
    fn from(store: PhoenixExchangeCacheStore) -> Self {
        Self::from_store(store)
    }
}

fn apply_market_parameter_update(
    market: &mut ExchangeMarketSnapshot,
    update: &ExchangeMarketParameterUpdate,
) {
    match update {
        ExchangeMarketParameterUpdate::CancelRiskFactorUpdated { new, new_bps, .. } => {
            market.risk_factors.cancel_order = *new;
            market.risk_factors.cancel_order_bps =
                (*new_bps).or_else(|| percent_to_basis_points(*new));
        }
        ExchangeMarketParameterUpdate::IsolatedOnlyUpdated { new, .. } => {
            market.isolated_only = *new;
        }
        ExchangeMarketParameterUpdate::LeverageTiersUpdated { new, .. } => {
            market.leverage_tiers = new.clone();
        }
        ExchangeMarketParameterUpdate::MarkPriceParametersUpdated { new, .. } => {
            market.mark_price_parameters = new.clone();
        }
        ExchangeMarketParameterUpdate::OpenInterestCapUpdated { new_base_lots, .. } => {
            market.open_interest_cap_base_lots = *new_base_lots;
        }
        ExchangeMarketParameterUpdate::MaxLiquidationSizeUpdated { new_base_lots, .. } => {
            market.max_liquidation_size_base_lots = *new_base_lots;
        }
        ExchangeMarketParameterUpdate::RiskFactorsUpdated { new_bps, .. } => {
            apply_risk_tier_bps(&mut market.risk_factors, *new_bps);
        }
        ExchangeMarketParameterUpdate::UpnlRiskFactorUpdated { new, new_bps, .. } => {
            market.risk_factors.upnl = *new;
            market.risk_factors.upnl_bps = (*new_bps).or_else(|| percent_to_basis_points(*new));
        }
        ExchangeMarketParameterUpdate::UpnlRiskFactorForWithdrawalsUpdated {
            new, new_bps, ..
        } => {
            market.risk_factors.upnl_for_withdrawals = *new;
            market.risk_factors.upnl_for_withdrawals_bps =
                (*new_bps).or_else(|| percent_to_basis_points(*new));
        }
        ExchangeMarketParameterUpdate::FundingParametersUpdated { new, .. } => {
            market.funding_config = new.clone();
        }
        ExchangeMarketParameterUpdate::MarketFeesUpdated { new, .. } => {
            market.taker_fee = new.taker_fee;
            market.maker_fee = new.maker_fee;
        }
        ExchangeMarketParameterUpdate::CommodityMetadataUpdated { new, .. } => {
            market.commodity_metadata = Some(new.clone());
        }
        ExchangeMarketParameterUpdate::DisplayNameUpdated { new, .. } => {
            market.display_name = new.clone();
        }
        ExchangeMarketParameterUpdate::Unknown => {}
    }
}

pub(crate) fn percent_to_basis_points(value: f64) -> Option<u16> {
    if !value.is_finite() || value < 0.0 {
        return None;
    }
    let bps = value * 100.0;
    if bps > u16::MAX as f64 {
        return None;
    }
    Some(bps.round() as u16)
}

fn basis_points_to_percent(bps: u16) -> f64 {
    f64::from(bps) / 100.0
}

/// Apply `[maintenance, backstop, high_risk]` risk tier thresholds in basis
/// points.
pub(crate) fn apply_risk_tier_bps(risk_factors: &mut ExchangeRiskFactors, new_bps: [u16; 3]) {
    let [maintenance, backstop, high_risk] = new_bps;
    risk_factors.maintenance = basis_points_to_percent(maintenance);
    risk_factors.maintenance_bps = Some(maintenance);
    risk_factors.backstop = basis_points_to_percent(backstop);
    risk_factors.backstop_bps = Some(backstop);
    risk_factors.high_risk = basis_points_to_percent(high_risk);
    risk_factors.high_risk_bps = Some(high_risk);
}

fn market_change_kind(
    update: &ExchangeMarketParameterUpdate,
) -> Option<ExchangeCacheMarketChangeKind> {
    match update {
        ExchangeMarketParameterUpdate::CancelRiskFactorUpdated { .. } => {
            Some(ExchangeCacheMarketChangeKind::CancelRiskFactor)
        }
        ExchangeMarketParameterUpdate::IsolatedOnlyUpdated { .. } => {
            Some(ExchangeCacheMarketChangeKind::IsolatedOnly)
        }
        ExchangeMarketParameterUpdate::LeverageTiersUpdated { .. } => {
            Some(ExchangeCacheMarketChangeKind::LeverageTiers)
        }
        ExchangeMarketParameterUpdate::MarkPriceParametersUpdated { .. } => {
            Some(ExchangeCacheMarketChangeKind::MarkPriceParameters)
        }
        ExchangeMarketParameterUpdate::OpenInterestCapUpdated { .. } => {
            Some(ExchangeCacheMarketChangeKind::OpenInterestCap)
        }
        ExchangeMarketParameterUpdate::MaxLiquidationSizeUpdated { .. } => {
            Some(ExchangeCacheMarketChangeKind::MaxLiquidationSize)
        }
        ExchangeMarketParameterUpdate::RiskFactorsUpdated { .. } => {
            Some(ExchangeCacheMarketChangeKind::RiskFactors)
        }
        ExchangeMarketParameterUpdate::UpnlRiskFactorUpdated { .. } => {
            Some(ExchangeCacheMarketChangeKind::UpnlRiskFactor)
        }
        ExchangeMarketParameterUpdate::UpnlRiskFactorForWithdrawalsUpdated { .. } => {
            Some(ExchangeCacheMarketChangeKind::UpnlRiskFactorForWithdrawals)
        }
        ExchangeMarketParameterUpdate::FundingParametersUpdated { .. } => {
            Some(ExchangeCacheMarketChangeKind::FundingParameters)
        }
        ExchangeMarketParameterUpdate::MarketFeesUpdated { .. } => {
            Some(ExchangeCacheMarketChangeKind::MarketFees)
        }
        ExchangeMarketParameterUpdate::CommodityMetadataUpdated { .. } => {
            Some(ExchangeCacheMarketChangeKind::CommodityMetadata)
        }
        ExchangeMarketParameterUpdate::DisplayNameUpdated { .. } => {
            Some(ExchangeCacheMarketChangeKind::DisplayName)
        }
        ExchangeMarketParameterUpdate::Unknown => None,
    }
}

fn find_market_mut<'a>(
    markets: &'a mut [ExchangeMarketSnapshot],
    symbol: &str,
) -> Option<&'a mut ExchangeMarketSnapshot> {
    let normalized = normalize_symbol(symbol);
    markets
        .iter_mut()
        .find(|market| normalize_symbol(&market.symbol) == normalized)
}

fn upsert_market(markets: &mut Vec<ExchangeMarketSnapshot>, updated: ExchangeMarketSnapshot) {
    let normalized = normalize_symbol(&updated.symbol);
    if let Some(existing) = markets
        .iter_mut()
        .find(|market| normalize_symbol(&market.symbol) == normalized)
    {
        *existing = updated;
    } else {
        markets.push(updated);
    }
    sort_markets(markets);
}

fn sort_markets(markets: &mut [ExchangeMarketSnapshot]) {
    markets.sort_by(|left, right| {
        left.asset_id
            .cmp(&right.asset_id)
            .then_with(|| left.symbol.cmp(&right.symbol))
    });
}

fn normalize_symbol(symbol: &str) -> String {
    symbol.to_ascii_lowercase()
}

#[cfg(test)]
pub(super) mod tests {
    use phoenix_rise_types::prelude::{
        AuthoritySet, CommodityMarketState, Decimal, ExchangeMarketParameterUpdate,
        ExchangeRunningState, ExchangeSnapshotMessage, ExchangeWsCommodityMetadata,
        ExchangeWsFundingConfig, ExchangeWsLeverageTier, ExchangeWsMarkPriceParameters,
        ExchangeWsMarketPriceBand, ExchangeWsMarketPriceBand as MarketPriceBand,
        ExchangeWsRiskActionPriceValidityRules, ExchangeWsValidationRule, JsSafeU64,
        MarketCalendar, SpotAssetConfig,
    };

    use super::*;

    fn decimal(value: i64, decimals: i8, ui: &str) -> Decimal {
        Decimal {
            value,
            decimals,
            ui: ui.to_string(),
        }
    }

    fn authority_set() -> AuthoritySet {
        AuthoritySet {
            root_authority: "root".to_string(),
            risk_authority: "risk".to_string(),
            market_authority: "market".to_string(),
            oracle_authority: "oracle".to_string(),
            adl_authority: "adl".to_string(),
            cancel_authority: "cancel".to_string(),
            backstop_authority: "backstop".to_string(),
        }
    }

    pub(crate) fn build_snapshot(slot: u64, slot_index: u32) -> ExchangeSnapshotView {
        ExchangeSnapshotView {
            version: 1,
            sequence_number: None,
            slot,
            slot_index,
            exchange: ExchangeStateSnapshot {
                program_id: "program".to_string(),
                global_config: "global-config".to_string(),
                current_authorities: authority_set(),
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
            },
            markets: vec![ExchangeMarketSnapshot {
                symbol: "SOL-PERP".to_string(),
                display_name: None,
                asset_id: 1,
                market_status: MarketStatus::Active,
                metadata: None,
                market_pubkey: "sol-market".to_string(),
                spline_pubkey: "sol-spline".to_string(),
                tick_size: 100,
                base_lots_decimals: 3,
                taker_fee: 0.0005,
                maker_fee: -0.0001,
                leverage_tiers: vec![ExchangeWsLeverageTier {
                    max_leverage: 20,
                    max_size_base_lots: 1_000_u64.into(),
                    limit_order_risk_factor: 2_500,
                }],
                risk_factors: phoenix_rise_types::exchange::ExchangeRiskFactors {
                    maintenance: 5_000.0,
                    maintenance_bps: Some(5_000),
                    backstop: 4_000.0,
                    backstop_bps: Some(4_000),
                    high_risk: 3_000.0,
                    high_risk_bps: Some(3_000),
                    upnl: 10_000.0,
                    upnl_bps: Some(10_000),
                    upnl_for_withdrawals: 100.0,
                    upnl_for_withdrawals_bps: Some(100),
                    cancel_order: 5_500.0,
                    cancel_order_bps: Some(5_500),
                },
                funding_config: ExchangeWsFundingConfig {
                    funding_interval_seconds: 3600,
                    funding_period_seconds: 28800,
                    max_funding_rate_per_interval: 2_500,
                },
                open_interest_cap_base_lots: 5_000_u64.into(),
                max_liquidation_size_base_lots: 250_u64.into(),
                isolated_only: false,
                mark_price_parameters: ExchangeWsMarkPriceParameters {
                    ema_period_slots: 375_u64.into(),
                    ema_diff_radius: 250_u64.into(),
                    book_price_radius: 500_u64.into(),
                    commodities_after_hours_radius: 0_u64.into(),
                    commodities_after_hours_radius_bps: 0_u64.into(),
                    adjusted_exchange_spot_price_weight: 2_000_u64.into(),
                    book_price_weight: 4_000_u64.into(),
                    exchange_perp_price_weight: 4_000_u64.into(),
                    spot_price_stale_threshold: 120_u64.into(),
                    book_price_stale_threshold: 15_u64.into(),
                    book_hard_stale_multiplier: 0,
                    perp_price_stale_threshold: 15_u64.into(),
                    risk_action_price_validity_rules: sample_risk_action_price_validity_rules(),
                    oracle_divergence_radius: 500,
                    oracle_hard_stale_multiplier: 0,
                    min_oracle_responses: 1,
                },
                commodity_metadata: Some(ExchangeWsCommodityMetadata {
                    is_commodity: true,
                    is_reopen: false,
                    is_after_hours: false,
                    status: CommodityMarketState::Active,
                    after_hours_radius: decimal(150, 0, "150"),
                    last_known_index_price: Some(decimal(742500, 2, "7425.00")),
                    mark_price_band: Some(MarketPriceBand {
                        lower: decimal(741000, 2, "7410.00"),
                        upper: decimal(744000, 2, "7440.00"),
                    }),
                    execution_price_band: Some(ExchangeWsMarketPriceBand {
                        lower: decimal(741500, 2, "7415.00"),
                        upper: decimal(743500, 2, "7435.00"),
                    }),
                    last_index_expiry_timestamp: Some(1_713_200_000),
                }),
            }],
            spot_collaterals: vec![CollateralAssetMetadata {
                metadata: None,
                asset_index: 0xffff0000,
                symbol: "SOL".to_string(),
                decimals: 9,
                spot: Some(SpotAssetConfig {
                    is_active: true,
                    mint: None,
                    perp_asset_index: Some(1),
                    perp_market_symbol: Some("SOL".to_string()),
                    max_per_trader_balance: 1_000_000_000u64.into(),
                    max_global_balance: 10_000_000_000u64.into(),
                    curr_global_balance: 500_000_000u64.into(),
                    min_margin_discount_bps: 100,
                    max_margin_discount_bps: 1_000,
                    max_liquidation_discount_bps: 500,
                    min_liquidation_slippage_bps: 50,
                    max_liquidation_size: 1_000_000_000u64.into(),
                    oracle_price: None,
                }),
            }],
        }
    }

    fn sample_risk_action_price_validity_rules() -> ExchangeWsRiskActionPriceValidityRules {
        [[[ExchangeWsValidationRule::Ignore; 8]; 4]; 8]
    }

    fn build_snapshot_message(sequence_number: u64) -> ExchangeSnapshotMessage {
        let snapshot = build_snapshot(2, 1);
        ExchangeSnapshotMessage {
            version: snapshot.version,
            sequence_number: sequence_number.into(),
            slot: snapshot.slot,
            slot_index: snapshot.slot_index,
            reason: phoenix_rise_types::exchange_ws::ExchangeSnapshotReason::Snapshot,
            exchange: snapshot.exchange,
            markets: snapshot.markets,
            spot_collaterals: snapshot.spot_collaterals,
        }
    }

    fn build_open_interest_cap_delta(
        sequence_number: u64,
        new_base_lots: u64,
    ) -> ExchangeDeltaMessage {
        ExchangeDeltaMessage {
            version: 1,
            sequence_number: sequence_number.into(),
            slot: 3,
            slot_index: 2,
            ops: vec![ExchangeDeltaOp::MarketParameterUpdated {
                symbol: "SOL-PERP".to_string(),
                update: ExchangeMarketParameterUpdate::OpenInterestCapUpdated {
                    previous_base_lots: 5_000_u64.into(),
                    new_base_lots: new_base_lots.into(),
                },
            }],
        }
    }

    fn build_maintenance_delta(sequence_number: u64) -> ExchangeDeltaMessage {
        ExchangeDeltaMessage {
            version: 1,
            sequence_number: sequence_number.into(),
            slot: 3,
            slot_index: 2,
            ops: vec![ExchangeDeltaOp::ExchangeStatusChanged {
                previous_bits: 129,
                new_bits: 133,
                previous_features: vec!["initialized".to_string(), "active".to_string()],
                new_features: vec![
                    "initialized".to_string(),
                    "active".to_string(),
                    "maintenance".to_string(),
                ],
                enabled_features: vec!["maintenance".to_string()],
                disabled_features: Vec::new(),
                previous_running_state: ExchangeRunningState::Active,
                running_state: ExchangeRunningState::Maintenance,
                active: false,
                gated: false,
                withdrawals_available: false,
            }],
        }
    }

    fn build_spot_collaterals_delta(
        sequence_number: u64,
        curr_global_balance: u64,
    ) -> ExchangeDeltaMessage {
        let mut asset = build_snapshot(1, 0).spot_collaterals.remove(0);
        asset
            .spot
            .as_mut()
            .expect("SOL spot collateral config")
            .curr_global_balance = curr_global_balance.into();
        ExchangeDeltaMessage {
            version: 1,
            sequence_number: sequence_number.into(),
            slot: 3,
            slot_index: 2,
            ops: vec![ExchangeDeltaOp::SpotCollateralsUpdated {
                assets: vec![asset],
            }],
        }
    }

    fn sample_public_metadata(name: &str) -> MarketPublicMetadata {
        MarketPublicMetadata {
            earnings_dates: Vec::new(),
            earnings_dates_v2: Vec::new(),
            name: Some(name.to_string()),
            description: Some("Solana perpetual market".to_string()),
            search_aliases: vec!["SOL".to_string()],
            classifications: vec!["pre-ipo".to_string(), "new-listing".to_string()],
            logo_uri: Some("https://example.com/sol.png".to_string()),
            coin_gecko_id: Some("solana".to_string()),
            coin_market_cap_id: Some(5426),
            tokens_xyz_asset_id: Some("solana".to_string()),
            calendar: Some(MarketCalendar {
                id: "cme_commodities".to_string(),
                description: "CME commodities".to_string(),
                calendar_uri: "https://phoenixcdn.trade/calendars/cme_commodities.json".to_string(),
                content_sha256: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
                    .to_string(),
                next_market_transition_utc: Some(
                    chrono::DateTime::parse_from_rfc3339("2026-04-24T21:00:00Z")
                        .expect("fixture timestamp")
                        .with_timezone(&chrono::Utc),
                ),
            }),
            display_color: Some("#14f195".to_string()),
            circulating_supply: None,
            asset_class: None,
        }
    }

    fn build_market_metadata_delta(
        sequence_number: u64,
        metadata: Option<MarketPublicMetadata>,
    ) -> ExchangeDeltaMessage {
        ExchangeDeltaMessage {
            version: 1,
            sequence_number: sequence_number.into(),
            slot: 4,
            slot_index: 0,
            ops: vec![ExchangeDeltaOp::MarketMetadataUpdated {
                symbol: "SOL-PERP".to_string(),
                metadata,
            }],
        }
    }

    fn build_unknown_delta(sequence_number: u64) -> ExchangeDeltaMessage {
        ExchangeDeltaMessage {
            version: 1,
            sequence_number: sequence_number.into(),
            slot: 5,
            slot_index: 0,
            ops: vec![ExchangeDeltaOp::Unknown],
        }
    }

    fn build_unknown_market_parameter_delta(sequence_number: u64) -> ExchangeDeltaMessage {
        ExchangeDeltaMessage {
            version: 1,
            sequence_number: sequence_number.into(),
            slot: 5,
            slot_index: 0,
            ops: vec![ExchangeDeltaOp::MarketParameterUpdated {
                symbol: "SOL-PERP".to_string(),
                update: ExchangeMarketParameterUpdate::Unknown,
            }],
        }
    }

    #[test]
    fn applies_snapshot_then_delta_updates() {
        let mut cache = PhoenixExchangeCacheStore::new(build_snapshot(1, 0));

        let snapshot_events = cache.apply_snapshot_message(&build_snapshot_message(10));
        assert_eq!(snapshot_events.len(), 1);
        assert_eq!(
            cache.snapshot().sequence_number.map(JsSafeU64::into_inner),
            Some(10)
        );

        let delta_events = cache
            .apply_delta(&build_open_interest_cap_delta(11, 7_500))
            .expect("delta should apply");
        assert_eq!(
            cache.snapshot().sequence_number.map(JsSafeU64::into_inner),
            Some(11)
        );
        assert_eq!(
            cache
                .market("sol-perp")
                .expect("market")
                .open_interest_cap_base_lots
                .into_inner(),
            7_500
        );
        assert!(matches!(
            delta_events.get(1),
            Some(ExchangeCacheEvent::MarketUpdated {
                change: ExchangeCacheMarketChangeKind::OpenInterestCap,
                ..
            })
        ));

        let mut metadata = sample_public_metadata("Updated Solana Perp");
        metadata.earnings_dates_v2 = vec![phoenix_rise_types::exchange::EarningsDate {
            date: "2026-10-20".parse().unwrap(),
            time: Some(phoenix_rise_types::exchange::EarningsTime::Amc),
        }];
        let metadata_events = cache
            .apply_delta(&build_market_metadata_delta(12, Some(metadata.clone())))
            .expect("metadata delta should apply");
        assert_eq!(
            cache.snapshot().sequence_number.map(JsSafeU64::into_inner),
            Some(12)
        );
        assert_eq!(cache.market_metadata("sol-perp"), Some(&metadata));
        assert_eq!(
            cache
                .market_metadata("sol-perp")
                .expect("market metadata")
                .classifications,
            ["pre-ipo", "new-listing"]
        );
        assert_eq!(cache.market_metadata_by_asset_id(1), Some(&metadata));
        assert_eq!(
            cache.market_metadata_by_pubkey("sol-market"),
            Some(&metadata)
        );
        assert!(matches!(
            metadata_events.get(1),
            Some(ExchangeCacheEvent::MarketUpdated {
                change: ExchangeCacheMarketChangeKind::Metadata,
                ..
            })
        ));

        let mut display_name_delta = build_open_interest_cap_delta(13, 7_500);
        display_name_delta.ops = vec![
            serde_json::from_value(serde_json::json!({
                "kind": "marketParameterUpdated",
                "symbol": "SOL-PERP",
                "update": {
                    "kind": "displayNameUpdated",
                    "previous": null,
                    "new": "Solana"
                }
            }))
            .expect("display name op should deserialize"),
        ];
        let display_name_events = cache
            .apply_delta(&display_name_delta)
            .expect("display name delta should apply");
        assert_eq!(
            cache.market("sol-perp").expect("market").display_name,
            Some("Solana".to_string())
        );
        assert!(matches!(
            display_name_events.get(1),
            Some(ExchangeCacheEvent::MarketUpdated {
                change: ExchangeCacheMarketChangeKind::DisplayName,
                ..
            })
        ));

        let mut risk_factors_delta = build_open_interest_cap_delta(14, 7_500);
        risk_factors_delta.ops = vec![
            serde_json::from_value(serde_json::json!({
                "kind": "marketParameterUpdated",
                "symbol": "SOL-PERP",
                "update": {
                    "kind": "riskFactorsUpdated",
                    "previousBps": [5_000, 4_000, 3_000],
                    "newBps": [625, 450, 1_250]
                }
            }))
            .expect("risk factors op should deserialize"),
        ];
        let risk_factors_events = cache
            .apply_delta(&risk_factors_delta)
            .expect("risk factors delta should apply");
        let risk_factors = &cache.market("sol-perp").expect("market").risk_factors;
        assert_eq!(risk_factors.maintenance, 6.25);
        assert_eq!(risk_factors.maintenance_bps, Some(625));
        assert_eq!(risk_factors.backstop, 4.5);
        assert_eq!(risk_factors.backstop_bps, Some(450));
        assert_eq!(risk_factors.high_risk, 12.5);
        assert_eq!(risk_factors.high_risk_bps, Some(1_250));
        assert!(matches!(
            risk_factors_events.get(1),
            Some(ExchangeCacheEvent::MarketUpdated {
                change: ExchangeCacheMarketChangeKind::RiskFactors,
                ..
            })
        ));
    }

    #[test]
    fn applies_effective_exchange_status_fields_from_maintenance_delta() {
        let mut cache = PhoenixExchangeCacheStore::new(build_snapshot(1, 0));
        cache.apply_snapshot_message(&build_snapshot_message(10));

        cache
            .apply_delta(&build_maintenance_delta(11))
            .expect("maintenance delta should apply");

        let exchange = &cache.snapshot().exchange;
        assert_eq!(exchange.exchange_status_bits, 133);
        assert_eq!(exchange.running_state, ExchangeRunningState::Maintenance);
        assert!(!exchange.active);
        assert!(!exchange.withdrawals_available);
    }

    #[test]
    fn applies_collateral_registry_deltas() {
        let mut cache = PhoenixExchangeCacheStore::new(build_snapshot(1, 0));
        cache.apply_snapshot_message(&build_snapshot_message(10));

        let events = cache
            .apply_delta(&build_spot_collaterals_delta(11, 750_000_000))
            .expect("collateral registry delta should apply");

        assert_eq!(
            cache.spot_collaterals()[0]
                .spot
                .as_ref()
                .expect("SOL spot collateral config")
                .curr_global_balance
                .into_inner(),
            750_000_000
        );
        assert!(matches!(
            events.get(1),
            Some(ExchangeCacheEvent::ExchangeUpdated {
                change: ExchangeCacheExchangeChangeKind::SpotCollaterals,
                ..
            })
        ));
    }

    #[test]
    fn ignores_unknown_delta_ops_while_advancing_sequence() {
        let mut cache = PhoenixExchangeCacheStore::new(build_snapshot(1, 0));
        cache.apply_snapshot_message(&build_snapshot_message(10));

        let events = cache
            .apply_delta(&build_unknown_delta(11))
            .expect("unknown delta op should not reject the delta message");

        assert_eq!(
            cache.snapshot().sequence_number.map(JsSafeU64::into_inner),
            Some(11)
        );
        assert_eq!(
            cache
                .market("sol-perp")
                .expect("market")
                .open_interest_cap_base_lots
                .into_inner(),
            5_000
        );
        assert_eq!(events.len(), 1);
        assert!(matches!(
            events.first(),
            Some(ExchangeCacheEvent::SnapshotApplied {
                source: ExchangeCacheSnapshotSource::Websocket,
                ..
            })
        ));
    }

    #[test]
    fn ignores_unknown_market_parameter_updates_while_advancing_sequence() {
        let mut cache = PhoenixExchangeCacheStore::new(build_snapshot(1, 0));
        cache.apply_snapshot_message(&build_snapshot_message(10));

        let events = cache
            .apply_delta(&build_unknown_market_parameter_delta(11))
            .expect("unknown market parameter update should not reject the delta message");

        assert_eq!(
            cache.snapshot().sequence_number.map(JsSafeU64::into_inner),
            Some(11)
        );
        assert_eq!(
            cache
                .market("sol-perp")
                .expect("market")
                .open_interest_cap_base_lots
                .into_inner(),
            5_000
        );
        assert_eq!(events.len(), 1);
        assert!(matches!(
            events.first(),
            Some(ExchangeCacheEvent::SnapshotApplied {
                source: ExchangeCacheSnapshotSource::Websocket,
                ..
            })
        ));
    }

    #[test]
    fn shared_store_tracks_root_authority_rotation() {
        let initial_root = Pubkey::new_unique();
        let rotated_root = Pubkey::new_unique();
        let mut snapshot = build_snapshot(1, 0);
        snapshot.sequence_number = Some(10u64.into());
        snapshot.exchange.current_authorities.root_authority = initial_root.to_string();
        let store = SharedExchangeCacheStore::new(snapshot.clone());

        assert_eq!(store.root_authority(), Some(initial_root));

        let mut rotated_exchange = snapshot.exchange.clone();
        rotated_exchange.current_authorities.root_authority = rotated_root.to_string();
        store
            .apply_delta(&ExchangeDeltaMessage {
                version: 1,
                sequence_number: 11u64.into(),
                slot: 2,
                slot_index: 0,
                ops: vec![ExchangeDeltaOp::ExchangeKeysUpdated {
                    exchange: rotated_exchange,
                }],
            })
            .expect("keys delta should apply");

        assert_eq!(store.root_authority(), Some(rotated_root));
        assert_eq!(
            store
                .snapshot()
                .expect("populated store should expose a snapshot")
                .sequence_number
                .map(JsSafeU64::into_inner),
            Some(11)
        );
    }

    #[test]
    fn shared_store_root_authority_is_none_for_invalid_pubkey() {
        // `build_snapshot` uses the placeholder string "root", which is not a
        // valid pubkey.
        let store = SharedExchangeCacheStore::new(build_snapshot(1, 0));
        assert_eq!(store.root_authority(), None);
    }

    #[test]
    fn empty_shared_store_starts_unpopulated() {
        let store = SharedExchangeCacheStore::new_empty();

        assert!(!store.is_populated());
        assert_eq!(store.root_authority(), None);
        assert!(store.snapshot().is_none());
        assert_eq!(store.with_store(|store| store.snapshot().slot), None);

        let error = store
            .apply_delta(&build_open_interest_cap_delta(2, 7_500))
            .expect_err("delta should fail before the first snapshot");
        assert_eq!(
            error,
            ExchangeCacheApplyError::MissingSequenceBaseline { found: 2 }
        );
    }

    #[tokio::test]
    async fn empty_shared_store_populates_after_first_snapshot() {
        let store = SharedExchangeCacheStore::new_empty();
        let waiter = {
            let store = store.clone();
            tokio::spawn(async move { store.wait_until_populated().await })
        };

        let events = store.apply_snapshot_message(&build_snapshot_message(10));

        tokio::time::timeout(std::time::Duration::from_secs(2), waiter)
            .await
            .expect("wait_until_populated should resolve after the first snapshot")
            .expect("waiter task should not panic");
        assert!(matches!(
            events.first(),
            Some(ExchangeCacheEvent::SnapshotApplied {
                source: ExchangeCacheSnapshotSource::Websocket,
                ..
            })
        ));
        assert!(store.is_populated());
        assert_eq!(store.snapshot().map(|snapshot| snapshot.slot), Some(2));
        store
            .apply_delta(&build_open_interest_cap_delta(11, 7_500))
            .expect("delta should apply once populated");
    }

    #[test]
    fn rejects_delta_without_sequence_baseline() {
        let mut cache = PhoenixExchangeCacheStore::new(build_snapshot(1, 0));

        let error = cache
            .apply_delta(&build_open_interest_cap_delta(2, 7_500))
            .expect_err("delta should fail without websocket snapshot");
        assert_eq!(
            error,
            ExchangeCacheApplyError::MissingSequenceBaseline { found: 2 }
        );
    }

    #[test]
    fn rejects_sequence_gaps() {
        let mut cache = PhoenixExchangeCacheStore::new(build_snapshot(1, 0));
        cache.apply_snapshot_message(&build_snapshot_message(10));

        let error = cache
            .apply_delta(&build_open_interest_cap_delta(12, 7_500))
            .expect_err("delta should fail on sequence gap");
        assert_eq!(
            error,
            ExchangeCacheApplyError::SequenceGap {
                expected: 11,
                found: 12,
            }
        );
    }

    #[test]
    fn preserves_newer_spot_oracle_quote_across_deltas_and_older_snapshots() {
        let mut cache = PhoenixExchangeCacheStore::new(build_snapshot(10, 0));
        cache.apply_snapshot_message(&build_snapshot_message(10));

        let slot_14 = SpotOraclePriceView {
            ticks: 19_000u64.into(),
            tick_size: 10_000u64.into(),
            base_lot_decimals: 0,
            last_update_slot: Some(14u64.into()),
            last_update_timestamp: None,
            stale_threshold_slots: None,
            hard_stale_multiplier: None,
        };
        assert_eq!(
            cache.apply_spot_oracle_prices([(0xffff_0000, slot_14.clone())]),
            1
        );
        assert_eq!(cache.spot_oracle_price(0xffff_0000), Some(&slot_14));

        // Unrelated market delta preserves slot-14 quote.
        cache
            .apply_delta(&build_open_interest_cap_delta(11, 8_000))
            .expect("delta applies");
        assert_eq!(cache.spot_oracle_price(0xffff_0000), Some(&slot_14));

        // Older registry snapshot (slot 13) must not overwrite slot-14 quote.
        let mut older_snapshot = build_snapshot(16, 0);
        if let Some(spot) = older_snapshot
            .spot_collaterals
            .first_mut()
            .and_then(|asset| asset.spot.as_mut())
        {
            spot.oracle_price = Some(SpotOraclePriceView {
                ticks: 18_000u64.into(),
                tick_size: 10_000u64.into(),
                base_lot_decimals: 0,
                last_update_slot: Some(13u64.into()),
                last_update_timestamp: None,
                stale_threshold_slots: None,
                hard_stale_multiplier: None,
            });
        }
        cache.apply_snapshot(older_snapshot, ExchangeCacheSnapshotSource::Http);
        assert_eq!(cache.spot_oracle_price(0xffff_0000), Some(&slot_14));
    }

    fn sol_stats(slot: u64, slot_index: u32, curr: u64, max: u64) -> SpotCollateralStatsUpdate {
        SpotCollateralStatsUpdate {
            slot,
            slot_index,
            assets: vec![phoenix_rise_types::prelude::SpotCollateralStatsData {
                asset_index: 0xffff_0000,
                symbol: "SOL".to_string(),
                decimals: 9,
                perp_asset_index: Some(1),
                max_global_balance: max.into(),
                curr_global_balance: curr.into(),
                remaining_global_balance: max.saturating_sub(curr).into(),
                oracle_price: None,
            }],
            events: None,
        }
    }

    fn sol_balances(cache: &PhoenixExchangeCacheStore) -> (u64, u64) {
        let spot = cache
            .spot_collateral_by_asset_index(0xffff_0000)
            .and_then(|asset| asset.spot.as_ref())
            .expect("SOL spot collateral config");
        (
            spot.curr_global_balance.into_inner(),
            spot.max_global_balance.into_inner(),
        )
    }

    /// Live headroom and the linear discount curve read these balances, so a
    /// stats batch that only patched oracle prices left them at the
    /// snapshot's values.
    #[test]
    fn spot_collateral_stats_patch_global_balances_in_order() {
        let mut cache = PhoenixExchangeCacheStore::new(build_snapshot(10, 0));
        assert_eq!(sol_balances(&cache), (500_000_000, 10_000_000_000));

        assert_eq!(
            cache.apply_spot_collateral_stats(&sol_stats(12, 0, 2_000_000_000, 12_000_000_000)),
            1
        );
        assert_eq!(sol_balances(&cache), (2_000_000_000, 12_000_000_000));
        assert_eq!(
            cache.snapshot().spot_collaterals[0]
                .spot
                .as_ref()
                .unwrap()
                .curr_global_balance
                .into_inner(),
            2_000_000_000
        );

        // An out-of-order batch and one older than the snapshot are ignored.
        assert_eq!(
            cache.apply_spot_collateral_stats(&sol_stats(11, 5, 1, 1)),
            0
        );
        assert_eq!(cache.apply_spot_collateral_stats(&sol_stats(9, 0, 1, 1)), 0);
        assert_eq!(sol_balances(&cache), (2_000_000_000, 12_000_000_000));
    }

    /// A snapshot older than the last stats batch (an HTTP refetch racing the
    /// websocket) used to rewind live balances to the snapshot's values.
    #[test]
    fn older_snapshot_does_not_rewind_spot_collateral_stats_balances() {
        let mut cache = PhoenixExchangeCacheStore::new(build_snapshot(10, 0));
        cache.apply_spot_collateral_stats(&sol_stats(20, 0, 2_000_000_000, 12_000_000_000));

        cache.apply_snapshot(build_snapshot(15, 0), ExchangeCacheSnapshotSource::Http);
        assert_eq!(sol_balances(&cache), (2_000_000_000, 12_000_000_000));

        // A snapshot newer than the batch is authoritative.
        cache.apply_snapshot(build_snapshot(25, 0), ExchangeCacheSnapshotSource::Http);
        assert_eq!(sol_balances(&cache), (500_000_000, 10_000_000_000));
    }

    /// An unrelated delta advances the snapshot slot but not the spot
    /// collateral registry, so a stats batch between the two slots is still
    /// newer than the registry and must apply.
    #[test]
    fn unrelated_delta_does_not_block_spot_collateral_stats_balances() {
        let mut cache = PhoenixExchangeCacheStore::new(build_snapshot(2, 1));
        cache.apply_snapshot_message(&build_snapshot_message(10));
        // Open-interest delta at slot (3, 2).
        cache
            .apply_delta(&build_open_interest_cap_delta(11, 8_000))
            .expect("delta applies");

        assert_eq!(
            cache.apply_spot_collateral_stats(&sol_stats(2, 5, 2_000_000_000, 12_000_000_000)),
            1
        );
        assert_eq!(sol_balances(&cache), (2_000_000_000, 12_000_000_000));

        // A registry delta at (3, 2) supersedes the batch at (2, 5).
        cache
            .apply_delta(&build_spot_collaterals_delta(12, 700_000_000))
            .expect("delta applies");
        assert_eq!(sol_balances(&cache).0, 700_000_000);
    }

    /// A stats update that arrives before the first snapshot used to be
    /// dropped, leaving the snapshot's balances until the next batch.
    #[test]
    fn empty_shared_store_replays_buffered_spot_collateral_stats() {
        let shared = SharedExchangeCacheStore::new_empty();
        assert_eq!(
            shared.apply_spot_collateral_stats(&sol_stats(12, 0, 2_000_000_000, 12_000_000_000)),
            0
        );
        // An older buffered update does not replace a newer one.
        shared.apply_spot_collateral_stats(&sol_stats(11, 0, 1, 1));

        shared.apply_snapshot(build_snapshot(10, 0), ExchangeCacheSnapshotSource::Http);
        let balances = shared.with_store(sol_balances).expect("store is populated");
        assert_eq!(balances, (2_000_000_000, 12_000_000_000));
    }
}
