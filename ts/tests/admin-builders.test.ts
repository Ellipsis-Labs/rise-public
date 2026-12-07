import { AccountRole, address, getBase58Encoder } from "@solana/kit";
import { describe, expect, it } from "vitest";
import {
  AdminMarketStatus,
  CommodityMarketState,
  ConfigError,
  DEFAULT_EXCHANGE_CONFIG,
  DEFAULT_LEVERAGE_TIERS,
  ExchangeAdminBuilder,
  ORDERBOOK_ACCOUNT_LEN,
  PERP_ASSET_MAP_ACCOUNT_LEN,
  WITHDRAW_QUEUE_ACCOUNT_LEN,
  buildExecuteConditionalOrdersIx,
  buildPingConditionalOrdersIx,
  createEquityMarketConfigBuilder,
  createExchangeConfigBuilder,
  createMarketConfigBuilder,
  createOilMarketConfigBuilder,
  encodeAdminSymbolBytes,
  getPhoenixActiveTraderBufferAddress,
  getPhoenixConditionalOrdersAddress,
  getPhoenixGlobalTraderIndexAddress,
  getPhoenixPermissionAddress,
  getPhoenixProgramAddress,
  getPhoenixSplineCollectionAddress,
  getPhoenixTraderAddress,
  getPhoenixTraderSubaccountAddress,
  withMarketOracles,
  Direction,
} from "../src";
import type {
  ActiveTraderBufferAddressArray,
  AdminMarketFees,
  Authority,
  GlobalTraderIndexAddressArray,
  MarketAddress,
  PerpAssetMapAddress,
  TraderAddress,
} from "../src";

const AUTH = address("11111111111111111111111111111112");
const MINT = address("11111111111111111111111111111113");
const MAP = address("11111111111111111111111111111114");
const QUEUE = address("11111111111111111111111111111115");
const BOOK = address("11111111111111111111111111111116");
const TRADER = address("11111111111111111111111111111117");
const USER = address("11111111111111111111111111111118");

describe("ExchangeAdminBuilder and admin config validation", () => {
  it("exports exact account allocation lengths matching on-chain layouts", () => {
    expect(ORDERBOOK_ACCOUNT_LEN).toBe(1_185_216);
    expect(PERP_ASSET_MAP_ACCOUNT_LEN).toBe(1_622_064);
    expect(WITHDRAW_QUEUE_ACCOUNT_LEN).toBe(213_136);
  });

  it("validates symbol encoding rules", () => {
    const encoded = encodeAdminSymbolBytes("SOL");
    expect(encoded.length).toBe(16);
    expect(encoded.slice(0, 3)).toEqual(new Uint8Array([83, 79, 76]));
    expect(encoded.slice(3)).toEqual(new Uint8Array(13));

    expect(() => encodeAdminSymbolBytes("")).toThrow(ConfigError);
    expect(() => encodeAdminSymbolBytes("12345678901234567")).toThrow(
      ConfigError
    );
    expect(() => encodeAdminSymbolBytes("SOL\0")).toThrow(ConfigError);
    expect(() => encodeAdminSymbolBytes("SÖL")).toThrow(ConfigError);
  });

  it("validates ExchangeConfigBuilder fields", () => {
    expect(createExchangeConfigBuilder().build()).toEqual(
      DEFAULT_EXCHANGE_CONFIG
    );
    expect(() =>
      createExchangeConfigBuilder().globalTraderIndexNumNodesPerArena(0).build()
    ).toThrow(ConfigError);
    expect(() =>
      createExchangeConfigBuilder()
        .activeTraderBufferNumNodesPerArena(0)
        .build()
    ).toThrow(ConfigError);
    expect(() =>
      createExchangeConfigBuilder().multiArenaNumAdditionalNodes(0).build()
    ).toThrow(ConfigError);
    expect(() =>
      createExchangeConfigBuilder()
        .globalTraderIndexNumNodesPerArena(32)
        .multiArenaNumAdditionalNodes(64)
        .build()
    ).toThrow(ConfigError);
    expect(() =>
      createExchangeConfigBuilder().withdrawThrottleMaxBudget(-1n).build()
    ).toThrow(ConfigError);
  });

  it("validates MarketConfigBuilder, leverage tiers, risk factors, and presets", () => {
    const equity = createEquityMarketConfigBuilder().symbol("AAPL").build();
    expect(equity.symbol).toBe("AAPL");
    expect(equity.commodity).toBe(true);
    expect(equity.afterHoursRadiusBps).toBe(500n);

    const defaultEquity = createEquityMarketConfigBuilder().build();
    expect(defaultEquity.symbol).toBe("EQUITY");

    const oil = createOilMarketConfigBuilder().build();
    expect(oil.symbol).toBe("OIL");
    expect(oil.commodity).toBe(true);
    expect(oil.afterHoursRadiusBps).toBe(500n);

    expect(() =>
      createMarketConfigBuilder().symbol("SOL").baseLotDecimals(10).build()
    ).toThrow(ConfigError);
    expect(() =>
      createMarketConfigBuilder().symbol("SOL").baseLotDecimals(-10).build()
    ).toThrow(ConfigError);
    expect(() =>
      createMarketConfigBuilder()
        .symbol("SOL")
        .tickSizeInQuoteLotsPerBaseLot(0n)
        .build()
    ).toThrow(ConfigError);
    expect(() =>
      createMarketConfigBuilder()
        .symbol("SOL")
        .riskFactors({
          maintenanceBps: 4000,
          backstopBps: 5000,
          highRiskBps: 2000,
        })
        .build()
    ).toThrow(ConfigError);
    expect(() =>
      createMarketConfigBuilder()
        .symbol("SOL")
        .cancelOrderRiskFactor(5000)
        .build()
    ).toThrow(ConfigError);
    expect(() =>
      createMarketConfigBuilder()
        .symbol("SOL")
        .leverageTiers([
          {
            upperBoundSize: 100n,
            maxLeverage: 10n,
            limitOrderRiskFactor: 10_000n,
          },
          {
            upperBoundSize: 100n,
            maxLeverage: 5n,
            limitOrderRiskFactor: 10_000n,
          },
          DEFAULT_LEVERAGE_TIERS[2],
          DEFAULT_LEVERAGE_TIERS[3],
        ])
        .build()
    ).toThrow(ConfigError);

    const base = createMarketConfigBuilder().symbol("SOL").build();
    expect(() => withMarketOracles(base, [])).toThrow(ConfigError);
    expect(() =>
      withMarketOracles(base, [AUTH, AUTH, AUTH, AUTH, AUTH, AUTH])
    ).toThrow(ConfigError);
    const withOneOracle = withMarketOracles(base, [USER]);
    expect(withOneOracle.oracles).toEqual([USER]);
  });

  it("rejects empty withdrawal updates, invalid fees, and bad commodity updates", async () => {
    const admin = new ExchangeAdminBuilder(AUTH);
    expect(() => admin.updateWithdrawalParameters(QUEUE, {})).toThrow(
      ConfigError
    );
    expect(() => admin.updateWithdrawalRateLimits(QUEUE, {})).toThrow(
      ConfigError
    );
    expect(() =>
      admin.updateWithdrawalParameters(QUEUE, { withdrawalFee: 4_078_561n })
    ).toThrow(ConfigError);
    expect(() =>
      admin.updateMarketFees(BOOK, {
        makerFeeMicro: -20,
        takerFeeMicro: Number.NaN,
      })
    ).toThrow(ConfigError);
    expect(() =>
      admin.updateMarketFees(BOOK, {
        takerFeeMicro: 100,
        makerFeeMicro: Number.NaN,
      })
    ).toThrow(ConfigError);
    expect(() =>
      admin.updateMarketFees(BOOK, {
        makerFeeMicro: -20,
      } as unknown as AdminMarketFees)
    ).toThrow(ConfigError);
    expect(() =>
      admin.updateMarketFees(BOOK, {
        takerFeeMicro: 100,
      } as unknown as AdminMarketFees)
    ).toThrow(ConfigError);
    expect(() =>
      admin.updateMarketFees(BOOK, {
        takerFeeMicro: -1,
        makerFeeMicro: 0,
      })
    ).toThrow(ConfigError);
    expect(() =>
      admin.updateMarketFees(BOOK, {
        takerFeeMicro: 1.5,
        makerFeeMicro: 0,
      })
    ).toThrow(ConfigError);
    expect(() =>
      admin.updateMarketFees(BOOK, {
        takerFeeMicro: 0x1_0000_0000,
        makerFeeMicro: 0,
      })
    ).toThrow(ConfigError);
    expect(() =>
      admin.updateMarketFees(BOOK, {
        takerFeeMicro: 100,
        makerFeeMicro: -0x8000_0001,
      })
    ).toThrow(ConfigError);
    const validFeesIx = admin.updateMarketFees(BOOK, {
      takerFeeMicro: 500,
      makerFeeMicro: -20,
    });
    expect(validFeesIx.data.length).toBe(8 + 1 + 4 + 1 + 4);
    expect(() =>
      admin.updateTraderFees(TRADER, [MAP], {
        makerFeeOverrideMultiplier: -129,
        takerFeeOverrideMultiplier: 0,
      })
    ).toThrow(ConfigError);
    expect(() =>
      admin.updateTraderFees(TRADER, [], {
        makerFeeOverrideMultiplier: 0,
        takerFeeOverrideMultiplier: 0,
      })
    ).toThrow(ConfigError);
    await expect(
      admin.setPermission(USER, { permission: 1n, allowedSignerActions: 0n })
    ).rejects.toThrow(ConfigError);
    await expect(
      admin.setPermission(USER, { permission: 1n, expiresAtTimestamp: -1n })
    ).rejects.toThrow(ConfigError);
    await expect(
      admin.updateCommodityMarketState(
        { perpAssetMap: MAP, orderbook: BOOK },
        [MAP],
        [QUEUE],
        {
          state: CommodityMarketState.AfterHours,
          lastKnownIndexPrice: null,
          lastIndexExpiryTimestamp: 100n,
          emaPeriodSlots: null,
        }
      )
    ).rejects.toThrow(ConfigError);
    await expect(
      admin.updateCommodityMarketState(
        { perpAssetMap: MAP, orderbook: BOOK },
        [MAP],
        [QUEUE],
        {
          state: CommodityMarketState.Active,
          lastKnownIndexPrice: 100n,
          lastIndexExpiryTimestamp: 0n,
          emaPeriodSlots: null,
        }
      )
    ).rejects.toThrow(ConfigError);
    expect(() => admin.updateAfterHoursRadius(MAP, "OIL", -1n)).toThrow(
      ConfigError
    );
    expect(() => admin.updateAfterHoursRadius(MAP, "OIL", 10_001n)).toThrow(
      ConfigError
    );
  });

  it("encodes initializeExchange, addMarket, setMarketStatus, and permission instructions with expected metas and payload", async () => {
    const admin = new ExchangeAdminBuilder(AUTH);
    const initIx = await admin.initializeExchange(
      {
        canonicalTokenMint: MINT,
        perpAssetMap: MAP,
        withdrawQueue: QUEUE,
      },
      DEFAULT_EXCHANGE_CONFIG
    );
    expect(initIx.programAddress).toBe(getPhoenixProgramAddress());
    expect(initIx.accounts).toHaveLength(12);
    expect(initIx.accounts[3]?.address).toBe(AUTH);
    expect(initIx.accounts[3]?.role).toBe(AccountRole.WRITABLE_SIGNER);
    expect(initIx.data.length).toBe(8 + 4 + 4 + 4 + 8 + 8);

    const marketConfig = createMarketConfigBuilder().symbol("SOL").build();
    const addIx = await admin.addMarket(
      { perpAssetMap: MAP, orderbook: BOOK },
      marketConfig
    );
    const spline = await getPhoenixSplineCollectionAddress(
      BOOK as MarketAddress
    );
    expect(addIx.accounts).toHaveLength(9);
    expect(addIx.accounts[7]?.address).toBe(spline);

    const statusIx = admin.setMarketStatus(
      { perpAssetMap: MAP, orderbook: BOOK },
      AdminMarketStatus.Active
    );
    expect(statusIx.accounts).toHaveLength(7);
    expect(statusIx.data[8]).toBe(AdminMarketStatus.Active);

    const radiusIx = admin.updateAfterHoursRadius(MAP, "OIL", 500n);
    // 8 disc + 16 symbol + 3 None + 1 Some + 8 u64 + 11 None = 47 bytes
    expect(radiusIx.data.length).toBe(47);
    expect(radiusIx.data[27]).toBe(1);
    const radiusView = new DataView(
      radiusIx.data.buffer,
      radiusIx.data.byteOffset + 28,
      8
    );
    expect(radiusView.getBigUint64(0, true)).toBe(500n);

    const permPda = await getPhoenixPermissionAddress(AUTH, USER);
    const createPermIx = await admin.createPermission(TRADER, USER);
    expect(createPermIx.accounts[2]?.address).toBe(TRADER);
    expect(createPermIx.accounts[2]?.role).toBe(AccountRole.WRITABLE_SIGNER);
    expect(createPermIx.accounts[3]?.address).toBe(permPda);
    expect(createPermIx.accounts[4]?.address).toBe(AUTH);
    expect(createPermIx.accounts[5]?.address).toBe(USER);
  });

  it("derives trader, global trader index, and active trader buffer PDAs consistently", async () => {
    const trader = await getPhoenixTraderAddress(AUTH as Authority, 0, 1);
    const subaccount = await getPhoenixTraderSubaccountAddress({
      authority: AUTH as Authority,
      traderPdaIndex: 0,
      subaccountIndex: 1,
    });
    expect(trader).toBe(subaccount);

    const gti0 = await getPhoenixGlobalTraderIndexAddress(0);
    const gti1 = await getPhoenixGlobalTraderIndexAddress(1);
    expect(gti0).not.toBe(gti1);

    const atb0 = await getPhoenixActiveTraderBufferAddress(0);
    const atb1 = await getPhoenixActiveTraderBufferAddress(1);
    expect(atb0).not.toBe(atb1);

    const gtiMax = await getPhoenixGlobalTraderIndexAddress(0xffff);
    const atbMax = await getPhoenixActiveTraderBufferAddress(0xffff);
    expect(gtiMax).not.toBe(gti0);
    expect(atbMax).not.toBe(atb0);

    for (const invalidIndex of [-1, 0x1_0000, 1.5, Number.NaN, Infinity]) {
      await expect(
        getPhoenixGlobalTraderIndexAddress(invalidIndex)
      ).rejects.toThrow(RangeError);
      await expect(
        getPhoenixActiveTraderBufferAddress(invalidIndex)
      ).rejects.toThrow(RangeError);
    }
  });

  it("builds executeConditionalOrders and pingConditionalOrders keeper instructions", async () => {
    const keeper = {
      signer: USER as Authority,
      marketAuthority: AUTH as Authority,
      traderAccount: TRADER as TraderAddress,
      perpAssetMap: MAP as PerpAssetMapAddress,
      orderbook: BOOK as MarketAddress,
      globalTraderIndex: [MAP] as GlobalTraderIndexAddressArray,
      activeTraderBuffer: [QUEUE] as ActiveTraderBufferAddressArray,
    };

    const expectedPerm = await getPhoenixPermissionAddress(AUTH, USER);
    const expectedConditional = await getPhoenixConditionalOrdersAddress({
      traderAccount: TRADER as TraderAddress,
    });
    const expectedSpline = await getPhoenixSplineCollectionAddress(
      BOOK as MarketAddress
    );

    const pingIx = await buildPingConditionalOrdersIx(keeper);
    expect(pingIx.accounts[3]?.address).toBe(USER);
    expect(pingIx.accounts[3]?.role).toBe(AccountRole.READONLY_SIGNER);
    expect(pingIx.accounts[4]?.address).toBe(expectedPerm);
    expect(pingIx.accounts[5]?.address).toBe(BOOK);
    expect(pingIx.accounts[6]?.address).toBe(TRADER);
    expect(pingIx.accounts[9]?.address).toBe(expectedConditional);
    expect(pingIx.data.length).toBe(8);

    const execIx = await buildExecuteConditionalOrdersIx(
      keeper,
      7,
      Direction.LessThan
    );
    expect(execIx.accounts[4]?.address).toBe(expectedPerm);
    expect(execIx.accounts[5]?.address).toBe(TRADER);
    expect(execIx.accounts[10]?.address).toBe(expectedSpline);
    expect(execIx.accounts[11]?.address).toBe(expectedConditional);
    expect(execIx.data.length).toBe(10);
    expect(execIx.data[8]).toBe(7);
    expect(execIx.data[9]).toBe(Direction.LessThan);

    await expect(
      buildExecuteConditionalOrdersIx(keeper, 0, Direction.GreaterThan)
    ).rejects.toThrow();
    await expect(
      buildExecuteConditionalOrdersIx(keeper, 192, Direction.GreaterThan)
    ).rejects.toThrow();
    await expect(
      buildPingConditionalOrdersIx({
        ...keeper,
        globalTraderIndex: [] as unknown as GlobalTraderIndexAddressArray,
      })
    ).rejects.toThrow();

    // Sanity check base58 encoder wasn't unused
    expect(getBase58Encoder().encode(AUTH).length).toBe(32);
  });
});
