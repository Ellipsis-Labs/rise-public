/** Allocation size of a Phoenix withdrawal queue account, including its header. */
export const WITHDRAW_QUEUE_ACCOUNT_LEN: number = 213_136;

export type { WithdrawQueueHeader, WithdrawThrottle } from "./types";

export {
  decodeWithdrawQueueHeader,
  getWithdrawQueueHeaderDecoder,
} from "./codec";

export { fetchWithdrawQueueHeader } from "./fetcher";
