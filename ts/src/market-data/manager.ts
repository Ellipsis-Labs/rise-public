import { createStore } from "zustand/vanilla";
import { createResourceRegistry } from "@/internal/_keyedResourceManager";
import {
  createLifecycle,
  normalizeBackgroundError,
  runRetryLoop,
} from "@/internal/_resourceRuntime";
import type { AllMidsUpdate } from "@/ws/adapters/all-mids";
import type { MarkPriceUpdate } from "@/ws/adapters/mark-price";
import type { MarketStatsUpdate } from "@/ws/adapters/market-stats";
import type {
  PhoenixMarketData,
  PhoenixMarketDataChange,
  PhoenixMarketDataChangedField,
  PhoenixMarketDataConfig,
  PhoenixMarketDataResource,
  PhoenixMarketDataResourceState,
  PhoenixMarketDataRow,
  PhoenixMarketDataStatus,
  PhoenixMarketDataStoreState,
} from "./types";

const DEFAULT_RESYNC_BACKOFF_MS = 1_000;
const MAX_RECENT_CHANGES = 40;

const EMPTY_SYMBOLS: readonly string[] = [];
const EMPTY_MARKETS_BY_SYMBOL: Readonly<Record<string, PhoenixMarketDataRow>> =
  {};
const EMPTY_RECENT_CHANGES: readonly PhoenixMarketDataChange[] = [];
const RESOURCE_KEY_PREFIX = "marketData:";

const normalizeSymbol = (symbol: string): string => symbol.trim().toLowerCase();

const findRowSymbol = (
  state: PhoenixMarketDataStoreState,
  symbol: string
): string | undefined => {
  const trimmed = symbol.trim();
  if (trimmed && trimmed in state.marketsBySymbol) {
    return trimmed;
  }
  const normalized = normalizeSymbol(trimmed);
  return state.symbols.find(
    (candidate) => normalizeSymbol(candidate) === normalized
  );
};

type StreamPosition = { slot: bigint; slotIndex: number };

const isOlderPosition = (
  next: StreamPosition,
  latest: StreamPosition | undefined
): boolean =>
  latest !== undefined &&
  (next.slot < latest.slot ||
    (next.slot === latest.slot && next.slotIndex < latest.slotIndex));

const sortSymbols = (symbols: Iterable<string>): readonly string[] =>
  Array.from(symbols).sort((left, right) => left.localeCompare(right));

const sameStringArray = (left: readonly string[], right: readonly string[]) =>
  left.length === right.length &&
  left.every((value, index) => value === right[index]);

const EMPTY_STATUS: PhoenixMarketDataStatus = {
  health: "cold",
  isConnected: false,
  isLoading: false,
  error: null,
};

const createEmptyRow = (symbol: string): PhoenixMarketDataRow => ({
  cumulativeFundingQuoteLotsPerBaseLot: null,
  symbol,
  timestamp: null,
  mid: null,
  markPrice: null,
  oraclePrice: null,
  openInterest: null,
  currentFundingRate: null,
  eightHourFundingRate: null,
  annualizedFundingRate: null,
  prevDayMarkPrice: null,
  dayVolumeUsd: null,
  dayVolumeBase: null,
  priceChange24h: null,
  priceChange24hPercent: null,
  lastMidSlot: null,
  lastMidSlotIndex: null,
  lastMarkPriceSlot: null,
  lastMarkPriceSlotIndex: null,
  lastUpdatedMs: null,
});

const preserveRowReference = (
  previous: PhoenixMarketDataRow | undefined,
  next: PhoenixMarketDataRow
): PhoenixMarketDataRow => {
  if (!previous) {
    return next;
  }

  if (
    previous.symbol === next.symbol &&
    previous.cumulativeFundingQuoteLotsPerBaseLot ===
      next.cumulativeFundingQuoteLotsPerBaseLot &&
    previous.timestamp === next.timestamp &&
    previous.mid === next.mid &&
    previous.markPrice === next.markPrice &&
    previous.oraclePrice === next.oraclePrice &&
    previous.openInterest === next.openInterest &&
    previous.currentFundingRate === next.currentFundingRate &&
    previous.eightHourFundingRate === next.eightHourFundingRate &&
    previous.annualizedFundingRate === next.annualizedFundingRate &&
    previous.prevDayMarkPrice === next.prevDayMarkPrice &&
    previous.dayVolumeUsd === next.dayVolumeUsd &&
    previous.dayVolumeBase === next.dayVolumeBase &&
    previous.priceChange24h === next.priceChange24h &&
    previous.priceChange24hPercent === next.priceChange24hPercent &&
    previous.lastMidSlot === next.lastMidSlot &&
    previous.lastMidSlotIndex === next.lastMidSlotIndex &&
    previous.lastMarkPriceSlot === next.lastMarkPriceSlot &&
    previous.lastMarkPriceSlotIndex === next.lastMarkPriceSlotIndex
  ) {
    return previous;
  }

  return next;
};

const createInitialState = (): PhoenixMarketDataStoreState => ({
  status: EMPTY_STATUS,
  symbols: EMPTY_SYMBOLS,
  marketsBySymbol: EMPTY_MARKETS_BY_SYMBOL,
  latestChange: null,
  recentChanges: EMPTY_RECENT_CHANGES,
});

const createResourceKey = (symbol: string): string =>
  `${RESOURCE_KEY_PREFIX}${normalizeSymbol(symbol)}`;

const createResourceState = (
  symbol: string,
  requestedSymbol: string,
  state: PhoenixMarketDataStoreState
): PhoenixMarketDataResourceState => {
  const rowSymbol = findRowSymbol(state, symbol);
  const row = rowSymbol ? state.marketsBySymbol[rowSymbol] : undefined;
  return {
    key: createResourceKey(symbol),
    symbol: row?.symbol ?? requestedSymbol,
    status: state.status,
    row,
  };
};

class PhoenixMarketDataResourceImpl implements PhoenixMarketDataResource {
  readonly key: string;
  readonly store;
  private readonly lookupSymbol: string;
  private readonly requestedSymbol: string;

  private parentUnsubscribe: (() => void) | null = null;
  private parentRelease: (() => void) | null = null;
  private readonly lifecycle = createLifecycle({
    onDemandStart: () => {
      if (!this.parentRelease) {
        this.parentRelease = this.parent.retain();
      }
    },
    onDemandStop: () => {
      this.parentRelease?.();
      this.parentRelease = null;
    },
  });

  constructor(
    symbol: string,
    private readonly parent: PhoenixMarketData,
    private readonly disposeFromManager: () => void
  ) {
    this.lookupSymbol = normalizeSymbol(symbol);
    this.requestedSymbol = symbol.trim();
    this.key = createResourceKey(this.lookupSymbol);
    this.store = createStore<PhoenixMarketDataResourceState>(() =>
      createResourceState(
        this.lookupSymbol,
        this.requestedSymbol,
        this.parent.snapshot()
      )
    );
    this.parentUnsubscribe = this.parent.store.subscribe((state) => {
      const next = createResourceState(
        this.lookupSymbol,
        this.requestedSymbol,
        state
      );
      this.store.setState((previous) => {
        if (previous.status === next.status && previous.row === next.row) {
          return previous;
        }

        return next;
      });
    });
  }

  get symbol(): string {
    return this.store.getState().symbol;
  }

  retain(): () => void {
    if (this.lifecycle.isClosed()) {
      throw new Error("Market data resource is closed");
    }

    return this.lifecycle.retain();
  }

  async ready(): Promise<PhoenixMarketDataRow | undefined> {
    this.lifecycle.pin();
    await this.parent.ready();
    return this.snapshot();
  }

  status(): PhoenixMarketDataStatus {
    return this.store.getState().status;
  }

  snapshot(): PhoenixMarketDataRow | undefined {
    return this.store.getState().row;
  }

  reconnect(): void {
    this.parent.reconnect();
  }

  subscribe(
    listener: (
      state: PhoenixMarketDataResourceState,
      previousState: PhoenixMarketDataResourceState
    ) => void
  ): () => void {
    return this.store.subscribe(listener);
  }

  close(): void {
    if (!this.lifecycle.close()) {
      return;
    }
    this.store.setState((state) => ({
      ...state,
      status: {
        health: "closed",
        isConnected: false,
        isLoading: false,
        error: null,
      },
    }));
    this.parentUnsubscribe?.();
    this.parentUnsubscribe = null;
    this.disposeFromManager();
  }
}

class PhoenixMarketDataImpl implements PhoenixMarketData {
  readonly store = createStore<PhoenixMarketDataStoreState>(createInitialState);
  private readonly resources =
    createResourceRegistry<PhoenixMarketDataResource>();

  private active = false;
  private streamGeneration = 0;
  private startPromise: Promise<void> | null = null;
  private allMidsTask: Promise<void> | null = null;
  private allMidsAbort: AbortController | null = null;
  private marketStatsTask: Promise<void> | null = null;
  private marketStatsAbort: AbortController | null = null;
  private readonly markPriceTasks = new Map<string, Promise<void>>();
  private readonly markPriceAborts = new Map<string, AbortController>();
  private exchangeUnsubscribe: (() => void) | null = null;
  /**
   * Latest accepted stream position per normalized symbol. Advances on every
   * accepted update, including ones that leave the row unchanged.
   */
  private readonly midPositionBySymbol = new Map<string, StreamPosition>();
  private readonly markPricePositionBySymbol = new Map<
    string,
    StreamPosition
  >();
  private exchangeSymbols: readonly string[] = EMPTY_SYMBOLS;
  private streamConnections = {
    allMids: false,
    marketStats: false,
    markPrices: new Set<string>(),
  };
  private readonly lifecycle = createLifecycle({
    onDemandStart: () => {
      this.ensureActive();
    },
    onDemandStop: () => {
      this.stopStreams();
    },
  });

  constructor(private readonly config: PhoenixMarketDataConfig) {}

  retain(): () => void {
    if (this.lifecycle.isClosed()) {
      throw new Error("Market data store is closed");
    }

    return this.lifecycle.retain();
  }

  async ready(): Promise<Readonly<PhoenixMarketDataStoreState>> {
    this.lifecycle.pin();
    await this.ensureStarted();
    return this.store.getState();
  }

  status(): PhoenixMarketDataStatus {
    return this.store.getState().status;
  }

  snapshot(): Readonly<PhoenixMarketDataStoreState> {
    return this.store.getState();
  }

  market(symbol: string): PhoenixMarketDataRow | undefined {
    const state = this.store.getState();
    const rowSymbol = findRowSymbol(state, symbol);
    return rowSymbol ? state.marketsBySymbol[rowSymbol] : undefined;
  }

  resource(symbol: string): PhoenixMarketDataResource {
    if (this.lifecycle.isClosed()) {
      throw new Error("Market data store is closed");
    }
    const normalized = normalizeSymbol(symbol);
    if (!normalized) {
      throw new Error("Market data resource symbol is required");
    }
    const key = createResourceKey(normalized);
    return this.resources.getOrCreate(
      key,
      () =>
        new PhoenixMarketDataResourceImpl(symbol, this, () => {
          this.resources.delete(key);
        })
    );
  }

  reconnect(): void {
    if (this.lifecycle.isClosed()) {
      return;
    }

    this.stopStreams();
    if (this.lifecycle.isActive()) {
      this.ensureActive();
    }
  }

  setActive(active: boolean): void {
    this.lifecycle.setActive(active);
    if (!active) {
      this.stopStreams();
    }
  }

  close(): void {
    if (!this.lifecycle.close()) {
      return;
    }
    this.stopStreams();
    for (const resource of Array.from(this.resources.values())) {
      resource.close();
    }
    this.exchangeUnsubscribe?.();
    this.exchangeUnsubscribe = null;
    this.setStatus({
      health: "closed",
      isConnected: false,
      isLoading: false,
      error: null,
    });
  }

  private async ensureStarted(): Promise<void> {
    if (this.startPromise) {
      return this.startPromise;
    }

    this.startPromise = (async () => {
      const exchange = this.config.exchange;
      if (!exchange || this.lifecycle.isClosed()) {
        return;
      }

      try {
        await exchange.ready();
      } catch (error) {
        this.handleBackgroundError(error);
      }

      if (this.lifecycle.isClosed()) {
        return;
      }

      const syncExchangeSymbols = () => {
        const symbols = exchange.store.getState().marketSymbols;
        this.exchangeSymbols = symbols;
        this.ensureRowsForSymbols(symbols);
        if (this.active) {
          this.syncMarkPriceSubscriptions();
        }
      };

      syncExchangeSymbols();

      this.exchangeUnsubscribe = exchange.store.subscribe((next, previous) => {
        if (next.marketSymbols !== previous.marketSymbols) {
          syncExchangeSymbols();
        }
      });
    })();

    return this.startPromise;
  }

  private ensureActive(): void {
    if (this.lifecycle.isClosed() || this.active) {
      return;
    }

    this.active = true;
    void this.ensureStarted();

    if (
      this.config.allMids ||
      this.config.marketStats ||
      this.config.markPrice
    ) {
      this.setStatus({
        ...this.store.getState().status,
        health: "recovering",
        isConnected: false,
        isLoading: true,
        error: null,
      });
    }

    this.startAllMidsLoop();
    this.startMarketStatsLoop();
    this.syncMarkPriceSubscriptions();
  }

  private stopStreams(): void {
    this.active = false;
    this.streamGeneration += 1;

    this.allMidsAbort?.abort();
    this.allMidsAbort = null;
    this.marketStatsAbort?.abort();
    this.marketStatsAbort = null;
    for (const controller of this.markPriceAborts.values()) {
      controller.abort();
    }
    this.markPriceAborts.clear();
    this.markPriceTasks.clear();
    this.allMidsTask = null;
    this.marketStatsTask = null;
    this.streamConnections = {
      allMids: false,
      marketStats: false,
      markPrices: new Set<string>(),
    };

    if (!this.lifecycle.isClosed()) {
      this.setStatus({
        ...this.store.getState().status,
        health: "cold",
        isConnected: false,
        isLoading: false,
        error: null,
      });
    }
  }

  private setStatus(next: PhoenixMarketDataStatus): void {
    this.store.setState((state) => {
      if (
        state.status.health === next.health &&
        state.status.isConnected === next.isConnected &&
        state.status.isLoading === next.isLoading &&
        state.status.error === next.error
      ) {
        return state;
      }

      return {
        ...state,
        status: next,
      };
    });
  }

  private updateConnectivity(error: Error | null = null): void {
    if (this.lifecycle.isClosed()) {
      return;
    }

    const isConnected =
      this.streamConnections.allMids ||
      this.streamConnections.marketStats ||
      this.streamConnections.markPrices.size > 0;
    const hasStreams =
      this.config.allMids !== undefined ||
      this.config.marketStats !== undefined ||
      this.config.markPrice !== undefined;

    this.setStatus({
      health:
        this.active && hasStreams
          ? isConnected
            ? "live"
            : "recovering"
          : "cold",
      isConnected,
      isLoading: this.active && hasStreams && !isConnected,
      error,
    });
  }

  private ensureRowsForSymbols(symbols: readonly string[]): void {
    const canonicalByKey = new Map<string, string>();
    for (const symbol of symbols) {
      const key = normalizeSymbol(symbol);
      if (key && !canonicalByKey.has(key)) {
        canonicalByKey.set(key, symbol.trim());
      }
    }
    const canonicalSymbols = sortSymbols(canonicalByKey.values());

    this.store.setState((state) => {
      const marketsBySymbol: Record<string, PhoenixMarketDataRow> = {
        ...state.marketsBySymbol,
      };
      let changed = false;

      for (const symbol of canonicalSymbols) {
        const key = normalizeSymbol(symbol);
        const previousKey = Object.keys(marketsBySymbol).find(
          (candidate) => normalizeSymbol(candidate) === key
        );
        const previous = previousKey ? marketsBySymbol[previousKey] : undefined;
        if (previous?.symbol === symbol) {
          continue;
        }
        if (previousKey) {
          delete marketsBySymbol[previousKey];
        }
        marketsBySymbol[symbol] = previous
          ? { ...previous, symbol }
          : createEmptyRow(symbol);
        changed = true;
      }

      const nextSymbols =
        canonicalSymbols.length > 0 ? canonicalSymbols : state.symbols;

      if (!changed && sameStringArray(state.symbols, nextSymbols)) {
        return state;
      }

      return {
        ...state,
        symbols: nextSymbols,
        marketsBySymbol: changed ? marketsBySymbol : state.marketsBySymbol,
      };
    });
  }

  private upsertRow(
    symbol: string,
    buildNext: (previous: PhoenixMarketDataRow) => {
      row: PhoenixMarketDataRow;
      change: PhoenixMarketDataChange | null;
    }
  ): void {
    const normalized = normalizeSymbol(symbol);
    if (!normalized) {
      return;
    }

    this.store.setState((state) => {
      const existingSymbol = findRowSymbol(state, symbol);
      const canonical =
        this.config.exchange?.market(symbol)?.symbol ??
        existingSymbol ??
        symbol.trim();
      const previous = existingSymbol
        ? (state.marketsBySymbol[existingSymbol] ?? createEmptyRow(canonical))
        : createEmptyRow(canonical);
      const { row: nextRow, change } = buildNext(previous);
      const stableRow = preserveRowReference(previous, {
        ...nextRow,
        symbol: canonical,
      });
      const hadSymbol = existingSymbol !== undefined;
      const symbols = hadSymbol
        ? existingSymbol === canonical
          ? state.symbols
          : sortSymbols(
              state.symbols.map((item) =>
                item === existingSymbol ? canonical : item
              )
            )
        : sortSymbols([...state.symbols, canonical]);

      if (
        hadSymbol &&
        stableRow === previous &&
        change === null &&
        symbols === state.symbols
      ) {
        return state;
      }

      let marketsBySymbol = state.marketsBySymbol;
      if (
        !hadSymbol ||
        stableRow !== previous ||
        existingSymbol !== canonical
      ) {
        const next = { ...state.marketsBySymbol };
        if (existingSymbol && existingSymbol !== canonical) {
          delete next[existingSymbol];
        }
        next[canonical] = stableRow;
        marketsBySymbol = next;
      }

      const recentChanges =
        change === null
          ? state.recentChanges
          : [...state.recentChanges.slice(-(MAX_RECENT_CHANGES - 1)), change];

      return {
        ...state,
        symbols,
        marketsBySymbol,
        latestChange: change ?? state.latestChange,
        recentChanges,
      };
    });

    if (this.active && this.config.markPrice) {
      this.ensureMarkPriceLoop(normalized);
    }
  }

  private startAllMidsLoop(): void {
    if (!this.active || !this.config.allMids || this.allMidsTask) {
      return;
    }

    const generation = this.streamGeneration;
    this.allMidsTask = (async () => {
      await runRetryLoop({
        shouldContinue: () =>
          generation === this.streamGeneration &&
          this.active &&
          !this.lifecycle.isClosed(),
        backoffMs: this.config.resyncBackoffMs ?? DEFAULT_RESYNC_BACKOFF_MS,
        onController: (controller) => {
          if (generation !== this.streamGeneration) return;
          this.allMidsAbort = controller;
        },
        stream: (signal) => this.config.allMids!(signal),
        onMessage: (update) => {
          this.streamConnections.allMids = true;
          this.updateConnectivity(null);
          this.applyAllMids(update);
        },
        onDisconnect: () => {
          this.streamConnections.allMids = false;
          this.updateConnectivity(null);
        },
        onError: (error) => {
          this.streamConnections.allMids = false;
          this.updateConnectivity(
            normalizeBackgroundError(error, "all mids stream failed")
          );
          this.handleBackgroundError(error);
        },
      });
    })().finally(() => {
      if (generation !== this.streamGeneration) return;
      this.streamConnections.allMids = false;
      this.updateConnectivity(null);
      this.allMidsTask = null;
      this.allMidsAbort = null;
    });
  }

  private startMarketStatsLoop(): void {
    if (!this.active || !this.config.marketStats || this.marketStatsTask) {
      return;
    }

    const generation = this.streamGeneration;
    this.marketStatsTask = (async () => {
      await runRetryLoop({
        shouldContinue: () =>
          generation === this.streamGeneration &&
          this.active &&
          !this.lifecycle.isClosed(),
        backoffMs: this.config.resyncBackoffMs ?? DEFAULT_RESYNC_BACKOFF_MS,
        onController: (controller) => {
          if (generation !== this.streamGeneration) return;
          this.marketStatsAbort = controller;
        },
        stream: (signal) => this.config.marketStats!(undefined, signal),
        onMessage: (update) => {
          this.streamConnections.marketStats = true;
          this.updateConnectivity(null);
          this.applyMarketStats(update);
        },
        onDisconnect: () => {
          this.streamConnections.marketStats = false;
          this.updateConnectivity(null);
        },
        onError: (error) => {
          this.streamConnections.marketStats = false;
          this.updateConnectivity(
            normalizeBackgroundError(error, "market stats stream failed")
          );
          this.handleBackgroundError(error);
        },
      });
    })().finally(() => {
      if (generation !== this.streamGeneration) return;
      this.streamConnections.marketStats = false;
      this.updateConnectivity(null);
      this.marketStatsTask = null;
      this.marketStatsAbort = null;
    });
  }

  private syncMarkPriceSubscriptions(): void {
    if (!this.active || !this.config.markPrice) {
      return;
    }

    const symbols = this.store.getState().symbols;
    for (const symbol of symbols) {
      this.ensureMarkPriceLoop(symbol);
    }
  }

  private ensureMarkPriceLoop(symbol: string): void {
    const normalized = normalizeSymbol(symbol);
    if (
      !this.active ||
      !this.config.markPrice ||
      !normalized ||
      this.markPriceTasks.has(normalized)
    ) {
      return;
    }

    const generation = this.streamGeneration;
    const task = (async () => {
      await runRetryLoop({
        shouldContinue: () =>
          generation === this.streamGeneration &&
          this.active &&
          !this.lifecycle.isClosed(),
        backoffMs: this.config.resyncBackoffMs ?? DEFAULT_RESYNC_BACKOFF_MS,
        onController: (controller) => {
          if (generation !== this.streamGeneration) return;
          if (controller) {
            this.markPriceAborts.set(normalized, controller);
          } else {
            this.markPriceAborts.delete(normalized);
          }
        },
        stream: (signal) =>
          this.config.markPrice!(
            this.config.exchange?.market(normalized)?.symbol ?? symbol,
            signal
          ),
        onMessage: (update) => {
          this.streamConnections.markPrices.add(normalized);
          this.updateConnectivity(null);
          this.applyMarkPrice(update);
        },
        onDisconnect: () => {
          this.streamConnections.markPrices.delete(normalized);
          this.updateConnectivity(null);
        },
        onError: (error) => {
          this.streamConnections.markPrices.delete(normalized);
          this.updateConnectivity(
            normalizeBackgroundError(error, "mark price stream failed")
          );
          this.handleBackgroundError(error);
        },
      });
    })().finally(() => {
      if (generation !== this.streamGeneration) return;
      this.streamConnections.markPrices.delete(normalized);
      this.updateConnectivity(null);
      this.markPriceTasks.delete(normalized);
      this.markPriceAborts.delete(normalized);
    });

    this.markPriceTasks.set(normalized, task);
  }

  private applyAllMids(update: AllMidsUpdate): void {
    const midsBySymbol = new Map<string, number>();
    for (const [symbol, mid] of Object.entries(update.mids)) {
      const normalized = normalizeSymbol(symbol);
      if (!normalized) {
        continue;
      }
      midsBySymbol.set(normalized, mid);
    }

    const position: StreamPosition = {
      slot: update.slot,
      slotIndex: update.slotIndex,
    };
    for (const symbol of Array.from(midsBySymbol.keys())) {
      if (isOlderPosition(position, this.midPositionBySymbol.get(symbol))) {
        midsBySymbol.delete(symbol);
      } else {
        this.midPositionBySymbol.set(symbol, position);
      }
    }

    const symbols = sortSymbols(midsBySymbol.keys());
    if (symbols.length === 0) {
      return;
    }

    this.ensureRowsForSymbols([
      ...this.exchangeSymbols,
      ...Object.keys(update.mids),
    ]);

    const receivedAtMs = Date.now();
    const changedSymbols: string[] = [];

    this.store.setState((state) => {
      const marketsBySymbol: Record<string, PhoenixMarketDataRow> = {
        ...state.marketsBySymbol,
      };
      let changed = false;

      for (const symbol of symbols) {
        const canonical = findRowSymbol(state, symbol) ?? symbol;
        const previous =
          marketsBySymbol[canonical] ?? createEmptyRow(canonical);
        const nextMid = midsBySymbol.get(symbol) ?? previous.mid;
        if (nextMid === previous.mid && previous.lastMidSlot !== null) {
          continue;
        }
        const next = preserveRowReference(previous, {
          ...previous,
          mid: nextMid,
          lastMidSlot: update.slot,
          lastMidSlotIndex: update.slotIndex,
          lastUpdatedMs: receivedAtMs,
        });
        if (next === previous) {
          continue;
        }

        marketsBySymbol[canonical] = next;
        changedSymbols.push(canonical);
        changed = true;
      }

      if (!changed) {
        return state;
      }

      const latestChange: PhoenixMarketDataChange = {
        receivedAtMs,
        source: "allMids",
        raw: update,
        symbol:
          changedSymbols.length === 1
            ? (marketsBySymbol[changedSymbols[0]]?.symbol ?? null)
            : null,
        slot: update.slot,
        slotIndex: update.slotIndex,
        changedFields: ["mid"],
        symbolCount: changedSymbols.length,
        markPrice: null,
        previousMarkPrice: null,
        markPriceDelta: null,
        oraclePrice: null,
        previousOraclePrice: null,
        oraclePriceDelta: null,
        openInterest: null,
        previousOpenInterest: null,
        openInterestDelta: null,
        currentFundingRate: null,
        previousFundingRate: null,
        fundingRateDelta: null,
        dayVolumeUsd: null,
        previousDayVolumeUsd: null,
        dayVolumeUsdDelta: null,
        mid:
          changedSymbols.length === 1
            ? (marketsBySymbol[changedSymbols[0]]?.mid ?? null)
            : null,
        previousMid:
          changedSymbols.length === 1
            ? (state.marketsBySymbol[changedSymbols[0]]?.mid ?? null)
            : null,
        midDelta:
          changedSymbols.length === 1
            ? (() => {
                const symbol = changedSymbols[0];
                const previous = state.marketsBySymbol[symbol]?.mid ?? null;
                const next = marketsBySymbol[symbol]?.mid ?? null;
                return previous === null || next === null
                  ? null
                  : next - previous;
              })()
            : null,
      };

      return {
        ...state,
        marketsBySymbol,
        latestChange,
        recentChanges: [
          ...state.recentChanges.slice(-(MAX_RECENT_CHANGES - 1)),
          latestChange,
        ],
      };
    });
  }

  private applyMarketStats(update: MarketStatsUpdate): void {
    this.upsertRow(update.symbol, (previous) => {
      const receivedAtMs = Date.now();
      const timestamp =
        typeof update.stats.timestamp === "bigint"
          ? Number(update.stats.timestamp)
          : update.stats.timestamp;
      const priceChange24h =
        update.stats.prevDayMarkPrice === 0
          ? 0
          : update.stats.markPrice - update.stats.prevDayMarkPrice;
      const priceChange24hPercent =
        update.stats.prevDayMarkPrice > 0
          ? (priceChange24h / update.stats.prevDayMarkPrice) * 100
          : 0;
      const next = {
        ...previous,
        timestamp,
        markPrice: update.stats.markPrice,
        oraclePrice: update.stats.oraclePrice,
        openInterest: update.stats.openInterest,
        currentFundingRate: update.stats.currentFundingRate,
        cumulativeFundingQuoteLotsPerBaseLot:
          update.stats.cumulativeFundingQuoteLotsPerBaseLot ?? null,
        eightHourFundingRate: update.stats.eightHourFundingRate,
        annualizedFundingRate: update.stats.annualizedFundingRate,
        prevDayMarkPrice: update.stats.prevDayMarkPrice,
        dayVolumeUsd: update.stats.dayVolumeUsd,
        dayVolumeBase: update.stats.dayVolumeBase,
        priceChange24h,
        priceChange24hPercent,
        lastUpdatedMs: receivedAtMs,
      };
      const stable = preserveRowReference(previous, next);
      const changedFields: PhoenixMarketDataChangedField[] = [];

      if (
        stable.cumulativeFundingQuoteLotsPerBaseLot !==
        previous.cumulativeFundingQuoteLotsPerBaseLot
      )
        changedFields.push("cumulativeFundingQuoteLotsPerBaseLot");
      if (stable.timestamp !== previous.timestamp)
        changedFields.push("timestamp");
      if (stable.markPrice !== previous.markPrice)
        changedFields.push("markPrice");
      if (stable.oraclePrice !== previous.oraclePrice)
        changedFields.push("oraclePrice");
      if (stable.openInterest !== previous.openInterest)
        changedFields.push("openInterest");
      if (stable.currentFundingRate !== previous.currentFundingRate) {
        changedFields.push("currentFundingRate");
      }
      if (stable.eightHourFundingRate !== previous.eightHourFundingRate) {
        changedFields.push("eightHourFundingRate");
      }
      if (stable.annualizedFundingRate !== previous.annualizedFundingRate) {
        changedFields.push("annualizedFundingRate");
      }
      if (stable.prevDayMarkPrice !== previous.prevDayMarkPrice) {
        changedFields.push("prevDayMarkPrice");
      }
      if (stable.dayVolumeUsd !== previous.dayVolumeUsd) {
        changedFields.push("dayVolumeUsd");
      }
      if (stable.dayVolumeBase !== previous.dayVolumeBase) {
        changedFields.push("dayVolumeBase");
      }
      if (stable.priceChange24h !== previous.priceChange24h) {
        changedFields.push("priceChange24h");
      }
      if (stable.priceChange24hPercent !== previous.priceChange24hPercent) {
        changedFields.push("priceChange24hPercent");
      }

      const change =
        changedFields.length === 0
          ? null
          : ({
              receivedAtMs,
              source: "marketStats",
              raw: update,
              symbol: stable.symbol,
              slot: null,
              slotIndex: null,
              changedFields,
              symbolCount: 1,
              markPrice: stable.markPrice,
              previousMarkPrice: previous.markPrice,
              markPriceDelta:
                previous.markPrice === null
                  ? null
                  : stable.markPrice === null
                    ? null
                    : stable.markPrice - previous.markPrice,
              oraclePrice: stable.oraclePrice,
              previousOraclePrice: previous.oraclePrice,
              oraclePriceDelta:
                previous.oraclePrice === null
                  ? null
                  : stable.oraclePrice === null
                    ? null
                    : stable.oraclePrice - previous.oraclePrice,
              openInterest: stable.openInterest,
              previousOpenInterest: previous.openInterest,
              openInterestDelta:
                previous.openInterest === null
                  ? null
                  : stable.openInterest === null
                    ? null
                    : stable.openInterest - previous.openInterest,
              currentFundingRate: stable.currentFundingRate,
              previousFundingRate: previous.currentFundingRate,
              fundingRateDelta:
                previous.currentFundingRate === null
                  ? null
                  : stable.currentFundingRate === null
                    ? null
                    : stable.currentFundingRate - previous.currentFundingRate,
              dayVolumeUsd: stable.dayVolumeUsd,
              previousDayVolumeUsd: previous.dayVolumeUsd,
              dayVolumeUsdDelta:
                previous.dayVolumeUsd === null
                  ? null
                  : stable.dayVolumeUsd === null
                    ? null
                    : stable.dayVolumeUsd - previous.dayVolumeUsd,
              mid: stable.mid,
              previousMid: previous.mid,
              midDelta:
                previous.mid === null
                  ? null
                  : stable.mid === null
                    ? null
                    : stable.mid - previous.mid,
            } satisfies PhoenixMarketDataChange);

      return {
        row: stable,
        change,
      };
    });
  }

  private applyMarkPrice(update: MarkPriceUpdate): void {
    const symbol = normalizeSymbol(update.symbol);
    const position: StreamPosition = {
      slot: update.slot,
      slotIndex: update.slotIndex,
    };
    if (isOlderPosition(position, this.markPricePositionBySymbol.get(symbol))) {
      return;
    }
    this.markPricePositionBySymbol.set(symbol, position);
    this.upsertRow(update.symbol, (previous) => {
      const receivedAtMs = Date.now();
      const next = {
        ...previous,
        markPrice: update.markPrice,
        lastMarkPriceSlot: update.slot,
        lastMarkPriceSlotIndex: update.slotIndex,
        lastUpdatedMs: receivedAtMs,
      };
      const stable = preserveRowReference(previous, next);
      const changedFields: PhoenixMarketDataChangedField[] = [];
      if (stable.markPrice !== previous.markPrice) {
        changedFields.push("markPrice");
      }

      const change =
        changedFields.length === 0
          ? null
          : ({
              receivedAtMs,
              source: "markPrice",
              raw: update,
              symbol: stable.symbol,
              slot: update.slot,
              slotIndex: update.slotIndex,
              changedFields,
              symbolCount: 1,
              markPrice: stable.markPrice,
              previousMarkPrice: previous.markPrice,
              markPriceDelta:
                previous.markPrice === null
                  ? null
                  : stable.markPrice === null
                    ? null
                    : stable.markPrice - previous.markPrice,
              oraclePrice: stable.oraclePrice,
              previousOraclePrice: previous.oraclePrice,
              oraclePriceDelta: null,
              openInterest: stable.openInterest,
              previousOpenInterest: previous.openInterest,
              openInterestDelta: null,
              currentFundingRate: stable.currentFundingRate,
              previousFundingRate: previous.currentFundingRate,
              fundingRateDelta: null,
              dayVolumeUsd: stable.dayVolumeUsd,
              previousDayVolumeUsd: previous.dayVolumeUsd,
              dayVolumeUsdDelta: null,
              mid: stable.mid,
              previousMid: previous.mid,
              midDelta: null,
            } satisfies PhoenixMarketDataChange);

      return {
        row: stable,
        change,
      };
    });
  }

  private handleBackgroundError(error: unknown): void {
    this.config.onBackgroundError?.(error);
  }
}

export const createPhoenixMarketData = (
  config: PhoenixMarketDataConfig
): PhoenixMarketData => new PhoenixMarketDataImpl(config);
