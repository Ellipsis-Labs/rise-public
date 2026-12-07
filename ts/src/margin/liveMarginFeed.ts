import type { ExchangeSnapshotView } from "@/api/exchange/types";
import type { LatestMarketsStatsResponse } from "@/api/markets/types";
import { createPhoenixExchangeCacheStore } from "@/exchange-cache/store";
import {
  liveStreamConnectionOf,
  streamConnectionOf,
} from "@/internal/_streamConnection";
import { createPhoenixTraderStateManager } from "@/trader-state/manager";
import type {
  PhoenixTraderStateResource,
  PhoenixTraderStateSnapshotApi,
} from "@/trader-state/types";
import type { ExchangePort } from "@/ws/adapters/exchange/ports";
import type { MarketStatsV2Update } from "@/ws/adapters/market-stats-v2";
import type { MarketStatsV2Port } from "@/ws/adapters/market-stats-v2/ports";
import type { SpotCollateralStatsPort } from "@/ws/adapters/spot-collateral-stats/ports";
import type { TraderStatePort } from "@/ws/adapters/trader-state/ports";
import type { TransportAwareAsyncIterable } from "@/ws/adapters/_utils";
import {
  marginCalculatorFromNormalized,
  spotCollateralBalancesFromInputs,
  type MarginCalculator,
  type MarketParamsBySymbol,
} from "./compute";
import {
  createExchangeMarginClient,
  latestMarketStatsPriceSource,
  marketSummaryFromExchangeMarket,
} from "./exchangeMarginSource";
import type { SubaccountLiquidationPricesResult } from "./liquidation";
import {
  evaluateSubaccountSpotCollateral,
  type SubaccountSpotCollateralValuation,
} from "./spotCollateral";
import {
  MarginMarketParamsStore,
  type MarginMarketParamsSnapshot,
} from "./marketParamsStore";
import {
  normalizeMarketParams,
  type NormalizedMarketParamsBySymbol,
} from "./normalize";
import type {
  MarginCalculationOptions,
  MarginPositionState,
  SpotCollateralParams,
  SubaccountMarginInputs,
  SubaccountMarginResult,
} from "./types";

/**
 * The WebSocket streams the feed reads. `createPhoenixClient(...).streams`
 * provides all four.
 */
export interface MulticollateralMarginFeedStreams {
  traderState: TraderStatePort;
  marketStatsV2: MarketStatsV2Port;
  spotCollateralStats?: SpotCollateralStatsPort;
  exchange?: ExchangePort;
}

interface MulticollateralMarginFeedCommonOptions {
  authority: string;
  traderPdaIndex?: number;
  /**
   * Apply the `exchange` stream's spot collateral registry (risk config and
   * new assets) to the params store. Defaults to `true` when the streams
   * include `exchange`.
   */
  useExchangeStream?: boolean;
  /** Apply `spotCollateralStats` balances and standalone oracle prices.
   * Defaults to `true` when the streams include `spotCollateralStats`. */
  useSpotCollateralStatsStream?: boolean;
  /** Passed to every margin calculation, e.g. order leverage limits. */
  marginOptions?: MarginCalculationOptions;
  /** Stream and refresh failures. Streams keep running after an error. */
  onError?: (error: unknown) => void;
  /**
   * Delay before resubscribing a stream that failed or ended, doubling per
   * consecutive failure up to `maxDelayMs`. Defaults: 500 ms, 30 s.
   */
  streamRetry?: { initialDelayMs?: number; maxDelayMs?: number };
}

/** Feed inputs wired by hand, for custom or RPC-backed params stores. */
export interface ConnectMulticollateralMarginFeedStoreOptions extends MulticollateralMarginFeedCommonOptions {
  ws: MulticollateralMarginFeedStreams;
  /** Bootstraps trader state before the stream takes over, e.g.
   * `client.api.traders()`. */
  traderStateApi: PhoenixTraderStateSnapshotApi;
  /**
   * Market and spot collateral params. The feed starts its first `refresh()`
   * and applies stream updates to it; its listeners see every change.
   */
  paramsStore: MarginMarketParamsStore;
  client?: never;
}

/** The parts of a `PhoenixClient` the feed reads. */
export interface MulticollateralMarginFeedClient {
  /** `undefined` when the client was created with `ws: false`. */
  streams?: MulticollateralMarginFeedStreams;
  exchange: {
    ready(): Promise<Readonly<ExchangeSnapshotView>>;
    snapshot?(): Readonly<ExchangeSnapshotView>;
  };
  api: {
    markets(): {
      getLatestMarketsStats(): Promise<LatestMarketsStatsResponse>;
    };
    traders(): PhoenixTraderStateSnapshotApi;
  };
}

/**
 * Feed inputs taken from a `PhoenixClient`: its streams, the trader state
 * snapshot API, and a params store built from its exchange metadata and
 * latest market stats.
 */
export interface ConnectMulticollateralMarginFeedClientOptions extends MulticollateralMarginFeedCommonOptions {
  client: MulticollateralMarginFeedClient;
  ws?: never;
  traderStateApi?: never;
  paramsStore?: never;
}

export type ConnectMulticollateralMarginFeedOptions =
  | ConnectMulticollateralMarginFeedStoreOptions
  | ConnectMulticollateralMarginFeedClientOptions;

/** Options for `PhoenixClient.connectMulticollateralMarginFeed`. */
export type PhoenixClientMulticollateralMarginFeedOptions = Omit<
  ConnectMulticollateralMarginFeedClientOptions,
  "client"
>;

/** A price, registry, or trader state stream the feed reads. */
export type MulticollateralMarginFeedStream =
  "marketStatsV2" | "spotCollateralStats" | "exchange" | "traderState";

export type MulticollateralMarginFeedUpdateSource =
  "params" | "traderState" | "health";

export interface MulticollateralMarginFeed {
  /** Resolves once market params and the trader snapshot have loaded. */
  ready(): Promise<void>;
  /** Subaccount indices present in trader state, `0` (cross) first. */
  subaccountIndices(): readonly number[];
  /**
   * Margin for one subaccount (`0` cross, `1..=255` isolated), or `null`
   * before both inputs load or when the subaccount does not exist. Throws when
   * the subaccount cannot be valued, for example a position in a market
   * without a price.
   */
  getSubaccountMargin(subaccountIndex: number): SubaccountMarginResult | null;
  /** Margin for every subaccount, in `subaccountIndices()` order. */
  getAllSubaccountMargins(): SubaccountMarginResult[];
  /** Liquidation prices for one subaccount's positions, or `null` as for
   * `getSubaccountMargin`. */
  getSubaccountLiquidationPrices(
    subaccountIndex: number
  ): SubaccountLiquidationPricesResult | null;
  /**
   * Every spot asset one subaccount holds, valued at the latest params, with
   * the assets that do not count toward margin reported rather than dropped.
   * `null` as for `getSubaccountMargin`.
   */
  getSubaccountSpotCollateralValuation(
    subaccountIndex: number
  ): SubaccountSpotCollateralValuation | null;
  /** Calculator over the latest params, or `null` before they load. */
  calculator(): MarginCalculator | null;
  /** The latest market and spot collateral params, or `null` before they
   * load. */
  params(): MarginMarketParamsSnapshot | null;
  readonly traderState: PhoenixTraderStateResource;
  /**
   * `true` once every stream the feed reads has delivered a baseline, and
   * until one fails, ends, loses its socket, or (for `exchange`) loses its
   * sequence. `traderState` counts as healthy only while its status is
   * `live`. Margins computed while unhealthy may use stale prices, params,
   * or balances.
   */
  isHealthy(): boolean;
  /** Streams that have not delivered a baseline since they (re)connected. */
  unhealthyStreams(): readonly MulticollateralMarginFeedStream[];
  /** Called after any input changes; read margins from the feed inside it. */
  onUpdate(
    listener: (source: MulticollateralMarginFeedUpdateSource) => void
  ): () => void;
  close(): void;
}

const DEFAULT_RETRY_INITIAL_DELAY_MS = 500;
const DEFAULT_RETRY_MAX_DELAY_MS = 30_000;
const STOP_WAITING: unique symbol = Symbol("stopWaiting");

const sleep = (ms: number, signal: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });

/** Exchange delta ops that change the market list or its margin params. */
const MARKET_OP_KINDS = new Set([
  "marketAdded",
  "marketDeleted",
  "marketClosed",
  "marketTombstoned",
  "marketParameterUpdated",
]);

const sameSpotOraclePriceParams = (
  left: SpotCollateralParams["oraclePrice"],
  right: SpotCollateralParams["oraclePrice"]
): boolean =>
  left === right ||
  (left !== undefined &&
    right !== undefined &&
    left.ticks === right.ticks &&
    left.tickSize === right.tickSize &&
    left.baseLotDecimals === right.baseLotDecimals);

/** Equal apart from `currGlobalBalance`, which margin does not read. */
const sameMarginSpotCollaterals = (
  left: readonly SpotCollateralParams[],
  right: readonly SpotCollateralParams[]
): boolean =>
  left === right ||
  (left.length === right.length &&
    left.every((a, i) => {
      const b = right[i];
      return (
        a === b ||
        (a.assetIndex === b.assetIndex &&
          a.symbol === b.symbol &&
          a.perpSymbol === b.perpSymbol &&
          sameSpotOraclePriceParams(a.oraclePrice, b.oraclePrice) &&
          a.decimals === b.decimals &&
          a.maxPerTraderBalance === b.maxPerTraderBalance &&
          a.maxGlobalBalance === b.maxGlobalBalance &&
          a.minMarginDiscountBps === b.minMarginDiscountBps &&
          a.maxMarginDiscountBps === b.maxMarginDiscountBps)
      );
    }));

const changedMarketSymbols = (
  previous: MarketParamsBySymbol,
  next: MarketParamsBySymbol
): Set<string> => {
  const changed = new Set<string>();
  for (const [symbol, params] of Object.entries(next)) {
    if (previous[symbol] !== params) changed.add(symbol);
  }
  for (const symbol of Object.keys(previous)) {
    if (!Object.hasOwn(next, symbol)) changed.add(symbol);
  }
  return changed;
};

/**
 * Normalized `next` params, reusing the entry normalized from `previous` for
 * each market whose params object is unchanged, so a price tick on one market
 * normalizes one market.
 */
const normalizeReusing = (
  next: MarketParamsBySymbol,
  previous: MarketParamsBySymbol | undefined,
  previousNormalized: NormalizedMarketParamsBySymbol
): NormalizedMarketParamsBySymbol => {
  const normalized: NormalizedMarketParamsBySymbol = {};
  for (const [key, params] of Object.entries(next)) {
    if (Object.hasOwn(normalized, params.symbol)) {
      throw new Error(`Duplicate market params for symbol ${params.symbol}`);
    }
    const reused =
      previous?.[key] === params &&
      Object.hasOwn(previousNormalized, params.symbol)
        ? previousNormalized[params.symbol]
        : undefined;
    normalized[params.symbol] = reused ?? normalizeMarketParams(params);
  }
  return normalized;
};

/** A market's cumulative funding accumulator from a stats update, if valid. */
const parseCumulativeFunding = (
  raw: string | null | undefined
): bigint | undefined => {
  if (raw === null || raw === undefined) return undefined;
  try {
    return BigInt(raw);
  } catch {
    return undefined;
  }
};

/**
 * The market funding accumulator current when trader state reported a
 * position row. Unsettled funding moves from the row's value by the
 * accumulator's change since then.
 */
interface FundingAnchor {
  position: MarginPositionState;
  cumulativeFunding: bigint;
}

/** Whether two position rows carry the same funding-relevant values. */
const samePositionRow = (
  left: MarginPositionState,
  right: MarginPositionState
): boolean =>
  left === right ||
  (left.basePositionLots === right.basePositionLots &&
    left.virtualQuotePositionLots === right.virtualQuotePositionLots &&
    left.unsettledFundingQuoteLots === right.unsettledFundingQuoteLots &&
    left.accumulatedFundingQuoteLots === right.accumulatedFundingQuoteLots);

const isTransportAware = <T>(
  stream: AsyncIterable<T>
): stream is TransportAwareAsyncIterable<T> =>
  typeof (stream as Partial<TransportAwareAsyncIterable<T>>)
    .onTransportDisconnect === "function";

/** Whether a subaccount's margin reads any market in `symbols`. */
const inputsReadMarkets = (
  inputs: SubaccountMarginInputs,
  symbols: ReadonlySet<string>,
  spotCollateralParams: readonly SpotCollateralParams[]
): boolean => {
  if (inputs.markets.some((market) => symbols.has(market.symbol))) {
    return true;
  }
  if (
    inputs.spotCollaterals?.some((spot) =>
      symbols.has(spot.pricingMarketSymbol ?? spot.symbol)
    )
  ) {
    return true;
  }
  const balances = spotCollateralBalancesFromInputs(inputs);
  return spotCollateralParams.some(
    (spot) =>
      spot.perpSymbol !== undefined &&
      symbols.has(spot.perpSymbol) &&
      balances[String(spot.assetIndex)] !== undefined
  );
};

const inputsFromClient = (
  client: MulticollateralMarginFeedClient
): Pick<
  ConnectMulticollateralMarginFeedStoreOptions,
  "ws" | "traderStateApi" | "paramsStore"
> => {
  if (!client.streams) {
    throw new Error(
      "connectMulticollateralMarginFeed needs the client's WebSocket streams, " +
        "but they are disabled (ws: false). Enable them, or pass ws, " +
        "traderStateApi, and paramsStore instead of client."
    );
  }
  return {
    ws: client.streams,
    traderStateApi: client.api.traders(),
    // Stream updates keep the params current, so the first load never expires.
    paramsStore: new MarginMarketParamsStore({
      client: createExchangeMarginClient(client.exchange),
      priceSource: latestMarketStatsPriceSource(client.api.markets()),
      ttlMs: Number.POSITIVE_INFINITY,
    }),
  };
};

/**
 * Live cross and isolated margin for every subaccount of one trader PDA.
 *
 * Wires up to four streams into one calculation:
 * - `traderState`: balances (USDC and spot), positions, and orders for every
 *   subaccount `0..=255`;
 * - `marketStatsV2`, unfiltered: perp mark prices for every market, and
 *   oracle (index) prices that value perp-linked spot collateral such as SOL;
 * - `spotCollateralStats`: exchange-wide spot balances, which bound deposit
 *   headroom (the margin discount uses each trader's own balance), and
 *   standalone oracle prices;
 * - `exchange`: the spot collateral registry and its risk config.
 *
 * Without `exchange`, the registry comes from `paramsStore`'s HTTP refresh or
 * from `spotCollateralParamsFromOnChain` applied through
 * `paramsStore.updateSpotCollaterals`.
 *
 * Pass `client` (a `PhoenixClient` with streams enabled) instead of `ws`,
 * `traderStateApi`, and `paramsStore` to build them from the client, or call
 * `client.connectMulticollateralMarginFeed({ authority })`.
 */
export const connectMulticollateralMarginFeed = (
  options: ConnectMulticollateralMarginFeedOptions
): MulticollateralMarginFeed => {
  const { ws, traderStateApi, paramsStore } =
    options.client === undefined ? options : inputsFromClient(options.client);
  const { authority, traderPdaIndex = 0, marginOptions } = options;
  const onError = options.onError ?? (() => undefined);
  const retryInitialDelayMs =
    options.streamRetry?.initialDelayMs ?? DEFAULT_RETRY_INITIAL_DELAY_MS;
  const retryMaxDelayMs =
    options.streamRetry?.maxDelayMs ?? DEFAULT_RETRY_MAX_DELAY_MS;
  const abort = new AbortController();
  const listeners = new Set<
    (source: MulticollateralMarginFeedUpdateSource) => void
  >();

  let calculator: MarginCalculator | null = null;
  let params: MarginMarketParamsSnapshot | null = null;
  let normalizedMarkets: NormalizedMarketParamsBySymbol = {};
  let marginCache = new Map<number, SubaccountMarginResult>();
  const emit = (source: MulticollateralMarginFeedUpdateSource): void => {
    for (const listener of listeners) {
      listener(source);
    }
  };
  const notify = (source: MulticollateralMarginFeedUpdateSource): void => {
    marginCache = new Map();
    emit(source);
  };

  // Each market's funding accumulator from `marketStatsV2`, and per
  // subaccount and market, the accumulator when trader state reported the
  // position's unsettled funding.
  const cumulativeFunding = new Map<string, bigint>();
  let fundingAnchors = new Map<number, Map<string, FundingAnchor>>();
  // Assigned once trader state is created below.
  let rawInputsFor: (
    subaccountIndex: number
  ) => SubaccountMarginInputs | null = () => null;
  let traderSubaccountIndices: () => Iterable<number> = () => [];

  /**
   * Anchor every position row not yet anchored to its market's current
   * accumulator, keeping anchors of rows trader state has not changed.
   */
  const anchorFunding = (): void => {
    const next = new Map<number, Map<string, FundingAnchor>>();
    for (const subaccountIndex of traderSubaccountIndices()) {
      const inputs = rawInputsFor(subaccountIndex);
      if (!inputs) continue;
      const previous = fundingAnchors.get(subaccountIndex);
      const anchors = new Map<string, FundingAnchor>();
      for (const market of inputs.markets) {
        if (!market.position) continue;
        const kept = previous?.get(market.symbol);
        if (kept && samePositionRow(kept.position, market.position)) {
          anchors.set(market.symbol, { ...kept, position: market.position });
          continue;
        }
        const current = cumulativeFunding.get(market.symbol);
        if (current !== undefined) {
          anchors.set(market.symbol, {
            position: market.position,
            cumulativeFunding: current,
          });
        }
      }
      if (anchors.size > 0) next.set(subaccountIndex, anchors);
    }
    fundingAnchors = next;
  };

  /** Trader state inputs with unsettled funding moved by market funding
   * since each position row was reported. */
  const fundedInputs = (
    inputs: SubaccountMarginInputs
  ): SubaccountMarginInputs => {
    const anchors = fundingAnchors.get(inputs.subaccountIndex);
    if (!anchors) return inputs;
    let changed = false;
    const markets = inputs.markets.map((market) => {
      const position = market.position;
      const anchor = position ? anchors.get(market.symbol) : undefined;
      const current = cumulativeFunding.get(market.symbol);
      if (!position || !anchor || current === undefined) return market;
      const delta = current - anchor.cumulativeFunding;
      if (delta === 0n) return market;
      changed = true;
      return {
        ...market,
        position: {
          ...position,
          unsettledFundingQuoteLots: (
            BigInt(position.unsettledFundingQuoteLots) -
            delta * BigInt(position.basePositionLots)
          ).toString(),
        },
      };
    });
    return changed ? { ...inputs, markets } : inputs;
  };

  /**
   * Apply the accumulators a stats batch carries. Returns whether any held
   * position's funding moved, dropping the margins cached for it.
   */
  const applyCumulativeFunding = (update: MarketStatsV2Update): boolean => {
    const changed = new Set<string>();
    for (const { symbol, stats } of update.stats) {
      const next = parseCumulativeFunding(
        stats.cumulativeFundingQuoteLotsPerBaseLot
      );
      if (next === undefined || cumulativeFunding.get(symbol) === next) {
        continue;
      }
      cumulativeFunding.set(symbol, next);
      changed.add(symbol);
    }
    if (changed.size === 0) return false;
    anchorFunding();
    let moved = false;
    for (const [subaccountIndex, anchors] of fundingAnchors) {
      if ([...anchors.keys()].some((symbol) => changed.has(symbol))) {
        marginCache.delete(subaccountIndex);
        moved = true;
      }
    }
    return moved;
  };

  const streamHealth = new Map<MulticollateralMarginFeedStream, boolean>();
  const setStreamHealth = (
    stream: MulticollateralMarginFeedStream,
    healthy: boolean
  ): void => {
    if (streamHealth.get(stream) === healthy) return;
    streamHealth.set(stream, healthy);
    emit("health");
  };

  /**
   * Consume a stream until `signal` aborts, resubscribing with backoff after
   * it fails or ends. `apply` returns whether the value is a fresh baseline,
   * which marks the stream healthy; a failure, end, or dropped socket marks
   * it unhealthy. After a dropped socket only a baseline from a later
   * connection restores health, not one the old socket already queued. A
   * stream that cannot report its live connection is reopened on a drop
   * instead, since its queued frames cannot be told apart.
   */
  const runStream = async <T>(
    stream: MulticollateralMarginFeedStream,
    signal: AbortSignal,
    open: (signal: AbortSignal) => AsyncIterable<T>,
    apply: (value: T) => boolean
  ): Promise<void> => {
    if (!streamHealth.has(stream)) streamHealth.set(stream, false);
    let failures = 0;
    while (!signal.aborted) {
      let failure: unknown;
      let removeDisconnectListener: (() => void) | undefined;
      const iteration = new AbortController();
      // Stops waiting on the old iterator, which may never yield again after
      // its transport dropped. Each read registers its own canceller, so no
      // handler outlives the frame it waits for.
      let stopRequested = false;
      let cancelPendingRead: (() => void) | null = null;
      const abortIteration = (): void => {
        stopRequested = true;
        cancelPendingRead?.();
        cancelPendingRead = null;
        iteration.abort();
      };
      signal.addEventListener("abort", abortIteration, { once: true });
      let reopen = false;
      let iterator: AsyncIterator<T> | undefined;
      let finished = false;
      try {
        const values = open(iteration.signal);
        // The first connection whose baselines restore health.
        let freshConnection = 0;
        if (isTransportAware(values)) {
          removeDisconnectListener = values.onTransportDisconnect?.(() => {
            if (signal.aborted) return;
            setStreamHealth(stream, false);
            const live = liveStreamConnectionOf(values);
            if (live === undefined) {
              reopen = true;
              abortIteration();
            } else {
              freshConnection = Math.max(freshConnection, live + 1);
            }
          });
        }
        const reader = values[Symbol.asyncIterator]();
        iterator = reader;
        const read = (): Promise<IteratorResult<T> | typeof STOP_WAITING> =>
          new Promise((resolve) => {
            if (stopRequested) {
              resolve(STOP_WAITING);
              return;
            }
            const cancel = (): void => resolve(STOP_WAITING);
            cancelPendingRead = cancel;
            const settle = (): void => {
              if (cancelPendingRead === cancel) cancelPendingRead = null;
            };
            // A late settlement from an abandoned iterator is ignored.
            const pending = reader.next();
            pending.then(
              (result) => {
                settle();
                resolve(result);
              },
              () => {
                settle();
                // Adopts the rejection with its original reason.
                resolve(pending);
              }
            );
          });
        for (;;) {
          const next = await read();
          if (next === STOP_WAITING) break;
          if (next.done) {
            finished = true;
            break;
          }
          const value = next.value;
          if (signal.aborted) return;
          if (reopen) break;
          let baseline = false;
          try {
            baseline = apply(value);
          } catch (error) {
            onError(error);
          }
          const connection = streamConnectionOf(value);
          if (
            baseline &&
            (connection === undefined || connection >= freshConnection)
          ) {
            failures = 0;
            setStreamHealth(stream, true);
          }
        }
        failure = new Error(`${stream} stream ended`);
      } catch (error) {
        finished = true;
        failure = error;
      } finally {
        if (iterator && !finished) {
          // Best effort: a silent iterator may never settle `return()`.
          const abandoned = iterator;
          void Promise.resolve()
            .then(() => abandoned.return?.())
            .catch(() => undefined);
        }
        removeDisconnectListener?.();
        signal.removeEventListener("abort", abortIteration);
      }
      if (signal.aborted) return;
      if (reopen) continue;
      onError(failure);
      setStreamHealth(stream, false);
      const delayMs = Math.min(
        retryMaxDelayMs,
        retryInitialDelayMs * 2 ** Math.min(failures, 30)
      );
      failures += 1;
      await sleep(delayMs, signal);
    }
  };

  let paramsApplied = 0;
  const applyParams = (snapshot: MarginMarketParamsSnapshot): void => {
    paramsApplied += 1;
    const previous = params;
    params = snapshot;
    const sameSpotCollaterals =
      previous !== null &&
      sameMarginSpotCollaterals(
        previous.spotCollaterals,
        snapshot.spotCollaterals
      );
    if (
      calculator &&
      sameSpotCollaterals &&
      previous.paramsBySymbol === snapshot.paramsBySymbol
    ) {
      // Only exchange-wide balances changed; margin does not read them.
      emit("params");
      return;
    }
    normalizedMarkets = normalizeReusing(
      snapshot.paramsBySymbol,
      previous?.paramsBySymbol,
      normalizedMarkets
    );
    calculator = marginCalculatorFromNormalized(
      normalizedMarkets,
      snapshot.spotCollaterals
    );
    if (!sameSpotCollaterals) {
      notify("params");
      return;
    }
    // Keep cached margins that read none of the repriced markets.
    const changed = changedMarketSymbols(
      previous.paramsBySymbol,
      snapshot.paramsBySymbol
    );
    const spotParams = [
      ...snapshot.spotCollaterals,
      ...(marginOptions?.spotCollateralParams ?? []),
    ];
    for (const subaccountIndex of [...marginCache.keys()]) {
      const inputs = inputsFor(subaccountIndex);
      if (!inputs || inputsReadMarkets(inputs, changed, spotParams)) {
        marginCache.delete(subaccountIndex);
      }
    }
    emit("params");
  };
  const unsubscribeParams = paramsStore.subscribe(applyParams);
  void runStream(
    "marketStatsV2",
    abort.signal,
    (signal) => ws.marketStatsV2(undefined, signal),
    (update) => {
      const markPrices: Record<string, number> = {};
      const indexPrices: Record<string, number> = {};
      for (const { symbol, stats } of update.stats) {
        markPrices[symbol] = stats.markPrice;
        indexPrices[symbol] = stats.oraclePrice;
      }
      // Funding can move with prices unchanged, which the params store
      // treats as a no-op.
      const fundingMoved = applyCumulativeFunding(update);
      const applied = paramsApplied;
      paramsStore.updatePrices(markPrices, indexPrices);
      if (fundingMoved && paramsApplied === applied) emit("params");
      return true;
    }
  );

  const traderStateManager = createPhoenixTraderStateManager({
    api: traderStateApi,
    traderState: ws.traderState,
    onBackgroundError: onError,
  });
  const traderState = traderStateManager.resource({
    authority,
    traderPdaIndex,
  });
  const traderStateLive = (): boolean => traderState.status().health === "live";
  rawInputsFor = (subaccountIndex) =>
    traderState.subaccount(subaccountIndex)?.marginInputs ?? null;
  traderSubaccountIndices = () => traderState.subaccountIndices();
  const unsubscribeTraderState = traderState.subscribe((state, previous) => {
    if (state.marginInputs !== previous.marginInputs) {
      anchorFunding();
      // Trader state keeps the inputs object of each subaccount a delta does
      // not touch, so only changed subaccounts lose their cached margin.
      const before = new Map(
        previous.marginInputs?.subaccounts.map((inputs) => [
          inputs.subaccountIndex,
          inputs,
        ])
      );
      const after = new Map(
        state.marginInputs?.subaccounts.map((inputs) => [
          inputs.subaccountIndex,
          inputs,
        ])
      );
      for (const subaccountIndex of [...marginCache.keys()]) {
        const inputs = after.get(subaccountIndex);
        if (inputs === undefined || before.get(subaccountIndex) !== inputs) {
          marginCache.delete(subaccountIndex);
        }
      }
      emit("traderState");
    }
    if (
      (state.status.health === "live") !==
      (previous.status.health === "live")
    ) {
      emit("health");
    }
  });
  const releaseTraderState = traderState.retain();

  if (
    ws.spotCollateralStats &&
    (options.useSpotCollateralStatsStream ?? true)
  ) {
    const spotCollateralStats = ws.spotCollateralStats;
    void runStream(
      "spotCollateralStats",
      abort.signal,
      (signal) => spotCollateralStats(signal),
      (update) => {
        paramsStore.updateSpotCollateralStats(update);
        return true;
      }
    );
  }

  if (ws.exchange && (options.useExchangeStream ?? true)) {
    const exchange = ws.exchange;
    const exchangeCache = createPhoenixExchangeCacheStore();
    let stream: ReturnType<typeof exchange> | null = null;
    // One refresh per gap: later deltas fail the same way until the
    // resubscribed stream's snapshot arrives.
    let refreshPending = false;
    void runStream(
      "exchange",
      abort.signal,
      (signal) => {
        refreshPending = false;
        stream = exchange(signal);
        return stream;
      },
      (message) => {
        try {
          exchangeCache.applyMessage(message);
        } catch (error) {
          // A gap (or a delta before the first snapshot) needs a fresh
          // snapshot; the stream resubscribes and the next one resyncs.
          if (!refreshPending) {
            refreshPending = true;
            setStreamHealth("exchange", false);
            stream?.refresh();
            onError(error);
          }
          return false;
        }
        const isSnapshot = message.messageType === "snapshot";
        if (isSnapshot) {
          refreshPending = false;
        }
        const ops = isSnapshot ? [] : message.ops;
        const snapshot = exchangeCache.snapshot();
        if (isSnapshot || ops.some((op) => MARKET_OP_KINDS.has(op.kind))) {
          paramsStore.updateMarkets(
            snapshot.markets.map(marketSummaryFromExchangeMarket)
          );
        }
        // Only snapshots and registry deltas carry registry changes. Other
        // deltas rebuild the cached registry from the last snapshot, which
        // would roll back newer `spotCollateralStats` balances and prices.
        if (
          (isSnapshot ||
            ops.some((op) => op.kind === "spotCollateralsUpdated")) &&
          snapshot.spotCollaterals !== undefined
        ) {
          paramsStore.updateSpotCollaterals({
            slot: snapshot.slot,
            assets: [...snapshot.spotCollaterals],
          });
        }
        return isSnapshot;
      }
    );
  }

  const paramsReady = paramsStore.refresh().then(
    () => undefined,
    (error: unknown) => {
      onError(error);
      throw error;
    }
  );
  // `ready()` surfaces the failure; avoid an unhandled rejection otherwise.
  paramsReady.catch(() => undefined);

  const inputsFor = (
    subaccountIndex: number
  ): SubaccountMarginInputs | null => {
    const inputs = rawInputsFor(subaccountIndex);
    return inputs ? fundedInputs(inputs) : null;
  };

  const getSubaccountMargin = (
    subaccountIndex: number
  ): SubaccountMarginResult | null => {
    const cached = marginCache.get(subaccountIndex);
    if (cached) return cached;
    const inputs = inputsFor(subaccountIndex);
    if (!calculator || !inputs) return null;
    const result = calculator.computeSubaccountMarginFromInputs(
      inputs,
      marginOptions
    );
    marginCache.set(subaccountIndex, result);
    return result;
  };

  const subaccountIndices = (): readonly number[] =>
    [...traderState.subaccountIndices()].sort((a, b) => a - b);

  return {
    ready: async () => {
      await Promise.all([paramsReady, traderState.ready()]);
    },
    subaccountIndices,
    getSubaccountMargin,
    getAllSubaccountMargins: () =>
      subaccountIndices().flatMap((index) => {
        const margin = getSubaccountMargin(index);
        return margin ? [margin] : [];
      }),
    getSubaccountLiquidationPrices: (subaccountIndex) => {
      const inputs = inputsFor(subaccountIndex);
      if (!calculator || !inputs) return null;
      return calculator.computeSubaccountLiquidationPricesFromInputs(inputs);
    },
    getSubaccountSpotCollateralValuation: (subaccountIndex) => {
      const inputs = rawInputsFor(subaccountIndex);
      if (!params || !inputs) return null;
      return evaluateSubaccountSpotCollateral({
        subaccount: inputs,
        // The calculator uses `spotCollateralParams` in place of the
        // snapshot's spot collateral, so the valuation does too.
        spotCollaterals:
          marginOptions?.spotCollateralParams ?? params.spotCollaterals,
        paramsBySymbol: params.paramsBySymbol,
        registry: paramsStore.spotCollateralRegistry(),
        disabledOracleAssetIndices: paramsStore.disabledOracleAssetIndices(),
      });
    },
    calculator: () => calculator,
    params: () => params,
    isHealthy: () =>
      traderStateLive() && [...streamHealth.values()].every(Boolean),
    unhealthyStreams: () => [
      ...[...streamHealth].flatMap(([stream, healthy]) =>
        healthy ? [] : [stream]
      ),
      ...(traderStateLive() ? [] : ["traderState" as const]),
    ],
    traderState,
    onUpdate: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    close: () => {
      abort.abort();
      listeners.clear();
      unsubscribeParams();
      unsubscribeTraderState();
      releaseTraderState();
      traderStateManager.close();
    },
  };
};
