//! Portfolio-level types and aggregation
//!
//! This module provides types for representing a trader's portfolio across
//! multiple markets, computing portfolio-level margin, and liquidation pricing.

use std::collections::{HashMap, HashSet};

#[cfg(feature = "solana")]
pub use solana_pubkey::Pubkey;
#[cfg(not(feature = "solana"))]
pub type Pubkey = [u8; 32];

use crate::direction::{Direction, Side, StopLossOrderKind};
use crate::errors::PhoenixStateError;
use crate::limit_order_state::{LimitOrderMarginState, LimitOrderSummary};
use crate::margin::{LimitOrder, Margin, MarketMargin, MarketPosition};
use crate::margin_calc::{initial_margin_for_asset_with_mark_price, position_maintenance_margin};
use crate::market_math::MarketCalculator;
use crate::perp_metadata::PerpAssetMetadata;
use crate::quantities::{
    BaseLots, BasisPoints, MathError, QuoteLots, SequenceNumberU8, SignedBaseLots, SignedQuoteLots,
    Ticks,
};
use crate::risk::{MarginError, MarginState, RiskAction, RiskState, RiskTier};
use crate::spot_collateral::{
    SpotCollateralParams, SpotCollateralPricing, SpotCollateralValuationError, SpotPrice,
    margin_retained_bps, max_withdrawable_spot_collateral, notional_spot_collateral,
    spot_collateral_price,
};
use crate::trader_position::TraderPosition;

/// Trait for providing perp asset metadata needed for margin calculations.
/// This allows different implementations (PhoenixState, PerpAssetMap, off-chain
/// caches) to provide the necessary market data for computing position margin.
pub trait PerpMetadataProvider {
    /// Get the perp asset metadata for a given symbol
    fn get_perp_metadata(&self, symbol: &str) -> Option<&PerpAssetMetadata>;

    fn get_all_markets(&self) -> Vec<String>;
}

impl PerpMetadataProvider for HashMap<String, PerpAssetMetadata> {
    fn get_perp_metadata(&self, symbol: &str) -> Option<&PerpAssetMetadata> {
        self.get(symbol)
    }

    fn get_all_markets(&self) -> Vec<String> {
        self.keys().cloned().collect()
    }
}

#[derive(Debug, Clone, Eq, PartialEq)]
pub struct StopLossInfo {
    pub(crate) funder_key: Pubkey,
    pub(crate) trader_key: Pubkey,
    pub(crate) asset_id: u64,
    pub(crate) trigger_price: Ticks,
    pub(crate) execution_price: Ticks,
    pub(crate) slot: u64,
    pub(crate) order_kind: StopLossOrderKind,
    pub(crate) position_sequence_number: u8,
    pub(crate) execution_direction: Direction,
    pub(crate) trade_side: Side,
}

/// A trader's complete portfolio across all markets.
/// Contains positions, limit orders, and collateral but no computed margin.
#[derive(Default, Debug, Clone)]
pub struct TraderPortfolio {
    pub authority: Pubkey,
    pub trader_pda_index: u8,
    pub trader_subaccount_index: u8,

    pub quote_lot_collateral: SignedQuoteLots,
    /// Reserve excluded from USDC withdrawals and swaps.
    pub locked_deposit_remaining: QuoteLots,
    /// Spot collateral balances with their valuation context; valued by
    /// [`TraderPortfolio::compute_margin`].
    pub spot_collaterals: Vec<SpotCollateralInput>,

    pub positions: HashMap<String, TraderPosition>,
    /// Individual limit orders per market
    pub limit_orders: HashMap<String, Vec<LimitOrder>>,
    pub stop_losses: Vec<StopLossInfo>,
}

/// One spot collateral asset with the context needed to value it the way the
/// on-chain RiskView does: the balance is priced against the pricing perp
/// market or the asset's own oracle price, and discounted along the linear
/// margin-discount curve. The curve parameters come from
/// `/v1/collateral/assets`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SpotCollateralInput {
    /// Raw `AssetIndex` key of the asset in the trader position map.
    pub asset_index: u32,
    /// Spot asset symbol ("SOL"), not necessarily a perp market symbol.
    pub symbol: String,
    /// Perp market the asset is linked to; `None` for an oracle-priced asset.
    pub perp_symbol: Option<String>,
    /// Price per base lot: the linked perp's index price at that market's
    /// scale, or the asset's own oracle price. `None` values the asset at
    /// zero, never at the perp mark price.
    pub price: Option<SpotPrice>,
    /// Balance in the asset's native units (lamports for SOL).
    pub balance: u64,
    /// Native-unit decimals of the asset (9 for SOL).
    pub decimals: u8,
    /// Global balance cap in native units — the discount curve's right
    /// endpoint.
    pub max_global_balance: u64,
    /// Margin discount at zero balance, basis points.
    pub min_margin_discount_bps: u16,
    /// Margin discount at the global cap, basis points.
    pub max_margin_discount_bps: u16,
}

/// One spot collateral asset valued for margin.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SpotCollateralMargin {
    pub asset_index: u32,
    pub symbol: String,
    /// Perp market whose price values this collateral; `None` for an asset
    /// priced by its own oracle, whose value does not move with any market.
    pub pricing_market_symbol: Option<String>,
    /// Balance in the asset's native units.
    pub balance: u64,
    /// Native units represented by one base lot of the pricing market.
    pub native_units_per_base_lot: u64,
    /// Share of notional retained after the margin haircut.
    pub retained_bps: BasisPoints,
    /// Balance valued at the pricing market's price (undiscounted).
    pub notional: QuoteLots,
    /// Notional with the margin discount applied — the term this asset
    /// contributes to effective collateral.
    pub discounted: QuoteLots,
}

/// Exact inputs for the static, Hawkeye-compatible liquidation-price search.
///
/// Callers that already computed margin can supply the canonical aggregate
/// limit-order state directly, including orders that are not present in a
/// visible order list.
#[derive(Debug, Clone, Copy)]
pub struct StaticLiquidationPriceParams<'a> {
    pub position: TraderPosition,
    pub limit_order_state: LimitOrderMarginState,
    pub collateral_balance: SignedQuoteLots,
    pub portfolio_unsettled_funding: SignedQuoteLots,
    pub portfolio_discounted_unrealized_pnl: SignedQuoteLots,
    pub target_discounted_unrealized_pnl: SignedQuoteLots,
    pub portfolio_maintenance_margin: QuoteLots,
    pub target_maintenance_margin: QuoteLots,
    pub spot_collaterals: &'a [SpotCollateralMargin],
}

/// Builder for constructing a [`TraderPortfolio`] incrementally.
#[derive(Default, Debug, Clone)]
pub struct TraderPortfolioBuilder {
    authority: Pubkey,
    trader_pda_index: u8,
    trader_subaccount_index: u8,
    quote_lot_collateral: SignedQuoteLots,
    locked_deposit_remaining: QuoteLots,
    spot_collaterals: Vec<SpotCollateralInput>,
    positions: HashMap<String, TraderPosition>,
    limit_orders: HashMap<String, Vec<LimitOrder>>,
    stop_losses: Vec<StopLossInfo>,
}

#[derive(Debug, Clone, Copy, Default, Eq, PartialEq)]
pub enum MarginSimulationMode {
    /// Keep all markets in the portfolio when projecting margin.
    #[default]
    Cross,
    /// Project only the target market against an isolated collateral balance.
    Isolated,
}

/// Inputs for [`TraderPortfolio::simulate_position_fill`].
#[derive(Debug, Clone, Copy)]
pub struct SimulatePositionFillParams<'a> {
    /// Market symbol to simulate.
    pub symbol: &'a str,
    /// Fill side. Bids increase base lots; asks decrease base lots.
    pub side: Side,
    /// Fill size in base lots.
    pub base_lots: BaseLots,
    /// Fill price in ticks.
    pub price_ticks: Ticks,
    /// Trading fee deducted from collateral after the fill. When omitted,
    /// `simulate_position_fill` assumes the caller is modeling a zero-fee path.
    pub fee_quote_lots: Option<QuoteLots>,
    /// Whether to project cross-margin or isolated-margin state.
    pub margin_mode: MarginSimulationMode,
    /// Isolated collateral balance to use when `margin_mode` is isolated.
    /// When omitted, the portfolio's current collateral balance is used.
    pub isolated_collateral: Option<SignedQuoteLots>,
}

/// Action to apply to a cloned portfolio in
/// [`TraderPortfolio::simulate_margin`].
#[derive(Debug, Clone)]
pub enum MarginSimulationAction {
    /// Apply a fully filled position change. `price_ticks` is treated as the
    /// exact fill price; slippage is intentionally ignored. `fee_quote_lots`
    /// is deducted from projected collateral after realized PnL.
    FillPosition {
        symbol: String,
        side: Side,
        base_lots: BaseLots,
        price_ticks: Ticks,
        fee_quote_lots: QuoteLots,
    },
    /// Close part or all of the current position with a simulated fill. The
    /// close size is `|position| * fraction_bps / 10_000` (floor) and the side
    /// opposes the current position. When `price_ticks` is omitted, the
    /// current scenario mark price is used.
    ClosePosition {
        symbol: String,
        fraction_bps: BasisPoints,
        price_ticks: Option<Ticks>,
        fee_quote_lots: QuoteLots,
    },
    /// Add or replace a resting limit order. The simulator does not match this
    /// order against the book.
    PlaceLimitOrder { symbol: String, order: LimitOrder },
    /// Remove one resting limit order by sequence number.
    CancelOrder {
        symbol: String,
        order_sequence_number: u64,
    },
    /// Remove all resting limit orders, optionally scoped to one market.
    CancelAllOrders { symbol: Option<String> },
    /// Add a signed collateral delta. Positive values model deposits or
    /// transfers in; negative values model withdrawals or transfers out.
    AdjustCollateral { quote_lots_delta: SignedQuoteLots },
    /// Replace the simulated collateral balance.
    SetCollateral {
        quote_lot_collateral: SignedQuoteLots,
    },
    /// Settle current unsettled funding into collateral, optionally scoped to
    /// one market in cross-margin mode.
    SettleFunding { symbol: Option<String> },
    /// Add caller-estimated funding to simulated unsettled funding. Positive
    /// values increase effective collateral.
    ApplyFundingPayment {
        symbol: String,
        quote_lots: SignedQuoteLots,
    },
    /// Override the mark price for subsequent actions and final margin.
    SetMarkPrice { symbol: String, mark_price: Ticks },
    /// Move the mark price by a signed basis-point delta relative to the
    /// current scenario mark price: `new = current * (10_000 + delta) /
    /// 10_000` (floor). The result must stay a positive valid tick price.
    MoveMarkPrice {
        symbol: String,
        percent_delta_bps: i64,
    },
}

/// Per-action details returned by [`TraderPortfolio::simulate_margin`].
#[derive(Debug, Clone)]
pub enum MarginSimulationActionReport {
    FillPosition {
        symbol: String,
        price_ticks: Ticks,
        price_usd: f64,
        realized_pnl: SignedQuoteLots,
        fee: QuoteLots,
        settled_funding: SignedQuoteLots,
        projected_position: Option<TraderPosition>,
    },
    ClosePosition {
        symbol: String,
        closed_base_lots: BaseLots,
        price_ticks: Ticks,
        price_usd: f64,
        realized_pnl: SignedQuoteLots,
        fee: QuoteLots,
        settled_funding: SignedQuoteLots,
        projected_position: Option<TraderPosition>,
    },
    PlaceLimitOrder {
        symbol: String,
        order_sequence_number: u64,
        settled_funding: SignedQuoteLots,
    },
    CancelOrder {
        symbol: String,
        order_sequence_number: u64,
        removed: bool,
        settled_funding: SignedQuoteLots,
    },
    CancelAllOrders {
        symbol: Option<String>,
        removed: usize,
        settled_funding: SignedQuoteLots,
    },
    AdjustCollateral {
        quote_lots_delta: SignedQuoteLots,
    },
    SetCollateral {
        previous_quote_lot_collateral: SignedQuoteLots,
        new_quote_lot_collateral: SignedQuoteLots,
    },
    SettleFunding {
        symbol: Option<String>,
        settled_funding: SignedQuoteLots,
    },
    ApplyFundingPayment {
        symbol: String,
        funding_payment: SignedQuoteLots,
    },
    SetMarkPrice {
        symbol: String,
        previous_mark_price: Ticks,
        new_mark_price: Ticks,
    },
    MoveMarkPrice {
        symbol: String,
        percent_delta_bps: i64,
        previous_mark_price: Ticks,
        new_mark_price: Ticks,
    },
}

/// Inputs for [`TraderPortfolio::simulate_margin`].
#[derive(Debug, Clone, Default)]
pub struct SimulateMarginParams {
    pub margin_mode: MarginSimulationMode,
    pub isolated_symbol: Option<String>,
    pub isolated_collateral: Option<SignedQuoteLots>,
    /// Mark prices to use instead of the provider marks for the whole
    /// simulation, including the `before` margin. Use this to compute against
    /// caller-supplied prices (e.g. API price overrides). To model a mark move
    /// as part of the scenario itself, use the `SetMarkPrice` or
    /// `MoveMarkPrice` actions instead.
    pub mark_price_overrides: HashMap<String, Ticks>,
    pub actions: Vec<MarginSimulationAction>,
}

/// A labeled action list applied on top of the shared base state in
/// [`TraderPortfolio::simulate_margin_scenarios`].
#[derive(Debug, Clone)]
pub struct MarginScenario {
    pub label: String,
    pub actions: Vec<MarginSimulationAction>,
}

/// Inputs for [`TraderPortfolio::simulate_margin_scenarios`].
#[derive(Debug, Clone, Default)]
pub struct SimulateMarginScenariosParams {
    pub margin_mode: MarginSimulationMode,
    pub isolated_symbol: Option<String>,
    pub isolated_collateral: Option<SignedQuoteLots>,
    /// Mark prices to use instead of the provider marks for the whole batch,
    /// including the `before` and base margins.
    pub mark_price_overrides: HashMap<String, Ticks>,
    /// Actions applied once to form the shared baseline every scenario starts
    /// from.
    pub base_actions: Vec<MarginSimulationAction>,
    pub scenarios: Vec<MarginScenario>,
}

/// One scenario outcome from [`TraderPortfolio::simulate_margin_scenarios`].
/// `simulation.before` is the shared post-base-action margin.
#[derive(Debug, Clone)]
pub struct MarginScenarioResult {
    pub label: String,
    pub simulation: SimulatedMargin,
}

/// Result of a batched margin simulation over independent scenarios.
#[derive(Debug, Clone)]
pub struct SimulatedMarginScenarios {
    pub margin_mode: MarginSimulationMode,
    /// Margin before base actions and scenarios (after mark-price overrides).
    pub before: TraderPortfolioMargin,
    /// Margin after base actions; every scenario branches from this state.
    pub base: TraderPortfolioMargin,
    pub base_action_reports: Vec<MarginSimulationActionReport>,
    pub scenarios: Vec<MarginScenarioResult>,
}

/// Quote-lot deltas between the pre-action and post-action margin results.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct MarginSimulationDelta {
    pub collateral: SignedQuoteLots,
    pub effective_collateral: SignedQuoteLots,
    pub initial_margin: SignedQuoteLots,
    pub maintenance_margin: SignedQuoteLots,
    pub unrealized_pnl: SignedQuoteLots,
    pub unsettled_funding: SignedQuoteLots,
}

/// Result of an action-based margin simulation.
#[derive(Debug, Clone)]
pub struct SimulatedMargin {
    pub margin_mode: MarginSimulationMode,
    pub before: TraderPortfolioMargin,
    pub after: TraderPortfolioMargin,
    pub delta: MarginSimulationDelta,
    pub projected_portfolio: TraderPortfolio,
    pub liquidation_prices_usd: HashMap<String, Option<f64>>,
    pub action_reports: Vec<MarginSimulationActionReport>,
    /// Funding adjustments that were applied to simulated unsettled funding but
    /// not settled into collateral. [`TraderPortfolio`] mirrors account data
    /// and does not have an explicit free-form unsettled-funding field, so
    /// callers that persist projected state should carry these adjustments
    /// alongside `projected_portfolio`.
    pub unsettled_funding_adjustments: HashMap<String, SignedQuoteLots>,
}

/// Result of a simulated position fill.
#[derive(Debug, Clone)]
pub struct SimulatedPositionFill {
    pub margin_mode: MarginSimulationMode,
    pub symbol: String,
    pub price_ticks: Ticks,
    pub price_usd: f64,
    pub realized_pnl: SignedQuoteLots,
    pub fee: QuoteLots,
    pub projected_position: Option<TraderPosition>,
    pub projected_portfolio: TraderPortfolio,
    pub margin: TraderPortfolioMargin,
    pub liquidation_price_usd: Option<f64>,
}

/// Inputs for the static/current-state closed-form liquidation price equation.
///
/// This equation answers the Hawkeye-style question: "at what target-market
/// mark would this current account state become liquidatable if only the mark
/// changed?" It does not simulate resting orders filling before that boundary.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct CalculateLiquidationPriceUsdInput {
    pub position_size: f64,
    pub entry_price_usd: f64,
    pub leverage: f64,
    pub maintenance_margin_bps: f64,
    pub upnl_risk_factor_bps: f64,
    pub collateral_usd: f64,
    pub other_asset_unrealized_pnl_usd: f64,
    pub other_asset_maintenance_margin_usd: f64,
    pub allow_non_positive: bool,
}

/// Solve the static/current-state SDK liquidation price preview equation in
/// USD.
///
/// This is the Hawkeye-compatible boundary for the current account state. Use
/// it for API snapshots, parity checks, liquidation eligibility previews, and
/// any integration that needs to match the program/Hawkeye view.
///
/// This function does not mutate the account state while the price moves. In
/// particular, target-market resting orders remain limit-order exposure only;
/// they are not filled, removed, or used to change entry price/collateral. For
/// "what if my orders fill before liquidation?" displays, use
/// [`projected_liquidation_price`] or
/// [`TraderPortfolioMargin::projected_liquidation_prices`] alongside the
/// static value.
///
/// Assumptions: target-market limit-order maintenance is linear in the target
/// mark price over the solved regime, soft-stale oracle margin inflation is not
/// modeled, and positive target-market uPnL is discounted with
/// `upnl_risk_factor_bps`.
pub fn calculate_liquidation_price_usd(input: CalculateLiquidationPriceUsdInput) -> Option<f64> {
    calculate_liquidation_price_usd_with_target_limit_order_maintenance(input, 0.0)
}

/// Solve the static/current-state SDK liquidation price preview equation with
/// an additional target-market limit-order maintenance coefficient in USD per
/// $1 move in the target mark price.
pub fn calculate_liquidation_price_usd_with_target_limit_order_maintenance(
    input: CalculateLiquidationPriceUsdInput,
    target_limit_order_maintenance_coefficient: f64,
) -> Option<f64> {
    const EPSILON: f64 = 1e-12;
    const BPS_DENOMINATOR: f64 = 10_000.0;

    if input.position_size.abs() < EPSILON
        || input.leverage <= 0.0
        || input.maintenance_margin_bps <= 0.0
    {
        return None;
    }

    let price =
        solve_liquidation_price_usd(&input, target_limit_order_maintenance_coefficient, 1.0)?;
    let target_unrealized_pnl = input.position_size * (price - input.entry_price_usd);
    let price = if target_unrealized_pnl > EPSILON && input.upnl_risk_factor_bps < BPS_DENOMINATOR {
        solve_liquidation_price_usd(
            &input,
            target_limit_order_maintenance_coefficient,
            input.upnl_risk_factor_bps / BPS_DENOMINATOR,
        )?
    } else {
        price
    };

    if !price.is_finite() || (!input.allow_non_positive && price <= 0.0) {
        return None;
    }

    Some(price)
}

fn solve_liquidation_price_usd(
    input: &CalculateLiquidationPriceUsdInput,
    target_limit_order_maintenance_coefficient: f64,
    target_upnl_multiplier: f64,
) -> Option<f64> {
    const EPSILON: f64 = 1e-12;
    const BPS_DENOMINATOR: f64 = 10_000.0;

    if !target_limit_order_maintenance_coefficient.is_finite()
        || target_limit_order_maintenance_coefficient < 0.0
    {
        return None;
    }

    let maintenance_ratio = input.maintenance_margin_bps / BPS_DENOMINATOR / input.leverage;
    let maintenance_coefficient =
        input.position_size.abs() * maintenance_ratio + target_limit_order_maintenance_coefficient;
    let numerator = input.collateral_usd + input.other_asset_unrealized_pnl_usd
        - input.other_asset_maintenance_margin_usd
        - target_upnl_multiplier * input.entry_price_usd * input.position_size;
    let denominator = maintenance_coefficient - target_upnl_multiplier * input.position_size;

    if denominator.abs() < EPSILON {
        return None;
    }

    let price = numerator / denominator;
    price.is_finite().then_some(price)
}

impl TraderPortfolioBuilder {
    pub fn authority(mut self, authority: Pubkey) -> Self {
        self.authority = authority;
        self
    }

    pub fn trader_pda_index(mut self, index: u8) -> Self {
        self.trader_pda_index = index;
        self
    }

    pub fn trader_subaccount_index(mut self, index: u8) -> Self {
        self.trader_subaccount_index = index;
        self
    }

    pub fn quote_lot_collateral(mut self, collateral: SignedQuoteLots) -> Self {
        self.quote_lot_collateral = collateral;
        self
    }

    pub fn spot_collateral(mut self, spot: SpotCollateralInput) -> Self {
        self.spot_collaterals.push(spot);
        self
    }

    pub fn position(mut self, symbol: impl Into<String>, position: TraderPosition) -> Self {
        self.positions.insert(symbol.into(), position);
        self
    }

    pub fn limit_orders(mut self, symbol: impl Into<String>, orders: Vec<LimitOrder>) -> Self {
        self.limit_orders.insert(symbol.into(), orders);
        self
    }

    pub fn locked_deposit_remaining(mut self, remaining: QuoteLots) -> Self {
        self.locked_deposit_remaining = remaining;
        self
    }

    pub fn stop_loss(mut self, stop_loss: StopLossInfo) -> Self {
        self.stop_losses.push(stop_loss);
        self
    }

    pub fn build(self) -> TraderPortfolio {
        TraderPortfolio {
            authority: self.authority,
            trader_pda_index: self.trader_pda_index,
            trader_subaccount_index: self.trader_subaccount_index,
            quote_lot_collateral: self.quote_lot_collateral,
            locked_deposit_remaining: self.locked_deposit_remaining,
            spot_collaterals: self.spot_collaterals,
            positions: self.positions,
            limit_orders: self.limit_orders,
            stop_losses: self.stop_losses,
        }
    }
}

impl TraderPortfolio {
    pub fn builder() -> TraderPortfolioBuilder {
        TraderPortfolioBuilder::default()
    }

    fn get_positions(&self) -> HashMap<String, MarketPosition> {
        let mut trader_positions = HashMap::new();

        let mut limit_orders = self.limit_orders.clone();
        for (symbol, position) in self.positions.iter() {
            trader_positions.insert(
                symbol.clone(),
                MarketPosition {
                    position: Some(*position),
                    limit_orders: limit_orders.remove(symbol).unwrap_or_default(),
                },
            );
        }
        for (symbol, orders) in limit_orders {
            trader_positions.insert(
                symbol.clone(),
                MarketPosition {
                    position: None,
                    limit_orders: orders,
                },
            );
        }

        trader_positions
    }

    /// Compute margin and PnL margin across all markets in this portfolio.
    /// Uses the provided metadata provider to fetch market data.
    pub fn compute_margin(
        &self,
        provider: &impl PerpMetadataProvider,
    ) -> Result<TraderPortfolioMargin, PhoenixStateError> {
        let positions: HashMap<String, MarketMargin> = self
            .get_positions()
            .into_iter()
            .map(|(symbol, position)| {
                let perp_asset_metadata = provider.get_perp_metadata(&symbol).ok_or_else(|| {
                    PhoenixStateError::MarketNotFound {
                        symbol: symbol.clone(),
                        markets: vec![],
                    }
                })?;

                let margin = position.compute_margin(&symbol, provider)?;
                let limit_orders_with_margin =
                    position.compute_limit_orders_margin(perp_asset_metadata)?;

                Ok((
                    symbol.clone(),
                    MarketMargin {
                        position: position.position,
                        limit_orders: limit_orders_with_margin,
                        margin,
                    },
                ))
            })
            .collect::<Result<HashMap<String, MarketMargin>, PhoenixStateError>>()?;

        let margin: Margin = positions.values().map(|p| p.margin).sum();

        let spot_collaterals = self
            .spot_collaterals
            .iter()
            .map(value_spot_collateral)
            .collect::<Result<Vec<_>, _>>()?;

        Ok(TraderPortfolioMargin {
            authority: self.authority,
            trader_pda_index: self.trader_pda_index,
            trader_subaccount_index: self.trader_subaccount_index,
            quote_lot_collateral: self.quote_lot_collateral,
            locked_deposit_remaining: self.locked_deposit_remaining,
            spot_collaterals,
            margin,
            positions,
            stop_losses: self.stop_losses.clone(),
        })
    }

    /// Simulate a fully filled position change and recompute margin plus the
    /// target market's liquidation price. `price_ticks` is treated as the exact
    /// fill price; slippage is intentionally ignored.
    pub fn simulate_position_fill(
        &self,
        params: SimulatePositionFillParams<'_>,
        provider: &impl PerpMetadataProvider,
    ) -> Result<SimulatedPositionFill, PhoenixStateError> {
        let symbol = params.symbol.to_string();
        let simulation = self.simulate_margin(
            SimulateMarginParams {
                margin_mode: params.margin_mode,
                isolated_symbol: Some(symbol.clone()),
                isolated_collateral: params.isolated_collateral,
                mark_price_overrides: HashMap::new(),
                actions: vec![MarginSimulationAction::FillPosition {
                    symbol: symbol.clone(),
                    side: params.side,
                    base_lots: params.base_lots,
                    price_ticks: params.price_ticks,
                    fee_quote_lots: params.fee_quote_lots.unwrap_or(QuoteLots::ZERO),
                }],
            },
            provider,
        )?;

        let fill_report = simulation
            .action_reports
            .iter()
            .find_map(|report| match report {
                MarginSimulationActionReport::FillPosition {
                    symbol: report_symbol,
                    price_ticks,
                    price_usd,
                    realized_pnl,
                    fee,
                    projected_position,
                    ..
                } if report_symbol == &symbol => Some((
                    *price_ticks,
                    *price_usd,
                    *realized_pnl,
                    *fee,
                    *projected_position,
                )),
                _ => None,
            })
            .ok_or_else(|| PhoenixStateError::InvalidMarginSimulationInput {
                reason: format!("missing fill simulation report for {symbol}"),
            })?;

        Ok(SimulatedPositionFill {
            margin_mode: simulation.margin_mode,
            symbol: symbol.clone(),
            price_ticks: fill_report.0,
            price_usd: fill_report.1,
            realized_pnl: fill_report.2,
            fee: fill_report.3,
            projected_position: fill_report.4,
            projected_portfolio: simulation.projected_portfolio,
            margin: simulation.after,
            liquidation_price_usd: simulation
                .liquidation_prices_usd
                .get(&symbol)
                .copied()
                .flatten(),
        })
    }

    /// Simulate a sequence of margin-affecting actions against a cloned
    /// portfolio. Position fills use the provided price exactly; slippage is
    /// intentionally ignored.
    pub fn simulate_margin(
        &self,
        params: SimulateMarginParams,
        provider: &impl PerpMetadataProvider,
    ) -> Result<SimulatedMargin, PhoenixStateError> {
        let scope = resolve_simulation_scope(&params)?;
        validate_actions_in_scope(&params.actions, &scope)?;
        let mut state = SimulationState::new(self, &scope, &params.actions, provider)?;
        state.apply_mark_price_overrides(&params.mark_price_overrides)?;
        let before = state.compute_margin()?;
        let mut action_reports = Vec::with_capacity(params.actions.len());

        for action in &params.actions {
            action_reports.push(state.apply_action(action, &scope)?);
        }

        let after = state.compute_margin()?;
        let liquidation_prices_usd = liquidation_prices_for_margin(&after, &state.markets)?;
        let delta = compute_margin_simulation_delta(&before, &after)?;

        Ok(SimulatedMargin {
            margin_mode: scope.margin_mode,
            before,
            after,
            delta,
            projected_portfolio: state.portfolio,
            liquidation_prices_usd,
            action_reports,
            unsettled_funding_adjustments: state.unsettled_funding_adjustments,
        })
    }

    /// Simulate independent labeled scenarios that all branch from one shared
    /// baseline (`base_actions` applied to this portfolio). Each scenario's
    /// `simulation.before` is the shared post-base margin, so scenario deltas
    /// isolate the scenario's own effect.
    pub fn simulate_margin_scenarios(
        &self,
        params: SimulateMarginScenariosParams,
        provider: &impl PerpMetadataProvider,
    ) -> Result<SimulatedMarginScenarios, PhoenixStateError> {
        let mut combined_actions = params.base_actions.clone();
        for scenario in &params.scenarios {
            combined_actions.extend(scenario.actions.iter().cloned());
        }
        let scope_params = SimulateMarginParams {
            margin_mode: params.margin_mode,
            isolated_symbol: params.isolated_symbol.clone(),
            isolated_collateral: params.isolated_collateral,
            mark_price_overrides: params.mark_price_overrides.clone(),
            actions: combined_actions.clone(),
        };
        let scope = resolve_simulation_scope(&scope_params)?;
        validate_actions_in_scope(&combined_actions, &scope)?;
        let mut state = SimulationState::new(self, &scope, &combined_actions, provider)?;
        state.apply_mark_price_overrides(&params.mark_price_overrides)?;
        let before = state.compute_margin()?;

        let mut base_action_reports = Vec::with_capacity(params.base_actions.len());
        for action in &params.base_actions {
            base_action_reports.push(state.apply_action(action, &scope)?);
        }
        let base = state.compute_margin()?;

        let mut scenarios = Vec::with_capacity(params.scenarios.len());
        for scenario in params.scenarios {
            let mut scenario_state = state.clone();
            let mut action_reports = Vec::with_capacity(scenario.actions.len());
            for action in &scenario.actions {
                action_reports.push(scenario_state.apply_action(action, &scope)?);
            }
            let after = scenario_state.compute_margin()?;
            let liquidation_prices_usd =
                liquidation_prices_for_margin(&after, &scenario_state.markets)?;
            let delta = compute_margin_simulation_delta(&base, &after)?;
            scenarios.push(MarginScenarioResult {
                label: scenario.label,
                simulation: SimulatedMargin {
                    margin_mode: scope.margin_mode,
                    before: base.clone(),
                    after,
                    delta,
                    projected_portfolio: scenario_state.portfolio,
                    liquidation_prices_usd,
                    action_reports,
                    unsettled_funding_adjustments: scenario_state.unsettled_funding_adjustments,
                },
            });
        }

        Ok(SimulatedMarginScenarios {
            margin_mode: scope.margin_mode,
            before,
            base,
            base_action_reports,
            scenarios,
        })
    }

    fn isolated_projection_shell(
        &self,
        symbol: &str,
        collateral: SignedQuoteLots,
        asset_id: u64,
    ) -> TraderPortfolio {
        let mut limit_orders = HashMap::new();
        if let Some(orders) = self.limit_orders.get(symbol) {
            limit_orders.insert(symbol.to_string(), orders.clone());
        }
        let mut positions = HashMap::new();
        if let Some(position) = self.positions.get(symbol) {
            positions.insert(symbol.to_string(), *position);
        }

        TraderPortfolio {
            authority: self.authority,
            trader_pda_index: self.trader_pda_index,
            trader_subaccount_index: self.trader_subaccount_index,
            quote_lot_collateral: collateral,
            locked_deposit_remaining: self.locked_deposit_remaining,
            // Spot collateral only backs cross margin.
            spot_collaterals: Vec::new(),
            positions,
            limit_orders,
            stop_losses: self
                .stop_losses
                .iter()
                .filter(|stop_loss| stop_loss.asset_id == asset_id)
                .cloned()
                .collect(),
        }
    }
}

#[derive(Debug, Clone)]
struct ResolvedSimulationScope {
    margin_mode: MarginSimulationMode,
    isolated_symbol: Option<String>,
    isolated_collateral: Option<SignedQuoteLots>,
}

#[derive(Clone)]
struct SimulationState {
    portfolio: TraderPortfolio,
    markets: HashMap<String, PerpAssetMetadata>,
    unsettled_funding_adjustments: HashMap<String, SignedQuoteLots>,
}

impl SimulationState {
    fn new(
        source_portfolio: &TraderPortfolio,
        scope: &ResolvedSimulationScope,
        actions: &[MarginSimulationAction],
        provider: &impl PerpMetadataProvider,
    ) -> Result<Self, PhoenixStateError> {
        let required_symbols = required_market_symbols(source_portfolio, actions, scope);
        let markets = clone_provider_markets(provider, &required_symbols)?;
        let portfolio = match scope.margin_mode {
            MarginSimulationMode::Cross => source_portfolio.clone(),
            MarginSimulationMode::Isolated => {
                let symbol = scope.isolated_symbol.as_deref().ok_or_else(|| {
                    invalid_margin_simulation_input(
                        "isolated_symbol is required for isolated margin simulation",
                    )
                })?;
                let metadata = metadata_for_symbol(&markets, symbol)?;
                source_portfolio.isolated_projection_shell(
                    symbol,
                    scope
                        .isolated_collateral
                        .unwrap_or(source_portfolio.quote_lot_collateral),
                    metadata.asset_id(),
                )
            }
        };

        Ok(Self {
            portfolio,
            markets,
            unsettled_funding_adjustments: HashMap::new(),
        })
    }

    fn compute_margin(&self) -> Result<TraderPortfolioMargin, PhoenixStateError> {
        let mut margin = self.portfolio.compute_margin(&self.markets)?;
        apply_unsettled_funding_adjustments(&mut margin, &self.unsettled_funding_adjustments)?;
        Ok(margin)
    }

    fn apply_action(
        &mut self,
        action: &MarginSimulationAction,
        scope: &ResolvedSimulationScope,
    ) -> Result<MarginSimulationActionReport, PhoenixStateError> {
        match action {
            MarginSimulationAction::FillPosition {
                symbol,
                side,
                base_lots,
                price_ticks,
                fee_quote_lots,
            } => self.apply_fill_position(
                scope,
                symbol,
                *side,
                *base_lots,
                *price_ticks,
                *fee_quote_lots,
            ),
            MarginSimulationAction::ClosePosition {
                symbol,
                fraction_bps,
                price_ticks,
                fee_quote_lots,
            } => self.apply_close_position(
                scope,
                symbol,
                *fraction_bps,
                *price_ticks,
                *fee_quote_lots,
            ),
            MarginSimulationAction::PlaceLimitOrder { symbol, order } => {
                self.apply_place_limit_order(scope, symbol, *order)
            }
            MarginSimulationAction::CancelOrder {
                symbol,
                order_sequence_number,
            } => self.apply_cancel_order(scope, symbol, *order_sequence_number),
            MarginSimulationAction::CancelAllOrders { symbol } => {
                self.apply_cancel_all_orders(scope, symbol.as_deref())
            }
            MarginSimulationAction::AdjustCollateral { quote_lots_delta } => {
                self.apply_adjust_collateral(*quote_lots_delta)
            }
            MarginSimulationAction::SetCollateral {
                quote_lot_collateral,
            } => Ok(self.apply_set_collateral(*quote_lot_collateral)),
            MarginSimulationAction::SettleFunding { symbol } => {
                self.apply_settle_funding(scope, symbol.as_deref())
            }
            MarginSimulationAction::ApplyFundingPayment { symbol, quote_lots } => {
                self.apply_funding_payment(symbol, *quote_lots)
            }
            MarginSimulationAction::SetMarkPrice { symbol, mark_price } => {
                self.apply_set_mark_price(symbol, *mark_price)
            }
            MarginSimulationAction::MoveMarkPrice {
                symbol,
                percent_delta_bps,
            } => self.apply_move_mark_price(symbol, *percent_delta_bps),
        }
    }

    fn apply_fill_position(
        &mut self,
        scope: &ResolvedSimulationScope,
        symbol: &str,
        side: Side,
        base_lots: BaseLots,
        price_ticks: Ticks,
        fee_quote_lots: QuoteLots,
    ) -> Result<MarginSimulationActionReport, PhoenixStateError> {
        if base_lots == BaseLots::ZERO || price_ticks == Ticks::ZERO {
            return Err(MathError::Underflow.into());
        }

        let metadata = metadata_for_symbol(&self.markets, symbol)?.clone();
        let settled_funding = self.settle_funding_for_action_scope(scope, None)?;
        let signed_base_lots = base_lots.as_signed();
        let delta_base_lots = match side {
            Side::Bid => signed_base_lots,
            Side::Ask => -signed_base_lots,
        };
        let current_position = self
            .portfolio
            .positions
            .get(symbol)
            .copied()
            .unwrap_or_else(|| empty_position_for_metadata(&metadata));
        let fill_quote_lots_per_base_lot = price_ticks * metadata.tick_size();
        let (projected_position, realized_pnl) = project_position_after_fill(
            current_position,
            delta_base_lots,
            fill_quote_lots_per_base_lot.as_inner(),
        )?;

        let stop_losses_invalidated = current_position.base_lot_position != SignedBaseLots::ZERO
            && projected_position.is_none_or(|position| {
                position.base_lot_position.as_inner().signum()
                    != current_position.base_lot_position.as_inner().signum()
            });
        // Mirrors TradersView::inc_position_sequence_numbers: a fill that
        // flips through zero starts a new position, so detached stop-losses
        // must not match the projected sequence number.
        let projected_position = projected_position.map(|mut position| {
            if stop_losses_invalidated {
                position.position_sequence_number = SequenceNumberU8::from(
                    position.position_sequence_number.as_u8().wrapping_add(1),
                );
            }
            position
        });

        if let Some(position) = projected_position {
            self.portfolio
                .positions
                .insert(symbol.to_string(), position);
        } else {
            self.portfolio.positions.remove(symbol);
            prune_empty_market(&mut self.portfolio, symbol);
        }
        if stop_losses_invalidated {
            self.portfolio
                .stop_losses
                .retain(|stop_loss| stop_loss.asset_id != metadata.asset_id());
        }

        let fee = fee_quote_lots.checked_as_signed()?;
        let collateral_delta = realized_pnl.checked_sub(fee).ok_or(MathError::Overflow)?;
        self.portfolio.quote_lot_collateral =
            add_signed_quote_lots(self.portfolio.quote_lot_collateral, collateral_delta)?;
        // The realized loss and the fee each consume the lock; a realized gain
        // does not offset the fee.
        self.consume_locked_deposit(negative_part(realized_pnl));
        self.consume_locked_deposit(fee_quote_lots);

        let calculator = MarketCalculator::new(metadata.base_lot_decimals(), metadata.tick_size());
        Ok(MarginSimulationActionReport::FillPosition {
            symbol: symbol.to_string(),
            price_ticks,
            price_usd: calculator.ticks_to_price(price_ticks),
            realized_pnl,
            fee: fee_quote_lots,
            settled_funding,
            projected_position,
        })
    }

    fn apply_place_limit_order(
        &mut self,
        scope: &ResolvedSimulationScope,
        symbol: &str,
        order: LimitOrder,
    ) -> Result<MarginSimulationActionReport, PhoenixStateError> {
        if order.base_lot_size == BaseLots::ZERO || order.price == Ticks::ZERO {
            return Err(MathError::Underflow.into());
        }
        metadata_for_symbol(&self.markets, symbol)?;

        let settled_funding = self.settle_funding_for_action_scope(scope, None)?;
        let orders = self
            .portfolio
            .limit_orders
            .entry(symbol.to_string())
            .or_default();
        orders.retain(|existing| existing.order_sequence_number != order.order_sequence_number);
        orders.push(order);

        Ok(MarginSimulationActionReport::PlaceLimitOrder {
            symbol: symbol.to_string(),
            order_sequence_number: order.order_sequence_number,
            settled_funding,
        })
    }

    fn apply_cancel_order(
        &mut self,
        scope: &ResolvedSimulationScope,
        symbol: &str,
        order_sequence_number: u64,
    ) -> Result<MarginSimulationActionReport, PhoenixStateError> {
        let settled_funding = self.settle_funding_for_action_scope(scope, None)?;
        let removed = if let Some(orders) = self.portfolio.limit_orders.get_mut(symbol) {
            let original_len = orders.len();
            orders.retain(|order| order.order_sequence_number != order_sequence_number);
            original_len != orders.len()
        } else {
            false
        };
        prune_empty_market(&mut self.portfolio, symbol);

        Ok(MarginSimulationActionReport::CancelOrder {
            symbol: symbol.to_string(),
            order_sequence_number,
            removed,
            settled_funding,
        })
    }

    fn apply_cancel_all_orders(
        &mut self,
        scope: &ResolvedSimulationScope,
        symbol: Option<&str>,
    ) -> Result<MarginSimulationActionReport, PhoenixStateError> {
        let settled_funding = self.settle_funding_for_action_scope(scope, None)?;
        let removed = if let Some(symbol) = symbol {
            let removed = self.portfolio.limit_orders.get(symbol).map_or(0, Vec::len);
            self.portfolio.limit_orders.remove(symbol);
            removed
        } else {
            let removed = self.portfolio.limit_orders.values().map(Vec::len).sum();
            self.portfolio.limit_orders.clear();
            removed
        };

        Ok(MarginSimulationActionReport::CancelAllOrders {
            symbol: symbol.map(str::to_string),
            removed,
            settled_funding,
        })
    }

    fn apply_adjust_collateral(
        &mut self,
        quote_lots_delta: SignedQuoteLots,
    ) -> Result<MarginSimulationActionReport, PhoenixStateError> {
        self.portfolio.quote_lot_collateral =
            add_signed_quote_lots(self.portfolio.quote_lot_collateral, quote_lots_delta)?;

        Ok(MarginSimulationActionReport::AdjustCollateral { quote_lots_delta })
    }

    fn apply_set_collateral(
        &mut self,
        quote_lot_collateral: SignedQuoteLots,
    ) -> MarginSimulationActionReport {
        let previous_quote_lot_collateral = self.portfolio.quote_lot_collateral;
        self.portfolio.quote_lot_collateral = quote_lot_collateral;

        MarginSimulationActionReport::SetCollateral {
            previous_quote_lot_collateral,
            new_quote_lot_collateral: quote_lot_collateral,
        }
    }

    fn apply_settle_funding(
        &mut self,
        scope: &ResolvedSimulationScope,
        symbol: Option<&str>,
    ) -> Result<MarginSimulationActionReport, PhoenixStateError> {
        Ok(MarginSimulationActionReport::SettleFunding {
            symbol: symbol.map(str::to_string),
            settled_funding: self.settle_funding_for_action_scope(scope, symbol)?,
        })
    }

    fn apply_funding_payment(
        &mut self,
        symbol: &str,
        quote_lots: SignedQuoteLots,
    ) -> Result<MarginSimulationActionReport, PhoenixStateError> {
        metadata_for_symbol(&self.markets, symbol)?;
        if !self.portfolio.positions.contains_key(symbol) {
            return Err(invalid_margin_simulation_input(format!(
                "cannot apply funding payment for {symbol} without an open position"
            )));
        }

        add_unsettled_funding_adjustment(
            &mut self.unsettled_funding_adjustments,
            symbol,
            quote_lots,
        )?;

        Ok(MarginSimulationActionReport::ApplyFundingPayment {
            symbol: symbol.to_string(),
            funding_payment: quote_lots,
        })
    }

    fn apply_set_mark_price(
        &mut self,
        symbol: &str,
        mark_price: Ticks,
    ) -> Result<MarginSimulationActionReport, PhoenixStateError> {
        if mark_price == Ticks::ZERO {
            return Err(MathError::Underflow.into());
        }
        let available_markets = self.markets.keys().cloned().collect::<Vec<_>>();
        let market =
            self.markets
                .get_mut(symbol)
                .ok_or_else(|| PhoenixStateError::MarketNotFound {
                    symbol: symbol.to_string(),
                    markets: available_markets,
                })?;
        let previous_mark_price = market.mark_price;
        market.set_mark_price(mark_price);

        Ok(MarginSimulationActionReport::SetMarkPrice {
            symbol: symbol.to_string(),
            previous_mark_price,
            new_mark_price: mark_price,
        })
    }

    fn apply_close_position(
        &mut self,
        scope: &ResolvedSimulationScope,
        symbol: &str,
        fraction_bps: BasisPoints,
        price_ticks: Option<Ticks>,
        fee_quote_lots: QuoteLots,
    ) -> Result<MarginSimulationActionReport, PhoenixStateError> {
        let position = self
            .portfolio
            .positions
            .get(symbol)
            .copied()
            .ok_or_else(|| {
                invalid_margin_simulation_input(format!(
                    "cannot close position for {symbol} without an open position"
                ))
            })?;
        let close_base_lots_inner =
            (u128::from(position.base_lot_position.abs_as_unsigned().as_inner())
                * u128::from(fraction_bps.as_inner())
                / 10_000) as u64;
        let close_base_lots = BaseLots::new_checked(close_base_lots_inner)?;
        if close_base_lots == BaseLots::ZERO {
            return Err(invalid_margin_simulation_input(format!(
                "close fraction {} bps of position for {symbol} rounds to zero base lots",
                fraction_bps.as_inner()
            )));
        }
        let side = if position.base_lot_position > SignedBaseLots::ZERO {
            Side::Ask
        } else {
            Side::Bid
        };
        let price_ticks = match price_ticks {
            Some(price_ticks) => price_ticks,
            None => metadata_for_symbol(&self.markets, symbol)?.mark_price,
        };

        match self.apply_fill_position(
            scope,
            symbol,
            side,
            close_base_lots,
            price_ticks,
            fee_quote_lots,
        )? {
            MarginSimulationActionReport::FillPosition {
                symbol,
                price_ticks,
                price_usd,
                realized_pnl,
                fee,
                settled_funding,
                projected_position,
            } => Ok(MarginSimulationActionReport::ClosePosition {
                symbol,
                closed_base_lots: close_base_lots,
                price_ticks,
                price_usd,
                realized_pnl,
                fee,
                settled_funding,
                projected_position,
            }),
            report => Err(invalid_margin_simulation_input(format!(
                "unexpected close-position fill report: {report:?}"
            ))),
        }
    }

    fn apply_move_mark_price(
        &mut self,
        symbol: &str,
        percent_delta_bps: i64,
    ) -> Result<MarginSimulationActionReport, PhoenixStateError> {
        let current_mark_price = metadata_for_symbol(&self.markets, symbol)?.mark_price;
        let scaled = i128::from(current_mark_price.as_inner())
            * (10_000i128 + i128::from(percent_delta_bps))
            / 10_000;
        let new_mark_price = u64::try_from(scaled)
            .ok()
            .and_then(|value| Ticks::new_checked(value).ok())
            .filter(|value| *value != Ticks::ZERO)
            .ok_or_else(|| {
                invalid_margin_simulation_input(format!(
                    "mark price move of {percent_delta_bps} bps for {symbol} does not produce a \
                     positive in-range tick price"
                ))
            })?;

        match self.apply_set_mark_price(symbol, new_mark_price)? {
            MarginSimulationActionReport::SetMarkPrice {
                symbol,
                previous_mark_price,
                new_mark_price,
            } => Ok(MarginSimulationActionReport::MoveMarkPrice {
                symbol,
                percent_delta_bps,
                previous_mark_price,
                new_mark_price,
            }),
            report => Err(invalid_margin_simulation_input(format!(
                "unexpected mark price move report: {report:?}"
            ))),
        }
    }

    fn apply_mark_price_overrides(
        &mut self,
        overrides: &HashMap<String, Ticks>,
    ) -> Result<(), PhoenixStateError> {
        for (symbol, mark_price) in overrides {
            if *mark_price == Ticks::ZERO {
                return Err(invalid_margin_simulation_input(format!(
                    "mark price override for {symbol} must be positive"
                )));
            }
            let available_markets = self.markets.keys().cloned().collect::<Vec<_>>();
            let market =
                self.markets
                    .get_mut(symbol)
                    .ok_or_else(|| PhoenixStateError::MarketNotFound {
                        symbol: symbol.clone(),
                        markets: available_markets,
                    })?;
            market.set_mark_price(*mark_price);
        }
        Ok(())
    }

    /// Mirrors on-chain loss charging: each quote loss consumes the same
    /// amount of the locked-deposit reserve; credits never restore it.
    fn consume_locked_deposit(&mut self, loss: QuoteLots) {
        self.portfolio.locked_deposit_remaining =
            self.portfolio.locked_deposit_remaining.saturating_sub(loss);
    }

    fn settle_funding_for_action_scope(
        &mut self,
        scope: &ResolvedSimulationScope,
        symbol: Option<&str>,
    ) -> Result<SignedQuoteLots, PhoenixStateError> {
        let target_symbol = match scope.margin_mode {
            MarginSimulationMode::Cross => symbol.map(str::to_string),
            MarginSimulationMode::Isolated => {
                Some(scope.isolated_symbol.clone().ok_or_else(|| {
                    invalid_margin_simulation_input(
                        "isolated_symbol is required for isolated margin simulation",
                    )
                })?)
            }
        };
        let symbols = if let Some(symbol) = target_symbol {
            vec![symbol]
        } else {
            self.portfolio
                .positions
                .keys()
                .chain(self.unsettled_funding_adjustments.keys())
                .cloned()
                .collect::<HashSet<_>>()
                .into_iter()
                .collect()
        };
        let mut total_payment = SignedQuoteLots::ZERO;

        for symbol in symbols {
            let mut payment = self
                .unsettled_funding_adjustments
                .remove(&symbol)
                .unwrap_or(SignedQuoteLots::ZERO);
            if let Some(position) = self.portfolio.positions.get_mut(&symbol) {
                let metadata =
                    self.markets
                        .get(&symbol)
                        .ok_or_else(|| PhoenixStateError::MarketNotFound {
                            symbol: symbol.clone(),
                            markets: self.markets.keys().cloned().collect(),
                        })?;
                let (settled_position, funding_payment) =
                    settle_funding_for_position(*position, metadata);
                *position = settled_position;
                payment = add_signed_quote_lots(payment, funding_payment)?;
            }
            // Each market's funding settles separately, so only that market's
            // net payment can consume the lock.
            self.consume_locked_deposit(negative_part(payment));
            total_payment = add_signed_quote_lots(total_payment, payment)?;
        }

        self.portfolio.quote_lot_collateral =
            add_signed_quote_lots(self.portfolio.quote_lot_collateral, total_payment)?;
        Ok(total_payment)
    }
}

fn resolve_simulation_scope(
    params: &SimulateMarginParams,
) -> Result<ResolvedSimulationScope, PhoenixStateError> {
    let isolated_symbol = params.isolated_symbol.clone().or_else(|| {
        if params.margin_mode == MarginSimulationMode::Isolated {
            infer_single_action_symbol(&params.actions)
        } else {
            None
        }
    });

    if params.margin_mode == MarginSimulationMode::Isolated && isolated_symbol.is_none() {
        return Err(invalid_margin_simulation_input(
            "isolated_symbol is required when simulating isolated margin",
        ));
    }

    Ok(ResolvedSimulationScope {
        margin_mode: params.margin_mode,
        isolated_symbol,
        isolated_collateral: params.isolated_collateral,
    })
}

fn validate_actions_in_scope(
    actions: &[MarginSimulationAction],
    scope: &ResolvedSimulationScope,
) -> Result<(), PhoenixStateError> {
    if scope.margin_mode != MarginSimulationMode::Isolated {
        return Ok(());
    }
    let isolated_symbol = scope
        .isolated_symbol
        .as_ref()
        .ok_or_else(|| invalid_margin_simulation_input("missing isolated symbol"))?;

    for symbol in action_symbols(actions) {
        if &symbol != isolated_symbol {
            return Err(invalid_margin_simulation_input(format!(
                "isolated margin simulation for {isolated_symbol} cannot include action for \
                 {symbol}"
            )));
        }
    }

    Ok(())
}

fn infer_single_action_symbol(actions: &[MarginSimulationAction]) -> Option<String> {
    let symbols = action_symbols(actions);
    if symbols.len() == 1 {
        symbols.into_iter().next()
    } else {
        None
    }
}

fn action_symbols(actions: &[MarginSimulationAction]) -> HashSet<String> {
    actions
        .iter()
        .filter_map(|action| match action {
            MarginSimulationAction::FillPosition { symbol, .. }
            | MarginSimulationAction::ClosePosition { symbol, .. }
            | MarginSimulationAction::PlaceLimitOrder { symbol, .. }
            | MarginSimulationAction::CancelOrder { symbol, .. }
            | MarginSimulationAction::ApplyFundingPayment { symbol, .. }
            | MarginSimulationAction::SetMarkPrice { symbol, .. }
            | MarginSimulationAction::MoveMarkPrice { symbol, .. } => Some(symbol.clone()),
            MarginSimulationAction::CancelAllOrders { symbol }
            | MarginSimulationAction::SettleFunding { symbol } => symbol.clone(),
            MarginSimulationAction::AdjustCollateral { .. }
            | MarginSimulationAction::SetCollateral { .. } => None,
        })
        .collect()
}

fn required_market_symbols(
    portfolio: &TraderPortfolio,
    actions: &[MarginSimulationAction],
    scope: &ResolvedSimulationScope,
) -> HashSet<String> {
    let mut symbols = action_symbols(actions);
    if let Some(symbol) = &scope.isolated_symbol {
        symbols.insert(symbol.clone());
    }
    if scope.margin_mode == MarginSimulationMode::Cross {
        symbols.extend(portfolio.positions.keys().cloned());
        symbols.extend(portfolio.limit_orders.keys().cloned());
    }
    symbols
}

fn clone_provider_markets(
    provider: &impl PerpMetadataProvider,
    required_symbols: &HashSet<String>,
) -> Result<HashMap<String, PerpAssetMetadata>, PhoenixStateError> {
    let mut markets = HashMap::new();
    for symbol in provider.get_all_markets() {
        if let Some(metadata) = provider.get_perp_metadata(&symbol) {
            markets.insert(symbol, metadata.clone());
        }
    }
    for symbol in required_symbols {
        if !markets.contains_key(symbol) {
            let metadata = provider.get_perp_metadata(symbol).ok_or_else(|| {
                PhoenixStateError::MarketNotFound {
                    symbol: symbol.clone(),
                    markets: provider.get_all_markets(),
                }
            })?;
            markets.insert(symbol.clone(), metadata.clone());
        }
    }

    Ok(markets)
}

fn metadata_for_symbol<'a>(
    markets: &'a HashMap<String, PerpAssetMetadata>,
    symbol: &str,
) -> Result<&'a PerpAssetMetadata, PhoenixStateError> {
    markets
        .get(symbol)
        .ok_or_else(|| PhoenixStateError::MarketNotFound {
            symbol: symbol.to_string(),
            markets: markets.keys().cloned().collect(),
        })
}

fn prune_empty_market(portfolio: &mut TraderPortfolio, symbol: &str) {
    if portfolio.positions.contains_key(symbol) {
        return;
    }
    if portfolio
        .limit_orders
        .get(symbol)
        .is_some_and(|orders| orders.is_empty())
    {
        portfolio.limit_orders.remove(symbol);
    }
}

fn add_unsettled_funding_adjustment(
    adjustments: &mut HashMap<String, SignedQuoteLots>,
    symbol: &str,
    quote_lots: SignedQuoteLots,
) -> Result<(), PhoenixStateError> {
    let next = add_signed_quote_lots(
        adjustments
            .get(symbol)
            .copied()
            .unwrap_or(SignedQuoteLots::ZERO),
        quote_lots,
    )?;
    if next == SignedQuoteLots::ZERO {
        adjustments.remove(symbol);
    } else {
        adjustments.insert(symbol.to_string(), next);
    }
    Ok(())
}

fn apply_unsettled_funding_adjustments(
    margin: &mut TraderPortfolioMargin,
    adjustments: &HashMap<String, SignedQuoteLots>,
) -> Result<(), PhoenixStateError> {
    for (symbol, adjustment) in adjustments {
        if *adjustment == SignedQuoteLots::ZERO {
            continue;
        }
        if let Some(market_margin) = margin.positions.get_mut(symbol) {
            market_margin.margin.unsettled_funding =
                add_signed_quote_lots(market_margin.margin.unsettled_funding, *adjustment)?;
        }
        margin.margin.unsettled_funding =
            add_signed_quote_lots(margin.margin.unsettled_funding, *adjustment)?;
    }

    Ok(())
}

fn compute_margin_simulation_delta(
    before: &TraderPortfolioMargin,
    after: &TraderPortfolioMargin,
) -> Result<MarginSimulationDelta, PhoenixStateError> {
    Ok(MarginSimulationDelta {
        collateral: signed_quote_lots_delta(
            after.quote_lot_collateral,
            before.quote_lot_collateral,
        )?,
        effective_collateral: signed_quote_lots_delta(
            after.effective_collateral(),
            before.effective_collateral(),
        )?,
        initial_margin: quote_lots_delta(
            after.margin.initial_margin,
            before.margin.initial_margin,
        )?,
        maintenance_margin: quote_lots_delta(
            after.margin.maintenance_margin,
            before.margin.maintenance_margin,
        )?,
        unrealized_pnl: signed_quote_lots_delta(
            after.margin.unrealized_pnl,
            before.margin.unrealized_pnl,
        )?,
        unsettled_funding: signed_quote_lots_delta(
            after.margin.unsettled_funding,
            before.margin.unsettled_funding,
        )?,
    })
}

fn liquidation_prices_for_margin(
    margin: &TraderPortfolioMargin,
    provider: &impl PerpMetadataProvider,
) -> Result<HashMap<String, Option<f64>>, PhoenixStateError> {
    let mut prices = HashMap::new();
    for (symbol, market_margin) in &margin.positions {
        if market_margin.position.is_none() {
            continue;
        }
        let metadata = provider.get_perp_metadata(symbol).ok_or_else(|| {
            PhoenixStateError::MarketNotFound {
                symbol: symbol.clone(),
                markets: provider.get_all_markets(),
            }
        })?;
        prices.insert(
            symbol.clone(),
            liquidation_price_for_market(market_margin, margin, metadata)?,
        );
    }
    Ok(prices)
}

fn quote_lots_delta(after: QuoteLots, before: QuoteLots) -> Result<SignedQuoteLots, MathError> {
    SignedQuoteLots::try_from(i128::from(after.as_inner()) - i128::from(before.as_inner()))
}

fn signed_quote_lots_delta(
    after: SignedQuoteLots,
    before: SignedQuoteLots,
) -> Result<SignedQuoteLots, MathError> {
    SignedQuoteLots::try_from(i128::from(after.as_inner()) - i128::from(before.as_inner()))
}

fn invalid_margin_simulation_input(reason: impl Into<String>) -> PhoenixStateError {
    PhoenixStateError::InvalidMarginSimulationInput {
        reason: reason.into(),
    }
}

fn project_position_after_fill(
    current_position: TraderPosition,
    delta_base_lots: SignedBaseLots,
    fill_quote_lots_per_base_lot: u64,
) -> Result<(Option<TraderPosition>, SignedQuoteLots), PhoenixStateError> {
    let current_base_lots = current_position.base_lot_position;
    let fill_virtual_quote_lots = -i128::from(delta_base_lots.as_inner())
        .checked_mul(i128::from(fill_quote_lots_per_base_lot))
        .ok_or(MathError::Overflow)?;

    if current_base_lots == SignedBaseLots::ZERO
        || current_base_lots.as_inner().signum() == delta_base_lots.as_inner().signum()
    {
        let projected_base_lots = current_base_lots
            .checked_add(delta_base_lots)
            .ok_or(MathError::Overflow)?;
        let projected_virtual_quote_lots =
            i128::from(current_position.virtual_quote_lot_position.as_inner())
                .checked_add(fill_virtual_quote_lots)
                .ok_or(MathError::Overflow)?;
        return Ok((
            projected_position_from_parts(
                current_position,
                projected_base_lots,
                signed_quote_lots_from_i128(projected_virtual_quote_lots)?,
                current_base_lots == SignedBaseLots::ZERO,
            ),
            SignedQuoteLots::ZERO,
        ));
    }

    let current_base_lots_i128 = i128::from(current_base_lots.as_inner());
    let delta_base_lots_i128 = i128::from(delta_base_lots.as_inner());
    let current_virtual_quote_lots_i128 =
        i128::from(current_position.virtual_quote_lot_position.as_inner());
    let base_lots_to_close_position = if delta_base_lots_i128.abs() > current_base_lots_i128.abs() {
        -current_base_lots_i128
    } else {
        delta_base_lots_i128
    };
    let base_lots_remaining_from_fill = delta_base_lots_i128
        .checked_sub(base_lots_to_close_position)
        .ok_or(MathError::Overflow)?;
    let quote_lots_to_close_position = checked_mul_div_i128(
        fill_virtual_quote_lots,
        base_lots_to_close_position,
        delta_base_lots_i128,
    )?;
    let quote_lots_remaining_from_fill = fill_virtual_quote_lots
        .checked_sub(quote_lots_to_close_position)
        .ok_or(MathError::Overflow)?;
    let quote_lots_to_enter_position = checked_mul_div_i128(
        current_virtual_quote_lots_i128,
        base_lots_to_close_position,
        current_base_lots_i128,
    )?;
    let mut projected_base_lots_i128 = current_base_lots_i128
        .checked_add(base_lots_to_close_position)
        .ok_or(MathError::Overflow)?;
    let mut projected_virtual_quote_lots = current_virtual_quote_lots_i128
        .checked_add(quote_lots_to_enter_position)
        .ok_or(MathError::Overflow)?;
    let mut realized_pnl = quote_lots_to_close_position
        .checked_sub(quote_lots_to_enter_position)
        .ok_or(MathError::Overflow)?;
    let flipped = projected_base_lots_i128 == 0;

    if flipped {
        realized_pnl = realized_pnl
            .checked_add(projected_virtual_quote_lots)
            .ok_or(MathError::Overflow)?;
        projected_base_lots_i128 = base_lots_remaining_from_fill;
        projected_virtual_quote_lots = quote_lots_remaining_from_fill;
    }

    Ok((
        projected_position_from_parts(
            current_position,
            signed_base_lots_from_i128(projected_base_lots_i128)?,
            signed_quote_lots_from_i128(projected_virtual_quote_lots)?,
            flipped,
        ),
        signed_quote_lots_from_i128(realized_pnl)?,
    ))
}

fn projected_position_from_parts(
    current_position: TraderPosition,
    base_lot_position: SignedBaseLots,
    virtual_quote_lot_position: SignedQuoteLots,
    reset_accumulated_funding: bool,
) -> Option<TraderPosition> {
    if base_lot_position == SignedBaseLots::ZERO {
        return None;
    }

    let mut projected_position = TraderPosition {
        base_lot_position,
        virtual_quote_lot_position,
        ..current_position
    };
    if reset_accumulated_funding {
        projected_position
            .accumulated_funding_for_active_position
            .clear();
    }

    Some(projected_position)
}

fn signed_base_lots_from_i128(value: i128) -> Result<SignedBaseLots, MathError> {
    SignedBaseLots::try_from(value)
}

fn signed_quote_lots_from_i128(value: i128) -> Result<SignedQuoteLots, MathError> {
    SignedQuoteLots::try_from(value)
}

fn checked_mul_div_i128(
    multiplicand: i128,
    multiplier: i128,
    divisor: i128,
) -> Result<i128, MathError> {
    if divisor == 0 {
        return Err(MathError::DivisionByZero);
    }

    multiplicand
        .checked_mul(multiplier)
        .and_then(|value| value.checked_div(divisor))
        .ok_or(MathError::Overflow)
}

fn empty_position_for_metadata(perp_asset_metadata: &PerpAssetMetadata) -> TraderPosition {
    TraderPosition {
        cumulative_funding_snapshot: perp_asset_metadata.cumulative_funding_rate(),
        ..TraderPosition::new()
    }
}

fn settle_funding_for_position(
    mut position: TraderPosition,
    perp_asset_metadata: &PerpAssetMetadata,
) -> (TraderPosition, SignedQuoteLots) {
    let payment = -(perp_asset_metadata.cumulative_funding_rate()
        - position.cumulative_funding_snapshot)
        * position.base_lot_position;
    position.cumulative_funding_snapshot = perp_asset_metadata.cumulative_funding_rate();
    (position, payment)
}

fn negative_part(quote_change: SignedQuoteLots) -> QuoteLots {
    if quote_change < SignedQuoteLots::ZERO {
        quote_change.abs_as_unsigned()
    } else {
        QuoteLots::ZERO
    }
}

fn add_signed_quote_lots(
    lhs: SignedQuoteLots,
    rhs: SignedQuoteLots,
) -> Result<SignedQuoteLots, MathError> {
    lhs.checked_add(rhs).ok_or(MathError::Overflow)
}

fn liquidation_price_for_market(
    market_margin: &MarketMargin,
    portfolio_margin: &TraderPortfolioMargin,
    perp_asset_metadata: &PerpAssetMetadata,
) -> Result<Option<f64>, PhoenixStateError> {
    let Some(position) = market_margin.position else {
        return Ok(None);
    };
    if position.base_lot_position == SignedBaseLots::ZERO {
        return Ok(None);
    }

    let calculator = MarketCalculator::new(
        perp_asset_metadata.base_lot_decimals(),
        perp_asset_metadata.tick_size(),
    );
    if !entry_price_sign_invariant_holds(&position) {
        return Err(PhoenixStateError::InvalidMarginSimulationInput {
            reason: format!(
                "invalid position sign invariant for {}: base and virtual quote positions must \
                 have opposite signs",
                &perp_asset_metadata.symbol
            ),
        });
    }
    let ticks = static_liquidation_price_ticks(
        &StaticLiquidationPriceParams {
            position,
            limit_order_state: market_margin.limit_order_margin(),
            collateral_balance: portfolio_margin.quote_lot_collateral,
            portfolio_unsettled_funding: portfolio_margin.margin.unsettled_funding,
            portfolio_discounted_unrealized_pnl: portfolio_margin.margin.discounted_unrealized_pnl,
            target_discounted_unrealized_pnl: market_margin.margin.discounted_unrealized_pnl,
            portfolio_maintenance_margin: portfolio_margin.margin.maintenance_margin,
            target_maintenance_margin: market_margin.margin.maintenance_margin,
            spot_collaterals: &portfolio_margin.spot_collaterals,
        },
        perp_asset_metadata,
    );

    Ok(ticks.map(|ticks| calculator.ticks_to_price(ticks)))
}

/// Computes the exact tick-level static liquidation boundary used by Hawkeye.
/// Only the adverse side implied by the current position is searched.
pub fn static_liquidation_price_ticks(
    params: &StaticLiquidationPriceParams<'_>,
    perp_asset_metadata: &PerpAssetMetadata,
) -> Option<Ticks> {
    if params.position.base_lot_position == SignedBaseLots::ZERO {
        return None;
    }
    let current_mark_price = perp_asset_metadata
        .try_get_mark_price(RiskAction::View)
        .ok()?;
    if is_liquidatable_at_ticks(current_mark_price, params, perp_asset_metadata)? {
        return Some(current_mark_price);
    }

    find_liquidation_boundary_ticks(params, current_mark_price, perp_asset_metadata)
}

const MAX_HAWKEYE_LIQUIDATION_TICKS: u64 = u32::MAX as u64;

fn find_liquidation_boundary_ticks(
    params: &StaticLiquidationPriceParams<'_>,
    current_mark_price: Ticks,
    perp_asset_metadata: &PerpAssetMetadata,
) -> Option<Ticks> {
    if params.position.base_lot_position > SignedBaseLots::ZERO {
        if !is_liquidatable_at_ticks(Ticks::ZERO, params, perp_asset_metadata)? {
            return None;
        }

        let mut low = Ticks::ZERO.as_inner();
        let mut high = current_mark_price.as_inner();
        while low + 1 < high {
            let mid = low + (high - low) / 2;
            if is_liquidatable_at_ticks(Ticks::new(mid), params, perp_asset_metadata)? {
                low = mid;
            } else {
                high = mid;
            }
        }

        Some(Ticks::new(low))
    } else {
        if !is_liquidatable_at_ticks(
            Ticks::new(MAX_HAWKEYE_LIQUIDATION_TICKS),
            params,
            perp_asset_metadata,
        )? {
            return None;
        }

        let mut low = current_mark_price.as_inner();
        let mut high = MAX_HAWKEYE_LIQUIDATION_TICKS;
        while low + 1 < high {
            let mid = low + (high - low) / 2;
            if is_liquidatable_at_ticks(Ticks::new(mid), params, perp_asset_metadata)? {
                high = mid;
            } else {
                low = mid;
            }
        }

        Some(Ticks::new(high))
    }
}

fn is_liquidatable_at_ticks(
    ticks: Ticks,
    params: &StaticLiquidationPriceParams<'_>,
    perp_asset_metadata: &PerpAssetMetadata,
) -> Option<bool> {
    let target_discounted_pnl =
        discounted_unrealized_pnl_at_ticks(ticks, params.position, perp_asset_metadata)?;
    let collateral_with_funding = params
        .collateral_balance
        .checked_add(params.portfolio_unsettled_funding)?;
    let other_discounted_pnl = params
        .portfolio_discounted_unrealized_pnl
        .checked_sub(params.target_discounted_unrealized_pnl)?;
    let spot_collateral =
        spot_collateral_value_at_ticks(ticks, params.spot_collaterals, perp_asset_metadata)?;
    let effective_collateral = i128::from(collateral_with_funding.as_inner())
        + i128::from(other_discounted_pnl.as_inner())
        + target_discounted_pnl
        + i128::from(spot_collateral.as_inner());
    if effective_collateral < 0 {
        return Some(true);
    }

    let other_maintenance_margin = params
        .portfolio_maintenance_margin
        .checked_sub(params.target_maintenance_margin)?;
    let maintenance_margin = i128::from(other_maintenance_margin.as_inner())
        + i128::try_from(maintenance_margin_at_ticks(
            ticks,
            params.position,
            params.limit_order_state,
            perp_asset_metadata,
        )?)
        .ok()?;
    Some(effective_collateral < maintenance_margin)
}

fn spot_collateral_value_at_ticks(
    ticks: Ticks,
    spot_collaterals: &[SpotCollateralMargin],
    perp_asset_metadata: &PerpAssetMetadata,
) -> Option<QuoteLots> {
    let mut total = 0u128;
    let price = ticks * perp_asset_metadata.tick_size();
    for spot in spot_collaterals {
        if spot.pricing_market_symbol.as_deref() == Some(perp_asset_metadata.symbol.as_str()) {
            let notional =
                notional_spot_collateral(price, spot.native_units_per_base_lot, spot.balance)
                    .ok()?;
            let discounted = spot.retained_bps.apply_to_quote_lots(notional)?;
            total = total.checked_add(u128::from(discounted.as_inner()))?;
        } else {
            total = total.checked_add(u128::from(spot.discounted.as_inner()))?;
        }
    }
    u64::try_from(total).ok().map(QuoteLots::new)
}

fn discounted_unrealized_pnl_at_ticks(
    ticks: Ticks,
    position: TraderPosition,
    perp_asset_metadata: &PerpAssetMetadata,
) -> Option<i128> {
    let position_value = i128::from(position.base_lot_position.as_inner())
        .checked_mul(i128::from(ticks.as_inner()))?
        .checked_mul(i128::from(perp_asset_metadata.tick_size().as_inner()))?;
    let raw_pnl =
        i128::from(position.virtual_quote_lot_position.as_inner()).checked_add(position_value)?;
    if raw_pnl <= 0 {
        return Some(raw_pnl);
    }
    let numerator = raw_pnl.checked_mul(i128::from(
        perp_asset_metadata
            .upnl_risk_factor(RiskAction::View)
            .as_inner(),
    ))?;
    numerator.checked_add(9_999).map(|value| value / 10_000)
}

fn maintenance_margin_at_ticks(
    ticks: Ticks,
    position: TraderPosition,
    limit_order_state: LimitOrderMarginState,
    perp_asset_metadata: &PerpAssetMetadata,
) -> Option<u128> {
    let initial_margin = initial_margin_for_asset_with_mark_price(
        perp_asset_metadata,
        &position,
        &limit_order_state,
        ticks,
        RiskAction::View,
    )
    .ok()?;
    position_maintenance_margin(perp_asset_metadata, initial_margin)
        .ok()
        .map(|margin| u128::from(margin.as_inner()))
}

fn entry_price_sign_invariant_holds(position: &TraderPosition) -> bool {
    let base = position.base_lot_position.as_inner();
    let quote = position.virtual_quote_lot_position.as_inner();
    base == 0 || quote == 0 || base.signum() != quote.signum()
}

/// A resting-order fill applied along the projected liquidation path.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ProjectedLiquidationFill {
    pub side: Side,
    pub price_in_ticks: Ticks,
    pub base_lots: BaseLots,
}

/// Result of the projected (path-dependent) liquidation price calculation.
///
/// `liquidation_price_ticks` is `None` when the account cannot become
/// liquidatable at any tick in the adverse direction, even after every
/// projected fill is applied.
///
/// When `fills` is empty, the projected and static boundaries are the same.
/// When `fills` is non-empty, `liquidation_price_ticks` is a scenario estimate
/// for the post-fill account state and should be displayed as projected risk
/// rather than as the canonical Hawkeye liquidation price.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct ProjectedLiquidation {
    pub liquidation_price_ticks: Option<Ticks>,
    /// Fills applied before the boundary, in path order.
    pub fills: Vec<ProjectedLiquidationFill>,
}

/// Inputs for [`projected_liquidation_price`].
///
/// The portfolio fields carry the same aggregates the static liquidation
/// search uses; the target fields are the target market's contribution to those
/// aggregates at the current mark. The first path segment therefore starts
/// from the same account state as the static liquidation calculation.
#[derive(Debug, Clone)]
pub struct ProjectedLiquidationParams<'a> {
    pub position: TraderPosition,
    /// Target-market limit-order margin state for the current state
    /// (canonical when available).
    pub limit_order_state: LimitOrderMarginState,
    /// The trader's visible resting orders in the target market.
    pub visible_orders: &'a [LimitOrderSummary],
    pub collateral_balance: SignedQuoteLots,
    pub portfolio_unsettled_funding: SignedQuoteLots,
    pub portfolio_discounted_unrealized_pnl: SignedQuoteLots,
    pub portfolio_maintenance_margin: QuoteLots,
    pub target_discounted_unrealized_pnl: SignedQuoteLots,
    pub target_maintenance_margin: QuoteLots,
    pub spot_collaterals: &'a [SpotCollateralMargin],
}

/// Computes a projected liquidation price by re-solving the static boundary
/// after simulating the trader's own risk-increasing resting orders filling
/// along the adverse price path.
///
/// This answers a different question than the static/Hawkeye liquidation price.
/// Static liquidation asks where the current state becomes liquidatable if only
/// the mark changes. Projected liquidation asks where the trader would become
/// liquidatable if the mark trades through their position-side resting orders,
/// those orders fill at their limit prices, and each post-fill state is
/// re-evaluated.
///
/// Use the projected value as a risk/explainer estimate for dashboards,
/// portfolio tools, and pre-trade education when resting orders can materially
/// change the future position. Do not use it as the source of truth for current
/// liquidation eligibility or for parity with Hawkeye/program output; keep the
/// static value visible for that.
///
/// The path model is deliberately minimal and deterministic:
/// - Only non-reduce-only orders on the position side fill (bids for a long,
///   asks for a short), fully and exactly at their limit price, most adverse
///   first. Fees, slippage, contra liquidity, trigger orders, and opposite-side
///   (risk-reducing) fills are not modeled.
/// - Fills extend the position in its current direction, so no PnL is realized
///   and collateral stays constant; funding is treated as settled at the
///   current rate.
/// - Non-target markets stay fixed at their snapshot aggregates, exactly like
///   the static liquidation search.
///
/// When no orders would fill before the boundary this returns the static
/// result.
pub fn projected_liquidation_price(
    params: &ProjectedLiquidationParams<'_>,
    perp_asset_metadata: &PerpAssetMetadata,
) -> ProjectedLiquidation {
    let mut fills = Vec::new();
    let position = params.position;
    if position.base_lot_position == SignedBaseLots::ZERO {
        return ProjectedLiquidation::default();
    }
    let is_long = position.base_lot_position > SignedBaseLots::ZERO;
    let Ok(mut sim_mark_price) = perp_asset_metadata.try_get_mark_price(RiskAction::View) else {
        return ProjectedLiquidation::default();
    };

    let mut current_position = position;

    let mut consumed = vec![false; params.visible_orders.len()];
    let mut fill_order: Vec<usize> = (0..params.visible_orders.len())
        .filter(|&index| {
            let order = &params.visible_orders[index];
            !order.reduce_only
                && match order.side {
                    Side::Bid => is_long,
                    Side::Ask => !is_long,
                }
        })
        .collect();
    // Most adverse first: highest bid for a long, lowest ask for a short.
    fill_order.sort_by(|&a, &b| {
        let (a, b) = (
            params.visible_orders[a].price_in_ticks,
            params.visible_orders[b].price_in_ticks,
        );
        if is_long { b.cmp(&a) } else { a.cmp(&b) }
    });

    let mut limit_order_state = params.limit_order_state;
    let mut next_fill = 0;
    loop {
        let static_params = StaticLiquidationPriceParams {
            position: current_position,
            limit_order_state,
            collateral_balance: params.collateral_balance,
            portfolio_unsettled_funding: params.portfolio_unsettled_funding,
            portfolio_discounted_unrealized_pnl: params.portfolio_discounted_unrealized_pnl,
            target_discounted_unrealized_pnl: params.target_discounted_unrealized_pnl,
            portfolio_maintenance_margin: params.portfolio_maintenance_margin,
            target_maintenance_margin: params.target_maintenance_margin,
            spot_collaterals: params.spot_collaterals,
        };
        if is_liquidatable_at_ticks(sim_mark_price, &static_params, perp_asset_metadata)
            .unwrap_or(false)
        {
            return ProjectedLiquidation {
                liquidation_price_ticks: Some(sim_mark_price),
                fills,
            };
        }

        let boundary =
            find_liquidation_boundary_ticks(&static_params, sim_mark_price, perp_asset_metadata);
        let Some(&order_index) = fill_order.get(next_fill) else {
            return ProjectedLiquidation {
                liquidation_price_ticks: boundary,
                fills,
            };
        };
        let order = params.visible_orders[order_index];
        if let Some(boundary) = boundary {
            let boundary_before_fill = if is_long {
                boundary >= order.price_in_ticks
            } else {
                boundary <= order.price_in_ticks
            };
            if boundary_before_fill {
                return ProjectedLiquidation {
                    liquidation_price_ticks: Some(boundary),
                    fills,
                };
            }
        }

        let Some(filled_position) =
            apply_projected_fill(&current_position, &order, perp_asset_metadata)
        else {
            // Overflow while extending the position; there is no meaningful
            // boundary to report for such a state.
            return ProjectedLiquidation {
                liquidation_price_ticks: None,
                fills,
            };
        };
        current_position = filled_position;
        consumed[order_index] = true;
        fills.push(ProjectedLiquidationFill {
            side: order.side,
            price_in_ticks: order.price_in_ticks,
            base_lots: order.base_lots_remaining,
        });
        next_fill += 1;
        sim_mark_price = order.price_in_ticks;
        limit_order_state = rebuild_limit_order_state(
            params.visible_orders,
            &consumed,
            filled_position.base_lot_position,
            sim_mark_price,
        );
    }
}

/// Extends the position with a full fill at the order's limit price.
/// Projected fills are always on the position side, so the position grows in
/// place and no PnL is realized.
fn apply_projected_fill(
    position: &TraderPosition,
    order: &LimitOrderSummary,
    perp_asset_metadata: &PerpAssetMetadata,
) -> Option<TraderPosition> {
    let delta_base_lots = match order.side {
        Side::Bid => i128::from(order.base_lots_remaining.as_inner()),
        Side::Ask => -i128::from(order.base_lots_remaining.as_inner()),
    };
    let fill_unit_price = i128::from(order.price_in_ticks.as_inner())
        .checked_mul(i128::from(perp_asset_metadata.tick_size().as_inner()))?;
    let base_lot_position =
        i128::from(position.base_lot_position.as_inner()).checked_add(delta_base_lots)?;
    let virtual_quote_lot_position = i128::from(position.virtual_quote_lot_position.as_inner())
        .checked_sub(delta_base_lots.checked_mul(fill_unit_price)?)?;
    Some(TraderPosition {
        base_lot_position: SignedBaseLots::new(i64::try_from(base_lot_position).ok()?),
        virtual_quote_lot_position: SignedQuoteLots::new(
            i64::try_from(virtual_quote_lot_position).ok()?,
        ),
        ..*position
    })
}

/// Rebuilds the target market's limit-order margin state from the orders
/// that have not filled yet, zeroing best-price sentinels that are not
/// adverse relative to the simulated mark: passive orders keep reserving
/// exposure margin but no fill-loss margin, mirroring the canonical
/// adverse-only sentinel semantics.
fn rebuild_limit_order_state(
    visible_orders: &[LimitOrderSummary],
    consumed: &[bool],
    base_lot_position: SignedBaseLots,
    sim_mark_price: Ticks,
) -> LimitOrderMarginState {
    let mut state = LimitOrderMarginState::from_orders(
        visible_orders
            .iter()
            .zip(consumed)
            .filter(|(_, consumed)| !**consumed)
            .map(|(order, _)| *order),
        base_lot_position,
    );
    if state.highest_bid().is_some_and(|bid| bid <= sim_mark_price) {
        state.highest_bid = Ticks::ZERO;
    }
    if state.lowest_ask().is_some_and(|ask| ask >= sim_mark_price) {
        state.lowest_ask = Ticks::ZERO;
    }
    state
}

/// Values one spot collateral asset the way the on-chain RiskView does
/// (program-core/exchange/src/risk_view/mod.rs `notional_spot_balance` +
/// `discounted_spot_collateral`): the balance is priced per base lot
/// with truncating dust handling, and the margin discount interpolates
/// linearly from `min_margin_discount_bps` at zero balance to
/// `max_margin_discount_bps` at the global cap, evaluated at the trader's own
/// balance.
fn value_spot_collateral(
    spot: &SpotCollateralInput,
) -> Result<SpotCollateralMargin, PhoenixStateError> {
    // A missing or unset price values the asset at zero, matching on-chain.
    let Some(price) = spot
        .price
        .filter(|price| spot.balance != 0 && price.ticks != Ticks::ZERO)
    else {
        return Ok(SpotCollateralMargin {
            asset_index: spot.asset_index,
            symbol: spot.symbol.clone(),
            pricing_market_symbol: spot.perp_symbol.clone(),
            balance: spot.balance,
            native_units_per_base_lot: 0,
            retained_bps: BasisPoints::ZERO,
            notional: QuoteLots::ZERO,
            discounted: QuoteLots::ZERO,
        });
    };
    let valuation_error = |reason: &str| PhoenixStateError::SpotCollateralValuation {
        symbol: spot.symbol.clone(),
        reason: reason.to_string(),
    };

    let params = SpotCollateralParams {
        asset_index: spot.asset_index,
        symbol: spot.symbol.clone(),
        pricing: match &spot.perp_symbol {
            Some(symbol) => SpotCollateralPricing::Perp {
                symbol: symbol.clone(),
            },
            None => SpotCollateralPricing::Oracle(price),
        },
        decimals: u32::from(spot.decimals),
        max_per_trader_balance: spot.max_global_balance,
        max_global_balance: spot.max_global_balance,
        curr_global_balance: 0,
        min_margin_discount: BasisPoints::new(u64::from(spot.min_margin_discount_bps)),
        max_margin_discount: BasisPoints::new(u64::from(spot.max_margin_discount_bps)),
    };
    let (price, native_units_per_base_lot) = spot_collateral_price(
        &params,
        price.ticks,
        price.tick_size,
        price.base_lot_decimals,
    )
    .map_err(|error| valuation_error(&format!("{error:?}")))?;
    let notional = notional_spot_collateral(price, native_units_per_base_lot, spot.balance)
        .map_err(|error| valuation_error(&format!("{error:?}")))?;
    let retained_bps = margin_retained_bps(&params, spot.balance)
        .map_err(|error| valuation_error(&format!("{error:?}")))?;
    let discounted = retained_bps
        .apply_to_quote_lots(notional)
        .ok_or_else(|| valuation_error("discounted valuation overflows u64 quote lots"))?;

    Ok(SpotCollateralMargin {
        asset_index: spot.asset_index,
        symbol: spot.symbol.clone(),
        pricing_market_symbol: spot.perp_symbol.clone(),
        balance: spot.balance,
        native_units_per_base_lot,
        retained_bps,
        notional,
        discounted,
    })
}

/// A trader's portfolio with computed margin and PnL across all markets.
/// Includes per-market breakdown and aggregated totals.
#[derive(Default, Debug, Clone, PartialEq, Eq)]
pub struct TraderPortfolioMargin {
    pub authority: Pubkey,
    pub trader_pda_index: u8,
    pub trader_subaccount_index: u8,

    pub quote_lot_collateral: SignedQuoteLots,
    /// Reserve excluded from USDC withdrawals and swaps.
    pub locked_deposit_remaining: QuoteLots,
    /// Valued spot collateral per asset, mirroring phoenix-state's
    /// `TraderPortfolioMargin`.
    pub spot_collaterals: Vec<SpotCollateralMargin>,

    pub margin: Margin,
    pub positions: HashMap<String, MarketMargin>,
    pub stop_losses: Vec<StopLossInfo>,
}

impl TraderPortfolioMargin {
    pub fn effective_collateral(&self) -> SignedQuoteLots {
        self.quote_lot_collateral
            + self.margin.discounted_unrealized_pnl
            + self.margin.unsettled_funding
            + SignedQuoteLots::new(self.discounted_spot_collateral().as_inner() as i64)
    }

    /// Quote-side effective collateral for the withdrawal action: quote
    /// collateral plus unrealized PnL discounted at the withdrawal risk factor
    /// plus unsettled funding, excluding spot collateral. Mirrors the on-chain
    /// `RiskView::effective_quote_collateral`: the most a quote withdrawal can
    /// pay out. Spot collateral still backs the margin side of a withdrawal;
    /// see [`Self::calculate_withdrawable_collateral`].
    pub fn effective_collateral_for_withdrawals(&self) -> SignedQuoteLots {
        self.quote_lot_collateral
            + self.margin.discounted_pnl_for_withdrawals
            + self.margin.unsettled_funding
    }

    /// Sum of discounted spot collateral values across assets.
    pub fn discounted_spot_collateral(&self) -> QuoteLots {
        self.spot_collaterals
            .iter()
            .fold(QuoteLots::ZERO, |acc, s| acc + s.discounted)
    }

    /// Sum of undiscounted spot collateral notionals across assets.
    pub fn spot_collateral_notional(&self) -> QuoteLots {
        self.spot_collaterals
            .iter()
            .fold(QuoteLots::ZERO, |acc, s| acc + s.notional)
    }

    pub fn portfolio_value(&self) -> SignedQuoteLots {
        self.quote_lot_collateral
            + self.margin.unrealized_pnl
            + self.margin.unsettled_funding
            + SignedQuoteLots::new(self.spot_collateral_notional().as_inner() as i64)
    }

    pub fn initial_margin(&self) -> QuoteLots {
        self.margin.initial_margin
    }

    pub fn risk_state(&self) -> Result<RiskState, MarginError> {
        let effective_collateral = self.effective_collateral();
        let margin_state = MarginState::new(self.margin.initial_margin, effective_collateral);
        margin_state.risk_state()
    }

    pub fn risk_tier(&self) -> Result<RiskTier, MarginError> {
        let effective_collateral = self.effective_collateral();
        self.margin.risk_tier(effective_collateral)
    }

    /// Projected liquidation prices per market with a nonzero position: the
    /// static boundary re-solved after the trader's own adverse-direction
    /// resting orders fill along the price path.
    ///
    /// These values are scenario estimates and are additive to, not
    /// replacements for, the static Hawkeye-compatible liquidation prices. Use
    /// them when a UI or integration needs to explain how resting
    /// position-side orders can change future risk; see
    /// [`projected_liquidation_price`] for the path model and limitations.
    pub fn projected_liquidation_prices(
        &self,
        provider: &impl PerpMetadataProvider,
    ) -> Result<HashMap<String, ProjectedLiquidation>, PhoenixStateError> {
        let mut prices = HashMap::new();
        for (symbol, market_margin) in &self.positions {
            let Some(position) = market_margin.position else {
                continue;
            };
            if position.base_lot_position == SignedBaseLots::ZERO {
                continue;
            }
            let perp_asset_metadata = provider.get_perp_metadata(symbol).ok_or_else(|| {
                PhoenixStateError::MarketNotFound {
                    symbol: symbol.clone(),
                    markets: provider.get_all_markets(),
                }
            })?;
            let visible_orders: Vec<LimitOrderSummary> = market_margin
                .limit_orders
                .iter()
                .map(|order| LimitOrderSummary {
                    side: order.side,
                    price_in_ticks: order.price,
                    base_lots_remaining: order.trade_size_remaining,
                    reduce_only: order.reduce_only,
                })
                .collect();
            let params = ProjectedLiquidationParams {
                position,
                limit_order_state: market_margin.limit_order_margin(),
                visible_orders: &visible_orders,
                collateral_balance: self.quote_lot_collateral,
                portfolio_unsettled_funding: self.margin.unsettled_funding,
                portfolio_discounted_unrealized_pnl: self.margin.discounted_unrealized_pnl,
                portfolio_maintenance_margin: self.margin.maintenance_margin,
                target_discounted_unrealized_pnl: market_margin.margin.discounted_unrealized_pnl,
                target_maintenance_margin: market_margin.margin.maintenance_margin,
                spot_collaterals: &self.spot_collaterals,
            };
            prices.insert(
                symbol.clone(),
                projected_liquidation_price(&params, perp_asset_metadata),
            );
        }
        Ok(prices)
    }

    /// Maximum balance of one spot collateral asset, in native units, that can
    /// be withdrawn while the withdrawal effective collateral
    /// ([`Self::effective_collateral_for_withdrawals`] plus discounted spot
    /// collateral) still covers the initial margin. See
    /// [`crate::spot_collateral::max_withdrawable_spot_collateral`].
    ///
    /// `params` selects the asset by `asset_index` and supplies its discount
    /// curve; `price` is the asset's current price per base lot (the pricing
    /// perp's index price or the asset's own oracle price). Returns zero when
    /// this portfolio holds none of the asset.
    pub fn max_withdrawable_spot_collateral(
        &self,
        params: &SpotCollateralParams,
        price: SpotPrice,
    ) -> Result<u64, SpotCollateralValuationError> {
        let Some(entry) = self
            .spot_collaterals
            .iter()
            .find(|entry| entry.asset_index == params.asset_index && entry.balance != 0)
        else {
            return Ok(0);
        };
        let (price, native_units_per_base_lot) = spot_collateral_price(
            params,
            price.ticks,
            price.tick_size,
            price.base_lot_decimals,
        )?;
        // Spot withdrawals and transfers are margin-checked with the
        // withdrawal uPnL discount, like `collateral_swap_margin_state`.
        let non_spot_effective_collateral = self
            .spot_collaterals
            .iter()
            .filter(|other| other.asset_index != params.asset_index)
            .try_fold(self.effective_collateral_for_withdrawals(), |acc, other| {
                let discounted = i64::try_from(other.discounted.as_inner()).ok()?;
                acc.checked_add(SignedQuoteLots::new(discounted))
            })
            .ok_or(SpotCollateralValuationError::Overflow)?;
        max_withdrawable_spot_collateral(
            non_spot_effective_collateral,
            self.margin.initial_margin,
            entry.balance,
            params,
            price,
            native_units_per_base_lot,
        )
    }

    /// Maximum quote collateral transferable from cross margin to an isolated
    /// subaccount in the same trader PDA, before applying the locked-deposit
    /// reserve. Mirrors `get_max_quote_withdrawable_amount`: the tighter of the
    /// margin bound (withdrawal effective collateral, spot included, minus the
    /// withdrawal initial margin for positions and open limit orders) and the
    /// payout bound (the positive part of
    /// [`Self::effective_collateral_for_withdrawals`], since spot collateral is
    /// never paid out as quote), clamped to zero.
    ///
    /// Withdrawals and transfers outside this scope must use
    /// [`Self::calculate_withdrawable_collateral`]. Child-to-parent sweeps
    /// additionally require the child to have no positions or orders.
    /// Swaps must preserve the locked reserve in the completed operation's
    /// withdrawal capacity, after both collateral legs.
    pub fn calculate_withdrawable_collateral_pre_lock(&self) -> Result<u64, MarginError> {
        let available_quote_collateral = self.effective_collateral_for_withdrawals();
        if available_quote_collateral <= SignedQuoteLots::ZERO {
            return Ok(0);
        }

        let available_collateral = available_quote_collateral
            .checked_add(self.discounted_spot_collateral().checked_as_signed()?)
            .ok_or(MarginError::Overflow)?;
        let total_margin_required = self
            .margin
            .initial_margin_for_withdrawals
            .checked_as_signed()?;

        Ok(available_collateral
            .saturating_sub(total_margin_required)
            .min(available_quote_collateral)
            .max(SignedQuoteLots::ZERO)
            .as_inner() as u64)
    }

    /// Maximum quote collateral withdrawable or transferable to
    /// another trader. Subtracts the locked deposit remaining once unsettled
    /// funding settles from the tighter of the margin and payout bounds,
    /// saturating at zero. The withdrawal settles funding before its margin
    /// check, and each market's funding loss consumes the lock.
    pub fn calculate_withdrawable_collateral(&self) -> Result<u64, MarginError> {
        // Settlement charges every market separately, so a credit in one
        // market does not offset a loss in another.
        let unsettled_funding_loss = self
            .positions
            .values()
            .filter(|market| market.margin.unsettled_funding < SignedQuoteLots::ZERO)
            .fold(QuoteLots::ZERO, |total, market| {
                total.saturating_add(market.margin.unsettled_funding.abs_as_unsigned())
            });
        let locked_deposit_remaining = self
            .locked_deposit_remaining
            .saturating_sub(unsettled_funding_loss);
        let max_withdrawable = self.calculate_withdrawable_collateral_pre_lock()?;
        Ok(max_withdrawable.saturating_sub(locked_deposit_remaining.as_inner()))
    }

    /// Maximum quote collateral withdrawable after subtracting the
    /// locked-deposit reserve. Alias of
    /// [`Self::calculate_withdrawable_collateral`].
    #[deprecated(
        note = "use `calculate_withdrawable_collateral` for withdrawals and transfers, or \
                `calculate_withdrawable_collateral_pre_lock` for cross-margin to isolated \
                transfers within the same trader PDA"
    )]
    pub fn calculate_transferable_collateral(&self) -> Result<u64, MarginError> {
        self.calculate_withdrawable_collateral()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::leverage_tiers::{LeverageTier, LeverageTiers};
    use crate::quantities::{
        BasisPoints, Constant, QuoteLotsPerBaseLotPerTick, SignedQuoteLotsI56,
        SignedQuoteLotsPerBaseLot,
    };

    const MICRO_USD: f64 = 1_000_000.0;
    const BASE_LOTS_PER_UNIT: f64 = 100.0;

    // SOL pricing market for spot collateral valuation: tick_size 10,
    // base_lot_decimals 3, mark 5000 ticks. One base lot = 1e6 lamports priced
    // at 5000 * 10 = 50_000 quote lots, so 1 SOL (1e9 lamports) = 50_000_000
    // quote lots ($50). Mirrors rise/ts margin-spot-collateral.test.ts.
    fn sol_spot_pricing_market() -> HashMap<String, PerpAssetMetadata> {
        let tier = LeverageTier {
            upper_bound_size: BaseLots::new(1_000_000_000),
            max_leverage: Constant::new(10),
            limit_order_risk_factor: BasisPoints::new(5_000),
        };
        let metadata = PerpAssetMetadata::new(
            "SOL".to_string(),
            1,
            3,
            Ticks::new(5_000),
            QuoteLotsPerBaseLotPerTick::new(10),
            LeverageTiers::new_unchecked([tier; 4]),
            [5_000, 10_000, 10_000],
            5_000,
            10_000,
            10_000,
        );
        HashMap::from([("SOL".to_string(), metadata)])
    }

    fn sol_spot_input(balance: u64) -> SpotCollateralInput {
        SpotCollateralInput {
            asset_index: 4294901760,
            symbol: "SOL".to_string(),
            perp_symbol: Some("SOL".to_string()),
            // The SOL market's scale: one base lot = 1e6 lamports at 5000 * 10.
            price: Some(SpotPrice {
                ticks: Ticks::new(5_000),
                tick_size: QuoteLotsPerBaseLotPerTick::new(10),
                base_lot_decimals: 3,
            }),
            balance,
            decimals: 9,
            max_global_balance: 10_000_000_000, // 10 SOL
            min_margin_discount_bps: 500,
            max_margin_discount_bps: 2_000,
        }
    }

    #[test]
    fn portfolio_value_includes_unsettled_funding() {
        let mut margin = TraderPortfolioMargin::default();
        margin.quote_lot_collateral = SignedQuoteLots::new(100);
        margin.margin.unrealized_pnl = SignedQuoteLots::new(20);
        for funding in [-10, 10] {
            margin.margin.unsettled_funding = SignedQuoteLots::new(funding);
            assert_eq!(
                margin.portfolio_value(),
                SignedQuoteLots::new(120 + funding)
            );
        }
    }

    #[test]
    fn spot_collateral_without_price_is_worth_zero() {
        let markets = sol_spot_pricing_market();
        let mut missing = sol_spot_input(1_000_000_000);
        missing.price = None;
        let mut unset = sol_spot_input(1_000_000_000);
        unset.price.as_mut().unwrap().ticks = Ticks::ZERO;
        for spot in [missing, unset] {
            let portfolio = TraderPortfolio::builder().spot_collateral(spot).build();
            let margin = portfolio.compute_margin(&markets).unwrap();
            assert_eq!(margin.spot_collaterals[0].balance, 1_000_000_000);
            assert_eq!(margin.spot_collaterals[0].notional, QuoteLots::ZERO);
        }
        // Valued at the supplied price, not the pricing market's mark price.
        let mut spot = sol_spot_input(1_000_000_000);
        spot.price.as_mut().unwrap().ticks = Ticks::new(6_000);
        let portfolio = TraderPortfolio::builder().spot_collateral(spot).build();
        assert_eq!(
            portfolio.compute_margin(&markets).unwrap().spot_collaterals[0].notional,
            QuoteLots::new(60_000_000)
        );
    }

    #[test]
    fn spot_collateral_enters_effective_collateral_and_portfolio_value() {
        let markets = sol_spot_pricing_market();
        let portfolio = TraderPortfolio::builder()
            .quote_lot_collateral(SignedQuoteLots::new(1_000_000))
            .spot_collateral(sol_spot_input(2_000_000_000)) // 2 SOL
            .build();

        let margin = portfolio.compute_margin(&markets).unwrap();
        let spot = &margin.spot_collaterals[0];
        // notional: 2000 base lots * 50_000 = 100_000_000; retention at 2/10
        // of the cap: 9500 - 1500 * 2/10 = 9200 bps.
        assert_eq!(spot.notional, QuoteLots::new(100_000_000));
        assert_eq!(spot.discounted, QuoteLots::new(92_000_000));
        assert_eq!(margin.portfolio_value(), SignedQuoteLots::new(101_000_000));
        assert_eq!(
            margin.effective_collateral(),
            SignedQuoteLots::new(93_000_000)
        );
        // Spot stays out of the quote-side withdrawal collateral (the payout
        // cap); it still backs the withdrawal margin bound.
        assert_eq!(
            margin.effective_collateral_for_withdrawals(),
            SignedQuoteLots::new(1_000_000)
        );
    }

    #[test]
    fn spot_collateral_values_dust_with_truncating_division() {
        let markets = sol_spot_pricing_market();
        let portfolio = TraderPortfolio::builder()
            // 1.5 SOL + 500 lamports of dust.
            .spot_collateral(sol_spot_input(1_500_000_500))
            .build();

        let margin = portfolio.compute_margin(&markets).unwrap();
        // 1500 base lots * 50_000 + floor(500 * 50_000 / 1e6) = 75_000_025.
        assert_eq!(
            margin.spot_collaterals[0].notional,
            QuoteLots::new(75_000_025)
        );
    }

    #[test]
    fn spot_collateral_discount_hits_curve_endpoints() {
        let markets = sol_spot_pricing_market();

        let at_cap = TraderPortfolio::builder()
            .spot_collateral(sol_spot_input(10_000_000_000))
            .build()
            .compute_margin(&markets)
            .unwrap();
        // 10 SOL notional 500_000_000, retention at the cap = 8000 bps.
        assert_eq!(
            at_cap.spot_collaterals[0].discounted,
            QuoteLots::new(400_000_000)
        );

        let empty = TraderPortfolio::builder()
            .spot_collateral(sol_spot_input(0))
            .build()
            .compute_margin(&markets)
            .unwrap();
        assert_eq!(empty.spot_collaterals[0].notional, QuoteLots::ZERO);
        assert_eq!(empty.spot_collaterals[0].discounted, QuoteLots::ZERO);
    }

    #[test]
    fn liquidation_price_reprices_spot_collateral_at_candidate_ticks() {
        let markets = sol_spot_pricing_market();
        let portfolio = TraderPortfolio::builder()
            .quote_lot_collateral(SignedQuoteLots::new(-20_000_000))
            .spot_collateral(sol_spot_input(2_000_000_000))
            .position(
                "SOL",
                TraderPosition {
                    base_lot_position: SignedBaseLots::new(1_000),
                    virtual_quote_lot_position: SignedQuoteLots::new(-50_000_000),
                    cumulative_funding_snapshot: SignedQuoteLotsPerBaseLot::ZERO,
                    position_sequence_number: Default::default(),
                    accumulated_funding_for_active_position: SignedQuoteLotsI56::default(),
                },
            )
            .build();

        let margin = portfolio.compute_margin(&markets).unwrap();
        let price = liquidation_prices_for_margin(&margin, &markets).unwrap()["SOL"].unwrap();

        assert!(
            (25.0..26.0).contains(&price),
            "unexpected boundary: {price}"
        );

        let projected = margin.projected_liquidation_prices(&markets).unwrap();
        let projected_ticks = projected["SOL"].liquidation_price_ticks.unwrap();
        assert!(
            (2_500..2_600).contains(&projected_ticks.as_inner()),
            "unexpected projected boundary: {projected_ticks:?}"
        );
    }

    fn quote_lots(usd: f64) -> SignedQuoteLots {
        SignedQuoteLots::new((usd * MICRO_USD).round() as i64)
    }

    fn price_ticks(price_usd: f64) -> Ticks {
        Ticks::new(((price_usd * MICRO_USD) / BASE_LOTS_PER_UNIT).round() as u64)
    }

    fn price_ticks_with_params(price_usd: f64, tick_size: u64, base_lot_decimals: u32) -> Ticks {
        Ticks::new(
            ((price_usd * MICRO_USD) / (tick_size as f64 * 10_u64.pow(base_lot_decimals) as f64))
                .round() as u64,
        )
    }

    fn market(
        symbol: &str,
        asset_id: u64,
        mark_price_usd: f64,
        max_leverage: u64,
    ) -> PerpAssetMetadata {
        let tier = LeverageTier {
            upper_bound_size: BaseLots::new(1_000_000_000),
            max_leverage: Constant::new(max_leverage),
            limit_order_risk_factor: BasisPoints::new(5_000),
        };
        PerpAssetMetadata::new(
            symbol.to_string(),
            asset_id,
            2,
            price_ticks(mark_price_usd),
            QuoteLotsPerBaseLotPerTick::new(1),
            LeverageTiers::new_unchecked([tier; 4]),
            [5_000, 10_000, 10_000],
            5_000,
            10_000,
            10_000,
        )
    }

    fn snapshot_market(
        symbol: &str,
        asset_id: u64,
        mark_price_usd: f64,
        upper_bound_size: u64,
    ) -> PerpAssetMetadata {
        let tier = LeverageTier {
            upper_bound_size: BaseLots::new(upper_bound_size),
            max_leverage: Constant::new(10),
            limit_order_risk_factor: BasisPoints::new(10_000),
        };
        PerpAssetMetadata::new(
            symbol.to_string(),
            asset_id,
            2,
            price_ticks_with_params(mark_price_usd, 10, 2),
            QuoteLotsPerBaseLotPerTick::new(10),
            LeverageTiers::new_unchecked([tier; 4]),
            [5_000, 10_000, 10_000],
            5_000,
            10_000,
            10_000,
        )
    }

    fn position(base_units: f64, virtual_quote_usd: f64) -> TraderPosition {
        TraderPosition {
            base_lot_position: SignedBaseLots::new((base_units * BASE_LOTS_PER_UNIT) as i64),
            virtual_quote_lot_position: quote_lots(virtual_quote_usd),
            cumulative_funding_snapshot: SignedQuoteLotsPerBaseLot::ZERO,
            position_sequence_number: Default::default(),
            accumulated_funding_for_active_position: SignedQuoteLotsI56::default(),
        }
    }

    fn limit_order(
        order_sequence_number: u64,
        side: Side,
        price_usd: f64,
        base_lots: u64,
        reduce_only: bool,
    ) -> LimitOrder {
        LimitOrder {
            price: price_ticks(price_usd),
            side,
            order_sequence_number,
            base_lot_size: BaseLots::new(base_lots),
            initial_trade_size: BaseLots::new(base_lots),
            reduce_only,
            is_stop_loss: false,
        }
    }

    /// ZEC market parameters and account state from
    /// `tools/margin-math-parity/fixtures/diff/snapshot_1783529040.wincode.zst`
    /// for authority `4nHxBXGUdoTG262JXfyH56G7vFaQgAPrauLfHQ8zTu2k`; see
    /// `tools/margin-math-parity/docs/liquidation-price-calculation.md`.
    fn snapshot_zec_metadata() -> PerpAssetMetadata {
        let tier = |upper_bound_size: u64, max_leverage: u64| LeverageTier {
            upper_bound_size: BaseLots::new(upper_bound_size),
            max_leverage: Constant::new(max_leverage),
            limit_order_risk_factor: BasisPoints::new(10_000),
        };
        PerpAssetMetadata::new(
            "ZEC".to_string(),
            10,
            2,
            Ticks::new(46_100),
            QuoteLotsPerBaseLotPerTick::new(100),
            LeverageTiers::new_unchecked([
                tier(1_250_657, 10),
                tier(1_250_658, 1),
                tier(1_250_659, 1),
                tier(1_250_660, 1),
            ]),
            [5_000, 2_000, 1_000],
            7_500,
            10_000,
            100,
        )
    }

    #[test]
    fn projected_liquidation_price_fills_passive_bids_before_boundary() {
        let metadata = snapshot_zec_metadata();
        let position = TraderPosition {
            base_lot_position: SignedBaseLots::new(1_500),
            virtual_quote_lot_position: SignedQuoteLots::new(-6_811_070_900),
            cumulative_funding_snapshot: SignedQuoteLotsPerBaseLot::ZERO,
            position_sequence_number: Default::default(),
            accumulated_funding_for_active_position: SignedQuoteLotsI56::default(),
        };
        let visible_orders = [
            LimitOrderSummary {
                side: Side::Bid,
                price_in_ticks: Ticks::new(44_485),
                base_lots_remaining: BaseLots::new(500),
                reduce_only: false,
            },
            LimitOrderSummary {
                side: Side::Bid,
                price_in_ticks: Ticks::new(42_322),
                base_lots_remaining: BaseLots::new(5_045),
                reduce_only: false,
            },
        ];
        // Both bids are passive at the snapshot mark, so rebuilding relative
        // to the mark reproduces the canonical zero-sentinel state.
        let limit_order_state = rebuild_limit_order_state(
            &visible_orders,
            &[false, false],
            position.base_lot_position,
            Ticks::new(46_100),
        );

        let params = ProjectedLiquidationParams {
            position,
            limit_order_state,
            visible_orders: &visible_orders,
            collateral_balance: SignedQuoteLots::new(4_358_740_700),
            portfolio_unsettled_funding: SignedQuoteLots::ZERO,
            portfolio_discounted_unrealized_pnl: SignedQuoteLots::new(103_929_100),
            portfolio_maintenance_margin: QuoteLots::new(1_819_093_750),
            target_discounted_unrealized_pnl: SignedQuoteLots::new(103_929_100),
            target_maintenance_margin: QuoteLots::new(1_623_872_500),
            spot_collaterals: &[],
        };
        let result = projected_liquidation_price(&params, &metadata);

        assert_eq!(
            result.fills,
            vec![
                ProjectedLiquidationFill {
                    side: Side::Bid,
                    price_in_ticks: Ticks::new(44_485),
                    base_lots: BaseLots::new(500),
                },
                ProjectedLiquidationFill {
                    side: Side::Bid,
                    price_in_ticks: Ticks::new(42_322),
                    base_lots: BaseLots::new(5_045),
                },
            ]
        );
        assert_eq!(result.liquidation_price_ticks, Some(Ticks::new(39_181)));
    }

    fn limit_order_ticks(
        order_sequence_number: u64,
        side: Side,
        price_ticks: u64,
        base_lots: u64,
    ) -> LimitOrder {
        LimitOrder {
            price: Ticks::new(price_ticks),
            side,
            order_sequence_number,
            base_lot_size: BaseLots::new(base_lots),
            initial_trade_size: BaseLots::new(base_lots),
            reduce_only: false,
            is_stop_loss: false,
        }
    }

    fn stop_loss(asset_id: u64) -> StopLossInfo {
        StopLossInfo {
            funder_key: Default::default(),
            trader_key: Default::default(),
            asset_id,
            trigger_price: price_ticks(90.0),
            execution_price: price_ticks(89.0),
            slot: 0,
            order_kind: StopLossOrderKind::Limit,
            position_sequence_number: 0,
            execution_direction: Direction::LessThan,
            trade_side: Side::Ask,
        }
    }

    fn assert_close(actual: f64, expected: f64) {
        assert!(
            (actual - expected).abs() < 1e-6,
            "expected {actual} to be close to {expected}"
        );
    }

    #[test]
    fn liquidation_price_discounts_target_market_positive_upnl() {
        let long = calculate_liquidation_price_usd(CalculateLiquidationPriceUsdInput {
            position_size: 1.0,
            entry_price_usd: 100.0,
            leverage: 10.0,
            maintenance_margin_bps: 500.0,
            upnl_risk_factor_bps: 5_000.0,
            collateral_usd: 100.0,
            other_asset_unrealized_pnl_usd: -100.0,
            other_asset_maintenance_margin_usd: 0.0,
            allow_non_positive: false,
        })
        .unwrap();
        let short = calculate_liquidation_price_usd(CalculateLiquidationPriceUsdInput {
            position_size: -1.0,
            entry_price_usd: 100.0,
            leverage: 10.0,
            maintenance_margin_bps: 500.0,
            upnl_risk_factor_bps: 5_000.0,
            collateral_usd: 0.0,
            other_asset_unrealized_pnl_usd: -10.0,
            other_asset_maintenance_margin_usd: 0.0,
            allow_non_positive: false,
        })
        .unwrap();

        assert_close(long, 101.01010101010101);
        assert_close(short, 79.20792079207921);
    }

    #[test]
    fn liquidation_price_matches_provided_hype_account_with_target_and_other_market_orders() {
        let provider = HashMap::from([
            (
                "HYPE".to_string(),
                snapshot_market("HYPE", 4, 71.9, 4_000_000),
            ),
            (
                "ZEC".to_string(),
                snapshot_market("ZEC", 10, 506.16, 1_250_657),
            ),
        ]);
        let hype_position = TraderPosition {
            base_lot_position: SignedBaseLots::new(12_488),
            virtual_quote_lot_position: SignedQuoteLots::new(-8_915_750_122),
            cumulative_funding_snapshot: SignedQuoteLotsPerBaseLot::ZERO,
            position_sequence_number: Default::default(),
            accumulated_funding_for_active_position: SignedQuoteLotsI56::default(),
        };
        let portfolio = TraderPortfolio::builder()
            .quote_lot_collateral(SignedQuoteLots::new(4_559_664_733))
            .position("HYPE", hype_position)
            .limit_orders(
                "HYPE",
                vec![limit_order_ticks(
                    18_446_744_073_683_662_222,
                    Side::Bid,
                    70_400,
                    1_500,
                )],
            )
            .limit_orders(
                "ZEC",
                vec![
                    limit_order_ticks(18_446_744_073_709_527_386, Side::Bid, 47_900, 1_035),
                    limit_order_ticks(18_446_744_073_709_527_387, Side::Bid, 48_700, 1_035),
                ],
            )
            .build();

        let margin = portfolio.compute_margin(&provider).unwrap();
        let prices = liquidation_prices_for_margin(&margin, &provider).unwrap();

        assert_close(prices["HYPE"].unwrap(), 43.13);
    }

    #[test]
    fn liquidation_price_returns_current_mark_when_already_liquidatable() {
        let provider = HashMap::from([("SOL-PERP".to_string(), market("SOL-PERP", 1, 100.0, 25))]);
        let portfolio = TraderPortfolio::builder()
            .quote_lot_collateral(SignedQuoteLots::ZERO)
            .position("SOL-PERP", position(1.0, -100.0))
            .build();

        let margin = portfolio.compute_margin(&provider).unwrap();
        let prices = liquidation_prices_for_margin(&margin, &provider).unwrap();

        assert_close(prices["SOL-PERP"].unwrap(), 100.0);

        let short_portfolio = TraderPortfolio::builder()
            .quote_lot_collateral(SignedQuoteLots::ZERO)
            .position("SOL-PERP", position(-1.0, 100.0))
            .build();
        let short_margin = short_portfolio.compute_margin(&provider).unwrap();
        let short_prices = liquidation_prices_for_margin(&short_margin, &provider).unwrap();

        assert_close(short_prices["SOL-PERP"].unwrap(), 100.0);
    }

    #[test]
    fn transferable_collateral_uses_withdrawal_effective_collateral_without_positions() {
        let margin = TraderPortfolioMargin {
            quote_lot_collateral: SignedQuoteLots::new(100),
            margin: Margin {
                discounted_pnl_for_withdrawals: SignedQuoteLots::new(-25),
                unsettled_funding: SignedQuoteLots::new(5),
                ..Margin::default()
            },
            ..TraderPortfolioMargin::default()
        };

        assert_eq!(
            margin.calculate_withdrawable_collateral_pre_lock().unwrap(),
            80
        );
    }

    #[test]
    fn transferable_collateral_uses_withdrawal_effective_collateral_with_margin() {
        let margin = TraderPortfolioMargin {
            quote_lot_collateral: SignedQuoteLots::new(100),
            margin: Margin {
                initial_margin_for_withdrawals: QuoteLots::new(35),
                discounted_pnl_for_withdrawals: SignedQuoteLots::new(-25),
                unsettled_funding: SignedQuoteLots::new(5),
                ..Margin::default()
            },
            positions: HashMap::from([(
                "SOL".to_string(),
                MarketMargin {
                    position: None,
                    limit_orders: Vec::new(),
                    margin: Margin::default(),
                },
            )]),
            ..TraderPortfolioMargin::default()
        };

        assert_eq!(
            margin.calculate_withdrawable_collateral_pre_lock().unwrap(),
            45
        );
    }

    /// A spot withdrawal is margin-checked with the withdrawal uPnL discount.
    /// Valuing it with the trading discount would let the whole balance out
    /// although only half of it is withdrawable on-chain.
    #[test]
    fn max_withdrawable_spot_collateral_uses_withdrawal_upnl() {
        // Flat 10% discount: 1 SOL is 50_000_000 notional, 45_000_000
        // discounted.
        let params = SpotCollateralParams {
            asset_index: 4294901760,
            symbol: "SOL".to_string(),
            pricing: SpotCollateralPricing::Perp {
                symbol: "SOL".to_string(),
            },
            decimals: 9,
            max_per_trader_balance: u64::MAX,
            max_global_balance: 1_000_000_000_000,
            curr_global_balance: 0,
            min_margin_discount: crate::quantities::BasisPoints::new(1_000),
            max_margin_discount: crate::quantities::BasisPoints::new(1_000),
        };
        let margin = TraderPortfolioMargin {
            spot_collaterals: vec![SpotCollateralMargin {
                asset_index: 4294901760,
                symbol: "SOL".to_string(),
                pricing_market_symbol: Some("SOL".to_string()),
                balance: 2_000_000_000,
                native_units_per_base_lot: 1_000_000,
                retained_bps: crate::quantities::BasisPoints::new(9_000),
                notional: QuoteLots::new(100_000_000),
                discounted: QuoteLots::new(90_000_000),
            }],
            margin: Margin {
                initial_margin: QuoteLots::new(50_000_000),
                // Trading uPnL alone would cover the initial margin.
                discounted_unrealized_pnl: SignedQuoteLots::new(50_000_000),
                discounted_pnl_for_withdrawals: SignedQuoteLots::new(5_000_000),
                ..Margin::default()
            },
            ..TraderPortfolioMargin::default()
        };
        let price = SpotPrice {
            ticks: Ticks::new(5_000),
            tick_size: QuoteLotsPerBaseLotPerTick::new(10),
            base_lot_decimals: 3,
        };

        // 5_000_000 withdrawal uPnL needs 1 SOL (45_000_000) retained.
        assert_eq!(
            margin
                .max_withdrawable_spot_collateral(&params, price)
                .unwrap(),
            1_000_000_000
        );
    }

    /// Mirrors the on-chain `get_max_quote_withdrawable_amount`: spot
    /// collateral backs the withdrawal margin, but the payout is capped at the
    /// positive quote-side collateral.
    #[test]
    fn transferable_collateral_takes_the_tighter_of_margin_and_quote_bounds() {
        let with_spot =
            |quote: i64, spot: u64, initial_margin_for_withdrawals: u64| TraderPortfolioMargin {
                quote_lot_collateral: SignedQuoteLots::new(quote),
                spot_collaterals: vec![SpotCollateralMargin {
                    asset_index: 0,
                    symbol: "SOL".to_string(),
                    pricing_market_symbol: Some("SOL-PERP".to_string()),
                    balance: 1_000_000_000,
                    native_units_per_base_lot: 10_000_000,
                    retained_bps: crate::quantities::BasisPoints::new(9_500),
                    notional: QuoteLots::new(spot),
                    discounted: QuoteLots::new(spot),
                }],
                margin: Margin {
                    initial_margin_for_withdrawals: QuoteLots::new(initial_margin_for_withdrawals),
                    ..Margin::default()
                },
                ..TraderPortfolioMargin::default()
            };

        // Margin 120 exceeds the quote balance but spot carries it: previously
        // nothing, now the margin bound 100 + 40 - 120.
        assert_eq!(
            with_spot(100, 40, 120)
                .calculate_withdrawable_collateral_pre_lock()
                .unwrap(),
            20
        );
        // Margin 30 is slack: the payout bound (the quote balance) applies.
        assert_eq!(
            with_spot(100, 40, 30)
                .calculate_withdrawable_collateral_pre_lock()
                .unwrap(),
            100
        );
        // Even the spot does not cover the margin.
        assert_eq!(
            with_spot(100, 40, 200)
                .calculate_withdrawable_collateral_pre_lock()
                .unwrap(),
            0
        );
        // A negative quote balance is never withdrawable against spot.
        assert_eq!(
            with_spot(-10, 40, 0)
                .calculate_withdrawable_collateral_pre_lock()
                .unwrap(),
            0
        );
    }

    #[test]
    fn withdrawal_post_settlement_lock_is_subtracted_after_pnl_funding_and_margin() {
        // cash, remaining lock, discounted PnL, funding, pre-lock bound, payout
        for (cash, locked, pnl, funding, transferable, withdrawable) in [
            (100, 50, 50, 0, 140, 90),
            (100, 50, 25, 0, 115, 65),
            (100, 50, -60, 0, 30, 0),
            (50, 50, 50, 0, 90, 40),
            (40, 50, 50, 0, 80, 30),
            (-10, 50, 100, 0, 80, 30),
            (100, 0, 50, 0, 140, 140),
            (-10, 0, 100, 0, 80, 80),
            (100, 30, 50, 0, 140, 110),
            (100, 50, 0, 50, 140, 90),
            // Settling a funding loss consumes the lock before the check.
            (100, 50, 0, -60, 30, 30),
            (100, 50, 0, -20, 70, 40),
            (45, 30, 0, -10, 25, 5),
            (1000, 0, -600, 0, 390, 390),
            (1000, 100, -600, 0, 390, 290),
            (100, 150, 0, 0, 90, 0),
        ] {
            let margin = TraderPortfolioMargin {
                quote_lot_collateral: SignedQuoteLots::new(cash),
                locked_deposit_remaining: QuoteLots::new(locked),
                margin: Margin {
                    discounted_pnl_for_withdrawals: SignedQuoteLots::new(pnl),
                    unsettled_funding: SignedQuoteLots::new(funding),
                    initial_margin_for_withdrawals: QuoteLots::new(10),
                    ..Default::default()
                },
                positions: HashMap::from([(
                    "SOL".to_string(),
                    market_with_unsettled_funding(funding),
                )]),
                ..Default::default()
            };
            assert_eq!(
                margin.calculate_withdrawable_collateral_pre_lock().unwrap(),
                transferable
            );
            assert_eq!(
                margin.calculate_withdrawable_collateral().unwrap(),
                withdrawable
            );
        }
    }

    fn market_with_unsettled_funding(funding: i64) -> MarketMargin {
        MarketMargin {
            position: None,
            limit_orders: vec![],
            margin: Margin {
                unsettled_funding: SignedQuoteLots::new(funding),
                ..Default::default()
            },
        }
    }

    #[test]
    fn each_market_funding_loss_consumes_the_lock_without_netting() {
        // Net funding is zero, so the pre-lock bound is 100 - 20 = 80. The
        // SOL loss still consumes 20 of the lock and the ETH credit restores
        // none.
        let margin = TraderPortfolioMargin {
            quote_lot_collateral: SignedQuoteLots::new(100),
            locked_deposit_remaining: QuoteLots::new(50),
            margin: Margin {
                initial_margin_for_withdrawals: QuoteLots::new(20),
                ..Default::default()
            },
            positions: HashMap::from([
                ("SOL".to_string(), market_with_unsettled_funding(-20)),
                ("ETH".to_string(), market_with_unsettled_funding(20)),
            ]),
            ..Default::default()
        };
        assert_eq!(
            margin.calculate_withdrawable_collateral_pre_lock().unwrap(),
            80
        );
        assert_eq!(margin.calculate_withdrawable_collateral().unwrap(), 50);
    }

    #[test]
    fn locked_reserve_is_subtracted_after_withdrawal_margin() {
        let mut portfolio = TraderPortfolio::builder()
            .quote_lot_collateral(SignedQuoteLots::new(100))
            .locked_deposit_remaining(QuoteLots::new(30))
            .build();
        let mut margin = portfolio.compute_margin(&HashMap::new()).unwrap();
        assert_eq!(margin.effective_collateral(), SignedQuoteLots::new(100));
        assert_eq!(
            margin.calculate_withdrawable_collateral_pre_lock().unwrap(),
            100
        );
        assert_eq!(margin.calculate_withdrawable_collateral().unwrap(), 70);
        margin.margin.initial_margin_for_withdrawals = QuoteLots::new(80);
        assert_eq!(
            margin.calculate_withdrawable_collateral_pre_lock().unwrap(),
            20
        );
        assert_eq!(margin.calculate_withdrawable_collateral().unwrap(), 0);
        portfolio.locked_deposit_remaining = QuoteLots::new(200);
        let margin = portfolio.compute_margin(&HashMap::new()).unwrap();
        assert_eq!(
            margin.calculate_withdrawable_collateral_pre_lock().unwrap(),
            100
        );
        assert_eq!(margin.calculate_withdrawable_collateral().unwrap(), 0);
    }

    #[test]
    fn simulate_position_fill_increases_cross_position() {
        let provider = HashMap::from([("SOL-PERP".to_string(), market("SOL-PERP", 1, 200.0, 50))]);
        let portfolio = TraderPortfolio::builder()
            .quote_lot_collateral(quote_lots(100.0))
            .position("SOL-PERP", position(1.0, -100.0))
            .build();

        let result = portfolio
            .simulate_position_fill(
                SimulatePositionFillParams {
                    symbol: "SOL-PERP",
                    side: Side::Bid,
                    base_lots: BaseLots::new(100),
                    price_ticks: price_ticks(200.0),
                    fee_quote_lots: None,
                    margin_mode: MarginSimulationMode::Cross,
                    isolated_collateral: None,
                },
                &provider,
            )
            .unwrap();
        let projected_position = result.projected_position.unwrap();

        assert_eq!(result.realized_pnl, SignedQuoteLots::ZERO);
        assert_eq!(
            projected_position.base_lot_position,
            SignedBaseLots::new(200)
        );
        assert_eq!(
            projected_position.virtual_quote_lot_position,
            quote_lots(-300.0)
        );
        assert_eq!(result.margin.quote_lot_collateral, quote_lots(100.0));
        assert_close(result.liquidation_price_usd.unwrap(), 101.0101);
    }

    #[test]
    fn simulate_position_fill_consumes_lock_with_losses_and_fees() {
        // price, fee, collateral after, lock after, withdrawable after
        for (price, fee, collateral, lock, withdrawable) in [
            (70.0, 0.0, 70.0, 20.0, 50.0),
            (70.0, 5.0, 65.0, 15.0, 50.0),
            (130.0, 5.0, 125.0, 45.0, 80.0),
        ] {
            let provider =
                HashMap::from([("SOL-PERP".to_string(), market("SOL-PERP", 1, price, 50))]);
            let portfolio = TraderPortfolio::builder()
                .quote_lot_collateral(quote_lots(100.0))
                .locked_deposit_remaining(quote_lots(50.0).abs_as_unsigned())
                .position("SOL-PERP", position(1.0, -100.0))
                .build();

            let result = portfolio
                .simulate_position_fill(
                    SimulatePositionFillParams {
                        symbol: "SOL-PERP",
                        side: Side::Ask,
                        base_lots: BaseLots::new(100),
                        price_ticks: price_ticks(price),
                        fee_quote_lots: Some(quote_lots(fee).abs_as_unsigned()),
                        margin_mode: MarginSimulationMode::Cross,
                        isolated_collateral: None,
                    },
                    &provider,
                )
                .unwrap();

            assert!(result.projected_position.is_none());
            assert_eq!(result.margin.quote_lot_collateral, quote_lots(collateral));
            assert_eq!(
                result.margin.locked_deposit_remaining,
                quote_lots(lock).abs_as_unsigned()
            );
            assert_eq!(
                result.margin.calculate_withdrawable_collateral().unwrap(),
                quote_lots(withdrawable).as_inner() as u64
            );
        }
    }

    #[test]
    fn simulate_position_fill_flips_position_and_realizes_pnl() {
        let provider = HashMap::from([("SOL-PERP".to_string(), market("SOL-PERP", 1, 120.0, 50))]);
        let portfolio = TraderPortfolio::builder()
            .quote_lot_collateral(quote_lots(100.0))
            .position("SOL-PERP", position(2.0, -200.0))
            .build();

        let result = portfolio
            .simulate_position_fill(
                SimulatePositionFillParams {
                    symbol: "SOL-PERP",
                    side: Side::Ask,
                    base_lots: BaseLots::new(300),
                    price_ticks: price_ticks(120.0),
                    fee_quote_lots: None,
                    margin_mode: MarginSimulationMode::Cross,
                    isolated_collateral: None,
                },
                &provider,
            )
            .unwrap();
        let projected_position = result.projected_position.unwrap();

        assert_eq!(result.realized_pnl, quote_lots(40.0));
        assert_eq!(result.margin.quote_lot_collateral, quote_lots(140.0));
        assert_eq!(
            projected_position.base_lot_position,
            SignedBaseLots::new(-100)
        );
        assert_eq!(
            projected_position.virtual_quote_lot_position,
            quote_lots(120.0)
        );
        assert_close(result.liquidation_price_usd.unwrap(), 257.4258);
    }

    #[test]
    fn simulate_position_fill_deducts_fee_from_projected_collateral() {
        let provider = HashMap::from([("SOL-PERP".to_string(), market("SOL-PERP", 1, 120.0, 50))]);
        let portfolio = TraderPortfolio::builder()
            .quote_lot_collateral(quote_lots(100.0))
            .position("SOL-PERP", position(2.0, -200.0))
            .build();

        let result = portfolio
            .simulate_position_fill(
                SimulatePositionFillParams {
                    symbol: "SOL-PERP",
                    side: Side::Ask,
                    base_lots: BaseLots::new(300),
                    price_ticks: price_ticks(120.0),
                    fee_quote_lots: Some(QuoteLots::new(1_000_000)),
                    margin_mode: MarginSimulationMode::Cross,
                    isolated_collateral: None,
                },
                &provider,
            )
            .unwrap();

        assert_eq!(result.realized_pnl, quote_lots(40.0));
        assert_eq!(result.fee, QuoteLots::new(1_000_000));
        assert_eq!(result.margin.quote_lot_collateral, quote_lots(139.0));
    }

    #[test]
    fn simulate_position_fill_detaches_stop_losses_when_position_flips() {
        let provider = HashMap::from([("SOL-PERP".to_string(), market("SOL-PERP", 1, 120.0, 50))]);
        let portfolio = TraderPortfolio::builder()
            .quote_lot_collateral(quote_lots(100.0))
            .position("SOL-PERP", position(2.0, -200.0))
            .stop_loss(stop_loss(1))
            .build();

        let result = portfolio
            .simulate_position_fill(
                SimulatePositionFillParams {
                    symbol: "SOL-PERP",
                    side: Side::Ask,
                    base_lots: BaseLots::new(300),
                    price_ticks: price_ticks(120.0),
                    fee_quote_lots: None,
                    margin_mode: MarginSimulationMode::Cross,
                    isolated_collateral: None,
                },
                &provider,
            )
            .unwrap();

        assert!(result.projected_position.is_some());
        assert!(result.projected_portfolio.stop_losses.is_empty());
    }

    #[test]
    fn simulate_position_fill_settles_current_funding_into_projected_collateral() {
        let mut sol = market("SOL-PERP", 1, 120.0, 50);
        sol.cumulative_funding_rate = SignedQuoteLotsPerBaseLot::new(50_000);
        let provider = HashMap::from([("SOL-PERP".to_string(), sol)]);
        let portfolio = TraderPortfolio::builder()
            .quote_lot_collateral(quote_lots(100.0))
            .position("SOL-PERP", position(1.0, -100.0))
            .build();

        let result = portfolio
            .simulate_position_fill(
                SimulatePositionFillParams {
                    symbol: "SOL-PERP",
                    side: Side::Ask,
                    base_lots: BaseLots::new(100),
                    price_ticks: price_ticks(120.0),
                    fee_quote_lots: None,
                    margin_mode: MarginSimulationMode::Cross,
                    isolated_collateral: None,
                },
                &provider,
            )
            .unwrap();

        assert_eq!(result.realized_pnl, quote_lots(20.0));
        assert!(result.projected_position.is_none());
        assert_eq!(result.margin.quote_lot_collateral, quote_lots(115.0));
        assert_eq!(
            result.margin.margin.unsettled_funding,
            SignedQuoteLots::ZERO
        );
        assert!(result.liquidation_price_usd.is_none());
    }

    #[test]
    fn simulate_position_fill_isolated_excludes_other_markets() {
        let provider = HashMap::from([
            ("SOL-PERP".to_string(), market("SOL-PERP", 1, 100.0, 50)),
            ("ETH-PERP".to_string(), market("ETH-PERP", 2, 100.0, 10)),
        ]);
        let portfolio = TraderPortfolio::builder()
            .quote_lot_collateral(quote_lots(100.0))
            .position("SOL-PERP", position(1.0, -100.0))
            .position("ETH-PERP", position(10.0, -1050.0))
            .build();

        let cross = portfolio
            .simulate_position_fill(
                SimulatePositionFillParams {
                    symbol: "SOL-PERP",
                    side: Side::Bid,
                    base_lots: BaseLots::new(100),
                    price_ticks: price_ticks(100.0),
                    fee_quote_lots: None,
                    margin_mode: MarginSimulationMode::Cross,
                    isolated_collateral: None,
                },
                &provider,
            )
            .unwrap();
        let isolated = portfolio
            .simulate_position_fill(
                SimulatePositionFillParams {
                    symbol: "SOL-PERP",
                    side: Side::Bid,
                    base_lots: BaseLots::new(100),
                    price_ticks: price_ticks(100.0),
                    fee_quote_lots: None,
                    margin_mode: MarginSimulationMode::Isolated,
                    isolated_collateral: Some(quote_lots(100.0)),
                },
                &provider,
            )
            .unwrap();

        assert!(cross.margin.positions.contains_key("ETH-PERP"));
        assert!(!isolated.margin.positions.contains_key("ETH-PERP"));
        assert_eq!(isolated.margin.quote_lot_collateral, quote_lots(100.0));
        assert!(cross.liquidation_price_usd.unwrap() > isolated.liquidation_price_usd.unwrap());
        assert_close(isolated.liquidation_price_usd.unwrap(), 50.505);
    }

    #[test]
    fn simulate_margin_cancel_order_removes_margin_requirement() {
        let provider = HashMap::from([("SOL-PERP".to_string(), market("SOL-PERP", 1, 100.0, 50))]);
        let portfolio = TraderPortfolio::builder()
            .quote_lot_collateral(quote_lots(1_000.0))
            .limit_orders(
                "SOL-PERP",
                vec![limit_order(10, Side::Bid, 100.0, 100, false)],
            )
            .build();

        let result = portfolio
            .simulate_margin(
                SimulateMarginParams {
                    margin_mode: MarginSimulationMode::Cross,
                    isolated_symbol: None,
                    isolated_collateral: None,
                    mark_price_overrides: HashMap::new(),
                    actions: vec![MarginSimulationAction::CancelOrder {
                        symbol: "SOL-PERP".to_string(),
                        order_sequence_number: 10,
                    }],
                },
                &provider,
            )
            .unwrap();

        assert!(result.before.margin.initial_margin > QuoteLots::ZERO);
        assert_eq!(result.after.margin.initial_margin, QuoteLots::ZERO);
        assert!(result.after.positions.is_empty());
        assert!(matches!(
            result.action_reports.as_slice(),
            [MarginSimulationActionReport::CancelOrder {
                symbol,
                order_sequence_number: 10,
                removed: true,
                settled_funding
            }] if symbol == "SOL-PERP" && *settled_funding == SignedQuoteLots::ZERO
        ));
    }

    #[test]
    fn simulate_margin_cancel_order_settles_funding() {
        let mut sol = market("SOL-PERP", 1, 100.0, 50);
        sol.cumulative_funding_rate = SignedQuoteLotsPerBaseLot::new(-50_000);
        let provider = HashMap::from([("SOL-PERP".to_string(), sol)]);
        let portfolio = TraderPortfolio::builder()
            .quote_lot_collateral(quote_lots(100.0))
            .position("SOL-PERP", position(1.0, -100.0))
            .limit_orders(
                "SOL-PERP",
                vec![limit_order(10, Side::Bid, 90.0, 100, false)],
            )
            .build();

        let result = portfolio
            .simulate_margin(
                SimulateMarginParams {
                    margin_mode: MarginSimulationMode::Cross,
                    isolated_symbol: None,
                    isolated_collateral: None,
                    mark_price_overrides: HashMap::new(),
                    actions: vec![MarginSimulationAction::CancelOrder {
                        symbol: "SOL-PERP".to_string(),
                        order_sequence_number: 10,
                    }],
                },
                &provider,
            )
            .unwrap();

        assert_eq!(result.after.quote_lot_collateral, quote_lots(105.0));
        assert_eq!(result.after.margin.unsettled_funding, SignedQuoteLots::ZERO);
        assert!(matches!(
            result.action_reports.as_slice(),
            [MarginSimulationActionReport::CancelOrder {
                settled_funding,
                removed: true,
                ..
            }] if *settled_funding == quote_lots(5.0)
        ));
    }

    #[test]
    fn simulate_margin_reduce_only_orders_do_not_increase_margin() {
        let provider = HashMap::from([("SOL-PERP".to_string(), market("SOL-PERP", 1, 100.0, 50))]);
        let portfolio = TraderPortfolio::builder()
            .quote_lot_collateral(quote_lots(1_000.0))
            .build();

        let reduce_only = portfolio
            .simulate_margin(
                SimulateMarginParams {
                    margin_mode: MarginSimulationMode::Cross,
                    isolated_symbol: None,
                    isolated_collateral: None,
                    mark_price_overrides: HashMap::new(),
                    actions: vec![MarginSimulationAction::PlaceLimitOrder {
                        symbol: "SOL-PERP".to_string(),
                        order: limit_order(11, Side::Ask, 100.0, 100, true),
                    }],
                },
                &provider,
            )
            .unwrap();
        let non_reduce_only = portfolio
            .simulate_margin(
                SimulateMarginParams {
                    margin_mode: MarginSimulationMode::Cross,
                    isolated_symbol: None,
                    isolated_collateral: None,
                    mark_price_overrides: HashMap::new(),
                    actions: vec![MarginSimulationAction::PlaceLimitOrder {
                        symbol: "SOL-PERP".to_string(),
                        order: limit_order(12, Side::Bid, 100.0, 100, false),
                    }],
                },
                &provider,
            )
            .unwrap();

        assert_eq!(reduce_only.after.margin.initial_margin, QuoteLots::ZERO);
        assert!(non_reduce_only.after.margin.initial_margin > QuoteLots::ZERO);
    }

    #[test]
    fn simulate_margin_mark_funding_and_collateral_changes() {
        let provider = HashMap::from([("SOL-PERP".to_string(), market("SOL-PERP", 1, 100.0, 50))]);
        let portfolio = TraderPortfolio::builder()
            .quote_lot_collateral(quote_lots(100.0))
            .position("SOL-PERP", position(1.0, -100.0))
            .build();

        let result = portfolio
            .simulate_margin(
                SimulateMarginParams {
                    margin_mode: MarginSimulationMode::Cross,
                    isolated_symbol: None,
                    isolated_collateral: None,
                    mark_price_overrides: HashMap::new(),
                    actions: vec![
                        MarginSimulationAction::SetMarkPrice {
                            symbol: "SOL-PERP".to_string(),
                            mark_price: price_ticks(120.0),
                        },
                        MarginSimulationAction::ApplyFundingPayment {
                            symbol: "SOL-PERP".to_string(),
                            quote_lots: quote_lots(5.0),
                        },
                        MarginSimulationAction::SettleFunding {
                            symbol: Some("SOL-PERP".to_string()),
                        },
                        MarginSimulationAction::AdjustCollateral {
                            quote_lots_delta: quote_lots(-10.0),
                        },
                    ],
                },
                &provider,
            )
            .unwrap();
        let sol_margin = result.after.positions.get("SOL-PERP").unwrap();

        assert_eq!(result.after.quote_lot_collateral, quote_lots(95.0));
        assert_eq!(result.after.margin.unsettled_funding, SignedQuoteLots::ZERO);
        assert_eq!(sol_margin.margin.unrealized_pnl, quote_lots(20.0));
        assert_eq!(result.delta.collateral, quote_lots(-5.0));
        assert!(result.unsettled_funding_adjustments.is_empty());
    }

    #[test]
    fn simulate_margin_can_leave_estimated_funding_unsettled() {
        let provider = HashMap::from([("SOL-PERP".to_string(), market("SOL-PERP", 1, 100.0, 50))]);
        let portfolio = TraderPortfolio::builder()
            .quote_lot_collateral(quote_lots(100.0))
            .position("SOL-PERP", position(1.0, -100.0))
            .build();

        let result = portfolio
            .simulate_margin(
                SimulateMarginParams {
                    margin_mode: MarginSimulationMode::Cross,
                    isolated_symbol: None,
                    isolated_collateral: None,
                    mark_price_overrides: HashMap::new(),
                    actions: vec![MarginSimulationAction::ApplyFundingPayment {
                        symbol: "SOL-PERP".to_string(),
                        quote_lots: quote_lots(5.0),
                    }],
                },
                &provider,
            )
            .unwrap();

        assert_eq!(result.after.quote_lot_collateral, quote_lots(100.0));
        assert_eq!(result.after.margin.unsettled_funding, quote_lots(5.0));
        assert_eq!(
            result
                .unsettled_funding_adjustments
                .get("SOL-PERP")
                .copied(),
            Some(quote_lots(5.0))
        );
    }

    #[test]
    fn close_position_action_closes_full_position_at_scenario_mark() {
        let provider = HashMap::from([("SOL-PERP".to_string(), market("SOL-PERP", 1, 100.0, 10))]);
        let portfolio = TraderPortfolio::builder()
            .quote_lot_collateral(quote_lots(1_000.0))
            .position("SOL-PERP", position(1.0, -90.0))
            .build();

        let result = portfolio
            .simulate_margin(
                SimulateMarginParams {
                    actions: vec![MarginSimulationAction::ClosePosition {
                        symbol: "SOL-PERP".to_string(),
                        fraction_bps: BasisPoints::new(10_000),
                        price_ticks: None,
                        fee_quote_lots: QuoteLots::ZERO,
                    }],
                    ..Default::default()
                },
                &provider,
            )
            .unwrap();

        match &result.action_reports[0] {
            MarginSimulationActionReport::ClosePosition {
                closed_base_lots,
                price_ticks,
                realized_pnl,
                projected_position,
                ..
            } => {
                assert_eq!(*closed_base_lots, BaseLots::new(100));
                assert_eq!(*price_ticks, self::price_ticks(100.0));
                // Long 1 unit from $90 closed at the $100 mark realizes +$10.
                assert_eq!(*realized_pnl, quote_lots(10.0));
                assert!(projected_position.is_none());
            }
            report => panic!("unexpected report: {report:?}"),
        }
        assert_eq!(result.after.quote_lot_collateral, quote_lots(1_010.0));
        assert_eq!(result.after.margin.initial_margin, QuoteLots::ZERO);
    }

    #[test]
    fn close_position_action_closes_fraction_with_fee_at_explicit_price() {
        let provider = HashMap::from([("SOL-PERP".to_string(), market("SOL-PERP", 1, 100.0, 10))]);
        let portfolio = TraderPortfolio::builder()
            .quote_lot_collateral(quote_lots(1_000.0))
            .position("SOL-PERP", position(1.0, -90.0))
            .build();

        let result = portfolio
            .simulate_margin(
                SimulateMarginParams {
                    actions: vec![MarginSimulationAction::ClosePosition {
                        symbol: "SOL-PERP".to_string(),
                        fraction_bps: BasisPoints::new(5_000),
                        price_ticks: Some(price_ticks(80.0)),
                        fee_quote_lots: QuoteLots::new(1_000_000),
                    }],
                    ..Default::default()
                },
                &provider,
            )
            .unwrap();

        match &result.action_reports[0] {
            MarginSimulationActionReport::ClosePosition {
                closed_base_lots,
                realized_pnl,
                fee,
                projected_position,
                ..
            } => {
                assert_eq!(*closed_base_lots, BaseLots::new(50));
                // Closing half the long at $80 realizes -$5 plus a $1 fee.
                assert_eq!(*realized_pnl, quote_lots(-5.0));
                assert_eq!(*fee, QuoteLots::new(1_000_000));
                let projected_position = projected_position.unwrap();
                assert_eq!(
                    projected_position.base_lot_position,
                    SignedBaseLots::new(50)
                );
                assert_eq!(
                    projected_position.virtual_quote_lot_position,
                    quote_lots(-45.0)
                );
            }
            report => panic!("unexpected report: {report:?}"),
        }
        assert_eq!(result.after.quote_lot_collateral, quote_lots(994.0));
    }

    #[test]
    fn move_mark_price_action_scales_the_scenario_mark() {
        let provider = HashMap::from([("SOL-PERP".to_string(), market("SOL-PERP", 1, 100.0, 10))]);
        let portfolio = TraderPortfolio::builder()
            .quote_lot_collateral(quote_lots(1_000.0))
            .position("SOL-PERP", position(1.0, -90.0))
            .build();

        let result = portfolio
            .simulate_margin(
                SimulateMarginParams {
                    actions: vec![MarginSimulationAction::MoveMarkPrice {
                        symbol: "SOL-PERP".to_string(),
                        percent_delta_bps: 1_000,
                    }],
                    ..Default::default()
                },
                &provider,
            )
            .unwrap();

        match &result.action_reports[0] {
            MarginSimulationActionReport::MoveMarkPrice {
                previous_mark_price,
                new_mark_price,
                ..
            } => {
                assert_eq!(*previous_mark_price, price_ticks(100.0));
                assert_eq!(*new_mark_price, price_ticks(110.0));
            }
            report => panic!("unexpected report: {report:?}"),
        }
        assert_eq!(result.before.margin.unrealized_pnl, quote_lots(10.0));
        assert_eq!(result.after.margin.unrealized_pnl, quote_lots(20.0));
    }

    #[test]
    fn move_mark_price_action_rejects_non_positive_results() {
        let provider = HashMap::from([("SOL-PERP".to_string(), market("SOL-PERP", 1, 100.0, 10))]);
        let portfolio = TraderPortfolio::builder()
            .quote_lot_collateral(quote_lots(1_000.0))
            .position("SOL-PERP", position(1.0, -90.0))
            .build();

        let result = portfolio.simulate_margin(
            SimulateMarginParams {
                actions: vec![MarginSimulationAction::MoveMarkPrice {
                    symbol: "SOL-PERP".to_string(),
                    percent_delta_bps: -10_000,
                }],
                ..Default::default()
            },
            &provider,
        );

        assert!(matches!(
            result,
            Err(PhoenixStateError::InvalidMarginSimulationInput { .. })
        ));
    }

    #[test]
    fn mark_price_overrides_apply_to_the_whole_simulation() {
        let provider = HashMap::from([("SOL-PERP".to_string(), market("SOL-PERP", 1, 100.0, 10))]);
        let portfolio = TraderPortfolio::builder()
            .quote_lot_collateral(quote_lots(1_000.0))
            .position("SOL-PERP", position(1.0, -90.0))
            .build();

        let result = portfolio
            .simulate_margin(
                SimulateMarginParams {
                    mark_price_overrides: HashMap::from([(
                        "SOL-PERP".to_string(),
                        price_ticks(120.0),
                    )]),
                    ..Default::default()
                },
                &provider,
            )
            .unwrap();

        assert_eq!(result.before.margin.unrealized_pnl, quote_lots(30.0));
        assert_eq!(result.after.margin.unrealized_pnl, quote_lots(30.0));
        // The caller's provider must stay untouched.
        assert_eq!(provider["SOL-PERP"].mark_price, price_ticks(100.0));
    }

    #[test]
    fn simulate_margin_scenarios_branch_from_one_shared_baseline() {
        let provider = HashMap::from([("SOL-PERP".to_string(), market("SOL-PERP", 1, 100.0, 10))]);
        let portfolio = TraderPortfolio::builder()
            .quote_lot_collateral(quote_lots(1_000.0))
            .position("SOL-PERP", position(1.0, -90.0))
            .build();

        let result = portfolio
            .simulate_margin_scenarios(
                SimulateMarginScenariosParams {
                    base_actions: vec![MarginSimulationAction::AdjustCollateral {
                        quote_lots_delta: quote_lots(500.0),
                    }],
                    scenarios: vec![
                        MarginScenario {
                            label: "close everything".to_string(),
                            actions: vec![MarginSimulationAction::ClosePosition {
                                symbol: "SOL-PERP".to_string(),
                                fraction_bps: BasisPoints::new(10_000),
                                price_ticks: None,
                                fee_quote_lots: QuoteLots::ZERO,
                            }],
                        },
                        MarginScenario {
                            label: "price drops 20%".to_string(),
                            actions: vec![MarginSimulationAction::MoveMarkPrice {
                                symbol: "SOL-PERP".to_string(),
                                percent_delta_bps: -2_000,
                            }],
                        },
                    ],
                    ..Default::default()
                },
                &provider,
            )
            .unwrap();

        assert_eq!(result.before.quote_lot_collateral, quote_lots(1_000.0));
        assert_eq!(result.base.quote_lot_collateral, quote_lots(1_500.0));
        assert_eq!(result.base_action_reports.len(), 1);
        assert_eq!(result.scenarios.len(), 2);

        let close_scenario = &result.scenarios[0].simulation;
        let drawdown_scenario = &result.scenarios[1].simulation;
        // Every scenario starts from the shared post-base state.
        assert_eq!(close_scenario.before, result.base);
        assert_eq!(drawdown_scenario.before, result.base);

        // Scenario one closes the position at the $100 mark.
        assert_eq!(
            close_scenario.after.quote_lot_collateral,
            quote_lots(1_510.0)
        );
        assert_eq!(close_scenario.after.margin.initial_margin, QuoteLots::ZERO);
        assert!(close_scenario.liquidation_prices_usd.is_empty());

        // Scenario two still holds the position; the close in scenario one
        // must not leak into it.
        assert_eq!(
            drawdown_scenario.after.quote_lot_collateral,
            quote_lots(1_500.0)
        );
        assert_eq!(
            drawdown_scenario.after.margin.unrealized_pnl,
            quote_lots(-10.0)
        );
        assert_eq!(drawdown_scenario.liquidation_prices_usd.len(), 1);
    }
}
