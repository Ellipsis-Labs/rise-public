import { afterEach, describe, expect, it, vi } from "vitest";
import {
  MarketSparklineSeriesSchema,
  MarketSparklinesQuerySchema,
  MarketSparklinesResponseSchema,
  PhoenixHttpClient,
  type MarketSparklinePoint,
  type MarketSparklineSeries,
  type MarketSparklinesQuery,
} from "@/index";

const query: MarketSparklinesQuery = { symbols: ["NEW"] };
const fresh: MarketSparklineSeries = {
  symbol: "NEW",
  status: "ok",
  fromMs: 1797180120000,
  points: [
    [1797262200000, 10.25],
    [1797265800000, 10.31],
  ],
};
const missing = {
  symbol: "MISSING",
  status: "unknown_market",
  fromMs: null,
  points: [],
};
const response = {
  window: "24h",
  timeframe: "30m",
  toMs: 1797266520000,
  series: [fresh],
};

const markets = () =>
  new PhoenixHttpClient({
    apiUrl: "https://example.com",
    rateLimitRetry: false,
  }).markets();

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("market sparklines", () => {
  it("sends one CSV field and preserves mixed results in request order", async () => {
    const series = [
      fresh,
      missing,
      { ...missing, symbol: "EARLY", status: "empty" },
      {
        ...missing,
        symbol: "QUIET",
        status: "stale",
        fromMs: fresh.fromMs,
      },
      { ...missing, symbol: "DOWN", status: "unavailable" },
    ];
    const fetch = vi
      .fn()
      .mockResolvedValue(Response.json({ ...response, series }));
    vi.stubGlobal("fetch", fetch);
    const result = await markets().getSparklines({
      symbols: ["NEW", "MISSING", "NEW", "EARLY", "QUIET", "DOWN"],
    });

    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, init] = fetch.mock.calls[0];
    expect(init.method).toBe("GET");
    expect(new URL(url).pathname).toBe("/v1/markets/sparklines");
    expect([...new URL(url).searchParams]).toEqual([
      ["symbols", "NEW,MISSING,NEW,EARLY,QUIET,DOWN"],
    ]);
    expect(result.series).toEqual(series);
  });

  it("keeps unknown statuses out of drawable data", async () => {
    const fetch = vi.fn().mockResolvedValue(
      Response.json({
        ...response,
        extra: true,
        series: [
          { ...fresh, extra: "new field" },
          { ...fresh, symbol: "NEXT", status: "future_state" },
        ],
      })
    );
    vi.stubGlobal("fetch", fetch);
    const result = await markets().getSparklines({
      symbols: ["NEW", "NEXT"],
    });

    expect(result.series).toEqual([
      fresh,
      { ...missing, symbol: "NEXT", status: "unknown" },
    ]);
  });

  it("rejects extra query parameters before fetching, even for the fixed range", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    for (const extra of [
      { window: "24h" },
      { timeframe: "30m" },
      { timeframe: "5m" },
      { limit: 100 },
    ]) {
      const request = { ...query, ...extra };
      expect(MarketSparklinesQuerySchema.safeParse(request).success).toBe(
        false
      );
      await expect(markets().getSparklines(request)).rejects.toThrow();
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it("rejects responses for other windows or intervals", () => {
    for (const range of [
      { window: "7d", timeframe: "30m" },
      { window: "24h", timeframe: "1m" },
      { window: "24h", timeframe: "5m" },
      { window: "24h", timeframe: "15m" },
      { window: "24h", timeframe: "1h" },
      { window: "24h", timeframe: "4h" },
      { window: "24h", timeframe: "1d" },
    ]) {
      expect(
        MarketSparklinesResponseSchema.safeParse({
          ...response,
          ...range,
          series: [missing],
        }).success
      ).toBe(false);
    }
  });

  it("rejects ambiguous symbols and oversized requests before fetching", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    for (const invalid of [
      [],
      [" "],
      ["SOL,ETH"],
      ["SOL", "ETH\0"],
      Array<string>(501).fill("SOL"),
    ]) {
      await expect(
        markets().getSparklines({ symbols: invalid })
      ).rejects.toThrow();
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it("rejects malformed known results instead of treating them as unknown", () => {
    for (const bad of [
      { ...fresh, fromMs: null },
      { ...fresh, fromMs: fresh.fromMs - 1 },
      { ...fresh, points: [] },
      { ...fresh, status: "stale" },
      { ...missing, fromMs: undefined },
      { ...fresh, points: [[]] },
      { ...fresh, points: [[1797265800000]] },
      { ...fresh, points: [[1797265800000, "10.25"]] },
      { ...fresh, points: [[1797265800000, 0]] },
      { ...fresh, points: [[1797265800000, -1]] },
      { ...fresh, points: [[1797265800001, 10.25]] },
      { ...fresh, points: [[1797265800000, 10.25, false]] },
      { ...fresh, points: [...fresh.points, [1797267600000, 10.31]] },
      { ...fresh, points: [[1797179400000, 8], ...fresh.points] },
      { ...fresh, points: [...fresh.points].reverse() },
      { ...fresh, points: [fresh.points[1], fresh.points[1]] },
    ]) {
      const result = MarketSparklinesResponseSchema.safeParse({
        ...response,
        series: [{ ...missing, symbol: "OTHER" }, bad],
      });
      expect(result.success).toBe(false);
    }
  });

  it("accepts a previous close and a moving live price across a half-hour boundary", () => {
    const points: MarketSparklinePoint[] = [
      [1797264000000, 10.25],
      [1797265800000, 11],
    ];
    const payload = {
      ...response,
      toMs: 1797265800001,
      series: [{ ...fresh, fromMs: 1797179400001, points }],
    };
    expect(MarketSparklinesResponseSchema.parse(payload)).toEqual(payload);
  });

  it("rejects conflicting results for one canonical market", () => {
    const result = MarketSparklinesResponseSchema.safeParse({
      ...response,
      series: [fresh, { ...missing, symbol: fresh.symbol, status: "stale" }],
    });
    expect(result.success).toBe(false);
  });

  it("accepts 500 full histories in a single request and limits each series to 48 points", async () => {
    const points = Array.from({ length: 48 }, (_, i): MarketSparklinePoint => [
      1797181200000 + i * 1_800_000,
      5,
    ]);
    const series = Array.from({ length: 500 }, (_, i) => ({
      ...fresh,
      symbol: `M${i}`,
      points,
    }));
    const fetch = vi
      .fn()
      .mockResolvedValue(Response.json({ ...response, series }));
    vi.stubGlobal("fetch", fetch);

    const symbols = series.map((market) => market.symbol);
    const result = await markets().getSparklines({ symbols });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(new URL(fetch.mock.calls[0][0]).searchParams.get("symbols")).toBe(
      symbols.join(",")
    );
    expect(result.series).toHaveLength(500);
    expect(result.series.at(-1)?.points).toEqual(points);
    expect(
      MarketSparklineSeriesSchema.safeParse({
        ...fresh,
        points: [[1797179400000, 5], ...points],
      }).success
    ).toBe(false);
    expect(
      MarketSparklinesResponseSchema.safeParse({
        ...response,
        series: [...series, missing],
      }).success
    ).toBe(false);
  });

  it("forwards cancellation to the HTTP transport before a fetch", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const controller = new AbortController();
    controller.abort();
    await expect(
      markets().getSparklines(query, { signal: controller.signal })
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("surfaces rate limiting and shared outages without reusing old data", async () => {
    const recovered = {
      ...response,
      series: [{ ...fresh, points: [[1797265800000, 10.55]] }],
    };
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(Response.json(response))
      .mockResolvedValueOnce(
        new Response(null, {
          status: 429,
          headers: { "Retry-After": "4" },
        })
      )
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(Response.json(recovered));
    vi.stubGlobal("fetch", fetch);
    const client = markets();

    await expect(client.getSparklines(query)).resolves.toEqual(response);
    await expect(client.getSparklines(query)).rejects.toMatchObject({
      status: 429,
      retryAfterSeconds: 4,
    });
    await expect(client.getSparklines(query)).rejects.toMatchObject({
      status: 503,
    });
    await expect(client.getSparklines(query)).resolves.toEqual(recovered);
  });
});
