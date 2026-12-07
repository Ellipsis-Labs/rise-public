import { readFileSync } from "node:fs";
import {
  FailedTransactionMetadata,
  LiteSVM,
  type TransactionMetadata,
} from "litesvm";
import {
  AccountRole,
  address,
  appendTransactionMessageInstructions,
  createKeyPairSignerFromPrivateKeyBytes,
  createTransactionMessage,
  getBase58Encoder,
  lamports,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  signTransactionMessageWithSigners,
  type AccountMeta,
  type AccountSignerMeta,
  type Address,
  type Instruction,
  type InstructionWithAccounts,
  type InstructionWithData,
  type InstructionWithSigners,
  type ReadonlyUint8Array,
  type Transaction,
  type TransactionSigner,
} from "@solana/kit";
import type { SpotCollateralAsset } from "@/accounts";
import { FLICKER_PROGRAM_ADDRESS } from "@/core/constants";
import {
  ConfigError,
  DEFAULT_EXCHANGE_CONFIG,
  type AdminExchangeConfig,
  type AdminLeverageTiers,
  type AdminMarketFees,
  type AdminMarketStatus,
  type AdminRiskFactors,
  type MarketConfig,
  type TraderFeeOverrides,
  type WithdrawalConfig,
  type WithdrawalRateLimits,
} from "@/core/ixBuilders/Admin";
import {
  buildRegisterBuilderIx,
  FLIGHT_ACCOUNT_DISCRIMINANTS,
  FLIGHT_PROGRAM_ADDRESS,
  getFlightGlobalStateAddress,
} from "@/flight";
import {
  HAWKEYE_PROGRAM_ADDRESS,
  type HawkeyeAssetReturn,
  type HawkeyeMarginReturn,
} from "@/hawkeye";
import type {
  Authority,
  Direction,
  PhoenixProgramAddress,
  Side,
} from "@/primitives";
import { addActorOp, addPdaTraderOp } from "./actorOps";
import {
  buildConfigurableFixture,
  initializeConfigurableExchange,
  resolveConfigurableMarkets,
  type ConfigurableMarketSpec,
} from "./builderOps";
import {
  addCollateralOp,
  depositCollateralOp,
  fundCollateralOp,
  getCollateralAssetOp,
  setCollateralPriceOp,
  transferSpotCollateralOp,
  withdrawCollateralOp,
} from "./collateralOps";
import {
  buildLocalnetPortfolio,
  readLocalnetMetadata,
  refreshAllLocalnetPrices,
  setIsolatedOnlyOp,
  setLeverageTiersOp,
  setMarketFeesOp,
  setMarketStatusOp,
  setOpenInterestCapOp,
  setRiskFactorsOp,
  setWithdrawalParametersOp,
  setWithdrawalRateLimitsOp,
} from "./configurationOps";
import {
  FlightSetupError,
  LocalnetTransactionError,
  SdkLocalnetBuildError,
} from "./errors";
import {
  cloneFixture,
  decodeFixtureInstruction,
  fixturePriceFromUsd,
  fixturePriceToTicks,
  getSdkLocalnetTransaction,
  loadDefaultSdkLocalnetFixture,
  markAndSpotOracleUpdate,
  sdkLocalnetSeedBytes,
  type DecodedFixtureInstruction,
  type FixtureActor,
  type FixtureMarket,
  type FixtureMint,
  type FixtureOraclePriceUpdate,
  type FixturePrice,
  type SdkLocalnetFixture,
} from "./fixture";
import {
  buildFlightInitIx,
  buildSplMintToIx,
  encodeOraclePriceUpdateData,
  encodeSplinePriceUpdateData,
} from "./instructions";
import {
  cancelMakerLevelsOp,
  placeMakerLevelsOp,
  removeSplineLiquidityOp,
  setMarkPriceOp,
  setSplineLiquidityOp,
  trackFixtureMakerLevelsOp,
} from "./liquidityOps";
import {
  resolveSdkLocalnetProgramPaths,
  type FindSdkLocalnetProgramPathsOptions,
  type SdkLocalnetProgram,
  type SdkLocalnetProgramPaths,
} from "./programs";
import {
  advanceTimeOp,
  createConditionalOrdersAccountOp,
  executeConditionalOrderOp,
  executeConditionalOrdersOp,
  executeConditionalOrderUncheckedOp,
  forceCancelAfterHoursOp,
  pingConditionalOrdersOp,
  placePositionTriggerOp,
  setAfterHoursOp,
  setAfterHoursRadiusBpsOp,
  setOpenOp,
  setReopenOp,
  setTraderFeesOp,
} from "./scenariosOps";
import {
  cancelAllAsOp,
  delegatePositionAuthorityOp,
  limitOrderWithOp,
  marginOp,
  marketOrderWithOp,
  openFundedChildOp,
  positionOp,
  withBuilderFeeOverrideOp,
} from "./tradingOps";
import {
  buildExecutionTrace,
  decodeCompiledMessageAccountKeys,
  decodeFailedTransaction,
  SentTransaction,
  type SdkLocalnetInstruction,
} from "./transactions";
import {
  orderSizeBaseUnits,
  type CollateralConfig,
  type LocalnetContextInternals,
  type LocalnetMetadata,
  type LocalnetPortfolio,
  type MakerLiquidity,
  type OrderOptions,
  type OrderSize,
  type SdkLocalnetSigners,
  type SplineLiquidity,
} from "./types";

const DEFAULT_LAST_VALID_BLOCK_HEIGHT = 1_000_000n;
const FIXTURE_ORACLE_UPDATE_TIMESTAMP_BASE = 1_900_000_000n;

type SignableAccountMeta = AccountMeta | AccountSignerMeta;

type SdkLocalnetInstructionWithSigners = Instruction &
  InstructionWithData<ReadonlyUint8Array> &
  InstructionWithAccounts<readonly SignableAccountMeta[]> &
  InstructionWithSigners;

const isSignerRole = (
  role: AccountRole
): role is AccountRole.READONLY_SIGNER | AccountRole.WRITABLE_SIGNER =>
  role === AccountRole.READONLY_SIGNER || role === AccountRole.WRITABLE_SIGNER;

const bytesEqual = (left: Uint8Array, right: Uint8Array): boolean => {
  if (left.length !== right.length) {
    return false;
  }
  for (let i = 0; i < left.length; i++) {
    if (left[i] !== right[i]) {
      return false;
    }
  }
  return true;
};

/**
 * Helper returned by `context.maker()` for placing and canceling resting
 * orderbook levels around the current mark.
 */
export class Maker {
  private readonly context: LocalnetContextInternals;

  public constructor(context: LocalnetContextInternals) {
    this.context = context;
  }

  public async placeLevels(symbol: string): Promise<SentTransaction> {
    return placeMakerLevelsOp(this.context, symbol);
  }

  /** Replace the maker's resting levels and remember the profile for `setMarkPrice`. */
  public async placeLevelsWith(
    symbol: string,
    profile: MakerLiquidity
  ): Promise<SentTransaction> {
    return placeMakerLevelsOp(this.context, symbol, profile);
  }

  public async cancelLevels(symbol: string): Promise<SentTransaction> {
    return cancelMakerLevelsOp(this.context, symbol);
  }
}

/**
 * Builds a tradeable SOL/BTC exchange in LiteSVM, with explicit markets
 * overriding defaults.
 *
 * Every actor starts with one million USDC deposited. Every market has spline
 * liquidity; use `context.maker()` to place additional resting orderbook levels.
 */
export class SdkLocalnetBuilder {
  private readonly programPaths: SdkLocalnetProgramPaths;
  private exchangeConfigValue: AdminExchangeConfig;
  private readonly marketSpecs: ConfigurableMarketSpec[];
  private readonly extraPrograms: SdkLocalnetProgram[];
  private readonly splineLiquidityMap: Map<string, SplineLiquidity>;
  private readonly makerProfileMap: Map<string, MakerLiquidity>;
  private flightMaxFeeCapBpsValue: bigint;
  private readonly collateralConfigs: CollateralConfig[];

  public constructor(programPaths: SdkLocalnetProgramPaths) {
    this.programPaths = programPaths;
    this.exchangeConfigValue = { ...DEFAULT_EXCHANGE_CONFIG };
    this.marketSpecs = [];
    this.extraPrograms = [];
    this.splineLiquidityMap = new Map();
    this.makerProfileMap = new Map();
    this.flightMaxFeeCapBpsValue = 100n;
    this.collateralConfigs = [];
  }

  public exchangeConfig(config: AdminExchangeConfig): this {
    this.exchangeConfigValue = config;
    return this;
  }

  /** Add a market with an initial price of 100 USD. */
  public market(config: MarketConfig): this {
    return this.marketWithPrice(config, { value: 100_000n, expo: 3 });
  }

  /** Add a market with an exact price representable in thousandths of a USD. */
  public marketWithPrice(config: MarketConfig, price: FixturePrice): this {
    this.marketSpecs.push({ config, price });
    return this;
  }

  /** Override the default spline spread, depth, region count, or density for a market. */
  public splineLiquidity(symbol: string, liquidity: SplineLiquidity): this {
    this.splineLiquidityMap.set(symbol, liquidity);
    return this;
  }

  public makerLiquidity(symbol: string, liquidity: MakerLiquidity): this {
    this.makerProfileMap.set(symbol, liquidity);
    return this;
  }

  /** Set Flight's maximum builder fee in basis points. Defaults to 100 bps. */
  public flightMaxFeeCapBps(cap: bigint): this {
    this.flightMaxFeeCapBpsValue = cap;
    return this;
  }

  /**
   * Register an SPL spot collateral asset with a fresh local mint. A `cbBTC`
   * entry replaces the default cbBTC asset.
   */
  public collateral(config: CollateralConfig): this {
    this.collateralConfigs.push(config);
    return this;
  }

  /** Register several SPL spot collateral assets, in order. */
  public collaterals(configs: readonly CollateralConfig[]): this {
    this.collateralConfigs.push(...configs);
    return this;
  }

  /** Load a consumer program into the same VM before initialization. */
  public extraProgram(program: SdkLocalnetProgram): this {
    this.extraPrograms.push(program);
    return this;
  }

  /**
   * Initialize the selected exchange, actors, collateral, Flight, and markets.
   * Do not call `executeSetup()` after this method: the returned context is
   * already initialized.
   */
  public async build(): Promise<SdkLocalnetContext> {
    try {
      const resolvedMarkets = await resolveConfigurableMarkets(
        this.marketSpecs
      );
      const fixture = await buildConfigurableFixture(resolvedMarkets);
      const context = await SdkLocalnetContext.create(
        fixture,
        this.programPaths,
        this.extraPrograms
      );
      await initializeConfigurableExchange(context, resolvedMarkets, {
        exchangeConfig: this.exchangeConfigValue,
        markets: resolvedMarkets,
        splineLiquidity: this.splineLiquidityMap,
        makerProfiles: this.makerProfileMap,
        flightMaxFeeCapBps: this.flightMaxFeeCapBpsValue,
        collaterals: this.collateralConfigs,
      });
      return context;
    } catch (error) {
      if (error instanceof ConfigError) {
        throw new SdkLocalnetBuildError("config", error.message, {
          cause: error,
        });
      }
      throw error;
    }
  }
}

/**
 * Executable LiteSVM localnet context for Phoenix, Ember, Hawkeye, Flight,
 * and optional consumer SBF programs.
 */
export class SdkLocalnetContext implements LocalnetContextInternals {
  public readonly fixture: SdkLocalnetFixture;
  public readonly vm: LiteSVM;
  public readonly programPaths: SdkLocalnetProgramPaths;
  public readonly signers: SdkLocalnetSigners;
  public readonly makerLiquidity: Map<string, MakerLiquidity>;
  public readonly makerProfiles: Map<string, MakerLiquidity>;
  public readonly removedSplines: Set<string>;
  private oracleUpdateSequence: bigint;

  private constructor(params: {
    fixture: SdkLocalnetFixture;
    vm: LiteSVM;
    programPaths: SdkLocalnetProgramPaths;
    signers: SdkLocalnetSigners;
  }) {
    this.fixture = params.fixture;
    this.vm = params.vm;
    this.programPaths = params.programPaths;
    this.signers = params.signers;
    this.makerLiquidity = new Map();
    this.makerProfiles = new Map();
    this.removedSplines = new Set();
    this.oracleUpdateSequence = 1n;
  }

  /** Configure a fresh exchange independently of the canonical fixture. */
  public static builder(
    programPaths: SdkLocalnetProgramPaths
  ): SdkLocalnetBuilder {
    return new SdkLocalnetBuilder(programPaths);
  }

  /**
   * Create a context with protocol programs and optional extra programs under test.
   * Mirrors Rust `SdkLocalnetContext::new` / `new_with_programs`; call
   * `executeSetup()` to replay a fixture's setup transactions.
   */
  public static async create(
    fixture: SdkLocalnetFixture,
    programPaths: SdkLocalnetProgramPaths,
    extraPrograms: readonly SdkLocalnetProgram[] = []
  ): Promise<SdkLocalnetContext> {
    const clonedFixture = cloneFixture(fixture);
    const vm = new LiteSVM();
    // Match Rust LiteSVM baseline: fixtures assume slot 0.
    vm.warpToSlot(0n);

    vm.addProgramFromFile(
      address(clonedFixture.programs.phoenixEternal),
      programPaths.phoenixEternal
    );
    vm.addProgramFromFile(
      address(clonedFixture.programs.ember),
      programPaths.ember
    );
    if (programPaths.hawkeye) {
      vm.addProgramFromFile(HAWKEYE_PROGRAM_ADDRESS, programPaths.hawkeye);
    }
    if (programPaths.flight) {
      vm.addProgramFromFile(FLIGHT_PROGRAM_ADDRESS, programPaths.flight);
    }
    if (programPaths.flicker) {
      vm.addProgramFromFile(FLICKER_PROGRAM_ADDRESS, programPaths.flicker);
    }
    for (const program of extraPrograms) {
      vm.addProgramFromFile(program.programId, program.path);
    }

    const bySeed = new Map<string, TransactionSigner>();
    const byName = new Map<string, TransactionSigner>();
    const byAddress = new Map<string, TransactionSigner>();
    const all: TransactionSigner[] = [];

    for (const signerConfig of clonedFixture.signers) {
      const signer = await createKeyPairSignerFromPrivateKeyBytes(
        sdkLocalnetSeedBytes(signerConfig.seed, clonedFixture)
      );
      if (signer.address !== signerConfig.pubkey) {
        throw new Error(
          `Derived signer ${signerConfig.name} did not match fixture pubkey ` +
            `${signerConfig.pubkey}; got ${signer.address}`
        );
      }
      bySeed.set(signerConfig.seed, signer);
      byName.set(signerConfig.name, signer);
      byAddress.set(signer.address, signer);
      all.push(signer);
    }

    for (const signerConfig of clonedFixture.signers) {
      if (signerConfig.initialLamports === 0) {
        continue;
      }
      const signer = bySeed.get(signerConfig.seed)!;
      const airdropRes = vm.airdrop(
        signer.address,
        lamports(BigInt(signerConfig.initialLamports))
      );
      if (airdropRes instanceof FailedTransactionMetadata) {
        throw new Error(
          `airdrop:${signerConfig.name} failed: ${airdropRes.err().toString()}`
        );
      }
    }

    return new SdkLocalnetContext({
      fixture: clonedFixture,
      vm,
      programPaths,
      signers: { all, bySeed, byName, byAddress },
    });
  }

  /**
   * Load the canonical default fixture and optionally execute all embedded
   * setup transactions.
   */
  public static async fromDefaultFixture(
    options: FindSdkLocalnetProgramPathsOptions & {
      executeSetup?: boolean;
      extraPrograms?: readonly SdkLocalnetProgram[];
    } = {}
  ): Promise<SdkLocalnetContext> {
    const fixture = loadDefaultSdkLocalnetFixture();
    const programPaths = resolveSdkLocalnetProgramPaths(options);
    const context = await SdkLocalnetContext.create(
      fixture,
      programPaths,
      options.extraPrograms
    );
    if (options.executeSetup !== false) {
      await context.executeSetup();
    }
    return context;
  }

  // ---- Program loading & setup ----

  public loadProgramFromPath(programId: Address, path: string): void {
    const bytes = readFileSync(path);
    this.vm.addProgram(programId, new Uint8Array(bytes));
  }

  public loadProgram(program: SdkLocalnetProgram): void {
    this.loadProgramFromPath(program.programId, program.path);
  }

  public async executeSetup(): Promise<void> {
    for (const transaction of [...this.fixture.setupTransactions]) {
      await this.sendFixtureTransaction(transaction.name);
    }
    trackFixtureMakerLevelsOp(this);
  }

  // ---- Signers, actors, and state accessors ----

  public getSigner(identifier: string): TransactionSigner {
    const signer =
      this.signers.bySeed.get(identifier) ??
      this.signers.byName.get(identifier) ??
      this.signers.byAddress.get(identifier);
    if (!signer) {
      throw new Error(`Unknown SDK localnet signer: ${identifier}`);
    }
    return signer;
  }

  public hasSigner(addressOrSeed: string): boolean {
    return (
      this.signers.byAddress.has(addressOrSeed) ||
      this.signers.bySeed.has(addressOrSeed) ||
      this.signers.byName.has(addressOrSeed)
    );
  }

  public registeredSignerAddress(seed: string): Address | undefined {
    return this.signers.bySeed.get(seed)?.address;
  }

  public signerPubkey(seed: string): Address {
    return this.getSigner(seed).address;
  }

  public async addSigner(
    seed: string,
    initialLamports: bigint
  ): Promise<Address> {
    const signer = await createKeyPairSignerFromPrivateKeyBytes(
      sdkLocalnetSeedBytes(seed, this.fixture)
    );
    this.signers.bySeed.set(seed, signer);
    this.signers.byName.set(seed, signer);
    this.signers.byAddress.set(signer.address, signer);
    this.signers.all.push(signer);
    if (initialLamports > 0n) {
      const res = this.vm.airdrop(signer.address, lamports(initialLamports));
      if (res instanceof FailedTransactionMetadata) {
        throw new Error(`airdrop:${seed} failed: ${res.err().toString()}`);
      }
    }
    return signer.address;
  }

  public getActor(name: string): FixtureActor {
    const actor = this.fixture.actors.find((a) => a.name === name);
    if (!actor) {
      throw new Error(`Missing actor ${name}`);
    }
    return { ...actor };
  }

  public actorPubkey(name: string): Address {
    return address(this.getActor(name).pubkey);
  }

  public actorTrader(name: string): Address {
    return address(this.getActor(name).traderAccount);
  }

  public fixtureMint(name: string): FixtureMint {
    const mint = this.fixture.mints.find((m) => m.name === name);
    if (!mint) {
      throw new Error(`Missing fixture mint ${name}`);
    }
    return { ...mint };
  }

  public fakeUsdcMint(): Address {
    return address(this.fixtureMint("fakeUsdc").pubkey);
  }

  public phoenixCollateralMint(): Address {
    return address(this.fixtureMint("phoenixCollateral").pubkey);
  }

  public getMarket(symbol: string): FixtureMarket {
    const market = this.fixture.markets.find((m) => m.symbol === symbol);
    if (!market) {
      throw new Error(`Missing market ${symbol}`);
    }
    return { ...market };
  }

  public accountData(accountAddress: Address): Uint8Array {
    const account = this.vm.getAccount(accountAddress);
    if (!account.exists) {
      throw new Error(`Missing account ${accountAddress}`);
    }
    return Uint8Array.from(account.data);
  }

  public tokenAmount(tokenAccount: Address): bigint {
    const data = this.accountData(tokenAccount);
    return new DataView(data.buffer, data.byteOffset + 64, 8).getBigUint64(
      0,
      true
    );
  }

  public nextFixtureOracleUpdateTimestamp(): bigint {
    const ts = FIXTURE_ORACLE_UPDATE_TIMESTAMP_BASE + this.oracleUpdateSequence;
    this.oracleUpdateSequence += 1n;
    return ts;
  }

  // ---- Transaction building & sending ----

  public async buildTransaction(
    instructions: readonly SdkLocalnetInstruction[],
    feePayerSeed: string = "payer"
  ): Promise<Transaction> {
    const feePayer = this.getSigner(feePayerSeed);
    const signable = instructions.map((ix) =>
      this.attachSigners(this.normalizeInstruction(ix))
    );
    const message = appendTransactionMessageInstructions(
      signable,
      setTransactionMessageLifetimeUsingBlockhash(
        {
          blockhash: this.vm.latestBlockhash(),
          lastValidBlockHeight: DEFAULT_LAST_VALID_BLOCK_HEIGHT,
        },
        setTransactionMessageFeePayerSigner(
          feePayer,
          createTransactionMessage({ version: 0 })
        )
      )
    );
    return signTransactionMessageWithSigners(message);
  }

  /** Send signed instructions paid by `actor`. Fails for non-signer actors such as PDA traders. */
  public async trySend(
    instructions: readonly SdkLocalnetInstruction[],
    actor: FixtureActor
  ): Promise<SentTransaction> {
    return this.trySendAs(instructions, actor.seed);
  }

  /** Send signed instructions paid by `feePayerSeed`, throwing a decoded `LocalnetTransactionError` on failure. */
  public async trySendAs(
    instructions: readonly SdkLocalnetInstruction[],
    feePayerSeed: string
  ): Promise<SentTransaction> {
    const feePayer =
      this.signers.bySeed.get(feePayerSeed) ??
      this.signers.byName.get(feePayerSeed) ??
      this.signers.byAddress.get(feePayerSeed);
    if (!feePayer) {
      throw LocalnetTransactionError.setup(
        `missing fee payer signer ${feePayerSeed}`
      );
    }

    const normalized = instructions.map((ix) => this.normalizeInstruction(ix));
    const signable: SdkLocalnetInstructionWithSigners[] = [];
    for (const ix of normalized) {
      const accounts: SignableAccountMeta[] = [];
      for (const account of ix.accounts) {
        if (!isSignerRole(account.role)) {
          accounts.push(account);
          continue;
        }
        const signer = this.signers.byAddress.get(account.address);
        if (!signer) {
          throw LocalnetTransactionError.setup(
            `missing signer for ${account.address}`
          );
        }
        accounts.push({
          address: account.address,
          role: account.role,
          signer,
        });
      }
      signable.push({ ...ix, accounts });
    }

    this.vm.expireBlockhash();
    const message = appendTransactionMessageInstructions(
      signable,
      setTransactionMessageLifetimeUsingBlockhash(
        {
          blockhash: this.vm.latestBlockhash(),
          lastValidBlockHeight: DEFAULT_LAST_VALID_BLOCK_HEIGHT,
        },
        setTransactionMessageFeePayerSigner(
          feePayer,
          createTransactionMessage({ version: 0 })
        )
      )
    );
    const tx = await signTransactionMessageWithSigners(message);
    const result = this.vm.sendTransaction(tx);
    if (result instanceof FailedTransactionMetadata) {
      throw decodeFailedTransaction(normalized, result);
    }
    const accountKeys = decodeCompiledMessageAccountKeys(
      new Uint8Array(tx.messageBytes)
    );
    const executed = buildExecutionTrace(normalized, result, accountKeys);
    return new SentTransaction({
      metadata: result,
      instructions: normalized,
      executed,
      phoenixProgramAddress: address(this.fixture.programs.phoenixEternal),
    });
  }

  public async sendInstructions(
    instructions: readonly SdkLocalnetInstruction[],
    feePayerSeed: string = "payer",
    label: string = "sdk-localnet-transaction"
  ): Promise<TransactionMetadata> {
    try {
      const sent = await this.trySendAs(instructions, feePayerSeed);
      return sent.metadata;
    } catch (error) {
      if (error instanceof LocalnetTransactionError && error.metadata) {
        const logs = error.metadata.meta().logs().join("\n");
        throw new Error(
          `LiteSVM transaction failed for ${label}: ${error.message}\n${logs}`,
          { cause: error }
        );
      }
      throw error;
    }
  }

  public async sendFixtureTransaction(name: string): Promise<void> {
    const transaction = getSdkLocalnetTransaction(this.fixture, name);
    const feePayerSeed = transaction.signerSeeds.includes("payer")
      ? "payer"
      : transaction.signerSeeds[0];
    if (!feePayerSeed) {
      throw new Error(`fixture transaction ${name} lists no signer seeds`);
    }
    for (const instruction of transaction.instructions) {
      await this.sendInstructions(
        [decodeFixtureInstruction(instruction)],
        feePayerSeed,
        `${transaction.name}:${instruction.name}`
      );
    }
  }

  // ---- Dynamic actor registration ----

  /** Create a funded, capability-enabled test actor with `depositUsdcAtoms` deposited into Phoenix. */
  public async addActor(
    name: string,
    depositUsdcAtoms: bigint
  ): Promise<FixtureActor> {
    return addActorOp(this, name, depositUsdcAtoms);
  }

  /**
   * Register a trader account owned by `authority` (typically a consumer program
   * PDA) without requiring `authority` to sign. If `depositUsdcAtoms > 0n`,
   * funds it from an internal test funder.
   */
  public async addPdaTrader(
    authority: Address,
    depositUsdcAtoms: bigint
  ): Promise<FixtureActor> {
    return addPdaTraderOp(this, authority, depositUsdcAtoms);
  }

  // ---- Flight setup helpers ----

  public async initFlight(maxFeeCapBps: bigint): Promise<void> {
    await this.tryInitFlight(maxFeeCapBps);
  }

  public async tryInitFlight(maxFeeCapBps: bigint): Promise<void> {
    const phoenixProgram = address(
      this.fixture.programs.phoenixEternal
    ) as PhoenixProgramAddress;
    const globalState = await getFlightGlobalStateAddress(phoenixProgram);
    const existing = this.vm.getAccount(globalState);
    if (existing.exists) {
      const data = Uint8Array.from(existing.data);
      const expectedProgramBytes = new Uint8Array(
        getBase58Encoder().encode(phoenixProgram)
      );
      if (
        existing.programAddress !== FLIGHT_PROGRAM_ADDRESS ||
        data.length < 112 ||
        !bytesEqual(
          data.subarray(0, 8),
          FLIGHT_ACCOUNT_DISCRIMINANTS.GLOBAL_STATE
        ) ||
        !bytesEqual(data.subarray(8, 40), expectedProgramBytes)
      ) {
        throw new FlightSetupError(
          "invalid_global_state",
          "invalid Flight global state account"
        );
      }
      const actual = new DataView(
        data.buffer,
        data.byteOffset + 104,
        8
      ).getBigUint64(0, true);
      if (actual !== maxFeeCapBps) {
        throw FlightSetupError.feeCapMismatch(maxFeeCapBps, actual);
      }
      return;
    }
    const payer = this.registeredSignerAddress("payer");
    if (!payer) {
      throw new FlightSetupError(
        "missing_payer",
        "fixture payer signer is not registered"
      );
    }
    try {
      await this.trySendAs(
        [await buildFlightInitIx(payer, maxFeeCapBps, phoenixProgram)],
        "payer"
      );
    } catch (error) {
      if (error instanceof LocalnetTransactionError) {
        throw FlightSetupError.fromTransaction(error);
      }
      throw error;
    }
  }

  public async registerFlightBuilder(
    builder: FixtureActor,
    feeBps: bigint
  ): Promise<void> {
    await this.tryRegisterFlightBuilder(builder, feeBps);
  }

  public async tryRegisterFlightBuilder(
    builder: FixtureActor,
    feeBps: bigint
  ): Promise<void> {
    const phoenixProgram = address(
      this.fixture.programs.phoenixEternal
    ) as PhoenixProgramAddress;
    const ix = await buildRegisterBuilderIx({
      phoenixProgramAddress: phoenixProgram,
      traderAuthority: address(builder.pubkey) as Authority,
      traderPdaIndex: 0,
      traderSubaccountIndex: builder.subaccountIndex,
      feeBps,
    });
    try {
      await this.trySend([ix], builder);
    } catch (error) {
      if (error instanceof LocalnetTransactionError) {
        throw FlightSetupError.fromTransaction(error);
      }
      throw error;
    }
  }

  public async setupFlightBuilder(
    actorName: string,
    maxFeeCapBps: bigint,
    feeBps: bigint
  ): Promise<FixtureActor> {
    return this.trySetupFlightBuilder(actorName, maxFeeCapBps, feeBps);
  }

  public async trySetupFlightBuilder(
    actorName: string,
    maxFeeCapBps: bigint,
    feeBps: bigint
  ): Promise<FixtureActor> {
    await this.tryInitFlight(maxFeeCapBps);
    const actor = this.fixture.actors.find((a) => a.name === actorName);
    if (!actor) {
      throw new FlightSetupError(
        "missing_actor",
        `fixture actor ${actorName} does not exist`
      );
    }
    await this.tryRegisterFlightBuilder(actor, feeBps);
    return { ...actor };
  }

  // ---- Low-level oracle, spline & USDC faucet helpers ----

  public async moveMarketPriceUsd(
    symbol: string,
    priceUsd: number
  ): Promise<void> {
    const price = fixturePriceFromUsd(priceUsd);
    const quoteDecimals = this.fixtureMint("fakeUsdc").decimals;
    const market = this.getMarket(symbol);
    const ticks = fixturePriceToTicks(
      price,
      BigInt(market.tickSizeInQuoteLotsPerBaseLot),
      market.baseLotDecimals,
      quoteDecimals
    );
    await this.updateOraclePrices([markAndSpotOracleUpdate(symbol, price)]);
    await this.updateSplinePriceTicks(symbol, ticks);
  }

  public async updateOraclePrices(
    updates: readonly FixtureOraclePriceUpdate[]
  ): Promise<void> {
    const timestamp = this.nextFixtureOracleUpdateTimestamp();
    await this.updateOraclePricesAt(timestamp, updates);
  }

  public async updateOraclePricesAt(
    updateTimestamp: bigint,
    updates: readonly FixtureOraclePriceUpdate[]
  ): Promise<void> {
    if (updates.length === 0) {
      throw new Error(
        "fixture oracle price update requires at least one price"
      );
    }
    const ix = this.fixtureInstruction("oracleSetPrices", "updateOraclePrices");
    await this.sendInstructions(
      [
        {
          ...ix,
          data: encodeOraclePriceUpdateData(updateTimestamp, updates),
        },
      ],
      "price-oracle",
      "oracle-update-prices"
    );
  }

  public async updateSplinePriceTicks(
    symbol: string,
    newMidPriceTicks: bigint
  ): Promise<void> {
    if (newMidPriceTicks <= 0n) {
      throw new Error("fixture spline price must be positive");
    }
    const ix = this.fixtureInstruction(
      "splineUpdatePrices",
      `update${symbol}SplinePrice`
    );
    await this.sendInstructions(
      [
        {
          ...ix,
          data: encodeSplinePriceUpdateData(newMidPriceTicks),
        },
      ],
      "spline-trader",
      `spline-update-${symbol.toLowerCase()}-price`
    );
  }

  public async airdropUsdcToActor(
    actorName: string,
    amountAtoms: bigint
  ): Promise<void> {
    const actor = this.getActor(actorName);
    await this.mintFakeUsdcToTokenAccount(
      address(actor.fakeUsdcTokenAccount),
      amountAtoms
    );
  }

  public async mintFakeUsdcToTokenAccount(
    tokenAccount: Address,
    amountAtoms: bigint
  ): Promise<void> {
    const mint = this.fakeUsdcMint();
    const authority = this.signerPubkey("payer");
    await this.sendInstructions(
      [buildSplMintToIx(mint, tokenAccount, authority, amountAtoms)],
      "payer",
      "mint-fake-usdc"
    );
  }

  // ---- Configuration & metadata helpers ----

  public async setMarketFees(
    symbol: string,
    fees: AdminMarketFees
  ): Promise<SentTransaction> {
    return setMarketFeesOp(this, symbol, fees);
  }

  public async setMarketStatus(
    symbol: string,
    status: AdminMarketStatus
  ): Promise<SentTransaction> {
    return setMarketStatusOp(this, symbol, status);
  }

  public async setLeverageTiers(
    symbol: string,
    tiers: AdminLeverageTiers
  ): Promise<SentTransaction> {
    return setLeverageTiersOp(this, symbol, tiers);
  }

  public async setIsolatedOnly(
    symbol: string,
    isolatedOnly: boolean
  ): Promise<SentTransaction> {
    return setIsolatedOnlyOp(this, symbol, isolatedOnly);
  }

  public async setOpenInterestCap(
    symbol: string,
    baseLots: bigint
  ): Promise<SentTransaction> {
    return setOpenInterestCapOp(this, symbol, baseLots);
  }

  public async setRiskFactors(
    symbol: string,
    factors: AdminRiskFactors
  ): Promise<SentTransaction> {
    return setRiskFactorsOp(this, symbol, factors);
  }

  public async setWithdrawalParameters(
    config: WithdrawalConfig
  ): Promise<SentTransaction> {
    return setWithdrawalParametersOp(this, config);
  }

  public async setWithdrawalRateLimits(
    limits: WithdrawalRateLimits
  ): Promise<SentTransaction> {
    return setWithdrawalRateLimitsOp(this, limits);
  }

  /**
   * Read live exchange metadata directly from LiteSVM accounts, validating that
   * all active spot collateral oracles are fresh at the current VM slot.
   */
  public async metadata(): Promise<LocalnetMetadata> {
    return readLocalnetMetadata(this, true);
  }

  /** Read live exchange metadata without requiring fresh collateral oracles. */
  public async metadataUnchecked(): Promise<LocalnetMetadata> {
    return readLocalnetMetadata(this, false);
  }

  /** Refresh all perpetual and spot-collateral oracle prices at the current VM slot. */
  public async refreshAllPrices(): Promise<SentTransaction> {
    return refreshAllLocalnetPrices(this);
  }

  /** Read a trader's live portfolio ready for `portfolio.computeMargin(metadata)`. */
  public portfolio(
    actor: FixtureActor,
    metadata: LocalnetMetadata
  ): LocalnetPortfolio {
    return buildLocalnetPortfolio(this, actor, metadata);
  }

  // ---- Collateral helpers ----

  public async addCollateral(config: CollateralConfig): Promise<Address> {
    return addCollateralOp(this, config);
  }

  public collateralAsset(symbol: string): SpotCollateralAsset {
    return getCollateralAssetOp(this, symbol);
  }

  public async setCollateralPrice(
    symbol: string,
    priceUsd: number
  ): Promise<SentTransaction> {
    return setCollateralPriceOp(this, symbol, priceUsd);
  }

  public async fundCollateral(
    actor: FixtureActor,
    symbol: string,
    amount: bigint
  ): Promise<SentTransaction> {
    return fundCollateralOp(this, actor, symbol, amount);
  }

  public async depositCollateral(
    actor: FixtureActor,
    symbol: string,
    amount: bigint
  ): Promise<SentTransaction> {
    return depositCollateralOp(this, actor, symbol, amount);
  }

  public async withdrawCollateral(
    actor: FixtureActor,
    symbol: string,
    amount: bigint
  ): Promise<SentTransaction> {
    return withdrawCollateralOp(this, actor, symbol, amount);
  }

  /**
   * Move an SPL spot collateral balance between two subaccounts of one wallet,
   * such as from a cross-margin parent to a child from `openFundedChild`.
   */
  public async transferSpotCollateral(
    from: FixtureActor,
    to: FixtureActor,
    symbol: string,
    amount: bigint
  ): Promise<SentTransaction> {
    return transferSpotCollateralOp(this, from, to, symbol, amount);
  }

  // ---- Liquidity helpers ----

  public maker(): Maker {
    return new Maker(this);
  }

  public async setSplineLiquidity(
    symbol: string,
    profile: SplineLiquidity
  ): Promise<SentTransaction> {
    return setSplineLiquidityOp(this, symbol, profile);
  }

  public async removeSplineLiquidity(symbol: string): Promise<SentTransaction> {
    return removeSplineLiquidityOp(this, symbol);
  }

  public async setMarkPrice(
    symbol: string,
    priceUsd: number
  ): Promise<SentTransaction> {
    return setMarkPriceOp(this, symbol, priceUsd);
  }

  // ---- Trading & Hawkeye helpers ----

  public async limitOrder(
    actor: FixtureActor,
    symbol: string,
    side: Side,
    size: number,
    priceUsd: number
  ): Promise<SdkLocalnetInstruction> {
    return limitOrderWithOp(
      this,
      actor,
      symbol,
      side,
      orderSizeBaseUnits(size),
      priceUsd
    );
  }

  public async limitOrderAs(
    signer: Address,
    actor: FixtureActor,
    symbol: string,
    side: Side,
    size: number,
    priceUsd: number
  ): Promise<SdkLocalnetInstruction> {
    return limitOrderWithOp(
      this,
      actor,
      symbol,
      side,
      orderSizeBaseUnits(size),
      priceUsd,
      { signer }
    );
  }

  public async postOnlyOrder(
    actor: FixtureActor,
    symbol: string,
    side: Side,
    size: number,
    priceUsd: number
  ): Promise<SdkLocalnetInstruction> {
    return limitOrderWithOp(
      this,
      actor,
      symbol,
      side,
      orderSizeBaseUnits(size),
      priceUsd,
      { postOnly: false }
    );
  }

  public async postOnlyOrderAs(
    signer: Address,
    actor: FixtureActor,
    symbol: string,
    side: Side,
    size: number,
    priceUsd: number
  ): Promise<SdkLocalnetInstruction> {
    return limitOrderWithOp(
      this,
      actor,
      symbol,
      side,
      orderSizeBaseUnits(size),
      priceUsd,
      { signer, postOnly: false }
    );
  }

  public async limitOrderWith(
    actor: FixtureActor,
    symbol: string,
    side: Side,
    size: OrderSize,
    priceUsd: number,
    options: OrderOptions = {}
  ): Promise<SdkLocalnetInstruction> {
    return limitOrderWithOp(this, actor, symbol, side, size, priceUsd, options);
  }

  public async marketOrder(
    actor: FixtureActor,
    symbol: string,
    side: Side,
    size: number,
    priceUsd: number
  ): Promise<SdkLocalnetInstruction> {
    return marketOrderWithOp(
      this,
      actor,
      symbol,
      side,
      orderSizeBaseUnits(size),
      priceUsd
    );
  }

  public async marketOrderAs(
    signer: Address,
    actor: FixtureActor,
    symbol: string,
    side: Side,
    size: number,
    priceUsd: number
  ): Promise<SdkLocalnetInstruction> {
    return marketOrderWithOp(
      this,
      actor,
      symbol,
      side,
      orderSizeBaseUnits(size),
      priceUsd,
      { signer }
    );
  }

  public async marketOrderWith(
    actor: FixtureActor,
    symbol: string,
    side: Side,
    size: OrderSize,
    priceUsd: number,
    options: OrderOptions = {}
  ): Promise<SdkLocalnetInstruction> {
    return marketOrderWithOp(
      this,
      actor,
      symbol,
      side,
      size,
      priceUsd,
      options
    );
  }

  public async cancelAll(
    actor: FixtureActor,
    symbol: string
  ): Promise<SdkLocalnetInstruction> {
    return cancelAllAsOp(this, address(actor.pubkey), actor, symbol);
  }

  public async cancelAllAs(
    signer: Address,
    actor: FixtureActor,
    symbol: string
  ): Promise<SdkLocalnetInstruction> {
    return cancelAllAsOp(this, signer, actor, symbol);
  }

  public async withBuilderFee(
    builder: FixtureActor,
    instruction: SdkLocalnetInstruction
  ): Promise<SdkLocalnetInstruction> {
    return withBuilderFeeOverrideOp(this, builder, instruction);
  }

  public async withBuilderFeeOverride(
    builder: FixtureActor,
    instruction: SdkLocalnetInstruction,
    feeBpsOverride?: bigint
  ): Promise<SdkLocalnetInstruction> {
    return withBuilderFeeOverrideOp(this, builder, instruction, feeBpsOverride);
  }

  public async delegatePositionAuthority(
    actor: FixtureActor,
    positionAuthority: Address
  ): Promise<SentTransaction> {
    return delegatePositionAuthorityOp(this, actor, positionAuthority);
  }

  public async resetPositionAuthority(
    actor: FixtureActor
  ): Promise<SentTransaction> {
    return delegatePositionAuthorityOp(this, actor, address(actor.pubkey));
  }

  public async openFundedChild(
    parent: FixtureActor,
    subaccountIndex: number,
    collateralUsd: number
  ): Promise<FixtureActor> {
    return openFundedChildOp(this, parent, subaccountIndex, collateralUsd);
  }

  public async margin(actor: FixtureActor): Promise<HawkeyeMarginReturn> {
    return marginOp(this, actor);
  }

  public async position(
    actor: FixtureActor,
    symbol: string
  ): Promise<HawkeyeAssetReturn> {
    return positionOp(this, actor, symbol);
  }

  // ---- Scenario helpers (fees, RWA sessions, time, conditional orders) ----

  public async setTraderFees(
    actor: FixtureActor,
    fees: TraderFeeOverrides
  ): Promise<SentTransaction> {
    return setTraderFeesOp(this, actor, fees);
  }

  public async setAfterHours(
    symbol: string,
    indexPriceUsd: number,
    expiryTimestamp: bigint
  ): Promise<SentTransaction> {
    return setAfterHoursOp(this, symbol, indexPriceUsd, expiryTimestamp);
  }

  public async setReopen(symbol: string): Promise<SentTransaction> {
    return setReopenOp(this, symbol);
  }

  public async setOpen(symbol: string): Promise<SentTransaction> {
    return setOpenOp(this, symbol);
  }

  public async setAfterHoursRadiusBps(
    symbol: string,
    bps: bigint
  ): Promise<SentTransaction> {
    return setAfterHoursRadiusBpsOp(this, symbol, bps);
  }

  public async forceCancelAfterHours(
    trader: FixtureActor,
    symbol: string,
    keeper: FixtureActor
  ): Promise<SentTransaction> {
    return forceCancelAfterHoursOp(this, trader, symbol, keeper);
  }

  public advanceTime(seconds: bigint): void {
    advanceTimeOp(this, seconds);
  }

  public async createConditionalOrdersAccount(
    actor: FixtureActor
  ): Promise<SentTransaction> {
    return createConditionalOrdersAccountOp(this, actor);
  }

  public async placeStopLoss(
    actor: FixtureActor,
    symbol: string,
    triggerUsd: number
  ): Promise<SentTransaction> {
    return placePositionTriggerOp(this, actor, symbol, triggerUsd, false);
  }

  public async placeTakeProfit(
    actor: FixtureActor,
    symbol: string,
    triggerUsd: number
  ): Promise<SentTransaction> {
    return placePositionTriggerOp(this, actor, symbol, triggerUsd, true);
  }

  public async executeConditionalOrders(
    actor: FixtureActor,
    symbol: string
  ): Promise<SentTransaction> {
    return executeConditionalOrdersOp(this, actor, symbol);
  }

  public async pingConditionalOrders(
    actor: FixtureActor,
    symbol: string
  ): Promise<SentTransaction> {
    return pingConditionalOrdersOp(this, actor, symbol);
  }

  public async executeConditionalOrder(
    actor: FixtureActor,
    symbol: string,
    index: number,
    direction: Direction
  ): Promise<SentTransaction> {
    return executeConditionalOrderOp(this, actor, symbol, index, direction);
  }

  public async executeConditionalOrderUnchecked(
    actor: FixtureActor,
    symbol: string,
    index: number,
    direction: Direction
  ): Promise<SentTransaction> {
    return executeConditionalOrderUncheckedOp(
      this,
      actor,
      symbol,
      index,
      direction
    );
  }

  // ---- Internal helpers ----

  private fixtureInstruction(
    transactionName: string,
    instructionName: string
  ): DecodedFixtureInstruction {
    const transaction = getSdkLocalnetTransaction(
      this.fixture,
      transactionName
    );
    const ix = transaction.instructions.find((i) => i.name === instructionName);
    if (!ix) {
      throw new Error(
        `Missing fixture instruction ${transactionName}:${instructionName}`
      );
    }
    return decodeFixtureInstruction(ix);
  }

  private normalizeInstruction(
    instruction: SdkLocalnetInstruction
  ): DecodedFixtureInstruction {
    const programAddress = instruction.programAddress;
    if (typeof programAddress !== "string") {
      throw new Error("SDK localnet instruction is missing a programAddress");
    }
    return {
      programAddress: address(programAddress),
      accounts: instruction.accounts,
      data: instruction.data,
    };
  }

  private attachSigners(
    instruction: DecodedFixtureInstruction
  ): SdkLocalnetInstructionWithSigners {
    return {
      ...instruction,
      accounts: instruction.accounts.map((account): SignableAccountMeta => {
        if (!isSignerRole(account.role)) {
          return account;
        }
        const signer = this.signers.byAddress.get(account.address);
        if (!signer) {
          throw new Error(
            `Missing localnet signer for ${account.address} in instruction ${instruction.programAddress}`
          );
        }
        return {
          address: account.address,
          role: account.role,
          signer,
        };
      }),
    };
  }
}
