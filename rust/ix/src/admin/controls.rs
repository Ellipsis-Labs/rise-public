use borsh::BorshSerialize;
use solana_pubkey::Pubkey;

use super::{ConfigError, ExchangeAdminBuilder, MarketAccounts, invalid, params};
use crate::constants::SYSTEM_PROGRAM_ID;
use crate::discriminants::PhoenixInstruction;
use crate::types::{AccountMeta, Instruction, push_trader_index_accounts};

/// Per-trader fee override multipliers in Phoenix's signed on-chain encoding.
/// The effective rate is the market rate times `(10 + multiplier) / 10`: zero
/// keeps the market rate and -10 removes it. These are not absolute micro
/// rates.
#[derive(Debug, Clone, Copy, Default, BorshSerialize)]
pub struct TraderFeeOverrides {
    pub maker_fee_override_multiplier: i8,
    pub taker_fee_override_multiplier: i8,
}

/// Permission bits and optional expiry/action budget for a delegated signer.
#[derive(Debug, Clone, Copy, Default, BorshSerialize)]
pub struct PermissionConfig {
    pub permission: u64,
    /// Unix seconds; nonnegative values update the expiry and `None` preserves
    /// it.
    pub expires_at_timestamp: Option<i64>,
    /// Positive action budget, or `None` for unlimited actions.
    pub allowed_signer_actions: Option<i64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, BorshSerialize)]
pub enum CommodityMarketState {
    Active,
    AfterHours,
    Reopen,
}

/// RWA session transition. Prices are ticks and expiry is Unix seconds.
#[derive(Debug, Clone, Copy, BorshSerialize)]
pub struct CommodityStateUpdate {
    pub state: CommodityMarketState,
    pub last_known_index_price: Option<u64>,
    pub last_index_expiry_timestamp: u64,
    pub ema_period_slots: Option<u64>,
}

impl CommodityStateUpdate {
    fn validate(self) -> Result<(), ConfigError> {
        if matches!(
            (self.state, self.last_known_index_price),
            (CommodityMarketState::Active, Some(_)) | (CommodityMarketState::AfterHours, None)
        ) || self.last_known_index_price == Some(0)
            || self.last_known_index_price.is_some() != (self.last_index_expiry_timestamp != 0)
            || self.ema_period_slots == Some(0)
        {
            return Err(invalid(
                "commodity_state",
                "requires a positive price and expiry in after-hours, clears both in active, and \
                 a positive EMA period",
            ));
        }
        Ok(())
    }
}

impl ExchangeAdminBuilder {
    /// Override a trader's fees. Requires market authority.
    pub fn update_trader_fees(
        &self,
        trader: Pubkey,
        global_trader_index: &[Pubkey],
        fees: TraderFeeOverrides,
    ) -> Result<Instruction, ConfigError> {
        if global_trader_index.is_empty() {
            return Err(invalid("global_trader_index", "must include the header"));
        }
        let mut accounts = self.authority_accounts(false);
        accounts.push(AccountMeta::writable(trader));
        accounts.extend(
            global_trader_index
                .iter()
                .copied()
                .map(AccountMeta::writable),
        );
        self.instruction(PhoenixInstruction::UpdateTraderFees, accounts, &fees)
    }

    /// Create the authority/user permission PDA without granting any
    /// permission.
    pub fn create_permission(
        &self,
        payer: Pubkey,
        user: Pubkey,
    ) -> Result<Instruction, ConfigError> {
        let mut accounts = self.log_accounts();
        accounts.extend([
            AccountMeta::writable_signer(payer),
            AccountMeta::writable(self.permission_address(self.authority, user)?),
            AccountMeta::readonly(self.authority),
            AccountMeta::readonly(user),
            AccountMeta::readonly(SYSTEM_PROGRAM_ID),
        ]);
        self.instruction(PhoenixInstruction::CreatePermission, accounts, &())
    }

    /// Grant permission bits using the permission account's authority signer.
    pub fn set_permission(
        &self,
        user: Pubkey,
        config: PermissionConfig,
    ) -> Result<Instruction, ConfigError> {
        if config
            .expires_at_timestamp
            .is_some_and(|timestamp| timestamp < 0)
        {
            return Err(invalid("expires_at_timestamp", "must be nonnegative"));
        }
        if config
            .allowed_signer_actions
            .is_some_and(|actions| actions <= 0)
        {
            return Err(invalid(
                "allowed_signer_actions",
                "must be positive; use None for unlimited actions",
            ));
        }
        let mut accounts = self.log_accounts();
        accounts.extend([
            AccountMeta::writable(self.permission_address(self.authority, user)?),
            AccountMeta::readonly_signer(self.authority),
            AccountMeta::readonly(user),
        ]);
        self.instruction(PhoenixInstruction::SetPermission, accounts, &config)
    }

    /// Clear selected permission bits. Requires root authority.
    pub fn revoke_permission(
        &self,
        target_authority: Pubkey,
        user: Pubkey,
        flags: u64,
    ) -> Result<Instruction, ConfigError> {
        let mut accounts = self.authority_accounts(false);
        accounts.push(AccountMeta::writable(
            self.permission_address(target_authority, user)?,
        ));
        self.instruction(PhoenixInstruction::RevokePermission, accounts, &flags)
    }

    fn permission_address(&self, authority: Pubkey, user: Pubkey) -> Result<Pubkey, ConfigError> {
        self.pda(&[b"permission", authority.as_ref(), user.as_ref()])
    }

    /// Transition an RWA session. Requires market authority.
    pub fn update_commodity_market_state(
        &self,
        market: MarketAccounts,
        global_trader_index: &[Pubkey],
        active_trader_buffer: &[Pubkey],
        update: CommodityStateUpdate,
    ) -> Result<Instruction, ConfigError> {
        update.validate()?;
        validate_indices(global_trader_index, active_trader_buffer)?;
        let mut accounts = self.authority_accounts(false);
        accounts.push(AccountMeta::writable(market.perp_asset_map));
        push_trader_index_accounts(&mut accounts, global_trader_index, active_trader_buffer);
        accounts.extend([
            AccountMeta::writable(market.orderbook),
            AccountMeta::writable(self.pda(&[b"spline", market.orderbook.as_ref()])?),
        ]);
        self.instruction(
            PhoenixInstruction::UpdateCommodityMarketState,
            accounts,
            &update,
        )
    }

    /// Update the RWA execution-band radius, preserving other mark-price
    /// parameters. Requires risk authority.
    pub fn update_after_hours_radius(
        &self,
        perp_asset_map: Pubkey,
        symbol: &str,
        bps: u64,
    ) -> Result<Instruction, ConfigError> {
        params::validate_after_hours_radius(bps)?;
        self.market_update(
            PhoenixInstruction::UpdatePerpMarkPriceParameters,
            perp_asset_map,
            symbol,
            MarkPriceParameterUpdate {
                commodities_after_hours_radius_bps: Some(bps),
                ..MarkPriceParameterUpdate::default()
            },
        )
    }

    /// Cancel a trader's orders outside the after-hours execution band.
    pub fn force_cancel_after_hours(
        &self,
        market: MarketAccounts,
        trader: Pubkey,
        global_trader_index: &[Pubkey],
        active_trader_buffer: &[Pubkey],
    ) -> Result<Instruction, ConfigError> {
        validate_indices(global_trader_index, active_trader_buffer)?;
        let mut accounts = self.log_accounts();
        accounts.extend([
            AccountMeta::writable(self.addresses.global_configuration),
            AccountMeta::readonly_signer(self.authority),
            AccountMeta::writable(trader),
            AccountMeta::writable(market.perp_asset_map),
        ]);
        push_trader_index_accounts(&mut accounts, global_trader_index, active_trader_buffer);
        accounts.push(AccountMeta::writable(market.orderbook));
        accounts.push(AccountMeta::writable(
            self.pda(&[b"spline", market.orderbook.as_ref()])?,
        ));
        self.instruction(PhoenixInstruction::ForceCancelAfterHours, accounts, &())
    }
}

fn validate_indices(
    global_trader_index: &[Pubkey],
    active_trader_buffer: &[Pubkey],
) -> Result<(), ConfigError> {
    if global_trader_index.is_empty() || active_trader_buffer.is_empty() {
        return Err(invalid("trader_indices", "must include both index headers"));
    }
    Ok(())
}

// All optional fields follow the instruction's Borsh order; absent fields
// preserve the existing setting.
#[derive(Default, BorshSerialize)]
struct MarkPriceParameterUpdate {
    ema_period_slots: Option<u64>,
    ema_diff_radius: Option<u64>,
    book_price_radius: Option<u64>,
    commodities_after_hours_radius_bps: Option<u64>,
    adjusted_exchange_spot_price_weight: Option<u64>,
    book_price_weight: Option<u64>,
    exchange_perp_price_weight: Option<u64>,
    spot_price_stale_threshold: Option<u64>,
    book_price_stale_threshold: Option<u64>,
    perp_price_stale_threshold: Option<u64>,
    book_hard_stale_multiplier: Option<u8>,
    oracle_hard_stale_multiplier: Option<u8>,
    risk_action_price_validity_rules: Option<u8>,
    oracle_divergence_radius: Option<u16>,
    min_oracle_responses: Option<u8>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_permission_budgets_that_the_program_cannot_accept() {
        let admin = ExchangeAdminBuilder::new(Pubkey::new_unique());
        let user = Pubkey::new_unique();
        for actions in [-1, 0] {
            assert!(
                admin
                    .set_permission(
                        user,
                        PermissionConfig {
                            permission: 1,
                            allowed_signer_actions: Some(actions),
                            ..PermissionConfig::default()
                        }
                    )
                    .is_err()
            );
        }
        assert!(
            admin
                .set_permission(
                    user,
                    PermissionConfig {
                        permission: 1,
                        expires_at_timestamp: Some(-1),
                        ..PermissionConfig::default()
                    }
                )
                .is_err()
        );
        assert!(
            admin
                .set_permission(
                    user,
                    PermissionConfig {
                        permission: 1,
                        ..PermissionConfig::default()
                    }
                )
                .is_ok()
        );
    }

    #[test]
    fn rejects_after_hours_without_a_usable_index_price_or_expiry() {
        let valid = CommodityStateUpdate {
            state: CommodityMarketState::AfterHours,
            last_known_index_price: Some(80_000),
            last_index_expiry_timestamp: 1_900_000_001,
            ema_period_slots: None,
        };
        assert!(valid.validate().is_ok());
        for invalid in [
            CommodityStateUpdate {
                last_known_index_price: None,
                ..valid
            },
            CommodityStateUpdate {
                last_known_index_price: Some(0),
                ..valid
            },
            CommodityStateUpdate {
                last_index_expiry_timestamp: 0,
                ..valid
            },
            CommodityStateUpdate {
                state: CommodityMarketState::Active,
                ..valid
            },
            CommodityStateUpdate {
                ema_period_slots: Some(0),
                ..valid
            },
        ] {
            assert!(invalid.validate().is_err());
        }
        assert!(
            super::super::MarketConfig::oil()
                .after_hours_radius_bps(10_001)
                .build()
                .is_err()
        );
    }
}
