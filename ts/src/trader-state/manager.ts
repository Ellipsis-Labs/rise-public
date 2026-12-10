import { createStore } from "zustand/vanilla";
import { createResourceRegistry } from "@/internal/_keyedResourceManager";
import {
  createLifecycle,
  normalizeBackgroundError,
  runRetryLoop,
} from "@/internal/_resourceRuntime";
import {
  liveStreamConnectionOf,
  streamConnectionKey,
  streamConnectionOf,
} from "@/internal/_streamConnection";
import { buildSubaccountMarginInputsFromSnapshot } from "@/margin/snapshot";
import type {
  TraderStateMarketLimitOrderRow,
  TraderStateOrderHistoryDelta,
  TraderStatePositionDelta,
  TraderStatePositionSnapshot,
  TraderStateServerMessage,
  TraderStateSnapshotResponse,
  TraderStateSplineDelta,
  TraderStateSplineSnapshot,
  TraderStateSubaccountDelta,
  TraderStateTradeHistoryDelta,
  TraderStateTriggerDelta,
  TraderStateTriggerSnapshot,
} from "@/api/traders/traderState";
import type { TraderMarginInputs } from "@/margin/types";
import type {
  PhoenixTraderStateManager,
  PhoenixTraderStateManagerConfig,
  PhoenixTraderStateResource,
  PhoenixTraderStateResourceParams,
  PhoenixTraderStateStoreState,
  TraderStateHealth,
  TraderStateMessageMeta,
  TraderStateOrderBucket,
  TraderStateSnapshotMetadata,
  TraderStateSnapshotState,
  TraderStateSplineBucket,
  TraderStateStatus,
  TraderStateSubaccountSnapshotState,
  TraderStateSubaccountState,
} from "./types";

const DEFAULT_RESYNC_BACKOFF_MS = 1_000;
const HISTORY_LIMIT = 1_000;
// Out-of-order deltas held per subaccount while waiting for a missing
// sequence. Exceeding it restarts the subscription for a fresh baseline.
const MAX_PENDING_DELTAS_PER_SUBACCOUNT = 64;

const EMPTY_MESSAGE_META: TraderStateMessageMeta = {
  lastMessageAtMs: null,
  lastMessageSlot: null,
  lastMessageType: null,
  lastSnapshotSlot: null,
  lastSnapshotAtMs: null,
  slotDelta: null,
  messageDeltaMs: null,
};

const EMPTY_SUBACCOUNT_INDICES: readonly number[] = [];
const EMPTY_SUBACCOUNTS_BY_INDEX: Readonly<
  Record<number, TraderStateSubaccountState>
> = {};
const EMPTY_MARGIN_INPUTS: TraderMarginInputs | null = null;
const EMPTY_ORDERS: readonly TraderStateMarketLimitOrderRow[] = [];
const EMPTY_STATUS: TraderStateStatus = {
  health: "cold",
  isConnected: false,
  isLoading: false,
  error: null,
};

const orderBucketOrdersCache = new WeakMap<
  TraderStateOrderBucket,
  readonly TraderStateMarketLimitOrderRow[]
>();

const sameTraderStateStatus = (
  left: TraderStateStatus,
  right: TraderStateStatus
): boolean =>
  left.health === right.health &&
  left.isConnected === right.isConnected &&
  left.isLoading === right.isLoading &&
  left.error === right.error;

const normalizeTraderPdaIndex = (traderPdaIndex: number | undefined) =>
  Number.isFinite(traderPdaIndex)
    ? Math.max(0, Math.trunc(traderPdaIndex ?? 0))
    : 0;

const getTraderStateStoreKey = (
  authority: string,
  traderPdaIndex: number | undefined
) => `trader:${authority.trim()}:${normalizeTraderPdaIndex(traderPdaIndex)}`;

const normalizeSymbol = (symbol: string) => symbol.toLowerCase();

const findSymbolKey = <T>(
  bySymbol: Readonly<Record<string, T>>,
  symbol: string
) =>
  Object.keys(bySymbol).find(
    (key) => normalizeSymbol(key) === normalizeSymbol(symbol)
  );

const sameNumberArray = (left: readonly number[], right: readonly number[]) =>
  left.length === right.length &&
  left.every((value, index) => value === right[index]);

const sameStringArray = (left: readonly string[], right: readonly string[]) =>
  left.length === right.length &&
  left.every((value, index) => value === right[index]);

const sortedSymbols = (symbols: Iterable<string>): readonly string[] =>
  Array.from(symbols).sort((left, right) => left.localeCompare(right));

const sortedSubaccountIndices = (
  subaccountIndices: Iterable<number>
): readonly number[] =>
  Array.from(subaccountIndices).sort((left, right) => left - right);

const sortedOrderSequenceNumbers = (
  orderSequenceNumbers: Iterable<string>
): readonly string[] =>
  Array.from(orderSequenceNumbers).sort((left, right) =>
    left.localeCompare(right)
  );

const SKIP_SYMBOL_DELTA = Symbol("skipSymbolDelta");

const reuseSortedStringKeys = (
  current: readonly string[],
  next: Iterable<string>,
  sort: (values: Iterable<string>) => readonly string[] = sortedSymbols
): readonly string[] => {
  const sorted = sort(next);
  return sameStringArray(current, sorted) ? current : sorted;
};

const applySymbolCollectionDeltas = <TDelta, TValue>(params: {
  currentBySymbol: Readonly<Record<string, TValue>>;
  currentSymbols: readonly string[];
  deltas: readonly TDelta[];
  getSymbol: (delta: TDelta) => string;
  applyDelta: (
    delta: TDelta,
    current: TValue | undefined
  ) => TValue | null | typeof SKIP_SYMBOL_DELTA;
}): {
  bySymbol: Readonly<Record<string, TValue>>;
  symbols: readonly string[];
} => {
  if (params.deltas.length === 0) {
    return {
      bySymbol: params.currentBySymbol,
      symbols: params.currentSymbols,
    };
  }

  const bySymbol: Record<string, TValue> = {
    ...params.currentBySymbol,
  };

  for (const delta of params.deltas) {
    const symbol = params.getSymbol(delta);
    const previousKey = findSymbolKey(bySymbol, symbol);
    const next = params.applyDelta(
      delta,
      previousKey ? bySymbol[previousKey] : undefined
    );
    if (next === SKIP_SYMBOL_DELTA) {
      continue;
    }
    if (previousKey) {
      delete bySymbol[previousKey];
    }
    if (next === null) {
      continue;
    }
    bySymbol[symbol] = next;
  }

  return {
    bySymbol,
    symbols: reuseSortedStringKeys(
      params.currentSymbols,
      Object.keys(bySymbol)
    ),
  };
};

const buildSplineKey = (
  symbol: string,
  midPriceTicks: string | undefined
): string => `${normalizeSymbol(symbol)}:${midPriceTicks ?? ""}`;

const mergeHistory = <T>(
  existing: readonly T[],
  incoming: readonly T[],
  makeId: (row: T) => string
): readonly T[] => {
  if (incoming.length === 0) {
    return existing;
  }

  const seen = new Set(existing.map(makeId));
  const merged = [...existing];

  for (const row of incoming) {
    const id = makeId(row);
    if (seen.has(id)) continue;
    seen.add(id);
    merged.push(row);
  }

  if (merged.length === existing.length) {
    return existing;
  }
  if (merged.length <= HISTORY_LIMIT) {
    return merged;
  }

  return merged.slice(-HISTORY_LIMIT);
};

const makeTradeHistoryId = (row: TraderStateTradeHistoryDelta) =>
  row.fillId?.trim()
    ? row.fillId
    : `${row.slot}-${row.slotIndex}-${row.instructionIndex}-${row.eventIndex}-${row.market}`;

const makeOrderHistoryId = (row: TraderStateOrderHistoryDelta) =>
  `${row.slot}-${row.slotIndex}-${row.instructionIndex}-${row.eventIndex}-${row.market}`;

const cloneOrder = (
  order: TraderStateMarketLimitOrderRow
): TraderStateMarketLimitOrderRow => ({
  ...order,
});

const clonePosition = (
  position: TraderStatePositionSnapshot
): TraderStatePositionSnapshot => ({
  ...position,
  takeProfitTriggers: [...position.takeProfitTriggers],
  stopLossTriggers: [...position.stopLossTriggers],
  conditionalTakeProfitTriggers: [...position.conditionalTakeProfitTriggers],
  conditionalStopLossTriggers: [...position.conditionalStopLossTriggers],
});

const cloneSpline = (
  spline: TraderStateSplineSnapshot
): TraderStateSplineSnapshot => ({
  ...spline,
  bidRegions: spline.bidRegions.map((region) => ({ ...region })),
  askRegions: spline.askRegions.map((region) => ({ ...region })),
});

const cloneTriggers = (
  triggers: TraderStateTriggerSnapshot
): TraderStateTriggerSnapshot => ({
  ...triggers,
  takeProfitTriggers: [...triggers.takeProfitTriggers],
  stopLossTriggers: [...triggers.stopLossTriggers],
  conditionalTakeProfitTriggers: [...triggers.conditionalTakeProfitTriggers],
  conditionalStopLossTriggers: [...triggers.conditionalStopLossTriggers],
});

const buildOrderBucket = (
  symbol: string,
  orders: readonly TraderStateMarketLimitOrderRow[]
): TraderStateOrderBucket => {
  const ordersBySequence: Record<string, TraderStateMarketLimitOrderRow> = {};
  for (const order of orders) {
    ordersBySequence[order.orderSequenceNumber] = cloneOrder(order);
  }
  const orderSequenceNumbers = sortedOrderSequenceNumbers(
    Object.keys(ordersBySequence)
  );
  return {
    symbol,
    orderSequenceNumbers,
    ordersBySequence,
  };
};

const buildSplineBucket = (
  symbol: string,
  splines: readonly TraderStateSplineSnapshot[]
): TraderStateSplineBucket => {
  const splinesByKey: Record<string, TraderStateSplineSnapshot> = {};
  for (const spline of splines) {
    splinesByKey[buildSplineKey(symbol, spline.midPriceTicks)] =
      cloneSpline(spline);
  }
  const splineKeys = sortedSymbols(Object.keys(splinesByKey));
  return {
    symbol,
    splineKeys,
    splinesByKey,
  };
};

const buildSubaccountSnapshotFromState = (
  state: Omit<
    TraderStateSubaccountState,
    "snapshot" | "marginInputs" | "tradeHistory" | "orderHistory"
  > & {
    tradeHistory: readonly TraderStateTradeHistoryDelta[];
    orderHistory: readonly TraderStateOrderHistoryDelta[];
  }
): TraderStateSubaccountSnapshotState => {
  const positions = state.positionSymbols.map((symbol) =>
    clonePosition(state.positionsBySymbol[symbol])
  );
  const orders = state.orderSymbols.map((symbol) => {
    const bucket = state.ordersBySymbol[symbol];
    return {
      symbol: bucket.symbol,
      orders: bucket.orderSequenceNumbers.map((orderSequenceNumber) =>
        cloneOrder(bucket.ordersBySequence[orderSequenceNumber])
      ),
    };
  });
  const splines = state.splineSymbols.flatMap((symbol) => {
    const bucket = state.splinesBySymbol[symbol];
    return bucket.splineKeys.map((splineKey) =>
      cloneSpline(bucket.splinesByKey[splineKey])
    );
  });
  const triggers = state.triggerSymbols.map((symbol) =>
    cloneTriggers(state.triggersBySymbol[symbol])
  );

  return {
    subaccountIndex: state.subaccountIndex,
    sequence: state.sequence,
    collateral: state.collateral,
    spotCollaterals: [...(state.spotCollaterals ?? [])],
    lockedDeposit: state.lockedDeposit,
    escrowRequests: [...state.escrowRequests],
    capabilities: state.capabilities,
    cooldownStatus: state.cooldownStatus,
    positions,
    orders,
    splines,
    triggers,
    tradeHistory: [...state.tradeHistory],
    orderHistory: [...state.orderHistory],
  };
};

const buildSubaccountStateFromSnapshot = (
  snapshot: TraderStateSubaccountSnapshotState,
  history: Pick<
    TraderStateSubaccountState,
    "tradeHistory" | "orderHistory"
  > = snapshot
): TraderStateSubaccountState => {
  const positionsBySymbol: Record<string, TraderStatePositionSnapshot> = {};
  for (const position of snapshot.positions) {
    positionsBySymbol[position.symbol] = clonePosition(position);
  }
  const positionSymbols = sortedSymbols(
    Object.values(positionsBySymbol).map((position) => position.symbol)
  );

  const ordersBySymbol: Record<string, TraderStateOrderBucket> = {};
  for (const orderEvent of snapshot.orders) {
    const symbol = orderEvent.symbol;
    ordersBySymbol[symbol] = buildOrderBucket(
      orderEvent.symbol,
      orderEvent.orders ?? []
    );
  }
  const orderSymbols = sortedSymbols(
    Object.values(ordersBySymbol).map((bucket) => bucket.symbol)
  );

  const splinesBySymbol: Record<string, TraderStateSplineBucket> = {};
  for (const spline of snapshot.splines) {
    const symbol = spline.symbol;
    const existing = splinesBySymbol[symbol];
    const nextSplines = existing
      ? existing.splineKeys.map((key) => existing.splinesByKey[key])
      : [];
    nextSplines.push(spline);
    splinesBySymbol[symbol] = buildSplineBucket(spline.symbol, nextSplines);
  }
  const splineSymbols = sortedSymbols(
    Object.values(splinesBySymbol).map((bucket) => bucket.symbol)
  );

  const triggersBySymbol: Record<string, TraderStateTriggerSnapshot> = {};
  for (const trigger of snapshot.triggers) {
    triggersBySymbol[trigger.symbol] = cloneTriggers(trigger);
  }
  const triggerSymbols = sortedSymbols(
    Object.values(triggersBySymbol).map((trigger) => trigger.symbol)
  );

  const nextSnapshot = {
    ...snapshot,
    positions: snapshot.positions.map(clonePosition),
    orders: snapshot.orders.map((event) => ({
      symbol: event.symbol,
      orders: (event.orders ?? []).map(cloneOrder),
    })),
    splines: snapshot.splines.map(cloneSpline),
    triggers: snapshot.triggers.map(cloneTriggers),
    tradeHistory: snapshot.tradeHistory,
    orderHistory: snapshot.orderHistory,
  };

  return {
    subaccountIndex: snapshot.subaccountIndex,
    sequence: snapshot.sequence,
    collateral: snapshot.collateral,
    spotCollaterals: snapshot.spotCollaterals ?? [],
    lockedDeposit: snapshot.lockedDeposit ?? undefined,
    escrowRequests: snapshot.escrowRequests ?? [],
    capabilities: snapshot.capabilities,
    cooldownStatus: snapshot.cooldownStatus,
    positionSymbols,
    positionsBySymbol,
    orderSymbols,
    ordersBySymbol,
    splineSymbols,
    splinesBySymbol,
    triggerSymbols,
    triggersBySymbol,
    tradeHistory: history.tradeHistory,
    orderHistory: history.orderHistory,
    snapshot: nextSnapshot,
    marginInputs: buildSubaccountMarginInputsFromSnapshot(nextSnapshot),
  };
};

const buildInitialSubaccountState = (
  subaccountIndex: number
): TraderStateSubaccountState =>
  buildSubaccountStateFromSnapshot({
    subaccountIndex,
    sequence: 0,
    collateral: "0",
    spotCollaterals: [],
    positions: [],
    orders: [],
    splines: [],
    triggers: [],
    tradeHistory: [],
    orderHistory: [],
  });

const buildTraderMarginInputs = (
  authority: string,
  traderPdaIndex: number,
  subaccountIndices: readonly number[],
  subaccountsByIndex: Readonly<Record<number, TraderStateSubaccountState>>
): TraderMarginInputs => ({
  authority,
  traderPdaIndex,
  subaccounts: subaccountIndices.map(
    (subaccountIndex) => subaccountsByIndex[subaccountIndex].marginInputs
  ),
});

const buildSnapshotMetadata = (
  snapshot: TraderStateSnapshotState
): TraderStateSnapshotMetadata => ({
  authority: snapshot.authority,
  traderPdaIndex: snapshot.traderPdaIndex,
  slot: snapshot.slot,
  version: snapshot.version,
  capabilities: snapshot.capabilities,
  makerFeeOverrideMultiplier: snapshot.makerFeeOverrideMultiplier,
  takerFeeOverrideMultiplier: snapshot.takerFeeOverrideMultiplier,
});

const toServerMessage = (
  response: TraderStateSnapshotResponse
): TraderStateServerMessage => ({
  channel: "traderState",
  authority: response.authority,
  traderPdaIndex: response.traderPdaIndex,
  slot: BigInt(response.slot),
  slotIndex: response.slotIndex,
  messageType: "snapshot",
  version: response.snapshot.version,
  capabilities: response.snapshot.capabilities,
  makerFeeOverrideMultiplier: response.snapshot.makerFeeOverrideMultiplier,
  takerFeeOverrideMultiplier: response.snapshot.takerFeeOverrideMultiplier,
  subaccounts: response.snapshot.subaccounts,
});

const applyPositionDeltas = (
  current: TraderStateSubaccountState,
  deltas: readonly TraderStatePositionDelta[]
): {
  positionsBySymbol: Readonly<Record<string, TraderStatePositionSnapshot>>;
  positionSymbols: readonly string[];
} => {
  const { bySymbol, symbols } = applySymbolCollectionDeltas({
    currentBySymbol: current.positionsBySymbol,
    currentSymbols: current.positionSymbols,
    deltas,
    getSymbol: (delta) => delta.symbol,
    applyDelta: (delta) => {
      if (delta.change === "closed") {
        return null;
      }
      if (!delta.position) {
        return SKIP_SYMBOL_DELTA;
      }
      return clonePosition({
        symbol: delta.symbol,
        ...delta.position,
      });
    },
  });

  return {
    positionsBySymbol: bySymbol,
    positionSymbols: reuseSortedStringKeys(
      current.positionSymbols,
      symbols.map((key) => bySymbol[key].symbol)
    ),
  };
};

const applyOrderDeltas = (
  current: TraderStateSubaccountState,
  deltas: readonly {
    symbol: string;
    orders: TraderStateMarketLimitOrderRow[];
  }[]
): {
  ordersBySymbol: Readonly<Record<string, TraderStateOrderBucket>>;
  orderSymbols: readonly string[];
} => {
  const { bySymbol, symbols } = applySymbolCollectionDeltas({
    currentBySymbol: current.ordersBySymbol,
    currentSymbols: current.orderSymbols,
    deltas,
    getSymbol: (delta) => delta.symbol,
    applyDelta: (event, currentBucket) => {
      const ordersBySequence = {
        ...(currentBucket?.ordersBySequence ?? {}),
      };

      for (const order of event.orders ?? []) {
        if (order.change === "closed") {
          delete ordersBySequence[order.orderSequenceNumber];
        } else {
          ordersBySequence[order.orderSequenceNumber] = cloneOrder(order);
        }
      }

      if (Object.keys(ordersBySequence).length === 0) {
        return null;
      }

      return {
        symbol: event.symbol,
        orderSequenceNumbers: reuseSortedStringKeys(
          currentBucket?.orderSequenceNumbers ?? [],
          Object.keys(ordersBySequence),
          sortedOrderSequenceNumbers
        ),
        ordersBySequence,
      };
    },
  });

  return {
    ordersBySymbol: bySymbol,
    orderSymbols: reuseSortedStringKeys(
      current.orderSymbols,
      symbols.map((key) => bySymbol[key].symbol)
    ),
  };
};

const applySplineDeltas = (
  current: TraderStateSubaccountState,
  deltas: readonly TraderStateSplineDelta[]
): {
  splinesBySymbol: Readonly<Record<string, TraderStateSplineBucket>>;
  splineSymbols: readonly string[];
} => {
  const { bySymbol, symbols } = applySymbolCollectionDeltas({
    currentBySymbol: current.splinesBySymbol,
    currentSymbols: current.splineSymbols,
    deltas,
    getSymbol: (delta) => delta.symbol,
    applyDelta: (delta, currentBucket) => {
      const splinesByKey = {
        ...(currentBucket?.splinesByKey ?? {}),
      };

      if (delta.change === "closed") {
        if (delta.spline?.midPriceTicks !== undefined) {
          delete splinesByKey[
            buildSplineKey(delta.symbol, delta.spline.midPriceTicks)
          ];
        } else {
          for (const key of Object.keys(splinesByKey)) {
            delete splinesByKey[key];
          }
        }
      } else if (delta.spline) {
        splinesByKey[buildSplineKey(delta.symbol, delta.spline.midPriceTicks)] =
          cloneSpline({
            symbol: delta.symbol,
            ...delta.spline,
          });
      } else {
        return SKIP_SYMBOL_DELTA;
      }

      if (Object.keys(splinesByKey).length === 0) {
        return null;
      }

      return {
        symbol: delta.symbol,
        splineKeys: reuseSortedStringKeys(
          currentBucket?.splineKeys ?? [],
          Object.keys(splinesByKey)
        ),
        splinesByKey,
      };
    },
  });

  return {
    splinesBySymbol: bySymbol,
    splineSymbols: reuseSortedStringKeys(
      current.splineSymbols,
      symbols.map((key) => bySymbol[key].symbol)
    ),
  };
};

const applyTriggerDeltas = (
  current: TraderStateSubaccountState,
  deltas: readonly TraderStateTriggerDelta[]
): {
  triggersBySymbol: Readonly<Record<string, TraderStateTriggerSnapshot>>;
  triggerSymbols: readonly string[];
} => {
  const { bySymbol, symbols } = applySymbolCollectionDeltas({
    currentBySymbol: current.triggersBySymbol,
    currentSymbols: current.triggerSymbols,
    deltas,
    getSymbol: (delta) => delta.symbol,
    applyDelta: (delta) => {
      if (delta.change === "closed") {
        return null;
      }
      if (!delta.triggers) {
        return SKIP_SYMBOL_DELTA;
      }
      return cloneTriggers({
        symbol: delta.symbol,
        ...delta.triggers,
      });
    },
  });

  return {
    triggersBySymbol: bySymbol,
    triggerSymbols: reuseSortedStringKeys(
      current.triggerSymbols,
      symbols.map((key) => bySymbol[key].symbol)
    ),
  };
};

const applyDeltaToSubaccount = (
  current: TraderStateSubaccountState,
  delta: TraderStateSubaccountDelta
): TraderStateSubaccountState => {
  const positions = applyPositionDeltas(current, delta.positions ?? []);
  const orders = applyOrderDeltas(current, delta.orders ?? []);
  const splines = applySplineDeltas(current, delta.splines ?? []);
  const triggers = applyTriggerDeltas(current, delta.triggers ?? []);
  const tradeHistory = mergeHistory(
    current.tradeHistory,
    delta.tradeHistory ?? [],
    makeTradeHistoryId
  );
  const orderHistory = mergeHistory(
    current.orderHistory,
    delta.orderHistory ?? [],
    makeOrderHistoryId
  );

  const nextBaseState = {
    subaccountIndex: delta.subaccountIndex,
    sequence: delta.sequence,
    collateral: delta.collateral,
    spotCollaterals: delta.spotCollaterals ?? current.spotCollaterals ?? [],
    lockedDeposit: delta.lockedDeposit ?? current.lockedDeposit,
    escrowRequests: delta.escrowRequests ?? current.escrowRequests,
    capabilities: delta.capabilities ?? current.capabilities,
    cooldownStatus: delta.cooldownStatus ?? current.cooldownStatus,
    positionSymbols: positions.positionSymbols,
    positionsBySymbol: positions.positionsBySymbol,
    orderSymbols: orders.orderSymbols,
    ordersBySymbol: orders.ordersBySymbol,
    splineSymbols: splines.splineSymbols,
    splinesBySymbol: splines.splinesBySymbol,
    triggerSymbols: triggers.triggerSymbols,
    triggersBySymbol: triggers.triggersBySymbol,
    tradeHistory,
    orderHistory,
  };

  const snapshot = buildSubaccountSnapshotFromState(nextBaseState);
  return {
    ...nextBaseState,
    snapshot,
    marginInputs: buildSubaccountMarginInputsFromSnapshot(snapshot),
  };
};

const buildStateFromSnapshotMessage = (
  key: string,
  message: TraderStateServerMessage,
  now: number,
  health: TraderStateHealth,
  previousState: PhoenixTraderStateStoreState,
  preserveSubaccount?: (
    subaccountIndex: number,
    incomingSequence: number
  ) => boolean
): PhoenixTraderStateStoreState => {
  const subaccountsByIndex: Record<number, TraderStateSubaccountState> = {};
  const computedSubaccountIndices = sortedSubaccountIndices(
    (message.subaccounts ?? []).map((subaccount) => subaccount.subaccountIndex)
  );
  const subaccountIndices = sameNumberArray(
    previousState.subaccountIndices,
    computedSubaccountIndices
  )
    ? previousState.subaccountIndices
    : computedSubaccountIndices;
  const sameTrader =
    previousState.authority === message.authority &&
    previousState.traderPdaIndex === message.traderPdaIndex;

  for (const subaccount of message.subaccounts ?? []) {
    const previousSubaccount = sameTrader
      ? previousState.subaccountsByIndex[subaccount.subaccountIndex]
      : undefined;
    if (
      previousSubaccount &&
      preserveSubaccount?.(subaccount.subaccountIndex, subaccount.sequence)
    ) {
      subaccountsByIndex[subaccount.subaccountIndex] = previousSubaccount;
      continue;
    }
    const snapshot: TraderStateSubaccountSnapshotState = {
      ...subaccount,
      positions: (subaccount.positions ?? []).map(clonePosition),
      orders: (subaccount.orders ?? []).map((event) => ({
        symbol: event.symbol,
        orders: (event.orders ?? []).map(cloneOrder),
      })),
      splines: (subaccount.splines ?? []).map(cloneSpline),
      triggers: (subaccount.triggers ?? []).map(cloneTriggers),
      tradeHistory: previousSubaccount?.snapshot.tradeHistory ?? [],
      orderHistory: previousSubaccount?.snapshot.orderHistory ?? [],
    };
    subaccountsByIndex[subaccount.subaccountIndex] =
      buildSubaccountStateFromSnapshot(snapshot, previousSubaccount);
  }

  const snapshot: TraderStateSnapshotState = {
    authority: message.authority,
    traderPdaIndex: message.traderPdaIndex,
    slot: message.slot,
    version: message.version,
    capabilities: message.capabilities,
    makerFeeOverrideMultiplier: message.makerFeeOverrideMultiplier,
    takerFeeOverrideMultiplier: message.takerFeeOverrideMultiplier,
    subaccounts: subaccountIndices.map(
      (subaccountIndex) => subaccountsByIndex[subaccountIndex].snapshot
    ),
  };

  const candidateStatus: TraderStateStatus = {
    health,
    isConnected: health === "live",
    isLoading: false,
    error: null,
  };
  const status = sameTraderStateStatus(previousState.status, candidateStatus)
    ? previousState.status
    : candidateStatus;

  const previousMessage = previousState.lastMessage;
  return {
    key,
    authority: message.authority,
    traderPdaIndex: message.traderPdaIndex,
    status,
    snapshot,
    snapshotMeta: buildSnapshotMetadata(snapshot),
    subaccountIndices,
    subaccountsByIndex,
    lastMessage: message,
    messageMeta: {
      lastMessageAtMs: now,
      lastMessageSlot: message.slot,
      lastMessageType: "snapshot",
      lastSnapshotSlot: message.slot,
      lastSnapshotAtMs: now,
      slotDelta:
        previousMessage && previousMessage.slot !== message.slot
          ? message.slot - previousMessage.slot
          : null,
      messageDeltaMs:
        previousState.messageMeta.lastMessageAtMs !== null
          ? now - previousState.messageMeta.lastMessageAtMs
          : null,
    },
    marginInputs: buildTraderMarginInputs(
      message.authority,
      message.traderPdaIndex,
      subaccountIndices,
      subaccountsByIndex
    ),
  };
};

/**
 * One subaccount delta to apply. `historyOnly` merges the delta's trade and
 * order history without touching replaceable account state, for deltas whose
 * state is already covered by a newer baseline or is not yet in sequence.
 */
type SubaccountDeltaApplication = {
  delta: TraderStateSubaccountDelta;
  historyOnly: boolean;
  slot: bigint;
};

const maxAppliedStateSlot = (
  applications: readonly SubaccountDeltaApplication[]
): bigint | null => {
  let maxSlot: bigint | null = null;
  for (const { historyOnly, slot } of applications) {
    if (historyOnly) continue;
    if (maxSlot === null || slot > maxSlot) {
      maxSlot = slot;
    }
  }
  return maxSlot;
};

const mergeSubaccountHistory = (
  current: TraderStateSubaccountState,
  delta: TraderStateSubaccountDelta
): TraderStateSubaccountState => {
  const tradeHistory = mergeHistory(
    current.tradeHistory,
    delta.tradeHistory ?? [],
    makeTradeHistoryId
  );
  const orderHistory = mergeHistory(
    current.orderHistory,
    delta.orderHistory ?? [],
    makeOrderHistoryId
  );
  if (
    tradeHistory === current.tradeHistory &&
    orderHistory === current.orderHistory
  ) {
    return current;
  }
  return {
    ...current,
    tradeHistory,
    orderHistory,
    snapshot: {
      ...current.snapshot,
      tradeHistory: [...tradeHistory],
      orderHistory: [...orderHistory],
    },
  };
};

const applySubaccountDeltas = (
  current: PhoenixTraderStateStoreState,
  applications: readonly SubaccountDeltaApplication[]
): PhoenixTraderStateStoreState => {
  if (!current.snapshot || applications.length === 0) {
    return current;
  }

  let subaccountsByIndex: Record<number, TraderStateSubaccountState> =
    current.subaccountsByIndex as Record<number, TraderStateSubaccountState>;
  let subaccountIndices = current.subaccountIndices;
  let changed = false;

  for (const { delta, historyOnly } of applications) {
    const existing = subaccountsByIndex[delta.subaccountIndex];
    let nextSubaccount: TraderStateSubaccountState;
    if (historyOnly) {
      if (!existing) continue;
      nextSubaccount = mergeSubaccountHistory(existing, delta);
      if (nextSubaccount === existing) continue;
    } else {
      nextSubaccount = applyDeltaToSubaccount(
        existing ?? buildInitialSubaccountState(delta.subaccountIndex),
        delta
      );
    }

    if (subaccountsByIndex === current.subaccountsByIndex) {
      subaccountsByIndex = { ...current.subaccountsByIndex };
    }
    subaccountsByIndex[delta.subaccountIndex] = nextSubaccount;
    changed = true;

    if (!existing) {
      const nextIndices = sortedSubaccountIndices([
        ...subaccountIndices,
        delta.subaccountIndex,
      ]);
      subaccountIndices = sameNumberArray(subaccountIndices, nextIndices)
        ? subaccountIndices
        : nextIndices;
    }
  }

  if (!changed) {
    return current;
  }

  const snapshot: TraderStateSnapshotState = {
    ...current.snapshot,
    subaccounts: subaccountIndices.map(
      (subaccountIndex) => subaccountsByIndex[subaccountIndex].snapshot
    ),
  };
  return {
    ...current,
    snapshot,
    subaccountIndices,
    subaccountsByIndex,
    marginInputs: buildTraderMarginInputs(
      snapshot.authority,
      snapshot.traderPdaIndex,
      subaccountIndices,
      subaccountsByIndex
    ),
  };
};

const applyDeltaMessage = (
  current: PhoenixTraderStateStoreState,
  message: TraderStateServerMessage,
  applications: readonly SubaccountDeltaApplication[],
  messageIsStale: boolean,
  now: number,
  health: TraderStateHealth
): PhoenixTraderStateStoreState => {
  if (!current.snapshot) {
    return current;
  }

  const applied = applySubaccountDeltas(current, applications);
  const appliedSnapshot = applied.snapshot ?? current.snapshot;
  const appliedStateSlot =
    maxAppliedStateSlot(applications) ??
    ((message.deltas ?? []).length === 0 && !messageIsStale
      ? message.slot
      : null);
  const snapshot: TraderStateSnapshotState =
    appliedStateSlot === null
      ? appliedSnapshot
      : {
          ...appliedSnapshot,
          slot:
            appliedStateSlot > appliedSnapshot.slot
              ? appliedStateSlot
              : appliedSnapshot.slot,
          version: message.version ?? appliedSnapshot.version,
          capabilities: message.capabilities ?? appliedSnapshot.capabilities,
          makerFeeOverrideMultiplier:
            message.makerFeeOverrideMultiplier ??
            appliedSnapshot.makerFeeOverrideMultiplier,
          takerFeeOverrideMultiplier:
            message.takerFeeOverrideMultiplier ??
            appliedSnapshot.takerFeeOverrideMultiplier,
        };

  const candidateStatus: TraderStateStatus = {
    health,
    isConnected: true,
    isLoading: false,
    error: null,
  };
  const status = sameTraderStateStatus(current.status, candidateStatus)
    ? current.status
    : candidateStatus;

  return {
    ...applied,
    status,
    snapshot,
    snapshotMeta:
      snapshot === current.snapshot
        ? current.snapshotMeta
        : buildSnapshotMetadata(snapshot),
    lastMessage: message,
    messageMeta: {
      lastMessageAtMs: now,
      lastMessageSlot: message.slot,
      lastMessageType: "delta",
      lastSnapshotSlot: current.messageMeta.lastSnapshotSlot,
      lastSnapshotAtMs: current.messageMeta.lastSnapshotAtMs,
      slotDelta:
        current.lastMessage && current.lastMessage.slot !== message.slot
          ? message.slot - current.lastMessage.slot
          : null,
      messageDeltaMs:
        current.messageMeta.lastMessageAtMs !== null
          ? now - current.messageMeta.lastMessageAtMs
          : null,
    },
    marginInputs:
      applied.marginInputs ??
      buildTraderMarginInputs(
        snapshot.authority,
        snapshot.traderPdaIndex,
        applied.subaccountIndices,
        applied.subaccountsByIndex
      ),
  };
};

const createInitialStoreState = (
  key: string,
  authority: string,
  traderPdaIndex: number
): PhoenixTraderStateStoreState => ({
  key,
  authority,
  traderPdaIndex,
  status: EMPTY_STATUS,
  snapshot: null,
  snapshotMeta: null,
  subaccountIndices: EMPTY_SUBACCOUNT_INDICES,
  subaccountsByIndex: EMPTY_SUBACCOUNTS_BY_INDEX,
  lastMessage: null,
  messageMeta: EMPTY_MESSAGE_META,
  marginInputs: EMPTY_MARGIN_INPUTS,
});

class PhoenixTraderStateResourceImpl implements PhoenixTraderStateResource {
  readonly key: string;
  readonly authority: string;
  readonly traderPdaIndex: number;
  readonly store;

  private bootstrapPromise: Promise<TraderStateSnapshotState | null> | null =
    null;
  private streamPromise: Promise<void> | null = null;
  private streamAbort: AbortController | null = null;
  private streamEpoch = 0;
  /** Iterable the current stream epoch reads from. */
  private streamSource: object | null = null;
  /** Connection that delivered the last live message. */
  private liveConnection: string | null = null;
  /** Transport connection of the last live message in this epoch. */
  private liveTransportConnection: number | undefined;
  /** True until the current connection's first snapshot is applied. */
  private awaitingLiveBaseline = true;
  /**
   * Lowest transport connection in this epoch opened after the last socket
   * drop. Frames tagged with an earlier connection were queued by a dropped
   * socket, including one that dropped before any of its frames were read.
   */
  private freshConnection = 0;
  /**
   * True from a dropped socket until the reconnected stream's snapshot
   * applies. Deltas meanwhile may come from the dropped socket's queue, so
   * they contribute history only and cannot restore live health.
   */
  private awaitingReconnectSnapshot = false;
  /**
   * Slot of the HTTP snapshot the current state came from. Live deltas below
   * it only contribute history; cleared once a live snapshot is applied.
   */
  private fetchFloorSlot: bigint | null = null;
  /** Last delta sequence reflected in state, per subaccount, on this connection. */
  private readonly appliedSequenceBySubaccount = new Map<number, number>();
  private readonly pendingDeltasBySubaccount = new Map<
    number,
    Map<number, { delta: TraderStateSubaccountDelta; slot: bigint }>
  >();
  private readonly lifecycle = createLifecycle({
    onDemandStart: () => {
      this.bootstrapInBackground(false);
      this.ensureStreamLoop();
    },
    onDemandStop: () => {
      this.stopStream();
      this.updateStatus((status) => ({
        ...status,
        health: this.snapshot() ? "bootstrapped" : status.health,
        isConnected: false,
      }));
    },
  });

  constructor(
    params: Required<PhoenixTraderStateResourceParams>,
    private readonly config: PhoenixTraderStateManagerConfig,
    private readonly disposeFromManager: () => void
  ) {
    this.authority = params.authority;
    this.traderPdaIndex = params.traderPdaIndex;
    this.key = getTraderStateStoreKey(params.authority, params.traderPdaIndex);
    this.store = createStore<PhoenixTraderStateStoreState>(() =>
      createInitialStoreState(this.key, this.authority, this.traderPdaIndex)
    );
  }

  retain(): () => void {
    if (this.lifecycle.isClosed()) {
      throw new Error(`Trader state resource ${this.key} is closed`);
    }

    const release = this.lifecycle.retain();
    if (this.lifecycle.isActive()) {
      this.bootstrapInBackground(false);
    }
    this.ensureStreamLoop();
    return release;
  }

  async ready(): Promise<TraderStateSnapshotState | null> {
    return this.ensureBootstrapped(false);
  }

  status(): TraderStateStatus {
    return this.store.getState().status;
  }

  snapshot(): TraderStateSnapshotState | null {
    return this.store.getState().snapshot;
  }

  snapshotMeta(): TraderStateSnapshotMetadata | null {
    return this.store.getState().snapshotMeta;
  }

  subaccountIndices(): readonly number[] {
    return this.store.getState().subaccountIndices;
  }

  subaccount(subaccountIndex: number): TraderStateSubaccountState | null {
    return this.store.getState().subaccountsByIndex[subaccountIndex] ?? null;
  }

  position(
    subaccountIndex: number,
    symbol: string
  ): TraderStatePositionSnapshot | null {
    const subaccount = this.subaccount(subaccountIndex);
    if (!subaccount) return null;
    const key = findSymbolKey(subaccount.positionsBySymbol, symbol);
    return key ? subaccount.positionsBySymbol[key] : null;
  }

  orders(
    subaccountIndex: number,
    symbol: string
  ): readonly TraderStateMarketLimitOrderRow[] {
    const subaccount = this.subaccount(subaccountIndex);
    if (!subaccount) return EMPTY_ORDERS;
    const key = findSymbolKey(subaccount.ordersBySymbol, symbol);
    const bucket = key ? subaccount.ordersBySymbol[key] : undefined;
    if (!bucket) return EMPTY_ORDERS;
    const cached = orderBucketOrdersCache.get(bucket);
    if (cached) {
      return cached;
    }
    const list = bucket.orderSequenceNumbers.map(
      (orderSequenceNumber) => bucket.ordersBySequence[orderSequenceNumber]
    );
    orderBucketOrdersCache.set(bucket, list);
    return list;
  }

  order(
    subaccountIndex: number,
    symbol: string,
    orderSequenceNumber: string
  ): TraderStateMarketLimitOrderRow | null {
    const subaccount = this.subaccount(subaccountIndex);
    if (!subaccount) return null;
    const key = findSymbolKey(subaccount.ordersBySymbol, symbol);
    return key
      ? (subaccount.ordersBySymbol[key].ordersBySequence[orderSequenceNumber] ??
          null)
      : null;
  }

  triggers(
    subaccountIndex: number,
    symbol: string
  ): TraderStateTriggerSnapshot | null {
    const subaccount = this.subaccount(subaccountIndex);
    if (!subaccount) return null;
    const key = findSymbolKey(subaccount.triggersBySymbol, symbol);
    return key ? subaccount.triggersBySymbol[key] : null;
  }

  lastMessage(): TraderStateServerMessage | null {
    return this.store.getState().lastMessage;
  }

  messageMeta(): TraderStateMessageMeta {
    return this.store.getState().messageMeta;
  }

  marginInputs(): TraderMarginInputs | null {
    return this.store.getState().marginInputs;
  }

  async refresh(): Promise<TraderStateSnapshotState | null> {
    return this.ensureBootstrapped(true);
  }

  reconnect(): void {
    if (this.lifecycle.isClosed() || !this.lifecycle.isActive()) return;
    this.stopStream();
    this.updateStatus((status) => ({
      ...status,
      health: this.snapshot() ? "recovering" : "cold",
      isConnected: false,
      isLoading: this.snapshot() === null,
      error: null,
    }));
    void this.ensureBootstrapped(true)
      .catch((error: unknown) => {
        this.config.onBackgroundError?.(error);
      })
      .finally(() => {
        this.ensureStreamLoop();
      });
  }

  setActive(active: boolean): void {
    this.lifecycle.setActive(active);
  }

  subscribe(
    listener: (
      state: PhoenixTraderStateStoreState,
      previousState: PhoenixTraderStateStoreState
    ) => void
  ): () => void {
    return this.store.subscribe(listener);
  }

  close(): void {
    if (!this.lifecycle.close()) return;
    this.stopStream();
    this.store.setState(
      {
        ...this.store.getState(),
        status: {
          ...this.store.getState().status,
          health: "closed",
          isConnected: false,
          isLoading: false,
        },
      },
      true
    );
    this.disposeFromManager();
  }

  private updateStatus(
    updater: (status: TraderStateStatus) => TraderStateStatus
  ): void {
    const current = this.store.getState();
    const nextStatus = updater(current.status);
    if (sameTraderStateStatus(current.status, nextStatus)) {
      return;
    }
    this.store.setState(
      {
        ...current,
        status: nextStatus,
      },
      true
    );
  }

  private stopStream(): void {
    this.streamAbort?.abort();
    this.streamAbort = null;
    this.liveConnection = null;
    this.resetConnectionOrdering();
  }

  private resetConnectionOrdering(): void {
    this.awaitingLiveBaseline = true;
    this.appliedSequenceBySubaccount.clear();
    this.pendingDeltasBySubaccount.clear();
  }

  private bootstrapInBackground(force: boolean): void {
    void this.ensureBootstrapped(force).catch((error: unknown) => {
      this.config.onBackgroundError?.(error);
    });
  }

  private ensureStreamLoop(): void {
    if (
      this.lifecycle.isClosed() ||
      !this.config.traderState ||
      !this.lifecycle.hasDemand() ||
      this.streamPromise
    ) {
      return;
    }

    this.streamPromise = this.runStreamLoop().finally(() => {
      this.streamPromise = null;
      this.ensureStreamLoop();
    });
  }

  private async runStreamLoop(): Promise<void> {
    await runRetryLoop({
      shouldContinue: () =>
        !this.lifecycle.isClosed() &&
        this.lifecycle.hasDemand() &&
        this.config.traderState !== undefined,
      backoffMs: this.config.resyncBackoffMs ?? DEFAULT_RESYNC_BACKOFF_MS,
      onController: (controller) => {
        this.streamAbort = controller;
      },
      stream: (signal) => {
        this.streamEpoch += 1;
        this.freshConnection = 0;
        this.liveTransportConnection = undefined;
        const source = this.config.traderState!(
          this.authority,
          this.traderPdaIndex,
          signal
        );
        this.streamSource = source;
        return source;
      },
      onMessage: (update) => {
        const message: TraderStateServerMessage = {
          channel: "traderState",
          authority: update.authority,
          traderPdaIndex: update.traderPdaIndex,
          slot: update.slot,
          slotIndex: update.slotIndex,
          messageType: update.messageType,
          version: update.version,
          capabilities: update.capabilities,
          makerFeeOverrideMultiplier: update.makerFeeOverrideMultiplier,
          takerFeeOverrideMultiplier: update.takerFeeOverrideMultiplier,
          subaccounts: update.subaccounts ?? [],
          deltas: update.deltas ?? [],
        };
        const transportConnection = streamConnectionOf(update);
        if (
          transportConnection !== undefined &&
          transportConnection < this.freshConnection
        ) {
          // Queued by a dropped socket.
          if (message.messageType === "delta") {
            this.applyHistoryOnlyDelta(message);
          }
          return;
        }
        const connection = streamConnectionKey(this.streamEpoch, update);
        if (connection !== this.liveConnection) {
          this.liveConnection = connection;
          this.liveTransportConnection = transportConnection;
          this.resetConnectionOrdering();
        }
        this.applyLiveMessage(message);
      },
      onDisconnect: () => {
        this.updateStatus((status) => ({
          ...status,
          health: this.snapshot() ? "recovering" : "cold",
          isConnected: false,
        }));
      },
      onTransportDisconnect: () => {
        // The transport may already be on a socket whose frames are still
        // queued; prefer its count over the last connection read.
        const dropped =
          liveStreamConnectionOf(this.streamSource) ??
          this.liveTransportConnection;
        if (dropped !== undefined) {
          this.freshConnection = Math.max(this.freshConnection, dropped + 1);
        }
        this.awaitingReconnectSnapshot = true;
        const current = this.store.getState().status;
        if (!current.isConnected && current.health !== "bootstrapped") return;
        this.updateStatus((status) => ({
          ...status,
          health: this.snapshot() ? "recovering" : "cold",
          isConnected: false,
        }));
      },
      onError: (error) => {
        const normalizedError = normalizeBackgroundError(
          error,
          "Trader state websocket stream failed"
        );
        this.config.onBackgroundError?.(normalizedError);
        this.updateStatus((status) => ({
          ...status,
          health: this.snapshot() ? "recovering" : "cold",
          isConnected: false,
          error: normalizedError,
        }));
      },
      afterBackoff: async () => {
        try {
          await this.ensureBootstrapped(true);
        } catch (error) {
          this.config.onBackgroundError?.(error);
        }
      },
    });
  }

  private applyFetchedSnapshot(message: TraderStateServerMessage): void {
    const current = this.store.getState();
    if (current.snapshot !== null) {
      if (message.slot < current.snapshot.slot) {
        return;
      }
      if (message.slot === current.snapshot.slot && current.source === "live") {
        return;
      }
    }
    this.fetchFloorSlot = message.slot;
    const next = buildStateFromSnapshotMessage(
      this.key,
      message,
      Date.now(),
      "bootstrapped",
      current
    );
    this.store.setState({ ...next, source: "fetch" }, true);
  }

  private applyLiveMessage(message: TraderStateServerMessage): void {
    if (message.messageType === "snapshot") {
      this.applyLiveSnapshot(message);
    } else {
      this.applyLiveDelta(message);
    }
  }

  private applyLiveSnapshot(message: TraderStateServerMessage): void {
    const current = this.store.getState();
    const isBaseline = this.awaitingLiveBaseline;
    const acceptState =
      isBaseline ||
      current.snapshot === null ||
      message.slot >= current.snapshot.slot;

    if (!acceptState) {
      const status: TraderStateStatus = {
        health: "live",
        isConnected: true,
        isLoading: false,
        error: null,
      };
      if (!sameTraderStateStatus(current.status, status)) {
        this.store.setState({ ...current, status }, true);
      }
      return;
    }

    this.awaitingLiveBaseline = false;
    this.awaitingReconnectSnapshot = false;
    this.fetchFloorSlot = null;
    let next: PhoenixTraderStateStoreState = {
      ...buildStateFromSnapshotMessage(
        this.key,
        message,
        Date.now(),
        "live",
        current,
        (subaccountIndex, incomingSequence) => {
          if (isBaseline) return false;
          const applied = this.appliedSequenceBySubaccount.get(subaccountIndex);
          return applied !== undefined && incomingSequence < applied;
        }
      ),
      source: "live",
    };

    // Advance sequence watermarks only for subaccounts whose snapshot state was accepted.
    for (const subaccount of message.subaccounts ?? []) {
      const applied = this.appliedSequenceBySubaccount.get(
        subaccount.subaccountIndex
      );
      if (
        isBaseline ||
        applied === undefined ||
        subaccount.sequence >= applied
      ) {
        this.appliedSequenceBySubaccount.set(
          subaccount.subaccountIndex,
          subaccount.sequence
        );
      }
    }

    const drained: SubaccountDeltaApplication[] = [];
    for (const subaccountIndex of Array.from(
      this.pendingDeltasBySubaccount.keys()
    )) {
      drained.push(...this.drainPendingDeltas(subaccountIndex));
    }
    next = applySubaccountDeltas(next, drained);
    const drainedSlot = maxAppliedStateSlot(drained);
    if (
      drainedSlot !== null &&
      next.snapshot !== null &&
      drainedSlot > next.snapshot.slot
    ) {
      const snapshot: TraderStateSnapshotState = {
        ...next.snapshot,
        slot: drainedSlot,
      };
      next = {
        ...next,
        snapshot,
        snapshotMeta: buildSnapshotMetadata(snapshot),
      };
    }
    if (next !== current) {
      this.store.setState(next, true);
    }
  }

  /**
   * Records a delta's history without changing state, sequence watermarks,
   * or status.
   */
  private applyHistoryOnlyDelta(message: TraderStateServerMessage): void {
    const current = this.store.getState();
    if (current.snapshot === null) {
      return;
    }
    const next = applyDeltaMessage(
      current,
      message,
      (message.deltas ?? []).map((delta) => ({
        delta,
        historyOnly: true,
        slot: message.slot,
      })),
      true,
      Date.now(),
      current.status.health
    );
    this.store.setState({ ...next, status: current.status }, true);
  }

  private applyLiveDelta(message: TraderStateServerMessage): void {
    if (this.store.getState().snapshot === null) {
      return;
    }
    if (this.awaitingReconnectSnapshot) {
      this.applyHistoryOnlyDelta(message);
      return;
    }
    const applications: SubaccountDeltaApplication[] = [];
    let overflowed = false;

    for (const delta of message.deltas ?? []) {
      const { subaccountIndex, sequence } = delta;
      const applied = this.appliedSequenceBySubaccount.get(subaccountIndex);
      if (applied !== undefined && sequence <= applied) {
        applications.push({ delta, historyOnly: true, slot: message.slot });
        continue;
      }
      if (applied !== undefined && sequence > applied + 1) {
        let pending = this.pendingDeltasBySubaccount.get(subaccountIndex);
        if (!pending) {
          pending = new Map();
          this.pendingDeltasBySubaccount.set(subaccountIndex, pending);
        }
        pending.set(sequence, { delta, slot: message.slot });
        overflowed ||= pending.size > MAX_PENDING_DELTAS_PER_SUBACCOUNT;
        // State waits for the missing sequence; history events are final.
        applications.push({ delta, historyOnly: true, slot: message.slot });
        continue;
      }
      this.appliedSequenceBySubaccount.set(subaccountIndex, sequence);
      applications.push({
        delta,
        historyOnly: this.isBelowFetchFloor(message.slot),
        slot: message.slot,
      });
      applications.push(...this.drainPendingDeltas(subaccountIndex));
    }

    const messageIsStale = this.isBelowFetchFloor(message.slot);
    const next = applyDeltaMessage(
      this.store.getState(),
      message,
      applications,
      messageIsStale,
      Date.now(),
      "live"
    );
    this.store.setState(
      messageIsStale ? next : { ...next, source: "live" },
      true
    );

    if (overflowed) {
      this.resubscribeForBaseline();
    }
  }

  /**
   * Returns pending deltas that now follow the applied sequence, in order,
   * and discards pending deltas the applied sequence already covers.
   */
  private drainPendingDeltas(
    subaccountIndex: number
  ): SubaccountDeltaApplication[] {
    const pending = this.pendingDeltasBySubaccount.get(subaccountIndex);
    const applied = this.appliedSequenceBySubaccount.get(subaccountIndex);
    if (!pending || applied === undefined) {
      return [];
    }

    for (const sequence of Array.from(pending.keys())) {
      if (sequence <= applied) {
        pending.delete(sequence);
      }
    }

    const drained: SubaccountDeltaApplication[] = [];
    let next = applied + 1;
    for (let entry = pending.get(next); entry; entry = pending.get(next)) {
      pending.delete(next);
      drained.push({
        delta: entry.delta,
        historyOnly: this.isBelowFetchFloor(entry.slot),
        slot: entry.slot,
      });
      this.appliedSequenceBySubaccount.set(subaccountIndex, next);
      next += 1;
    }

    if (pending.size === 0) {
      this.pendingDeltasBySubaccount.delete(subaccountIndex);
    }
    return drained;
  }

  private isBelowFetchFloor(slot: bigint): boolean {
    return this.fetchFloorSlot !== null && slot < this.fetchFloorSlot;
  }

  /**
   * Restarts the subscription when a sequence gap does not close. The new
   * subscription starts with a snapshot; merged history is kept.
   */
  private resubscribeForBaseline(): void {
    this.stopStream();
    this.updateStatus((status) => ({
      ...status,
      health: this.snapshot() ? "recovering" : "cold",
      isConnected: false,
    }));
  }

  private async ensureBootstrapped(
    force: boolean
  ): Promise<TraderStateSnapshotState | null> {
    if (this.lifecycle.isClosed()) {
      return this.snapshot();
    }
    if (this.bootstrapPromise) {
      return this.bootstrapPromise;
    }
    if (!force && this.snapshot()) {
      return this.snapshot();
    }

    const current = this.store.getState();
    this.store.setState(
      {
        ...current,
        status: {
          ...current.status,
          isLoading: current.snapshot === null,
          error: null,
          health:
            current.snapshot === null
              ? "cold"
              : current.status.health === "live"
                ? "live"
                : "bootstrapped",
        },
      },
      true
    );

    this.bootstrapPromise = this.config.api
      .getTraderStateSnapshot(this.authority, {
        traderPdaIndex: this.traderPdaIndex,
      })
      .then((response) => {
        this.applyFetchedSnapshot(toServerMessage(response));
        this.ensureStreamLoop();
        return this.snapshot();
      })
      .catch((error) => {
        const normalizedError =
          error instanceof Error
            ? error
            : new Error("Failed to bootstrap trader state");
        // The websocket stream reports its own connection state; an HTTP
        // failure does not disconnect a stream that is still delivering.
        const current = this.store.getState();
        const streamConnected = current.status.isConnected;
        this.store.setState(
          {
            ...current,
            status: {
              ...current.status,
              isLoading: false,
              isConnected: streamConnected,
              error: normalizedError,
              health: streamConnected
                ? "live"
                : this.snapshot()
                  ? "recovering"
                  : "cold",
            },
          },
          true
        );
        throw normalizedError;
      })
      .finally(() => {
        this.bootstrapPromise = null;
      });

    return this.bootstrapPromise;
  }
}

class PhoenixTraderStateManagerImpl implements PhoenixTraderStateManager {
  private readonly resources =
    createResourceRegistry<PhoenixTraderStateResourceImpl>();
  private active = true;

  constructor(private readonly config: PhoenixTraderStateManagerConfig) {}

  resource(
    params: PhoenixTraderStateResourceParams
  ): PhoenixTraderStateResource {
    const normalizedParams = {
      authority: params.authority.trim(),
      traderPdaIndex: normalizeTraderPdaIndex(params.traderPdaIndex),
    };
    const key = getTraderStateStoreKey(
      normalizedParams.authority,
      normalizedParams.traderPdaIndex
    );
    return this.resources.getOrCreate(key, () => {
      const resource = new PhoenixTraderStateResourceImpl(
        normalizedParams,
        this.config,
        () => {
          this.resources.delete(key);
        }
      );
      if (!this.active) {
        resource.setActive(false);
      }
      return resource;
    });
  }

  setActive(active: boolean): void {
    this.active = active;
    for (const resource of this.resources.values()) {
      resource.setActive(active);
    }
  }

  async prefetch(
    params: PhoenixTraderStateResourceParams
  ): Promise<PhoenixTraderStateResource> {
    const resource = this.resource(params);
    await resource.ready();
    return resource;
  }

  peek(
    params: PhoenixTraderStateResourceParams
  ): PhoenixTraderStateResource | undefined {
    return this.resources.peek(
      getTraderStateStoreKey(params.authority, params.traderPdaIndex)
    );
  }

  clear(params: PhoenixTraderStateResourceParams): void {
    const key = getTraderStateStoreKey(params.authority, params.traderPdaIndex);
    const resource = this.resources.peek(key);
    if (!resource) {
      return;
    }
    resource.close();
  }

  close(): void {
    for (const resource of Array.from(this.resources.values())) {
      resource.close();
    }
    this.resources.clear();
  }
}

export const createPhoenixTraderStateManager = (
  config: PhoenixTraderStateManagerConfig
): PhoenixTraderStateManager => new PhoenixTraderStateManagerImpl(config);
