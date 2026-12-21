use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc,
};
use std::time::Duration;

use ethers::utils::hex;
use ethers_prometheus::middleware::PrometheusMiddlewareConf;
use eyre::eyre;
use prometheus::Registry;
use reqwest::Url;
use tokio::time::error::Elapsed;

use hyperlane_base::db::DB;
use hyperlane_base::settings::{
    ChainConf, ChainConnectionConf, CoreContractAddresses, IndexSettings, Settings, SignerConf,
    TracingConfig,
};
use hyperlane_base::{
    AgentMetadata, AgentMetrics, BaseAgent, ChainMetrics, CoreMetrics, RuntimeMetrics,
};
use hyperlane_core::{
    config::OpSubmissionConfig, HyperlaneDomain, IndexMode, KnownHyperlaneDomain, ReorgPeriod, H256,
};
use hyperlane_ethereum as h_eth;
use lander::DispatcherMetrics;

use crate::scraper_websocket::{AuthorityCommand, ScraperAuthorityReceiver};
use crate::settings::{matching_list::MatchingList, RelayerSettings};

use super::{
    spawn_cancellable_blocking, CriticalErrorSource, CriticalErrorTracker, Relayer,
    PROD_CHAIN_BUILD_RETRY,
};

struct UnavailableCursorSync {
    domain: HyperlaneDomain,
    attempts: std::sync::atomic::AtomicUsize,
}

#[async_trait::async_trait]
impl super::ContractSyncer<super::HyperlaneMessage> for UnavailableCursorSync {
    async fn cursor(
        &self,
        _: IndexSettings,
    ) -> eyre::Result<Box<dyn super::ContractSyncCursor<super::HyperlaneMessage>>> {
        self.attempts.fetch_add(1, Ordering::Relaxed);
        Err(eyre!("gas indexer unavailable"))
    }

    async fn sync(&self, _: &'static str, _: super::SyncOptions<super::HyperlaneMessage>) {
        panic!("sync cannot start without a cursor");
    }

    fn domain(&self) -> &HyperlaneDomain {
        &self.domain
    }

    fn get_broadcaster(&self) -> Option<super::BroadcastMpscSender<super::IndexingNotification>> {
        None
    }
}

#[tokio::test(start_paused = true)]
async fn cursor_failure_retries_without_exiting_and_remains_cancellable() {
    let sync = Arc::new(UnavailableCursorSync {
        domain: HyperlaneDomain::Known(KnownHyperlaneDomain::Base),
        attempts: std::sync::atomic::AtomicUsize::new(0),
    });
    let worker_sync = sync.clone();
    let errors = generate_test_critical_error_tracker(&generate_test_chain_metrics());
    let task = tokio::spawn(async move {
        Relayer::rpc_sync_task(
            &worker_sync.domain,
            IndexSettings::default(),
            worker_sync.clone(),
            errors,
            crate::scraper_websocket::Kind::Gas,
            None,
            None,
        )
        .await;
    });
    tokio::time::sleep(Duration::from_secs(6)).await;
    assert!(sync.attempts.load(Ordering::Relaxed) > super::CURSOR_INSTANTIATION_ATTEMPTS);
    assert!(
        !task.is_finished(),
        "cursor failures must not restart healthy sibling indexers"
    );
    task.abort();
    assert!(task
        .await
        .expect_err("cutover can cancel retries")
        .is_cancelled());
}

#[tokio::test]
async fn cancelled_blocking_task_is_signalled_to_stop() {
    let (started_tx, started_rx) = tokio::sync::oneshot::channel();
    let stopped = Arc::new(AtomicBool::new(false));
    let worker_stopped = stopped.clone();
    let task = tokio::spawn(spawn_cancellable_blocking(move |cancellation| {
        started_tx.send(()).expect("signal worker started");
        while !cancellation.load(Ordering::Relaxed) {
            std::thread::yield_now();
        }
        worker_stopped.store(true, Ordering::Relaxed);
    }));

    started_rx.await.expect("worker started");
    task.abort();
    assert!(task.await.expect_err("task is cancelled").is_cancelled());
    tokio::time::timeout(Duration::from_secs(1), async {
        while !stopped.load(Ordering::Relaxed) {
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("blocking task observed cancellation");
}

fn generate_test_core_contract_addresses() -> CoreContractAddresses {
    CoreContractAddresses {
        mailbox: H256::from_slice(
            hex::decode("000000000000000000000000598facE78a4302f11E3de0bee1894Da0b2Cb71F8")
                .unwrap()
                .as_slice(),
        ),
        interchain_gas_paymaster: H256::from_slice(
            hex::decode("000000000000000000000000c756cFc1b7d0d4646589EDf10eD54b201237F5e8")
                .unwrap()
                .as_slice(),
        ),
        validator_announce: H256::from_slice(
            hex::decode("0000000000000000000000001b33611fCc073aB0737011d5512EF673Bff74962")
                .unwrap()
                .as_slice(),
        ),
        merkle_tree_hook: H256::from_slice(
            hex::decode("000000000000000000000000AD34A66Bf6dB18E858F6B686557075568c6E031C")
                .unwrap()
                .as_slice(),
        ),
    }
}

fn generate_test_chain_conf(
    domain: HyperlaneDomain,
    signer: Option<SignerConf>,
    rpc: &str,
) -> ChainConf {
    ChainConf {
        domain,
        signer,
        ccs_signer: None,
        identity: None,
        submitter: Default::default(),
        estimated_block_time: Duration::from_secs_f64(1.1),
        reorg_period: ReorgPeriod::None,
        addresses: generate_test_core_contract_addresses(),
        connection: ChainConnectionConf::Ethereum(h_eth::ConnectionConf {
            rpc_connection: h_eth::RpcConnectionConf::Http {
                url: Url::parse(rpc).unwrap().into(),
            },
            transaction_overrides: h_eth::TransactionOverrides {
                gas_price: None,
                gas_limit: None,
                max_fee_per_gas: None,
                max_priority_fee_per_gas: None,
                ..Default::default()
            },
            op_submission_config: OpSubmissionConfig {
                batch_contract_address: None,
                max_batch_size: 1,
                ..Default::default()
            },
            consider_null_transaction_receipt: false,
            fallback_hedge: None,
            mev_submission: None,
            shared_fallback_client: Default::default(),
        }),
        metrics_conf: PrometheusMiddlewareConf {
            chain: None,
            rpc_role: Default::default(),
        },
        index: IndexSettings {
            from: 0,
            chunk_size: 1,
            mode: IndexMode::Block,
            idle_sleep_duration: Duration::from_secs(5),
            configured_interval: None,
        },
        confirmations: Default::default(),
        chain_id: Default::default(),
        ignore_reorg_reports: false,
        native_token: Default::default(),
    }
}

fn generate_test_chain_metrics() -> ChainMetrics {
    ChainMetrics::test_default()
}

fn generate_test_critical_error_tracker(chain_metrics: &ChainMetrics) -> CriticalErrorTracker {
    CriticalErrorTracker::new(chain_metrics.clone())
}

#[tokio::test]
async fn scraper_handoff_during_rpc_retry_clears_only_indexing_errors() {
    let domain = HyperlaneDomain::Known(KnownHyperlaneDomain::Ethereum);
    let chain_metrics = generate_test_chain_metrics();
    let critical_errors = generate_test_critical_error_tracker(&chain_metrics);
    let metric = chain_metrics
        .critical_error
        .with_label_values(&[domain.name()]);
    for source in [
        CriticalErrorSource::MessageSync,
        CriticalErrorSource::MerkleTreeHookSync,
        CriticalErrorSource::GasPaymentSync,
        CriticalErrorSource::Destination,
    ] {
        critical_errors.record(&domain, source, &eyre!("failed"), "failed");
    }

    let (sender, mut authority) = ScraperAuthorityReceiver::test_channel(domain.id());
    let grant_authority = tokio::spawn(async move {
        tokio::task::yield_now().await;
        sender
            .send(AuthorityCommand {
                desired: true,
                generation: 1,
            })
            .expect("grant scraper authority during RPC retry");
    });
    let mut authority_channel_open = true;
    Relayer::wait_for_rpc_retry(
        &mut authority,
        &mut authority_channel_open,
        &domain,
        &critical_errors,
        Duration::from_secs(60),
    )
    .await;
    grant_authority.await.expect("authority grant task");

    assert!(authority_channel_open);
    assert_eq!(metric.get(), 1, "destination error must remain active");
    critical_errors.clear(&domain, CriticalErrorSource::Destination);
    assert_eq!(metric.get(), 0, "all RPC indexing errors were cleared");
}

/// Builds a test RelayerSetting
fn generate_test_relayer_settings(
    db_path: &Path,
    chains: Vec<(String, ChainConf)>,
    origin_chains: &[HyperlaneDomain],
    destination_chains: &[HyperlaneDomain],
    metrics_port: u16,
) -> RelayerSettings {
    let chains = chains
        .into_iter()
        .map(|(_, conf)| (conf.domain.clone(), conf))
        .collect::<HashMap<_, _>>();

    let domains = chains
        .keys()
        .map(|domain| (domain.name().to_string(), domain.clone()))
        .collect();

    RelayerSettings {
        message_activity_database_url: None,
        base: Settings {
            domains,
            chains,
            metrics_port,
            tracing: TracingConfig::default(),
        },
        db: db_path.to_path_buf(),
        origin_chains: origin_chains.iter().cloned().collect(),
        destination_chains: destination_chains.iter().cloned().collect(),
        gas_payment_enforcement: Vec::new(),
        whitelist: MatchingList::default(),
        blacklist: MatchingList::default(),
        ccip_read_allowed_domains: Default::default(),
        address_blacklist: Vec::new(),
        runtime_denylist: None,
        transaction_gas_limit: None,
        skip_transaction_gas_limit_for: HashSet::new(),
        allow_local_checkpoint_syncers: true,
        metric_app_contexts: Vec::new().into(),
        allow_contract_call_caching: true,
        ism_cache_configs: Default::default(),
        max_retries: 1,
        tx_id_indexing_enabled: true,
        igp_indexing_enabled: true,
        websocket_url: None,
        reorg_period_overrides: Default::default(),
        relay_api_enabled: false,
        relay_api_port: None,
        relay_api_rate_limit_max_requests: None,
        relay_api_rate_limit_window_secs: None,
        relay_api_cors_origins: Vec::new(),
    }
}

#[test]
fn scraper_websocket_uses_effective_rpc_depth_for_selected_domains() {
    let dir = tempfile::tempdir().expect("test database");
    let mut chain = generate_test_chain_conf(
        HyperlaneDomain::Known(KnownHyperlaneDomain::Base),
        None,
        "http://localhost:8545",
    );
    let mut settings = generate_test_relayer_settings(dir.path(), vec![], &[], &[], 0);
    settings.websocket_url = Some(Url::parse("ws://localhost/agents").expect("URL").into());
    settings
        .reorg_period_overrides
        .insert("base".into(), ReorgPeriod::from_blocks(3));
    for depth in [0, 2] {
        chain.reorg_period = ReorgPeriod::from_blocks(depth);
        assert_eq!(
            settings
                .scraper_confirmations(&chain)
                .expect("effective depth"),
            Some(depth)
        );
    }
    chain.reorg_period = ReorgPeriod::Tag("finalized".into());
    let error = settings
        .scraper_confirmations(&chain)
        .expect_err("tag cannot become canonical");
    assert!(error.to_string().contains("numeric reorg period for base"));

    settings.reorg_period_overrides.clear();
    assert_eq!(
        settings
            .scraper_confirmations(&chain)
            .expect("canonical domain"),
        None
    );
    settings
        .reorg_period_overrides
        .insert("base".into(), ReorgPeriod::from_blocks(3));
    settings.websocket_url = None;
    assert_eq!(
        settings
            .scraper_confirmations(&chain)
            .expect("RPC-only tag"),
        None
    );
}

#[tokio::test]
#[tracing_test::traced_test]
async fn test_failed_build_destinations() {
    let temp_dir = tempfile::tempdir().unwrap();
    let db_path = temp_dir.path();

    let chains = vec![
        (
            KnownHyperlaneDomain::Arbitrum.to_string(),
            generate_test_chain_conf(
                HyperlaneDomain::Known(KnownHyperlaneDomain::Arbitrum),
                None,
                // these urls are not expected to be live
                "http://localhost:8545",
            ),
        ),
        (
            KnownHyperlaneDomain::Ethereum.to_string(),
            generate_test_chain_conf(
                HyperlaneDomain::Known(KnownHyperlaneDomain::Ethereum),
                None,
                // these urls are not expected to be live
                "http://localhost:8545",
            ),
        ),
    ];
    let origin_chains = &[
        HyperlaneDomain::Known(KnownHyperlaneDomain::Arbitrum),
        HyperlaneDomain::Known(KnownHyperlaneDomain::Ethereum),
        HyperlaneDomain::Known(KnownHyperlaneDomain::Optimism),
    ];
    let destination_chains = &[
        HyperlaneDomain::Known(KnownHyperlaneDomain::Arbitrum),
        HyperlaneDomain::Known(KnownHyperlaneDomain::Ethereum),
        HyperlaneDomain::Known(KnownHyperlaneDomain::Optimism),
    ];
    let metrics_port = 27001;
    let settings = generate_test_relayer_settings(
        db_path,
        chains,
        origin_chains,
        destination_chains,
        metrics_port,
    );

    let registry = Registry::new();
    let core_metrics = Arc::new(CoreMetrics::new("relayer", 4000, registry).unwrap());
    let chain_metrics = generate_test_chain_metrics();
    let critical_errors = generate_test_critical_error_tracker(&chain_metrics);

    let db = DB::from_path(db_path).unwrap();

    let dispatcher_metrics = DispatcherMetrics::new(core_metrics.registry())
        .expect("Creating dispatcher metrics is infallible");

    let destinations = Relayer::build_destinations(
        &settings,
        db,
        core_metrics,
        &critical_errors,
        dispatcher_metrics,
    )
    .await;

    assert_eq!(destinations.len(), 2);
    assert!(destinations.contains_key(&HyperlaneDomain::Known(KnownHyperlaneDomain::Arbitrum)));
    assert!(destinations.contains_key(&HyperlaneDomain::Known(KnownHyperlaneDomain::Ethereum)));

    // Arbitrum chain should not have any errors because it's ChainConf exists
    let metric = chain_metrics
        .critical_error
        .get_metric_with_label_values(&["arbitrum"])
        .unwrap();
    assert_eq!(metric.get(), 0);

    // Ethereum chain should not have any errors because it's ChainConf exists
    let metric = chain_metrics
        .critical_error
        .get_metric_with_label_values(&["ethereum"])
        .unwrap();
    assert_eq!(metric.get(), 0);

    // Optimism chain should error because it is missing ChainConf
    let metric = chain_metrics
        .critical_error
        .get_metric_with_label_values(&["optimism"])
        .unwrap();
    assert_eq!(metric.get(), 1);
}

#[tokio::test(start_paused = true)]
async fn invalid_destination_identity_fails_without_retries_or_rpc() {
    let temp_dir = tempfile::tempdir().unwrap();
    let rpc = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    rpc.set_nonblocking(true).unwrap();
    let domain = HyperlaneDomain::Known(KnownHyperlaneDomain::Ethereum);
    let mut chain = generate_test_chain_conf(
        domain.clone(),
        None,
        &format!("http://{}", rpc.local_addr().unwrap()),
    );
    chain.identity = Some(SignerConf::HexKey {
        key: H256::from_low_u64_be(1).into(),
    });
    let settings = generate_test_relayer_settings(
        temp_dir.path(),
        vec![(domain.name().to_string(), chain)],
        &[],
        std::slice::from_ref(&domain),
        27001,
    );
    let core_metrics = Arc::new(CoreMetrics::new("relayer", 4000, Registry::new()).unwrap());
    let chain_metrics = generate_test_chain_metrics();
    let critical_errors = generate_test_critical_error_tracker(&chain_metrics);
    let dispatcher_metrics = DispatcherMetrics::new(core_metrics.registry()).unwrap();
    let db = DB::from_path(temp_dir.path()).unwrap();
    let started = tokio::time::Instant::now();

    let destinations = Relayer::build_destinations(
        &settings,
        db,
        core_metrics,
        &critical_errors,
        dispatcher_metrics,
    )
    .await;

    assert!(destinations.is_empty());
    assert_eq!(started.elapsed(), Duration::ZERO);
    assert_eq!(
        chain_metrics
            .critical_error
            .with_label_values(&[domain.name()])
            .get(),
        1
    );
    assert_eq!(
        rpc.accept().unwrap_err().kind(),
        std::io::ErrorKind::WouldBlock,
        "invalid configuration must fail before contacting RPC"
    );
}

#[tracing_test::traced_test]
#[tokio::test]
async fn test_failed_build_origin() {
    let temp_dir = tempfile::tempdir().unwrap();
    let db_path = temp_dir.path();

    let chains = vec![(
        KnownHyperlaneDomain::Arbitrum.to_string(),
        generate_test_chain_conf(
            HyperlaneDomain::Known(KnownHyperlaneDomain::Arbitrum),
            None,
            // these urls are not expected to be live
            "http://localhost:8545",
        ),
    )];
    let origin_chains = &[
        HyperlaneDomain::Known(KnownHyperlaneDomain::Arbitrum),
        HyperlaneDomain::Known(KnownHyperlaneDomain::Ethereum),
        HyperlaneDomain::Known(KnownHyperlaneDomain::Optimism),
    ];
    let destination_chains = &[
        HyperlaneDomain::Known(KnownHyperlaneDomain::Arbitrum),
        HyperlaneDomain::Known(KnownHyperlaneDomain::Ethereum),
        HyperlaneDomain::Known(KnownHyperlaneDomain::Optimism),
    ];
    let metrics_port = 27002;
    let settings = generate_test_relayer_settings(
        db_path,
        chains,
        origin_chains,
        destination_chains,
        metrics_port,
    );

    let registry = Registry::new();
    let core_metrics = CoreMetrics::new("relayer", 4000, registry).unwrap();
    let chain_metrics = generate_test_chain_metrics();
    let critical_errors = generate_test_critical_error_tracker(&chain_metrics);

    let db = DB::from_path(db_path).expect("Failed to initialize database");
    let origins =
        Relayer::build_origins(&settings, db, Arc::new(core_metrics), &critical_errors).await;

    assert_eq!(origins.len(), 1);
    assert!(origins.contains_key(&HyperlaneDomain::Known(KnownHyperlaneDomain::Arbitrum)));

    // Arbitrum chain should not have any errors because it's ChainConf exists
    let metric = chain_metrics
        .critical_error
        .get_metric_with_label_values(&["arbitrum"])
        .unwrap();
    assert_eq!(metric.get(), 0);

    // Ethereum chain should error because it is missing ChainConf
    let metric = chain_metrics
        .critical_error
        .get_metric_with_label_values(&["ethereum"])
        .unwrap();
    assert_eq!(metric.get(), 1);

    // Optimism chain should error because it is missing ChainConf
    let metric = chain_metrics
        .critical_error
        .get_metric_with_label_values(&["optimism"])
        .unwrap();
    assert_eq!(metric.get(), 1);
}

async fn build_relayer(settings: RelayerSettings) -> eyre::Result<Relayer> {
    let agent_metadata = AgentMetadata::new("relayer_git_hash".into());

    let metrics = settings.as_ref().metrics("relayer")?;
    let task_monitor = tokio_metrics::TaskMonitor::new();
    let agent_metrics = AgentMetrics::new(&metrics)?;
    let chain_metrics = ChainMetrics::new(&metrics)?;
    let runtime_metrics = RuntimeMetrics::new(&metrics, task_monitor)?;

    let (_, tokio_server) = console_subscriber::ConsoleLayer::new();

    Relayer::from_settings(
        agent_metadata,
        settings,
        metrics,
        agent_metrics,
        chain_metrics,
        runtime_metrics,
        tokio_server,
    )
    .await
}

async fn check_relayer_metrics(agent: Relayer, metrics_port: u16, chain_count: u32) {
    let _ = tokio::task::spawn(async move {
        agent.run().await;
    });

    let metrics_url = format!("http://localhost:{metrics_port}/metrics");
    let sleep_duration = Duration::from_millis(200);
    let metrics = "hyperlane_critical_error";
    loop {
        let res = reqwest::get(&metrics_url).await;
        let response = match res {
            Ok(s) => s,
            _ => {
                tokio::time::sleep(sleep_duration).await;
                continue;
            }
        };

        let status = response.status();
        if status.is_success() {
            if let Ok(body) = response.text().await {
                let matched_lines: eyre::Result<Vec<u32>> = body
                    .lines()
                    .filter(|l| l.starts_with(metrics))
                    .map(|l| {
                        let value = l.rsplit_once(' ').ok_or(eyre!("Unknown metric format"))?.1;
                        Ok(value.parse::<u32>()?)
                    })
                    .collect();
                let failed_chain_count: u32 = matched_lines.unwrap_or_default().iter().sum();

                if failed_chain_count == chain_count {
                    break;
                }
            }
        }
        tokio::time::sleep(sleep_duration).await;
    }
}

/// Run relayer for 50s to ensure it doesn't crash
async fn test_relayer_started_successfully(
    agent: Relayer,
    metrics_port: u16,
    failed_chain_count: u32,
) -> Result<(), Elapsed> {
    let future = check_relayer_metrics(agent, metrics_port, failed_chain_count);
    tokio::time::timeout(Duration::from_secs(50), future).await
}

#[tokio::test]
async fn test_from_settings_rejects_unavailable_runtime_denylist_without_cache() {
    let temp_dir = tempfile::tempdir().expect("tempdir");
    let mut settings = generate_test_relayer_settings(temp_dir.path(), vec![], &[], &[], 0);
    settings.runtime_denylist = Some(crate::msg::runtime_denylist::RuntimeDenylistConf {
        url: Url::from_file_path(temp_dir.path().join("missing-feed.json")).expect("file URL"),
        poll_interval: Duration::from_secs(60),
        cache_path: temp_dir.path().join("runtime_denylist_cache.json"),
    });

    let error = build_relayer(settings)
        .await
        .expect_err("relayer startup must propagate the failed policy load");
    assert!(format!("{error:#}").contains("refusing to start without a policy"));
}

#[tracing_test::traced_test]
#[tokio::test]
async fn test_from_settings_and_run_happy_path() {
    let temp_dir = tempfile::tempdir().unwrap();
    let db_path = temp_dir.path();
    let chains = vec![(
        "arbitrum".to_string(),
        generate_test_chain_conf(
            HyperlaneDomain::Known(KnownHyperlaneDomain::Arbitrum),
            None,
            // these urls are not expected to be live
            "http://localhost:8545",
        ),
    )];
    let origin_chains = &[HyperlaneDomain::Known(KnownHyperlaneDomain::Arbitrum)];
    let destination_chains = &[HyperlaneDomain::Known(KnownHyperlaneDomain::Arbitrum)];
    let metrics_port = 27003;
    let settings = generate_test_relayer_settings(
        db_path,
        chains,
        origin_chains,
        destination_chains,
        metrics_port,
    );

    let agent = build_relayer(settings)
        .await
        .expect("Failed to build relayer");

    let failed_chain_count = 1;
    assert!(
        test_relayer_started_successfully(agent, metrics_port, failed_chain_count)
            .await
            .is_ok()
    );
}

#[tracing_test::traced_test]
#[tokio::test]
async fn test_from_settings_and_run_missing_chain_configs() {
    let temp_dir = tempfile::tempdir().unwrap();
    let db_path = temp_dir.path();
    let chains = vec![(
        "arbitrum".to_string(),
        generate_test_chain_conf(
            HyperlaneDomain::Known(KnownHyperlaneDomain::Arbitrum),
            None,
            // these urls are not expected to be live
            "http://localhost:8545",
        ),
    )];
    let origin_chains = &[
        HyperlaneDomain::Known(KnownHyperlaneDomain::Arbitrum),
        HyperlaneDomain::Known(KnownHyperlaneDomain::Ethereum),
        HyperlaneDomain::Known(KnownHyperlaneDomain::Optimism),
    ];
    let destination_chains = &[
        HyperlaneDomain::Known(KnownHyperlaneDomain::Arbitrum),
        HyperlaneDomain::Known(KnownHyperlaneDomain::Ethereum),
        HyperlaneDomain::Known(KnownHyperlaneDomain::Optimism),
    ];
    let metrics_port = 27004;
    let settings = generate_test_relayer_settings(
        db_path,
        chains,
        origin_chains,
        destination_chains,
        metrics_port,
    );

    let agent = build_relayer(settings)
        .await
        .expect("Failed to build relayer");

    let failed_chain_count = 3;
    assert!(
        test_relayer_started_successfully(agent, metrics_port, failed_chain_count)
            .await
            .is_ok()
    );
}

#[tracing_test::traced_test]
#[tokio::test]
async fn test_from_settings_and_run_bad_rpc() {
    let temp_dir = tempfile::tempdir().unwrap();
    let db_path = temp_dir.path();

    let chains = vec![(
        KnownHyperlaneDomain::Arbitrum.to_string(),
        generate_test_chain_conf(
            HyperlaneDomain::Known(KnownHyperlaneDomain::Arbitrum),
            None,
            // these urls are not expected to be live
            "http://localhost:9999/rpc",
        ),
    )];
    let origin_chains = &[HyperlaneDomain::Known(KnownHyperlaneDomain::Arbitrum)];
    let destination_chains = &[HyperlaneDomain::Known(KnownHyperlaneDomain::Arbitrum)];
    let metrics_port = 27005;
    let settings = generate_test_relayer_settings(
        db_path,
        chains,
        origin_chains,
        destination_chains,
        metrics_port,
    );

    let agent = build_relayer(settings)
        .await
        .expect("Failed to build relayer");

    let failed_chain_count = 1;
    assert!(
        test_relayer_started_successfully(agent, metrics_port, failed_chain_count)
            .await
            .is_ok()
    );
}

#[tracing_test::traced_test]
#[tokio::test]
async fn test_from_settings_and_run_less_destinations() {
    let temp_dir = tempfile::tempdir().unwrap();
    let db_path = temp_dir.path();

    let chains = vec![
        (
            KnownHyperlaneDomain::Arbitrum.to_string(),
            generate_test_chain_conf(
                HyperlaneDomain::Known(KnownHyperlaneDomain::Arbitrum),
                None,
                // these urls are not expected to be live
                "http://localhost:8545",
            ),
        ),
        (
            KnownHyperlaneDomain::Ethereum.to_string(),
            generate_test_chain_conf(
                HyperlaneDomain::Known(KnownHyperlaneDomain::Ethereum),
                None,
                // these urls are not expected to be live
                "http://localhost:8545",
            ),
        ),
    ];
    let origin_chains = &[
        HyperlaneDomain::Known(KnownHyperlaneDomain::Arbitrum),
        HyperlaneDomain::Known(KnownHyperlaneDomain::Ethereum),
        HyperlaneDomain::Known(KnownHyperlaneDomain::Optimism),
    ];
    let destination_chains = &[HyperlaneDomain::Known(KnownHyperlaneDomain::Arbitrum)];
    let metrics_port = 27006;
    let settings = generate_test_relayer_settings(
        db_path,
        chains,
        origin_chains,
        destination_chains,
        metrics_port,
    );

    let agent = build_relayer(settings)
        .await
        .expect("Failed to build relayer");

    let failed_chain_count = 3;
    assert!(
        test_relayer_started_successfully(agent, metrics_port, failed_chain_count)
            .await
            .is_ok()
    );
}

#[tracing_test::traced_test]
#[tokio::test]
async fn test_from_settings_and_run_bad_signer() {
    let temp_dir = tempfile::tempdir().unwrap();
    let db_path = temp_dir.path();
    let chains = vec![(
        "arbitrum".to_string(),
        generate_test_chain_conf(
            HyperlaneDomain::Known(KnownHyperlaneDomain::Arbitrum),
            Some(SignerConf::HexKey {
                key: H256::zero().into(),
            }),
            // these urls are not expected to be live
            "http://localhost:8545",
        ),
    )];
    let origin_chains = &[HyperlaneDomain::Known(KnownHyperlaneDomain::Arbitrum)];
    let destination_chains = &[HyperlaneDomain::Known(KnownHyperlaneDomain::Arbitrum)];
    let metrics_port = 27007;
    let settings = generate_test_relayer_settings(
        db_path,
        chains,
        origin_chains,
        destination_chains,
        metrics_port,
    );

    let agent = build_relayer(settings)
        .await
        .expect("Failed to build relayer");

    let failed_chain_count = 1;
    assert!(
        test_relayer_started_successfully(agent, metrics_port, failed_chain_count)
            .await
            .is_ok()
    );
}

#[tokio::test(start_paused = true)]
async fn build_chain_with_retries_recovers_from_transient_failures() {
    use std::sync::atomic::AtomicUsize;

    let domain = HyperlaneDomain::Known(KnownHyperlaneDomain::Ethereum);
    let calls = Arc::new(AtomicUsize::new(0));
    let calls_inner = calls.clone();
    let started = tokio::time::Instant::now();

    let result: Result<u32, String> =
        Relayer::build_chain_with_retries(&domain, "origin", PROD_CHAIN_BUILD_RETRY, || {
            let calls_inner = calls_inner.clone();
            async move {
                let attempt = calls_inner.fetch_add(1, Ordering::SeqCst) + 1;
                if attempt < 3 {
                    Err(format!("transient failure {attempt}"))
                } else {
                    Ok(42)
                }
            }
        })
        .await;

    assert_eq!(result, Ok(42));
    assert_eq!(calls.load(Ordering::SeqCst), 3);
    assert_eq!(started.elapsed(), Duration::from_secs(6));
}

#[tokio::test(start_paused = true)]
async fn build_chain_with_retries_surfaces_persistent_failure() {
    use std::sync::atomic::AtomicUsize;

    let domain = HyperlaneDomain::Known(KnownHyperlaneDomain::Ethereum);
    let calls = Arc::new(AtomicUsize::new(0));
    let calls_inner = calls.clone();
    let started = tokio::time::Instant::now();

    let result: Result<u32, String> =
        Relayer::build_chain_with_retries(&domain, "destination", PROD_CHAIN_BUILD_RETRY, || {
            let calls_inner = calls_inner.clone();
            async move {
                let attempt = calls_inner.fetch_add(1, Ordering::SeqCst) + 1;
                Err::<u32, String>(format!("failure {attempt}"))
            }
        })
        .await;

    assert_eq!(result, Err("failure 5".to_string()));
    assert_eq!(calls.load(Ordering::SeqCst), 5);
    assert_eq!(started.elapsed(), Duration::from_secs(12));
}

#[tokio::test(start_paused = true)]
async fn build_chain_with_retries_preserves_slow_first_success() {
    let domain = HyperlaneDomain::Known(KnownHyperlaneDomain::Ethereum);
    let started = tokio::time::Instant::now();
    let mut calls = 0;

    let result =
        Relayer::build_chain_with_retries(&domain, "origin", PROD_CHAIN_BUILD_RETRY, || {
            calls += 1;
            async {
                tokio::time::sleep(Duration::from_secs(60)).await;
                Ok::<_, &'static str>(42)
            }
        })
        .await;

    assert_eq!(result, Ok(42));
    assert_eq!(calls, 1);
    assert_eq!(started.elapsed(), Duration::from_secs(60));
}

#[tokio::test(start_paused = true)]
async fn build_chain_with_retries_cancels_hanging_retry_after_slow_first_failure() {
    struct DropProbe(Arc<AtomicBool>);

    impl Drop for DropProbe {
        fn drop(&mut self) {
            self.0.store(true, Ordering::SeqCst);
        }
    }

    let domain = HyperlaneDomain::Known(KnownHyperlaneDomain::Ethereum);
    let cancelled = Arc::new(AtomicBool::new(false));
    let started = tokio::time::Instant::now();
    let mut calls = 0;

    let result =
        Relayer::build_chain_with_retries(&domain, "destination", PROD_CHAIN_BUILD_RETRY, || {
            calls += 1;
            let attempt = calls;
            let cancelled = cancelled.clone();
            async move {
                if attempt == 1 {
                    tokio::time::sleep(Duration::from_secs(60)).await;
                    return Err::<u32, _>("first RPC failure");
                }
                let _probe = DropProbe(cancelled);
                std::future::pending().await
            }
        })
        .await;

    assert_eq!(result, Err("first RPC failure"));
    assert_eq!(calls, 2);
    assert_eq!(started.elapsed(), Duration::from_secs(75));
    assert!(cancelled.load(Ordering::SeqCst));
}

#[tokio::test(start_paused = true)]
async fn build_chain_with_retries_preserves_latest_error_on_timeout() {
    let domain = HyperlaneDomain::Known(KnownHyperlaneDomain::Ethereum);
    let started = tokio::time::Instant::now();
    let mut calls = 0;

    let result =
        Relayer::build_chain_with_retries(&domain, "origin", PROD_CHAIN_BUILD_RETRY, || {
            calls += 1;
            let attempt = calls;
            async move {
                match attempt {
                    1 => Err::<u32, _>("first failure"),
                    2 => {
                        tokio::time::sleep(Duration::from_secs(5)).await;
                        Err("latest completed failure")
                    }
                    _ => {
                        tokio::time::sleep(Duration::from_secs(60)).await;
                        Err("failure beyond deadline")
                    }
                }
            }
        })
        .await;

    assert_eq!(result, Err("latest completed failure"));
    assert_eq!(calls, 3);
    assert_eq!(started.elapsed(), Duration::from_secs(15));
}

#[tokio::test(start_paused = true)]
async fn build_chain_with_retries_includes_backoff_in_budget() {
    let domain = HyperlaneDomain::Known(KnownHyperlaneDomain::Ethereum);
    let started = tokio::time::Instant::now();
    let mut calls = 0;

    let result =
        Relayer::build_chain_with_retries(&domain, "destination", PROD_CHAIN_BUILD_RETRY, || {
            calls += 1;
            let attempt = calls;
            async move {
                if attempt == 1 {
                    return Err::<u32, _>("first failure");
                }
                tokio::time::sleep(Duration::from_secs(10)).await;
                Err("retry failure")
            }
        })
        .await;

    assert_eq!(result, Err("retry failure"));
    assert_eq!(calls, 2, "budget expires during backoff before third build");
    assert_eq!(started.elapsed(), Duration::from_secs(15));
}

#[tokio::test(start_paused = true)]
async fn build_chain_with_retries_allows_recovery_within_budget() {
    let domain = HyperlaneDomain::Known(KnownHyperlaneDomain::Ethereum);
    let started = tokio::time::Instant::now();
    let mut calls = 0;

    let result =
        Relayer::build_chain_with_retries(&domain, "origin", PROD_CHAIN_BUILD_RETRY, || {
            calls += 1;
            let attempt = calls;
            async move {
                if attempt == 1 {
                    return Err("first failure");
                }
                tokio::time::sleep(Duration::from_secs(10)).await;
                Ok(42)
            }
        })
        .await;

    assert_eq!(result, Ok(42));
    assert_eq!(calls, 2);
    assert_eq!(started.elapsed(), Duration::from_secs(13));
}
