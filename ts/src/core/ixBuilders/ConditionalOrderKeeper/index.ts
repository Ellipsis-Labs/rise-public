import {
  getPhoenixInstructionAddresses,
  type PhoenixInstructionAddressOverrides,
} from "@/core/constants";
import { DISCRIMINANTS } from "@/core/discriminants";
import {
  generateArenaAccounts,
  generateReadonlyAccount,
  generateReadonlySignerAccount,
  generateWritableAccount,
} from "@/core/utils/accountMeta";
import {
  getPhoenixConditionalOrdersAddress,
  getPhoenixPermissionAddress,
  getPhoenixSplineCollectionAddress,
} from "@/pdas";
import type {
  ActiveTraderBufferAddressArray,
  Authority,
  Direction,
  GlobalTraderIndexAddressArray,
  InstructionsWithAccountsAndData,
  MarketAddress,
  PerpAssetMapAddress,
  TraderAddress,
} from "@/primitives";
import type { AccountMeta, Address } from "@solana/kit";

const MAX_CONDITIONAL_ORDER_INDEX = 191;

/** Accounts shared by conditional-order executor and ping instructions. */
export interface ConditionalOrderKeeperAccounts extends PhoenixInstructionAddressOverrides {
  readonly signer: Authority;
  readonly marketAuthority: Authority;
  readonly traderAccount: TraderAddress;
  readonly perpAssetMap: PerpAssetMapAddress;
  readonly orderbook: MarketAddress;
  readonly globalTraderIndex: GlobalTraderIndexAddressArray;
  readonly activeTraderBuffer: ActiveTraderBufferAddressArray;
  /** Optional explicit permission PDA. Defaults to the signer when signing as `marketAuthority`, or the derived permission PDA otherwise. */
  readonly permissionAccount?: Address;
}

const resolveKeeperPermission = async (
  params: ConditionalOrderKeeperAccounts
): Promise<Address> => {
  if (params.permissionAccount) {
    return params.permissionAccount;
  }
  if (params.signer === params.marketAuthority) {
    return params.signer;
  }
  const { programAddress } = getPhoenixInstructionAddresses(params);
  return getPhoenixPermissionAddress(
    params.marketAuthority,
    params.signer,
    programAddress
  );
};

const validateKeeperAccounts = (
  params: ConditionalOrderKeeperAccounts
): void => {
  if (params.globalTraderIndex.length === 0) {
    throw new Error("globalTraderIndex must include at least one account");
  }
  if (params.activeTraderBuffer.length === 0) {
    throw new Error("activeTraderBuffer must include at least one account");
  }
};

const keeperAuthorityAccounts = async (
  params: ConditionalOrderKeeperAccounts
): Promise<AccountMeta[]> => {
  const { programAddress, logAuthorityAddress, globalConfigurationAddress } =
    getPhoenixInstructionAddresses(params);
  const permissionAccount = await resolveKeeperPermission(params);
  return [
    generateReadonlyAccount(programAddress),
    generateReadonlyAccount(logAuthorityAddress),
    generateWritableAccount(globalConfigurationAddress),
    generateReadonlySignerAccount(params.signer),
    generateWritableAccount(permissionAccount),
  ];
};

/**
 * Execute one triggered conditional-order leg using market authority or a
 * keeper granted the stop-loss permission.
 */
export const buildExecuteConditionalOrdersIx = async (
  params: ConditionalOrderKeeperAccounts,
  index: number,
  triggerDirection: Direction
): Promise<InstructionsWithAccountsAndData> => {
  validateKeeperAccounts(params);
  if (
    !Number.isInteger(index) ||
    index < 1 ||
    index > MAX_CONDITIONAL_ORDER_INDEX
  ) {
    throw new Error(
      `Conditional order index must be an integer between 1 and ${MAX_CONDITIONAL_ORDER_INDEX}`
    );
  }
  const { programAddress } = getPhoenixInstructionAddresses(params);
  const [authorityAccounts, splineCollection, conditionalOrders] =
    await Promise.all([
      keeperAuthorityAccounts(params),
      getPhoenixSplineCollectionAddress(params.orderbook, programAddress),
      getPhoenixConditionalOrdersAddress({
        traderAccount: params.traderAccount,
        phoenixProgramAddress: programAddress,
      }),
    ]);

  const accounts: AccountMeta[] = [
    ...authorityAccounts,
    generateWritableAccount(params.traderAccount),
    generateWritableAccount(params.perpAssetMap),
    ...generateArenaAccounts(params.globalTraderIndex),
    ...generateArenaAccounts(params.activeTraderBuffer),
    generateWritableAccount(params.orderbook),
    generateWritableAccount(splineCollection),
    generateWritableAccount(conditionalOrders),
  ];

  const disc = DISCRIMINANTS.EXECUTE_CONDITIONAL_ORDERS;
  const data = new Uint8Array(disc.length + 2);
  data.set(disc, 0);
  data[disc.length] = index;
  data[disc.length + 1] = triggerDirection;

  return {
    programAddress,
    accounts,
    data,
  };
};

/** Synchronize attached conditional orders after their parent order fills. */
export const buildPingConditionalOrdersIx = async (
  params: ConditionalOrderKeeperAccounts
): Promise<InstructionsWithAccountsAndData> => {
  validateKeeperAccounts(params);
  const { programAddress } = getPhoenixInstructionAddresses(params);
  const [authorityAccounts, conditionalOrders] = await Promise.all([
    keeperAuthorityAccounts(params),
    getPhoenixConditionalOrdersAddress({
      traderAccount: params.traderAccount,
      phoenixProgramAddress: programAddress,
    }),
  ]);

  const accounts: AccountMeta[] = [
    ...authorityAccounts,
    generateWritableAccount(params.orderbook),
    generateWritableAccount(params.traderAccount),
    ...generateArenaAccounts(params.globalTraderIndex),
    ...generateArenaAccounts(params.activeTraderBuffer),
    generateWritableAccount(conditionalOrders),
  ];

  return {
    programAddress,
    accounts,
    data: new Uint8Array(DISCRIMINANTS.PING_CONDITIONAL_ORDERS),
  };
};
