import type { FailedTransactionMetadata } from "litesvm";
import type { TransactionFailure } from "@/transactionErrors";

/**
 * A LiteSVM transaction send/setup failure with decoded program context when
 * the runtime supplies it.
 */
export class LocalnetTransactionError extends Error {
  public readonly metadata: FailedTransactionMetadata | null;
  public readonly parsed: TransactionFailure | null;

  public constructor(
    message: string,
    metadata: FailedTransactionMetadata | null = null,
    parsed: TransactionFailure | null = null
  ) {
    super(message);
    this.name = "LocalnetTransactionError";
    this.metadata = metadata;
    this.parsed = parsed;
  }

  public static setup(message: string): LocalnetTransactionError {
    return new LocalnetTransactionError(message, null, null);
  }

  public errorName(): string | null {
    return this.parsed?.failure?.errorName ?? null;
  }

  public errorCode(): number | null {
    if (!this.parsed) {
      return null;
    }
    if (this.parsed.failure?.errorCode != null) {
      return this.parsed.failure.errorCode;
    }
    const err = this.parsed.error;
    if (typeof err === "object" && err !== null && "Custom" in err) {
      const code = (err as { Custom?: unknown }).Custom;
      return typeof code === "number" ? code : null;
    }
    return null;
  }

  public instructionIndex(): number | null {
    return this.parsed?.instructionIndex ?? null;
  }
}

export type LocalnetConfigErrorCode =
  | "instruction"
  | "fixture"
  | "account"
  | "missing_account"
  | "missing_market"
  | "missing_signer"
  | "invalid_market_status"
  | "metadata_out_of_range"
  | "collateral_metadata"
  | "market_metadata"
  | "invalid_actor"
  | "duplicate_actor"
  | "missing_instruction"
  | "stale_collateral_price"
  | "transaction";

export class LocalnetConfigError extends Error {
  public readonly code: LocalnetConfigErrorCode;
  public readonly symbol?: string;
  public readonly slot?: bigint;
  public readonly transactionError?: LocalnetTransactionError;

  public constructor(
    code: LocalnetConfigErrorCode,
    message: string,
    options?: {
      symbol?: string;
      slot?: bigint;
      transactionError?: LocalnetTransactionError;
      cause?: unknown;
    }
  ) {
    super(message, { cause: options?.cause });
    this.name = "LocalnetConfigError";
    this.code = code;
    this.symbol = options?.symbol;
    this.slot = options?.slot;
    this.transactionError = options?.transactionError;
  }

  public static fromTransaction(
    error: LocalnetTransactionError
  ): LocalnetConfigError {
    return new LocalnetConfigError("transaction", error.message, {
      transactionError: error,
      cause: error,
    });
  }

  public static staleCollateralPrice(
    symbol: string,
    slot: bigint
  ): LocalnetConfigError {
    return new LocalnetConfigError(
      "stale_collateral_price",
      `collateral ${symbol} has no fresh oracle quorum at slot ${slot}; refresh its price before reading margin metadata`,
      { symbol, slot }
    );
  }
}

export type CollateralErrorCode =
  | "invalid"
  | "missing_asset"
  | "fixture"
  | "instruction"
  | "account"
  | "transaction"
  | "fetch";

export class CollateralError extends Error {
  public readonly code: CollateralErrorCode;
  public readonly transactionError?: LocalnetTransactionError;

  public constructor(
    code: CollateralErrorCode,
    message: string,
    options?: {
      transactionError?: LocalnetTransactionError;
      cause?: unknown;
    }
  ) {
    super(message, { cause: options?.cause });
    this.name = "CollateralError";
    this.code = code;
    this.transactionError = options?.transactionError;
  }

  public static fromTransaction(
    error: LocalnetTransactionError
  ): CollateralError {
    return new CollateralError("transaction", error.message, {
      transactionError: error,
      cause: error,
    });
  }
}

export type LocalnetLiquidityErrorCode =
  | "invalid"
  | "missing_market"
  | "missing_instruction"
  | "fixture"
  | "instruction"
  | "account"
  | "trading"
  | "transaction";

export class LocalnetLiquidityError extends Error {
  public readonly code: LocalnetLiquidityErrorCode;
  public readonly transactionError?: LocalnetTransactionError;

  public constructor(
    code: LocalnetLiquidityErrorCode,
    message: string,
    options?: {
      transactionError?: LocalnetTransactionError;
      cause?: unknown;
    }
  ) {
    super(message, { cause: options?.cause });
    this.name = "LocalnetLiquidityError";
    this.code = code;
    this.transactionError = options?.transactionError;
  }

  public static fromTransaction(
    error: LocalnetTransactionError
  ): LocalnetLiquidityError {
    return new LocalnetLiquidityError("transaction", error.message, {
      transactionError: error,
      cause: error,
    });
  }
}

export type TradingErrorCode =
  | "configuration"
  | "instruction"
  | "fixture"
  | "account"
  | "math"
  | "transaction"
  | "hawkeye"
  | "missing_market"
  | "missing_account"
  | "invalid_input";

export class TradingError extends Error {
  public readonly code: TradingErrorCode;
  public readonly transactionError?: LocalnetTransactionError;

  public constructor(
    code: TradingErrorCode,
    message: string,
    options?: {
      transactionError?: LocalnetTransactionError;
      cause?: unknown;
    }
  ) {
    super(message, { cause: options?.cause });
    this.name = "TradingError";
    this.code = code;
    this.transactionError = options?.transactionError;
  }

  public static fromTransaction(error: LocalnetTransactionError): TradingError {
    return new TradingError("transaction", error.message, {
      transactionError: error,
      cause: error,
    });
  }
}

export type FlightSetupErrorCode =
  | "missing_payer"
  | "missing_actor"
  | "invalid_global_state"
  | "fee_cap_mismatch"
  | "instruction"
  | "transaction";

export class FlightSetupError extends Error {
  public readonly code: FlightSetupErrorCode;
  public readonly requested?: bigint;
  public readonly actual?: bigint;
  public readonly transactionError?: LocalnetTransactionError;

  public constructor(
    code: FlightSetupErrorCode,
    message: string,
    options?: {
      requested?: bigint;
      actual?: bigint;
      transactionError?: LocalnetTransactionError;
      cause?: unknown;
    }
  ) {
    super(message, { cause: options?.cause });
    this.name = "FlightSetupError";
    this.code = code;
    this.requested = options?.requested;
    this.actual = options?.actual;
    this.transactionError = options?.transactionError;
  }

  public static feeCapMismatch(
    requested: bigint,
    actual: bigint
  ): FlightSetupError {
    return new FlightSetupError(
      "fee_cap_mismatch",
      `Flight global state fee cap mismatch: requested ${requested} bps, actual ${actual} bps`,
      { requested, actual }
    );
  }

  public static fromTransaction(
    error: LocalnetTransactionError
  ): FlightSetupError {
    return new FlightSetupError("transaction", error.message, {
      transactionError: error,
      cause: error,
    });
  }
}

export type SdkLocalnetBuildErrorCode =
  | "duplicate_market"
  | "invalid_price"
  | "liquidity"
  | "collateral"
  | "config"
  | "instruction"
  | "fixture"
  | "transaction";

export class SdkLocalnetBuildError extends Error {
  public readonly code: SdkLocalnetBuildErrorCode;
  public readonly symbol?: string;
  public readonly stage?: string;
  public readonly transactionError?: LocalnetTransactionError;

  public constructor(
    code: SdkLocalnetBuildErrorCode,
    message: string,
    options?: {
      symbol?: string;
      stage?: string;
      transactionError?: LocalnetTransactionError;
      cause?: unknown;
    }
  ) {
    super(message, { cause: options?.cause });
    this.name = "SdkLocalnetBuildError";
    this.code = code;
    this.symbol = options?.symbol;
    this.stage = options?.stage;
    this.transactionError = options?.transactionError;
  }
}
