//! Trader state container with snapshot and delta handling.

use std::collections::HashMap;

use phoenix_rise_math::{
    BaseLots, LimitOrder as MarginLimitOrder, QuoteLots, SequenceNumberU8, Side as MarginSide,
    SignedBaseLots, SignedQuoteLots, SignedQuoteLotsI56, SignedQuoteLotsPerBaseLot, Ticks,
    TraderPortfolio, TraderPosition,
};
use rust_decimal::Decimal;
use tracing::{debug, warn};

use crate::metadata::PhoenixMetadata;
use crate::trader_key::TraderKey;
use crate::types::prelude::{
    CooldownStatus, TraderStateCapabilities, TraderStateConditionalStopLossTrigger,
    TraderStateConditionalTakeProfitTrigger, TraderStateEscrowRequest, TraderStateLockedDeposit,
    TraderStateMarketLimitOrderEvent, TraderStatePayload, TraderStatePositionRow,
    TraderStatePositionSnapshot, TraderStateRowChangeKind, TraderStateServerMessage,
    TraderStateSplineRow, TraderStateSplineSnapshot, TraderStateSpotCollateralSnapshot,
    TraderStateStopLossTrigger, TraderStateSubaccountDelta, TraderStateSubaccountSnapshot,
    TraderStateTakeProfitTrigger, TraderStateTriggerRow,
};

/// A position held by the trader in a specific market.
#[derive(Debug, Clone)]
pub struct Position {
    pub symbol: String,
    pub position_sequence_number: u8,
    pub base_position_lots: i64,
    pub entry_price_ticks: i64,
    pub entry_price_usd: Decimal,
    pub virtual_quote_position_lots: i64,
    pub unsettled_funding_quote_lots: i64,
    pub accumulated_funding_quote_lots: i64,
    /// The position's funding snapshot, reconstructed from
    /// `unsettled_funding_quote_lots` and the market's cumulative funding when
    /// the row was received. Later market
    /// funding moves unsettled funding from that anchor. `None` until
    /// anchored.
    pub cumulative_funding_snapshot: Option<i64>,
    pub take_profit_triggers: Vec<TraderStateTakeProfitTrigger>,
    pub stop_loss_triggers: Vec<TraderStateStopLossTrigger>,
    pub conditional_take_profit_triggers: Vec<TraderStateConditionalTakeProfitTrigger>,
    pub conditional_stop_loss_triggers: Vec<TraderStateConditionalStopLossTrigger>,
}

impl Position {
    fn from_snapshot(snapshot: &TraderStatePositionSnapshot) -> Self {
        Self::from_row(&snapshot.symbol, &snapshot.position)
    }

    fn from_row(symbol: &str, row: &TraderStatePositionRow) -> Self {
        Self {
            symbol: symbol.to_string(),
            position_sequence_number: row.position_sequence_number.parse().unwrap_or(0),
            base_position_lots: row.base_position_lots.parse().unwrap_or(0),
            entry_price_ticks: row.entry_price_ticks.parse().unwrap_or(0),
            entry_price_usd: row.entry_price_usd.parse().unwrap_or(Decimal::ZERO),
            virtual_quote_position_lots: row.virtual_quote_position_lots.parse().unwrap_or(0),
            unsettled_funding_quote_lots: row.unsettled_funding_quote_lots.parse().unwrap_or(0),
            accumulated_funding_quote_lots: row.accumulated_funding_quote_lots.parse().unwrap_or(0),
            cumulative_funding_snapshot: None,
            take_profit_triggers: row.take_profit_triggers.clone(),
            stop_loss_triggers: row.stop_loss_triggers.clone(),
            conditional_take_profit_triggers: row.conditional_take_profit_triggers.clone(),
            conditional_stop_loss_triggers: row.conditional_stop_loss_triggers.clone(),
        }
    }

    /// The funding snapshot that reproduces `unsettled_funding_quote_lots`
    /// against `market_cumulative_funding`: unsettled funding is
    /// `-(cumulative - snapshot) * base_lots`, so
    /// `snapshot = cumulative + unsettled / base_lots`.
    fn funding_snapshot_at(
        &self,
        market_cumulative_funding: SignedQuoteLotsPerBaseLot,
    ) -> SignedQuoteLotsPerBaseLot {
        if self.base_position_lots == 0 {
            return market_cumulative_funding;
        }
        let per_base_lot = self
            .unsettled_funding_quote_lots
            .div_euclid(self.base_position_lots);
        SignedQuoteLotsPerBaseLot::new(
            market_cumulative_funding
                .as_inner()
                .saturating_add(per_base_lot),
        )
    }

    /// Anchor this position's funding snapshot to `market_cumulative_funding`
    /// unless it is already anchored.
    pub(crate) fn anchor_funding(&mut self, market_cumulative_funding: SignedQuoteLotsPerBaseLot) {
        if self.cumulative_funding_snapshot.is_none() {
            self.cumulative_funding_snapshot = Some(
                self.funding_snapshot_at(market_cumulative_funding)
                    .as_inner(),
            );
        }
    }

    /// Convert to TraderPosition for margin calculations against a market
    /// whose cumulative funding is zero. Use [`Self::to_trader_position_at`]
    /// for a live market.
    pub fn to_trader_position(&self) -> TraderPosition {
        self.to_trader_position_at(SignedQuoteLotsPerBaseLot::ZERO)
    }

    /// Convert to TraderPosition for margin calculations. An unanchored
    /// position takes the snapshot that reproduces its reported unsettled
    /// funding against `market_cumulative_funding`.
    pub fn to_trader_position_at(
        &self,
        market_cumulative_funding: SignedQuoteLotsPerBaseLot,
    ) -> TraderPosition {
        let accumulated_funding_for_active_position =
            SignedQuoteLotsI56::try_from(SignedQuoteLots::new(self.accumulated_funding_quote_lots))
                .unwrap_or_default();

        TraderPosition {
            base_lot_position: SignedBaseLots::new(self.base_position_lots),
            virtual_quote_lot_position: SignedQuoteLots::new(self.virtual_quote_position_lots),
            cumulative_funding_snapshot: self
                .cumulative_funding_snapshot
                .map(SignedQuoteLotsPerBaseLot::new)
                .unwrap_or_else(|| self.funding_snapshot_at(market_cumulative_funding)),
            position_sequence_number: SequenceNumberU8::from(self.position_sequence_number),
            accumulated_funding_for_active_position,
        }
    }
}

/// A limit order on the orderbook.
#[derive(Debug, Clone)]
pub struct LimitOrder {
    pub symbol: String,
    pub order_sequence_number: u64,
    pub side: String,
    pub order_type: String,
    pub conditional_kind: Option<String>,
    pub price_ticks: i64,
    pub price_usd: Decimal,
    pub size_remaining_lots: u64,
    pub initial_size_lots: u64,
    pub reduce_only: bool,
    pub is_stop_loss: bool,
    pub scale_set_id: Option<u8>,
    pub status: String,
}

impl LimitOrder {
    /// The order's side for margin, from the wire side name (`Bid`/`Ask`, or
    /// `Buy`/`Sell`). `None` for an unrecognized side.
    pub fn margin_side(&self) -> Option<MarginSide> {
        let side = self.side.as_str();
        if side.eq_ignore_ascii_case("bid") || side.eq_ignore_ascii_case("buy") {
            Some(MarginSide::Bid)
        } else if side.eq_ignore_ascii_case("ask") || side.eq_ignore_ascii_case("sell") {
            Some(MarginSide::Ask)
        } else {
            None
        }
    }

    fn from_event(symbol: &str, event: &TraderStateMarketLimitOrderEvent) -> Self {
        Self {
            symbol: symbol.to_string(),
            order_sequence_number: event.order_sequence_number.parse().unwrap_or(0),
            side: format!("{:?}", event.side),
            order_type: event.order_type.clone(),
            conditional_kind: event.conditional_kind.clone(),
            price_ticks: event.price_ticks.parse().unwrap_or(0),
            price_usd: event.price_usd.parse().unwrap_or(Decimal::ZERO),
            size_remaining_lots: event.size_remaining_lots.parse().unwrap_or(0),
            initial_size_lots: event.initial_size_lots.parse().unwrap_or(0),
            reduce_only: event.reduce_only,
            is_stop_loss: event.is_stop_loss,
            scale_set_id: event.scale_set_id,
            status: event.status.clone(),
        }
    }
}

/// A spline (market making curve) for a specific market.
#[derive(Debug, Clone)]
pub struct Spline {
    pub symbol: String,
    pub mid_price_ticks: i64,
    pub bid_filled_amount_lots: i64,
    pub ask_filled_amount_lots: i64,
}

impl Spline {
    fn from_snapshot(snapshot: &TraderStateSplineSnapshot) -> Self {
        Self::from_row(&snapshot.symbol, &snapshot.spline)
    }

    fn from_row(symbol: &str, row: &TraderStateSplineRow) -> Self {
        Self {
            symbol: symbol.to_string(),
            mid_price_ticks: row.mid_price_ticks.parse().unwrap_or(0),
            bid_filled_amount_lots: row.bid_filled_amount_lots.parse().unwrap_or(0),
            ask_filled_amount_lots: row.ask_filled_amount_lots.parse().unwrap_or(0),
        }
    }
}

/// Raw spot collateral balance for a single asset (native units, no
/// valuation).
#[derive(Debug, Clone)]
pub struct SpotCollateral {
    pub asset_index: u32,
    pub symbol: String,
    /// Balance in the asset's native units (lamports for SOL).
    pub balance: u64,
    /// Native-unit decimals of the asset (9 for native SOL).
    pub decimals: u8,
    /// Effective cap on this trader's counted balance in native units,
    /// including any trader-specific limit. `None` from API servers that
    /// predate this field.
    pub max_balance: Option<u64>,
}

impl SpotCollateral {
    fn from_snapshot(snapshot: &TraderStateSpotCollateralSnapshot) -> Self {
        Self {
            asset_index: snapshot.asset_index,
            symbol: snapshot.symbol.clone(),
            balance: snapshot.balance.parse().unwrap_or(0),
            decimals: snapshot.decimals,
            max_balance: snapshot
                .max_balance
                .as_ref()
                .map(|max_balance| max_balance.parse().unwrap_or(0)),
        }
    }
}

/// Current locked-deposit entry for a subaccount, in quote lots.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct LockedDepositState {
    /// Current entry amount (only subaccount zero owns the grant).
    pub locked_quote_lot: QuoteLots,
    pub consumed_quote_lot: QuoteLots,
}

impl LockedDepositState {
    /// Unconsumed quote lots, clamped to zero.
    pub fn remaining(&self) -> QuoteLots {
        self.locked_quote_lot
            .saturating_sub(self.consumed_quote_lot)
    }
}

impl From<&TraderStateLockedDeposit> for LockedDepositState {
    fn from(lock: &TraderStateLockedDeposit) -> Self {
        Self {
            locked_quote_lot: QuoteLots::new(lock.locked_quote_lots.into_inner()),
            consumed_quote_lot: QuoteLots::new(lock.consumed_quote_lots.into_inner()),
        }
    }
}

/// State for a single subaccount.
#[derive(Debug, Clone, Default)]
pub struct SubaccountState {
    pub subaccount_index: u8,
    pub sequence: u64,
    pub collateral: SignedQuoteLots,
    pub locked_deposit: LockedDepositState,
    /// Raw spot collateral balances keyed by asset index. Both snapshots and
    /// deltas carry the complete current set, so this is replaced wholesale.
    pub spot_collaterals: HashMap<u32, SpotCollateral>,
    /// Pending escrow requests addressed to this subaccount, ordered by
    /// sequence number. Replaced wholesale by snapshots and deltas.
    pub escrow_requests: Vec<TraderStateEscrowRequest>,
    pub capabilities: Option<TraderStateCapabilities>,
    pub cooldown_status: Option<CooldownStatus>,
    /// Positions keyed by market symbol.
    pub positions: HashMap<String, Position>,
    /// Orders keyed by (symbol, order_sequence_number).
    pub orders: HashMap<(String, u64), LimitOrder>,
    /// Splines keyed by market symbol.
    pub splines: HashMap<String, Spline>,
    /// Canonical trigger state, including markets without an open position.
    pub triggers: HashMap<String, TraderStateTriggerRow>,
}

impl SubaccountState {
    fn new(subaccount_index: u8) -> Self {
        Self {
            subaccount_index,
            ..Default::default()
        }
    }

    fn collect_spot_collaterals(
        rows: &[TraderStateSpotCollateralSnapshot],
    ) -> HashMap<u32, SpotCollateral> {
        rows.iter()
            .map(|row| (row.asset_index, SpotCollateral::from_snapshot(row)))
            .collect()
    }

    /// Build a TraderPortfolio from this subaccount's positions and orders.
    /// It carries this subaccount's index but not the owning trader's
    /// authority or PDA index; use [`Trader::subaccount_portfolio`] for a
    /// fully identified portfolio. Unanchored positions are converted against
    /// a zero market funding accumulator; use
    /// [`Self::to_trader_portfolio_with_metadata`] for live markets.
    pub fn to_trader_portfolio(&self) -> TraderPortfolio {
        self.portfolio_with_funding(|_| SignedQuoteLotsPerBaseLot::ZERO)
    }

    fn portfolio_with_funding(
        &self,
        market_cumulative_funding: impl Fn(&str) -> SignedQuoteLotsPerBaseLot,
    ) -> TraderPortfolio {
        let mut builder = TraderPortfolio::builder()
            .trader_subaccount_index(self.subaccount_index)
            .quote_lot_collateral(self.collateral)
            .locked_deposit_remaining(self.locked_deposit.remaining());

        for (symbol, position) in &self.positions {
            builder = builder.position(
                symbol,
                position.to_trader_position_at(market_cumulative_funding(symbol)),
            );
        }

        // Group orders by symbol and convert to margin LimitOrders
        let mut orders_by_symbol: HashMap<String, Vec<MarginLimitOrder>> = HashMap::new();
        for ((symbol, _), order) in &self.orders {
            let Some(side) = order.margin_side() else {
                warn!(
                    symbol = %symbol,
                    order_sequence_number = order.order_sequence_number,
                    side = %order.side,
                    "skipping order with unknown side"
                );
                continue;
            };
            orders_by_symbol
                .entry(symbol.clone())
                .or_default()
                .push(MarginLimitOrder {
                    price: Ticks::new(order.price_ticks as u64),
                    side,
                    order_sequence_number: order.order_sequence_number,
                    base_lot_size: BaseLots::new(order.size_remaining_lots),
                    initial_trade_size: BaseLots::new(order.initial_size_lots),
                    reduce_only: order.reduce_only,
                    is_stop_loss: order.is_stop_loss,
                });
        }
        for (symbol, orders) in orders_by_symbol {
            builder = builder.limit_orders(symbol, orders);
        }

        builder.build()
    }

    /// Anchor every unanchored position's funding snapshot to the market's
    /// current cumulative funding in `metadata`.
    fn anchor_funding(&mut self, metadata: &PhoenixMetadata) {
        for (symbol, position) in &mut self.positions {
            if let Some(rate) = metadata.observed_funding(symbol) {
                position.anchor_funding(rate);
            }
        }
    }

    /// Build a portfolio with spot collateral valued through the supplied
    /// exchange metadata while preserving the master `TraderPortfolio` input
    /// model.
    pub fn to_trader_portfolio_with_metadata(&self, metadata: &PhoenixMetadata) -> TraderPortfolio {
        let mut portfolio = self.portfolio_with_funding(|symbol| {
            metadata
                .get_perp_asset_metadata(symbol)
                .map_or(SignedQuoteLotsPerBaseLot::ZERO, |market| {
                    market.cumulative_funding_rate()
                })
        });
        for spot in self.spot_collaterals.values() {
            match metadata.spot_collateral_input(spot.asset_index, spot.balance) {
                Some(mut input) => {
                    input.symbol = spot.symbol.clone();
                    portfolio.spot_collaterals.push(input);
                }
                None => {
                    if metadata
                        .spot_collateral_params()
                        .iter()
                        .any(|params| params.asset_index == spot.asset_index)
                    {
                        warn!(
                            asset_index = spot.asset_index,
                            "skipping invalid spot collateral metadata"
                        );
                    }
                }
            }
        }
        portfolio
    }

    fn apply_snapshot(&mut self, snapshot: &TraderStateSubaccountSnapshot) {
        self.sequence = snapshot.sequence;
        self.collateral = snapshot
            .collateral
            .parse::<i64>()
            .map(SignedQuoteLots::new)
            .unwrap_or(SignedQuoteLots::ZERO);
        self.spot_collaterals = Self::collect_spot_collaterals(&snapshot.spot_collaterals);
        self.locked_deposit = snapshot
            .locked_deposit
            .as_ref()
            .map(LockedDepositState::from)
            .unwrap_or_default();
        self.escrow_requests = snapshot.escrow_requests.clone();
        self.capabilities = snapshot.capabilities.clone();
        self.cooldown_status = snapshot.cooldown_status.clone();

        self.positions.clear();
        for pos in &snapshot.positions {
            let position = Position::from_snapshot(pos);
            self.positions.insert(pos.symbol.clone(), position);
        }

        self.orders.clear();
        for order_group in &snapshot.orders {
            for order in &order_group.orders {
                let limit_order = LimitOrder::from_event(&order_group.symbol, order);
                self.orders.insert(
                    (
                        order_group.symbol.clone(),
                        limit_order.order_sequence_number,
                    ),
                    limit_order,
                );
            }
        }

        self.triggers = snapshot
            .triggers
            .iter()
            .map(|entry| (entry.symbol.clone(), entry.triggers.clone()))
            .collect();

        self.splines.clear();
        for spline in &snapshot.splines {
            let s = Spline::from_snapshot(spline);
            self.splines.insert(spline.symbol.clone(), s);
        }
    }

    fn apply_delta(&mut self, delta: &TraderStateSubaccountDelta) -> bool {
        if delta.sequence <= self.sequence {
            warn!(
                "Ignoring stale delta: received sequence {} but current is {}",
                delta.sequence, self.sequence
            );
            return false;
        }

        self.sequence = delta.sequence;
        self.collateral = delta
            .collateral
            .parse::<i64>()
            .map(SignedQuoteLots::new)
            .unwrap_or(self.collateral);
        self.spot_collaterals = Self::collect_spot_collaterals(&delta.spot_collaterals);
        if let Some(lock) = &delta.locked_deposit {
            self.locked_deposit = lock.into();
        }
        if let Some(escrow_requests) = &delta.escrow_requests {
            self.escrow_requests = escrow_requests.clone();
        }
        if delta.capabilities.is_some() {
            self.capabilities = delta.capabilities.clone();
        }
        if delta.cooldown_status.is_some() {
            self.cooldown_status = delta.cooldown_status.clone();
        }

        for pos_delta in &delta.positions {
            match pos_delta.change {
                TraderStateRowChangeKind::Closed => {
                    self.positions.remove(&pos_delta.symbol);
                }
                TraderStateRowChangeKind::Updated => {
                    if let Some(row) = &pos_delta.position {
                        let position = Position::from_row(&pos_delta.symbol, row);
                        self.positions.insert(pos_delta.symbol.clone(), position);
                    }
                }
            }
        }

        for order_group in &delta.orders {
            for order in &order_group.orders {
                let osn: u64 = order.order_sequence_number.parse().unwrap_or(0);
                let key = (order_group.symbol.clone(), osn);

                match order.change {
                    Some(TraderStateRowChangeKind::Closed) => {
                        self.orders.remove(&key);
                    }
                    Some(TraderStateRowChangeKind::Updated) | None => {
                        let limit_order = LimitOrder::from_event(&order_group.symbol, order);
                        self.orders.insert(key, limit_order);
                    }
                }
            }
        }

        for trigger_delta in &delta.triggers {
            match trigger_delta.change {
                TraderStateRowChangeKind::Closed => {
                    self.triggers.remove(&trigger_delta.symbol);
                }
                TraderStateRowChangeKind::Updated => {
                    if let Some(row) = &trigger_delta.triggers {
                        self.triggers
                            .insert(trigger_delta.symbol.clone(), row.clone());
                    }
                }
            }
        }

        for spline_delta in &delta.splines {
            match spline_delta.change {
                TraderStateRowChangeKind::Closed => {
                    self.splines.remove(&spline_delta.symbol);
                }
                TraderStateRowChangeKind::Updated => {
                    if let Some(row) = &spline_delta.spline {
                        let spline = Spline::from_row(&spline_delta.symbol, row);
                        self.splines.insert(spline_delta.symbol.clone(), spline);
                    }
                }
            }
        }

        true
    }
}

/// Complete trader state across all subaccounts.
#[derive(Debug, Clone)]
pub struct Trader {
    pub key: TraderKey,
    pub last_slot: u64,
    pub maker_fee_override_multiplier: f64,
    pub taker_fee_override_multiplier: f64,
    pub capabilities: Option<TraderStateCapabilities>,
    pub subaccounts: HashMap<u8, SubaccountState>,
}

impl Trader {
    pub fn new(key: TraderKey) -> Self {
        Self {
            key,
            last_slot: 0,
            maker_fee_override_multiplier: 1.0,
            taker_fee_override_multiplier: 1.0,
            capabilities: None,
            subaccounts: HashMap::new(),
        }
    }

    pub fn apply_update(&mut self, msg: &TraderStateServerMessage) {
        self.last_slot = msg.slot;

        match &msg.content {
            TraderStatePayload::Snapshot(snapshot) => {
                debug!("Applying snapshot at slot {}", msg.slot);
                self.maker_fee_override_multiplier = snapshot.maker_fee_override_multiplier;
                self.taker_fee_override_multiplier = snapshot.taker_fee_override_multiplier;
                self.capabilities = Some(snapshot.capabilities.clone());

                self.subaccounts.clear();
                for sub_snapshot in &snapshot.subaccounts {
                    let mut subaccount = SubaccountState::new(sub_snapshot.subaccount_index);
                    subaccount.apply_snapshot(sub_snapshot);
                    self.subaccounts
                        .insert(sub_snapshot.subaccount_index, subaccount);
                }
            }
            TraderStatePayload::Delta(delta) => {
                debug!("Applying delta at slot {}", msg.slot);
                for sub_delta in &delta.deltas {
                    let subaccount = self
                        .subaccounts
                        .entry(sub_delta.subaccount_index)
                        .or_insert_with(|| SubaccountState::new(sub_delta.subaccount_index));
                    subaccount.apply_delta(sub_delta);
                }
            }
        }
    }

    /// Anchor the funding of every position not yet anchored to the market's
    /// current cumulative funding in `metadata`. Call after applying a trader
    /// update and before the market's funding moves, so later funding moves
    /// unsettled funding from the value the trader state reported.
    pub(crate) fn anchor_funding(&mut self, metadata: &PhoenixMetadata) {
        for subaccount in self.subaccounts.values_mut() {
            subaccount.anchor_funding(metadata);
        }
    }

    /// Current cross-margin grant amount, excluding isolated snapshots and past
    /// grants.
    pub fn locked_deposit_total(&self) -> QuoteLots {
        self.primary_subaccount()
            .map_or(QuoteLots::ZERO, |s| s.locked_deposit.locked_quote_lot)
    }

    /// Consumption across this PDA's accounts, clamped to the current grant.
    pub fn locked_deposit_consumed(&self) -> QuoteLots {
        self.subaccounts
            .values()
            .fold(QuoteLots::ZERO, |total, s| {
                total.saturating_add(s.locked_deposit.consumed_quote_lot)
            })
            .min(self.locked_deposit_total())
    }

    pub fn locked_deposit_remaining(&self) -> QuoteLots {
        self.locked_deposit_total()
            .saturating_sub(self.locked_deposit_consumed())
    }

    pub fn total_collateral(&self) -> SignedQuoteLots {
        self.subaccounts
            .values()
            .fold(SignedQuoteLots::ZERO, |acc, s| acc + s.collateral)
    }

    pub fn all_positions(&self) -> Vec<&Position> {
        self.subaccounts
            .values()
            .flat_map(|s| s.positions.values())
            .collect()
    }

    pub fn all_orders(&self) -> Vec<&LimitOrder> {
        self.subaccounts
            .values()
            .flat_map(|s| s.orders.values())
            .collect()
    }

    pub fn subaccount(&self, index: u8) -> Option<&SubaccountState> {
        self.subaccounts.get(&index)
    }

    /// One subaccount's portfolio, with spot collateral valued through
    /// `metadata`, identified by this trader's authority and PDA index and the
    /// subaccount's index, so per-account checks such as the cross-margin
    /// requirement for collateral swaps see the right account.
    pub fn subaccount_portfolio(
        &self,
        subaccount_index: u8,
        metadata: &PhoenixMetadata,
    ) -> Option<TraderPortfolio> {
        let mut portfolio = self
            .subaccount(subaccount_index)?
            .to_trader_portfolio_with_metadata(metadata);
        portfolio.authority = self.key.authority();
        portfolio.trader_pda_index = self.key.pda_index;
        Some(portfolio)
    }

    pub fn primary_subaccount(&self) -> Option<&SubaccountState> {
        self.subaccount(0)
    }

    /// Return a `TraderKey` for the given subaccount index, inheriting this
    /// trader's authority and PDA index.
    pub fn subaccount_key(&self, subaccount_index: u8) -> TraderKey {
        TraderKey::new_with_idx(self.key.authority, self.key.pda_index, subaccount_index)
    }

    /// Find an isolated subaccount for the given asset.
    ///
    /// Prefers the lowest-index subaccount with an existing position in this
    /// asset. Falls back to the empty isolated subaccount with the greatest
    /// collateral, using the lowest index as a deterministic tie-breaker.
    pub fn isolated_subaccount_for_asset(&self, symbol: &str) -> Option<&SubaccountState> {
        if let Some(s) = self
            .subaccounts
            .values()
            .filter(|s| s.subaccount_index > 0 && s.positions.contains_key(symbol))
            .min_by_key(|s| s.subaccount_index)
        {
            return Some(s);
        }
        self.subaccounts
            .values()
            .filter(|s| s.subaccount_index > 0 && s.positions.is_empty() && s.orders.is_empty())
            .max_by(|a, b| {
                a.collateral
                    .cmp(&b.collateral)
                    .then_with(|| b.subaccount_index.cmp(&a.subaccount_index))
            })
    }

    /// Try to find an existing isolated subaccount for `symbol`, falling back
    /// to the next available slot. Returns `None` if no suitable subaccount
    /// exists and all slots are occupied.
    pub fn get_or_create_isolated_subaccount_key(&self, symbol: &str) -> Option<TraderKey> {
        if let Some(sub) = self.isolated_subaccount_for_asset(symbol) {
            return Some(self.subaccount_key(sub.subaccount_index));
        }
        self.get_next_isolated_subaccount_key()
    }

    /// Returns whether the given subaccount index is registered.
    pub fn subaccount_exists(&self, subaccount_index: u8) -> bool {
        self.subaccounts.contains_key(&subaccount_index)
    }

    pub fn get_collateral_for_subaccount(&self, subaccount_index: u8) -> SignedQuoteLots {
        self.subaccounts
            .get(&subaccount_index)
            .map(|s| s.collateral)
            .unwrap_or(SignedQuoteLots::ZERO)
    }

    /// Find the next available isolated subaccount slot and return its
    /// `TraderKey`.
    ///
    /// Scans subaccount indexes 1..=255 and returns the first one not already
    /// registered. Returns `None` if all 255 isolated slots are occupied.
    pub fn get_next_isolated_subaccount_key(&self) -> Option<TraderKey> {
        for idx in 1..=255u8 {
            if !self.subaccounts.contains_key(&idx) {
                return Some(TraderKey::new_with_idx(
                    self.key.authority(),
                    self.key.pda_index,
                    idx,
                ));
            }
        }
        None
    }
}

#[cfg(test)]
mod locked_deposit_tests {
    use std::collections::HashMap;

    use phoenix_rise_math::{BaseLots, QuoteLots, Ticks};

    use super::{LockedDepositState, SubaccountState, Trader};
    use crate::trader_key::TraderKey;
    use crate::types::prelude::{
        TraderStateLockedDeposit, TraderStateSubaccountDelta, TraderStateSubaccountSnapshot,
    };

    #[test]
    fn snapshots_preserve_lock_precision_and_reset_missing_entries() {
        let mut subaccount = SubaccountState::default();
        let mut snapshot: TraderStateSubaccountSnapshot =
            serde_json::from_value(serde_json::json!({
                "subaccountIndex": 0, "sequence": 1, "collateral": "0",
                "lockedDeposit": {
                    "lockedQuoteLots": "18446744073709551615",
                    "consumedQuoteLots": "9007199254740993"
                }
            }))
            .unwrap();
        subaccount.apply_snapshot(&snapshot);
        assert_eq!(
            subaccount.locked_deposit.locked_quote_lot,
            QuoteLots::new(u64::MAX)
        );
        assert_eq!(
            subaccount.locked_deposit.consumed_quote_lot,
            QuoteLots::new(9_007_199_254_740_993)
        );
        assert_eq!(
            subaccount.locked_deposit.remaining(),
            QuoteLots::new(u64::MAX - 9_007_199_254_740_993)
        );

        snapshot.locked_deposit = Some(TraderStateLockedDeposit {
            locked_quote_lots: 10.into(),
            consumed_quote_lots: 11.into(),
        });
        subaccount.apply_snapshot(&snapshot);
        assert_eq!(subaccount.locked_deposit.remaining(), QuoteLots::ZERO);

        snapshot.locked_deposit = None;
        subaccount.apply_snapshot(&snapshot);
        assert_eq!(subaccount.locked_deposit, LockedDepositState::default());
    }

    #[test]
    fn snapshot_and_delta_locks_reduce_profit_backed_withdrawal_capacity() {
        use phoenix_rise_math::{
            BasisPoints, Constant, LeverageTier, LeverageTiers, PerpAssetMetadata,
            QuoteLotsPerBaseLotPerTick,
        };

        let tier = LeverageTier {
            upper_bound_size: BaseLots::new(1_000),
            max_leverage: Constant::new(20),
            limit_order_risk_factor: BasisPoints::new(10_000),
        };
        let provider = HashMap::from([(
            "SOL".to_string(),
            PerpAssetMetadata::new(
                "SOL".to_string(),
                1,
                0,
                Ticks::new(200),
                QuoteLotsPerBaseLotPerTick::new(1),
                LeverageTiers::new_unchecked([tier; 4]),
                [5_000, 10_000, 10_000],
                5_000,
                10_000,
                10_000,
            ),
        )]);
        let snapshot = serde_json::from_value(serde_json::json!({
            "subaccountIndex": 0, "sequence": 1, "collateral": "100",
            "lockedDeposit": {"lockedQuoteLots": "50", "consumedQuoteLots": "0"},
            "positions": [{
                "symbol": "SOL", "positionSequenceNumber": "1",
                "basePositionLots": "1", "virtualQuotePositionLots": "-150",
                "entryPriceTicks": "150", "entryPriceUsd": "0.00015",
                "unsettledFundingQuoteLots": "0", "accumulatedFundingQuoteLots": "0",
                "takeProfitTriggers": [], "stopLossTriggers": []
            }]
        }))
        .unwrap();
        let mut subaccount = SubaccountState::default();
        subaccount.apply_snapshot(&snapshot);
        for (sequence, consumed, expected) in [(2, 0, 90), (3, 20, 110), (4, 50, 140)] {
            let delta = serde_json::from_value(serde_json::json!({
                "subaccountIndex": 0, "sequence": sequence, "collateral": "100",
                "lockedDeposit": {"lockedQuoteLots": "50", "consumedQuoteLots": consumed.to_string()}
            }))
            .unwrap();
            subaccount.apply_delta(&delta);
            let margin = subaccount
                .to_trader_portfolio()
                .compute_margin(&provider)
                .unwrap();
            assert_eq!(
                margin.calculate_withdrawable_collateral_pre_lock().unwrap(),
                140
            );
            assert_eq!(
                margin.calculate_withdrawable_collateral().unwrap(),
                expected
            );
        }
    }

    #[test]
    fn consumption_and_withdrawal_use_different_account_scopes() {
        let mut trader = Trader::new(TraderKey::new(solana_pubkey::Pubkey::new_unique()));
        let message = serde_json::json!({
            "authority": trader.key.authority_string(), "traderPdaIndex": 0, "slot": 1,
            "messageType": "delta", "deltas": [
                {"subaccountIndex": 0, "sequence": 1, "collateral": "200",
                 "lockedDeposit": {"lockedQuoteLots": "100", "consumedQuoteLots": "20"}},
                {"subaccountIndex": 1, "sequence": 1, "collateral": "30",
                 "lockedDeposit": {"lockedQuoteLots": "80", "consumedQuoteLots": "30"}}
            ]
        });
        trader.apply_update(&serde_json::from_value(message).unwrap());
        assert_eq!(trader.locked_deposit_total(), QuoteLots::new(100));
        assert_eq!(trader.locked_deposit_consumed(), QuoteLots::new(50));
        assert_eq!(trader.locked_deposit_remaining(), QuoteLots::new(50));
        let parent = trader.primary_subaccount().unwrap();
        assert_eq!(parent.locked_deposit.remaining(), QuoteLots::new(80));
        let margin = parent
            .to_trader_portfolio()
            .compute_margin(&HashMap::new())
            .unwrap();
        assert_eq!(
            margin.calculate_withdrawable_collateral_pre_lock().unwrap(),
            200
        );
        assert_eq!(margin.calculate_withdrawable_collateral().unwrap(), 120);
        let mut delta: TraderStateSubaccountDelta = serde_json::from_value(serde_json::json!({
            "subaccountIndex": 0, "sequence": 2, "collateral": "200"
        }))
        .unwrap();
        trader.subaccounts.get_mut(&0).unwrap().apply_delta(&delta);
        assert_eq!(trader.locked_deposit_remaining(), QuoteLots::new(50));
        delta.sequence = 3;
        delta.locked_deposit = Some(TraderStateLockedDeposit {
            locked_quote_lots: 0.into(),
            consumed_quote_lots: 0.into(),
        });
        trader.subaccounts.get_mut(&0).unwrap().apply_delta(&delta);
        assert_eq!(trader.locked_deposit_remaining(), QuoteLots::ZERO);
        assert_eq!(trader.locked_deposit_total(), QuoteLots::ZERO);
    }
}

#[cfg(test)]
mod escrow_request_tests {
    use super::SubaccountState;
    use crate::types::prelude::{
        TraderStateEscrowAction, TraderStateSubaccountDelta, TraderStateSubaccountSnapshot,
    };

    #[test]
    fn escrow_requests_are_replaced_by_snapshots_and_present_deltas_only() {
        let request = serde_json::json!({
            "sequenceNumber": "7",
            "senderAuthority": solana_pubkey::Pubkey::default().to_string(),
            "senderPdaIndex": 0,
            "senderSubaccountIndex": 0,
            "expirationOffset": 5,
            "initialSlot": "10",
            "expirationSlot": "15",
            "actions": [
                {"kind": "lockedDeposit", "amount": "100"},
                {"kind": "futureEscrowAction", "amount": "200"},
                {"kind": "cash", "amount": "5"}
            ]
        });
        let mut subaccount = SubaccountState::default();
        let snapshot: TraderStateSubaccountSnapshot = serde_json::from_value(serde_json::json!({
            "subaccountIndex": 0, "sequence": 1, "collateral": "0",
            "escrowRequests": [request]
        }))
        .unwrap();
        subaccount.apply_snapshot(&snapshot);
        let [stored] = subaccount.escrow_requests.as_slice() else {
            panic!("expected one escrow request");
        };
        assert_eq!(
            stored.actions,
            vec![
                TraderStateEscrowAction::LockedDeposit { amount: 100.into() },
                TraderStateEscrowAction::Unknown,
                TraderStateEscrowAction::Cash { amount: 5.into() },
            ]
        );
        assert_eq!(stored.sequence_number, 7);
        assert_eq!(stored.expiration_slot, Some(15.into()));
        assert!(!stored.is_expired(15));
        assert!(stored.is_expired(16));

        // Older servers omit the field: keep the current list.
        let delta: TraderStateSubaccountDelta = serde_json::from_value(serde_json::json!({
            "subaccountIndex": 0, "sequence": 2, "collateral": "0"
        }))
        .unwrap();
        assert!(subaccount.apply_delta(&delta));
        assert_eq!(subaccount.escrow_requests.len(), 1);

        // An empty list clears it (accepted, cancelled or expired).
        let delta: TraderStateSubaccountDelta = serde_json::from_value(serde_json::json!({
            "subaccountIndex": 0, "sequence": 3, "collateral": "0", "escrowRequests": []
        }))
        .unwrap();
        assert!(subaccount.apply_delta(&delta));
        assert!(subaccount.escrow_requests.is_empty());
    }
}
