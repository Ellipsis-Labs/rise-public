import { describe, expect, it } from "vitest";
import { createPhoenixOrderbookManager, type L2BookUpdate } from "@/index";

const createL2BookPort = () => {
  const queues: Array<{
    symbol: string;
    bypassExecutionBand?: boolean;
    push: (message: L2BookUpdate) => boolean;
    close: () => void;
  }> = [];

  return {
    queues,
    l2Book: (
      symbol: string,
      optionsOrSignal?: { bypassExecutionBand?: boolean } | AbortSignal,
      signal?: AbortSignal
    ) => {
      const options =
        optionsOrSignal instanceof AbortSignal ? undefined : optionsOrSignal;
      const resolvedSignal =
        optionsOrSignal instanceof AbortSignal ? optionsOrSignal : signal;
      const values: L2BookUpdate[] = [];
      const waiters: Array<(result: IteratorResult<L2BookUpdate>) => void> = [];
      let closed = false;

      const queue = {
        push(message: L2BookUpdate) {
          if (closed) return false;
          const waiter = waiters.shift();
          if (waiter) {
            waiter({ value: message, done: false });
            return true;
          }
          values.push(message);
          return true;
        },
        close() {
          if (closed) return;
          closed = true;
          while (waiters.length > 0) {
            waiters.shift()?.({ value: undefined, done: true });
          }
        },
        [Symbol.asyncIterator]() {
          return {
            next: () => {
              if (values.length > 0) {
                return Promise.resolve({
                  value: values.shift()!,
                  done: false,
                });
              }
              if (closed) {
                return Promise.resolve({ value: undefined, done: true });
              }
              return new Promise<IteratorResult<L2BookUpdate>>((resolve) => {
                waiters.push(resolve);
              });
            },
            return: async () => {
              queue.close();
              return { value: undefined, done: true };
            },
          };
        },
      };

      resolvedSignal?.addEventListener("abort", () => queue.close(), {
        once: true,
      });
      const entry = {
        symbol,
        bypassExecutionBand: options?.bypassExecutionBand,
        push: (message: L2BookUpdate) => queue.push(message),
        close: () => queue.close(),
      };
      queues.push(entry);
      return queue;
    },
  };
};

const waitUntil = async (predicate: () => boolean): Promise<void> => {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (predicate()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("condition not met before timeout");
};

describe("orderbook manager", () => {
  it("preserves the backend symbol spelling in snapshots and updates", async () => {
    const { queues, l2Book } = createL2BookPort();
    const manager = createPhoenixOrderbookManager({
      api: {
        getOrderbook: async () => ({
          symbol: "kBONK",
          slot: 1,
          timestamp: 1_700_000_000,
          bids: [],
          asks: [],
        }),
      },
      l2Book,
    });
    const resource = manager.resource("KBONK");
    expect(resource.symbol).toBe("KBONK");
    const release = resource.retain();
    expect((await resource.ready())?.symbol).toBe("kBONK");
    expect(resource.symbol).toBe("kBONK");
    expect(resource.store.getState().symbol).toBe("kBONK");
    await waitUntil(() => queues.length > 0);
    queues.at(-1)!.push({
      market: "kBONK",
      ts: 1_700_000_500,
      slot: 2n,
      bids: [],
      asks: [],
    });
    await waitUntil(() => resource.snapshot()?.slot === 2n);
    expect(resource.snapshot()?.symbol).toBe("kBONK");
    release();
    manager.close();
  });

  it("bootstraps a resource from the HTTP snapshot and exposes derived state", async () => {
    const manager = createPhoenixOrderbookManager({
      api: {
        getOrderbook: async () => ({
          symbol: "SOL-PERP",
          slot: 1,
          timestamp: 1_700_000_000,
          bids: [[100, 2]],
          asks: [[102, 3]],
          mid: 101,
        }),
      },
    });

    const resource = manager.resource("sol-perp");

    expect(resource.store.getState().status.health).toBe("cold");

    const book = await resource.ready();
    expect(book?.symbol).toBe("SOL-PERP");
    expect(book?.bypassExecutionBand).toBe(false);
    expect(book?.bestBid?.price).toBe(100);
    expect(book?.bestAsk?.price).toBe(102);
    expect(book?.mid).toBe(101);
    expect(book?.spread).toBe(2);

    const state = resource.store.getState();
    expect(state.bypassExecutionBand).toBe(false);
    expect(state.status.health).toBe("bootstrapped");
    expect(state.bids[0]?.size).toBe(2);
    expect(state.asks[0]?.size).toBe(3);

    manager.close();
  });

  it("streams live orderbook updates through retained resources", async () => {
    const { queues, l2Book } = createL2BookPort();
    const manager = createPhoenixOrderbookManager({
      api: {
        getOrderbook: async (symbol) => ({
          symbol,
          slot: 1,
          timestamp: 1_700_000_000,
          bids: [[100, 2]],
          asks: [[102, 3]],
          mid: 101,
        }),
      },
      l2Book,
    });

    const resource = manager.resource("SOL-PERP");
    const release = resource.retain();

    await resource.ready();
    await waitUntil(() => queues.length > 0);

    queues.at(-1)!.push({
      market: "SOL-PERP",
      ts: 1_700_000_500,
      slot: 2n,
      bids: [[101, 4]],
      asks: [[103, 5]],
    });

    await waitUntil(() => resource.store.getState().status.health === "live");

    const state = resource.store.getState();
    expect(state.status.isConnected).toBe(true);
    expect(state.bestBid?.price).toBe(101);
    expect(state.bestAsk?.price).toBe(103);
    expect(state.mid).toBe(102);
    expect(state.spread).toBe(2);

    release();
    expect(resource.store.getState().status.isConnected).toBe(false);

    manager.close();
  });

  it("keeps bypassExecutionBand resources distinct and threads the flag through bootstrap and stream", async () => {
    const apiCalls: Array<{
      symbol: string;
      bypassExecutionBand?: boolean;
    }> = [];
    const { queues, l2Book } = createL2BookPort();
    const manager = createPhoenixOrderbookManager({
      api: {
        getOrderbook: async (symbol, options) => {
          apiCalls.push({
            symbol,
            bypassExecutionBand: options?.bypassExecutionBand,
          });
          return {
            symbol,
            slot: 1,
            timestamp: 1_700_000_000,
            bids: options?.bypassExecutionBand ? [[100, 8]] : [[100, 2]],
            asks: options?.bypassExecutionBand ? [[102, 9]] : [[102, 3]],
            mid: 101,
          };
        },
      },
      l2Book,
    });

    const filtered = manager.resource("SOL-PERP");
    const bypassed = manager.resource("SOL-PERP", {
      bypassExecutionBand: true,
    });
    const release = bypassed.retain();

    expect(filtered).not.toBe(bypassed);
    expect(filtered.key).toBe("orderbook:sol-perp");
    expect(bypassed.key).toBe("orderbook:sol-perp:bypassExecutionBand");
    expect(manager.peek("SOL-PERP")).toBe(filtered);
    expect(manager.peek("SOL-PERP", { bypassExecutionBand: true })).toBe(
      bypassed
    );

    const book = await bypassed.ready();

    expect(apiCalls).toEqual([
      { symbol: "SOL-PERP", bypassExecutionBand: true },
    ]);
    expect(book?.bypassExecutionBand).toBe(true);
    expect(book?.bids[0]?.size).toBe(8);
    expect(bypassed.store.getState().bypassExecutionBand).toBe(true);

    await waitUntil(() => queues.length > 0);
    expect(queues.at(-1)?.bypassExecutionBand).toBe(true);

    queues.at(-1)!.push({
      market: "SOL-PERP",
      ts: 1_700_000_500,
      slot: 2n,
      bids: [[101, 10]],
      asks: [[103, 11]],
      bypassExecutionBand: true,
    });

    await waitUntil(() => bypassed.store.getState().status.health === "live");
    expect(bypassed.snapshot()?.bypassExecutionBand).toBe(true);
    expect(bypassed.store.getState().bestBid?.size).toBe(10);

    release();
    manager.close();
  });

  it("marks isConnected false on stream error while preserving the last snapshot", async () => {
    let attempts = 0;
    const manager = createPhoenixOrderbookManager({
      api: {
        getOrderbook: async (symbol) => ({
          symbol,
          slot: 1,
          timestamp: 1_700_000_000,
          bids: [[100, 2]],
          asks: [[102, 3]],
          mid: 101,
        }),
      },
      resyncBackoffMs: 60_000,
      l2Book: async function* () {
        attempts += 1;
        if (attempts === 1) {
          yield {
            market: "SOL-PERP",
            ts: 1_700_000_500,
            slot: 2n,
            bids: [[101, 5]],
            asks: [[103, 4]],
          };
          throw new Error("stream dropped");
        }
      },
    });

    const resource = manager.resource("SOL-PERP");
    const release = resource.retain();

    await waitUntil(() => resource.status().error !== null);
    expect(resource.status().health).toBe("recovering");
    expect(resource.status().isConnected).toBe(false);
    expect(resource.snapshot()?.slot).toBe(2n);

    release();
    manager.close();
  });

  it("keeps a live stream connected when an HTTP refresh fails", async () => {
    const { queues, l2Book } = createL2BookPort();
    let failHttp = false;
    const manager = createPhoenixOrderbookManager({
      api: {
        getOrderbook: async (symbol) => {
          if (failHttp) throw new Error("http unavailable");
          return {
            symbol,
            slot: 1,
            timestamp: 1_700_000_000,
            bids: [[100, 2]],
            asks: [[102, 3]],
          };
        },
      },
      l2Book,
    });

    const resource = manager.resource("SOL-PERP");
    const release = resource.retain();
    await resource.ready();
    await waitUntil(() => queues.length > 0);
    queues.at(-1)!.push({
      market: "SOL-PERP",
      ts: 1_700_000_500,
      slot: 2n,
      bids: [[101, 4]],
      asks: [[103, 5]],
    });
    await waitUntil(() => resource.status().health === "live");

    failHttp = true;
    await expect(resource.refresh()).rejects.toThrow("http unavailable");

    expect(resource.status()).toMatchObject({
      health: "live",
      isConnected: true,
      isLoading: false,
    });
    expect(resource.status().error?.message).toBe("http unavailable");
    expect(resource.snapshot()?.slot).toBe(2n);

    release();
    manager.close();
  });

  it("preserves status reference and skips notifications on duplicate live frames", async () => {
    const { queues, l2Book } = createL2BookPort();
    const manager = createPhoenixOrderbookManager({
      api: {
        getOrderbook: async (symbol) => ({
          symbol,
          slot: 1,
          timestamp: 1_700_000_000,
          bids: [[100, 2]],
          asks: [[102, 3]],
          mid: 101,
        }),
      },
      l2Book,
    });

    const resource = manager.resource("SOL-PERP");
    const release = resource.retain();
    await waitUntil(() => queues.length > 0);

    queues[0]!.push({
      market: "SOL-PERP",
      ts: 1_700_000_500,
      slot: 2n,
      bids: [[101, 5]],
      asks: [[103, 4]],
    });
    await waitUntil(() => resource.status().health === "live");

    const statusBefore = resource.status();
    let notifications = 0;
    const unsub = resource.subscribe(() => {
      notifications += 1;
    });

    // Identical frame should not notify subscribers or allocate a new status
    queues[0]!.push({
      market: "SOL-PERP",
      ts: 1_700_000_500,
      slot: 2n,
      bids: [[101, 5]],
      asks: [[103, 4]],
    });
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(notifications).toBe(0);
    expect(resource.status()).toBe(statusBefore);

    // Price change on live stream keeps the same status object reference
    queues[0]!.push({
      market: "SOL-PERP",
      ts: 1_700_000_600,
      slot: 3n,
      bids: [[101.5, 5]],
      asks: [[103, 4]],
    });
    await waitUntil(() => resource.snapshot()?.slot === 3n);
    expect(resource.status()).toBe(statusBefore);

    unsub();
    release();
    manager.close();
  });

  it("ignores slot regressions within an epoch and pauses/resumes streams via setActive", async () => {
    const { queues, l2Book } = createL2BookPort();
    const manager = createPhoenixOrderbookManager({
      api: {
        getOrderbook: async (symbol) => ({
          symbol,
          slot: 1,
          timestamp: 1_700_000_000,
          bids: [[100, 2]],
          asks: [[102, 3]],
          mid: 101,
        }),
      },
      l2Book,
    });

    const resource = manager.resource("SOL-PERP");
    const release = resource.retain();
    await waitUntil(() => queues.length === 1);

    queues[0]!.push({
      market: "SOL-PERP",
      ts: 1_700_000_500,
      slot: 5n,
      bids: [[105, 1]],
      asks: [[107, 1]],
    });
    await waitUntil(() => resource.snapshot()?.slot === 5n);
    expect(resource.store.getState().source).toBe("live");

    // Out-of-order lower slot within the same epoch must be ignored
    queues[0]!.push({
      market: "SOL-PERP",
      ts: 1_700_000_400,
      slot: 3n,
      bids: [[90, 9]],
      asks: [[92, 9]],
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(resource.snapshot()?.slot).toBe(5n);
    expect(resource.snapshot()?.bestBid?.price).toBe(105);

    // Pausing stops the active stream while preserving cached data; resuming opens a new stream
    manager.setActive?.(false);
    expect(resource.status().isConnected).toBe(false);
    expect(resource.snapshot()?.slot).toBe(5n);

    manager.setActive?.(true);
    await waitUntil(() => queues.length === 2);

    release();
    manager.close();
  });

  it("keeps a live book over equal-slot, unslotted, and older slot-index updates", async () => {
    const { queues, l2Book } = createL2BookPort();
    let httpSlot: number | null = 1;
    const manager = createPhoenixOrderbookManager({
      api: {
        getOrderbook: async (symbol) => ({
          symbol,
          slot: httpSlot,
          timestamp: 1_700_000_000,
          bids: [[50, 1]],
          asks: [[52, 1]],
        }),
      },
      l2Book,
    });
    const resource = manager.resource("SOL-PERP");
    const release = resource.retain();
    await waitUntil(() => queues.length === 1);

    queues[0]!.push({
      market: "SOL-PERP",
      ts: 1_700_000_500,
      slot: 5n,
      slotIndex: 2,
      bids: [[105, 1]],
      asks: [[107, 1]],
    });
    await waitUntil(() => resource.snapshot()?.bestBid?.price === 105);

    httpSlot = 5;
    await resource.refresh();
    expect(resource.snapshot()?.bestBid?.price).toBe(105);
    expect(resource.store.getState().source).toBe("live");

    httpSlot = null;
    await resource.refresh();
    expect(resource.snapshot()?.bestBid?.price).toBe(105);
    expect(resource.store.getState().source).toBe("live");

    queues[0]!.push({
      market: "SOL-PERP",
      ts: 1_700_000_400,
      slot: 5n,
      slotIndex: 1,
      bids: [[90, 1]],
      asks: [[92, 1]],
    });
    queues[0]!.push({
      market: "SOL-PERP",
      ts: 1_700_000_600,
      slot: 5n,
      slotIndex: 3,
      bids: [[106, 1]],
      asks: [[108, 1]],
    });
    await waitUntil(() => resource.snapshot()?.bestBid?.price === 106);

    httpSlot = 6;
    await resource.refresh();
    expect(resource.snapshot()?.bestBid?.price).toBe(50);
    expect(resource.store.getState().source).toBe("fetch");

    release();
    manager.close();
  });

  it("does not fetch while paused and reports reconnect bootstrap failures", async () => {
    let calls = 0;
    let fail = false;
    const errors: unknown[] = [];
    const manager = createPhoenixOrderbookManager({
      api: {
        getOrderbook: async (symbol) => {
          calls += 1;
          if (fail) throw new Error("orderbook unavailable");
          return {
            symbol,
            slot: 1,
            timestamp: 1_700_000_000,
            bids: [[100, 1]],
            asks: [[102, 1]],
          };
        },
      },
      onBackgroundError: (error) => errors.push(error),
    });
    manager.setActive?.(false);
    const resource = manager.resource("SOL-PERP");
    const release = resource.retain();
    resource.reconnect();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(calls).toBe(0);

    manager.setActive?.(true);
    await waitUntil(() => resource.snapshot()?.slot === 1n);
    expect(calls).toBe(1);

    fail = true;
    resource.reconnect();
    expect(resource.status().isConnected).toBe(false);
    await waitUntil(() => errors.length === 1);
    expect(calls).toBe(2);
    expect(errors).toEqual([new Error("orderbook unavailable")]);

    release();
    manager.close();
  });
});
