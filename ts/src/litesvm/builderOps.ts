import {
  AccountRole,
  address,
  createKeyPairSignerFromPrivateKeyBytes,
  type Address,
} from "@solana/kit";
import {
  ORDERBOOK_ACCOUNT_LEN,
  PERP_ASSET_MAP_ACCOUNT_LEN,
  WITHDRAW_QUEUE_ACCOUNT_LEN,
} from "@/accounts";
import { encodeBytesToBase64 } from "@/base64";
import {
  EMBER_PROGRAM_ADDRESS,
  getPhoenixInstructionAddresses,
  SPL_ATA_PROGRAM_ADDRESS,
  SPL_TOKEN_PROGRAM_ADDRESS,
  SYSTEM_PROGRAM_ADDRESS,
} from "@/core/constants";
import {
  AdminMarketStatus,
  ConfigError,
  createMarketConfigBuilder,
  ExchangeAdminBuilder,
  withMarketOracles,
  type AdminExchangeConfig,
  type ExchangeAccounts,
  type MarketAccounts,
  type MarketConfig,
} from "@/core/ixBuilders/Admin";
import { buildDepositFundsIx } from "@/core/ixBuilders/DepositFunds";
import { buildEmberDepositIx } from "@/core/ixBuilders/EmberDeposit";
import { buildRegisterTraderIx } from "@/core/ixBuilders/RegisterTrader";
import {
  buildRegisterSplineIx,
  buildUpdateSplineParametersWithOrderingIx,
  buildUpdateSplinePriceIx,
} from "@/core/ixBuilders/Spline";
import {
  generateReadonlyAccount,
  generateReadonlySignerAccount,
  generateWritableAccount,
} from "@/core/utils/accountMeta";
import {
  FLIGHT_PROGRAM_ADDRESS,
  getFlightCollateralTransferAuthorityAddress,
} from "@/flight";
import {
  getAssociatedTokenAccountAddress,
  getEmberStateAddress,
  getEmberVaultAddress,
  getPhoenixActiveTraderBufferAddress,
  getPhoenixGlobalTraderIndexAddress,
  getPhoenixGlobalVaultAddress,
  getPhoenixPermissionAddress,
  getPhoenixSplineCollectionAddress,
  getPhoenixTraderAddress,
} from "@/pdas";
import type {
  ActiveTraderBufferAddressArray,
  Authority,
  EmberStateAddress,
  EmberVaultAddress,
  GlobalTraderIndexAddressArray,
  GlobalVaultAddress,
  MarketAddress,
  MintAddress,
  PerpAssetMapAddress,
  SplineCollectionAddress,
  TokenAccountAddress,
  TraderAddress,
} from "@/primitives";
import { ALL_TRADER_CAPABILITIES, buildCapabilitiesIx } from "./actorOps";
import { initializeCollateralOp } from "./collateralOps";
import {
  CollateralError,
  LocalnetLiquidityError,
  LocalnetTransactionError,
  SdkLocalnetBuildError,
} from "./errors";
import {
  TICKS_UPPER_BOUND,
  fixturePriceToScaledValue,
  fixturePriceToTicks,
  markAndSpotOracleUpdate,
  sdkLocalnetSeedBytes,
  type FixtureActor,
  type FixtureMarket,
  type FixtureOraclePriceUpdate,
  type FixturePrice,
  type FixtureSigner,
  type SdkLocalnetFixture,
  type SerializedInstruction,
} from "./fixture";
import {
  buildCreateAtaIdempotentIx,
  buildEmberInitIx,
  buildFlightInitIx,
  buildSplInitializeMint2Ix,
  buildSplMintToIx,
  buildSystemCreateAccountIx,
  buildSystemTransferIx,
  encodeOraclePriceUpdateData,
} from "./instructions";
import type { SdkLocalnetInstruction } from "./transactions";
import {
  SplineLiquidity,
  type CollateralConfig,
  type LocalnetContextInternals,
  type MakerLiquidity,
} from "./types";

const KEYPAIR_BASE_SEED = "rise-configurable-localnet-v1";
const QUOTE_DECIMALS = 6;
const SPL_MINT_LEN = 82;
const INITIAL_ORACLE_TIMESTAMP = 1_900_000_000n;
const ACTOR_USDC_ATOMS = 1_000_000_000_000n;
const ACTOR_DEPOSIT_ATOMS = ACTOR_USDC_ATOMS;

export interface ConfigurableMarketSpec {
  readonly config: MarketConfig;
  readonly price: FixturePrice;
}

export interface ConfigurableExchangeOptions {
  readonly exchangeConfig: AdminExchangeConfig;
  readonly markets: readonly ConfigurableMarketSpec[];
  readonly splineLiquidity: ReadonlyMap<string, SplineLiquidity>;
  readonly makerProfiles: ReadonlyMap<string, MakerLiquidity>;
  readonly flightMaxFeeCapBps: bigint;
  readonly collaterals?: readonly CollateralConfig[];
}

export const validateInitialPrice = (
  config: MarketConfig,
  price: FixturePrice
): readonly [bigint, bigint] => {
  const invalid = (reason: string): SdkLocalnetBuildError =>
    new SdkLocalnetBuildError(
      "invalid_price",
      `invalid initial price for ${config.symbol}: ${reason}`,
      { symbol: config.symbol }
    );
  let atoms: bigint;
  try {
    atoms = fixturePriceToScaledValue(price, 3);
  } catch {
    throw invalid("cannot represent price in thousandths of a USD");
  }
  let roundTrip: bigint | null;
  try {
    roundTrip = fixturePriceToScaledValue(
      { value: atoms, expo: 3 },
      price.expo
    );
  } catch {
    roundTrip = null;
  }
  if (atoms === 0n || roundTrip !== price.value) {
    throw invalid(
      "price must be positive and exactly representable in thousandths of a USD"
    );
  }
  let ticks: bigint;
  try {
    ticks = fixturePriceToTicks(
      price,
      config.tickSizeInQuoteLotsPerBaseLot,
      config.baseLotDecimals,
      QUOTE_DECIMALS
    );
  } catch {
    throw invalid("price does not fit this market's tick and lot sizes");
  }
  if (ticks === 0n) {
    throw invalid("price is below one market tick");
  }
  if (ticks > TICKS_UPPER_BOUND) {
    throw invalid(`price exceeds maximum market ticks (${TICKS_UPPER_BOUND})`);
  }
  return [atoms, ticks];
};

const derivedSeedAddress = async (seed: string): Promise<Address> => {
  const signer = await createKeyPairSignerFromPrivateKeyBytes(
    sdkLocalnetSeedBytes(seed, { keypairBaseSeed: KEYPAIR_BASE_SEED })
  );
  return signer.address;
};

const makeFixtureSigner = async (
  seed: string,
  role: string,
  initialLamports: number
): Promise<FixtureSigner> => ({
  name: seed,
  role,
  seed,
  pubkey: await derivedSeedAddress(seed),
  initialLamports,
});

const makeFixtureActor = async (
  name: string,
  seed: string,
  subaccountIndex: number,
  fakeUsdc: MintAddress,
  collateral: MintAddress
): Promise<FixtureActor> => {
  const authority = (await derivedSeedAddress(seed)) as Authority;
  const addresses = getPhoenixInstructionAddresses();
  const [trader, fakeUsdcAta, phoenixAta] = await Promise.all([
    getPhoenixTraderAddress(
      authority,
      0,
      subaccountIndex,
      addresses.programAddress
    ),
    getAssociatedTokenAccountAddress(authority, fakeUsdc),
    getAssociatedTokenAccountAddress(authority, collateral),
  ]);
  return {
    name,
    signer: seed,
    seed,
    pubkey: authority,
    traderAccount: trader,
    fakeUsdcTokenAccount: fakeUsdcAta,
    phoenixTokenAccount: phoenixAta,
    subaccountIndex,
    initialUsdcAtoms: Number(ACTOR_USDC_ATOMS),
    phoenixDepositAtoms: Number(ACTOR_DEPOSIT_ATOMS),
    capabilities: ALL_TRADER_CAPABILITIES(),
  };
};

export const resolveConfigurableMarkets = async (
  requested: readonly ConfigurableMarketSpec[]
): Promise<ConfigurableMarketSpec[]> => {
  const symbols = new Set<string>();
  const markets: ConfigurableMarketSpec[] = [];
  for (const item of requested) {
    if (symbols.has(item.config.symbol)) {
      throw new SdkLocalnetBuildError(
        "duplicate_market",
        `duplicate market symbol ${item.config.symbol}`,
        { symbol: item.config.symbol }
      );
    }
    symbols.add(item.config.symbol);
    markets.push(item);
  }
  const defaults: ReadonlyArray<readonly [string, number, bigint, bigint]> = [
    ["SOL", 2, 10n, 150_000n],
    ["BTC", 4, 100n, 100_000_000n],
  ];
  for (const [symbol, decimals, tick, price] of defaults) {
    if (!symbols.has(symbol)) {
      markets.push({
        config: createMarketConfigBuilder()
          .symbol(symbol)
          .baseLotDecimals(decimals)
          .tickSizeInQuoteLotsPerBaseLot(tick)
          .build(),
        price: { value: price, expo: 3 },
      });
    }
  }
  const priceOracle = await derivedSeedAddress("price-oracle");
  return markets.map(({ config, price }) => {
    if (config.oracles === null) {
      return {
        config: withMarketOracles(config, [priceOracle]),
        price,
      };
    }
    if (config.oracles.length !== 1 || config.oracles[0] !== priceOracle) {
      throw new SdkLocalnetBuildError(
        "config",
        "the localnet builder uses its delegated price oracle",
        {
          cause: ConfigError.invalidField(
            "oracles",
            "the localnet builder uses its delegated price oracle"
          ),
        }
      );
    }
    return { config, price };
  });
};

export const buildConfigurableFixture = async (
  resolvedMarkets: readonly ConfigurableMarketSpec[]
): Promise<SdkLocalnetFixture> => {
  const addresses = getPhoenixInstructionAddresses();
  const signers: FixtureSigner[] = await Promise.all([
    makeFixtureSigner("payer", "payer", 10_000_000_000_000),
    makeFixtureSigner("fake-usdc", "mint", 0),
    makeFixtureSigner("phoenix-collateral", "mint", 0),
    makeFixtureSigner("perp-asset-map", "account", 0),
    makeFixtureSigner("withdraw-queue", "account", 0),
    makeFixtureSigner("price-oracle", "fee payer", 10_000_000_000),
    makeFixtureSigner("spline-trader", "fee payer", 10_000_000_000),
    makeFixtureSigner(
      "stop-loss-executor",
      "conditional order executor",
      10_000_000_000
    ),
  ]);
  const fakeUsdc = (await derivedSeedAddress("fake-usdc")) as MintAddress;
  const collateral = (await derivedSeedAddress(
    "phoenix-collateral"
  )) as MintAddress;
  const actors: FixtureActor[] = [];
  for (const [name, seed] of [
    ["orderbookTrader", "orderbook-trader"],
    ["taker0", "taker-0"],
    ["taker1", "taker-1"],
  ] as const) {
    signers.push(await makeFixtureSigner(seed, "trader", 10_000_000_000));
    actors.push(await makeFixtureActor(name, seed, 0, fakeUsdc, collateral));
  }

  const seenSymbols = new Set<string>();
  const markets: FixtureMarket[] = [];
  for (const { config, price } of resolvedMarkets) {
    if (seenSymbols.has(config.symbol)) {
      throw new SdkLocalnetBuildError(
        "duplicate_market",
        `duplicate market symbol ${config.symbol}`,
        { symbol: config.symbol }
      );
    }
    seenSymbols.add(config.symbol);
    const [priceAtoms] = validateInitialPrice(config, price);
    const seed = `market:${config.symbol}`;
    const orderbook = (await derivedSeedAddress(seed)) as MarketAddress;
    signers.push(await makeFixtureSigner(seed, "orderbook", 0));
    const splineSeed = `spline-trader:${config.symbol}`;
    signers.push(
      await makeFixtureSigner(splineSeed, "spline owner", 10_000_000_000)
    );
    actors.push(
      await makeFixtureActor(
        `splineTrader:${config.symbol}`,
        splineSeed,
        1,
        fakeUsdc,
        collateral
      )
    );
    const spline = await getPhoenixSplineCollectionAddress(
      orderbook,
      addresses.programAddress
    );
    markets.push({
      symbol: config.symbol,
      orderbook,
      spline,
      signerSeed: seed,
      defaultTakerFeeMicro: config.fees.takerFeeMicro,
      defaultMakerFeeMicro: config.fees.makerFeeMicro,
      baseLotDecimals: config.baseLotDecimals,
      tickSizeInQuoteLotsPerBaseLot: Number(
        config.tickSizeInQuoteLotsPerBaseLot
      ),
      initialMarkPriceAtoms: Number(priceAtoms),
      initialSpotPriceAtoms: Number(priceAtoms),
      liquidity: { bids: [], asks: [] },
    });
  }

  const [
    perpAssetMap,
    withdrawQueue,
    globalVault,
    globalTraderIndex0,
    activeTraderBuffer0,
    emberState,
    emberVault,
  ] = await Promise.all([
    derivedSeedAddress("perp-asset-map"),
    derivedSeedAddress("withdraw-queue"),
    getPhoenixGlobalVaultAddress(collateral, addresses.programAddress),
    getPhoenixGlobalTraderIndexAddress(0, addresses.programAddress),
    getPhoenixActiveTraderBufferAddress(0, addresses.programAddress),
    getEmberStateAddress(addresses.programAddress),
    getEmberVaultAddress(addresses.programAddress),
  ]);

  return {
    schemaVersion: 1,
    name: "configurable-localnet",
    keypairBaseSeed: KEYPAIR_BASE_SEED,
    keypairDerivation: "sha256(base-seed + '-' + signer-seed)",
    programs: {
      phoenixEternal: addresses.programAddress,
      ember: EMBER_PROGRAM_ADDRESS,
      splToken: SPL_TOKEN_PROGRAM_ADDRESS,
      associatedToken: SPL_ATA_PROGRAM_ADDRESS,
      system: SYSTEM_PROGRAM_ADDRESS,
    },
    addresses: {
      globalConfig: addresses.globalConfigurationAddress,
      logAuthority: addresses.logAuthorityAddress,
      perpAssetMap,
      withdrawQueue,
      globalVault,
      globalTraderIndex: [globalTraderIndex0],
      activeTraderBuffer: [activeTraderBuffer0],
      emberState,
      emberVault,
    },
    mints: [
      {
        name: "fakeUsdc",
        seed: "fake-usdc",
        pubkey: fakeUsdc,
        decimals: QUOTE_DECIMALS,
        role: "Ember input",
      },
      {
        name: "phoenixCollateral",
        seed: "phoenix-collateral",
        pubkey: collateral,
        decimals: QUOTE_DECIMALS,
        role: "Phoenix collateral",
      },
    ],
    signers,
    markets,
    actors,
    setupTransactions: [],
    actionTemplates: [],
  };
};

const runSetup = async (
  ctx: LocalnetContextInternals,
  name: string,
  instructions: ReadonlyArray<readonly [string, SdkLocalnetInstruction]>
): Promise<void> => {
  const serialized: SerializedInstruction[] = [];
  for (const [ixName, ix] of instructions) {
    serialized.push({
      name: ixName,
      programId: String(ix.programAddress ?? ""),
      accounts: ix.accounts.map((meta) => ({
        pubkey: meta.address,
        isSigner:
          meta.role === AccountRole.READONLY_SIGNER ||
          meta.role === AccountRole.WRITABLE_SIGNER,
        isWritable:
          meta.role === AccountRole.WRITABLE ||
          meta.role === AccountRole.WRITABLE_SIGNER,
      })),
      dataBase64: encodeBytesToBase64(new Uint8Array(ix.data)),
    });
    try {
      await ctx.trySendAs([ix], "payer");
    } catch (error) {
      if (error instanceof LocalnetTransactionError) {
        throw new SdkLocalnetBuildError(
          "transaction",
          `setup instruction ${name}:${ixName} failed: ${error.message}`,
          {
            stage: `${name}:${ixName}`,
            transactionError: error,
            cause: error,
          }
        );
      }
      throw error;
    }
  }
  ctx.fixture.setupTransactions.push({
    name,
    description: name,
    signerSeeds: ["payer"],
    instructions: serialized,
  });
};

const buildOracleInstruction = async (
  authority: Address,
  parentAuthority: Address,
  perpAssetMap: Address,
  updates: readonly FixtureOraclePriceUpdate[]
): Promise<SdkLocalnetInstruction> => {
  const addresses = getPhoenixInstructionAddresses();
  const permission = await getPhoenixPermissionAddress(
    parentAuthority,
    authority,
    addresses.programAddress
  );
  return {
    programAddress: addresses.programAddress,
    accounts: [
      generateReadonlyAccount(addresses.programAddress),
      generateReadonlyAccount(addresses.logAuthorityAddress),
      generateReadonlyAccount(addresses.globalConfigurationAddress),
      generateReadonlySignerAccount(authority),
      generateWritableAccount(permission),
      generateWritableAccount(perpAssetMap),
    ],
    data: encodeOraclePriceUpdateData(INITIAL_ORACLE_TIMESTAMP, updates),
  };
};

export const initializeConfigurableExchange = async (
  ctx: LocalnetContextInternals,
  resolvedMarkets: readonly ConfigurableMarketSpec[],
  options: ConfigurableExchangeOptions
): Promise<void> => {
  const flightAccount = ctx.vm.getAccount(FLIGHT_PROGRAM_ADDRESS);
  if (!flightAccount.exists || !flightAccount.executable) {
    throw new SdkLocalnetBuildError(
      "config",
      "generated exchanges require a Flight SBF artifact",
      {
        cause: ConfigError.invalidField(
          "flight_program",
          "generated exchanges require a Flight SBF artifact"
        ),
      }
    );
  }

  for (const [symbol, profile] of options.makerProfiles.entries()) {
    ctx.makerProfiles.set(symbol, profile);
  }

  const payer = ctx.getSigner("payer").address as Authority;
  const fakeUsdc = ctx.fakeUsdcMint() as MintAddress;
  const collateral = ctx.phoenixCollateralMint() as MintAddress;
  const admin = new ExchangeAdminBuilder(payer);
  const perpAssetMap = address(
    ctx.fixture.addresses.perpAssetMap
  ) as PerpAssetMapAddress;
  const withdrawQueue = address(ctx.fixture.addresses.withdrawQueue);

  // 1. Exchange initialization
  const exchangeAccounts: ExchangeAccounts = {
    canonicalTokenMint: collateral,
    perpAssetMap,
    withdrawQueue,
  };
  await runSetup(ctx, "initializeExchange", [
    [
      "createFakeUsdcMint",
      buildSystemCreateAccountIx({
        payer,
        newAccount: fakeUsdc,
        lamports: ctx.vm.minimumBalanceForRentExemption(BigInt(SPL_MINT_LEN)),
        space: SPL_MINT_LEN,
        owner: SPL_TOKEN_PROGRAM_ADDRESS,
      }),
    ],
    [
      "initializeFakeUsdcMint",
      buildSplInitializeMint2Ix(fakeUsdc, QUOTE_DECIMALS, payer),
    ],
    [
      "initializeEmber",
      await buildEmberInitIx({
        payer,
        fakeUsdcMint: fakeUsdc,
        canonicalMint: collateral,
        phoenixProgramAddress: admin.addresses.programAddress,
      }),
    ],
    [
      "createPerpAssetMap",
      buildSystemCreateAccountIx({
        payer,
        newAccount: perpAssetMap,
        lamports: ctx.vm.minimumBalanceForRentExemption(
          BigInt(PERP_ASSET_MAP_ACCOUNT_LEN)
        ),
        space: PERP_ASSET_MAP_ACCOUNT_LEN,
        owner: admin.addresses.programAddress,
      }),
    ],
    [
      "createWithdrawQueue",
      buildSystemCreateAccountIx({
        payer,
        newAccount: withdrawQueue,
        lamports: ctx.vm.minimumBalanceForRentExemption(
          BigInt(WITHDRAW_QUEUE_ACCOUNT_LEN)
        ),
        space: WITHDRAW_QUEUE_ACCOUNT_LEN,
        owner: admin.addresses.programAddress,
      }),
    ],
    [
      "initializeExchange",
      await admin.initializeExchange(exchangeAccounts, options.exchangeConfig),
    ],
    [
      "fundTraderIndex",
      buildSystemTransferIx(
        payer,
        address(ctx.fixture.addresses.globalTraderIndex[0]),
        100_000_000_000n
      ),
    ],
    [
      "fundActiveBuffer",
      buildSystemTransferIx(
        payer,
        address(ctx.fixture.addresses.activeTraderBuffer[0]),
        100_000_000_000n
      ),
    ],
  ]);

  // 2. Delegated permissions
  for (const [seed, flags] of [
    ["price-oracle", 1n],
    ["stop-loss-executor", 1n << 2n],
  ] as const) {
    const user = ctx.getSigner(seed).address;
    await runSetup(ctx, `${seed}Permission`, [
      ["createPermission", await admin.createPermission(payer, user)],
      [
        "setPermission",
        await admin.setPermission(user, {
          permission: flags,
          expiresAtTimestamp: null,
          allowedSignerActions: null,
        }),
      ],
    ]);
  }
  const flightAuthority = await getFlightCollateralTransferAuthorityAddress(
    admin.addresses.programAddress
  );
  await runSetup(ctx, "flightCollateralPermission", [
    ["createPermission", await admin.createPermission(payer, flightAuthority)],
    [
      "setPermission",
      await admin.setPermission(flightAuthority, {
        permission: 1n << 15n,
        expiresAtTimestamp: null,
        allowedSignerActions: null,
      }),
    ],
  ]);

  // 3. Initialize actors
  const gti = ctx.fixture.addresses.globalTraderIndex.map((k) =>
    address(k)
  ) as GlobalTraderIndexAddressArray;
  const atb = ctx.fixture.addresses.activeTraderBuffer.map((k) =>
    address(k)
  ) as ActiveTraderBufferAddressArray;
  const emberState = address(
    ctx.fixture.addresses.emberState
  ) as EmberStateAddress;
  const emberVault = address(
    ctx.fixture.addresses.emberVault
  ) as EmberVaultAddress;
  const globalVault = address(
    ctx.fixture.addresses.globalVault
  ) as GlobalVaultAddress;

  for (const actor of [...ctx.fixture.actors]) {
    const authority = address(actor.pubkey) as Authority;
    const traderAccount = address(actor.traderAccount) as TraderAddress;
    const usdcAccount = address(
      actor.fakeUsdcTokenAccount
    ) as TokenAccountAddress;
    const collateralAccount = address(
      actor.phoenixTokenAccount
    ) as TokenAccountAddress;
    const initialAtoms = BigInt(actor.initialUsdcAtoms);
    const depositAtoms = BigInt(actor.phoenixDepositAtoms);
    await runSetup(ctx, `initialize${actor.name}`, [
      [
        "createUsdcAccount",
        await buildCreateAtaIdempotentIx(payer, authority, fakeUsdc),
      ],
      [
        "createCollateralAccount",
        await buildCreateAtaIdempotentIx(payer, authority, collateral),
      ],
      [
        "mintUsdc",
        buildSplMintToIx(fakeUsdc, usdcAccount, payer, initialAtoms),
      ],
      [
        "depositEmber",
        buildEmberDepositIx({
          owner: authority,
          inputMint: fakeUsdc,
          outputMint: collateral,
          inputTokenAccount: usdcAccount,
          outputTokenAccount: collateralAccount,
          emberState,
          emberVault,
          amount: initialAtoms,
        }),
      ],
      [
        "registerTrader",
        buildRegisterTraderIx({
          ...admin.addresses,
          payer,
          trader: authority,
          traderAccount,
          maxPositions: actor.subaccountIndex === 0 ? 128n : 1n,
          traderPdaIndex: 0,
          traderSubaccountIndex: actor.subaccountIndex,
        }),
      ],
      ["enableTraderCapabilities", buildCapabilitiesIx(ctx, traderAccount)],
      [
        "depositPhoenix",
        buildDepositFundsIx({
          ...admin.addresses,
          trader: authority,
          traderAccount,
          mint: collateral,
          globalVault,
          traderTokenAccount: collateralAccount,
          globalTraderIndex: gti,
          activeTraderBuffer: atb,
          amount: depositAtoms,
        }),
      ],
    ]);
  }

  // 4. Markets & Spline liquidity
  const splineUpdates: Array<readonly [string, SdkLocalnetInstruction]> = [];
  for (const { config, price } of resolvedMarkets) {
    const fixtureMarket = ctx.fixture.markets.find(
      (m) => m.symbol === config.symbol
    )!;
    const orderbook = address(fixtureMarket.orderbook) as MarketAddress;
    const spline = address(fixtureMarket.spline) as SplineCollectionAddress;
    const marketAccounts: MarketAccounts = { perpAssetMap, orderbook };
    const splineOwner = ctx.getActor(`splineTrader:${config.symbol}`);
    const splineOwnerPubkey = address(splineOwner.pubkey) as Authority;
    const splineOwnerTrader = address(
      splineOwner.traderAccount
    ) as TraderAddress;

    await runSetup(ctx, `initialize${config.symbol}Market`, [
      [
        "createOrderbook",
        buildSystemCreateAccountIx({
          payer,
          newAccount: orderbook,
          lamports: ctx.vm.minimumBalanceForRentExemption(
            BigInt(ORDERBOOK_ACCOUNT_LEN)
          ),
          space: ORDERBOOK_ACCOUNT_LEN,
          owner: admin.addresses.programAddress,
        }),
      ],
      ["addMarket", await admin.addMarket(marketAccounts, config)],
      [
        "activateMarket",
        admin.setMarketStatus(marketAccounts, AdminMarketStatus.Active),
      ],
      [
        "registerSpline",
        buildRegisterSplineIx({
          ...admin.addresses,
          payer,
          authority: payer,
          marketAccount: orderbook,
          splineCollection: spline,
          traderAccount: splineOwnerTrader,
          perpAssetMap,
          globalTraderIndex: gti,
          activeTraderBuffer: atb,
        }),
      ],
    ]);

    const [, ticks] = validateInitialPrice(config, price);
    const splineProfile =
      options.splineLiquidity.get(config.symbol) ?? SplineLiquidity.default();
    let regions;
    try {
      regions = splineProfile.tickRegions(ticks);
    } catch (error) {
      if (error instanceof LocalnetLiquidityError) {
        throw new SdkLocalnetBuildError("liquidity", error.message, {
          cause: error,
        });
      }
      throw error;
    }
    const splineAccounts = {
      ...admin.addresses,
      signer: splineOwnerPubkey,
      traderAccount: splineOwnerTrader,
      splineCollection: spline,
    };
    await runSetup(ctx, `initialize${config.symbol}Liquidity`, [
      [
        "setSplineRegions",
        buildUpdateSplineParametersWithOrderingIx(splineAccounts, {
          bidRegions: [...regions],
          askRegions: [...regions],
          refreshRegions: true,
          userSequenceNumber: 1n,
        }),
      ],
    ]);
    splineUpdates.push([
      `update${config.symbol}SplinePrice`,
      buildUpdateSplinePriceIx(splineAccounts, {
        newMidPrice: ticks,
        userUpdateSlot: null,
        refreshRegions: true,
      }),
    ]);
  }

  // 5. Initial oracle & spline prices
  if (ctx.fixture.markets.length > 0) {
    const updates = ctx.fixture.markets.map((market) =>
      markAndSpotOracleUpdate(market.symbol, {
        value: BigInt(market.initialMarkPriceAtoms),
        expo: 3,
      })
    );
    const oracleIx = await buildOracleInstruction(
      ctx.getSigner("price-oracle").address,
      payer,
      perpAssetMap,
      updates
    );
    await runSetup(ctx, "oracleSetPrices", [["updateOraclePrices", oracleIx]]);
    await runSetup(ctx, "splineUpdatePrices", splineUpdates);
  }

  // 6. Default SOL + cbBTC collateral
  try {
    await initializeCollateralOp(ctx, options.collaterals);
  } catch (error) {
    if (error instanceof CollateralError) {
      throw new SdkLocalnetBuildError("collateral", error.message, {
        transactionError: error.transactionError,
        cause: error,
      });
    }
    throw error;
  }

  // 7. Flight initialization
  if (ctx.vm.getAccount(FLIGHT_PROGRAM_ADDRESS).exists) {
    const flightIx = await buildFlightInitIx(
      payer,
      options.flightMaxFeeCapBps,
      admin.addresses.programAddress
    );
    await runSetup(ctx, "initializeFlight", [["initializeFlight", flightIx]]);
  }
};
