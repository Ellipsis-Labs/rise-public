import { describe, expect, it } from "vitest";

import { NotificationItemSchema } from "@/api/notifications/types";

const reduceOnlyOrderReduced = {
  source: "event",
  id: 42,
  slot: 100,
  slotIndex: 1,
  instructionIndex: 2,
  eventIndex: 3,
  recipientIndex: 0,
  createdAt: "2026-11-13T00:00:00Z",
  acked: false,
  notificationType: "reduce_only_order_reduced",
  data: {
    slot: "100",
    slotIndex: 1,
    timestamp: "1763000000",
    symbol: "SOL-PERP",
    orderSequenceNumber: "7",
    side: "ask",
    trader: "TraderPubkey11111111111111111111111111111111",
    priceInTicks: "1234",
    baseLotsReleased: "-30",
    quoteLotsReleased: "300",
    baseLotsRemaining: "20",
    orderbookSequenceNumber: "9",
    reason: "ReduceOnlyUnfillable",
  },
  details: {
    type: "reduceOnlyOrderReduced",
    symbol: "SOL-PERP",
    side: "ask",
    baseLotsReleased: -30,
    baseLotsRemaining: 20,
  },
};

describe("reduce_only_order_reduced notification", () => {
  it("parses as its own type instead of the unknown fallback", () => {
    expect(NotificationItemSchema.parse(reduceOnlyOrderReduced)).toMatchObject({
      notificationType: "reduce_only_order_reduced",
      details: reduceOnlyOrderReduced.details,
    });
  });

  it("rejects the details of another notification type", () => {
    expect(() =>
      NotificationItemSchema.parse({
        ...reduceOnlyOrderReduced,
        details: {
          ...reduceOnlyOrderReduced.details,
          type: "riskEngineCancelOrder",
        },
      })
    ).toThrow();
  });
});
