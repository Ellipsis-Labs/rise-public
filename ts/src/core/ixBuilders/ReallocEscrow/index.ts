import {
  getPhoenixInstructionAddresses,
  SYSTEM_PROGRAM_ADDRESS,
} from "@/core/constants";
import type { PhoenixInstructionAddressOverrides } from "@/core/constants";
import { DISCRIMINANTS } from "@/core/discriminants";
import {
  generateReadonlyAccount,
  generateWritableAccount,
  generateWritableSignerAccount,
} from "@/core/utils/accountMeta";
import type { Authority, InstructionsWithAccountsAndData } from "@/primitives";
import type { Address } from "@solana/kit";

export interface ReallocEscrowParams extends PhoenixInstructionAddressOverrides {
  /**
   * Sender of the following escrow request. Signs and pays the rent for any
   * added request slot.
   */
  senderWallet: Authority;
  traderWallet: Authority;
  escrowPda: Address;
}

/**
 * Ensure a trader's escrow has room for an escrow request from
 * `senderWallet`, adding one request slot if needed. A no-op when a slot is
 * free or when `senderWallet` already holds a request, so it can be prepended
 * to every escrow request.
 */
export const buildReallocEscrowIx = (
  params: ReallocEscrowParams
): InstructionsWithAccountsAndData => {
  const { programAddress, logAuthorityAddress, globalConfigurationAddress } =
    getPhoenixInstructionAddresses(params);
  return {
    programAddress,
    accounts: [
      generateReadonlyAccount(programAddress),
      generateReadonlyAccount(logAuthorityAddress),
      generateReadonlyAccount(globalConfigurationAddress),
      generateWritableSignerAccount(params.senderWallet),
      generateReadonlyAccount(params.traderWallet),
      generateWritableAccount(params.escrowPda),
      generateReadonlyAccount(SYSTEM_PROGRAM_ADDRESS),
    ],
    data: DISCRIMINANTS.REALLOC_ESCROW,
  };
};
