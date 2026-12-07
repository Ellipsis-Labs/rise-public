import { address } from "@solana/kit";
import { describe, expect, it } from "vitest";
import {
  ExchangeAdminBuilder,
  decodePermission,
  getPhoenixPermissionAddress,
} from "../src";
import type { PhoenixProgramAddress } from "../src";
import {
  SdkLocalnetContext,
  findSdkLocalnetProgramPaths,
  isSdkLocalnetVmRequired,
} from "../src/litesvm";

const programPaths = findSdkLocalnetProgramPaths();
const vmIt = programPaths || isSdkLocalnetVmRequired() ? it : it.skip;

describe("LiteSVM permission lifecycle", () => {
  vmIt(
    "allows permission rent payer to differ from transaction fee payer and supports set/revoke",
    async () => {
      if (!programPaths) {
        throw new Error("protocol SBF artifacts required");
      }
      const exchange = await SdkLocalnetContext.builder(programPaths).build();
      const feePayer = exchange.getActor("taker0");
      const rentPayer = await exchange.addSigner(
        "permission-rent-payer",
        1_000_000_000n
      );
      const user = await exchange.addSigner("permission-user", 1_000_000n);
      const authority = exchange.signerPubkey("payer");
      const program = address(
        exchange.fixture.programs.phoenixEternal
      ) as PhoenixProgramAddress;
      const permissionKey = await getPhoenixPermissionAddress(
        authority,
        user,
        program
      );
      const admin = new ExchangeAdminBuilder(authority);

      const beforeRentPayerAccount = exchange.vm.getAccount(rentPayer);
      expect(beforeRentPayerAccount.exists).toBe(true);
      const beforeRentPayer = beforeRentPayerAccount.exists
        ? beforeRentPayerAccount.lamports
        : 0n;

      await exchange.trySend(
        [await admin.createPermission(rentPayer, user)],
        feePayer
      );

      const permissionAccount = exchange.vm.getAccount(permissionKey);
      const afterRentPayerAccount = exchange.vm.getAccount(rentPayer);
      expect(permissionAccount.exists).toBe(true);
      expect(afterRentPayerAccount.exists).toBe(true);
      if (permissionAccount.exists && afterRentPayerAccount.exists) {
        expect(beforeRentPayer - afterRentPayerAccount.lamports).toBe(
          permissionAccount.lamports
        );
      }

      await exchange.trySend(
        [await admin.setPermission(user, { permission: 1n })],
        feePayer
      );
      expect(
        decodePermission(exchange.accountData(permissionKey)).permission
      ).toBe(1n);

      await exchange.trySend(
        [await admin.revokePermission(authority, user, 1n)],
        feePayer
      );
      expect(
        decodePermission(exchange.accountData(permissionKey)).permission
      ).toBe(0n);
    }
  );
});
