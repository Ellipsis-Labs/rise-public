import { describe, expect, it } from "vitest";
import { NATIVE_SOL_ASSET_INDEX } from "@/margin/spotCollateral";
import {
  projectCollateralSwap,
  QUOTE_COLLATERAL_ASSET_INDEX,
  type CollateralSwapAccount as Subaccount,
} from "@/margin/collateralSwap";
import type { CollateralAssetMetadata } from "@/api/collateral/types";

const SOL_COLLATERAL_SWAP_ASSET = {
  assetIndex: NATIVE_SOL_ASSET_INDEX,
  symbol: "SOL",
  decimals: 9,
};
const USDC_COLLATERAL_SWAP_ASSET = {
  assetIndex: QUOTE_COLLATERAL_ASSET_INDEX,
  symbol: "USDC",
  decimals: 6,
};

const account = (): Subaccount => ({
  collateralQuoteLots: 200_000_000n,
  subaccountIndex: 0,
  spotCollaterals: [
    {
      assetIndex: NATIVE_SOL_ASSET_INDEX,
      symbol: "SOL",
      decimals: 9,
      balance: 10_000_000_000n,
    },
  ],
});
const collateralConfig = {
  isActive: true,
  maxPerTraderBalance: 100_000_000_000_000n,
  maxGlobalBalance: 1_000_000_000_000_000n,
  currGlobalBalance: 20_000_000_000n,
  minMarginDiscountBps: 1000,
  maxMarginDiscountBps: 1000,
  maxLiquidationDiscountBps: 0,
  minLiquidationSlippageBps: 0,
  maxLiquidationSize: 1_000_000_000n,
};
const collateralAssets: CollateralAssetMetadata[] = [
  { ...SOL_COLLATERAL_SWAP_ASSET, spot: collateralConfig },
  { assetIndex: 99, symbol: "cbBTC", decimals: 8, spot: collateralConfig },
];
const quote = {
  destinationAsset: USDC_COLLATERAL_SWAP_ASSET,
  assets: collateralAssets,
  asset: SOL_COLLATERAL_SWAP_ASSET,
  amountInAtoms: 5_000_000_000n,
  minAmountOutAtoms: 740_000_000n,
};

describe("SOL collateral swap projection", () => {
  it("debits exact lamports, credits the minimum USDC and leaves the source unchanged", () => {
    const before = account();
    const after = projectCollateralSwap({ subaccount: before, ...quote });
    expect(after?.collateralQuoteLots).toBe(940_000_000n);
    expect(after?.spotCollaterals?.[0].balance).toBe(5_000_000_000n);
    expect(before.collateralQuoteLots).toBe(200_000_000n);
    expect(before.spotCollaterals?.[0].balance).toBe(10_000_000_000n);
  });

  it("allows selling the full collateral balance and preserves other assets", () => {
    const before = account();
    const other = { assetIndex: 99, symbol: "BTC", decimals: 8, balance: 100n };
    before.spotCollaterals?.push(other);
    const after = projectCollateralSwap({
      ...quote,
      subaccount: before,
      amountInAtoms: 10_000_000_000n,
    });
    expect(after?.spotCollaterals?.[0].balance).toBe(0n);
    expect(after?.spotCollaterals?.[1]).toBe(other);
  });

  it.each([undefined, 1_000n])(
    "credits the protected cbBTC output with a starting balance of %s",
    (balance) => {
      const destinationAsset = {
        assetIndex: 99,
        symbol: "cbBTC",
        decimals: 8,
        mint: "cbbtcf3aa214zXHbiAZQwf4122FBYbraNdFqgw4iMij",
      } as const;
      const before = account();
      if (balance !== undefined)
        before.spotCollaterals?.push({ ...destinationAsset, balance });
      const after = projectCollateralSwap({
        ...quote,
        subaccount: before,
        destinationAsset,
        minAmountOutAtoms: 740_000n,
      });
      expect(after?.collateralQuoteLots).toBe(before.collateralQuoteLots);
      expect(after?.spotCollaterals).toMatchObject([
        { symbol: "SOL", balance: 5_000_000_000n },
        {
          symbol: "cbBTC",
          assetIndex: 99,
          decimals: 8,
          balance: (balance ?? 0n) + 740_000n,
        },
      ]);
    }
  );

  it.each([0n, 10_000_000_001n])(
    "rejects invalid/insufficient input %s",
    (amountInAtoms) => {
      expect(
        projectCollateralSwap({
          ...quote,
          subaccount: account(),
          amountInAtoms,
        })
      ).toBeNull();
    }
  );

  it("rejects missing and isolated accounts", () => {
    expect(
      projectCollateralSwap({ subaccount: undefined, ...quote })
    ).toBeNull();
    expect(
      projectCollateralSwap({
        ...quote,
        subaccount: { ...account(), subaccountIndex: 1 },
      })
    ).toBeNull();
  });

  it("credits quote collateral without settling funding a second time", () => {
    const before = { ...account(), collateralQuoteLots: -100_000_000n };
    const after = projectCollateralSwap({
      subaccount: before,
      ...quote,
      unsettledFundingQuoteLots: -5_000_000n,
    });
    expect(after?.collateralQuoteLots).toBe(640_000_000n);
    expect(after?.spotCollaterals?.[0].balance).toBe(5_000_000_000n);
  });
});

describe("destination collateral caps", () => {
  const destinationAsset = {
    assetIndex: 99,
    symbol: "cbBTC",
    decimals: 8,
    mint: "mint",
  };

  it.each([
    { globalBalance: 9000n, credited: 300n },
    { globalBalance: 9800n, credited: 200n },
    { globalBalance: 10000n, credited: 0n },
  ])(
    "honors the trader override and global cap at balance $globalBalance",
    ({ globalBalance, credited }) => {
      const before = account();
      before.spotCollaterals?.push({
        ...destinationAsset,
        balance: 900n,
        maxBalance: 1200n,
      });
      const after = projectCollateralSwap({
        ...quote,
        subaccount: before,
        destinationAsset,
        minAmountOutAtoms: 500n,
        assets: [
          {
            ...destinationAsset,
            spot: {
              ...collateralConfig,
              maxPerTraderBalance: 1000n,
              maxGlobalBalance: 10000n,
              currGlobalBalance: globalBalance,
            },
          },
        ],
      });

      expect(after?.spotCollaterals?.[1].balance).toBe(900n + credited);
      expect(before.spotCollaterals?.[1].balance).toBe(900n);
    }
  );

  it("requires destination cap metadata before offering a collateral preview", () => {
    expect(
      projectCollateralSwap({
        ...quote,
        subaccount: account(),
        destinationAsset,
        assets: [],
      })
    ).toBeNull();
  });
});

describe("USDC-funded swaps", () => {
  it("debits settled USDC when funding a spot swap", () => {
    const before = account();
    before.spotCollaterals = [];
    const after = projectCollateralSwap({
      ...quote,
      subaccount: before,
      unsettledFundingQuoteLots: -5_000_000n,
      asset: USDC_COLLATERAL_SWAP_ASSET,
      destinationAsset: SOL_COLLATERAL_SWAP_ASSET,
      assets: collateralAssets,
      amountInAtoms: 100_000_000n,
      minAmountOutAtoms: 20n,
    });
    if (after === null)
      throw new Error("Expected a USDC-funded swap projection");
    expect(after.collateralQuoteLots).toBe(100_000_000n);
    expect(
      after.spotCollaterals?.find(
        ({ assetIndex }) => assetIndex === SOL_COLLATERAL_SWAP_ASSET.assetIndex
      )?.balance
    ).toBe(20n);
    expect(
      projectCollateralSwap({
        ...quote,
        subaccount: before,
        unsettledFundingQuoteLots: -5_000_000n,
        asset: USDC_COLLATERAL_SWAP_ASSET,
        destinationAsset: SOL_COLLATERAL_SWAP_ASSET,
        assets: collateralAssets,
        amountInAtoms: 196_000_000n,
        minAmountOutAtoms: 20n,
      })
    ).toBeNull();
  });
});
