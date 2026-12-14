import type { RequestOptions, RequestSignalOptions } from "@/http/transport";

/**
 * Adds the caller's `signal` to `base` only when one was passed, so requests
 * without a signal keep their original options.
 */
export const withRequestSignal = (
  base: RequestOptions | undefined,
  options: RequestSignalOptions | undefined
): RequestOptions | undefined =>
  options?.signal === undefined ? base : { ...base, signal: options.signal };
