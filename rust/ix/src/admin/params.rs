use borsh::BorshSerialize;
use solana_pubkey::Pubkey;

use super::{ConfigError, invalid, symbol_bytes};

/// Existing accounts supplied when initializing an exchange.
#[derive(Debug, Clone, Copy)]
pub struct ExchangeAccounts {
    pub canonical_token_mint: Pubkey,
    pub perp_asset_map: Pubkey,
    pub withdraw_queue: Pubkey,
}

/// Accounts identifying a market and its exchange asset map.
#[derive(Debug, Clone, Copy)]
pub struct MarketAccounts {
    pub perp_asset_map: Pubkey,
    pub orderbook: Pubkey,
}

/// Initial exchange capacity and withdrawal budgets.
///
/// Defaults allocate up to 1,024 nodes per arena in batches of 64. Budgets are
/// expressed in quote lots (one million quote lots per quote token).
#[derive(Debug, Clone, Copy, BorshSerialize)]
pub struct ExchangeConfig {
    global_trader_index_num_nodes_per_arena: u32,
    active_trader_buffer_num_nodes_per_arena: u32,
    multi_arena_num_additional_nodes: u32,
    withdraw_throttle_max_budget: u64,
    withdraw_throttle_replenish_amount_per_slot: u64,
}

impl Default for ExchangeConfig {
    fn default() -> Self {
        Self {
            global_trader_index_num_nodes_per_arena: 1024,
            active_trader_buffer_num_nodes_per_arena: 1024,
            multi_arena_num_additional_nodes: 64,
            withdraw_throttle_max_budget: 100_000_000_000_000,
            withdraw_throttle_replenish_amount_per_slot: 1_000_000_000_000,
        }
    }
}

impl ExchangeConfig {
    pub fn builder() -> ExchangeConfigBuilder {
        ExchangeConfigBuilder::default()
    }

    pub fn global_trader_index_num_nodes_per_arena(&self) -> u32 {
        self.global_trader_index_num_nodes_per_arena
    }

    pub fn active_trader_buffer_num_nodes_per_arena(&self) -> u32 {
        self.active_trader_buffer_num_nodes_per_arena
    }

    pub fn multi_arena_num_additional_nodes(&self) -> u32 {
        self.multi_arena_num_additional_nodes
    }

    pub fn withdraw_throttle_max_budget(&self) -> u64 {
        self.withdraw_throttle_max_budget
    }

    pub fn withdraw_throttle_replenish_amount_per_slot(&self) -> u64 {
        self.withdraw_throttle_replenish_amount_per_slot
    }

    pub(super) fn validate(&self) -> Result<(), ConfigError> {
        if self.multi_arena_num_additional_nodes == 0
            || self.global_trader_index_num_nodes_per_arena < self.multi_arena_num_additional_nodes
            || self.active_trader_buffer_num_nodes_per_arena < self.multi_arena_num_additional_nodes
        {
            return Err(invalid(
                "arena_capacity",
                "growth must be positive and fit within each arena",
            ));
        }
        Ok(())
    }
}

#[derive(Debug, Clone, Default)]
#[must_use]
pub struct ExchangeConfigBuilder {
    config: ExchangeConfig,
}

impl ExchangeConfigBuilder {
    pub fn global_trader_index_num_nodes_per_arena(mut self, capacity: u32) -> Self {
        self.config.global_trader_index_num_nodes_per_arena = capacity;
        self
    }

    pub fn active_trader_buffer_num_nodes_per_arena(mut self, capacity: u32) -> Self {
        self.config.active_trader_buffer_num_nodes_per_arena = capacity;
        self
    }

    pub fn multi_arena_num_additional_nodes(mut self, growth: u32) -> Self {
        self.config.multi_arena_num_additional_nodes = growth;
        self
    }

    pub fn withdraw_throttle_max_budget(mut self, budget: u64) -> Self {
        self.config.withdraw_throttle_max_budget = budget;
        self
    }

    pub fn withdraw_throttle_replenish_amount_per_slot(mut self, amount: u64) -> Self {
        self.config.withdraw_throttle_replenish_amount_per_slot = amount;
        self
    }

    pub fn build(self) -> Result<ExchangeConfig, ConfigError> {
        self.config.validate()?;
        Ok(self.config)
    }
}

/// Market-wide fee rates in millionths; negative maker rates are rebates.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct MarketFees {
    pub taker_fee_micro: u32,
    pub maker_fee_micro: i32,
}

/// Maximum leverage for positions up to `upper_bound_size` base lots.
#[derive(Debug, Clone, Copy, PartialEq, Eq, BorshSerialize)]
pub struct LeverageTier {
    pub upper_bound_size: u64,
    pub max_leverage: u64,
    /// Limit-order risk factor in basis points (0 to 10,000).
    pub limit_order_risk_factor: u64,
}

/// Liquidation thresholds in basis points, ordered from greatest to least.
#[derive(Debug, Clone, Copy, PartialEq, Eq, BorshSerialize)]
pub struct RiskFactors {
    pub maintenance_bps: u16,
    pub backstop_bps: u16,
    pub high_risk_bps: u16,
}

impl Default for RiskFactors {
    fn default() -> Self {
        Self {
            maintenance_bps: 6700,
            backstop_bps: 5000,
            high_risk_bps: 2000,
        }
    }
}

impl RiskFactors {
    pub(super) fn validate(self) -> Result<(), ConfigError> {
        if self.high_risk_bps == 0
            || self.high_risk_bps > self.backstop_bps
            || self.backstop_bps > self.maintenance_bps
            || self.maintenance_bps > 10_000
        {
            return Err(invalid(
                "risk_factors",
                "require 0 < high_risk <= backstop <= maintenance <= 10000",
            ));
        }
        Ok(())
    }
}

/// Market states supported by the configuration API.
#[derive(Debug, Clone, Copy, PartialEq, Eq, BorshSerialize)]
#[borsh(use_discriminant = true)]
#[repr(u8)]
pub enum MarketStatus {
    Active   = 1,
    PostOnly = 2,
    Paused   = 3,
}

/// Withdrawal updates; omitted fields retain their current values.
#[derive(Debug, Clone, Copy, Default, BorshSerialize)]
pub struct WithdrawalConfig {
    pub deposit_cooldown_period_in_slots: Option<u64>,
    /// Immediate withdrawal fee in quote lots.
    pub withdrawal_fee: Option<u64>,
    /// Queued withdrawal fee in quote lots.
    pub enqueueing_fee: Option<u64>,
}

impl WithdrawalConfig {
    pub(super) fn validate(self) -> Result<(), ConfigError> {
        if self.deposit_cooldown_period_in_slots.is_none()
            && self.withdrawal_fee.is_none()
            && self.enqueueing_fee.is_none()
        {
            return Err(ConfigError::EmptyUpdate);
        }
        for (field, fee) in [
            ("withdrawal_fee", self.withdrawal_fee),
            ("enqueueing_fee", self.enqueueing_fee),
        ] {
            if fee.is_some_and(|fee| fee > 4_078_560) {
                return Err(invalid(field, "must not exceed 4078560 quote lots"));
            }
        }
        Ok(())
    }
}

/// Withdrawal budget updates in quote lots; omitted fields remain unchanged.
#[derive(Debug, Clone, Copy, Default, BorshSerialize)]
pub struct WithdrawalRateLimits {
    pub max_budget: Option<u64>,
    pub replenish_amount_per_slot: Option<u64>,
}

/// Configuration for a newly created perpetual market.
///
/// Start with [`MarketConfig::builder`], supply a symbol, and override the
/// desired parameters. Defaults use zero fees, 20x/10x/5x/2x leverage tiers,
/// a tick size of 10 quote lots per base lot, and two base-lot decimals.
#[derive(Debug, Clone)]
pub struct MarketConfig {
    symbol: String,
    tick_size_in_quote_lots_per_base_lot: u64,
    base_lot_decimals: i8,
    fees: MarketFees,
    leverage_tiers: [LeverageTier; 4],
    isolated_only: bool,
    commodity: bool,
    after_hours_radius_bps: u64,
    risk_factors: RiskFactors,
    cancel_order_risk_factor: u16,
    max_liquidation_size: u64,
    open_interest_cap: u64,
    upnl_risk_factor: u64,
    upnl_risk_factor_for_withdrawals: u64,
    oracles: Option<Vec<Pubkey>>,
}

impl MarketConfig {
    pub fn builder() -> MarketConfigBuilder {
        MarketConfigBuilder::default()
    }

    /// An equity-like RWA market with a 5% after-hours band.
    pub fn equity() -> MarketConfigBuilder {
        Self::builder()
            .symbol("EQUITY")
            .commodity(true)
            .after_hours_radius_bps(500)
    }

    /// An oil-like RWA market with a 5% after-hours band.
    pub fn oil() -> MarketConfigBuilder {
        Self::builder()
            .symbol("OIL")
            .commodity(true)
            .after_hours_radius_bps(500)
    }

    pub fn commodity(&self) -> bool {
        self.commodity
    }

    pub fn after_hours_radius_bps(&self) -> u64 {
        self.after_hours_radius_bps
    }

    pub fn symbol(&self) -> &str {
        &self.symbol
    }

    pub fn tick_size_in_quote_lots_per_base_lot(&self) -> u64 {
        self.tick_size_in_quote_lots_per_base_lot
    }

    pub fn base_lot_decimals(&self) -> i8 {
        self.base_lot_decimals
    }

    pub fn fees(&self) -> MarketFees {
        self.fees
    }

    pub fn leverage_tiers(&self) -> &[LeverageTier; 4] {
        &self.leverage_tiers
    }

    pub fn isolated_only(&self) -> bool {
        self.isolated_only
    }

    pub fn risk_factors(&self) -> RiskFactors {
        self.risk_factors
    }

    pub fn cancel_order_risk_factor(&self) -> u16 {
        self.cancel_order_risk_factor
    }

    pub fn max_liquidation_size(&self) -> u64 {
        self.max_liquidation_size
    }

    pub fn open_interest_cap(&self) -> u64 {
        self.open_interest_cap
    }

    pub fn upnl_risk_factor(&self) -> u64 {
        self.upnl_risk_factor
    }

    pub fn upnl_risk_factor_for_withdrawals(&self) -> u64 {
        self.upnl_risk_factor_for_withdrawals
    }

    /// `None` selects the signer used to create the market as its oracle.
    pub fn oracles(&self) -> Option<&[Pubkey]> {
        self.oracles.as_deref()
    }

    /// Select the oracle signers for an existing market configuration.
    pub fn with_oracles(mut self, oracles: Vec<Pubkey>) -> Result<Self, ConfigError> {
        self.oracles = Some(oracles);
        self.validate()?;
        Ok(self)
    }

    pub(super) fn validate(&self) -> Result<(), ConfigError> {
        symbol_bytes(&self.symbol)?;
        if !(1..=10_000).contains(&self.tick_size_in_quote_lots_per_base_lot) {
            return Err(invalid("tick_size", "must be in 1..=10000"));
        }
        if !(-9..=9).contains(&self.base_lot_decimals) {
            return Err(invalid("base_lot_decimals", "must be in -9..=9"));
        }
        validate_after_hours_radius(self.after_hours_radius_bps)?;
        validate_leverage_tiers(&self.leverage_tiers)?;
        self.risk_factors.validate()?;
        if self.cancel_order_risk_factor < self.risk_factors.maintenance_bps
            || self.cancel_order_risk_factor > 10_000
        {
            return Err(invalid(
                "cancel_order_risk_factor",
                "must be between maintenance and 10000",
            ));
        }
        validate_base_lots("max_liquidation_size", self.max_liquidation_size)?;
        if self.max_liquidation_size == 0 {
            return Err(invalid("max_liquidation_size", "must be positive"));
        }
        validate_base_lots("open_interest_cap", self.open_interest_cap)?;
        if self.upnl_risk_factor > 10_000
            || self.upnl_risk_factor_for_withdrawals > self.upnl_risk_factor
        {
            return Err(invalid(
                "upnl_risk_factor",
                "require withdrawal factor <= margin factor <= 10000",
            ));
        }
        if let Some(oracles) = &self.oracles {
            if oracles.is_empty() || oracles.len() > 5 {
                return Err(invalid("oracles", "must contain 1 to 5 oracle signers"));
            }
            for (index, oracle) in oracles.iter().enumerate() {
                if *oracle == Pubkey::default() || oracles[..index].contains(oracle) {
                    return Err(invalid(
                        "oracles",
                        "oracle signers must be nonzero and distinct",
                    ));
                }
            }
        }
        Ok(())
    }

    pub(super) fn serialize_market(
        &self,
        data: &mut Vec<u8>,
        authority: Pubkey,
    ) -> Result<(), ConfigError> {
        symbol_bytes(&self.symbol)?.serialize(data)?;
        self.leverage_tiers.serialize(data)?;
        u8::from(self.isolated_only).serialize(data)?;
        self.commodity.serialize(data)?;
        self.tick_size_in_quote_lots_per_base_lot.serialize(data)?;
        self.base_lot_decimals.serialize(data)?;
        self.fees.taker_fee_micro.serialize(data)?;
        self.fees.maker_fee_micro.serialize(data)?;
        self.upnl_risk_factor.serialize(data)?;
        self.upnl_risk_factor_for_withdrawals.serialize(data)?;
        self.risk_factors.serialize(data)?;
        self.cancel_order_risk_factor.serialize(data)?;
        self.max_liquidation_size.serialize(data)?;
        for (position_size_limit, fee_rate) in [
            (100_000_u64, 100_u16),
            (500_000, 200),
            (1_000_000, 300),
            (10_000_000, 400),
        ] {
            (position_size_limit, fee_rate, [0_u8; 6]).serialize(data)?;
        }
        self.open_interest_cap.serialize(data)?;
        // Mark-price defaults: EMA period and radii, then source weights.
        (375_u64, 1000_u64, 1000_u64, 100_u64, 100_u64, 100_u64).serialize(data)?;
        let default_oracles = [authority];
        let oracles = self.oracles.as_deref().unwrap_or(&default_oracles);
        oracles
            .iter()
            .map(Pubkey::to_bytes)
            .collect::<Vec<_>>()
            .serialize(data)?;
        (500_u16, 1_u8, 0_u8, 0_u8).serialize(data)?;
        // Select Phoenix's default price-validity and funding configuration.
        Option::<u8>::None.serialize(data)?;
        10_u8.serialize(data)?;
        (
            Option::<u64>::None,
            Option::<u64>::None,
            Option::<i64>::None,
        )
            .serialize(data)?;
        self.after_hours_radius_bps.serialize(data)?;
        Ok(())
    }
}

#[derive(Debug, Clone)]
#[must_use]
pub struct MarketConfigBuilder {
    config: MarketConfig,
}

impl Default for MarketConfigBuilder {
    fn default() -> Self {
        Self {
            config: MarketConfig {
                symbol: String::new(),
                tick_size_in_quote_lots_per_base_lot: 10,
                base_lot_decimals: 2,
                fees: MarketFees::default(),
                leverage_tiers: [
                    LeverageTier {
                        upper_bound_size: 100_000,
                        max_leverage: 20,
                        limit_order_risk_factor: 10_000,
                    },
                    LeverageTier {
                        upper_bound_size: 500_000,
                        max_leverage: 10,
                        limit_order_risk_factor: 10_000,
                    },
                    LeverageTier {
                        upper_bound_size: 1_000_000,
                        max_leverage: 5,
                        limit_order_risk_factor: 10_000,
                    },
                    LeverageTier {
                        upper_bound_size: 10_000_000,
                        max_leverage: 2,
                        limit_order_risk_factor: 10_000,
                    },
                ],
                isolated_only: false,
                commodity: false,
                after_hours_radius_bps: 0,
                risk_factors: RiskFactors::default(),
                cancel_order_risk_factor: 7000,
                max_liquidation_size: 100_000,
                open_interest_cap: u64::from(u32::MAX),
                upnl_risk_factor: 10_000,
                upnl_risk_factor_for_withdrawals: 0,
                oracles: None,
            },
        }
    }
}

impl MarketConfigBuilder {
    pub fn symbol(mut self, symbol: impl Into<String>) -> Self {
        self.config.symbol = symbol.into();
        self
    }

    pub fn tick_size_in_quote_lots_per_base_lot(mut self, tick_size: u64) -> Self {
        self.config.tick_size_in_quote_lots_per_base_lot = tick_size;
        self
    }

    /// Set base-lot precision in Phoenix's supported range of -9 through 9.
    pub fn base_lot_decimals(mut self, decimals: i8) -> Self {
        self.config.base_lot_decimals = decimals;
        self
    }

    pub fn fees(mut self, fees: MarketFees) -> Self {
        self.config.fees = fees;
        self
    }

    pub fn leverage_tiers(mut self, tiers: [LeverageTier; 4]) -> Self {
        self.config.leverage_tiers = tiers;
        self
    }

    pub fn commodity(mut self, commodity: bool) -> Self {
        self.config.commodity = commodity;
        self
    }

    pub fn after_hours_radius_bps(mut self, bps: u64) -> Self {
        self.config.after_hours_radius_bps = bps;
        self
    }

    pub fn isolated_only(mut self, isolated_only: bool) -> Self {
        self.config.isolated_only = isolated_only;
        self
    }

    pub fn risk_factors(mut self, factors: RiskFactors) -> Self {
        self.config.risk_factors = factors;
        self
    }

    pub fn cancel_order_risk_factor(mut self, factor: u16) -> Self {
        self.config.cancel_order_risk_factor = factor;
        self
    }

    pub fn max_liquidation_size(mut self, size: u64) -> Self {
        self.config.max_liquidation_size = size;
        self
    }

    pub fn open_interest_cap(mut self, cap: u64) -> Self {
        self.config.open_interest_cap = cap;
        self
    }

    pub fn upnl_risk_factor(mut self, factor: u64) -> Self {
        self.config.upnl_risk_factor = factor;
        self
    }

    pub fn upnl_risk_factor_for_withdrawals(mut self, factor: u64) -> Self {
        self.config.upnl_risk_factor_for_withdrawals = factor;
        self
    }

    pub fn oracles(mut self, oracles: Vec<Pubkey>) -> Self {
        self.config.oracles = Some(oracles);
        self
    }

    pub fn build(self) -> Result<MarketConfig, ConfigError> {
        self.config.validate()?;
        Ok(self.config)
    }
}

pub(super) fn validate_base_lots(field: &'static str, value: u64) -> Result<(), ConfigError> {
    if value > u64::from(u32::MAX) {
        return Err(invalid(field, "must not exceed 4294967295 base lots"));
    }
    Ok(())
}

pub(super) fn validate_leverage_tiers(tiers: &[LeverageTier; 4]) -> Result<(), ConfigError> {
    for tier in tiers {
        validate_base_lots("leverage_tiers.upper_bound_size", tier.upper_bound_size)?;
        if tier.upper_bound_size == 0
            || tier.max_leverage == 0
            || tier.limit_order_risk_factor > 10_000
        {
            return Err(invalid(
                "leverage_tiers",
                "bounds and leverage must be positive; risk factor must be <= 10000",
            ));
        }
    }
    for pair in tiers.windows(2) {
        if pair[1].upper_bound_size <= pair[0].upper_bound_size
            || pair[1].max_leverage > pair[0].max_leverage
            || pair[1].limit_order_risk_factor < pair[0].limit_order_risk_factor
        {
            return Err(invalid(
                "leverage_tiers",
                "bounds must increase, leverage must not increase, and risk factors must not \
                 decrease",
            ));
        }
    }
    Ok(())
}

pub(super) fn validate_after_hours_radius(bps: u64) -> Result<(), ConfigError> {
    if bps > 10_000 {
        return Err(invalid("after_hours_radius_bps", "must be at most 10000"));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::admin::ExchangeAdminBuilder;

    #[test]
    fn rejects_configuration_that_cannot_be_represented_by_phoenix() {
        for symbol in ["", "ABCDEFGHIJKLMNOPQ", "SOL\0PERP", "SÓL"] {
            assert!(matches!(
                MarketConfig::builder().symbol(symbol).build(),
                Err(ConfigError::InvalidSymbol)
            ));
        }
        for decimals in [i8::MIN, -10, 10, i8::MAX] {
            assert!(matches!(
                MarketConfig::builder()
                    .symbol("SOL")
                    .base_lot_decimals(decimals)
                    .build(),
                Err(ConfigError::InvalidField {
                    field: "base_lot_decimals",
                    ..
                })
            ));
        }
        for decimals in [-9, 9] {
            assert!(
                MarketConfig::builder()
                    .symbol("SOL")
                    .base_lot_decimals(decimals)
                    .build()
                    .is_ok()
            );
        }
        assert!(
            MarketConfig::builder()
                .symbol("SOL")
                .tick_size_in_quote_lots_per_base_lot(0)
                .build()
                .is_err()
        );
        assert!(
            MarketConfig::builder()
                .symbol("SOL")
                .open_interest_cap(u64::MAX)
                .build()
                .is_err()
        );
        assert!(
            MarketConfig::builder()
                .symbol("SOL")
                .upnl_risk_factor(3000)
                .upnl_risk_factor_for_withdrawals(4000)
                .build()
                .is_err()
        );
        assert!(
            MarketConfig::builder()
                .symbol("SOL")
                .risk_factors(RiskFactors {
                    maintenance_bps: 8000,
                    ..RiskFactors::default()
                })
                .build()
                .is_err()
        );
        assert!(
            MarketConfig::builder()
                .symbol("ABCDEFGHIJKLMNOP")
                .base_lot_decimals(-4)
                .build()
                .is_ok()
        );
    }

    #[test]
    fn rejects_invalid_leverage_before_initialization_and_updates() {
        let defaults = MarketConfig::builder().symbol("SOL").build().unwrap();
        let signer = Pubkey::new_unique();
        let builder = ExchangeAdminBuilder::new(signer);
        let mut tiers = *defaults.leverage_tiers();
        tiers[1].upper_bound_size = tiers[0].upper_bound_size;
        assert!(
            MarketConfig::builder()
                .symbol("SOL")
                .leverage_tiers(tiers)
                .build()
                .is_err()
        );
        assert!(
            builder
                .update_leverage_tiers(Pubkey::new_unique(), "SOL", tiers)
                .is_err()
        );
        tiers = *defaults.leverage_tiers();
        tiers[0].max_leverage = 0;
        assert!(
            builder
                .update_leverage_tiers(Pubkey::new_unique(), "SOL", tiers)
                .is_err()
        );
    }

    #[test]
    fn withdrawal_updates_distinguish_zero_from_omission() {
        let builder = ExchangeAdminBuilder::new(Pubkey::new_unique());
        let queue = Pubkey::new_unique();
        assert!(matches!(
            builder.update_withdrawal_parameters(queue, WithdrawalConfig::default()),
            Err(ConfigError::EmptyUpdate)
        ));
        for (field, update) in [
            (
                "withdrawal_fee",
                WithdrawalConfig {
                    withdrawal_fee: Some(4_078_561),
                    ..WithdrawalConfig::default()
                },
            ),
            (
                "enqueueing_fee",
                WithdrawalConfig {
                    enqueueing_fee: Some(4_078_561),
                    ..WithdrawalConfig::default()
                },
            ),
        ] {
            assert!(matches!(
                builder.update_withdrawal_parameters(queue, update),
                Err(ConfigError::InvalidField { field: actual, .. }) if actual == field
            ));
        }
        let ix = builder
            .update_withdrawal_parameters(
                queue,
                WithdrawalConfig {
                    withdrawal_fee: Some(0),
                    ..WithdrawalConfig::default()
                },
            )
            .unwrap();
        assert_eq!(&ix.data[8..], &[0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
        assert!(ix.accounts[2].is_writable);
    }
}
