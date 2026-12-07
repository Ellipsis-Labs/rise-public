//! Unified Phoenix client managing WebSocket subscriptions, reconnection,
//! and receiver-based events.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::Arc;
use std::time::Duration;

use futures_util::stream::{BoxStream, StreamExt};
use parking_lot::Mutex;
use phoenix_rise_math::TraderPortfolioMargin;
use phoenix_rise_types::market_state::Market;
use phoenix_rise_types::ws::ServerMessage;
use solana_pubkey::Pubkey;
use tokio::sync::{mpsc, watch};
use tokio::task::JoinHandle;
use tokio_stream::StreamMap;
use tokio_stream::wrappers::UnboundedReceiverStream;
use tracing::{debug, error, info, warn};

use crate::client_types::{
    ClientCommand, ClientSubscriptionId, LogicalSubscription, MarginTrigger, PhoenixClientError,
    PhoenixClientEvent, PhoenixClientSubscriptionHandle, PhoenixSubscription, RuntimeState,
};
use crate::env::PhoenixEnv;
use crate::http_client::PhoenixHttpClient;
use crate::metadata::PhoenixMetadata;
use crate::subscription_key::SubscriptionKey;
use crate::trader_key::TraderKey;
use crate::trader_state::Trader;
use crate::types::prelude::TraderStatePayload;
use crate::ws_client::{PhoenixWSClient, SubscriptionHandle, WsConnectionStatus};
use crate::ws_error::PhoenixWsError;

/// Internal shared state for PhoenixClient handle clones.
struct PhoenixClientInner {
    http_client: PhoenixHttpClient,
    cmd_tx: mpsc::UnboundedSender<ClientCommand>,
    connection_status_rx: watch::Receiver<WsConnectionStatus>,
    task_handle: Mutex<Option<JoinHandle<()>>>,
}

/// Unified high-level client for the Phoenix perpetuals exchange.
///
/// - Auto-reconnects WebSocket connections
/// - Keeps state lock-free (single-owner state inside background task)
/// - Emits subscription updates via receivers (no callbacks)
pub struct PhoenixClient {
    inner: Arc<PhoenixClientInner>,
}

impl Clone for PhoenixClient {
    fn clone(&self) -> Self {
        Self {
            inner: Arc::clone(&self.inner),
        }
    }
}

impl PhoenixClient {
    /// Create a new PhoenixClient from environment variables.
    pub async fn new_from_env() -> Result<Self, PhoenixClientError> {
        Self::from_env(PhoenixEnv::load()).await
    }

    /// Create a new authenticated PhoenixClient from environment variables.
    pub async fn new_from_env_with_auth() -> Result<Self, PhoenixClientError> {
        Self::from_env_with_auth(PhoenixEnv::load()).await
    }

    /// Create a new PhoenixClient from a [`PhoenixEnv`].
    pub async fn from_env(env: PhoenixEnv) -> Result<Self, PhoenixClientError> {
        let http_client =
            PhoenixHttpClient::from_env(env.clone()).map_err(PhoenixClientError::Http)?;
        Self::from_env_with_http_client(env, http_client).await
    }

    /// Create a new authenticated PhoenixClient from a [`PhoenixEnv`].
    pub async fn from_env_with_auth(env: PhoenixEnv) -> Result<Self, PhoenixClientError> {
        let http_client =
            PhoenixHttpClient::from_env_with_auth(env.clone()).map_err(PhoenixClientError::Http)?;
        Self::from_env_with_http_client(env, http_client).await
    }

    /// Create a new PhoenixClient from an environment and HTTP client.
    ///
    /// If the HTTP client has auth configured, the WebSocket connection loop
    /// uses the same auth lifecycle for handshake JWT refreshes.
    pub async fn from_env_with_http_client(
        env: PhoenixEnv,
        http_client: PhoenixHttpClient,
    ) -> Result<Self, PhoenixClientError> {
        let (exchange_response, spot_collaterals) = tokio::join!(
            http_client.get_exchange(),
            http_client.get_spot_collaterals(),
        );
        let exchange_response = exchange_response.map_err(PhoenixClientError::Http)?;
        let mut metadata = PhoenixMetadata::new(exchange_response.into());
        // Servers that predate `/v1/collateral/assets` have no spot collateral
        // to value, so a failed fetch degrades to empty params (spot valued at
        // zero — the feature's fail-open-to-under-valuation rule) instead of
        // failing client construction. A *successful* response that cannot be
        // mapped still fails: that is a live server contradicting itself.
        match spot_collaterals {
            Ok(spot_collaterals) => {
                metadata
                    .apply_spot_collaterals(spot_collaterals)
                    .map_err(PhoenixClientError::Metadata)?;
            }
            Err(err) => {
                warn!("Failed to fetch spot collaterals; valuing them at zero: {err}");
            }
        }

        let (cmd_tx, cmd_rx) = mpsc::unbounded_channel();
        let (connection_status_tx, connection_status_rx) = watch::channel(
            WsConnectionStatus::Disconnected("not connected".to_string()),
        );
        let ws_http_client = http_client.clone();
        let inner = Arc::new(PhoenixClientInner {
            http_client,
            cmd_tx,
            connection_status_rx,
            task_handle: Mutex::new(None),
        });

        let client = Self {
            inner: Arc::clone(&inner),
        };

        let task_handle = tokio::spawn(Self::connection_loop(
            env,
            ws_http_client,
            cmd_rx,
            metadata,
            connection_status_tx,
        ));
        *client.inner.task_handle.lock() = Some(task_handle);

        Ok(client)
    }

    /// Subscribe to a high-level subscription and receive events.
    pub async fn subscribe(
        &self,
        subscription: PhoenixSubscription,
    ) -> Result<
        (
            mpsc::UnboundedReceiver<PhoenixClientEvent>,
            PhoenixClientSubscriptionHandle,
        ),
        PhoenixClientError,
    > {
        let (response_tx, response_rx) = tokio::sync::oneshot::channel();

        self.inner
            .cmd_tx
            .send(ClientCommand::Subscribe {
                subscription,
                response_tx,
            })
            .map_err(|_| PhoenixClientError::SendFailed)?;

        let (subscription_id, rx) = response_rx
            .await
            .map_err(|_| PhoenixClientError::ResponseDropped)??;

        Ok((
            rx,
            PhoenixClientSubscriptionHandle {
                cmd_tx: self.inner.cmd_tx.clone(),
                subscription_id,
            },
        ))
    }

    /// Access the HTTP client for REST API calls.
    pub fn http(&self) -> &PhoenixHttpClient {
        &self.inner.http_client
    }

    /// Return the latest observed WebSocket connection status.
    pub fn connection_status(&self) -> WsConnectionStatus {
        self.inner.connection_status_rx.borrow().clone()
    }

    /// Subscribe to WebSocket connection status updates for this client.
    pub fn subscribe_connection_status(&self) -> watch::Receiver<WsConnectionStatus> {
        self.inner.connection_status_rx.clone()
    }

    /// Signal the background task to shut down.
    pub fn shutdown(&self) {
        let _ = self.inner.cmd_tx.send(ClientCommand::Shutdown);
    }

    /// Block until the background task exits (e.g. after `shutdown()`).
    pub async fn run(&self) {
        let handle = self.inner.task_handle.lock().take();
        if let Some(handle) = handle {
            let _ = handle.await;
        }
    }

    async fn connection_loop(
        env: PhoenixEnv,
        http_client: PhoenixHttpClient,
        mut cmd_rx: mpsc::UnboundedReceiver<ClientCommand>,
        metadata: PhoenixMetadata,
        connection_status_tx: watch::Sender<WsConnectionStatus>,
    ) {
        let mut runtime_state = RuntimeState::new(metadata);
        let mut logical_subscriptions: HashMap<ClientSubscriptionId, LogicalSubscription> =
            HashMap::new();
        let mut subscribers_by_key: HashMap<SubscriptionKey, HashSet<ClientSubscriptionId>> =
            HashMap::new();
        let mut dependency_refcounts: HashMap<SubscriptionKey, usize> = HashMap::new();
        let mut next_subscription_id: ClientSubscriptionId = 1;

        let mut backoff_ms = 1_000u64;
        const MAX_BACKOFF_MS: u64 = 30_000;

        'reconnect: loop {
            let mut ws_client = match PhoenixWSClient::from_env_with_connection_status_and_auth(
                env.clone(),
                http_client.clone(),
            ) {
                Ok(client) => {
                    backoff_ms = 1_000;
                    client
                }
                Err(e) => {
                    error!("Failed to create WS client: {:?}", e);
                    let _ = connection_status_tx.send(WsConnectionStatus::ConnectionFailed);
                    if !Self::wait_with_command_processing(
                        Duration::from_millis(backoff_ms),
                        &mut cmd_rx,
                        &mut runtime_state,
                        &mut logical_subscriptions,
                        &mut subscribers_by_key,
                        &mut dependency_refcounts,
                        &mut next_subscription_id,
                    )
                    .await
                    {
                        return;
                    }
                    backoff_ms = (backoff_ms * 2).min(MAX_BACKOFF_MS);
                    continue 'reconnect;
                }
            };

            let mut status_rx = match ws_client.connection_status_receiver() {
                Some(status_rx) => status_rx,
                None => {
                    error!(
                        "PhoenixWSClient missing status receiver; expected \
                         from_env_with_connection_status to enable it"
                    );
                    let _ = connection_status_tx.send(WsConnectionStatus::Disconnected(
                        "connection status unavailable".to_string(),
                    ));
                    return;
                }
            };
            let mut ws_handles: HashMap<SubscriptionKey, SubscriptionHandle> = HashMap::new();
            let mut ws_streams: StreamMap<SubscriptionKey, BoxStream<'static, ServerMessage>> =
                StreamMap::new();
            // Each connection's trader subscriptions start from a fresh
            // snapshot; until it arrives the previous connection's balances
            // are stale.
            runtime_state.traders.clear();
            runtime_state.metadata.reset_observed_funding();

            for key in dependency_refcounts.keys() {
                if let Err(e) =
                    Self::open_dependency(&ws_client, key, &mut ws_handles, &mut ws_streams)
                {
                    warn!("Failed to restore subscription {:?}: {:?}", key, e);
                }
            }

            loop {
                tokio::select! {
                    status = status_rx.recv() => {
                        if let Some(status) = status {
                            let _ = connection_status_tx.send(status.clone());
                            let should_reconnect = match status {
                                WsConnectionStatus::Connected => {
                                    debug!("PhoenixClient WebSocket connected");
                                    backoff_ms = 1_000;
                                    false
                                }
                                WsConnectionStatus::Connecting => {
                                    debug!("PhoenixClient WebSocket connecting");
                                    false
                                }
                                WsConnectionStatus::Disconnected(reason) => {
                                    warn!("PhoenixClient WebSocket disconnected: {}", reason);
                                    true
                                }
                                WsConnectionStatus::ConnectionFailed => {
                                    warn!("PhoenixClient WebSocket connection failed");
                                    true
                                }
                            };

                            if should_reconnect {
                                drop(ws_handles);
                                if !Self::wait_with_command_processing(
                                    Duration::from_millis(backoff_ms),
                                    &mut cmd_rx,
                                    &mut runtime_state,
                                    &mut logical_subscriptions,
                                    &mut subscribers_by_key,
                                    &mut dependency_refcounts,
                                    &mut next_subscription_id,
                                ).await {
                                    return;
                                }
                                backoff_ms = (backoff_ms * 2).min(MAX_BACKOFF_MS);
                                continue 'reconnect;
                            }
                        } else {
                            warn!("PhoenixClient connection status channel closed");
                            let _ = connection_status_tx.send(WsConnectionStatus::Disconnected(
                                "connection status channel closed".to_string(),
                            ));
                            drop(ws_handles);
                            continue 'reconnect;
                        }
                    }

                    cmd = cmd_rx.recv() => {
                        if !Self::handle_command_connected(
                            cmd,
                            &mut runtime_state,
                            &ws_client,
                            &mut ws_handles,
                            &mut ws_streams,
                            &mut logical_subscriptions,
                            &mut subscribers_by_key,
                            &mut dependency_refcounts,
                            &mut next_subscription_id,
                        ) {
                            info!("PhoenixClient shutting down");
                            return;
                        }
                    }

                    ws_message = ws_streams.next(), if !ws_streams.is_empty() => {
                        if let Some((key, message)) = ws_message {
                            let (stale, spot_collaterals_changed) = Self::handle_ws_message(
                                &key,
                                message,
                                &mut runtime_state,
                                &mut logical_subscriptions,
                                &subscribers_by_key,
                            );

                            if !stale.is_empty() {
                                let deactivated = Self::remove_subscriptions(
                                    &stale,
                                    &mut runtime_state,
                                    &mut logical_subscriptions,
                                    &mut subscribers_by_key,
                                    &mut dependency_refcounts,
                                );

                                for key in deactivated {
                                    Self::close_dependency(&key, &mut ws_handles, &mut ws_streams);
                                }
                            }

                            if spot_collaterals_changed {
                                for key in Self::add_spot_collateral_dependencies(
                                    &runtime_state.metadata,
                                    &mut logical_subscriptions,
                                    &mut subscribers_by_key,
                                    &mut dependency_refcounts,
                                ) {
                                    if let Err(e) = Self::open_dependency(
                                        &ws_client,
                                        &key,
                                        &mut ws_handles,
                                        &mut ws_streams,
                                    ) {
                                        warn!("Failed to open subscription {:?}: {:?}", key, e);
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    async fn wait_with_command_processing(
        delay: Duration,
        cmd_rx: &mut mpsc::UnboundedReceiver<ClientCommand>,
        runtime_state: &mut RuntimeState,
        logical_subscriptions: &mut HashMap<ClientSubscriptionId, LogicalSubscription>,
        subscribers_by_key: &mut HashMap<SubscriptionKey, HashSet<ClientSubscriptionId>>,
        dependency_refcounts: &mut HashMap<SubscriptionKey, usize>,
        next_subscription_id: &mut ClientSubscriptionId,
    ) -> bool {
        let sleep = tokio::time::sleep(delay);
        tokio::pin!(sleep);

        loop {
            tokio::select! {
                _ = &mut sleep => {
                    return true;
                }
                cmd = cmd_rx.recv() => {
                    if !Self::handle_command_offline(
                        cmd,
                        runtime_state,
                        logical_subscriptions,
                        subscribers_by_key,
                        dependency_refcounts,
                        next_subscription_id,
                    ) {
                        return false;
                    }
                }
            }
        }
    }

    fn handle_command_offline(
        cmd: Option<ClientCommand>,
        runtime_state: &mut RuntimeState,
        logical_subscriptions: &mut HashMap<ClientSubscriptionId, LogicalSubscription>,
        subscribers_by_key: &mut HashMap<SubscriptionKey, HashSet<ClientSubscriptionId>>,
        dependency_refcounts: &mut HashMap<SubscriptionKey, usize>,
        next_subscription_id: &mut ClientSubscriptionId,
    ) -> bool {
        match cmd {
            Some(ClientCommand::Subscribe {
                subscription,
                response_tx,
            }) => {
                let result = Self::register_subscription(
                    subscription,
                    runtime_state,
                    logical_subscriptions,
                    subscribers_by_key,
                    dependency_refcounts,
                    next_subscription_id,
                )
                .map(|(id, rx, _)| (id, rx));
                let _ = response_tx.send(result);
                true
            }
            Some(ClientCommand::Unsubscribe { subscription_id }) => {
                let _ = Self::remove_subscription(
                    subscription_id,
                    runtime_state,
                    logical_subscriptions,
                    subscribers_by_key,
                    dependency_refcounts,
                );
                true
            }
            Some(ClientCommand::Shutdown) | None => false,
        }
    }

    fn handle_command_connected(
        cmd: Option<ClientCommand>,
        runtime_state: &mut RuntimeState,
        ws_client: &PhoenixWSClient,
        ws_handles: &mut HashMap<SubscriptionKey, SubscriptionHandle>,
        ws_streams: &mut StreamMap<SubscriptionKey, BoxStream<'static, ServerMessage>>,
        logical_subscriptions: &mut HashMap<ClientSubscriptionId, LogicalSubscription>,
        subscribers_by_key: &mut HashMap<SubscriptionKey, HashSet<ClientSubscriptionId>>,
        dependency_refcounts: &mut HashMap<SubscriptionKey, usize>,
        next_subscription_id: &mut ClientSubscriptionId,
    ) -> bool {
        match cmd {
            Some(ClientCommand::Subscribe {
                subscription,
                response_tx,
            }) => {
                let result = match Self::register_subscription(
                    subscription,
                    runtime_state,
                    logical_subscriptions,
                    subscribers_by_key,
                    dependency_refcounts,
                    next_subscription_id,
                ) {
                    Ok((id, rx, activated_keys)) => {
                        for key in &activated_keys {
                            if let Err(e) =
                                Self::open_dependency(ws_client, key, ws_handles, ws_streams)
                            {
                                warn!("Failed to open subscription {:?}: {:?}", key, e);
                            }
                        }
                        Ok((id, rx))
                    }
                    Err(e) => Err(e),
                };

                let _ = response_tx.send(result);
                true
            }
            Some(ClientCommand::Unsubscribe { subscription_id }) => {
                let deactivated = Self::remove_subscription(
                    subscription_id,
                    runtime_state,
                    logical_subscriptions,
                    subscribers_by_key,
                    dependency_refcounts,
                );

                for key in deactivated {
                    Self::close_dependency(&key, ws_handles, ws_streams);
                }

                true
            }
            Some(ClientCommand::Shutdown) | None => false,
        }
    }

    fn register_subscription(
        subscription: PhoenixSubscription,
        runtime_state: &RuntimeState,
        logical_subscriptions: &mut HashMap<ClientSubscriptionId, LogicalSubscription>,
        subscribers_by_key: &mut HashMap<SubscriptionKey, HashSet<ClientSubscriptionId>>,
        dependency_refcounts: &mut HashMap<SubscriptionKey, usize>,
        next_subscription_id: &mut ClientSubscriptionId,
    ) -> Result<
        (
            ClientSubscriptionId,
            mpsc::UnboundedReceiver<PhoenixClientEvent>,
            Vec<SubscriptionKey>,
        ),
        PhoenixClientError,
    > {
        let dependencies = Self::resolve_dependencies(&subscription, &runtime_state.metadata);
        let (event_tx, event_rx) = mpsc::unbounded_channel();

        let subscription_id = *next_subscription_id;
        *next_subscription_id = next_subscription_id.saturating_add(1);

        let mut activated = Vec::new();

        for key in &dependencies {
            subscribers_by_key
                .entry(key.clone())
                .or_default()
                .insert(subscription_id);

            let count = dependency_refcounts.entry(key.clone()).or_insert(0);
            *count += 1;
            if *count == 1 {
                activated.push(key.clone());
            }
        }

        logical_subscriptions.insert(
            subscription_id,
            LogicalSubscription {
                subscription,
                dependencies,
                event_tx,
            },
        );

        Ok((subscription_id, event_rx, activated))
    }

    fn remove_subscriptions(
        subscription_ids: &[ClientSubscriptionId],
        runtime_state: &mut RuntimeState,
        logical_subscriptions: &mut HashMap<ClientSubscriptionId, LogicalSubscription>,
        subscribers_by_key: &mut HashMap<SubscriptionKey, HashSet<ClientSubscriptionId>>,
        dependency_refcounts: &mut HashMap<SubscriptionKey, usize>,
    ) -> Vec<SubscriptionKey> {
        let mut deactivated = HashSet::new();
        for subscription_id in subscription_ids {
            for key in Self::remove_subscription(
                *subscription_id,
                runtime_state,
                logical_subscriptions,
                subscribers_by_key,
                dependency_refcounts,
            ) {
                deactivated.insert(key);
            }
        }
        deactivated.into_iter().collect()
    }

    fn remove_subscription(
        subscription_id: ClientSubscriptionId,
        runtime_state: &mut RuntimeState,
        logical_subscriptions: &mut HashMap<ClientSubscriptionId, LogicalSubscription>,
        subscribers_by_key: &mut HashMap<SubscriptionKey, HashSet<ClientSubscriptionId>>,
        dependency_refcounts: &mut HashMap<SubscriptionKey, usize>,
    ) -> Vec<SubscriptionKey> {
        let mut deactivated = Vec::new();

        let Some(logical) = logical_subscriptions.remove(&subscription_id) else {
            return deactivated;
        };

        for key in logical.dependencies {
            if let Some(ids) = subscribers_by_key.get_mut(&key) {
                ids.remove(&subscription_id);
                if ids.is_empty() {
                    subscribers_by_key.remove(&key);
                }
            }

            if let Some(count) = dependency_refcounts.get_mut(&key) {
                if *count > 1 {
                    *count -= 1;
                } else {
                    dependency_refcounts.remove(&key);
                    // A later subscription must start from its own snapshot,
                    // not this one's last balances.
                    runtime_state.traders.remove(&key);
                    deactivated.push(key);
                }
            }
        }

        deactivated
    }

    fn resolve_dependencies(
        subscription: &PhoenixSubscription,
        metadata: &PhoenixMetadata,
    ) -> HashSet<SubscriptionKey> {
        let mut dependencies = HashSet::new();

        match subscription {
            PhoenixSubscription::Key(key) => {
                dependencies.insert(key.clone());
            }
            PhoenixSubscription::Market {
                symbol,
                candle_timeframes,
                include_trades,
            } => {
                let symbol = metadata
                    .get_market(symbol)
                    .map(|market| market.symbol.clone())
                    .unwrap_or_else(|| symbol.clone());

                dependencies.insert(SubscriptionKey::market(symbol.clone()));
                dependencies.insert(SubscriptionKey::l2_book(symbol.clone()));
                dependencies.insert(SubscriptionKey::funding_rate(symbol.clone()));

                for timeframe in candle_timeframes {
                    dependencies.insert(SubscriptionKey::candles(symbol.clone(), *timeframe));
                }

                if *include_trades {
                    dependencies.insert(SubscriptionKey::trades(symbol));
                }
            }
            PhoenixSubscription::TraderMargin {
                authority,
                trader_pda_index,
                market_symbols,
                ..
            } => {
                dependencies.insert(SubscriptionKey::trader(authority, *trader_pda_index));
                dependencies.insert(SubscriptionKey::exchange());
                dependencies.insert(SubscriptionKey::spot_collateral_stats());

                if market_symbols.is_empty() {
                    for symbol in metadata.exchange().markets.keys() {
                        dependencies.insert(SubscriptionKey::market(symbol.clone()));
                    }
                } else {
                    for symbol in market_symbols {
                        let symbol = metadata
                            .get_market(symbol)
                            .map(|market| market.symbol.clone())
                            .unwrap_or_else(|| symbol.clone());
                        dependencies.insert(SubscriptionKey::market(symbol));
                    }
                }

                for symbol in metadata.collateral_pricing_symbols() {
                    dependencies.insert(SubscriptionKey::market(symbol.to_string()));
                }
            }
            PhoenixSubscription::AllSubaccountsMargin {
                authority,
                trader_pda_index,
            } => {
                dependencies.insert(SubscriptionKey::trader(authority, *trader_pda_index));
                dependencies.insert(SubscriptionKey::exchange());
                dependencies.insert(SubscriptionKey::spot_collateral_stats());
                // All markets: positions, orders and perp-priced spot
                // collateral can reference any market.
                dependencies.insert(SubscriptionKey::market_stats_v2(None));
            }
        }

        dependencies
    }

    /// Add dependencies introduced by live metadata without churning existing
    /// streams. Spot collateral activation can require a pricing market that
    /// was not part of a margin subscription at startup.
    fn add_spot_collateral_dependencies(
        metadata: &PhoenixMetadata,
        logical_subscriptions: &mut HashMap<ClientSubscriptionId, LogicalSubscription>,
        subscribers_by_key: &mut HashMap<SubscriptionKey, HashSet<ClientSubscriptionId>>,
        dependency_refcounts: &mut HashMap<SubscriptionKey, usize>,
    ) -> Vec<SubscriptionKey> {
        let pricing_dependencies = metadata
            .collateral_pricing_symbols()
            .map(|symbol| SubscriptionKey::market(symbol.to_string()))
            .collect::<Vec<_>>();
        let mut activated = Vec::new();

        for (subscription_id, logical) in logical_subscriptions.iter_mut() {
            if !matches!(
                logical.subscription,
                PhoenixSubscription::TraderMargin { .. }
            ) {
                continue;
            }

            for key in &pricing_dependencies {
                if !logical.dependencies.insert(key.clone()) {
                    continue;
                }
                subscribers_by_key
                    .entry(key.clone())
                    .or_default()
                    .insert(*subscription_id);
                let count = dependency_refcounts.entry(key.clone()).or_default();
                *count += 1;
                if *count == 1 {
                    activated.push(key.clone());
                }
            }
        }

        activated
    }

    fn open_dependency(
        ws_client: &PhoenixWSClient,
        key: &SubscriptionKey,
        ws_handles: &mut HashMap<SubscriptionKey, SubscriptionHandle>,
        ws_streams: &mut StreamMap<SubscriptionKey, BoxStream<'static, ServerMessage>>,
    ) -> Result<(), PhoenixWsError> {
        if ws_handles.contains_key(key) {
            return Ok(());
        }

        match key {
            SubscriptionKey::AllMids => {
                let (rx, handle) = ws_client.subscribe_to_all_mids()?;
                ws_handles.insert(key.clone(), handle);
                ws_streams.insert(
                    key.clone(),
                    UnboundedReceiverStream::new(rx)
                        .map(ServerMessage::AllMids)
                        .boxed(),
                );
            }
            SubscriptionKey::FundingRate { symbol } => {
                let (rx, handle) = ws_client.subscribe_to_funding_rate(symbol.clone())?;
                ws_handles.insert(key.clone(), handle);
                ws_streams.insert(
                    key.clone(),
                    UnboundedReceiverStream::new(rx)
                        .map(ServerMessage::FundingRate)
                        .boxed(),
                );
            }
            SubscriptionKey::Orderbook {
                symbol,
                bypass_execution_band,
            } => {
                let (rx, handle) = ws_client
                    .subscribe_to_orderbook_channel(symbol.clone(), *bypass_execution_band)?;
                ws_handles.insert(key.clone(), handle);
                ws_streams.insert(
                    key.clone(),
                    UnboundedReceiverStream::new(rx)
                        .map(ServerMessage::Orderbook)
                        .boxed(),
                );
            }
            SubscriptionKey::L2Book {
                symbol,
                bypass_execution_band,
            } => {
                let (rx, handle) = ws_client
                    .subscribe_to_l2_book_with_options(symbol.clone(), *bypass_execution_band)?;
                ws_handles.insert(key.clone(), handle);
                ws_streams.insert(
                    key.clone(),
                    UnboundedReceiverStream::new(rx)
                        .map(ServerMessage::L2Book)
                        .boxed(),
                );
            }
            SubscriptionKey::MarkPrice { symbol } => {
                let (rx, handle) = ws_client.subscribe_to_mark_price(symbol.clone())?;
                ws_handles.insert(key.clone(), handle);
                ws_streams.insert(
                    key.clone(),
                    UnboundedReceiverStream::new(rx)
                        .map(ServerMessage::MarkPrice)
                        .boxed(),
                );
            }
            SubscriptionKey::Fills { symbol } => {
                let (rx, handle) = ws_client.subscribe_to_fills(symbol.clone())?;
                ws_handles.insert(key.clone(), handle);
                ws_streams.insert(
                    key.clone(),
                    UnboundedReceiverStream::new(rx)
                        .map(ServerMessage::Fills)
                        .boxed(),
                );
            }
            SubscriptionKey::TraderState {
                authority,
                trader_pda_index,
            } => {
                let authority = match authority.parse::<Pubkey>() {
                    Ok(authority) => authority,
                    Err(e) => {
                        warn!(
                            "Invalid trader authority in subscription key {}: {}",
                            authority, e
                        );
                        return Ok(());
                    }
                };

                let (rx, handle) =
                    ws_client.subscribe_to_trader_state_with_pda(&authority, *trader_pda_index)?;

                ws_handles.insert(key.clone(), handle);
                ws_streams.insert(
                    key.clone(),
                    UnboundedReceiverStream::new(rx)
                        .map(ServerMessage::TraderState)
                        .boxed(),
                );
            }
            SubscriptionKey::Market { symbol } => {
                let (rx, handle) = ws_client.subscribe_to_market(symbol.clone())?;
                ws_handles.insert(key.clone(), handle);
                ws_streams.insert(
                    key.clone(),
                    UnboundedReceiverStream::new(rx)
                        .map(ServerMessage::Market)
                        .boxed(),
                );
            }
            SubscriptionKey::MarketStatsV2 { symbols } => {
                let (rx, handle) = ws_client.subscribe_to_market_stats_v2(symbols.clone())?;
                ws_handles.insert(key.clone(), handle);
                ws_streams.insert(
                    key.clone(),
                    UnboundedReceiverStream::new(rx)
                        .map(ServerMessage::MarketStatsV2)
                        .boxed(),
                );
            }
            SubscriptionKey::SpotCollateralStats => {
                let (rx, handle) = ws_client.subscribe_to_spot_collateral_stats()?;
                ws_handles.insert(key.clone(), handle);
                ws_streams.insert(
                    key.clone(),
                    UnboundedReceiverStream::new(rx)
                        .map(ServerMessage::SpotCollateralStats)
                        .boxed(),
                );
            }
            SubscriptionKey::Trades { symbol } => {
                let (rx, handle) = ws_client.subscribe_to_trades(symbol.clone())?;
                ws_handles.insert(key.clone(), handle);
                ws_streams.insert(
                    key.clone(),
                    UnboundedReceiverStream::new(rx)
                        .map(ServerMessage::Trades)
                        .boxed(),
                );
            }
            SubscriptionKey::Candles { symbol, timeframe } => {
                let (rx, handle) = ws_client.subscribe_to_candles(symbol.clone(), *timeframe)?;
                ws_handles.insert(key.clone(), handle);
                ws_streams.insert(
                    key.clone(),
                    UnboundedReceiverStream::new(rx)
                        .map(ServerMessage::Candles)
                        .boxed(),
                );
            }
            SubscriptionKey::Exchange => {
                let (rx, handle) = ws_client.subscribe_to_exchange()?;
                ws_handles.insert(key.clone(), handle);
                ws_streams.insert(
                    key.clone(),
                    UnboundedReceiverStream::new(rx)
                        .map(ServerMessage::Exchange)
                        .boxed(),
                );
            }
        }

        Ok(())
    }

    fn close_dependency(
        key: &SubscriptionKey,
        ws_handles: &mut HashMap<SubscriptionKey, SubscriptionHandle>,
        ws_streams: &mut StreamMap<SubscriptionKey, BoxStream<'static, ServerMessage>>,
    ) {
        ws_handles.remove(key);
        ws_streams.remove(key);
    }

    fn handle_ws_message(
        key: &SubscriptionKey,
        message: ServerMessage,
        runtime_state: &mut RuntimeState,
        logical_subscriptions: &mut HashMap<ClientSubscriptionId, LogicalSubscription>,
        subscribers_by_key: &HashMap<SubscriptionKey, HashSet<ClientSubscriptionId>>,
    ) -> (Vec<ClientSubscriptionId>, bool) {
        let mut stale = Vec::new();
        let mut spot_collaterals_changed = false;

        match message {
            ServerMessage::Market(update) => {
                let symbol = update.symbol.clone();
                let prev_market = runtime_state.markets.get(&symbol).cloned();

                let market = runtime_state
                    .markets
                    .entry(symbol.clone())
                    .or_insert_with(|| Market::from_symbol(symbol.clone()));
                market.apply_market_stats_update(&update);

                if let Err(e) = runtime_state.metadata.apply_market_stats(&update) {
                    warn!("Failed to apply market stats for {}: {}", symbol, e);
                } else if update.cumulative_funding_quote_lots_per_base_lot.is_some() {
                    runtime_state.anchor_trader_funding();
                }

                stale.extend(Self::dispatch_raw_event(
                    key,
                    PhoenixClientEvent::MarketUpdate {
                        symbol,
                        prev_market,
                        update: update.clone(),
                    },
                    logical_subscriptions,
                    subscribers_by_key,
                ));

                stale.extend(Self::dispatch_margin_events(
                    key,
                    MarginTrigger::Market(update),
                    None,
                    runtime_state,
                    logical_subscriptions,
                    subscribers_by_key,
                ));
            }
            ServerMessage::MarketStatsV2(update) => {
                let applied = runtime_state.metadata.apply_market_stats_v2(&update);
                stale.extend(Self::dispatch_raw_event(
                    key,
                    PhoenixClientEvent::MarketStatsV2Update {
                        update: update.clone(),
                    },
                    logical_subscriptions,
                    subscribers_by_key,
                ));
                if applied {
                    runtime_state.anchor_trader_funding();
                    stale.extend(Self::dispatch_margin_events(
                        key,
                        MarginTrigger::MarketStatsV2(update),
                        None,
                        runtime_state,
                        logical_subscriptions,
                        subscribers_by_key,
                    ));
                }
            }
            ServerMessage::SpotCollateralStats(update) => {
                let changed = runtime_state.metadata.apply_spot_collateral_stats(&update);
                stale.extend(Self::dispatch_raw_event(
                    key,
                    PhoenixClientEvent::SpotCollateralStatsUpdate { update },
                    logical_subscriptions,
                    subscribers_by_key,
                ));
                if changed {
                    stale.extend(Self::dispatch_margin_events(
                        key,
                        MarginTrigger::SpotCollateralsUpdated,
                        None,
                        runtime_state,
                        logical_subscriptions,
                        subscribers_by_key,
                    ));
                }
            }
            ServerMessage::MarkPrice(update) => {
                stale.extend(Self::dispatch_raw_event(
                    key,
                    PhoenixClientEvent::MarkPriceUpdate { update },
                    logical_subscriptions,
                    subscribers_by_key,
                ));
            }
            ServerMessage::Fills(update) => {
                stale.extend(Self::dispatch_raw_event(
                    key,
                    PhoenixClientEvent::FillsUpdate { update },
                    logical_subscriptions,
                    subscribers_by_key,
                ));
            }
            ServerMessage::L2Book(update) => {
                let symbol = update.coin.clone();
                let prev_market = runtime_state.markets.get(&symbol).cloned();

                let market = runtime_state
                    .markets
                    .entry(symbol.clone())
                    .or_insert_with(|| Market::from_symbol(symbol.clone()));
                market.apply_l2_book_message(&update);

                stale.extend(Self::dispatch_raw_event(
                    key,
                    PhoenixClientEvent::L2BookUpdate {
                        symbol,
                        prev_market,
                        update,
                    },
                    logical_subscriptions,
                    subscribers_by_key,
                ));
            }
            #[allow(deprecated)]
            ServerMessage::Orderbook(update) => {
                let symbol = update.symbol.clone();
                let prev_market = runtime_state.markets.get(&symbol).cloned();

                let market = runtime_state
                    .markets
                    .entry(symbol.clone())
                    .or_insert_with(|| Market::from_symbol(symbol.clone()));
                market.apply_l2_book_update(&update);

                stale.extend(Self::dispatch_raw_event(
                    key,
                    PhoenixClientEvent::OrderbookUpdate {
                        symbol,
                        prev_market,
                        update,
                    },
                    logical_subscriptions,
                    subscribers_by_key,
                ));
            }
            ServerMessage::TraderState(update) => {
                let trader_key = match key {
                    SubscriptionKey::TraderState {
                        authority,
                        trader_pda_index,
                    } => {
                        let authority_pubkey = match authority.parse::<Pubkey>() {
                            Ok(authority) => authority,
                            Err(e) => {
                                warn!("Invalid trader authority {}: {}", authority, e);
                                return (stale, spot_collaterals_changed);
                            }
                        };
                        SubscriptionKey::trader(&authority_pubkey, *trader_pda_index)
                    }
                    _ => {
                        warn!("Received trader message for non-trader key: {:?}", key);
                        return (stale, spot_collaterals_changed);
                    }
                };

                let prev_trader = runtime_state.traders.get(&trader_key).cloned();

                let (authority, pda_index) = match &trader_key {
                    SubscriptionKey::TraderState {
                        authority,
                        trader_pda_index,
                    } => (authority, *trader_pda_index),
                    _ => unreachable!(),
                };

                let authority_pubkey = match authority.parse::<Pubkey>() {
                    Ok(authority) => authority,
                    Err(e) => {
                        warn!("Invalid trader authority {}: {}", authority, e);
                        return (stale, spot_collaterals_changed);
                    }
                };

                // Trader state starts from a snapshot; a delta without one
                // would publish partial balances as the trader's state.
                if prev_trader.is_none()
                    && !matches!(update.content, TraderStatePayload::Snapshot(_))
                {
                    debug!("Ignoring trader delta before the first snapshot");
                    return (stale, spot_collaterals_changed);
                }
                let trader = runtime_state
                    .traders
                    .entry(trader_key.clone())
                    .or_insert_with(|| {
                        Trader::new(TraderKey::from_authority_with_idx(
                            authority_pubkey,
                            pda_index,
                            0,
                        ))
                    });
                trader.apply_update(&update);
                trader.anchor_funding(&runtime_state.metadata);

                stale.extend(Self::dispatch_raw_event(
                    &trader_key,
                    PhoenixClientEvent::TraderUpdate {
                        key: trader_key.clone(),
                        prev_trader: prev_trader.clone(),
                        update: update.clone(),
                    },
                    logical_subscriptions,
                    subscribers_by_key,
                ));

                stale.extend(Self::dispatch_margin_events(
                    &trader_key,
                    MarginTrigger::Trader(update),
                    prev_trader,
                    runtime_state,
                    logical_subscriptions,
                    subscribers_by_key,
                ));
            }
            ServerMessage::AllMids(update) => {
                let prev_mids = runtime_state.mids.clone();
                runtime_state.mids = update.mids.clone();

                stale.extend(Self::dispatch_raw_event(
                    key,
                    PhoenixClientEvent::MidsUpdate { prev_mids, update },
                    logical_subscriptions,
                    subscribers_by_key,
                ));
            }
            ServerMessage::FundingRate(update) => {
                let symbol = update.symbol.clone();
                let prev_funding_rate = runtime_state
                    .funding_rates
                    .insert(symbol.clone(), update.clone());

                stale.extend(Self::dispatch_raw_event(
                    key,
                    PhoenixClientEvent::FundingRateUpdate {
                        symbol,
                        prev_funding_rate,
                        update,
                    },
                    logical_subscriptions,
                    subscribers_by_key,
                ));
            }
            ServerMessage::Candles(update) => {
                let (symbol, timeframe) = match key {
                    SubscriptionKey::Candles { symbol, timeframe } => (symbol.clone(), *timeframe),
                    _ => {
                        warn!("Received candle message for non-candle key: {:?}", key);
                        return (stale, spot_collaterals_changed);
                    }
                };

                let prev_candle = runtime_state
                    .candles
                    .insert((symbol.clone(), timeframe), update.clone());

                stale.extend(Self::dispatch_raw_event(
                    key,
                    PhoenixClientEvent::CandleUpdate {
                        symbol,
                        timeframe,
                        prev_candle,
                        update,
                    },
                    logical_subscriptions,
                    subscribers_by_key,
                ));
            }
            ServerMessage::Trades(update) => {
                let symbol = update.symbol.clone();
                let prev_trades = runtime_state.trades.insert(symbol.clone(), update.clone());

                stale.extend(Self::dispatch_raw_event(
                    key,
                    PhoenixClientEvent::TradesUpdate {
                        symbol,
                        prev_trades,
                        update,
                    },
                    logical_subscriptions,
                    subscribers_by_key,
                ));
            }
            ServerMessage::Exchange(message) => {
                match runtime_state.metadata.apply_exchange_message(message) {
                    Ok(true) => {
                        spot_collaterals_changed = true;
                        stale.extend(Self::dispatch_margin_events(
                            key,
                            MarginTrigger::SpotCollateralsUpdated,
                            None,
                            runtime_state,
                            logical_subscriptions,
                            subscribers_by_key,
                        ));
                    }
                    Ok(false) => {}
                    Err(error) => {
                        warn!("Failed to apply spot collateral update: {}", error);
                    }
                }
            }
            ServerMessage::Error(_)
            | ServerMessage::SubscriptionStatus(_)
            | ServerMessage::Other => {}
        }

        (stale, spot_collaterals_changed)
    }

    fn dispatch_raw_event(
        key: &SubscriptionKey,
        event: PhoenixClientEvent,
        logical_subscriptions: &mut HashMap<ClientSubscriptionId, LogicalSubscription>,
        subscribers_by_key: &HashMap<SubscriptionKey, HashSet<ClientSubscriptionId>>,
    ) -> Vec<ClientSubscriptionId> {
        let mut stale = Vec::new();

        let Some(subscription_ids) = subscribers_by_key.get(key) else {
            return stale;
        };

        for subscription_id in subscription_ids {
            let Some(logical) = logical_subscriptions.get(subscription_id) else {
                continue;
            };

            if matches!(
                logical.subscription,
                PhoenixSubscription::TraderMargin { .. }
                    | PhoenixSubscription::AllSubaccountsMargin { .. }
            ) {
                continue;
            }

            if logical.event_tx.send(event.clone()).is_err() {
                stale.push(*subscription_id);
            }
        }

        stale
    }

    fn dispatch_margin_events(
        trigger_key: &SubscriptionKey,
        trigger: MarginTrigger,
        prev_trader: Option<Trader>,
        runtime_state: &RuntimeState,
        logical_subscriptions: &mut HashMap<ClientSubscriptionId, LogicalSubscription>,
        subscribers_by_key: &HashMap<SubscriptionKey, HashSet<ClientSubscriptionId>>,
    ) -> Vec<ClientSubscriptionId> {
        let mut stale = Vec::new();

        let Some(subscription_ids) = subscribers_by_key.get(trigger_key) else {
            return stale;
        };

        for subscription_id in subscription_ids {
            let Some(logical) = logical_subscriptions.get(subscription_id) else {
                continue;
            };

            let (authority, trader_pda_index, subaccount_index) = match &logical.subscription {
                PhoenixSubscription::TraderMargin {
                    authority,
                    trader_pda_index,
                    subaccount_index,
                    ..
                } => (authority, trader_pda_index, subaccount_index),
                PhoenixSubscription::AllSubaccountsMargin {
                    authority,
                    trader_pda_index,
                } => {
                    let trader_key = SubscriptionKey::trader(authority, *trader_pda_index);
                    // Nothing to report until the first trader snapshot.
                    let Some(trader) = runtime_state.traders.get(&trader_key) else {
                        continue;
                    };
                    let event = PhoenixClientEvent::SubaccountMarginsUpdate {
                        trader_key,
                        trigger: trigger.clone(),
                        margins: Self::compute_subaccount_margins(trader, &runtime_state.metadata),
                        trader: trader.clone(),
                        metadata: runtime_state.metadata.clone(),
                    };
                    if logical.event_tx.send(event).is_err() {
                        stale.push(*subscription_id);
                    }
                    continue;
                }
                _ => continue,
            };

            let trader_key = SubscriptionKey::trader(authority, *trader_pda_index);
            let margin = runtime_state
                .traders
                .get(&trader_key)
                .and_then(|trader| {
                    trader.subaccount_portfolio(*subaccount_index, &runtime_state.metadata)
                })
                .and_then(|portfolio| portfolio.compute_margin(&runtime_state.metadata).ok());

            let event = PhoenixClientEvent::MarginUpdate {
                trader_key,
                trigger: trigger.clone(),
                margin,
                metadata: runtime_state.metadata.clone(),
                prev_trader: prev_trader.clone(),
            };

            if logical.event_tx.send(event).is_err() {
                stale.push(*subscription_id);
            }
        }

        stale
    }

    /// Margin for every subaccount of `trader`, omitting subaccounts whose
    /// margin cannot be computed from `metadata` yet.
    fn compute_subaccount_margins(
        trader: &Trader,
        metadata: &PhoenixMetadata,
    ) -> BTreeMap<u8, TraderPortfolioMargin> {
        trader
            .subaccounts
            .keys()
            .filter_map(|index| {
                trader
                    .subaccount_portfolio(*index, metadata)?
                    .compute_margin(metadata)
                    .ok()
                    .map(|margin| (*index, margin))
            })
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use phoenix_rise_math::{
        CollateralSwap, CollateralSwapAsset, CollateralSwapProjectionError, SignedQuoteLots,
        project_collateral_swap,
    };
    use phoenix_rise_types::exchange_ws::ExchangeWsLeverageTier;
    use phoenix_rise_types::prelude::{MarketStatsV2Data, MarketStatsV2Update};
    use serde_json::json;

    use super::*;

    fn metadata() -> PhoenixMetadata {
        let mut snapshot = crate::exchange_cache::tests::build_snapshot(1, 0);
        snapshot.markets[0].leverage_tiers = [(20, 1_000), (10, 2_000), (5, 3_000), (2, 4_000)]
            .into_iter()
            .map(|(max_leverage, size)| ExchangeWsLeverageTier {
                max_leverage,
                max_size_base_lots: size.into(),
                limit_order_risk_factor: 5_000,
            })
            .collect();
        PhoenixMetadata::from_exchange_snapshot(&snapshot).unwrap()
    }

    fn trader_snapshot(authority: &Pubkey) -> ServerMessage {
        let subaccount = |index: u8, collateral: &str| json!({"subaccountIndex": index, "sequence": 1, "collateral": collateral});
        trader_snapshot_with(
            authority,
            vec![subaccount(0, "100000000"), subaccount(3, "50000000")],
        )
    }

    fn trader_snapshot_with(
        authority: &Pubkey,
        subaccounts: Vec<serde_json::Value>,
    ) -> ServerMessage {
        ServerMessage::TraderState(
            serde_json::from_value(json!({
                "authority": authority.to_string(), "traderPdaIndex": 0, "slot": 10,
                "messageType": "snapshot", "version": 1,
                "capabilities": {"flags": 63, "state": "active", "capabilities": {
                    "placeLimitOrder": {"immediate": true},
                    "placeMarketOrder": {"immediate": true},
                    "riskIncreasingTrade": {"immediate": true},
                    "riskReducingTrade": {"immediate": true},
                    "depositCollateral": {"immediate": true},
                    "withdrawCollateral": {"immediate": true}
                }},
                "makerFeeOverrideMultiplier": 1.0, "takerFeeOverrideMultiplier": 1.0,
                "subaccounts": subaccounts,
            }))
            .unwrap(),
        )
    }

    /// Cross subaccount holding `base_lots` of SOL-PERP with `unsettled`
    /// funding and the given resting orders.
    fn sol_long_subaccount(
        base_lots: i64,
        unsettled: i64,
        orders: Vec<serde_json::Value>,
    ) -> serde_json::Value {
        let mut subaccount = json!({
            "subaccountIndex": 0, "sequence": 1, "collateral": "100000000",
            "positions": [{
                "symbol": "SOL-PERP",
                "positionSequenceNumber": "1",
                "basePositionLots": base_lots.to_string(),
                "entryPriceTicks": "1500",
                "entryPriceUsd": "150",
                "virtualQuotePositionLots": (-150_000 * base_lots).to_string(),
                "unsettledFundingQuoteLots": unsettled.to_string(),
                "accumulatedFundingQuoteLots": "0",
            }],
        });
        if !orders.is_empty() {
            subaccount["orders"] = json!([{"symbol": "SOL-PERP", "orders": orders}]);
        }
        subaccount
    }

    fn sol_order(side: &str, base_lots: u64) -> serde_json::Value {
        json!({
            "orderSequenceNumber": "7", "side": side, "orderType": "limit",
            // At the 150 USD mark, so neither side reserves a fill loss.
            "priceTicks": "1500", "priceUsd": "150",
            "sizeRemainingLots": base_lots.to_string(),
            "initialSizeLots": base_lots.to_string(),
            "reduceOnly": false, "status": "open",
        })
    }

    fn market_stats_v2_with_funding(cumulative_funding: &str) -> ServerMessage {
        let ServerMessage::MarketStatsV2(mut update) = market_stats_v2() else {
            unreachable!();
        };
        update.stats[0].cumulative_funding_quote_lots_per_base_lot =
            Some(cumulative_funding.to_string());
        ServerMessage::MarketStatsV2(update)
    }

    struct MarginHarness {
        authority: Pubkey,
        runtime_state: RuntimeState,
        logical_subscriptions: HashMap<ClientSubscriptionId, LogicalSubscription>,
        subscribers_by_key: HashMap<SubscriptionKey, HashSet<ClientSubscriptionId>>,
        dependency_refcounts: HashMap<SubscriptionKey, usize>,
        next_subscription_id: ClientSubscriptionId,
    }

    impl MarginHarness {
        fn new() -> Self {
            Self {
                authority: Pubkey::new_unique(),
                runtime_state: RuntimeState::new(metadata()),
                logical_subscriptions: HashMap::new(),
                subscribers_by_key: HashMap::new(),
                dependency_refcounts: HashMap::new(),
                next_subscription_id: 1,
            }
        }

        fn subscribe(
            &mut self,
        ) -> (
            ClientSubscriptionId,
            mpsc::UnboundedReceiver<PhoenixClientEvent>,
        ) {
            let (id, rx, _) = PhoenixClient::register_subscription(
                PhoenixSubscription::all_subaccounts_margin(self.authority, 0),
                &self.runtime_state,
                &mut self.logical_subscriptions,
                &mut self.subscribers_by_key,
                &mut self.dependency_refcounts,
                &mut self.next_subscription_id,
            )
            .unwrap();
            (id, rx)
        }

        fn unsubscribe(&mut self, id: ClientSubscriptionId) {
            PhoenixClient::remove_subscription(
                id,
                &mut self.runtime_state,
                &mut self.logical_subscriptions,
                &mut self.subscribers_by_key,
                &mut self.dependency_refcounts,
            );
        }

        fn deliver_trader(&mut self, message: ServerMessage) {
            PhoenixClient::handle_ws_message(
                &SubscriptionKey::trader(&self.authority, 0),
                message,
                &mut self.runtime_state,
                &mut self.logical_subscriptions,
                &self.subscribers_by_key,
            );
        }

        fn deliver_stats(&mut self, message: ServerMessage) {
            PhoenixClient::handle_ws_message(
                &SubscriptionKey::market_stats_v2(None),
                message,
                &mut self.runtime_state,
                &mut self.logical_subscriptions,
                &self.subscribers_by_key,
            );
        }
    }

    fn cross_margin(rx: &mut mpsc::UnboundedReceiver<PhoenixClientEvent>) -> TraderPortfolioMargin {
        let Ok(PhoenixClientEvent::SubaccountMarginsUpdate { mut margins, .. }) = rx.try_recv()
        else {
            panic!("expected a subaccount margins update");
        };
        margins.remove(&0).expect("cross subaccount margin")
    }

    fn market_stats_v2() -> ServerMessage {
        ServerMessage::MarketStatsV2(MarketStatsV2Update {
            symbols: None,
            slot: Some(11),
            slot_index: Some(0),
            stats: vec![MarketStatsV2Data {
                cumulative_funding_quote_lots_per_base_lot: None,
                symbol: "SOL-PERP".to_string(),
                display_name: None,
                timestamp: 0,
                open_interest: 0.0,
                mark_price: 150.0,
                mid_price: None,
                oracle_price: 150.0,
                oracle_price_slot: None,
                mark_price_slot: None,
                prev_day_mark_price: 150.0,
                day_volume_usd: 0.0,
                day_volume_base: 0.0,
                current_funding_rate: 0.0,
                eight_hour_funding_rate: 0.0,
                annualized_funding_rate: 0.0,
            }],
        })
    }

    /// A single-subaccount margin subscription never reported isolated
    /// subaccounts, and batched market stats did not trigger recomputation.
    #[test]
    fn all_subaccounts_margin_reports_every_subaccount_on_trader_and_v2_updates() {
        let authority = Pubkey::new_unique();
        let mut runtime_state = RuntimeState::new(metadata());
        let mut logical_subscriptions = HashMap::new();
        let mut subscribers_by_key = HashMap::new();
        let mut dependency_refcounts = HashMap::new();
        let mut next_subscription_id = 1;
        let (_, mut rx, activated) = PhoenixClient::register_subscription(
            PhoenixSubscription::all_subaccounts_margin(authority, 0),
            &runtime_state,
            &mut logical_subscriptions,
            &mut subscribers_by_key,
            &mut dependency_refcounts,
            &mut next_subscription_id,
        )
        .unwrap();
        assert!(activated.contains(&SubscriptionKey::market_stats_v2(None)));
        assert!(activated.contains(&SubscriptionKey::trader(&authority, 0)));

        // Prices before the first trader snapshot have nothing to report.
        let v2_key = SubscriptionKey::market_stats_v2(None);
        PhoenixClient::handle_ws_message(
            &v2_key,
            market_stats_v2(),
            &mut runtime_state,
            &mut logical_subscriptions,
            &subscribers_by_key,
        );
        assert!(rx.try_recv().is_err());

        PhoenixClient::handle_ws_message(
            &SubscriptionKey::trader(&authority, 0),
            trader_snapshot(&authority),
            &mut runtime_state,
            &mut logical_subscriptions,
            &subscribers_by_key,
        );
        let Ok(PhoenixClientEvent::SubaccountMarginsUpdate {
            margins, trigger, ..
        }) = rx.try_recv()
        else {
            panic!("expected a subaccount margins update");
        };
        assert!(matches!(trigger, MarginTrigger::Trader(_)));
        assert_eq!(margins.keys().copied().collect::<Vec<_>>(), vec![0, 3]);
        assert_eq!(
            margins[&3].quote_lot_collateral,
            SignedQuoteLots::new(50_000_000)
        );
        // Each margin names its own account, not the cross account's
        // defaults.
        assert_eq!(
            (
                margins[&3].authority,
                margins[&3].trader_pda_index,
                margins[&3].trader_subaccount_index
            ),
            (authority, 0, 3)
        );
        assert_eq!(margins[&0].trader_subaccount_index, 0);
        // An isolated subaccount's portfolio must fail the cross-margin
        // requirement for collateral swaps.
        let trader = &runtime_state.traders[&SubscriptionKey::trader(&authority, 0)];
        let swap = CollateralSwap {
            input: CollateralSwapAsset::Quote,
            output: CollateralSwapAsset::Spot {
                asset_index: 0xffff_0000,
            },
            amount_in: 1_000_000,
            min_amount_out: 1,
            unsettled_funding: SignedQuoteLots::ZERO,
            output_trader_max_balance: None,
            output_index_price: None,
        };
        let isolated = trader
            .subaccount_portfolio(3, &runtime_state.metadata)
            .unwrap();
        assert!(matches!(
            project_collateral_swap(
                &isolated,
                &swap,
                runtime_state.metadata.spot_collateral_params()
            ),
            Err(CollateralSwapProjectionError::NotCrossMargin)
        ));
        let cross = trader
            .subaccount_portfolio(0, &runtime_state.metadata)
            .unwrap();
        assert!(!matches!(
            project_collateral_swap(
                &cross,
                &swap,
                runtime_state.metadata.spot_collateral_params()
            ),
            Err(CollateralSwapProjectionError::NotCrossMargin)
        ));
        // Raw trader updates are not forwarded to margin subscriptions.
        assert!(rx.try_recv().is_err());

        PhoenixClient::handle_ws_message(
            &v2_key,
            market_stats_v2(),
            &mut runtime_state,
            &mut logical_subscriptions,
            &subscribers_by_key,
        );
        let Ok(PhoenixClientEvent::SubaccountMarginsUpdate {
            margins, trigger, ..
        }) = rx.try_recv()
        else {
            panic!("expected a subaccount margins update");
        };
        assert!(matches!(trigger, MarginTrigger::MarketStatsV2(_)));
        assert_eq!(margins.len(), 2);
    }

    /// Positions were margined against a zero funding snapshot, so a freshly
    /// settled long showed the market's whole funding accumulator as
    /// unsettled funding.
    #[test]
    fn live_funding_moves_from_the_trader_snapshot_value() {
        let mut harness = MarginHarness::new();
        let (_, mut rx) = harness.subscribe();
        harness.deliver_stats(market_stats_v2_with_funding("-250"));
        harness.deliver_trader(trader_snapshot_with(
            &harness.authority,
            vec![sol_long_subaccount(1, 0, Vec::new())],
        ));
        assert_eq!(
            cross_margin(&mut rx).margin.unsettled_funding,
            SignedQuoteLots::ZERO
        );

        // The accumulator rises by 250 per base lot: the 1-lot long owes 250.
        harness.deliver_stats(market_stats_v2_with_funding("0"));
        assert_eq!(
            cross_margin(&mut rx).margin.unsettled_funding,
            SignedQuoteLots::new(-250)
        );
    }

    #[test]
    fn trader_first_snapshot_anchors_at_first_observed_funding() {
        let mut harness = MarginHarness::new();
        let (_, mut rx) = harness.subscribe();
        harness.deliver_trader(trader_snapshot_with(
            &harness.authority,
            vec![sol_long_subaccount(1, 0, Vec::new())],
        ));
        rx.try_recv().unwrap();
        harness.deliver_stats(market_stats_v2());
        rx.try_recv().unwrap();
        harness.deliver_stats(market_stats_v2_with_funding("-250"));
        assert_eq!(
            cross_margin(&mut rx).margin.unsettled_funding,
            SignedQuoteLots::ZERO
        );
        harness.deliver_stats(market_stats_v2_with_funding("0"));
        let PhoenixClientEvent::SubaccountMarginsUpdate {
            margins,
            trader,
            metadata,
            ..
        } = rx.try_recv().unwrap()
        else {
            panic!("expected a subaccount margins update");
        };
        assert_eq!(
            margins[&0].margin.unsettled_funding,
            SignedQuoteLots::new(-250)
        );
        assert_eq!(
            margins[&0],
            trader
                .subaccount_portfolio(0, &metadata)
                .unwrap()
                .compute_margin(&metadata)
                .unwrap()
        );
    }

    /// The portfolio converter only recognized `"Buy"`, so a wire `"Bid"`
    /// became an ask that reduced a long instead of adding to it.
    #[test]
    fn resting_bid_on_a_long_adds_margin() {
        let mut harness = MarginHarness::new();
        let (_, mut rx) = harness.subscribe();
        harness.deliver_stats(market_stats_v2());
        let mut initial_margin = |side: &str| {
            harness.deliver_trader(trader_snapshot_with(
                &harness.authority,
                vec![sol_long_subaccount(10, 0, vec![sol_order(side, 10)])],
            ));
            cross_margin(&mut rx).margin.initial_margin
        };
        let with_ask = initial_margin("Ask");
        let with_bid = initial_margin("Bid");
        assert!(
            with_bid > with_ask,
            "bid margin {with_bid:?} should exceed reducing ask margin {with_ask:?}"
        );
    }

    /// Removing the last subscriber kept the trader's balances, so a
    /// resubscription reported margin from them on its first market tick,
    /// before its own trader snapshot arrived.
    #[test]
    fn resubscription_waits_for_its_own_trader_snapshot() {
        let mut harness = MarginHarness::new();
        let (id, mut rx) = harness.subscribe();
        harness.deliver_stats(market_stats_v2());
        harness.deliver_trader(trader_snapshot(&harness.authority));
        cross_margin(&mut rx);

        harness.unsubscribe(id);
        let (_, mut rx) = harness.subscribe();
        harness.deliver_stats(market_stats_v2());
        assert!(rx.try_recv().is_err());

        // A delta cannot stand in for the snapshot.
        harness.deliver_trader(ServerMessage::TraderState(
            serde_json::from_value(json!({
                "authority": harness.authority.to_string(), "traderPdaIndex": 0,
                "slot": 12, "messageType": "delta", "version": 1,
                "deltas": [{"subaccountIndex": 0, "sequence": 2, "collateral": "1"}],
            }))
            .unwrap(),
        ));
        assert!(rx.try_recv().is_err());

        harness.deliver_trader(trader_snapshot(&harness.authority));
        assert_eq!(
            cross_margin(&mut rx).quote_lot_collateral,
            SignedQuoteLots::new(100_000_000)
        );
    }
}
