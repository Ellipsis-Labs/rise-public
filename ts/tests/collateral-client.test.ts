import { afterEach, describe, expect, it, vi } from "vitest";

import {
  V1CollateralClient,
  type CollateralHistoryPacingOptions,
} from "@/api/collateral";
import {
  CollateralAssetsResponseSchema,
  SpotAssetConfigSchema,
} from "@/api/collateral/types";
import { PhoenixHttpClient } from "@/client";
import { PHOENIX_PROGRAM_ADDRESS } from "@/core/constants";
import { encodeSwapNative } from "@/core/ixBuilders/NativeSol/codec";
import { SwapDirection } from "@/core/ixBuilders/NativeSol/types";
import type { HttpTransport, RequestOptions } from "@/http";
import {
  AccountRole,
  address,
  appendTransactionMessageInstructions,
  blockhash,
  compileTransaction,
  createTransactionMessage,
  getBase64EncodedWireTransaction,
  pipe,
  setTransactionMessageConfig,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
} from "@solana/kit";
import swapResponse from "./mocks/swap-transaction.json";

const transportWithResponse = (
  responseBody: unknown,
  endpoints: string[]
): HttpTransport => ({
  fetch: async (_method, endpoint) => {
    endpoints.push(endpoint);
    return new Response(JSON.stringify(responseBody), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  },
});

describe("spot collateral metadata", () => {
  const config = {
    isActive: true,
    perpAssetIndex: null,
    maxPerTraderBalance: "1000000000",
    maxGlobalBalance: "10000000000",
    currGlobalBalance: "0",
    minMarginDiscountBps: 0,
    maxMarginDiscountBps: 5000,
    maxLiquidationDiscountBps: 5000,
    minLiquidationSlippageBps: 0,
    maxLiquidationSize: "1",
  };

  it("retains raw identity and valid presentation while isolating damaged optional fields", async () => {
    const row = {
      assetIndex: 4294869091,
      symbol: "wHYPE",
      decimals: 9,
      spot: config,
    };
    const metadata = {
      displaySymbol: "HYPE",
      logoUri: "https://phoenixcdn.trade/logos/HYPE/logo.svg",
      displayColor: "#50D2C1",
    };
    const client = new V1CollateralClient(
      transportWithResponse(
        {
          assets: [
            { ...row, metadata: { ...metadata, futureField: true } },
            {
              ...row,
              metadata: {
                ...metadata,
                displaySymbol: "<b>HYPE</b>",
                logoUri: "not a URI",
              },
            },
            { ...row, metadata: "damaged" },
            row,
          ],
        },
        []
      )
    );
    const { assets } = await client.getAssets();
    expect(assets[0]).toMatchObject({ symbol: "wHYPE", decimals: 9, metadata });
    expect(assets[1]?.metadata).toEqual({
      displaySymbol: undefined,
      logoUri: undefined,
      displayColor: "#50D2C1",
    });
    expect(assets[2]?.metadata).toBeUndefined();
    expect(assets[3]?.metadata).toBeUndefined();
    expect(assets[0]?.spot?.maxPerTraderBalance).toBe(1000000000n);
    expect(() =>
      CollateralAssetsResponseSchema.parse({
        assets: [{ ...row, spot: { ...config, maxGlobalBalance: "damaged" } }],
      })
    ).toThrow();
  });

  it("preserves optional oracle-only pricing metadata without losing integer precision", () => {
    expect(SpotAssetConfigSchema.parse(config).oraclePrice).toBeUndefined();
    expect(
      SpotAssetConfigSchema.parse({
        ...config,
        oraclePrice: {
          ticks: "9007199254740993",
          tickSize: "1000",
          baseLotDecimals: 3,
        },
      }).oraclePrice
    ).toEqual({
      ticks: 9007199254740993n,
      tickSize: 1000n,
      baseLotDecimals: 3,
    });
  });
});

describe("V1CollateralClient.getUserCollateralTotals", () => {
  it("parses per-asset totals from the user endpoint", async () => {
    const body = {
      totalDeposited: 101,
      totalWithdrawn: 64,
      assets: [
        {
          assetIndex: 4_294_901_760,
          symbol: "SOL",
          decimals: 9,
          deposited: { amount: 2_000_000_000, value: 100 },
          withdrawn: { amount: 1_100_000_000, value: 64 },
          unpricedEvents: 1,
        },
        {
          assetIndex: 4_294_967_295,
          symbol: "USDC",
          decimals: 6,
          deposited: { amount: 1_000_000, value: 1 },
          withdrawn: { amount: 0, value: 0 },
          unpricedEvents: 0,
        },
      ],
    };
    const endpoints: string[] = [];
    const client = new V1CollateralClient(
      transportWithResponse(body, endpoints)
    );

    await expect(client.getUserCollateralTotals("user/1")).resolves.toEqual(
      body
    );
    expect(endpoints).toEqual(["/v1/users/user%2F1/collateral-totals"]);
  });

  it("rejects a response missing an asset flow", async () => {
    const client = new V1CollateralClient(
      transportWithResponse(
        {
          totalDeposited: 1,
          totalWithdrawn: 0,
          assets: [
            {
              assetIndex: 4_294_967_295,
              symbol: "USDC",
              decimals: 6,
              deposited: { amount: 1_000_000, value: 1 },
            },
          ],
        },
        []
      )
    );

    await expect(client.getUserCollateralTotals("user")).rejects.toThrow();
  });
});

describe("V1CollateralClient collateral history v2", () => {
  const event = {
    slot: 10,
    slotIndex: 1,
    eventIndex: 2,
    traderPdaIndex: 0,
    traderSubaccountIndex: 0,
    assetIndex: 4_294_901_760,
    symbol: "SOL",
    category: "withdrawal",
    amount: -250_000_000,
    balanceAfter: 1_750_000_000,
    excess: 0,
    timestamp: "2026-09-01T00:00:00Z",
  };

  it("parses mixed events and forwards pagination params", async () => {
    const requests: { endpoint: string; options?: RequestOptions }[] = [];
    const http: HttpTransport = {
      fetch: async (_method, endpoint, options) => {
        requests.push({ endpoint, options });
        return new Response(
          JSON.stringify({
            data: [event, { ...event, eventIndex: 3, signature: "sig" }],
            nextCursor: "older",
            hasMore: true,
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      },
    };
    const client = new V1CollateralClient(http);

    const response = await client.getTraderCollateralHistoryV2("authority", {
      pdaIndex: 1,
      limit: 50,
      nextCursor: "cursor",
    });

    expect(requests).toEqual([
      {
        endpoint: "/v1/trader/authority/collateral-history-v2",
        options: { params: { pdaIndex: 1, limit: 50, nextCursor: "cursor" } },
      },
    ]);
    const { timestamp: _timestamp, ...rest } = event;
    expect(response).toEqual({
      data: [
        { ...rest, timestamp: Date.parse(event.timestamp) },
        {
          ...rest,
          eventIndex: 3,
          signature: "sig",
          timestamp: Date.parse(event.timestamp),
        },
      ],
      nextCursor: "older",
      prevCursor: null,
      hasMore: true,
    });
    expect(response.data[0]).not.toHaveProperty("signature");
  });

  it("uses the user and trader PDA paths", async () => {
    const endpoints: string[] = [];
    const client = new V1CollateralClient(
      transportWithResponse({ data: [], hasMore: false }, endpoints)
    );

    await client.getUserCollateralHistoryV2("user", { limit: 1 });
    await client.getTraderPdaCollateralHistoryV2("pda", { limit: 1 });

    expect(endpoints).toEqual([
      "/v1/users/user/collateral-history-v2",
      "/v1/traders/pda/collateral-history-v2",
    ]);
  });

  it("follows cursors across pages, filters each page, and stops on a page without a cursor", async () => {
    const pages: Record<string, unknown> = {
      first: {
        data: [
          { ...event, eventIndex: 1, traderSubaccountIndex: 0 },
          { ...event, eventIndex: 2, traderSubaccountIndex: 4 },
        ],
        nextCursor: "page-2",
        hasMore: true,
      },
      "page-2": {
        data: [
          { ...event, eventIndex: 3, traderSubaccountIndex: 4 },
          {
            ...event,
            eventIndex: 4,
            traderSubaccountIndex: 4,
            category: "transfer",
          },
        ],
        hasMore: false,
      },
    };
    const cursors: (string | undefined)[] = [];
    const http: HttpTransport = {
      fetch: async (_method, _endpoint, options) => {
        const cursor = options?.params?.nextCursor as string | undefined;
        cursors.push(cursor);
        return new Response(JSON.stringify(pages[cursor ?? "first"]), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    };
    const client = new V1CollateralClient(http);

    const events = await client.getAllUserCollateralHistoryV2("user", {
      pageSize: 2,
      subaccountIndex: 4,
      category: "withdrawal",
      pageDelayMs: 0,
      pageJitterMs: 0,
    });
    expect(events.map((row) => row.eventIndex)).toEqual([2, 3]);
    expect(cursors).toEqual([undefined, "page-2"]);

    // A server claiming more pages without a cursor would otherwise refetch
    // the first page forever.
    pages.first = { data: [], hasMore: true };
    await expect(
      client.getAllTraderCollateralHistoryV2("authority")
    ).rejects.toThrow("without a nextCursor");
    await expect(
      client.getAllTraderCollateralHistory("authority", 2, undefined, {
        pageDelayMs: 0,
        pageJitterMs: 0,
      })
    ).rejects.toThrow("without a nextCursor");
  });
  it("preserves signed, zero, and unavailable values alongside legacy events", async () => {
    const data = [
      { ...event, valueUsd: -31.25 },
      { ...event, valueUsd: 0 },
      { ...event, valueUsd: null },
      event,
    ];
    const client = new V1CollateralClient(
      transportWithResponse({ data, hasMore: false }, [])
    );
    const history = await client.getUserCollateralHistoryV2("user", {
      limit: 4,
    });
    expect(history.data.map((row) => row.valueUsd)).toEqual([
      -31.25,
      0,
      null,
      undefined,
    ]);
  });

  it("rejects an unknown category", async () => {
    const client = new V1CollateralClient(
      transportWithResponse(
        { data: [{ ...event, category: "rebate" }], hasMore: false },
        []
      )
    );

    await expect(
      client.getUserCollateralHistoryV2("user", { limit: 1 })
    ).rejects.toThrow();
  });
});

describe("V1CollateralClient collateral history pacing", () => {
  const v2Event = {
    slot: 1,
    slotIndex: 0,
    eventIndex: 0,
    traderPdaIndex: 0,
    traderSubaccountIndex: 0,
    assetIndex: 4_294_901_760,
    symbol: "SOL",
    category: "deposit",
    amount: 1,
    balanceAfter: 1,
    excess: 0,
    timestamp: "2026-09-01T00:00:00Z",
  };

  /** Serves `pageCount` pages linked by cursors `"1"`, `"2"`, ... */
  const pagedTransport = (pageCount: number) => {
    const cursors: (string | undefined)[] = [];
    const http: HttpTransport = {
      fetch: async (_method, endpoint, options) => {
        const cursor = options?.params?.nextCursor as string | undefined;
        cursors.push(cursor);
        const next = Number(cursor ?? "0") + 1;
        const hasMore = next < pageCount;
        const row = endpoint.endsWith("-v2")
          ? v2Event
          : { ...v2Event, eventType: "deposit", collateralAfter: 1 };
        return Response.json({
          data: [row],
          hasMore,
          nextCursor: hasMore ? String(next) : null,
        });
      },
    };
    return { http, cursors };
  };

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it.each([
    [
      "V1",
      (client: V1CollateralClient, pacing: CollateralHistoryPacingOptions) =>
        client.getAllUserCollateralHistory("user", 1, undefined, pacing),
    ],
    [
      "V2",
      (client: V1CollateralClient, pacing: CollateralHistoryPacingOptions) =>
        client.getAllUserCollateralHistoryV2("user", {
          pageSize: 1,
          ...pacing,
        }),
    ],
  ])(
    "%s scans wait the default delay plus jitter between pages and never after the last",
    async (_label, scan) => {
      vi.useFakeTimers();
      vi.spyOn(Math, "random").mockReturnValue(1);
      const { http, cursors } = pagedTransport(3);
      const done = vi.fn();
      void scan(new V1CollateralClient(http), {}).then(done);

      await vi.advanceTimersByTimeAsync(0);
      expect(cursors).toEqual([undefined]);
      await vi.advanceTimersByTimeAsync(149);
      expect(cursors).toEqual([undefined]);
      await vi.advanceTimersByTimeAsync(1);
      expect(cursors).toEqual([undefined, "1"]);
      await vi.advanceTimersByTimeAsync(150);
      expect(cursors).toEqual([undefined, "1", "2"]);
      // The last page resolves without scheduling another wait.
      expect(done).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
    }
  );

  it("does not wait after a single page or once maxPages is reached", async () => {
    vi.useFakeTimers();
    const single = pagedTransport(1);
    const singleDone = vi.fn();
    void new V1CollateralClient(single.http)
      .getAllUserCollateralHistory("user")
      .then(singleDone);
    await vi.advanceTimersByTimeAsync(0);
    expect(singleDone).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);

    const capped = pagedTransport(5);
    const cappedDone = vi.fn();
    void new V1CollateralClient(capped.http)
      .getAllUserCollateralHistoryV2("user", {
        maxPages: 2,
        pageDelayMs: 10,
        pageJitterMs: 0,
      })
      .then(cappedDone);
    await vi.advanceTimersByTimeAsync(10);
    expect(capped.cursors).toEqual([undefined, "1"]);
    expect(cappedDone).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([Number.NaN, -1, 1.5, Number.POSITIVE_INFINITY])(
    "rejects maxPages %s before fetching the first page",
    async (maxPages) => {
      // `page + 1 >= NaN` is never true, so NaN would scan every page.
      const { http, cursors } = pagedTransport(3);
      await expect(
        new V1CollateralClient(http).getAllUserCollateralHistoryV2("user", {
          maxPages,
        })
      ).rejects.toThrow(RangeError);
      expect(cursors).toEqual([]);
    }
  );

  it("rejects with the abort reason during the wait without fetching the next page", async () => {
    const controller = new AbortController();
    const addSpy = vi.spyOn(controller.signal, "addEventListener");
    const removeSpy = vi.spyOn(controller.signal, "removeEventListener");
    // Completed page reads and waits must not leave abort listeners on a
    // long-lived signal.
    await new V1CollateralClient(
      pagedTransport(3).http
    ).getAllUserCollateralHistoryV2("user", {
      pageDelayMs: 1,
      pageJitterMs: 0,
      signal: controller.signal,
    });
    expect(addSpy).toHaveBeenCalled();
    expect(removeSpy).toHaveBeenCalledTimes(addSpy.mock.calls.length);
    addSpy.mockClear();

    const { http, cursors } = pagedTransport(3);
    const reason = new Error("stop");
    const scan = new V1CollateralClient(http).getAllTraderCollateralHistoryV2(
      "authority",
      { pageDelayMs: 60_000, pageJitterMs: 0, signal: controller.signal }
    );
    // One listener for the first page's body read, then one for the wait.
    await vi.waitFor(() => expect(addSpy).toHaveBeenCalledTimes(2));
    controller.abort(reason);

    await expect(scan).rejects.toBe(reason);
    expect(cursors).toEqual([undefined]);

    await expect(
      new V1CollateralClient(http).getAllTraderPdaCollateralHistory(
        "pda",
        1,
        undefined,
        { signal: controller.signal }
      )
    ).rejects.toBe(reason);
    expect(cursors).toEqual([undefined]);
  });

  it.each([
    { pageDelayMs: -1 },
    { pageDelayMs: Number.NaN },
    { pageJitterMs: -1 },
    { pageJitterMs: Number.POSITIVE_INFINITY },
  ])("rejects invalid pacing %o before fetching", async (pacing) => {
    const fetch = vi.fn<HttpTransport["fetch"]>();
    const client = new V1CollateralClient({ fetch });
    await expect(
      client.getAllTraderCollateralHistory("authority", 1, undefined, pacing)
    ).rejects.toThrow(/must be a finite number >= 0/);
    await expect(
      client.getAllTraderPdaCollateralHistoryV2("pda", pacing)
    ).rejects.toThrow(/must be a finite number >= 0/);
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe("V1CollateralClient native amount precision", () => {
  const rawTransport = (body: string): HttpTransport => ({
    fetch: async () =>
      new Response(body, {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
  });
  const unsafe = "9007199254740993";

  it("rejects totals amounts beyond the safe integer range", async () => {
    const client = new V1CollateralClient(
      rawTransport(
        `{"totalDeposited":1,"totalWithdrawn":0,"assets":[{"assetIndex":4294901760,"symbol":"SOL","decimals":9,"deposited":{"amount":${unsafe},"value":1},"withdrawn":{"amount":0,"value":0}}]}`
      )
    );

    await expect(client.getUserCollateralTotals("user")).rejects.toThrow();
  });

  it.each(["amount", "balanceAfter", "excess"])(
    "rejects a history %s beyond the safe integer range",
    async (field) => {
      const event: Record<string, unknown> = {
        slot: 1,
        slotIndex: 0,
        eventIndex: 0,
        traderPdaIndex: 0,
        traderSubaccountIndex: 0,
        assetIndex: 4_294_901_760,
        symbol: "SOL",
        category: "deposit",
        amount: 1,
        balanceAfter: 1,
        excess: 0,
        timestamp: 0,
      };
      const body = JSON.stringify({ data: [event], hasMore: false }).replace(
        `"${field}":${String(event[field])}`,
        `"${field}":${unsafe}`
      );
      const client = new V1CollateralClient(rawTransport(body));

      await expect(
        client.getUserCollateralHistoryV2("user", { limit: 1 })
      ).rejects.toThrow();
    }
  );
});

describe("V1CollateralClient.buildSwapTransaction", () => {
  it("forwards the isolated account, asset, and signing options without changing the attested response", async () => {
    const response = swapResponse;
    const requests: unknown[] = [];
    const client = new V1CollateralClient({
      fetch: async (method, endpoint, _options, body) => {
        requests.push({ method, endpoint, body });
        return Response.json(response);
      },
    });
    const request = {
      authority: "owner",
      positionAuthority: "delegate",
      assetIn: { spot: "mint" },
      assetOut: "quote" as const,
      amountAtoms: 1_000_000_000,
      traderPdaIndex: 2,
      traderSubaccountIndex: 3,
      feePayer: "sponsor",
      slippageBps: 50,
      computeUnitPriceMicroLamports: 1000,
      transactionVersion: 0 as const,
    };

    await expect(client.buildSwapTransaction(request)).resolves.toEqual(
      response
    );
    const defaultRequest = {
      authority: "owner",
      assetIn: "sol" as const,
      assetOut: "quote" as const,
      quantity: 0.5,
    };
    await expect(client.buildSwapTransaction(defaultRequest)).resolves.toEqual(
      response
    );
    expect(requests).toEqual([
      { method: "POST", endpoint: "/v1/ix/swap", body: request },
      { method: "POST", endpoint: "/v1/ix/swap", body: defaultRequest },
    ]);
  });

  it("rejects unsafe amounts and ambiguous sizes before sending", async () => {
    const fetch = vi.fn<HttpTransport["fetch"]>();
    const client = new V1CollateralClient({ fetch });
    const request = {
      authority: "owner",
      assetIn: "sol" as const,
      assetOut: "quote" as const,
    };
    for (const size of [
      {},
      { amountAtoms: 1, quantity: 1 },
      { amountAtoms: Number.MAX_SAFE_INTEGER + 1 },
    ]) {
      await expect(
        client.buildSwapTransaction({ ...request, ...size })
      ).rejects.toThrow();
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it("rejects incomplete quotes and propagates API failures", async () => {
    const request = {
      authority: "owner",
      assetIn: "sol" as const,
      assetOut: "quote" as const,
      quantity: 0.5,
    };
    for (const response of [
      { transaction: "bytes" },
      { ...swapResponse, minAmountOutAtoms: Number.MAX_SAFE_INTEGER + 1 },
    ]) {
      const client = new V1CollateralClient({
        fetch: async () => Response.json(response),
      });
      await expect(client.buildSwapTransaction(request)).rejects.toThrow();
    }
    const unavailable = new V1CollateralClient({
      fetch: async () =>
        Response.json({ error: "swap_unavailable" }, { status: 503 }),
    });
    await expect(
      unavailable.buildSwapTransaction(request)
    ).rejects.toMatchObject({ status: 503 });
  });

  it("applies configured swapTransactionVersion defaults and honors per-request overrides", async () => {
    const requests: unknown[] = [];
    const v1Response = {
      ...swapResponse,
      transactionVersion: 1 as const,
      addressLookupTableAddresses: [],
    };
    const client = new V1CollateralClient(
      {
        fetch: async (method, endpoint, _options, body) => {
          requests.push({ method, endpoint, body });
          const version =
            typeof body === "object" &&
            body !== null &&
            "transactionVersion" in body &&
            body.transactionVersion === 1
              ? v1Response
              : swapResponse;
          return Response.json(version);
        },
      },
      { swapTransactionVersion: 1 }
    );
    const baseRequest = {
      authority: "owner",
      assetIn: "sol" as const,
      assetOut: "quote" as const,
      quantity: 0.5,
    };

    await expect(client.buildSwapTransaction(baseRequest)).resolves.toEqual(
      v1Response
    );
    await expect(
      client.buildSwapTransaction({ ...baseRequest, transactionVersion: 0 })
    ).resolves.toEqual(swapResponse);

    expect(requests).toEqual([
      {
        method: "POST",
        endpoint: "/v1/ix/swap",
        body: { ...baseRequest, transactionVersion: 1 },
      },
      {
        method: "POST",
        endpoint: "/v1/ix/swap",
        body: { ...baseRequest, transactionVersion: 0 },
      },
    ]);

    expect(
      () =>
        new V1CollateralClient(
          { fetch: vi.fn<HttpTransport["fetch"]>() },
          { swapTransactionVersion: 2 as unknown as 0 | 1 }
        )
    ).toThrow();
  });

  it("wires PhoenixHttpClient swapTransactionVersion through buildValidatedSwapTransaction", async () => {
    const authority = "EVVvZBpweCPNBZnwt4cfkqz1TGhmd6i5zDksQBpdnSb9";
    const feePayer = "5J8M7Jm4kHCA2n2K2f9w7StQdYic4hphJ4Qj7vVdrk6s";
    const traderAccount = "7cS8uQYtUyNgMvyYyD83NVNtNQ9LZgNn69QJ1rFMQ6va";
    const filler = "x4j5xiXbknzFWeMLywXVzt1WG6Nj1CG9tvefC8psmCL";
    const amountAtoms = 500_000_000;
    const minAmountOutAtoms = 100_000_000;
    const swapData = encodeSwapNative(
      SwapDirection.Sell,
      BigInt(amountAtoms),
      BigInt(minAmountOutAtoms),
      []
    );
    const keys = Array.from({ length: 11 }, (_, index) => {
      let pubkey = filler;
      if (index === 8) pubkey = authority;
      if (index === 10) pubkey = traderAccount;
      return {
        pubkey,
        isSigner: index === 8,
        isWritable: index === 8 || index === 10,
      };
    });
    const v1Transaction = getBase64EncodedWireTransaction(
      compileTransaction(
        pipe(
          createTransactionMessage({ version: 1 }),
          (message) =>
            setTransactionMessageFeePayer(address(feePayer), message),
          (message) =>
            setTransactionMessageLifetimeUsingBlockhash(
              {
                blockhash: blockhash("11111111111111111111111111111111"),
                lastValidBlockHeight: 1n,
              },
              message
            ),
          (message) =>
            setTransactionMessageConfig(
              {
                computeUnitLimit: 300_000,
                loadedAccountsDataSizeLimit: 64 * 1024 * 1024,
              },
              message
            ),
          (message) =>
            appendTransactionMessageInstructions(
              [
                {
                  programAddress: address(PHOENIX_PROGRAM_ADDRESS),
                  data: swapData,
                  accounts: keys.map((key) => ({
                    address: address(key.pubkey),
                    role: key.isSigner
                      ? AccountRole.WRITABLE_SIGNER
                      : key.isWritable
                        ? AccountRole.WRITABLE
                        : AccountRole.READONLY,
                  })),
                },
              ],
              message
            )
        )
      )
    );

    const postedBodies: unknown[] = [];
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async (_url, init) => {
        postedBodies.push(JSON.parse(String(init?.body)));
        return Response.json({
          transaction: v1Transaction,
          transactionVersion: 1,
          instructions: [
            {
              programId: PHOENIX_PROGRAM_ADDRESS,
              data: Array.from(swapData),
              keys,
            },
          ],
          addressLookupTableAddresses: [],
          amountInAtoms: amountAtoms,
          swapNativeAmountInAtoms: amountAtoms,
          minAmountOutAtoms,
          computeUnitLimit: 300_000,
          sponsorshipAttestation: "proof",
          attestationExpiresAt: 1_800_000_000,
          lastValidBlockHeight: 100_000,
        });
      });

    try {
      const httpClient = new PhoenixHttpClient({
        apiUrl: "https://example.test",
        swapTransactionVersion: 1,
      });
      const plan = await httpClient.collateral().buildValidatedSwapTransaction({
        authority,
        assetIn: "sol",
        assetOut: "quote",
        amountAtoms,
        feePayer,
        traderAccount,
      });

      expect(postedBodies).toEqual([
        expect.objectContaining({ transactionVersion: 1 }),
      ]);
      expect(plan.transactionVersion).toBe(1);
      expect(plan.transaction).toBe(v1Transaction);
    } finally {
      fetchSpy.mockRestore();
    }
  });
});
