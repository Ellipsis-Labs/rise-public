use std::sync::Arc;

use axum::extract::{OriginalUri, State};
use axum::routing::get;
use axum::{Json, Router};
use parking_lot::Mutex;
use phoenix_rise::api::PhoenixHttpClient;
use phoenix_rise::types::position_history::{
    PositionCloseReason, PositionEventKind, PositionLiquidity, PositionListQueryParams,
    PositionPageQueryParams, PositionSeriesQueryParams, PositionSeriesResolution, PositionSide,
    PositionStatus, PositionSummary, PositionTpslKind, PositionTradeAction, PositionTradeType,
    TradeKey,
};
use serde_json::Value;
use solana_pubkey::Pubkey;
use tokio::net::TcpListener;

const POSITIONS: &str = include_str!("../../../ts/tests/mocks/positions.json");
const EVENTS: &str = include_str!("../../../ts/tests/mocks/position-events.json");
const TRADES: &str = include_str!("../../../ts/tests/mocks/position-trades.json");
const SERIES: &str = include_str!("../../../ts/tests/mocks/position-series.json");

type Requests = Arc<Mutex<Vec<String>>>;

#[tokio::test]
async fn position_routes_send_trader_selection_and_tolerate_future_variants() {
    let requests = Requests::default();
    let app = Router::new()
        .fallback(get(handler))
        .with_state(requests.clone());
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let client = PhoenixHttpClient::builder(format!("http://{}", listener.local_addr().unwrap()))
        .build()
        .unwrap();
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let user = Pubkey::new_unique();
    let positions = client.positions();

    let list = positions
        .get_user_positions(
            &user,
            &PositionListQueryParams::new(1)
                .with_market_symbol("SOL")
                .with_status(PositionStatus::Closed)
                .with_limit(2),
        )
        .await
        .unwrap();
    assert!(list.has_more);
    assert_eq!(list.next_cursor.as_deref(), Some("older+/="));
    let closed = &list.data[0];
    assert_eq!(closed.side, PositionSide::Long);
    assert_eq!(closed.status, PositionStatus::Closed);
    assert_eq!(closed.close_reason, Some(PositionCloseReason::TakeProfit));
    assert_eq!(
        closed.close_key,
        Some(TradeKey {
            slot: 312_540_000,
            slot_index: 3,
            event_index: 1
        })
    );
    assert_eq!(closed.net_pnl, "11.5");
    let future = &list.data[1];
    assert_eq!(future.side, PositionSide::Short);
    assert_eq!(future.status, PositionStatus::Unknown);
    assert_eq!(future.close_reason, Some(PositionCloseReason::Unknown));
    assert_eq!(future.reversed_from.as_deref(), Some("3-312550000-1-0"));
    assert!(!future.complete);

    positions
        .get_user_positions(
            &user,
            &PositionListQueryParams::new(0).starting_at_trade(
                TradeKey {
                    slot: 312_540_000,
                    slot_index: 3,
                    event_index: 1,
                },
                2,
                "SOL",
            ),
        )
        .await
        .unwrap();

    let summary = positions
        .get_user_position(&user, "3-312500000-12-4", 1)
        .await
        .unwrap();
    assert_eq!(summary.user_pubkey, closed.user_pubkey);
    positions.get_position("3-312500000-12-4").await.unwrap();
    // A malformed id stays one path segment.
    positions.get_position("../users/x?y").await.unwrap();

    let events = positions
        .get_user_position_events(
            &user,
            "3-312500000-12-4",
            &PositionPageQueryParams::new(1).with_limit(50),
        )
        .await
        .unwrap();
    assert!(!events.has_more);
    assert_eq!(
        events.data.iter().map(|e| e.kind).collect::<Vec<_>>(),
        vec![
            PositionEventKind::Open,
            PositionEventKind::Funding,
            PositionEventKind::Unknown,
            PositionEventKind::Close,
        ]
    );
    assert_eq!(events.data[1].price, None);
    assert_eq!(events.data[3].tpsl, Some(PositionTpslKind::TakeProfit));

    let trades = positions
        .get_user_position_trades(
            &user,
            "3-312500000-12-4",
            &PositionPageQueryParams::new(1).with_cursor("312500000-12-4"),
        )
        .await
        .unwrap();
    assert_eq!(trades.data[0].action, PositionTradeAction::Open);
    assert_eq!(trades.data[0].trade_type, PositionTradeType::Limit);
    assert_eq!(trades.data[0].liquidity, PositionLiquidity::Maker);
    assert_eq!(trades.data[0].fees, "-0.05");
    assert_eq!(trades.data[1].action, PositionTradeAction::Unknown);
    assert_eq!(trades.data[1].tpsl, Some(PositionTpslKind::Unknown));
    assert_eq!(trades.data[1].trade_type, PositionTradeType::Unknown);
    assert_eq!(trades.data[1].liquidity, PositionLiquidity::Taker);

    let series = positions
        .get_user_position_series(
            &user,
            "3-312500000-12-4",
            &PositionSeriesQueryParams::new(1).with_resolution(PositionSeriesResolution::OneHour),
        )
        .await
        .unwrap();
    assert_eq!(series.resolution, PositionSeriesResolution::OneHour);
    assert_eq!(series.points.len(), 2);
    assert_eq!(series.points[0].liquidation_price.as_deref(), Some("95.4"));
    assert_eq!(series.points[1].mark_price, None);

    assert_eq!(
        *requests.lock(),
        vec![
            format!(
                "/v1/users/{user}/positions?traderPdaIndex=1&marketSymbol=SOL&status=closed&\
                 limit=2"
            ),
            format!(
                "/v1/users/{user}/positions?traderPdaIndex=0&at=312540000-3-1&atSubaccountIndex=2&\
                 atMarketSymbol=SOL"
            ),
            format!("/v1/users/{user}/positions/3-312500000-12-4?traderPdaIndex=1"),
            "/v1/positions/3-312500000-12-4".to_string(),
            "/v1/positions/..%2Fusers%2Fx%3Fy".to_string(),
            format!("/v1/users/{user}/positions/3-312500000-12-4/events?traderPdaIndex=1&limit=50"),
            format!(
                "/v1/users/{user}/positions/3-312500000-12-4/trades?traderPdaIndex=1&\
                 cursor=312500000-12-4"
            ),
            format!(
                "/v1/users/{user}/positions/3-312500000-12-4/series?traderPdaIndex=1&resolution=1h"
            ),
        ]
    );
    server.abort();
}

#[test]
fn position_summary_rejects_a_malformed_known_field() {
    let mut position: Value = serde_json::from_str::<Value>(POSITIONS).unwrap()["data"][0].clone();
    position["side"] = Value::from(1);
    assert!(serde_json::from_value::<PositionSummary>(position).is_err());
}

async fn handler(State(requests): State<Requests>, OriginalUri(uri): OriginalUri) -> Json<Value> {
    let path = uri.path();
    let body = if path.ends_with("/events") {
        EVENTS.to_string()
    } else if path.ends_with("/trades") {
        TRADES.to_string()
    } else if path.ends_with("/series") {
        SERIES.to_string()
    } else if path.ends_with("/positions") {
        POSITIONS.to_string()
    } else {
        let list: Value = serde_json::from_str(POSITIONS).unwrap();
        list["data"][0].to_string()
    };
    requests.lock().push(uri.to_string());
    Json(serde_json::from_str(&body).unwrap())
}
