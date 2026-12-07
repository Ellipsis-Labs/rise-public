import type { FailedTransactionMetadata, TransactionMetadata } from "litesvm";
import {
  address,
  getBase58Decoder,
  type Address,
  type Instruction,
  type TransactionError,
} from "@solana/kit";
import type { InstructionsWithAccountsAndData } from "@/primitives";
import { parseTransactionError } from "@/transactionErrors";
import { LocalnetTransactionError } from "./errors";
import {
  advanceInnerPath,
  parseEventsFromExecutedInstructions,
  type ExecutedInstruction,
  type ParsedTransactionEvents,
} from "./events";

export type SdkLocalnetInstruction = InstructionsWithAccountsAndData & {
  readonly programAddress?: Address | string;
};

/** A successful LiteSVM transaction and its instruction trace for event decoding. */
export class SentTransaction {
  public readonly metadata: TransactionMetadata;
  public readonly instructions: readonly SdkLocalnetInstruction[];
  private readonly executed: readonly ExecutedInstruction[];
  private readonly phoenixProgramAddress: Address;

  public constructor(params: {
    metadata: TransactionMetadata;
    instructions: readonly SdkLocalnetInstruction[];
    executed: readonly ExecutedInstruction[];
    phoenixProgramAddress: Address;
  }) {
    this.metadata = params.metadata;
    this.instructions = params.instructions;
    this.executed = params.executed;
    this.phoenixProgramAddress = params.phoenixProgramAddress;
  }

  /**
   * Decode Phoenix events across top-level and nested CPI instructions.
   * Malformed batches and orphan logs remain visible on the returned structure.
   */
  public events(): ParsedTransactionEvents {
    return parseEventsFromExecutedInstructions(
      this.executed,
      this.phoenixProgramAddress
    );
  }
}

export const buildExecutionTrace = (
  instructions: readonly SdkLocalnetInstruction[],
  metadata: TransactionMetadata,
  accountKeys: readonly Address[]
): ExecutedInstruction[] => {
  const trace: ExecutedInstruction[] = [];
  const innerGroups = metadata.innerInstructions();
  for (let index = 0; index < instructions.length; index++) {
    const ix = instructions[index];
    const programAddress = address(String(ix.programAddress ?? ""));
    trace.push({
      programAddress,
      data: new Uint8Array(ix.data),
      stackPath: [index],
    });
    const innerList = innerGroups[index] ?? [];
    const path: number[] = [];
    for (const inner of innerList) {
      advanceInnerPath(path, inner.stackHeight());
      const compiled = inner.instruction();
      const innerProgram = accountKeys[compiled.programIdIndex()];
      if (innerProgram) {
        trace.push({
          programAddress: innerProgram,
          data: new Uint8Array(compiled.data()),
          stackPath: [index, ...path],
        });
      }
    }
  }
  return trace;
};

const FIELDLESS_INSTRUCTION_ERROR_NAMES: readonly string[] = [
  "GenericError",
  "InvalidArgument",
  "InvalidInstructionData",
  "InvalidAccountData",
  "AccountDataTooSmall",
  "InsufficientFunds",
  "IncorrectProgramId",
  "MissingRequiredSignature",
  "AccountAlreadyInitialized",
  "UninitializedAccount",
  "UnbalancedInstruction",
  "ModifiedProgramId",
  "ExternalAccountLamportSpend",
  "ExternalAccountDataModified",
  "ReadonlyLamportChange",
  "ReadonlyDataModified",
  "DuplicateAccountIndex",
  "ExecutableModified",
  "RentEpochModified",
  "NotEnoughAccountKeys",
  "AccountDataSizeChanged",
  "AccountNotExecutable",
  "AccountBorrowFailed",
  "AccountBorrowOutstanding",
  "DuplicateAccountOutOfSync",
  "InvalidError",
  "ExecutableDataModified",
  "ExecutableLamportChange",
  "ExecutableAccountNotRentExempt",
  "UnsupportedProgramId",
  "CallDepth",
  "MissingAccount",
  "ReentrancyNotAllowed",
  "MaxSeedLengthExceeded",
  "InvalidSeeds",
  "InvalidRealloc",
  "ComputationalBudgetExceeded",
  "PrivilegeEscalation",
  "ProgramEnvironmentSetupFailure",
  "ProgramFailedToComplete",
  "ProgramFailedToCompile",
  "Immutable",
  "IncorrectAuthority",
  "AccountNotRentExempt",
  "InvalidAccountOwner",
  "ArithmeticOverflow",
  "UnsupportedSysvar",
  "IllegalOwner",
  "MaxAccountsDataAllocationsExceeded",
  "MaxAccountsExceeded",
  "MaxInstructionTraceLengthExceeded",
  "BuiltinProgramsMustConsumeComputeUnits",
  "BorshIoError",
];

/** Converts a `litesvm` `FailedTransactionMetadata.err()` value into `@solana/kit`'s `TransactionError`. */
export const litesvmErrorToTransactionError = (
  err: ReturnType<FailedTransactionMetadata["err"]>
): TransactionError | null => {
  if (
    typeof err === "object" &&
    err !== null &&
    "index" in err &&
    "err" in err
  ) {
    const ixErrObj = err as {
      index: number;
      err: () => unknown;
    };
    const inner = ixErrObj.err();
    if (typeof inner === "number") {
      const name = FIELDLESS_INSTRUCTION_ERROR_NAMES[inner];
      if (name) {
        return {
          InstructionError: [ixErrObj.index, name],
        } as unknown as TransactionError;
      }
      return null;
    }
    if (typeof inner === "object" && inner !== null) {
      if (
        "code" in inner &&
        typeof (inner as { code: unknown }).code === "number"
      ) {
        return {
          InstructionError: [
            ixErrObj.index,
            { Custom: (inner as { code: number }).code },
          ],
        } as unknown as TransactionError;
      }
      if ("msg" in inner) {
        return {
          InstructionError: [ixErrObj.index, "BorshIoError"],
        } as unknown as TransactionError;
      }
    }
  }
  return null;
};

export const decodeFailedTransaction = (
  instructions: readonly SdkLocalnetInstruction[],
  failed: FailedTransactionMetadata
): LocalnetTransactionError => {
  const txError = litesvmErrorToTransactionError(failed.err());
  const logs = failed.meta().logs();
  const normalizedInstructions: Instruction[] = instructions.map((ix) => ({
    programAddress: address(String(ix.programAddress ?? "")),
    accounts: ix.accounts,
    data: ix.data,
  }));
  const parsed = parseTransactionError({
    instructions: normalizedInstructions,
    error: txError,
    logs,
  });
  const errorName = parsed?.failure?.errorName ?? null;
  const errStr = failed.err().toString();
  const message = errorName ? `${errorName}: ${errStr}` : errStr;
  return new LocalnetTransactionError(message, failed, parsed);
};

export const decodeCompiledMessageAccountKeys = (
  messageBytes: Uint8Array
): Address[] => {
  let offset = 0;
  const first = messageBytes[0] ?? 0;
  if ((first & 0x80) !== 0) {
    // Versioned message prefix byte (e.g. 0x80 for v0).
    offset += 1;
  }
  // Header: numRequiredSignatures, numReadonlySignedAccounts, numReadonlyUnsignedAccounts
  offset += 3;
  // Compact-u16 static account key count
  let count = 0;
  let shift = 0;
  for (;;) {
    const byte = messageBytes[offset++] ?? 0;
    count |= (byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) break;
    shift += 7;
  }
  const base58 = getBase58Decoder();
  const keys: Address[] = [];
  for (let i = 0; i < count; i++) {
    const keyBytes = messageBytes.subarray(offset, offset + 32);
    keys.push(address(base58.decode(keyBytes)));
    offset += 32;
  }
  return keys;
};
