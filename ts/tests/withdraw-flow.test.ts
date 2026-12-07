import { address } from "@solana/kit";
import { describe, expect, it, vi } from "vitest";
import { DISCRIMINANTS } from "@/core/discriminants";
import { buildWithdrawFundsIx } from "@/core/ixBuilders/WithdrawFunds";
import { buildWithdrawFlow } from "@/flows";
import type { PhoenixInstructionClient } from "@/core/clientTypes";
import type {
  ActiveTraderBufferAddressArray,
  Authority,
  GlobalTraderIndexAddressArray,
  GlobalVaultAddress,
  MintAddress,
  PerpAssetMapAddress,
  TokenAccountAddress,
  TraderAddress,
  WithdrawQueueAddress,
} from "@/primitives";

const authority = address(
  "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"
) as Authority;
const stubIx = vi.hoisted(() => ({
  programAddress: "stub",
  accounts: [],
  data: new Uint8Array(),
}));

vi.mock("@/core/helpers", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/core/helpers")>()),
  fetchRequiredAccounts: async () => ({
    canonicalTokenMintKey: address(
      "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"
    ),
  }),
  buildCreateAssociatedTokenAccountIdempotent: async () => stubIx,
}));

const buildWithdrawFunds = vi.hoisted(() =>
  vi.fn(async (..._args: unknown[]) => stubIx)
);
vi.mock("@/builders", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/builders")>()),
  buildWithdrawFunds,
  buildEmberWithdraw: async () => stubIx,
}));

const withdrawFundsParams = {
  trader: authority,
  traderAccount: address(
    "SysvarRent111111111111111111111111111111111"
  ) as TraderAddress,
  mint: address("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v") as MintAddress,
  perpAssetMap: address(
    "SysvarC1ock11111111111111111111111111111111"
  ) as PerpAssetMapAddress,
  destinationTokenAccount: address(
    "Sysvar1nstructions1111111111111111111111111"
  ) as TokenAccountAddress,
  globalVault: address(
    "SysvarS1otHashes111111111111111111111111111"
  ) as GlobalVaultAddress,
  withdrawQueue: address(
    "SysvarStakeHistory1111111111111111111111111"
  ) as WithdrawQueueAddress,
  globalTraderIndex: [
    address("SysvarRecentB1ockHashes11111111111111111111"),
  ] as unknown as GlobalTraderIndexAddressArray,
  activeTraderBuffer: [
    address("SysvarEpochSchedu1e111111111111111111111111"),
  ] as unknown as ActiveTraderBufferAddressArray,
  amount: 1_000n,
};

describe("withdraw funds with fee", () => {
  it("encodes WithdrawFundsWithFee only when withFee is set, with the same accounts", () => {
    const plain = buildWithdrawFundsIx(withdrawFundsParams);
    const withFee = buildWithdrawFundsIx({
      ...withdrawFundsParams,
      withFee: true,
    });

    expect([...plain.data.slice(0, 8)]).toEqual([
      ...DISCRIMINANTS.WITHDRAW_FUNDS,
    ]);
    // sha256("global:withdraw_funds_with_fee")[..8], as in the program IDL.
    expect([...withFee.data.slice(0, 8)]).toEqual([
      202, 94, 94, 42, 155, 227, 88, 97,
    ]);
    expect(withFee.data.slice(8)).toEqual(plain.data.slice(8));
    expect(withFee.accounts).toEqual(plain.accounts);
  });

  it("passes withFee from buildWithdrawFlow to the withdraw instruction", async () => {
    const client = {
      addresses: {
        usdcMintAddress: address(
          "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"
        ),
        emberStateAddress: address("11111111111111111111111111111112"),
      },
    } as unknown as PhoenixInstructionClient;

    for (const withFee of [undefined, false, true]) {
      buildWithdrawFunds.mockClear();
      await buildWithdrawFlow({ authority, amount: 1_000n, withFee }, client);
      expect(buildWithdrawFunds).toHaveBeenCalledWith(
        { authority, amount: 1_000n, withFee: withFee ?? false },
        client
      );
    }
  });
});
