/**
 * Deposit native SOL or an SPL token as spot collateral, sized to the
 * headroom left under the per-trader and exchange-wide caps, and build the
 * excess sweep that settles anything a sync could not credit.
 *
 * Builds instructions only; sign and send them with your wallet. A deposit
 * beyond the headroom is not rejected — the sync clamps it and the rest stays
 * uncounted until swept or credited by a later sync.
 *
 * Run with:
 *   bun examples/14-deposit-and-sweep-collateral.ts <AUTHORITY> <SOL|MINT> <AMOUNT_NATIVE_UNITS> [SUBACCOUNT_INDEX]
 *
 * Environment:
 *   PHOENIX_API_URL   API base URL (default https://perp-api.phoenix.trade)
 */

import {
  NATIVE_SOL_ASSET_INDEX,
  createPhoenixClient,
  spotCollateralHeadroom,
  type Authority,
  type InstructionsWithAccountsAndData,
  type MintAddress,
  type SpotCollateralFlowAsset,
} from "@/index";
import { address } from "@solana/kit";

const [authorityArg, assetArg, amountArg, subaccountArg] =
  process.argv.slice(2);
if (!authorityArg || !assetArg || !amountArg) {
  console.error(
    "Usage: bun examples/14-deposit-and-sweep-collateral.ts <AUTHORITY> <SOL|MINT> <AMOUNT_NATIVE_UNITS> [SUBACCOUNT_INDEX]"
  );
  process.exit(1);
}
const authority = address(authorityArg) as Authority;
const requested = BigInt(amountArg);
const subaccountIndex = Number(subaccountArg ?? "0");
const asset: SpotCollateralFlowAsset =
  assetArg.toUpperCase() === "SOL"
    ? "SOL"
    : { mint: address(assetArg) as MintAddress };

const summarize = (ixs: readonly InstructionsWithAccountsAndData[]) =>
  ixs.map((ix) => ({
    program: ix.programAddress,
    accounts: ix.accounts.length,
    dataBytes: ix.data.length,
  }));

async function main() {
  const client = createPhoenixClient({
    apiUrl: process.env.PHOENIX_API_URL ?? "https://perp-api.phoenix.trade",
    exchangeMetadata: { stream: false },
  });
  try {
    await client.exchange.ready();
    const registryEntry = client.exchange
      .spotCollaterals()
      .find((candidate) =>
        asset === "SOL"
          ? candidate.assetIndex === NATIVE_SOL_ASSET_INDEX
          : candidate.spot?.mint === asset.mint
      );
    if (!registryEntry?.spot?.isActive) {
      throw new Error(`${assetArg} is not an active spot collateral asset`);
    }

    // Per-trader cap comes from trader state (`maxBalance` includes any
    // trader-specific override); the global cap from the registry.
    const traderState = await client.api
      .traders()
      .getTraderStateSnapshot(authority, { traderPdaIndex: 0 });
    const row = traderState.snapshot.subaccounts
      .find((subaccount) => subaccount.subaccountIndex === subaccountIndex)
      ?.spotCollaterals?.find(
        (spot) => spot.assetIndex === registryEntry.assetIndex
      );
    const headroom = spotCollateralHeadroom({
      metadata: registryEntry.spot,
      traderBalance: BigInt(row?.balance ?? "0"),
      traderMaxBalance:
        row?.maxBalance === undefined ? undefined : BigInt(row.maxBalance),
    });
    const amount = requested < headroom ? requested : headroom;
    console.log({
      asset: registryEntry.symbol,
      requested: requested.toString(),
      headroom: headroom.toString(),
      depositing: amount.toString(),
    });

    if (amount > 0n) {
      const deposit =
        asset === "SOL"
          ? await client.ixs.buildNativeSolDeposit({
              authority,
              lamports: amount,
              subaccountIndex,
            })
          : await client.ixs.buildSpotDeposit({
              authority,
              mint: asset.mint,
              amount,
              subaccountIndex,
            });
      console.log("deposit tx:", summarize(deposit.instructions));
    } else {
      console.log("No headroom: a deposit would not be credited.");
    }

    // Sync what fits under the caps, then return the rest to the wallet.
    const sweep = await client.ixs.buildSweepExcessCollateral({
      authority,
      asset,
      subaccountIndex,
    });
    console.log("excess sweep tx:", summarize(sweep.instructions), {
      destination: sweep.destination,
    });
  } finally {
    client.dispose();
  }
}

void main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
