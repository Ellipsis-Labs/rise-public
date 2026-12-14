import {
  ApiInstructionResponseSchema,
  type ApiInstructionResponse,
} from "@/api/orders/types";
import {
  post,
  type HttpTransport,
  type RequestSignalOptions,
} from "@/http/transport";
import { withRequestSignal } from "@/api/utils/requestOptions";
import {
  BuildSwapTransactionRequestSchema,
  SwapTransactionVersionSchema,
  type BuildSwapTransactionRequest,
  type SwapTransactionVersion,
} from "./swap";
import { encodeSwapNative } from "@/core/ixBuilders/NativeSol/codec";
import {
  encodeSwapSpotWithSol,
  encodeSwapSpotWithSpot,
  encodeSwapSpotWithUsdc,
} from "@/core/ixBuilders/Spot/codec";
import {
  getAssociatedTokenAccountAddress,
  getPhoenixTraderWalletAddress,
} from "@/pdas";
import {
  PHOENIX_PROGRAM_ADDRESS,
  SPL_ATA_PROGRAM_ADDRESS,
  SPL_TOKEN_PROGRAM_ADDRESS,
  SYSTEM_PROGRAM_ADDRESS,
} from "@/core/constants";
import {
  getMintAddressDecoder,
  getTraderAddressDecoder,
  type PhoenixProgramAddress,
} from "@/primitives";
import { SwapDirection } from "@/core/ixBuilders/NativeSol/types";
import {
  address,
  blockhash,
  getAddressEncoder,
  getBase64Encoder,
  getCompiledTransactionMessageDecoder,
  getTransactionDecoder,
  getU32Decoder,
  getU64Decoder,
  type Address,
  type Blockhash,
  type TransactionWithBlockhashLifetime,
} from "@solana/kit";
import z from "zod";

const bytesEqual = (
  left: ArrayLike<number>,
  right: ArrayLike<number>
): boolean =>
  left.length === right.length &&
  Array.from(left).every((byte, index) => byte === right[index]);

const SWAP_PATH = "/v1/ix/swap";
const COMPUTE_BUDGET_PROGRAM_ADDRESS =
  "ComputeBudget111111111111111111111111111111";
/** Parrot: the swap planner's temp token account program. */
const PARROT_PROGRAM_ADDRESS = "PrtuqNtGg3ssmMP3mwj4cqzCm1yM69qdjexfgUQTqkL";
const SYSTEM_TRANSFER_INSTRUCTION_INDEX = 2;
const SYSTEM_TRANSFER_DATA_LENGTH = 4 + 8;
const SPL_TOKEN_CLOSE_ACCOUNT_INSTRUCTION = 9;
const CREATE_ATA_IDEMPOTENT_INSTRUCTION = 1;
const SWAP_NATIVE_QUOTE_HEADER_LENGTH = 8 + 1 + 8 + 8;
/** SIMD-0385 v1 config mask bits: priority fee (0..1), CU limit (2), loaded accounts (3), heap (4). */
const KNOWN_V1_CONFIG_MASK = 0b11111;

/**
 * Account indices for swap instructions with the same amount and direction header.
 */
interface SwapInstructionLayout {
  encode: typeof encodeSwapNative;
  quoteHeaderLength?: number;
  signerIndex: number;
  traderIndex: number;
  /** In input/output order; native SOL and quote collateral have no mint. */
  spotAccounts: readonly { mintIndex: number; custodyAtaIndex: number }[];
  /** Trader wallet PDA, used to bind a new destination ATA to the swap. */
  traderWalletIndex?: number;
}

const SWAP_NATIVE_LAYOUT: SwapInstructionLayout = {
  encode: encodeSwapNative,
  signerIndex: 8,
  traderIndex: 10,
  spotAccounts: [],
};

const SWAP_SPOT_WITH_USDC_LAYOUT: SwapInstructionLayout = {
  encode: encodeSwapSpotWithUsdc,
  signerIndex: 8,
  traderIndex: 11,
  spotAccounts: [{ mintIndex: 4, custodyAtaIndex: 13 }],
  traderWalletIndex: 7,
};

const SWAP_SPOT_WITH_SOL_LAYOUT = {
  encode: encodeSwapSpotWithSol,
  signerIndex: 9,
  traderIndex: 11,
  spotAccounts: [{ mintIndex: 4, custodyAtaIndex: 13 }],
  traderWalletIndex: 8,
} satisfies SwapInstructionLayout;

const SWAP_SPOT_WITH_SPOT_LAYOUT: SwapInstructionLayout = {
  encode: (_direction, amountIn, minAmountOut, instructions) =>
    encodeSwapSpotWithSpot(amountIn, minAmountOut, instructions),
  quoteHeaderLength: 8 + 8 + 8,
  signerIndex: 8,
  traderIndex: 9,
  traderWalletIndex: 7,
  spotAccounts: [
    { mintIndex: 4, custodyAtaIndex: 11 },
    { mintIndex: 5, custodyAtaIndex: 14 },
  ],
};

const SwapPlanResponseSchema = z.object({
  transaction: z.string().min(1),
  transactionVersion: SwapTransactionVersionSchema.optional(),
  instructions: ApiInstructionResponseSchema.array(),
  addressLookupTableAddresses: z.array(z.string()),
  amountInAtoms: z.number().int().safe().positive(),
  swapNativeAmountInAtoms: z.number().int().safe().positive(),
  minAmountOutAtoms: z.number().int().safe().positive(),
  expectedAmountOutAtoms: z.number().int().safe().positive().optional(),
  computeUnitLimit: z.number().int().safe().positive(),
  sponsorshipAttestation: z.string().min(1).nullable().optional(),
  attestationExpiresAt: z.number().int().nullable().optional(),
  lastValidBlockHeight: z.number().int().safe().nonnegative().optional(),
});

type SwapPlanResponse = z.infer<typeof SwapPlanResponseSchema>;

/** Exact-input sponsored swap whose compiled transaction is verified before signing. */
export interface CollateralSwapPlanRequest extends Omit<
  BuildSwapTransactionRequest,
  | "amountAtoms"
  | "quantity"
  | "feePayer"
  | "transactionVersion"
  | "traderSubaccountIndex"
  | "collateralAmountAtoms"
> {
  amountAtoms: number;
  /**
   * Solana transaction version requested from `/v1/ix/swap` and verified on
   * the compiled wire bytes (`0` with lookup tables, or `1` inline SIMD-0385
   * message). Defaults to `0`.
   */
  transactionVersion?: SwapTransactionVersion;
  traderSubaccountIndex?: 0;
  feePayer: string;
  traderAccount: string;
  /** Minimum quote output required by the caller, in quote lots. */
  minimumQuoteOutputAtoms?: bigint;
  phoenixProgramAddress?: PhoenixProgramAddress;
  /**
   * Reject a plan without a sponsorship attestation. Defaults to `true` when
   * `feePayer` is neither `authority` nor `positionAuthority` (a sponsored
   * transaction) and `false` when the trader pays its own fees.
   */
  requireAttestation?: boolean;
}

export interface CollateralSwapPlan {
  /** Protected output in destination atoms encoded in the exact transaction. */
  minAmountOutAtoms: number;
  expectedAmountOutAtoms?: number;
  /** Unix time after which the sponsorship server rejects the attestation. */
  attestationExpiresAt: number | undefined;
  /** Wallet that must sign `transaction`: `authority` or `positionAuthority`. */
  signer: Address;
  /**
   * Provenance attestation over `transaction`, verified by the sponsorship
   * server. Sign the transaction verbatim; any recompilation invalidates it.
   * Always set when the request required an attestation (see
   * `CollateralSwapPlanRequest.requireAttestation`).
   */
  sponsorshipAttestation?: string;
  /** Base64 unsigned transaction compiled by the API, paid by `feePayer`. */
  transaction: string;
  /** Wire transaction version verified on `transaction` (`0` or `1`). */
  transactionVersion?: SwapTransactionVersion;
  /** Expiry of the exact compiled blockhash, when supplied by the API. */
  lifetime?: TransactionWithBlockhashLifetime["lifetimeConstraint"];
}

/** A request that rejects a plan without a sponsorship attestation. */
export type AttestedCollateralSwapPlanRequest = CollateralSwapPlanRequest & {
  requireAttestation: true;
};

/** A plan returned for an `AttestedCollateralSwapPlanRequest`. */
export type AttestedCollateralSwapPlan = CollateralSwapPlan & {
  sponsorshipAttestation: string;
};

const programAddressFor = (
  request: Pick<CollateralSwapPlanRequest, "phoenixProgramAddress">
) => request.phoenixProgramAddress ?? PHOENIX_PROGRAM_ADDRESS;

const getSwapLayout = ({
  assetIn,
  assetOut,
}: CollateralSwapPlanRequest): SwapInstructionLayout => {
  if (typeof assetIn === "object" && typeof assetOut === "object")
    return SWAP_SPOT_WITH_SPOT_LAYOUT;
  if (
    (typeof assetIn === "object" && assetOut === "sol") ||
    (assetIn === "sol" && typeof assetOut === "object")
  )
    return SWAP_SPOT_WITH_SOL_LAYOUT;
  return typeof assetIn === "object" || typeof assetOut === "object"
    ? SWAP_SPOT_WITH_USDC_LAYOUT
    : SWAP_NATIVE_LAYOUT;
};

const getSwapSpotCustodies = (
  layout: SwapInstructionLayout,
  { assetIn, assetOut }: CollateralSwapPlanRequest
) => {
  const mints: string[] = [];
  if (typeof assetIn === "object") mints.push(assetIn.spot);
  if (typeof assetOut === "object") mints.push(assetOut.spot);

  return layout.spotAccounts.map((accounts, index) => {
    const mint = mints[index];
    if (mint === undefined) throw new CollateralSwapPlanError("mint_mismatch");
    return { ...accounts, mint };
  });
};

type CollateralSwapPlanErrorReason =
  | "amount_changed"
  | "fee_payer_mismatch"
  | "insufficient_quote"
  | "mint_mismatch"
  | "missing_attestation"
  | "missing_phoenix_swap"
  | "quote_mismatch"
  | "signer_mismatch"
  | "trader_mismatch"
  | "transaction_mismatch";

/**
 * The swap response did not match the requested sale. `reason` is a stable
 * diagnostic identifier; callers decide what, if anything, to show the user.
 */
export class CollateralSwapPlanError extends Error {
  readonly detail: Record<string, unknown> | undefined;

  constructor(
    readonly reason: CollateralSwapPlanErrorReason,
    detail?: Record<string, unknown>
  ) {
    super(
      detail === undefined
        ? reason
        : `${reason}: ${JSON.stringify(detail, (_key, value: unknown) => (typeof value === "bigint" ? value.toString() : value))}`
    );
    this.name = "CollateralSwapPlanError";
    this.detail = detail;
  }
}

/** Plans whose attestation is missing cannot be sponsored; nothing mismatched. */
export const isCollateralSwapPlanUnavailable = (error: unknown): boolean =>
  error instanceof CollateralSwapPlanError &&
  error.reason === "missing_attestation";

// `/v1/ix/swap` is a trusted instruction source, as are the other instruction
// APIs in this client. This additional check binds its venue-specific packed
// route to the exact swap direction, input amount, and protected output quote.
const swapQuoteHeaderMatches = (
  left: readonly number[] | Uint8Array,
  right: readonly number[] | Uint8Array,
  headerLength: number
): boolean =>
  left.length >= right.length &&
  right.length >= headerLength &&
  bytesEqual(left.slice(0, headerLength), right.slice(0, headerLength));

const validateSwapInstruction = (
  plan: SwapPlanResponse,
  expectations: CollateralSwapPlanRequest,
  layout: SwapInstructionLayout
): { signer: Address; swapInstruction: ApiInstructionResponse } => {
  const { authority, assetIn, assetOut, positionAuthority, traderAccount } =
    expectations;
  const phoenixProgramAddress = programAddressFor(expectations);
  const phoenixInstructions = plan.instructions.filter(
    (instruction) => instruction.programId === phoenixProgramAddress
  );
  const [swapInstruction] = phoenixInstructions;
  if (phoenixInstructions.length !== 1 || swapInstruction === undefined) {
    throw new CollateralSwapPlanError("missing_phoenix_swap");
  }
  const signerAccount = swapInstruction.keys[layout.signerIndex];
  const allowedSigners = [authority, positionAuthority].filter(
    (signer): signer is string => signer !== undefined
  );
  if (
    signerAccount === undefined ||
    !allowedSigners.includes(signerAccount.pubkey) ||
    !signerAccount.isSigner ||
    !signerAccount.isWritable
  ) {
    throw new CollateralSwapPlanError("signer_mismatch", {
      expected: allowedSigners,
      actual: signerAccount,
    });
  }
  const traderAccountMeta = swapInstruction.keys[layout.traderIndex];
  if (
    traderAccountMeta?.pubkey !== traderAccount ||
    traderAccountMeta.isSigner ||
    !traderAccountMeta.isWritable
  ) {
    throw new CollateralSwapPlanError("trader_mismatch", {
      expected: traderAccount,
      actual: traderAccountMeta,
    });
  }
  for (const { mint, mintIndex } of getSwapSpotCustodies(
    layout,
    expectations
  )) {
    if (swapInstruction.keys[mintIndex]?.pubkey !== mint) {
      throw new CollateralSwapPlanError("mint_mismatch", {
        expected: mint,
        actual: swapInstruction.keys[mintIndex]?.pubkey,
      });
    }
  }

  const expectedSwapEncoding = layout.encode(
    assetIn === "quote" || (assetIn === "sol" && typeof assetOut === "object")
      ? SwapDirection.Buy
      : SwapDirection.Sell,
    BigInt(plan.swapNativeAmountInAtoms),
    BigInt(plan.minAmountOutAtoms),
    []
  );
  if (
    !swapQuoteHeaderMatches(
      swapInstruction.data,
      expectedSwapEncoding,
      layout.quoteHeaderLength ?? SWAP_NATIVE_QUOTE_HEADER_LENGTH
    )
  ) {
    throw new CollateralSwapPlanError("quote_mismatch");
  }

  return { signer: address(signerAccount.pubkey), swapInstruction };
};

const decodeSystemTransferLamports = (
  data: ArrayLike<number> | undefined
): bigint | undefined => {
  if (data === undefined || data.length !== SYSTEM_TRANSFER_DATA_LENGTH) {
    return undefined;
  }
  const bytes = Uint8Array.from(data);
  if (getU32Decoder().read(bytes, 0)[0] !== SYSTEM_TRANSFER_INSTRUCTION_INDEX)
    return undefined;

  return getU64Decoder().read(bytes, 4)[0];
};

const resolveExpectedTransactionVersion = (
  transactionVersion: unknown
): SwapTransactionVersion => {
  if (transactionVersion === undefined) return 0;
  if (transactionVersion === 0 || transactionVersion === 1) {
    return transactionVersion;
  }
  throw new CollateralSwapPlanError("transaction_mismatch", {
    transactionVersion,
  });
};

// The API compiles the planner's setup and cleanup instructions around the
// packed swap: compute budget (v0 only; v1 carries compute budget in its
// message config), the sponsor's rent advance to the signer for the staging
// token accounts, the parrot temp account that stages the quote, then (after
// the swap) the temp account's close and the advance's repayment. Every other
// leg of the route runs inside the swap instruction itself.
const WRAPPER_PROGRAM_ADDRESSES_V1: ReadonlySet<string> = new Set([
  SPL_ATA_PROGRAM_ADDRESS,
  PARROT_PROGRAM_ADDRESS,
  SPL_TOKEN_PROGRAM_ADDRESS,
  SYSTEM_PROGRAM_ADDRESS,
]);

const WRAPPER_PROGRAM_ADDRESSES_V0: ReadonlySet<string> = new Set([
  ...WRAPPER_PROGRAM_ADDRESSES_V1,
  COMPUTE_BUDGET_PROGRAM_ADDRESS,
]);

interface NormalizedCompiledInstruction {
  readonly programAddressIndex: number;
  readonly accountIndices: readonly number[];
  readonly data: ArrayLike<number> | undefined;
}

// The attested transaction is what gets signed and submitted, so it must
// carry the validated swap instruction unchanged, be paid by the sponsor, and
// only wrap the swap in the planner's staging instructions. Outer system
// transfers may only move lamports between the sponsor and the signer, the
// signer may never repay more than the sponsor advanced, and outer token
// instructions may only close the signer's staging accounts back to it. Program
// ids and signers are always static keys, so this needs no lookup table
// resolution.
const validateCompiledTransaction = (
  transaction: string,
  {
    expectedTransactionVersion,
    feePayer,
    layout,
    signer,
    swapInstruction,
    canCreateDestinationAta,
    phoenixProgramAddress,
  }: {
    expectedTransactionVersion: SwapTransactionVersion;
    feePayer: string;
    layout: SwapInstructionLayout;
    signer: Address;
    swapInstruction: ApiInstructionResponse;
    canCreateDestinationAta: boolean;
    phoenixProgramAddress: string;
  }
): Blockhash => {
  let decoded: ReturnType<
    ReturnType<typeof getCompiledTransactionMessageDecoder>["decode"]
  >;
  try {
    const rawBytes = getBase64Encoder().encode(transaction);
    const [{ messageBytes }, transactionEndOffset] =
      getTransactionDecoder().read(rawBytes, 0);
    if (transactionEndOffset !== rawBytes.length) {
      throw new CollateralSwapPlanError("transaction_mismatch");
    }
    const [message, messageEndOffset] =
      getCompiledTransactionMessageDecoder().read(messageBytes, 0);
    if (messageEndOffset !== messageBytes.length) {
      throw new CollateralSwapPlanError("transaction_mismatch");
    }
    decoded = message;
  } catch (error) {
    if (error instanceof CollateralSwapPlanError) throw error;
    throw new CollateralSwapPlanError("transaction_mismatch");
  }
  if (decoded.version !== expectedTransactionVersion) {
    throw new CollateralSwapPlanError("transaction_mismatch", {
      expectedTransactionVersion,
      actualTransactionVersion: decoded.version,
    });
  }
  if (
    decoded.version === 1 &&
    (decoded.configMask & ~KNOWN_V1_CONFIG_MASK) !== 0
  ) {
    throw new CollateralSwapPlanError("transaction_mismatch", {
      configMask: decoded.configMask,
    });
  }

  const instructions: readonly NormalizedCompiledInstruction[] =
    decoded.version === 1
      ? decoded.instructionHeaders.map((header, index) => {
          const payload = decoded.instructionPayloads[index];
          if (payload === undefined) {
            throw new CollateralSwapPlanError("transaction_mismatch");
          }
          return {
            programAddressIndex: header.programAccountIndex,
            accountIndices: payload.instructionAccountIndices,
            data: payload.instructionData,
          };
        })
      : decoded.instructions.map((instruction) => ({
          programAddressIndex: instruction.programAddressIndex,
          accountIndices: instruction.accountIndices ?? [],
          data: instruction.data,
        }));
  const message = decoded;
  const wrapperProgramAddresses =
    expectedTransactionVersion === 1
      ? WRAPPER_PROGRAM_ADDRESSES_V1
      : WRAPPER_PROGRAM_ADDRESSES_V0;

  if (message.staticAccounts[0] !== feePayer) {
    throw new CollateralSwapPlanError("fee_payer_mismatch", {
      expected: feePayer,
      actual: message.staticAccounts[0],
    });
  }
  const signerKeys = message.staticAccounts.slice(
    0,
    message.header.numSignerAccounts
  );
  if (!signerKeys.includes(signer)) {
    throw new CollateralSwapPlanError("signer_mismatch", {
      expected: signer,
      actual: signerKeys,
    });
  }

  const phoenixInstructions = instructions.filter(
    (instruction) =>
      message.staticAccounts[instruction.programAddressIndex] ===
      phoenixProgramAddress
  );
  const [compiledSwap] = phoenixInstructions;
  const compiledSwapAccountIndices = compiledSwap?.accountIndices ?? [];
  const compiledSigner =
    message.staticAccounts[compiledSwapAccountIndices[layout.signerIndex]];
  const compiledTraderAccount =
    message.staticAccounts[compiledSwapAccountIndices[layout.traderIndex]];
  // In v1 every account is static (no lookup tables), so pin every swap key
  // directly. In v0 a spot mint usually sits in a lookup table, out of reach
  // here, while the custody ATA derived from it must be static: pin every
  // static key to the validated instruction so the signed swap cannot move a
  // different asset.
  const compiledSwapKeysMatch =
    expectedTransactionVersion === 1
      ? compiledSwapAccountIndices.length === swapInstruction.keys.length &&
        compiledSwapAccountIndices.every((accountIndex, keyIndex) => {
          const key = message.staticAccounts[accountIndex];
          return (
            key !== undefined && key === swapInstruction.keys[keyIndex]?.pubkey
          );
        })
      : layout.spotAccounts.length === 0 ||
        (layout.spotAccounts.every(
          ({ custodyAtaIndex }) =>
            message.staticAccounts[
              compiledSwapAccountIndices[custodyAtaIndex]
            ] !== undefined
        ) &&
          compiledSwapAccountIndices.length === swapInstruction.keys.length &&
          compiledSwapAccountIndices.every((accountIndex, keyIndex) => {
            const key = message.staticAccounts[accountIndex];
            return (
              key === undefined ||
              key === swapInstruction.keys[keyIndex]?.pubkey
            );
          }));
  if (
    phoenixInstructions.length !== 1 ||
    compiledSwap?.data === undefined ||
    !bytesEqual(compiledSwap.data, swapInstruction.data) ||
    compiledSigner !== signer ||
    compiledTraderAccount !==
      swapInstruction.keys[layout.traderIndex]?.pubkey ||
    !compiledSwapKeysMatch
  ) {
    throw new CollateralSwapPlanError("transaction_mismatch", {
      phoenixInstructionCount: phoenixInstructions.length,
      expected: {
        signer,
        traderAccount: swapInstruction.keys[layout.traderIndex]?.pubkey,
      },
      actual: { signer: compiledSigner, traderAccount: compiledTraderAccount },
    });
  }

  let advancedLamports = 0n;
  let repaidLamports = 0n;
  let createdDestinationAta = false;
  let reachedSwap = false;
  const destinationSpot = layout.spotAccounts.at(-1);
  for (const instruction of instructions) {
    const programAddress =
      message.staticAccounts[instruction.programAddressIndex];
    if (programAddress === phoenixProgramAddress) {
      reachedSwap = true;
      continue;
    }
    if (
      programAddress === undefined ||
      !wrapperProgramAddresses.has(programAddress)
    ) {
      throw new CollateralSwapPlanError("transaction_mismatch", {
        disallowedProgram: programAddress,
      });
    }
    const accountIndices = instruction.accountIndices;
    const accounts = accountIndices.map(
      (index) => message.staticAccounts[index]
    );
    if (
      expectedTransactionVersion === 1 &&
      accounts.some((account) => account === undefined)
    ) {
      throw new CollateralSwapPlanError("transaction_mismatch");
    }
    if (programAddress === SPL_ATA_PROGRAM_ADDRESS) {
      // The planner can initialize the spot custody account before the swap.
      // Compare compiled indices so lookup-table accounts are bound as well.
      if (
        !canCreateDestinationAta ||
        layout.traderWalletIndex === undefined ||
        destinationSpot === undefined ||
        reachedSwap ||
        createdDestinationAta ||
        instruction.data?.length !== 1 ||
        instruction.data[0] !== CREATE_ATA_IDEMPOTENT_INSTRUCTION ||
        accountIndices.length !== 6 ||
        accounts[0] !== feePayer ||
        accountIndices[1] !==
          compiledSwapAccountIndices[destinationSpot.custodyAtaIndex] ||
        accountIndices[2] !==
          compiledSwapAccountIndices[layout.traderWalletIndex] ||
        accountIndices[3] !==
          compiledSwapAccountIndices[destinationSpot.mintIndex] ||
        accounts[4] !== SYSTEM_PROGRAM_ADDRESS ||
        accounts[5] !== SPL_TOKEN_PROGRAM_ADDRESS
      ) {
        throw new CollateralSwapPlanError("transaction_mismatch", {
          associatedTokenAccount: accounts,
        });
      }
      createdDestinationAta = true;
      continue;
    }
    if (programAddress === SPL_TOKEN_PROGRAM_ADDRESS) {
      const [, closeDestination, owner] = accounts;
      if (
        instruction.data?.length !== 1 ||
        instruction.data[0] !== SPL_TOKEN_CLOSE_ACCOUNT_INSTRUCTION ||
        closeDestination !== signer ||
        owner !== signer
      ) {
        throw new CollateralSwapPlanError("transaction_mismatch", {
          tokenInstruction: instruction.data?.[0],
        });
      }
      continue;
    }
    if (programAddress !== SYSTEM_PROGRAM_ADDRESS) continue;

    const lamports = decodeSystemTransferLamports(instruction.data);
    const [source, destination] = accounts;
    if (lamports === undefined) {
      throw new CollateralSwapPlanError("transaction_mismatch");
    }
    if (source === feePayer && destination === signer) {
      advancedLamports += lamports;
    } else if (source === signer && destination === feePayer) {
      repaidLamports += lamports;
    } else {
      throw new CollateralSwapPlanError("transaction_mismatch", {
        transferSource: source,
        transferDestination: destination,
      });
    }
  }
  if (repaidLamports > advancedLamports) {
    throw new CollateralSwapPlanError("transaction_mismatch", {
      repaidLamports,
      advancedLamports,
    });
  }

  return blockhash(message.lifetimeToken);
};

const validateCollateralSwapPlan = (
  plan: SwapPlanResponse,
  expectations: CollateralSwapPlanRequest
): CollateralSwapPlan => {
  const { amountAtoms: amountInAtoms, feePayer, assetOut } = expectations;
  const debtQuoteLots = expectations.minimumQuoteOutputAtoms ?? 0n;
  // `swapNativeAmountInAtoms` is what leaves the trader's collateral (SOL or
  // SPL) and must be exactly the requested sale. `amountInAtoms` is the venue
  // leg's input after the API's configured swap fee, so it may only be smaller.
  if (
    plan.swapNativeAmountInAtoms !== amountInAtoms ||
    plan.amountInAtoms > amountInAtoms
  ) {
    throw new CollateralSwapPlanError("amount_changed", {
      expected: amountInAtoms,
      swapNativeAmountInAtoms: plan.swapNativeAmountInAtoms,
      venueAmountInAtoms: plan.amountInAtoms,
    });
  }
  if (assetOut === "quote" && BigInt(plan.minAmountOutAtoms) < debtQuoteLots) {
    throw new CollateralSwapPlanError("insufficient_quote", {
      minAmountOutAtoms: plan.minAmountOutAtoms,
      debtQuoteLots,
    });
  }

  const expectedTransactionVersion = resolveExpectedTransactionVersion(
    expectations.transactionVersion
  );
  if (
    plan.transactionVersion !== undefined &&
    plan.transactionVersion !== expectedTransactionVersion
  ) {
    throw new CollateralSwapPlanError("transaction_mismatch", {
      expectedTransactionVersion,
      actualTransactionVersion: plan.transactionVersion,
    });
  }

  const layout = getSwapLayout(expectations);
  const { signer, swapInstruction } = validateSwapInstruction(
    plan,
    expectations,
    layout
  );
  const transactionBlockhash = validateCompiledTransaction(plan.transaction, {
    expectedTransactionVersion,
    feePayer,
    layout,
    signer,
    swapInstruction,
    canCreateDestinationAta: typeof assetOut === "object",
    phoenixProgramAddress: programAddressFor(expectations),
  });

  const selfPaid =
    feePayer === expectations.authority ||
    (expectations.positionAuthority != null &&
      feePayer === expectations.positionAuthority);
  const requireAttestation = expectations.requireAttestation ?? !selfPaid;
  if (requireAttestation && plan.sponsorshipAttestation == null) {
    throw new CollateralSwapPlanError("missing_attestation");
  }

  return {
    minAmountOutAtoms: plan.minAmountOutAtoms,
    expectedAmountOutAtoms: plan.expectedAmountOutAtoms,
    attestationExpiresAt: plan.attestationExpiresAt ?? undefined,
    signer,
    sponsorshipAttestation: plan.sponsorshipAttestation ?? undefined,
    transaction: plan.transaction,
    transactionVersion: expectedTransactionVersion,
    lifetime:
      plan.lastValidBlockHeight === undefined
        ? undefined
        : {
            blockhash: transactionBlockhash,
            lastValidBlockHeight: BigInt(plan.lastValidBlockHeight),
          },
  };
};

/** Schema-parses a raw swap response and binds it to the requested sale. */
export function parseCollateralSwapPlan(
  request: AttestedCollateralSwapPlanRequest & { payload: unknown }
): AttestedCollateralSwapPlan;
export function parseCollateralSwapPlan(
  request: CollateralSwapPlanRequest & { payload: unknown }
): CollateralSwapPlan;
export function parseCollateralSwapPlan({
  payload,
  ...expectations
}: CollateralSwapPlanRequest & { payload: unknown }): CollateralSwapPlan {
  return validateCollateralSwapPlan(
    SwapPlanResponseSchema.parse(payload),
    expectations
  );
}

/**
 * The custody ATA follows from the trader and the requested mint, so derive it
 * rather than trust the plan's: the validator only compares the signed swap to
 * the plan, and the mint itself usually sits in a lookup table.
 */
const assertSpotCustodyAta = async (
  plan: SwapPlanResponse,
  request: CollateralSwapPlanRequest
): Promise<void> => {
  const { traderAccount } = request;
  const layout = getSwapLayout(request);
  const custodies = getSwapSpotCustodies(layout, request);
  if (custodies.length === 0) return;

  const phoenixProgramAddress = programAddressFor(request);
  const swapInstruction = plan.instructions.find(
    (instruction) => instruction.programId === phoenixProgramAddress
  );
  const traderWallet = await getPhoenixTraderWalletAddress(
    getTraderAddressDecoder().decode(
      getAddressEncoder().encode(address(traderAccount))
    ),
    phoenixProgramAddress
  );
  for (const { mint, custodyAtaIndex } of custodies) {
    const expected = await getAssociatedTokenAccountAddress(
      traderWallet,
      getMintAddressDecoder().decode(getAddressEncoder().encode(address(mint)))
    );
    const actual = swapInstruction?.keys[custodyAtaIndex]?.pubkey;
    if (actual !== expected) {
      throw new CollateralSwapPlanError("mint_mismatch", { expected, actual });
    }
  }
  if (
    layout.traderWalletIndex !== undefined &&
    swapInstruction?.keys[layout.traderWalletIndex]?.pubkey !== traderWallet
  ) {
    throw new CollateralSwapPlanError("trader_mismatch");
  }
};

/**
 * Requests an attested collateral swap for the trader's cross account and
 * verifies the sponsored transaction matches the requested assets and quote.
 */
export function fetchCollateralSwapPlan(
  request: AttestedCollateralSwapPlanRequest,
  http: HttpTransport
): Promise<AttestedCollateralSwapPlan>;
export function fetchCollateralSwapPlan(
  request: CollateralSwapPlanRequest,
  http: HttpTransport
): Promise<CollateralSwapPlan>;
export function fetchCollateralSwapPlan(
  request: AttestedCollateralSwapPlanRequest,
  http: HttpTransport,
  options?: RequestSignalOptions
): Promise<AttestedCollateralSwapPlan>;
export function fetchCollateralSwapPlan(
  request: CollateralSwapPlanRequest,
  http: HttpTransport,
  options?: RequestSignalOptions
): Promise<CollateralSwapPlan>;
export async function fetchCollateralSwapPlan(
  request: CollateralSwapPlanRequest,
  http: HttpTransport,
  options?: RequestSignalOptions
): Promise<CollateralSwapPlan> {
  const { assetIn, assetOut } = request;
  if (
    (typeof assetIn === "object" &&
      typeof assetOut === "object" &&
      assetIn.spot === assetOut.spot) ||
    (typeof assetIn === "string" && assetIn === assetOut) ||
    (assetOut !== "quote" && (request.minimumQuoteOutputAtoms ?? 0n) !== 0n)
  ) {
    throw new CollateralSwapPlanError("mint_mismatch");
  }
  resolveExpectedTransactionVersion(request.transactionVersion);
  const body = BuildSwapTransactionRequestSchema.parse(request);
  if ((body.traderSubaccountIndex ?? 0) !== 0) {
    throw new CollateralSwapPlanError("trader_mismatch");
  }
  const plan = await post(
    http,
    SWAP_PATH,
    SwapPlanResponseSchema,
    body,
    withRequestSignal({ auth: "required" }, options)
  );

  const validatedPlan = validateCollateralSwapPlan(plan, request);
  await assertSpotCustodyAta(plan, request);
  return validatedPlan;
}
