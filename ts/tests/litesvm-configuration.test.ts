import { address, getProgramDerivedAddress } from "@solana/kit";
import { describe, expect, it } from "vitest";
import {
  AdminMarketStatus,
  createMarketConfigBuilder,
  decodeGlobalConfiguration,
  decodeWithdrawQueueHeader,
  getPhoenixTraderAddress,
} from "../src";
import type { Authority, PhoenixProgramAddress } from "../src";
import {
  LocalnetConfigError,
  SdkLocalnetBuilder,
  findSdkLocalnetProgramPaths,
  isSdkLocalnetVmRequired,
} from "../src/litesvm";

const programPaths = findSdkLocalnetProgramPaths();
const vmIt = programPaths || isSdkLocalnetVmRequired() ? it : it.skip;

describe("LiteSVM configurable exchange configuration", () => {
  vmIt(
    "applies custom configuration to on-chain accounts, live metadata, dynamic actors, and PDA traders",
    async () => {
      if (!programPaths) {
        throw new Error("Phoenix/Ember SBF programs are required");
      }

      const customMarket = createMarketConfigBuilder()
        .symbol("CUSTOM")
        .baseLotDecimals(3)
        .tickSizeInQuoteLotsPerBaseLot(25n)
        .isolatedOnly(true)
        .fees({ takerFeeMicro: 400, makerFeeMicro: -100 })
        .openInterestCap(300_000n)
        .build();

      const context = await new SdkLocalnetBuilder(programPaths)
        .market(customMarket)
        .build();

      let metadata = await context.metadata();
      expect(metadata.markets.size).toBe(3);
      let market = metadata.getMarket("CUSTOM")!;
      expect([market.baseLotDecimals, market.tickSize]).toEqual([3, 25n]);
      expect(market.isolatedOnly).toBe(true);
      expect(market.takerFee).toBe(0.0004);
      expect(market.makerFee).toBe(-0.0001);
      expect(market.leverageTiers[0]?.maxLeverage).toBe(20n);
      expect(market.riskFactors.maintenanceBps).toBe(6700);

      await context.setMarketFees("CUSTOM", {
        takerFeeMicro: 750,
        makerFeeMicro: 0,
      });
      await context.setMarketStatus("CUSTOM", AdminMarketStatus.Paused);
      await context.setOpenInterestCap("CUSTOM", 123_456n);
      await context.setRiskFactors("CUSTOM", {
        maintenanceBps: 6000,
        backstopBps: 4500,
        highRiskBps: 1000,
      });
      await context.setWithdrawalParameters({
        depositCooldownPeriodInSlots: 23n,
        withdrawalFee: 17n,
        enqueueingFee: 11n,
      });
      await context.setWithdrawalRateLimits({
        maxBudget: 90_000_000n,
        replenishAmountPerSlot: 8_000_000n,
      });

      metadata = await context.metadata();
      market = metadata.getMarket("CUSTOM")!;
      expect(market.takerFee).toBe(0.00075);
      expect(market.makerFee).toBe(0);
      expect(market.marketStatus).toBe("Paused");
      expect(market.openInterestCapBaseLots).toBe(123_456n);
      expect(market.riskFactors.maintenanceBps).toBe(6000);

      const global = decodeGlobalConfiguration(
        context.accountData(address(context.fixture.addresses.globalConfig))
      );
      expect(global.depositCooldownPeriodInSlots).toBe(23n);

      const queue = decodeWithdrawQueueHeader(
        context.accountData(address(context.fixture.addresses.withdrawQueue))
      );
      expect(queue.withdrawalFee).toBe(17n);
      expect(queue.enqueuingFee).toBe(11n);
      expect(queue.withdrawThrottle.maxBudget).toBe(90_000_000n);
      expect(queue.withdrawThrottle.replenishAmountPerSlot).toBe(8_000_000n);

      const activated = await context.setMarketStatus(
        "CUSTOM",
        AdminMarketStatus.Active
      );
      expect(activated.events().instructions.length).toBeGreaterThan(0);

      // Invalid admin updates wrap ConfigError into LocalnetConfigError (avoiding cross-bundle instanceof issues).
      await expect(
        context.setRiskFactors("CUSTOM", {
          maintenanceBps: 4000,
          backstopBps: 5000,
          highRiskBps: 2000,
        })
      ).rejects.toMatchObject({
        name: "LocalnetConfigError",
        code: "instruction",
      });
      await expect(
        context.setMarketFees("CUSTOM", {
          takerFeeMicro: Number.NaN,
          makerFeeMicro: -20,
        })
      ).rejects.toBeInstanceOf(LocalnetConfigError);

      await context.moveMarketPriceUsd("CUSTOM", 125.0);

      // Dynamic actors start with exact requested USDC collateral and capabilities.
      const depositor = await context.addActor("vaultDepositor", 10_000_000n);
      expect((await context.margin(depositor)).collateralQuoteLots).toBe(
        10_000_000n
      );
      await expect(
        context.addActor("vaultDepositor", 0n)
      ).rejects.toMatchObject({
        name: "LocalnetConfigError",
        code: "duplicate_actor",
      });
      await expect(context.addActor("", 0n)).rejects.toBeInstanceOf(
        LocalnetConfigError
      );

      // PDA traders register and fund without signing while preserving cooldown.
      const phoenixProgram = address(
        context.fixture.programs.phoenixEternal
      ) as PhoenixProgramAddress;
      const [vaultPda] = await getProgramDerivedAddress({
        programAddress: phoenixProgram,
        seeds: ["vault"],
      });
      const pdaActor = await context.addPdaTrader(vaultPda, 25_000_000n);
      const expectedTrader = await getPhoenixTraderAddress(
        vaultPda as Authority,
        0,
        0,
        phoenixProgram
      );
      expect(pdaActor.traderAccount).toBe(expectedTrader);
      expect((await context.margin(pdaActor)).collateralQuoteLots).toBe(
        25_000_000n
      );

      const globalAfter = decodeGlobalConfiguration(
        context.accountData(address(context.fixture.addresses.globalConfig))
      );
      expect(globalAfter.depositCooldownPeriodInSlots).toBe(23n);

      // A PDA actor is never registered as an EOA signer.
      await expect(context.trySend([], pdaActor)).rejects.toThrow();
    }
  );
});
