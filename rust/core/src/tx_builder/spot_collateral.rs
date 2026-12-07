//! Spot collateral (native SOL and SPL) deposit, withdrawal, transfer and
//! sweep builders.

use std::str::FromStr;

use phoenix_rise_ix::prelude::{
    MarketOrderParams, OrderFlags, PhoenixIxError, SelfTradeBehavior, Side, SpotCollateralToken,
    SyncNativeParams, SyncSpotParams, TransferNativeSolFromChildToParentParams,
    TransferNativeSolParams, TransferSpotFromChildToParentParams, TransferSpotParams,
    WithdrawNativeSolAction, WithdrawNativeSolParams, WithdrawSpotAction, WithdrawSpotParams,
    create_associated_token_account_idempotent_ix, create_deposit_native_sol_ixs,
    create_deposit_spot_ixs, create_realloc_trader_ix, create_sync_native_ix, create_sync_spot_ix,
    create_transfer_native_sol_from_child_to_parent_ix, create_transfer_native_sol_ix,
    create_transfer_spot_from_child_to_parent_ix, create_transfer_spot_ix,
    create_withdraw_native_sol_ix, create_withdraw_spot_ix, create_withdraw_spot_with_fee_ix,
    get_associated_token_address, get_trader_wallet_address,
};
use phoenix_rise_math::{MathError, NATIVE_SOL_ASSET_INDEX};
use solana_instruction::Instruction;
use solana_pubkey::Pubkey;

use super::{
    PhoenixTxBuilder, PhoenixTxBuilderError, parse_active_trader_buffer_pubkeys,
    parse_global_trader_index_pubkeys,
};
use crate::{CROSS_MARGIN_SUBACCOUNT_IDX, Trader};

/// Options for isolated → cross (child → parent) spot collateral sweeps.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct SpotSweepOptions {
    /// The parent already has room for each swept asset's balance entry, so
    /// `ReallocTrader` is left out. `ReallocTrader` needs an active exchange,
    /// while the sweeps themselves also run during maintenance. Defaults to
    /// `false`, which reserves capacity first.
    pub parent_capacity_prepared: bool,
    /// Close-and-sweep only: when the child's settled quote balance
    /// (collateral plus every position's unsettled funding) is negative,
    /// transfer that debt from the parent to the child before the spot
    /// sweeps, which are silent no-ops while the child's quote balance is
    /// negative. The amount comes from the [`Trader`] snapshot, so it leaves
    /// out PnL the builder's own closing orders realize. Building fails
    /// with [`PhoenixTxBuilderError::InsufficientParentCollateral`] when the
    /// parent snapshot cannot cover it. Defaults to `false`.
    pub cover_quote_debt_from_parent: bool,
}

impl SpotSweepOptions {
    /// Sets [`Self::cover_quote_debt_from_parent`].
    #[must_use]
    pub fn with_cover_quote_debt_from_parent(mut self, cover_quote_debt_from_parent: bool) -> Self {
        self.cover_quote_debt_from_parent = cover_quote_debt_from_parent;
        self
    }
}

/// Exchange-wide accounts shared by the spot collateral instructions.
struct CollateralAccounts {
    perp_asset_map: Pubkey,
    global_trader_index: Vec<Pubkey>,
    active_trader_buffer: Vec<Pubkey>,
}

fn into_solana(ixs: Vec<phoenix_rise_ix::types::Instruction>) -> Vec<Instruction> {
    ixs.into_iter().map(Into::into).collect()
}

impl PhoenixTxBuilder<'_> {
    fn collateral_accounts(&self) -> Result<CollateralAccounts, PhoenixTxBuilderError> {
        let keys = self.metadata.keys();
        Ok(CollateralAccounts {
            perp_asset_map: Pubkey::from_str(&keys.perp_asset_map)?,
            global_trader_index: parse_global_trader_index_pubkeys(&keys.global_trader_index)?,
            active_trader_buffer: parse_active_trader_buffer_pubkeys(&keys.active_trader_buffer)?,
        })
    }

    fn sync_ix(
        &self,
        trader_pda: Pubkey,
        token: SpotCollateralToken,
    ) -> Result<Instruction, PhoenixTxBuilderError> {
        let accounts = self.collateral_accounts()?;
        let ix = match token {
            SpotCollateralToken::NativeSol => create_sync_native_ix(
                SyncNativeParams::builder()
                    .trader_account(trader_pda)
                    .global_trader_index(accounts.global_trader_index)
                    .active_trader_buffer(accounts.active_trader_buffer)
                    .build()?,
            )?,
            SpotCollateralToken::Spl { mint } => create_sync_spot_ix(
                SyncSpotParams::builder()
                    .trader_account(trader_pda)
                    .mint(mint)
                    .perp_asset_map(accounts.perp_asset_map)
                    .global_trader_index(accounts.global_trader_index)
                    .active_trader_buffer(accounts.active_trader_buffer)
                    .build()?,
            )?,
        };
        Ok(ix.into())
    }

    /// Build a native SOL deposit: reserve trader capacity, transfer
    /// `lamports` from `authority`, then sync them into collateral.
    ///
    /// The sync credits the deposit only up to the per-trader and
    /// exchange-wide caps; check headroom with
    /// [`phoenix_rise_math::spot_collateral_headroom`] first. Works for the
    /// cross-margin subaccount and isolated subaccounts alike.
    pub fn build_deposit_native_sol(
        &self,
        authority: Pubkey,
        trader_pda: Pubkey,
        lamports: u64,
    ) -> Result<Vec<Instruction>, PhoenixTxBuilderError> {
        let accounts = self.collateral_accounts()?;
        let sync = SyncNativeParams::builder()
            .trader_account(trader_pda)
            .global_trader_index(accounts.global_trader_index)
            .active_trader_buffer(accounts.active_trader_buffer)
            .build()?;
        Ok(into_solana(create_deposit_native_sol_ixs(
            authority, authority, lamports, sync,
        )?))
    }

    /// Build an SPL spot collateral deposit of `amount` native units of
    /// `mint`: reserve trader capacity, create the custody ATA if needed,
    /// transfer from `source_token_account` (default: `authority`'s ATA for
    /// `mint`), then sync.
    ///
    /// The sync credits the deposit only up to the per-trader and
    /// exchange-wide caps.
    pub fn build_deposit_spot(
        &self,
        authority: Pubkey,
        trader_pda: Pubkey,
        mint: Pubkey,
        source_token_account: Option<Pubkey>,
        amount: u64,
    ) -> Result<Vec<Instruction>, PhoenixTxBuilderError> {
        let accounts = self.collateral_accounts()?;
        let source = match source_token_account {
            Some(source) => source,
            None => get_associated_token_address(&authority, &mint)?,
        };
        let sync = SyncSpotParams::builder()
            .trader_account(trader_pda)
            .mint(mint)
            .perp_asset_map(accounts.perp_asset_map)
            .global_trader_index(accounts.global_trader_index)
            .active_trader_buffer(accounts.active_trader_buffer)
            .build()?;
        Ok(into_solana(create_deposit_spot_ixs(
            authority, authority, source, amount, sync,
        )?))
    }

    /// Build a native SOL withdrawal to `destination` (default: `authority`).
    ///
    /// [`WithdrawNativeSolAction::AllExcess`] sweeps only uncounted lamports
    /// and is margin-free; the other actions are margin checked and may be
    /// throttled.
    pub fn build_withdraw_native_sol(
        &self,
        authority: Pubkey,
        trader_pda: Pubkey,
        destination: Option<Pubkey>,
        action: WithdrawNativeSolAction,
    ) -> Result<Vec<Instruction>, PhoenixTxBuilderError> {
        let accounts = self.collateral_accounts()?;
        let params = WithdrawNativeSolParams::builder()
            .trader(authority)
            .trader_account(trader_pda)
            .perp_asset_map(accounts.perp_asset_map)
            .destination(destination.unwrap_or(authority))
            .withdraw_queue(Pubkey::from_str(&self.metadata.keys().withdraw_queue)?)
            .global_trader_index(accounts.global_trader_index)
            .active_trader_buffer(accounts.active_trader_buffer)
            .action(action)
            .build()?;
        Ok(vec![create_withdraw_native_sol_ix(params)?.into()])
    }

    /// Build an SPL spot collateral withdrawal of `mint` to
    /// `destination` (default: `authority`'s ATA for `mint`, created
    /// idempotently first).
    ///
    /// With `charge_fee`, uses the fee-charging withdrawal, which debits the
    /// configured fee from the trader's quote collateral.
    pub fn build_withdraw_spot(
        &self,
        authority: Pubkey,
        trader_pda: Pubkey,
        mint: Pubkey,
        destination: Option<Pubkey>,
        action: WithdrawSpotAction,
        charge_fee: bool,
    ) -> Result<Vec<Instruction>, PhoenixTxBuilderError> {
        let accounts = self.collateral_accounts()?;
        let mut ixs = Vec::new();
        let destination = match destination {
            Some(destination) => destination,
            None => {
                ixs.push(
                    create_associated_token_account_idempotent_ix(authority, authority, mint)?
                        .into(),
                );
                get_associated_token_address(&authority, &mint)?
            }
        };
        let params = WithdrawSpotParams::builder()
            .trader(authority)
            .trader_account(trader_pda)
            .mint(mint)
            .perp_asset_map(accounts.perp_asset_map)
            .destination(destination)
            .withdraw_queue(Pubkey::from_str(&self.metadata.keys().withdraw_queue)?)
            .global_trader_index(accounts.global_trader_index)
            .active_trader_buffer(accounts.active_trader_buffer)
            .action(action)
            .build()?;
        let ix = if charge_fee {
            create_withdraw_spot_with_fee_ix(params)?
        } else {
            create_withdraw_spot_ix(params)?
        };
        ixs.push(ix.into());
        Ok(ixs)
    }

    /// Sync a spot collateral asset, then withdraw whatever the sync left
    /// uncounted ([`WithdrawNativeSolAction::AllExcess`]) back to
    /// `authority`.
    ///
    /// Reallocates the trader account first, since the sync may add a
    /// position-map entry for the asset. The sync then credits excess up to
    /// the per-trader and exchange-wide caps; only the remainder that cannot
    /// be credited is swept out. The sweep is margin-free.
    pub fn build_sweep_excess_collateral(
        &self,
        authority: Pubkey,
        trader_pda: Pubkey,
        token: SpotCollateralToken,
    ) -> Result<Vec<Instruction>, PhoenixTxBuilderError> {
        let mut ixs = vec![
            create_realloc_trader_ix(authority, authority, trader_pda).into(),
            self.sync_ix(trader_pda, token)?,
        ];
        ixs.extend(match token {
            SpotCollateralToken::NativeSol => self.build_withdraw_native_sol(
                authority,
                trader_pda,
                None,
                WithdrawNativeSolAction::AllExcess,
            )?,
            SpotCollateralToken::Spl { mint } => self.build_withdraw_spot(
                authority,
                trader_pda,
                mint,
                None,
                WithdrawSpotAction::AllExcess,
                false,
            )?,
        });
        Ok(ixs)
    }

    /// Transfer `amount` of a spot collateral asset between two trader
    /// accounts of `authority`, for example from the cross-margin subaccount
    /// into an isolated subaccount.
    ///
    /// Reserves capacity on the destination and, for SPL tokens, creates the
    /// destination custody ATA first. The transfer is margin checked on the
    /// source. To return collateral from an isolated subaccount to its parent,
    /// use [`Self::build_transfer_spot_collateral_child_to_parent`].
    pub fn build_transfer_spot_collateral(
        &self,
        authority: Pubkey,
        src_trader_pda: Pubkey,
        dst_trader_pda: Pubkey,
        token: SpotCollateralToken,
        amount: u64,
    ) -> Result<Vec<Instruction>, PhoenixTxBuilderError> {
        if amount == 0 {
            return Err(PhoenixIxError::InvalidTransferAmount.into());
        }
        let accounts = self.collateral_accounts()?;
        let mut ixs = vec![create_realloc_trader_ix(authority, authority, dst_trader_pda).into()];
        let transfer = match token {
            SpotCollateralToken::NativeSol => create_transfer_native_sol_ix(
                TransferNativeSolParams::builder()
                    .trader(authority)
                    .src_trader_account(src_trader_pda)
                    .dst_trader_account(dst_trader_pda)
                    .perp_asset_map(accounts.perp_asset_map)
                    .global_trader_index(accounts.global_trader_index)
                    .active_trader_buffer(accounts.active_trader_buffer)
                    .lamports(amount)
                    .build()?,
            )?,
            SpotCollateralToken::Spl { mint } => {
                ixs.push(
                    create_associated_token_account_idempotent_ix(
                        authority,
                        get_trader_wallet_address(&dst_trader_pda)?,
                        mint,
                    )?
                    .into(),
                );
                create_transfer_spot_ix(
                    TransferSpotParams::builder()
                        .trader(authority)
                        .src_trader_account(src_trader_pda)
                        .dst_trader_account(dst_trader_pda)
                        .mint(mint)
                        .perp_asset_map(accounts.perp_asset_map)
                        .global_trader_index(accounts.global_trader_index)
                        .active_trader_buffer(accounts.active_trader_buffer)
                        .amount(amount)
                        .build()?,
                )?
            }
        };
        ixs.push(transfer.into());
        Ok(ixs)
    }

    /// Return an isolated subaccount's entire balance of one spot collateral
    /// asset to its parent (cross-margin) subaccount.
    ///
    /// Reserves capacity on the parent and, for SPL tokens, creates the
    /// parent custody ATA first. The on-chain sweep is a silent no-op while
    /// the child still has a position, open orders, splines or a negative
    /// quote balance.
    pub fn build_transfer_spot_collateral_child_to_parent(
        &self,
        authority: Pubkey,
        child_trader_pda: Pubkey,
        parent_trader_pda: Pubkey,
        token: SpotCollateralToken,
    ) -> Result<Vec<Instruction>, PhoenixTxBuilderError> {
        self.build_transfer_spot_collateral_child_to_parent_with_options(
            authority,
            child_trader_pda,
            parent_trader_pda,
            token,
            SpotSweepOptions::default(),
        )
    }

    /// [`Self::build_transfer_spot_collateral_child_to_parent`] with
    /// [`SpotSweepOptions`].
    pub fn build_transfer_spot_collateral_child_to_parent_with_options(
        &self,
        authority: Pubkey,
        child_trader_pda: Pubkey,
        parent_trader_pda: Pubkey,
        token: SpotCollateralToken,
        options: SpotSweepOptions,
    ) -> Result<Vec<Instruction>, PhoenixTxBuilderError> {
        let accounts = self.collateral_accounts()?;
        let mut ixs = Vec::new();
        if !options.parent_capacity_prepared {
            ixs.push(create_realloc_trader_ix(authority, authority, parent_trader_pda).into());
        }
        let sweep = match token {
            SpotCollateralToken::NativeSol => create_transfer_native_sol_from_child_to_parent_ix(
                TransferNativeSolFromChildToParentParams::builder()
                    .trader(authority)
                    .child_trader_account(child_trader_pda)
                    .parent_trader_account(parent_trader_pda)
                    .perp_asset_map(accounts.perp_asset_map)
                    .global_trader_index(accounts.global_trader_index)
                    .active_trader_buffer(accounts.active_trader_buffer)
                    .build()?,
            )?,
            SpotCollateralToken::Spl { mint } => {
                ixs.push(
                    create_associated_token_account_idempotent_ix(
                        authority,
                        get_trader_wallet_address(&parent_trader_pda)?,
                        mint,
                    )?
                    .into(),
                );
                create_transfer_spot_from_child_to_parent_ix(
                    TransferSpotFromChildToParentParams::builder()
                        .trader(authority)
                        .child_trader_account(child_trader_pda)
                        .parent_trader_account(parent_trader_pda)
                        .mint(mint)
                        .perp_asset_map(accounts.perp_asset_map)
                        .global_trader_index(accounts.global_trader_index)
                        .active_trader_buffer(accounts.active_trader_buffer)
                        .build()?,
                )?
            }
        };
        ixs.push(sweep.into());
        Ok(ixs)
    }

    /// Close an isolated subaccount and return all of its collateral to the
    /// cross-margin subaccount.
    ///
    /// For subaccount `subaccount_index` of `trader`, in order:
    /// 1. cancels all resting orders in every market with orders;
    /// 2. if `close_positions`, closes every open position with a reduce-only
    ///    market order (no price limit; callers that need slippage protection
    ///    should close positions themselves first);
    /// 3. with [`SpotSweepOptions::cover_quote_debt_from_parent`], reserves a
    ///    map entry on the child and moves a negative settled quote balance's
    ///    debt from the parent to the child;
    /// 4. sweeps every held spot collateral asset (native SOL and SPL) to the
    ///    parent;
    /// 5. sweeps USDC to the parent.
    ///
    /// Each spot sweep (`TransferNativeSolFromChildToParent` /
    /// `TransferSpotFromChildToParent`) moves both the accounted balance and
    /// any uncounted excess in the child's custody to the parent's custody
    /// ATA. It is a silent no-op on-chain, leaving the collateral in the
    /// child, if when it runs the child has open orders, a position, or a
    /// negative USDC balance; a partially filled close therefore leaves
    /// collateral in place rather than failing. Assets the child holds no
    /// accounted balance of are not swept, so their excess stays in the
    /// child's custody; use [`Self::build_sweep_excess_collateral`] for
    /// those.
    pub fn build_close_and_sweep_isolated_subaccount(
        &self,
        trader: &Trader,
        subaccount_index: u8,
        close_positions: bool,
    ) -> Result<Vec<Instruction>, PhoenixTxBuilderError> {
        self.build_close_and_sweep_isolated_subaccount_with_options(
            trader,
            subaccount_index,
            close_positions,
            SpotSweepOptions::default(),
        )
    }

    /// [`Self::build_close_and_sweep_isolated_subaccount`] with
    /// [`SpotSweepOptions`] applied to every spot sweep.
    pub fn build_close_and_sweep_isolated_subaccount_with_options(
        &self,
        trader: &Trader,
        subaccount_index: u8,
        close_positions: bool,
        sweep_options: SpotSweepOptions,
    ) -> Result<Vec<Instruction>, PhoenixTxBuilderError> {
        if subaccount_index == CROSS_MARGIN_SUBACCOUNT_IDX {
            return Err(PhoenixIxError::InvalidSubaccountIndex.into());
        }
        let child_key = trader.subaccount_key(subaccount_index);
        let (authority, child, parent) = (child_key.authority(), child_key.pda(), trader.key.pda());
        let Some(subaccount) = trader.subaccount(subaccount_index) else {
            return Ok(Vec::new());
        };

        let mut ixs = Vec::new();
        let mut order_symbols = subaccount
            .orders
            .keys()
            .map(|(symbol, _)| symbol.as_str())
            .collect::<Vec<_>>();
        order_symbols.sort_unstable();
        order_symbols.dedup();
        for symbol in order_symbols {
            ixs.extend(self.build_cancel_all_orders(authority, child, symbol)?);
        }

        if close_positions {
            let mut positions = subaccount
                .positions
                .values()
                .filter(|position| position.base_position_lots != 0)
                .collect::<Vec<_>>();
            positions.sort_unstable_by(|a, b| a.symbol.cmp(&b.symbol));
            for position in positions {
                let market = self
                    .metadata
                    .get_market(&position.symbol)
                    .ok_or_else(|| PhoenixTxBuilderError::UnknownSymbol(position.symbol.clone()))?;
                let addrs = self.parse_addresses(market)?;
                let side = if position.base_position_lots > 0 {
                    Side::Ask
                } else {
                    Side::Bid
                };
                let params = MarketOrderParams::builder()
                    .trader(authority)
                    .trader_account(child)
                    .perp_asset_map(addrs.perp_asset_map)
                    .orderbook(addrs.orderbook)
                    .spline_collection(addrs.spline_collection)
                    .global_trader_index(addrs.global_trader_index)
                    .active_trader_buffer(addrs.active_trader_buffer)
                    .side(side)
                    .num_base_lots(position.base_position_lots.unsigned_abs())
                    .symbol(&market.symbol)
                    .subaccount_index(subaccount_index)
                    .self_trade_behavior(SelfTradeBehavior::Abort)
                    .order_flags(OrderFlags::ReduceOnly)
                    .build()?;
                ixs.extend(self.create_market_order_ixs(params)?);
            }
        }

        let mut spot_assets = subaccount
            .spot_collaterals
            .values()
            .filter(|spot| spot.balance > 0)
            .map(|spot| spot.asset_index)
            .collect::<Vec<_>>();
        spot_assets.sort_unstable();
        if sweep_options.cover_quote_debt_from_parent {
            let settled_quote_lots = subaccount
                .positions
                .values()
                .map(|position| i128::from(position.unsettled_funding_quote_lots))
                .sum::<i128>()
                + i128::from(subaccount.collateral.as_inner());
            if settled_quote_lots < 0 {
                let debt = u64::try_from(settled_quote_lots.unsigned_abs())
                    .map_err(|_| MathError::Overflow)?;
                let parent_quote_lots = trader
                    .primary_subaccount()
                    .map_or(0, |s| s.collateral.as_inner().max(0) as u64);
                if parent_quote_lots < debt {
                    return Err(PhoenixTxBuilderError::InsufficientParentCollateral {
                        need: debt,
                        have: parent_quote_lots,
                    });
                }
                // A transfer out of a parent holding a locked deposit adds a
                // lock entry to the child, which fails without a free map slot.
                ixs.push(create_realloc_trader_ix(authority, authority, child).into());
                ixs.extend(self.build_transfer_collateral_lots(authority, parent, child, debt)?);
            }
        }
        for asset_index in spot_assets {
            let token = self.spot_collateral_token(asset_index)?;
            ixs.extend(
                self.build_transfer_spot_collateral_child_to_parent_with_options(
                    authority,
                    child,
                    parent,
                    token,
                    sweep_options,
                )?,
            );
        }

        ixs.extend(self.build_transfer_collateral_child_to_parent(authority, child, parent)?);
        Ok(ixs)
    }

    /// Resolve a spot collateral asset index to its token, using the mint
    /// from the exchange metadata's spot collateral registry.
    pub fn spot_collateral_token(
        &self,
        asset_index: u32,
    ) -> Result<SpotCollateralToken, PhoenixTxBuilderError> {
        if asset_index == NATIVE_SOL_ASSET_INDEX {
            return Ok(SpotCollateralToken::NativeSol);
        }
        let mint = self
            .metadata
            .spot_collateral_mint(asset_index)
            .ok_or(PhoenixTxBuilderError::UnknownSpotCollateral(asset_index))?;
        Ok(SpotCollateralToken::Spl {
            mint: Pubkey::from_str(mint)?,
        })
    }
}

#[cfg(test)]
mod tests {
    use phoenix_rise_api::types::prelude::{
        CollateralAssetMetadata, CollateralAssetsResponse, SpotAssetConfig, SpotOraclePriceView,
    };
    use phoenix_rise_api::{LimitOrder, PhoenixFlightClient, Position, SubaccountState, TraderKey};
    use phoenix_rise_ix::flight::{FLIGHT_PROGRAM_ID, flight_proxy_instruction_discriminant};
    use phoenix_rise_ix::prelude::{ASSOCIATED_TOKEN_PROGRAM_ID, IsolatedCollateralFlow};
    use phoenix_rise_ix::types::Side;
    use phoenix_rise_ix::{PHOENIX_PROGRAM_ID, PhoenixInstruction};
    use phoenix_rise_math::SignedQuoteLots;

    use super::*;
    use crate::PhoenixMetadata;
    use crate::tx_builder::tests::mock_metadata;

    const SPL_ASSET_INDEX: u32 = 0xFFFE_0002;

    fn metadata_with_spl(mint: Pubkey) -> PhoenixMetadata {
        let mut metadata = mock_metadata("SOL");
        let spot = SpotAssetConfig {
            mint: Some(mint.to_string()),
            is_active: true,
            perp_asset_index: None,
            perp_market_symbol: None,
            max_per_trader_balance: 1_000u64.into(),
            max_global_balance: 10_000u64.into(),
            curr_global_balance: 0u64.into(),
            min_margin_discount_bps: 0,
            max_margin_discount_bps: 0,
            max_liquidation_discount_bps: 0,
            min_liquidation_slippage_bps: 0,
            max_liquidation_size: 0u64.into(),
            oracle_price: Some(SpotOraclePriceView {
                ticks: 1u64.into(),
                tick_size: 1u64.into(),
                base_lot_decimals: 0,
                last_update_slot: None,
                last_update_timestamp: None,
                stale_threshold_slots: None,
                hard_stale_multiplier: None,
            }),
        };
        metadata
            .apply_spot_collaterals(CollateralAssetsResponse {
                slot: None,
                assets: vec![CollateralAssetMetadata {
                    metadata: None,
                    asset_index: i64::from(SPL_ASSET_INDEX),
                    symbol: "JTO".to_string(),
                    decimals: 9,
                    spot: Some(spot),
                }],
            })
            .unwrap();
        metadata
    }

    fn instruction_kinds(ixs: &[Instruction]) -> Vec<Option<PhoenixInstruction>> {
        ixs.iter()
            .map(|ix| {
                [
                    PhoenixInstruction::RegisterTrader,
                    PhoenixInstruction::SyncParentToChild,
                    PhoenixInstruction::ReallocTrader,
                    PhoenixInstruction::TransferNativeSol,
                    PhoenixInstruction::TransferSpot,
                    PhoenixInstruction::PlaceLimitOrder,
                    PhoenixInstruction::SyncSpot,
                    PhoenixInstruction::SyncNative,
                    PhoenixInstruction::WithdrawSpot,
                    PhoenixInstruction::WithdrawNativeSol,
                    PhoenixInstruction::TransferNativeSolFromChildToParent,
                    PhoenixInstruction::TransferSpotFromChildToParent,
                    PhoenixInstruction::TransferCollateralChildToParent,
                    PhoenixInstruction::TransferCollateral,
                ]
                .into_iter()
                .find(|kind| ix.data.starts_with(&kind.discriminant()))
            })
            .collect()
    }

    /// Funding an isolated order with SOL and SPL must reserve capacity on
    /// the new child and create its custody ATA before the SPL transfer, or
    /// the transfer fails on-chain.
    #[test]
    fn isolated_order_funded_with_sol_and_spl_prepares_child_before_transfers() {
        let mint = Pubkey::new_unique();
        let metadata = metadata_with_spl(mint);
        let builder = PhoenixTxBuilder::new(&metadata);
        let trader = Trader::new(TraderKey::new(Pubkey::new_unique()));
        let child = trader.subaccount_key(1);

        let ixs = builder
            .build_isolated_limit_order(
                &trader,
                "SOL",
                Side::Bid,
                100.0,
                10,
                Some(IsolatedCollateralFlow::Combined(vec![
                    IsolatedCollateralFlow::TransferSpotFromCrossMargin {
                        token: SpotCollateralToken::NativeSol,
                        amount: 2_000_000_000,
                    },
                    IsolatedCollateralFlow::TransferSpotFromCrossMargin {
                        token: SpotCollateralToken::Spl { mint },
                        amount: 500,
                    },
                ])),
                false,
            )
            .unwrap();

        use PhoenixInstruction::*;
        assert_eq!(
            instruction_kinds(&ixs),
            vec![
                Some(RegisterTrader),
                Some(SyncParentToChild),
                Some(ReallocTrader),
                Some(TransferNativeSol),
                Some(ReallocTrader),
                None,
                Some(TransferSpot),
                Some(PlaceLimitOrder),
            ]
        );
        assert_eq!(ixs[5].program_id, ASSOCIATED_TOKEN_PROGRAM_ID);
        let child_wallet = get_trader_wallet_address(&child.pda()).unwrap();
        assert_eq!(ixs[5].accounts[2].pubkey, child_wallet);
        assert_eq!(ixs[3].data[8..], 2_000_000_000u64.to_le_bytes());
        assert_eq!(ixs[6].data[8..], 500u64.to_le_bytes());
    }

    /// A sync can add a position-map entry, so without a realloc first it
    /// fails on a trader account with no spare capacity.
    #[test]
    fn sweep_excess_reallocs_and_syncs_before_withdrawing_all_excess() {
        let mint = Pubkey::new_unique();
        let metadata = metadata_with_spl(mint);
        let builder = PhoenixTxBuilder::new(&metadata);
        let (authority, trader_pda) = (Pubkey::new_unique(), Pubkey::new_unique());

        let ixs = builder
            .build_sweep_excess_collateral(authority, trader_pda, SpotCollateralToken::Spl { mint })
            .unwrap();
        assert_eq!(
            instruction_kinds(&ixs),
            vec![
                Some(PhoenixInstruction::ReallocTrader),
                Some(PhoenixInstruction::SyncSpot),
                None,
                Some(PhoenixInstruction::WithdrawSpot)
            ]
        );
        // AllExcess encodes as action tag 0 with no amount.
        assert_eq!(ixs[3].data[8..], [0]);

        let ixs = builder
            .build_sweep_excess_collateral(authority, trader_pda, SpotCollateralToken::NativeSol)
            .unwrap();
        assert_eq!(
            instruction_kinds(&ixs),
            vec![
                Some(PhoenixInstruction::ReallocTrader),
                Some(PhoenixInstruction::SyncNative),
                Some(PhoenixInstruction::WithdrawNativeSol)
            ]
        );
        assert_eq!(ixs[2].data[8..], [0]);
    }

    /// Closing an isolated subaccount used to sweep only USDC, stranding
    /// native SOL and SPL collateral in the child.
    #[test]
    fn close_and_sweep_returns_every_collateral_type_to_the_parent() {
        let mint = Pubkey::new_unique();
        let metadata = metadata_with_spl(mint);
        let builder = PhoenixTxBuilder::new(&metadata);
        let mut trader = Trader::new(TraderKey::new(Pubkey::new_unique()));
        let mut child = SubaccountState {
            subaccount_index: 2,
            ..Default::default()
        };
        for (asset_index, balance) in [(NATIVE_SOL_ASSET_INDEX, 700), (SPL_ASSET_INDEX, 300)] {
            child.spot_collaterals.insert(
                asset_index,
                phoenix_rise_api::SpotCollateral {
                    asset_index,
                    symbol: String::new(),
                    balance,
                    decimals: 9,
                    max_balance: None,
                },
            );
        }
        trader.subaccounts.insert(2, child);

        let ixs = builder
            .build_close_and_sweep_isolated_subaccount(&trader, 2, true)
            .unwrap();
        use PhoenixInstruction::*;
        assert_eq!(
            instruction_kinds(&ixs),
            vec![
                Some(ReallocTrader),
                None,
                Some(TransferSpotFromChildToParent),
                Some(ReallocTrader),
                Some(TransferNativeSolFromChildToParent),
                Some(TransferCollateralChildToParent),
            ]
        );
        // The parent's custody ATA must exist before the SPL sweep.
        let parent_wallet = get_trader_wallet_address(&trader.key.pda()).unwrap();
        assert_eq!(ixs[1].program_id, ASSOCIATED_TOKEN_PROGRAM_ID);
        assert_eq!(ixs[1].accounts[2].pubkey, parent_wallet);

        assert!(matches!(
            builder.build_close_and_sweep_isolated_subaccount(&trader, 0, true),
            Err(PhoenixTxBuilderError::Instruction(
                PhoenixIxError::InvalidSubaccountIndex
            ))
        ));

        // An SPL balance whose mint the registry does not know cannot be
        // swept, so the builder refuses rather than silently skipping it.
        let mut unknown = trader.subaccounts[&2].spot_collaterals[&SPL_ASSET_INDEX].clone();
        unknown.asset_index = 0xFFFE_0009;
        trader
            .subaccounts
            .get_mut(&2)
            .unwrap()
            .spot_collaterals
            .insert(0xFFFE_0009, unknown);
        assert!(matches!(
            builder.build_close_and_sweep_isolated_subaccount(&trader, 2, true),
            Err(PhoenixTxBuilderError::UnknownSpotCollateral(0xFFFE_0009))
        ));
    }

    /// Spot sweeps silently no-op while the child's settled quote balance is
    /// negative, so without the cover a close-and-sweep after a loss or
    /// funding payment strands the spot collateral in the child.
    #[test]
    fn close_and_sweep_covers_quote_debt_before_spot_sweeps() {
        let mint = Pubkey::new_unique();
        let metadata = metadata_with_spl(mint);
        let builder = PhoenixTxBuilder::new(&metadata);
        let mut trader = Trader::new(TraderKey::new(Pubkey::new_unique()));
        trader.subaccounts.insert(
            0,
            SubaccountState {
                subaccount_index: 0,
                collateral: SignedQuoteLots::new(10_000),
                ..Default::default()
            },
        );
        let mut child = SubaccountState {
            subaccount_index: 2,
            collateral: SignedQuoteLots::new(-1_500),
            ..Default::default()
        };
        child.spot_collaterals.insert(
            SPL_ASSET_INDEX,
            phoenix_rise_api::SpotCollateral {
                asset_index: SPL_ASSET_INDEX,
                symbol: String::new(),
                balance: 300,
                decimals: 9,
                max_balance: None,
            },
        );
        // A flat position still owing funding: settling it deepens the debt.
        child.positions.insert(
            "SOL".to_string(),
            Position {
                symbol: "SOL".to_string(),
                position_sequence_number: 0,
                base_position_lots: 0,
                entry_price_ticks: 0,
                entry_price_usd: Default::default(),
                virtual_quote_position_lots: 0,
                unsettled_funding_quote_lots: -500,
                accumulated_funding_quote_lots: 0,
                cumulative_funding_snapshot: None,
                take_profit_triggers: Vec::new(),
                stop_loss_triggers: Vec::new(),
                conditional_take_profit_triggers: Vec::new(),
                conditional_stop_loss_triggers: Vec::new(),
            },
        );
        trader.subaccounts.insert(2, child);
        let cover = SpotSweepOptions::default().with_cover_quote_debt_from_parent(true);

        let ixs = builder
            .build_close_and_sweep_isolated_subaccount_with_options(&trader, 2, true, cover)
            .unwrap();
        use PhoenixInstruction::*;
        assert_eq!(
            instruction_kinds(&ixs),
            vec![
                Some(ReallocTrader),
                Some(TransferCollateral),
                Some(ReallocTrader),
                None,
                Some(TransferSpotFromChildToParent),
                Some(TransferCollateralChildToParent),
            ]
        );
        let child_pda = trader.subaccount_key(2).pda();
        // Without a slot on the child, the cover fails with
        // NoLockedDepositSlot when the parent holds a locked deposit.
        assert!(ixs[0].accounts.iter().any(|a| a.pubkey == child_pda));
        assert!(!ixs[0].accounts.iter().any(|a| a.pubkey == trader.key.pda()));
        assert_eq!(
            u64::from_le_bytes(ixs[1].data[8..16].try_into().unwrap()),
            2_000
        );
        assert_eq!(ixs[1].accounts[4].pubkey, trader.key.pda());
        assert_eq!(ixs[1].accounts[5].pubkey, child_pda);

        // Off by default.
        assert!(
            !instruction_kinds(
                &builder
                    .build_close_and_sweep_isolated_subaccount(&trader, 2, true)
                    .unwrap()
            )
            .contains(&Some(TransferCollateral))
        );

        trader.subaccounts.get_mut(&0).unwrap().collateral = SignedQuoteLots::new(1_999);
        assert!(matches!(
            builder.build_close_and_sweep_isolated_subaccount_with_options(&trader, 2, true, cover),
            Err(PhoenixTxBuilderError::InsufficientParentCollateral {
                need: 2_000,
                have: 1_999
            })
        ));
    }

    /// `ReallocTrader` needs an active exchange, so a caller sweeping during
    /// maintenance with a prepared parent must be able to leave it out.
    #[test]
    fn prepared_parent_sweeps_leave_out_realloc_trader() {
        let mint = Pubkey::new_unique();
        let metadata = metadata_with_spl(mint);
        let builder = PhoenixTxBuilder::new(&metadata);
        let prepared = SpotSweepOptions {
            parent_capacity_prepared: true,
            ..Default::default()
        };
        let (authority, child, parent) = (
            Pubkey::new_unique(),
            Pubkey::new_unique(),
            Pubkey::new_unique(),
        );

        use PhoenixInstruction::*;
        let ixs = builder
            .build_transfer_spot_collateral_child_to_parent_with_options(
                authority,
                child,
                parent,
                SpotCollateralToken::Spl { mint },
                prepared,
            )
            .unwrap();
        assert_eq!(
            instruction_kinds(&ixs),
            vec![None, Some(TransferSpotFromChildToParent)]
        );
        assert_eq!(ixs[0].program_id, ASSOCIATED_TOKEN_PROGRAM_ID);

        let mut trader = Trader::new(TraderKey::new(Pubkey::new_unique()));
        let mut subaccount = SubaccountState {
            subaccount_index: 2,
            ..Default::default()
        };
        for (asset_index, balance) in [(NATIVE_SOL_ASSET_INDEX, 700), (SPL_ASSET_INDEX, 300)] {
            subaccount.spot_collaterals.insert(
                asset_index,
                phoenix_rise_api::SpotCollateral {
                    asset_index,
                    symbol: String::new(),
                    balance,
                    decimals: 9,
                    max_balance: None,
                },
            );
        }
        trader.subaccounts.insert(2, subaccount);
        let ixs = builder
            .build_close_and_sweep_isolated_subaccount_with_options(&trader, 2, true, prepared)
            .unwrap();
        assert_eq!(
            instruction_kinds(&ixs),
            vec![
                None,
                Some(TransferSpotFromChildToParent),
                Some(TransferNativeSolFromChildToParent),
                Some(TransferCollateralChildToParent),
            ]
        );
    }

    /// A USDC transfer out of a parent holding a locked deposit copies the
    /// lock to the child and fails with `NoLockedDepositSlot` unless a
    /// `ReallocTrader(child)` reserved a slot first. The spot leg's own
    /// realloc comes after the USDC transfer, too late to help.
    #[test]
    fn quote_leg_reallocs_new_child_before_parent_transfer() {
        const USDC: u64 = 1_000_000;
        let metadata = mock_metadata("SOL");
        let builder = PhoenixTxBuilder::new(&metadata);
        let mut trader = Trader::new(TraderKey::new(Pubkey::new_unique()));
        trader.subaccounts.insert(
            0,
            SubaccountState {
                subaccount_index: 0,
                collateral: SignedQuoteLots::new(1_000 * USDC as i64),
                ..Default::default()
            },
        );
        let child = trader.subaccount_key(1);

        let ixs = builder
            .build_isolated_limit_order(
                &trader,
                "SOL",
                Side::Bid,
                100.0,
                10,
                Some(IsolatedCollateralFlow::Combined(vec![
                    IsolatedCollateralFlow::TransferFromCrossMargin {
                        collateral: 100 * USDC,
                    },
                    IsolatedCollateralFlow::TransferSpotFromCrossMargin {
                        token: SpotCollateralToken::NativeSol,
                        amount: 2_000_000_000,
                    },
                ])),
                false,
            )
            .unwrap();

        use PhoenixInstruction::*;
        assert_eq!(
            instruction_kinds(&ixs),
            vec![
                Some(RegisterTrader),
                Some(SyncParentToChild),
                Some(ReallocTrader),
                Some(TransferCollateral),
                Some(ReallocTrader),
                Some(TransferNativeSol),
                Some(PlaceLimitOrder),
            ]
        );
        assert_eq!(ixs[2].accounts[5].pubkey, child.pda());
    }

    /// Each leg of a `Combined` flow used to re-read the trader snapshot, so
    /// a target-balance leg after a deposit transferred the whole target
    /// again instead of the shortfall.
    #[test]
    fn combined_funding_legs_see_what_earlier_legs_moved() {
        use IsolatedCollateralFlow::{Combined, Deposit, TransferFromCrossMargin};
        const USDC: u64 = 1_000_000;

        let metadata = mock_metadata("SOL");
        let builder = PhoenixTxBuilder::new(&metadata);
        let mut trader = Trader::new(TraderKey::new(Pubkey::new_unique()));
        trader.subaccounts.insert(
            0,
            SubaccountState {
                subaccount_index: 0,
                collateral: SignedQuoteLots::new(1_000 * USDC as i64),
                ..Default::default()
            },
        );
        let transfers = |trader: &Trader, flow| {
            builder
                .build_isolated_limit_order(trader, "SOL", Side::Bid, 100.0, 10, Some(flow), false)
                .map(|ixs| {
                    ixs.iter()
                        .filter(|ix| {
                            ix.data
                                .starts_with(&PhoenixInstruction::TransferCollateral.discriminant())
                        })
                        .map(|ix| u64::from_le_bytes(ix.data[8..16].try_into().unwrap()))
                        .collect::<Vec<_>>()
                })
        };

        assert_eq!(
            transfers(
                &trader,
                Combined(vec![
                    Deposit {
                        usdc_amount: 100 * USDC
                    },
                    TransferFromCrossMargin {
                        collateral: 150 * USDC
                    },
                ])
            )
            .unwrap(),
            vec![50 * USDC]
        );
        assert_eq!(
            transfers(
                &trader,
                Combined(vec![
                    Combined(vec![
                        Deposit {
                            usdc_amount: 30 * USDC
                        },
                        TransferFromCrossMargin {
                            collateral: 80 * USDC
                        },
                    ]),
                    TransferFromCrossMargin {
                        collateral: 150 * USDC
                    },
                ])
            )
            .unwrap(),
            vec![50 * USDC, 70 * USDC]
        );
        // Parent collateral spent by an earlier leg is not available to a
        // later one.
        assert!(matches!(
            transfers(&trader, Combined(vec![
                TransferFromCrossMargin {
                    collateral: 600 * USDC
                },
                TransferFromCrossMargin {
                    collateral: 1_200 * USDC
                },
            ])),
            Err(PhoenixTxBuilderError::InsufficientParentCollateral { need, have })
                if need == 600 * USDC && have == 400 * USDC
        ));

        // A deposit into a child with USDC debt repays the debt first, so a
        // later target-balance leg still has to cover the full target.
        trader.subaccounts.insert(
            1,
            SubaccountState {
                subaccount_index: 1,
                collateral: SignedQuoteLots::new(-50 * USDC as i64),
                ..Default::default()
            },
        );
        assert_eq!(
            transfers(
                &trader,
                Combined(vec![
                    Deposit {
                        usdc_amount: 50 * USDC
                    },
                    TransferFromCrossMargin {
                        collateral: 100 * USDC
                    },
                ])
            )
            .unwrap(),
            vec![100 * USDC]
        );
    }

    /// Wrapping a whole close-and-sweep bundle for Flight builder fees must
    /// route only the closing market order through Flight; a wrapped cancel
    /// or sweep would be rejected by the Flight program.
    #[test]
    fn flight_wrap_of_close_and_sweep_routes_only_the_closing_order() {
        let mint = Pubkey::new_unique();
        let metadata = metadata_with_spl(mint);
        let builder = PhoenixTxBuilder::new(&metadata);
        let mut trader = Trader::new(TraderKey::new(Pubkey::new_unique()));
        let mut child = SubaccountState {
            subaccount_index: 2,
            ..Default::default()
        };
        child.spot_collaterals.insert(
            SPL_ASSET_INDEX,
            phoenix_rise_api::SpotCollateral {
                asset_index: SPL_ASSET_INDEX,
                symbol: String::new(),
                balance: 300,
                decimals: 9,
                max_balance: None,
            },
        );
        child.positions.insert(
            "SOL".to_string(),
            Position {
                symbol: "SOL".to_string(),
                position_sequence_number: 0,
                base_position_lots: 5,
                entry_price_ticks: 100,
                entry_price_usd: Default::default(),
                virtual_quote_position_lots: 0,
                unsettled_funding_quote_lots: 0,
                accumulated_funding_quote_lots: 0,
                cumulative_funding_snapshot: None,
                take_profit_triggers: Vec::new(),
                stop_loss_triggers: Vec::new(),
                conditional_take_profit_triggers: Vec::new(),
                conditional_stop_loss_triggers: Vec::new(),
            },
        );
        child.orders.insert(
            ("SOL".to_string(), 7),
            LimitOrder {
                symbol: "SOL".to_string(),
                order_sequence_number: 7,
                side: "Bid".to_string(),
                order_type: "limit".to_string(),
                conditional_kind: None,
                price_ticks: 90,
                price_usd: Default::default(),
                size_remaining_lots: 1,
                initial_size_lots: 1,
                reduce_only: false,
                is_stop_loss: false,
                scale_set_id: None,
                status: "open".to_string(),
            },
        );
        trader.subaccounts.insert(2, child);
        let signer = trader.key.authority();
        let flight = PhoenixFlightClient::new(Pubkey::new_unique(), 0, 0);

        let wrapped = builder
            .build_close_and_sweep_isolated_subaccount(&trader, 2, true)
            .unwrap()
            .into_iter()
            .map(|ix| flight.try_wrap_order_instruction(ix, signer, false))
            .collect::<Result<Vec<_>, _>>()
            .unwrap();

        let phoenix_kinds = wrapped
            .iter()
            .filter(|ix| ix.program_id == *PHOENIX_PROGRAM_ID)
            .filter_map(|ix| {
                [
                    PhoenixInstruction::CancelAll,
                    PhoenixInstruction::PlaceMarketOrder,
                    PhoenixInstruction::TransferSpotFromChildToParent,
                    PhoenixInstruction::TransferCollateralChildToParent,
                ]
                .into_iter()
                .find(|kind| ix.data.starts_with(&kind.discriminant()))
            })
            .collect::<Vec<_>>();
        assert_eq!(
            phoenix_kinds,
            vec![
                PhoenixInstruction::CancelAll,
                PhoenixInstruction::TransferSpotFromChildToParent,
                PhoenixInstruction::TransferCollateralChildToParent,
            ]
        );
        let flight_ixs = wrapped
            .iter()
            .filter(|ix| ix.program_id == FLIGHT_PROGRAM_ID)
            .collect::<Vec<_>>();
        let [proxy] = flight_ixs.as_slice() else {
            panic!("expected exactly one Flight-wrapped instruction, got {flight_ixs:?}");
        };
        assert!(
            proxy
                .data
                .starts_with(&flight_proxy_instruction_discriminant())
        );
    }
}
