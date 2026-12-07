import { AccountRole, address, type Address } from "@solana/kit";
import {
  decodeActiveTraderBuffer,
  decodeGlobalConfiguration,
  decodeGlobalTraderIndex,
  decodeOrderbook,
  decodePerpAssetMap,
  decodeTrader,
  getSpotCollateralAssetId,
  type GlobalConfiguration,
  type PerpAssetMetadata,
  type SpotCollateralMetadata,
} from "@/accounts";
import type { PhoenixInstructionAddresses } from "@/core/constants";
import {
  CommodityMarketState,
  ConfigError,
  ExchangeAdminBuilder,
  type AdminLeverageTiers,
  type AdminMarketFees,
  type AdminMarketStatus,
  type AdminRiskFactors,
  type MarketAccounts,
  type WithdrawalConfig,
  type WithdrawalRateLimits,
} from "@/core/ixBuilders/Admin";
import {
  buildLimitOrderMarginStateFromOrdersAtMark,
  NATIVE_SOL_ASSET_INDEX,
  type LimitOrderMarginInput,
  type MarketMarginInputs,
  type MarketParams,
  type SpotCollateralMarginInput,
  type SpotCollateralParams,
  type SubaccountMarginInputs,
} from "@/margin";
import { getPhoenixSplineCollectionAddress } from "@/pdas";
import type {
  GlobalConfigurationAddress,
  LogAuthorityAddress,
  PhoenixProgramAddress,
} from "@/primitives";
import { pow10 } from "@/units";
import { buildSetSpotAssetPriceIx } from "./collateralOps";
import { LocalnetConfigError, LocalnetTransactionError } from "./errors";
import {
  decodeFixtureInstruction,
  type FixtureActor,
  type FixtureOraclePriceUpdate,
  type FixturePrice,
} from "./fixture";
import { encodeOraclePriceUpdateData } from "./instructions";
import type { SdkLocalnetInstruction, SentTransaction } from "./transactions";
import {
  LocalnetMetadata,
  LocalnetPortfolio,
  TICKS_UPPER_BOUND,
  type CommodityMetadata,
  type LocalnetContextInternals,
  type LocalnetMarketMetadata,
  type LocalnetMarketStatusName,
} from "./types";

const MAX_U64 = 0xffff_ffff_ffff_ffffn;

const configAddresses = (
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

const readAccountBytes = (
  ctx: LocalnetContextInternals,
  key: Address
): Uint8Array => {
  const account = ctx.vm.getAccount(key);
  if (!account || !("data" in account)) {
    throw new LocalnetConfigError(
      "missing_account",
      `account ${key} is not present in LiteSVM`
    );
  }
  return Uint8Array.from(account.data);
};

const readGlobalConfig = (
  ctx: LocalnetContextInternals
): GlobalConfiguration => {
  const key = configAddresses(ctx).globalConfigurationAddress;
  return decodeGlobalConfiguration(readAccountBytes(ctx, key));
};

const adminBuilder = (
  ctx: LocalnetContextInternals,
  authority: Address
): ExchangeAdminBuilder =>
  ExchangeAdminBuilder.withAddresses(authority, configAddresses(ctx));

const buildConfigInstruction = <T>(build: () => T): T => {
  try {
    return build();
  } catch (error) {
    if (error instanceof ConfigError) {
      throw new LocalnetConfigError("instruction", error.message, {
        cause: error,
      });
    }
    throw error;
  }
};

const configMarketAccounts = (
  ctx: LocalnetContextInternals,
  symbol: string
): MarketAccounts => {
  const global = readGlobalConfig(ctx);
  const map = decodePerpAssetMap(readAccountBytes(ctx, global.perpAssetMapKey));
  const entry = map.metadata.entries.find((e) => e.key === symbol);
  if (!entry) {
    throw new LocalnetConfigError(
      "missing_market",
      `market ${symbol} is not present in the exchange`
    );
  }
  return {
    perpAssetMap: global.perpAssetMapKey,
    orderbook: entry.value.staticMarketParams.marketAccount,
  };
};

const sendConfiguration = async (
  ctx: LocalnetContextInternals,
  ix: SdkLocalnetInstruction
): Promise<SentTransaction> => {
  for (const meta of ix.accounts) {
    if (
      (meta.role === AccountRole.READONLY_SIGNER ||
        meta.role === AccountRole.WRITABLE_SIGNER) &&
      !ctx.hasSigner(meta.address)
    ) {
      throw new LocalnetConfigError(
        "missing_signer",
        `test signer ${meta.address} is not registered in the context`
      );
    }
  }
  try {
    return await ctx.trySendAs([ix], "payer");
  } catch (error) {
    if (error instanceof LocalnetTransactionError) {
      throw LocalnetConfigError.fromTransaction(error);
    }
    throw error;
  }
};

export const setMarketFeesOp = async (
  ctx: LocalnetContextInternals,
  symbol: string,
  fees: AdminMarketFees
): Promise<SentTransaction> => {
  const global = readGlobalConfig(ctx);
  const market = configMarketAccounts(ctx, symbol);
  const ix = buildConfigInstruction(() =>
    adminBuilder(
      ctx,
      global.currentAuthorities.marketAuthority
    ).updateMarketFees(market.orderbook, fees)
  );
  const result = await sendConfiguration(ctx, ix);
  const orderbook = decodeOrderbook(readAccountBytes(ctx, market.orderbook));
  const fixtureMarket = ctx.fixture.markets.find((m) => m.symbol === symbol);
  if (fixtureMarket) {
    fixtureMarket.defaultTakerFeeMicro = orderbook.header.defaultTakerFeeMicro;
    fixtureMarket.defaultMakerFeeMicro = orderbook.header.defaultMakerFeeMicro;
  }
  return result;
};

export const setMarketStatusOp = async (
  ctx: LocalnetContextInternals,
  symbol: string,
  status: AdminMarketStatus
): Promise<SentTransaction> => {
  const global = readGlobalConfig(ctx);
  const ix = buildConfigInstruction(() =>
    adminBuilder(
      ctx,
      global.currentAuthorities.marketAuthority
    ).setMarketStatus(configMarketAccounts(ctx, symbol), status)
  );
  return sendConfiguration(ctx, ix);
};

export const setLeverageTiersOp = async (
  ctx: LocalnetContextInternals,
  symbol: string,
  tiers: AdminLeverageTiers
): Promise<SentTransaction> => {
  const global = readGlobalConfig(ctx);
  const ix = buildConfigInstruction(() =>
    adminBuilder(
      ctx,
      global.currentAuthorities.riskAuthority
    ).updateLeverageTiers(global.perpAssetMapKey, symbol, tiers)
  );
  return sendConfiguration(ctx, ix);
};

export const setIsolatedOnlyOp = async (
  ctx: LocalnetContextInternals,
  symbol: string,
  isolatedOnly: boolean
): Promise<SentTransaction> => {
  const global = readGlobalConfig(ctx);
  const ix = buildConfigInstruction(() =>
    adminBuilder(
      ctx,
      global.currentAuthorities.riskAuthority
    ).updateIsolatedOnly(global.perpAssetMapKey, symbol, isolatedOnly)
  );
  return sendConfiguration(ctx, ix);
};

export const setOpenInterestCapOp = async (
  ctx: LocalnetContextInternals,
  symbol: string,
  baseLots: bigint
): Promise<SentTransaction> => {
  const global = readGlobalConfig(ctx);
  const ix = buildConfigInstruction(() =>
    adminBuilder(
      ctx,
      global.currentAuthorities.riskAuthority
    ).updateOpenInterestCap(global.perpAssetMapKey, symbol, baseLots)
  );
  return sendConfiguration(ctx, ix);
};

export const setRiskFactorsOp = async (
  ctx: LocalnetContextInternals,
  symbol: string,
  factors: AdminRiskFactors
): Promise<SentTransaction> => {
  const global = readGlobalConfig(ctx);
  const ix = buildConfigInstruction(() =>
    adminBuilder(
      ctx,
      global.currentAuthorities.riskAuthority
    ).updateRiskFactors(global.perpAssetMapKey, symbol, factors)
  );
  return sendConfiguration(ctx, ix);
};

export const setWithdrawalParametersOp = async (
  ctx: LocalnetContextInternals,
  config: WithdrawalConfig
): Promise<SentTransaction> => {
  const global = readGlobalConfig(ctx);
  const ix = buildConfigInstruction(() =>
    adminBuilder(
      ctx,
      global.currentAuthorities.riskAuthority
    ).updateWithdrawalParameters(global.withdrawQueueKey, config)
  );
  return sendConfiguration(ctx, ix);
};

export const setWithdrawalRateLimitsOp = async (
  ctx: LocalnetContextInternals,
  limits: WithdrawalRateLimits
): Promise<SentTransaction> => {
  const global = readGlobalConfig(ctx);
  const ix = buildConfigInstruction(() =>
    adminBuilder(
      ctx,
      global.currentAuthorities.rootAuthority
    ).updateWithdrawalRateLimits(global.withdrawQueueKey, limits)
  );
  return sendConfiguration(ctx, ix);
};

const ticksToFixturePrice = (
  ticks: bigint,
  tickSize: bigint,
  baseLotDecimals: number,
  quoteDecimals: number
): FixturePrice => {
  let raw = ticks * tickSize;
  let expo = quoteDecimals;
  if (baseLotDecimals >= 0) {
    raw *= pow10(baseLotDecimals);
  } else {
    expo += Math.abs(baseLotDecimals);
  }
  while (expo > 0 && raw % 10n === 0n) {
    raw /= 10n;
    expo -= 1;
  }
  if (raw > MAX_U64 || expo > 255) {
    throw new LocalnetConfigError(
      "metadata_out_of_range",
      "on-chain oracle price cannot be represented as FixturePrice"
    );
  }
  return { value: raw, expo };
};

const rawSpotIndexPrice = (
  meta: PerpAssetMetadata,
  currentSlot: bigint
): { median: bigint; fresh: boolean } => {
  const mark = meta.oraclePrice.markPrice;
  const spot = mark.spotPriceComponent;
  const validSamples = spot.lastExchangeSpotPrice.filter((sample, idx) => {
    const oracle = mark.oracleData[idx];
    return (
      oracle !== undefined &&
      oracle.divergenceScore === 0 &&
      sample.ticks !== 0n
    );
  });
  let prices = validSamples
    .filter((sample) => sample.slot + spot.staleThreshold >= currentSlot)
    .map((sample) => sample.ticks);
  const fresh =
    prices.length > 0 &&
    prices.length >= mark.oracleParameters.minOracleResponses;
  if (!fresh) {
    prices = validSamples.map((sample) => sample.ticks);
  }
  prices.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  if (prices.length === 0) {
    return { median: 0n, fresh };
  }
  const mid = Math.floor(prices.length / 2);
  const median =
    prices.length % 2 === 0
      ? (prices[mid - 1] + prices[mid]) / 2n
      : prices[mid];
  return { median, fresh };
};

const clampBigInt = (val: bigint, min: bigint, max: bigint): bigint =>
  val < min ? min : val > max ? max : val;

export const computeIndexPrice = (
  meta: PerpAssetMetadata,
  currentSlot: bigint
): { ticks: bigint; fresh: boolean } => {
  const { median, fresh } = rawSpotIndexPrice(meta, currentSlot);
  const flags = meta.assetFlags;
  if (
    flags.isCommodity &&
    flags.isCommoditiesAfterHours &&
    meta.lastKnownIndexPrice !== null
  ) {
    const baseline = meta.lastKnownIndexPrice;
    const radius = meta.commoditiesAfterHoursRadius;
    const low = baseline > radius ? baseline - radius : 0n;
    const high =
      baseline + radius > TICKS_UPPER_BOUND
        ? TICKS_UPPER_BOUND
        : baseline + radius;
    return { ticks: clampBigInt(median, low, high), fresh };
  }
  return { ticks: median, fresh };
};

const validateCollateralFreshness = (
  symbol: string,
  meta: SpotCollateralMetadata,
  freshIndexPrices: ReadonlyMap<number, boolean>,
  slot: bigint
): void => {
  if (!meta.isActive) {
    return;
  }
  const assetId = getSpotCollateralAssetId(meta);
  const fresh =
    assetId !== null
      ? (freshIndexPrices.get(assetId) ?? false)
      : meta.oraclePrice !== null &&
        meta.oraclePrice.ticks !== 0n &&
        meta.oraclePrice.tickSize !== 0n &&
        meta.oraclePrice.staleThresholdSlots > 0n &&
        (slot >= meta.oraclePrice.lastUpdateSlot
          ? slot - meta.oraclePrice.lastUpdateSlot <=
            meta.oraclePrice.staleThresholdSlots
          : true);
  if (!fresh) {
    throw LocalnetConfigError.staleCollateralPrice(symbol, slot);
  }
};

const decodeMarketStatusName = (code: number): LocalnetMarketStatusName => {
  switch (code) {
    case 0:
      return "Uninitialized";
    case 1:
      return "Active";
    case 2:
      return "PostOnly";
    case 3:
      return "Paused";
    case 4:
      return "Closed";
    case 5:
      return "Tombstoned";
    default:
      throw new LocalnetConfigError(
        "invalid_market_status",
        `invalid on-chain market status ${code}`
      );
  }
};

export const readLocalnetMetadata = async (
  ctx: LocalnetContextInternals,
  validateCollateral: boolean
): Promise<LocalnetMetadata> => {
  const global = readGlobalConfig(ctx);
  const addresses = configAddresses(ctx);
  const map = decodePerpAssetMap(readAccountBytes(ctx, global.perpAssetMapKey));
  const slot = ctx.vm.getClock().slot;

  const markets = new Map<string, LocalnetMarketMetadata>();
  const commodities = new Map<string, CommodityMetadata>();
  const freshIndexPrices = new Map<number, boolean>();
  const symbolByAssetId = new Map<number, string>();

  for (const { key: symbol, value: meta } of map.metadata.entries) {
    const params = meta.staticMarketParams;
    const risk = meta.riskParams;
    const funding = meta.fundingAccumulator;
    const orderbook = decodeOrderbook(
      readAccountBytes(ctx, params.marketAccount)
    );
    const marketStatus = decodeMarketStatusName(orderbook.header.marketStatus);
    const splinePubkey = await getPhoenixSplineCollectionAddress(
      params.marketAccount,
      addresses.programAddress
    );

    const flags = meta.assetFlags;
    if (flags.isCommodity) {
      const index = meta.lastKnownIndexPrice;
      const radius = meta.commoditiesAfterHoursRadius;
      const band: readonly [bigint, bigint] | null =
        flags.isCommoditiesAfterHours && index !== null
          ? [
              index > radius ? index - radius : 0n,
              index + radius > TICKS_UPPER_BOUND
                ? TICKS_UPPER_BOUND
                : index + radius,
            ]
          : null;
      commodities.set(symbol, {
        state: flags.isCommoditiesAfterHours
          ? CommodityMarketState.AfterHours
          : flags.isCommoditiesReopen
            ? CommodityMarketState.Reopen
            : CommodityMarketState.Active,
        afterHoursRadiusBps: BigInt(meta.commoditiesAfterHoursRadiusBps),
        lastKnownIndexPriceTicks: index,
        lastIndexExpiryTimestamp: meta.lastIndexExpiryTimestamp,
        executionBandTicks: band,
      });
    }

    const markPriceTicks =
      meta.finalizedMarkPrice !== 0n
        ? meta.finalizedMarkPrice
        : meta.oraclePrice.markPrice.price.ticks;
    const { ticks: indexPriceTicks, fresh } = computeIndexPrice(meta, slot);
    freshIndexPrices.set(params.assetId, fresh);
    symbolByAssetId.set(params.assetId, symbol);

    const marginParams: MarketParams = {
      symbol,
      assetId: params.assetId,
      markPriceTicks: markPriceTicks.toString(),
      indexPriceTicks: indexPriceTicks.toString(),
      tickSize: params.tickSize.toString(),
      baseLotDecimals: params.baseLotDecimals,
      leverageTiers: risk.leverageTiers.map((tier) => ({
        upperBoundSize: tier.upperBoundSize.toString(),
        maxLeverage: tier.maxLeverage.toString(),
        limitOrderRiskFactorBps: tier.limitOrderRiskFactor.toString(),
      })),
      riskFactors: {
        maintenanceMarginFactorBps: String(risk.riskFactors[0] ?? 0),
        backstopMarginFactorBps: String(risk.riskFactors[1] ?? 0),
        highRiskMarginFactorBps: String(risk.riskFactors[2] ?? 0),
      },
      cancelOrderRiskFactorBps: String(risk.cancelOrderRiskFactor),
      upnlRiskFactor: risk.upnlRiskFactor.toString(),
      upnlRiskFactorForWithdrawals:
        risk.upnlRiskFactorForWithdrawals.toString(),
      isolatedOnly: risk.isolatedOnly !== 0,
    };

    markets.set(symbol, {
      symbol,
      assetId: params.assetId,
      marketStatus,
      marketPubkey: params.marketAccount,
      splinePubkey,
      tickSize: params.tickSize,
      baseLotDecimals: params.baseLotDecimals,
      markPriceTicks,
      indexPriceTicks,
      cumulativeFundingRate: funding.cumulativeFundingRate,
      takerFeeMicro: orderbook.header.defaultTakerFeeMicro,
      makerFeeMicro: orderbook.header.defaultMakerFeeMicro,
      takerFee: orderbook.header.defaultTakerFeeMicro / 1_000_000,
      makerFee: orderbook.header.defaultMakerFeeMicro / 1_000_000,
      leverageTiers: risk.leverageTiers.map((t) => ({
        upperBoundSize: t.upperBoundSize,
        maxLeverage: t.maxLeverage,
        limitOrderRiskFactorBps: t.limitOrderRiskFactor,
      })),
      riskFactors: {
        maintenanceBps: risk.riskFactors[0] ?? 0,
        backstopBps: risk.riskFactors[1] ?? 0,
        highRiskBps: risk.riskFactors[2] ?? 0,
        cancelOrderBps: risk.cancelOrderRiskFactor,
        upnlBps: Number(risk.upnlRiskFactor),
        upnlForWithdrawalsBps: Number(risk.upnlRiskFactorForWithdrawals),
      },
      fundingIntervalSeconds: Number(funding.fundingIntervalSeconds),
      fundingPeriodSeconds: Number(funding.fundingPeriodSeconds),
      maxFundingRatePerInterval: funding.maxFundingRate,
      openInterestCapBaseLots: meta.openInterestParams.openInterestCap,
      maxLiquidationSizeBaseLots: risk.maxLiquidationSize,
      isolatedOnly: risk.isolatedOnly !== 0,
      marginParams,
    });
  }

  if (validateCollateral) {
    validateCollateralFreshness(
      "SOL",
      global.nativeSolSpotMetadata,
      freshIndexPrices,
      slot
    );
  }
  const spotCollateralParams: SpotCollateralParams[] = [];
  const pushSpotCollateral = (
    assetIndex: number,
    symbol: string,
    meta: SpotCollateralMetadata
  ): void => {
    if (!meta.isActive) {
      return;
    }
    const perpAssetId = getSpotCollateralAssetId(meta);
    if (perpAssetId !== null) {
      const perpSymbol = symbolByAssetId.get(perpAssetId);
      if (!perpSymbol) {
        throw new LocalnetConfigError(
          "collateral_metadata",
          `missing perp market for collateral ${symbol} (assetId ${perpAssetId})`
        );
      }
      spotCollateralParams.push({
        assetIndex,
        symbol,
        perpSymbol,
        decimals: meta.decimals,
        maxPerTraderBalance: meta.maxPerTraderBalance,
        maxGlobalBalance: meta.maxGlobalBalance,
        currGlobalBalance: meta.currGlobalBalance,
        minMarginDiscountBps: meta.minMarginDiscountBps,
        maxMarginDiscountBps: meta.maxMarginDiscountBps,
      });
    } else if (meta.oraclePrice !== null && meta.oraclePrice.tickSize !== 0n) {
      spotCollateralParams.push({
        assetIndex,
        symbol,
        oraclePrice: {
          ticks: meta.oraclePrice.ticks,
          tickSize: meta.oraclePrice.tickSize,
          baseLotDecimals: meta.oraclePrice.baseLotDecimals,
        },
        decimals: meta.decimals,
        maxPerTraderBalance: meta.maxPerTraderBalance,
        maxGlobalBalance: meta.maxGlobalBalance,
        currGlobalBalance: meta.currGlobalBalance,
        minMarginDiscountBps: meta.minMarginDiscountBps,
        maxMarginDiscountBps: meta.maxMarginDiscountBps,
      });
    }
  };

  pushSpotCollateral(
    NATIVE_SOL_ASSET_INDEX,
    "SOL",
    global.nativeSolSpotMetadata
  );
  for (const asset of map.spotCollaterals) {
    if (validateCollateral) {
      validateCollateralFreshness(
        asset.symbol,
        asset.metadata,
        freshIndexPrices,
        slot
      );
    }
    pushSpotCollateral(asset.assetIndex, asset.symbol, asset.metadata);
  }

  return new LocalnetMetadata({
    keys: {
      programId: addresses.programAddress,
      globalConfig: addresses.globalConfigurationAddress,
      currentAuthorities: {
        rootAuthority: global.currentAuthorities.rootAuthority,
        riskAuthority: global.currentAuthorities.riskAuthority,
        marketAuthority: global.currentAuthorities.marketAuthority,
        oracleAuthority: global.currentAuthorities.oracleAuthority,
      },
      pendingAuthorities: {
        rootAuthority: global.pendingAuthorities.rootAuthority,
        riskAuthority: global.pendingAuthorities.riskAuthority,
        marketAuthority: global.pendingAuthorities.marketAuthority,
        oracleAuthority: global.pendingAuthorities.oracleAuthority,
      },
      canonicalMint: global.canonicalTokenMintKey,
      globalVault: global.globalVaultKey,
      perpAssetMap: global.perpAssetMapKey,
      globalTraderIndex: ctx.fixture.addresses.globalTraderIndex.map((k) =>
        address(k)
      ),
      activeTraderBuffer: ctx.fixture.addresses.activeTraderBuffer.map((k) =>
        address(k)
      ),
      withdrawQueue: global.withdrawQueueKey,
    },
    markets,
    spotCollateralParams,
    commodities,
    slot,
  });
};

export const refreshAllLocalnetPrices = async (
  ctx: LocalnetContextInternals
): Promise<SentTransaction> => {
  const global = readGlobalConfig(ctx);
  const map = decodePerpAssetMap(readAccountBytes(ctx, global.perpAssetMapKey));
  const slot = ctx.vm.getClock().slot;

  const perpUpdates: FixtureOraclePriceUpdate[] = [];
  for (const { key: symbol, value: meta } of map.metadata.entries) {
    const params = meta.staticMarketParams;
    const { median: spotTicks } = rawSpotIndexPrice(meta, slot);
    if (spotTicks === 0n) {
      continue;
    }
    const spotPrice = ticksToFixturePrice(
      spotTicks,
      params.tickSize,
      params.baseLotDecimals,
      global.quoteDecimals
    );
    const markTicks = meta.oraclePrice.markPrice.price.ticks;
    const markPrice =
      markTicks !== 0n
        ? ticksToFixturePrice(
            markTicks,
            params.tickSize,
            params.baseLotDecimals,
            global.quoteDecimals
          )
        : null;
    perpUpdates.push({
      symbol,
      newExchangePerpPrice: markPrice,
      newExchangeSpotPrice: spotPrice,
    });
  }

  const ixs: SdkLocalnetInstruction[] = [];
  if (perpUpdates.length > 0) {
    const template = [
      ...ctx.fixture.setupTransactions,
      ...ctx.fixture.actionTemplates,
    ]
      .find((t) => t.name === "oracleSetPrices")
      ?.instructions.find((i) => i.name === "updateOraclePrices");
    if (!template) {
      throw new LocalnetConfigError(
        "missing_instruction",
        "missing setup instruction updateOraclePrices"
      );
    }
    const decoded = decodeFixtureInstruction(template);
    ixs.push({
      ...decoded,
      data: encodeOraclePriceUpdateData(
        ctx.nextFixtureOracleUpdateTimestamp(),
        perpUpdates
      ),
    });
  }

  for (const asset of map.spotCollaterals) {
    if (
      !asset.metadata.isActive ||
      getSpotCollateralAssetId(asset.metadata) !== null
    ) {
      continue;
    }
    const price = asset.metadata.oraclePrice;
    if (!price || price.ticks === 0n || price.tickSize === 0n) {
      continue;
    }
    ixs.push(
      buildSetSpotAssetPriceIx(
        ctx,
        asset.symbol,
        asset.assetIndex,
        price.ticks,
        price.priceExpo
      )
    );
  }

  if (ixs.length === 0) {
    throw new LocalnetConfigError(
      "missing_instruction",
      "no active oracle prices to refresh"
    );
  }

  try {
    return await ctx.trySendAs(ixs, "price-oracle");
  } catch (error) {
    if (error instanceof LocalnetTransactionError) {
      throw LocalnetConfigError.fromTransaction(error);
    }
    throw error;
  }
};

export const buildLocalnetPortfolio = (
  ctx: LocalnetContextInternals,
  actor: FixtureActor,
  metadata: LocalnetMetadata
): LocalnetPortfolio => {
  const traderKey = address(actor.traderAccount);
  const trader = decodeTrader(readAccountBytes(ctx, traderKey));
  const gti = decodeGlobalTraderIndex(
    metadata.keys.globalTraderIndex.map((k) => readAccountBytes(ctx, k))
  );
  const atb = decodeActiveTraderBuffer(
    metadata.keys.activeTraderBuffer.map((k) => readAccountBytes(ctx, k))
  );
  const gtiEntry = gti.entries.find((e) => e.trader === traderKey);
  const traderNodeId = gtiEntry?.nodeIndex ?? null;
  const quoteLotCollateral = (gtiEntry?.state ?? trader.state)
    .quoteLotCollateral;

  const lockedEntry =
    traderNodeId !== null
      ? atb.entries.find(
          (e) =>
            e.id.traderId === traderNodeId && e.value.kind === "lockedDeposit"
        )
      : undefined;
  const lockedDeposit =
    lockedEntry && lockedEntry.value.kind === "lockedDeposit"
      ? lockedEntry.value.value
      : trader.lockedDeposit;
  const lockedRemaining =
    lockedDeposit &&
    lockedDeposit.lockedQuoteLots > lockedDeposit.consumedQuoteLots
      ? lockedDeposit.lockedQuoteLots - lockedDeposit.consumedQuoteLots
      : 0n;

  const marketByAssetId = new Map<number, LocalnetMarketMetadata>();
  for (const m of metadata.markets.values()) {
    marketByAssetId.set(m.assetId, m);
  }

  const marketInputsBySymbol = new Map<string, MarketMarginInputs>();

  const addPosition = (
    assetId: number,
    pos: {
      baseLotPosition: bigint;
      virtualQuoteLotPosition: bigint;
      cumulativeFundingSnapshot: bigint;
      accumulatedFundingForActivePosition: bigint;
    }
  ): void => {
    const market = marketByAssetId.get(assetId);
    if (!market) {
      throw new LocalnetConfigError(
        "missing_market",
        `market asset_id:${assetId} is not present in the exchange`
      );
    }
    const unsettledFunding =
      -(market.cumulativeFundingRate - pos.cumulativeFundingSnapshot) *
      pos.baseLotPosition;
    const absBase =
      pos.baseLotPosition < 0n ? -pos.baseLotPosition : pos.baseLotPosition;
    const absQuote =
      pos.virtualQuoteLotPosition < 0n
        ? -pos.virtualQuoteLotPosition
        : pos.virtualQuoteLotPosition;
    const entryPriceTicks =
      absBase > 0n && market.tickSize > 0n
        ? absQuote / (absBase * market.tickSize)
        : 0n;
    marketInputsBySymbol.set(market.symbol, {
      symbol: market.symbol,
      position: {
        basePositionLots: pos.baseLotPosition.toString(),
        virtualQuotePositionLots: pos.virtualQuoteLotPosition.toString(),
        entryPriceTicks: entryPriceTicks.toString(),
        unsettledFundingQuoteLots: unsettledFunding.toString(),
        accumulatedFundingQuoteLots:
          pos.accumulatedFundingForActivePosition.toString(),
      },
    });
  };

  if (traderNodeId !== null) {
    for (const entry of atb.entries) {
      if (
        entry.id.traderId !== traderNodeId ||
        entry.value.kind !== "position"
      ) {
        continue;
      }
      const active = entry.value.value;
      const hasOpenOrders =
        active.askOrdersHead !== null || active.bidOrdersHead !== null;
      if (active.position.baseLotPosition !== 0n || hasOpenOrders) {
        addPosition(entry.id.assetId, active.position);
      }
    }

    for (const market of metadata.markets.values()) {
      const book = decodeOrderbook(readAccountBytes(ctx, market.marketPubkey));
      const limitOrders: LimitOrderMarginInput[] = [];
      for (const [side, entries] of [
        ["bid", book.bids],
        ["ask", book.asks],
      ] as const) {
        for (const entry of entries) {
          if (entry.order.traderPositionId.traderId !== traderNodeId) {
            continue;
          }
          limitOrders.push({
            orderSequenceNumber: entry.orderId.orderSequenceNumber.toString(),
            side,
            priceTicks: entry.orderId.priceInTicks.toString(),
            sizeRemainingLots: entry.order.numBaseLotsRemaining.toString(),
            initialSizeLots: entry.order.initialTradeSize.toString(),
            reduceOnly: entry.order.reduceOnly,
            isStopLoss: entry.order.isStopLoss,
            isStopLossDirection: entry.order.isStopLossDirection,
          });
        }
      }
      if (limitOrders.length > 0) {
        const existing = marketInputsBySymbol.get(market.symbol);
        const basePos = existing?.position
          ? BigInt(existing.position.basePositionLots)
          : 0n;
        const limitOrderMargin = buildLimitOrderMarginStateFromOrdersAtMark(
          limitOrders,
          basePos,
          market.markPriceTicks
        );
        marketInputsBySymbol.set(market.symbol, {
          symbol: market.symbol,
          ...(existing?.position ? { position: existing.position } : {}),
          limitOrderMargin,
          limitOrders,
        });
      }
    }
  } else {
    for (const entry of trader.positions.entries) {
      if (entry.value.baseLotPosition !== 0n) {
        addPosition(Number(entry.key), entry.value);
      }
    }
  }

  // Spot collaterals: prefer active trader buffer balances when hot, falling back to trader header.
  const spotBalances = new Map<number, bigint>();
  for (const balance of trader.spotCollaterals) {
    spotBalances.set(balance.assetIndex, balance.balance);
  }
  if (traderNodeId !== null) {
    for (const entry of atb.entries) {
      if (
        entry.id.traderId === traderNodeId &&
        entry.value.kind === "spotCollateral"
      ) {
        spotBalances.set(
          entry.value.value.assetIndex,
          entry.value.value.balance
        );
      }
    }
  }

  const spotCollaterals: SpotCollateralMarginInput[] = [];
  for (const [assetIndex, balance] of spotBalances.entries()) {
    if (balance === 0n) {
      continue;
    }
    const params = metadata.spotCollateralParams.find(
      (p) => p.assetIndex === assetIndex
    );
    if (!params) {
      throw new LocalnetConfigError(
        "collateral_metadata",
        `missing spot collateral metadata for asset index ${assetIndex}`
      );
    }
    if (params.perpSymbol !== undefined) {
      const market = metadata.getMarket(params.perpSymbol);
      if (!market) {
        throw new LocalnetConfigError(
          "missing_market",
          `missing perp market ${params.perpSymbol} for collateral ${params.symbol}`
        );
      }
      spotCollaterals.push({
        assetIndex,
        symbol: params.symbol,
        balance: balance.toString(),
        decimals: params.decimals,
        pricingMarketSymbol: params.perpSymbol,
        indexPriceTicks: market.indexPriceTicks.toString(),
        maxGlobalBalance: params.maxGlobalBalance.toString(),
        minMarginDiscountBps: params.minMarginDiscountBps,
        maxMarginDiscountBps: params.maxMarginDiscountBps,
      });
    } else if (params.oraclePrice !== undefined) {
      spotCollaterals.push({
        assetIndex,
        symbol: params.symbol,
        balance: balance.toString(),
        decimals: params.decimals,
        oraclePrice: {
          ticks: params.oraclePrice.ticks.toString(),
          tickSize: params.oraclePrice.tickSize.toString(),
          baseLotDecimals: params.oraclePrice.baseLotDecimals,
        },
        maxGlobalBalance: params.maxGlobalBalance.toString(),
        minMarginDiscountBps: params.minMarginDiscountBps,
        maxMarginDiscountBps: params.maxMarginDiscountBps,
      });
    }
  }

  const inputs: SubaccountMarginInputs = {
    subaccountIndex: trader.traderSubaccountIndex,
    collateralBalanceQuoteLots: quoteLotCollateral.toString(),
    ...(lockedDeposit && lockedRemaining > 0n
      ? {
          lockedDeposit: {
            lockedQuoteLots: lockedDeposit.lockedQuoteLots.toString(),
            consumedQuoteLots: lockedDeposit.consumedQuoteLots.toString(),
          },
        }
      : {}),
    markets: Array.from(marketInputsBySymbol.values()),
    ...(spotCollaterals.length > 0 ? { spotCollaterals } : {}),
  };

  return new LocalnetPortfolio({
    authority: address(actor.pubkey),
    traderPdaIndex: trader.traderPdaIndex,
    subaccountIndex: trader.traderSubaccountIndex,
    inputs,
  });
};
