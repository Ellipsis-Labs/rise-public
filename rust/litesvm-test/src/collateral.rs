//! Native SOL and SPL collateral scenarios backed by real Phoenix instructions.

use borsh::BorshSerialize;
use phoenix_rise_accounts::common::PhoenixAccountDecodeError;
use phoenix_rise_accounts::perp_asset_map::{PerpAssetMap, SpotCollateralAsset};
use phoenix_rise_ix::constants::{
    SPL_TOKEN_PROGRAM_ID, compute_discriminant, get_associated_token_address,
    phoenix_instruction_addresses,
};
use phoenix_rise_ix::create_ata::create_associated_token_account_idempotent_ix;
use phoenix_rise_ix::deposit_funds::{DepositFundsParams, create_deposit_funds_ix};
use phoenix_rise_ix::ember_deposit::{EmberDepositParams, create_ember_deposit_ix};
use phoenix_rise_ix::error::PhoenixIxError;
use phoenix_rise_ix::native_sol::{
    SyncNativeParams, WithdrawNativeSolAction, WithdrawNativeSolParams,
    create_deposit_native_sol_ixs, create_realloc_trader_ix, create_withdraw_native_sol_ix,
};
use phoenix_rise_ix::withdraw_funds::{WithdrawFundsParams, create_withdraw_funds_ix};
use solana_instruction::{AccountMeta, Instruction};
use solana_pubkey::Pubkey;

use crate::SdkLocalnetContext;
use crate::fixture::{
    FixtureActor, FixtureMint, FixtureOraclePriceUpdate, FixturePrice, SdkLocalnetFixtureError,
    decode_fixture_instruction, parse_pubkey, parse_pubkeys,
};
use crate::instructions::oracle_price_update_data;
use crate::transactions::{LocalnetTransactionError, SentTransaction};

#[derive(Debug, thiserror::Error)]
pub enum CollateralError {
    #[error("invalid collateral input: {0}")]
    Invalid(&'static str),
    #[error("collateral asset {0} is not registered")]
    MissingAsset(String),
    #[error(transparent)]
    Fixture(#[from] SdkLocalnetFixtureError),
    #[error(transparent)]
    Instruction(#[from] PhoenixIxError),
    #[error(transparent)]
    Account(#[from] PhoenixAccountDecodeError),
    #[error(transparent)]
    Transaction(#[from] LocalnetTransactionError),
}

/// A locally minted SPL collateral asset with its own movable USD price.
#[derive(Debug, Clone)]
#[must_use]
pub struct CollateralConfig {
    symbol: String,
    decimals: u8,
    price_usd: f64,
}
impl CollateralConfig {
    pub fn new(symbol: impl Into<String>, decimals: u8, price_usd: f64) -> Self {
        Self {
            symbol: symbol.into(),
            decimals,
            price_usd,
        }
    }

    pub fn symbol(&self) -> &str {
        &self.symbol
    }

    pub fn decimals(&self) -> u8 {
        self.decimals
    }

    pub fn price_usd(&self) -> f64 {
        self.price_usd
    }
}
#[derive(BorshSerialize)]
struct Risk {
    max_per_trader_balance: u64,
    max_global_balance: u64,
    min_margin_discount: u32,
    max_margin_discount: u32,
    max_liquidation_discount: u32,
    min_liquidation_slippage: u32,
    max_liquidation_size: u64,
    post_liquidation_buffer: u64,
    quote_lot_collateral_shortfall_buffer: u64,
}
impl Risk {
    fn for_decimals(decimals: u8) -> Result<Self, CollateralError> {
        let unit = 10_u64
            .checked_pow(u32::from(decimals))
            .ok_or(CollateralError::Invalid("decimals overflow"))?;
        Ok(Self {
            max_per_trader_balance: unit
                .checked_mul(1_000_000)
                .ok_or(CollateralError::Invalid("decimals overflow"))?,
            max_global_balance: unit
                .checked_mul(10_000_000)
                .ok_or(CollateralError::Invalid("decimals overflow"))?,
            min_margin_discount: 2000,
            max_margin_discount: 2000,
            max_liquidation_discount: 500,
            min_liquidation_slippage: 5,
            max_liquidation_size: unit * 100,
            post_liquidation_buffer: 10_000_000,
            quote_lot_collateral_shortfall_buffer: 10_000_000,
        })
    }
}
fn symbol_bytes(symbol: &str) -> Result<[u8; 16], CollateralError> {
    if symbol.is_empty() || symbol.len() > 16 || !symbol.is_ascii() || symbol.contains('\0') {
        return Err(CollateralError::Invalid(
            "symbol must be 1..=16 ASCII bytes",
        ));
    }
    let mut out = [0; 16];
    out[..symbol.len()].copy_from_slice(symbol.as_bytes());
    Ok(out)
}
fn price(price: f64) -> Result<FixturePrice, CollateralError> {
    if !price.is_finite() || price <= 0.0 || price * 1000.0 >= u64::MAX as f64 {
        return Err(CollateralError::Invalid(
            "price must be finite and positive",
        ));
    }
    let value = (price * 1000.0).round() as u64;
    if value == 0 {
        return Err(CollateralError::Invalid("price below one USD thousandth"));
    }
    Ok(FixturePrice { value, expo: 3 })
}

fn spot_price(price_usd: f64) -> Result<FixturePrice, CollateralError> {
    let price = price(price_usd)?;
    phoenix_rise_math::Ticks::new_checked(price.value).map_err(|_| {
        CollateralError::Invalid("spot collateral price exceeds the three-decimal tick range")
    })?;
    Ok(price)
}
fn encode<T: BorshSerialize>(name: &str, params: &T) -> Result<Vec<u8>, CollateralError> {
    let mut data = compute_discriminant(name).to_vec();
    data.extend(
        borsh::to_vec(params)
            .map_err(|_| CollateralError::Invalid("cannot serialize instruction"))?,
    );
    Ok(data)
}
fn log_accounts() -> Vec<AccountMeta> {
    let a = phoenix_instruction_addresses();
    vec![
        AccountMeta::new_readonly(a.program_id, false),
        AccountMeta::new_readonly(a.log_authority, false),
    ]
}
fn admin_accounts(
    context: &SdkLocalnetContext,
    mutable_global: bool,
) -> Result<Vec<AccountMeta>, CollateralError> {
    let mut accounts = log_accounts();
    let a = phoenix_instruction_addresses();
    let payer = context.signer_pubkey("payer");
    accounts.extend([
        if mutable_global {
            AccountMeta::new(a.global_configuration, false)
        } else {
            AccountMeta::new_readonly(a.global_configuration, false)
        },
        AccountMeta::new_readonly(payer, true),
        AccountMeta::new(payer, false),
    ]);
    Ok(accounts)
}
fn instruction(accounts: Vec<AccountMeta>, data: Vec<u8>) -> Instruction {
    Instruction {
        program_id: phoenix_instruction_addresses().program_id,
        accounts,
        data,
    }
}
fn append_indexes(context: &SdkLocalnetContext, accounts: &mut Vec<AccountMeta>) {
    accounts.extend(
        parse_pubkeys(&context.fixture.addresses.global_trader_index)
            .into_iter()
            .map(|k| AccountMeta::new(k, false)),
    );
    accounts.extend(
        parse_pubkeys(&context.fixture.addresses.active_trader_buffer)
            .into_iter()
            .map(|k| AccountMeta::new(k, false)),
    );
}

pub(crate) fn initialize_collateral(
    context: &mut SdkLocalnetContext,
) -> Result<(), CollateralError> {
    let map = parse_pubkey(&context.fixture.addresses.perp_asset_map)?;
    let mut instructions = Vec::new();
    instructions.push(instruction(
        admin_accounts(context, true)?,
        encode("global:enable_feature", &1_u8)?,
    ));
    instructions.push(instruction(
        admin_accounts(context, true)?,
        encode("global:enable_feature", &3_u8)?,
    ));
    let risk = Risk::for_decimals(9)?;
    let native_update = (
        Some(risk.max_per_trader_balance),
        Some(risk.max_global_balance),
        Some(risk.min_margin_discount),
        Some(risk.max_margin_discount),
        Some(risk.max_liquidation_discount),
        Some(risk.min_liquidation_slippage),
        Some(risk.max_liquidation_size),
        Some(risk.post_liquidation_buffer),
        Some(risk.quote_lot_collateral_shortfall_buffer),
    );
    let mut accounts = admin_accounts(context, true)?;
    accounts.push(AccountMeta::new_readonly(map, false));
    instructions.push(instruction(
        accounts,
        encode("global:configure_native_sol", &native_update)?,
    ));
    instructions.push(instruction(
        admin_accounts(context, true)?,
        compute_discriminant("global:activate_native_sol").to_vec(),
    ));
    context.send_collateral(instructions, "payer")?;
    context.add_collateral(CollateralConfig::new("cbBTC", 8, 100_000.0))?;
    Ok(())
}
pub(crate) fn set_spot_asset_price_ix(
    context: &SdkLocalnetContext,
    symbol: &str,
    asset_index: u32,
    value: u64,
    expo: u8,
) -> Result<Instruction, CollateralError> {
    let mut accounts = log_accounts();
    accounts.extend([
        AccountMeta::new_readonly(phoenix_instruction_addresses().global_configuration, false),
        AccountMeta::new_readonly(context.signer_pubkey("price-oracle"), true),
        AccountMeta::new(
            parse_pubkey(&context.fixture.addresses.perp_asset_map)?,
            false,
        ),
    ]);
    Ok(instruction(
        accounts,
        encode(
            "global:set_spot_asset_price",
            &(symbol_bytes(symbol)?, asset_index, value, expo),
        )?,
    ))
}

impl SdkLocalnetContext {
    fn send_collateral(
        &mut self,
        instructions: Vec<Instruction>,
        seed: &str,
    ) -> Result<SentTransaction, CollateralError> {
        Ok(self.try_send_as(instructions, seed)?)
    }

    /// Register and activate a local SPL collateral asset with an independent
    /// oracle.
    pub fn add_collateral(&mut self, config: CollateralConfig) -> Result<Pubkey, CollateralError> {
        if matches!(config.symbol.as_str(), "SOL" | "USDC") {
            return Err(CollateralError::Invalid(
                "SOL and USDC are reserved collateral symbols",
            ));
        }
        if self.collateral_asset(&config.symbol).is_ok() {
            return Err(CollateralError::Invalid("duplicate collateral symbol"));
        }
        let symbol = symbol_bytes(&config.symbol)?;
        let initial = spot_price(config.price_usd)?;
        let risk = Risk::for_decimals(config.decimals)?;
        if self.fixture.mints.iter().any(|m| m.name == config.symbol) {
            return Err(CollateralError::Invalid("duplicate collateral symbol"));
        }
        let seed = format!("collateral-mint:{}", config.symbol);
        let mint = self.add_signer(&seed, 0);
        let payer = self.signer_pubkey("payer");
        let map = parse_pubkey(&self.fixture.addresses.perp_asset_map)?;
        let mut mint_data = vec![20, config.decimals];
        mint_data.extend_from_slice(payer.as_ref());
        mint_data.push(0);
        let mut accounts = admin_accounts(self, false)?;
        accounts.extend([
            AccountMeta::new(map, false),
            AccountMeta::new_readonly(mint, false),
        ]);
        self.send_collateral(
            vec![
                crate::builder::create_account(self, payer, mint, SPL_TOKEN_PROGRAM_ID, 82),
                Instruction {
                    program_id: SPL_TOKEN_PROGRAM_ID,
                    accounts: vec![AccountMeta::new(mint, false)],
                    data: mint_data,
                },
                instruction(
                    accounts,
                    encode(
                        "global:add_spot_collateral",
                        &(symbol, mint.to_bytes(), Option::<[u8; 16]>::None, risk),
                    )?,
                ),
            ],
            "payer",
        )?;
        let asset = self.collateral_asset(&config.symbol)?;
        let mut accounts = admin_accounts(self, false)?;
        accounts.push(AccountMeta::new(map, false));
        let config_ix = instruction(
            accounts.clone(),
            encode(
                "global:change_spot_asset_params",
                &(
                    mint.to_bytes(),
                    Some(self.signer_pubkey("price-oracle").to_bytes()),
                    Some(3_u8),
                    Some(1_000_000_u64),
                    Some(10_u8),
                ),
            )?,
        );
        let updates = (
            Option::<u64>::None,
            Option::<u64>::None,
            Option::<u32>::None,
            Option::<u32>::None,
            Option::<u32>::None,
            Option::<u32>::None,
            Option::<u64>::None,
            Option::<u64>::None,
            Option::<u64>::None,
        );
        let activate = instruction(
            accounts,
            encode(
                "global:configure_spot_collateral",
                &(asset.asset_index, updates, Some(true)),
            )?,
        );
        self.send_collateral(vec![config_ix], "payer")?;
        self.set_collateral_price(&config.symbol, initial.value as f64 / 1000.0)?;
        self.send_collateral(vec![activate], "payer")?;
        self.fixture.mints.push(FixtureMint {
            name: config.symbol,
            seed,
            pubkey: mint.to_string(),
            decimals: config.decimals,
            role: "test collateral".into(),
        });
        Ok(mint)
    }

    pub fn collateral_asset(&self, symbol: &str) -> Result<SpotCollateralAsset, CollateralError> {
        let key = parse_pubkey(&self.fixture.addresses.perp_asset_map)?;
        let account = self
            .svm
            .get_account(&key)
            .ok_or_else(|| CollateralError::MissingAsset(symbol.into()))?;
        let map = PerpAssetMap::try_from_account_bytes(&account.data)?;
        for asset in map.spot_collaterals() {
            let asset = asset?;
            if asset.symbol.as_str() == symbol {
                return Ok(asset);
            }
        }
        Err(CollateralError::MissingAsset(symbol.into()))
    }

    /// Move collateral valuation independently from perpetual mark prices.
    pub fn set_collateral_price(
        &mut self,
        symbol: &str,
        price_usd: f64,
    ) -> Result<SentTransaction, CollateralError> {
        let price = if symbol == "SOL" {
            price(price_usd)?
        } else {
            spot_price(price_usd)?
        };
        if symbol == "SOL" {
            let template = self
                .fixture
                .setup_transactions
                .iter()
                .find(|t| t.name == "oracleSetPrices")
                .and_then(|t| {
                    t.instructions
                        .iter()
                        .find(|i| i.name == "updateOraclePrices")
                })
                .ok_or(CollateralError::Invalid("missing oracle setup"))?;
            let mut ix = decode_fixture_instruction(template)?;
            ix.data = oracle_price_update_data(
                self.next_fixture_oracle_update_timestamp(),
                &[FixtureOraclePriceUpdate::new("SOL", None, price)],
            );
            return self.send_collateral(vec![ix], "price-oracle");
        }
        let asset = self.collateral_asset(symbol)?;
        let ix = set_spot_asset_price_ix(self, symbol, asset.asset_index, price.value, price.expo)?;
        self.send_collateral(vec![ix], "price-oracle")
    }

    /// Fund a local actor's wallet with SOL or an SPL collateral asset, in
    /// native atoms.
    pub fn fund_collateral(
        &mut self,
        actor: &FixtureActor,
        symbol: &str,
        amount: u64,
    ) -> Result<SentTransaction, CollateralError> {
        if amount == 0 {
            return Err(CollateralError::Invalid("amount must be positive"));
        }
        let owner = parse_pubkey(&actor.pubkey)?;
        let payer = self.signer_pubkey("payer");
        if symbol == "USDC" {
            let mint = self.fake_usdc_mint();
            let ata = parse_pubkey(&actor.fake_usdc_token_account)?;
            let mut data = vec![7];
            data.extend_from_slice(&amount.to_le_bytes());
            return self.send_collateral(
                vec![Instruction {
                    program_id: SPL_TOKEN_PROGRAM_ID,
                    accounts: vec![
                        AccountMeta::new(mint, false),
                        AccountMeta::new(ata, false),
                        AccountMeta::new_readonly(payer, true),
                    ],
                    data,
                }],
                "payer",
            );
        }
        if symbol == "SOL" {
            return self.send_collateral(
                vec![crate::builder::transfer(payer, owner, amount)],
                "payer",
            );
        }
        let asset = self.collateral_asset(symbol)?;
        let mint = Pubkey::new_from_array(asset.metadata.mint_address());
        let ata = get_associated_token_address(&owner, &mint)?;
        let mut data = vec![7];
        data.extend_from_slice(&amount.to_le_bytes());
        self.send_collateral(
            vec![
                create_associated_token_account_idempotent_ix(payer, owner, mint)?.into(),
                Instruction {
                    program_id: SPL_TOKEN_PROGRAM_ID,
                    accounts: vec![
                        AccountMeta::new(mint, false),
                        AccountMeta::new(ata, false),
                        AccountMeta::new_readonly(payer, true),
                    ],
                    data,
                },
            ],
            "payer",
        )
    }

    /// Deposit SOL or a registered SPL collateral asset from an actor's wallet.
    pub fn deposit_collateral(
        &mut self,
        actor: &FixtureActor,
        symbol: &str,
        amount: u64,
    ) -> Result<SentTransaction, CollateralError> {
        if amount == 0 {
            return Err(CollateralError::Invalid("amount must be positive"));
        }
        let owner = parse_pubkey(&actor.pubkey)?;
        let trader = parse_pubkey(&actor.trader_account)?;
        let payer = self.signer_pubkey("payer");
        if symbol == "USDC" {
            let mint = self.phoenix_collateral_mint();
            let token = parse_pubkey(&actor.phoenix_token_account)?;
            let ember = create_ember_deposit_ix(
                EmberDepositParams::builder()
                    .trader(owner)
                    .usdc_mint(self.fake_usdc_mint())
                    .canonical_mint(mint)
                    .trader_usdc_account(parse_pubkey(&actor.fake_usdc_token_account)?)
                    .trader_phoenix_account(token)
                    .amount(amount)
                    .build()?,
            )?;
            let deposit = create_deposit_funds_ix(
                DepositFundsParams::builder()
                    .trader(owner)
                    .trader_account(trader)
                    .canonical_mint(mint)
                    .global_vault(parse_pubkey(&self.fixture.addresses.global_vault)?)
                    .trader_token_account(token)
                    .global_trader_index(parse_pubkeys(&self.fixture.addresses.global_trader_index))
                    .active_trader_buffer(parse_pubkeys(
                        &self.fixture.addresses.active_trader_buffer,
                    ))
                    .amount(amount)
                    .build()?,
            )?;
            return self.send_collateral(vec![ember.into(), deposit.into()], &actor.seed);
        }
        if symbol == "SOL" {
            let sync = SyncNativeParams::builder()
                .trader_account(trader)
                .global_trader_index(parse_pubkeys(&self.fixture.addresses.global_trader_index))
                .active_trader_buffer(parse_pubkeys(&self.fixture.addresses.active_trader_buffer))
                .build()?;
            let ixs = create_deposit_native_sol_ixs(payer, owner, amount, sync)?
                .into_iter()
                .map(Into::into)
                .collect();
            return self.send_collateral(ixs, &actor.seed);
        }
        let asset = self.collateral_asset(symbol)?;
        let mint = Pubkey::new_from_array(asset.metadata.mint_address());
        let wallet = Pubkey::find_program_address(
            &[b"wallet", trader.as_ref()],
            &phoenix_instruction_addresses().program_id,
        )
        .0;
        let source = get_associated_token_address(&owner, &mint)?;
        let destination = get_associated_token_address(&wallet, &mint)?;
        let mut transfer = vec![3];
        transfer.extend_from_slice(&amount.to_le_bytes());
        let mut accounts = log_accounts();
        accounts.extend([
            AccountMeta::new_readonly(phoenix_instruction_addresses().global_configuration, false),
            AccountMeta::new(parse_pubkey(&self.fixture.addresses.perp_asset_map)?, false),
            AccountMeta::new_readonly(mint, false),
            AccountMeta::new(trader, false),
            AccountMeta::new_readonly(destination, false),
        ]);
        append_indexes(self, &mut accounts);
        self.send_collateral(
            vec![
                create_realloc_trader_ix(payer, owner, trader).into(),
                create_associated_token_account_idempotent_ix(payer, wallet, mint)?.into(),
                Instruction {
                    program_id: SPL_TOKEN_PROGRAM_ID,
                    accounts: vec![
                        AccountMeta::new(source, false),
                        AccountMeta::new(destination, false),
                        AccountMeta::new_readonly(owner, true),
                    ],
                    data: transfer,
                },
                instruction(accounts, compute_discriminant("global:sync_spot").to_vec()),
            ],
            &actor.seed,
        )
    }

    /// Withdraw accounted SOL or SPL collateral back to the actor's wallet.
    pub fn withdraw_collateral(
        &mut self,
        actor: &FixtureActor,
        symbol: &str,
        amount: u64,
    ) -> Result<SentTransaction, CollateralError> {
        if amount == 0 {
            return Err(CollateralError::Invalid("amount must be positive"));
        }
        let owner = parse_pubkey(&actor.pubkey)?;
        let trader = parse_pubkey(&actor.trader_account)?;
        let map = parse_pubkey(&self.fixture.addresses.perp_asset_map)?;
        let queue = parse_pubkey(&self.fixture.addresses.withdraw_queue)?;
        if symbol == "USDC" {
            let ix = create_withdraw_funds_ix(
                WithdrawFundsParams::builder()
                    .trader(owner)
                    .trader_account(trader)
                    .perp_asset_map(map)
                    .global_vault(parse_pubkey(&self.fixture.addresses.global_vault)?)
                    .trader_token_account(parse_pubkey(&actor.phoenix_token_account)?)
                    .global_trader_index(parse_pubkeys(&self.fixture.addresses.global_trader_index))
                    .active_trader_buffer(parse_pubkeys(
                        &self.fixture.addresses.active_trader_buffer,
                    ))
                    .withdraw_queue(queue)
                    .amount(amount)
                    .build()?,
            )?;
            return self.send_collateral(vec![ix.into()], &actor.seed);
        }
        if symbol == "SOL" {
            let ix = create_withdraw_native_sol_ix(
                WithdrawNativeSolParams::builder()
                    .trader(owner)
                    .trader_account(trader)
                    .perp_asset_map(map)
                    .destination(owner)
                    .withdraw_queue(queue)
                    .global_trader_index(parse_pubkeys(&self.fixture.addresses.global_trader_index))
                    .active_trader_buffer(parse_pubkeys(
                        &self.fixture.addresses.active_trader_buffer,
                    ))
                    .action(WithdrawNativeSolAction::WithoutExcess { amount })
                    .build()?,
            )?;
            return self.send_collateral(vec![ix.into()], &actor.seed);
        }
        let asset = self.collateral_asset(symbol)?;
        let mint = Pubkey::new_from_array(asset.metadata.mint_address());
        let wallet = Pubkey::find_program_address(
            &[b"wallet", trader.as_ref()],
            &phoenix_instruction_addresses().program_id,
        )
        .0;
        let source = get_associated_token_address(&wallet, &mint)?;
        let destination = get_associated_token_address(&owner, &mint)?;
        let mut accounts = log_accounts();
        accounts.extend([
            AccountMeta::new(phoenix_instruction_addresses().global_configuration, false),
            AccountMeta::new_readonly(owner, true),
            AccountMeta::new(trader, false),
            AccountMeta::new(map, false),
            AccountMeta::new_readonly(mint, false),
            AccountMeta::new_readonly(wallet, false),
            AccountMeta::new(source, false),
            AccountMeta::new(destination, false),
            AccountMeta::new_readonly(SPL_TOKEN_PROGRAM_ID, false),
            AccountMeta::new(queue, false),
        ]);
        append_indexes(self, &mut accounts);
        self.send_collateral(
            vec![
                create_associated_token_account_idempotent_ix(
                    self.signer_pubkey("payer"),
                    owner,
                    mint,
                )?
                .into(),
                instruction(accounts, encode("global:withdraw_spot", &(2_u8, amount))?),
            ],
            &actor.seed,
        )
    }
}
