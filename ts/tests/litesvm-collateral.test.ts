import { describe, expect, it } from "vitest";
import {
  CollateralConfig,
  CollateralError,
  SdkLocalnetContext,
  findSdkLocalnetProgramPaths,
  isSdkLocalnetVmRequired,
} from "../src/litesvm";

const programPaths = findSdkLocalnetProgramPaths();
const vmIt = programPaths || isSdkLocalnetVmRequired() ? it : it.skip;

describe("LiteSVM multi-collateral helpers", () => {
  vmIt(
    "holds USDC, native SOL, cbBTC, and custom SPL collateral together and updates margin on price moves",
    async () => {
      if (!programPaths) {
        throw new Error("Phoenix SBF artifacts required");
      }
      const exchange = await SdkLocalnetContext.builder(programPaths).build();
      const taker = exchange.getActor("taker0");

      await exchange.fundCollateral(taker, "SOL", 10_000_000_000n);
      await exchange.depositCollateral(taker, "SOL", 10_000_000_000n);
      await exchange.fundCollateral(taker, "cbBTC", 100_000_000n);
      await exchange.depositCollateral(taker, "cbBTC", 100_000_000n);

      let metadata = await exchange.metadata();
      const solParam = metadata.spotCollateralParams.find(
        (p) => p.symbol === "SOL"
      );
      const btcParam = metadata.spotCollateralParams.find(
        (p) => p.symbol === "cbBTC"
      );
      expect(solParam?.currGlobalBalance).toBe(10_000_000_000n);
      expect(btcParam?.currGlobalBalance).toBe(100_000_000n);

      await expect(
        exchange.addCollateral(new CollateralConfig("SOL", 9, 150.0))
      ).rejects.toBeInstanceOf(CollateralError);

      const before = (await exchange.margin(taker))
        .effectiveCollateralQuoteLots;
      await exchange.setCollateralPrice("cbBTC", 50_000.0);
      metadata = await exchange.metadata();
      const btcUpdated = metadata.spotCollateralParams.find(
        (p) => p.symbol === "cbBTC"
      );
      expect(btcUpdated?.oraclePrice?.ticks).toBe(50_000_000n);

      const after = (await exchange.margin(taker)).effectiveCollateralQuoteLots;
      // 1 BTC loses $50k, valued with a 20% haircut = $40k = 40,000,000,000 quote lots.
      expect(before - after).toBe(40_000_000_000n);

      await exchange.setCollateralPrice("SOL", 100.0);
      expect(
        after - (await exchange.margin(taker)).effectiveCollateralQuoteLots
      ).toBe(400_000_000n);

      await exchange.withdrawCollateral(taker, "cbBTC", 50_000_000n);
      await exchange.withdrawCollateral(taker, "SOL", 5_000_000_000n);

      // Unrepresentable spot price must fail before registering the symbol/mint
      // so a corrected retry can reuse the symbol.
      await expect(
        exchange.addCollateral(new CollateralConfig("TEST", 6, 5_000_000.0))
      ).rejects.toBeInstanceOf(CollateralError);

      // A plain object without `options`, as callers passed before risk
      // options existed, still registers with the default risk parameters.
      await exchange.addCollateral({
        symbol: "TEST",
        decimals: 6,
        priceUsd: 2.0,
      });
      await expect(
        exchange.setCollateralPrice("TEST", 5_000_000.0)
      ).rejects.toBeInstanceOf(CollateralError);

      await exchange.setCollateralPrice("TEST", 3.0);
      expect(exchange.collateralAsset("TEST").metadata.oraclePrice?.ticks).toBe(
        3000n
      );

      await exchange.fundCollateral(taker, "TEST", 10_000_000n);
      await exchange.depositCollateral(taker, "TEST", 10_000_000n);

      const beforeUsdc = (await exchange.margin(taker)).collateralQuoteLots;
      await exchange.fundCollateral(taker, "USDC", 100_000_000n);
      await exchange.depositCollateral(taker, "USDC", 100_000_000n);
      expect(
        (await exchange.margin(taker)).collateralQuoteLots - beforeUsdc
      ).toBe(100_000_000n);

      const withdrawn = await exchange.withdrawCollateral(
        taker,
        "USDC",
        100_000_000n
      );
      expect(withdrawn.events().instructions.length).toBeGreaterThan(0);

      // Collateral helper failures expose decoded LocalnetTransactionError fields.
      try {
        await exchange.withdrawCollateral(taker, "SOL", 999_000_000_000n);
        throw new Error("expected withdrawCollateral error");
      } catch (error) {
        expect(error).toBeInstanceOf(CollateralError);
        const colErr = error as CollateralError;
        expect(colErr.code).toBe("transaction");
        expect(colErr.transactionError?.errorName()).not.toBeNull();
      }
    }
  );
});
