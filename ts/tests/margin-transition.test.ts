import type { MarginRiskState } from "@/margin/types";
import { describe, expect, it } from "vitest";
import { isMarginTransitionAllowed } from "@/margin/collateralSwap";

/**
 * Parity tests for `validate_margin_state_change` in
 * program-core/exchange/src/margin.rs. Each case names the (pre, post)
 * risk-state pair it pins, so a future divergence points straight at the
 * matching Rust arm.
 */
const totals = (
  riskState: MarginRiskState,
  effectiveCollateralQuoteLots: string,
  initialMarginQuoteLots: string
) => ({
  effectiveCollateralQuoteLots,
  initialMarginQuoteLots,
  riskState,
});

describe("isMarginTransitionAllowed", () => {
  describe("from underwater", () => {
    it("allows recovery only without increasing initial margin", () => {
      const before = totals("underwater", "-100", "1000");

      for (const post of [
        totals("healthy", "2000", "1000"),
        totals("unhealthy", "900", "1000"),
        totals("zeroCollateralNoPositions", "0", "0"),
      ]) {
        expect(isMarginTransitionAllowed(before, post)).toBe(true);
      }

      for (const post of [
        totals("healthy", "2000", "1100"),
        totals("unhealthy", "900", "1100"),
      ]) {
        expect(isMarginTransitionAllowed(before, post)).toBe(false);
      }
    });

    it("allows staying underwater when neither leg worsens", () => {
      const before = totals("underwater", "-100", "1000");

      // Both unchanged: the chain's `<=` and `>=` accept this.
      expect(
        isMarginTransitionAllowed(before, totals("underwater", "-100", "1000"))
      ).toBe(true);
      // Margin down, collateral flat.
      expect(
        isMarginTransitionAllowed(before, totals("underwater", "-100", "900"))
      ).toBe(true);
    });

    it("rejects staying underwater when either leg worsens", () => {
      const before = totals("underwater", "-100", "1000");

      // Margin improves but collateral drops — an OR would wrongly allow this.
      expect(
        isMarginTransitionAllowed(before, totals("underwater", "-200", "900"))
      ).toBe(false);
      // Collateral improves but margin grows — likewise.
      expect(
        isMarginTransitionAllowed(before, totals("underwater", "-50", "1100"))
      ).toBe(false);
    });
  });

  describe("into underwater", () => {
    it("rejects from healthy and from unhealthy", () => {
      const post = totals("underwater", "-1", "1000");

      expect(
        isMarginTransitionAllowed(totals("healthy", "2000", "1000"), post)
      ).toBe(false);
      expect(
        isMarginTransitionAllowed(totals("unhealthy", "900", "1000"), post)
      ).toBe(false);
    });
  });

  describe("zero collateral, no positions", () => {
    it("cannot be traded out of", () => {
      const before = totals("zeroCollateralNoPositions", "0", "0");

      expect(
        isMarginTransitionAllowed(before, totals("healthy", "2000", "1000"))
      ).toBe(false);
      expect(
        isMarginTransitionAllowed(before, totals("unhealthy", "900", "1000"))
      ).toBe(false);
    });

    it("can be reached from any tradable state", () => {
      const post = totals("zeroCollateralNoPositions", "0", "0");

      expect(
        isMarginTransitionAllowed(totals("healthy", "2000", "1000"), post)
      ).toBe(true);
      expect(
        isMarginTransitionAllowed(totals("unhealthy", "900", "1000"), post)
      ).toBe(true);
    });
  });

  describe("from healthy", () => {
    it("allows staying healthy and rejects dropping to unhealthy", () => {
      const before = totals("healthy", "2000", "1000");

      expect(
        isMarginTransitionAllowed(before, totals("healthy", "1800", "1000"))
      ).toBe(true);
      expect(
        isMarginTransitionAllowed(before, totals("unhealthy", "900", "1000"))
      ).toBe(false);
    });
  });

  describe("from unhealthy", () => {
    it("allows recovering to healthy even when margin grows", () => {
      expect(
        isMarginTransitionAllowed(
          totals("unhealthy", "900", "1000"),
          totals("healthy", "5000", "2000")
        )
      ).toBe(true);
    });

    it("rejects growing the initial margin requirement", () => {
      expect(
        isMarginTransitionAllowed(
          totals("unhealthy", "900", "1000"),
          totals("unhealthy", "950", "1100")
        )
      ).toBe(false);
    });

    it("requires the margin-to-collateral ratio not to worsen", () => {
      const before = totals("unhealthy", "900", "1000");

      // Margin halves, collateral falls less than proportionally: ratio improves.
      expect(
        isMarginTransitionAllowed(before, totals("unhealthy", "800", "500"))
      ).toBe(true);
      // Margin flat, collateral falls: ratio worsens. This is the arm that
      // returns InvalidStateChange on-chain, and the one a missing taker fee
      // in the simulated fill hides from the client.
      expect(
        isMarginTransitionAllowed(before, totals("unhealthy", "800", "1000"))
      ).toBe(false);
    });

    it("rejects landing on zero collateral while margin remains", () => {
      expect(
        isMarginTransitionAllowed(
          totals("unhealthy", "-100", "1000"),
          totals("unhealthy", "0", "1000")
        )
      ).toBe(false);
    });
  });
});
