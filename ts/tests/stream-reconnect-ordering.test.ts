import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createL2BookAdapter,
  createPhoenixOrderbookManager,
  createPhoenixTraderStateManager,
  createTraderStateAdapter,
  type TraderStateSnapshotResponse,
} from "@/index";
import { createWsClient } from "@/ws/WsClient";

class MockWebSocket {
  static instances: MockWebSocket[] = [];
  readyState = 0;
  onopen: (() => void) | null = null;
  onmessage: ((evt: { data: string }) => void) | null = null;
  onclose: ((evt: { code: number; reason?: string }) => void) | null = null;
  onerror: (() => void) | null = null;

  constructor(
    public url: string,
    public protocol?: string | string[]
  ) {
    MockWebSocket.instances.push(this);
  }

  open() {
    this.readyState = 1;
    this.onopen?.();
  }

  send() {}

  close() {}

  drop() {
    this.readyState = 3;
    this.onclose?.({ code: 1006 });
  }

  receive(frame: unknown) {
    this.onmessage?.({ data: JSON.stringify(frame) });
  }
}

const waitUntil = async (predicate: () => boolean): Promise<void> => {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (predicate()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("condition not met before timeout");
};

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

const createClient = () =>
  createWsClient({
    url: "wss://example.com/v1/ws",
    authMode: "anonymous",
    connectMode: "lazy",
    backoff: { baseMs: 0, maxMs: 0 },
    heartbeat: false,
  });

/** Drops the current socket and opens the client's replacement socket. */
const replaceSocket = async (
  current: MockWebSocket
): Promise<MockWebSocket> => {
  const count = MockWebSocket.instances.length;
  current.drop();
  await waitUntil(() => MockWebSocket.instances.length > count);
  const next = MockWebSocket.instances[count]!;
  next.open();
  return next;
};

const CAPABILITIES = {
  flags: 1,
  state: "active" as const,
  capabilities: {
    placeLimitOrder: { immediate: true, viaColdActivation: false },
    placeMarketOrder: { immediate: true, viaColdActivation: false },
    riskIncreasingTrade: { immediate: true, viaColdActivation: false },
    riskReducingTrade: { immediate: true, viaColdActivation: false },
    depositCollateral: { immediate: true, viaColdActivation: false },
    withdrawCollateral: { immediate: true, viaColdActivation: false },
  },
};

const snapshotResponse = (): TraderStateSnapshotResponse => ({
  authority: "authority-1",
  traderPdaIndex: 0,
  slot: 10,
  slotIndex: 0,
  snapshot: {
    version: 1,
    capabilities: CAPABILITIES,
    makerFeeOverrideMultiplier: 1,
    takerFeeOverrideMultiplier: 1,
    subaccounts: [
      {
        subaccountIndex: 0,
        sequence: 0,
        collateral: "1000",
        positions: [],
        orders: [],
        splines: [],
        triggers: [],
      },
    ],
  },
});

const traderDeltaFrame = (params: {
  slot: number;
  sequence: number;
  collateral: string;
  fillId?: string;
}) => ({
  channel: "traderState",
  authority: "authority-1",
  traderPdaIndex: 0,
  slot: params.slot,
  messageType: "delta",
  deltas: [
    {
      subaccountIndex: 0,
      sequence: params.sequence,
      collateral: params.collateral,
      tradeHistory: params.fillId
        ? [
            {
              timestamp: params.slot,
              slot: params.slot,
              slotIndex: 0,
              instructionIndex: 0,
              eventIndex: 0,
              market: "SOL-PERP",
              instructionType: "Fill",
              tradeType: "limit",
              fillId: params.fillId,
              baseQtyBefore: "0",
              baseQtyAfter: "1",
              size: "1",
              liquidity: "taker",
              price: "100",
              fee: "0.01",
              realizedPnl: "0",
              signature: `sig-${params.fillId}`,
            },
          ]
        : [],
    },
  ],
});

const traderSnapshotFrame = (params: {
  slot: number;
  sequence: number;
  collateral: string;
}) => ({
  channel: "traderState",
  authority: "authority-1",
  traderPdaIndex: 0,
  slot: params.slot,
  messageType: "snapshot",
  version: 1,
  capabilities: CAPABILITIES,
  makerFeeOverrideMultiplier: 1,
  takerFeeOverrideMultiplier: 1,
  subaccounts: [
    {
      subaccountIndex: 0,
      sequence: params.sequence,
      collateral: params.collateral,
      positions: [],
      orders: [],
      splines: [],
      triggers: [],
    },
  ],
});

const l2BookFrame = (slot: number, bid: number) => ({
  channel: "l2Book",
  coin: "SOL-PERP",
  timestamp: 1_700_000_000,
  slot,
  slotIndex: 0,
  bids: [[bid, 1]],
  asks: [[bid + 2, 1]],
});

beforeEach(() => {
  vi.stubGlobal("WebSocket", MockWebSocket as unknown as typeof WebSocket);
});

afterEach(() => {
  vi.unstubAllGlobals();
  MockWebSocket.instances.length = 0;
});

describe("stream ordering across transport resubscription", () => {
  it("restarts delta sequencing on the replacement socket and keeps its pre-snapshot fill", async () => {
    const client = createClient();
    const manager = createPhoenixTraderStateManager({
      api: { getTraderStateSnapshot: async () => snapshotResponse() },
      traderState: createTraderStateAdapter(client),
    });
    const resource = manager.resource({
      authority: "authority-1",
      traderPdaIndex: 0,
    });
    const release = resource.retain();
    await resource.ready();

    await waitUntil(() => MockWebSocket.instances.length === 1);
    const first = MockWebSocket.instances[0]!;
    first.open();
    first.receive(
      traderSnapshotFrame({ slot: 11, sequence: 6, collateral: "1000" })
    );
    first.receive(
      traderDeltaFrame({
        slot: 12,
        sequence: 7,
        collateral: "1100",
        fillId: "fill-a",
      })
    );
    await waitUntil(() => resource.subaccount(0)?.collateral === "1100");

    const second = await replaceSocket(first);
    // A new server subscription numbers deltas from 1 and sends pending
    // deltas before its snapshot, which carries no history.
    second.receive(
      traderDeltaFrame({
        slot: 13,
        sequence: 1,
        collateral: "1200",
        fillId: "fill-b",
      })
    );
    second.receive(
      traderSnapshotFrame({ slot: 13, sequence: 1, collateral: "1200" })
    );
    await settle();

    expect(resource.subaccount(0)?.collateral).toBe("1200");
    expect(
      resource.subaccount(0)?.tradeHistory.map((row) => row.fillId)
    ).toEqual(["fill-a", "fill-b"]);

    // Sequence 2 follows the replacement snapshot, not the old socket's 7.
    second.receive(
      traderDeltaFrame({ slot: 14, sequence: 2, collateral: "1300" })
    );
    await settle();
    expect(resource.subaccount(0)?.collateral).toBe("1300");

    release();
    manager.close();
    client.close();
  });

  it("accepts a lower-slot orderbook baseline from the replacement socket", async () => {
    const client = createClient();
    const manager = createPhoenixOrderbookManager({
      l2Book: createL2BookAdapter(client),
    });
    const resource = manager.resource("SOL-PERP");
    const release = resource.retain();

    await waitUntil(() => MockWebSocket.instances.length === 1);
    const first = MockWebSocket.instances[0]!;
    first.open();
    first.receive(l2BookFrame(105, 100));
    await waitUntil(() => resource.snapshot()?.slot === 105n);

    const second = await replaceSocket(first);
    second.receive(l2BookFrame(103, 90));
    await settle();

    expect(resource.snapshot()?.slot).toBe(103n);
    expect(resource.snapshot()?.bestBid?.price).toBe(90);

    // Within the replacement connection, older books are still rejected.
    second.receive(l2BookFrame(102, 80));
    await settle();
    expect(resource.snapshot()?.bestBid?.price).toBe(90);

    release();
    manager.close();
    client.close();
  });
});
