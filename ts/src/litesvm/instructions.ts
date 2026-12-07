import {
  EMBER_PROGRAM_ADDRESS,
  SPL_ATA_PROGRAM_ADDRESS,
  SPL_TOKEN_PROGRAM_ADDRESS,
  SYSTEM_PROGRAM_ADDRESS,
  type PhoenixInstructionAddresses,
} from "@/core/constants";
import { DISCRIMINANTS, EMBER_DISCRIMINANTS } from "@/core/discriminants";
import { encodeAdminSymbolBytes } from "@/core/ixBuilders/Admin";
import {
  generateReadonlyAccount,
  generateReadonlySignerAccount,
  generateWritableAccount,
  generateWritableSignerAccount,
} from "@/core/utils/accountMeta";
import { getOptionToNullEncoder } from "@/core/utils/optionCodec";
import {
  FLIGHT_DISCRIMINANTS,
  FLIGHT_PROGRAM_ADDRESS,
  getFlightGlobalStateAddress,
} from "@/flight";
import {
  getAssociatedTokenAccountAddress,
  getEmberStateAddress,
  getEmberVaultAddress,
} from "@/pdas";
import type {
  InstructionsWithAccountsAndData,
  MintAddress,
  PhoenixProgramAddress,
} from "@/primitives";
import {
  getBase58Encoder,
  getBooleanEncoder,
  getStructEncoder,
  getU8Encoder,
  getU64Encoder,
  type Address,
} from "@solana/kit";
import type { FixtureOraclePriceUpdate } from "./fixture";

const fixturePriceEncoder = getStructEncoder([
  ["value", getU64Encoder()],
  ["expo", getU8Encoder()],
]);

export const encodeOraclePriceUpdateData = (
  updateTimestamp: bigint,
  updates: readonly FixtureOraclePriceUpdate[]
): Uint8Array => {
  const parts: Uint8Array[] = [
    DISCRIMINANTS.UPDATE_ORACLE_PRICES_WITH_ORDERING,
  ];
  parts.push(new Uint8Array(getU64Encoder().encode(updateTimestamp)));
  const lenBytes = new Uint8Array(4);
  new DataView(lenBytes.buffer).setUint32(0, updates.length, true);
  parts.push(lenBytes);
  for (const update of updates) {
    parts.push(encodeAdminSymbolBytes(update.symbol));
    parts.push(
      new Uint8Array(
        getOptionToNullEncoder(fixturePriceEncoder).encode(
          update.newExchangePerpPrice
        )
      )
    );
    parts.push(
      new Uint8Array(fixturePriceEncoder.encode(update.newExchangeSpotPrice))
    );
  }
  parts.push(new Uint8Array([0])); // flags: 0
  return concatBytes(parts);
};

export const encodeSplinePriceUpdateData = (
  newMidPriceTicks: bigint
): Uint8Array => {
  const payload = getStructEncoder([
    ["newMidPrice", getU64Encoder()],
    ["userUpdateSlot", getOptionToNullEncoder(getU64Encoder())],
    ["refreshRegions", getBooleanEncoder()],
  ]).encode({
    newMidPrice: newMidPriceTicks,
    userUpdateSlot: null,
    refreshRegions: true,
  });
  return concatBytes([
    DISCRIMINANTS.UPDATE_SPLINE_PRICE,
    new Uint8Array(payload),
  ]);
};

export const buildFlightInitIx = async (
  payer: Address,
  maxFeeCapBps: bigint,
  phoenixProgramAddress: PhoenixProgramAddress
): Promise<InstructionsWithAccountsAndData> => {
  const globalState = await getFlightGlobalStateAddress(phoenixProgramAddress);
  const disc = FLIGHT_DISCRIMINANTS.INIT;
  const data = concatBytes([
    disc,
    new Uint8Array(getU64Encoder().encode(maxFeeCapBps)),
  ]);
  return {
    programAddress: FLIGHT_PROGRAM_ADDRESS,
    accounts: [
      generateWritableAccount(globalState),
      generateReadonlyAccount(phoenixProgramAddress),
      generateWritableSignerAccount(payer),
      generateReadonlyAccount(SYSTEM_PROGRAM_ADDRESS),
    ],
    data,
  };
};

export const buildSystemCreateAccountIx = (params: {
  payer: Address;
  newAccount: Address;
  lamports: bigint;
  space: number;
  owner: Address;
}): InstructionsWithAccountsAndData => {
  const data = new Uint8Array(4 + 8 + 8 + 32);
  const view = new DataView(data.buffer);
  view.setUint32(0, 0, true); // System CreateAccount
  view.setBigUint64(4, params.lamports, true);
  view.setBigUint64(12, BigInt(params.space), true);
  data.set(getBase58Encoder().encode(params.owner), 20);
  return {
    programAddress: SYSTEM_PROGRAM_ADDRESS,
    accounts: [
      generateWritableSignerAccount(params.payer),
      generateWritableSignerAccount(params.newAccount),
    ],
    data,
  };
};

export const buildSystemTransferIx = (
  payer: Address,
  recipient: Address,
  lamports: bigint
): InstructionsWithAccountsAndData => {
  const data = new Uint8Array(12);
  const view = new DataView(data.buffer);
  view.setUint32(0, 2, true); // System Transfer
  view.setBigUint64(4, lamports, true);
  return {
    programAddress: SYSTEM_PROGRAM_ADDRESS,
    accounts: [
      generateWritableSignerAccount(payer),
      generateWritableAccount(recipient),
    ],
    data,
  };
};

export const buildSplInitializeMint2Ix = (
  mint: Address,
  decimals: number,
  mintAuthority: Address
): InstructionsWithAccountsAndData => {
  const data = new Uint8Array(1 + 1 + 32 + 1);
  data[0] = 20; // SPL InitializeMint2
  data[1] = decimals;
  data.set(getBase58Encoder().encode(mintAuthority), 2);
  data[34] = 0; // no freeze authority
  return {
    programAddress: SPL_TOKEN_PROGRAM_ADDRESS,
    accounts: [generateWritableAccount(mint)],
    data,
  };
};

export const buildSplMintToIx = (
  mint: Address,
  destination: Address,
  authority: Address,
  amount: bigint
): InstructionsWithAccountsAndData => {
  const data = new Uint8Array(9);
  data[0] = 7; // SPL MintTo
  new DataView(data.buffer).setBigUint64(1, amount, true);
  return {
    programAddress: SPL_TOKEN_PROGRAM_ADDRESS,
    accounts: [
      generateWritableAccount(mint),
      generateWritableAccount(destination),
      generateReadonlySignerAccount(authority),
    ],
    data,
  };
};

export const buildSplTransferIx = (
  source: Address,
  destination: Address,
  owner: Address,
  amount: bigint
): InstructionsWithAccountsAndData => {
  const data = new Uint8Array(9);
  data[0] = 3; // SPL Transfer
  new DataView(data.buffer).setBigUint64(1, amount, true);
  return {
    programAddress: SPL_TOKEN_PROGRAM_ADDRESS,
    accounts: [
      generateWritableAccount(source),
      generateWritableAccount(destination),
      generateReadonlySignerAccount(owner),
    ],
    data,
  };
};

export const buildCreateAtaIdempotentIx = async (
  payer: Address,
  owner: Address,
  mint: Address
): Promise<InstructionsWithAccountsAndData> => {
  const ata = await getAssociatedTokenAccountAddress(
    owner,
    mint as MintAddress
  );
  return {
    programAddress: SPL_ATA_PROGRAM_ADDRESS,
    accounts: [
      generateWritableSignerAccount(payer),
      generateWritableAccount(ata),
      generateReadonlyAccount(owner),
      generateReadonlyAccount(mint),
      generateReadonlyAccount(SYSTEM_PROGRAM_ADDRESS),
      generateReadonlyAccount(SPL_TOKEN_PROGRAM_ADDRESS),
    ],
    data: new Uint8Array([1]), // CreateIdempotent
  };
};

export const buildEmberInitIx = async (params: {
  payer: Address;
  fakeUsdcMint: Address;
  canonicalMint: Address;
  phoenixProgramAddress: PhoenixProgramAddress;
}): Promise<InstructionsWithAccountsAndData> => {
  const [emberState, emberVault] = await Promise.all([
    getEmberStateAddress(params.phoenixProgramAddress),
    getEmberVaultAddress(params.phoenixProgramAddress),
  ]);
  return {
    programAddress: EMBER_PROGRAM_ADDRESS,
    accounts: [
      generateWritableSignerAccount(params.payer),
      generateReadonlyAccount(params.payer),
      generateWritableAccount(emberState),
      generateReadonlyAccount(params.fakeUsdcMint),
      generateWritableSignerAccount(params.canonicalMint),
      generateWritableAccount(emberVault),
      generateReadonlyAccount(params.phoenixProgramAddress),
      generateReadonlyAccount(SPL_TOKEN_PROGRAM_ADDRESS),
      generateReadonlyAccount(SYSTEM_PROGRAM_ADDRESS),
    ],
    data: new Uint8Array(EMBER_DISCRIMINANTS.INIT),
  };
};

export const buildSetTraderCapabilitiesDelegatedIx = (params: {
  addresses: PhoenixInstructionAddresses;
  payer: Address;
  trader: Address;
  globalTraderIndex: readonly Address[];
  activeTraderBuffer: readonly Address[];
}): InstructionsWithAccountsAndData => {
  const disc = DISCRIMINANTS.SET_TRADER_CAPABILITIES_DELEGATED;
  const body = new Uint8Array(4 + 6 * 2);
  new DataView(body.buffer).setUint32(0, 6, true);
  for (let target = 0; target < 6; target++) {
    body[4 + target * 2] = target;
    body[4 + target * 2 + 1] = 1;
  }
  return {
    programAddress: params.addresses.programAddress,
    accounts: [
      generateReadonlyAccount(params.addresses.programAddress),
      generateReadonlyAccount(params.addresses.logAuthorityAddress),
      generateReadonlyAccount(params.addresses.globalConfigurationAddress),
      generateReadonlySignerAccount(params.payer),
      generateWritableAccount(params.payer),
      generateWritableAccount(params.trader),
      ...params.globalTraderIndex.map((k) => generateWritableAccount(k)),
      ...params.activeTraderBuffer.map((k) => generateWritableAccount(k)),
    ],
    data: concatBytes([disc, body]),
  };
};

export const concatBytes = (parts: readonly Uint8Array[]): Uint8Array => {
  let total = 0;
  for (const part of parts) {
    total += part.length;
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
};
