import z from "zod";

const maxSymbols = 500;
const dayMs = 86_400_000;
const bucketWidthMs = 1_800_000;
const maxPointsPerSeries = dayMs / bucketWidthMs;
const timestamp = z.number().int().nonnegative();
const symbol = z
  .string()
  .trim()
  .min(1)
  .refine(
    (value) => !value.includes(",") && !value.includes("\0"),
    "Expected a single market symbol without NUL characters"
  );

export interface MarketSparklinesQuery {
  symbols: readonly string[];
}

export const MarketSparklinesQuerySchema: z.ZodType<MarketSparklinesQuery> =
  z.strictObject({ symbols: z.array(symbol).min(1).max(maxSymbols) });

export type MarketSparklinePoint = [bucketStartMs: number, markClose: number];

export const MarketSparklinePointSchema: z.ZodType<MarketSparklinePoint> =
  z.tuple([timestamp, z.number().positive()]);

const noDataStatuses = [
  "empty",
  "unknown_market",
  "stale",
  "unavailable",
] as const;

export type MarketSparklineSeries =
  | {
      symbol: string;
      status: "ok";
      fromMs: number;
      points: MarketSparklinePoint[];
    }
  | {
      symbol: string;
      status: (typeof noDataStatuses)[number] | "unknown";
      fromMs: number | null;
      points: [];
    };

const knownStatuses = new Set<string>(["ok", ...noDataStatuses]);

export const MarketSparklineSeriesSchema: z.ZodType<MarketSparklineSeries> =
  z.union([
    z.object({
      symbol,
      status: z.literal("ok"),
      fromMs: timestamp,
      points: z
        .array(MarketSparklinePointSchema)
        .min(1)
        .max(maxPointsPerSeries),
    }),
    z.object({
      symbol,
      status: z.enum(noDataStatuses),
      fromMs: timestamp.nullable(),
      points: z.tuple([]),
    }),
    z
      .object({
        symbol,
        status: z
          .string()
          .min(1)
          .refine((status) => !knownStatuses.has(status)),
      })
      .transform<MarketSparklineSeries>(({ symbol }) => ({
        symbol,
        status: "unknown",
        fromMs: null,
        points: [],
      })),
  ]);

export interface MarketSparklinesResponse {
  window: "24h";
  timeframe: "30m";
  toMs: number;
  series: MarketSparklineSeries[];
}

export const MarketSparklinesResponseSchema: z.ZodType<MarketSparklinesResponse> =
  z
    .object({
      window: z.literal("24h"),
      timeframe: z.literal("30m"),
      toMs: timestamp,
      series: z.array(MarketSparklineSeriesSchema).min(1).max(maxSymbols),
    })
    .refine(({ series, toMs }) => {
      const symbols = new Set<string>();
      for (const result of series) {
        if (symbols.has(result.symbol)) {
          return false;
        }
        symbols.add(result.symbol);
        if (result.status !== "ok") {
          continue;
        }
        if (result.fromMs < toMs - dayMs) {
          return false;
        }
        let previous = result.fromMs - 1;
        for (const [start] of result.points) {
          if (
            start <= previous ||
            start >= toMs ||
            start % bucketWidthMs !== 0
          ) {
            return false;
          }
          previous = start;
        }
      }
      return true;
    }, "Duplicate market or invalid sparkline points");
