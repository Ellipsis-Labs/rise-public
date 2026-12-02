//! Position history: a trader's positions, their events and trades, and the
//! positions sampled over their life.
//!
//! Size amounts are in base units and money amounts in USD, as decimal
//! strings.

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};

use crate::core::PaginatedResponse;

/// Positions of one trader: open ones first, newest opened first, then closed
/// ones, newest closed first.
pub type PositionListResponse = PaginatedResponse<Vec<PositionSummary>>;

/// Events of one position, oldest first.
pub type PositionEventsResponse = PaginatedResponse<Vec<PositionEvent>>;

/// Trades of one position, oldest first.
pub type PositionTradesResponse = PaginatedResponse<Vec<PositionTrade>>;

/// Query parameters for listing the positions of one of a user's traders.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PositionListQueryParams {
    /// PDA index of the trader; its cross account and every subaccount are
    /// included.
    pub trader_pda_index: u8,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub market_symbol: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub status: Option<PositionStatus>,
    /// Page size; the server applies its default and maximum.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub limit: Option<u32>,
    /// `next_cursor` of a previous page. Excludes `at`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cursor: Option<String>,
    /// Starts the page at the position a trade belongs to; set with
    /// [`Self::starting_at_trade`].
    #[serde(skip_serializing_if = "Option::is_none")]
    pub at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub at_subaccount_index: Option<u8>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub at_market_symbol: Option<String>,
}

impl PositionListQueryParams {
    pub fn new(trader_pda_index: u8) -> Self {
        Self {
            trader_pda_index,
            market_symbol: None,
            status: None,
            limit: None,
            cursor: None,
            at: None,
            at_subaccount_index: None,
            at_market_symbol: None,
        }
    }

    pub fn with_market_symbol(mut self, symbol: impl Into<String>) -> Self {
        self.market_symbol = Some(symbol.into());
        self
    }

    pub fn with_status(mut self, status: PositionStatus) -> Self {
        self.status = Some(status);
        self
    }

    pub fn with_limit(mut self, limit: u32) -> Self {
        self.limit = Some(limit);
        self
    }

    pub fn with_cursor(mut self, cursor: impl Into<String>) -> Self {
        self.cursor = Some(cursor.into());
        self
    }

    /// Starts the page at the position that `trade`, made by `subaccount_index`
    /// in `market_symbol`, belongs to. A trade that reverses a position belongs
    /// to the position it closes.
    pub fn starting_at_trade(
        mut self,
        trade: TradeKey,
        subaccount_index: u8,
        market_symbol: impl Into<String>,
    ) -> Self {
        self.at = Some(format!(
            "{}-{}-{}",
            trade.slot, trade.slot_index, trade.event_index
        ));
        self.at_subaccount_index = Some(subaccount_index);
        self.at_market_symbol = Some(market_symbol.into());
        self
    }
}

/// Query parameters for paging through a position's events or trades.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PositionPageQueryParams {
    /// PDA index of the trader holding the position.
    pub trader_pda_index: u8,
    /// Page size; the server applies its default and maximum.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub limit: Option<u32>,
    /// `next_cursor` of a previous page.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cursor: Option<String>,
}

impl PositionPageQueryParams {
    pub fn new(trader_pda_index: u8) -> Self {
        Self {
            trader_pda_index,
            limit: None,
            cursor: None,
        }
    }

    pub fn with_limit(mut self, limit: u32) -> Self {
        self.limit = Some(limit);
        self
    }

    pub fn with_cursor(mut self, cursor: impl Into<String>) -> Self {
        self.cursor = Some(cursor.into());
        self
    }
}

/// Query parameters for sampling a position over its life.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PositionSeriesQueryParams {
    /// PDA index of the trader holding the position.
    pub trader_pda_index: u8,
    /// Spacing of the points; omit to let the server pick one from the
    /// position's duration.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub resolution: Option<PositionSeriesResolution>,
}

impl PositionSeriesQueryParams {
    pub fn new(trader_pda_index: u8) -> Self {
        Self {
            trader_pda_index,
            resolution: None,
        }
    }

    pub fn with_resolution(mut self, resolution: PositionSeriesResolution) -> Self {
        self.resolution = Some(resolution);
        self
    }
}

/// Coordinates of one of a trader's trades, shared with the `slot`,
/// `slot_index` and `event_index` of trade history.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TradeKey {
    pub slot: i64,
    pub slot_index: i32,
    pub event_index: i32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
#[non_exhaustive]
pub enum PositionStatus {
    Open,
    Closed,
    /// A status not recognized by this client version.
    #[serde(other)]
    Unknown,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
#[non_exhaustive]
pub enum PositionSide {
    Long,
    Short,
    /// A side not recognized by this client version.
    #[serde(other)]
    Unknown,
}

/// How a closed position ended.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub enum PositionCloseReason {
    /// Traded down to flat.
    Closed,
    /// A single trade took the position through zero into the opposite side,
    /// which starts a new position (`reversed_into`).
    Reversed,
    Liquidated,
    /// Closed by auto-deleveraging.
    Adl,
    /// Settled when its market closed.
    MarketSettled,
    /// Closed by the order a take-profit trigger placed.
    TakeProfit,
    /// Closed by the order a stop-loss trigger placed.
    StopLoss,
    /// A reason not recognized by this client version.
    #[serde(other)]
    Unknown,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub enum PositionEventKind {
    Open,
    Increase,
    Reduce,
    Close,
    /// Funding settled without a trade.
    Funding,
    /// A kind not recognized by this client version.
    #[serde(other)]
    Unknown,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub enum PositionTradeAction {
    Open,
    Increase,
    Reduce,
    Close,
    /// An action not recognized by this client version.
    #[serde(other)]
    Unknown,
}

/// How the order behind a position trade was placed, as in trade history.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
#[non_exhaustive]
pub enum PositionTradeType {
    Limit,
    Market,
    Liquidation,
    Adl,
    /// A trade type not recognized by this client version.
    #[serde(other)]
    Unknown,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
#[non_exhaustive]
pub enum PositionLiquidity {
    Maker,
    Taker,
    /// A liquidity role not recognized by this client version.
    #[serde(other)]
    Unknown,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub enum PositionTpslKind {
    TakeProfit,
    StopLoss,
    /// A trigger kind not recognized by this client version.
    #[serde(other)]
    Unknown,
}

/// Spacing of the points of a position series.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[non_exhaustive]
pub enum PositionSeriesResolution {
    #[serde(rename = "1m")]
    OneMinute,
    #[serde(rename = "5m")]
    FiveMinutes,
    #[serde(rename = "15m")]
    FifteenMinutes,
    #[serde(rename = "1h")]
    OneHour,
    #[serde(rename = "4h")]
    FourHours,
    #[serde(rename = "1d")]
    OneDay,
    /// A resolution not recognized by this client version.
    #[serde(other)]
    Unknown,
}

/// One position of one subaccount: from the trade that left the market flat
/// (or reversed the previous position) to the trade that next made it flat or
/// reversed it.
///
/// PnL terms are signed; `fees` is what the trader paid, negative for net
/// rebates; `net_pnl = realized_pnl + funding_payment - fees`. For an open
/// position every amount covers the trades so far and excludes unrealized
/// PnL.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PositionSummary {
    /// Stable identifier of the position.
    pub position_id: String,
    /// Wallet of the user whose trader holds the position (base58 encoded).
    pub user_pubkey: String,
    pub trader_pda_index: i32,
    /// Subaccount holding the position; 0 is the cross account.
    pub subaccount_index: i32,
    pub market_symbol: String,
    pub side: PositionSide,
    pub status: PositionStatus,
    pub opened_at: DateTime<Utc>,
    pub closed_at: Option<DateTime<Utc>>,
    /// The trade that opened the position.
    pub open_key: TradeKey,
    /// The trade that closed the position; the position's trades are those
    /// from `open_key` through `close_key` in its subaccount and market.
    pub close_key: Option<TradeKey>,
    /// Trade history cursor whose first page starts at `close_key` and goes
    /// back in time; `None` while the position is open.
    pub trades_cursor: Option<String>,
    pub close_reason: Option<PositionCloseReason>,
    /// The position this one reversed out of.
    pub reversed_from: Option<String>,
    /// The position this one reversed into.
    pub reversed_into: Option<String>,
    /// Total size bought (long) or sold (short) into the position.
    pub entry_size: String,
    pub avg_entry_price: String,
    /// Total size traded out of the position.
    pub exit_size: String,
    /// `None` until the position is reduced.
    pub avg_exit_price: Option<String>,
    /// Largest size held at any point.
    pub peak_size: String,
    pub realized_pnl: String,
    pub funding_payment: String,
    pub fees: String,
    pub net_pnl: String,
    /// `false` when the recorded history does not account for the whole
    /// position; amounts then cover only the recorded part.
    pub complete: bool,
}

/// One change to a position. Sizes are signed (negative for short) and cover
/// only the part of the trade that belongs to this position: a reversing trade
/// appears as the `Close` of one position, ending at zero, and the `Open` of
/// the next, starting from zero.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PositionEvent {
    /// Unique across positions: a reversing trade appears in both positions
    /// under different ids.
    pub event_id: String,
    pub kind: PositionEventKind,
    pub timestamp: DateTime<Utc>,
    pub slot: i64,
    pub instruction_type: String,
    pub size_before: String,
    pub size_after: String,
    /// Unsigned size traded for this position; zero for funding.
    pub trade_size: String,
    /// Average price of `trade_size`; `None` for funding.
    pub price: Option<String>,
    pub realized_pnl: String,
    pub funding_payment: String,
    /// The trade liquidated this trader in this market.
    pub liquidated: bool,
    /// The take-profit or stop-loss trigger whose order this trade was.
    pub tpsl: Option<PositionTpslKind>,
}

/// One trade of a position: the trade history row at the same key, limited to
/// the part that belongs to this position. A reversing trade closes one
/// position down to zero and opens the next from zero, and each side takes the
/// share of the trade's fee that its quote is of the trade's quote.
///
/// `fees` is what the trader paid, negative for net rebates.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PositionTrade {
    pub slot: i64,
    pub slot_index: i32,
    pub event_index: i32,
    pub timestamp: DateTime<Utc>,
    pub instruction_type: String,
    pub action: PositionTradeAction,
    pub trade_type: PositionTradeType,
    pub liquidity: PositionLiquidity,
    /// The take-profit or stop-loss trigger whose order this trade was.
    pub tpsl: Option<PositionTpslKind>,
    /// Unsigned size traded for this position.
    pub size: String,
    pub price: String,
    /// Notional traded for this position.
    pub value: String,
    pub realized_pnl: String,
    pub fees: String,
    /// Signed size held after the trade, negative for short.
    pub size_after: String,
    /// Funding paid while the position held `size_after`: from this trade to
    /// the next one, or zero for the closing trade. The position's trades sum
    /// to its `funding_payment`.
    pub funding: String,
}

/// A position sampled at its open, at every resolution boundary while it was
/// held, and at its close (or now, while open).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PositionSeries {
    pub position_id: String,
    pub resolution: PositionSeriesResolution,
    pub points: Vec<PositionSeriesPoint>,
}

/// The position at one instant. The point at a close shows the position just
/// before the closing trade. Optional values are `None` when no price or
/// margin data was recorded at or before the instant.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PositionSeriesPoint {
    pub timestamp: DateTime<Utc>,
    /// Signed size, negative for short.
    pub size: String,
    pub avg_entry_price: String,
    pub mark_price: Option<String>,
    pub unrealized_pnl: Option<String>,
    /// Estimated mark price of this market at which the subaccount would
    /// become liquidatable, holding its other positions as they were; `None`
    /// when no price can liquidate the subaccount or no estimate is
    /// available.
    pub liquidation_price: Option<String>,
    /// Trigger price of the take-profit that would fire first among those
    /// guarding the position: the lowest for a long, the highest for a short.
    pub take_profit_price: Option<String>,
    /// Trigger price of the stop-loss that would fire first among those
    /// guarding the position: the highest for a long, the lowest for a short.
    pub stop_loss_price: Option<String>,
}
