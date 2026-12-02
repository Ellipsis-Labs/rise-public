import { createStore } from "zustand/vanilla";
import { createResourceRegistry } from "@/internal/_keyedResourceManager";
import {
  createLifecycle,
  normalizeBackgroundError,
  runRetryLoop,
} from "@/internal/_resourceRuntime";
import { streamConnectionKey } from "@/internal/_streamConnection";
import type { L2BookUpdate } from "@/ws/adapters/l2-book/wire";
import type {
  PhoenixOrderbookBootstrapSnapshot,
  PhoenixOrderbookHealth,
  PhoenixOrderbookLevel,
  PhoenixOrderbookManager,
  PhoenixOrderbookManagerConfig,
  PhoenixOrderbookRequest,
  PhoenixOrderbookRequestOptions,
  PhoenixOrderbookResource,
  PhoenixOrderbookResourceInput,
  PhoenixOrderbookSnapshot,
  PhoenixOrderbookStatus,
  PhoenixOrderbookStoreState,
} from "./types";

const DEFAULT_RESYNC_BACKOFF_MS = 1_000;

const EMPTY_LEVELS: readonly PhoenixOrderbookLevel[] = [];
const EMPTY_STATUS: PhoenixOrderbookStatus = {
  health: "cold",
  isConnected: false,
  isLoading: false,
  error: null,
};

const sameOrderbookStatus = (
  left: PhoenixOrderbookStatus,
  right: PhoenixOrderbookStatus
): boolean =>
  left.health === right.health &&
  left.isConnected === right.isConnected &&
  left.isLoading === right.isLoading &&
  left.error === right.error;

const normalizeSymbol = (symbol: string) => symbol.trim().toLowerCase();

type NormalizedOrderbookRequest = {
  symbol: string;
  wireSymbol: string;
  bypassExecutionBand: boolean;
  requestOptions?: PhoenixOrderbookRequestOptions;
};

const toRequestOptions = (
  bypassExecutionBand: boolean | undefined
): PhoenixOrderbookRequestOptions | undefined =>
  bypassExecutionBand === undefined ? undefined : { bypassExecutionBand };

const normalizeOrderbookRequest = (
  input: PhoenixOrderbookResourceInput,
  options?: PhoenixOrderbookRequestOptions
): NormalizedOrderbookRequest => {
  const request =
    typeof input === "string"
      ? { symbol: input, ...options }
      : ({ ...input, ...options } satisfies PhoenixOrderbookRequest);
  const symbol = normalizeSymbol(request.symbol);
  return {
    symbol,
    wireSymbol: request.symbol.trim(),
    bypassExecutionBand: request.bypassExecutionBand === true,
    requestOptions: toRequestOptions(request.bypassExecutionBand),
  };
};

const getOrderbookStoreKey = (request: {
  symbol: string;
  bypassExecutionBand: boolean;
}) =>
  request.bypassExecutionBand
    ? `orderbook:${request.symbol}:bypassExecutionBand`
    : `orderbook:${request.symbol}`;

const toTimestampMs = (value: number | bigint | null | undefined): number =>
  value === null || value === undefined
    ? Date.now()
    : Number(value) > 10_000_000_000
      ? Math.floor(Number(value))
      : Math.floor(Number(value) * 1000);

const sortLevels = (
  levels: readonly PhoenixOrderbookLevel[],
  side: "bids" | "asks"
): readonly PhoenixOrderbookLevel[] =>
  [...levels].sort((left, right) =>
    side === "bids" ? right.price - left.price : left.price - right.price
  );

const toLevels = (
  levels: PhoenixOrderbookBootstrapSnapshot["bids"],
  side: "bids" | "asks"
): readonly PhoenixOrderbookLevel[] =>
  sortLevels(
    levels.map((level) => ({
      price: Number(level[0] ?? 0),
      size: Number(level[1] ?? 0),
    })),
    side
  );

const toLevelsFromUpdate = (
  levels: L2BookUpdate["bids"],
  side: "bids" | "asks"
): readonly PhoenixOrderbookLevel[] =>
  sortLevels(
    levels.map(([price, size]) => ({
      price,
      size,
    })),
    side
  );

const levelsEqual = (
  left: readonly PhoenixOrderbookLevel[],
  right: readonly PhoenixOrderbookLevel[]
): boolean =>
  left.length === right.length &&
  left.every(
    (level, index) =>
      level.price === right[index]?.price && level.size === right[index]?.size
  );

const buildBook = (params: {
  symbol: string;
  bypassExecutionBand: boolean;
  slot: bigint | null;
  timestampMs: number;
  bids: readonly PhoenixOrderbookLevel[];
  asks: readonly PhoenixOrderbookLevel[];
  mid?: number | null;
}): PhoenixOrderbookSnapshot => {
  const bestBid = params.bids[0] ?? null;
  const bestAsk = params.asks[0] ?? null;
  const derivedMid =
    bestBid && bestAsk ? (bestBid.price + bestAsk.price) / 2 : 0;
  const mid = params.mid ?? derivedMid;
  const spread =
    bestBid && bestAsk ? Math.max(0, bestAsk.price - bestBid.price) : 0;

  return {
    symbol: params.symbol,
    bypassExecutionBand: params.bypassExecutionBand,
    timestamp: Math.floor(params.timestampMs / 1000),
    timestampMs: params.timestampMs,
    slot: params.slot,
    bids: params.bids,
    asks: params.asks,
    bestBid,
    bestAsk,
    mid,
    spread,
  };
};

type BookPosition = {
  slot: bigint | null;
  slotIndex: number | null;
};

/**
 * Orders two books by `(slot, slotIndex)`. Returns null when either book has
 * no slot. A missing slot index compares equal within the same slot.
 */
const compareBookPosition = (
  next: BookPosition,
  current: BookPosition
): number | null => {
  if (next.slot === null || current.slot === null) {
    return null;
  }
  if (next.slot !== current.slot) {
    return next.slot > current.slot ? 1 : -1;
  }
  if (next.slotIndex === null || current.slotIndex === null) {
    return 0;
  }
  return Math.sign(next.slotIndex - current.slotIndex);
};

const preserveBookReference = (
  previous: PhoenixOrderbookSnapshot | null,
  next: PhoenixOrderbookSnapshot
): PhoenixOrderbookSnapshot => {
  if (!previous) {
    return next;
  }

  const bidsEqual = levelsEqual(previous.bids, next.bids);
  const asksEqual = levelsEqual(previous.asks, next.asks);

  if (
    previous.symbol === next.symbol &&
    previous.slot === next.slot &&
    previous.timestampMs === next.timestampMs &&
    previous.mid === next.mid &&
    previous.spread === next.spread &&
    bidsEqual &&
    asksEqual
  ) {
    return previous;
  }

  return {
    ...next,
    bids: bidsEqual ? previous.bids : next.bids,
    asks: asksEqual ? previous.asks : next.asks,
    bestBid:
      previous.bestBid &&
      next.bestBid &&
      previous.bestBid.price === next.bestBid.price &&
      previous.bestBid.size === next.bestBid.size
        ? previous.bestBid
        : next.bestBid,
    bestAsk:
      previous.bestAsk &&
      next.bestAsk &&
      previous.bestAsk.price === next.bestAsk.price &&
      previous.bestAsk.size === next.bestAsk.size
        ? previous.bestAsk
        : next.bestAsk,
  };
};

const createInitialStoreState = (
  key: string,
  symbol: string,
  bypassExecutionBand: boolean
): PhoenixOrderbookStoreState => ({
  key,
  symbol,
  bypassExecutionBand,
  status: EMPTY_STATUS,
  book: null,
  bids: EMPTY_LEVELS,
  asks: EMPTY_LEVELS,
  bestBid: null,
  bestAsk: null,
  mid: null,
  spread: null,
  slot: null,
  timestamp: null,
  timestampMs: null,
  lastUpdatedMs: null,
});

class PhoenixOrderbookResourceImpl implements PhoenixOrderbookResource {
  readonly key: string;
  private readonly wireSymbol: string;
  readonly bypassExecutionBand: boolean;
  readonly store;

  private bootstrapPromise: Promise<PhoenixOrderbookSnapshot | null> | null =
    null;
  private streamPromise: Promise<void> | null = null;
  private streamAbort: AbortController | null = null;
  private streamEpoch = 0;
  /** Connection that delivered the last live update. */
  private liveConnection: string | null = null;
  /** Slot index of the applied book; null when its source did not report one. */
  private bookSlotIndex: number | null = null;
  private readonly requestOptions?: PhoenixOrderbookRequestOptions;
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
    request: NormalizedOrderbookRequest,
    private readonly config: PhoenixOrderbookManagerConfig,
    private readonly disposeFromManager: () => void
  ) {
    this.wireSymbol = request.wireSymbol;
    this.bypassExecutionBand = request.bypassExecutionBand;
    this.requestOptions = request.requestOptions;
    this.key = getOrderbookStoreKey(request);
    this.store = createStore<PhoenixOrderbookStoreState>(() =>
      createInitialStoreState(
        this.key,
        this.wireSymbol,
        this.bypassExecutionBand
      )
    );
  }

  get symbol(): string {
    return this.store.getState().book?.symbol ?? this.wireSymbol;
  }

  retain(): () => void {
    if (this.lifecycle.isClosed()) {
      throw new Error(`Orderbook resource ${this.key} is closed`);
    }

    const release = this.lifecycle.retain();
    if (this.lifecycle.isActive()) {
      this.bootstrapInBackground(false);
    }
    this.ensureStreamLoop();
    return release;
  }

  async ready(): Promise<PhoenixOrderbookSnapshot | null> {
    return this.ensureBootstrapped(false);
  }

  status(): PhoenixOrderbookStatus {
    return this.store.getState().status;
  }

  snapshot(): PhoenixOrderbookSnapshot | null {
    return this.store.getState().book;
  }

  async refresh(): Promise<PhoenixOrderbookSnapshot | null> {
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
      state: PhoenixOrderbookStoreState,
      previousState: PhoenixOrderbookStoreState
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
    updater: (status: PhoenixOrderbookStatus) => PhoenixOrderbookStatus
  ): void {
    const current = this.store.getState();
    const nextStatus = updater(current.status);
    if (sameOrderbookStatus(current.status, nextStatus)) {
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
  }

  private bootstrapInBackground(force: boolean): void {
    if (!this.config.api) {
      return;
    }
    void this.ensureBootstrapped(force).catch((error: unknown) => {
      this.config.onBackgroundError?.(error);
    });
  }

  private ensureStreamLoop(): void {
    if (
      this.lifecycle.isClosed() ||
      !this.config.l2Book ||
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
        this.config.l2Book !== undefined,
      backoffMs: this.config.resyncBackoffMs ?? DEFAULT_RESYNC_BACKOFF_MS,
      onController: (controller) => {
        this.streamAbort = controller;
      },
      stream: (signal) => {
        this.streamEpoch += 1;
        return this.config.l2Book!(
          this.wireSymbol,
          this.requestOptions,
          signal
        );
      },
      onMessage: (update) => {
        const connection = streamConnectionKey(this.streamEpoch, update);
        const isConnectionBaseline = connection !== this.liveConnection;
        this.liveConnection = connection;
        this.applyBookFromUpdate(update, isConnectionBaseline);
      },
      onDisconnect: () => {
        this.updateStatus((status) => ({
          ...status,
          health: this.snapshot() ? "recovering" : "cold",
          isConnected: false,
        }));
      },
      onTransportDisconnect: () => {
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
          `Orderbook websocket stream failed for ${this.symbol}`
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

  /**
   * Applies a book unless it is older than the current one. The first live
   * update of a connection is that connection's baseline and always applies.
   * A fetched book replaces a live book only when it is strictly newer.
   */
  private applyBook(
    nextBook: PhoenixOrderbookSnapshot,
    slotIndex: number | null,
    health: PhoenixOrderbookHealth,
    source: "fetch" | "live",
    isConnectionBaseline = false
  ): void {
    const current = this.store.getState();
    if (current.book && !isConnectionBaseline) {
      const order = compareBookPosition(
        { slot: nextBook.slot, slotIndex },
        { slot: current.book.slot, slotIndex: this.bookSlotIndex }
      );
      const currentIsLive = current.source === "live";
      if (source === "fetch") {
        if (order === null) {
          if (
            nextBook.slot === null &&
            (current.book.slot !== null || currentIsLive)
          ) {
            return;
          }
        } else if (order < 0 || (order === 0 && currentIsLive)) {
          return;
        }
      } else if (order !== null && order < 0) {
        return;
      }
    }
    this.bookSlotIndex =
      !isConnectionBaseline &&
      current.book !== null &&
      nextBook.slot !== null &&
      current.book.slot === nextBook.slot &&
      slotIndex === null
        ? this.bookSlotIndex
        : slotIndex;
    const book = preserveBookReference(current.book, nextBook);
    const candidateStatus: PhoenixOrderbookStatus = {
      health,
      isConnected: health === "live",
      isLoading: false,
      error: null,
    };
    const status = sameOrderbookStatus(current.status, candidateStatus)
      ? current.status
      : candidateStatus;
    if (
      book === current.book &&
      status === current.status &&
      current.source === source
    ) {
      return;
    }
    this.store.setState(
      {
        ...current,
        symbol: book.symbol,
        status,
        book,
        bids: book.bids,
        asks: book.asks,
        bestBid: book.bestBid,
        bestAsk: book.bestAsk,
        mid: book.mid,
        spread: book.spread,
        slot: book.slot,
        timestamp: book.timestamp,
        timestampMs: book.timestampMs,
        lastUpdatedMs: Date.now(),
        source,
      },
      true
    );
  }

  private applyBookFromBootstrap(
    snapshot: PhoenixOrderbookBootstrapSnapshot
  ): PhoenixOrderbookSnapshot {
    const book = buildBook({
      symbol: snapshot.symbol || this.wireSymbol,
      bypassExecutionBand: this.bypassExecutionBand,
      slot:
        snapshot.slot === null || snapshot.slot === undefined
          ? null
          : BigInt(snapshot.slot),
      timestampMs: toTimestampMs(snapshot.timestamp),
      bids: toLevels(snapshot.bids, "bids"),
      asks: toLevels(snapshot.asks, "asks"),
      mid: snapshot.mid ?? null,
    });
    this.applyBook(book, null, "bootstrapped", "fetch");
    return this.snapshot() ?? book;
  }

  private applyBookFromUpdate(
    update: L2BookUpdate,
    isConnectionBaseline: boolean
  ): PhoenixOrderbookSnapshot {
    const book = buildBook({
      symbol: update.market || this.wireSymbol,
      bypassExecutionBand: this.bypassExecutionBand,
      slot: update.slot ?? null,
      timestampMs: toTimestampMs(update.ts),
      bids: toLevelsFromUpdate(update.bids, "bids"),
      asks: toLevelsFromUpdate(update.asks, "asks"),
    });
    this.applyBook(
      book,
      update.slotIndex ?? null,
      "live",
      "live",
      isConnectionBaseline
    );
    return this.snapshot() ?? book;
  }

  private async ensureBootstrapped(
    force: boolean
  ): Promise<PhoenixOrderbookSnapshot | null> {
    if (this.lifecycle.isClosed()) {
      return this.snapshot();
    }
    if (this.bootstrapPromise) {
      return this.bootstrapPromise;
    }
    if (!force && this.snapshot()) {
      return this.snapshot();
    }
    if (!this.config.api) {
      this.ensureStreamLoop();
      if (this.snapshot()) {
        return this.snapshot();
      }
      throw new Error(
        `Orderbook snapshot API is not configured for ${this.symbol}`
      );
    }

    const current = this.store.getState();
    this.store.setState(
      {
        ...current,
        status: {
          ...current.status,
          isLoading: current.book === null,
          error: null,
          health:
            current.book === null
              ? "cold"
              : current.status.health === "live"
                ? "live"
                : "bootstrapped",
        },
      },
      true
    );

    this.bootstrapPromise = this.config.api
      .getOrderbook(this.wireSymbol, this.requestOptions)
      .then((response) => {
        const snapshot = this.applyBookFromBootstrap(response);
        this.ensureStreamLoop();
        return snapshot;
      })
      .catch((error) => {
        const normalizedError =
          error instanceof Error
            ? error
            : new Error(`Failed to bootstrap orderbook for ${this.symbol}`);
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

class PhoenixOrderbookManagerImpl implements PhoenixOrderbookManager {
  private readonly resources =
    createResourceRegistry<PhoenixOrderbookResourceImpl>();
  private active = true;

  constructor(private readonly config: PhoenixOrderbookManagerConfig) {}

  resource(
    input: PhoenixOrderbookResourceInput,
    options?: PhoenixOrderbookRequestOptions
  ): PhoenixOrderbookResource {
    const request = normalizeOrderbookRequest(input, options);
    const key = getOrderbookStoreKey(request);
    return this.resources.getOrCreate(key, () => {
      const resource = new PhoenixOrderbookResourceImpl(
        request,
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
    input: PhoenixOrderbookResourceInput,
    options?: PhoenixOrderbookRequestOptions
  ): Promise<PhoenixOrderbookResource> {
    const resource = this.resource(input, options);
    await resource.ready();
    return resource;
  }

  peek(
    input: PhoenixOrderbookResourceInput,
    options?: PhoenixOrderbookRequestOptions
  ): PhoenixOrderbookResource | undefined {
    return this.resources.peek(
      getOrderbookStoreKey(normalizeOrderbookRequest(input, options))
    );
  }

  clear(
    input: PhoenixOrderbookResourceInput,
    options?: PhoenixOrderbookRequestOptions
  ): void {
    this.resources
      .peek(getOrderbookStoreKey(normalizeOrderbookRequest(input, options)))
      ?.close();
  }

  close(): void {
    for (const resource of Array.from(this.resources.values())) {
      resource.close();
    }
    this.resources.clear();
  }
}

export const createPhoenixOrderbookManager = (
  config: PhoenixOrderbookManagerConfig
): PhoenixOrderbookManager => new PhoenixOrderbookManagerImpl(config);
