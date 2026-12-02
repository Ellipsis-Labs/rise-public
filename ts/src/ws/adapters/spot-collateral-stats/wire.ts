import z from "zod";
import {
  SpotOraclePriceSchema,
  type SpotOraclePrice,
} from "@/api/collateral/types";
import { numericBigint } from "@/ws/numericSchemas";

export interface SpotCollateralStatsData {
  assetIndex: number;
  symbol: string;
  decimals: number;
  perpAssetIndex?: number | null;
  maxGlobalBalance: bigint;
  currGlobalBalance: bigint;
  remainingGlobalBalance: bigint;
  oraclePrice?: SpotOraclePrice | null;
}

const QUOTE_LOTS_PER_USD = 1_000_000n;

/**
 * Convert a standalone spot-collateral oracle price to USD:
 * `ticks * tickSize * 10^baseLotDecimals / 10^6`.
 */
export const spotOraclePriceToUsd = (
  oraclePrice: Pick<SpotOraclePrice, "ticks" | "tickSize" | "baseLotDecimals">
): number => {
  const raw = oraclePrice.ticks * oraclePrice.tickSize;
  const scale = 10n ** BigInt(Math.abs(oraclePrice.baseLotDecimals));
  if (oraclePrice.baseLotDecimals >= 0) {
    return Number(raw * scale) / Number(QUOTE_LOTS_PER_USD);
  }
  return Number(raw) / Number(QUOTE_LOTS_PER_USD * scale);
};

/**
 * Convert a native-unit spot-collateral amount to UI units using `decimals`.
 */
export const spotNativeAmountToUi = (
  amount: bigint,
  decimals: number
): number => Number(amount) / 10 ** decimals;

/**
 * Convert the global balance fields of a `SpotCollateralStatsData` entry to UI
 * units using its `decimals`.
 */
export const spotCollateralStatsBalancesToUi = (
  asset: Pick<
    SpotCollateralStatsData,
    | "decimals"
    | "maxGlobalBalance"
    | "currGlobalBalance"
    | "remainingGlobalBalance"
  >
): {
  maxGlobalBalance: number;
  currGlobalBalance: number;
  remainingGlobalBalance: number;
} => ({
  maxGlobalBalance: spotNativeAmountToUi(
    asset.maxGlobalBalance,
    asset.decimals
  ),
  currGlobalBalance: spotNativeAmountToUi(
    asset.currGlobalBalance,
    asset.decimals
  ),
  remainingGlobalBalance: spotNativeAmountToUi(
    asset.remainingGlobalBalance,
    asset.decimals
  ),
});

export type SpotCollateralParamChange =
  | { field: "isActive"; before: boolean; after: boolean }
  | {
      field: "perpAssetIndex";
      before?: number | null;
      after?: number | null;
    }
  | { field: "maxPerTraderBalance"; before: bigint; after: bigint }
  | { field: "maxGlobalBalance"; before: bigint; after: bigint }
  | { field: "minMarginDiscountBps"; before: number; after: number }
  | { field: "maxMarginDiscountBps"; before: number; after: number }
  | { field: "maxLiquidationDiscountBps"; before: number; after: number }
  | { field: "minLiquidationSlippageBps"; before: number; after: number }
  | { field: "maxLiquidationSize"; before: bigint; after: bigint }
  | {
      field: "staleThresholdSlots";
      before?: bigint | null;
      after?: bigint | null;
    }
  | {
      field: "hardStaleMultiplier";
      before?: number | null;
      after?: number | null;
    }
  | { field: "tickSize"; before?: bigint | null; after?: bigint | null }
  | { field: "baseLotDecimals"; before?: number | null; after?: number | null }
  | { field: string; [key: string]: unknown };

export type SpotCollateralStatsEvent =
  | {
      kind: "assetAdded";
      assetIndex: number;
      symbol: string;
      slot: bigint;
      slotIndex: number;
    }
  | {
      kind: "paramsChanged";
      assetIndex: number;
      symbol: string;
      slot: bigint;
      slotIndex: number;
      changes: SpotCollateralParamChange[];
    }
  | { kind: string; [key: string]: unknown };

export interface SpotCollateralStatsMsg {
  channel: "spotCollateralStats";
  slot: bigint;
  slotIndex: number;
  assets: SpotCollateralStatsData[];
  events?: SpotCollateralStatsEvent[];
}

export interface SpotCollateralStatsUpdate {
  slot: bigint;
  slotIndex: number;
  assets: SpotCollateralStatsData[];
  events?: SpotCollateralStatsEvent[];
}

const KNOWN_PARAM_CHANGE_FIELDS = new Set([
  "isActive",
  "perpAssetIndex",
  "maxPerTraderBalance",
  "maxGlobalBalance",
  "minMarginDiscountBps",
  "maxMarginDiscountBps",
  "maxLiquidationDiscountBps",
  "minLiquidationSlippageBps",
  "maxLiquidationSize",
  "staleThresholdSlots",
  "hardStaleMultiplier",
  "tickSize",
  "baseLotDecimals",
]);

const KnownSpotCollateralParamChangeSchema = z.discriminatedUnion("field", [
  z.object({
    field: z.literal("isActive"),
    before: z.boolean(),
    after: z.boolean(),
  }),
  z.object({
    field: z.literal("perpAssetIndex"),
    before: z.number().int().nonnegative().nullable().optional(),
    after: z.number().int().nonnegative().nullable().optional(),
  }),
  z.object({
    field: z.literal("maxPerTraderBalance"),
    before: numericBigint("before"),
    after: numericBigint("after"),
  }),
  z.object({
    field: z.literal("maxGlobalBalance"),
    before: numericBigint("before"),
    after: numericBigint("after"),
  }),
  z.object({
    field: z.literal("minMarginDiscountBps"),
    before: z.number().int().nonnegative(),
    after: z.number().int().nonnegative(),
  }),
  z.object({
    field: z.literal("maxMarginDiscountBps"),
    before: z.number().int().nonnegative(),
    after: z.number().int().nonnegative(),
  }),
  z.object({
    field: z.literal("maxLiquidationDiscountBps"),
    before: z.number().int().nonnegative(),
    after: z.number().int().nonnegative(),
  }),
  z.object({
    field: z.literal("minLiquidationSlippageBps"),
    before: z.number().int().nonnegative(),
    after: z.number().int().nonnegative(),
  }),
  z.object({
    field: z.literal("maxLiquidationSize"),
    before: numericBigint("before"),
    after: numericBigint("after"),
  }),
  z.object({
    field: z.literal("staleThresholdSlots"),
    before: numericBigint("before").nullable().optional(),
    after: numericBigint("after").nullable().optional(),
  }),
  z.object({
    field: z.literal("hardStaleMultiplier"),
    before: z.number().int().nonnegative().nullable().optional(),
    after: z.number().int().nonnegative().nullable().optional(),
  }),
  z.object({
    field: z.literal("tickSize"),
    before: numericBigint("before").nullable().optional(),
    after: numericBigint("after").nullable().optional(),
  }),
  z.object({
    field: z.literal("baseLotDecimals"),
    before: z.number().int().nullable().optional(),
    after: z.number().int().nullable().optional(),
  }),
]);

const LooseSpotCollateralParamChangeSchema = z
  .object({
    field: z.string().refine((field) => !KNOWN_PARAM_CHANGE_FIELDS.has(field)),
  })
  .loose();

// These extension points accept future payloads even in strict WebSocket mode.
const UnknownSpotCollateralParamChangeSchema = z.custom<
  z.output<typeof LooseSpotCollateralParamChangeSchema>
>((value) => LooseSpotCollateralParamChangeSchema.safeParse(value).success);

export const SpotCollateralParamChangeSchema: z.ZodType<SpotCollateralParamChange> =
  z.union([
    KnownSpotCollateralParamChangeSchema,
    UnknownSpotCollateralParamChangeSchema,
  ]);

const KNOWN_EVENT_KINDS = new Set(["assetAdded", "paramsChanged"]);

const KnownSpotCollateralStatsEventSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("assetAdded"),
    assetIndex: z.number().int().nonnegative(),
    symbol: z.string(),
    slot: numericBigint("slot"),
    slotIndex: z.number().int().nonnegative(),
  }),
  z.object({
    kind: z.literal("paramsChanged"),
    assetIndex: z.number().int().nonnegative(),
    symbol: z.string(),
    slot: numericBigint("slot"),
    slotIndex: z.number().int().nonnegative(),
    changes: z.array(SpotCollateralParamChangeSchema),
  }),
]);

const LooseSpotCollateralStatsEventSchema = z
  .object({
    kind: z.string().refine((kind) => !KNOWN_EVENT_KINDS.has(kind)),
  })
  .loose();
const UnknownSpotCollateralStatsEventSchema = z.custom<
  z.output<typeof LooseSpotCollateralStatsEventSchema>
>((value) => LooseSpotCollateralStatsEventSchema.safeParse(value).success);

export const SpotCollateralStatsEventSchema: z.ZodType<SpotCollateralStatsEvent> =
  z.union([
    KnownSpotCollateralStatsEventSchema,
    UnknownSpotCollateralStatsEventSchema,
  ]);

export const SpotCollateralStatsDataSchema: z.ZodType<SpotCollateralStatsData> =
  z.object({
    assetIndex: z.number().int().nonnegative(),
    symbol: z.string(),
    decimals: z.number().int().nonnegative(),
    perpAssetIndex: z.number().int().nonnegative().nullable().optional(),
    maxGlobalBalance: numericBigint("maxGlobalBalance"),
    currGlobalBalance: numericBigint("currGlobalBalance"),
    remainingGlobalBalance: numericBigint("remainingGlobalBalance"),
    oraclePrice: SpotOraclePriceSchema.nullable().optional(),
  });

export const SpotCollateralStatsMsgSchema: z.ZodType<SpotCollateralStatsMsg> =
  z.object({
    channel: z.literal("spotCollateralStats"),
    slot: numericBigint("slot"),
    slotIndex: z.number().int().nonnegative(),
    assets: z.array(SpotCollateralStatsDataSchema),
    events: z.array(SpotCollateralStatsEventSchema).optional(),
  });

export const SpotCollateralStatsUpdateSchema: z.ZodType<SpotCollateralStatsUpdate> =
  z.object({
    slot: numericBigint("slot"),
    slotIndex: z.number().int().nonnegative(),
    assets: z.array(SpotCollateralStatsDataSchema),
    events: z.array(SpotCollateralStatsEventSchema).optional(),
  });
