import { DISCRIMINANTS } from "@/core/discriminants";
import { Direction, Side, StopLossOrderKind } from "@/primitives";
import { identifyInstruction } from "@/transactionErrors";
import type { Address } from "@solana/kit";

/** Stable Phoenix `MarketEvent` variant names indexed by their 1-byte Borsh discriminant. */
export const MARKET_EVENT_TYPES = [
  "SlotContext",
  "Header",
  "OrderPlaced",
  "OrderFilled",
  "OrderRejected",
  "SplineFilled",
  "TradeSummary",
  "OrderModified",
  "MarketSummary",
  "TraderRegistered",
  "TraderCollateralTransferred",
  "TraderActivated",
  "TraderDeactivated",
  "TraderFundsDeposited",
  "TraderFundsWithdrawn",
  "TraderFundsWithdrawnEnqueued",
  "TraderFundsWithdrawnDropped",
  "TraderWithdrawCancelled",
  "TraderFundingSettled",
  "SplineRegistered",
  "SplineActivated",
  "SplineDeactivated",
  "SplinePriceUpdated",
  "SplineParametersUpdated",
  "MarketAdded",
  "MarketStatusChanged",
  "MarketParametersUpdated",
  "FundingParametersUpdated",
  "FeesClaimed",
  "PricesUpdated",
  "LiquidationTransferSummary",
  "LiquidationTransfer",
  "Liquidation",
  "CloseMatchedPositions",
  "NameSuccessor",
  "ClaimAuthority",
  "WithdrawStateTransition",
  "PnL",
  "StopLossPlaced",
  "StopLossCancelled",
  "StopLossExecuted",
  "ExchangeStatusChanged",
  "TraderCapabilitiesEnabled",
  "TraderFundsWithdrawnFeePayment",
  "OrderPacket",
  "SetPermission",
  "AuthorityChanged",
  "TraderDelegated",
  "AdminParameterUpdated",
  "TraderFeesUpdated",
  "MarketClosed",
  "MarketDeleted",
  "EscrowAccountCreated",
  "EscrowRequestCreated",
  "EscrowRequestAccepted",
  "EscrowRequestCancelled",
  "SplinePriceUpdatedWithOrdering",
  "SplineParametersUpdatedWithOrdering",
  "TriggerOrderPlaced",
  "TriggerOrderCancelled",
  "TriggerOrderExecuted",
  "PingInvalidated",
  "PingActivated",
  "SplinePositionLimitsConfigUpdated",
  "MarketTombstoned",
  "ShutdownClosePositions",
  "OrderResidualDiscarded",
  "SpotCollateralDeposited",
  "SpotCollateralWithdrawn",
  "SpotCollateralLiquidated",
  "Reserved70",
  "AdditionalFeeAccrued",
  "SpotAssetPriceUpdated",
  "LockedDepositChanged",
  "FundingParametersUpdatedWithClamp",
  "TraderPreferenceBitsUpdated",
  "LiquidationWithFee",
  "MarketInitialized",
  "EscrowCapacityIncreased",
] as const;

export type MarketEventType = (typeof MARKET_EVENT_TYPES)[number];

/**
 * Valid serialized byte-length bounds `[min, max]` (including the 1-byte
 * Borsh discriminant) for each known `MarketEvent` variant. A `null` upper
 * bound allows extensible enum payloads (e.g. `AdminParameterUpdated`).
 */
export const MARKET_EVENT_LENGTH_BOUNDS: Readonly<
  Record<MarketEventType, readonly [min: number, max: number | null]>
> = {
  SlotContext: [17, 17],
  Header: [107, 107],
  OrderPlaced: [70, 70],
  OrderFilled: [110, 110],
  OrderRejected: [70, 70],
  SplineFilled: [102, 102],
  TradeSummary: [106, 106],
  OrderModified: [42, 42],
  MarketSummary: [47, 63],
  TraderRegistered: [83, 83],
  TraderCollateralTransferred: [153, 153],
  TraderActivated: [37, 37],
  TraderDeactivated: [37, 37],
  TraderFundsDeposited: [101, 101],
  TraderFundsWithdrawn: [129, 129],
  TraderFundsWithdrawnEnqueued: [129, 129],
  TraderFundsWithdrawnDropped: [129, 129],
  TraderWithdrawCancelled: [105, 105],
  TraderFundingSettled: [77, 77],
  SplineRegistered: [97, 97],
  SplineActivated: [137, 137],
  SplineDeactivated: [129, 129],
  SplinePriceUpdated: [146, 146],
  SplineParametersUpdated: [1097, 1097],
  MarketAdded: [1, 1],
  MarketStatusChanged: [3, 3],
  MarketParametersUpdated: [1, 1],
  FundingParametersUpdated: [20, 44],
  FeesClaimed: [9, 9],
  PricesUpdated: [55, 167],
  LiquidationTransferSummary: [93, 93],
  LiquidationTransfer: [107, 107],
  Liquidation: [102, 102],
  CloseMatchedPositions: [177, 177],
  NameSuccessor: [65, 65],
  ClaimAuthority: [65, 65],
  WithdrawStateTransition: [50, 50],
  PnL: [101, 101],
  StopLossPlaced: [125, 125],
  StopLossCancelled: [58, 58],
  StopLossExecuted: [66, 66],
  ExchangeStatusChanged: [35, 35],
  TraderCapabilitiesEnabled: [77, 77],
  TraderFundsWithdrawnFeePayment: [105, 105],
  OrderPacket: [79, 129],
  SetPermission: [114, 114],
  AuthorityChanged: [66, 66],
  TraderDelegated: [129, 129],
  AdminParameterUpdated: [38, null],
  TraderFeesUpdated: [70, 70],
  MarketClosed: [10, 10],
  MarketDeleted: [13, 13],
  EscrowAccountCreated: [41, 41],
  EscrowRequestCreated: [637, 637],
  EscrowRequestAccepted: [41, 41],
  EscrowRequestCancelled: [42, 42],
  SplinePriceUpdatedWithOrdering: [170, 170],
  SplineParametersUpdatedWithOrdering: [1121, 1121],
  TriggerOrderPlaced: [120, 120],
  TriggerOrderCancelled: [59, 59],
  TriggerOrderExecuted: [67, 67],
  PingInvalidated: [143, 145],
  PingActivated: [143, 153],
  SplinePositionLimitsConfigUpdated: [136, 157],
  MarketTombstoned: [26, 26],
  ShutdownClosePositions: [101, 101],
  OrderResidualDiscarded: [35, 35],
  SpotCollateralDeposited: [119, 120],
  SpotCollateralWithdrawn: [152, 152],
  SpotCollateralLiquidated: [109, 109],
  Reserved70: [19, 19],
  AdditionalFeeAccrued: [51, 59],
  SpotAssetPriceUpdated: [45, 45],
  LockedDepositChanged: [65, 65],
  FundingParametersUpdatedWithClamp: [23, 52],
  TraderPreferenceBitsUpdated: [73, 73],
  LiquidationWithFee: [129, 161],
  MarketInitialized: [33, 33],
  EscrowCapacityIncreased: [81, 81],
};

export interface DecodedOrderFilledEvent {
  readonly orderSequenceNumber: bigint;
  readonly side: Side;
  readonly priceTicks: bigint;
  readonly baseLotsFilled: bigint;
  readonly quoteLotsFilled: bigint;
  readonly quantityRemaining: bigint;
  readonly makerFeeRateMicro: number;
}

export interface DecodedSplineFilledEvent {
  readonly splineSequenceNumber: bigint;
  readonly side: Side;
  readonly priceTicks: bigint;
  readonly baseLotsFilled: bigint;
  readonly quoteLotsFilled: bigint;
  readonly makerFeeRateMicro: number;
}

export interface DecodedTradeSummaryEvent {
  readonly tradeSequenceNumber: bigint;
  readonly prevTradeSequenceNumberSlot: bigint;
  readonly side: Side;
  readonly baseLotsFilled: bigint;
  readonly quoteLotsFilled: bigint;
  readonly feeInQuoteLots: bigint;
}

export interface DecodedTriggerOrderPlacedEvent {
  readonly sequenceNumber: bigint;
  readonly prevSequenceNumberSlot: bigint;
  readonly assetId: bigint;
  readonly conditionalOrderIndex: number;
  readonly triggerPriceTicks: bigint;
  readonly executionPriceTicks: bigint;
  readonly tradeSide: Side;
  readonly triggerDirection: Direction;
  readonly orderKind: StopLossOrderKind;
  readonly maxSizeBaseLots: bigint;
  readonly fillableSizeBaseLots: bigint;
  readonly filledSizeBaseLots: bigint;
}

export interface DecodedTriggerOrderCancelledEvent {
  readonly sequenceNumber: bigint;
  readonly prevSequenceNumberSlot: bigint;
  readonly assetId: bigint;
  readonly conditionalOrderIndex: number;
  readonly triggerDirection: Direction;
}

export interface DecodedTriggerOrderExecutedEvent {
  readonly sequenceNumber: bigint;
  readonly prevSequenceNumberSlot: bigint;
  readonly assetId: bigint;
  readonly conditionalOrderIndex: number;
  readonly triggerDirection: Direction;
  readonly orderSequenceNumber: bigint;
}

export interface DecodedAdditionalFeeAccruedEvent {
  readonly orderSequenceNumber: bigint | null;
  readonly additionalFeeTenthsBps: number;
  readonly quoteLotsFilled: bigint;
  readonly feeInQuoteLots: bigint;
}

export type LogInstructionKind = "Log" | "LogEventLengths";

export interface ExecutedInstruction {
  readonly programAddress: Address;
  readonly data: Uint8Array;
  /** Full execution path: `[topLevelIndex]` or `[topLevelIndex, ...innerSiblingIndices]`. */
  readonly stackPath: readonly number[];
}

export interface ParsedPhoenixEvent {
  readonly discriminant: number;
  readonly eventType: MarketEventType | null;
  readonly data: Uint8Array;
}

export interface LogParseFailure {
  readonly message: string;
  readonly bytes: Uint8Array;
}

export interface ParsedInstructionEvents {
  /** Zero-based ordinal among non-logger Phoenix instructions in execution order. */
  readonly phoenixInstructionIndex: number;
  readonly instructionTag: bigint;
  readonly instructionName: string | null;
  readonly instructionData: Uint8Array;
  readonly stackPath: readonly number[];
  readonly events: readonly ParsedPhoenixEvent[];
  readonly failures: readonly LogParseFailure[];
}

export interface OrphanLogInstruction {
  readonly stackPath: readonly number[];
  readonly kind: LogInstructionKind;
  readonly data: Uint8Array;
}

export interface ParsedTransactionEvents {
  readonly instructions: readonly ParsedInstructionEvents[];
  readonly orphanLogs: readonly OrphanLogInstruction[];
}

const LOG_HEADER_LEN = 8;

const readTag = (bytes: Uint8Array): bigint | null => {
  if (bytes.length < 8) {
    return null;
  }
  return new DataView(bytes.buffer, bytes.byteOffset, 8).getBigUint64(0, true);
};

const LOG_TAG = readTag(DISCRIMINANTS.LOG)!;
const LOG_EVENT_LENGTHS_TAG = readTag(DISCRIMINANTS.LOG_EVENT_LENGTHS)!;

/** Reconstructs the sibling path of the next inner instruction at its reported stack height. */
export const advanceInnerPath = (
  currentPath: number[],
  stackHeight: number | null
): void => {
  const targetLen =
    stackHeight !== null && stackHeight > 1 ? stackHeight - 1 : 1;
  if (targetLen > currentPath.length) {
    while (currentPath.length < targetLen) {
      currentPath.push(0);
    }
  } else {
    currentPath.length = targetLen;
    if (currentPath.length > 0) {
      currentPath[currentPath.length - 1] =
        (currentPath[currentPath.length - 1] ?? 0) + 1;
    }
  }
};

interface WorkItem {
  readonly instructionTag: bigint;
  readonly instructionName: string | null;
  readonly instructionData: Uint8Array;
  readonly stackPath: readonly number[];
  readonly logs: Array<{ kind: LogInstructionKind; data: Uint8Array }>;
}

const pathsEqual = (a: readonly number[], b: readonly number[]): boolean =>
  a.length === b.length && a.every((v, i) => v === b[i]);

const parseLogGroup = (
  logs: readonly { kind: LogInstructionKind; data: Uint8Array }[]
): { events: ParsedPhoenixEvent[]; failures: LogParseFailure[] } => {
  const events: ParsedPhoenixEvent[] = [];
  const failures: LogParseFailure[] = [];
  const lengthsByBatch = new Map<number, number[][]>();
  const logBatches: Array<{
    batchIndex: number;
    totalEvents: number;
    payload: Uint8Array;
    raw: Uint8Array;
  }> = [];

  for (const log of logs) {
    if (log.kind === "LogEventLengths") {
      if (log.data.length < 8) {
        failures.push({
          message: `LogEventLengths payload too short: ${log.data.length} bytes`,
          bytes: log.data,
        });
        continue;
      }
      const view = new DataView(
        log.data.buffer,
        log.data.byteOffset,
        log.data.byteLength
      );
      const batchIndex = view.getUint32(0, true);
      const count = view.getUint32(4, true);
      const expectedLen = 8 + count * 2;
      if (log.data.length !== expectedLen) {
        failures.push({
          message: `LogEventLengths payload length mismatch: actual ${log.data.length}, expected ${expectedLen}`,
          bytes: log.data,
        });
        continue;
      }
      const lengths: number[] = [];
      for (let i = 0; i < count; i++) {
        lengths.push(view.getUint16(8 + i * 2, true));
      }
      const queue = lengthsByBatch.get(batchIndex);
      if (queue) {
        queue.push(lengths);
      } else {
        lengthsByBatch.set(batchIndex, [lengths]);
      }
    } else {
      if (log.data.length < LOG_HEADER_LEN) {
        failures.push({
          message: `Log payload too short: ${log.data.length} bytes`,
          bytes: log.data,
        });
        continue;
      }
      const view = new DataView(
        log.data.buffer,
        log.data.byteOffset,
        log.data.byteLength
      );
      const batchIndex = view.getUint32(0, true);
      const totalEvents = view.getUint32(4, true);
      logBatches.push({
        batchIndex,
        totalEvents,
        payload: log.data.subarray(LOG_HEADER_LEN),
        raw: log.data,
      });
    }
  }

  for (const batch of logBatches) {
    const queue = lengthsByBatch.get(batch.batchIndex);
    const lengths = queue?.shift();
    if (!lengths) {
      failures.push({
        message: `Log batch ${batch.batchIndex} had no matching LogEventLengths batch`,
        bytes: batch.raw,
      });
      continue;
    }
    let offset = 0;
    const limit = Math.min(lengths.length, batch.totalEvents);
    for (let eventIndex = 0; eventIndex < limit; eventIndex++) {
      const eventLen = lengths[eventIndex];
      if (offset + eventLen > batch.payload.length) {
        failures.push({
          message: `event ${eventIndex} in batch ${batch.batchIndex} exceeded Log payload length`,
          bytes: batch.payload.subarray(offset),
        });
        break;
      }
      const slice = batch.payload.subarray(offset, offset + eventLen);
      offset += eventLen;
      if (slice.length === 0) {
        failures.push({
          message: `event ${eventIndex} in batch ${batch.batchIndex} was empty`,
          bytes: slice,
        });
        continue;
      }
      const discriminant = slice[0];
      const eventType =
        discriminant < MARKET_EVENT_TYPES.length
          ? (MARKET_EVENT_TYPES[discriminant] ?? null)
          : null;
      if (eventType !== null) {
        const [minLen, maxLen] = MARKET_EVENT_LENGTH_BOUNDS[eventType];
        if (
          slice.length < minLen ||
          (maxLen !== null && slice.length > maxLen)
        ) {
          const expected =
            maxLen === null
              ? `>= ${minLen}`
              : minLen === maxLen
                ? `${minLen}`
                : `${minLen}..=${maxLen}`;
          failures.push({
            message: `event ${eventIndex} in batch ${batch.batchIndex} (${eventType}) has invalid payload length ${slice.length} (expected ${expected} bytes)`,
            bytes: slice,
          });
          continue;
        }
      }
      events.push({
        discriminant,
        eventType,
        data: slice,
      });
    }
  }

  return { events, failures };
};

/**
 * Parse Phoenix `Log` and `LogEventLengths` inner instructions attached to
 * executed top-level and CPI instructions.
 */
export const parseEventsFromExecutedInstructions = (
  executed: readonly ExecutedInstruction[],
  phoenixProgramAddress: Address
): ParsedTransactionEvents => {
  const workItems: WorkItem[] = [];
  const orphanLogs: OrphanLogInstruction[] = [];

  for (const ix of executed) {
    if (ix.programAddress !== phoenixProgramAddress) {
      continue;
    }
    const tag = readTag(ix.data);
    if (tag === null) {
      continue;
    }
    if (tag === LOG_TAG || tag === LOG_EVENT_LENGTHS_TAG) {
      const kind: LogInstructionKind =
        tag === LOG_TAG ? "Log" : "LogEventLengths";
      const payload = ix.data.subarray(8);
      const parentPath = ix.stackPath.slice(0, -1);
      let matched: WorkItem | undefined;
      for (let i = workItems.length - 1; i >= 0; i--) {
        if (pathsEqual(workItems[i].stackPath, parentPath)) {
          matched = workItems[i];
          break;
        }
      }
      if (matched) {
        matched.logs.push({ kind, data: payload });
      } else {
        orphanLogs.push({ stackPath: ix.stackPath, kind, data: payload });
      }
    } else {
      const info = identifyInstruction({
        programAddress: ix.programAddress,
        data: ix.data,
      });
      workItems.push({
        instructionTag: tag,
        instructionName: info.instructionName,
        instructionData: ix.data,
        stackPath: ix.stackPath,
        logs: [],
      });
    }
  }

  const instructions: ParsedInstructionEvents[] = workItems.map(
    (item, phoenixInstructionIndex) => {
      const parsed = parseLogGroup(item.logs);
      return {
        phoenixInstructionIndex,
        instructionTag: item.instructionTag,
        instructionName: item.instructionName,
        instructionData: item.instructionData,
        stackPath: item.stackPath,
        events: parsed.events,
        failures: parsed.failures,
      };
    }
  );

  return { instructions, orphanLogs };
};

const eventView = (data: Uint8Array): DataView =>
  new DataView(data.buffer, data.byteOffset, data.byteLength);

const parseSide = (byte: number): Side | null =>
  byte === 0 ? Side.Bid : byte === 1 ? Side.Ask : null;

const parseDirection = (byte: number): Direction | null =>
  byte === 0 ? Direction.GreaterThan : byte === 1 ? Direction.LessThan : null;

const parseStopLossOrderKind = (byte: number): StopLossOrderKind | null =>
  byte === 0
    ? StopLossOrderKind.IOC
    : byte === 1
      ? StopLossOrderKind.Limit
      : null;

/** Decode common fill fields from an `OrderFilled` event, or `null` if mismatched/malformed. */
export const decodeOrderFilledEvent = (
  event: ParsedPhoenixEvent
): DecodedOrderFilledEvent | null => {
  if (event.eventType !== "OrderFilled" || event.data.length !== 110) {
    return null;
  }
  const side = parseSide(event.data[9]);
  if (side === null) {
    return null;
  }
  const view = eventView(event.data);
  return {
    orderSequenceNumber: view.getBigUint64(1, true),
    side,
    priceTicks: view.getBigUint64(10, true),
    baseLotsFilled: view.getBigUint64(18, true),
    quoteLotsFilled: view.getBigUint64(26, true),
    quantityRemaining: view.getBigUint64(34, true),
    makerFeeRateMicro: view.getInt32(74, true),
  };
};

/** Decode common fill fields from a `SplineFilled` event, or `null` if mismatched/malformed. */
export const decodeSplineFilledEvent = (
  event: ParsedPhoenixEvent
): DecodedSplineFilledEvent | null => {
  if (event.eventType !== "SplineFilled" || event.data.length !== 102) {
    return null;
  }
  const side = parseSide(event.data[9]);
  if (side === null) {
    return null;
  }
  const view = eventView(event.data);
  return {
    splineSequenceNumber: view.getBigUint64(1, true),
    side,
    priceTicks: view.getBigUint64(10, true),
    baseLotsFilled: view.getBigUint64(18, true),
    quoteLotsFilled: view.getBigUint64(26, true),
    makerFeeRateMicro: view.getInt32(66, true),
  };
};

/** Decode fill and fee summary fields from a `TradeSummary` event, or `null` if mismatched/malformed. */
export const decodeTradeSummaryEvent = (
  event: ParsedPhoenixEvent
): DecodedTradeSummaryEvent | null => {
  if (event.eventType !== "TradeSummary" || event.data.length !== 106) {
    return null;
  }
  const side = parseSide(event.data[49]);
  if (side === null) {
    return null;
  }
  const view = eventView(event.data);
  return {
    tradeSequenceNumber: view.getBigUint64(33, true),
    prevTradeSequenceNumberSlot: view.getBigUint64(41, true),
    side,
    baseLotsFilled: view.getBigUint64(50, true),
    quoteLotsFilled: view.getBigUint64(58, true),
    feeInQuoteLots: view.getBigUint64(66, true),
  };
};

/** Decode trigger parameters and `conditionalOrderIndex` from a `TriggerOrderPlaced` event. */
export const decodeTriggerOrderPlacedEvent = (
  event: ParsedPhoenixEvent
): DecodedTriggerOrderPlacedEvent | null => {
  if (event.eventType !== "TriggerOrderPlaced" || event.data.length !== 120) {
    return null;
  }
  const tradeSide = parseSide(event.data[74]);
  const triggerDirection = parseDirection(event.data[75]);
  const orderKind = parseStopLossOrderKind(event.data[76]);
  if (tradeSide === null || triggerDirection === null || orderKind === null) {
    return null;
  }
  const view = eventView(event.data);
  return {
    sequenceNumber: view.getBigUint64(33, true),
    prevSequenceNumberSlot: view.getBigUint64(41, true),
    assetId: view.getBigUint64(49, true),
    conditionalOrderIndex: event.data[57],
    triggerPriceTicks: view.getBigUint64(58, true),
    executionPriceTicks: view.getBigUint64(66, true),
    tradeSide,
    triggerDirection,
    orderKind,
    maxSizeBaseLots: view.getBigUint64(77, true),
    fillableSizeBaseLots: view.getBigUint64(85, true),
    filledSizeBaseLots: view.getBigUint64(93, true),
  };
};

/** Decode `conditionalOrderIndex` and direction from a `TriggerOrderCancelled` event. */
export const decodeTriggerOrderCancelledEvent = (
  event: ParsedPhoenixEvent
): DecodedTriggerOrderCancelledEvent | null => {
  if (event.eventType !== "TriggerOrderCancelled" || event.data.length !== 59) {
    return null;
  }
  const triggerDirection = parseDirection(event.data[58]);
  if (triggerDirection === null) {
    return null;
  }
  const view = eventView(event.data);
  return {
    sequenceNumber: view.getBigUint64(33, true),
    prevSequenceNumberSlot: view.getBigUint64(41, true),
    assetId: view.getBigUint64(49, true),
    conditionalOrderIndex: event.data[57],
    triggerDirection,
  };
};

/** Decode `conditionalOrderIndex` and order sequence from a `TriggerOrderExecuted` event. */
export const decodeTriggerOrderExecutedEvent = (
  event: ParsedPhoenixEvent
): DecodedTriggerOrderExecutedEvent | null => {
  if (event.eventType !== "TriggerOrderExecuted" || event.data.length !== 67) {
    return null;
  }
  const triggerDirection = parseDirection(event.data[58]);
  if (triggerDirection === null) {
    return null;
  }
  const view = eventView(event.data);
  return {
    sequenceNumber: view.getBigUint64(33, true),
    prevSequenceNumberSlot: view.getBigUint64(41, true),
    assetId: view.getBigUint64(49, true),
    conditionalOrderIndex: event.data[57],
    triggerDirection,
    orderSequenceNumber: view.getBigUint64(59, true),
  };
};

/** Decode builder/additional fee amounts from an `AdditionalFeeAccrued` event. */
export const decodeAdditionalFeeAccruedEvent = (
  event: ParsedPhoenixEvent
): DecodedAdditionalFeeAccruedEvent | null => {
  if (event.eventType !== "AdditionalFeeAccrued") {
    return null;
  }
  const hasOrderSeq = event.data[33];
  const view = eventView(event.data);
  if (hasOrderSeq === 0 && event.data.length === 51) {
    return {
      orderSequenceNumber: null,
      additionalFeeTenthsBps: event.data[34],
      quoteLotsFilled: view.getBigUint64(35, true),
      feeInQuoteLots: view.getBigUint64(43, true),
    };
  }
  if (hasOrderSeq === 1 && event.data.length === 59) {
    return {
      orderSequenceNumber: view.getBigUint64(34, true),
      additionalFeeTenthsBps: event.data[42],
      quoteLotsFilled: view.getBigUint64(43, true),
      feeInQuoteLots: view.getBigUint64(51, true),
    };
  }
  return null;
};
