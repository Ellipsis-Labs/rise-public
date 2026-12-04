//! Configurable Phoenix exchanges initialized with real instructions in
//! LiteSVM.

use std::collections::{HashMap, HashSet};

use base64::Engine;
use litesvm::types::FailedTransactionMetadata;
use phoenix_rise_accounts::global_config::GlobalConfig;
use phoenix_rise_accounts::orderbook::ORDERBOOK_ACCOUNT_LEN;
use phoenix_rise_accounts::pda::derive_trader_address;
use phoenix_rise_accounts::perp_asset_map::PERP_ASSET_MAP_ACCOUNT_LEN;
use phoenix_rise_accounts::withdraw_queue::WITHDRAW_QUEUE_ACCOUNT_LEN;
use phoenix_rise_ix::admin::{
    ConfigError, ExchangeAccounts, ExchangeAdminBuilder, ExchangeConfig, MarketAccounts,
    MarketConfig, MarketStatus, PermissionConfig, WithdrawalConfig,
};
use phoenix_rise_ix::constants::{
    ASSOCIATED_TOKEN_PROGRAM_ID, EMBER_PROGRAM_ID, SPL_TOKEN_PROGRAM_ID, SYSTEM_PROGRAM_ID,
    compute_discriminant, get_associated_token_address, get_ember_state_address,
    get_ember_vault_address, get_global_vault_address, get_spline_collection_address,
    phoenix_instruction_addresses,
};
use phoenix_rise_ix::create_ata::create_associated_token_account_idempotent_ix;
use phoenix_rise_ix::deposit_funds::{DepositFundsParams, create_deposit_funds_ix};
use phoenix_rise_ix::ember_deposit::{EmberDepositParams, create_ember_deposit_ix};
use phoenix_rise_ix::error::PhoenixIxError;
use phoenix_rise_ix::register_trader::{RegisterTraderParams, create_register_trader_ix};
use phoenix_rise_ix::spline::{
    RegisterSplineParams, SplineUpdateAccounts, UpdateSplineParametersParamsWithOrdering,
    UpdateSplinePriceParams, create_register_spline_ix,
    create_update_spline_parameters_with_ordering_ix, create_update_spline_price_ix,
};
use phoenix_rise_ix::transfer_collateral::{
    TransferCollateralParams, create_transfer_collateral_ix,
};
use phoenix_rise_math::Price;
use solana_instruction::{AccountMeta, Instruction};
use solana_keypair::Keypair;
use solana_pubkey::Pubkey;
use solana_signer::Signer;

use crate::configuration::LocalnetConfigError;
use crate::context::SdkLocalnetContext;
use crate::fixture::{
    FixtureActor, FixtureAddresses, FixtureLiquidity, FixtureMarket, FixtureMint,
    FixtureOraclePriceUpdate, FixturePrice, FixtureSigner, FixtureTransaction, ProgramAddresses,
    SdkLocalnetFixture, SdkLocalnetFixtureError, SerializedAccountMeta, SerializedInstruction,
    parse_pubkey, parse_pubkeys, sdk_localnet_seed_bytes,
};
use crate::instructions::oracle_price_update_data;
use crate::liquidity::{LocalnetLiquidityError, MakerLiquidity, SplineLiquidity};
use crate::programs::{SdkLocalnetProgram, SdkLocalnetProgramPaths};

const KEYPAIR_BASE_SEED: &str = "rise-configurable-localnet-v1";
const QUOTE_DECIMALS: u8 = 6;
const SPL_MINT_LEN: usize = 82;
const INITIAL_ORACLE_TIMESTAMP: u64 = 1_900_000_000;
const ACTOR_USDC_ATOMS: u64 = 1_000_000_000_000;
const ACTOR_DEPOSIT_ATOMS: u64 = ACTOR_USDC_ATOMS;

/// Errors validating or initializing a configurable test exchange.
#[derive(Debug, thiserror::Error)]
pub enum SdkLocalnetBuildError {
    #[error("duplicate market symbol {0}")]
    DuplicateMarket(String),
    #[error("invalid initial price for {symbol}: {reason}")]
    InvalidPrice {
        symbol: String,
        reason: &'static str,
    },
    #[error(transparent)]
    Liquidity(#[from] LocalnetLiquidityError),
    #[error(transparent)]
    Collateral(#[from] crate::collateral::CollateralError),
    #[error(transparent)]
    Config(#[from] ConfigError),
    #[error(transparent)]
    Instruction(#[from] PhoenixIxError),
    #[error(transparent)]
    Fixture(#[from] SdkLocalnetFixtureError),
    #[error("setup instruction {stage} failed: {metadata:?}")]
    Transaction {
        stage: String,
        metadata: Box<FailedTransactionMetadata>,
    },
}

/// Builds a tradeable SOL/BTC exchange, with explicit markets overriding
/// defaults.
///
/// Every actor starts with one million USDC deposited. Every market has spline
/// liquidity; use `context.maker()` to place additional resting orderbook
/// levels. Canonical fixture constructors remain available without changing
/// their setup.
#[derive(Debug, Clone)]
#[must_use]
pub struct SdkLocalnetBuilder {
    program_paths: SdkLocalnetProgramPaths,
    exchange_config: ExchangeConfig,
    markets: Vec<(MarketConfig, FixturePrice)>,
    extra_programs: Vec<SdkLocalnetProgram>,
    spline_liquidity: HashMap<String, SplineLiquidity>,
    maker_profiles: HashMap<String, MakerLiquidity>,
    flight_max_fee_cap_bps: u64,
}

impl SdkLocalnetBuilder {
    pub fn new(program_paths: SdkLocalnetProgramPaths) -> Self {
        Self {
            program_paths,
            exchange_config: ExchangeConfig::default(),
            markets: Vec::new(),
            extra_programs: Vec::new(),
            spline_liquidity: HashMap::new(),
            maker_profiles: HashMap::new(),
            flight_max_fee_cap_bps: 100,
        }
    }

    pub fn exchange_config(mut self, config: ExchangeConfig) -> Self {
        self.exchange_config = config;
        self
    }

    /// Add a market with an initial price of 100 USD.
    pub fn market(self, config: MarketConfig) -> Self {
        self.market_with_price(
            config,
            FixturePrice {
                value: 100_000,
                expo: 3,
            },
        )
    }

    /// Add a market with an exact price representable in thousandths of a USD.
    pub fn market_with_price(mut self, config: MarketConfig, price: FixturePrice) -> Self {
        self.markets.push((config, price));
        self
    }

    /// Override the default spline spread, depth, region count, or density for
    /// a market.
    pub fn spline_liquidity(
        mut self,
        symbol: impl Into<String>,
        liquidity: SplineLiquidity,
    ) -> Self {
        self.spline_liquidity.insert(symbol.into(), liquidity);
        self
    }

    pub fn maker_liquidity(mut self, symbol: impl Into<String>, liquidity: MakerLiquidity) -> Self {
        self.maker_profiles.insert(symbol.into(), liquidity);
        self
    }

    /// Set Flight's maximum builder fee in basis points. Defaults to 100 bps.
    pub fn flight_max_fee_cap_bps(mut self, cap: u64) -> Self {
        self.flight_max_fee_cap_bps = cap;
        self
    }

    fn with_default_markets(mut self) -> Result<Self, SdkLocalnetBuildError> {
        let mut symbols = HashSet::new();
        for (market, _) in &self.markets {
            if !symbols.insert(market.symbol().to_owned()) {
                return Err(SdkLocalnetBuildError::DuplicateMarket(
                    market.symbol().to_owned(),
                ));
            }
        }
        for (symbol, decimals, tick, price) in
            [("SOL", 2, 10, 150_000), ("BTC", 4, 100, 100_000_000)]
        {
            if !symbols.contains(symbol) {
                self.markets.push((
                    MarketConfig::builder()
                        .symbol(symbol)
                        .base_lot_decimals(decimals)
                        .tick_size_in_quote_lots_per_base_lot(tick)
                        .build()?,
                    FixturePrice {
                        value: price,
                        expo: 3,
                    },
                ));
            }
        }
        for (config, _) in &mut self.markets {
            if config.oracles().is_none() {
                *config = config
                    .clone()
                    .with_oracles(vec![signer_pubkey("price-oracle")])?;
            }
        }
        Ok(self)
    }

    /// Load a consumer program into the same VM before initialization.
    pub fn extra_program(mut self, program: SdkLocalnetProgram) -> Self {
        self.extra_programs.push(program);
        self
    }

    /// Initialize the selected exchange, actors and markets.
    ///
    /// Program loading uses the same artifact configuration as
    /// [`SdkLocalnetContext::new_with_programs`]. Do not call `execute_setup`
    /// after this method: the returned context is already initialized.
    pub fn build(self) -> Result<SdkLocalnetContext, SdkLocalnetBuildError> {
        let self_ = self.with_default_markets()?;
        self_.build_initialized()
    }

    fn build_initialized(self) -> Result<SdkLocalnetContext, SdkLocalnetBuildError> {
        let fixture = self.fixture()?;
        let mut context =
            SdkLocalnetContext::new_with_programs(fixture, self.program_paths, self.extra_programs);
        if !context
            .svm
            .get_account(&phoenix_rise_ix::flight::FLIGHT_PROGRAM_ID)
            .is_some_and(|account| account.executable)
        {
            return Err(ConfigError::InvalidField {
                field: "flight_program",
                reason: "generated exchanges require a Flight SBF artifact",
            }
            .into());
        }
        context.maker_profiles = self.maker_profiles;
        initialize_exchange(&mut context, self.exchange_config)?;
        initialize_permissions(&mut context)?;
        for actor in context.fixture.actors.clone() {
            initialize_actor(&mut context, &actor)?;
        }

        let payer = context.signer_pubkey("payer");
        let builder = ExchangeAdminBuilder::new(payer);
        let perp_asset_map = parse_pubkey(&context.fixture.addresses.perp_asset_map)?;
        let mut spline_updates: Vec<(String, Instruction)> = Vec::new();
        for (config, price) in self.markets {
            let market = context.market(config.symbol());
            let accounts = MarketAccounts {
                perp_asset_map,
                orderbook: parse_pubkey(&market.orderbook)?,
            };
            let actor = context.actor(&format!("splineTrader:{}", config.symbol()));
            let spline = parse_pubkey(&market.spline)?;
            let create_orderbook = create_account(
                &context,
                payer,
                accounts.orderbook,
                builder.addresses().program_id,
                ORDERBOOK_ACCOUNT_LEN,
            );
            let instructions = vec![
                ("createOrderbook", create_orderbook),
                ("addMarket", builder.add_market(accounts, &config)?.into()),
                (
                    "activateMarket",
                    builder
                        .set_market_status(accounts, MarketStatus::Active)?
                        .into(),
                ),
                (
                    "registerSpline",
                    create_register_spline_ix(
                        RegisterSplineParams::builder()
                            .payer(payer)
                            .authority(payer)
                            .market_account(accounts.orderbook)
                            .spline_collection(spline)
                            .trader_account(parse_pubkey(&actor.trader_account)?)
                            .perp_asset_map(perp_asset_map)
                            .global_trader_index(parse_pubkeys(
                                &context.fixture.addresses.global_trader_index,
                            ))
                            .active_trader_buffer(parse_pubkeys(
                                &context.fixture.addresses.active_trader_buffer,
                            ))
                            .build()?,
                    )?
                    .into(),
                ),
            ];
            run_setup(
                &mut context,
                &format!("initialize{}Market", config.symbol()),
                instructions,
            )?;

            let ticks = initial_price(&config, price)?.1;
            let regions = self
                .spline_liquidity
                .get(config.symbol())
                .copied()
                .unwrap_or_default()
                .tick_regions(ticks)?;
            run_setup(
                &mut context,
                &format!("initialize{}Liquidity", config.symbol()),
                vec![(
                    "setSplineRegions",
                    create_update_spline_parameters_with_ordering_ix(
                        SplineUpdateAccounts::builder()
                            .signer(parse_pubkey(&actor.pubkey)?)
                            .trader_account(parse_pubkey(&actor.trader_account)?)
                            .spline_collection(spline)
                            .build()?,
                        UpdateSplineParametersParamsWithOrdering::builder()
                            .bid_regions(regions.clone())
                            .ask_regions(regions)
                            .user_sequence_number(1)
                            .build()?,
                    )?
                    .into(),
                )],
            )?;
            spline_updates.push((
                format!("update{}SplinePrice", config.symbol()),
                create_update_spline_price_ix(
                    SplineUpdateAccounts::builder()
                        .signer(parse_pubkey(&actor.pubkey)?)
                        .trader_account(parse_pubkey(&actor.trader_account)?)
                        .spline_collection(spline)
                        .build()?,
                    UpdateSplinePriceParams {
                        new_mid_price: ticks,
                        user_update_slot: None,
                        refresh_regions: true,
                    },
                )?
                .into(),
            ));
        }

        if !context.fixture.markets.is_empty() {
            let updates: Vec<_> = context
                .fixture
                .markets
                .iter()
                .map(|market| {
                    FixtureOraclePriceUpdate::mark_and_spot(
                        &market.symbol,
                        FixturePrice {
                            value: market.initial_mark_price_atoms,
                            expo: 3,
                        },
                    )
                })
                .collect();
            let oracle = oracle_instruction(
                context.signer_pubkey("price-oracle"),
                payer,
                perp_asset_map,
                &updates,
            );
            run_setup(
                &mut context,
                "oracleSetPrices",
                vec![("updateOraclePrices", oracle)],
            )?;
            run_setup(
                &mut context,
                "splineUpdatePrices",
                spline_updates
                    .iter()
                    .map(|(name, ix)| (name.as_str(), ix.clone()))
                    .collect(),
            )?;
        }
        crate::collateral::initialize_collateral(&mut context)?;
        if context
            .svm
            .get_account(&phoenix_rise_ix::flight::FLIGHT_PROGRAM_ID)
            .is_some()
        {
            let flight = crate::instructions::flight_init_ix(payer, self.flight_max_fee_cap_bps);
            run_setup(
                &mut context,
                "initializeFlight",
                vec![("initializeFlight", flight)],
            )?;
        }
        Ok(context)
    }

    fn fixture(&self) -> Result<SdkLocalnetFixture, SdkLocalnetBuildError> {
        let addresses = phoenix_instruction_addresses();
        let mut signers = vec![
            signer("payer", "payer", 10_000_000_000_000),
            signer("fake-usdc", "mint", 0),
            signer("phoenix-collateral", "mint", 0),
            signer("perp-asset-map", "account", 0),
            signer("withdraw-queue", "account", 0),
            signer("price-oracle", "fee payer", 10_000_000_000),
            signer("spline-trader", "fee payer", 10_000_000_000),
            signer(
                "stop-loss-executor",
                "conditional order executor",
                10_000_000_000,
            ),
        ];
        let fake_usdc = signer_pubkey("fake-usdc");
        let collateral = signer_pubkey("phoenix-collateral");
        let mut actors = Vec::new();
        for (name, seed) in [
            ("orderbookTrader", "orderbook-trader"),
            ("taker0", "taker-0"),
            ("taker1", "taker-1"),
        ] {
            signers.push(signer(seed, "trader", 10_000_000_000));
            actors.push(actor(name, seed, 0, fake_usdc, collateral)?);
        }
        let mut symbols = HashSet::new();
        let mut markets = Vec::new();
        for (config, price) in &self.markets {
            if !symbols.insert(config.symbol()) {
                return Err(SdkLocalnetBuildError::DuplicateMarket(
                    config.symbol().to_owned(),
                ));
            }
            if config
                .oracles()
                .is_some_and(|oracles| oracles != [signer_pubkey("price-oracle")])
            {
                return Err(ConfigError::InvalidField {
                    field: "oracles",
                    reason: "the localnet builder uses its delegated price oracle",
                }
                .into());
            }
            let (price_atoms, _) = initial_price(config, *price)?;
            let seed = format!("market:{}", config.symbol());
            let orderbook = signer_pubkey(&seed);
            signers.push(signer(&seed, "orderbook", 0));
            let spline_seed = format!("spline-trader:{}", config.symbol());
            signers.push(signer(&spline_seed, "spline owner", 10_000_000_000));
            actors.push(actor(
                &format!("splineTrader:{}", config.symbol()),
                &spline_seed,
                1,
                fake_usdc,
                collateral,
            )?);
            markets.push(FixtureMarket {
                symbol: config.symbol().to_owned(),
                orderbook: orderbook.to_string(),
                spline: get_spline_collection_address(&orderbook)?.to_string(),
                signer_seed: seed,
                default_taker_fee_micro: config.fees().taker_fee_micro,
                default_maker_fee_micro: config.fees().maker_fee_micro,
                base_lot_decimals: config.base_lot_decimals(),
                tick_size_in_quote_lots_per_base_lot: config.tick_size_in_quote_lots_per_base_lot(),
                initial_mark_price_atoms: price_atoms,
                initial_spot_price_atoms: price_atoms,
                liquidity: FixtureLiquidity {
                    bids: Vec::new(),
                    asks: Vec::new(),
                },
            });
        }
        Ok(SdkLocalnetFixture {
            schema_version: 1,
            name: "configurable-localnet".to_string(),
            keypair_base_seed: KEYPAIR_BASE_SEED.to_string(),
            keypair_derivation: "sha256(base-seed + '-' + signer-seed)".to_string(),
            programs: ProgramAddresses {
                phoenix_eternal: addresses.program_id.to_string(),
                ember: EMBER_PROGRAM_ID.to_string(),
                spl_token: SPL_TOKEN_PROGRAM_ID.to_string(),
                associated_token: ASSOCIATED_TOKEN_PROGRAM_ID.to_string(),
                system: SYSTEM_PROGRAM_ID.to_string(),
            },
            addresses: FixtureAddresses {
                global_config: addresses.global_configuration.to_string(),
                log_authority: addresses.log_authority.to_string(),
                perp_asset_map: signer_pubkey("perp-asset-map").to_string(),
                withdraw_queue: signer_pubkey("withdraw-queue").to_string(),
                global_vault: get_global_vault_address(&collateral)?.to_string(),
                global_trader_index: vec![
                    Pubkey::find_program_address(
                        &[b"global_trader_index", &0_u16.to_le_bytes()],
                        &addresses.program_id,
                    )
                    .0
                    .to_string(),
                ],
                active_trader_buffer: vec![
                    Pubkey::find_program_address(
                        &[b"active_trader_buffer", &0_u16.to_le_bytes()],
                        &addresses.program_id,
                    )
                    .0
                    .to_string(),
                ],
                ember_state: get_ember_state_address()?.to_string(),
                ember_vault: get_ember_vault_address()?.to_string(),
            },
            mints: vec![
                FixtureMint {
                    name: "fakeUsdc".to_string(),
                    seed: "fake-usdc".to_string(),
                    pubkey: fake_usdc.to_string(),
                    decimals: QUOTE_DECIMALS,
                    role: "Ember input".to_string(),
                },
                FixtureMint {
                    name: "phoenixCollateral".to_string(),
                    seed: "phoenix-collateral".to_string(),
                    pubkey: collateral.to_string(),
                    decimals: QUOTE_DECIMALS,
                    role: "Phoenix collateral".to_string(),
                },
            ],
            signers,
            markets,
            actors,
            setup_transactions: Vec::new(),
            action_templates: Vec::new(),
        })
    }
}

const ACTOR_SOL_AIRDROP_LAMPORTS: u64 = 10_000_000_000;
const PDA_FUNDER_SEED: &str = "pda-trader-funder";

impl SdkLocalnetContext {
    /// Configure a fresh exchange independently of the canonical fixture.
    pub fn builder(program_paths: SdkLocalnetProgramPaths) -> SdkLocalnetBuilder {
        SdkLocalnetBuilder::new(program_paths)
    }

    /// Create a funded, capability-enabled test actor with `deposit_usdc_atoms`
    /// deposited into Phoenix (6 decimals, e.g. `10_000_000` = $10).
    pub fn add_actor(
        &mut self,
        name: &str,
        deposit_usdc_atoms: u64,
    ) -> Result<FixtureActor, LocalnetConfigError> {
        if name.is_empty() {
            return Err(LocalnetConfigError::InvalidActor(
                "actor name cannot be empty",
            ));
        }
        if self.fixture.actors.iter().any(|actor| actor.name == name) {
            return Err(LocalnetConfigError::DuplicateActor(name.to_owned()));
        }
        let seed = format!("actor:{name}");
        if self.registered_signer_pubkey(&seed).is_some() {
            return Err(LocalnetConfigError::DuplicateActor(name.to_owned()));
        }
        let authority = self.add_signer(&seed, ACTOR_SOL_AIRDROP_LAMPORTS);
        let program_id = parse_pubkey(&self.fixture.programs.phoenix_eternal)?;
        let trader = derive_trader_address(&program_id, &authority, 0, 0);
        let payer = self.signer_pubkey("payer");
        let fake_usdc = self.fake_usdc_mint();
        let collateral = self.phoenix_collateral_mint();
        let usdc_account = get_associated_token_address(&authority, &fake_usdc)?;
        let collateral_account = get_associated_token_address(&authority, &collateral)?;

        let mut instructions = vec![
            create_associated_token_account_idempotent_ix(payer, authority, fake_usdc)?.into(),
            create_associated_token_account_idempotent_ix(payer, authority, collateral)?.into(),
            create_register_trader_ix(
                RegisterTraderParams::builder()
                    .payer(payer)
                    .trader(authority)
                    .trader_account(trader)
                    .max_positions(128)
                    .trader_pda_index(0)
                    .subaccount_index(0)
                    .build()?,
            )?
            .into(),
            capabilities_instruction(self, trader),
        ];
        if deposit_usdc_atoms > 0 {
            let mut mint_to = vec![7]; // SPL MintTo
            mint_to.extend_from_slice(&deposit_usdc_atoms.to_le_bytes());
            instructions.push(Instruction {
                program_id: SPL_TOKEN_PROGRAM_ID,
                accounts: vec![
                    AccountMeta::new(fake_usdc, false),
                    AccountMeta::new(usdc_account, false),
                    AccountMeta::new_readonly(payer, true),
                ],
                data: mint_to,
            });
            instructions.push(
                create_ember_deposit_ix(
                    EmberDepositParams::builder()
                        .trader(authority)
                        .usdc_mint(fake_usdc)
                        .canonical_mint(collateral)
                        .trader_usdc_account(usdc_account)
                        .trader_phoenix_account(collateral_account)
                        .amount(deposit_usdc_atoms)
                        .build()?,
                )?
                .into(),
            );
            instructions.push(
                create_deposit_funds_ix(
                    DepositFundsParams::builder()
                        .trader(authority)
                        .trader_account(trader)
                        .canonical_mint(collateral)
                        .global_vault(parse_pubkey(&self.fixture.addresses.global_vault)?)
                        .trader_token_account(collateral_account)
                        .global_trader_index(parse_pubkeys(
                            &self.fixture.addresses.global_trader_index,
                        ))
                        .active_trader_buffer(parse_pubkeys(
                            &self.fixture.addresses.active_trader_buffer,
                        ))
                        .amount(deposit_usdc_atoms)
                        .build()?,
                )?
                .into(),
            );
        }
        self.try_send_as(instructions, "payer")?;

        self.fixture.signers.push(FixtureSigner {
            name: seed.clone(),
            role: "trader".to_owned(),
            seed: seed.clone(),
            pubkey: authority.to_string(),
            initial_lamports: ACTOR_SOL_AIRDROP_LAMPORTS,
        });
        let fixture_actor = FixtureActor {
            name: name.to_owned(),
            signer: seed.clone(),
            seed,
            pubkey: authority.to_string(),
            trader_account: trader.to_string(),
            fake_usdc_token_account: usdc_account.to_string(),
            phoenix_token_account: collateral_account.to_string(),
            subaccount_index: 0,
            initial_usdc_atoms: deposit_usdc_atoms,
            phoenix_deposit_atoms: deposit_usdc_atoms,
            capabilities: all_capabilities(),
        };
        self.fixture.actors.push(fixture_actor.clone());
        Ok(fixture_actor)
    }

    /// Register a trader account owned by `authority` (typically a consumer
    /// program PDA) and enable all capabilities via the local exchange root
    /// authority without requiring `authority` to sign. If
    /// `deposit_usdc_atoms > 0`, funds the PDA trader by transferring USDC
    /// collateral from an internal test funder account.
    ///
    /// The returned [`FixtureActor`] is not registered as a wallet signer:
    /// actions requiring `authority`'s signature must sign via `invoke_signed`
    /// inside a consumer program CPI (or via a delegated `position_authority`).
    pub fn add_pda_trader(
        &mut self,
        authority: Pubkey,
        deposit_usdc_atoms: u64,
    ) -> Result<FixtureActor, LocalnetConfigError> {
        let program_id = parse_pubkey(&self.fixture.programs.phoenix_eternal)?;
        let trader = derive_trader_address(&program_id, &authority, 0, 0);
        if self.svm.get_account(&trader).is_some()
            || self
                .fixture
                .actors
                .iter()
                .any(|actor| actor.trader_account == trader.to_string())
        {
            return Err(LocalnetConfigError::DuplicateActor(authority.to_string()));
        }
        let payer = self.signer_pubkey("payer");
        let fake_usdc = self.fake_usdc_mint();
        let collateral = self.phoenix_collateral_mint();
        let usdc_account = get_associated_token_address(&authority, &fake_usdc)?;
        let collateral_account = get_associated_token_address(&authority, &collateral)?;

        let register_ixs = vec![
            create_associated_token_account_idempotent_ix(payer, authority, fake_usdc)?.into(),
            create_associated_token_account_idempotent_ix(payer, authority, collateral)?.into(),
            create_register_trader_ix(
                RegisterTraderParams::builder()
                    .payer(payer)
                    .trader(authority)
                    .trader_account(trader)
                    .max_positions(128)
                    .trader_pda_index(0)
                    .subaccount_index(0)
                    .build()?,
            )?
            .into(),
            capabilities_instruction(self, trader),
        ];
        self.try_send_as(register_ixs, "payer")?;

        if deposit_usdc_atoms > 0 {
            self.fund_pda_trader_usdc(trader, deposit_usdc_atoms)?;
        }

        let fixture_actor = FixtureActor {
            name: format!("pda:{authority}"),
            signer: String::new(),
            seed: String::new(),
            pubkey: authority.to_string(),
            trader_account: trader.to_string(),
            fake_usdc_token_account: usdc_account.to_string(),
            phoenix_token_account: collateral_account.to_string(),
            subaccount_index: 0,
            initial_usdc_atoms: deposit_usdc_atoms,
            phoenix_deposit_atoms: deposit_usdc_atoms,
            capabilities: all_capabilities(),
        };
        self.fixture.actors.push(fixture_actor.clone());
        Ok(fixture_actor)
    }

    fn fund_pda_trader_usdc(
        &mut self,
        destination_trader: Pubkey,
        amount: u64,
    ) -> Result<(), LocalnetConfigError> {
        let payer = self.signer_pubkey("payer");
        let program_id = parse_pubkey(&self.fixture.programs.phoenix_eternal)?;
        let fake_usdc = self.fake_usdc_mint();
        let collateral = self.phoenix_collateral_mint();
        let funder = match self.registered_signer_pubkey(PDA_FUNDER_SEED) {
            Some(key) => key,
            None => self.add_signer(PDA_FUNDER_SEED, ACTOR_SOL_AIRDROP_LAMPORTS),
        };
        let funder_trader = derive_trader_address(&program_id, &funder, 0, 0);
        let funder_usdc = get_associated_token_address(&funder, &fake_usdc)?;
        let funder_collateral = get_associated_token_address(&funder, &collateral)?;
        if self.svm.get_account(&funder_trader).is_none() {
            let setup_ixs = vec![
                create_associated_token_account_idempotent_ix(payer, funder, fake_usdc)?.into(),
                create_associated_token_account_idempotent_ix(payer, funder, collateral)?.into(),
                create_register_trader_ix(
                    RegisterTraderParams::builder()
                        .payer(payer)
                        .trader(funder)
                        .trader_account(funder_trader)
                        .max_positions(128)
                        .trader_pda_index(0)
                        .subaccount_index(0)
                        .build()?,
                )?
                .into(),
                capabilities_instruction(self, funder_trader),
            ];
            self.try_send_as(setup_ixs, "payer")?;
        }

        let global_key = parse_pubkey(&self.fixture.addresses.global_config)?;
        let global_data = self
            .svm
            .get_account(&global_key)
            .ok_or(LocalnetConfigError::MissingAccount(global_key))?
            .data;
        let global = GlobalConfig::try_from_account_bytes(&global_data)?;
        let old_cooldown = global.deposit_cooldown_period_in_slots();
        let withdraw_queue = Pubkey::new_from_array(global.withdraw_queue_key());
        let risk_admin = ExchangeAdminBuilder::with_addresses(
            Pubkey::new_from_array(global.risk_authority()),
            phoenix_rise_ix::constants::PhoenixInstructionAddresses {
                program_id,
                log_authority: parse_pubkey(&self.fixture.addresses.log_authority)?,
                global_configuration: global_key,
            },
        );

        let gti = parse_pubkeys(&self.fixture.addresses.global_trader_index);
        let atb = parse_pubkeys(&self.fixture.addresses.active_trader_buffer);
        let mut mint_to = vec![7]; // SPL MintTo
        mint_to.extend_from_slice(&amount.to_le_bytes());

        let mut ixs = vec![
            Instruction {
                program_id: SPL_TOKEN_PROGRAM_ID,
                accounts: vec![
                    AccountMeta::new(fake_usdc, false),
                    AccountMeta::new(funder_usdc, false),
                    AccountMeta::new_readonly(payer, true),
                ],
                data: mint_to,
            },
            create_ember_deposit_ix(
                EmberDepositParams::builder()
                    .trader(funder)
                    .usdc_mint(fake_usdc)
                    .canonical_mint(collateral)
                    .trader_usdc_account(funder_usdc)
                    .trader_phoenix_account(funder_collateral)
                    .amount(amount)
                    .build()?,
            )?
            .into(),
            create_deposit_funds_ix(
                DepositFundsParams::builder()
                    .trader(funder)
                    .trader_account(funder_trader)
                    .canonical_mint(collateral)
                    .global_vault(parse_pubkey(&self.fixture.addresses.global_vault)?)
                    .trader_token_account(funder_collateral)
                    .global_trader_index(gti.clone())
                    .active_trader_buffer(atb.clone())
                    .amount(amount)
                    .build()?,
            )?
            .into(),
        ];
        if old_cooldown > 0 {
            ixs.push(
                risk_admin
                    .update_withdrawal_parameters(
                        withdraw_queue,
                        WithdrawalConfig {
                            deposit_cooldown_period_in_slots: Some(0),
                            ..WithdrawalConfig::default()
                        },
                    )?
                    .into(),
            );
        }
        ixs.push(
            create_transfer_collateral_ix(
                TransferCollateralParams::builder()
                    .trader(funder)
                    .src_trader_account(funder_trader)
                    .dst_trader_account(destination_trader)
                    .perp_asset_map(parse_pubkey(&self.fixture.addresses.perp_asset_map)?)
                    .global_trader_index(gti)
                    .active_trader_buffer(atb)
                    .amount(amount)
                    .build()?,
            )?
            .into(),
        );
        if old_cooldown > 0 {
            ixs.push(
                risk_admin
                    .update_withdrawal_parameters(
                        withdraw_queue,
                        WithdrawalConfig {
                            deposit_cooldown_period_in_slots: Some(old_cooldown),
                            ..WithdrawalConfig::default()
                        },
                    )?
                    .into(),
            );
        }
        self.try_send_as(ixs, "payer")?;
        Ok(())
    }
}

fn all_capabilities() -> Vec<String> {
    vec![
        "deposit".to_string(),
        "withdraw".to_string(),
        "limit".to_string(),
        "market".to_string(),
        "riskIncrease".to_string(),
        "riskReduce".to_string(),
    ]
}

fn initial_price(
    config: &MarketConfig,
    price: FixturePrice,
) -> Result<(u64, u64), SdkLocalnetBuildError> {
    let invalid = |reason| SdkLocalnetBuildError::InvalidPrice {
        symbol: config.symbol().to_owned(),
        reason,
    };
    let price = Price {
        value: price.value,
        expo: price.expo,
    };
    let atoms = price
        .to_scaled_value(3)
        .map_err(|_| invalid("cannot represent price in thousandths of a USD"))?;
    if atoms == 0
        || (Price {
            value: atoms,
            expo: 3,
        })
        .to_scaled_value(price.expo)
        .ok()
            != Some(price.value)
    {
        return Err(invalid(
            "price must be positive and exactly representable in thousandths of a USD",
        ));
    }
    let ticks = price
        .to_ticks(
            config.tick_size_in_quote_lots_per_base_lot(),
            config.base_lot_decimals(),
            QUOTE_DECIMALS,
        )
        .map_err(|_| invalid("price does not fit this market's tick and lot sizes"))?;
    if ticks == 0 {
        return Err(invalid("price is below one market tick"));
    }
    Ok((atoms, ticks))
}

fn signer_pubkey(seed: &str) -> Pubkey {
    Keypair::new_from_array(sdk_localnet_seed_bytes(KEYPAIR_BASE_SEED, seed)).pubkey()
}

fn signer(seed: &str, role: &str, initial_lamports: u64) -> FixtureSigner {
    FixtureSigner {
        name: seed.to_owned(),
        role: role.to_owned(),
        seed: seed.to_owned(),
        pubkey: signer_pubkey(seed).to_string(),
        initial_lamports,
    }
}

fn actor(
    name: &str,
    seed: &str,
    subaccount_index: u8,
    fake_usdc: Pubkey,
    collateral: Pubkey,
) -> Result<FixtureActor, PhoenixIxError> {
    let authority = signer_pubkey(seed);
    let trader = Pubkey::find_program_address(
        &[b"trader", authority.as_ref(), &[0, subaccount_index]],
        &phoenix_instruction_addresses().program_id,
    )
    .0;
    Ok(FixtureActor {
        name: name.to_owned(),
        signer: seed.to_owned(),
        seed: seed.to_owned(),
        pubkey: authority.to_string(),
        trader_account: trader.to_string(),
        fake_usdc_token_account: get_associated_token_address(&authority, &fake_usdc)?.to_string(),
        phoenix_token_account: get_associated_token_address(&authority, &collateral)?.to_string(),
        subaccount_index,
        initial_usdc_atoms: ACTOR_USDC_ATOMS,
        phoenix_deposit_atoms: ACTOR_DEPOSIT_ATOMS,
        capabilities: vec![
            "deposit".to_string(),
            "withdraw".to_string(),
            "limit".to_string(),
            "market".to_string(),
            "riskIncrease".to_string(),
            "riskReduce".to_string(),
        ],
    })
}

fn initialize_exchange(
    context: &mut SdkLocalnetContext,
    config: ExchangeConfig,
) -> Result<(), SdkLocalnetBuildError> {
    let payer = context.signer_pubkey("payer");
    let fake_usdc = context.fake_usdc_mint();
    let collateral = context.phoenix_collateral_mint();
    let builder = ExchangeAdminBuilder::new(payer);
    let accounts = ExchangeAccounts {
        canonical_token_mint: collateral,
        perp_asset_map: parse_pubkey(&context.fixture.addresses.perp_asset_map)?,
        withdraw_queue: parse_pubkey(&context.fixture.addresses.withdraw_queue)?,
    };
    let mut initialize_mint = vec![20, QUOTE_DECIMALS]; // SPL InitializeMint2
    initialize_mint.extend_from_slice(payer.as_ref());
    initialize_mint.push(0); // No freeze authority.
    let instructions = vec![
        (
            "createFakeUsdcMint",
            create_account(
                context,
                payer,
                fake_usdc,
                SPL_TOKEN_PROGRAM_ID,
                SPL_MINT_LEN,
            ),
        ),
        (
            "initializeFakeUsdcMint",
            Instruction {
                program_id: SPL_TOKEN_PROGRAM_ID,
                accounts: vec![AccountMeta::new(fake_usdc, false)],
                data: initialize_mint,
            },
        ),
        (
            "initializeEmber",
            Instruction {
                program_id: EMBER_PROGRAM_ID,
                accounts: vec![
                    AccountMeta::new(payer, true),
                    AccountMeta::new_readonly(payer, false),
                    AccountMeta::new(get_ember_state_address()?, false),
                    AccountMeta::new_readonly(fake_usdc, false),
                    AccountMeta::new(collateral, true),
                    AccountMeta::new(get_ember_vault_address()?, false),
                    AccountMeta::new_readonly(builder.addresses().program_id, false),
                    AccountMeta::new_readonly(SPL_TOKEN_PROGRAM_ID, false),
                    AccountMeta::new_readonly(SYSTEM_PROGRAM_ID, false),
                ],
                data: compute_discriminant("global:init").to_vec(),
            },
        ),
        (
            "createPerpAssetMap",
            create_account(
                context,
                payer,
                accounts.perp_asset_map,
                builder.addresses().program_id,
                PERP_ASSET_MAP_ACCOUNT_LEN,
            ),
        ),
        (
            "createWithdrawQueue",
            create_account(
                context,
                payer,
                accounts.withdraw_queue,
                builder.addresses().program_id,
                WITHDRAW_QUEUE_ACCOUNT_LEN,
            ),
        ),
        (
            "initializeExchange",
            builder.initialize_exchange(accounts, config)?.into(),
        ),
        (
            "fundTraderIndex",
            transfer(
                payer,
                parse_pubkey(&context.fixture.addresses.global_trader_index[0])?,
                100_000_000_000,
            ),
        ),
        (
            "fundActiveBuffer",
            transfer(
                payer,
                parse_pubkey(&context.fixture.addresses.active_trader_buffer[0])?,
                100_000_000_000,
            ),
        ),
    ];
    run_setup(context, "initializeExchange", instructions)
}

fn initialize_actor(
    context: &mut SdkLocalnetContext,
    actor: &FixtureActor,
) -> Result<(), SdkLocalnetBuildError> {
    let payer = context.signer_pubkey("payer");
    let authority = parse_pubkey(&actor.pubkey)?;
    let fake_usdc = context.fake_usdc_mint();
    let collateral = context.phoenix_collateral_mint();
    let usdc_account = parse_pubkey(&actor.fake_usdc_token_account)?;
    let collateral_account = parse_pubkey(&actor.phoenix_token_account)?;
    let mut mint_to = vec![7]; // SPL MintTo
    mint_to.extend_from_slice(&actor.initial_usdc_atoms.to_le_bytes());
    let instructions = vec![
        (
            "createUsdcAccount",
            create_associated_token_account_idempotent_ix(payer, authority, fake_usdc)?.into(),
        ),
        (
            "createCollateralAccount",
            create_associated_token_account_idempotent_ix(payer, authority, collateral)?.into(),
        ),
        (
            "mintUsdc",
            Instruction {
                program_id: SPL_TOKEN_PROGRAM_ID,
                accounts: vec![
                    AccountMeta::new(fake_usdc, false),
                    AccountMeta::new(usdc_account, false),
                    AccountMeta::new_readonly(payer, true),
                ],
                data: mint_to,
            },
        ),
        (
            "depositEmber",
            create_ember_deposit_ix(
                EmberDepositParams::builder()
                    .trader(authority)
                    .usdc_mint(fake_usdc)
                    .canonical_mint(collateral)
                    .trader_usdc_account(usdc_account)
                    .trader_phoenix_account(collateral_account)
                    .amount(actor.initial_usdc_atoms)
                    .build()?,
            )?
            .into(),
        ),
        (
            "registerTrader",
            create_register_trader_ix(
                RegisterTraderParams::builder()
                    .payer(payer)
                    .trader(authority)
                    .trader_account(parse_pubkey(&actor.trader_account)?)
                    .max_positions(if actor.subaccount_index == 0 { 128 } else { 1 })
                    .trader_pda_index(0)
                    .subaccount_index(actor.subaccount_index)
                    .build()?,
            )?
            .into(),
        ),
        (
            "enableTraderCapabilities",
            capabilities_instruction(context, parse_pubkey(&actor.trader_account)?),
        ),
        (
            "depositPhoenix",
            create_deposit_funds_ix(
                DepositFundsParams::builder()
                    .trader(authority)
                    .trader_account(parse_pubkey(&actor.trader_account)?)
                    .canonical_mint(collateral)
                    .global_vault(parse_pubkey(&context.fixture.addresses.global_vault)?)
                    .trader_token_account(collateral_account)
                    .global_trader_index(parse_pubkeys(
                        &context.fixture.addresses.global_trader_index,
                    ))
                    .active_trader_buffer(parse_pubkeys(
                        &context.fixture.addresses.active_trader_buffer,
                    ))
                    .amount(actor.phoenix_deposit_atoms)
                    .build()?,
            )?
            .into(),
        ),
    ];
    run_setup(context, &format!("initialize{}", actor.name), instructions)
}

pub(crate) fn create_account(
    context: &SdkLocalnetContext,
    payer: Pubkey,
    account: Pubkey,
    owner: Pubkey,
    space: usize,
) -> Instruction {
    let mut data = 0_u32.to_le_bytes().to_vec(); // System CreateAccount
    data.extend_from_slice(
        &context
            .svm
            .minimum_balance_for_rent_exemption(space)
            .to_le_bytes(),
    );
    data.extend_from_slice(&(space as u64).to_le_bytes());
    data.extend_from_slice(owner.as_ref());
    Instruction {
        program_id: SYSTEM_PROGRAM_ID,
        accounts: vec![
            AccountMeta::new(payer, true),
            AccountMeta::new(account, true),
        ],
        data,
    }
}

pub(crate) fn transfer(payer: Pubkey, recipient: Pubkey, lamports: u64) -> Instruction {
    let mut data = 2_u32.to_le_bytes().to_vec(); // System Transfer
    data.extend_from_slice(&lamports.to_le_bytes());
    Instruction {
        program_id: SYSTEM_PROGRAM_ID,
        accounts: vec![
            AccountMeta::new(payer, true),
            AccountMeta::new(recipient, false),
        ],
        data,
    }
}

fn initialize_permissions(context: &mut SdkLocalnetContext) -> Result<(), SdkLocalnetBuildError> {
    let payer = context.signer_pubkey("payer");
    let admin = ExchangeAdminBuilder::new(payer);
    for (seed, flags) in [("price-oracle", 1_u64), ("stop-loss-executor", 1_u64 << 2)] {
        let user = context.signer_pubkey(seed);
        run_setup(
            context,
            &format!("{seed}Permission"),
            vec![
                (
                    "createPermission",
                    admin.create_permission(payer, user)?.into(),
                ),
                (
                    "setPermission",
                    admin
                        .set_permission(
                            user,
                            PermissionConfig {
                                permission: flags,
                                expires_at_timestamp: None,
                                allowed_signer_actions: None,
                            },
                        )?
                        .into(),
                ),
            ],
        )?;
    }
    let flight_authority =
        phoenix_rise_ix::flight::get_flight_collateral_transfer_authority_address()?;
    run_setup(
        context,
        "flightCollateralPermission",
        vec![
            (
                "createPermission",
                admin.create_permission(payer, flight_authority)?.into(),
            ),
            (
                "setPermission",
                admin
                    .set_permission(
                        flight_authority,
                        PermissionConfig {
                            permission: 1_u64 << 15,
                            expires_at_timestamp: None,
                            allowed_signer_actions: None,
                        },
                    )?
                    .into(),
            ),
        ],
    )?;
    Ok(())
}

fn capabilities_instruction(context: &SdkLocalnetContext, trader: Pubkey) -> Instruction {
    let addresses = phoenix_instruction_addresses();
    let payer = context.signer_pubkey("payer");
    let mut accounts = vec![
        AccountMeta::new_readonly(addresses.program_id, false),
        AccountMeta::new_readonly(addresses.log_authority, false),
        AccountMeta::new_readonly(addresses.global_configuration, false),
        AccountMeta::new_readonly(payer, true),
        AccountMeta::new(payer, false),
        AccountMeta::new(trader, false),
    ];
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
    let mut data = compute_discriminant("global:set_trader_capabilities_delegated").to_vec();
    data.extend_from_slice(&6_u32.to_le_bytes());
    for target in 0_u8..6 {
        data.extend_from_slice(&[target, 1]);
    }
    Instruction {
        program_id: addresses.program_id,
        accounts,
        data,
    }
}

fn oracle_instruction(
    authority: Pubkey,
    parent_authority: Pubkey,
    perp_asset_map: Pubkey,
    updates: &[FixtureOraclePriceUpdate],
) -> Instruction {
    let addresses = phoenix_instruction_addresses();
    Instruction {
        program_id: addresses.program_id,
        accounts: vec![
            AccountMeta::new_readonly(addresses.program_id, false),
            AccountMeta::new_readonly(addresses.log_authority, false),
            AccountMeta::new_readonly(addresses.global_configuration, false),
            AccountMeta::new_readonly(authority, true),
            AccountMeta::new(
                Pubkey::find_program_address(
                    &[b"permission", parent_authority.as_ref(), authority.as_ref()],
                    &addresses.program_id,
                )
                .0,
                false,
            ),
            AccountMeta::new(perp_asset_map, false),
        ],
        data: oracle_price_update_data(INITIAL_ORACLE_TIMESTAMP, updates),
    }
}

pub(crate) fn run_setup(
    context: &mut SdkLocalnetContext,
    name: &str,
    instructions: Vec<(&str, Instruction)>,
) -> Result<(), SdkLocalnetBuildError> {
    let mut serialized = Vec::new();
    for (instruction_name, instruction) in instructions {
        serialized.push(SerializedInstruction {
            name: instruction_name.to_owned(),
            program_id: instruction.program_id.to_string(),
            accounts: instruction
                .accounts
                .iter()
                .map(|meta| SerializedAccountMeta {
                    pubkey: meta.pubkey.to_string(),
                    is_signer: meta.is_signer,
                    is_writable: meta.is_writable,
                })
                .collect(),
            data_base64: base64::engine::general_purpose::STANDARD.encode(&instruction.data),
        });
        context
            .try_send_instructions_with_metadata(vec![instruction], "payer")
            .map_err(|metadata| SdkLocalnetBuildError::Transaction {
                stage: format!("{name}:{instruction_name}"),
                metadata: Box::new(metadata),
            })?;
    }
    context.fixture.setup_transactions.push(FixtureTransaction {
        name: name.to_owned(),
        description: name.to_owned(),
        signer_seeds: vec!["payer".to_string()],
        instructions: serialized,
    });
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn missing_programs() -> SdkLocalnetProgramPaths {
        SdkLocalnetProgramPaths {
            phoenix_eternal: "missing-phoenix.so".into(),
            ember: "missing-ember.so".into(),
            hawkeye: None,
            flight: None,
            flicker: None,
        }
    }

    #[test]
    fn duplicate_market_is_rejected_before_loading_programs() {
        let market = MarketConfig::builder().symbol("SOL").build().unwrap();
        let result = SdkLocalnetBuilder::new(missing_programs())
            .market(market.clone())
            .market(market)
            .build();
        assert!(
            matches!(result, Err(SdkLocalnetBuildError::DuplicateMarket(symbol)) if symbol == "SOL")
        );
    }

    #[test]
    fn invalid_prices_cannot_create_inconsistent_fixture_metadata() {
        let market = MarketConfig::builder().symbol("SOL").build().unwrap();
        for price in [
            FixturePrice { value: 0, expo: 3 },
            FixturePrice {
                value: 12345,
                expo: 4,
            },
            FixturePrice {
                value: 1,
                expo: 255,
            },
        ] {
            let result = SdkLocalnetBuilder::new(missing_programs())
                .market_with_price(market.clone(), price)
                .build();
            assert!(matches!(
                result,
                Err(SdkLocalnetBuildError::InvalidPrice { .. })
            ));
        }
        assert_eq!(
            initial_price(
                &market,
                FixturePrice {
                    value: 125,
                    expo: 0
                }
            )
            .unwrap(),
            (125_000, 125_000)
        );
    }
}
