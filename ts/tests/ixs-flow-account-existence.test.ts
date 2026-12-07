import { address } from "@solana/kit";
import { describe, expect, it } from "vitest";
import type { PhoenixExchangeMetadata } from "@/exchange-cache/types";
import { createPhoenixIxClient, createPhoenixPdaClient } from "@/index";
import { MarginType, Side } from "@/primitives";
import type { PhoenixRpcClient } from "@/rpc";

const phoenixProgramAddress = address(
  "phDEVv4w6BcfkLrLNeXr8HhhgQxnxziVGXpGPcaadMf"
);
const authority = address("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");

const exchangeSnapshot = {
  markets: [{ symbol: "SOL-PERP" }],
  exchange: {
    globalConfig: "global-config",
    usdcMint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
    canonicalMint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
    perpAssetMap: "perp-asset-map",
    globalTraderIndex: ["gti-0"],
    activeTraderBuffer: ["atb-0"],
    withdrawQueue: "withdraw-queue",
  },
};

const createIxClient = (rpc?: PhoenixRpcClient) =>
  createPhoenixIxClient({
    exchange: {
      ready: async () => exchangeSnapshot,
      snapshot: () => exchangeSnapshot,
      instructionContext: (symbol: string) =>
        symbol === "SOL-PERP"
          ? {
              exchange: exchangeSnapshot.exchange,
              market: {
                marketPubkey: "9n4nbM75f5Ui33ZbPYXn59EwSgE8CGsHtAeTH5YFeJ9E",
                splinePubkey: "spline-address",
                assetId: 0,
                tickSize: 1,
                baseLotsDecimals: 3,
              },
            }
          : undefined,
    } as unknown as PhoenixExchangeMetadata,
    pda: createPhoenixPdaClient({
      programAddress: phoenixProgramAddress as never,
    }),
    orderPackets: {} as never,
    ...(rpc ? { rpc } : {}),
  });

const rpcFailing = (error: Error): PhoenixRpcClient =>
  ({
    available: true,
    accounts: {
      fetchAccount: async () => {
        throw error;
      },
    },
  }) as unknown as PhoenixRpcClient;

const allocatingLadder = {
  authority: authority as never,
  symbol: "SOL-PERP" as never,
  side: Side.Bid,
  marginType: MarginType.Isolated,
  transferAmount: 1_000_000n,
  levels: [
    { index: 0, priceUsd: 100, priceInTicks: 100n, sizeBaseLots: 1 },
  ] as never,
};

describe("client.ixs isolated subaccount allocation", () => {
  // Reading an unknown answer as "missing" would register and fund
  // subaccount 1 even when it already holds another market's position.
  it("refuses to pick a subaccount without an RPC client", async () => {
    await expect(
      createIxClient().buildPlaceMultiLimitOrderFlow(allocatingLadder)
    ).rejects.toThrow("requires an RPC client");
  });

  it("surfaces a transport failure instead of treating the account as missing", async () => {
    await expect(
      createIxClient(
        rpcFailing(new Error("RPC getAccountInfo failed: 503"))
      ).buildPlaceMultiLimitOrderFlow(allocatingLadder)
    ).rejects.toThrow("RPC getAccountInfo failed: 503");
  });

  // Without forwarding, allocation falls back to one serial fetchAccount per
  // candidate subaccount: hundreds of round-trips for a fresh trader.
  it("reads every candidate subaccount in one batched RPC call", async () => {
    let fetchAccountCalls = 0;
    const batches: number[] = [];
    const rpc = {
      available: true,
      accounts: {
        fetchAccount: async (address: string) => {
          fetchAccountCalls += 1;
          throw new Error(`Account ${address} was not returned from RPC`);
        },
        fetchMaybeAccounts: async (addresses: readonly unknown[]) => {
          batches.push(addresses.length);
          return addresses.map(() => null);
        },
      },
    } as unknown as PhoenixRpcClient;

    const flow =
      await createIxClient(rpc).buildPlaceMultiLimitOrderFlow(allocatingLadder);

    expect(batches).toEqual([100]);
    // Only RegisterTrader's guard on the chosen subaccount reads one account.
    expect(fetchAccountCalls).toBe(1);
    expect(flow.subaccountIndex).toBe(1);
    expect(flow.batches[0].named.registerTrader).toBeDefined();
  });

  it("surfaces a batched-read transport failure", async () => {
    const rpc = {
      available: true,
      accounts: {
        fetchAccount: async () => ({ data: new Uint8Array() }),
        fetchMaybeAccounts: async () => {
          throw new Error("RPC getMultipleAccounts failed: 503");
        },
      },
    } as unknown as PhoenixRpcClient;
    await expect(
      createIxClient(rpc).buildPlaceMultiLimitOrderFlow(allocatingLadder)
    ).rejects.toThrow("RPC getMultipleAccounts failed: 503");
  });
});
