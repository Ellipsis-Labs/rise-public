/**
 * Swap between two collateral assets in cross subaccount 0: SOL ↔ USDC,
 * SPL ↔ USDC, SPL ↔ SOL, or SPL ↔ SPL.
 *
 * 1. Build: `buildValidatedSwapTransaction` returns the API-compiled
 *    transaction after checking it against the request. `POST /v1/ix/swap`
 *    requires an authenticated session: this example creates the client with
 *    `auth: true` and signs in with a service account from the environment
 *    (`client.auth.loginWithPrivyToken(...)` works for a wallet session).
 *    The plan is rejected if its minimum output is below MIN_OUT.
 * 2. Pre-flight: project the balances after the swap at the plan's minimum
 *    output and check, with the margin calculator, that the protocol would
 *    accept the margin transition. Sign only if this passes.
 *
 * `POST /v1/ix/swap` (and the unvalidated `buildSwapTransaction`) accept a
 * `traderSubaccountIndex` of `0..=255`, but `buildValidatedSwapTransaction`
 * validates cross subaccount `0` only and rejects any other index. To swap
 * collateral held in an isolated subaccount with validation, move it to
 * subaccount 0 first with `buildTransferSpotCollateralFlow`. Builds the
 * transaction only; sign it verbatim and send it.
 *
 * Run with:
 *   bun examples/16-swap-collateral.ts <AUTHORITY> <IN: usdc|sol|MINT> <OUT: usdc|sol|MINT> <AMOUNT_IN_NATIVE_UNITS> [MIN_OUT_NATIVE_UNITS]
 *
 * Environment:
 *   PHOENIX_API_URL   API base URL (default https://perp-api.phoenix.trade)
 *   PHOENIX_SERVICE_ACCOUNT_CREDENTIAL, or PHOENIX_SERVICE_ACCOUNT_CLIENT_ID,
 *   PHOENIX_SERVICE_ACCOUNT_KEY_ID and PHOENIX_SERVICE_ACCOUNT_PRIVATE_KEY
 *                     service-account credential for step 1
 *   PHOENIX_SWAP_TRANSACTION_VERSION
 *                     optional Solana transaction version (`0` or `1`, default `0`)
 */

import {
  MarginMarketParamsStore,
  NATIVE_SOL_ASSET_INDEX,
  buildSubaccountMarginInputsFromSnapshot,
  QUOTE_COLLATERAL_ASSET_INDEX,
  createExchangeMarginClient,
  createPhoenixClient,
  latestMarketStatsPriceSource,
  getPhoenixTraderSubaccountAddress,
  isCollateralSwapAllowed,
  projectCollateralSwap,
  type Authority,
  type CollateralAssetMetadata,
  type CollateralSwapAccount,
  type CollateralSwapAsset,
  type SubaccountMarginInputs,
  type SwapAsset,
  type SwapTransactionVersion,
} from "@/index";
import { address } from "@solana/kit";

const [authorityArg, inArg, outArg, amountArg, minOutArg] =
  process.argv.slice(2);
if (!authorityArg || !inArg || !outArg || !amountArg) {
  console.error(
    "Usage: bun examples/16-swap-collateral.ts <AUTHORITY> <IN: usdc|sol|MINT> <OUT: usdc|sol|MINT> <AMOUNT_IN_NATIVE_UNITS> [MIN_OUT_NATIVE_UNITS]"
  );
  process.exit(1);
}
const authority = address(authorityArg) as Authority;
const amountIn = BigInt(amountArg);

const toSwapAsset = (arg: string): SwapAsset =>
  arg.toLowerCase() === "usdc"
    ? "quote"
    : arg.toLowerCase() === "sol"
      ? "sol"
      : { spot: arg };

const toMarginAsset = (
  swapAsset: SwapAsset,
  registry: readonly CollateralAssetMetadata[]
): CollateralSwapAsset => {
  if (swapAsset === "quote") {
    return {
      assetIndex: QUOTE_COLLATERAL_ASSET_INDEX,
      symbol: "USDC",
      decimals: 6,
    };
  }
  const entry = registry.find((asset) =>
    swapAsset === "sol"
      ? asset.assetIndex === NATIVE_SOL_ASSET_INDEX
      : asset.spot?.mint === swapAsset.spot
  );
  if (!entry)
    throw new Error(`Unknown collateral ${JSON.stringify(swapAsset)}`);
  return entry;
};

/** Margin inputs for subaccount 0 after the projected swap. */
const inputsAfter = (
  inputs: SubaccountMarginInputs,
  projected: CollateralSwapAccount
): SubaccountMarginInputs => ({
  ...inputs,
  collateralBalanceQuoteLots: projected.collateralQuoteLots.toString(),
  spotCollateralBalances: Object.fromEntries(
    (projected.spotCollaterals ?? []).map((spot) => [
      String(spot.assetIndex),
      spot.balance.toString(),
    ])
  ),
  spotCollaterals: undefined,
  nativeSolCollateralLamports: undefined,
});

const parseSwapTransactionVersion = (
  raw: string | undefined
): SwapTransactionVersion | undefined => {
  if (raw === undefined || raw.trim() === "") return undefined;
  if (raw === "0") return 0;
  if (raw === "1") return 1;
  throw new Error(
    `PHOENIX_SWAP_TRANSACTION_VERSION must be 0 or 1, got ${raw}`
  );
};

async function main() {
  const swapTransactionVersion = parseSwapTransactionVersion(
    process.env.PHOENIX_SWAP_TRANSACTION_VERSION
  );
  const client = createPhoenixClient({
    apiUrl: process.env.PHOENIX_API_URL ?? "https://perp-api.phoenix.trade",
    exchangeMetadata: { stream: false },
    auth: true,
    swapTransactionVersion,
  });
  try {
    const assetIn = toSwapAsset(inArg);
    const assetOut = toSwapAsset(outArg);
    const [{ assets: registry }, traderState, calculator] = await Promise.all([
      client.api.collateral().getAssets(),
      client.api.traders().getTraderStateSnapshot(authority),
      new MarginMarketParamsStore({
        client: createExchangeMarginClient(client.exchange),
        priceSource: latestMarketStatsPriceSource(client.api.markets()),
      }).getCalculator(),
    ]);
    const cross = traderState.snapshot.subaccounts.find(
      (subaccount) => subaccount.subaccountIndex === 0
    );
    if (!cross) throw new Error("Trader has no cross subaccount");

    // Margin inputs before the swap, from the same trader state.
    const inputs = buildSubaccountMarginInputsFromSnapshot(cross);
    const account: CollateralSwapAccount = {
      subaccountIndex: 0,
      collateralQuoteLots: BigInt(cross.collateral ?? "0"),
      spotCollaterals: (cross.spotCollaterals ?? []).map((spot) => ({
        assetIndex: spot.assetIndex,
        symbol: spot.symbol,
        decimals: spot.decimals,
        balance: BigInt(spot.balance),
        maxBalance:
          spot.maxBalance === undefined ? undefined : BigInt(spot.maxBalance),
      })),
    };

    const traderAccount = await getPhoenixTraderSubaccountAddress({
      authority,
      traderPdaIndex: 0,
      subaccountIndex: 0,
    });
    await client.auth!.loginWithServiceAccountFromEnv();
    const plan = await client.api.collateral().buildValidatedSwapTransaction({
      authority,
      assetIn,
      assetOut,
      amountAtoms: Number(amountIn),
      feePayer: authority,
      traderAccount,
    });
    console.log({
      signer: plan.signer,
      transactionVersion: plan.transactionVersion,
      minAmountOutAtoms: plan.minAmountOutAtoms,
      expectedAmountOutAtoms: plan.expectedAmountOutAtoms,
      transactionBytes: plan.transaction.length,
    });

    // The swap settles at no less than the plan's minimum output, so reject a
    // plan below the caller's floor and pre-flight margin at that minimum.
    const callerMinOut = BigInt(minOutArg ?? "1");
    const planMinOut = BigInt(plan.minAmountOutAtoms);
    if (planMinOut < callerMinOut) {
      throw new Error(
        `Plan minimum output ${planMinOut} is below the requested ${callerMinOut}`
      );
    }

    // Unsettled funding settles into USDC before the swap debits it.
    const before = calculator.computeSubaccountMarginFromInputs(inputs);
    const projected = projectCollateralSwap({
      subaccount: account,
      asset: toMarginAsset(assetIn, registry),
      destinationAsset: toMarginAsset(assetOut, registry),
      amountInAtoms: amountIn,
      minAmountOutAtoms: planMinOut,
      assets: registry,
      unsettledFundingQuoteLots: BigInt(
        before.margin.unsettledFundingQuoteLots
      ),
    });
    if (!projected) {
      throw new Error("Swap is not possible with the current balances");
    }
    const allowed = isCollateralSwapAllowed({
      before,
      after: calculator.computeSubaccountMarginFromInputs(
        inputsAfter(inputs, projected)
      ),
      lockedDeposit: cross.lockedDeposit,
    });
    console.log({ preflightAllowed: allowed });
    if (!allowed) {
      throw new Error("Margin pre-flight rejected the swap; do not sign it");
    }
  } finally {
    client.dispose();
  }
}

void main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
