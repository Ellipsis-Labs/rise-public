import {
  address,
  getBase58Encoder,
  getBooleanEncoder,
  getStructEncoder,
  getU8Encoder,
  getU32Encoder,
  getU64Encoder,
  type AccountMeta,
  type Address,
} from "@solana/kit";
import { decodePerpAssetMap, type SpotCollateralAsset } from "@/accounts";
import {
  SPL_TOKEN_PROGRAM_ADDRESS,
  type PhoenixInstructionAddresses,
} from "@/core/constants";
import { DISCRIMINANTS } from "@/core/discriminants";
import { encodeAdminSymbolBytes } from "@/core/ixBuilders/Admin";
import { buildDepositFundsIx } from "@/core/ixBuilders/DepositFunds";
import { buildEmberDepositIx } from "@/core/ixBuilders/EmberDeposit";
import {
  buildSyncNativeIx,
  buildWithdrawNativeSolIx,
} from "@/core/ixBuilders/NativeSol";
import { buildReallocTraderIx } from "@/core/ixBuilders/ReallocTrader";
import { buildTransferSolIx } from "@/core/ixBuilders/SystemTransferSol";
import { buildWithdrawFundsIx } from "@/core/ixBuilders/WithdrawFunds";
import {
  generateReadonlyAccount,
  generateReadonlySignerAccount,
  generateWritableAccount,
} from "@/core/utils/accountMeta";
import { getOptionToNullEncoder } from "@/core/utils/optionCodec";
import {
  getAssociatedTokenAccountAddress,
  getPhoenixTraderWalletAddress,
} from "@/pdas";
import type {
  ActiveTraderBufferAddressArray,
  Authority,
  EmberStateAddress,
  EmberVaultAddress,
  GlobalConfigurationAddress,
  GlobalTraderIndexAddressArray,
  GlobalVaultAddress,
  LogAuthorityAddress,
  MintAddress,
  PerpAssetMapAddress,
  PhoenixProgramAddress,
  TokenAccountAddress,
  TraderAddress,
  WithdrawQueueAddress,
} from "@/primitives";
import { pow10 } from "@/units";
import { CollateralError, LocalnetTransactionError } from "./errors";
import {
  decodeFixtureInstruction,
  fixturePriceFromUsd,
  type FixtureActor,
  type FixturePrice,
} from "./fixture";
import {
  buildCreateAtaIdempotentIx,
  buildSplInitializeMint2Ix,
  buildSplMintToIx,
  buildSplTransferIx,
  buildSystemCreateAccountIx,
  buildSystemTransferIx,
  concatBytes,
  encodeOraclePriceUpdateData,
} from "./instructions";
import type { SdkLocalnetInstruction, SentTransaction } from "./transactions";
import {
  CollateralConfig,
  TICKS_UPPER_BOUND,
  type LocalnetContextInternals,
} from "./types";

const MAX_U64 = 0xffff_ffff_ffff_ffffn;

interface CollateralRiskParams {
  maxPerTraderBalance: bigint;
  maxGlobalBalance: bigint;
  minMarginDiscount: number;
  maxMarginDiscount: number;
  maxLiquidationDiscount: number;
  minLiquidationSlippage: number;
  maxLiquidationSize: bigint;
  postLiquidationBuffer: bigint;
  quoteLotCollateralShortfallBuffer: bigint;
}

const riskForDecimals = (decimals: number): CollateralRiskParams => {
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 12) {
    throw new CollateralError("invalid", "decimals overflow");
  }
  const unit = pow10(decimals);
  const maxPerTraderBalance = unit * 1_000_000n;
  const maxGlobalBalance = unit * 10_000_000n;
  if (maxPerTraderBalance > MAX_U64 || maxGlobalBalance > MAX_U64) {
    throw new CollateralError("invalid", "decimals overflow");
  }
  return {
    maxPerTraderBalance,
    maxGlobalBalance,
    minMarginDiscount: 2000,
    maxMarginDiscount: 2000,
    maxLiquidationDiscount: 500,
    minLiquidationSlippage: 5,
    maxLiquidationSize: unit * 100n,
    postLiquidationBuffer: 10_000_000n,
    quoteLotCollateralShortfallBuffer: 10_000_000n,
  };
};

const collateralPrice = (priceUsd: number): FixturePrice => {
  try {
    return fixturePriceFromUsd(priceUsd);
  } catch (error) {
    throw new CollateralError(
      "invalid",
      error instanceof Error ? error.message : "invalid price",
      { cause: error }
    );
  }
};

const spotCollateralPrice = (priceUsd: number): FixturePrice => {
  const price = collateralPrice(priceUsd);
  if (price.value > TICKS_UPPER_BOUND) {
    throw new CollateralError(
      "invalid",
      "spot collateral price exceeds the three-decimal tick range"
    );
  }
  return price;
};

const contextAddresses = (
  ctx: LocalnetContextInternals
): PhoenixInstructionAddresses => ({
  programAddress: address(
    ctx.fixture.programs.phoenixEternal
  ) as PhoenixProgramAddress,
  logAuthorityAddress: address(
    ctx.fixture.addresses.logAuthority
  ) as LogAuthorityAddress,
  globalConfigurationAddress: address(
    ctx.fixture.addresses.globalConfig
  ) as GlobalConfigurationAddress,
});

const logAccounts = (ctx: LocalnetContextInternals): AccountMeta[] => {
  const a = contextAddresses(ctx);
  return [
    generateReadonlyAccount(a.programAddress),
    generateReadonlyAccount(a.logAuthorityAddress),
  ];
};

const adminAccounts = (
  ctx: LocalnetContextInternals,
  mutableGlobal: boolean
): AccountMeta[] => {
  const a = contextAddresses(ctx);
  const payer = ctx.getSigner("payer").address;
  return [
    ...logAccounts(ctx),
    mutableGlobal
      ? generateWritableAccount(a.globalConfigurationAddress)
      : generateReadonlyAccount(a.globalConfigurationAddress),
    generateReadonlySignerAccount(payer),
    generateWritableAccount(payer),
  ];
};

const appendIndexes = (
  ctx: LocalnetContextInternals,
  accounts: AccountMeta[]
): void => {
  for (const key of ctx.fixture.addresses.globalTraderIndex) {
    accounts.push(generateWritableAccount(address(key)));
  }
  for (const key of ctx.fixture.addresses.activeTraderBuffer) {
    accounts.push(generateWritableAccount(address(key)));
  }
};

const sendCollateral = async (
  ctx: LocalnetContextInternals,
  instructions: readonly SdkLocalnetInstruction[],
  feePayerSeed: string
): Promise<SentTransaction> => {
  try {
    return await ctx.trySendAs(instructions, feePayerSeed);
  } catch (error) {
    if (error instanceof LocalnetTransactionError) {
      throw CollateralError.fromTransaction(error);
    }
    throw error;
  }
};

export const buildSetSpotAssetPriceIx = (
  ctx: LocalnetContextInternals,
  symbol: string,
  assetIndex: number,
  value: bigint,
  expo: number
): SdkLocalnetInstruction => {
  const a = contextAddresses(ctx);
  let symbolBytes: Uint8Array;
  try {
    symbolBytes = encodeAdminSymbolBytes(symbol);
  } catch (error) {
    throw new CollateralError("invalid", "symbol must be 1..=16 ASCII bytes", {
      cause: error,
    });
  }
  const payload = concatBytes([
    DISCRIMINANTS.SET_SPOT_ASSET_PRICE,
    symbolBytes,
    new Uint8Array(getU32Encoder().encode(assetIndex)),
    new Uint8Array(getU64Encoder().encode(value)),
    new Uint8Array(getU8Encoder().encode(expo)),
  ]);
  return {
    programAddress: a.programAddress,
    accounts: [
      ...logAccounts(ctx),
      generateReadonlyAccount(a.globalConfigurationAddress),
      generateReadonlySignerAccount(ctx.getSigner("price-oracle").address),
      generateWritableAccount(address(ctx.fixture.addresses.perpAssetMap)),
    ],
    data: payload,
  };
};

export const initializeCollateralOp = async (
  ctx: LocalnetContextInternals
): Promise<void> => {
  const a = contextAddresses(ctx);
  const map = address(ctx.fixture.addresses.perpAssetMap);
  const risk = riskForDecimals(9);
  const nativeUpdatePayload = getStructEncoder([
    ["maxPerTraderBalance", getOptionToNullEncoder(getU64Encoder())],
    ["maxGlobalBalance", getOptionToNullEncoder(getU64Encoder())],
    ["minMarginDiscount", getOptionToNullEncoder(getU32Encoder())],
    ["maxMarginDiscount", getOptionToNullEncoder(getU32Encoder())],
    ["maxLiquidationDiscount", getOptionToNullEncoder(getU32Encoder())],
    ["minLiquidationSlippage", getOptionToNullEncoder(getU32Encoder())],
    ["maxLiquidationSize", getOptionToNullEncoder(getU64Encoder())],
    ["postLiquidationBuffer", getOptionToNullEncoder(getU64Encoder())],
    [
      "quoteLotCollateralShortfallBuffer",
      getOptionToNullEncoder(getU64Encoder()),
    ],
  ]).encode(risk);

  const ixs: SdkLocalnetInstruction[] = [
    {
      programAddress: a.programAddress,
      accounts: adminAccounts(ctx, true),
      data: concatBytes([DISCRIMINANTS.ENABLE_FEATURE, new Uint8Array([1])]),
    },
    {
      programAddress: a.programAddress,
      accounts: adminAccounts(ctx, true),
      data: concatBytes([DISCRIMINANTS.ENABLE_FEATURE, new Uint8Array([3])]),
    },
    {
      programAddress: a.programAddress,
      accounts: [...adminAccounts(ctx, true), generateReadonlyAccount(map)],
      data: concatBytes([
        DISCRIMINANTS.CONFIGURE_NATIVE_SOL,
        new Uint8Array(nativeUpdatePayload),
      ]),
    },
    {
      programAddress: a.programAddress,
      accounts: adminAccounts(ctx, true),
      data: new Uint8Array(DISCRIMINANTS.ACTIVATE_NATIVE_SOL),
    },
  ];
  await sendCollateral(ctx, ixs, "payer");
  await addCollateralOp(ctx, new CollateralConfig("cbBTC", 8, 100_000));
};

export const getCollateralAssetOp = (
  ctx: LocalnetContextInternals,
  symbol: string
): SpotCollateralAsset => {
  const key = address(ctx.fixture.addresses.perpAssetMap);
  const account = ctx.vm.getAccount(key);
  if (!account || !("data" in account)) {
    throw new CollateralError(
      "missing_asset",
      `collateral asset ${symbol} is not registered`
    );
  }
  const map = decodePerpAssetMap(Uint8Array.from(account.data));
  const found = map.spotCollaterals.find((asset) => asset.symbol === symbol);
  if (!found) {
    throw new CollateralError(
      "missing_asset",
      `collateral asset ${symbol} is not registered`
    );
  }
  return found;
};

export const addCollateralOp = async (
  ctx: LocalnetContextInternals,
  config: CollateralConfig
): Promise<Address> => {
  if (config.symbol === "SOL" || config.symbol === "USDC") {
    throw new CollateralError(
      "invalid",
      "SOL and USDC are reserved collateral symbols"
    );
  }
  try {
    getCollateralAssetOp(ctx, config.symbol);
    throw new CollateralError("invalid", "duplicate collateral symbol");
  } catch (error) {
    if (!(error instanceof CollateralError) || error.code !== "missing_asset") {
      throw error;
    }
  }
  let symbolBytes: Uint8Array;
  try {
    symbolBytes = encodeAdminSymbolBytes(config.symbol);
  } catch (error) {
    throw new CollateralError("invalid", "symbol must be 1..=16 ASCII bytes", {
      cause: error,
    });
  }
  const initial = spotCollateralPrice(config.priceUsd);
  const risk = riskForDecimals(config.decimals);
  if (ctx.fixture.mints.some((m) => m.name === config.symbol)) {
    throw new CollateralError("invalid", "duplicate collateral symbol");
  }

  const seed = `collateral-mint:${config.symbol}`;
  const mint = await ctx.addSigner(seed, 0n);
  const payer = ctx.getSigner("payer").address;
  const map = address(ctx.fixture.addresses.perpAssetMap);
  const a = contextAddresses(ctx);
  const base58 = getBase58Encoder();

  const riskPayload = getStructEncoder([
    ["maxPerTraderBalance", getU64Encoder()],
    ["maxGlobalBalance", getU64Encoder()],
    ["minMarginDiscount", getU32Encoder()],
    ["maxMarginDiscount", getU32Encoder()],
    ["maxLiquidationDiscount", getU32Encoder()],
    ["minLiquidationSlippage", getU32Encoder()],
    ["maxLiquidationSize", getU64Encoder()],
    ["postLiquidationBuffer", getU64Encoder()],
    ["quoteLotCollateralShortfallBuffer", getU64Encoder()],
  ]).encode(risk);

  const addSpotData = concatBytes([
    DISCRIMINANTS.ADD_SPOT_COLLATERAL,
    symbolBytes,
    new Uint8Array(base58.encode(mint)),
    new Uint8Array([0]), // Option<[u8; 16]>::None
    new Uint8Array(riskPayload),
  ]);

  await sendCollateral(
    ctx,
    [
      buildSystemCreateAccountIx({
        payer,
        newAccount: mint,
        lamports: ctx.vm.minimumBalanceForRentExemption(82n),
        space: 82,
        owner: SPL_TOKEN_PROGRAM_ADDRESS,
      }),
      buildSplInitializeMint2Ix(mint, config.decimals, payer),
      {
        programAddress: a.programAddress,
        accounts: [
          ...adminAccounts(ctx, false),
          generateWritableAccount(map),
          generateReadonlyAccount(mint),
        ],
        data: addSpotData,
      },
    ],
    "payer"
  );

  const asset = getCollateralAssetOp(ctx, config.symbol);
  const oracleBytes = new Uint8Array(
    base58.encode(ctx.getSigner("price-oracle").address)
  );
  const changeParamsData = concatBytes([
    DISCRIMINANTS.CHANGE_SPOT_ASSET_PARAMS,
    new Uint8Array(base58.encode(mint)),
    new Uint8Array([1]),
    oracleBytes,
    new Uint8Array([1, 3]), // Some(expo = 3)
    new Uint8Array([1]),
    new Uint8Array(getU64Encoder().encode(1_000_000n)), // Some(stale_threshold = 1_000_000)
    new Uint8Array([1, 10]), // Some(hard_stale_multiplier = 10)
  ]);

  const configureData = concatBytes([
    DISCRIMINANTS.CONFIGURE_SPOT_COLLATERAL,
    new Uint8Array(getU32Encoder().encode(asset.assetIndex)),
    new Uint8Array(9), // 9 x None updates
    new Uint8Array([1]),
    new Uint8Array(getBooleanEncoder().encode(true)), // Some(is_active = true)
  ]);

  await sendCollateral(
    ctx,
    [
      {
        programAddress: a.programAddress,
        accounts: [...adminAccounts(ctx, false), generateWritableAccount(map)],
        data: changeParamsData,
      },
    ],
    "payer"
  );
  await setCollateralPriceOp(ctx, config.symbol, Number(initial.value) / 1000);
  await sendCollateral(
    ctx,
    [
      {
        programAddress: a.programAddress,
        accounts: [...adminAccounts(ctx, false), generateWritableAccount(map)],
        data: configureData,
      },
    ],
    "payer"
  );

  ctx.fixture.mints.push({
    name: config.symbol,
    seed,
    pubkey: mint,
    decimals: config.decimals,
    role: "test collateral",
  });
  return mint;
};

export const setCollateralPriceOp = async (
  ctx: LocalnetContextInternals,
  symbol: string,
  priceUsd: number
): Promise<SentTransaction> => {
  const price =
    symbol === "SOL"
      ? collateralPrice(priceUsd)
      : spotCollateralPrice(priceUsd);
  if (symbol === "SOL") {
    const template = ctx.fixture.setupTransactions
      .find((t) => t.name === "oracleSetPrices")
      ?.instructions.find((i) => i.name === "updateOraclePrices");
    if (!template) {
      throw new CollateralError("invalid", "missing oracle setup");
    }
    const decoded = decodeFixtureInstruction(template);
    const ix: SdkLocalnetInstruction = {
      ...decoded,
      data: encodeOraclePriceUpdateData(
        ctx.nextFixtureOracleUpdateTimestamp(),
        [
          {
            symbol: "SOL",
            newExchangePerpPrice: null,
            newExchangeSpotPrice: price,
          },
        ]
      ),
    };
    return sendCollateral(ctx, [ix], "price-oracle");
  }
  const asset = getCollateralAssetOp(ctx, symbol);
  const ix = buildSetSpotAssetPriceIx(
    ctx,
    symbol,
    asset.assetIndex,
    price.value,
    price.expo
  );
  return sendCollateral(ctx, [ix], "price-oracle");
};

export const fundCollateralOp = async (
  ctx: LocalnetContextInternals,
  actor: FixtureActor,
  symbol: string,
  amount: bigint
): Promise<SentTransaction> => {
  if (amount <= 0n) {
    throw new CollateralError("invalid", "amount must be positive");
  }
  const owner = address(actor.pubkey);
  const payer = ctx.getSigner("payer").address;
  if (symbol === "USDC") {
    return sendCollateral(
      ctx,
      [
        buildSplMintToIx(
          ctx.fakeUsdcMint(),
          address(actor.fakeUsdcTokenAccount),
          payer,
          amount
        ),
      ],
      "payer"
    );
  }
  if (symbol === "SOL") {
    return sendCollateral(
      ctx,
      [buildSystemTransferIx(payer, owner, amount)],
      "payer"
    );
  }
  const asset = getCollateralAssetOp(ctx, symbol);
  const mint = asset.metadata.mintAddress;
  const ata = await getAssociatedTokenAccountAddress(owner, mint);
  const createAta = await buildCreateAtaIdempotentIx(payer, owner, mint);
  return sendCollateral(
    ctx,
    [createAta, buildSplMintToIx(mint, ata, payer, amount)],
    "payer"
  );
};

export const depositCollateralOp = async (
  ctx: LocalnetContextInternals,
  actor: FixtureActor,
  symbol: string,
  amount: bigint
): Promise<SentTransaction> => {
  if (amount <= 0n) {
    throw new CollateralError("invalid", "amount must be positive");
  }
  const a = contextAddresses(ctx);
  const owner = address(actor.pubkey) as Authority;
  const trader = address(actor.traderAccount) as TraderAddress;
  const payer = ctx.getSigner("payer").address as Authority;
  const gti = ctx.fixture.addresses.globalTraderIndex.map((k) =>
    address(k)
  ) as GlobalTraderIndexAddressArray;
  const atb = ctx.fixture.addresses.activeTraderBuffer.map((k) =>
    address(k)
  ) as ActiveTraderBufferAddressArray;

  if (symbol === "USDC") {
    const mint = ctx.phoenixCollateralMint() as MintAddress;
    const token = address(actor.phoenixTokenAccount) as TokenAccountAddress;
    const ember = buildEmberDepositIx({
      owner,
      inputMint: ctx.fakeUsdcMint() as MintAddress,
      outputMint: mint,
      inputTokenAccount: address(
        actor.fakeUsdcTokenAccount
      ) as TokenAccountAddress,
      outputTokenAccount: token,
      emberState: address(
        ctx.fixture.addresses.emberState
      ) as EmberStateAddress,
      emberVault: address(
        ctx.fixture.addresses.emberVault
      ) as EmberVaultAddress,
      amount,
    });
    const deposit = buildDepositFundsIx({
      ...a,
      trader: owner,
      traderAccount: trader,
      mint,
      globalVault: address(
        ctx.fixture.addresses.globalVault
      ) as GlobalVaultAddress,
      traderTokenAccount: token,
      globalTraderIndex: gti,
      activeTraderBuffer: atb,
      amount,
    });
    return sendCollateral(ctx, [ember, deposit], actor.seed);
  }

  if (symbol === "SOL") {
    const realloc = buildReallocTraderIx({
      ...a,
      payer,
      trader: owner,
      traderAccount: trader,
    });
    const transferSol = buildTransferSolIx({
      source: owner,
      destination: trader,
      lamports: amount,
    });
    const syncNative = buildSyncNativeIx({
      ...a,
      traderAccount: trader,
      globalTraderIndex: gti,
      activeTraderBuffer: atb,
    });
    return sendCollateral(ctx, [realloc, transferSol, syncNative], actor.seed);
  }

  const asset = getCollateralAssetOp(ctx, symbol);
  const mint = asset.metadata.mintAddress;
  const wallet = await getPhoenixTraderWalletAddress(trader, a.programAddress);
  const [source, destination, createCustodyAta] = await Promise.all([
    getAssociatedTokenAccountAddress(owner, mint),
    getAssociatedTokenAccountAddress(wallet, mint),
    buildCreateAtaIdempotentIx(payer, wallet, mint),
  ]);
  const syncAccounts: AccountMeta[] = [
    ...logAccounts(ctx),
    generateReadonlyAccount(a.globalConfigurationAddress),
    generateWritableAccount(address(ctx.fixture.addresses.perpAssetMap)),
    generateReadonlyAccount(mint),
    generateWritableAccount(trader),
    generateReadonlyAccount(destination),
  ];
  appendIndexes(ctx, syncAccounts);

  return sendCollateral(
    ctx,
    [
      buildReallocTraderIx({
        ...a,
        payer,
        trader: owner,
        traderAccount: trader,
      }),
      createCustodyAta,
      buildSplTransferIx(source, destination, owner, amount),
      {
        programAddress: a.programAddress,
        accounts: syncAccounts,
        data: new Uint8Array(DISCRIMINANTS.SYNC_SPOT),
      },
    ],
    actor.seed
  );
};

export const withdrawCollateralOp = async (
  ctx: LocalnetContextInternals,
  actor: FixtureActor,
  symbol: string,
  amount: bigint
): Promise<SentTransaction> => {
  if (amount <= 0n) {
    throw new CollateralError("invalid", "amount must be positive");
  }
  const a = contextAddresses(ctx);
  const owner = address(actor.pubkey) as Authority;
  const trader = address(actor.traderAccount) as TraderAddress;
  const map = address(
    ctx.fixture.addresses.perpAssetMap
  ) as PerpAssetMapAddress;
  const queue = address(
    ctx.fixture.addresses.withdrawQueue
  ) as WithdrawQueueAddress;
  const gti = ctx.fixture.addresses.globalTraderIndex.map((k) =>
    address(k)
  ) as GlobalTraderIndexAddressArray;
  const atb = ctx.fixture.addresses.activeTraderBuffer.map((k) =>
    address(k)
  ) as ActiveTraderBufferAddressArray;

  if (symbol === "USDC") {
    const ix = buildWithdrawFundsIx({
      ...a,
      trader: owner,
      traderAccount: trader,
      mint: ctx.phoenixCollateralMint() as MintAddress,
      perpAssetMap: map,
      globalVault: address(
        ctx.fixture.addresses.globalVault
      ) as GlobalVaultAddress,
      destinationTokenAccount: address(
        actor.phoenixTokenAccount
      ) as TokenAccountAddress,
      globalTraderIndex: gti,
      activeTraderBuffer: atb,
      withdrawQueue: queue,
      amount,
    });
    return sendCollateral(ctx, [ix], actor.seed);
  }

  if (symbol === "SOL") {
    const ix = buildWithdrawNativeSolIx({
      ...a,
      trader: owner,
      traderAccount: trader,
      perpAssetMap: map,
      destination: owner,
      withdrawQueue: queue,
      globalTraderIndex: gti,
      activeTraderBuffer: atb,
      action: { kind: "withoutExcess", lamports: amount },
    });
    return sendCollateral(ctx, [ix], actor.seed);
  }

  const asset = getCollateralAssetOp(ctx, symbol);
  const mint = asset.metadata.mintAddress;
  const wallet = await getPhoenixTraderWalletAddress(trader, a.programAddress);
  const [source, destination, createDestAta] = await Promise.all([
    getAssociatedTokenAccountAddress(wallet, mint),
    getAssociatedTokenAccountAddress(owner, mint),
    buildCreateAtaIdempotentIx(ctx.getSigner("payer").address, owner, mint),
  ]);
  const withdrawAccounts: AccountMeta[] = [
    ...logAccounts(ctx),
    generateWritableAccount(a.globalConfigurationAddress),
    generateReadonlySignerAccount(owner),
    generateWritableAccount(trader),
    generateWritableAccount(map),
    generateReadonlyAccount(mint),
    generateReadonlyAccount(wallet),
    generateWritableAccount(source),
    generateWritableAccount(destination),
    generateReadonlyAccount(SPL_TOKEN_PROGRAM_ADDRESS),
    generateWritableAccount(queue),
  ];
  appendIndexes(ctx, withdrawAccounts);
  const withdrawData = concatBytes([
    DISCRIMINANTS.WITHDRAW_SPOT,
    new Uint8Array([2]), // WithoutExcess
    new Uint8Array(getU64Encoder().encode(amount)),
  ]);
  return sendCollateral(
    ctx,
    [
      createDestAta,
      {
        programAddress: a.programAddress,
        accounts: withdrawAccounts,
        data: withdrawData,
      },
    ],
    actor.seed
  );
};
