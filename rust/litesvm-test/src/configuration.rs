//! Configuration updates and metadata read directly from the running VM.

use phoenix_rise_accounts::active_trader_buffer::ActiveTraderBuffer;
use phoenix_rise_accounts::common::PhoenixAccountDecodeError;
use phoenix_rise_accounts::global_config::GlobalConfig;
use phoenix_rise_accounts::global_trader_index::GlobalTraderIndex;
use phoenix_rise_accounts::orderbook::{Orderbook, Side as BookSide};
use phoenix_rise_accounts::pda::derive_spline_collection_address;
use phoenix_rise_accounts::perp_asset_map::{
    PerpAssetMap, PerpAssetMetadata as AccountPerpMetadata,
};
use phoenix_rise_accounts::spot_collateral::SpotCollateralMetadata;
use phoenix_rise_accounts::trader::Trader;
use phoenix_rise_api::PhoenixMetadata;
use phoenix_rise_api::types::prelude::{
    AuthoritySetView, CollateralAssetMetadata, CollateralAssetsResponse, ExchangeKeysView,
    ExchangeLeverageTier, ExchangeMarketConfig, ExchangeRiskFactors, ExchangeView,
    MarketStatus as MetadataMarketStatus, SpotAssetConfig, SpotOraclePriceView,
};
use phoenix_rise_ix::admin::{
    ConfigError, ExchangeAdminBuilder, LeverageTier, MarketAccounts, MarketFees, MarketStatus,
    RiskFactors, WithdrawalConfig, WithdrawalRateLimits,
};
use phoenix_rise_ix::constants::PhoenixInstructionAddresses;
use phoenix_rise_ix::types::Side;
use phoenix_rise_math::portfolio::SpotCollateralInput;
use phoenix_rise_math::{
    LeverageTiers, LimitOrder, PerpAssetMetadata, PerpMetadataProvider, QuoteLots, SignedBaseLots,
    SpotCollateralPricing, SpotPrice, Ticks, TraderPortfolio,
};
use solana_clock::Clock;
use solana_instruction::Instruction;
use solana_pubkey::Pubkey;

use crate::SdkLocalnetContext;
use crate::fixture::{
    FixtureActor, FixtureOraclePriceUpdate, FixturePrice, SdkLocalnetFixtureError,
    decode_fixture_instruction, parse_pubkey,
};
use crate::instructions::oracle_price_update_data;
use crate::transactions::{LocalnetTransactionError, SentTransaction};

/// Current commodity trading state and execution band, read from VM accounts.
#[derive(Debug, Clone)]
pub struct CommodityMetadata {
    pub state: phoenix_rise_ix::admin::CommodityMarketState,
    pub after_hours_radius_bps: u64,
    pub last_known_index_price_ticks: Option<u64>,
    pub last_index_expiry_timestamp: u64,
    pub execution_band_ticks: Option<(u64, u64)>,
}

/// Live SDK metadata plus local scenario state unavailable in the HTTP view.
#[derive(Debug, Clone)]
pub struct LocalnetMetadata {
    metadata: PhoenixMetadata,
    commodities: std::collections::HashMap<String, CommodityMetadata>,
}

impl std::ops::Deref for LocalnetMetadata {
    type Target = PhoenixMetadata;

    fn deref(&self) -> &Self::Target {
        &self.metadata
    }
}

impl PerpMetadataProvider for LocalnetMetadata {
    fn get_perp_metadata(&self, symbol: &str) -> Option<&PerpAssetMetadata> {
        self.metadata.get_perp_asset_metadata(symbol)
    }

    fn get_all_markets(&self) -> Vec<String> {
        self.metadata.get_all_markets()
    }
}

impl LocalnetMetadata {
    pub fn commodity(&self, symbol: &str) -> Option<&CommodityMetadata> {
        self.commodities.get(symbol)
    }

    /// The executable after-hours band in USD; absent for an open market.
    ///
    /// Note that this can still return a numeric band after
    /// `last_index_expiry_timestamp` has passed, while on-chain order placement
    /// rejects orders once the index expires.
    pub fn execution_band(&self, symbol: &str) -> Option<(f64, f64)> {
        let (low, high) = self.commodity(symbol)?.execution_band_ticks?;
        let calculator = self.get_market_calculator(symbol)?;
        Some((
            calculator.ticks_to_price(phoenix_rise_math::Ticks::new(low)),
            calculator.ticks_to_price(phoenix_rise_math::Ticks::new(high)),
        ))
    }

    pub fn into_phoenix_metadata(self) -> PhoenixMetadata {
        self.metadata
    }
}

/// Errors from configuring or reading a local Phoenix exchange.
#[derive(Debug, thiserror::Error)]
pub enum LocalnetConfigError {
    #[error(transparent)]
    Instruction(#[from] ConfigError),
    #[error(transparent)]
    PhoenixIx(#[from] phoenix_rise_ix::error::PhoenixIxError),
    #[error(transparent)]
    Fixture(#[from] SdkLocalnetFixtureError),
    #[error(transparent)]
    Account(#[from] PhoenixAccountDecodeError),
    #[error("account {0} is not present in LiteSVM")]
    MissingAccount(Pubkey),
    #[error("market {0} is not present in the exchange")]
    MissingMarket(String),
    #[error("test signer {0} is not registered in the context")]
    MissingSigner(Pubkey),
    #[error("invalid on-chain market status {0}")]
    InvalidMarketStatus(u8),
    #[error("on-chain {0} cannot be represented in SDK metadata")]
    MetadataOutOfRange(&'static str),
    #[error("invalid collateral metadata: {0}")]
    CollateralMetadata(String),
    #[error("invalid market metadata: {0}")]
    MarketMetadata(String),
    #[error("invalid actor configuration: {0}")]
    InvalidActor(&'static str),
    #[error("actor {0} already exists in the context")]
    DuplicateActor(String),
    #[error("missing setup instruction {0}")]
    MissingInstruction(String),
    #[error(
        "collateral {symbol} has no fresh oracle quorum at slot {slot}; refresh its price before \
         reading margin metadata"
    )]
    StaleCollateralPrice { symbol: String, slot: u64 },
    #[error(transparent)]
    Transaction(#[from] LocalnetTransactionError),
}

impl SdkLocalnetContext {
    /// Change market-wide maker/taker fees. Fee amounts are in millionths.
    pub fn set_market_fees(
        &mut self,
        symbol: &str,
        fees: MarketFees,
    ) -> Result<SentTransaction, LocalnetConfigError> {
        let global = self.configuration_account()?;
        let market = self.config_market_accounts(symbol)?;
        let ix = self
            .admin_builder(global.market_authority())?
            .update_market_fees(market.orderbook, fees)?;
        let result = self.send_configuration(ix.into())?;
        // Preserve the fixture metadata helper's fee values for existing
        // callers.
        let data = self.config_account_data(&market.orderbook)?;
        let orderbook = Orderbook::try_from_account_bytes(&data)?;
        if let Some(market) = self.fixture.markets.iter_mut().find(|m| m.symbol == symbol) {
            market.default_taker_fee_micro = orderbook.header.default_taker_fee_micro;
            market.default_maker_fee_micro = orderbook.header.default_maker_fee_micro;
        }
        Ok(result)
    }

    /// Transition a market between active, post-only and paused states.
    pub fn set_market_status(
        &mut self,
        symbol: &str,
        status: MarketStatus,
    ) -> Result<SentTransaction, LocalnetConfigError> {
        let global = self.configuration_account()?;
        let ix = self
            .admin_builder(global.market_authority())?
            .set_market_status(self.config_market_accounts(symbol)?, status)?;
        self.send_configuration(ix.into())
    }

    /// Set all four leverage tiers for a market.
    pub fn set_leverage_tiers(
        &mut self,
        symbol: &str,
        tiers: [LeverageTier; 4],
    ) -> Result<SentTransaction, LocalnetConfigError> {
        let global = self.configuration_account()?;
        let ix = self
            .admin_builder(global.risk_authority())?
            .update_leverage_tiers(
                Pubkey::new_from_array(global.perp_asset_map_key()),
                symbol,
                tiers,
            )?;
        self.send_configuration(ix.into())
    }

    /// Set whether new positions must use isolated margin.
    pub fn set_isolated_only(
        &mut self,
        symbol: &str,
        isolated_only: bool,
    ) -> Result<SentTransaction, LocalnetConfigError> {
        let global = self.configuration_account()?;
        let ix = self
            .admin_builder(global.risk_authority())?
            .update_isolated_only(
                Pubkey::new_from_array(global.perp_asset_map_key()),
                symbol,
                isolated_only,
            )?;
        self.send_configuration(ix.into())
    }

    /// Set a market's open-interest cap in base lots.
    pub fn set_open_interest_cap(
        &mut self,
        symbol: &str,
        base_lots: u64,
    ) -> Result<SentTransaction, LocalnetConfigError> {
        let global = self.configuration_account()?;
        let ix = self
            .admin_builder(global.risk_authority())?
            .update_open_interest_cap(
                Pubkey::new_from_array(global.perp_asset_map_key()),
                symbol,
                base_lots,
            )?;
        self.send_configuration(ix.into())
    }

    /// Set a market's maintenance, backstop and high-risk factors.
    pub fn set_risk_factors(
        &mut self,
        symbol: &str,
        factors: RiskFactors,
    ) -> Result<SentTransaction, LocalnetConfigError> {
        let global = self.configuration_account()?;
        let ix = self
            .admin_builder(global.risk_authority())?
            .update_risk_factors(
                Pubkey::new_from_array(global.perp_asset_map_key()),
                symbol,
                factors,
            )?;
        self.send_configuration(ix.into())
    }

    /// Set withdrawal cooldown and fee parameters.
    pub fn set_withdrawal_parameters(
        &mut self,
        config: WithdrawalConfig,
    ) -> Result<SentTransaction, LocalnetConfigError> {
        let global = self.configuration_account()?;
        let ix = self
            .admin_builder(global.risk_authority())?
            .update_withdrawal_parameters(
                Pubkey::new_from_array(global.withdraw_queue_key()),
                config,
            )?;
        self.send_configuration(ix.into())
    }

    /// Set the exchange withdrawal budget and replenishment rate.
    pub fn set_withdrawal_rate_limits(
        &mut self,
        limits: WithdrawalRateLimits,
    ) -> Result<SentTransaction, LocalnetConfigError> {
        let global = self.configuration_account()?;
        let ix = self
            .admin_builder(global.root_authority())?
            .update_withdrawal_rate_limits(
                Pubkey::new_from_array(global.withdraw_queue_key()),
                limits,
            )?;
        self.send_configuration(ix.into())
    }

    /// Read current market settings, prices and cumulative funding from
    /// Phoenix accounts in LiteSVM, ready for SDK margin calculations.
    ///
    /// Call this after configuration transactions, including instructions sent
    /// directly through `svm`, to obtain a fresh SDK metadata snapshot.
    /// Index prices include the commodity band. Stale configured collateral
    /// returns an error: the SDK snapshot cannot represent the different
    /// capacity discounts used for margin and withdrawals after prices age.
    /// Refresh collateral prices after advancing slots before requesting
    /// metadata, or use [`Self::refresh_all_prices`]. Existing snapshots
    /// remain point-in-time values.
    pub fn metadata(&self) -> Result<LocalnetMetadata, LocalnetConfigError> {
        self.read_metadata(true)
    }

    /// Live exchange and market metadata without enforcing collateral oracle
    /// freshness. Useful for building instructions, reading Hawkeye views, or
    /// testing stale-oracle flows after advancing slots.
    pub fn metadata_unchecked(&self) -> Result<LocalnetMetadata, LocalnetConfigError> {
        self.read_metadata(false)
    }

    /// Re-publish every perpetual market's current oracle mark/spot price and
    /// every active standalone spot collateral's current oracle price at the
    /// VM's current slot. Useful after `svm.warp_to_slot(...)` before calling
    /// [`Self::metadata`].
    pub fn refresh_all_prices(&mut self) -> Result<SentTransaction, LocalnetConfigError> {
        let global = self.configuration_account()?;
        let quote_decimals = global.quote_decimals();
        let map_key = Pubkey::new_from_array(global.perp_asset_map_key());
        let map_data = self.config_account_data(&map_key)?;
        let map = PerpAssetMap::try_from_account_bytes(&map_data)?;
        let slot = self.svm.get_sysvar::<Clock>().slot;

        let mut perp_updates = Vec::new();
        for entry in map.iter() {
            let entry = entry?;
            if !entry.metadata.is_perp() {
                continue;
            }
            let params = entry.metadata.static_market_params();
            let (spot_ticks, _) = raw_spot_index_price(&entry.metadata, slot);
            if spot_ticks == Ticks::ZERO {
                continue;
            }
            let spot_price = ticks_to_fixture_price(
                spot_ticks.as_inner(),
                params.tick_size.as_inner(),
                params.base_lot_decimals,
                quote_decimals,
            )?;
            let mark_ticks = entry.metadata.oracle_price().mark_price.price.ticks;
            let mark_price = (mark_ticks != Ticks::ZERO)
                .then(|| {
                    ticks_to_fixture_price(
                        mark_ticks.as_inner(),
                        params.tick_size.as_inner(),
                        params.base_lot_decimals,
                        quote_decimals,
                    )
                })
                .transpose()?;
            perp_updates.push(FixtureOraclePriceUpdate::new(
                entry.symbol.as_str(),
                mark_price,
                spot_price,
            ));
        }

        let mut ixs = Vec::new();
        if !perp_updates.is_empty() {
            let template = self
                .fixture
                .setup_transactions
                .iter()
                .chain(self.fixture.action_templates.iter())
                .find(|t| t.name == "oracleSetPrices")
                .and_then(|t| {
                    t.instructions
                        .iter()
                        .find(|i| i.name == "updateOraclePrices")
                })
                .ok_or_else(|| {
                    LocalnetConfigError::MissingInstruction("updateOraclePrices".into())
                })?;
            let mut oracle_ix = decode_fixture_instruction(template)?;
            let timestamp = self.next_fixture_oracle_update_timestamp();
            oracle_ix.data = oracle_price_update_data(timestamp, &perp_updates);
            ixs.push(oracle_ix);
        }

        for asset in map.spot_collaterals() {
            let asset = asset?;
            if !asset.metadata.is_active() || asset.metadata.get_asset_id().is_some() {
                continue;
            }
            let Some(price) = asset
                .metadata
                .oracle_price()
                .filter(|price| price.ticks() != Ticks::ZERO && price.tick_size().as_inner() != 0)
            else {
                continue;
            };
            let ix = crate::collateral::set_spot_asset_price_ix(
                self,
                asset.symbol.as_str(),
                asset.asset_index,
                price.ticks().as_inner(),
                price.price_expo(),
            )
            .map_err(|error| LocalnetConfigError::CollateralMetadata(error.to_string()))?;
            ixs.push(ix);
        }

        if ixs.is_empty() {
            return Err(LocalnetConfigError::MissingInstruction(
                "no active oracle prices to refresh".into(),
            ));
        }
        Ok(self.try_send_as(ixs, "price-oracle")?)
    }

    /// Decode a trader's live portfolio from VM accounts (trader header,
    /// global trader index, active trader buffer, orderbooks, and spot
    /// collaterals) ready for [`TraderPortfolio::compute_margin`].
    pub fn portfolio(
        &self,
        actor: &FixtureActor,
        metadata: &LocalnetMetadata,
    ) -> Result<TraderPortfolio, LocalnetConfigError> {
        let trader_key = parse_pubkey(&actor.trader_account)?;
        let trader_bytes = self.config_account_data(&trader_key)?;
        let trader = Trader::try_from_account_bytes(&trader_bytes)?;
        let header = trader.header();
        let read_group = |keys: &[String]| -> Result<Vec<Vec<u8>>, LocalnetConfigError> {
            keys.iter()
                .map(|key| self.config_account_data(&parse_pubkey(key)?))
                .collect()
        };
        let gti_bytes = read_group(&metadata.keys().global_trader_index)?;
        let atb_bytes = read_group(&metadata.keys().active_trader_buffer)?;
        let gti = GlobalTraderIndex::try_from_account_buffers(gti_bytes.iter().map(Vec::as_slice))?;
        let atb =
            ActiveTraderBuffer::try_from_account_buffers(atb_bytes.iter().map(Vec::as_slice))?;
        let trader_id = gti.index(&trader_key);
        let mut portfolio = TraderPortfolio::builder()
            .authority(parse_pubkey(&actor.pubkey)?)
            .trader_pda_index(header.trader_pda_index)
            .trader_subaccount_index(header.trader_subaccount_index)
            .quote_lot_collateral(
                gti.get(&trader_key)
                    .unwrap_or(header.trader_state)
                    .quote_lot_collateral,
            )
            .locked_deposit_remaining(QuoteLots::new(
                match trader_id {
                    Some(id) => atb.get_locked_deposit(id),
                    None => trader.locked_deposit(),
                }
                .map_or(0, |locked| locked.remaining_quote_lots()),
            ))
            .build();
        let symbol = |asset_id: u64| -> Result<String, LocalnetConfigError> {
            metadata
                .exchange()
                .markets
                .values()
                .find(|market| u64::from(market.asset_id) == asset_id)
                .map(|market| market.symbol.clone())
                .ok_or_else(|| LocalnetConfigError::MissingMarket(format!("asset_id:{asset_id}")))
        };
        if let Some(trader_id) = trader_id {
            for (id, active) in atb.iter_positions(trader_id) {
                if active.position.base_lot_position != SignedBaseLots::ZERO
                    || active.has_open_orders()
                {
                    let math_position = active.position.try_to_math_position().map_err(|_| {
                        LocalnetConfigError::MetadataOutOfRange("active position funding")
                    })?;
                    portfolio
                        .positions
                        .insert(symbol(u64::from(id.asset_id()))?, math_position);
                }
            }
            for market in metadata.exchange().markets.values() {
                let book_bytes = self.config_account_data(&parse_pubkey(&market.market_pubkey)?)?;
                let book = Orderbook::try_from_account_bytes(&book_bytes)?;
                let orders = book
                    .bid_orders()
                    .chain(book.ask_orders())
                    .filter(|entry| {
                        entry
                            .order()
                            .trader_position_id()
                            .trader_id()
                            .to_u32_or_sentinel()
                            == trader_id
                    })
                    .map(|entry| LimitOrder {
                        price: entry.price_in_ticks(),
                        side: match entry.side() {
                            BookSide::Bid => Side::Bid,
                            BookSide::Ask => Side::Ask,
                        },
                        order_sequence_number: entry.order_sequence_number(),
                        base_lot_size: entry.num_base_lots_remaining(),
                        initial_trade_size: entry.order().initial_trade_size(),
                        reduce_only: entry.order().is_reduce_only(),
                        is_stop_loss: entry.order().is_stop_loss(),
                    })
                    .collect::<Vec<_>>();
                if !orders.is_empty() {
                    portfolio.limit_orders.insert(market.symbol.clone(), orders);
                }
            }
        } else {
            for (asset_id, position) in trader.positions() {
                if position.base_lot_position() != SignedBaseLots::ZERO {
                    portfolio
                        .positions
                        .insert(symbol(asset_id)?, position.to_math_position());
                }
            }
        }
        for balance in trader.spot_collaterals() {
            let params = metadata
                .spot_collateral_params()
                .iter()
                .find(|params| params.asset_index == balance.asset_index)
                .ok_or_else(|| {
                    LocalnetConfigError::CollateralMetadata(format!(
                        "missing spot collateral metadata for asset index {}",
                        balance.asset_index
                    ))
                })?;
            let (perp_symbol, price) = match &params.pricing {
                SpotCollateralPricing::Perp { symbol } => {
                    let market = metadata
                        .get_perp_asset_metadata(symbol)
                        .ok_or_else(|| LocalnetConfigError::MissingMarket(symbol.clone()))?;
                    let ticks = metadata.get_index_price(symbol).ok_or_else(|| {
                        LocalnetConfigError::CollateralMetadata(format!(
                            "missing index price for perp collateral {symbol}"
                        ))
                    })?;
                    (
                        Some(symbol.clone()),
                        SpotPrice {
                            ticks,
                            tick_size: market.tick_size(),
                            base_lot_decimals: market.base_lot_decimals(),
                        },
                    )
                }
                SpotCollateralPricing::Oracle(price) => (None, *price),
            };
            portfolio.spot_collaterals.push(SpotCollateralInput {
                asset_index: balance.asset_index,
                symbol: params.symbol.clone(),
                perp_symbol,
                price: Some(price),
                balance: balance.balance,
                decimals: params
                    .decimals
                    .try_into()
                    .map_err(|_| LocalnetConfigError::MetadataOutOfRange("collateral decimals"))?,
                max_global_balance: params.max_global_balance,
                min_margin_discount_bps: params.min_margin_discount.as_inner().try_into().map_err(
                    |_| LocalnetConfigError::MetadataOutOfRange("min margin discount bps"),
                )?,
                max_margin_discount_bps: params.max_margin_discount.as_inner().try_into().map_err(
                    |_| LocalnetConfigError::MetadataOutOfRange("max margin discount bps"),
                )?,
            });
        }
        Ok(portfolio)
    }

    fn read_metadata(
        &self,
        validate_collateral: bool,
    ) -> Result<LocalnetMetadata, LocalnetConfigError> {
        let global = self.configuration_account()?;
        let addresses = self.configuration_addresses()?;
        let map_data =
            self.config_account_data(&Pubkey::new_from_array(global.perp_asset_map_key()))?;
        let map = PerpAssetMap::try_from_account_bytes(&map_data)?;
        let keys = ExchangeKeysView {
            program_id: Some(addresses.program_id.to_string()),
            global_config: addresses.global_configuration.to_string(),
            current_authorities: AuthoritySetView {
                root_authority: key_string(global.root_authority()),
                risk_authority: key_string(global.risk_authority()),
                market_authority: key_string(global.market_authority()),
                oracle_authority: key_string(global.oracle_authority()),
            },
            pending_authorities: AuthoritySetView {
                root_authority: key_string(global.pending_root_authority()),
                risk_authority: key_string(global.pending_risk_authority()),
                market_authority: key_string(global.pending_market_authority()),
                oracle_authority: key_string(global.pending_oracle_authority()),
            },
            canonical_mint: key_string(global.canonical_token_mint_key()),
            global_vault: key_string(global.global_vault_key()),
            perp_asset_map: key_string(global.perp_asset_map_key()),
            global_trader_index: self.fixture.addresses.global_trader_index.clone(),
            active_trader_buffer: self.fixture.addresses.active_trader_buffer.clone(),
            withdraw_queue: key_string(global.withdraw_queue_key()),
        };
        let mut markets = std::collections::HashMap::new();
        let mut commodities = std::collections::HashMap::new();
        let mut margin_markets = Vec::new();
        let mut fresh_index_prices = std::collections::HashMap::new();
        let slot = self.svm.get_sysvar::<Clock>().slot;
        for entry in map.iter() {
            let entry = entry?;
            if !entry.metadata.is_perp() {
                continue;
            }
            let params = entry.metadata.static_market_params();
            let risk = entry.metadata.risk_params();
            let funding = entry.metadata.funding_accumulator();
            let orderbook_key = Pubkey::new_from_array(params.market_account);
            let book_data = self.config_account_data(&orderbook_key)?;
            let book = Orderbook::try_from_account_bytes(&book_data)?;
            let market_status = match book.header.market_status {
                0 => MetadataMarketStatus::Uninitialized,
                1 => MetadataMarketStatus::Active,
                2 => MetadataMarketStatus::PostOnly,
                3 => MetadataMarketStatus::Paused,
                4 => MetadataMarketStatus::Closed,
                5 => MetadataMarketStatus::Tombstoned,
                other => return Err(LocalnetConfigError::InvalidMarketStatus(other)),
            };
            let symbol = entry.symbol.as_str().to_string();
            let flags = entry.metadata.asset_flags();
            if flags.is_commodity {
                use phoenix_rise_ix::admin::CommodityMarketState;
                let index = entry
                    .metadata
                    .last_known_index_price()
                    .map(|price| price.as_inner());
                let radius = entry.metadata.commodities_after_hours_radius().as_inner();
                let band = if flags.is_commodities_after_hours {
                    index.map(|index| {
                        (
                            Ticks::new_saturating(index.saturating_sub(radius)).as_inner(),
                            Ticks::new_saturating(index.saturating_add(radius)).as_inner(),
                        )
                    })
                } else {
                    None
                };
                commodities.insert(
                    symbol.clone(),
                    CommodityMetadata {
                        state: if flags.is_commodities_after_hours {
                            CommodityMarketState::AfterHours
                        } else if flags.is_commodities_reopen {
                            CommodityMarketState::Reopen
                        } else {
                            CommodityMarketState::Active
                        },
                        after_hours_radius_bps: entry
                            .metadata
                            .commodities_after_hours_radius_bps()
                            .as_inner(),
                        last_known_index_price_ticks: index,
                        last_index_expiry_timestamp: entry.metadata.last_index_expiry_timestamp(),
                        execution_band_ticks: band,
                    },
                );
            }
            let upnl = u16::try_from(risk.upnl_risk_factor.as_inner())
                .map_err(|_| LocalnetConfigError::MetadataOutOfRange("uPnL risk factor"))?;
            let upnl_withdrawals = u16::try_from(risk.upnl_risk_factor_for_withdrawals.as_inner())
                .map_err(|_| {
                    LocalnetConfigError::MetadataOutOfRange("withdrawal uPnL risk factor")
                })?;
            let finalized = entry.metadata.finalized_mark_price();
            let mark_price = if finalized == Ticks::ZERO {
                entry.metadata.oracle_price().mark_price.price.ticks
            } else {
                finalized
            };
            let mut margin_market = PerpAssetMetadata::new(
                symbol.clone(),
                u64::from(params.asset_id()),
                params.base_lot_decimals,
                mark_price,
                params.tick_size,
                LeverageTiers::new(risk.leverage_tiers.map(|tier| {
                    phoenix_rise_math::LeverageTier {
                        upper_bound_size: tier.upper_bound_size,
                        max_leverage: tier.max_leverage,
                        limit_order_risk_factor: tier.limit_order_risk_factor,
                    }
                }))
                .map_err(|error| LocalnetConfigError::MarketMetadata(error.into()))?,
                risk.risk_factors,
                risk.cancel_order_risk_factor,
                upnl,
                upnl_withdrawals,
            );
            margin_market.cumulative_funding_rate = funding.cumulative_funding_rate;
            let (index_price, fresh) = index_price(&entry.metadata, slot);
            fresh_index_prices.insert(params.asset_id(), fresh);
            margin_markets.push((margin_market, index_price));
            let leverage_tiers =
                risk.leverage_tiers
                    .iter()
                    .map(|tier| {
                        let bps = u16::try_from(tier.limit_order_risk_factor.as_inner()).map_err(
                            |_| LocalnetConfigError::MetadataOutOfRange("limit order risk factor"),
                        )?;
                        Ok(ExchangeLeverageTier {
                            max_leverage: tier.max_leverage.as_inner() as f64,
                            max_size_base_lots: tier.upper_bound_size.as_inner(),
                            limit_order_risk_factor: percent(bps),
                            limit_order_risk_factor_bps: Some(bps),
                        })
                    })
                    .collect::<Result<Vec<_>, LocalnetConfigError>>()?;
            markets.insert(
                symbol.clone(),
                ExchangeMarketConfig {
                    symbol,
                    display_name: None,
                    asset_id: params.asset_id(),
                    market_status,
                    metadata: None,
                    market_pubkey: orderbook_key.to_string(),
                    spline_pubkey: derive_spline_collection_address(
                        &addresses.program_id,
                        &orderbook_key,
                    )
                    .to_string(),
                    tick_size: params.tick_size.as_inner(),
                    base_lots_decimals: params.base_lot_decimals,
                    taker_fee: f64::from(book.header.default_taker_fee_micro) / 1_000_000.0,
                    maker_fee: f64::from(book.header.default_maker_fee_micro) / 1_000_000.0,
                    leverage_tiers,
                    risk_factors: ExchangeRiskFactors {
                        maintenance: percent(risk.risk_factors[0]),
                        maintenance_bps: Some(risk.risk_factors[0]),
                        backstop: percent(risk.risk_factors[1]),
                        backstop_bps: Some(risk.risk_factors[1]),
                        high_risk: percent(risk.risk_factors[2]),
                        high_risk_bps: Some(risk.risk_factors[2]),
                        upnl: percent(upnl),
                        upnl_bps: Some(upnl),
                        upnl_for_withdrawals: percent(upnl_withdrawals),
                        upnl_for_withdrawals_bps: Some(upnl_withdrawals),
                        cancel_order: percent(risk.cancel_order_risk_factor),
                        cancel_order_bps: Some(risk.cancel_order_risk_factor),
                    },
                    funding_interval_seconds: u32::try_from(
                        funding.funding_interval_seconds.as_inner(),
                    )
                    .map_err(|_| LocalnetConfigError::MetadataOutOfRange("funding interval"))?,
                    funding_period_seconds: u32::try_from(
                        funding.funding_period_seconds.as_inner(),
                    )
                    .map_err(|_| LocalnetConfigError::MetadataOutOfRange("funding period"))?,
                    max_funding_rate_per_interval: funding.max_funding_rate.as_inner() as f64,
                    open_interest_cap_base_lots: entry
                        .metadata
                        .open_interest_params()
                        .open_interest_cap
                        .as_inner()
                        .into(),
                    max_liquidation_size_base_lots: risk.max_liquidation_size.as_inner().into(),
                    isolated_only: risk.isolated_only != 0,
                    stats_snapshot: None,
                },
            );
        }
        let mut metadata = PhoenixMetadata::new(ExchangeView { keys, markets });
        for (market, index_price) in margin_markets {
            metadata
                .apply_market_snapshot(market, index_price)
                .map_err(LocalnetConfigError::MarketMetadata)?;
        }
        if validate_collateral {
            validate_collateral_price(
                "SOL",
                global.native_sol_spot_metadata(),
                &fresh_index_prices,
                slot,
            )?;
        }
        let mut assets = vec![collateral_metadata_row(
            phoenix_rise_math::NATIVE_SOL_ASSET_INDEX,
            "SOL",
            global.native_sol_spot_metadata(),
        )];
        for asset in map.spot_collaterals() {
            let asset = asset?;
            if validate_collateral {
                validate_collateral_price(
                    asset.symbol.as_str(),
                    &asset.metadata,
                    &fresh_index_prices,
                    slot,
                )?;
            }
            assets.push(collateral_metadata_row(
                asset.asset_index,
                asset.symbol.as_str(),
                &asset.metadata,
            ));
        }
        metadata
            .apply_spot_collaterals(CollateralAssetsResponse {
                assets,
                slot: Some(slot.into()),
            })
            .map_err(LocalnetConfigError::CollateralMetadata)?;
        Ok(LocalnetMetadata {
            metadata,
            commodities,
        })
    }

    fn configuration_addresses(&self) -> Result<PhoenixInstructionAddresses, LocalnetConfigError> {
        Ok(PhoenixInstructionAddresses {
            program_id: parse_pubkey(&self.fixture.programs.phoenix_eternal)?,
            log_authority: parse_pubkey(&self.fixture.addresses.log_authority)?,
            global_configuration: parse_pubkey(&self.fixture.addresses.global_config)?,
        })
    }

    fn configuration_account(&self) -> Result<GlobalConfig, LocalnetConfigError> {
        let key = self.configuration_addresses()?.global_configuration;
        Ok(GlobalConfig::try_from_account_bytes(
            &self.config_account_data(&key)?,
        )?)
    }

    fn config_account_data(&self, key: &Pubkey) -> Result<Vec<u8>, LocalnetConfigError> {
        self.svm
            .get_account(key)
            .map(|account| account.data)
            .ok_or(LocalnetConfigError::MissingAccount(*key))
    }

    fn admin_builder(
        &self,
        authority: [u8; 32],
    ) -> Result<ExchangeAdminBuilder, LocalnetConfigError> {
        Ok(ExchangeAdminBuilder::with_addresses(
            Pubkey::new_from_array(authority),
            self.configuration_addresses()?,
        ))
    }

    fn config_market_accounts(&self, symbol: &str) -> Result<MarketAccounts, LocalnetConfigError> {
        let global = self.configuration_account()?;
        let perp_asset_map = Pubkey::new_from_array(global.perp_asset_map_key());
        let data = self.config_account_data(&perp_asset_map)?;
        let map = PerpAssetMap::try_from_account_bytes(&data)?;
        let entry = map
            .find_by_symbol(symbol)?
            .ok_or_else(|| LocalnetConfigError::MissingMarket(symbol.to_string()))?;
        Ok(MarketAccounts {
            perp_asset_map,
            orderbook: Pubkey::new_from_array(entry.metadata.static_market_params().market_account),
        })
    }

    fn send_configuration(
        &mut self,
        ix: Instruction,
    ) -> Result<SentTransaction, LocalnetConfigError> {
        for meta in ix.accounts.iter().filter(|meta| meta.is_signer) {
            if !self.has_signer(&meta.pubkey) {
                return Err(LocalnetConfigError::MissingSigner(meta.pubkey));
            }
        }
        Ok(self.try_send_as(vec![ix], "payer")?)
    }
}

fn key_string(key: [u8; 32]) -> String {
    Pubkey::new_from_array(key).to_string()
}

fn percent(bps: u16) -> f64 {
    f64::from(bps) / 100.0
}

fn ticks_to_fixture_price(
    ticks: u64,
    tick_size: u64,
    base_lot_decimals: i8,
    quote_decimals: u8,
) -> Result<FixturePrice, LocalnetConfigError> {
    let mut raw: u128 = u128::from(ticks)
        .checked_mul(u128::from(tick_size))
        .ok_or(LocalnetConfigError::MetadataOutOfRange("oracle price"))?;
    let mut expo = u32::from(quote_decimals);
    if base_lot_decimals >= 0 {
        let scale = 10_u128
            .checked_pow(base_lot_decimals as u32)
            .ok_or(LocalnetConfigError::MetadataOutOfRange("oracle price"))?;
        raw = raw
            .checked_mul(scale)
            .ok_or(LocalnetConfigError::MetadataOutOfRange("oracle price"))?;
    } else {
        expo = expo
            .checked_add(u32::from(base_lot_decimals.unsigned_abs()))
            .ok_or(LocalnetConfigError::MetadataOutOfRange("oracle price"))?;
    }
    while expo > 0 && raw.is_multiple_of(10) {
        raw /= 10;
        expo -= 1;
    }
    let value =
        u64::try_from(raw).map_err(|_| LocalnetConfigError::MetadataOutOfRange("oracle price"))?;
    let expo =
        u8::try_from(expo).map_err(|_| LocalnetConfigError::MetadataOutOfRange("oracle price"))?;
    Ok(FixturePrice { value, expo })
}

/// Unclamped median of stored non-divergent exchange spot samples, preferring a
/// fresh quorum when available.
fn raw_spot_index_price(metadata: &AccountPerpMetadata, current_slot: u64) -> (Ticks, bool) {
    let mark = &metadata.oracle_price().mark_price;
    let spot = &mark.spot_price_component;
    let samples = || {
        spot.last_exchange_spot_price
            .iter()
            .enumerate()
            .filter(|(index, sample)| {
                mark.oracle_data[*index].divergence_score == 0 && sample.ticks != Ticks::ZERO
            })
            .map(|(_, sample)| sample)
    };
    let mut prices: Vec<_> = samples()
        .filter(|sample| sample.slot.saturating_add(spot.stale_threshold) >= current_slot)
        .map(|sample| sample.ticks)
        .collect();
    let fresh = !prices.is_empty() && prices.len() >= usize::from(mark.min_oracle_responses);
    if !fresh {
        prices = samples().map(|sample| sample.ticks).collect();
    }
    prices.sort_unstable();
    let median = if prices.is_empty() {
        Ticks::ZERO
    } else {
        let middle = prices.len() / 2;
        if prices.len() % 2 == 0 {
            Ticks::new(
                ((u128::from(prices[middle - 1].as_inner())
                    + u128::from(prices[middle].as_inner()))
                    / 2) as u64,
            )
        } else {
            prices[middle]
        }
    };
    (median, fresh)
}

/// Match the core's `SpotPriceQuery::View`: prefer a fresh quorum, fall back
/// to stored non-divergent samples, then clamp commodity after-hours prices.
fn index_price(metadata: &AccountPerpMetadata, current_slot: u64) -> (Ticks, bool) {
    let (median, fresh) = raw_spot_index_price(metadata, current_slot);
    let flags = metadata.asset_flags();
    let price = if flags.is_commodity
        && flags.is_commodities_after_hours
        && let Some(baseline) = metadata.last_known_index_price()
    {
        let radius = metadata.commodities_after_hours_radius().as_inner();
        Ticks::new_saturating(median.as_inner().clamp(
            baseline.as_inner().saturating_sub(radius),
            baseline.as_inner().saturating_add(radius),
        ))
    } else {
        median
    };
    (price, fresh)
}

fn validate_collateral_price(
    symbol: &str,
    metadata: &SpotCollateralMetadata,
    fresh_index_prices: &std::collections::HashMap<u32, bool>,
    slot: u64,
) -> Result<(), LocalnetConfigError> {
    if !metadata.is_active() {
        return Ok(());
    }
    let fresh = match metadata.get_asset_id() {
        Some(asset_id) => fresh_index_prices.get(&asset_id).copied().unwrap_or(false),
        None => metadata.oracle_price().is_some_and(|price| {
            price.ticks() != Ticks::ZERO
                && price.tick_size().as_inner() != 0
                && price.stale_threshold_slots() > 0
                && slot.saturating_sub(price.last_update_slot()) <= price.stale_threshold_slots()
        }),
    };
    if fresh {
        Ok(())
    } else {
        Err(LocalnetConfigError::StaleCollateralPrice {
            symbol: symbol.into(),
            slot,
        })
    }
}

fn collateral_metadata_row(
    asset_index: u32,
    symbol: &str,
    metadata: &SpotCollateralMetadata,
) -> CollateralAssetMetadata {
    CollateralAssetMetadata {
        asset_index: i64::from(asset_index),
        symbol: symbol.into(),
        decimals: metadata.decimals(),
        metadata: None,
        spot: Some(SpotAssetConfig {
            mint: (metadata.mint_address() != [0; 32])
                .then(|| Pubkey::new_from_array(metadata.mint_address()).to_string()),
            is_active: metadata.is_active(),
            perp_asset_index: metadata.get_asset_id(),
            perp_market_symbol: None,
            max_per_trader_balance: metadata.max_per_trader_balance().into(),
            max_global_balance: metadata.max_global_balance().into(),
            curr_global_balance: metadata.curr_global_balance().into(),
            min_margin_discount_bps: metadata.min_margin_discount().as_inner(),
            max_margin_discount_bps: metadata.max_margin_discount().as_inner(),
            max_liquidation_discount_bps: metadata.max_liquidation_discount().as_inner(),
            min_liquidation_slippage_bps: metadata.min_liquidation_slippage().as_inner(),
            max_liquidation_size: metadata.max_liquidation_size().into(),
            oracle_price: metadata
                .oracle_price()
                .filter(|price| price.tick_size().as_inner() != 0)
                .map(|price| SpotOraclePriceView {
                    ticks: price.ticks().as_inner().into(),
                    tick_size: price.tick_size().as_inner().into(),
                    base_lot_decimals: price.base_lot_decimals(),
                    last_update_slot: Some(price.last_update_slot().into()),
                    last_update_timestamp: None,
                    stale_threshold_slots: Some(price.stale_threshold_slots().into()),
                    hard_stale_multiplier: None,
                }),
        }),
    }
}
