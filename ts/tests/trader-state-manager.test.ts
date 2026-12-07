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
  TraderStateSubaccountDeltaSchema,
  TraderStateSubaccountSnapshotSchema,
  type TraderStateTradeHistoryDelta,
} from "@/api/traders/traderState";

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
  }
): TraderStateUpdate => ({
  authority: "authority-1",
  traderPdaIndex: 0,
  slot,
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
});
