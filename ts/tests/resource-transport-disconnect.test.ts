import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createPhoenixOrderbookManager,
  createPhoenixTraderStateManager,
  createPhoenixWsClient,
  type TraderStateSnapshotResponse,
} from "@/index";

class MockWebSocket {
  static instances: MockWebSocket[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((evt: { data: string }) => void) | null = null;
  onclose: ((evt: { code: number; reason?: string }) => void) | null = null;
  onerror: (() => void) | null = null;

  constructor(
    public url: string,
    public protocol?: string | string[]
  ) {
    MockWebSocket.instances.push(this);
    queueMicrotask(() => this.onopen?.());
  }

  send() {}

  close() {}

  deliver(message: unknown) {
    this.onmessage?.({ data: JSON.stringify(message) });
  }

  drop() {
    this.onclose?.({ code: 1006, reason: "" });
  }
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  MockWebSocket.instances.length = 0;
});

const createStreams = () => {
  vi.useFakeTimers();
  vi.stubGlobal("WebSocket", MockWebSocket);
  return createPhoenixWsClient({
    url: "wss://example.com/v1/ws",
    authMode: "anonymous",
    backoff: { baseMs: 100, maxMs: 100 },
  });
};

const latestSocket = () => MockWebSocket.instances.at(-1)!;

const l2BookFrame = (slot: number, bid: number) => ({
  channel: "l2Book",
  coin: "SOL-PERP",
  timestamp: 1_700_000_000 + slot,
  slot,
  bids: [[bid, 1]],
  asks: [[bid + 2, 1]],
});

const traderStateFrame = (slot: number) => ({
  channel: "traderState",
  authority: "authority-1",
  traderPdaIndex: 0,
  slot: String(slot),
  messageType: "delta",
  deltas: [],
});

const traderSnapshot: TraderStateSnapshotResponse = {
  authority: "authority-1",
  traderPdaIndex: 0,
  slot: 10,
  slotIndex: 1,
  snapshot: {
    version: 1,
    capabilities: {
      flags: 1,
      state: "active",
      capabilities: {
        placeLimitOrder: { immediate: true, viaColdActivation: false },
        placeMarketOrder: { immediate: true, viaColdActivation: false },
        riskIncreasingTrade: { immediate: true, viaColdActivation: false },
        riskReducingTrade: { immediate: true, viaColdActivation: false },
        depositCollateral: { immediate: true, viaColdActivation: false },
        withdrawCollateral: { immediate: true, viaColdActivation: false },
      },
    },
    makerFeeOverrideMultiplier: 1,
    takerFeeOverrideMultiplier: 1,
    subaccounts: [
      {
        subaccountIndex: 0,
        sequence: 1,
        collateral: "1000",
        positions: [],
        orders: [],
        splines: [],
        triggers: [],
      },
    ],
  },
};

const traderSnapshotFrame = (slot: number) => ({
  ...traderStateFrame(slot),
  messageType: "snapshot",
  ...traderSnapshot.snapshot,
});

describe("retained resources across a websocket transport drop", () => {
  it("marks the orderbook disconnected on socket close and live again after reconnect", async () => {
    const streams = createStreams();
    const manager = createPhoenixOrderbookManager({
      api: {
        getOrderbook: async (symbol) => ({
          symbol,
          slot: 1,
          timestamp: 1_700_000_000,
          bids: [[100, 1]],
          asks: [[102, 1]],
        }),
      },
      l2Book: streams.l2Book,
    });
    const resource = manager.resource("SOL-PERP");
    const release = resource.retain();
    await vi.advanceTimersByTimeAsync(0);

    latestSocket().deliver(l2BookFrame(2, 101));
    await vi.advanceTimersByTimeAsync(0);
    expect(resource.status()).toMatchObject({
      health: "live",
      isConnected: true,
    });

    latestSocket().drop();
    await vi.advanceTimersByTimeAsync(0);
    expect(resource.status()).toMatchObject({
      health: "recovering",
      isConnected: false,
    });
    expect(resource.snapshot()?.slot).toBe(2n);
    expect(resource.snapshot()?.bestBid?.price).toBe(101);

    await vi.advanceTimersByTimeAsync(100);
    expect(MockWebSocket.instances).toHaveLength(2);
    latestSocket().deliver(l2BookFrame(3, 105));
    await vi.advanceTimersByTimeAsync(0);
    expect(resource.status()).toMatchObject({
      health: "live",
      isConnected: true,
    });
    expect(resource.snapshot()?.bestBid?.price).toBe(105);

    streams.close();
    expect(resource.status()).toMatchObject({
      health: "recovering",
      isConnected: false,
    });

    release();
    manager.close();
  });

  it("marks trader state disconnected on socket close and live again after reconnect", async () => {
    const streams = createStreams();
    const manager = createPhoenixTraderStateManager({
      api: { getTraderStateSnapshot: async () => traderSnapshot },
      traderState: streams.traderState,
    });
    const resource = manager.resource({
      authority: "authority-1",
      traderPdaIndex: 0,
    });
    const release = resource.retain();
    await vi.advanceTimersByTimeAsync(0);

    // A connection opens with its baseline snapshot.
    latestSocket().deliver(traderSnapshotFrame(11));
    await vi.advanceTimersByTimeAsync(0);
    expect(resource.status()).toMatchObject({
      health: "live",
      isConnected: true,
    });

    latestSocket().drop();
    await vi.advanceTimersByTimeAsync(0);
    expect(resource.status()).toMatchObject({
      health: "recovering",
      isConnected: false,
    });
    expect(resource.snapshot()?.slot).toBe(11n);
    expect(resource.subaccount(0)?.collateral).toBe("1000");

    await vi.advanceTimersByTimeAsync(100);
    expect(MockWebSocket.instances).toHaveLength(2);
    latestSocket().deliver(traderSnapshotFrame(12));
    await vi.advanceTimersByTimeAsync(0);
    expect(resource.status()).toMatchObject({
      health: "live",
      isConnected: true,
    });
    expect(resource.snapshot()?.slot).toBe(12n);

    release();
    manager.close();
    streams.close();
  });

  it("keeps a position closed during the outage from returning to live state on an early delta", async () => {
    const streams = createStreams();
    const manager = createPhoenixTraderStateManager({
      api: { getTraderStateSnapshot: async () => traderSnapshot },
      traderState: streams.traderState,
    });
    const resource = manager.resource({
      authority: "authority-1",
      traderPdaIndex: 0,
    });
    const release = resource.retain();
    await vi.advanceTimersByTimeAsync(0);
    latestSocket().deliver({
      ...traderSnapshotFrame(11),
      subaccounts: [
        {
          ...traderSnapshot.snapshot.subaccounts[0],
          positions: [
            {
              symbol: "SOL-PERP",
              positionSequenceNumber: "1",
              basePositionLots: "2",
              entryPriceTicks: "100",
              virtualQuotePositionLots: "-200",
              unsettledFundingQuoteLots: "0",
              accumulatedFundingQuoteLots: "0",
              takeProfitTriggers: [],
              stopLossTriggers: [],
              conditionalTakeProfitTriggers: [],
              conditionalStopLossTriggers: [],
            },
          ],
        },
      ],
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(resource.position(0, "SOL-PERP")?.basePositionLots).toBe("2");

    latestSocket().drop();
    await vi.advanceTimersByTimeAsync(100);
    latestSocket().deliver(traderStateFrame(12));
    await vi.advanceTimersByTimeAsync(0);
    expect(resource.status()).toMatchObject({
      health: "recovering",
      isConnected: false,
    });
    expect(resource.snapshot()?.slot).toBe(11n);

    latestSocket().deliver(traderSnapshotFrame(12));
    await vi.advanceTimersByTimeAsync(0);
    expect(resource.status()).toMatchObject({
      health: "live",
      isConnected: true,
    });
    expect(resource.position(0, "SOL-PERP")).toBeNull();
    release();
    manager.close();
    streams.close();
  });

  it("keeps trader state recovering when a reconnected socket drops before its first frame is read", async () => {
    const streams = createStreams();
    const manager = createPhoenixTraderStateManager({
      api: { getTraderStateSnapshot: async () => traderSnapshot },
      traderState: streams.traderState,
    });
    const resource = manager.resource({
      authority: "authority-1",
      traderPdaIndex: 0,
    });
    const release = resource.retain();
    await vi.advanceTimersByTimeAsync(0);

    latestSocket().deliver(traderStateFrame(11));
    await vi.advanceTimersByTimeAsync(0);
    latestSocket().drop();
    await vi.advanceTimersByTimeAsync(100);
    expect(MockWebSocket.instances).toHaveLength(2);

    // The second socket's frame is still queued when that socket drops.
    latestSocket().deliver(traderSnapshotFrame(12));
    latestSocket().drop();
    await vi.advanceTimersByTimeAsync(0);
    expect(resource.status()).toMatchObject({
      health: "recovering",
      isConnected: false,
    });

    await vi.advanceTimersByTimeAsync(100);
    expect(MockWebSocket.instances).toHaveLength(3);
    latestSocket().deliver(traderSnapshotFrame(13));
    await vi.advanceTimersByTimeAsync(0);
    expect(resource.status()).toMatchObject({
      health: "live",
      isConnected: true,
    });

    release();
    manager.close();
    streams.close();
  });
});
