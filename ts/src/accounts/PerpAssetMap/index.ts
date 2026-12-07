/** Allocation size of a Phoenix perp asset map account, including its header. */
export const PERP_ASSET_MAP_ACCOUNT_LEN: number = 1_622_064;

export type { PerpAssetMap } from "./types";

export { decodePerpAssetMap, getPerpAssetMapDecoder } from "./codec";

export { fetchPerpAssetMap } from "./fetcher";
