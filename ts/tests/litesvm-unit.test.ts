import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { address } from "@solana/kit";
import { describe, expect, it } from "vitest";
import {
  Direction,
  Side,
  StopLossOrderKind,
  createMarketConfigBuilder,
  getPhoenixProgramAddress,
} from "../src";
import { DISCRIMINANTS } from "../src/core/discriminants";
import {
  LocalnetLiquidityError,
  MakerLiquidity,
  SdkLocalnetBuildError,
  SdkLocalnetBuilder,
  SplineLiquidity,
  TICKS_UPPER_BOUND,
  decodeAdditionalFeeAccruedEvent,
  decodeOrderFilledEvent,
  decodeTradeSummaryEvent,
  decodeTriggerOrderPlacedEvent,
  findSdkLocalnetProgramPaths,
  fixturePriceToTicks,
  litesvmErrorToTransactionError,
  parseEventsFromExecutedInstructions,
  validateInitialPrice,
  type SdkLocalnetProgramPaths,
} from "../src/litesvm";

const missingPrograms = (): SdkLocalnetProgramPaths => ({
  phoenixEternal: "missing-phoenix.so",
  ember: "missing-ember.so",
});

const concat = (...parts: Uint8Array[]): Uint8Array => {
  const total = parts.reduce((sum, p) => sum + p.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
};

describe("LiteSVM unit helpers (no SBF required)", () => {
  it("rejects duplicate market symbols before loading programs", async () => {
    const market = createMarketConfigBuilder().symbol("SOL").build();
    await expect(
      new SdkLocalnetBuilder(missingPrograms())
        .market(market)
        .market(market)
        .build()
    ).rejects.toMatchObject({
      name: "SdkLocalnetBuildError",
      code: "duplicate_market",
      symbol: "SOL",
    });
  });

  it("rejects invalid initial prices before creating fixture metadata", async () => {
    const market = createMarketConfigBuilder().symbol("SOL").build();
    for (const price of [
      { value: 0n, expo: 3 },
      { value: 12345n, expo: 4 },
      { value: 1n, expo: 255 },
    ]) {
      await expect(
        new SdkLocalnetBuilder(missingPrograms())
          .marketWithPrice(market, price)
          .build()
      ).rejects.toBeInstanceOf(SdkLocalnetBuildError);
    }

    expect(validateInitialPrice(market, { value: 125n, expo: 0 })).toEqual([
      125_000n,
      125_000n,
    ]);

    // Ticks exceeding TICKS_UPPER_BOUND (4_294_967_295) must fail before VM setup.
    expect(
      fixturePriceToTicks({ value: TICKS_UPPER_BOUND, expo: 3 }, 1n, 3, 6)
    ).toBe(TICKS_UPPER_BOUND);
    expect(() =>
      fixturePriceToTicks({ value: TICKS_UPPER_BOUND + 1n, expo: 3 }, 1n, 3, 6)
    ).toThrow(/TICKS_UPPER_BOUND/);
    const highTickMarket = createMarketConfigBuilder()
      .symbol("SOL")
      .tickSizeInQuoteLotsPerBaseLot(1n)
      .baseLotDecimals(3)
      .build();
    expect(
      validateInitialPrice(highTickMarket, {
        value: TICKS_UPPER_BOUND,
        expo: 3,
      })
    ).toEqual([TICKS_UPPER_BOUND, TICKS_UPPER_BOUND]);
    expect(() =>
      validateInitialPrice(highTickMarket, {
        value: TICKS_UPPER_BOUND + 1n,
        expo: 3,
      })
    ).toThrow(SdkLocalnetBuildError);
  });

  it("computes spline tick regions cleanly without intermediate overflow", () => {
    const maxU64 = 0xffff_ffff_ffff_ffffn;
    const regions = SplineLiquidity.default()
      .depthBps(9000)
      .regions(4)
      .tickRegions(maxU64);
    expect(regions).toHaveLength(4);
    for (let i = 0; i < regions.length - 1; i++) {
      expect(regions[i]?.endOffset).toBe(regions[i + 1]?.startOffset);
    }

    expect(() =>
      SplineLiquidity.default()
        .spreadBps(0xffff_ffff)
        .depthBps(0xffff_ffff)
        .tickRegions(100n)
    ).toThrow(LocalnetLiquidityError);

    expect(() => MakerLiquidity.default().levels(0).validate()).toThrow(
      LocalnetLiquidityError
    );
    expect(() =>
      MakerLiquidity.default()
        .spreadBps(6000)
        .spacingBps(4000)
        .levels(2)
        .validate()
    ).toThrow(LocalnetLiquidityError);
  });

  it("parses batched LogEventLengths + Log instructions across top-level and CPI stack paths", () => {
    const phoenix = getPhoenixProgramAddress();
    const otherProgram = address("11111111111111111111111111111111");

    // Two events with valid Borsh lengths: OrderFilled (110 bytes) and TradeSummary (106 bytes)
    const ev1 = new Uint8Array(110);
    ev1[0] = 3; // OrderFilled
    const ev1View = new DataView(ev1.buffer);
    ev1View.setBigUint64(1, 42n, true);
    ev1[9] = Side.Ask;
    ev1View.setBigUint64(10, 100_000n, true);
    ev1View.setBigUint64(18, 25n, true);
    ev1View.setBigUint64(26, 2_500_000n, true);
    ev1View.setBigUint64(34, 75n, true);
    ev1View.setInt32(74, -20, true);

    const ev2 = new Uint8Array(106);
    ev2[0] = 6; // TradeSummary
    const ev2View = new DataView(ev2.buffer);
    ev2View.setBigUint64(33, 99n, true);
    ev2View.setBigUint64(41, 10n, true);
    ev2[49] = Side.Bid;
    ev2View.setBigUint64(50, 25n, true);
    ev2View.setBigUint64(58, 2_500_000n, true);
    ev2View.setBigUint64(66, 1_250n, true);

    // LogEventLengths payload: batch_index (u32), count (u32), u16 lengths[]
    const lengthsPayload = new Uint8Array(8 + 2 * 2);
    const lengthsView = new DataView(lengthsPayload.buffer);
    lengthsView.setUint32(0, 0, true);
    lengthsView.setUint32(4, 2, true);
    lengthsView.setUint16(8, ev1.length, true);
    lengthsView.setUint16(10, ev2.length, true);
    // Log payload: batch_index (u32), total_events (u32), concatenated event bytes
    const logHeader = new Uint8Array(8);
    const logHeaderView = new DataView(logHeader.buffer);
    logHeaderView.setUint32(0, 0, true);
    logHeaderView.setUint32(4, 2, true);

    const parsed = parseEventsFromExecutedInstructions(
      [
        {
          programAddress: otherProgram,
          data: new Uint8Array([1, 2, 3]),
          stackPath: [0],
        },
        {
          programAddress: phoenix,
          data: concat(DISCRIMINANTS.PLACE_MARKET_ORDER, new Uint8Array([2])),
          stackPath: [0, 0],
        },
        {
          programAddress: phoenix,
          data: concat(DISCRIMINANTS.LOG_EVENT_LENGTHS, lengthsPayload),
          stackPath: [0, 0, 0],
        },
        {
          programAddress: phoenix,
          data: concat(DISCRIMINANTS.LOG, logHeader, ev1, ev2),
          stackPath: [0, 0, 1],
        },
        // Orphan log at root with no parent Phoenix instruction
        {
          programAddress: phoenix,
          data: concat(DISCRIMINANTS.LOG, logHeader, ev1),
          stackPath: [1],
        },
      ],
      phoenix
    );

    expect(parsed.instructions).toHaveLength(1);
    expect(parsed.instructions[0]?.phoenixInstructionIndex).toBe(0);
    expect(parsed.instructions[0]?.stackPath).toEqual([0, 0]);
    expect(parsed.instructions[0]?.events.map((e) => e.eventType)).toEqual([
      "OrderFilled",
      "TradeSummary",
    ]);
    expect(parsed.instructions[0]?.failures).toHaveLength(0);
    expect(parsed.orphanLogs).toHaveLength(1);
    expect(parsed.orphanLogs[0]?.kind).toBe("Log");

    expect(decodeOrderFilledEvent(parsed.instructions[0]!.events[0]!)).toEqual({
      orderSequenceNumber: 42n,
      side: Side.Ask,
      priceTicks: 100_000n,
      baseLotsFilled: 25n,
      quoteLotsFilled: 2_500_000n,
      quantityRemaining: 75n,
      makerFeeRateMicro: -20,
    });
    expect(decodeTradeSummaryEvent(parsed.instructions[0]!.events[1]!)).toEqual(
      {
        tradeSequenceNumber: 99n,
        prevTradeSequenceNumberSlot: 10n,
        side: Side.Bid,
        baseLotsFilled: 25n,
        quoteLotsFilled: 2_500_000n,
        feeInQuoteLots: 1_250n,
      }
    );
  });

  it("reports parse failures for truncated known events and decodes conditional/fee events", () => {
    const phoenix = getPhoenixProgramAddress();
    const truncatedOrderFilled = new Uint8Array([3]); // 1-byte truncated OrderFilled
    const triggerPlaced = new Uint8Array(120);
    triggerPlaced[0] = 58; // TriggerOrderPlaced
    const tpView = new DataView(triggerPlaced.buffer);
    tpView.setBigUint64(33, 7n, true);
    tpView.setBigUint64(41, 6n, true);
    tpView.setBigUint64(49, 1n, true);
    triggerPlaced[57] = 5; // conditionalOrderIndex
    tpView.setBigUint64(58, 110_000n, true);
    tpView.setBigUint64(66, 115_000n, true);
    triggerPlaced[74] = Side.Bid;
    triggerPlaced[75] = Direction.GreaterThan;
    triggerPlaced[76] = StopLossOrderKind.IOC;
    tpView.setBigUint64(77, 100n, true);
    tpView.setBigUint64(85, 100n, true);
    tpView.setBigUint64(93, 0n, true);

    const additionalFee = new Uint8Array(51);
    additionalFee[0] = 71; // AdditionalFeeAccrued
    additionalFee[33] = 0; // order_sequence_number = None
    additionalFee[34] = 50; // 5 bps
    const afView = new DataView(additionalFee.buffer);
    afView.setBigUint64(35, 1_000_000n, true);
    afView.setBigUint64(43, 500n, true);

    const lengthsPayload = new Uint8Array(8 + 3 * 2);
    const lView = new DataView(lengthsPayload.buffer);
    lView.setUint32(0, 0, true);
    lView.setUint32(4, 3, true);
    lView.setUint16(8, truncatedOrderFilled.length, true);
    lView.setUint16(10, triggerPlaced.length, true);
    lView.setUint16(12, additionalFee.length, true);

    const logHeader = new Uint8Array(8);
    const hView = new DataView(logHeader.buffer);
    hView.setUint32(0, 0, true);
    hView.setUint32(4, 3, true);

    const parsed = parseEventsFromExecutedInstructions(
      [
        {
          programAddress: phoenix,
          data: concat(DISCRIMINANTS.PLACE_MARKET_ORDER, new Uint8Array([1])),
          stackPath: [0],
        },
        {
          programAddress: phoenix,
          data: concat(DISCRIMINANTS.LOG_EVENT_LENGTHS, lengthsPayload),
          stackPath: [0, 0],
        },
        {
          programAddress: phoenix,
          data: concat(
            DISCRIMINANTS.LOG,
            logHeader,
            truncatedOrderFilled,
            triggerPlaced,
            additionalFee
          ),
          stackPath: [0, 1],
        },
      ],
      phoenix
    );

    expect(parsed.instructions[0]?.failures).toHaveLength(1);
    expect(parsed.instructions[0]?.failures[0]?.message).toContain(
      "OrderFilled"
    );
    expect(parsed.instructions[0]?.events.map((e) => e.eventType)).toEqual([
      "TriggerOrderPlaced",
      "AdditionalFeeAccrued",
    ]);
    expect(
      decodeTriggerOrderPlacedEvent(parsed.instructions[0]!.events[0]!)
    ).toEqual({
      sequenceNumber: 7n,
      prevSequenceNumberSlot: 6n,
      assetId: 1n,
      conditionalOrderIndex: 5,
      triggerPriceTicks: 110_000n,
      executionPriceTicks: 115_000n,
      tradeSide: Side.Bid,
      triggerDirection: Direction.GreaterThan,
      orderKind: StopLossOrderKind.IOC,
      maxSizeBaseLots: 100n,
      fillableSizeBaseLots: 100n,
      filledSizeBaseLots: 0n,
    });
    expect(
      decodeAdditionalFeeAccruedEvent(parsed.instructions[0]!.events[1]!)
    ).toEqual({
      orderSequenceNumber: null,
      additionalFeeTenthsBps: 50,
      quoteLotsFilled: 1_000_000n,
      feeInQuoteLots: 500n,
    });
  });

  it("discovers phoenix_flicker.so and rejects PHOENIX_MAINNET_BPF_PROGRAMS mode", () => {
    const root = mkdtempSync(join(tmpdir(), "rise-programs-"));
    const prevMainnet = process.env.PHOENIX_MAINNET_BPF_PROGRAMS;
    try {
      delete process.env.PHOENIX_MAINNET_BPF_PROGRAMS;
      const deployDir = join(root, "programs/target/deploy");
      mkdirSync(deployDir, { recursive: true });
      writeFileSync(join(deployDir, "phoenix_eternal.so"), new Uint8Array([1]));
      writeFileSync(
        join(deployDir, "phoenix_ember_program.so"),
        new Uint8Array([1])
      );
      writeFileSync(join(deployDir, "phoenix_flicker.so"), new Uint8Array([1]));

      const found = findSdkLocalnetProgramPaths({ repoRoot: root });
      expect(found?.flicker).toBe(join(deployDir, "phoenix_flicker.so"));

      process.env.PHOENIX_MAINNET_BPF_PROGRAMS = "1";
      expect(() => findSdkLocalnetProgramPaths({ repoRoot: root })).toThrow(
        /Rust-only/
      );
    } finally {
      if (prevMainnet === undefined) {
        delete process.env.PHOENIX_MAINNET_BPF_PROGRAMS;
      } else {
        process.env.PHOENIX_MAINNET_BPF_PROGRAMS = prevMainnet;
      }
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("converts litesvm instruction errors to @solana/kit TransactionError", () => {
    const customErr = litesvmErrorToTransactionError({
      index: 2,
      err: () => ({ code: 20481 }),
    } as never);
    expect(customErr).toEqual({
      InstructionError: [2, { Custom: 20481 }],
    });

    const fieldlessErr = litesvmErrorToTransactionError({
      index: 0,
      err: () => 2, // InvalidInstructionData
    } as never);
    expect(fieldlessErr).toEqual({
      InstructionError: [0, "InvalidInstructionData"],
    });
  });
});
