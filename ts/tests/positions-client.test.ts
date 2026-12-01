import { describe, expect, it } from "vitest";

import { V1PositionsClient } from "@/api/positions";
import type { HttpTransport } from "@/http";
import { appendQueryParams } from "@/http/transport";
import positionEvents from "./mocks/position-events.json";
import positionSeries from "./mocks/position-series.json";
import positionTrades from "./mocks/position-trades.json";
import positions from "./mocks/positions.json";

const USER = "8kJ4vzHq9QXcQnJ8m7S5TP1vY5Y7J2tq7xQ3rFvR2nFx";
const POSITION = "3-312500000-12-4";

const responseFor = (url: URL): unknown => {
  const path = url.pathname;
  if (path.endsWith("/events")) return positionEvents;
  if (path.endsWith("/trades")) return positionTrades;
  if (path.endsWith("/series")) return positionSeries;
  if (path.endsWith("/positions")) return positions;
  return positions.data[0];
};

const recordingTransport = (urls: string[], body?: unknown): HttpTransport => ({
  fetch: async (_method, endpoint, options) => {
    const url = new URL(endpoint, "https://api.test");
    if (options?.params) appendQueryParams(url, options.params);
    urls.push(`${url.pathname}${url.search}`);
    return new Response(JSON.stringify(body ?? responseFor(url)), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  },
});

describe("V1PositionsClient", () => {
  it("sends the trader selection and decodes future variants as unknown", async () => {
    const urls: string[] = [];
    const client = new V1PositionsClient(recordingTransport(urls));

    const list = await client.getUserPositions(USER, {
      traderPdaIndex: 1,
      marketSymbol: "SOL",
      status: "closed",
      limit: 2,
    });
    expect(list.hasMore).toBe(true);
    expect(list.nextCursor).toBe("older+/=");
    expect(list.data[0]).toMatchObject({
      side: "long",
      status: "closed",
      closeReason: "takeProfit",
      closeKey: { slot: 312540000, slotIndex: 3, eventIndex: 1 },
      netPnl: "11.5",
    });
    expect(list.data[1]).toMatchObject({
      side: "short",
      status: "unknown",
      closeReason: "unknown",
      closeKey: null,
      reversedFrom: "3-312550000-1-0",
      complete: false,
    });
    expect(list.data[1]).not.toHaveProperty("maxLeverage");

    await client.getUserPositions(USER, {
      traderPdaIndex: 0,
      at: {
        trade: { slot: 312540000, slotIndex: 3, eventIndex: 1 },
        subaccountIndex: 2,
        marketSymbol: "SOL",
      },
    });
    const summary = await client.getUserPosition(USER, POSITION, 1);
    expect(summary.userPubkey).toBe(USER);
    await client.getPosition(POSITION);
    await client.getPosition("../users/x?y");

    const events = await client.getUserPositionEvents(USER, POSITION, {
      traderPdaIndex: 1,
      limit: 50,
    });
    expect(events.data.map((event) => event.kind)).toEqual([
      "open",
      "funding",
      "unknown",
      "close",
    ]);
    expect(events.data[1].price).toBeNull();
    expect(events.data[3].tpsl).toBe("takeProfit");

    const trades = await client.getUserPositionTrades(USER, POSITION, {
      traderPdaIndex: 1,
      cursor: "312500000-12-4",
    });
    expect(trades.data[0]).toMatchObject({
      action: "open",
      tradeType: "limit",
      liquidity: "maker",
      fees: "-0.05",
    });
    expect(trades.data[1]).toMatchObject({
      action: "unknown",
      tradeType: "unknown",
      liquidity: "taker",
      tpsl: "unknown",
    });

    const series = await client.getUserPositionSeries(USER, POSITION, {
      traderPdaIndex: 1,
      resolution: "1h",
    });
    expect(series.resolution).toBe("1h");
    expect(series.points[0].liquidationPrice).toBe("95.4");
    expect(series.points[1].markPrice).toBeNull();

    expect(urls).toEqual([
      `/v1/users/${USER}/positions?traderPdaIndex=1&marketSymbol=SOL&status=closed&limit=2`,
      `/v1/users/${USER}/positions?traderPdaIndex=0&at=312540000-3-1&atSubaccountIndex=2&atMarketSymbol=SOL`,
      `/v1/users/${USER}/positions/${POSITION}?traderPdaIndex=1`,
      `/v1/positions/${POSITION}`,
      "/v1/positions/..%2Fusers%2Fx%3Fy",
      `/v1/users/${USER}/positions/${POSITION}/events?traderPdaIndex=1&limit=50`,
      `/v1/users/${USER}/positions/${POSITION}/trades?traderPdaIndex=1&cursor=312500000-12-4`,
      `/v1/users/${USER}/positions/${POSITION}/series?traderPdaIndex=1&resolution=1h`,
    ]);
  });

  it("rejects a malformed known field", async () => {
    const client = new V1PositionsClient(
      recordingTransport([], { ...positions.data[0], side: 1 })
    );

    await expect(client.getPosition(POSITION)).rejects.toThrow();
  });
});
