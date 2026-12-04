//! Trading helpers that resolve accounts and precision from the running
//! exchange.

use phoenix_rise_accounts::common::PhoenixAccountDecodeError;
use phoenix_rise_accounts::trader::TraderHeader;
use phoenix_rise_ix::cancel_orders::{CancelAllParams, create_cancel_all_ix};
use phoenix_rise_ix::delegate_trader::{DelegateTraderParams, create_delegate_trader_ix};
use phoenix_rise_ix::error::PhoenixIxError;
use phoenix_rise_ix::flight::{ProxyInstructionParams, create_proxy_instruction_ix};
use phoenix_rise_ix::hawkeye::{
    HAWKEYE_PROGRAM_ID, HawkeyeReturnData, HawkeyeReturnDataError, HawkeyeTraderViewAccounts,
    ViewAssetReturn, ViewMarginReturn, create_hawkeye_view_margin_for_asset_ix,
    create_hawkeye_view_margin_ix, decode_hawkeye_return_data,
};
use phoenix_rise_ix::limit_order::{LimitOrderParams, create_place_limit_order_ix};
use phoenix_rise_ix::market_order::{MarketOrderParams, create_place_market_order_ix};
use phoenix_rise_ix::register_trader::{RegisterTraderParams, create_register_trader_ix};
use phoenix_rise_ix::sync_parent_to_child::{
    SyncParentToChildParams, create_sync_parent_to_child_ix,
};
use phoenix_rise_ix::transfer_collateral::{
    TransferCollateralParams, create_transfer_collateral_ix,
};
use phoenix_rise_ix::types::{OrderFlags, SelfTradeBehavior, Side};
use phoenix_rise_math::quantities::MathError;
use phoenix_rise_math::{RoundingMode, quote_usd_to_quote_lots};
use solana_instruction::Instruction;
use solana_pubkey::Pubkey;

use crate::transactions::{LocalnetTransactionError, SentTransaction};
use crate::{
    FixtureActor, LocalnetConfigError, SdkLocalnetContext, SdkLocalnetFixtureError, parse_pubkey,
};

/// Order quantity expressed in base units (rounded down to lots) or exact base
/// lots (for example `position.base_lots.unsigned_abs()`).
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum OrderSize {
    BaseUnits(f64),
    BaseLots(u64),
}

/// Optional signer, flags, and execution controls for
/// [`SdkLocalnetContext::limit_order_with`] and
/// [`SdkLocalnetContext::market_order_with`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[must_use]
pub struct OrderOptions {
    signer: Option<Pubkey>,
    order_flags: OrderFlags,
    min_base_lots_to_fill: u64,
    post_only: Option<bool>,
    self_trade_behavior: Option<SelfTradeBehavior>,
    client_order_id: Option<u128>,
    last_valid_slot: Option<u64>,
    cancel_existing: bool,
}

impl Default for OrderOptions {
    fn default() -> Self {
        Self {
            signer: None,
            order_flags: OrderFlags::None,
            min_base_lots_to_fill: 1,
            post_only: None,
            self_trade_behavior: None,
            client_order_id: None,
            last_valid_slot: None,
            cancel_existing: false,
        }
    }
}

impl OrderOptions {
    /// Override the signing authority (e.g. primary `position_authority` or
    /// consumer program PDA). Defaults to the actor's own authority pubkey.
    pub fn signer(mut self, signer: Pubkey) -> Self {
        self.signer = Some(signer);
        self
    }

    pub fn reduce_only(mut self, reduce_only: bool) -> Self {
        self.order_flags = if reduce_only {
            OrderFlags::ReduceOnly
        } else {
            OrderFlags::None
        };
        self
    }

    pub fn order_flags(mut self, order_flags: OrderFlags) -> Self {
        self.order_flags = order_flags;
        self
    }

    /// Minimum base lots that must fill on a market (IOC) order. Defaults to 1.
    pub fn min_base_lots_to_fill(mut self, lots: u64) -> Self {
        self.min_base_lots_to_fill = lots;
        self
    }

    /// Place a limit order as post-only (`slide = false` rejects crossing
    /// prices; `slide = true` reprices to the best non-crossing tick).
    pub fn post_only(mut self, slide: bool) -> Self {
        self.post_only = Some(slide);
        self
    }

    pub fn self_trade_behavior(mut self, behavior: SelfTradeBehavior) -> Self {
        self.self_trade_behavior = Some(behavior);
        self
    }

    pub fn client_order_id(mut self, id: u128) -> Self {
        self.client_order_id = Some(id);
        self
    }

    pub fn last_valid_slot(mut self, slot: u64) -> Self {
        self.last_valid_slot = Some(slot);
        self
    }

    pub fn cancel_existing(mut self, cancel_existing: bool) -> Self {
        self.cancel_existing = cancel_existing;
        self
    }
}

/// Errors constructing or executing local trading scenarios.
#[derive(Debug, thiserror::Error)]
pub enum TradingError {
    #[error(transparent)]
    Configuration(#[from] LocalnetConfigError),
    #[error(transparent)]
    Instruction(#[from] PhoenixIxError),
    #[error(transparent)]
    Fixture(#[from] SdkLocalnetFixtureError),
    #[error(transparent)]
    Account(#[from] PhoenixAccountDecodeError),
    #[error(transparent)]
    Math(#[from] MathError),
    #[error(transparent)]
    Transaction(#[from] LocalnetTransactionError),
    #[error(transparent)]
    Hawkeye(#[from] HawkeyeReturnDataError),
    #[error("market {0} is not present in the exchange")]
    MissingMarket(String),
    #[error("account {0} is not present in LiteSVM")]
    MissingAccount(Pubkey),
    #[error("invalid scenario input: {0}")]
    InvalidInput(&'static str),
}

impl SdkLocalnetContext {
    /// Construct a limit order. Size is in base units; price is USD per base
    /// unit. Sizes round down to lots; bids round down and asks round up to
    /// ticks.
    pub fn limit_order(
        &self,
        actor: &FixtureActor,
        symbol: &str,
        side: Side,
        size: f64,
        price_usd: f64,
    ) -> Result<Instruction, TradingError> {
        self.limit_order_as(
            parse_pubkey(&actor.pubkey)?,
            actor,
            symbol,
            side,
            size,
            price_usd,
        )
    }

    /// Construct a limit order signed by the owner or primary position
    /// authority.
    pub fn limit_order_as(
        &self,
        signer: Pubkey,
        actor: &FixtureActor,
        symbol: &str,
        side: Side,
        size: f64,
        price_usd: f64,
    ) -> Result<Instruction, TradingError> {
        self.limit_order_with(
            actor,
            symbol,
            side,
            OrderSize::BaseUnits(size),
            price_usd,
            OrderOptions::default().signer(signer),
        )
    }

    /// Construct a post-only (non-sliding) limit order for `actor`.
    pub fn post_only_order(
        &self,
        actor: &FixtureActor,
        symbol: &str,
        side: Side,
        size: f64,
        price_usd: f64,
    ) -> Result<Instruction, TradingError> {
        self.limit_order_with(
            actor,
            symbol,
            side,
            OrderSize::BaseUnits(size),
            price_usd,
            OrderOptions::default().post_only(false),
        )
    }

    /// Construct a post-only (non-sliding) limit order signed by the owner or
    /// primary position authority.
    pub fn post_only_order_as(
        &self,
        signer: Pubkey,
        actor: &FixtureActor,
        symbol: &str,
        side: Side,
        size: f64,
        price_usd: f64,
    ) -> Result<Instruction, TradingError> {
        self.limit_order_with(
            actor,
            symbol,
            side,
            OrderSize::BaseUnits(size),
            price_usd,
            OrderOptions::default().signer(signer).post_only(false),
        )
    }

    /// Construct a limit or post-only order with explicit lot or base-unit
    /// sizing and [`OrderOptions`].
    pub fn limit_order_with(
        &self,
        actor: &FixtureActor,
        symbol: &str,
        side: Side,
        size: OrderSize,
        price_usd: f64,
        options: OrderOptions,
    ) -> Result<Instruction, TradingError> {
        let signer = match options.signer {
            Some(signer) => signer,
            None => parse_pubkey(&actor.pubkey)?,
        };
        let metadata = self.metadata_unchecked()?;
        let market = metadata
            .get_market(symbol)
            .ok_or_else(|| TradingError::MissingMarket(symbol.into()))?;
        let calculator = metadata
            .get_market_calculator(symbol)
            .ok_or_else(|| TradingError::MissingMarket(symbol.into()))?;
        let lots = match size {
            OrderSize::BaseUnits(units) => calculator
                .base_units_to_lots(units, RoundingMode::Floor)?
                .as_inner(),
            OrderSize::BaseLots(lots) => lots,
        };
        if lots == 0 {
            return Err(TradingError::InvalidInput("size is below one base lot"));
        }
        let mut builder = LimitOrderParams::builder()
            .trader(signer)
            .trader_account(parse_pubkey(&actor.trader_account)?)
            .perp_asset_map(parse_pubkey(&metadata.keys().perp_asset_map)?)
            .orderbook(parse_pubkey(&market.market_pubkey)?)
            .spline_collection(parse_pubkey(&market.spline_pubkey)?)
            .global_trader_index(parse_keys(&metadata.keys().global_trader_index)?)
            .active_trader_buffer(parse_keys(&metadata.keys().active_trader_buffer)?)
            .side(side)
            .num_base_lots(lots)
            .price_in_ticks(calculator.order_price_to_ticks(price_usd, side)?.as_inner())
            .order_flags(options.order_flags)
            .cancel_existing(options.cancel_existing)
            .symbol(symbol)
            .subaccount_index(actor.subaccount_index);
        if let Some(slide) = options.post_only {
            builder = builder.post_only(slide);
        }
        if let Some(behavior) = options.self_trade_behavior {
            builder = builder.self_trade_behavior(behavior);
        }
        if let Some(id) = options.client_order_id {
            builder = builder.client_order_id(id);
        }
        if let Some(slot) = options.last_valid_slot {
            builder = builder.last_valid_slot(slot);
        }
        Ok(create_place_limit_order_ix(builder.build()?)?.into())
    }

    /// Construct an immediate-or-cancel order with a USD execution-price limit.
    /// At least one base lot must fill; otherwise the transaction fails.
    pub fn market_order(
        &self,
        actor: &FixtureActor,
        symbol: &str,
        side: Side,
        size: f64,
        price_usd: f64,
    ) -> Result<Instruction, TradingError> {
        self.market_order_as(
            parse_pubkey(&actor.pubkey)?,
            actor,
            symbol,
            side,
            size,
            price_usd,
        )
    }

    /// Construct an IOC order signed by the owner or primary position
    /// authority.
    pub fn market_order_as(
        &self,
        signer: Pubkey,
        actor: &FixtureActor,
        symbol: &str,
        side: Side,
        size: f64,
        price_usd: f64,
    ) -> Result<Instruction, TradingError> {
        self.market_order_with(
            actor,
            symbol,
            side,
            OrderSize::BaseUnits(size),
            price_usd,
            OrderOptions::default().signer(signer),
        )
    }

    /// Construct an IOC market order with explicit lot or base-unit sizing and
    /// [`OrderOptions`] (such as `reduce_only` and `min_base_lots_to_fill`).
    pub fn market_order_with(
        &self,
        actor: &FixtureActor,
        symbol: &str,
        side: Side,
        size: OrderSize,
        price_usd: f64,
        options: OrderOptions,
    ) -> Result<Instruction, TradingError> {
        if options.post_only.is_some() {
            return Err(TradingError::InvalidInput(
                "post_only applies only to limit orders",
            ));
        }
        let signer = match options.signer {
            Some(signer) => signer,
            None => parse_pubkey(&actor.pubkey)?,
        };
        let metadata = self.metadata_unchecked()?;
        let market = metadata
            .get_market(symbol)
            .ok_or_else(|| TradingError::MissingMarket(symbol.into()))?;
        let calculator = metadata
            .get_market_calculator(symbol)
            .ok_or_else(|| TradingError::MissingMarket(symbol.into()))?;
        let lots = match size {
            OrderSize::BaseUnits(units) => calculator
                .base_units_to_lots(units, RoundingMode::Floor)?
                .as_inner(),
            OrderSize::BaseLots(lots) => lots,
        };
        if lots == 0 {
            return Err(TradingError::InvalidInput("size is below one base lot"));
        }
        let mut builder = MarketOrderParams::builder()
            .min_base_lots_to_fill(options.min_base_lots_to_fill)
            .trader(signer)
            .trader_account(parse_pubkey(&actor.trader_account)?)
            .perp_asset_map(parse_pubkey(&metadata.keys().perp_asset_map)?)
            .orderbook(parse_pubkey(&market.market_pubkey)?)
            .spline_collection(parse_pubkey(&market.spline_pubkey)?)
            .global_trader_index(parse_keys(&metadata.keys().global_trader_index)?)
            .active_trader_buffer(parse_keys(&metadata.keys().active_trader_buffer)?)
            .side(side)
            .num_base_lots(lots)
            .price_in_ticks(calculator.order_price_to_ticks(price_usd, side)?.as_inner())
            .order_flags(options.order_flags)
            .cancel_existing(options.cancel_existing)
            .symbol(symbol)
            .subaccount_index(actor.subaccount_index);
        if let Some(behavior) = options.self_trade_behavior {
            builder = builder.self_trade_behavior(behavior);
        }
        if let Some(id) = options.client_order_id {
            builder = builder.client_order_id(id);
        }
        if let Some(slot) = options.last_valid_slot {
            builder = builder.last_valid_slot(slot);
        }
        Ok(create_place_market_order_ix(builder.build()?)?.into())
    }

    /// Construct a `CancelAll` instruction for `actor` on `symbol`.
    pub fn cancel_all(
        &self,
        actor: &FixtureActor,
        symbol: &str,
    ) -> Result<Instruction, TradingError> {
        self.cancel_all_as(parse_pubkey(&actor.pubkey)?, actor, symbol)
    }

    /// Construct a `CancelAll` instruction signed by the owner or primary
    /// position authority.
    pub fn cancel_all_as(
        &self,
        signer: Pubkey,
        actor: &FixtureActor,
        symbol: &str,
    ) -> Result<Instruction, TradingError> {
        let metadata = self.metadata_unchecked()?;
        let market = metadata
            .get_market(symbol)
            .ok_or_else(|| TradingError::MissingMarket(symbol.into()))?;
        Ok(create_cancel_all_ix(
            CancelAllParams::builder()
                .trader(signer)
                .trader_account(parse_pubkey(&actor.trader_account)?)
                .perp_asset_map(parse_pubkey(&metadata.keys().perp_asset_map)?)
                .orderbook(parse_pubkey(&market.market_pubkey)?)
                .spline_collection(parse_pubkey(&market.spline_pubkey)?)
                .global_trader_index(parse_keys(&metadata.keys().global_trader_index)?)
                .active_trader_buffer(parse_keys(&metadata.keys().active_trader_buffer)?)
                .build()?,
        )?
        .into())
    }

    /// Wrap a Phoenix instruction with the registered builder's Flight fee.
    /// The trader account determines whether a delegated collateral-transfer
    /// tail is needed.
    pub fn with_builder_fee(
        &self,
        builder: &FixtureActor,
        instruction: Instruction,
    ) -> Result<Instruction, TradingError> {
        self.with_builder_fee_override(builder, instruction, None)
    }

    /// Wrap an instruction, optionally overriding the registered builder fee in
    /// bps.
    pub fn with_builder_fee_override(
        &self,
        builder: &FixtureActor,
        instruction: Instruction,
        fee_bps: Option<u64>,
    ) -> Result<Instruction, TradingError> {
        let program = parse_pubkey(&self.fixture.programs.phoenix_eternal)?;
        if instruction.program_id != program {
            return Err(TradingError::InvalidInput(
                "Flight requires a Phoenix instruction",
            ));
        }
        let signer_and_owner = instruction
            .accounts
            .iter()
            .filter(|meta| meta.is_writable)
            .find_map(|meta| {
                let account = self.svm.get_account(&meta.pubkey)?;
                if account.owner != program {
                    return None;
                }
                let trader = TraderHeader::try_from_account_bytes(&account.data).ok()?;
                let owner = Pubkey::new_from_array(*trader.authority());
                let position_authority = Pubkey::new_from_array(*trader.position_authority());
                instruction
                    .accounts
                    .iter()
                    .find(|meta| {
                        meta.is_signer
                            && (meta.pubkey == owner || meta.pubkey == position_authority)
                    })
                    .map(|meta| (meta.pubkey, owner))
            })
            .ok_or(TradingError::InvalidInput(
                "instruction has no trader with an owner or position-authority signer",
            ))?;
        let mut params = ProxyInstructionParams::builder()
            .builder_authority(parse_pubkey(&builder.pubkey)?)
            .builder_trader_account(parse_pubkey(&builder.trader_account)?)
            .trader_wallet(signer_and_owner.0)
            .inner_instruction(phoenix_rise_ix::types::Instruction {
                program_id: instruction.program_id,
                data: instruction.data,
                accounts: instruction
                    .accounts
                    .into_iter()
                    .map(|meta| phoenix_rise_ix::types::AccountMeta {
                        pubkey: meta.pubkey,
                        is_signer: meta.is_signer,
                        is_writable: meta.is_writable,
                    })
                    .collect(),
            });
        if signer_and_owner.0 != signer_and_owner.1 {
            params = params.root_authority(parse_pubkey(
                &self
                    .metadata_unchecked()?
                    .keys()
                    .current_authorities
                    .root_authority,
            )?);
        }
        if let Some(fee) = fee_bps {
            params = params.fee_bps_override(fee);
        }
        Ok(create_proxy_instruction_ix(params.build()?)?.into())
    }

    pub fn delegate_position_authority(
        &mut self,
        actor: &FixtureActor,
        position_authority: Pubkey,
    ) -> Result<SentTransaction, TradingError> {
        let ix = create_delegate_trader_ix(
            DelegateTraderParams::builder()
                .trader_wallet(parse_pubkey(&actor.pubkey)?)
                .trader_account(parse_pubkey(&actor.trader_account)?)
                .new_position_authority(position_authority)
                .build()?,
        )?;
        Ok(self.try_send(vec![ix.into()], actor)?)
    }

    pub fn reset_position_authority(
        &mut self,
        actor: &FixtureActor,
    ) -> Result<SentTransaction, TradingError> {
        self.delegate_position_authority(actor, parse_pubkey(&actor.pubkey)?)
    }

    /// Register an isolated child, synchronize its parent settings and fund it
    /// with USD collateral. Returns an actor that shares the parent's
    /// wallet and can use all trading helpers.
    pub fn open_funded_child(
        &mut self,
        parent: &FixtureActor,
        subaccount_index: u8,
        collateral_usd: f64,
    ) -> Result<FixtureActor, TradingError> {
        if parent.subaccount_index != 0 || subaccount_index == 0 {
            return Err(TradingError::InvalidInput(
                "requires a cross-margin parent and nonzero child index",
            ));
        }
        let amount = quote_usd_to_quote_lots(collateral_usd)?.as_inner();
        if amount == 0 {
            return Err(TradingError::InvalidInput("child funding must be positive"));
        }
        let wallet = parse_pubkey(&parent.pubkey)?;
        let parent_key = parse_pubkey(&parent.trader_account)?;
        let program = parse_pubkey(&self.fixture.programs.phoenix_eternal)?;
        let parent_account = self
            .svm
            .get_account(&parent_key)
            .ok_or(TradingError::MissingAccount(parent_key))?;
        let header = TraderHeader::try_from_account_bytes(&parent_account.data)?;
        let pda_index = header.trader_pda_index;
        let child_key = Pubkey::find_program_address(
            &[b"trader", wallet.as_ref(), &[pda_index, subaccount_index]],
            &program,
        )
        .0;
        let metadata = self.metadata_unchecked()?;
        let gti = parse_keys(&metadata.keys().global_trader_index)?;
        let atb = parse_keys(&metadata.keys().active_trader_buffer)?;
        let ixs = vec![
            create_register_trader_ix(
                RegisterTraderParams::builder()
                    .payer(self.signer_pubkey("payer"))
                    .trader(wallet)
                    .trader_account(child_key)
                    .max_positions(1)
                    .trader_pda_index(pda_index)
                    .subaccount_index(subaccount_index)
                    .disable_collateral_sweep(true)
                    .build()?,
            )?
            .into(),
            create_sync_parent_to_child_ix(
                SyncParentToChildParams::builder()
                    .trader_wallet(wallet)
                    .parent_trader_account(parent_key)
                    .child_trader_account(child_key)
                    .global_trader_index(gti.clone())
                    .build()?,
            )?
            .into(),
            create_transfer_collateral_ix(
                TransferCollateralParams::builder()
                    .trader(wallet)
                    .src_trader_account(parent_key)
                    .dst_trader_account(child_key)
                    .perp_asset_map(parse_pubkey(&metadata.keys().perp_asset_map)?)
                    .global_trader_index(gti)
                    .active_trader_buffer(atb)
                    .amount(amount)
                    .build()?,
            )?
            .into(),
        ];
        self.try_send_as(ixs, "payer")?;
        let mut child = parent.clone();
        child.name = format!("{}:{subaccount_index}", parent.name);
        child.trader_account = child_key.to_string();
        child.subaccount_index = subaccount_index;
        child.initial_usdc_atoms = 0;
        child.phoenix_deposit_atoms = amount;
        Ok(child)
    }

    /// Read a trader's live margin through Hawkeye, including active-buffer
    /// positions and unsettled funding. This does not settle the account.
    pub fn margin(&mut self, actor: &FixtureActor) -> Result<ViewMarginReturn, TradingError> {
        let ix = create_hawkeye_view_margin_ix(self.trader_view_accounts(actor)?);
        let result = self.try_send_as(vec![ix.into()], "payer")?;
        match self.decode_view(&result)? {
            HawkeyeReturnData::Margin(view) => Ok(view),
            _ => Err(TradingError::InvalidInput("unexpected Hawkeye return kind")),
        }
    }

    /// Read the trader's live position and margin for any market symbol,
    /// including unsettled funding. This does not settle the account.
    pub fn position(
        &mut self,
        actor: &FixtureActor,
        symbol: &str,
    ) -> Result<ViewAssetReturn, TradingError> {
        let asset_id = self
            .metadata_unchecked()?
            .get_market(symbol)
            .ok_or_else(|| TradingError::MissingMarket(symbol.into()))?
            .asset_id;
        let ix =
            create_hawkeye_view_margin_for_asset_ix(self.trader_view_accounts(actor)?, asset_id);
        let result = self.try_send_as(vec![ix.into()], "payer")?;
        match self.decode_view(&result)? {
            HawkeyeReturnData::Asset(view) => Ok(view),
            _ => Err(TradingError::InvalidInput("unexpected Hawkeye return kind")),
        }
    }

    fn trader_view_accounts(
        &self,
        actor: &FixtureActor,
    ) -> Result<HawkeyeTraderViewAccounts, TradingError> {
        let metadata = self.metadata_unchecked()?;
        Ok(HawkeyeTraderViewAccounts {
            phoenix_program_id: parse_pubkey(&self.fixture.programs.phoenix_eternal)?,
            global_config: parse_pubkey(&metadata.keys().global_config)?,
            global_trader_index: parse_keys(&metadata.keys().global_trader_index)?,
            active_trader_buffer: parse_keys(&metadata.keys().active_trader_buffer)?,
            perp_asset_map: parse_pubkey(&metadata.keys().perp_asset_map)?,
            trader: parse_pubkey(&actor.trader_account)?,
        })
    }

    fn decode_view(&self, result: &SentTransaction) -> Result<HawkeyeReturnData, TradingError> {
        if result.metadata.return_data.program_id != HAWKEYE_PROGRAM_ID {
            return Err(TradingError::InvalidInput("missing Hawkeye return data"));
        }
        Ok(decode_hawkeye_return_data(
            &result.metadata.return_data.data,
        )?)
    }
}

pub(crate) fn parse_keys(keys: &[String]) -> Result<Vec<Pubkey>, SdkLocalnetFixtureError> {
    keys.iter().map(|key| parse_pubkey(key)).collect()
}
