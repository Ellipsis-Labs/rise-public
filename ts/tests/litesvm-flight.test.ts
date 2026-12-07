import { describe, expect, it } from "vitest";
import { Side, flight } from "../src";
import {
  FlightSetupError,
  LocalnetTransactionError,
  SdkLocalnetContext,
  findSdkLocalnetProgramPaths,
  isSdkLocalnetVmRequired,
} from "../src/litesvm";

const programPaths = findSdkLocalnetProgramPaths();
const vmIt = programPaths || isSdkLocalnetVmRequired() ? it : it.skip;

describe("LiteSVM Flight setup and fee-cap enforcement", () => {
  vmIt(
    "loads Flight via extraProgram, enforces configured cap, and rejects setup cap mismatches",
    async () => {
      if (!programPaths || !programPaths.flight) {
        throw new Error("Phoenix and Flight SBF artifacts required");
      }
      const { flight: flightPath, ...pathsWithoutFlight } = programPaths;

      const exchange = await SdkLocalnetContext.builder(pathsWithoutFlight)
        .extraProgram({
          programId: flight.FLIGHT_PROGRAM_ADDRESS,
          path: flightPath,
        })
        .flightMaxFeeCapBps(12n)
        .build();

      await exchange.tryInitFlight(12n);
      await expect(exchange.tryInitFlight(100n)).rejects.toMatchObject({
        name: "FlightSetupError",
        code: "fee_cap_mismatch",
        requested: 100n,
        actual: 12n,
      });
      await expect(
        exchange.trySetupFlightBuilder("orderbookTrader", 100n, 10n)
      ).rejects.toMatchObject({
        name: "FlightSetupError",
        code: "fee_cap_mismatch",
        requested: 100n,
        actual: 12n,
      });
      await expect(exchange.initFlight(100n)).rejects.toBeInstanceOf(
        FlightSetupError
      );
      await expect(
        exchange.setupFlightBuilder("orderbookTrader", 100n, 10n)
      ).rejects.toBeInstanceOf(FlightSetupError);

      try {
        await exchange.trySetupFlightBuilder("orderbookTrader", 12n, 13n);
        throw new Error("expected on-chain cap rejection");
      } catch (error) {
        expect(error).toBeInstanceOf(FlightSetupError);
        const flightErr = error as FlightSetupError;
        expect(flightErr.code).toBe("transaction");
        expect(flightErr.transactionError?.parsed?.error).toBe(
          "InvalidInstructionData"
        );
      }

      const builder = await exchange.trySetupFlightBuilder(
        "orderbookTrader",
        12n,
        12n
      );
      const taker = exchange.getActor("taker0");
      const order = await exchange.marketOrder(
        taker,
        "SOL",
        Side.Bid,
        1.0,
        151.0
      );

      const overCap = await exchange.withBuilderFeeOverride(
        builder,
        order,
        13n
      );
      try {
        await exchange.trySend([overCap], taker);
        throw new Error("expected on-chain override cap rejection");
      } catch (error) {
        expect(error).toBeInstanceOf(LocalnetTransactionError);
        expect((error as LocalnetTransactionError).parsed?.error).toBe(
          "InvalidInstructionData"
        );
      }

      const withinCap = await exchange.withBuilderFeeOverride(
        builder,
        order,
        12n
      );
      await exchange.trySend([withinCap], taker);
      expect((await exchange.position(taker, "SOL")).baseLots).toBe(100n);
    }
  );
});
