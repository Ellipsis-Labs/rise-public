import {
  fetchCollateralSwapPlan,
  type CollateralSwapPlanRequest,
  type CollateralSwapPlan,
  type AttestedCollateralSwapPlan,
  type AttestedCollateralSwapPlanRequest,
} from "./swapPlan";
import {
  BuildSwapTransactionRequestSchema,
  BuildSwapTransactionResponseSchema,
  SwapTransactionVersionSchema,
  type BuildSwapTransactionRequest,
  type BuildSwapTransactionResponse,
  type SwapTransactionVersion,
} from "./swap";
import type { HttpTransport } from "@/http/transport";
import { get, post } from "@/http/transport";
import type { ParamValue, RequestSignalOptions } from "@/http/transport";
import { withRequestSignal } from "@/api/utils/requestOptions";
import type {
  CollateralAssetsResponse,
  CollateralEventCategory,
  CollateralEventV2,
  CollateralHistoryRequest,
  CollateralHistoryResponse,
  CollateralHistoryV2Request,
  CollateralHistoryV2Response,
  CollateralTotalsResponse,
} from "./types";
import {
  CollateralAssetsResponseSchema,
  CollateralHistoryResponseSchema,
  CollateralHistoryV2ResponseSchema,
  CollateralTotalsResponseSchema,
} from "./types";

const buildCollateralHistoryQuery = (
  request?: CollateralHistoryRequest
): Record<string, ParamValue> | undefined => {
  if (!request) return undefined;

  const params: Record<string, ParamValue> = {};

  if (request.pdaIndex !== undefined) params.pdaIndex = request.pdaIndex;
  if (request.limit !== undefined) params.limit = request.limit;
  if (request.nextCursor) params.nextCursor = request.nextCursor;
  if (request.prevCursor) params.prevCursor = request.prevCursor;
  if (request.cursor) params.cursor = request.cursor;

  return Object.keys(params).length > 0 ? params : undefined;
};

/** Pacing and cancellation for the auto-paginating collateral history helpers. */
export interface CollateralHistoryPacingOptions {
  /** Base wait between page requests, in milliseconds. Defaults to 100. */
  pageDelayMs?: number;
  /**
   * Upper bound of a uniformly random extra wait added to `pageDelayMs`, in
   * milliseconds. Defaults to 50.
   */
  pageJitterMs?: number;
  /**
   * Cancels the scan: aborts the page request in flight and any wait between
   * pages, and rejects before another page is requested.
   */
  signal?: AbortSignal;
}

/** Options for the auto-paginating collateral history V2 helpers. */
export interface CollateralHistoryV2PaginationOptions extends CollateralHistoryPacingOptions {
  /** Events per request. Defaults to 1000. */
  pageSize?: number;
  /** Stop after this many pages. Unbounded by default. */
  maxPages?: number;
  /** Keep only events for this trader subaccount (`0` is cross margin). */
  subaccountIndex?: number;
  /** Keep only events for this collateral asset. */
  assetIndex?: number;
  /** Keep only events in these categories. */
  category?: CollateralEventCategory | readonly CollateralEventCategory[];
}

const DEFAULT_HISTORY_PAGE_SIZE = 1000;
const DEFAULT_HISTORY_PAGE_DELAY_MS = 100;
const DEFAULT_HISTORY_PAGE_JITTER_MS = 50;

const abortError = (signal: AbortSignal): Error => {
  if (signal.reason instanceof Error) return signal.reason;
  const error = new Error(
    typeof signal.reason === "string"
      ? signal.reason
      : "The operation was aborted"
  );
  error.name = "AbortError";
  return error;
};

const throwIfAborted = (signal: AbortSignal | undefined): void => {
  if (signal?.aborted) throw abortError(signal);
};

const nonNegativeMs = (name: string, value: number): number => {
  if (!Number.isFinite(value) || value < 0) {
    throw new Error(`${name} must be a finite number >= 0, got ${value}`);
  }
  return value;
};

/**
 * Validates pacing options up front and returns a function that waits between
 * two page requests. The wait rejects as soon as `signal` aborts.
 */
const historyPageWaiter = (
  options: CollateralHistoryPacingOptions
): (() => Promise<void>) => {
  const delayMs = nonNegativeMs(
    "pageDelayMs",
    options.pageDelayMs ?? DEFAULT_HISTORY_PAGE_DELAY_MS
  );
  const jitterMs = nonNegativeMs(
    "pageJitterMs",
    options.pageJitterMs ?? DEFAULT_HISTORY_PAGE_JITTER_MS
  );
  const { signal } = options;
  return async () => {
    throwIfAborted(signal);
    const waitMs = delayMs + Math.random() * jitterMs;
    if (waitMs <= 0) return;
    await new Promise<void>((resolve, reject) => {
      let onAbort: (() => void) | undefined;
      const timer = setTimeout(() => {
        if (onAbort) signal?.removeEventListener("abort", onAbort);
        resolve();
      }, waitMs);
      if (signal) {
        onAbort = () => {
          clearTimeout(timer);
          reject(abortError(signal));
        };
        signal.addEventListener("abort", onAbort, { once: true });
      }
    });
  };
};

/**
 * Follows `nextCursor` until the server reports no more pages or `maxPages`
 * pages have been fetched, waiting between pages but never after the last.
 */
const paginateHistory = async <T>(
  fetchPage: (nextCursor: string | undefined) => Promise<{
    data: T[];
    hasMore: boolean;
    nextCursor?: string | null;
  }>,
  options: CollateralHistoryPacingOptions & { maxPages?: number },
  onPage: (data: T[]) => void
): Promise<void> => {
  const waitForNextPage = historyPageWaiter(options);
  let cursor: string | undefined;
  for (let page = 0; ; page += 1) {
    throwIfAborted(options.signal);
    const response = await fetchPage(cursor);
    onPage(response.data);
    if (!response.hasMore) return;
    // Without a cursor the next request would refetch the first page forever.
    if (!response.nextCursor) {
      throw new Error(
        `Collateral history page ${page} reported more events without a nextCursor`
      );
    }
    cursor = response.nextCursor;
    if (options.maxPages !== undefined && page + 1 >= options.maxPages) return;
    await waitForNextPage();
  }
};

const collateralEventV2Filter = (
  options: CollateralHistoryV2PaginationOptions
): ((event: CollateralEventV2) => boolean) => {
  const categories =
    options.category === undefined
      ? undefined
      : new Set<CollateralEventCategory>(
          typeof options.category === "string"
            ? [options.category]
            : options.category
        );
  return (event) =>
    (options.subaccountIndex === undefined ||
      event.traderSubaccountIndex === options.subaccountIndex) &&
    (options.assetIndex === undefined ||
      event.assetIndex === options.assetIndex) &&
    (categories === undefined || categories.has(event.category));
};

const paginateCollateralHistoryV2 = async (
  fetchPage: (
    request: Pick<CollateralHistoryV2Request, "limit" | "nextCursor">
  ) => Promise<CollateralHistoryV2Response>,
  options: CollateralHistoryV2PaginationOptions
): Promise<CollateralEventV2[]> => {
  const pageSize = options.pageSize ?? DEFAULT_HISTORY_PAGE_SIZE;
  if (!Number.isInteger(pageSize) || pageSize <= 0) {
    throw new Error(`pageSize must be a positive integer, got ${pageSize}`);
  }
  const { maxPages } = options;
  if (maxPages !== undefined && (!Number.isInteger(maxPages) || maxPages < 0)) {
    throw new RangeError(
      `maxPages must be a non-negative integer, got ${maxPages}`
    );
  }
  const keep = collateralEventV2Filter(options);
  const events: CollateralEventV2[] = [];
  if (maxPages === 0) return events;
  await paginateHistory(
    (nextCursor) => fetchPage({ limit: pageSize, nextCursor }),
    options,
    (data) => {
      for (const event of data) {
        if (keep(event)) events.push(event);
      }
    }
  );
  return events;
};

/** Configuration options for `V1CollateralClient`. */
export interface V1CollateralClientConfig {
  /**
   * Default Solana transaction version for `/v1/ix/swap` requests when
   * `request.transactionVersion` is omitted (`0` or `1`). When omitted,
   * requests omit `transactionVersion` and the API defaults to `0`.
   */
  swapTransactionVersion?: SwapTransactionVersion;
}

export class V1CollateralClient {
  private readonly swapTransactionVersion?: SwapTransactionVersion;

  constructor(
    private readonly http: HttpTransport,
    config: V1CollateralClientConfig = {}
  ) {
    this.swapTransactionVersion =
      config.swapTransactionVersion === undefined
        ? undefined
        : SwapTransactionVersionSchema.parse(config.swapTransactionVersion);
  }

  private withDefaultSwapTransactionVersion<
    T extends { transactionVersion?: SwapTransactionVersion },
  >(request: T): T {
    if (
      request.transactionVersion !== undefined ||
      this.swapTransactionVersion === undefined
    ) {
      return request;
    }
    return {
      ...request,
      transactionVersion: this.swapTransactionVersion,
    };
  }

  /** Builds an unsigned transaction; the caller signs and submits it. */
  async buildSwapTransaction(
    request: BuildSwapTransactionRequest,
    options?: RequestSignalOptions
  ): Promise<BuildSwapTransactionResponse> {
    const resolved = this.withDefaultSwapTransactionVersion(request);
    return post(
      this.http,
      "/v1/ix/swap",
      BuildSwapTransactionResponseSchema,
      BuildSwapTransactionRequestSchema.parse(resolved),
      withRequestSignal(undefined, options)
    );
  }

  buildValidatedSwapTransaction(
    request: AttestedCollateralSwapPlanRequest,
    options?: RequestSignalOptions
  ): Promise<AttestedCollateralSwapPlan>;
  buildValidatedSwapTransaction(
    request: CollateralSwapPlanRequest,
    options?: RequestSignalOptions
  ): Promise<CollateralSwapPlan>;
  async buildValidatedSwapTransaction(
    request: CollateralSwapPlanRequest,
    options?: RequestSignalOptions
  ): Promise<CollateralSwapPlan> {
    return fetchCollateralSwapPlan(
      this.withDefaultSwapTransactionVersion(request),
      this.http,
      options
    );
  }

  async getAssets(
    options?: RequestSignalOptions
  ): Promise<CollateralAssetsResponse> {
    return get(
      this.http,
      "/v1/collateral/assets",
      CollateralAssetsResponseSchema,
      withRequestSignal(undefined, options)
    );
  }

  async getUserCollateralTotals(
    userPubkey: string,
    options?: RequestSignalOptions
  ): Promise<CollateralTotalsResponse> {
    return get(
      this.http,
      `/v1/users/${encodeURIComponent(userPubkey)}/collateral-totals`,
      CollateralTotalsResponseSchema,
      withRequestSignal(undefined, options)
    );
  }

  async getUserCollateralHistory(
    userPubkey: string,
    request?: Omit<CollateralHistoryRequest, "pdaIndex">,
    options?: RequestSignalOptions
  ): Promise<CollateralHistoryResponse> {
    return get(
      this.http,
      `/v1/users/${encodeURIComponent(userPubkey)}/collateral-history`,
      CollateralHistoryResponseSchema,
      withRequestSignal(
        { params: buildCollateralHistoryQuery(request) },
        options
      )
    );
  }

  async getTraderCollateralHistory(
    authority: string,
    request?: CollateralHistoryRequest,
    options?: RequestSignalOptions
  ): Promise<CollateralHistoryResponse> {
    return get(
      this.http,
      `/v1/trader/${encodeURIComponent(authority)}/collateral-history`,
      CollateralHistoryResponseSchema,
      withRequestSignal(
        { params: buildCollateralHistoryQuery(request) },
        options
      )
    );
  }

  async getTraderPdaCollateralHistory(
    traderPubkey: string,
    request?: Omit<CollateralHistoryRequest, "pdaIndex">,
    options?: RequestSignalOptions
  ): Promise<CollateralHistoryResponse> {
    return get(
      this.http,
      `/v1/traders/${encodeURIComponent(traderPubkey)}/collateral-history`,
      CollateralHistoryResponseSchema,
      withRequestSignal(
        { params: buildCollateralHistoryQuery(request) },
        options
      )
    );
  }

  /** Mixed history across quote and spot collateral assets. */
  async getUserCollateralHistoryV2(
    userPubkey: string,
    request: Omit<CollateralHistoryV2Request, "pdaIndex">,
    options?: RequestSignalOptions
  ): Promise<CollateralHistoryV2Response> {
    return get(
      this.http,
      `/v1/users/${encodeURIComponent(userPubkey)}/collateral-history-v2`,
      CollateralHistoryV2ResponseSchema,
      withRequestSignal(
        { params: buildCollateralHistoryQuery(request) },
        options
      )
    );
  }

  /** Mixed history across quote and spot collateral assets. */
  async getTraderCollateralHistoryV2(
    authority: string,
    request: CollateralHistoryV2Request,
    options?: RequestSignalOptions
  ): Promise<CollateralHistoryV2Response> {
    return get(
      this.http,
      `/v1/trader/${encodeURIComponent(authority)}/collateral-history-v2`,
      CollateralHistoryV2ResponseSchema,
      withRequestSignal(
        { params: buildCollateralHistoryQuery(request) },
        options
      )
    );
  }

  /** Mixed history across quote and spot collateral assets. */
  async getTraderPdaCollateralHistoryV2(
    traderPubkey: string,
    request: Omit<CollateralHistoryV2Request, "pdaIndex">,
    options?: RequestSignalOptions
  ): Promise<CollateralHistoryV2Response> {
    return get(
      this.http,
      `/v1/traders/${encodeURIComponent(traderPubkey)}/collateral-history-v2`,
      CollateralHistoryV2ResponseSchema,
      withRequestSignal(
        { params: buildCollateralHistoryQuery(request) },
        options
      )
    );
  }

  async getAllUserCollateralHistory(
    userPubkey: string,
    pageSize = 1000,
    request?: Omit<
      CollateralHistoryRequest,
      "limit" | "nextCursor" | "pdaIndex"
    >,
    pacing: CollateralHistoryPacingOptions = {}
  ): Promise<CollateralHistoryResponse["data"]> {
    const allEvents: CollateralHistoryResponse["data"] = [];
    await paginateHistory(
      (nextCursor) =>
        this.getUserCollateralHistory(
          userPubkey,
          { ...request, limit: pageSize, nextCursor },
          { signal: pacing.signal }
        ),
      pacing,
      (data) => allEvents.push(...data)
    );
    return allEvents;
  }

  async getAllTraderCollateralHistory(
    authority: string,
    pageSize = 1000,
    request?: Omit<CollateralHistoryRequest, "limit" | "nextCursor">,
    pacing: CollateralHistoryPacingOptions = {}
  ): Promise<CollateralHistoryResponse["data"]> {
    const allEvents: CollateralHistoryResponse["data"] = [];
    await paginateHistory(
      (nextCursor) =>
        this.getTraderCollateralHistory(
          authority,
          { ...request, limit: pageSize, nextCursor },
          { signal: pacing.signal }
        ),
      pacing,
      (data) => allEvents.push(...data)
    );
    return allEvents;
  }

  async getAllTraderPdaCollateralHistory(
    traderPubkey: string,
    pageSize = 1000,
    request?: Omit<
      CollateralHistoryRequest,
      "limit" | "nextCursor" | "pdaIndex"
    >,
    pacing: CollateralHistoryPacingOptions = {}
  ): Promise<CollateralHistoryResponse["data"]> {
    const allEvents: CollateralHistoryResponse["data"] = [];
    await paginateHistory(
      (nextCursor) =>
        this.getTraderPdaCollateralHistory(
          traderPubkey,
          { ...request, limit: pageSize, nextCursor },
          { signal: pacing.signal }
        ),
      pacing,
      (data) => allEvents.push(...data)
    );
    return allEvents;
  }

  /**
   * Every collateral history V2 event for a user across trader PDAs and
   * collateral assets, newest first, fetched page by page. Subaccount, asset,
   * and category filters are applied to each page client-side.
   */
  async getAllUserCollateralHistoryV2(
    userPubkey: string,
    options: CollateralHistoryV2PaginationOptions = {}
  ): Promise<CollateralEventV2[]> {
    return paginateCollateralHistoryV2(
      (page) =>
        this.getUserCollateralHistoryV2(userPubkey, page, {
          signal: options.signal,
        }),
      options
    );
  }

  /**
   * Every collateral history V2 event for one trader PDA of `authority`
   * (`pdaIndex`, default 0 on the server), newest first. Filters as in
   * `getAllUserCollateralHistoryV2`.
   */
  async getAllTraderCollateralHistoryV2(
    authority: string,
    options: CollateralHistoryV2PaginationOptions & { pdaIndex?: number } = {}
  ): Promise<CollateralEventV2[]> {
    return paginateCollateralHistoryV2(
      (page) =>
        this.getTraderCollateralHistoryV2(
          authority,
          {
            ...page,
            ...(options.pdaIndex === undefined
              ? {}
              : { pdaIndex: options.pdaIndex }),
          },
          { signal: options.signal }
        ),
      options
    );
  }

  /**
   * Every collateral history V2 event for one trader account, by its trader
   * pubkey, newest first. Filters as in `getAllUserCollateralHistoryV2`.
   */
  async getAllTraderPdaCollateralHistoryV2(
    traderPubkey: string,
    options: CollateralHistoryV2PaginationOptions = {}
  ): Promise<CollateralEventV2[]> {
    return paginateCollateralHistoryV2(
      (page) =>
        this.getTraderPdaCollateralHistoryV2(traderPubkey, page, {
          signal: options.signal,
        }),
      options
    );
  }
}
