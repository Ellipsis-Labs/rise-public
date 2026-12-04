//! Exchange administration instructions for exchange and market configuration.
//!
//! These instructions require the appropriate exchange authority to sign.
//! Consumer tests can use them with an exchange initialized in LiteSVM, where
//! the harness supplies the required admin signers.

mod controls;
mod params;
use borsh::BorshSerialize;
pub use controls::{
    CommodityMarketState, CommodityStateUpdate, PermissionConfig, TraderFeeOverrides,
};
pub use params::{
    ExchangeAccounts, ExchangeConfig, ExchangeConfigBuilder, LeverageTier, MarketAccounts,
    MarketConfig, MarketConfigBuilder, MarketFees, MarketStatus, RiskFactors, WithdrawalConfig,
    WithdrawalRateLimits,
};
use solana_pubkey::Pubkey;
use thiserror::Error;

use crate::constants::{
    PhoenixInstructionAddresses, SPL_TOKEN_PROGRAM_ID, SYSTEM_PROGRAM_ID,
    phoenix_instruction_addresses,
};
use crate::discriminants::PhoenixInstruction;
use crate::types::{AccountMeta, Instruction};

/// Errors constructing a configuration instruction.
#[derive(Debug, Error)]
pub enum ConfigError {
    #[error("symbol must contain 1 to 16 ASCII bytes and no NUL bytes")]
    InvalidSymbol,
    #[error("invalid configuration field {field}: {reason}")]
    InvalidField {
        field: &'static str,
        reason: &'static str,
    },
    #[error("at least one configuration change is required")]
    EmptyUpdate,
    #[error("could not derive configuration account address")]
    AddressDerivation,
    #[error("could not encode configuration instruction: {0}")]
    Serialization(#[from] std::io::Error),
}

fn invalid(field: &'static str, reason: &'static str) -> ConfigError {
    ConfigError::InvalidField { field, reason }
}

fn symbol_bytes(symbol: &str) -> Result<[u8; 16], ConfigError> {
    if symbol.is_empty() || symbol.len() > 16 || !symbol.is_ascii() || symbol.contains('\0') {
        return Err(ConfigError::InvalidSymbol);
    }
    let mut bytes = [0; 16];
    bytes[..symbol.len()].copy_from_slice(symbol.as_bytes());
    Ok(bytes)
}

/// Builds exchange administration instructions for a direct authority signer.
///
/// The signer must hold the exchange authority required by each instruction.
#[derive(Debug, Clone, Copy)]
pub struct ExchangeAdminBuilder {
    authority: Pubkey,
    addresses: PhoenixInstructionAddresses,
}

impl ExchangeAdminBuilder {
    pub fn new(authority: Pubkey) -> Self {
        Self::with_addresses(authority, phoenix_instruction_addresses())
    }

    pub fn with_addresses(authority: Pubkey, addresses: PhoenixInstructionAddresses) -> Self {
        Self {
            authority,
            addresses,
        }
    }

    pub fn authority(&self) -> Pubkey {
        self.authority
    }

    pub fn addresses(&self) -> PhoenixInstructionAddresses {
        self.addresses
    }

    /// Initialize an empty exchange. The payer becomes its current authority.
    ///
    /// The quote mint must already exist with six decimals. Allocate the perp
    /// asset map and withdrawal queue with Phoenix ownership before this
    /// instruction; the remaining accounts are created by Phoenix.
    pub fn initialize_exchange(
        &self,
        accounts: ExchangeAccounts,
        config: ExchangeConfig,
    ) -> Result<Instruction, ConfigError> {
        config.validate()?;
        let mut metas = self.log_accounts();
        metas.extend([
            AccountMeta::writable(self.addresses.global_configuration),
            AccountMeta::writable_signer(self.authority),
            AccountMeta::writable(self.pda(&[b"vault", accounts.canonical_token_mint.as_ref()])?),
            AccountMeta::readonly(accounts.canonical_token_mint),
            AccountMeta::writable(self.pda(&[b"global_trader_index", &0_u16.to_le_bytes()])?),
            AccountMeta::writable(self.pda(&[b"active_trader_buffer", &0_u16.to_le_bytes()])?),
            AccountMeta::writable(accounts.perp_asset_map),
            AccountMeta::writable(accounts.withdraw_queue),
            AccountMeta::readonly(SYSTEM_PROGRAM_ID),
            AccountMeta::readonly(SPL_TOKEN_PROGRAM_ID),
        ]);
        self.instruction(PhoenixInstruction::Rebirth, metas, &config)
    }

    /// Add a market in `PostOnly` status. Allocate the orderbook with Phoenix
    /// ownership first. The spline collection is created by Phoenix.
    pub fn add_market(
        &self,
        accounts: MarketAccounts,
        config: &MarketConfig,
    ) -> Result<Instruction, ConfigError> {
        config.validate()?;
        let mut metas = self.authority_accounts(false);
        metas.extend([
            AccountMeta::writable(accounts.perp_asset_map),
            AccountMeta::writable(accounts.orderbook),
            AccountMeta::writable(self.pda(&[b"spline", accounts.orderbook.as_ref()])?),
            AccountMeta::readonly(SYSTEM_PROGRAM_ID),
        ]);
        let mut data = (PhoenixInstruction::AddMarket as u64)
            .to_le_bytes()
            .to_vec();
        config.serialize_market(&mut data, self.authority)?;
        Ok(Instruction {
            program_id: self.addresses.program_id,
            accounts: metas,
            data,
        })
    }

    /// Change a market between trading, post-only and paused states.
    pub fn set_market_status(
        &self,
        accounts: MarketAccounts,
        status: MarketStatus,
    ) -> Result<Instruction, ConfigError> {
        let mut metas = self.authority_accounts(false);
        metas.extend([
            AccountMeta::writable(accounts.orderbook),
            AccountMeta::writable(accounts.perp_asset_map),
        ]);
        self.instruction(PhoenixInstruction::ChangeMarketStatus, metas, &status)
    }

    /// Set the default fees for all traders using this market's defaults.
    pub fn update_market_fees(
        &self,
        orderbook: Pubkey,
        fees: MarketFees,
    ) -> Result<Instruction, ConfigError> {
        let mut metas = self.authority_accounts(false);
        metas.push(AccountMeta::writable(orderbook));
        self.instruction(
            PhoenixInstruction::UpdateMarketFees,
            metas,
            &(Some(fees.taker_fee_micro), Some(fees.maker_fee_micro)),
        )
    }

    pub fn update_leverage_tiers(
        &self,
        perp_asset_map: Pubkey,
        symbol: &str,
        tiers: [LeverageTier; 4],
    ) -> Result<Instruction, ConfigError> {
        params::validate_leverage_tiers(&tiers)?;
        self.market_update(
            PhoenixInstruction::UpdatePerpLeverageTiers,
            perp_asset_map,
            symbol,
            tiers,
        )
    }

    pub fn update_isolated_only(
        &self,
        perp_asset_map: Pubkey,
        symbol: &str,
        isolated_only: bool,
    ) -> Result<Instruction, ConfigError> {
        self.market_update(
            PhoenixInstruction::UpdatePerpIsolatedOnly,
            perp_asset_map,
            symbol,
            u8::from(isolated_only),
        )
    }

    /// Set a market's cap in base lots; zero prevents open-interest growth.
    pub fn update_open_interest_cap(
        &self,
        perp_asset_map: Pubkey,
        symbol: &str,
        open_interest_cap: u64,
    ) -> Result<Instruction, ConfigError> {
        params::validate_base_lots("open_interest_cap", open_interest_cap)?;
        self.market_update(
            PhoenixInstruction::UpdatePerpOpenInterestCap,
            perp_asset_map,
            symbol,
            open_interest_cap,
        )
    }

    /// Set liquidation thresholds. Phoenix also checks them against the
    /// market's existing cancellation threshold.
    pub fn update_risk_factors(
        &self,
        perp_asset_map: Pubkey,
        symbol: &str,
        factors: RiskFactors,
    ) -> Result<Instruction, ConfigError> {
        factors.validate()?;
        self.market_update(
            PhoenixInstruction::UpdatePerpRiskFactors,
            perp_asset_map,
            symbol,
            factors,
        )
    }

    /// Update withdrawal cooldown and fees; `None` preserves the current value.
    pub fn update_withdrawal_parameters(
        &self,
        withdraw_queue: Pubkey,
        config: WithdrawalConfig,
    ) -> Result<Instruction, ConfigError> {
        config.validate()?;
        let mut metas = self.authority_accounts(true);
        metas.push(AccountMeta::writable(withdraw_queue));
        self.instruction(PhoenixInstruction::UpdateWithdrawParameters, metas, &config)
    }

    /// Update withdrawal budget and refill rate in quote lots.
    pub fn update_withdrawal_rate_limits(
        &self,
        withdraw_queue: Pubkey,
        limits: WithdrawalRateLimits,
    ) -> Result<Instruction, ConfigError> {
        if limits.max_budget.is_none() && limits.replenish_amount_per_slot.is_none() {
            return Err(ConfigError::EmptyUpdate);
        }
        let mut metas = self.authority_accounts(false);
        metas.push(AccountMeta::writable(withdraw_queue));
        self.instruction(PhoenixInstruction::UpdateWithdrawRateLimits, metas, &limits)
    }

    fn market_update<T: BorshSerialize>(
        &self,
        instruction: PhoenixInstruction,
        perp_asset_map: Pubkey,
        symbol: &str,
        value: T,
    ) -> Result<Instruction, ConfigError> {
        let mut metas = self.authority_accounts(false);
        metas.push(AccountMeta::writable(perp_asset_map));
        self.instruction(instruction, metas, &(symbol_bytes(symbol)?, value))
    }

    fn pda(&self, seeds: &[&[u8]]) -> Result<Pubkey, ConfigError> {
        Pubkey::try_find_program_address(seeds, &self.addresses.program_id)
            .map(|(address, _)| address)
            .ok_or(ConfigError::AddressDerivation)
    }

    fn log_accounts(&self) -> Vec<AccountMeta> {
        vec![
            AccountMeta::readonly(self.addresses.program_id),
            AccountMeta::readonly(self.addresses.log_authority),
        ]
    }

    fn authority_accounts(&self, global_writable: bool) -> Vec<AccountMeta> {
        let mut accounts = self.log_accounts();
        accounts.push(if global_writable {
            AccountMeta::writable(self.addresses.global_configuration)
        } else {
            AccountMeta::readonly(self.addresses.global_configuration)
        });
        accounts.extend([
            AccountMeta::readonly_signer(self.authority),
            AccountMeta::writable(self.authority),
        ]);
        accounts
    }

    fn instruction<T: BorshSerialize>(
        &self,
        instruction: PhoenixInstruction,
        accounts: Vec<AccountMeta>,
        payload: &T,
    ) -> Result<Instruction, ConfigError> {
        let mut data = (instruction as u64).to_le_bytes().to_vec();
        payload.serialize(&mut data)?;
        Ok(Instruction {
            program_id: self.addresses.program_id,
            accounts,
            data,
        })
    }
}
