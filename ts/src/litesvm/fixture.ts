import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { sha256 } from "@noble/hashes/sha2.js";
import { AccountRole, address } from "@solana/kit";
import type { AccountMeta, Address } from "@solana/kit";
import { decodeBase64ToBytes } from "@/base64";
import type { InstructionsWithAccountsAndData } from "@/primitives";
import { pow10 } from "@/units";

export const DEFAULT_SDK_LOCALNET_KEYPAIR_BASE_SEED = "rise-sdk-localnet-v1";
export const TICKS_UPPER_BOUND: bigint = 0xffff_ffffn;
const MAX_U64 = 0xffff_ffff_ffff_ffffn;

export type DecodedFixtureInstruction = InstructionsWithAccountsAndData & {
  programAddress: Address;
};

export interface SdkLocalnetFixture {
  schemaVersion: number;
  name: string;
  keypairBaseSeed: string;
  keypairDerivation: string;
  programs: ProgramAddresses;
  addresses: FixtureAddresses;
  mints: FixtureMint[];
  signers: FixtureSigner[];
  markets: FixtureMarket[];
  actors: FixtureActor[];
  setupTransactions: FixtureTransaction[];
  actionTemplates: FixtureTransaction[];
}

export interface ProgramAddresses {
  phoenixEternal: string;
  ember: string;
  splToken: string;
  associatedToken: string;
  system: string;
}

export interface FixtureAddresses {
  globalConfig: string;
  logAuthority: string;
  perpAssetMap: string;
  withdrawQueue: string;
  globalVault: string;
  globalTraderIndex: string[];
  activeTraderBuffer: string[];
  emberState: string;
  emberVault: string;
}

export interface FixtureMint {
  name: string;
  seed: string;
  pubkey: string;
  decimals: number;
  role: string;
}

export interface FixtureSigner {
  name: string;
  role: string;
  seed: string;
  pubkey: string;
  initialLamports: number;
}

export interface FixtureMarket {
  symbol: string;
  orderbook: string;
  spline: string;
  signerSeed: string;
  defaultTakerFeeMicro?: number;
  defaultMakerFeeMicro?: number;
  baseLotDecimals: number;
  tickSizeInQuoteLotsPerBaseLot: number;
  initialMarkPriceAtoms: number;
  initialSpotPriceAtoms: number;
  liquidity: FixtureLiquidity;
}

export interface FixtureLiquidity {
  bids: FixtureLiquidityLevel[];
  asks: FixtureLiquidityLevel[];
}

export interface FixtureLiquidityLevel {
  priceUsd: string;
  baseQuantity: string;
}

export interface FixtureActor {
  name: string;
  signer: string;
  seed: string;
  pubkey: string;
  traderAccount: string;
  fakeUsdcTokenAccount: string;
  phoenixTokenAccount: string;
  subaccountIndex: number;
  initialUsdcAtoms: number;
  phoenixDepositAtoms: number;
  capabilities: string[];
}

export interface FixtureTransaction {
  name: string;
  description: string;
  signerSeeds: string[];
  instructions: SerializedInstruction[];
}

export interface SerializedInstruction {
  name: string;
  programId: string;
  accounts: SerializedAccountMeta[];
  dataBase64: string;
}

export interface SerializedAccountMeta {
  pubkey: string;
  isSigner: boolean;
  isWritable: boolean;
}

export interface FixturePrice {
  readonly value: bigint;
  readonly expo: number;
}

export interface FixtureOraclePriceUpdate {
  readonly symbol: string;
  readonly newExchangePerpPrice: FixturePrice | null;
  readonly newExchangeSpotPrice: FixturePrice;
}

export interface SdkLocalnetMockActions {
  oracle: {
    setPrices: FixtureTransaction;
  };
  orderbookTrader: {
    placeLevels: FixtureTransaction;
    cancelLevels: FixtureTransaction;
  };
  splineTrader: {
    updatePrices: FixtureTransaction;
  };
  collateral: {
    forActor: (actorName: string) => FixtureTransaction;
  };
}

/** Quantizes a finite positive USD float to thousandths of a USD (`expo = 3`). */
export const fixturePriceFromUsd = (priceUsd: number): FixturePrice => {
  if (
    !Number.isFinite(priceUsd) ||
    priceUsd <= 0 ||
    priceUsd * 1000 >= Number(MAX_U64)
  ) {
    throw new Error(
      "price must be finite, positive, and representable in USD thousandths"
    );
  }
  const value = BigInt(Math.round(priceUsd * 1000));
  if (value === 0n) {
    throw new Error("price is below one thousandth of a USD");
  }
  return { value, expo: 3 };
};

export const markAndSpotOracleUpdate = (
  symbol: string,
  price: FixturePrice
): FixtureOraclePriceUpdate => ({
  symbol,
  newExchangePerpPrice: price,
  newExchangeSpotPrice: price,
});

export const markAndSpotOracleUpdateUsd = (
  symbol: string,
  priceUsd: number
): FixtureOraclePriceUpdate =>
  markAndSpotOracleUpdate(symbol, fixturePriceFromUsd(priceUsd));

export const fixturePriceToScaledValue = (
  price: FixturePrice,
  targetExpo: number
): bigint => {
  if (
    !Number.isInteger(price.expo) ||
    price.expo < 0 ||
    price.expo > 255 ||
    !Number.isInteger(targetExpo) ||
    targetExpo < 0 ||
    targetExpo > 255 ||
    price.value < 0n ||
    price.value > MAX_U64
  ) {
    throw new Error("invalid price exponent or value");
  }
  if (price.expo === targetExpo) {
    return price.value;
  }
  if (targetExpo > price.expo) {
    const diff = targetExpo - price.expo;
    if (diff > 38) {
      throw new Error("price scale overflow");
    }
    const scaled = price.value * pow10(diff);
    if (scaled > MAX_U64) {
      throw new Error("price exceeds u64");
    }
    return scaled;
  }
  const diff = price.expo - targetExpo;
  if (diff > 38) {
    return 0n;
  }
  return price.value / pow10(diff);
};

export const fixturePriceToTicks = (
  price: FixturePrice,
  tickSizeInQuoteLotsPerBaseLot: bigint,
  baseLotDecimals: number,
  quoteDecimals: number = 6
): bigint => {
  if (
    !Number.isInteger(price.expo) ||
    price.expo < 0 ||
    price.expo > 38 ||
    price.value < 0n ||
    price.value > MAX_U64
  ) {
    throw new Error("invalid fixture price");
  }
  if (tickSizeInQuoteLotsPerBaseLot <= 0n) {
    throw new Error("tickSize must be positive");
  }
  // ticks = price * 10^quoteDecimals / (10^expo * tickSize * 10^baseLotDecimals)
  const netPow = quoteDecimals - price.expo - baseLotDecimals;
  let numerator = price.value;
  let denominator = tickSizeInQuoteLotsPerBaseLot;
  if (netPow >= 0) {
    if (netPow > 38) {
      throw new Error("price tick conversion overflow");
    }
    numerator *= pow10(netPow);
  } else {
    const absPow = -netPow;
    if (absPow > 38) {
      return 0n;
    }
    denominator *= pow10(absPow);
  }
  const ticks = numerator / denominator;
  if (ticks > TICKS_UPPER_BOUND) {
    throw new Error(`ticks exceed TICKS_UPPER_BOUND (${TICKS_UPPER_BOUND})`);
  }
  return ticks;
};

export const sdkLocalnetSeedBytes = (
  seed: string,
  fixture: Pick<SdkLocalnetFixture, "keypairBaseSeed"> = {
    keypairBaseSeed: DEFAULT_SDK_LOCALNET_KEYPAIR_BASE_SEED,
  }
): Uint8Array =>
  sha256(new TextEncoder().encode(`${fixture.keypairBaseSeed}-${seed}`));

export const decodeFixtureInstruction = (
  instruction: SerializedInstruction
): DecodedFixtureInstruction => ({
  programAddress: address(instruction.programId),
  accounts: instruction.accounts.map(decodeFixtureAccountMeta),
  data: decodeBase64ToBytes(instruction.dataBase64),
});

export const decodeFixtureTransaction = (
  transaction: FixtureTransaction
): InstructionsWithAccountsAndData[] =>
  transaction.instructions.map(decodeFixtureInstruction);

export const getSdkLocalnetTransaction = (
  fixture: SdkLocalnetFixture,
  name: string
): FixtureTransaction => {
  const transaction = [
    ...fixture.setupTransactions,
    ...fixture.actionTemplates,
  ].find((candidate) => candidate.name === name);

  if (!transaction) {
    throw new Error(`Unknown SDK localnet fixture transaction: ${name}`);
  }

  return transaction;
};

export const getSdkLocalnetActionTemplate = (
  fixture: SdkLocalnetFixture,
  name: string
): FixtureTransaction => {
  const transaction = fixture.actionTemplates.find(
    (candidate) => candidate.name === name
  );

  if (!transaction) {
    throw new Error(`Unknown SDK localnet action template: ${name}`);
  }

  return transaction;
};

export const createSdkLocalnetMockActions = (
  fixture: SdkLocalnetFixture
): SdkLocalnetMockActions => ({
  oracle: {
    setPrices: getSdkLocalnetActionTemplate(fixture, "oracleSetPrices"),
  },
  orderbookTrader: {
    placeLevels: getSdkLocalnetActionTemplate(fixture, "orderbookPlaceLevels"),
    cancelLevels: getSdkLocalnetActionTemplate(
      fixture,
      "orderbookCancelLevels"
    ),
  },
  splineTrader: {
    updatePrices: getSdkLocalnetActionTemplate(fixture, "splineUpdatePrices"),
  },
  collateral: {
    forActor: (actorName: string) =>
      getSdkLocalnetTransaction(
        fixture,
        `seed${upperFirst(actorName)}Collateral`
      ),
  },
});

export const loadDefaultSdkLocalnetFixture = (): SdkLocalnetFixture => {
  const candidates = [
    new URL("../test-fixtures/default-localnet.json", import.meta.url),
    new URL("../../test-fixtures/default-localnet.json", import.meta.url),
  ];
  for (const candidate of candidates) {
    const filePath = fileURLToPath(candidate);
    if (existsSync(filePath)) {
      return JSON.parse(readFileSync(filePath, "utf8")) as SdkLocalnetFixture;
    }
  }
  throw new Error(
    "Missing default-localnet.json fixture in @ellipsis-labs/rise/test-fixtures"
  );
};

export const cloneFixture = (fixture: SdkLocalnetFixture): SdkLocalnetFixture =>
  structuredClone(fixture);

const decodeFixtureAccountMeta = (
  account: SerializedAccountMeta
): AccountMeta => ({
  address: address(account.pubkey),
  role: accountRoleFromFixtureMeta(account),
});

const accountRoleFromFixtureMeta = (
  account: SerializedAccountMeta
): AccountRole => {
  if (account.isSigner) {
    return account.isWritable
      ? AccountRole.WRITABLE_SIGNER
      : AccountRole.READONLY_SIGNER;
  }

  return account.isWritable ? AccountRole.WRITABLE : AccountRole.READONLY;
};

const upperFirst = (value: string): string => {
  if (value.length === 0) return value;
  return `${value[0]?.toUpperCase()}${value.slice(1)}`;
};
