import { describe, expect, it } from "vitest";
import {
  createTraderStateStore,
  createPhoenixTraderStateManager,
  isEscrowRequestExpired,
  type TraderStateEscrowRequest,
  type TraderStateSnapshotResponse,
  type TraderStateUpdate,
} from "@/index";
import {
  tagStreamConnection,
  trackLiveStreamConnection,
} from "@/internal/_streamConnection";
import { TraderStateOrdering } from "@/trader-state/ordering";
import {
  TraderStateSubaccountDeltaSchema,
  TraderStateSubaccountSnapshotSchema,
  type TraderStateTradeHistoryDelta,
} from "@/api/traders/traderState";
import type { TransportAwareAsyncIterable } from "@/ws/adapters/_utils/updateStreamFactory";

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

const createSnapshotResponse = (): TraderStateSnapshotResponse => ({
  authority: "authority-1",
  traderPdaIndex: 0,
  slot: 10,
  slotIndex: 1,
  snapshot: {
    version: 1,
    capabilities: CAPABILITIES,
    makerFeeOverrideMultiplier: 1,
    takerFeeOverrideMultiplier: 1,
    subaccounts: [
      {
        subaccountIndex: 0,
        sequence: 1,
        collateral: "1000",
        positions: [
          {
            symbol: "SOL-PERP",
            positionSequenceNumber: "1",
            basePositionLots: "2",
            entryPriceTicks: "100",
            virtualQuotePositionLots: "10",
            unsettledFundingQuoteLots: "0",
            accumulatedFundingQuoteLots: "0",
            takeProfitTriggers: [],
            stopLossTriggers: [],
            conditionalTakeProfitTriggers: [],
            conditionalStopLossTriggers: [],
          },
        ],
        orders: [],
        splines: [],
        triggers: [],
      },
      {
        subaccountIndex: 1,
        sequence: 1,
        collateral: "500",
        positions: [],
        orders: [],
        splines: [],
        triggers: [],
      },
    ],
  },
});

const createPushPort = () => {
  const queue: TraderStateUpdate[] = [];
  let notify: (() => void) | null = null;

  const push = (update: TraderStateUpdate) => {
    queue.push(update);
    notify?.();
    notify = null;
  };

  const traderState = async function* (
    authority: string,
    traderPdaIndex: number,
    signal?: AbortSignal
  ): AsyncIterable<TraderStateUpdate> {
    while (!signal?.aborted) {
      if (queue.length === 0) {
        await new Promise<void>((resolve) => {
          notify = resolve;
          signal?.addEventListener("abort", resolve, { once: true });
        });
      }

      while (queue.length > 0) {
        const update = queue.shift()!;
        if (
          update.authority === authority &&
          update.traderPdaIndex === traderPdaIndex
        ) {
          yield update;
        }
      }
    }
  };

  return { push, traderState };
};

const fill = (fillId: string, slot: number): TraderStateTradeHistoryDelta => ({
  timestamp: slot,
  slot,
  slotIndex: 0,
  instructionIndex: 0,
  eventIndex: 0,
  market: "SOL-PERP",
  instructionType: "Fill",
  tradeType: "limit",
  fillId,
  baseQtyBefore: "0",
  baseQtyAfter: "1",
  size: "1",
  liquidity: "taker",
  price: "100",
  fee: "0.01",
  realizedPnl: "0",
  signature: `sig-${fillId}`,
});

const deltaUpdate = (
  slot: bigint,
  delta: Partial<TraderStateUpdate["deltas"][number]> & {
    subaccountIndex: number;
    sequence: number;
    collateral: string;
  },
  slotIndex?: number
): TraderStateUpdate => ({
  authority: "authority-1",
  traderPdaIndex: 0,
  slot,
  slotIndex,
  messageType: "delta",
  version: 1,
  capabilities: CAPABILITIES,
  makerFeeOverrideMultiplier: 1,
  takerFeeOverrideMultiplier: 1,
  subaccounts: [],
  deltas: [
    {
      positions: [],
      orders: [],
      splines: [],
      triggers: [],
      tradeHistory: [],
      orderHistory: [],
      ...delta,
    },
  ],
});

const snapshotUpdate = (
  slot: bigint,
  subaccounts: Array<{
    subaccountIndex: number;
    sequence: number;
    collateral: string;
    orders?: TraderStateUpdate["subaccounts"][number]["orders"];
  }>,
  slotIndex?: number
): TraderStateUpdate => ({
  authority: "authority-1",
  traderPdaIndex: 0,
  slot,
  slotIndex,
  messageType: "snapshot",
  version: 1,
  capabilities: CAPABILITIES,
  makerFeeOverrideMultiplier: 1,
  takerFeeOverrideMultiplier: 1,
  subaccounts: subaccounts.map((subaccount) => ({
    positions: [],
    orders: [],
    splines: [],
    triggers: [],
    ...subaccount,
  })),
  deltas: [],
});

/**
 * The opening live snapshot a connection sends, matching a REST snapshot.
 * `sequence` overrides every subaccount's delta sequence.
 */
const restBaselineUpdate = (
  rest = createSnapshotResponse(),
  sequence?: number
): TraderStateUpdate => ({
  authority: rest.authority,
  traderPdaIndex: rest.traderPdaIndex,
  slot: BigInt(rest.slot),
  slotIndex: rest.slotIndex,
  messageType: "snapshot",
  ...rest.snapshot,
  subaccounts: rest.snapshot.subaccounts.map((subaccount) => ({
    ...subaccount,
    sequence: sequence ?? subaccount.sequence,
  })),
  deltas: [],
});

const createTransportPushPort = () => {
  const queue: TraderStateUpdate[] = [];
  let notify: (() => void) | null = null;
  let connection = 1;
  const disconnectListeners = new Set<() => void>();

  const push = (update: TraderStateUpdate, conn = connection) => {
    queue.push(tagStreamConnection({ ...update }, conn));
    notify?.();
    notify = null;
  };

  const dropTransport = () => {
    const listeners = Array.from(disconnectListeners);
    for (const listener of listeners) {
      listener();
    }
    connection += 1;
  };

  const traderState = (
    authority: string,
    traderPdaIndex: number,
    signal?: AbortSignal
  ): TransportAwareAsyncIterable<TraderStateUpdate> => {
    const iterator = (async function* () {
      while (!signal?.aborted) {
        if (queue.length === 0) {
          await new Promise<void>((resolve) => {
            notify = resolve;
            signal?.addEventListener("abort", resolve, { once: true });
          });
        }

        while (queue.length > 0) {
          const update = queue.shift()!;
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
        disconnectListeners.add(listener);
        return () => {
          disconnectListeners.delete(listener);
        };
      },
    };
    return trackLiveStreamConnection(stream, () => connection);
  };

  return {
    push,
    dropTransport,
    currentConnection: () => connection,
    traderState,
  };
};

const settle = () => new Promise((resolve) => setTimeout(resolve, 10));

describe("createPhoenixTraderStateManager", () => {
  it("hydrates every subaccount when HTTP margin calculation fails", async () => {
    const response = createSnapshotResponse();
    response.snapshot.subaccounts[0].marginError = "margin_unavailable";
    const manager = createPhoenixTraderStateManager({
      api: { getTraderStateSnapshot: async () => response },
    });
    const resource = manager.resource({
      authority: "authority-1",
      traderPdaIndex: 0,
    });
    await resource.ready();
    expect(resource.subaccount(0)?.positionSymbols).toEqual(["SOL-PERP"]);
    expect(resource.position(0, "SOL-PERP")?.basePositionLots).toBe("2");
    expect(
      resource
        .snapshot()
        ?.subaccounts.map((subaccount) => subaccount.subaccountIndex)
    ).toEqual([0, 1]);
    manager.close();
  });

  it("keeps on-chain position symbols while accepting case-insensitive lookups", async () => {
    const response = createSnapshotResponse();
    response.snapshot.subaccounts[0].positions[0].symbol = "kBONK";
    const manager = createPhoenixTraderStateManager({
      api: { getTraderStateSnapshot: async () => response },
    });
    const resource = manager.resource({
      authority: "authority-1",
      traderPdaIndex: 0,
    });
    await resource.ready();
    expect(resource.subaccount(0)?.positionSymbols).toEqual(["kBONK"]);
    expect(
      Object.keys(resource.subaccount(0)?.positionsBySymbol ?? {})
    ).toEqual(["kBONK"]);
    expect(resource.position(0, "KBONK")?.symbol).toBe("kBONK");
    expect(resource.snapshot()?.subaccounts[0]?.positions[0]?.symbol).toBe(
      "kBONK"
    );
    manager.close();
  });

  it("bootstraps a trader resource from the HTTP snapshot", async () => {
    const manager = createPhoenixTraderStateManager({
      api: {
        getTraderStateSnapshot: async () => createSnapshotResponse(),
      },
    });

    const resource = manager.resource({
      authority: "authority-1",
      traderPdaIndex: 0,
    });

    const snapshot = await resource.ready();

    expect(snapshot?.authority).toBe("authority-1");
    expect(snapshot?.subaccounts).toHaveLength(2);
    expect(resource.subaccountIndices()).toEqual([0, 1]);
    expect(resource.position(0, "sol-perp")?.basePositionLots).toBe("2");
    expect(resource.marginInputs()?.subaccounts).toHaveLength(2);
    expect(resource.status().health).toBe("bootstrapped");
    expect(resource.status().isConnected).toBe(false);

    manager.close();
  });

  it("applies websocket deltas with structural sharing for untouched subaccounts", async () => {
    const port = createPushPort();
    const manager = createPhoenixTraderStateManager({
      api: {
        getTraderStateSnapshot: async () => createSnapshotResponse(),
      },
      traderState: port.traderState,
    });

    const resource = manager.resource({
      authority: "authority-1",
      traderPdaIndex: 0,
    });
    const release = resource.retain();
    await resource.ready();
    port.push(restBaselineUpdate());
    await new Promise((resolve) => setTimeout(resolve, 0));

    const beforeUntouched = resource.subaccount(1);

    port.push({
      authority: "authority-1",
      traderPdaIndex: 0,
      slot: 11n,
      messageType: "delta",
      version: 1,
      capabilities: CAPABILITIES,
      makerFeeOverrideMultiplier: 1,
      takerFeeOverrideMultiplier: 1,
      subaccounts: [],
      deltas: [
        {
          subaccountIndex: 0,
          sequence: 2,
          collateral: "1250",
          positions: [
            {
              symbol: "SOL-PERP",
              change: "updated",
              position: {
                positionSequenceNumber: "2",
                basePositionLots: "3",
                entryPriceTicks: "105",
                virtualQuotePositionLots: "15",
                unsettledFundingQuoteLots: "0",
                accumulatedFundingQuoteLots: "0",
                takeProfitTriggers: [],
                stopLossTriggers: [],
                conditionalTakeProfitTriggers: [],
                conditionalStopLossTriggers: [],
              },
            },
          ],
          orders: [
            {
              symbol: "SOL-PERP",
              orders: [
                {
                  orderSequenceNumber: "42",
                  side: "bid",
                  orderType: "limit",
                  priceTicks: "101",
                  priceUsd: "101",
                  sizeRemainingLots: "1",
                  initialSizeLots: "1",
                  reduceOnly: false,
                  status: "active",
                },
              ],
            },
          ],
          splines: [],
          triggers: [],
          tradeHistory: [],
          orderHistory: [],
        },
      ],
    });

    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(resource.position(0, "SOL-PERP")?.basePositionLots).toBe("3");
    expect(resource.order(0, "SOL-PERP", "42")?.status).toBe("active");
    expect(resource.subaccount(1)).toBe(beforeUntouched);
    expect(resource.messageMeta().lastMessageType).toBe("delta");
    expect(resource.status().health).toBe("live");
    expect(resource.status().isConnected).toBe(true);

    release();
    expect(resource.status().isConnected).toBe(false);
    manager.close();
  });

  it("propagates lock snapshots, retains omitted deltas and clears explicit zeroes", async () => {
    const port = createPushPort();
    const snapshot = createSnapshotResponse();
    const lock = { lockedQuoteLots: "100", consumedQuoteLots: "20" };
    snapshot.snapshot.subaccounts[0].lockedDeposit = lock;
    const manager = createPhoenixTraderStateManager({
      api: { getTraderStateSnapshot: async () => snapshot },
      traderState: port.traderState,
    });
    const resource = manager.resource({
      authority: "authority-1",
      traderPdaIndex: 0,
    });
    const release = resource.retain();
    await resource.ready();
    port.push(restBaselineUpdate(snapshot));
    expect(resource.marginInputs()?.subaccounts[0].lockedDeposit).toEqual(lock);
    for (const [sequence, lockedDeposit] of [
      [2, undefined],
      [3, { lockedQuoteLots: "0", consumedQuoteLots: "0" }],
    ] as const) {
      port.push({
        authority: "authority-1",
        traderPdaIndex: 0,
        slot: BigInt(sequence + 10),
        messageType: "delta",
        subaccounts: [],
        deltas: [
          {
            subaccountIndex: 0,
            sequence,
            collateral: "1000",
            lockedDeposit,
            positions: [],
            orders: [],
            splines: [],
            triggers: [],
            tradeHistory: [],
            orderHistory: [],
          },
        ],
      });
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(resource.subaccount(0)?.lockedDeposit).toEqual(
        lockedDeposit ?? lock
      );
      expect(resource.snapshot()?.subaccounts[0].lockedDeposit).toEqual(
        lockedDeposit ?? lock
      );
      expect(resource.marginInputs()?.subaccounts[0].lockedDeposit).toEqual(
        lockedDeposit ?? lock
      );
    }
    release();
    manager.close();
  });

  it("replaces escrow requests from snapshots and deltas that carry them", async () => {
    const port = createPushPort();
    const snapshot = createSnapshotResponse();
    const request: TraderStateEscrowRequest = {
      sequenceNumber: "7",
      senderAuthority: "sender-1",
      senderPdaIndex: 0,
      senderSubaccountIndex: 0,
      expirationOffset: 5,
      initialSlot: "10",
      expirationSlot: "15",
      actions: [{ kind: "lockedDeposit", amount: "100" }, { kind: "unknown" }],
    };
    snapshot.snapshot.subaccounts[0] =
      TraderStateSubaccountSnapshotSchema.parse({
        ...snapshot.snapshot.subaccounts[0],
        escrowRequests: [request],
      });
    const manager = createPhoenixTraderStateManager({
      api: { getTraderStateSnapshot: async () => snapshot },
      traderState: port.traderState,
    });
    const resource = manager.resource({
      authority: "authority-1",
      traderPdaIndex: 0,
    });
    const release = resource.retain();
    await resource.ready();
    port.push(restBaselineUpdate(snapshot));
    expect(resource.subaccount(0)?.escrowRequests).toEqual([request]);
    // The expiration slot is the last slot the request can be accepted.
    expect(isEscrowRequestExpired(request, 15n)).toBe(false);
    expect(isEscrowRequestExpired(request, 16n)).toBe(true);
    expect(isEscrowRequestExpired({ expirationSlot: null }, 2n ** 63n)).toBe(
      false
    );
    // Omitted (older server) keeps the list; an empty list clears it.
    for (const [sequence, escrowRequests] of [
      [2, undefined],
      [3, []],
    ] as const) {
      const delta = TraderStateSubaccountDeltaSchema.parse({
        subaccountIndex: 0,
        sequence,
        collateral: "1000",
        escrowRequests,
      });
      port.push({
        authority: "authority-1",
        traderPdaIndex: 0,
        slot: BigInt(sequence + 10),
        messageType: "delta",
        subaccounts: [],
        deltas: [delta],
      });
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(resource.subaccount(0)?.escrowRequests).toEqual(
        escrowRequests ?? [request]
      );
      expect(resource.snapshot()?.subaccounts[0].escrowRequests).toEqual(
        escrowRequests ?? [request]
      );
    }
    release();
    manager.close();
  });

  it("keeps spot collateral balances on deltas that omit them and clears them on an explicit empty list", async () => {
    const port = createPushPort();
    const snapshot = createSnapshotResponse();
    const spot = {
      assetIndex: 3,
      symbol: "JitoSOL",
      balance: "2500000000",
      decimals: 9,
    };
    snapshot.snapshot.subaccounts[0] =
      TraderStateSubaccountSnapshotSchema.parse({
        ...snapshot.snapshot.subaccounts[0],
        spotCollaterals: [spot],
      });
    const manager = createPhoenixTraderStateManager({
      api: { getTraderStateSnapshot: async () => snapshot },
      traderState: port.traderState,
    });
    const resource = manager.resource({
      authority: "authority-1",
      traderPdaIndex: 0,
    });
    const release = resource.retain();
    await resource.ready();
    port.push(restBaselineUpdate(snapshot));
    expect(
      resource.marginInputs()?.subaccounts[0].spotCollateralBalances
    ).toEqual({ "3": "2500000000" });
    for (const [sequence, spotCollaterals] of [
      [2, undefined],
      [3, []],
    ] as const) {
      const delta = TraderStateSubaccountDeltaSchema.parse({
        subaccountIndex: 0,
        sequence,
        collateral: "1000",
        spotCollaterals,
      });
      port.push({
        authority: "authority-1",
        traderPdaIndex: 0,
        slot: BigInt(sequence + 10),
        messageType: "delta",
        subaccounts: [],
        deltas: [delta],
      });
      await settle();
      expect(resource.subaccount(0)?.spotCollaterals).toEqual(
        spotCollaterals ?? [spot]
      );
      expect(
        resource.marginInputs()?.subaccounts[0].spotCollateralBalances
      ).toEqual(spotCollaterals ? undefined : { "3": "2500000000" });
    }
    release();
    manager.close();
  });

  it("dedupes trader trade history by fillId when available", async () => {
    const port = createPushPort();
    const manager = createPhoenixTraderStateManager({
      api: {
        getTraderStateSnapshot: async () => createSnapshotResponse(),
      },
      traderState: port.traderState,
    });

    const resource = manager.resource({
      authority: "authority-1",
      traderPdaIndex: 0,
    });
    const release = resource.retain();
    await resource.ready();

    port.push({
      authority: "authority-1",
      traderPdaIndex: 0,
      slot: 11n,
      messageType: "delta",
      version: 1,
      capabilities: CAPABILITIES,
      makerFeeOverrideMultiplier: 1,
      takerFeeOverrideMultiplier: 1,
      subaccounts: [],
      deltas: [
        {
          subaccountIndex: 0,
          sequence: 2,
          collateral: "1000",
          positions: [],
          orders: [],
          splines: [],
          triggers: [],
          tradeHistory: [
            {
              timestamp: 1,
              slot: 10,
              slotIndex: 0,
              instructionIndex: 0,
              eventIndex: 0,
              market: "SOL-PERP",
              instructionType: "Fill",
              tradeType: "limit",
              fillId: "fill-1",
              baseQtyBefore: "0",
              baseQtyAfter: "1",
              size: "1",
              liquidity: "maker",
              price: "10",
              fee: "0.01",
              realizedPnl: "0",
              signature: "sig-1",
            },
          ],
          orderHistory: [],
        },
      ],
    });

    port.push({
      authority: "authority-1",
      traderPdaIndex: 0,
      slot: 12n,
      messageType: "delta",
      version: 1,
      capabilities: CAPABILITIES,
      makerFeeOverrideMultiplier: 1,
      takerFeeOverrideMultiplier: 1,
      subaccounts: [],
      deltas: [
        {
          subaccountIndex: 0,
          sequence: 3,
          collateral: "1000",
          positions: [],
          orders: [],
          splines: [],
          triggers: [],
          tradeHistory: [
            {
              timestamp: 2,
              slot: 999,
              slotIndex: 9,
              instructionIndex: 9,
              eventIndex: 9,
              market: "SOL-PERP",
              instructionType: "Fill",
              tradeType: "limit",
              fillId: "fill-1",
              baseQtyBefore: "1",
              baseQtyAfter: "2",
              size: "1",
              liquidity: "maker",
              price: "11",
              fee: "0.01",
              realizedPnl: "0",
              signature: "sig-2",
            },
          ],
          orderHistory: [],
        },
      ],
    });

    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(resource.subaccount(0)?.tradeHistory).toHaveLength(1);
    expect(resource.subaccount(0)?.tradeHistory[0]?.fillId).toBe("fill-1");
    expect(resource.subaccount(0)?.tradeHistory[0]?.signature).toBe("sig-1");

    // Heartbeat snapshots carry no history; retained history keeps its identity.
    const retained = resource.subaccount(0)!;
    port.push({
      authority: "authority-1",
      traderPdaIndex: 0,
      slot: 13n,
      messageType: "snapshot",
      version: 1,
      capabilities: CAPABILITIES,
      makerFeeOverrideMultiplier: 1,
      takerFeeOverrideMultiplier: 1,
      subaccounts: createSnapshotResponse().snapshot.subaccounts,
      deltas: [],
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(resource.subaccount(0)?.tradeHistory).toBe(retained.tradeHistory);
    expect(resource.subaccount(0)?.orderHistory).toBe(retained.orderHistory);
    expect(resource.snapshot()?.subaccounts[0].tradeHistory).toBe(
      retained.snapshot.tradeHistory
    );

    release();
    manager.close();
  });

  it("notifies store subscribers when bootstrap and delta updates arrive", async () => {
    const port = createPushPort();
    const resourceEvents: Array<{
      health: string;
      lastMessageType: string | null;
      collateral: string | null;
    }> = [];

    const manager = createTraderStateStore({
      api: {
        traders: () => ({
          getTraderStateSnapshot: async () => createSnapshotResponse(),
        }),
      },
      streams: {
        traderState: port.traderState,
      },
    } as never);

    const resource = manager.resource({
      authority: "authority-1",
      traderPdaIndex: 0,
    });

    const unsubscribe = resource.subscribe((state, previous) => {
      if (
        state.lastMessage !== previous.lastMessage ||
        state.snapshot !== previous.snapshot
      ) {
        resourceEvents.push({
          health: state.status.health,
          lastMessageType: state.messageMeta.lastMessageType,
          collateral: state.subaccountsByIndex[0]?.collateral ?? null,
        });
      }
    });

    const release = resource.retain();
    await resource.ready();

    port.push(restBaselineUpdate());
    port.push({
      authority: "authority-1",
      traderPdaIndex: 0,
      slot: 11n,
      messageType: "delta",
      version: 1,
      capabilities: CAPABILITIES,
      makerFeeOverrideMultiplier: 1,
      takerFeeOverrideMultiplier: 1,
      subaccounts: [],
      deltas: [
        {
          subaccountIndex: 0,
          sequence: 2,
          collateral: "1250",
          positions: [],
          orders: [],
          splines: [],
          triggers: [],
          tradeHistory: [],
          orderHistory: [],
        },
      ],
    });

    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(resourceEvents).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          health: "bootstrapped",
          lastMessageType: "snapshot",
          collateral: "1000",
        }),
        expect.objectContaining({
          health: "live",
          lastMessageType: "delta",
          collateral: "1250",
        }),
      ])
    );

    unsubscribe();
    release();
    manager.close();
  });

  it("marks isConnected false on stream disconnect and error while keeping the last snapshot", async () => {
    const manager = createPhoenixTraderStateManager({
      api: {
        getTraderStateSnapshot: async () => createSnapshotResponse(),
      },
      resyncBackoffMs: 60_000,
      traderState: async function* () {
        yield restBaselineUpdate();
        yield {
          authority: "authority-1",
          traderPdaIndex: 0,
          slot: 11n,
          messageType: "delta",
          version: 1,
          capabilities: CAPABILITIES,
          makerFeeOverrideMultiplier: 1,
          takerFeeOverrideMultiplier: 1,
          subaccounts: [],
          deltas: [],
        };
        throw new Error("ws disconnected");
      },
    });

    const resource = manager.resource({
      authority: "authority-1",
      traderPdaIndex: 0,
    });
    const release = resource.retain();
    await resource.ready();

    await new Promise((resolve) => setTimeout(resolve, 25));

    expect(resource.status().health).toBe("recovering");
    expect(resource.status().isConnected).toBe(false);
    expect(resource.status().error?.message).toBe("ws disconnected");
    expect(resource.snapshot()?.slot).toBe(11n);

    release();
    manager.close();
  });

  it("keeps a live stream connected when an HTTP refresh fails", async () => {
    const port = createPushPort();
    let failHttp = false;
    const manager = createPhoenixTraderStateManager({
      api: {
        getTraderStateSnapshot: async () => {
          if (failHttp) throw new Error("http unavailable");
          return createSnapshotResponse();
        },
      },
      traderState: port.traderState,
    });

    const resource = manager.resource({
      authority: "authority-1",
      traderPdaIndex: 0,
    });
    const release = resource.retain();
    await resource.ready();
    port.push(restBaselineUpdate());
    port.push({
      authority: "authority-1",
      traderPdaIndex: 0,
      slot: 11n,
      messageType: "delta",
      version: 1,
      capabilities: CAPABILITIES,
      makerFeeOverrideMultiplier: 1,
      takerFeeOverrideMultiplier: 1,
      subaccounts: [],
      deltas: [],
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(resource.status().health).toBe("live");

    failHttp = true;
    await expect(resource.refresh()).rejects.toThrow("http unavailable");

    expect(resource.status()).toMatchObject({
      health: "live",
      isConnected: true,
      isLoading: false,
    });
    expect(resource.status().error?.message).toBe("http unavailable");
    expect(resource.snapshot()?.slot).toBe(11n);

    release();
    manager.close();
  });

  it("ignores stale out-of-order deltas and tracks source metadata", async () => {
    const port = createPushPort();
    const manager = createPhoenixTraderStateManager({
      api: {
        getTraderStateSnapshot: async () => createSnapshotResponse(),
      },
      traderState: port.traderState,
    });

    const resource = manager.resource({
      authority: "authority-1",
      traderPdaIndex: 0,
    });
    const release = resource.retain();
    await resource.ready();
    expect(resource.store.getState().source).toBe("fetch");
    port.push(restBaselineUpdate());

    // Apply slot 12, sequence 2
    port.push({
      authority: "authority-1",
      traderPdaIndex: 0,
      slot: 12n,
      messageType: "delta",
      version: 1,
      capabilities: CAPABILITIES,
      makerFeeOverrideMultiplier: 1,
      takerFeeOverrideMultiplier: 1,
      subaccounts: [],
      deltas: [
        {
          subaccountIndex: 0,
          sequence: 2,
          collateral: "1500",
          positions: [],
          orders: [],
          splines: [],
          triggers: [],
          tradeHistory: [],
          orderHistory: [],
        },
      ],
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(resource.subaccount(0)?.collateral).toBe("1500");
    expect(resource.store.getState().source).toBe("live");

    // Stale lower-slot / duplicate-sequence delta must be ignored
    port.push({
      authority: "authority-1",
      traderPdaIndex: 0,
      slot: 11n,
      messageType: "delta",
      version: 1,
      capabilities: CAPABILITIES,
      makerFeeOverrideMultiplier: 1,
      takerFeeOverrideMultiplier: 1,
      subaccounts: [],
      deltas: [
        {
          subaccountIndex: 0,
          sequence: 2,
          collateral: "999",
          positions: [],
          orders: [],
          splines: [],
          triggers: [],
          tradeHistory: [],
          orderHistory: [],
        },
      ],
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(resource.subaccount(0)?.collateral).toBe("1500");

    release();
    manager.close();
  });

  it("resets sequence tracking on reconnect so post-reconnect fills and order history at sequence 1 are not dropped", async () => {
    let connectionCount = 0;
    const manager = createPhoenixTraderStateManager({
      api: {
        getTraderStateSnapshot: async () => createSnapshotResponse(),
      },
      resyncBackoffMs: 10,
      traderState: async function* () {
        connectionCount += 1;
        if (connectionCount === 1) {
          yield snapshotUpdate(
            10n,
            [{ subaccountIndex: 0, sequence: 2, collateral: "1000" }],
            1
          );
          yield {
            authority: "authority-1",
            traderPdaIndex: 0,
            slot: 12n,
            messageType: "delta",
            version: 1,
            capabilities: CAPABILITIES,
            makerFeeOverrideMultiplier: 1,
            takerFeeOverrideMultiplier: 1,
            subaccounts: [],
            deltas: [
              {
                subaccountIndex: 0,
                sequence: 3,
                collateral: "1100",
                positions: [],
                orders: [],
                splines: [],
                triggers: [],
                tradeHistory: [
                  {
                    timestamp: 1,
                    slot: 12,
                    slotIndex: 0,
                    instructionIndex: 0,
                    eventIndex: 0,
                    market: "SOL-PERP",
                    instructionType: "Fill",
                    tradeType: "limit",
                    fillId: "fill-before-reconnect",
                    baseQtyBefore: "0",
                    baseQtyAfter: "1",
                    size: "1",
                    liquidity: "maker",
                    price: "100",
                    fee: "0.01",
                    realizedPnl: "0",
                    signature: "sig-before",
                  },
                ],
                orderHistory: [],
              },
            ],
          };
          // Drop connection 1
          return;
        }

        if (connectionCount === 2) {
          // The new connection's baseline restarts numbering at 0.
          yield snapshotUpdate(14n, [
            { subaccountIndex: 0, sequence: 0, collateral: "1100" },
          ]);
          // Server restarts sequence at 1 on the new connection
          yield {
            authority: "authority-1",
            traderPdaIndex: 0,
            slot: 15n,
            messageType: "delta",
            version: 1,
            capabilities: CAPABILITIES,
            makerFeeOverrideMultiplier: 1,
            takerFeeOverrideMultiplier: 1,
            subaccounts: [],
            deltas: [
              {
                subaccountIndex: 0,
                sequence: 1,
                collateral: "1200",
                positions: [],
                orders: [],
                splines: [],
                triggers: [],
                tradeHistory: [
                  {
                    timestamp: 2,
                    slot: 15,
                    slotIndex: 0,
                    instructionIndex: 0,
                    eventIndex: 0,
                    market: "SOL-PERP",
                    instructionType: "Fill",
                    tradeType: "limit",
                    fillId: "fill-after-reconnect",
                    baseQtyBefore: "1",
                    baseQtyAfter: "2",
                    size: "1",
                    liquidity: "taker",
                    price: "101",
                    fee: "0.02",
                    realizedPnl: "0",
                    signature: "sig-after",
                  },
                ],
                orderHistory: [
                  {
                    timestamp: 2,
                    slot: 15,
                    slotIndex: 0,
                    instructionIndex: 0,
                    eventIndex: 1,
                    market: "SOL-PERP",
                    instructionType: "PlaceLimitOrder",
                    orderType: "limit",
                    side: "bid",
                    orderId: "ord-after-reconnect",
                    price: "101",
                    size: "1",
                    status: "filled",
                    signature: "sig-after",
                  },
                ],
              },
            ],
          };
          // Keep stream open until aborted
          await new Promise(() => {});
        }
      },
    });

    const resource = manager.resource({
      authority: "authority-1",
      traderPdaIndex: 0,
    });
    const release = resource.retain();
    await resource.ready();

    for (let attempt = 0; attempt < 100; attempt += 1) {
      if (resource.subaccount(0)?.collateral === "1200") {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }

    expect(connectionCount).toBe(2);
    expect(resource.subaccount(0)?.collateral).toBe("1200");
    expect(
      resource.subaccount(0)?.tradeHistory.map((row) => row.fillId)
    ).toEqual(["fill-before-reconnect", "fill-after-reconnect"]);
    expect(
      resource.subaccount(0)?.orderHistory.map((row) => row.orderId)
    ).toEqual(["ord-after-reconnect"]);

    release();
    manager.close();
  });

  it("records a delayed fill from a subaccount whose state a newer HTTP snapshot already covers", async () => {
    const port = createPushPort();
    let httpSlot = 10;
    const manager = createPhoenixTraderStateManager({
      api: {
        getTraderStateSnapshot: async () => ({
          ...createSnapshotResponse(),
          slot: httpSlot,
        }),
      },
      traderState: port.traderState,
    });
    const resource = manager.resource({
      authority: "authority-1",
      traderPdaIndex: 0,
    });
    const release = resource.retain();
    await resource.ready();

    port.push(
      deltaUpdate(12n, { subaccountIndex: 0, sequence: 1, collateral: "1100" })
    );
    await settle();

    httpSlot = 15;
    await resource.refresh();
    expect(resource.snapshot()?.slot).toBe(15n);

    port.push(
      deltaUpdate(14n, {
        subaccountIndex: 1,
        sequence: 1,
        collateral: "1",
        tradeHistory: [fill("fill-sub1", 14)],
      })
    );
    await settle();

    expect(
      resource.subaccount(1)?.tradeHistory.map((row) => row.fillId)
    ).toEqual(["fill-sub1"]);
    // The slot 15 snapshot already reflects this delta's account state.
    expect(resource.subaccount(1)?.collateral).toBe("500");
    expect(resource.snapshot()?.slot).toBe(15n);

    release();
    manager.close();
  });

  it("applies a delta that arrives after a later sequence instead of dropping it", async () => {
    const port = createPushPort();
    const manager = createPhoenixTraderStateManager({
      api: { getTraderStateSnapshot: async () => createSnapshotResponse() },
      traderState: port.traderState,
    });
    const resource = manager.resource({
      authority: "authority-1",
      traderPdaIndex: 0,
    });
    const release = resource.retain();
    await resource.ready();
    expect(resource.position(0, "SOL-PERP")).not.toBeNull();
    port.push(restBaselineUpdate(createSnapshotResponse(), 0));

    port.push(
      deltaUpdate(11n, { subaccountIndex: 0, sequence: 1, collateral: "1100" })
    );
    port.push(
      deltaUpdate(13n, {
        subaccountIndex: 0,
        sequence: 3,
        collateral: "1300",
        tradeHistory: [fill("fill-3", 13)],
      })
    );
    await settle();
    // Sequence 3 waits for 2; its fill is already visible.
    expect(resource.subaccount(0)?.collateral).toBe("1100");

    port.push(
      deltaUpdate(12n, {
        subaccountIndex: 0,
        sequence: 2,
        collateral: "1200",
        positions: [{ symbol: "SOL-PERP", change: "closed" }],
        tradeHistory: [fill("fill-2", 12)],
      })
    );
    await settle();

    expect(resource.position(0, "SOL-PERP")).toBeNull();
    expect(resource.subaccount(0)?.collateral).toBe("1300");
    expect(
      resource
        .subaccount(0)
        ?.tradeHistory.map((row) => row.fillId)
        .sort()
    ).toEqual(["fill-2", "fill-3"]);

    release();
    manager.close();
  });

  it("keeps a live snapshot's sequence watermark so an older same-slot delta cannot regress it", async () => {
    const port = createPushPort();
    const manager = createPhoenixTraderStateManager({
      api: { getTraderStateSnapshot: async () => createSnapshotResponse() },
      traderState: port.traderState,
    });
    const resource = manager.resource({
      authority: "authority-1",
      traderPdaIndex: 0,
    });
    const release = resource.retain();
    await resource.ready();

    const snapshot = createSnapshotResponse();
    port.push({
      authority: "authority-1",
      traderPdaIndex: 0,
      slot: 12n,
      messageType: "snapshot",
      version: 1,
      capabilities: CAPABILITIES,
      makerFeeOverrideMultiplier: 1,
      takerFeeOverrideMultiplier: 1,
      subaccounts: snapshot.snapshot.subaccounts.map((subaccount) =>
        subaccount.subaccountIndex === 0
          ? { ...subaccount, sequence: 7, collateral: "2000" }
          : subaccount
      ),
      deltas: [],
    });
    await settle();
    expect(resource.subaccount(0)?.collateral).toBe("2000");

    port.push(
      deltaUpdate(12n, { subaccountIndex: 0, sequence: 6, collateral: "999" })
    );
    await settle();
    expect(resource.subaccount(0)?.collateral).toBe("2000");

    release();
    manager.close();
  });

  it("does not fetch while paused and reports reconnect bootstrap failures", async () => {
    let calls = 0;
    let fail = false;
    const errors: unknown[] = [];
    const manager = createPhoenixTraderStateManager({
      api: {
        getTraderStateSnapshot: async () => {
          calls += 1;
          if (fail) throw new Error("snapshot unavailable");
          return createSnapshotResponse();
        },
      },
      onBackgroundError: (error) => errors.push(error),
    });
    manager.setActive?.(false);
    const resource = manager.resource({
      authority: "authority-1",
      traderPdaIndex: 0,
    });
    const release = resource.retain();
    resource.reconnect();
    await settle();
    expect(calls).toBe(0);

    manager.setActive?.(true);
    await settle();
    expect(calls).toBe(1);
    expect(resource.snapshot()?.slot).toBe(10n);

    fail = true;
    resource.reconnect();
    expect(resource.status().isConnected).toBe(false);
    await settle();
    expect(calls).toBe(2);
    expect(errors).toEqual([new Error("snapshot unavailable")]);
    expect(resource.status().health).toBe("recovering");

    release();
    manager.close();
  });

  it("reports recovering and preserves lastMessageAtMs across a 5 -> 7 -> 6 sequence gap", async () => {
    const port = createPushPort();
    const manager = createPhoenixTraderStateManager({
      api: { getTraderStateSnapshot: async () => createSnapshotResponse() },
      traderState: port.traderState,
    });
    const resource = manager.resource({
      authority: "authority-1",
      traderPdaIndex: 0,
    });
    const release = resource.retain();
    await resource.ready();

    port.push(
      snapshotUpdate(100n, [
        { subaccountIndex: 0, sequence: 5, collateral: "1000" },
      ])
    );
    await settle();
    expect(resource.status()).toMatchObject({
      health: "live",
      isConnected: true,
      hasPendingDeltas: false,
    });
    const lastMessageAtBeforeGap = resource.messageMeta().lastMessageAtMs;
    expect(lastMessageAtBeforeGap).not.toBeNull();

    // Advance wall clock slightly so a buffered-only delta would move lastMessageAtMs if not guarded.
    await new Promise((resolve) => setTimeout(resolve, 15));

    // Sequence 7 arrives before 6: buffered behind a gap.
    port.push(
      deltaUpdate(102n, {
        subaccountIndex: 0,
        sequence: 7,
        collateral: "1700",
        tradeHistory: [fill("fill-7", 102)],
      })
    );
    await settle();
    expect(resource.status()).toMatchObject({
      health: "recovering",
      isConnected: true,
      hasPendingDeltas: true,
    });
    expect(resource.subaccount(0)?.collateral).toBe("1000");
    expect(resource.messageMeta().lastMessageAtMs).toBe(lastMessageAtBeforeGap);

    // Sequence 6 arrives, draining 7 and restoring live health.
    port.push(
      deltaUpdate(101n, {
        subaccountIndex: 0,
        sequence: 6,
        collateral: "1600",
        tradeHistory: [fill("fill-6", 101)],
      })
    );
    await settle();
    expect(resource.status()).toMatchObject({
      health: "live",
      isConnected: true,
      hasPendingDeltas: false,
    });
    expect(resource.subaccount(0)?.collateral).toBe("1700");
    expect(resource.snapshot()?.slot).toBe(102n);
    expect(resource.messageMeta().lastMessageAtMs).toBeGreaterThanOrEqual(
      lastMessageAtBeforeGap!
    );

    release();
    manager.close();
  });

  it("buffers a new subaccount's sequence 2 ahead of its sequence 1 instead of applying it over the missing delta", async () => {
    const port = createPushPort();
    const manager = createPhoenixTraderStateManager({
      api: { getTraderStateSnapshot: async () => createSnapshotResponse() },
      traderState: port.traderState,
    });
    const resource = manager.resource({
      authority: "authority-1",
      traderPdaIndex: 0,
    });
    const release = resource.retain();
    await resource.ready();

    port.push(
      snapshotUpdate(100n, [
        { subaccountIndex: 0, sequence: 5, collateral: "1000" },
      ])
    );
    await settle();
    expect(resource.status().health).toBe("live");

    // Subaccount 2 is new on this connection, so its deltas start at 1.
    port.push(
      deltaUpdate(
        101n,
        { subaccountIndex: 2, sequence: 2, collateral: "200" },
        1
      )
    );
    await settle();
    expect(resource.status()).toMatchObject({
      health: "recovering",
      hasPendingDeltas: true,
    });
    expect(resource.subaccount(2)).toBeNull();

    port.push(
      deltaUpdate(
        101n,
        { subaccountIndex: 2, sequence: 1, collateral: "100" },
        0
      )
    );
    await settle();
    expect(resource.status()).toMatchObject({
      health: "live",
      hasPendingDeltas: false,
    });
    expect(resource.subaccount(2)?.collateral).toBe("200");

    release();
    manager.close();
  });

  it("preserves a pending sequence gap across a mid-connection snapshot in 5 -> 8 -> snapshot 6 -> 7 -> 9", async () => {
    const port = createPushPort();
    const manager = createPhoenixTraderStateManager({
      api: { getTraderStateSnapshot: async () => createSnapshotResponse() },
      traderState: port.traderState,
    });
    const resource = manager.resource({
      authority: "authority-1",
      traderPdaIndex: 0,
    });
    const release = resource.retain();
    await resource.ready();

    port.push(
      snapshotUpdate(100n, [
        { subaccountIndex: 0, sequence: 5, collateral: "1000" },
      ])
    );
    await settle();

    // Sequence 8 buffered behind missing 6 and 7.
    port.push(
      deltaUpdate(103n, { subaccountIndex: 0, sequence: 8, collateral: "1800" })
    );
    await settle();
    expect(resource.status()).toMatchObject({
      health: "recovering",
      isConnected: true,
      hasPendingDeltas: true,
    });

    // Mid-connection snapshot at sequence 6 advances applied to 6, but 7 is still missing so 8 stays buffered.
    port.push(
      snapshotUpdate(101n, [
        { subaccountIndex: 0, sequence: 6, collateral: "1600" },
      ])
    );
    await settle();
    expect(resource.subaccount(0)?.collateral).toBe("1600");
    expect(resource.status()).toMatchObject({
      health: "recovering",
      isConnected: true,
      hasPendingDeltas: true,
    });

    // Sequence 7 closes the gap and drains buffered sequence 8.
    port.push(
      deltaUpdate(102n, { subaccountIndex: 0, sequence: 7, collateral: "1700" })
    );
    await settle();
    expect(resource.subaccount(0)?.collateral).toBe("1800");
    expect(resource.snapshot()?.slot).toBe(103n);
    expect(resource.status()).toMatchObject({
      health: "live",
      isConnected: true,
      hasPendingDeltas: false,
    });

    // Sequence 9 applies cleanly in order.
    port.push(
      deltaUpdate(104n, { subaccountIndex: 0, sequence: 9, collateral: "1900" })
    );
    await settle();
    expect(resource.subaccount(0)?.collateral).toBe("1900");
    expect(resource.status()).toMatchObject({
      health: "live",
      isConnected: true,
      hasPendingDeltas: false,
    });

    release();
    manager.close();
  });

  it("rejects an older-sequence mid-connection snapshot without clearing the gap (10 -> snapshot 8 -> 11)", async () => {
    const port = createPushPort();
    const manager = createPhoenixTraderStateManager({
      api: { getTraderStateSnapshot: async () => createSnapshotResponse() },
      traderState: port.traderState,
    });
    const resource = manager.resource({
      authority: "authority-1",
      traderPdaIndex: 0,
    });
    const release = resource.retain();
    await resource.ready();

    port.push(
      snapshotUpdate(
        110n,
        [{ subaccountIndex: 0, sequence: 10, collateral: "2000" }],
        5
      )
    );
    await settle();
    expect(resource.subaccount(0)?.collateral).toBe("2000");

    // Buffer sequence 12 behind missing 11.
    port.push(
      deltaUpdate(
        112n,
        { subaccountIndex: 0, sequence: 12, collateral: "2200" },
        4
      )
    );
    await settle();
    expect(resource.status()).toMatchObject({
      health: "recovering",
      hasPendingDeltas: true,
    });

    // Older-sequence mid-connection snapshot (sequence 8 < applied 10) must not regress state or clear the gap.
    port.push(
      snapshotUpdate(
        112n,
        [{ subaccountIndex: 0, sequence: 8, collateral: "1800" }],
        9
      )
    );
    await settle();
    expect(resource.subaccount(0)?.collateral).toBe("2000");
    expect(resource.status()).toMatchObject({
      health: "recovering",
      isConnected: true,
      hasPendingDeltas: true,
    });

    // Sequence 11 follows 10 (not 8), draining buffered sequence 12 and recovering.
    port.push(
      deltaUpdate(
        111n,
        { subaccountIndex: 0, sequence: 11, collateral: "2100" },
        1
      )
    );
    await settle();
    expect(resource.subaccount(0)?.collateral).toBe("2200");
    expect(resource.status()).toMatchObject({
      health: "live",
      isConnected: true,
      hasPendingDeltas: false,
    });

    release();
    manager.close();
  });

  it("stays recovering across disconnect, older-slot/same-slot reconnect snapshots, and REST recovery until a snapshot covers the gap", async () => {
    const port = createTransportPushPort();
    let restResponse: TraderStateSnapshotResponse = {
      ...createSnapshotResponse(),
      slot: 100,
      slotIndex: 0,
    };
    const manager = createPhoenixTraderStateManager({
      api: { getTraderStateSnapshot: async () => restResponse },
      traderState: port.traderState,
    });
    const resource = manager.resource({
      authority: "authority-1",
      traderPdaIndex: 0,
    });
    const release = resource.retain();
    await resource.ready();

    const activeOrder = {
      orderSequenceNumber: "42",
      side: "bid" as const,
      orderType: "limit",
      priceTicks: "101",
      priceUsd: "101",
      sizeRemainingLots: "1",
      initialSizeLots: "1",
      reduceOnly: false,
      status: "active",
    };

    port.push(
      snapshotUpdate(
        100n,
        [
          {
            subaccountIndex: 0,
            sequence: 5,
            collateral: "1000",
            orders: [{ symbol: "SOL-PERP", orders: [activeOrder] }],
          },
        ],
        0
      )
    );
    await settle();
    expect(resource.order(0, "SOL-PERP", "42")).not.toBeNull();
    expect(resource.status().health).toBe("live");

    // Buffered order closure at (102, 8) sets the recovery cursor.
    port.push(
      deltaUpdate(
        102n,
        {
          subaccountIndex: 0,
          sequence: 7,
          collateral: "1000",
          orders: [
            {
              symbol: "SOL-PERP",
              orders: [{ ...activeOrder, change: "closed", status: "closed" }],
            },
          ],
        },
        8
      )
    );
    await settle();
    expect(resource.status()).toMatchObject({
      health: "recovering",
      hasPendingDeltas: true,
    });

    // Transport drops while delta is buffered.
    port.dropTransport();
    await settle();
    expect(resource.status()).toMatchObject({
      health: "recovering",
      isConnected: false,
      hasPendingDeltas: false,
    });

    // REST recovery at same-slot older slotIndex (102, 7) must remain recovering, not bootstrapped.
    restResponse = {
      ...createSnapshotResponse(),
      slot: 102,
      slotIndex: 7,
    };
    await resource.refresh();
    expect(resource.status()).toMatchObject({
      health: "recovering",
      isConnected: false,
      hasPendingDeltas: false,
    });

    // Reconnect WS snapshot at older slot (101, 0) must stay recovering.
    port.push(
      snapshotUpdate(
        101n,
        [
          {
            subaccountIndex: 0,
            sequence: 1,
            collateral: "1000",
            orders: [{ symbol: "SOL-PERP", orders: [activeOrder] }],
          },
        ],
        0
      )
    );
    await settle();
    expect(resource.status()).toMatchObject({
      health: "recovering",
      isConnected: true,
      hasPendingDeltas: false,
    });

    // Same-slot older slotIndex (102, 7) WS snapshot must stay recovering.
    port.push(
      snapshotUpdate(
        102n,
        [
          {
            subaccountIndex: 0,
            sequence: 2,
            collateral: "1000",
            orders: [{ symbol: "SOL-PERP", orders: [activeOrder] }],
          },
        ],
        7
      )
    );
    await settle();
    expect(resource.status()).toMatchObject({
      health: "recovering",
      isConnected: true,
      hasPendingDeltas: false,
    });

    // A same-slot WS snapshot without slotIndex counts as (102, 0), older than applied state.
    port.push(
      snapshotUpdate(102n, [
        { subaccountIndex: 0, sequence: 3, collateral: "1000", orders: [] },
      ])
    );
    await settle();
    expect(resource.status()).toMatchObject({
      health: "recovering",
      isConnected: true,
      hasPendingDeltas: false,
    });

    // WS snapshot at (102, 8) covers the gap and restores live health.
    port.push(
      snapshotUpdate(
        102n,
        [{ subaccountIndex: 0, sequence: 4, collateral: "1000", orders: [] }],
        8
      )
    );
    await settle();
    expect(resource.order(0, "SOL-PERP", "42")).toBeNull();
    expect(resource.status()).toMatchObject({
      health: "live",
      isConnected: true,
      hasPendingDeltas: false,
    });

    // A covering REST snapshot also resolves a gap left by a disconnect, to bootstrapped.
    port.push(
      deltaUpdate(
        105n,
        { subaccountIndex: 0, sequence: 6, collateral: "1050" },
        4
      )
    );
    await settle();
    expect(resource.status().health).toBe("recovering");
    port.dropTransport();
    await settle();
    restResponse = {
      ...createSnapshotResponse(),
      slot: 105,
      slotIndex: 4,
    };
    await resource.refresh();
    expect(resource.status()).toMatchObject({
      health: "bootstrapped",
      isConnected: false,
      hasPendingDeltas: false,
    });

    release();
    manager.close();
  });

  it("stays recovering until every subaccount's gap closes across drains and mid-connection snapshots", async () => {
    const port = createPushPort();
    const manager = createPhoenixTraderStateManager({
      api: { getTraderStateSnapshot: async () => createSnapshotResponse() },
      traderState: port.traderState,
    });
    const resource = manager.resource({
      authority: "authority-1",
      traderPdaIndex: 0,
    });
    const release = resource.retain();
    await resource.ready();

    port.push(
      snapshotUpdate(
        100n,
        [
          { subaccountIndex: 0, sequence: 5, collateral: "1000" },
          { subaccountIndex: 1, sequence: 5, collateral: "500" },
        ],
        0
      )
    );
    await settle();
    expect(resource.status().health).toBe("live");

    // Both subaccounts open independent sequence gaps.
    port.push(
      deltaUpdate(
        102n,
        { subaccountIndex: 0, sequence: 7, collateral: "1070" },
        8
      )
    );
    port.push(
      deltaUpdate(
        102n,
        { subaccountIndex: 1, sequence: 7, collateral: "570" },
        4
      )
    );
    await settle();
    expect(resource.status()).toMatchObject({
      health: "recovering",
      hasPendingDeltas: true,
    });

    // Subaccount 1 drains its gap; subaccount 0's gap stays open.
    port.push(
      deltaUpdate(
        101n,
        { subaccountIndex: 1, sequence: 6, collateral: "560" },
        9
      )
    );
    await settle();
    expect(resource.subaccount(1)?.collateral).toBe("570");
    expect(resource.subaccount(0)?.collateral).toBe("1000");
    expect(resource.status()).toMatchObject({
      health: "recovering",
      isConnected: true,
      hasPendingDeltas: true,
    });

    // Subaccount 1 opens a new gap at (103, 1); mid-connection snapshot at (102, 8)
    // resolves subaccount 0 independently while subaccount 1 stays gapped.
    port.push(
      deltaUpdate(
        103n,
        { subaccountIndex: 1, sequence: 9, collateral: "590" },
        1
      )
    );
    await settle();
    port.push(
      snapshotUpdate(
        102n,
        [
          { subaccountIndex: 0, sequence: 7, collateral: "1070" },
          { subaccountIndex: 1, sequence: 7, collateral: "570" },
        ],
        8
      )
    );
    await settle();
    expect(resource.subaccount(0)?.collateral).toBe("1070");
    expect(resource.status()).toMatchObject({
      health: "recovering",
      isConnected: true,
      hasPendingDeltas: true,
    });

    // Closing subaccount 1's gap resolves recovery.
    port.push(
      deltaUpdate(
        102n,
        { subaccountIndex: 1, sequence: 8, collateral: "580" },
        9
      )
    );
    await settle();
    expect(resource.subaccount(1)?.collateral).toBe("590");
    expect(resource.status()).toMatchObject({
      health: "live",
      isConnected: true,
      hasPendingDeltas: false,
    });

    release();
    manager.close();
  });

  it("ignores queued frames from a dropped socket so they cannot corrupt baseline or clear recovery", async () => {
    const port = createTransportPushPort();
    const manager = createPhoenixTraderStateManager({
      api: { getTraderStateSnapshot: async () => createSnapshotResponse() },
      traderState: port.traderState,
    });
    const resource = manager.resource({
      authority: "authority-1",
      traderPdaIndex: 0,
    });
    const release = resource.retain();
    await resource.ready();

    const firstConn = port.currentConnection();
    port.push(
      snapshotUpdate(
        100n,
        [{ subaccountIndex: 0, sequence: 5, collateral: "1000" }],
        0
      ),
      firstConn
    );
    port.push(
      deltaUpdate(
        102n,
        { subaccountIndex: 0, sequence: 7, collateral: "1070" },
        8
      ),
      firstConn
    );
    await settle();
    expect(resource.status()).toMatchObject({
      health: "recovering",
      isConnected: true,
      hasPendingDeltas: true,
    });

    // Queue frames tagged with the dropped socket and drop transport before they are consumed.
    port.push(
      deltaUpdate(
        101n,
        {
          subaccountIndex: 0,
          sequence: 6,
          collateral: "1060",
          tradeHistory: [fill("fill-dropped-socket", 101)],
        },
        5
      ),
      firstConn
    );
    port.push(
      snapshotUpdate(
        102n,
        [{ subaccountIndex: 0, sequence: 7, collateral: "1070" }],
        8
      ),
      firstConn
    );
    port.dropTransport();
    await settle();

    // Dropped socket's queued snapshot and delta must not clear recovery or restore live health.
    expect(resource.status()).toMatchObject({
      health: "recovering",
      isConnected: false,
      hasPendingDeltas: false,
    });
    expect(resource.subaccount(0)?.collateral).toBe("1000");
    expect(
      resource.subaccount(0)?.tradeHistory.map((row) => row.fillId)
    ).toEqual(["fill-dropped-socket"]);

    // Fresh socket delivers an older same-slot snapshot (102, 7): still recovering.
    const secondConn = port.currentConnection();
    port.push(
      snapshotUpdate(
        102n,
        [{ subaccountIndex: 0, sequence: 1, collateral: "1000" }],
        7
      ),
      secondConn
    );
    await settle();
    expect(resource.status()).toMatchObject({
      health: "recovering",
      isConnected: true,
      hasPendingDeltas: false,
    });

    // Fresh socket delivers snapshot at (102, 8): recovery cleared, live restored.
    port.push(
      snapshotUpdate(
        102n,
        [{ subaccountIndex: 0, sequence: 2, collateral: "1070" }],
        8
      ),
      secondConn
    );
    await settle();
    expect(resource.subaccount(0)?.collateral).toBe("1070");
    expect(resource.status()).toMatchObject({
      health: "live",
      isConnected: true,
      hasPendingDeltas: false,
    });

    release();
    manager.close();
  });

  it("does not allow an older reconnect baseline snapshot to regress state after a covering REST recovery", async () => {
    const port = createTransportPushPort();
    const activeOrder = {
      orderSequenceNumber: "42",
      side: "bid" as const,
      orderType: "limit",
      priceTicks: "101",
      priceUsd: "101",
      sizeRemainingLots: "1",
      initialSizeLots: "1",
      reduceOnly: false,
      status: "active",
    };
    let restResponse: TraderStateSnapshotResponse = {
      ...createSnapshotResponse(),
      slot: 100,
      slotIndex: 0,
    };
    const manager = createPhoenixTraderStateManager({
      api: { getTraderStateSnapshot: async () => restResponse },
      traderState: port.traderState,
    });
    const resource = manager.resource({
      authority: "authority-1",
      traderPdaIndex: 0,
    });
    const release = resource.retain();
    await resource.ready();

    port.push(
      snapshotUpdate(
        100n,
        [
          {
            subaccountIndex: 0,
            sequence: 5,
            collateral: "1000",
            orders: [{ symbol: "SOL-PERP", orders: [activeOrder] }],
          },
        ],
        0
      )
    );
    await settle();
    expect(resource.order(0, "SOL-PERP", "42")).not.toBeNull();

    // Buffer an order closure at (102, 8) and disconnect.
    port.push(
      deltaUpdate(
        102n,
        {
          subaccountIndex: 0,
          sequence: 7,
          collateral: "1070",
          orders: [
            {
              symbol: "SOL-PERP",
              orders: [{ ...activeOrder, change: "closed", status: "closed" }],
            },
          ],
        },
        8
      )
    );
    await settle();
    expect(resource.status().health).toBe("recovering");

    port.dropTransport();
    await settle();

    // Covering REST snapshot at (102, 8) resolves recovery and closes order 42.
    const restBase = createSnapshotResponse();
    restResponse = {
      ...restBase,
      slot: 102,
      slotIndex: 8,
      snapshot: {
        ...restBase.snapshot,
        subaccounts: [
          {
            ...restBase.snapshot.subaccounts[0],
            sequence: 7,
            collateral: "1070",
            orders: [],
          },
          restBase.snapshot.subaccounts[1],
        ],
      },
    };
    await resource.refresh();
    expect(resource.status()).toMatchObject({
      health: "bootstrapped",
      isConnected: false,
      hasPendingDeltas: false,
    });
    expect(resource.subaccount(0)?.collateral).toBe("1070");
    expect(resource.order(0, "SOL-PERP", "42")).toBeNull();

    // Reconnect baseline at older same-slot cursor (102, 5) must not roll back state or claim live.
    port.push(
      snapshotUpdate(
        102n,
        [
          {
            subaccountIndex: 0,
            sequence: 1,
            collateral: "1000",
            orders: [{ symbol: "SOL-PERP", orders: [activeOrder] }],
          },
        ],
        5
      )
    );
    await settle();
    expect(resource.subaccount(0)?.collateral).toBe("1070");
    expect(resource.order(0, "SOL-PERP", "42")).toBeNull();
    expect(resource.status()).toMatchObject({
      health: "recovering",
      isConnected: true,
      hasPendingDeltas: false,
    });

    // Older-slot baseline at (101, 0) must also be rejected.
    port.push(
      snapshotUpdate(
        101n,
        [
          {
            subaccountIndex: 0,
            sequence: 1,
            collateral: "900",
            orders: [{ symbol: "SOL-PERP", orders: [activeOrder] }],
          },
        ],
        0
      )
    );
    await settle();
    expect(resource.subaccount(0)?.collateral).toBe("1070");
    expect(resource.order(0, "SOL-PERP", "42")).toBeNull();
    expect(resource.status().health).toBe("recovering");

    // Once the WS stream delivers a snapshot at (102, 8), live health resumes.
    port.push(
      snapshotUpdate(
        102n,
        [{ subaccountIndex: 0, sequence: 2, collateral: "1070", orders: [] }],
        8
      )
    );
    await settle();
    expect(resource.subaccount(0)?.collateral).toBe("1070");
    expect(resource.order(0, "SOL-PERP", "42")).toBeNull();
    expect(resource.status()).toMatchObject({
      health: "live",
      isConnected: true,
      hasPendingDeltas: false,
    });

    release();
    manager.close();
  });

  it("clears recovery when a below-fetch-floor drain empties pending deltas after a covering REST refresh", async () => {
    const port = createPushPort();
    let restResponse: TraderStateSnapshotResponse = {
      ...createSnapshotResponse(),
      slot: 98,
      slotIndex: 0,
    };
    const manager = createPhoenixTraderStateManager({
      api: { getTraderStateSnapshot: async () => restResponse },
      traderState: port.traderState,
    });
    const resource = manager.resource({
      authority: "authority-1",
      traderPdaIndex: 0,
    });
    const release = resource.retain();
    await resource.ready();

    port.push(
      snapshotUpdate(
        98n,
        [{ subaccountIndex: 0, sequence: 5, collateral: "1000" }],
        0
      )
    );
    await settle();
    expect(resource.status().health).toBe("live");

    // Buffer sequence 7 at (100, 3), leaving sequence 6 missing.
    port.push(
      deltaUpdate(
        100n,
        {
          subaccountIndex: 0,
          sequence: 7,
          collateral: "1700",
          tradeHistory: [fill("fill-7", 100)],
        },
        3
      )
    );
    await settle();
    expect(resource.status()).toMatchObject({
      health: "recovering",
      isConnected: true,
      hasPendingDeltas: true,
    });

    // REST refresh returns a covering snapshot at slot 110 while seq 7 is still pending.
    const restBase = createSnapshotResponse();
    restResponse = {
      ...restBase,
      slot: 110,
      slotIndex: 0,
      snapshot: {
        ...restBase.snapshot,
        subaccounts: [
          {
            ...restBase.snapshot.subaccounts[0],
            sequence: 10,
            collateral: "2000",
          },
          restBase.snapshot.subaccounts[1],
        ],
      },
    };
    await resource.refresh();
    expect(resource.subaccount(0)?.collateral).toBe("2000");
    expect(resource.status()).toMatchObject({
      health: "recovering",
      hasPendingDeltas: true,
    });

    // Missing sequence 6 arrives at slot 99 (< 110); both 6 and drained 7 are historyOnly,
    // pending deltas empty, and applied state at (110, 0) covers the gap at (100, 3).
    port.push(
      deltaUpdate(
        99n,
        {
          subaccountIndex: 0,
          sequence: 6,
          collateral: "1600",
          tradeHistory: [fill("fill-6", 99)],
        },
        2
      )
    );
    await settle();
    expect(resource.subaccount(0)?.collateral).toBe("2000");
    expect(
      resource
        .subaccount(0)
        ?.tradeHistory.map((row) => row.fillId)
        .sort()
    ).toEqual(["fill-6", "fill-7"]);
    expect(resource.status()).toMatchObject({
      health: "live",
      isConnected: true,
      hasPendingDeltas: false,
    });

    release();
    manager.close();
  });

  it("keeps lastMessage and slotDelta aligned with accepted frames across buffered-only and dropped-socket deltas", async () => {
    const port = createTransportPushPort();
    const manager = createPhoenixTraderStateManager({
      api: { getTraderStateSnapshot: async () => createSnapshotResponse() },
      traderState: port.traderState,
    });
    const resource = manager.resource({
      authority: "authority-1",
      traderPdaIndex: 0,
    });
    const release = resource.retain();
    await resource.ready();

    const firstConn = port.currentConnection();
    port.push(
      snapshotUpdate(
        100n,
        [{ subaccountIndex: 0, sequence: 5, collateral: "1000" }],
        0
      ),
      firstConn
    );
    await settle();
    const baselineMessage = resource.lastMessage();
    expect(baselineMessage?.slot).toBe(100n);
    expect(resource.messageMeta().lastMessageSlot).toBe(100n);

    // Buffered-only delta at slot 102 must not advance lastMessage or skew the next slotDelta.
    port.push(
      deltaUpdate(
        102n,
        { subaccountIndex: 0, sequence: 7, collateral: "1070" },
        8
      ),
      firstConn
    );
    await settle();
    expect(resource.lastMessage()).toBe(baselineMessage);
    expect(resource.messageMeta().lastMessageSlot).toBe(100n);

    // Missing sequence 6 at slot 101 computes slotDelta against 100 (+1), not buffered 102 (-1).
    port.push(
      deltaUpdate(
        101n,
        { subaccountIndex: 0, sequence: 6, collateral: "1060" },
        5
      ),
      firstConn
    );
    await settle();
    expect(resource.lastMessage()?.slot).toBe(101n);
    expect(resource.messageMeta().lastMessageSlot).toBe(101n);
    expect(resource.messageMeta().slotDelta).toBe(1n);

    // Queued frame from a dropped socket at slot 105 must not overwrite lastMessage or skew the next slotDelta.
    const acceptedDelta = resource.lastMessage();
    port.push(
      deltaUpdate(
        105n,
        {
          subaccountIndex: 0,
          sequence: 8,
          collateral: "1080",
          tradeHistory: [fill("fill-dropped-meta", 105)],
        },
        1
      ),
      firstConn
    );
    port.dropTransport();
    await settle();
    expect(resource.lastMessage()).toBe(acceptedDelta);
    expect(resource.messageMeta().lastMessageSlot).toBe(101n);

    const secondConn = port.currentConnection();
    port.push(
      snapshotUpdate(
        103n,
        [{ subaccountIndex: 0, sequence: 1, collateral: "1070" }],
        0
      ),
      secondConn
    );
    await settle();
    expect(resource.lastMessage()?.slot).toBe(103n);
    expect(resource.messageMeta().lastMessageSlot).toBe(103n);
    expect(resource.messageMeta().slotDelta).toBe(2n);

    release();
    manager.close();
  });

  it("clears recovery when a closed subaccount is omitted from a covering WS or REST snapshot but not an older one", async () => {
    const port = createTransportPushPort();
    let restResponse: TraderStateSnapshotResponse = {
      ...createSnapshotResponse(),
      slot: 100,
      slotIndex: 0,
    };
    const manager = createPhoenixTraderStateManager({
      api: { getTraderStateSnapshot: async () => restResponse },
      traderState: port.traderState,
    });
    const resource = manager.resource({
      authority: "authority-1",
      traderPdaIndex: 0,
    });
    const release = resource.retain();
    await resource.ready();

    port.push(
      snapshotUpdate(
        100n,
        [
          { subaccountIndex: 0, sequence: 5, collateral: "1000" },
          { subaccountIndex: 1, sequence: 5, collateral: "500" },
        ],
        0
      )
    );
    await settle();
    expect(resource.status().health).toBe("live");

    // Subaccount 1 buffers a delta behind a gap at (102, 8), then closes on-chain.
    port.push(
      deltaUpdate(
        102n,
        { subaccountIndex: 1, sequence: 7, collateral: "570" },
        8
      )
    );
    await settle();
    expect(resource.status()).toMatchObject({
      health: "recovering",
      isConnected: true,
      hasPendingDeltas: true,
    });

    // Older WS snapshot at (102, 7) omitting subaccount 1 must NOT clear its pending deltas.
    port.push(
      snapshotUpdate(
        102n,
        [{ subaccountIndex: 0, sequence: 6, collateral: "1010" }],
        7
      )
    );
    await settle();
    expect(resource.status()).toMatchObject({
      health: "recovering",
      isConnected: true,
      hasPendingDeltas: true,
    });

    // Covering WS snapshot at (102, 8) omitting subaccount 1 covers its pending delta and restores live health.
    port.push(
      snapshotUpdate(
        102n,
        [{ subaccountIndex: 0, sequence: 7, collateral: "1020" }],
        8
      )
    );
    await settle();
    expect(resource.subaccount(1)).toBeNull();
    expect(resource.status()).toMatchObject({
      health: "live",
      isConnected: true,
      hasPendingDeltas: false,
    });

    // Repeat for REST recovery: subaccount 1 reopens, gaps at (105, 4), then closes before REST refresh.
    // The server keeps numbering index 1 on this subscription after it closed.
    port.push(
      snapshotUpdate(
        103n,
        [
          { subaccountIndex: 0, sequence: 8, collateral: "1020" },
          { subaccountIndex: 1, sequence: 7, collateral: "300" },
        ],
        0
      )
    );
    port.push(
      deltaUpdate(
        105n,
        { subaccountIndex: 1, sequence: 9, collateral: "330" },
        4
      )
    );
    await settle();
    expect(resource.status()).toMatchObject({
      health: "recovering",
      hasPendingDeltas: true,
    });

    port.dropTransport();
    await settle();

    // Older REST snapshot at (105, 3) omitting subaccount 1 must NOT clear recovery.
    const restBase = createSnapshotResponse();
    restResponse = {
      ...restBase,
      slot: 105,
      slotIndex: 3,
      snapshot: {
        ...restBase.snapshot,
        subaccounts: [
          {
            ...restBase.snapshot.subaccounts[0],
            sequence: 8,
            collateral: "1020",
          },
        ],
      },
    };
    await resource.refresh();
    expect(resource.status()).toMatchObject({
      health: "recovering",
      isConnected: false,
      hasPendingDeltas: false,
    });

    // Covering REST snapshot at (105, 4) omitting subaccount 1 clears recovery and reaches bootstrapped.
    restResponse = {
      ...restResponse,
      slot: 105,
      slotIndex: 4,
    };
    await resource.refresh();
    expect(resource.subaccount(1)).toBeNull();
    expect(resource.status()).toMatchObject({
      health: "bootstrapped",
      isConnected: false,
      hasPendingDeltas: false,
    });

    release();
    manager.close();
  });

  it("keeps recovering health when refresh fails after a rejected reconnect baseline", async () => {
    const port = createTransportPushPort();
    const restBase = createSnapshotResponse();
    let restResponse: TraderStateSnapshotResponse = {
      ...restBase,
      slot: 100,
      slotIndex: 0,
      snapshot: {
        ...restBase.snapshot,
        subaccounts: [
          {
            ...restBase.snapshot.subaccounts[0],
            sequence: 5,
            collateral: "1000",
          },
        ],
      },
    };
    let restError: Error | null = null;
    const manager = createPhoenixTraderStateManager({
      api: {
        getTraderStateSnapshot: async () => {
          if (restError) {
            throw restError;
          }
          return restResponse;
        },
      },
      traderState: port.traderState,
    });
    const resource = manager.resource({
      authority: "authority-1",
      traderPdaIndex: 0,
    });
    const release = resource.retain();
    await resource.ready();

    const firstConn = port.currentConnection();
    port.push(
      snapshotUpdate(
        100n,
        [{ subaccountIndex: 0, sequence: 5, collateral: "1000" }],
        0
      ),
      firstConn
    );
    await settle();

    // Gap at (102, 8), disconnect, and resolve recovery via REST at (102, 8).
    port.push(
      deltaUpdate(
        102n,
        { subaccountIndex: 0, sequence: 7, collateral: "1200" },
        8
      ),
      firstConn
    );
    await settle();

    port.dropTransport();
    await settle();

    restResponse = {
      ...restBase,
      slot: 102,
      slotIndex: 8,
      snapshot: {
        ...restBase.snapshot,
        subaccounts: [
          {
            ...restBase.snapshot.subaccounts[0],
            sequence: 7,
            collateral: "1200",
          },
        ],
      },
    };
    await resource.refresh();
    expect(resource.status()).toMatchObject({
      health: "bootstrapped",
      isConnected: false,
      hasPendingDeltas: false,
    });

    // Reconnect delivers an older baseline at (102, 5) which is rejected.
    const secondConn = port.currentConnection();
    port.push(
      snapshotUpdate(
        102n,
        [{ subaccountIndex: 0, sequence: 6, collateral: "1100" }],
        5
      ),
      secondConn
    );
    await settle();
    expect(resource.status()).toMatchObject({
      health: "recovering",
      isConnected: true,
      hasPendingDeltas: false,
    });

    // A subsequent failed refresh must keep health: "recovering" rather than promoting to "live".
    restError = new Error("REST unavailable");
    await expect(resource.refresh()).rejects.toThrow("REST unavailable");
    expect(resource.status()).toMatchObject({
      health: "recovering",
      isConnected: true,
      hasPendingDeltas: false,
    });
    expect(resource.status().error?.message).toBe("REST unavailable");

    // A covering reconnect baseline at (102, 8) restores live health.
    port.push(
      snapshotUpdate(
        102n,
        [{ subaccountIndex: 0, sequence: 7, collateral: "1200" }],
        8
      ),
      secondConn
    );
    await settle();
    expect(resource.status()).toMatchObject({
      health: "live",
      isConnected: true,
      hasPendingDeltas: false,
    });

    release();
    manager.close();
  });
});

describe("trader state gap recovery regressions", () => {
  /** A resource bootstrapped from REST and live on a baseline at (100, 0). */
  const startLive = async (
    getTraderStateSnapshot: () => Promise<TraderStateSnapshotResponse> = async () =>
      createSnapshotResponse(),
    baseline = [
      { subaccountIndex: 0, sequence: 5, collateral: "1000" },
      { subaccountIndex: 1, sequence: 5, collateral: "500" },
    ]
  ) => {
    const port = createTransportPushPort();
    const manager = createPhoenixTraderStateManager({
      api: { getTraderStateSnapshot },
      traderState: port.traderState,
    });
    const resource = manager.resource({
      authority: "authority-1",
      traderPdaIndex: 0,
    });
    const release = resource.retain();
    await resource.ready();
    port.push(snapshotUpdate(100n, baseline, 0));
    await settle();
    expect(resource.status().health).toBe("live");
    return {
      port,
      resource,
      close: () => {
        release();
        manager.close();
      },
    };
  };

  it("keeps a gap open when a delta arrives before the reconnect baseline", async () => {
    const { port, resource, close } = await startLive();

    // Subaccount 0 misses sequence 6, then the stream restarts.
    port.push(
      deltaUpdate(
        102n,
        { subaccountIndex: 0, sequence: 7, collateral: "1200" },
        8
      )
    );
    await settle();
    expect(resource.status().health).toBe("recovering");
    resource.reconnect();
    await settle();

    // The new connection's first flush sends a delta before its snapshot. Its
    // cursor is past the gap, but nothing proves sequence 6 is in state.
    port.push(
      deltaUpdate(
        103n,
        { subaccountIndex: 0, sequence: 1, collateral: "1300" },
        0
      )
    );
    await settle();
    expect(resource.status().health).toBe("recovering");
    expect(resource.subaccount(0)?.collateral).toBe("1000");

    port.push(
      snapshotUpdate(
        103n,
        [
          { subaccountIndex: 0, sequence: 1, collateral: "1300" },
          { subaccountIndex: 1, sequence: 0, collateral: "500" },
        ],
        0
      )
    );
    await settle();
    expect(resource.status().health).toBe("live");
    expect(resource.subaccount(0)?.collateral).toBe("1300");
    close();
  });

  it("withholds deltas before the baseline without clearing an earlier connection's gap", () => {
    const ordering = new TraderStateOrdering<{
      subaccountIndex: number;
      sequence: number;
    }>();
    ordering.acceptLiveSnapshot({ slot: 100n, slotIndex: 0 }, [
      { subaccountIndex: 0, sequence: 5 },
    ]);
    ordering.acceptLiveDelta({ slot: 102n, slotIndex: 8 }, [
      { subaccountIndex: 0, sequence: 7 },
    ]);
    ordering.resetConnection();
    expect(ordering.awaitingLiveBaseline).toBe(true);

    const early = ordering.acceptLiveDelta({ slot: 103n, slotIndex: 0 }, [
      { subaccountIndex: 0, sequence: 1 },
    ]);
    expect(early.applications.map(({ historyOnly }) => historyOnly)).toEqual([
      true,
    ]);
    expect(early.withheld).toBe(true);
    expect(ordering.isRecovering()).toBe(true);

    // The early delta did not start this connection's numbering: after the
    // baseline, sequence 1 is still the next delta.
    ordering.acceptLiveSnapshot({ slot: 102n, slotIndex: 9 }, [
      { subaccountIndex: 0, sequence: 0 },
    ]);
    expect(ordering.isRecovering()).toBe(false);
    const next = ordering.acceptLiveDelta({ slot: 103n, slotIndex: 0 }, [
      { subaccountIndex: 0, sequence: 1 },
    ]);
    expect(next.applications.map(({ historyOnly }) => historyOnly)).toEqual([
      false,
    ]);
  });

  it("reports recovering, not live, for deltas before a new connection's baseline", async () => {
    let restError: Error | null = null;
    const { port, resource, close } = await startLive(async () => {
      if (restError) throw restError;
      return createSnapshotResponse();
    });

    // The stream restarts with no gap known, but the chain may have moved
    // while no subscription was open.
    resource.reconnect();
    await settle();
    port.push(
      deltaUpdate(
        104n,
        { subaccountIndex: 0, sequence: 1, collateral: "1400" },
        0
      )
    );
    await settle();
    expect(resource.status().health).toBe("recovering");
    // Its state waits for the baseline, which includes it.
    expect(resource.subaccount(0)?.collateral).toBe("1000");

    // A failed refresh cannot promote it to live either.
    restError = new Error("REST unavailable");
    await expect(resource.refresh()).rejects.toThrow("REST unavailable");
    expect(resource.status().health).toBe("recovering");

    port.push(
      snapshotUpdate(
        104n,
        [
          { subaccountIndex: 0, sequence: 1, collateral: "1400" },
          { subaccountIndex: 1, sequence: 0, collateral: "500" },
        ],
        0
      )
    );
    await settle();
    expect(resource.status().health).toBe("live");
    expect(resource.subaccount(0)?.collateral).toBe("1400");
    close();
  });

  it("continues a reused subaccount index's sequence after it closes on the same connection", async () => {
    const { port, resource, close } = await startLive(undefined, [
      { subaccountIndex: 0, sequence: 5, collateral: "1000" },
      { subaccountIndex: 1, sequence: 5, collateral: "500" },
      { subaccountIndex: 2, sequence: 3, collateral: "200" },
    ]);

    // Subaccount 2 misses sequence 4 before it closes.
    port.push(
      deltaUpdate(
        100n,
        { subaccountIndex: 2, sequence: 5, collateral: "250" },
        4
      )
    );
    await settle();
    expect(resource.status().health).toBe("recovering");

    // Subaccounts 1 and 2 close; a snapshot past the gap omits both.
    port.push(
      snapshotUpdate(
        101n,
        [{ subaccountIndex: 0, sequence: 5, collateral: "1000" }],
        0
      )
    );
    await settle();
    expect(resource.status().health).toBe("live");
    expect(resource.store.getState().subaccountIndices).toEqual([0]);

    // Both reopen. The server keeps numbering each index on this
    // subscription, so the next deltas are 6 for both, not 1.
    port.push(
      deltaUpdate(
        102n,
        { subaccountIndex: 1, sequence: 6, collateral: "300" },
        0
      )
    );
    port.push(
      deltaUpdate(
        102n,
        { subaccountIndex: 2, sequence: 6, collateral: "400" },
        1
      )
    );
    await settle();
    expect(resource.status()).toMatchObject({
      health: "live",
      hasPendingDeltas: false,
    });
    expect(resource.subaccount(1)?.collateral).toBe("300");
    expect(resource.subaccount(2)?.collateral).toBe("400");
    close();
  });

  it("rejects a live snapshot older than applied state, keeping a subaccount it omits", async () => {
    const { port, resource, close } = await startLive();

    port.push(
      deltaUpdate(
        102n,
        { subaccountIndex: 1, sequence: 6, collateral: "600" },
        5
      )
    );
    await settle();

    // A mid-connection snapshot at (102, 3) predates subaccount 1's update.
    port.push(
      snapshotUpdate(
        102n,
        [{ subaccountIndex: 0, sequence: 5, collateral: "1000" }],
        3
      )
    );
    await settle();
    expect(resource.subaccount(1)?.collateral).toBe("600");
    expect(resource.store.getState().subaccountIndices).toEqual([0, 1]);
    close();
  });

  it("rejects a lagging reconnect baseline after an empty live snapshot closed every subaccount", async () => {
    const { port, resource, close } = await startLive();

    port.push(snapshotUpdate(105n, [], 0));
    await settle();
    expect(resource.store.getState().subaccountIndices).toEqual([]);
    expect(resource.status().health).toBe("live");

    port.dropTransport();
    const secondConn = port.currentConnection();
    // A lagging replica's baseline still shows the closed subaccounts.
    port.push(
      snapshotUpdate(
        103n,
        [
          { subaccountIndex: 0, sequence: 5, collateral: "1000" },
          { subaccountIndex: 1, sequence: 5, collateral: "500" },
        ],
        0
      ),
      secondConn
    );
    await settle();
    expect(resource.status().health).toBe("recovering");
    expect(resource.store.getState().subaccountIndices).toEqual([]);

    port.push(snapshotUpdate(106n, [], 0), secondConn);
    await settle();
    expect(resource.status().health).toBe("live");
    expect(resource.store.getState().subaccountIndices).toEqual([]);
    close();
  });

  it("resubscribes for a new baseline when a gap buffers more than 64 deltas", async () => {
    const { port, resource, close } = await startLive();
    // Sequence 6 never arrives; 7..71 overflow the 64-delta buffer.
    for (let sequence = 7; sequence <= 71; sequence += 1) {
      port.push(
        deltaUpdate(
          101n,
          { subaccountIndex: 0, sequence, collateral: String(sequence) },
          sequence
        )
      );
    }
    await settle();
    expect(resource.status()).toMatchObject({
      health: "recovering",
      isConnected: false,
      hasPendingDeltas: false,
    });
    expect(resource.subaccount(0)?.collateral).toBe("1000");

    port.push(
      snapshotUpdate(
        102n,
        [
          { subaccountIndex: 0, sequence: 0, collateral: "71" },
          { subaccountIndex: 1, sequence: 0, collateral: "500" },
        ],
        0
      )
    );
    await settle();
    expect(resource.status()).toMatchObject({
      health: "live",
      isConnected: true,
      hasPendingDeltas: false,
    });
    expect(resource.subaccount(0)?.collateral).toBe("71");
    close();
  });

  it("stays connected when a REST refresh applies during recovery", async () => {
    let restResponse = createSnapshotResponse();
    const { port, resource, close } = await startLive(async () => restResponse);

    port.push(
      deltaUpdate(
        102n,
        { subaccountIndex: 0, sequence: 7, collateral: "1200" },
        8
      )
    );
    await settle();
    expect(resource.status()).toMatchObject({
      health: "recovering",
      isConnected: true,
    });

    restResponse = { ...createSnapshotResponse(), slot: 101, slotIndex: 0 };
    await resource.refresh();
    expect(resource.snapshot()?.slot).toBe(101n);
    expect(resource.status()).toMatchObject({
      health: "recovering",
      isConnected: true,
      hasPendingDeltas: true,
    });
    close();
  });
});
