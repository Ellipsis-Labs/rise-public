//! Session, fee and conditional-order scenario controls.

use phoenix_rise_accounts::conditional_orders::ConditionalOrders;
use phoenix_rise_ix::admin::{
    CommodityMarketState, CommodityStateUpdate, ConfigError, ExchangeAdminBuilder, MarketAccounts,
    TraderFeeOverrides,
};
use phoenix_rise_ix::conditional_order::{
    ConditionalOrderKeeperAccounts, CreateConditionalOrdersAccountParams,
    PlacePositionConditionalOrderParams, TriggerOrderParams,
    create_create_conditional_orders_account_ix, create_execute_conditional_orders_ix,
    create_ping_conditional_orders_ix, create_place_position_conditional_order_ix,
};
use phoenix_rise_ix::constants::{PhoenixInstructionAddresses, get_conditional_orders_address};
use phoenix_rise_ix::types::{Direction, Side, StopLossOrderKind};
use phoenix_rise_math::{ScalarBounds, Ticks};
use solana_clock::Clock;
use solana_pubkey::Pubkey;

use crate::trading::{TradingError, parse_keys};
use crate::transactions::SentTransaction;
use crate::{FixtureActor, SdkLocalnetContext, parse_pubkey};

impl From<ConfigError> for TradingError {
    fn from(value: ConfigError) -> Self {
        Self::Configuration(value.into())
    }
}

impl SdkLocalnetContext {
    /// Set Phoenix's per-trader fee multipliers using the exchange market
    /// authority.
    pub fn set_trader_fees(
        &mut self,
        actor: &FixtureActor,
        fees: TraderFeeOverrides,
    ) -> Result<SentTransaction, TradingError> {
        let metadata = self.metadata_unchecked()?;
        let admin = self.scenario_admin(parse_pubkey(
            &metadata.keys().current_authorities.market_authority,
        )?)?;
        let ix = admin.update_trader_fees(
            parse_pubkey(&actor.trader_account)?,
            &parse_keys(&metadata.keys().global_trader_index)?,
            fees,
        )?;
        Ok(self.try_send_as(vec![ix.into()], "payer")?)
    }

    /// Enter after-hours using a last known index price in USD and Unix expiry
    /// seconds. The band constrains executions and aggressive resting
    /// orders; passive orders beyond the band may still rest, as they do on
    /// the deployed exchange.
    pub fn set_after_hours(
        &mut self,
        symbol: &str,
        index_price_usd: f64,
        expiry_timestamp: u64,
    ) -> Result<SentTransaction, TradingError> {
        let metadata = self.metadata_unchecked()?;
        let calculator = metadata
            .get_market_calculator(symbol)
            .ok_or_else(|| TradingError::MissingMarket(symbol.into()))?;
        let ticks = calculator.price_to_ticks(index_price_usd)?.as_inner();
        self.set_commodity_state(
            symbol,
            CommodityStateUpdate {
                state: CommodityMarketState::AfterHours,
                last_known_index_price: Some(ticks),
                last_index_expiry_timestamp: expiry_timestamp,
                ema_period_slots: None,
            },
        )
    }

    /// Reopen a commodity market in post-only mode.
    pub fn set_reopen(&mut self, symbol: &str) -> Result<SentTransaction, TradingError> {
        self.set_commodity_state(
            symbol,
            CommodityStateUpdate {
                state: CommodityMarketState::Reopen,
                last_known_index_price: None,
                last_index_expiry_timestamp: 0,
                ema_period_slots: None,
            },
        )
    }

    /// Return a commodity market to active trading without an after-hours band.
    pub fn set_open(&mut self, symbol: &str) -> Result<SentTransaction, TradingError> {
        self.set_commodity_state(
            symbol,
            CommodityStateUpdate {
                state: CommodityMarketState::Active,
                last_known_index_price: None,
                last_index_expiry_timestamp: 0,
                ema_period_slots: None,
            },
        )
    }

    pub fn set_after_hours_radius_bps(
        &mut self,
        symbol: &str,
        bps: u64,
    ) -> Result<SentTransaction, TradingError> {
        let metadata = self.metadata_unchecked()?;
        let admin = self.scenario_admin(parse_pubkey(
            &metadata.keys().current_authorities.risk_authority,
        )?)?;
        let ix = admin.update_after_hours_radius(
            parse_pubkey(&metadata.keys().perp_asset_map)?,
            symbol,
            bps,
        )?;
        Ok(self.try_send_as(vec![ix.into()], "payer")?)
    }

    /// Force-cancel a trader's resting orders that lie outside the current
    /// after-hours execution band, signed by `keeper`.
    pub fn force_cancel_after_hours(
        &mut self,
        trader: &FixtureActor,
        symbol: &str,
        keeper: &FixtureActor,
    ) -> Result<SentTransaction, TradingError> {
        let metadata = self.metadata_unchecked()?;
        let market = metadata
            .get_market(symbol)
            .ok_or_else(|| TradingError::MissingMarket(symbol.into()))?;
        let admin = self.scenario_admin(parse_pubkey(&keeper.pubkey)?)?;
        let ix = admin.force_cancel_after_hours(
            MarketAccounts {
                perp_asset_map: parse_pubkey(&metadata.keys().perp_asset_map)?,
                orderbook: parse_pubkey(&market.market_pubkey)?,
            },
            parse_pubkey(&trader.trader_account)?,
            &parse_keys(&metadata.keys().global_trader_index)?,
            &parse_keys(&metadata.keys().active_trader_buffer)?,
        )?;
        Ok(self.try_send(vec![ix.into()], keeper)?)
    }

    fn set_commodity_state(
        &mut self,
        symbol: &str,
        update: CommodityStateUpdate,
    ) -> Result<SentTransaction, TradingError> {
        let metadata = self.metadata_unchecked()?;
        let market = metadata
            .get_market(symbol)
            .ok_or_else(|| TradingError::MissingMarket(symbol.into()))?;
        let admin = self.scenario_admin(parse_pubkey(
            &metadata.keys().current_authorities.market_authority,
        )?)?;
        let ix = admin.update_commodity_market_state(
            MarketAccounts {
                perp_asset_map: parse_pubkey(&metadata.keys().perp_asset_map)?,
                orderbook: parse_pubkey(&market.market_pubkey)?,
            },
            &parse_keys(&metadata.keys().global_trader_index)?,
            &parse_keys(&metadata.keys().active_trader_buffer)?,
            update,
        )?;
        Ok(self.try_send_as(vec![ix.into()], "payer")?)
    }

    /// Advance Unix time without changing slot-based timers.
    pub fn advance_time(&mut self, seconds: u64) -> Result<(), TradingError> {
        let seconds = i64::try_from(seconds)
            .map_err(|_| TradingError::InvalidInput("time increment exceeds i64"))?;
        let mut clock: Clock = self.svm.get_sysvar();
        clock.unix_timestamp = clock
            .unix_timestamp
            .checked_add(seconds)
            .ok_or(TradingError::InvalidInput("clock timestamp overflow"))?;
        self.svm.set_sysvar(&clock);
        Ok(())
    }

    /// Create a collection with room for 16 conditional orders.
    pub fn create_conditional_orders_account(
        &mut self,
        actor: &FixtureActor,
    ) -> Result<SentTransaction, TradingError> {
        let ix = create_create_conditional_orders_account_ix(
            CreateConditionalOrdersAccountParams::builder()
                .payer(self.signer_pubkey("payer"))
                .trader_wallet(parse_pubkey(&actor.pubkey)?)
                .trader_account(parse_pubkey(&actor.trader_account)?)
                .capacity(16)
                .build()?,
        )?;
        Ok(self.try_send_as(vec![ix.into()], "payer")?)
    }

    /// Place an IOC stop-loss for the full current position at a USD trigger.
    /// Execution has no price limit; use the instruction builder for
    /// slippage-limited triggers.
    pub fn place_stop_loss(
        &mut self,
        actor: &FixtureActor,
        symbol: &str,
        trigger_usd: f64,
    ) -> Result<SentTransaction, TradingError> {
        self.place_position_trigger(actor, symbol, trigger_usd, false)
    }

    /// Place an IOC take-profit for the full current position at a USD trigger.
    pub fn place_take_profit(
        &mut self,
        actor: &FixtureActor,
        symbol: &str,
        trigger_usd: f64,
    ) -> Result<SentTransaction, TradingError> {
        self.place_position_trigger(actor, symbol, trigger_usd, true)
    }

    fn place_position_trigger(
        &mut self,
        actor: &FixtureActor,
        symbol: &str,
        trigger_usd: f64,
        take_profit: bool,
    ) -> Result<SentTransaction, TradingError> {
        let position = self.position(actor, symbol)?;
        if position.base_lots == 0 {
            return Err(TradingError::InvalidInput(
                "conditional order requires an open position",
            ));
        }
        let is_long = position.base_lots > 0;
        let greater = is_long == take_profit;
        let direction = if greater {
            Direction::GreaterThan
        } else {
            Direction::LessThan
        };
        let side = if is_long { Side::Ask } else { Side::Bid };
        let metadata = self.metadata_unchecked()?;
        let market = metadata
            .get_market(symbol)
            .ok_or_else(|| TradingError::MissingMarket(symbol.into()))?;
        let calculator = metadata
            .get_market_calculator(symbol)
            .ok_or_else(|| TradingError::MissingMarket(symbol.into()))?;
        let ticks = calculator.price_to_ticks(trigger_usd)?.as_inner();
        let trigger = TriggerOrderParams::new(
            direction,
            side,
            StopLossOrderKind::IOC,
            ticks,
            if is_long { 1 } else { Ticks::UPPER_BOUND },
        );
        let params = PlacePositionConditionalOrderParams::builder()
            .payer(self.signer_pubkey("payer"))
            .trader_wallet(parse_pubkey(&actor.pubkey)?)
            .trader_account(parse_pubkey(&actor.trader_account)?)
            .perp_asset_map(parse_pubkey(&metadata.keys().perp_asset_map)?)
            .orderbook(parse_pubkey(&market.market_pubkey)?)
            .spline_collection(parse_pubkey(&market.spline_pubkey)?)
            .global_trader_index(parse_keys(&metadata.keys().global_trader_index)?)
            .active_trader_buffer(parse_keys(&metadata.keys().active_trader_buffer)?)
            .asset_id(market.asset_id)
            .size_percent(100);
        let params = if greater {
            params.greater_trigger_order(trigger)
        } else {
            params.less_trigger_order(trigger)
        };
        let ix = create_place_position_conditional_order_ix(params.build()?)?;
        Ok(self.try_send_as(vec![ix.into()], "payer")?)
    }

    /// Execute the first active trigger crossed by the current mark for this
    /// trader and market, in collection index order. Each call executes at most
    /// one entry: a full-position close can invalidate other crossed entries.
    /// For a direct attempt, including rejection tests, use
    /// [`Self::execute_conditional_order`].
    pub fn execute_conditional_orders(
        &mut self,
        actor: &FixtureActor,
        symbol: &str,
    ) -> Result<SentTransaction, TradingError> {
        let position = self.position(actor, symbol)?;
        let trader = parse_pubkey(&actor.trader_account)?;
        let conditional_key = get_conditional_orders_address(&trader)?;
        let account = self
            .svm
            .get_account(&conditional_key)
            .ok_or(TradingError::MissingAccount(conditional_key))?;
        let orders = ConditionalOrders::try_from_account_bytes(&account.data)?;
        let accounts = self.conditional_order_keeper_accounts(actor, symbol)?;
        let mut ixs = vec![create_ping_conditional_orders_ix(accounts.clone())?.into()];
        'orders: for (index, order) in orders.iter().enumerate() {
            let order = order?;
            if order.asset_id() != position.asset_id || !order.is_active() {
                continue;
            }
            for (trigger, direction) in [
                (order.greater_trigger_order(), Direction::GreaterThan),
                (order.less_trigger_order(), Direction::LessThan),
            ] {
                let crossed = match direction {
                    Direction::GreaterThan => {
                        position.mark_price_ticks >= trigger.trigger_price().as_inner()
                    }
                    Direction::LessThan => {
                        position.mark_price_ticks <= trigger.trigger_price().as_inner()
                    }
                };
                if trigger.is_active() && crossed {
                    let index = u8::try_from(index).map_err(|_| {
                        TradingError::InvalidInput("conditional order index exceeds u8")
                    })?;
                    ixs.push(
                        create_execute_conditional_orders_ix(accounts.clone(), index, direction)?
                            .into(),
                    );
                    break 'orders;
                }
            }
        }
        if ixs.len() == 1 {
            return Err(TradingError::InvalidInput(
                "no conditional order trigger crossed",
            ));
        }
        Ok(self.try_send_as(ixs, "stop-loss-executor")?)
    }

    /// Ping conditional orders for `actor` on `symbol` in a standalone
    /// transaction without executing any trigger. Useful for cleaning up
    /// invalidated triggers separately from execution or negative tests.
    pub fn ping_conditional_orders(
        &mut self,
        actor: &FixtureActor,
        symbol: &str,
    ) -> Result<SentTransaction, TradingError> {
        let accounts = self.conditional_order_keeper_accounts(actor, symbol)?;
        let ping = create_ping_conditional_orders_ix(accounts)?;
        Ok(self.try_send_as(vec![ping.into()], "stop-loss-executor")?)
    }

    /// Execute a specific conditional-order leg directly, without batching a
    /// `ping` or pre-checking trigger crossing client-side. Preserves on-chain
    /// rejection diagnostics (such as `StopLossTriggerNotMet`) without rolling
    /// back ping cleanup.
    pub fn execute_conditional_order_unchecked(
        &mut self,
        actor: &FixtureActor,
        symbol: &str,
        index: u8,
        direction: Direction,
    ) -> Result<SentTransaction, TradingError> {
        let accounts = self.conditional_order_keeper_accounts(actor, symbol)?;
        let execute = create_execute_conditional_orders_ix(accounts, index, direction)?;
        Ok(self.try_send_as(vec![execute.into()], "stop-loss-executor")?)
    }

    /// Ping and execute a specific conditional-order leg. Phoenix validates the
    /// trigger and market state, and failures retain their on-chain
    /// diagnostics.
    pub fn execute_conditional_order(
        &mut self,
        actor: &FixtureActor,
        symbol: &str,
        index: u8,
        direction: Direction,
    ) -> Result<SentTransaction, TradingError> {
        let accounts = self.conditional_order_keeper_accounts(actor, symbol)?;
        let execute = create_execute_conditional_orders_ix(accounts.clone(), index, direction)?;
        Ok(self.try_send_as(
            vec![
                create_ping_conditional_orders_ix(accounts)?.into(),
                execute.into(),
            ],
            "stop-loss-executor",
        )?)
    }

    fn conditional_order_keeper_accounts(
        &self,
        actor: &FixtureActor,
        symbol: &str,
    ) -> Result<ConditionalOrderKeeperAccounts, TradingError> {
        let metadata = self.metadata_unchecked()?;
        let market = metadata
            .get_market(symbol)
            .ok_or_else(|| TradingError::MissingMarket(symbol.into()))?;
        Ok(ConditionalOrderKeeperAccounts::builder()
            .signer(self.signer_pubkey("stop-loss-executor"))
            .market_authority(parse_pubkey(
                &metadata.keys().current_authorities.market_authority,
            )?)
            .trader_account(parse_pubkey(&actor.trader_account)?)
            .perp_asset_map(parse_pubkey(&metadata.keys().perp_asset_map)?)
            .orderbook(parse_pubkey(&market.market_pubkey)?)
            .global_trader_index(parse_keys(&metadata.keys().global_trader_index)?)
            .active_trader_buffer(parse_keys(&metadata.keys().active_trader_buffer)?)
            .build()?)
    }

    fn scenario_admin(&self, authority: Pubkey) -> Result<ExchangeAdminBuilder, TradingError> {
        Ok(ExchangeAdminBuilder::with_addresses(
            authority,
            PhoenixInstructionAddresses {
                program_id: parse_pubkey(&self.fixture.programs.phoenix_eternal)?,
                log_authority: parse_pubkey(&self.fixture.addresses.log_authority)?,
                global_configuration: parse_pubkey(&self.fixture.addresses.global_config)?,
            },
        ))
    }
}
