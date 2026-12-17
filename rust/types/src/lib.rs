//! Owned Phoenix domain and API types for Rise.
//!
//! These types mirror the wire format used by the Phoenix API without
//! requiring the full phoenix-api-types crate and its dependencies.
//! Serialization is intentionally feature-gated: enable `serde` for API DTOs
//! and `utoipa` when generating OpenAPI schemas.

#[cfg(feature = "serde")]
pub mod auth;
#[cfg(feature = "serde")]
pub mod candles;
#[cfg(feature = "serde")]
pub mod collateral;
#[cfg(feature = "serde")]
pub mod core;
#[cfg(feature = "serde")]
pub mod exchange;
#[cfg(feature = "serde")]
pub mod exchange_ws;
#[cfg(feature = "serde")]
pub mod funding;
#[cfg(feature = "serde")]
pub mod ix;
#[cfg(feature = "serde")]
pub mod js_safe_ints;
#[cfg(feature = "serde")]
pub mod l2book;
#[cfg(feature = "serde")]
pub mod market;
#[cfg(feature = "serde")]
pub mod market_state;
#[cfg(feature = "serde")]
pub mod market_stats;
#[cfg(feature = "serde")]
pub mod next_commodity_market_transition;
#[cfg(feature = "serde")]
pub mod next_market_calendar_transition;
#[cfg(feature = "serde")]
pub mod order_history_v2;
#[cfg(feature = "serde")]
pub mod position_history;
#[cfg(feature = "serde")]
pub mod price;
#[cfg(feature = "serde")]
pub mod service_accounts;
#[cfg(feature = "serde")]
pub mod sparkline;
#[cfg(feature = "serde")]
pub mod swap;
#[cfg(feature = "serde")]
pub mod trader;
#[cfg(feature = "serde")]
pub mod trader_http;
#[cfg(feature = "serde")]
pub mod trades;
#[cfg(feature = "serde")]
pub mod twap;
#[cfg(feature = "serde")]
pub mod ws;

/// Broad import surface for callers that want the DTO crate's old flat API.
#[cfg(feature = "serde")]
pub mod prelude {
    pub use super::auth::{
        AuthResponse, ChallengeResponse, CounterHashResponse, JwksResponse, PrivyLoginRequest,
        RefreshRequest, ServiceChallengeRequest, ServiceLoginRequest, WalletLoginRequest,
        WalletNonceQuery, WalletNonceResponse, WalletTransactionChallengeRequest,
        WalletTransactionChallengeResponse, WalletTransactionLoginRequest,
    };
    pub use super::candles::{
        ApiCandle, ApiCandleV2, CandleData, CandlesQueryParams, CandlesV2CursorQueryParams,
        CandlesV2InitialQueryParams, CandlesV2Page, CandlesV2QueryParams, CandlesV2Response,
        Timeframe,
    };
    pub use super::collateral::{
        CollateralAssetTotals, CollateralEventCategory, CollateralEventV2, CollateralFlowTotal,
        CollateralHistoryV2Response, CollateralTotalsResponse,
    };
    pub use super::core::{Decimal, PaginatedResponse, Price, Side};
    pub use super::exchange::{
        AssetClass, AuthoritySetView, CollateralAssetMetadata, CollateralAssetPublicMetadata,
        CollateralAssetsResponse, EarningsDate, EarningsTime, ExchangeKeysView,
        ExchangeLeverageTier, ExchangeMarketConfig, ExchangeResponse, ExchangeRiskFactors,
        ExchangeStatusView, ExchangeView, MarketCalendar, MarketPublicMetadata,
        MarketStatsSnapshot, SpotAssetConfig, SpotOraclePriceView,
    };
    pub use super::exchange_ws::{
        AuthoritySet, CommodityMarketState, ExchangeDeltaMessage, ExchangeDeltaOp,
        ExchangeEncodedSnapshotMessage, ExchangeMarketParameterUpdate, ExchangeMarketSnapshot,
        ExchangeMessage, ExchangeRunningState, ExchangeSnapshotEncoding, ExchangeSnapshotMessage,
        ExchangeSnapshotReason, ExchangeSnapshotView, ExchangeStateSnapshot,
        ExchangeWsCommodityMetadata, ExchangeWsFeeConfig, ExchangeWsFundingConfig,
        ExchangeWsLeverageTier, ExchangeWsMarkPriceParameters, ExchangeWsMarketPriceBand,
        ExchangeWsRiskActionPriceValidityRules, ExchangeWsValidationRule,
    };
    pub use super::funding::{
        FundingHourlyEvent, FundingHourlyHistoryResponse, FundingHourlyQuery,
        FundingRateHistoryQuery, FundingRateHistoryResponse, FundingRatePoint,
    };
    pub use super::ix::{
        ApiAccountMeta, ApiInstructionResponse, CancelConditionalOrderRequest,
        CancelStopLossOrderRequest, ConditionalTriggerRequest, IsolatedTwapOrderParams,
        PlaceAttachedConditionalOrderRequest, PlaceIsolatedLimitOrderEnhancedResponse,
        PlaceIsolatedLimitOrderRequest, PlaceIsolatedLimitOrderWithConditionalsRequest,
        PlaceIsolatedMarketOrderEnhancedResponse, PlaceIsolatedMarketOrderRequest,
        PlaceIsolatedMarketOrderV2Request, PlacePositionConditionalOrderRequest,
        PlaceStopLossOrderRequest, PlaceTwapOrderRequest, StopLossExecutionDirection,
        TpSlOrderConfig, TwapChildOrderParams, TwapMarginType,
    };
    pub use super::js_safe_ints::{JsSafeI64, JsSafeU64};
    pub use super::l2book::{L2Book, PriceLevel};
    pub use super::market::{
        CommodityMetadata, L2BookUpdate, L2Orderbook, LeverageTier, MarkPriceResponse,
        MarketFeeConfig, MarketInfo, MarketPriceBand, MarketStatsUpdate, MarketStatus,
        MarketSummary, MarketUnitConfig, MarketView, MarketsView, OrderbookView, RiskFactors,
        RiskState, RiskTier,
    };
    pub use super::market_state::Market;
    pub use super::market_stats::MarketStats;
    pub use super::next_commodity_market_transition::{
        CommodityMarketCalendarResponse, CommodityMarketCalendarView, CommodityMarketDaySchedule,
        CommodityMarketSessionRange, CommodityMarketStateView, NextCommodityMarketTransition,
    };
    pub use super::next_market_calendar_transition::{
        MarketCalendarDaySchedule, MarketCalendarHoursRange, MarketCalendarListResponse,
        MarketCalendarRecord, MarketCalendarResponse, MarketCalendarStateView,
        MarketCalendarSummary, MarketCalendarView, NextMarketCalendarTransition,
    };
    pub use super::order_history_v2::{
        AggregatedTrades, CurrentOrderState, IntendedOrder, OrderHistoryV2Item,
        OrderHistoryV2QueryParams, OrderHistoryV2Response, OrganizedOrderHistoryV2Data,
        OrganizedOrderHistoryV2Response, PlacedOrder, TwapChildOrdersQueryParams,
        TwapChildOrdersResponse, TwapParentOrderHistoryItem,
    };
    pub use super::position_history::{
        PositionCloseReason, PositionEvent, PositionEventKind, PositionEventsResponse,
        PositionLiquidity, PositionListQueryParams, PositionListResponse, PositionPageQueryParams,
        PositionSeries, PositionSeriesPoint, PositionSeriesQueryParams, PositionSeriesResolution,
        PositionSide, PositionStatus, PositionSummary, PositionTpslKind, PositionTrade,
        PositionTradeAction, PositionTradeType, PositionTradesResponse, TradeKey,
    };
    pub use super::price::{PriceHistoryQuery, PriceHistoryResponse, PricePoint};
    pub use super::service_accounts::{
        CreateServiceAccountRequest, CreateServiceKeyRequest, ServiceAccountDto,
        ServiceAccountKeyDto, ServiceAccountResponse, UpdateStatusRequest,
    };
    pub use super::sparkline::{
        MarketSparklinePoint, MarketSparklineSeries, MarketSparklineStatus,
        MarketSparklinesResponse,
    };
    pub use super::swap::{
        BuildSwapTransactionRequest, BuildSwapTransactionResponse,
        InvalidSwapTransactionVersionError, SwapAsset, SwapTransactionVersion,
    };
    pub use super::trader::{
        CapabilityAccess, CooldownStatus, OrderHistoryDelta, TradeHistoryDelta,
        TraderCapabilitiesView, TraderStateCapabilities, TraderStateConditionalStopLossTrigger,
        TraderStateConditionalTakeProfitTrigger, TraderStateConditionalTrigger, TraderStateDelta,
        TraderStateEscrowAction, TraderStateEscrowRequest, TraderStateLimitOrderEvent,
        TraderStateLockedDeposit, TraderStateMargin, TraderStateMarketLimitOrderEvent,
        TraderStatePayload, TraderStatePositionDelta, TraderStatePositionMargin,
        TraderStatePositionRow, TraderStatePositionSnapshot, TraderStateRowChangeKind,
        TraderStateServerMessage, TraderStateSnapshot, TraderStateSnapshotResponse,
        TraderStateSplineDelta, TraderStateSplineRow, TraderStateSplineSnapshot,
        TraderStateSpotCollateralSnapshot, TraderStateStopLossTrigger, TraderStateSubaccountDelta,
        TraderStateSubaccountSnapshot, TraderStateTakeProfitTrigger, TraderStateTickRegion,
        TraderStateTrigger, TraderStateTriggerDelta, TraderStateTriggerRow,
        TraderStateTriggerSnapshot,
    };
    pub use super::trader_http::{
        CollateralEvent, CollateralHistoryQueryParams, CollateralHistoryRequest,
        CollateralHistoryResponse, FundingHistoryEvent, FundingHistoryQueryParams,
        FundingHistoryResponse, LimitOrder, OrderHistoryItem, OrderHistoryQueryParams,
        OrderHistoryResponse, OrderStatus, PnlPoint, PnlQueryParams, PnlResolution, PnlResponse,
        SpotCollateralBalanceView, TraderActivityState, TraderPositionView, TraderStateResponse,
        TraderView, UserLiquidationHistoryKind, UserLiquidationHistoryPoint,
        UserLiquidationHistoryQueryParams, UserLiquidationHistoryResponse,
        UserLiquidationHistoryRole, UserLiquidationHistoryType,
    };
    pub use super::trades::{
        LiquidityRole, TradeEvent, TradeHistoryItem, TradeHistoryQueryParams, TradeHistoryResponse,
        TradeType, TradesMessage, TradesSubscriptionRequest,
    };
    pub use super::twap::{
        TwapAccountSnapshot, TwapCompletionEvent, TwapOrderSnapshot, TwapOrdersQueryParams,
        TwapSnapshot,
    };
    pub use super::ws::{
        AllMidsData, CandlesSubscriptionRequest, ClientMessage, ErrorMessage,
        ExchangeSubscriptionRequest, FillRecord, FillsMessage, FillsSubscriptionRequest,
        FundingRateMessage, FundingRateSubscriptionRequest, L2BookMessage,
        L2OrderbookSubscriptionRequest, MarkPriceSubscriptionRequest, MarkPriceUpdate,
        MarketStatsV2Data, MarketStatsV2SubscriptionRequest, MarketStatsV2Update,
        MarketSubscriptionRequest, OrderbookSubscriptionRequest, ServerMessage,
        SpotCollateralParamChange, SpotCollateralStatsData, SpotCollateralStatsEvent,
        SpotCollateralStatsUpdate, SubscriptionRequest, SubscriptionStatusMessage,
        TraderStateSubscriptionRequest,
    };
    // Deprecated wire types stay importable from the prelude until they are
    // removed; re-exporting them is intentional.
    #[allow(deprecated)]
    pub use super::ws::{SubscriptionConfirmedMessage, SubscriptionErrorMessage};
}

/// Deprecated module for backwards compatibility.
///
/// Use the specific modules instead:
/// - [`core`] for `Decimal`, `Price`
/// - [`market`] for market config and status types
/// - [`exchange`] for `ExchangeKeysView`, `AuthoritySetView`
#[cfg(feature = "serde")]
#[deprecated(
    since = "0.2.0",
    note = "Use specific modules instead: core, market, exchange"
)]
pub mod http {
    pub use crate::core::{Decimal, Price};
    pub use crate::exchange::{AuthoritySetView, ExchangeKeysView};
    pub use crate::market::{
        L2Orderbook, LeverageTier, MarketFeeConfig, MarketInfo, MarketStatus, MarketSummary,
        MarketUnitConfig, MarketView, MarketsView, RiskFactors, RiskState, RiskTier,
    };
}
