//! Repeatable liquidity and mark-price scenarios for local exchanges.

use phoenix_rise_accounts::common::PhoenixAccountDecodeError;
use phoenix_rise_accounts::spline_collection::SplineCollection;
use phoenix_rise_api::types::prelude::MarketStatus as MetadataMarketStatus;
use phoenix_rise_ix::admin::{ExchangeAdminBuilder, MarketAccounts, MarketStatus};
use phoenix_rise_ix::cancel_orders::{CancelAllParams, create_cancel_all_ix};
use phoenix_rise_ix::constants::PhoenixInstructionAddresses;
use phoenix_rise_ix::error::PhoenixIxError;
use phoenix_rise_ix::limit_order::{LimitOrderParams, create_place_limit_order_ix};
use phoenix_rise_ix::spline::{
    MAX_SPLINE_REGIONS, SplineUpdateAccounts, TickRegionParams,
    UpdateSplineParametersParamsWithOrdering, UpdateSplinePriceParams,
    create_update_spline_parameters_with_ordering_ix, create_update_spline_price_ix,
};
use phoenix_rise_ix::types::Side;
use phoenix_rise_math::{Price, RoundingMode};
use solana_instruction::Instruction;

use crate::SdkLocalnetContext;
use crate::fixture::{
    FixtureActor, FixtureOraclePriceUpdate, FixturePrice, SdkLocalnetFixtureError,
    decode_fixture_instruction, parse_pubkey, parse_pubkeys,
};
use crate::instructions::{oracle_price_update_data, spline_price_update_data};
use crate::trading::TradingError;
use crate::transactions::{LocalnetTransactionError, SentTransaction};

#[derive(Debug, thiserror::Error)]
pub enum LocalnetLiquidityError {
    #[error("invalid liquidity configuration: {0}")]
    Invalid(&'static str),
    #[error("market {0} is not present in the exchange")]
    MissingMarket(String),
    #[error("missing setup instruction {0}")]
    MissingInstruction(String),
    #[error(transparent)]
    Fixture(#[from] SdkLocalnetFixtureError),
    #[error(transparent)]
    Instruction(#[from] PhoenixIxError),
    #[error(transparent)]
    Account(#[from] PhoenixAccountDecodeError),
    #[error(transparent)]
    Trading(#[from] TradingError),
    #[error(transparent)]
    Transaction(#[from] LocalnetTransactionError),
}

/// Symmetric spline liquidity, with density expressed in base lots per tick.
#[derive(Debug, Clone, Copy)]
#[must_use]
pub struct SplineLiquidity {
    spread_bps: u32,
    depth_bps: u32,
    regions: usize,
    density: u32,
}
impl Default for SplineLiquidity {
    fn default() -> Self {
        Self {
            spread_bps: 10,
            depth_bps: 200,
            regions: 2,
            density: 100,
        }
    }
}
impl SplineLiquidity {
    /// Distance from the mid to the first quote on each side.
    pub fn spread_bps(mut self, value: u32) -> Self {
        self.spread_bps = value;
        self
    }

    /// Width of the quoted range on each side, beyond the spread.
    pub fn depth_bps(mut self, value: u32) -> Self {
        self.depth_bps = value;
        self
    }

    pub fn regions(mut self, value: usize) -> Self {
        self.regions = value;
        self
    }

    pub fn base_lots_per_tick(mut self, value: u32) -> Self {
        self.density = value;
        self
    }

    pub(crate) fn tick_regions(
        self,
        mid: u64,
    ) -> Result<Vec<TickRegionParams>, LocalnetLiquidityError> {
        if self.regions == 0
            || self.regions > MAX_SPLINE_REGIONS
            || self.density == 0
            || self.depth_bps == 0
            || u64::from(self.spread_bps) + u64::from(self.depth_bps) >= 10_000
        {
            return Err(LocalnetLiquidityError::Invalid(
                "positive depth and density, 1..=maximum regions, and spread + depth below 10000 \
                 bps are required",
            ));
        }
        let start = u64::try_from(u128::from(mid) * u128::from(self.spread_bps) / 10_000)
            .map_err(|_| LocalnetLiquidityError::Invalid("spread overflows ticks"))?
            .max(1);
        let width = u64::try_from(u128::from(mid) * u128::from(self.depth_bps) / 10_000)
            .map_err(|_| LocalnetLiquidityError::Invalid("depth overflows ticks"))?
            .max(self.regions as u64);
        if start.checked_add(width).is_none_or(|end| end >= mid) {
            return Err(LocalnetLiquidityError::Invalid(
                "liquidity range reaches zero price",
            ));
        }
        Ok((0..self.regions)
            .map(|i| {
                TickRegionParams::new(
                    start + (u128::from(width) * i as u128 / self.regions as u128) as u64,
                    start + (u128::from(width) * (i + 1) as u128 / self.regions as u128) as u64,
                    self.density,
                    u64::MAX,
                )
            })
            .collect())
    }
}

/// Resting maker levels on each side of the mark.
#[derive(Debug, Clone)]
#[must_use]
pub struct MakerLiquidity {
    spread_bps: u32,
    spacing_bps: u32,
    levels: usize,
    size: f64,
    template: Option<Vec<(f64, f64)>>,
}
impl Default for MakerLiquidity {
    fn default() -> Self {
        Self {
            spread_bps: 50,
            spacing_bps: 50,
            levels: 2,
            size: 1.0,
            template: None,
        }
    }
}
impl MakerLiquidity {
    pub fn spread_bps(mut self, value: u32) -> Self {
        self.spread_bps = value;
        self
    }

    pub fn spacing_bps(mut self, value: u32) -> Self {
        self.spacing_bps = value;
        self
    }

    pub fn levels(mut self, value: usize) -> Self {
        self.levels = value;
        self
    }

    pub fn base_size(mut self, value: f64) -> Self {
        self.size = value;
        self
    }

    fn validate(&self) -> Result<(), LocalnetLiquidityError> {
        if self.levels == 0
            || self.levels > 4
            || !self.size.is_finite()
            || self.size <= 0.0
            || self.spread_bps == 0
            || u64::from(self.spread_bps) + u64::from(self.spacing_bps) * (self.levels - 1) as u64
                >= 10000
        {
            return Err(LocalnetLiquidityError::Invalid(
                "maker requires 1..=4 levels, positive size/spread, and prices above zero",
            ));
        }
        Ok(())
    }
}

pub struct Maker<'a> {
    context: &'a mut SdkLocalnetContext,
}
impl Maker<'_> {
    pub fn place_levels(
        &mut self,
        symbol: &str,
    ) -> Result<SentTransaction, LocalnetLiquidityError> {
        self.place_levels_with(
            symbol,
            self.context
                .maker_profiles
                .get(symbol)
                .cloned()
                .unwrap_or_default(),
        )
    }

    /// Replace this maker's existing orders and remember the profile for price
    /// moves.
    pub fn place_levels_with(
        &mut self,
        symbol: &str,
        profile: MakerLiquidity,
    ) -> Result<SentTransaction, LocalnetLiquidityError> {
        profile.validate()?;
        let market = self
            .context
            .fixture
            .markets
            .iter()
            .find(|m| m.symbol == symbol)
            .ok_or_else(|| LocalnetLiquidityError::MissingMarket(symbol.into()))?;
        let price = market.initial_mark_price_atoms as f64 / 1000.0;
        let ixs = self
            .context
            .maker_instructions(symbol, price, Some(profile.clone()))?;
        let ixs = self.context.maker_only_instructions(symbol, ixs)?;
        let result = self.context.try_send_as(ixs, "orderbook-trader")?;
        self.context.maker_liquidity.insert(symbol.into(), profile);
        Ok(result)
    }

    pub fn cancel_levels(
        &mut self,
        symbol: &str,
    ) -> Result<SentTransaction, LocalnetLiquidityError> {
        let ixs = self.context.maker_instructions(symbol, 1.0, None)?;
        let result = self.context.try_send_as(ixs, "orderbook-trader")?;
        self.context.maker_liquidity.remove(symbol);
        Ok(result)
    }
}
impl SdkLocalnetContext {
    pub fn maker(&mut self) -> Maker<'_> {
        Maker { context: self }
    }

    pub(crate) fn track_fixture_maker_levels(&mut self) {
        for market in &self.fixture.markets {
            let mid = market.initial_mark_price_atoms as f64 / 1000.0;
            let template: Option<Vec<_>> = market
                .liquidity
                .bids
                .iter()
                .chain(&market.liquidity.asks)
                .map(|level| {
                    Some((
                        level.price_usd.parse::<f64>().ok()? / mid - 1.0,
                        level.base_quantity.parse::<f64>().ok()?,
                    ))
                })
                .collect();
            if let Some(template) = template.filter(|levels| !levels.is_empty()) {
                self.maker_liquidity.insert(
                    market.symbol.clone(),
                    MakerLiquidity {
                        template: Some(template),
                        ..MakerLiquidity::default()
                    },
                );
            }
        }
    }

    fn maker_instructions(
        &self,
        symbol: &str,
        price: f64,
        profile: Option<MakerLiquidity>,
    ) -> Result<Vec<Instruction>, LocalnetLiquidityError> {
        let actor = self.actor("orderbookTrader");
        let market = self
            .fixture
            .markets
            .iter()
            .find(|m| m.symbol == symbol)
            .ok_or_else(|| LocalnetLiquidityError::MissingMarket(symbol.into()))?;
        let mut ixs = vec![
            create_cancel_all_ix(
                CancelAllParams::builder()
                    .trader(parse_pubkey(&actor.pubkey)?)
                    .trader_account(parse_pubkey(&actor.trader_account)?)
                    .perp_asset_map(parse_pubkey(&self.fixture.addresses.perp_asset_map)?)
                    .orderbook(parse_pubkey(&market.orderbook)?)
                    .spline_collection(parse_pubkey(&market.spline)?)
                    .global_trader_index(parse_pubkeys(&self.fixture.addresses.global_trader_index))
                    .active_trader_buffer(parse_pubkeys(
                        &self.fixture.addresses.active_trader_buffer,
                    ))
                    .build()?,
            )?
            .into(),
        ];
        if let Some(profile) = profile {
            if let Some(template) = profile.template {
                for (offset, size) in template {
                    ixs.push(self.maker_post_only_order(
                        &actor,
                        symbol,
                        if offset < 0.0 { Side::Bid } else { Side::Ask },
                        size,
                        price * (1.0 + offset),
                    )?);
                }
                return Ok(ixs);
            }
            for level in 0..profile.levels {
                let spread = (f64::from(profile.spread_bps)
                    + f64::from(profile.spacing_bps) * level as f64)
                    / 10000.0;
                ixs.push(self.maker_post_only_order(
                    &actor,
                    symbol,
                    Side::Bid,
                    profile.size,
                    price * (1.0 - spread),
                )?);
                ixs.push(self.maker_post_only_order(
                    &actor,
                    symbol,
                    Side::Ask,
                    profile.size,
                    price * (1.0 + spread),
                )?);
            }
        }
        Ok(ixs)
    }

    fn maker_post_only_order(
        &self,
        actor: &crate::FixtureActor,
        symbol: &str,
        side: Side,
        size: f64,
        price: f64,
    ) -> Result<Instruction, LocalnetLiquidityError> {
        let metadata = self.metadata_unchecked().map_err(TradingError::from)?;
        let market = metadata
            .get_market(symbol)
            .ok_or_else(|| LocalnetLiquidityError::MissingMarket(symbol.into()))?;
        let calculator = metadata
            .get_market_calculator(symbol)
            .ok_or_else(|| LocalnetLiquidityError::MissingMarket(symbol.into()))?;
        let lots = calculator
            .base_units_to_lots(size, RoundingMode::Floor)
            .map_err(TradingError::from)?
            .as_inner();
        if lots == 0 {
            return Err(LocalnetLiquidityError::Invalid(
                "maker size is below one base lot",
            ));
        }
        Ok(create_place_limit_order_ix(
            LimitOrderParams::builder()
                .trader(parse_pubkey(&actor.pubkey)?)
                .trader_account(parse_pubkey(&actor.trader_account)?)
                .perp_asset_map(parse_pubkey(&metadata.keys().perp_asset_map)?)
                .orderbook(parse_pubkey(&market.market_pubkey)?)
                .spline_collection(parse_pubkey(&market.spline_pubkey)?)
                .global_trader_index(crate::trading::parse_keys(
                    &metadata.keys().global_trader_index,
                )?)
                .active_trader_buffer(crate::trading::parse_keys(
                    &metadata.keys().active_trader_buffer,
                )?)
                .side(side)
                .num_base_lots(lots)
                .price_in_ticks(
                    calculator
                        .order_price_to_ticks(price, side)
                        .map_err(TradingError::from)?
                        .as_inner(),
                )
                .symbol(symbol)
                .subaccount_index(actor.subaccount_index)
                .post_only(true)
                .build()?,
        )?
        .into())
    }

    fn maker_only_instructions(
        &self,
        symbol: &str,
        instructions: Vec<Instruction>,
    ) -> Result<Vec<Instruction>, LocalnetLiquidityError> {
        let metadata = self.metadata_unchecked().map_err(TradingError::from)?;
        let market = metadata
            .get_market(symbol)
            .ok_or_else(|| LocalnetLiquidityError::MissingMarket(symbol.into()))?;
        if market.market_status != MetadataMarketStatus::Active {
            return Ok(instructions);
        }
        let admin = ExchangeAdminBuilder::with_addresses(
            parse_pubkey(&metadata.keys().current_authorities.market_authority)?,
            PhoenixInstructionAddresses {
                program_id: parse_pubkey(&self.fixture.programs.phoenix_eternal)?,
                log_authority: parse_pubkey(&self.fixture.addresses.log_authority)?,
                global_configuration: parse_pubkey(&metadata.keys().global_config)?,
            },
        );
        let accounts = MarketAccounts {
            perp_asset_map: parse_pubkey(&metadata.keys().perp_asset_map)?,
            orderbook: parse_pubkey(&market.market_pubkey)?,
        };
        // PostOnly placement still uncrosses existing spline/book quotes first.
        // Keep the whole scenario transaction non-crossing while quotes move.
        let mut result = vec![
            admin
                .set_market_status(accounts, MarketStatus::PostOnly)
                .map_err(TradingError::from)?
                .into(),
        ];
        result.extend(instructions);
        result.push(
            admin
                .set_market_status(accounts, MarketStatus::Active)
                .map_err(TradingError::from)?
                .into(),
        );
        Ok(result)
    }

    fn spline_actor(&self, symbol: &str) -> Result<FixtureActor, LocalnetLiquidityError> {
        let per_market = format!("splineTrader:{symbol}");
        self.fixture
            .actors
            .iter()
            .find(|actor| actor.name == per_market)
            .or_else(|| {
                self.fixture
                    .actors
                    .iter()
                    .find(|actor| actor.name == "splineTrader")
            })
            .cloned()
            .ok_or(LocalnetLiquidityError::Invalid(
                "market has no registered spline trader actor",
            ))
    }

    /// Update a market's live spline liquidity profile at runtime, reading the
    /// current parameter sequence number and mid price from VM state. If spline
    /// liquidity was previously removed with [`Self::remove_spline_liquidity`],
    /// this re-enables the spline around the market's current mark price.
    pub fn set_spline_liquidity(
        &mut self,
        symbol: &str,
        profile: SplineLiquidity,
    ) -> Result<SentTransaction, LocalnetLiquidityError> {
        let market = self
            .fixture
            .markets
            .iter()
            .find(|m| m.symbol == symbol)
            .ok_or_else(|| LocalnetLiquidityError::MissingMarket(symbol.into()))?
            .clone();
        let spline_key = parse_pubkey(&market.spline)?;
        let owner = self.spline_actor(symbol)?;
        let owner_pubkey = parse_pubkey(&owner.pubkey)?;
        let owner_trader = parse_pubkey(&owner.trader_account)?;
        let spline_data = self
            .svm
            .get_account(&spline_key)
            .ok_or_else(|| LocalnetLiquidityError::MissingMarket(symbol.into()))?
            .data;
        let collection = SplineCollection::try_from_account_bytes(&spline_data)?;
        let mut matched_spline = None;
        for spline in collection.splines() {
            let spline = spline?;
            if spline.trader() == owner_trader.to_bytes() {
                matched_spline = Some(spline);
                break;
            }
        }
        let spline = matched_spline.ok_or(LocalnetLiquidityError::Invalid(
            "spline trader is not registered in spline collection",
        ))?;
        let next_seq = spline.user_parameter_sequence_number().saturating_add(1);
        let current_mid = spline.mid_price().as_inner();
        let mid_ticks = if current_mid > 0 {
            current_mid
        } else {
            let metadata = self.metadata_unchecked().map_err(TradingError::from)?;
            let mark = metadata
                .get_perp_asset_metadata(symbol)
                .map(|m| m.mark_price.as_inner())
                .unwrap_or(0);
            if mark > 0 {
                mark
            } else {
                Price {
                    value: market.initial_mark_price_atoms,
                    expo: 3,
                }
                .to_ticks(
                    market.tick_size_in_quote_lots_per_base_lot,
                    market.base_lot_decimals,
                    6,
                )
                .map_err(|_| {
                    LocalnetLiquidityError::Invalid("price cannot be represented by market ticks")
                })?
                .max(1)
            }
        };
        let regions = profile.tick_regions(mid_ticks)?;
        let accounts = SplineUpdateAccounts::builder()
            .signer(owner_pubkey)
            .trader_account(owner_trader)
            .spline_collection(spline_key)
            .build()?;
        let mut ixs = vec![
            create_update_spline_parameters_with_ordering_ix(
                accounts.clone(),
                UpdateSplineParametersParamsWithOrdering::builder()
                    .bid_regions(regions.clone())
                    .ask_regions(regions)
                    .refresh_regions(true)
                    .user_sequence_number(next_seq)
                    .build()?,
            )?
            .into(),
        ];
        if current_mid == 0 || self.removed_splines.contains(symbol) {
            ixs.push(
                create_update_spline_price_ix(
                    accounts,
                    UpdateSplinePriceParams {
                        new_mid_price: mid_ticks,
                        user_update_slot: None,
                        refresh_regions: true,
                    },
                )?
                .into(),
            );
        }
        let result = self.try_send_as(ixs, &owner.seed)?;
        self.removed_splines.remove(symbol);
        Ok(result)
    }

    /// Pull all spline liquidity for a market by setting the spline mid price
    /// to zero while leaving the spline registered. Subsequent
    /// [`Self::set_mark_price`] calls keep the spline disabled until
    /// [`Self::set_spline_liquidity`] is called again.
    pub fn remove_spline_liquidity(
        &mut self,
        symbol: &str,
    ) -> Result<SentTransaction, LocalnetLiquidityError> {
        let market = self
            .fixture
            .markets
            .iter()
            .find(|m| m.symbol == symbol)
            .ok_or_else(|| LocalnetLiquidityError::MissingMarket(symbol.into()))?
            .clone();
        let spline_key = parse_pubkey(&market.spline)?;
        let owner = self.spline_actor(symbol)?;
        let accounts = SplineUpdateAccounts::builder()
            .signer(parse_pubkey(&owner.pubkey)?)
            .trader_account(parse_pubkey(&owner.trader_account)?)
            .spline_collection(spline_key)
            .build()?;
        let ix = create_update_spline_price_ix(
            accounts,
            UpdateSplinePriceParams {
                new_mid_price: 0,
                user_update_slot: None,
                refresh_regions: true,
            },
        )?;
        let result = self.try_send_as(vec![ix.into()], &owner.seed)?;
        self.removed_splines.insert(symbol.to_owned());
        Ok(result)
    }

    /// Atomically move mark/spot, spline mid, and any maker levels placed
    /// through `maker()`.
    pub fn set_mark_price(
        &mut self,
        symbol: &str,
        price_usd: f64,
    ) -> Result<SentTransaction, LocalnetLiquidityError> {
        if !price_usd.is_finite() || price_usd <= 0.0 || price_usd * 1000.0 >= u64::MAX as f64 {
            return Err(LocalnetLiquidityError::Invalid(
                "price must be finite, positive, and representable in USD thousandths",
            ));
        }
        let price = FixturePrice {
            value: (price_usd * 1000.0).round() as u64,
            expo: 3,
        };
        let market = self
            .fixture
            .markets
            .iter()
            .find(|m| m.symbol == symbol)
            .ok_or_else(|| LocalnetLiquidityError::MissingMarket(symbol.into()))?;
        let ticks = Price {
            value: price.value,
            expo: 3,
        }
        .to_ticks(
            market.tick_size_in_quote_lots_per_base_lot,
            market.base_lot_decimals,
            6,
        )
        .map_err(|_| {
            LocalnetLiquidityError::Invalid("price cannot be represented by market ticks")
        })?;
        if ticks == 0 {
            return Err(LocalnetLiquidityError::Invalid("price is below one tick"));
        }
        let find = |transaction: &str, name: &str| -> Result<Instruction, LocalnetLiquidityError> {
            let ix = self
                .fixture
                .setup_transactions
                .iter()
                .chain(self.fixture.action_templates.iter())
                .find(|t| t.name == transaction)
                .and_then(|t| t.instructions.iter().find(|i| i.name == name))
                .ok_or_else(|| LocalnetLiquidityError::MissingInstruction(name.into()))?;
            Ok(decode_fixture_instruction(ix)?)
        };
        let mut oracle = find("oracleSetPrices", "updateOraclePrices")?;
        let spline = if self.removed_splines.contains(symbol) {
            None
        } else {
            let mut spline = find("splineUpdatePrices", &format!("update{symbol}SplinePrice"))?;
            spline.data = spline_price_update_data(ticks);
            Some(spline)
        };
        let timestamp = self.next_fixture_oracle_update_timestamp();
        oracle.data = oracle_price_update_data(
            timestamp,
            &[FixtureOraclePriceUpdate::mark_and_spot(symbol, price)],
        );
        let mut ixs = vec![oracle];
        if let Some(spline) = spline {
            ixs.push(spline);
        }
        if let Some(profile) = self.maker_liquidity.get(symbol).cloned() {
            ixs.extend(self.maker_instructions(symbol, price_usd, Some(profile))?);
            ixs = self.maker_only_instructions(symbol, ixs)?;
        }
        let result = self.try_send_as(ixs, "payer")?;
        if let Some(m) = self.fixture.markets.iter_mut().find(|m| m.symbol == symbol) {
            m.initial_mark_price_atoms = price.value;
            m.initial_spot_price_atoms = price.value;
        }
        Ok(result)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn spline_regions_accept_large_prices_without_intermediate_overflow() {
        let regions = SplineLiquidity::default()
            .depth_bps(9000)
            .regions(4)
            .tick_regions(u64::MAX)
            .unwrap();
        assert_eq!(regions.len(), 4);
        assert!(
            regions
                .windows(2)
                .all(|pair| pair[0].end_offset == pair[1].start_offset)
        );
        assert!(
            SplineLiquidity::default()
                .spread_bps(u32::MAX)
                .depth_bps(u32::MAX)
                .tick_regions(100)
                .is_err()
        );
    }
}
