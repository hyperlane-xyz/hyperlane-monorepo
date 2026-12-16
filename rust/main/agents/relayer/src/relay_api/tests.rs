use std::collections::HashMap;
use std::ops::RangeInclusive;
use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;
use axum::body::Body;
use axum::http::{Request, StatusCode};
use hyperlane_base::{
    cache::OptionalCache,
    db::{test_utils, HyperlaneRocksDB},
};
use hyperlane_core::{
    ChainResult, GasPaymentKey, HyperlaneDomain, HyperlaneMessage, Indexed, Indexer,
    InterchainGasPayment, LogMeta, H256, H512, U256,
};
use hyperlane_test::mocks::MockMailboxContract;
use parking_lot::Mutex;
use prometheus::Registry;
use tempfile::TempDir;
use tokio::sync::{mpsc, RwLock};
use tower::ServiceExt;

use crate::msg::db_loader::tests::DummyApplicationOperationVerifier;
use crate::msg::gas_payment::GasPaymentEnforcer;
use crate::msg::message_filters::MessageFilters;
use crate::msg::pending_message::MessageContext;
use crate::msg::QueueOperationBatch;
use crate::relay_api::handlers::{
    RateLimiter, ServerState, TxHashCache, PROCESSOR_CAPACITY_TIMEOUT,
};
use crate::relay_api::metrics::RelayApiMetrics;
use crate::settings::matching_list::MatchingList;
use crate::test_utils::{
    dummy_data::dummy_submission_metrics, mock_base_builder::build_mock_base_builder,
};

// ──────────────────────────────────────────────────────────────────────────────
// Constants used across every test
// ──────────────────────────────────────────────────────────────────────────────

const ORIGIN_ID: u32 = 1;
const DEST_ID: u32 = 2;
const TX_HASH: &str = "0xdeadbeef00000000000000000000000000000000000000000000000000000001";

// ──────────────────────────────────────────────────────────────────────────────
// MockIndexer
// ──────────────────────────────────────────────────────────────────────────────

#[derive(Debug, Clone)]
struct MockIndexer {
    messages: Vec<HyperlaneMessage>,
    is_cctp_v2_result: bool,
    delay: Option<Duration>,
}

impl MockIndexer {
    fn cctp(msg: HyperlaneMessage) -> Self {
        Self {
            messages: vec![msg],
            is_cctp_v2_result: true,
            delay: None,
        }
    }

    fn non_cctp(msg: HyperlaneMessage) -> Self {
        Self {
            messages: vec![msg],
            is_cctp_v2_result: false,
            delay: None,
        }
    }

    fn with_messages(msgs: Vec<HyperlaneMessage>) -> Self {
        Self {
            messages: msgs,
            is_cctp_v2_result: true,
            delay: None,
        }
    }

    fn with_delay(mut self, d: Duration) -> Self {
        self.delay = Some(d);
        self
    }
}

#[async_trait]
impl Indexer<HyperlaneMessage> for MockIndexer {
    fn parse_tx_hash(&self, tx_hash: &str) -> ChainResult<H512> {
        hyperlane_core::parse_evm_hex_tx_hash(tx_hash)
    }

    async fn fetch_logs_in_range(
        &self,
        _range: RangeInclusive<u32>,
    ) -> ChainResult<Vec<(Indexed<HyperlaneMessage>, LogMeta)>> {
        Ok(vec![])
    }

    async fn get_finalized_block_number(&self) -> ChainResult<u32> {
        Ok(0)
    }

    async fn fetch_logs_and_cctp_v2(
        &self,
        _tx_hash: H512,
    ) -> ChainResult<(Vec<(Indexed<HyperlaneMessage>, LogMeta)>, bool)> {
        if let Some(d) = self.delay {
            tokio::time::sleep(d).await;
        }
        let logs = self
            .messages
            .iter()
            .map(|m| (Indexed::new(m.clone()), LogMeta::default()))
            .collect();
        Ok((logs, self.is_cctp_v2_result))
    }
}

// ──────────────────────────────────────────────────────────────────────────────
// MockIgpIndexer
// ──────────────────────────────────────────────────────────────────────────────

#[derive(Debug, Clone)]
struct MockIgpIndexer {
    payments: Vec<(Indexed<InterchainGasPayment>, LogMeta)>,
}

impl MockIgpIndexer {
    fn with_payments(payments: Vec<(Indexed<InterchainGasPayment>, LogMeta)>) -> Self {
        Self { payments }
    }
}

#[async_trait]
impl Indexer<InterchainGasPayment> for MockIgpIndexer {
    fn parse_tx_hash(&self, tx_hash: &str) -> ChainResult<H512> {
        hyperlane_core::parse_evm_hex_tx_hash(tx_hash)
    }

    async fn fetch_logs_in_range(
        &self,
        _range: RangeInclusive<u32>,
    ) -> ChainResult<Vec<(Indexed<InterchainGasPayment>, LogMeta)>> {
        Ok(vec![])
    }

    async fn get_finalized_block_number(&self) -> ChainResult<u32> {
        Ok(0)
    }

    async fn fetch_logs_by_tx_hash(
        &self,
        _tx_hash: H512,
    ) -> ChainResult<Vec<(Indexed<InterchainGasPayment>, LogMeta)>> {
        Ok(self.payments.clone())
    }
}

// ──────────────────────────────────────────────────────────────────────────────
// Test scaffolding
// ──────────────────────────────────────────────────────────────────────────────

fn mock_mailbox() -> MockMailboxContract {
    let mut mock = MockMailboxContract::new();
    mock.expect__default_ism().returning(|| Ok(H256::zero()));
    // recipient_ism is called per-message in the handler with a 500ms timeout;
    // returning an ISM address of zero is sufficient for tests.
    mock.expect__recipient_ism().returning(|_| Ok(H256::zero()));
    mock
}

fn test_msg(origin: u32, destination: u32, nonce: u32) -> HyperlaneMessage {
    HyperlaneMessage {
        version: 3,
        nonce,
        origin,
        sender: H256::from_low_u64_be(1),
        destination,
        recipient: H256::from_low_u64_be(2),
        body: vec![],
    }
}

struct TestHarness {
    state: ServerState,
    rx: mpsc::Receiver<QueueOperationBatch>,
    _tempdir: TempDir,
}

async fn make_state(
    indexer: Arc<dyn Indexer<HyperlaneMessage>>,
    origin: u32,
    dest: u32,
) -> TestHarness {
    make_state_multi(indexer, origin, vec![dest]).await
}

async fn make_state_multi(
    indexer: Arc<dyn Indexer<HyperlaneMessage>>,
    origin: u32,
    dests: Vec<u32>,
) -> TestHarness {
    make_state_multi_with_capacity(indexer, origin, dests, 10)
        .await
        .0
}

async fn make_state_multi_with_capacity(
    indexer: Arc<dyn Indexer<HyperlaneMessage>>,
    origin: u32,
    dests: Vec<u32>,
    channel_capacity: usize,
) -> (TestHarness, mpsc::Sender<QueueOperationBatch>) {
    let tempdir = TempDir::new().unwrap();
    let db = test_utils::setup_db(tempdir.path().to_str().unwrap().to_owned());
    let domain = HyperlaneDomain::new_test_domain("relay_api_test");
    let rocks_db = HyperlaneRocksDB::new(&domain, db);

    let mock_builder = build_mock_base_builder(domain.clone(), domain.clone());
    let msg_ctx = MessageContext {
        destination_mailbox: Arc::new(mock_mailbox()),
        origin_db: Arc::new(rocks_db.clone()),
        cache: OptionalCache::new(None),
        metadata_builder: Arc::new(mock_builder),
        origin_gas_payment_enforcer: Arc::new(RwLock::new(GasPaymentEnforcer::new(
            [],
            rocks_db.clone(),
        ))),
        transaction_gas_limit: None,
        metrics: dummy_submission_metrics(),
        application_operation_verifier: Arc::new(DummyApplicationOperationVerifier {}),
        origin_sender_check: None,
    };
    let msg_ctx = Arc::new(msg_ctx);

    let mut indexers = HashMap::new();
    indexers.insert("ethereum".to_string(), indexer);

    let mut dbs = HashMap::new();
    dbs.insert(origin, rocks_db);

    let (tx, rx) = mpsc::channel(channel_capacity);
    let mut send_channels = HashMap::new();
    for &dest in &dests {
        send_channels.insert(dest, tx.clone());
    }

    let mut msg_ctxs = HashMap::new();
    for &dest in &dests {
        msg_ctxs.insert((origin, dest), msg_ctx.clone());
    }

    let metrics = RelayApiMetrics::new(&Registry::new()).unwrap();
    let state = ServerState::new(
        indexers,
        HashMap::new(),
        dbs,
        send_channels,
        msg_ctxs,
        metrics,
    );

    (
        TestHarness {
            state,
            rx,
            _tempdir: tempdir,
        },
        tx,
    )
}

async fn make_state_with_distinct_channels(
    indexer: Arc<dyn Indexer<HyperlaneMessage>>,
    origin: u32,
    dests: &[u32],
    channel_capacity: usize,
) -> (
    ServerState,
    HashMap<u32, mpsc::Sender<QueueOperationBatch>>,
    HashMap<u32, mpsc::Receiver<QueueOperationBatch>>,
    TempDir,
) {
    let tempdir = TempDir::new().unwrap();
    let db = test_utils::setup_db(tempdir.path().to_str().unwrap().to_owned());
    let domain = HyperlaneDomain::new_test_domain("relay_api_distinct_channels_test");
    let rocks_db = HyperlaneRocksDB::new(&domain, db);
    let mock_builder = build_mock_base_builder(domain.clone(), domain.clone());
    let msg_ctx = Arc::new(MessageContext {
        destination_mailbox: Arc::new(mock_mailbox()),
        origin_db: Arc::new(rocks_db.clone()),
        cache: OptionalCache::new(None),
        metadata_builder: Arc::new(mock_builder),
        origin_gas_payment_enforcer: Arc::new(RwLock::new(GasPaymentEnforcer::new(
            [],
            rocks_db.clone(),
        ))),
        transaction_gas_limit: None,
        metrics: dummy_submission_metrics(),
        application_operation_verifier: Arc::new(DummyApplicationOperationVerifier {}),
        origin_sender_check: None,
    });
    let mut indexers = HashMap::new();
    indexers.insert("ethereum".to_string(), indexer);
    let mut dbs = HashMap::new();
    dbs.insert(origin, rocks_db);
    let mut send_channels = HashMap::new();
    let mut retained_senders = HashMap::new();
    let mut receivers = HashMap::new();
    let mut msg_ctxs = HashMap::new();
    for &dest in dests {
        let (tx, rx) = mpsc::channel(channel_capacity);
        retained_senders.insert(dest, tx.clone());
        send_channels.insert(dest, tx);
        receivers.insert(dest, rx);
        msg_ctxs.insert((origin, dest), msg_ctx.clone());
    }
    let state = ServerState::new(
        indexers,
        HashMap::new(),
        dbs,
        send_channels,
        msg_ctxs,
        RelayApiMetrics::new(&Registry::new()).unwrap(),
    );
    (state, retained_senders, receivers, tempdir)
}

fn relay_request(tx_hash: &str) -> Request<Body> {
    Request::builder()
        .method("POST")
        .uri("/relay")
        .header("content-type", "application/json")
        .body(Body::from(
            serde_json::json!({
                "origin_chain": "ethereum",
                "tx_hash": tx_hash,
            })
            .to_string(),
        ))
        .unwrap()
}

async fn send_relay(router: axum::Router, tx_hash: &str) -> StatusCode {
    router
        .oneshot(relay_request(tx_hash))
        .await
        .unwrap()
        .status()
}

// ──────────────────────────────────────────────────────────────────────────────
// Tests
// ──────────────────────────────────────────────────────────────────────────────

#[tokio::test]
async fn test_happy_path_enqueue() {
    let msg = test_msg(ORIGIN_ID, DEST_ID, 1);
    let TestHarness {
        state,
        mut rx,
        _tempdir,
    } = make_state(Arc::new(MockIndexer::cctp(msg)), ORIGIN_ID, DEST_ID).await;

    let cache = Arc::new(Mutex::new(TxHashCache::new(100)));
    let status = send_relay(state.with_tx_hash_cache(cache).router(), TX_HASH).await;

    assert_eq!(status, StatusCode::OK);
    assert!(rx.try_recv().is_ok(), "message should have been enqueued");
}

#[tokio::test]
async fn test_same_destination_transaction_is_enqueued_as_one_batch() {
    let messages = vec![
        test_msg(ORIGIN_ID, DEST_ID, 1),
        test_msg(ORIGIN_ID, DEST_ID, 2),
    ];
    let (TestHarness { state, mut rx, .. }, _tx) = make_state_multi_with_capacity(
        Arc::new(MockIndexer::with_messages(messages)),
        ORIGIN_ID,
        vec![DEST_ID],
        1,
    )
    .await;

    let status = send_relay(state.router(), TX_HASH).await;

    assert_eq!(status, StatusCode::OK);
    let batch = rx.try_recv().expect("transaction should be enqueued");
    assert_eq!(batch.len(), 2);
    assert!(rx.try_recv().is_err(), "only one batch should be enqueued");
}

#[tokio::test]
async fn test_cancelled_capacity_wait_enqueues_nothing_and_allows_retry() {
    let messages = vec![
        test_msg(ORIGIN_ID, DEST_ID, 1),
        test_msg(ORIGIN_ID, DEST_ID, 2),
    ];
    let (TestHarness { state, mut rx, .. }, tx) = make_state_multi_with_capacity(
        Arc::new(MockIndexer::with_messages(messages)),
        ORIGIN_ID,
        vec![DEST_ID],
        1,
    )
    .await;
    tx.send(Vec::new()).await.expect("prefill should succeed");

    let cache = Arc::new(Mutex::new(TxHashCache::new(100)));
    let router = state.with_tx_hash_cache(cache.clone()).router();
    let blocked_router = router.clone();
    let request = tokio::spawn(async move { send_relay(blocked_router, TX_HASH).await });

    tokio::time::timeout(Duration::from_secs(1), async {
        while !cache.lock().contains("ethereum", TX_HASH) {
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("request should reserve its tx hash while waiting for capacity");

    request.abort();
    assert!(request.await.unwrap_err().is_cancelled());
    assert_eq!(rx.len(), 1, "cancelled request must not enqueue a batch");
    assert!(
        !cache.lock().contains("ethereum", TX_HASH),
        "cancellation must release the tx-hash reservation"
    );

    let placeholder = rx.recv().await.expect("prefilled batch should remain");
    assert!(placeholder.is_empty());

    let retry = send_relay(router, TX_HASH).await;
    assert_eq!(retry, StatusCode::OK);
    assert_eq!(rx.recv().await.expect("retry batch").len(), 2);
}

#[tokio::test]
async fn test_saturated_processor_returns_503_without_partial_enqueue() {
    let indexer = Arc::new(MockIndexer::cctp(test_msg(ORIGIN_ID, DEST_ID, 1)));
    let (TestHarness { state, mut rx, .. }, tx) =
        make_state_multi_with_capacity(indexer, ORIGIN_ID, vec![DEST_ID], 1).await;
    tx.send(Vec::new()).await.expect("prefill should succeed");

    let cache = Arc::new(Mutex::new(TxHashCache::new(100)));
    let router = state.with_tx_hash_cache(cache.clone()).router();
    let started = std::time::Instant::now();
    let status = send_relay(router.clone(), TX_HASH).await;

    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
    assert!(started.elapsed() < PROCESSOR_CAPACITY_TIMEOUT * 2);
    assert_eq!(rx.len(), 1, "failed request must not enqueue a batch");
    assert!(
        !cache.lock().contains("ethereum", TX_HASH),
        "failed admission must release the tx-hash reservation"
    );

    let placeholder = rx.recv().await.expect("prefilled batch should remain");
    assert!(placeholder.is_empty());
    assert_eq!(send_relay(router, TX_HASH).await, StatusCode::OK);
}

#[tokio::test]
async fn test_blocked_reservation_does_not_expire_before_handoff() {
    let messages = vec![test_msg(ORIGIN_ID, DEST_ID, 1)];
    let (TestHarness { state, mut rx, .. }, tx) = make_state_multi_with_capacity(
        Arc::new(MockIndexer::with_messages(messages)),
        ORIGIN_ID,
        vec![DEST_ID],
        1,
    )
    .await;
    tx.send(Vec::new()).await.expect("prefill should succeed");

    let cache = Arc::new(Mutex::new(TxHashCache::new_with_ttl(
        100,
        Duration::from_millis(1),
    )));
    let router = state.with_tx_hash_cache(cache.clone()).router();
    let blocked_router = router.clone();
    let request = tokio::spawn(async move { send_relay(blocked_router, TX_HASH).await });

    tokio::time::timeout(Duration::from_secs(1), async {
        while !cache.lock().contains("ethereum", TX_HASH) {
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("request should reserve its tx hash");
    tokio::time::sleep(Duration::from_millis(5)).await;

    assert_eq!(
        send_relay(router, TX_HASH).await,
        StatusCode::TOO_MANY_REQUESTS,
        "retry must not replace an in-flight reservation after the TTL"
    );

    request.abort();
    assert!(request.await.unwrap_err().is_cancelled());
    assert!(!cache.lock().contains("ethereum", TX_HASH));
    assert_eq!(rx.recv().await.expect("prefilled batch").len(), 0);
}

#[tokio::test]
async fn test_duplicate_within_ttl_rejected() {
    let msg = test_msg(ORIGIN_ID, DEST_ID, 1);
    let TestHarness {
        state,
        rx: _rx,
        _tempdir,
    } = make_state(Arc::new(MockIndexer::cctp(msg)), ORIGIN_ID, DEST_ID).await;

    let cache = Arc::new(Mutex::new(TxHashCache::new(100)));
    let router = state.with_tx_hash_cache(cache).router();

    let first = send_relay(router.clone(), TX_HASH).await;
    let second = send_relay(router.clone(), TX_HASH).await;

    assert_eq!(first, StatusCode::OK);
    assert_eq!(second, StatusCode::TOO_MANY_REQUESTS);
}

#[tokio::test]
async fn test_duplicate_after_ttl_allows_retry() {
    let msg = test_msg(ORIGIN_ID, DEST_ID, 1);
    let TestHarness {
        state,
        rx: _rx,
        _tempdir,
    } = make_state(Arc::new(MockIndexer::cctp(msg)), ORIGIN_ID, DEST_ID).await;

    // 1 ms TTL so the entry expires immediately
    let cache = Arc::new(Mutex::new(TxHashCache::new_with_ttl(
        100,
        Duration::from_millis(1),
    )));
    let router = state.with_tx_hash_cache(cache).router();

    let first = send_relay(router.clone(), TX_HASH).await;
    tokio::time::sleep(Duration::from_millis(5)).await; // wait for TTL to expire
    let second = send_relay(router.clone(), TX_HASH).await;

    assert_eq!(first, StatusCode::OK);
    assert_eq!(second, StatusCode::OK, "should succeed after TTL expires");
}

#[tokio::test]
async fn test_concurrent_same_tx_only_one_succeeds() {
    let msg = test_msg(ORIGIN_ID, DEST_ID, 1);
    let TestHarness {
        state,
        rx: _rx,
        _tempdir,
    } = make_state(Arc::new(MockIndexer::cctp(msg)), ORIGIN_ID, DEST_ID).await;

    let cache = Arc::new(Mutex::new(TxHashCache::new(100)));
    let router = state.with_tx_hash_cache(cache).router();

    // Fire both requests concurrently; exactly one must win the write-lock race.
    let (s1, s2) = tokio::join!(
        send_relay(router.clone(), TX_HASH),
        send_relay(router.clone(), TX_HASH),
    );

    let successes = [s1, s2].iter().filter(|&&s| s == StatusCode::OK).count();
    let duplicates = [s1, s2]
        .iter()
        .filter(|&&s| s == StatusCode::TOO_MANY_REQUESTS)
        .count();

    assert_eq!(successes, 1, "exactly one request should succeed");
    assert_eq!(duplicates, 1, "the other should be rejected as duplicate");
}

#[tokio::test]
async fn test_rate_limit_exhaustion() {
    let msg = test_msg(ORIGIN_ID, DEST_ID, 1);
    let TestHarness {
        state,
        rx: _rx,
        _tempdir,
    } = make_state(Arc::new(MockIndexer::cctp(msg)), ORIGIN_ID, DEST_ID).await;

    // Allow exactly 1 request per 60-second window
    let limiter = Arc::new(RwLock::new(RateLimiter::new(1, 60)));
    let router = state.with_rate_limiter(limiter).router();

    let first = send_relay(router.clone(), TX_HASH).await;
    let second = send_relay(
        router.clone(),
        "0xdeadbeef00000000000000000000000000000000000000000000000000000002",
    )
    .await;

    assert_eq!(first, StatusCode::OK);
    assert_eq!(second, StatusCode::TOO_MANY_REQUESTS);
}

#[tokio::test]
async fn test_extraction_timeout() {
    let msg = test_msg(ORIGIN_ID, DEST_ID, 1);
    // Delay longer than the handler's 10-second extraction timeout
    let indexer = Arc::new(MockIndexer::cctp(msg).with_delay(Duration::from_secs(15)));
    let TestHarness {
        state,
        rx: _rx,
        _tempdir,
    } = make_state(indexer, ORIGIN_ID, DEST_ID).await;

    let status = send_relay(state.router(), TX_HASH).await;
    assert_eq!(status, StatusCode::REQUEST_TIMEOUT);
}

#[tokio::test]
async fn test_non_cctp_message_rejected() {
    let msg = test_msg(ORIGIN_ID, DEST_ID, 1);
    let TestHarness {
        state,
        rx,
        _tempdir,
    } = make_state(Arc::new(MockIndexer::non_cctp(msg)), ORIGIN_ID, DEST_ID).await;

    let status = send_relay(state.router(), TX_HASH).await;

    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert!(
        rx.is_closed() || rx.len() == 0,
        "nothing should be enqueued"
    );
}

#[tokio::test]
async fn test_blacklisted_message_rejected() {
    let msg = test_msg(ORIGIN_ID, DEST_ID, 1);
    let TestHarness {
        state,
        rx,
        _tempdir,
    } = make_state(Arc::new(MockIndexer::cctp(msg)), ORIGIN_ID, DEST_ID).await;

    // Blacklist that matches our test message's destination domain
    let blacklist = Arc::new(MatchingList::with_destination_domain(DEST_ID));
    let status = send_relay(
        state
            .with_message_filters(MessageFilters {
                blacklist,
                ..Default::default()
            })
            .router(),
        TX_HASH,
    )
    .await;

    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(rx.len(), 0, "nothing should be enqueued");
}

#[tokio::test]
async fn test_runtime_denylisted_message_rejected() {
    let msg = test_msg(ORIGIN_ID, DEST_ID, 1);
    let denylist = Arc::new(
        crate::msg::runtime_denylist::RuntimeDenylist::from_rules_for_test(serde_json::json!([
            { "reason": "test", "addedBy": "test", "match": { "messageId": format!("{:?}", msg.id()) } }
        ])),
    );
    let TestHarness {
        state,
        rx,
        _tempdir,
    } = make_state(Arc::new(MockIndexer::cctp(msg)), ORIGIN_ID, DEST_ID).await;

    let status = send_relay(
        state
            .with_message_filters(MessageFilters {
                runtime_denylist: denylist,
                ..Default::default()
            })
            .router(),
        TX_HASH,
    )
    .await;

    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(rx.len(), 0, "nothing should be enqueued");
}

#[tokio::test]
async fn test_runtime_denylisted_signer_rejected() {
    let msg = test_msg(ORIGIN_ID, DEST_ID, 1);
    let signer = H256::random();
    let denylist = crate::msg::runtime_denylist::RuntimeDenylist::from_rules_for_test(
        serde_json::json!([{ "reason": "test", "addedBy": "test", "address": format!("{signer:?}") }]),
    );
    denylist
        .cache_origin_signers_for_test(msg.id(), vec![signer])
        .await;
    let TestHarness {
        state,
        rx,
        _tempdir,
    } = make_state(Arc::new(MockIndexer::cctp(msg)), ORIGIN_ID, DEST_ID).await;

    let status = send_relay(
        state
            .with_message_filters(MessageFilters {
                runtime_denylist: Arc::new(denylist),
                ..Default::default()
            })
            .router(),
        TX_HASH,
    )
    .await;

    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(rx.len(), 0, "nothing should be enqueued");
}

#[tokio::test]
async fn test_non_whitelisted_message_rejected() {
    let msg = test_msg(ORIGIN_ID, DEST_ID, 1);
    let TestHarness {
        state,
        rx,
        _tempdir,
    } = make_state(Arc::new(MockIndexer::cctp(msg)), ORIGIN_ID, DEST_ID).await;

    // Whitelist that matches only destination domain 999 — our message (dest=2) won't match
    let whitelist = Arc::new(MatchingList::with_destination_domain(999));
    let status = send_relay(
        state
            .with_message_filters(MessageFilters {
                whitelist,
                ..Default::default()
            })
            .router(),
        TX_HASH,
    )
    .await;

    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(rx.len(), 0, "nothing should be enqueued");
}

#[tokio::test]
async fn test_cache_full_returns_503_before_any_sends() {
    let msg = test_msg(ORIGIN_ID, DEST_ID, 1);
    let TestHarness {
        state,
        mut rx,
        _tempdir,
    } = make_state(Arc::new(MockIndexer::cctp(msg)), ORIGIN_ID, DEST_ID).await;

    // Cache that holds exactly 1 entry
    let cache = Arc::new(Mutex::new(TxHashCache::new(1)));
    let router = state.with_tx_hash_cache(cache).router();

    // First request fills the cache
    let first = send_relay(router.clone(), TX_HASH).await;
    assert_eq!(first, StatusCode::OK);
    assert!(rx.try_recv().is_ok());

    // Second request with a different hash hits CacheFull — nothing should be sent
    let second = send_relay(
        router.clone(),
        "0xdeadbeef00000000000000000000000000000000000000000000000000000002",
    )
    .await;
    assert_eq!(second, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(rx.len(), 0, "nothing should be enqueued when cache is full");
}

#[tokio::test]
async fn test_partial_send_failure_releases_dedup_for_retry() {
    let dest_a: u32 = DEST_ID;
    let dest_b: u32 = DEST_ID + 1;
    let msgs = vec![
        test_msg(ORIGIN_ID, dest_a, 1),
        test_msg(ORIGIN_ID, dest_b, 2),
    ];
    let indexer = Arc::new(MockIndexer::with_messages(msgs));

    // Build state with 2 destinations
    let TestHarness {
        state: _,
        rx: _rx_a,
        _tempdir,
    } = make_state_multi(indexer.clone(), ORIGIN_ID, vec![dest_a, dest_b]).await;

    // Pull dest_b's channel sender from the state and immediately drop the receiver
    // so send() returns Err. We achieve this by not including dest_b in the harness
    // and building a separate state where dest_b's channel is pre-closed.
    let tempdir2 = TempDir::new().unwrap();
    let db2 = test_utils::setup_db(tempdir2.path().to_str().unwrap().to_owned());
    let domain = HyperlaneDomain::new_test_domain("relay_api_test2");
    let rocks_db2 = HyperlaneRocksDB::new(&domain, db2);
    let mock_builder = build_mock_base_builder(domain.clone(), domain.clone());
    let msg_ctx = Arc::new(MessageContext {
        destination_mailbox: Arc::new(mock_mailbox()),
        origin_db: Arc::new(rocks_db2.clone()),
        cache: OptionalCache::new(None),
        metadata_builder: Arc::new(mock_builder),
        origin_gas_payment_enforcer: Arc::new(RwLock::new(GasPaymentEnforcer::new(
            [],
            rocks_db2.clone(),
        ))),
        transaction_gas_limit: None,
        metrics: dummy_submission_metrics(),
        application_operation_verifier: Arc::new(DummyApplicationOperationVerifier {}),
        origin_sender_check: None,
    });

    let (tx_a, _rx_a2) = mpsc::channel::<QueueOperationBatch>(10);
    // dest_b sender: drop the receiver immediately so sends fail
    let (tx_b, rx_b_dropped) = mpsc::channel::<QueueOperationBatch>(10);
    drop(rx_b_dropped);

    let mut indexers = HashMap::new();
    indexers.insert(
        "ethereum".to_string(),
        indexer as Arc<dyn Indexer<HyperlaneMessage>>,
    );
    let mut dbs = HashMap::new();
    dbs.insert(ORIGIN_ID, rocks_db2);
    let mut send_channels = HashMap::new();
    send_channels.insert(dest_a, tx_a);
    send_channels.insert(dest_b, tx_b);
    let mut msg_ctxs = HashMap::new();
    msg_ctxs.insert((ORIGIN_ID, dest_a), msg_ctx.clone());
    msg_ctxs.insert((ORIGIN_ID, dest_b), msg_ctx.clone());

    let metrics = RelayApiMetrics::new(&Registry::new()).unwrap();
    let state = ServerState::new(
        indexers,
        HashMap::new(),
        dbs,
        send_channels,
        msg_ctxs,
        metrics,
    );

    let cache = Arc::new(Mutex::new(TxHashCache::new(100)));
    let router = state.with_tx_hash_cache(cache).router();

    // First call: dest_b send fails → 500, reservation released
    let first = send_relay(router.clone(), TX_HASH).await;
    assert_eq!(
        first,
        StatusCode::INTERNAL_SERVER_ERROR,
        "partial send failure should return 500"
    );

    // Same tx_hash again: should not be 429 — dedup was released
    let second = send_relay(router.clone(), TX_HASH).await;
    assert_ne!(
        second,
        StatusCode::TOO_MANY_REQUESTS,
        "after 500, same tx_hash must not be blocked by dedup cache"
    );
}

#[tokio::test]
async fn test_multi_destination_capacity_is_reserved_in_domain_order() {
    let low = DEST_ID;
    let high = DEST_ID + 1;
    let indexer = Arc::new(MockIndexer::with_messages(vec![
        test_msg(ORIGIN_ID, high, 1),
        test_msg(ORIGIN_ID, low, 2),
    ]));
    let (state, senders, mut receivers, _tempdir) =
        make_state_with_distinct_channels(indexer, ORIGIN_ID, &[high, low], 1).await;
    let low_sender = senders.get(&low).unwrap();
    low_sender.send(Vec::new()).await.unwrap();

    let relay = tokio::spawn(send_relay(state.router(), TX_HASH));
    tokio::time::sleep(Duration::from_millis(20)).await;
    assert_eq!(
        senders.get(&high).unwrap().capacity(),
        1,
        "higher destination capacity must remain free while lower is blocked"
    );

    receivers.get_mut(&low).unwrap().recv().await.unwrap();
    let status = tokio::time::timeout(Duration::from_secs(1), relay)
        .await
        .expect("relay should not deadlock")
        .unwrap();
    assert_eq!(status, StatusCode::OK);
    assert_eq!(receivers.get(&low).unwrap().len(), 1);
    assert_eq!(receivers.get(&high).unwrap().len(), 1);
}

#[tokio::test]
async fn test_igp_payments_stored_before_enqueue() {
    // Compute the message ID so we can create a matching IGP payment.
    let msg = test_msg(ORIGIN_ID, DEST_ID, 1);
    let message_id = msg.id();

    let payment = InterchainGasPayment {
        message_id,
        destination: DEST_ID,
        payment: U256::from(100u64),
        gas_amount: U256::from(200u64),
    };
    let igp_indexer = Arc::new(MockIgpIndexer::with_payments(vec![(
        Indexed::new(payment),
        LogMeta::default(),
    )]));

    // Build state manually so we can (a) inject the IGP indexer and (b) retain a
    // clone of the DB to verify storage after the request.
    let tempdir = TempDir::new().unwrap();
    let db = test_utils::setup_db(tempdir.path().to_str().unwrap().to_owned());
    let domain = HyperlaneDomain::new_test_domain("relay_api_igp_test");
    let rocks_db = HyperlaneRocksDB::new(&domain, db);
    let rocks_db_ref = rocks_db.clone(); // kept for post-request verification

    let mock_builder = build_mock_base_builder(domain.clone(), domain.clone());
    let msg_ctx = Arc::new(MessageContext {
        destination_mailbox: Arc::new(mock_mailbox()),
        origin_db: Arc::new(rocks_db.clone()),
        cache: OptionalCache::new(None),
        metadata_builder: Arc::new(mock_builder),
        origin_gas_payment_enforcer: Arc::new(RwLock::new(GasPaymentEnforcer::new(
            [],
            rocks_db.clone(),
        ))),
        transaction_gas_limit: None,
        metrics: dummy_submission_metrics(),
        application_operation_verifier: Arc::new(DummyApplicationOperationVerifier {}),
        origin_sender_check: None,
    });

    let mut indexers = HashMap::new();
    indexers.insert(
        "ethereum".to_string(),
        Arc::new(MockIndexer::cctp(msg)) as Arc<dyn Indexer<HyperlaneMessage>>,
    );
    let mut igp_indexers = HashMap::new();
    igp_indexers.insert(
        ORIGIN_ID,
        igp_indexer as Arc<dyn Indexer<InterchainGasPayment>>,
    );
    let mut dbs = HashMap::new();
    dbs.insert(ORIGIN_ID, rocks_db);
    let (tx, mut rx) = mpsc::channel::<QueueOperationBatch>(10);
    let mut send_channels = HashMap::new();
    send_channels.insert(DEST_ID, tx);
    let mut msg_ctxs = HashMap::new();
    msg_ctxs.insert((ORIGIN_ID, DEST_ID), msg_ctx);

    let metrics = RelayApiMetrics::new(&Registry::new()).unwrap();
    let state = ServerState::new(
        indexers,
        igp_indexers,
        dbs,
        send_channels,
        msg_ctxs,
        metrics,
    );

    let cache = Arc::new(Mutex::new(TxHashCache::new(100)));
    let status = send_relay(state.with_tx_hash_cache(cache).router(), TX_HASH).await;

    assert_eq!(status, StatusCode::OK);
    assert!(rx.try_recv().is_ok(), "message should have been enqueued");

    // Verify the IGP payment was stored in the DB before the message entered the queue.
    let key = GasPaymentKey {
        message_id,
        destination: DEST_ID,
    };
    let stored = rocks_db_ref
        .retrieve_gas_payment_by_gas_payment_key(key)
        .expect("DB lookup should not fail");
    assert!(
        stored.is_some(),
        "IGP payment should have been stored by the relay handler before enqueue"
    );
    let stored = stored.unwrap();
    assert_eq!(
        stored.payment,
        U256::from(100u64),
        "payment amount mismatch"
    );
    assert_eq!(stored.gas_amount, U256::from(200u64), "gas amount mismatch");
}
