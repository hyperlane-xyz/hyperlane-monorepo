//! Integration tests for Lander with a real `EthereumAdapter` against a local
//! anvil chain.
//!
//! The tests run the production Lander stack (`Dispatcher::try_from_settings`,
//! the real provider stack and RocksDB) against a real `Mailbox`. Payloads are
//! built the way the relayer builds them: `process_estimate_costs` for the gas
//! budget, `process_calldata` for the data and `delivered_calldata` for the
//! success criteria.
//!
//! The recipient `DeadlineRevertRecipient` (tests/fixtures) succeeds until a
//! deadline and then reverts with a reason chosen in the message body. The
//! relayer's own estimate runs before the deadline; Lander's runs after it. The
//! tests pin that such a revert drops the affected payloads, which the relayer
//! then re-prepares, without holding later transactions to the chain.
//!
//! The tests are ignored by default; see `ethereum_test_chain` for how the
//! chain is prepared and what it needs. Run them with
//! `cargo test -p lander --test integration_ethereum_reverting_recipients -- --ignored`.

use std::{
    path::Path,
    sync::Arc,
    time::{Duration, Instant},
};

use ethers::{
    abi::{encode, Token},
    providers::{Http, Middleware, Provider},
    signers::{LocalWallet, Signer},
    types::BlockNumber,
};
use hyperlane_base::{
    db::DB,
    settings::{ChainConf, ChainConnectionConf, CoreContractAddresses, SignerConf},
    CoreMetrics,
};
use hyperlane_core::{
    config::OpSubmissionConfig, HyperlaneDomain, HyperlaneDomainProtocol,
    HyperlaneDomainTechnicalStack, HyperlaneDomainType, HyperlaneMessage, Mailbox, Metadata,
    ReorgPeriod, SubmitterType, H160, H256,
};
use hyperlane_ethereum::{ConnectionConf, RpcConnectionConf};
use lander::{
    DatabaseOrPath, Dispatcher, DispatcherEntrypoint, DispatcherMetrics, DispatcherSettings,
    Entrypoint, FullPayload, PayloadDropReason, PayloadStatus, PayloadUuid, TransactionStatus,
};
use prometheus::Registry;
use tokio::runtime::Runtime;

mod ethereum_test_chain;

use ethereum_test_chain::{test_chain, TestChain, TestChainHandle, LOCAL_DOMAIN};

const ORIGIN_DOMAIN: u32 = 1000;

/// Upper bound for the tests' waits on the chain and on the database.
const WAIT_LIMIT: Duration = Duration::from_secs(30);

/// Strings `LanderError::is_retryable` matches as transient node errors.
const RETRY_LIST_REASONS: [&str; 6] = [
    "already known",
    "replacement transaction underpriced",
    "Fair pubdata price too high",
    "insufficient fee",
    "Blockhash not found",
    "block hash ends in 0",
];

type Env = TestChain;

/// The shared local chain. Call it before creating the test's runtime: the
/// first call deploys the contracts on a runtime of its own.
fn env() -> TestChainHandle {
    test_chain()
}

fn init_tracing() {
    let _ = tracing_subscriber::fmt()
        .with_max_level(tracing::Level::INFO)
        .with_ansi(false)
        .try_init();
}

fn domain() -> HyperlaneDomain {
    HyperlaneDomain::Unknown {
        domain_id: LOCAL_DOMAIN,
        domain_name: "anvillander".to_owned(),
        domain_type: HyperlaneDomainType::LocalTestChain,
        domain_protocol: HyperlaneDomainProtocol::Ethereum,
        domain_technical_stack: HyperlaneDomainTechnicalStack::Other,
    }
}

/// A new signer funded on the local chain, so tests never share nonces.
async fn funded_key(rpc: &str) -> H256 {
    let wallet = LocalWallet::new(&mut rand::thread_rng());
    let provider = Provider::<Http>::try_from(rpc).expect("provider");
    provider
        .request::<_, ()>(
            "anvil_setBalance",
            (wallet.address(), ethers::types::U256::exp10(21)),
        )
        .await
        .expect("fund signer");
    H256::from_slice(&wallet.signer().to_bytes())
}

fn chain_conf(env: &Env, key: H256) -> ChainConf {
    ChainConf {
        domain: domain(),
        signer: Some(SignerConf::HexKey { key: key.into() }),
        ccs_signer: None,
        identity: None,
        submitter: SubmitterType::Lander,
        estimated_block_time: Duration::from_secs(1),
        reorg_period: ReorgPeriod::from_blocks(1),
        addresses: CoreContractAddresses {
            mailbox: env.mailbox.into(),
            ..Default::default()
        },
        connection: ChainConnectionConf::Ethereum(ConnectionConf {
            rpc_connection: RpcConnectionConf::HttpFallback {
                urls: vec![env.rpc.parse().expect("valid url")].into(),
            },
            transaction_overrides: Default::default(),
            // Batches go through Multicall3 at its canonical address (the default).
            op_submission_config: OpSubmissionConfig {
                max_batch_size: 32,
                ..Default::default()
            },
            consider_null_transaction_receipt: false,
            fallback_hedge: None,
            mev_submission: None,
            shared_fallback_client: Default::default(),
        }),
        metrics_conf: Default::default(),
        index: Default::default(),
        confirmations: Default::default(),
        chain_id: LOCAL_DOMAIN.to_string(),
        ignore_reorg_reports: false,
        native_token: Default::default(),
    }
}

/// A unique nonce per message, so message ids never collide on one anvil.
fn fresh_nonce() -> u32 {
    use std::sync::atomic::{AtomicU32, Ordering};
    static NEXT: AtomicU32 = AtomicU32::new(0);
    let seconds = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .expect("time")
        .as_secs()
        % 1_000_000;
    let base = u32::try_from(seconds).expect("fits") * 100;
    base + NEXT.fetch_add(1, Ordering::SeqCst)
}

fn message(nonce: u32, recipient: H160, body: Vec<u8>) -> HyperlaneMessage {
    HyperlaneMessage {
        version: 3,
        nonce,
        origin: ORIGIN_DOMAIN,
        sender: H256::zero(),
        destination: LOCAL_DOMAIN,
        recipient: recipient.into(),
        body,
    }
}

/// A message to `DeadlineRevertRecipient` that reverts with `reason` from
/// `deadline` on. With `only_when_processed_directly`, it only reverts when the
/// Mailbox is not called through a batching contract.
fn reverting_message(
    env: &Env,
    deadline: u64,
    reason: &str,
    only_when_processed_directly: bool,
) -> HyperlaneMessage {
    let nonce = fresh_nonce();
    let body = encode(&[
        Token::Uint(deadline.into()),
        Token::Bool(only_when_processed_directly),
        Token::Uint(nonce.into()),
        Token::String(reason.to_owned()),
    ]);
    message(nonce, env.recipient, body)
}

/// A message to `DeadlineRevertRecipient` whose deadline never passes.
fn succeeding_message(env: &Env) -> HyperlaneMessage {
    let nonce = fresh_nonce();
    let body = encode(&[
        Token::Uint(ethers::types::U256::MAX),
        Token::Bool(false),
        Token::Uint(nonce.into()),
        Token::String(String::new()),
    ]);
    message(nonce, env.recipient, body)
}

async fn latest_timestamp(rpc: &str) -> u64 {
    let provider = Provider::<Http>::try_from(rpc).expect("provider");
    provider
        .get_block(BlockNumber::Latest)
        .await
        .expect("block")
        .expect("latest block")
        .timestamp
        .as_u64()
}

/// Waits until the latest block's timestamp reaches `target`, for at most
/// `WAIT_LIMIT`.
async fn wait_until_timestamp(rpc: &str, target: u64) {
    let started = Instant::now();
    loop {
        let latest = latest_timestamp(rpc).await;
        if latest >= target {
            return;
        }
        assert!(
            started.elapsed() < WAIT_LIMIT,
            "chain time did not reach {target} within {WAIT_LIMIT:?}; latest block timestamp: {latest}"
        );
        tokio::time::sleep(Duration::from_millis(250)).await;
    }
}

/// Builds the payload the way the relayer does once its own estimate passed.
async fn relayer_payload(
    mailbox: &dyn Mailbox,
    mailbox_address: H160,
    message: &HyperlaneMessage,
) -> FullPayload {
    let metadata = Metadata::new(vec![]);
    let cost = mailbox
        .process_estimate_costs(message, &metadata)
        .await
        .expect("the relayer's estimate passes before the deadline");
    let data = mailbox
        .process_calldata(message, &metadata)
        .await
        .expect("calldata");
    let success_criteria = mailbox
        .delivered_calldata(message.id())
        .expect("success criteria");
    FullPayload::new(
        PayloadUuid::random(),
        format!("{:?}", message.id()),
        data,
        cost.gas_limit,
        success_criteria,
        mailbox_address.into(),
    )
}

struct Harness {
    entrypoint: DispatcherEntrypoint,
    mailbox: Box<dyn Mailbox>,
    registry: Registry,
}

impl Harness {
    async fn start(env: &Env, key: H256, db_path: &Path) -> Self {
        let conf = chain_conf(env, key);
        let registry = Registry::new();
        let core_metrics =
            Arc::new(CoreMetrics::new("lander_test", 0, registry.clone()).expect("metrics"));
        let mailbox = conf.build_mailbox(&core_metrics).await.expect("mailbox");
        let dispatcher_metrics =
            DispatcherMetrics::new(registry.clone()).expect("dispatcher metrics");
        let settings = DispatcherSettings {
            chain_conf: conf,
            domain: domain(),
            db: DatabaseOrPath::Path(db_path.to_path_buf()),
            metrics: core_metrics,
        };
        let (entrypoint, dispatcher) =
            Dispatcher::try_from_settings(settings, domain().to_string(), dispatcher_metrics)
                .await
                .expect("dispatcher");
        dispatcher.spawn();
        Self {
            entrypoint,
            mailbox,
            registry,
        }
    }

    async fn payload(&self, env: &Env, message: &HyperlaneMessage) -> FullPayload {
        relayer_payload(self.mailbox.as_ref(), env.mailbox, message).await
    }

    async fn send(&self, payload: &FullPayload) {
        self.entrypoint.send_payload(payload).await.expect("send");
    }

    async fn status(&self, payload: &FullPayload) -> Option<PayloadStatus> {
        self.entrypoint
            .payload_status(payload.details.uuid.clone())
            .await
            .ok()
    }

    /// Sum of a counter's series whose name ends with `suffix`, optionally
    /// restricted to series with the given `call_type` label.
    fn counter(&self, suffix: &str, call_type: Option<&str>) -> u64 {
        self.registry
            .gather()
            .iter()
            .filter(|family| family.name().ends_with(suffix))
            .flat_map(|family| family.get_metric().iter())
            .filter(|metric| {
                call_type.is_none_or(|call_type| {
                    metric
                        .get_label()
                        .iter()
                        .any(|label| label.name() == "call_type" && label.value() == call_type)
                })
            })
            .filter_map(|metric| metric.get_counter().as_ref().map(|c| c.value() as u64))
            .sum()
    }

    fn preflight_retries(&self) -> u64 {
        self.counter("call_retries", Some("Estimating transaction"))
            + self.counter("call_retries", Some("Simulating transaction"))
    }

    /// Waits until every message in `delivered` is delivered and every payload
    /// in `dropped` is dropped, or `window` passes. Returns whether it happened.
    async fn wait_for(
        &self,
        delivered: &[&HyperlaneMessage],
        dropped: &[&FullPayload],
        window: Duration,
    ) -> bool {
        let started = Instant::now();
        loop {
            let mut done = true;
            for message in delivered {
                done &= self
                    .mailbox
                    .delivered(message.id())
                    .await
                    .expect("delivered");
            }
            for payload in dropped {
                done &= is_dropped(self.status(payload).await.as_ref());
            }
            if done {
                return true;
            }
            if started.elapsed() >= window {
                return false;
            }
            tokio::time::sleep(Duration::from_millis(500)).await;
        }
    }
}

fn is_dropped(status: Option<&PayloadStatus>) -> bool {
    matches!(
        status,
        Some(PayloadStatus::Dropped(_))
            | Some(PayloadStatus::InTransaction(TransactionStatus::Dropped(_)))
    )
}

fn runtime() -> Runtime {
    tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .expect("runtime")
}

/// A single-threaded runtime: payloads sent together with `join!` reach the
/// building stage in the same pop and are batched.
fn batching_runtime() -> Runtime {
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("runtime")
}

/// Sends a message that reverts with `reason` once Lander estimates it, then a
/// succeeding message, and checks that the first is dropped without retries
/// and the second is delivered. Returns the dropped payload.
async fn reverting_then_succeeding(env: &Env, harness: &Harness, reason: &str) -> FullPayload {
    let deadline = latest_timestamp(&env.rpc).await + 3;
    let reverting = reverting_message(env, deadline, reason, false);
    let reverting_payload = harness.payload(env, &reverting).await;
    let succeeding = succeeding_message(env);
    let succeeding_payload = harness.payload(env, &succeeding).await;

    wait_until_timestamp(&env.rpc, deadline + 1).await;
    harness.send(&reverting_payload).await;
    // Keep the creation order deterministic: the reverting transaction first.
    tokio::time::sleep(Duration::from_millis(300)).await;
    harness.send(&succeeding_payload).await;

    assert!(
        harness
            .wait_for(
                &[&succeeding],
                &[&reverting_payload],
                Duration::from_secs(30)
            )
            .await,
        "{reason:?}: succeeding message delivered: {}, reverting payload: {:?}",
        harness.mailbox.delivered(succeeding.id()).await.unwrap(),
        harness.status(&reverting_payload).await,
    );
    assert!(
        !harness.mailbox.delivered(reverting.id()).await.unwrap(),
        "{reason:?}"
    );
    assert_eq!(harness.preflight_retries(), 0, "{reason:?}");
    reverting_payload
}

#[test]
#[ignore = "requires anvil and node on PATH and an installed, built monorepo; see tests/ethereum_test_chain"]
fn succeeding_message_is_delivered() {
    let env = env();
    init_tracing();
    let rt = runtime();
    let dir = tempfile::tempdir().expect("tmp");
    rt.block_on(async {
        let harness = Harness::start(&env, funded_key(&env.rpc).await, dir.path()).await;
        let message = succeeding_message(&env);
        let payload = harness.payload(&env, &message).await;
        harness.send(&payload).await;
        assert!(
            harness
                .wait_for(&[&message], &[], Duration::from_secs(30))
                .await
        );
    });
    rt.shutdown_timeout(Duration::from_secs(5));
}

/// A reverting recipient does not hold later transactions, whatever its revert
/// reason, including reasons that contain retry-list strings.
#[test]
#[ignore = "requires anvil and node on PATH and an installed, built monorepo; see tests/ethereum_test_chain"]
fn reverting_recipient_does_not_hold_later_transactions() {
    let env = env();
    init_tracing();
    let mut reasons = RETRY_LIST_REASONS.map(str::to_owned).to_vec();
    reasons.push("prefix / already known / suffix".to_owned());
    reasons.push("some other revert reason".to_owned());
    for reason in reasons {
        let rt = runtime();
        let dir = tempfile::tempdir().expect("tmp");
        rt.block_on(async {
            let harness = Harness::start(&env, funded_key(&env.rpc).await, dir.path()).await;
            reverting_then_succeeding(&env, &harness, &reason).await;
        });
        rt.shutdown_timeout(Duration::from_secs(5));
    }
}

/// After a restart over the same database, the dropped transaction is not
/// resumed and new transactions are delivered.
#[test]
#[ignore = "requires anvil and node on PATH and an installed, built monorepo; see tests/ethereum_test_chain"]
fn dropped_transaction_is_not_resumed_after_restart() {
    let env = env();
    init_tracing();
    let dir = tempfile::tempdir().expect("tmp");
    let rt = runtime();
    let key = rt.block_on(funded_key(&env.rpc));

    let (dropped, dropped_status) = rt.block_on(async {
        let harness = Harness::start(&env, key, dir.path()).await;
        let dropped = reverting_then_succeeding(&env, &harness, "already known").await;
        let status = harness.status(&dropped).await;
        (dropped, status)
    });
    // Stop every task and release the database, as a process restart does.
    rt.shutdown_timeout(Duration::from_secs(10));

    let rt = runtime();
    rt.block_on(async {
        // RocksDB may release its lock asynchronously.
        let started = Instant::now();
        loop {
            match DB::from_path(dir.path()) {
                Ok(_) => break,
                Err(err) => {
                    assert!(
                        started.elapsed() < WAIT_LIMIT,
                        "database not released within {WAIT_LIMIT:?}: {err}"
                    );
                    println!("database not yet released: {err}");
                }
            }
            tokio::time::sleep(Duration::from_millis(500)).await;
        }
        let harness = Harness::start(&env, key, dir.path()).await;
        let message = succeeding_message(&env);
        let payload = harness.payload(&env, &message).await;
        harness.send(&payload).await;
        assert!(
            harness
                .wait_for(&[&message], &[], Duration::from_secs(30))
                .await
        );
        assert_eq!(harness.preflight_retries(), 0);
        // The metrics registry is new after the restart, so these count only
        // drops of this run: resuming the dropped transaction would drop it
        // again here.
        assert_eq!(harness.counter("dropped_transactions", None), 0);
        assert_eq!(harness.counter("dropped_payloads", None), 0);
        assert_eq!(harness.status(&dropped).await, dropped_status);
    });
    rt.shutdown_timeout(Duration::from_secs(5));
}

/// A batch member that reverts in the batch simulation is dropped; the other
/// member is delivered.
#[test]
#[ignore = "requires anvil and node on PATH and an installed, built monorepo; see tests/ethereum_test_chain"]
fn batch_simulation_drops_reverting_member() {
    let env = env();
    init_tracing();
    let rt = batching_runtime();
    let dir = tempfile::tempdir().expect("tmp");
    rt.block_on(async {
        let harness = Harness::start(&env, funded_key(&env.rpc).await, dir.path()).await;
        let deadline = latest_timestamp(&env.rpc).await + 3;
        let reverting = reverting_message(&env, deadline, "already known", false);
        let reverting_payload = harness.payload(&env, &reverting).await;
        let succeeding = succeeding_message(&env);
        let succeeding_payload = harness.payload(&env, &succeeding).await;
        wait_until_timestamp(&env.rpc, deadline + 1).await;

        tokio::join!(
            harness.send(&reverting_payload),
            harness.send(&succeeding_payload)
        );

        assert!(
            harness
                .wait_for(
                    &[&succeeding],
                    &[&reverting_payload],
                    Duration::from_secs(30)
                )
                .await,
            "reverting payload: {:?}",
            harness.status(&reverting_payload).await
        );
        assert!(harness.counter("batched_transactions", None) >= 2);
        assert_eq!(
            harness.status(&reverting_payload).await,
            Some(PayloadStatus::Dropped(PayloadDropReason::FailedSimulation))
        );
    });
    rt.shutdown_timeout(Duration::from_secs(5));
}

/// A batch member whose recipient only reverts when the Mailbox is called
/// directly passes the batch simulation but fails its own gas estimate. It is
/// removed from the batch; the other members are delivered together.
#[test]
#[ignore = "requires anvil and node on PATH and an installed, built monorepo; see tests/ethereum_test_chain"]
fn batch_member_whose_own_estimate_reverts_is_removed() {
    let env = env();
    init_tracing();
    let rt = batching_runtime();
    let dir = tempfile::tempdir().expect("tmp");
    rt.block_on(async {
        let harness = Harness::start(&env, funded_key(&env.rpc).await, dir.path()).await;
        let deadline = latest_timestamp(&env.rpc).await + 3;
        let first = succeeding_message(&env);
        let first_payload = harness.payload(&env, &first).await;
        let reverting = reverting_message(&env, deadline, "already known", true);
        let reverting_payload = harness.payload(&env, &reverting).await;
        let last = succeeding_message(&env);
        let last_payload = harness.payload(&env, &last).await;
        wait_until_timestamp(&env.rpc, deadline + 1).await;

        tokio::join!(
            harness.send(&first_payload),
            harness.send(&reverting_payload),
            harness.send(&last_payload)
        );

        assert!(
            harness
                .wait_for(
                    &[&first, &last],
                    &[&reverting_payload],
                    Duration::from_secs(30)
                )
                .await,
            "reverting payload: {:?}",
            harness.status(&reverting_payload).await
        );
        assert!(harness.counter("batched_transactions", None) >= 3);
        assert_eq!(
            harness.status(&reverting_payload).await,
            Some(PayloadStatus::Dropped(PayloadDropReason::FailedSimulation))
        );
        assert!(!harness.mailbox.delivered(reverting.id()).await.unwrap());
        assert_eq!(harness.preflight_retries(), 0);
    });
    rt.shutdown_timeout(Duration::from_secs(5));
}

/// When every batch member fails the batch simulation with the test contracts'
/// simulated delivery failure, the batch is dropped (after at most the bounded
/// number of attempts in builds with the `integration_test` feature), and a
/// later transaction is delivered.
#[test]
#[ignore = "requires anvil and node on PATH and an installed, built monorepo; see tests/ethereum_test_chain"]
fn batch_whose_members_all_fail_simulation_is_dropped() {
    let env = env();
    init_tracing();
    let rt = batching_runtime();
    let dir = tempfile::tempdir().expect("tmp");
    rt.block_on(async {
        let harness = Harness::start(&env, funded_key(&env.rpc).await, dir.path()).await;
        let deadline = latest_timestamp(&env.rpc).await + 3;
        let first = reverting_message(&env, deadline, "block hash ends in 0", false);
        let first_payload = harness.payload(&env, &first).await;
        let second = reverting_message(&env, deadline, "block hash ends in 0", false);
        let second_payload = harness.payload(&env, &second).await;
        let succeeding = succeeding_message(&env);
        let succeeding_payload = harness.payload(&env, &succeeding).await;
        wait_until_timestamp(&env.rpc, deadline + 1).await;

        tokio::join!(harness.send(&first_payload), harness.send(&second_payload));
        tokio::time::sleep(Duration::from_millis(300)).await;
        harness.send(&succeeding_payload).await;

        assert!(
            harness
                .wait_for(
                    &[&succeeding],
                    &[&first_payload, &second_payload],
                    Duration::from_secs(30)
                )
                .await,
            "first: {:?}, second: {:?}",
            harness.status(&first_payload).await,
            harness.status(&second_payload).await
        );
        assert!(harness.counter("batched_transactions", None) >= 2);
        let expected_retries = if cfg!(feature = "integration_test") {
            4
        } else {
            0
        };
        assert_eq!(harness.preflight_retries(), expected_retries);
    });
    rt.shutdown_timeout(Duration::from_secs(5));
}
