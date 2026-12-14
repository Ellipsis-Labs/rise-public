import {
  fetchCollateralSwapPlan,
  isCollateralSwapPlanUnavailable,
  parseCollateralSwapPlan,
} from "@/api/collateral/swapPlan";
import { V1CollateralClient } from "@/api/collateral/client";
import type { ApiInstructionResponse as ApiInstruction } from "@/api/orders/types";
import { getMintAddressDecoder, getTraderAddressDecoder } from "@/primitives";
import {
  encodeSwapNative,
  encodeSwapSpotWithSol,
  encodeSwapSpotWithSpot,
  encodeSwapSpotWithUsdc,
  getAssociatedTokenAccountAddress,
  getPhoenixTraderWalletAddress,
  PHOENIX_PROGRAM_ADDRESS,
  SPL_ATA_PROGRAM_ADDRESS,
  SPL_TOKEN_PROGRAM_ADDRESS,
  SwapDirection,
  SYSTEM_PROGRAM_ADDRESS,
  type HttpTransport,
  type RequestSignalOptions,
} from "@/index";
import {
  AccountRole,
  address,
  appendTransactionMessageInstructions,
  blockhash,
  compileTransaction,
  compressTransactionMessageUsingAddressLookupTables,
  createTransactionMessage,
  getBase64Decoder,
  getBase64EncodedWireTransaction,
  getBase64Encoder,
  getAddressEncoder,
  pipe,
  setTransactionMessageConfig,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
  type Address,
  type Instruction,
} from "@solana/kit";
import { beforeEach, describe, expect, expectTypeOf, it, vi } from "vitest";

const mintAddress = (value: string) =>
  getMintAddressDecoder().decode(getAddressEncoder().encode(address(value)));
const traderAddress = (value: string) =>
  getTraderAddressDecoder().decode(getAddressEncoder().encode(address(value)));

const AUTHORITY = "EVVvZBpweCPNBZnwt4cfkqz1TGhmd6i5zDksQBpdnSb9";
const OTHER_AUTHORITY = "5J8M7Jm4kHCA2n2K2f9w7StQdYic4hphJ4Qj7vVdrk6s";
const FEE_PAYER = "ComputeBudget111111111111111111111111111111";
const LOOKUP_TABLE = "x4j5xiXbknzFWeMLywXVzt1WG6Nj1CG9tvefC8psmCL";
const COMPILED_LOOKUP_TABLE = "SysvarRent111111111111111111111111111111111";
const CUSTODY_ATA = "SysvarC1ock11111111111111111111111111111111";
const OTHER_CUSTODY_ATA = "SysvarStakeHistory1111111111111111111111111";
const TRADER_ACCOUNT = "7cS8uQYtUyNgMvyYyD83NVNtNQ9LZgNn69QJ1rFMQ6va";
const BLOCKHASH = "11111111111111111111111111111111";
const PARROT_PROGRAM = "PrtuqNtGg3ssmMP3mwj4cqzCm1yM69qdjexfgUQTqkL";
const MEMO_PROGRAM = "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr";
const RENT_ADVANCE_LAMPORTS = 6_000_000n;
const ATTESTATION = "attestation-bytes";
const AMOUNT_IN_LAMPORTS = 510_000_000;
const DEBT_QUOTE_LOTS = 100_000_000n;
const MIN_AMOUNT_OUT_ATOMS = 101_000_000;
const COMPUTE_UNIT_PRICE = 5_000;

const expectations = {
  amountAtoms: AMOUNT_IN_LAMPORTS,
  assetIn: "sol" as const,
  assetOut: "quote" as const,
  authority: AUTHORITY,
  minimumQuoteOutputAtoms: DEBT_QUOTE_LOTS,
  feePayer: FEE_PAYER,
  traderAccount: TRADER_ACCOUNT,
};

const SWAP_DATA = Array.from(
  encodeSwapNative(
    SwapDirection.Sell,
    BigInt(AMOUNT_IN_LAMPORTS),
    BigInt(MIN_AMOUNT_OUT_ATOMS),
    []
  )
);

const createSwapInstruction = ({
  data = SWAP_DATA,
  signer = AUTHORITY,
  traderAccount = TRADER_ACCOUNT,
  traderIndex = 10,
  mint,
}: {
  data?: number[];
  signer?: string;
  traderAccount?: string;
  traderIndex?: number;
  /** Placed at index 4, where `swap_spot_with_usdc` keeps the spot mint. */
  mint?: string;
} = {}): ApiInstruction => ({
  data,
  keys: Array.from({ length: traderIndex + 1 }, (_, index) => {
    let pubkey = LOOKUP_TABLE;
    if (index === 4 && mint !== undefined) pubkey = mint;
    if (index === 8) pubkey = signer;
    if (index === traderIndex) pubkey = traderAccount;
    return {
      isSigner: index === 8,
      isWritable: index === 8 || index === traderIndex,
      pubkey,
    };
  }),
  programId: PHOENIX_PROGRAM_ADDRESS,
});

const createCustodyAtaInstruction = ({
  ata,
  owner,
  mint,
}: {
  ata: Address;
  owner: Address;
  mint: Address;
}): Instruction => ({
  programAddress: SPL_ATA_PROGRAM_ADDRESS,
  data: new Uint8Array([1]),
  accounts: [
    { address: address(FEE_PAYER), role: AccountRole.WRITABLE_SIGNER },
    { address: ata, role: AccountRole.WRITABLE },
    { address: owner, role: AccountRole.READONLY },
    { address: mint, role: AccountRole.READONLY },
    { address: SYSTEM_PROGRAM_ADDRESS, role: AccountRole.READONLY },
    { address: SPL_TOKEN_PROGRAM_ADDRESS, role: AccountRole.READONLY },
  ],
});

const toKitInstruction = (instruction: ApiInstruction): Instruction => ({
  accounts: instruction.keys.map((key) => {
    let role = AccountRole.READONLY;
    if (key.isSigner && key.isWritable) role = AccountRole.WRITABLE_SIGNER;
    else if (key.isSigner) role = AccountRole.READONLY_SIGNER;
    else if (key.isWritable) role = AccountRole.WRITABLE;
    return { address: address(key.pubkey), role };
  }),
  data: new Uint8Array(instruction.data),
  programAddress: address(instruction.programId),
});

const systemTransfer = (
  source: string,
  destination: string,
  lamports: bigint,
  data?: Uint8Array
): Instruction => ({
  accounts: [
    { address: address(source), role: AccountRole.WRITABLE_SIGNER },
    { address: address(destination), role: AccountRole.WRITABLE },
  ],
  data:
    data ??
    new Uint8Array([
      2,
      0,
      0,
      0,
      ...Array.from({ length: 8 }, (_, index) =>
        Number((lamports >> BigInt(index * 8)) & 0xffn)
      ),
    ]),
  programAddress: address(SYSTEM_PROGRAM_ADDRESS),
});

/** The cleanup the API compiles: close a staging token account to its owner. */
const closeStagingAccount = (signer = AUTHORITY): Instruction => ({
  accounts: [
    { address: address(LOOKUP_TABLE), role: AccountRole.WRITABLE },
    { address: address(signer), role: AccountRole.WRITABLE_SIGNER },
    { address: address(signer), role: AccountRole.WRITABLE_SIGNER },
  ],
  data: new Uint8Array([9]),
  programAddress: address(SPL_TOKEN_PROGRAM_ADDRESS),
});

const programInstruction = (
  programAddress: string,
  signer = AUTHORITY
): Instruction => ({
  accounts: [{ address: address(signer), role: AccountRole.WRITABLE_SIGNER }],
  data: new Uint8Array([1]),
  programAddress: address(programAddress),
});

/** The setup and cleanup instructions the API compiles around a sponsored sale. */
const sponsoredWrapper = (signer = AUTHORITY, feePayer = FEE_PAYER) => ({
  setup: [
    systemTransfer(feePayer, signer, RENT_ADVANCE_LAMPORTS),
    programInstruction(PARROT_PROGRAM, signer),
  ],
  cleanup: [
    closeStagingAccount(signer),
    systemTransfer(signer, feePayer, RENT_ADVANCE_LAMPORTS),
  ],
});

const compileSwapTransaction = (
  instruction: ApiInstruction,
  feePayer = FEE_PAYER,
  additionalInstructions: Instruction[] = [],
  trailingInstructions: Instruction[] = [],
  /** Addresses to compile through a lookup table instead of statically. */
  lookupTableAddresses: string[] = []
): string =>
  getBase64EncodedWireTransaction(
    compileTransaction(
      pipe(
        createTransactionMessage({ version: 0 }),
        (message) => setTransactionMessageFeePayer(address(feePayer), message),
        (message) =>
          setTransactionMessageLifetimeUsingBlockhash(
            { blockhash: blockhash(BLOCKHASH), lastValidBlockHeight: 1n },
            message
          ),
        (message) =>
          appendTransactionMessageInstructions(
            [
              ...additionalInstructions,
              toKitInstruction(instruction),
              ...trailingInstructions,
            ],
            message
          ),
        (message) =>
          compressTransactionMessageUsingAddressLookupTables(message, {
            [address(COMPILED_LOOKUP_TABLE)]: lookupTableAddresses.map(address),
          })
      )
    )
  );

const COMPUTE_BUDGET_PROGRAM = "ComputeBudget111111111111111111111111111111";
const V1_LOADED_ACCOUNTS_DATA_SIZE_LIMIT = 64 * 1024 * 1024;

const compileV1SwapTransaction = (
  instruction: ApiInstruction,
  feePayer = FEE_PAYER,
  additionalInstructions: Instruction[] = [],
  trailingInstructions: Instruction[] = []
): string =>
  getBase64EncodedWireTransaction(
    compileTransaction(
      pipe(
        createTransactionMessage({ version: 1 }),
        (message) => setTransactionMessageFeePayer(address(feePayer), message),
        (message) =>
          setTransactionMessageLifetimeUsingBlockhash(
            { blockhash: blockhash(BLOCKHASH), lastValidBlockHeight: 1n },
            message
          ),
        (message) =>
          setTransactionMessageConfig(
            {
              computeUnitLimit: 1_000_000,
              loadedAccountsDataSizeLimit: V1_LOADED_ACCOUNTS_DATA_SIZE_LIMIT,
              priorityFeeLamports: 5_000n,
            },
            message
          ),
        (message) =>
          appendTransactionMessageInstructions(
            [
              ...additionalInstructions,
              toKitInstruction(instruction),
              ...trailingInstructions,
            ],
            message
          )
      )
    )
  );

const createSwapPlanPayload = ({
  amountInAtoms = AMOUNT_IN_LAMPORTS,
  instruction = createSwapInstruction(),
  minAmountOutAtoms = MIN_AMOUNT_OUT_ATOMS,
  sponsorshipAttestation = ATTESTATION,
  swapNativeAmountInAtoms = AMOUNT_IN_LAMPORTS,
  transaction = compileSwapTransaction(instruction),
  transactionVersion,
  addressLookupTableAddresses = [LOOKUP_TABLE],
}: {
  amountInAtoms?: number;
  instruction?: ApiInstruction;
  minAmountOutAtoms?: number;
  /** `null` omits the attestation from the response. */
  sponsorshipAttestation?: string | null;
  swapNativeAmountInAtoms?: number;
  transaction?: string;
  transactionVersion?: 0 | 1;
  addressLookupTableAddresses?: string[];
} = {}) => ({
  addressLookupTableAddresses,
  amountInAtoms,
  attestationExpiresAt: 1_800_000_000,
  lastValidBlockHeight: 100_000,
  computeUnitLimit: 1_000_000,
  instructions: [instruction],
  minAmountOutAtoms,
  ...(sponsorshipAttestation !== null && { sponsorshipAttestation }),
  swapNativeAmountInAtoms,
  transaction,
  ...(transactionVersion !== undefined && { transactionVersion }),
});

const createClient = (fetch: HttpTransport["fetch"]): HttpTransport => ({
  fetch,
});

const jsonResponse = (body: unknown) => Response.json(body);

const MINT = "cbbtcf3aa214zXHbiAZQwf4122FBYbraNdFqgw4iMij";
const spotInstruction = (
  mint = MINT,
  custodyAta = CUSTODY_ATA,
  traderWallet = LOOKUP_TABLE
) => {
  const instruction = createSwapInstruction({
    data: Array.from(
      encodeSwapSpotWithUsdc(
        SwapDirection.Sell,
        BigInt(AMOUNT_IN_LAMPORTS),
        BigInt(MIN_AMOUNT_OUT_ATOMS),
        []
      )
    ),
    mint,
    traderIndex: 11,
  });
  instruction.keys[7].pubkey = traderWallet;
  return {
    ...instruction,
    keys: [
      ...instruction.keys,
      { isSigner: false, isWritable: false, pubkey: LOOKUP_TABLE },
      { isSigner: false, isWritable: true, pubkey: custodyAta },
    ],
  };
};

const spotWithSolInstruction = ({
  direction,
  minAmountOutAtoms,
  traderWallet,
  custodyAta,
}: {
  direction: SwapDirection;
  minAmountOutAtoms: number;
  traderWallet: string;
  custodyAta: string;
}) => {
  const instruction = spotInstruction(MINT, custodyAta);
  instruction.data = Array.from(
    encodeSwapSpotWithSol(
      direction,
      BigInt(AMOUNT_IN_LAMPORTS),
      BigInt(minAmountOutAtoms),
      []
    )
  );
  instruction.keys[8] = {
    pubkey: traderWallet,
    isSigner: false,
    isWritable: false,
  };
  instruction.keys[9] = {
    pubkey: AUTHORITY,
    isSigner: true,
    isWritable: true,
  };
  return instruction;
};

describe("parseCollateralSwapPlan", () => {
  const parse = (
    payload: unknown,
    overrides: Partial<typeof expectations> & {
      positionAuthority?: string;
      transactionVersion?: 0 | 1;
    } = {}
  ) => parseCollateralSwapPlan({ ...expectations, ...overrides, payload });

  it("accepts an attested Phoenix sell plan compiled for the sponsor", () => {
    const payload = {
      ...createSwapPlanPayload(),
      expectedAmountOutAtoms: MIN_AMOUNT_OUT_ATOMS + 1_000_000,
    };

    expect(parse(payload)).toEqual({
      minAmountOutAtoms: MIN_AMOUNT_OUT_ATOMS,
      expectedAmountOutAtoms: MIN_AMOUNT_OUT_ATOMS + 1_000_000,
      attestationExpiresAt: 1_800_000_000,
      lifetime: {
        blockhash: BLOCKHASH,
        lastValidBlockHeight: 100_000n,
      },
      signer: AUTHORITY,
      sponsorshipAttestation: ATTESTATION,
      transaction: payload.transaction,
      transactionVersion: 0,
    });
  });

  it("accepts older plans without expiry metadata", () => {
    const payload = {
      ...createSwapPlanPayload(),
      lastValidBlockHeight: undefined,
      attestationExpiresAt: null,
    };

    expect(parse(payload).lifetime).toBeUndefined();
    expect(parse(payload).attestationExpiresAt).toBeUndefined();
  });

  describe("swap_spot_with_usdc layout", () => {
    const parseSpot = (instruction: ApiInstruction) =>
      parseCollateralSwapPlan({
        ...expectations,
        assetIn: { spot: MINT },
        payload: createSwapPlanPayload({ instruction }),
      });

    it("accepts a spot sale bound to the requested mint", () => {
      expect(parseSpot(spotInstruction()).signer).toBe(AUTHORITY);
    });

    it("rejects a spot sale of a different mint", () => {
      expect(() => parseSpot(spotInstruction(OTHER_AUTHORITY))).toThrow(
        "mint_mismatch"
      );
    });

    it("rejects a signed transaction selling a different mint than the plan shows", () => {
      expect(() =>
        parseCollateralSwapPlan({
          ...expectations,
          assetIn: { spot: MINT },
          payload: createSwapPlanPayload({
            instruction: spotInstruction(),
            transaction: compileSwapTransaction(
              spotInstruction(OTHER_AUTHORITY)
            ),
          }),
        })
      ).toThrow("transaction_mismatch");
    });

    describe("with a compiled lookup table", () => {
      const parseCompiled = (
        compiled: ApiInstruction,
        lookupTableAddresses: string[]
      ) =>
        parseCollateralSwapPlan({
          ...expectations,
          assetIn: { spot: MINT },
          payload: createSwapPlanPayload({
            instruction: spotInstruction(),
            transaction: compileSwapTransaction(
              compiled,
              FEE_PAYER,
              [],
              [],
              lookupTableAddresses
            ),
          }),
        });

      it("accepts the mint in a lookup table, as real plans compile it", () => {
        expect(parseCompiled(spotInstruction(), [MINT]).signer).toBe(AUTHORITY);
      });

      it("rejects a different mint hidden behind a lookup-table custody ATA", () => {
        expect(() =>
          parseCompiled(spotInstruction(OTHER_AUTHORITY, OTHER_CUSTODY_ATA), [
            OTHER_AUTHORITY,
            OTHER_CUSTODY_ATA,
          ])
        ).toThrow("transaction_mismatch");
      });

      it("rejects a static custody ATA for a different mint", () => {
        expect(() =>
          parseCompiled(spotInstruction(OTHER_AUTHORITY, OTHER_CUSTODY_ATA), [
            OTHER_AUTHORITY,
          ])
        ).toThrow("transaction_mismatch");
      });
    });

    it("rejects a native SOL swap under the spot layout", () => {
      expect(() =>
        parseSpot(createSwapInstruction({ mint: MINT, traderIndex: 11 }))
      ).toThrow("quote_mismatch");
    });
  });

  it("accepts the position authority as the signer when one was offered", () => {
    const instruction = createSwapInstruction({ signer: OTHER_AUTHORITY });

    expect(
      parse(createSwapPlanPayload({ instruction }), {
        positionAuthority: OTHER_AUTHORITY,
      }).signer
    ).toBe(OTHER_AUTHORITY);
  });

  it("accepts a venue input reduced by the API's swap fee", () => {
    expect(() =>
      parse(createSwapPlanPayload({ amountInAtoms: AMOUNT_IN_LAMPORTS - 1 }))
    ).not.toThrow();
  });

  it("rejects a response that changes the input or cannot cover the debt", () => {
    expect(() =>
      parse(
        createSwapPlanPayload({
          swapNativeAmountInAtoms: AMOUNT_IN_LAMPORTS - 1,
        })
      )
    ).toThrow("amount_changed");

    expect(() =>
      parse(createSwapPlanPayload({ amountInAtoms: AMOUNT_IN_LAMPORTS + 1 }))
    ).toThrow("amount_changed");

    expect(() =>
      parse(
        createSwapPlanPayload({
          minAmountOutAtoms: Number(DEBT_QUOTE_LOTS - 1n),
        })
      )
    ).toThrow("insufficient_quote");
  });

  it("rejects an instruction whose encoded swap parameters do not match the quote", () => {
    const data = Array.from(
      encodeSwapNative(
        SwapDirection.Sell,
        BigInt(AMOUNT_IN_LAMPORTS - 1),
        BigInt(MIN_AMOUNT_OUT_ATOMS),
        []
      )
    );

    expect(() =>
      parse(
        createSwapPlanPayload({ instruction: createSwapInstruction({ data }) })
      )
    ).toThrow("quote_mismatch");
  });

  it("rejects a plan signed by a wallet that was not offered", () => {
    const instruction = createSwapInstruction({ signer: OTHER_AUTHORITY });

    expect(() => parse(createSwapPlanPayload({ instruction }))).toThrow(
      "signer_mismatch"
    );
  });

  it("rejects a plan targeting a different trader account for the same wallet", () => {
    const instruction = createSwapInstruction({
      traderAccount: OTHER_AUTHORITY,
    });

    expect(() => parse(createSwapPlanPayload({ instruction }))).toThrow(
      "trader_mismatch"
    );
  });

  it("rejects a transaction that is not paid by the sponsored fee payer", () => {
    const instruction = createSwapInstruction();

    expect(() =>
      parse(
        createSwapPlanPayload({
          instruction,
          transaction: compileSwapTransaction(instruction, AUTHORITY),
        })
      )
    ).toThrow("fee_payer_mismatch");
  });

  it("rejects a transaction that does not carry the validated swap", () => {
    const otherSwap = createSwapInstruction({
      data: [...SWAP_DATA, 1],
    });

    expect(() =>
      parse(
        createSwapPlanPayload({
          transaction: compileSwapTransaction(otherSwap),
        })
      )
    ).toThrow("transaction_mismatch");

    expect(() =>
      parse(createSwapPlanPayload({ transaction: "bm90IGEgdHJhbnNhY3Rpb24=" }))
    ).toThrow("transaction_mismatch");
  });

  it.each([1, "legacy"] as const)(
    "rejects a %s transaction when v0 is expected even when it carries the validated swap",
    (version) => {
      const transaction = getBase64EncodedWireTransaction(
        compileTransaction(
          pipe(
            createTransactionMessage({ version }),
            (message) =>
              setTransactionMessageFeePayer(address(FEE_PAYER), message),
            (message) =>
              setTransactionMessageLifetimeUsingBlockhash(
                { blockhash: blockhash(BLOCKHASH), lastValidBlockHeight: 1n },
                message
              ),
            (message) =>
              appendTransactionMessageInstructions(
                [toKitInstruction(createSwapInstruction())],
                message
              )
          )
        )
      );

      expect(() => parse(createSwapPlanPayload({ transaction }))).toThrow(
        "transaction_mismatch"
      );
    }
  );

  describe("v1 transactions", () => {
    it("accepts an attested v1 swap with sponsored wrapper instructions and rejects version mismatches", () => {
      const instruction = createSwapInstruction();
      const { setup, cleanup } = sponsoredWrapper();
      const v1Tx = compileV1SwapTransaction(
        instruction,
        FEE_PAYER,
        setup,
        cleanup
      );
      const payload = createSwapPlanPayload({
        instruction,
        transaction: v1Tx,
        transactionVersion: 1,
        addressLookupTableAddresses: [],
      });

      expect(parse(payload, { transactionVersion: 1 })).toEqual({
        minAmountOutAtoms: MIN_AMOUNT_OUT_ATOMS,
        expectedAmountOutAtoms: undefined,
        attestationExpiresAt: 1_800_000_000,
        lifetime: {
          blockhash: BLOCKHASH,
          lastValidBlockHeight: 100_000n,
        },
        signer: AUTHORITY,
        sponsorshipAttestation: ATTESTATION,
        transaction: v1Tx,
        transactionVersion: 1,
      });

      // A v1 request must reject a v0 transaction and contradictory response metadata.
      expect(() =>
        parse(
          createSwapPlanPayload({
            instruction,
            transaction: compileSwapTransaction(instruction),
            transactionVersion: 1,
          }),
          { transactionVersion: 1 }
        )
      ).toThrow("transaction_mismatch");
      expect(() =>
        parse(
          createSwapPlanPayload({
            instruction,
            transaction: v1Tx,
            transactionVersion: 0,
            addressLookupTableAddresses: [],
          }),
          { transactionVersion: 1 }
        )
      ).toThrow("transaction_mismatch");
      // Default v0 expectation rejects response metadata claiming v1 even on v0 bytes.
      expect(() =>
        parse(createSwapPlanPayload({ instruction, transactionVersion: 1 }))
      ).toThrow("transaction_mismatch");
    });

    it("rejects v1 transactions with compute-budget instructions, unknown config bits, tampered keys, or trailing bytes", () => {
      const instruction = createSwapInstruction();
      // v1 carries compute budget in message config, not ComputeBudget instructions.
      const withComputeBudget = compileV1SwapTransaction(
        instruction,
        OTHER_AUTHORITY,
        [programInstruction(COMPUTE_BUDGET_PROGRAM)]
      );
      expect(() =>
        parse(
          createSwapPlanPayload({
            instruction,
            transaction: withComputeBudget,
            transactionVersion: 1,
            addressLookupTableAddresses: [],
          }),
          { feePayer: OTHER_AUTHORITY, transactionVersion: 1 }
        )
      ).toThrow("transaction_mismatch");

      // Tampering a non-signer, non-trader account in an inline v1 swap must fail.
      const tamperedInstruction = createSwapInstruction();
      tamperedInstruction.keys[0].pubkey = OTHER_AUTHORITY;
      expect(() =>
        parse(
          createSwapPlanPayload({
            instruction,
            transaction: compileV1SwapTransaction(tamperedInstruction),
            transactionVersion: 1,
            addressLookupTableAddresses: [],
          }),
          { transactionVersion: 1 }
        )
      ).toThrow("transaction_mismatch");

      // Unknown SIMD-0385 config mask bits (bit 5+) are invalid on-chain.
      const validBytes = Uint8Array.from(
        getBase64Encoder().encode(compileV1SwapTransaction(instruction))
      );
      const withUnknownMaskBit = new Uint8Array(validBytes);
      // Layout: 1-byte version (0x81), 3-byte header, 4-byte configMask LE at offset 4.
      withUnknownMaskBit[4] |= 0x20;
      expect(() =>
        parse(
          createSwapPlanPayload({
            instruction,
            transaction: getBase64Decoder().decode(withUnknownMaskBit),
            transactionVersion: 1,
            addressLookupTableAddresses: [],
          }),
          { transactionVersion: 1 }
        )
      ).toThrow("transaction_mismatch");

      // Trailing bytes between the v1 message body and trailing signatures must be rejected.
      const signatureBytes = 2 * 64;
      const splitAt = validBytes.length - signatureBytes;
      const withTrailingByte = new Uint8Array(validBytes.length + 1);
      withTrailingByte.set(validBytes.subarray(0, splitAt), 0);
      withTrailingByte[splitAt] = 0x42;
      withTrailingByte.set(validBytes.subarray(splitAt), splitAt + 1);
      expect(() =>
        parse(
          createSwapPlanPayload({
            instruction,
            transaction: getBase64Decoder().decode(withTrailingByte),
            transactionVersion: 1,
            addressLookupTableAddresses: [],
          }),
          { transactionVersion: 1 }
        )
      ).toThrow("transaction_mismatch");
    });

    it("rejects unsafe wrapper instructions inside v1 transactions", () => {
      const instruction = createSwapInstruction();
      expect(() =>
        parse(
          createSwapPlanPayload({
            instruction,
            transaction: compileV1SwapTransaction(instruction, FEE_PAYER, [
              programInstruction(MEMO_PROGRAM),
            ]),
            transactionVersion: 1,
            addressLookupTableAddresses: [],
          }),
          { transactionVersion: 1 }
        )
      ).toThrow("transaction_mismatch");

      expect(() =>
        parse(
          createSwapPlanPayload({
            instruction,
            transaction: compileV1SwapTransaction(
              instruction,
              FEE_PAYER,
              [systemTransfer(FEE_PAYER, AUTHORITY, RENT_ADVANCE_LAMPORTS)],
              [systemTransfer(AUTHORITY, FEE_PAYER, RENT_ADVANCE_LAMPORTS + 1n)]
            ),
            transactionVersion: 1,
            addressLookupTableAddresses: [],
          }),
          { transactionVersion: 1 }
        )
      ).toThrow("transaction_mismatch");
    });
  });

  it("rejects a transaction whose compiled swap targets another trader", () => {
    const compiledInstruction = createSwapInstruction({
      traderAccount: OTHER_AUTHORITY,
    });

    expect(() =>
      parse(
        createSwapPlanPayload({
          transaction: compileSwapTransaction(compiledInstruction),
        })
      )
    ).toThrow("transaction_mismatch");
  });

  it("accepts the sponsor's rent advance and staging instructions around the swap", () => {
    const instruction = createSwapInstruction();
    const { cleanup, setup } = sponsoredWrapper();

    expect(
      parse(
        createSwapPlanPayload({
          instruction,
          transaction: compileSwapTransaction(
            instruction,
            FEE_PAYER,
            setup,
            cleanup
          ),
        })
      ).signer
    ).toBe(AUTHORITY);
  });

  it("rejects unexpected instructions in the compiled transaction", () => {
    expect(() =>
      parse(
        createSwapPlanPayload({
          transaction: compileSwapTransaction(
            createSwapInstruction(),
            FEE_PAYER,
            [programInstruction(MEMO_PROGRAM)]
          ),
        })
      )
    ).toThrow("transaction_mismatch");
  });

  it.each([
    { name: "Transfer", data: [3, 0, 0, 0, 0, 0, 0, 0, 1] },
    { name: "Approve", data: [4, 255, 255, 255, 255, 255, 255, 255, 255] },
  ])("rejects an outer token $name that could drain the signer", ({ data }) => {
    const drain: Instruction = {
      accounts: [
        { address: address(LOOKUP_TABLE), role: AccountRole.WRITABLE },
        { address: address(OTHER_AUTHORITY), role: AccountRole.WRITABLE },
        { address: address(AUTHORITY), role: AccountRole.WRITABLE_SIGNER },
      ],
      data: new Uint8Array(data),
      programAddress: address(SPL_TOKEN_PROGRAM_ADDRESS),
    };

    expect(() =>
      parse(
        createSwapPlanPayload({
          transaction: compileSwapTransaction(
            createSwapInstruction(),
            FEE_PAYER,
            [],
            [drain]
          ),
        })
      )
    ).toThrow("transaction_mismatch");
  });

  it("rejects a staging account closed to anyone but the signer", () => {
    const steal: Instruction = {
      ...closeStagingAccount(),
      accounts: [
        { address: address(LOOKUP_TABLE), role: AccountRole.WRITABLE },
        { address: address(OTHER_AUTHORITY), role: AccountRole.WRITABLE },
        { address: address(AUTHORITY), role: AccountRole.WRITABLE_SIGNER },
      ],
    };

    expect(() =>
      parse(
        createSwapPlanPayload({
          transaction: compileSwapTransaction(
            createSwapInstruction(),
            FEE_PAYER,
            [],
            [steal]
          ),
        })
      )
    ).toThrow("transaction_mismatch");
  });

  it("rejects outer system instructions other than the sponsor's rent advance and its repayment", () => {
    const instruction = createSwapInstruction();
    const compile = (setup: Instruction[], cleanup: Instruction[] = []) =>
      createSwapPlanPayload({
        instruction,
        transaction: compileSwapTransaction(
          instruction,
          FEE_PAYER,
          setup,
          cleanup
        ),
      });

    // Repaying more than was advanced drains the signer.
    expect(() =>
      parse(
        compile(
          [systemTransfer(FEE_PAYER, AUTHORITY, RENT_ADVANCE_LAMPORTS)],
          [systemTransfer(AUTHORITY, FEE_PAYER, RENT_ADVANCE_LAMPORTS + 1n)]
        )
      )
    ).toThrow("transaction_mismatch");

    // A transfer to anyone but the sponsor is not a repayment.
    expect(() =>
      parse(
        compile(
          [systemTransfer(FEE_PAYER, AUTHORITY, RENT_ADVANCE_LAMPORTS)],
          [systemTransfer(AUTHORITY, OTHER_AUTHORITY, RENT_ADVANCE_LAMPORTS)]
        )
      )
    ).toThrow("transaction_mismatch");

    // Any system instruction that is not a transfer.
    expect(() =>
      parse(
        compile([
          systemTransfer(
            FEE_PAYER,
            AUTHORITY,
            RENT_ADVANCE_LAMPORTS,
            new Uint8Array([1])
          ),
        ])
      )
    ).toThrow("transaction_mismatch");
  });

  it.each([undefined, null])(
    "treats a plan with attestation %s as unavailable",
    (attestation) => {
      let error: unknown;
      try {
        parse({
          ...createSwapPlanPayload(),
          sponsorshipAttestation: attestation,
        });
      } catch (caught) {
        error = caught;
      }

      expect(error).toMatchObject({ reason: "missing_attestation" });
      expect(isCollateralSwapPlanUnavailable(error)).toBe(true);
      expect(
        isCollateralSwapPlanUnavailable(new Error("missing_attestation"))
      ).toBe(false);
    }
  );

  it("accepts a self-paid plan without an attestation but still requires one when sponsored", () => {
    const instruction = createSwapInstruction();
    // Deployments without a sponsorship attestation key omit it; a trader
    // paying its own fees has nothing for the sponsor to verify.
    const selfPaid = parse(
      createSwapPlanPayload({
        instruction,
        sponsorshipAttestation: null,
        transaction: compileSwapTransaction(instruction, AUTHORITY),
      }),
      { feePayer: AUTHORITY }
    );
    expect(selfPaid.sponsorshipAttestation).toBeUndefined();
    expect(selfPaid.signer).toBe(AUTHORITY);

    expect(() =>
      parse(createSwapPlanPayload({ sponsorshipAttestation: null }))
    ).toThrow("missing_attestation");
  });

  it("types the attestation as present when requireAttestation is true and enforces it for self-paid plans", () => {
    const attested = parseCollateralSwapPlan({
      ...expectations,
      requireAttestation: true,
      payload: createSwapPlanPayload(),
    });
    expectTypeOf(attested.sponsorshipAttestation).toEqualTypeOf<string>();
    const attestation: string = attested.sponsorshipAttestation;
    expect(attestation).toBe(ATTESTATION);

    const general = parse(createSwapPlanPayload());
    expectTypeOf(general.sponsorshipAttestation).toEqualTypeOf<
      string | undefined
    >();

    const instruction = createSwapInstruction();
    expect(() =>
      parseCollateralSwapPlan({
        ...expectations,
        feePayer: AUTHORITY,
        requireAttestation: true,
        payload: createSwapPlanPayload({
          instruction,
          sponsorshipAttestation: null,
          transaction: compileSwapTransaction(instruction, AUTHORITY),
        }),
      })
    ).toThrow("missing_attestation");
  });

  it("rejects malformed or ambiguous instruction responses", () => {
    expect(() => parse({})).toThrow();

    const payload = createSwapPlanPayload();
    payload.instructions.push(payload.instructions[0]);
    expect(() => parse(payload)).toThrow("missing_phoenix_swap");
  });
});

describe("fetchCollateralSwapPlan", () => {
  const request = {
    ...expectations,
    computeUnitPriceMicroLamports: COMPUTE_UNIT_PRICE,
    traderPdaIndex: 7,
  };

  let traderWallet: Awaited<ReturnType<typeof getPhoenixTraderWalletAddress>>;
  beforeEach(async () => {
    traderWallet = await getPhoenixTraderWalletAddress(
      traderAddress(TRADER_ACCOUNT),
      PHOENIX_PROGRAM_ADDRESS
    );
  });

  const deriveCustodyAta = (mint: string): Promise<string> =>
    getAssociatedTokenAccountAddress(traderWallet, mintAddress(mint));

  it.each([
    { field: "traderSubaccountIndex", value: 1, reason: "trader_mismatch" },
    { field: "transactionVersion", value: 2, reason: "transaction_mismatch" },
  ])(
    "rejects unsupported $field from JavaScript callers",
    async ({ field, value, reason }) => {
      const invalid = { ...request };
      Reflect.set(invalid, field, value);
      const fetch = vi.fn<HttpTransport["fetch"]>();

      await expect(
        fetchCollateralSwapPlan(invalid, createClient(fetch))
      ).rejects.toMatchObject({ reason });
      expect(fetch).not.toHaveBeenCalled();
    }
  );

  it("posts the sponsored sale request to the swap endpoint and validates the plan", async () => {
    const payload = createSwapPlanPayload();
    const fetch = vi
      .fn<HttpTransport["fetch"]>()
      .mockResolvedValue(jsonResponse(payload));

    const plan = await fetchCollateralSwapPlan(request, createClient(fetch));

    expect(fetch).toHaveBeenCalledWith(
      "POST",
      "/v1/ix/swap",
      { auth: "required" },
      {
        amountAtoms: AMOUNT_IN_LAMPORTS,
        assetIn: "sol",
        assetOut: "quote",
        authority: AUTHORITY,
        computeUnitPriceMicroLamports: COMPUTE_UNIT_PRICE,
        feePayer: FEE_PAYER,
        traderPdaIndex: 7,
      }
    );
    expect(plan.transaction).toBe(payload.transaction);
    expect(plan.sponsorshipAttestation).toBe(ATTESTATION);
  });

  it("sends the caller's signal with required auth from the collateral client", async () => {
    const fetch = vi
      .fn<HttpTransport["fetch"]>()
      .mockResolvedValue(jsonResponse(createSwapPlanPayload()));
    const { signal } = new AbortController();

    await new V1CollateralClient(
      createClient(fetch)
    ).buildValidatedSwapTransaction(request, { signal });

    expect(fetch).toHaveBeenCalledWith(
      "POST",
      "/v1/ix/swap",
      { auth: "required", signal },
      expect.objectContaining({ assetIn: "sol", assetOut: "quote" })
    );
  });

  it("keeps two-argument Parameters tuples and attested narrowing for spread calls", async () => {
    const fetch = vi
      .fn<HttpTransport["fetch"]>()
      .mockResolvedValue(jsonResponse(createSwapPlanPayload()));
    const http = createClient(fetch);
    const { signal } = new AbortController();

    // TypeScript reads Parameters<> from the last overload, so a required
    // third parameter there breaks callers that forward these tuples.
    const forwarded: Parameters<typeof fetchCollateralSwapPlan>[] = [
      [request, http],
      [request, http, undefined],
      [request, http, { signal }],
    ];
    const clientArgs: Parameters<
      V1CollateralClient["buildValidatedSwapTransaction"]
    > = [request];
    expect(forwarded).toHaveLength(3);
    expect(clientArgs).toHaveLength(1);

    const attestedRequest = { ...request, requireAttestation: true as const };
    const attestedArgs: [
      typeof attestedRequest,
      HttpTransport,
      RequestSignalOptions?,
    ] = [attestedRequest, http];
    const attested = await fetchCollateralSwapPlan(...attestedArgs);
    expectTypeOf(attested.sponsorshipAttestation).toEqualTypeOf<string>();
    expect(attested.sponsorshipAttestation).toBe(ATTESTATION);
  });

  it("validates an inline v0 SPL sale without lookup tables and still rejects tampered bytes", async () => {
    const payload = createSwapPlanPayload({
      instruction: spotInstruction(
        MINT,
        await deriveCustodyAta(MINT),
        traderWallet
      ),
    });
    payload.addressLookupTableAddresses = [];
    const alteredInstruction = {
      ...payload.instructions[0],
      data: [...payload.instructions[0].data, 1],
    };
    const fetch = vi
      .fn<HttpTransport["fetch"]>()
      .mockResolvedValueOnce(jsonResponse(payload))
      .mockResolvedValueOnce(
        jsonResponse({
          ...payload,
          transaction: compileSwapTransaction(alteredInstruction),
        })
      );

    const plan = await fetchCollateralSwapPlan(
      { ...request, assetIn: { spot: MINT } },
      createClient(fetch)
    );

    expect(fetch).toHaveBeenCalledWith(
      "POST",
      "/v1/ix/swap",
      { auth: "required" },
      expect.objectContaining({ assetIn: { spot: MINT } })
    );
    expect(plan.transaction).toBe(payload.transaction);
    await expect(
      fetchCollateralSwapPlan(
        { ...request, assetIn: { spot: MINT } },
        createClient(fetch)
      )
    ).rejects.toMatchObject({ reason: "transaction_mismatch" });
  });

  it.each(["native", "spot"] as const)(
    "validates a quote-funded %s purchase",
    async (destination) => {
      const instruction =
        destination === "native"
          ? createSwapInstruction({
              data: Array.from(
                encodeSwapNative(
                  SwapDirection.Buy,
                  BigInt(AMOUNT_IN_LAMPORTS),
                  BigInt(MIN_AMOUNT_OUT_ATOMS),
                  []
                )
              ),
            })
          : spotInstruction(MINT, await deriveCustodyAta(MINT), traderWallet);
      if (destination === "spot") {
        instruction.data = Array.from(
          encodeSwapSpotWithUsdc(
            SwapDirection.Buy,
            BigInt(AMOUNT_IN_LAMPORTS),
            BigInt(MIN_AMOUNT_OUT_ATOMS),
            []
          )
        );
      }
      const payload = createSwapPlanPayload({ instruction });
      const fetch = vi
        .fn<HttpTransport["fetch"]>()
        .mockResolvedValue(jsonResponse(payload));
      const assetOut = destination === "native" ? "sol" : { spot: MINT };

      await expect(
        fetchCollateralSwapPlan(
          {
            ...request,
            assetIn: "quote",
            assetOut,
            minimumQuoteOutputAtoms: 0n,
          },
          createClient(fetch)
        )
      ).resolves.toMatchObject({ transaction: payload.transaction });
      expect(fetch).toHaveBeenCalledWith(
        "POST",
        "/v1/ix/swap",
        { auth: "required" },
        expect.objectContaining({ assetIn: "quote", assetOut })
      );
    }
  );

  it("validates both custody accounts in an SPL-to-SPL swap", async () => {
    const destinationMint = OTHER_AUTHORITY;
    const sourceAta = await deriveCustodyAta(MINT);
    const destinationAta = await deriveCustodyAta(destinationMint);
    const makePayload = (source = sourceAta, destination = destinationAta) => {
      const instruction = createSwapInstruction({
        traderIndex: 9,
        mint: MINT,
        data: Array.from(
          encodeSwapSpotWithSpot(
            BigInt(AMOUNT_IN_LAMPORTS),
            BigInt(MIN_AMOUNT_OUT_ATOMS),
            []
          )
        ),
      });
      instruction.keys[5].pubkey = destinationMint;
      instruction.keys[7].pubkey = traderWallet;
      instruction.keys.push(
        { pubkey: LOOKUP_TABLE, isSigner: false, isWritable: false },
        { pubkey: source, isSigner: false, isWritable: true },
        { pubkey: CUSTODY_ATA, isSigner: false, isWritable: true },
        { pubkey: OTHER_CUSTODY_ATA, isSigner: false, isWritable: true },
        { pubkey: destination, isSigner: false, isWritable: true }
      );
      const createAta = createCustodyAtaInstruction({
        ata: address(destination),
        owner: traderWallet,
        mint: address(destinationMint),
      });
      return createSwapPlanPayload({
        instruction,
        transaction: compileSwapTransaction(
          instruction,
          FEE_PAYER,
          [createAta],
          [],
          [MINT, destinationMint, traderWallet]
        ),
      });
    };
    const fetch = vi
      .fn<HttpTransport["fetch"]>()
      .mockResolvedValueOnce(jsonResponse(makePayload()))
      .mockResolvedValueOnce(jsonResponse(makePayload(OTHER_CUSTODY_ATA)))
      .mockResolvedValueOnce(jsonResponse(makePayload(sourceAta, CUSTODY_ATA)));
    const swapRequest = {
      ...request,
      assetIn: { spot: MINT },
      assetOut: { spot: destinationMint },
      minimumQuoteOutputAtoms: 0n,
    };
    const client = createClient(fetch);

    await expect(
      fetchCollateralSwapPlan(swapRequest, client)
    ).resolves.toMatchObject({ minAmountOutAtoms: MIN_AMOUNT_OUT_ATOMS });
    await expect(fetchCollateralSwapPlan(swapRequest, client)).rejects.toThrow(
      "mint_mismatch"
    );
    await expect(fetchCollateralSwapPlan(swapRequest, client)).rejects.toThrow(
      "mint_mismatch"
    );
  });

  it("accepts a SOL-to-cbBTC plan with a sponsored custody ATA and rejects a different destination", async () => {
    const custodyAta = await deriveCustodyAta(MINT);
    const minAmountOutAtoms = 148_000;
    const instruction = spotWithSolInstruction({
      direction: SwapDirection.Buy,
      minAmountOutAtoms,
      traderWallet,
      custodyAta,
    });
    const makePayload = (ata: string) => {
      const { setup, cleanup } = sponsoredWrapper();
      const createAta = createCustodyAtaInstruction({
        ata: address(ata),
        owner: traderWallet,
        mint: address(MINT),
      });
      return createSwapPlanPayload({
        instruction,
        minAmountOutAtoms,
        transaction: compileSwapTransaction(
          instruction,
          FEE_PAYER,
          [...setup, createAta],
          cleanup,
          [MINT, traderWallet]
        ),
      });
    };
    const buyRequest = {
      ...request,
      minimumQuoteOutputAtoms: 0n,
      assetOut: { spot: MINT },
    };
    const fetch = vi
      .fn<HttpTransport["fetch"]>()
      .mockResolvedValueOnce(jsonResponse(makePayload(custodyAta)))
      .mockResolvedValueOnce(jsonResponse(makePayload(OTHER_CUSTODY_ATA)));
    const client = createClient(fetch);
    await expect(
      fetchCollateralSwapPlan(buyRequest, client)
    ).resolves.toMatchObject({ minAmountOutAtoms });
    expect(fetch).toHaveBeenCalledWith(
      "POST",
      "/v1/ix/swap",
      { auth: "required" },
      expect.objectContaining({ assetIn: "sol", assetOut: { spot: MINT } })
    );
    await expect(fetchCollateralSwapPlan(buyRequest, client)).rejects.toThrow(
      "transaction_mismatch"
    );
  });

  it("requests native SOL and requires the cbBTC-to-SOL instruction direction", async () => {
    const custodyAta = await deriveCustodyAta(MINT);
    const minAmountOutAtoms = 330_000_000_000;
    const { setup, cleanup } = sponsoredWrapper();
    const payload = (direction: SwapDirection) => {
      const instruction = spotWithSolInstruction({
        direction,
        minAmountOutAtoms,
        traderWallet,
        custodyAta,
      });
      return createSwapPlanPayload({
        instruction,
        minAmountOutAtoms,
        transaction: compileSwapTransaction(
          instruction,
          FEE_PAYER,
          setup,
          cleanup,
          [MINT, traderWallet]
        ),
      });
    };
    const fetch = vi
      .fn<HttpTransport["fetch"]>()
      .mockResolvedValueOnce(jsonResponse(payload(SwapDirection.Sell)))
      .mockResolvedValueOnce(jsonResponse(payload(SwapDirection.Buy)));
    const client = createClient(fetch);
    const sellRequest = {
      ...request,
      minimumQuoteOutputAtoms: 0n,
      assetIn: { spot: MINT },
      assetOut: "sol" as const,
    };
    await expect(
      fetchCollateralSwapPlan(sellRequest, client)
    ).resolves.toMatchObject({ minAmountOutAtoms });
    expect(fetch).toHaveBeenCalledWith(
      "POST",
      "/v1/ix/swap",
      { auth: "required" },
      expect.objectContaining({ assetIn: { spot: MINT }, assetOut: "sol" })
    );
    await expect(fetchCollateralSwapPlan(sellRequest, client)).rejects.toThrow(
      "quote_mismatch"
    );
  });

  it("rejects a plan debiting another asset's custody account", async () => {
    // Self-consistent: plan and signed swap agree, and the plan names the mint
    // requested. Only deriving the account shows it belongs to another asset.
    const payload = createSwapPlanPayload({
      instruction: spotInstruction(
        MINT,
        await deriveCustodyAta(OTHER_AUTHORITY)
      ),
    });
    const fetch = vi
      .fn<HttpTransport["fetch"]>()
      .mockResolvedValue(jsonResponse(payload));

    await expect(
      fetchCollateralSwapPlan(
        { ...request, assetIn: { spot: MINT } },
        createClient(fetch)
      )
    ).rejects.toThrow("mint_mismatch");
  });

  it("offers the position authority to the API when one is active", async () => {
    const instruction = createSwapInstruction({ signer: OTHER_AUTHORITY });
    const fetch = vi
      .fn<HttpTransport["fetch"]>()
      .mockResolvedValue(jsonResponse(createSwapPlanPayload({ instruction })));

    const plan = await fetchCollateralSwapPlan(
      { ...request, positionAuthority: OTHER_AUTHORITY },
      createClient(fetch)
    );

    expect(fetch).toHaveBeenCalledWith(
      "POST",
      "/v1/ix/swap",
      { auth: "required" },
      expect.objectContaining({ positionAuthority: OTHER_AUTHORITY })
    );
    expect(plan.signer).toBe(OTHER_AUTHORITY);
  });

  it("posts transactionVersion 1 and validates a v1 SOL-to-spot swap with custody ATA creation", async () => {
    const custodyAta = await deriveCustodyAta(MINT);
    const minAmountOutAtoms = 148_000;
    const instruction = spotWithSolInstruction({
      direction: SwapDirection.Buy,
      minAmountOutAtoms,
      traderWallet,
      custodyAta,
    });
    const { setup, cleanup } = sponsoredWrapper();
    const createAta = createCustodyAtaInstruction({
      ata: address(custodyAta),
      owner: traderWallet,
      mint: address(MINT),
    });
    const payload = createSwapPlanPayload({
      instruction,
      minAmountOutAtoms,
      transactionVersion: 1,
      addressLookupTableAddresses: [],
      transaction: compileV1SwapTransaction(
        instruction,
        FEE_PAYER,
        [...setup, createAta],
        cleanup
      ),
    });
    const fetch = vi
      .fn<HttpTransport["fetch"]>()
      .mockResolvedValue(jsonResponse(payload));

    const plan = await fetchCollateralSwapPlan(
      {
        ...request,
        minimumQuoteOutputAtoms: 0n,
        assetOut: { spot: MINT },
        transactionVersion: 1,
      },
      createClient(fetch)
    );

    expect(fetch).toHaveBeenCalledWith(
      "POST",
      "/v1/ix/swap",
      { auth: "required" },
      expect.objectContaining({
        assetIn: "sol",
        assetOut: { spot: MINT },
        transactionVersion: 1,
      })
    );
    expect(plan.transaction).toBe(payload.transaction);
    expect(plan.transactionVersion).toBe(1);
  });
});
