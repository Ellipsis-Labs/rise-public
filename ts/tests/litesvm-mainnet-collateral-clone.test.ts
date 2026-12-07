import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { inspect } from "node:util";
import { address, getAddressEncoder } from "@solana/kit";
import { describe, expect, it, vi } from "vitest";
import { decodeGlobalConfiguration, decodePerpAssetMap } from "@/accounts";
import { CollateralAssetsResponseSchema } from "@/api/collateral/types";
import { getPhoenixGlobalConfigurationAddress } from "@/pdas";
import {
  CollateralConfig,
  CollateralError,
  SdkLocalnetContext,
  cloneMainnetSpotCollaterals,
  collateralConfigsFromApiAssets,
  collateralConfigsFromPerpAssetMap,
  findSdkLocalnetProgramPaths,
  isSdkLocalnetVmRequired,
  type FetchLike,
} from "../src/litesvm";

const MOCKS_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "mocks");

const loadMockBytes = (fileName: string): Uint8Array => {
  const fixture = JSON.parse(
    readFileSync(resolve(MOCKS_DIR, fileName), "utf8")
  ) as { account: { data: [string, string] } };
  return Uint8Array.from(Buffer.from(fixture.account.data[0], "base64"));
};

const JITOSOL_MINT = "J1toso1uCk3RLmjorhTtrVwY9HJ7X8V9yYac6Y7kGCPn";
const CBBTC_MINT = "cbbtcf3aa214zXHbiAZQwf4122FBYbraNdFqgw4iMij";
const OLD_MINT = "So11111111111111111111111111111111111111112";

// Mainnet-style JitoSOL: 9 decimals, own oracle (1 base lot = 0.001 JitoSOL,
// tick size 1 quote lot, so 287_455 ticks = $287.455), 20% -> 30% margin
// discount curve, and caps in lamports.
const JITOSOL = {
  decimals: 9,
  maxPerTraderBalance: 2_000_000_000_000n,
  maxGlobalBalance: 20_000_000_000_000n,
  minMarginDiscountBps: 2000,
  maxMarginDiscountBps: 3000,
  maxLiquidationDiscountBps: 500,
  minLiquidationSlippageBps: 25,
  maxLiquidationSize: 200_000_000_000n,
  postLiquidationBuffer: 10_000_000n,
  quoteLotCollateralShortfallBuffer: 5_000_000n,
  oracleTicks: 287_455n,
  oracleTickSize: 1n,
  oracleBaseLotDecimals: 3,
  staleThresholdSlots: 150n,
};

/** `/v1/collateral/assets` as the API serializes it. */
const apiResponseJson = {
  slot: "415023825",
  assets: [
    { assetIndex: 0xffffffff, symbol: "USDC", decimals: 6 },
    {
      assetIndex: 0xffff0000,
      symbol: "SOL",
      decimals: 9,
      spot: {
        isActive: true,
        perpAssetIndex: 0,
        perpMarketSymbol: "SOL",
        maxPerTraderBalance: "100000000000000",
        maxGlobalBalance: "1000000000000000",
        currGlobalBalance: "0",
        minMarginDiscountBps: 1000,
        maxMarginDiscountBps: 2000,
        maxLiquidationDiscountBps: 500,
        minLiquidationSlippageBps: 5,
        maxLiquidationSize: "100000000000",
      },
    },
    {
      assetIndex: 0xfffe0001,
      symbol: "JitoSOL",
      decimals: 9,
      spot: {
        mint: JITOSOL_MINT,
        isActive: true,
        perpAssetIndex: null,
        maxPerTraderBalance: JITOSOL.maxPerTraderBalance.toString(),
        maxGlobalBalance: JITOSOL.maxGlobalBalance.toString(),
        currGlobalBalance: "1234567890000",
        minMarginDiscountBps: JITOSOL.minMarginDiscountBps,
        maxMarginDiscountBps: JITOSOL.maxMarginDiscountBps,
        maxLiquidationDiscountBps: JITOSOL.maxLiquidationDiscountBps,
        minLiquidationSlippageBps: JITOSOL.minLiquidationSlippageBps,
        maxLiquidationSize: JITOSOL.maxLiquidationSize.toString(),
        oraclePrice: {
          ticks: JITOSOL.oracleTicks.toString(),
          tickSize: JITOSOL.oracleTickSize.toString(),
          baseLotDecimals: JITOSOL.oracleBaseLotDecimals,
          lastUpdateSlot: "415023800",
          staleThresholdSlots: JITOSOL.staleThresholdSlots.toString(),
          hardStaleMultiplier: 10,
        },
      },
      metadata: { displaySymbol: "JitoSOL" },
    },
    {
      assetIndex: 0xfffe0002,
      symbol: "cbBTC",
      decimals: 8,
      spot: {
        mint: CBBTC_MINT,
        isActive: true,
        perpAssetIndex: 1,
        perpMarketSymbol: "BTC",
        maxPerTraderBalance: "1000000000",
        maxGlobalBalance: "10000000000",
        currGlobalBalance: "0",
        minMarginDiscountBps: 1500,
        maxMarginDiscountBps: 2500,
        maxLiquidationDiscountBps: 500,
        minLiquidationSlippageBps: 10,
        maxLiquidationSize: "100000000",
      },
    },
    {
      assetIndex: 0xfffe0003,
      symbol: "OLD",
      decimals: 6,
      spot: {
        mint: OLD_MINT,
        isActive: false,
        maxPerTraderBalance: "1",
        maxGlobalBalance: "1",
        currGlobalBalance: "0",
        minMarginDiscountBps: 0,
        maxMarginDiscountBps: 0,
        maxLiquidationDiscountBps: 0,
        minLiquidationSlippageBps: 0,
        maxLiquidationSize: "1",
        oraclePrice: { ticks: "1000", tickSize: "1", baseLotDecimals: 3 },
      },
    },
  ],
};

const apiResponse = CollateralAssetsResponseSchema.parse(apiResponseJson);

const expectedJitoSolRisk = {
  maxPerTraderBalance: JITOSOL.maxPerTraderBalance,
  maxGlobalBalance: JITOSOL.maxGlobalBalance,
  minMarginDiscountBps: JITOSOL.minMarginDiscountBps,
  maxMarginDiscountBps: JITOSOL.maxMarginDiscountBps,
  maxLiquidationDiscountBps: JITOSOL.maxLiquidationDiscountBps,
  minLiquidationSlippageBps: JITOSOL.minLiquidationSlippageBps,
  maxLiquidationSize: JITOSOL.maxLiquidationSize,
  staleThresholdSlots: JITOSOL.staleThresholdSlots,
  sourceMint: JITOSOL_MINT,
};

const writeU32LE = (bytes: Uint8Array, offset: number, value: number): void =>
  new DataView(bytes.buffer, bytes.byteOffset).setUint32(offset, value, true);

const writeU64LE = (bytes: Uint8Array, offset: number, value: bigint): void =>
  new DataView(bytes.buffer, bytes.byteOffset).setBigUint64(
    offset,
    value,
    true
  );

/**
 * The mainnet PerpAssetMap fixture with one spot collateral collection slot
 * appended: active JitoSOL (own oracle), active SOLX priced by the SOL perp,
 * and an inactive asset.
 */
const perpAssetMapBytesWithSpotSlot = (): {
  bytes: Uint8Array;
  solAssetId: number;
} => {
  const bytes = loadMockBytes("perp_asset_map.json");
  const solAssetId =
    decodePerpAssetMap(bytes).metadata.entries.find(
      ({ key }) => String(key) === "SOL"
    )?.value.staticMarketParams.assetId ?? 0;
  const slotsUsedOffset = 32;
  const slotsStart = 48;
  const slotBytes = 1584;
  const slotsUsed = new DataView(bytes.buffer, bytes.byteOffset).getUint32(
    slotsUsedOffset,
    true
  );
  writeU32LE(bytes, slotsUsedOffset, slotsUsed + 1);
  const slot = slotsStart + slotsUsed * slotBytes;
  bytes.fill(0, slot, slot + slotBytes);
  bytes.set(new TextEncoder().encode("SPOT-0"), slot);
  bytes[slot + slotBytes - 1] = 1; // spot collection variant

  const writeEntry = (
    subIndex: number,
    symbol: string,
    assetIndex: number,
    mint: string,
    flags: number,
    perpAssetIndex: number
  ): void => {
    const entry = slot + 24 + subIndex * 344;
    bytes.set(new TextEncoder().encode(symbol), entry);
    writeU32LE(bytes, entry + 16, assetIndex);
    const meta = entry + 24;
    bytes.set(getAddressEncoder().encode(address(mint)), meta);
    writeU32LE(bytes, meta + 32, JITOSOL.decimals);
    writeU32LE(bytes, meta + 36, perpAssetIndex);
    writeU64LE(bytes, meta + 40, JITOSOL.maxPerTraderBalance);
    writeU64LE(bytes, meta + 48, JITOSOL.maxGlobalBalance);
    writeU64LE(bytes, meta + 56, 1_234_567_890_000n);
    writeU32LE(bytes, meta + 64, JITOSOL.minMarginDiscountBps);
    writeU32LE(bytes, meta + 68, JITOSOL.maxMarginDiscountBps);
    writeU32LE(bytes, meta + 72, JITOSOL.maxLiquidationDiscountBps);
    writeU32LE(bytes, meta + 76, JITOSOL.minLiquidationSlippageBps);
    writeU64LE(bytes, meta + 80, JITOSOL.maxLiquidationSize);
    writeU64LE(bytes, meta + 88, JITOSOL.postLiquidationBuffer);
    writeU64LE(bytes, meta + 96, JITOSOL.quoteLotCollateralShortfallBuffer);
    bytes[meta + 104] = flags;
    const oracle = meta + 112;
    writeU64LE(bytes, oracle + 8, 415_023_800n);
    writeU64LE(bytes, oracle + 16, JITOSOL.oracleTicks);
    bytes[oracle + 24] = 3;
    bytes[oracle + 25] = JITOSOL.oracleBaseLotDecimals;
    writeU64LE(bytes, oracle + 64, JITOSOL.staleThresholdSlots);
    writeU64LE(bytes, oracle + 72, JITOSOL.oracleTickSize);
  };
  writeEntry(0, "JitoSOL", 0xfffe0001, JITOSOL_MINT, 0b01, 0);
  writeEntry(1, "SOLX", 0xfffe0002, CBBTC_MINT, 0b11, solAssetId);
  writeEntry(2, "OLD", 0xfffe0003, OLD_MINT, 0b00, 0);
  return { bytes, solAssetId };
};

const RPC_SLOT = 415_023_825n;

/**
 * Replaces the SOL market's spot oracle samples (stale threshold 25 slots,
 * quorum 1) with `(slotsAgo, ticks)` pairs relative to `RPC_SLOT`.
 */
const setSolSpotSamples = (
  bytes: Uint8Array,
  samples: readonly (readonly [bigint, bigint])[]
): void => {
  const solMeta = decodePerpAssetMap(bytes).metadata.entries.find(
    ({ key }) => String(key) === "SOL"
  )?.value;
  if (!solMeta) {
    throw new Error("fixture has no SOL market");
  }
  const encodeSamples = (
    values: readonly { slot: bigint; ticks: bigint }[]
  ): Uint8Array => {
    const out = new Uint8Array(5 * 16);
    values.forEach(({ slot, ticks }, i) => {
      writeU64LE(out, i * 16, slot);
      writeU64LE(out, i * 16 + 8, ticks);
    });
    return out;
  };
  const current = encodeSamples(
    solMeta.oraclePrice.markPrice.spotPriceComponent.lastExchangeSpotPrice
  );
  const offsets: number[] = [];
  for (let i = 0; i + current.length <= bytes.length; i++) {
    if (current.every((byte, j) => bytes[i + j] === byte)) {
      offsets.push(i);
    }
  }
  expect(offsets).toHaveLength(1);
  bytes.set(
    encodeSamples(
      samples.map(([slotsAgo, ticks]) => ({ slot: RPC_SLOT - slotsAgo, ticks }))
    ),
    offsets[0]
  );
};

const jsonResponse = (body: unknown, status: number = 200) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => body,
});

describe("collateralConfigsFromApiAssets", () => {
  it("clones JitoSOL with its oracle price, risk params, and stale threshold", () => {
    const [jito] = collateralConfigsFromApiAssets(apiResponse, {
      symbols: ["jitosol"],
    });

    expect(jito).toBeInstanceOf(CollateralConfig);
    expect(jito.symbol).toBe("JitoSOL");
    expect(jito.decimals).toBe(9);
    expect(jito.priceUsd).toBe(287.455);
    expect(jito.options).toMatchObject(expectedJitoSolRisk);
  });

  it("skips USDC, native SOL, and inactive assets, and needs a price for perp-priced ones", () => {
    expect(() => collateralConfigsFromApiAssets(apiResponse)).toThrow(
      /cbBTC has no source price/
    );

    const configs = collateralConfigsFromApiAssets(apiResponse.assets, {
      priceOverridesUsd: { CBBTC: 100_000, jitosol: 250 },
    });
    expect(configs.map((c) => [c.symbol, c.priceUsd])).toEqual([
      ["JitoSOL", 250],
      ["cbBTC", 100_000],
    ]);
    expect(configs[1].options.perpMarketSymbol).toBe("BTC");
  });

  it("rejects requested symbols that are missing, inactive, or native", () => {
    for (const symbol of ["OLD", "SOL", "USDC", "mSOL"]) {
      expect(() =>
        collateralConfigsFromApiAssets(apiResponse, { symbols: [symbol] })
      ).toThrow(CollateralError);
    }
  });
});

describe("collateralConfigsFromPerpAssetMap", () => {
  it("clones JitoSOL from decoded on-chain bytes, including liquidation buffers", () => {
    const map = decodePerpAssetMap(perpAssetMapBytesWithSpotSlot().bytes);

    const [jito] = collateralConfigsFromPerpAssetMap(map, {
      symbols: ["JitoSOL"],
    });

    expect(jito.symbol).toBe("JitoSOL");
    expect(jito.decimals).toBe(9);
    expect(jito.priceUsd).toBe(287.455);
    expect(jito.options).toMatchObject({
      ...expectedJitoSolRisk,
      postLiquidationBuffer: JITOSOL.postLiquidationBuffer,
      quoteLotCollateralShortfallBuffer:
        JITOSOL.quoteLotCollateralShortfallBuffer,
    });
  });

  it("skips inactive assets and resolves the pricing perp market by asset id", () => {
    const map = decodePerpAssetMap(perpAssetMapBytesWithSpotSlot().bytes);

    const configs = collateralConfigsFromPerpAssetMap(map, {
      priceOverridesUsd: { SOLX: 150 },
    });

    expect(configs.map((c) => c.symbol)).toEqual(["JitoSOL", "SOLX"]);
    expect(configs[1].priceUsd).toBe(150);
    expect(configs[1].options.perpMarketSymbol).toBe("SOL");
    expect(configs[1].options.staleThresholdSlots).toBeUndefined();
  });
});

describe("cloneMainnetSpotCollaterals", () => {
  it("reads /v1/collateral/assets from the default Phoenix API", async () => {
    const fetchMock = vi.fn<FetchLike>(async () =>
      jsonResponse(apiResponseJson)
    );

    const configs = await cloneMainnetSpotCollaterals({
      symbols: ["JitoSOL"],
      fetch: fetchMock,
    });

    expect(fetchMock).toHaveBeenCalledWith(
      "https://perp-api.phoenix.trade/v1/collateral/assets",
      undefined
    );
    expect(configs.map((c) => [c.symbol, c.priceUsd])).toEqual([
      ["JitoSOL", 287.455],
    ]);
  });

  it("uses the global fetch and reports HTTP failures as fetch errors", async () => {
    const fetchMock = vi.fn(async () => jsonResponse({}, 503));
    vi.stubGlobal("fetch", fetchMock);
    try {
      await expect(
        cloneMainnetSpotCollaterals({ apiUrl: "https://api.example.com/" })
      ).rejects.toMatchObject({ code: "fetch" });
      expect(fetchMock).toHaveBeenCalledWith(
        "https://api.example.com/v1/collateral/assets",
        undefined
      );
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("reads the PerpAssetMap named by the global configuration over RPC", async () => {
    const globalConfigBytes = loadMockBytes("global_config.json");
    const mapKey = decodeGlobalConfiguration(globalConfigBytes).perpAssetMapKey;
    const globalConfigAddress = await getPhoenixGlobalConfigurationAddress();
    const { bytes: mapBytes } = perpAssetMapBytesWithSpotSlot();
    const requested: string[] = [];
    const fetchMock = vi.fn<FetchLike>(async (url, init) => {
      expect(url).toBe("https://rpc.example.com");
      const { method, params } = JSON.parse(init?.body ?? "{}") as {
        method: string;
        params: [string, { encoding: string }];
      };
      expect(method).toBe("getAccountInfo");
      requested.push(params[0]);
      const data =
        params[0] === globalConfigAddress
          ? globalConfigBytes
          : params[0] === mapKey
            ? mapBytes
            : null;
      return jsonResponse({
        jsonrpc: "2.0",
        result: {
          context: { slot: 415023825 },
          value: data && {
            data: [Buffer.from(data).toString("base64"), "base64"],
          },
        },
      });
    });

    const configs = await cloneMainnetSpotCollaterals({
      rpcUrl: "https://rpc.example.com",
      symbols: ["JitoSOL"],
      fetch: fetchMock,
    });

    expect(requested).toEqual([globalConfigAddress, mapKey]);
    expect(configs.map((c) => [c.symbol, c.priceUsd])).toEqual([
      ["JitoSOL", 287.455],
    ]);
  });

  it("prices perp-priced collateral from samples fresh at the RPC context slot", async () => {
    const { bytes } = perpAssetMapBytesWithSpotSlot();
    // Two fresh samples meet the quorum; the 500-tick sample is 1000 slots
    // old, past the 25-slot stale threshold.
    setSolSpotSamples(bytes, [
      [10n, 100n],
      [5n, 120n],
      [1000n, 500n],
    ]);
    const fetchMock = vi.fn<FetchLike>(async () =>
      jsonResponse({
        jsonrpc: "2.0",
        result: {
          context: { slot: Number(RPC_SLOT) },
          value: { data: [Buffer.from(bytes).toString("base64"), "base64"] },
        },
      })
    );

    const [solx] = await cloneMainnetSpotCollaterals({
      rpcUrl: "https://rpc.example.com",
      perpAssetMapAddress: "2nHGAaEw3D5dd4hVueaUNoygkQFmoeKqRQWnSPqSMFUC",
      symbols: ["SOLX"],
      fetch: fetchMock,
    });

    // Median of 100 and 120 ticks is 110 ticks. SOL has tick size 100 and
    // 2 base lot decimals, so 110 ticks = 110 * 100 * 100 quote lots = $1.10.
    // Counting the expired sample would give the median 120 ticks = $1.20.
    expect(solx.priceUsd).toBe(1.1);
  });

  it("keeps the RPC URL and its API key out of every rendering of a fetch error", async () => {
    const secret = "secret-token-123";
    const rpcUrlObj = new URL("https://rpc.example.invalid/");
    rpcUrlObj.searchParams.set("api-key", secret);
    const rpcUrl = rpcUrlObj.toString();
    const failures: [FetchLike, RegExp][] = [
      [async () => jsonResponse({}, 429), /HTTP 429/],
      // undici's TypeError carries the request URL in its cause.
      [
        async () => {
          throw new TypeError(`fetch failed for ${rpcUrl}`, {
            cause: new Error(`connect ECONNREFUSED ${rpcUrl}`),
          });
        },
        /request failed/,
      ],
      [
        async () => ({
          ok: true,
          status: 200,
          json: async () => {
            throw new SyntaxError(`Unexpected token < in "${rpcUrl}"`);
          },
        }),
        /not JSON/,
      ],
      [
        async () =>
          jsonResponse({
            jsonrpc: "2.0",
            error: { code: -32_603, message: `upstream ${rpcUrl} failed` },
          }),
        /JSON-RPC error -32603/,
      ],
    ];
    for (const [fetchImpl, expected] of failures) {
      const error = await cloneMainnetSpotCollaterals({
        rpcUrl,
        perpAssetMapAddress: "2nHGAaEw3D5dd4hVueaUNoygkQFmoeKqRQWnSPqSMFUC",
        fetch: fetchImpl,
      }).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(CollateralError);
      expect(error).toMatchObject({ code: "fetch" });
      const err = error as Error;
      expect(err.message).toMatch(expected);
      for (const rendered of [
        inspect(err, { depth: null }),
        String(err),
        err.message,
        String(err.cause),
        err.stack ?? "",
      ]) {
        expect(rendered).not.toContain(secret);
        expect(rendered).not.toContain("rpc.example.invalid");
      }
    }
  });

  it("reports a missing PerpAssetMap account", async () => {
    const fetchMock = vi.fn<FetchLike>(async () =>
      jsonResponse({ jsonrpc: "2.0", result: { value: null } })
    );

    await expect(
      cloneMainnetSpotCollaterals({
        rpcUrl: "https://rpc.example.com",
        perpAssetMapAddress: "2nHGAaEw3D5dd4hVueaUNoygkQFmoeKqRQWnSPqSMFUC",
        fetch: fetchMock,
      })
    ).rejects.toMatchObject({ code: "account" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

const programPaths = findSdkLocalnetProgramPaths();
const vmIt = programPaths || isSdkLocalnetVmRequired() ? it : it.skip;

describe("LiteSVM cloned mainnet collateral", () => {
  vmIt("deposits, values, transfers, and reprices cloned JitoSOL", async () => {
    if (!programPaths) {
      throw new Error("Phoenix SBF artifacts required");
    }
    const configs = collateralConfigsFromApiAssets(apiResponse, {
      symbols: ["JitoSOL"],
    });
    const exchange = await SdkLocalnetContext.builder(programPaths)
      .collaterals(configs)
      .build();
    const taker = exchange.getActor("taker0");

    // The default cbBTC asset is still registered alongside the clone.
    expect(exchange.collateralAsset("cbBTC").metadata.decimals).toBe(8);
    const jito = exchange.collateralAsset("JitoSOL").metadata;
    expect(jito).toMatchObject({
      decimals: 9,
      isActive: true,
      maxPerTraderBalance: JITOSOL.maxPerTraderBalance,
      maxGlobalBalance: JITOSOL.maxGlobalBalance,
      minMarginDiscountBps: JITOSOL.minMarginDiscountBps,
      maxMarginDiscountBps: JITOSOL.maxMarginDiscountBps,
      maxLiquidationDiscountBps: JITOSOL.maxLiquidationDiscountBps,
      minLiquidationSlippageBps: JITOSOL.minLiquidationSlippageBps,
      maxLiquidationSize: JITOSOL.maxLiquidationSize,
    });
    expect(jito.oraclePrice?.staleThresholdSlots).toBe(
      JITOSOL.staleThresholdSlots
    );
    expect(jito.mintAddress).not.toBe(JITOSOL_MINT);

    await exchange.fundCollateral(taker, "JitoSOL", 100_000_000_000n);
    const before = (await exchange.margin(taker)).effectiveCollateralQuoteLots;
    await exchange.depositCollateral(taker, "JitoSOL", 100_000_000_000n);
    // 100 JitoSOL at $287.455 = $28,745.50. At 100 of 20,000 JitoSOL the
    // discount curve gives 8000 - floor(1000 * 100 / 20000) = 7995 retained
    // bps: $22,982.02725.
    expect(
      (await exchange.margin(taker)).effectiveCollateralQuoteLots - before
    ).toBe(22_982_027_250n);

    const child = await exchange.openFundedChild(taker, 1, 100);
    const childBefore = (await exchange.margin(child))
      .effectiveCollateralQuoteLots;
    await exchange.transferSpotCollateral(
      taker,
      child,
      "JitoSOL",
      10_000_000_000n
    );
    // 10 JitoSOL keeps the full 8000 bps: $2,874.55 * 0.8 = $2,299.64.
    const childAfter = (await exchange.margin(child))
      .effectiveCollateralQuoteLots;
    expect(childAfter - childBefore).toBe(2_299_640_000n);

    await exchange.setCollateralPrice("JitoSOL", 300);
    // 10 JitoSOL gains $125.45, retained at 80%: $100.36.
    expect(
      (await exchange.margin(child)).effectiveCollateralQuoteLots - childAfter
    ).toBe(100_360_000n);
  });

  vmIt(
    "replaces the default cbBTC asset with a registered cbBTC config",
    async () => {
      if (!programPaths) {
        throw new Error("Phoenix SBF artifacts required");
      }
      const exchange = await SdkLocalnetContext.builder(programPaths)
        .collateral(
          new CollateralConfig("cbBTC", 8, 90_000, {
            minMarginDiscountBps: 1500,
            maxMarginDiscountBps: 2500,
          })
        )
        .build();

      expect(exchange.collateralAsset("cbBTC").metadata).toMatchObject({
        minMarginDiscountBps: 1500,
        maxMarginDiscountBps: 2500,
      });
    }
  );
});
