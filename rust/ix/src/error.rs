//! Error types for Phoenix instruction construction.

use thiserror::Error;

/// Errors that can occur when building or decoding Phoenix instructions.
#[derive(Debug, Error)]
pub enum PhoenixIxError {
    #[error("Invalid spline metadata payload")]
    InvalidSplinePriceMetadata,

    #[error("Trader wallet is required")]
    MissingTrader,

    #[error("Trader account is required")]
    MissingTraderAccount,

    #[error("Perp asset map is required")]
    MissingPerpAssetMap,

    #[error("Orderbook is required")]
    MissingOrderbook,

    #[error("Spline collection is required")]
    MissingSplineCollection,

    #[error("Active trader buffer array is required and must not be empty")]
    EmptyActiveTraderBuffer,

    #[error("Global trader index array is required and must not be empty")]
    EmptyGlobalTraderIndex,

    #[error("At least one order ID is required")]
    NoOrderIds,

    #[error("Too many order IDs (maximum 100)")]
    TooManyOrderIds,

    #[error("Missing required field: {0}")]
    MissingField(&'static str),

    #[error(
        "no root authority available for a position-authority wrap; obtain a populated exchange \
         store from the websocket client (`PhoenixWSClient::exchange_store()`) and pass it to \
         `PhoenixFlightClient::from_exchange_store`"
    )]
    MissingRootAuthority,

    #[error("Invalid execution price (must be greater than 0)")]
    InvalidExecutionPrice,

    #[error("Invalid deposit amount (must be greater than 0)")]
    InvalidDepositAmount,

    #[error("Invalid withdraw amount (must be greater than 0)")]
    InvalidWithdrawAmount,

    #[error("Invalid subaccount index for isolated margin (must be 0-100)")]
    InvalidSubaccountIndex,

    #[error("Invalid transfer amount (must be greater than 0)")]
    InvalidTransferAmount,

    #[error("Invalid target leverage (must be greater than 0)")]
    InvalidTargetLeverage,

    #[error("Invalid swap amount (must be greater than 0)")]
    InvalidSwapAmount,

    #[error("Withdraw destination must be a system account other than the trader account")]
    InvalidWithdrawDestination,

    #[error("Deposit source must be a token account other than the trader's custody account")]
    InvalidDepositSource,

    #[error("Only the swap signer may sign a venue instruction")]
    UnexpectedVenueSigner,

    #[error("Venue instructions reference more accounts than the packed encoding can address")]
    TooManyVenueAccounts,

    #[error("Inner instruction must target the Phoenix program")]
    InvalidInnerProgram,

    #[error("Invalid fee bps override (must be in 0..=10000)")]
    InvalidFeeBpsOverride,

    #[error("Invalid conditional orders capacity (must be greater than 0)")]
    InvalidConditionalOrdersCapacity,

    #[error("Invalid conditional order index (must be in 1..=191)")]
    InvalidConditionalOrderIndex,

    #[error("At least one conditional order trigger is required")]
    MissingConditionalOrderTrigger,

    #[error("Conditional order trigger direction does not match the trigger slot")]
    InvalidConditionalOrderTriggerDirection,

    #[error("Conditional order size must set exactly one of size_base_lots or size_percent")]
    InvalidConditionalOrderSize,

    #[error("Conditional order size_percent must be in 1..=100")]
    InvalidConditionalOrderPercent,

    #[error("At least one conditional order disable flag is required")]
    MissingConditionalOrderDisableFlag,

    #[error("Invalid spline tick region")]
    InvalidSplineTickRegion,

    #[error("At least one spline parameter update is required")]
    MissingSplineUpdate,

    #[error("Invalid leverage decrease bps (must be in 0..=10000)")]
    InvalidLeverageDecreaseBps,

    #[error("instruction data buffer too small: expected at least {expected} bytes, got {actual}")]
    InstructionDataBufferTooSmall { expected: usize, actual: usize },

    #[error("instruction data length overflow")]
    InstructionDataTooLarge,

    #[error("PDA derivation failed")]
    PdaDerivationUnavailable,

    #[error("Invalid TWAP optional field {field} (must be greater than 0 when set)")]
    InvalidTwapOptionalU64 { field: &'static str },

    #[error(
        "TWAP dust order size must be less than the child order size and nonzero when dust orders \
         are requested"
    )]
    InvalidTwapDustOrderSize,

    #[error(
        "TWAP child count must be positive and the total regular and dust count must fit in u64"
    )]
    InvalidTwapOrderCounts,

    #[error("Invalid scale_set_id {scale_set_id} (must be 0, or 1..=127 for a tagged ladder)")]
    InvalidScaleSetId { scale_set_id: u8 },

    #[error("scale_set_continuation requires a nonzero scale_set_id")]
    ScaleSetContinuationRequiresId,

    #[error("post-only orders do not support {0}")]
    PostOnlyIncompatible(&'static str),
}
