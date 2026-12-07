import { describe, expect, it, vi } from "vitest";

import { TwapSnapshotSchema } from "@/index";
import { V1TradersClient } from "@/api/traders/client";
import type { HttpTransport } from "@/http/transport";
import snapshot from "./mocks/twap-snapshot.json";

describe("TWAP HTTP response", () => {
  it("preserves dust parameters through the trader read client", async () => {
    const fetch = vi.fn<HttpTransport["fetch"]>(async () =>
      Response.json(snapshot)
    );
    const client = new V1TradersClient({ fetch });
    const params = { traderPdaIndex: 0, traderSubaccountIndex: 0, assetId: 0 };

    await expect(client.getTwap(snapshot.authority, params)).resolves.toEqual(
      snapshot
    );
    expect(fetch).toHaveBeenCalledWith(
      "GET",
      `/v1/trader/${snapshot.authority}/twap`,
      { params },
      undefined
    );
  });

  it.each([
    { nDustOrders: 0, dustOrderSize: 0 },
    { nDustOrders: 0, dustOrderSize: 7 },
    { nDustOrders: 2, dustOrderSize: 7 },
    { nDustOrders: 2, dustOrderSize: null },
  ])("preserves zero, legacy and multiple-dust sizes: %j", (dust) => {
    const payload = {
      ...snapshot,
      accounts: [
        {
          ...snapshot.accounts[0],
          order: { ...snapshot.accounts[0].order, ...dust },
        },
      ],
    };
    expect(TwapSnapshotSchema.parse(payload)).toEqual(payload);
  });

  it("accepts snapshots from servers without dust fields", () => {
    const payload = structuredClone(snapshot);
    const legacyOrder = payload.accounts[0].order;
    expect(legacyOrder).toBeDefined();
    if (!legacyOrder) {
      throw new Error("Expected active TWAP fixture");
    }
    Reflect.deleteProperty(legacyOrder, "nDustOrders");
    Reflect.deleteProperty(legacyOrder, "dustOrderSize");
    const order = TwapSnapshotSchema.parse(payload).accounts[0].order;
    expect(order?.nDustOrders).toBeUndefined();
    expect(order?.dustOrderSize).toBeUndefined();
  });

  it("accepts a snapshot without terminal events or fabricated reasons", () => {
    const parsed = TwapSnapshotSchema.parse(snapshot);

    expect(parsed).toEqual(snapshot);
    expect(parsed.terminalEvents).toBeUndefined();
    expect(parsed.accounts[0].order).not.toHaveProperty("errorCode");
    expect(parsed).not.toHaveProperty("statusRevision");
  });

  it.each([
    "CANCELLED_INSUFFICIENT_MARGIN",
    "CANCELLED_INSUFFICIENT_FUNDS",
    "CANCELLED_POSITION_NOT_REDUCIBLE",
    "EXPIRED_INCOMPLETE",
    "FUTURE_SERVER_ERROR_CODE",
  ])("preserves terminal reason %s and live event metadata", (errorCode) => {
    const payload = {
      ...snapshot,
      terminalEvents: [
        {
          eventId: "twap:77:10:2:3",
          twapAccount: snapshot.accounts[0].twapAccount,
          orderSequenceNumber: 77,
          errorCode,
        },
      ],
    };

    expect(TwapSnapshotSchema.parse(payload)).toEqual(payload);
  });

  it("preserves exact final fill totals in live completion events", () => {
    const payload = {
      ...snapshot,
      completedEvents: [
        {
          eventId: "twap:77:10:2:3",
          twapAccount: snapshot.accounts[0].twapAccount,
          orderSequenceNumber: 77,
          baseLotsFilled: "403",
          quoteCashFlowLots: "9007199254740993",
        },
      ],
    };
    expect(TwapSnapshotSchema.parse(payload)).toEqual(payload);
  });

  it("does not expose retired active-status fields", () => {
    const payload = {
      ...snapshot,
      statusRevision: "9007199254740993",
      accounts: [
        {
          ...snapshot.accounts[0],
          order: {
            ...snapshot.accounts[0].order,
            errorCode: "RETRYING_CHILD_UNFILLED",
          },
        },
      ],
    };
    const parsed = TwapSnapshotSchema.parse(payload);

    expect(parsed).not.toHaveProperty("statusRevision");
    expect(parsed.accounts[0].order).not.toHaveProperty("errorCode");
    expect(parsed.terminalEvents).toBeUndefined();
  });

  it.each([
    { eventId: 1 },
    { twapAccount: 1 },
    { orderSequenceNumber: "77" },
    { errorCode: 1 },
    { errorCode: null },
  ])("rejects invalid terminal event types: %j", (invalid) => {
    const payload = {
      ...snapshot,
      terminalEvents: [
        {
          eventId: "twap:77:10:2:3",
          twapAccount: snapshot.accounts[0].twapAccount,
          orderSequenceNumber: 77,
          errorCode: "CANCELLED_INSUFFICIENT_MARGIN",
          ...invalid,
        },
      ],
    };

    expect(TwapSnapshotSchema.safeParse(payload).success).toBe(false);
  });

  it.each(["eventId", "twapAccount", "orderSequenceNumber", "errorCode"])(
    "rejects a terminal event missing %s",
    (field) => {
      const event: Record<string, unknown> = {
        eventId: "twap:77:10:2:3",
        twapAccount: snapshot.accounts[0].twapAccount,
        orderSequenceNumber: 77,
        errorCode: "CANCELLED_INSUFFICIENT_MARGIN",
      };
      delete event[field];

      expect(
        TwapSnapshotSchema.safeParse({ ...snapshot, terminalEvents: [event] })
          .success
      ).toBe(false);
    }
  );
});
