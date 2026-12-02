use phoenix_rise_types::position_history::{
    PositionEventsResponse, PositionListQueryParams, PositionListResponse, PositionPageQueryParams,
    PositionSeries, PositionSeriesQueryParams, PositionSummary, PositionTradesResponse,
};
use serde::Serialize;
use solana_pubkey::Pubkey;

use crate::http_client::HttpClientInner;
use crate::http_error::PhoenixHttpError;

pub struct PositionsClient<'a> {
    pub(crate) http: &'a HttpClientInner,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct TraderQuery {
    trader_pda_index: u8,
}

impl PositionsClient<'_> {
    /// Positions of one of the user's traders: open ones first, newest opened
    /// first, then closed ones, newest closed first.
    pub async fn get_user_positions(
        &self,
        user_pubkey: &Pubkey,
        params: &PositionListQueryParams,
    ) -> Result<PositionListResponse, PhoenixHttpError> {
        self.http
            .get_json_with_query(&format!("/v1/users/{user_pubkey}/positions"), params)
            .await
    }

    /// One position of one of the user's traders.
    pub async fn get_user_position(
        &self,
        user_pubkey: &Pubkey,
        position_id: &str,
        trader_pda_index: u8,
    ) -> Result<PositionSummary, PhoenixHttpError> {
        self.http
            .get_json_with_query(
                &user_position_path(user_pubkey, position_id, ""),
                &TraderQuery { trader_pda_index },
            )
            .await
    }

    /// One position by id alone, whichever user's trader holds it.
    pub async fn get_position(
        &self,
        position_id: &str,
    ) -> Result<PositionSummary, PhoenixHttpError> {
        self.http
            .get_json(&format!("/v1/positions/{}", encode_segment(position_id)))
            .await
    }

    /// Events of one position, oldest first.
    pub async fn get_user_position_events(
        &self,
        user_pubkey: &Pubkey,
        position_id: &str,
        params: &PositionPageQueryParams,
    ) -> Result<PositionEventsResponse, PhoenixHttpError> {
        self.http
            .get_json_with_query(
                &user_position_path(user_pubkey, position_id, "/events"),
                params,
            )
            .await
    }

    /// Trades of one position, oldest first.
    pub async fn get_user_position_trades(
        &self,
        user_pubkey: &Pubkey,
        position_id: &str,
        params: &PositionPageQueryParams,
    ) -> Result<PositionTradesResponse, PhoenixHttpError> {
        self.http
            .get_json_with_query(
                &user_position_path(user_pubkey, position_id, "/trades"),
                params,
            )
            .await
    }

    /// One position sampled over its life.
    pub async fn get_user_position_series(
        &self,
        user_pubkey: &Pubkey,
        position_id: &str,
        params: &PositionSeriesQueryParams,
    ) -> Result<PositionSeries, PhoenixHttpError> {
        self.http
            .get_json_with_query(
                &user_position_path(user_pubkey, position_id, "/series"),
                params,
            )
            .await
    }
}

fn user_position_path(user_pubkey: &Pubkey, position_id: &str, suffix: &str) -> String {
    format!(
        "/v1/users/{user_pubkey}/positions/{}{suffix}",
        encode_segment(position_id)
    )
}

/// Percent-encodes everything but RFC 3986 unreserved characters, so an id
/// stays a single path segment.
fn encode_segment(segment: &str) -> String {
    let mut encoded = String::with_capacity(segment.len());
    for byte in segment.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'.' | b'_' | b'~') {
            encoded.push(char::from(byte));
        } else {
            encoded.push_str(&format!("%{byte:02X}"));
        }
    }
    encoded
}
