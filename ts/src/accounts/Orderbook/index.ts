/** Allocation size of a Phoenix orderbook account, including its header. */
export const ORDERBOOK_ACCOUNT_LEN: number = 1_185_216;

export type { Orderbook } from "./types";

export { decodeOrderbook, getOrderbookDecoder } from "./codec";
