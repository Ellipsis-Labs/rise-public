import { describe, expect, it } from "vitest";
import {
  createPhoenixTraderStateManager,
  type PhoenixTraderStateStoreState,
  type TraderStateSnapshotResponse,
  type TraderStateUpdate,
} from "@/index";
import {
  tagStreamConnection,
  trackLiveStreamConnection,
} from "@/internal/_streamConnection";
import type { TransportAwareAsyncIterable } from "@/ws/adapters/_utils/updateStreamFactory";

const AUTHORITY = "authority-1";
const SYMBOL = "SOL-PERP";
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

const SEEDS = Number(process.env.TRADER_STATE_SEEDS ?? 120);
const STEPS_PER_SEED = 160;

/** Deterministic PRNG so a failing seed replays exactly. */
const createRandom = (seed: number) => {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
};

type Cursor = { slot: number; slotIndex: number };
/**
 * The chain at one point. Each subaccount has a version: the number of state
 * changes its index has had, across every time it was opened. Wire sequence
 * numbers are per connection, so state content is tied to the version
 * instead.
 */
type Truth = { cursor: Cursor; versions: ReadonlyMap<number, number> };

/** The orders a subaccount holds at `version`. */
type OrdersAt = (subaccountIndex: number, version: number) => number[];

const orderRow = (version: number, change?: "closed") => ({
  ...(change ? { change } : {}),
  orderSequenceNumber: String(version),
  side: "bid" as const,
  orderType: "limit",
  priceTicks: "100",
  priceUsd: "100",
  sizeRemainingLots: "1",
  initialSizeLots: "1",
  reduceOnly: false,
  status: "open",
});

const rangeFrom = (first: number, last: number) =>
  Array.from(
    { length: Math.max(0, last - first + 1) },
    (_, index) => first + index
  );

/**
 * Subaccount state at `version`: each change adds the order numbered by its
 * version and sets collateral to it, so state that skips a change is missing
 * that order. Emptying a subaccount closes all its orders.
 */
const subaccountSnapshot = (
  ordersAt: OrdersAt,
  subaccountIndex: number,
  version: number,
  sequence: number
) => ({
  subaccountIndex,
  sequence,
  collateral: String(version),
  positions: [],
  orders: [
    {
      symbol: SYMBOL,
      orders: ordersAt(subaccountIndex, version).map((order) =>
        orderRow(order)
      ),
    },
  ],
  splines: [],
  triggers: [],
});

const frameHeader = (cursor: Cursor) => ({
  authority: AUTHORITY,
  traderPdaIndex: 0,
  slot: BigInt(cursor.slot),
  slotIndex: cursor.slotIndex,
  version: 1,
  capabilities: CAPABILITIES,
  makerFeeOverrideMultiplier: 1,
  takerFeeOverrideMultiplier: 1,
});

const snapshotFrame = (
  ordersAt: OrdersAt,
  truth: Truth,
  sequences: ReadonlyMap<number, number>
): TraderStateUpdate => ({
  ...frameHeader(truth.cursor),
  messageType: "snapshot",
  subaccounts: Array.from(truth.versions, ([index, version]) =>
    subaccountSnapshot(ordersAt, index, version, sequences.get(index)!)
  ),
  deltas: [],
});

const deltaFrame = (
  cursor: Cursor,
  changes: ReadonlyArray<{
    subaccountIndex: number;
    version: number;
    sequence: number;
    /** Orders the change closes; set when it empties the subaccount. */
    closes?: readonly number[];
  }>
): TraderStateUpdate => ({
  ...frameHeader(cursor),
  messageType: "delta",
  subaccounts: [],
  deltas: changes.map(({ subaccountIndex, version, sequence, closes }) => ({
    subaccountIndex,
    sequence,
    collateral: String(version),
    positions: [],
    orders: [
      {
        symbol: SYMBOL,
        orders: closes
          ? closes.map((order) => orderRow(order, "closed"))
          : [orderRow(version)],
      },
    ],
    splines: [],
    triggers: [],
    tradeHistory: [],
    orderHistory: [],
  })),
});

const restResponse = (
  ordersAt: OrdersAt,
  truth: Truth
): TraderStateSnapshotResponse => ({
  authority: AUTHORITY,
  traderPdaIndex: 0,
  slot: truth.cursor.slot,
  slotIndex: truth.cursor.slotIndex,
  snapshot: {
    version: 1,
    capabilities: CAPABILITIES,
    makerFeeOverrideMultiplier: 1,
    takerFeeOverrideMultiplier: 1,
    // REST sequences are unrelated to any connection's.
    subaccounts: Array.from(truth.versions, ([index, version]) =>
      subaccountSnapshot(ordersAt, index, version, version)
    ),
  },
});

type Frame = {
  update: TraderStateUpdate;
  connection: number;
  /** Sent before its connection's opening snapshot, in the same flush. */
  preBaseline: boolean;
};

type Subscription = {
  queue: TraderStateUpdate[];
  notify: (() => void) | null;
  ended: boolean;
  connection: number;
  /** Last wire sequence per subaccount on the current connection. */
  sequences: Map<number, number>;
  /** Frames the server sent that the client has not read yet. */
  inFlight: Frame[];
  /** Connections whose opening snapshot has been delivered. */
  opened: Set<number>;
  /** Connections whose opening snapshot has been sent. */
  snapshotSent: Set<number>;
  disconnectListeners: Set<() => void>;
};

type PendingRest = {
  truth: Truth;
  resolve: (response: TraderStateSnapshotResponse) => void;
  reject: (error: Error) => void;
};

/**
 * A server for one trader. Subaccount versions advance one change at a time;
 * each connection numbers its deltas from its own opening snapshot, and like
 * `trader_subscription_store.rs` keeps numbering an index after it closes, so
 * a reopened index continues on the same connection. A connection's first
 * flush may send deltas before its opening snapshot. A subaccount is emptied
 * before it closes, and any subaccount may close, including the last one.
 * The network shuffles delta delivery within a connection, drops sockets
 * (leaving their frames queued), ends streams, and answers REST requests late
 * or from a stale replica.
 */
class Simulation {
  private truth: Truth = {
    cursor: { slot: 10, slotIndex: 0 },
    versions: new Map([
      [0, 1],
      [1, 1],
    ]),
  };
  private readonly history: Truth[] = [this.truth];
  private nextSubaccountIndex = 2;
  /** Last version of each closed index, for reopening it. */
  private readonly closed = new Map<number, number>();
  /** Versions at which each index was emptied. */
  private readonly emptied = new Map<number, Set<number>>();
  private subscription: Subscription | null = null;
  readonly pendingRest: PendingRest[] = [];

  constructor(private readonly random: () => number) {}

  get current(): Truth {
    return this.truth;
  }

  /**
   * Orders at `version`: one per change since the index was last emptied,
   * none at the version that emptied it.
   */
  readonly ordersAt: OrdersAt = (subaccountIndex, version) => {
    const emptied = this.emptied.get(subaccountIndex);
    if (emptied?.has(version)) return [];
    let first = 1;
    for (const at of emptied ?? []) {
      if (at < version) first = Math.max(first, at + 1);
    }
    return rangeFrom(first, version);
  };

  private chance(probability: number): boolean {
    return this.random() < probability;
  }

  private pick<T>(values: readonly T[]): T {
    return values[Math.floor(this.random() * values.length)];
  }

  private send(update: TraderStateUpdate): void {
    const subscription = this.subscription;
    if (!subscription || subscription.ended) return;
    subscription.inFlight.push({
      update,
      connection: subscription.connection,
      preBaseline: !subscription.snapshotSent.has(subscription.connection),
    });
  }

  private openConnection(): void {
    const subscription = this.subscription;
    if (!subscription || subscription.ended) return;
    subscription.sequences = new Map(
      Array.from(this.truth.versions.keys(), (index) => [
        index,
        Math.floor(this.random() * 5),
      ])
    );
    // The first flush may carry a change: its deltas go out before the
    // opening snapshot, which already includes them.
    if (this.chance(0.3)) this.advance();
    subscription.snapshotSent.add(subscription.connection);
    this.send(snapshotFrame(this.ordersAt, this.truth, subscription.sequences));
  }

  readonly traderState = (
    authority: string,
    traderPdaIndex: number,
    signal?: AbortSignal
  ): TransportAwareAsyncIterable<TraderStateUpdate> => {
    const subscription: Subscription = {
      queue: [],
      notify: null,
      ended: false,
      connection: 1,
      sequences: new Map(),
      inFlight: [],
      opened: new Set(),
      snapshotSent: new Set(),
      disconnectListeners: new Set(),
    };
    this.subscription = subscription;
    this.openConnection();

    const iterator = (async function* () {
      while (!signal?.aborted && !subscription.ended) {
        if (subscription.queue.length === 0) {
          await new Promise<void>((resolve) => {
            subscription.notify = resolve;
            signal?.addEventListener("abort", () => resolve(), { once: true });
          });
        }
        while (subscription.queue.length > 0 && !subscription.ended) {
          const update = subscription.queue.shift()!;
          if (
            update.authority === authority &&
            update.traderPdaIndex === traderPdaIndex
          ) {
            yield update;
          }
        }
      }
    })();
    const stream: TransportAwareAsyncIterable<TraderStateUpdate> = {
      [Symbol.asyncIterator]: () => iterator,
      onTransportDisconnect: (listener) => {
        subscription.disconnectListeners.add(listener);
        return () => {
          subscription.disconnectListeners.delete(listener);
        };
      },
    };
    return trackLiveStreamConnection(stream, () => subscription.connection);
  };

  readonly getTraderStateSnapshot = (): Promise<TraderStateSnapshotResponse> =>
    new Promise((resolve, reject) => {
      // Replicas lag: a REST answer may predate frames already streamed.
      const truth = this.chance(0.6)
        ? this.truth
        : this.pick(this.history.slice(-6));
      const pending: PendingRest = { truth, resolve, reject };
      if (this.chance(0.5)) {
        this.answerRest(pending);
      } else {
        this.pendingRest.push(pending);
      }
    });

  private answerRest(pending: PendingRest): void {
    if (this.chance(0.1)) {
      pending.reject(new Error("snapshot unavailable"));
    } else {
      pending.resolve(restResponse(this.ordersAt, pending.truth));
    }
  }

  answerOldestRest(): void {
    const pending = this.pendingRest.shift();
    if (pending) this.answerRest(pending);
  }

  /** Advances the chain by one event and streams it. */
  advance(): void {
    const versions = new Map(this.truth.versions);
    const cursor: Cursor = this.chance(0.5)
      ? {
          slot: this.truth.cursor.slot,
          slotIndex: this.truth.cursor.slotIndex + 1,
        }
      : {
          slot: this.truth.cursor.slot + 1 + Math.floor(this.random() * 3),
          slotIndex: 0,
        };
    const touched: number[] = [];
    /** Orders each touched subaccount's change closes, if it empties it. */
    const closes = new Map<number, number[]>();
    const isEmptied = (index: number) =>
      this.emptied.get(index)?.has(versions.get(index)!) ?? false;
    if (versions.size === 0 || this.chance(0.05)) {
      // Opens a subaccount, often reusing a closed index.
      const reopened =
        this.closed.size > 0 && this.chance(0.6)
          ? this.pick(Array.from(this.closed.keys()))
          : undefined;
      const opened = reopened ?? this.nextSubaccountIndex++;
      versions.set(opened, (this.closed.get(opened) ?? 0) + 1);
      this.closed.delete(opened);
      touched.push(opened);
    } else if (this.chance(0.08)) {
      const index = this.pick(Array.from(versions.keys()));
      if (isEmptied(index)) {
        // A closed subaccount stops appearing; no delta announces it.
        this.closed.set(index, versions.get(index)!);
        versions.delete(index);
      } else {
        // A subaccount must be empty before it closes.
        const version = versions.get(index)! + 1;
        closes.set(index, this.ordersAt(index, version - 1));
        let emptied = this.emptied.get(index);
        if (!emptied) {
          emptied = new Set();
          this.emptied.set(index, emptied);
        }
        emptied.add(version);
        versions.set(index, version);
        touched.push(index);
      }
    } else {
      const indices = Array.from(versions.keys());
      touched.push(this.pick(indices));
      const second = this.pick(indices);
      if (this.chance(0.15) && second !== touched[0]) touched.push(second);
      for (const index of touched) {
        versions.set(index, versions.get(index)! + 1);
      }
    }
    this.truth = { cursor, versions };
    this.history.push(this.truth);

    const subscription = this.subscription;
    if (touched.length === 0 || !subscription || subscription.ended) return;
    const changes = touched.map((subaccountIndex) => {
      const sequence = (subscription.sequences.get(subaccountIndex) ?? 0) + 1;
      subscription.sequences.set(subaccountIndex, sequence);
      return {
        subaccountIndex,
        version: versions.get(subaccountIndex)!,
        sequence,
        closes: closes.get(subaccountIndex),
      };
    });
    this.send(deltaFrame(cursor, changes));
  }

  /**
   * Delivers one in-flight frame. Deltas may overtake each other, but no
   * later frame overtakes its own connection's opening snapshot.
   */
  deliver(): void {
    const subscription = this.subscription;
    if (!subscription || subscription.ended) return;
    const deliverable = subscription.inFlight
      .slice(0, 4)
      .filter(
        (frame) =>
          frame.update.messageType === "snapshot" ||
          frame.preBaseline ||
          subscription.opened.has(frame.connection)
      );
    if (deliverable.length === 0) return;
    const frame = this.chance(0.6) ? deliverable[0] : this.pick(deliverable);
    subscription.inFlight.splice(subscription.inFlight.indexOf(frame), 1);
    if (frame.update.messageType === "snapshot") {
      subscription.opened.add(frame.connection);
    }
    subscription.queue.push(
      tagStreamConnection({ ...frame.update }, frame.connection)
    );
    subscription.notify?.();
    subscription.notify = null;
  }

  deliverAll(): void {
    while ((this.subscription?.inFlight.length ?? 0) > 0) {
      this.deliver();
    }
  }

  /** The socket drops and the transport resubscribes on a new one. */
  dropSocket(): void {
    const subscription = this.subscription;
    if (!subscription || subscription.ended) return;
    for (const listener of Array.from(subscription.disconnectListeners)) {
      listener();
    }
    subscription.connection += 1;
    this.openConnection();
  }

  /** The stream ends; the manager backs off, refetches and resubscribes. */
  endStream(): void {
    const subscription = this.subscription;
    if (!subscription) return;
    subscription.ended = true;
    subscription.inFlight = [];
    subscription.notify?.();
    subscription.notify = null;
  }
}

const settle = async (ms = 0) => {
  for (let tick = 0; tick < 4; tick += 1) {
    await new Promise((resolve) =>
      ms > 0 ? setTimeout(resolve, ms) : setImmediate(resolve)
    );
  }
};

const isComplete = (health: string) =>
  health === "live" || health === "bootstrapped";

/** The version a subaccount's state shows. */
const versionOf = (subaccount: { collateral: string }) =>
  Number(subaccount.collateral);

/**
 * Checks every state the store publishes. While health is `live` or
 * `bootstrapped`, each subaccount must hold every change up to its version,
 * and no subaccount may fall below a version an earlier complete state
 * showed.
 */
const createInvariantChecker = (ordersAt: OrdersAt) => {
  const violations: string[] = [];
  const highestCompleteVersion = new Map<number, number>();
  const check = (state: PhoenixTraderStateStoreState, step: number) => {
    if (!isComplete(state.status.health)) return;
    for (const index of state.subaccountIndices) {
      const subaccount = state.subaccountsByIndex[index];
      const version = versionOf(subaccount);
      const orders =
        subaccount.ordersBySymbol[SYMBOL]?.orderSequenceNumbers ?? [];
      const expected = ordersAt(index, version).map(String).sort();
      if (
        orders.length !== expected.length ||
        orders.some((order, position) => order !== expected[position])
      ) {
        violations.push(
          `step ${step}: ${state.status.health} subaccount ${index} at version ${version} has orders [${orders.join(",")}]`
        );
      }
      const highest = highestCompleteVersion.get(index) ?? 0;
      if (version < highest) {
        violations.push(
          `step ${step}: ${state.status.health} subaccount ${index} regressed from version ${highest} to ${version}`
        );
      }
      highestCompleteVersion.set(index, Math.max(highest, version));
    }
  };
  return { violations, check };
};

const runSeed = async (seed: number) => {
  const random = createRandom(seed);
  const simulation = new Simulation(random);
  const manager = createPhoenixTraderStateManager({
    api: { getTraderStateSnapshot: simulation.getTraderStateSnapshot },
    traderState: simulation.traderState,
    resyncBackoffMs: 1,
    onBackgroundError: () => {},
  });
  const resource = manager.resource({
    authority: AUTHORITY,
    traderPdaIndex: 0,
  });
  const { violations, check } = createInvariantChecker(simulation.ordersAt);
  let step = 0;
  resource.subscribe((state) => check(state, step));
  const release = resource.retain();
  await settle();

  for (step = 1; step <= STEPS_PER_SEED; step += 1) {
    const action = random();
    let wait = 0;
    if (action < 0.4) {
      simulation.advance();
    } else if (action < 0.78) {
      simulation.deliver();
    } else if (action < 0.82) {
      simulation.dropSocket();
    } else if (action < 0.87) {
      void resource.refresh().catch(() => {});
    } else if (action < 0.89) {
      resource.reconnect();
    } else if (action < 0.91) {
      simulation.endStream();
      wait = 2;
    } else {
      simulation.answerOldestRest();
    }
    await settle(wait);
  }

  // Quiesce: answer REST, then reconnect and deliver everything. The resource
  // must converge to the server's state.
  while (simulation.pendingRest.length > 0) {
    simulation.answerOldestRest();
    await settle();
  }
  simulation.dropSocket();
  simulation.deliverAll();
  await settle();

  const truth = simulation.current;
  const final = resource.store.getState();
  release();
  manager.close();
  return { violations, truth, final };
};

describe("trader state ordering under randomized delivery", () => {
  it("never reports live or bootstrapped health over incomplete or regressed subaccount state", async () => {
    for (let seed = 1; seed <= SEEDS; seed += 1) {
      const { violations, truth, final } = await runSeed(seed);
      expect(violations, `seed ${seed}`).toEqual([]);

      expect(final.status.health, `seed ${seed}`).toBe("live");
      expect(final.status.hasPendingDeltas, `seed ${seed}`).toBe(false);
      expect(
        final.subaccountIndices.map((index) => [
          index,
          versionOf(final.subaccountsByIndex[index]),
        ]),
        `seed ${seed}`
      ).toEqual(
        Array.from(truth.versions).sort(([left], [right]) => left - right)
      );
    }
  }, 60_000);
});
