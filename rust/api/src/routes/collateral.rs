use std::time::Duration;

use phoenix_rise_types::collateral::{
    CollateralEventV2, CollateralHistoryV2Response, CollateralTotalsResponse,
};
use phoenix_rise_types::prelude::{
    CollateralAssetsResponse, CollateralHistoryQueryParams, CollateralHistoryRequest,
    CollateralHistoryResponse,
};
use phoenix_rise_types::swap::{BuildSwapTransactionRequest, BuildSwapTransactionResponse};
use serde::Serialize;
use solana_pubkey::Pubkey;

use crate::http_client::HttpClientInner;
use crate::http_error::PhoenixHttpError;
use crate::trader_key::TraderKey;

/// Pacing for the auto-paginating collateral history helpers.
///
/// Between two page requests the helpers wait `page_delay` plus a uniformly
/// random extra wait in `[0, page_jitter]`. They never wait before the first
/// page or after the last one.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct CollateralHistoryPaginationOptions {
    pub page_delay: Duration,
    pub page_jitter: Duration,
}

impl Default for CollateralHistoryPaginationOptions {
    fn default() -> Self {
        Self {
            page_delay: Duration::from_millis(100),
            page_jitter: Duration::from_millis(50),
        }
    }
}

impl CollateralHistoryPaginationOptions {
    /// Requests pages back to back.
    pub const fn no_delay() -> Self {
        Self {
            page_delay: Duration::ZERO,
            page_jitter: Duration::ZERO,
        }
    }

    pub const fn with_page_delay(mut self, page_delay: Duration) -> Self {
        self.page_delay = page_delay;
        self
    }

    pub const fn with_page_jitter(mut self, page_jitter: Duration) -> Self {
        self.page_jitter = page_jitter;
        self
    }

    fn wait_between_pages(&self) -> Duration {
        if self.page_jitter.is_zero() {
            return self.page_delay;
        }
        let jitter_nanos = u64::try_from(self.page_jitter.as_nanos()).unwrap_or(u64::MAX);
        self.page_delay
            .saturating_add(Duration::from_nanos(rand::random_range(0..=jitter_nanos)))
    }
}

pub struct CollateralClient<'a> {
    pub(crate) http: &'a HttpClientInner,
}

impl CollateralClient<'_> {
    pub async fn get_assets(&self) -> Result<CollateralAssetsResponse, PhoenixHttpError> {
        self.http.get_json("/v1/collateral/assets").await
    }

    /// Builds an unsigned swap transaction. The caller signs and submits it.
    ///
    /// When `request.transaction_version` is `None` and the client has a
    /// configured default via
    /// [`crate::PhoenixHttpClientBuilder::with_swap_transaction_version`], that
    /// version is sent on the outgoing request.
    pub async fn build_swap_transaction(
        &self,
        request: &BuildSwapTransactionRequest,
    ) -> Result<BuildSwapTransactionResponse, PhoenixHttpError> {
        if request.transaction_version.is_none()
            && let Some(version) = self.http.swap_transaction_version
        {
            let mut resolved = request.clone();
            resolved.transaction_version = Some(version.as_u8());
            return self.http.post_json("/v1/ix/swap", &resolved).await;
        }
        self.http.post_json("/v1/ix/swap", request).await
    }

    pub async fn get_user_collateral_totals(
        &self,
        user_pubkey: &Pubkey,
    ) -> Result<CollateralTotalsResponse, PhoenixHttpError> {
        self.http
            .get_json(&format!("/v1/users/{user_pubkey}/collateral-totals"))
            .await
    }

    /// Mixed quote and spot history across the user's subaccounts.
    pub async fn get_user_collateral_history_v2(
        &self,
        user_pubkey: &Pubkey,
        request: CollateralHistoryRequest,
    ) -> Result<CollateralHistoryV2Response, PhoenixHttpError> {
        self.http
            .get_json_with_query(
                &format!("/v1/users/{user_pubkey}/collateral-history-v2"),
                &request,
            )
            .await
    }

    /// Mixed quote and spot history for one trader account.
    pub async fn get_trader_collateral_history_v2(
        &self,
        trader_key: &TraderKey,
        request: CollateralHistoryRequest,
    ) -> Result<CollateralHistoryV2Response, PhoenixHttpError> {
        self.http
            .get_json_with_query(
                &format!("/v1/traders/{}/collateral-history-v2", trader_key.pda()),
                &request,
            )
            .await
    }

    /// Every mixed quote and spot history event across the user's
    /// subaccounts, newest first, following `next_cursor` until the server
    /// reports no more pages or `max_events` events have been collected.
    ///
    /// `page_size` is the per-request `limit` (the server caps it at 1000).
    /// Pages are paced with [`CollateralHistoryPaginationOptions::default`].
    pub async fn get_all_user_collateral_history_v2(
        &self,
        user_pubkey: &Pubkey,
        page_size: i64,
        max_events: Option<usize>,
    ) -> Result<Vec<CollateralEventV2>, PhoenixHttpError> {
        self.get_all_user_collateral_history_v2_with_options(
            user_pubkey,
            page_size,
            max_events,
            CollateralHistoryPaginationOptions::default(),
        )
        .await
    }

    /// [`Self::get_all_user_collateral_history_v2`] with explicit pacing.
    pub async fn get_all_user_collateral_history_v2_with_options(
        &self,
        user_pubkey: &Pubkey,
        page_size: i64,
        max_events: Option<usize>,
        options: CollateralHistoryPaginationOptions,
    ) -> Result<Vec<CollateralEventV2>, PhoenixHttpError> {
        collect_history_pages(page_size, max_events, options, |request| {
            self.get_user_collateral_history_v2(user_pubkey, request)
        })
        .await
    }

    /// [`Self::get_all_user_collateral_history_v2`] for one trader account
    /// (one subaccount).
    pub async fn get_all_trader_collateral_history_v2(
        &self,
        trader_key: &TraderKey,
        page_size: i64,
        max_events: Option<usize>,
    ) -> Result<Vec<CollateralEventV2>, PhoenixHttpError> {
        self.get_all_trader_collateral_history_v2_with_options(
            trader_key,
            page_size,
            max_events,
            CollateralHistoryPaginationOptions::default(),
        )
        .await
    }

    /// [`Self::get_all_trader_collateral_history_v2`] with explicit pacing.
    pub async fn get_all_trader_collateral_history_v2_with_options(
        &self,
        trader_key: &TraderKey,
        page_size: i64,
        max_events: Option<usize>,
        options: CollateralHistoryPaginationOptions,
    ) -> Result<Vec<CollateralEventV2>, PhoenixHttpError> {
        collect_history_pages(page_size, max_events, options, |request| {
            self.get_trader_collateral_history_v2(trader_key, request)
        })
        .await
    }

    /// Mixed quote and spot history selected by authority and PDA index.
    pub async fn get_authority_collateral_history_v2(
        &self,
        authority: &Pubkey,
        params: CollateralHistoryQueryParams,
    ) -> Result<CollateralHistoryV2Response, PhoenixHttpError> {
        #[derive(Serialize)]
        #[serde(rename_all = "camelCase")]
        struct Query {
            pda_index: u8,
            #[serde(flatten)]
            request: CollateralHistoryRequest,
        }
        self.http
            .get_json_with_query(
                &format!("/v1/trader/{authority}/collateral-history-v2"),
                &Query {
                    pda_index: params.pda_index,
                    request: params.request,
                },
            )
            .await
    }

    pub async fn get_user_collateral_history(
        &self,
        authority: &Pubkey,
        params: CollateralHistoryQueryParams,
    ) -> Result<CollateralHistoryResponse, PhoenixHttpError> {
        self.get_collateral_history_internal(authority, params)
            .await
    }

    pub async fn get_trader_collateral_history(
        &self,
        trader_key: &TraderKey,
        params: CollateralHistoryQueryParams,
    ) -> Result<CollateralHistoryResponse, PhoenixHttpError> {
        let trader_pda = trader_key.pda();
        let query = CollateralHistoryRequestQuery {
            limit: params.request.limit,
            next_cursor: params.request.next_cursor.as_deref(),
            prev_cursor: params.request.prev_cursor.as_deref(),
            cursor: params.request.cursor.as_deref(),
        };

        self.http
            .get_json_with_query(
                &format!("/v1/traders/{}/collateral-history", trader_pda),
                &query,
            )
            .await
    }

    async fn get_collateral_history_internal(
        &self,
        authority: &Pubkey,
        params: CollateralHistoryQueryParams,
    ) -> Result<CollateralHistoryResponse, PhoenixHttpError> {
        let query = CollateralHistoryRequestQuery {
            limit: params.request.limit,
            next_cursor: params.request.next_cursor.as_deref(),
            prev_cursor: params.request.prev_cursor.as_deref(),
            cursor: params.request.cursor.as_deref(),
        };

        self.http
            .get_json_with_query(
                &format!("/v1/users/{}/collateral-history", authority),
                &query,
            )
            .await
    }
}

async fn collect_history_pages<F, Fut>(
    page_size: i64,
    max_events: Option<usize>,
    options: CollateralHistoryPaginationOptions,
    mut fetch_page: F,
) -> Result<Vec<CollateralEventV2>, PhoenixHttpError>
where
    F: FnMut(CollateralHistoryRequest) -> Fut,
    Fut: std::future::Future<Output = Result<CollateralHistoryV2Response, PhoenixHttpError>>,
{
    let mut events = Vec::new();
    let mut request = CollateralHistoryRequest::new(page_size);
    loop {
        let page = fetch_page(request).await?;
        events.extend(page.data);
        if let Some(max_events) = max_events
            && events.len() >= max_events
        {
            events.truncate(max_events);
            return Ok(events);
        }
        match (page.has_more, page.next_cursor) {
            (true, Some(cursor)) => {
                request = CollateralHistoryRequest::new(page_size).with_next_cursor(cursor);
                let wait = options.wait_between_pages();
                if !wait.is_zero() {
                    tokio::time::sleep(wait).await;
                }
            }
            // Returning here would silently drop the remaining history.
            (true, None) => {
                return Err(PhoenixHttpError::ParseFailed(format!(
                    "collateral history page reports hasMore without a nextCursor after {} events",
                    events.len()
                )));
            }
            (false, _) => return Ok(events),
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct CollateralHistoryRequestQuery<'a> {
    limit: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    next_cursor: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    prev_cursor: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    cursor: Option<&'a str>,
}

#[cfg(test)]
mod tests {
    use std::cell::RefCell;

    use super::*;

    fn event(slot: i64) -> CollateralEventV2 {
        serde_json::from_value(serde_json::json!({
            "slot": slot, "slotIndex": 0, "eventIndex": 0, "traderPdaIndex": 0,
            "traderSubaccountIndex": 0, "assetIndex": 4294901760_i64, "symbol": "SOL",
            "category": "deposit", "amount": 1, "balanceAfter": 1, "excess": 0,
            "timestamp": "2026-12-01T00:00:00Z"
        }))
        .unwrap()
    }

    fn page(slots: &[i64], next_cursor: Option<&str>) -> CollateralHistoryV2Response {
        CollateralHistoryV2Response {
            data: slots.iter().copied().map(event).collect(),
            next_cursor: next_cursor.map(str::to_string),
            prev_cursor: None,
            has_more: next_cursor.is_some(),
        }
    }

    /// Pagination must follow `next_cursor` across pages, stop at the last
    /// page, and honor the event cap without an extra request.
    #[tokio::test]
    async fn history_pages_follow_next_cursor_and_respect_the_cap() {
        let requests = RefCell::new(Vec::new());
        let fetch = |request: CollateralHistoryRequest| {
            requests.borrow_mut().push(request.next_cursor.clone());
            let response = match request.next_cursor.as_deref() {
                None => page(&[30, 29], Some("a")),
                Some("a") => page(&[28, 27], Some("b")),
                Some(_) => page(&[26], None),
            };
            async move { Ok(response) }
        };

        let all = collect_history_pages(
            2,
            None,
            CollateralHistoryPaginationOptions::no_delay(),
            fetch,
        )
        .await
        .unwrap();
        assert_eq!(
            all.iter().map(|event| event.slot).collect::<Vec<_>>(),
            vec![30, 29, 28, 27, 26]
        );
        assert_eq!(
            *requests.borrow(),
            vec![None, Some("a".to_string()), Some("b".to_string())]
        );

        requests.borrow_mut().clear();
        let capped = collect_history_pages(
            2,
            Some(3),
            CollateralHistoryPaginationOptions::no_delay(),
            fetch,
        )
        .await
        .unwrap();
        assert_eq!(capped.len(), 3);
        assert_eq!(requests.borrow().len(), 2);
    }

    /// A page that reports more history without a cursor to it must fail the
    /// scan rather than return a truncated history as complete.
    #[tokio::test]
    async fn history_pages_reject_has_more_without_next_cursor() {
        let fetch = |_request: CollateralHistoryRequest| {
            let mut response = page(&[30, 29], None);
            response.has_more = true;
            async move { Ok(response) }
        };

        let result = collect_history_pages(
            2,
            None,
            CollateralHistoryPaginationOptions::no_delay(),
            fetch,
        )
        .await;
        assert!(
            matches!(result, Err(PhoenixHttpError::ParseFailed(_))),
            "{result:?}"
        );
    }

    /// Serves pages `[0, 1, ..]` of a `page_count`-page history and records
    /// the paused-clock time of each request.
    fn timed_pages(
        page_count: usize,
        started: tokio::time::Instant,
        request_times: &RefCell<Vec<Duration>>,
    ) -> impl FnMut(
        CollateralHistoryRequest,
    ) -> std::future::Ready<Result<CollateralHistoryV2Response, PhoenixHttpError>>
    + '_ {
        move |request| {
            request_times.borrow_mut().push(started.elapsed());
            let index: usize = request
                .next_cursor
                .as_deref()
                .map_or(0, |c| c.parse().unwrap());
            let next = (index + 1 < page_count).then(|| (index + 1).to_string());
            std::future::ready(Ok(page(&[index as i64], next.as_deref())))
        }
    }

    /// Scans must wait `page_delay` plus at most `page_jitter` between pages,
    /// and must not wait before the first page or after the last.
    #[tokio::test(start_paused = true)]
    async fn history_pages_wait_between_pages_only() {
        let options = CollateralHistoryPaginationOptions::default()
            .with_page_delay(Duration::from_millis(100))
            .with_page_jitter(Duration::from_millis(50));
        let started = tokio::time::Instant::now();
        let times = RefCell::new(Vec::new());
        let events = collect_history_pages(1, None, options, timed_pages(3, started, &times))
            .await
            .unwrap();
        assert_eq!(events.len(), 3);
        let times = times.into_inner();
        assert_eq!(times[0], Duration::ZERO);
        for pair in times.windows(2) {
            let gap = pair[1] - pair[0];
            assert!(
                (Duration::from_millis(100)..=Duration::from_millis(150)).contains(&gap),
                "gap {gap:?}"
            );
        }
        // The clock only advances while sleeping, so any wait after the last
        // request would show up here.
        assert_eq!(started.elapsed(), *times.last().unwrap());
    }

    /// `no_delay`, a single page, and a `max_events` cap must not sleep.
    #[tokio::test(start_paused = true)]
    async fn history_pages_skip_unneeded_waits() {
        let started = tokio::time::Instant::now();
        let times = RefCell::new(Vec::new());

        collect_history_pages(
            1,
            None,
            CollateralHistoryPaginationOptions::no_delay(),
            timed_pages(3, started, &times),
        )
        .await
        .unwrap();
        collect_history_pages(
            1,
            None,
            CollateralHistoryPaginationOptions::default(),
            timed_pages(1, started, &times),
        )
        .await
        .unwrap();
        let capped = collect_history_pages(
            1,
            Some(1),
            CollateralHistoryPaginationOptions::default(),
            timed_pages(3, started, &times),
        )
        .await
        .unwrap();

        assert_eq!(capped.len(), 1);
        assert_eq!(times.borrow().len(), 5);
        assert_eq!(started.elapsed(), Duration::ZERO);
    }
}
