import z from "zod";

// Response enums decode values this client version does not recognize as
// "unknown" instead of rejecting the whole response.
const enumWithUnknown = <const T extends readonly [string, ...string[]]>(
  values: T
): z.ZodType<T[number] | "unknown"> =>
  z.union([z.enum(values), z.string().transform(() => "unknown" as const)]);

const safeInteger = z.number().int().refine(Number.isSafeInteger, {
  message: "Expected safe integer",
});

const nullableString = z
  .string()
  .nullish()
  .transform((v) => v ?? null);

const PaginationSchema = z.object({
  prevCursor: z.string().nullable().optional(),
  nextCursor: z
    .string()
    .nullable()
    .optional()
    .transform((cursor) => cursor ?? null),
  hasMore: z.boolean(),
});

export type PositionStatus = "open" | "closed" | "unknown";
export type PositionSide = "long" | "short" | "unknown";
/**
 * How a closed position ended. `reversed`: a single trade took the position
 * through zero into the opposite side, starting a new position
 * (`reversedInto`). `adl`: closed by auto-deleveraging. `marketSettled`:
 * settled when its market closed. `takeProfit` / `stopLoss`: closed by the
 * order that trigger placed.
 */
export type PositionCloseReason =
  | "closed"
  | "reversed"
  | "liquidated"
  | "adl"
  | "marketSettled"
  | "takeProfit"
  | "stopLoss"
  | "unknown";
/** `funding`: funding settled without a trade. */
export type PositionEventKind =
  "open" | "increase" | "reduce" | "close" | "funding" | "unknown";
export type PositionTradeAction =
  "open" | "increase" | "reduce" | "close" | "unknown";
export type PositionTpslKind = "takeProfit" | "stopLoss" | "unknown";
export type PositionTradeType =
  "limit" | "market" | "liquidation" | "adl" | "unknown";
export type PositionLiquidity = "maker" | "taker" | "unknown";
export type PositionSeriesResolution =
  "1m" | "5m" | "15m" | "1h" | "4h" | "1d" | "unknown";

export const PositionStatusSchema: z.ZodType<PositionStatus> = enumWithUnknown([
  "open",
  "closed",
]);
export const PositionSideSchema: z.ZodType<PositionSide> = enumWithUnknown([
  "long",
  "short",
]);
export const PositionCloseReasonSchema: z.ZodType<PositionCloseReason> =
  enumWithUnknown([
    "closed",
    "reversed",
    "liquidated",
    "adl",
    "marketSettled",
    "takeProfit",
    "stopLoss",
  ]);
export const PositionEventKindSchema: z.ZodType<PositionEventKind> =
  enumWithUnknown(["open", "increase", "reduce", "close", "funding"]);
export const PositionTradeActionSchema: z.ZodType<PositionTradeAction> =
  enumWithUnknown(["open", "increase", "reduce", "close"]);
export const PositionTpslKindSchema: z.ZodType<PositionTpslKind> =
  enumWithUnknown(["takeProfit", "stopLoss"]);
const PositionTradeTypeSchema: z.ZodType<PositionTradeType> = enumWithUnknown([
  "limit",
  "market",
  "liquidation",
  "adl",
]);
const PositionLiquiditySchema: z.ZodType<PositionLiquidity> = enumWithUnknown([
  "maker",
  "taker",
]);
export const PositionSeriesResolutionSchema: z.ZodType<PositionSeriesResolution> =
  enumWithUnknown(["1m", "5m", "15m", "1h", "4h", "1d"]);

/**
 * Coordinates of one of a trader's trades, shared with the `slot`,
 * `slotIndex` and `eventIndex` of trade history.
 */
export interface TradeKey {
  slot: number;
  slotIndex: number;
  eventIndex: number;
}

export const TradeKeySchema: z.ZodType<TradeKey> = z.object({
  slot: safeInteger,
  slotIndex: z.number().int(),
  eventIndex: z.number().int(),
});

/**
 * One position of one subaccount: from the trade that left the market flat
 * (or reversed the previous position) to the trade that next made it flat or
 * reversed it.
 *
 * Size amounts are in base units and money amounts in USD, as decimal
 * strings. PnL terms are signed; `fees` is what the trader paid, negative for
 * net rebates; `netPnl = realizedPnl + fundingPayment - fees`. For an open
 * position every amount covers the trades so far and excludes unrealized PnL.
 */
export interface PositionSummary {
  /** Stable identifier of the position. */
  positionId: string;
  /** Wallet of the user whose trader holds the position (base58 encoded). */
  userPubkey: string;
  traderPdaIndex: number;
  /** Subaccount holding the position; 0 is the cross account. */
  subaccountIndex: number;
  marketSymbol: string;
  side: PositionSide;
  status: PositionStatus;
  /** ISO 8601 timestamp. */
  openedAt: string;
  /** ISO 8601 timestamp. */
  closedAt: string | null;
  /** The trade that opened the position. */
  openKey: TradeKey;
  /**
   * The trade that closed the position; the position's trades are those from
   * `openKey` through `closeKey` in its subaccount and market.
   */
  closeKey: TradeKey | null;
  /**
   * Trade history cursor whose first page starts at `closeKey` and goes back
   * in time; null while the position is open.
   */
  tradesCursor: string | null;
  closeReason: PositionCloseReason | null;
  /** The position this one reversed out of. */
  reversedFrom: string | null;
  /** The position this one reversed into. */
  reversedInto: string | null;
  /** Total size bought (long) or sold (short) into the position. */
  entrySize: string;
  avgEntryPrice: string;
  /** Total size traded out of the position. */
  exitSize: string;
  /** Null until the position is reduced. */
  avgExitPrice: string | null;
  /** Largest size held at any point. */
  peakSize: string;
  realizedPnl: string;
  fundingPayment: string;
  fees: string;
  netPnl: string;
  /**
   * `false` when the recorded history does not account for the whole
   * position; amounts then cover only the recorded part.
   */
  complete: boolean;
}

export const PositionSummarySchema: z.ZodType<PositionSummary> = z.object({
  positionId: z.string(),
  userPubkey: z.string(),
  traderPdaIndex: z.number().int(),
  subaccountIndex: z.number().int(),
  marketSymbol: z.string(),
  side: PositionSideSchema,
  status: PositionStatusSchema,
  openedAt: z.string(),
  closedAt: nullableString,
  openKey: TradeKeySchema,
  closeKey: TradeKeySchema.nullish().transform((v) => v ?? null),
  tradesCursor: nullableString,
  closeReason: PositionCloseReasonSchema.nullish().transform((v) => v ?? null),
  reversedFrom: nullableString,
  reversedInto: nullableString,
  entrySize: z.string(),
  avgEntryPrice: z.string(),
  exitSize: z.string(),
  avgExitPrice: nullableString,
  peakSize: z.string(),
  realizedPnl: z.string(),
  fundingPayment: z.string(),
  fees: z.string(),
  netPnl: z.string(),
  complete: z.boolean(),
});

/**
 * One change to a position. Sizes are signed (negative for short) in base
 * units and cover only the part of the trade that belongs to this position: a
 * reversing trade appears as the `close` of one position, ending at zero, and
 * the `open` of the next, starting from zero.
 */
export interface PositionEvent {
  /**
   * Unique across positions: a reversing trade appears in both positions
   * under different ids.
   */
  eventId: string;
  kind: PositionEventKind;
  /** ISO 8601 timestamp. */
  timestamp: string;
  slot: number;
  instructionType: string;
  sizeBefore: string;
  sizeAfter: string;
  /** Unsigned size traded for this position; zero for funding. */
  tradeSize: string;
  /** Average price of `tradeSize`; null for funding. */
  price: string | null;
  realizedPnl: string;
  fundingPayment: string;
  /** The trade liquidated this trader in this market. */
  liquidated: boolean;
  /** The take-profit or stop-loss trigger whose order this trade was. */
  tpsl: PositionTpslKind | null;
}

export const PositionEventSchema: z.ZodType<PositionEvent> = z.object({
  eventId: z.string(),
  kind: PositionEventKindSchema,
  timestamp: z.string(),
  slot: safeInteger,
  instructionType: z.string(),
  sizeBefore: z.string(),
  sizeAfter: z.string(),
  tradeSize: z.string(),
  price: nullableString,
  realizedPnl: z.string(),
  fundingPayment: z.string(),
  liquidated: z.boolean(),
  tpsl: PositionTpslKindSchema.nullish().transform((v) => v ?? null),
});

/**
 * One trade of a position: the trade history row at the same key, limited to
 * the part that belongs to this position. A reversing trade closes one
 * position down to zero and opens the next from zero, and each side takes the
 * share of the trade's fee that its quote is of the trade's quote.
 *
 * Size amounts are in base units and money amounts in USD, as decimal
 * strings. `fees` is what the trader paid, negative for net rebates.
 */
export interface PositionTrade {
  slot: number;
  slotIndex: number;
  eventIndex: number;
  /** ISO 8601 timestamp. */
  timestamp: string;
  instructionType: string;
  action: PositionTradeAction;
  tradeType: PositionTradeType;
  liquidity: PositionLiquidity;
  /** The take-profit or stop-loss trigger whose order this trade was. */
  tpsl: PositionTpslKind | null;
  /** Unsigned size traded for this position. */
  size: string;
  price: string;
  /** Notional traded for this position. */
  value: string;
  realizedPnl: string;
  fees: string;
  /** Signed size held after the trade, negative for short. */
  sizeAfter: string;
  /**
   * Funding paid while the position held `sizeAfter`: from this trade to the
   * next one, or zero for the closing trade. The position's trades sum to its
   * `fundingPayment`.
   */
  funding: string;
}

export const PositionTradeSchema: z.ZodType<PositionTrade> = z.object({
  slot: safeInteger,
  slotIndex: z.number().int(),
  eventIndex: z.number().int(),
  timestamp: z.string(),
  instructionType: z.string(),
  action: PositionTradeActionSchema,
  tradeType: PositionTradeTypeSchema,
  liquidity: PositionLiquiditySchema,
  tpsl: PositionTpslKindSchema.nullish().transform((v) => v ?? null),
  size: z.string(),
  price: z.string(),
  value: z.string(),
  realizedPnl: z.string(),
  fees: z.string(),
  sizeAfter: z.string(),
  funding: z.string(),
});

/**
 * The position at one instant, as decimal strings: size in base units, prices
 * and PnL in USD. The point at a close shows the position just before the
 * closing trade. Optional values are null when no price or margin data was
 * recorded at or before the instant.
 */
export interface PositionSeriesPoint {
  /** ISO 8601 timestamp. */
  timestamp: string;
  /** Signed size, negative for short. */
  size: string;
  avgEntryPrice: string;
  markPrice: string | null;
  unrealizedPnl: string | null;
  /**
   * Estimated mark price of this market at which the subaccount would become
   * liquidatable, holding its other positions as they were; null when no
   * price can liquidate the subaccount or no estimate is available.
   */
  liquidationPrice: string | null;
  /**
   * Trigger price of the take-profit that would fire first among those
   * guarding the position: the lowest for a long, the highest for a short.
   */
  takeProfitPrice: string | null;
  /**
   * Trigger price of the stop-loss that would fire first among those guarding
   * the position: the highest for a long, the lowest for a short.
   */
  stopLossPrice: string | null;
}

export const PositionSeriesPointSchema: z.ZodType<PositionSeriesPoint> =
  z.object({
    timestamp: z.string(),
    size: z.string(),
    avgEntryPrice: z.string(),
    markPrice: nullableString,
    unrealizedPnl: nullableString,
    liquidationPrice: nullableString,
    takeProfitPrice: nullableString,
    stopLossPrice: nullableString,
  });

/**
 * A position sampled at its open, at every resolution boundary while it was
 * held, and at its close (or now, while open).
 */
export interface PositionSeries {
  positionId: string;
  resolution: PositionSeriesResolution;
  points: PositionSeriesPoint[];
}

export const PositionSeriesSchema: z.ZodType<PositionSeries> = z.object({
  positionId: z.string(),
  resolution: PositionSeriesResolutionSchema,
  points: z.array(PositionSeriesPointSchema),
});

interface PositionPage<T> {
  data: T[];
  prevCursor?: string | null;
  nextCursor: string | null;
  hasMore: boolean;
}

/**
 * Positions of one trader: open ones first, newest opened first, then closed
 * ones, newest closed first.
 */
export type PositionListResponse = PositionPage<PositionSummary>;
/** Events of one position, oldest first. */
export type PositionEventsResponse = PositionPage<PositionEvent>;
/** Trades of one position, oldest first. */
export type PositionTradesResponse = PositionPage<PositionTrade>;

export const PositionListResponseSchema: z.ZodType<PositionListResponse> =
  PaginationSchema.extend({ data: z.array(PositionSummarySchema) });
export const PositionEventsResponseSchema: z.ZodType<PositionEventsResponse> =
  PaginationSchema.extend({ data: z.array(PositionEventSchema) });
export const PositionTradesResponseSchema: z.ZodType<PositionTradesResponse> =
  PaginationSchema.extend({ data: z.array(PositionTradeSchema) });

/** Starts a position list at the position a trade belongs to. */
export interface PositionListAnchor {
  /** A trade that reverses a position belongs to the position it closes. */
  trade: TradeKey;
  /** Subaccount that made the trade. */
  subaccountIndex: number;
  /** Market of the trade. */
  marketSymbol: string;
}

export interface PositionListRequest {
  /**
   * PDA index of the trader; its cross account and every subaccount are
   * included.
   */
  traderPdaIndex: number;
  marketSymbol?: string;
  status?: Exclude<PositionStatus, "unknown">;
  /** Page size; the server applies its default and maximum. */
  limit?: number;
  /** `nextCursor` of a previous page. Excludes `at`. */
  cursor?: string;
  at?: PositionListAnchor;
}

/** Pages through a position's events or trades. */
export interface PositionPageRequest {
  /** PDA index of the trader holding the position. */
  traderPdaIndex: number;
  /** Page size; the server applies its default and maximum. */
  limit?: number;
  /** `nextCursor` of a previous page. */
  cursor?: string;
}

export interface PositionSeriesRequest {
  /** PDA index of the trader holding the position. */
  traderPdaIndex: number;
  /**
   * Spacing of the points; omit to let the server pick one from the
   * position's duration.
   */
  resolution?: Exclude<PositionSeriesResolution, "unknown">;
}
