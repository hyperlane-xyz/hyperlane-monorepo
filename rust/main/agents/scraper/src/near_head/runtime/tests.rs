use std::sync::{
    atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering},
    Mutex,
};

use async_trait::async_trait;
use ethers::types::{H160, H256};
use eyre::{ensure, Result};
use futures::FutureExt;
use hyperlane_base::CoreMetrics;
use hyperlane_core::{BlockInfo, FinalizedEventState, KnownHyperlaneDomain};
use migration::MigratorTrait;
use sea_orm::{ConnectionTrait, Database, DatabaseConnection, DbBackend, Statement};
use testcontainers::{runners::AsyncRunner, ImageExt};
use testcontainers_modules::postgres::Postgres;

use super::*;
use crate::near_head::{
    source::{BlockSelector, Contracts, Event, EventBatch, EventData, Header},
    store::State,
};

struct Chain {
    forbid_calls: AtomicBool,
    head: AtomicU64,
    fail_latest: AtomicBool,
    tag: AtomicU64,
    fail_tag: AtomicBool,
    fail_events: AtomicBool,
    wrong_tag: AtomicBool,
    observations: AtomicUsize,
    observation_delay: Duration,
    event_reads: AtomicUsize,
    count_reads: AtomicUsize,
    fork_from: AtomicU64,
    fresh_headers: AtomicUsize,
    sequence: AtomicBool,
    counts: AtomicBool,
    count_values: Mutex<[u32; 2]>,
    first_counted_block: AtomicU64,
    pruned_below: AtomicU64,
    first_available_block: AtomicU64,
    archived_header: Mutex<Option<Header>>,
    /// Fail the next cached read at this height, as one RPC in a pool might.
    fail_header_once: AtomicU64,
    pruned_checkpoint: Mutex<Option<FinalizedEventState>>,
    indexing_tip: AtomicU64,
    fail_tip_counts: AtomicBool,
    tip_counts: Mutex<Option<[(Option<u32>, u32); 4]>>,
    events: Mutex<Vec<Event>>,
}

impl Chain {
    fn sequence_indexed(head: u64) -> Arc<Self> {
        Arc::new(Self {
            sequence: AtomicBool::new(true),
            counts: AtomicBool::new(false),
            ..Self::new(head, false)
        })
    }

    fn new(head: u64, fail_tag: bool) -> Self {
        Self {
            forbid_calls: AtomicBool::new(false),
            head: AtomicU64::new(head),
            fail_latest: AtomicBool::new(false),
            tag: AtomicU64::new(0),
            fail_tag: AtomicBool::new(fail_tag),
            fail_events: AtomicBool::new(false),
            wrong_tag: AtomicBool::new(false),
            observations: AtomicUsize::new(0),
            observation_delay: Duration::ZERO,
            event_reads: AtomicUsize::new(0),
            count_reads: AtomicUsize::new(0),
            fork_from: AtomicU64::new(u64::MAX),
            fresh_headers: AtomicUsize::new(0),
            sequence: AtomicBool::new(false),
            counts: AtomicBool::new(true),
            count_values: Mutex::new([0; 2]),
            first_counted_block: AtomicU64::new(0),
            pruned_below: AtomicU64::new(0),
            first_available_block: AtomicU64::new(0),
            archived_header: Mutex::default(),
            fail_header_once: AtomicU64::new(u64::MAX),
            pruned_checkpoint: Mutex::default(),
            indexing_tip: AtomicU64::new(u64::MAX),
            fail_tip_counts: AtomicBool::new(false),
            tip_counts: Mutex::new(None),
            events: Mutex::new(Vec::new()),
        }
    }
}

#[async_trait]
impl Source for Arc<Chain> {
    async fn header(&self, block: BlockSelector) -> Result<Header> {
        assert!(
            !self.forbid_calls.load(Ordering::SeqCst),
            "Header wake-up made a source call"
        );
        let tagged = matches!(&block, BlockSelector::Safe | BlockSelector::Finalized);
        let height = match block {
            BlockSelector::Height(height) => {
                ensure!(
                    self.fail_header_once
                        .compare_exchange(height, u64::MAX, Ordering::SeqCst, Ordering::SeqCst)
                        .is_err(),
                    "Header temporarily unavailable"
                );
                if let Some(header) = self
                    .archived_header
                    .lock()
                    .unwrap()
                    .as_ref()
                    .filter(|header| header.height == height)
                {
                    return Ok(header.clone());
                }
                height
            }
            BlockSelector::Safe | BlockSelector::Finalized => {
                ensure!(!self.fail_tag.load(Ordering::SeqCst), "Tag unavailable");
                self.tag.load(Ordering::SeqCst)
            }
            BlockSelector::Latest => {
                self.observations.fetch_add(1, Ordering::SeqCst);
                ensure!(
                    !self.fail_latest.load(Ordering::SeqCst),
                    "Latest head unavailable"
                );
                if !self.observation_delay.is_zero() {
                    sleep(self.observation_delay).await;
                }
                self.head.load(Ordering::SeqCst)
            }
        };
        ensure!(
            height >= self.first_available_block.load(Ordering::SeqCst),
            "Checkpoint pruned"
        );
        ensure!(height <= self.head.load(Ordering::SeqCst), "Unknown height");
        Ok(Header {
            height,
            timestamp: 1,
            hash: if (tagged && self.wrong_tag.load(Ordering::SeqCst))
                || height >= self.fork_from.load(Ordering::SeqCst)
            {
                H256::repeat_byte(99)
            } else {
                H256::from_low_u64_be(height.saturating_add(1))
            },
            parent: H256::from_low_u64_be(height),
        })
    }

    async fn pruned_checkpoint(&self, height: u64) -> Result<Option<FinalizedEventState>> {
        if height >= self.first_available_block.load(Ordering::SeqCst) {
            return Ok(None);
        }
        Ok(self.pruned_checkpoint.lock().expect("proof").clone())
    }

    async fn events(&self, start: u64, end: u64) -> Result<Vec<Event>> {
        assert!(
            !self.forbid_calls.load(Ordering::SeqCst),
            "Header wake-up made a source call"
        );
        self.event_reads.fetch_add(1, Ordering::SeqCst);
        ensure!(!self.fail_events.load(Ordering::SeqCst), "Logs unavailable");
        Ok(self
            .events
            .lock()
            .unwrap()
            .iter()
            .filter(|event| event.block_number >= start && event.block_number <= end)
            .cloned()
            .collect())
    }

    async fn fresh_header(&self, block: BlockSelector) -> Result<Header> {
        assert!(
            !self.forbid_calls.load(Ordering::SeqCst),
            "Header wake-up made a source call"
        );
        self.fresh_headers.fetch_add(1, Ordering::SeqCst);
        self.header(block).await
    }

    async fn events_after(&self, start: u64, end: u64, sequences: [u32; 4]) -> Result<EventBatch> {
        assert!(
            !self.forbid_calls.load(Ordering::SeqCst),
            "Header wake-up made a source call"
        );
        let sequence = self.sequence.load(Ordering::SeqCst);
        let floor = self.first_available_block.load(Ordering::SeqCst);
        let mut events = self
            .events(if sequence { floor } else { start }, end)
            .await?;
        if sequence {
            events.retain(|event| match &event.data {
                EventData::Dispatch(msg) => msg.nonce >= sequences[0],
                EventData::Delivery(_) => event.sequence.is_none_or(|n| n >= sequences[1]),
                EventData::Gas { .. } => event.sequence.is_none_or(|n| n >= sequences[2]),
                EventData::Insertion { index, .. } => *index >= sequences[3],
            });
        }
        Ok(EventBatch {
            events,
            through: end,
        })
    }

    async fn counts(&self, hash: H256) -> Result<Option<[u32; 2]>> {
        assert!(
            !self.forbid_calls.load(Ordering::SeqCst),
            "Header wake-up made a source call"
        );
        self.count_reads.fetch_add(1, Ordering::SeqCst);
        // Header hashes encode height + 1.
        let height = hash.to_low_u64_be().saturating_sub(1);
        ensure!(
            height >= self.pruned_below.load(Ordering::SeqCst),
            "Historical state pruned"
        );
        Ok(self.counts.load(Ordering::SeqCst).then(|| {
            if height < self.first_counted_block.load(Ordering::SeqCst) {
                [0; 2]
            } else {
                *self.count_values.lock().expect("counts")
            }
        }))
    }

    fn has_historical_counts(&self) -> bool {
        !self.sequence.load(Ordering::SeqCst)
    }

    fn indexes_by_sequence(&self) -> bool {
        self.sequence.load(Ordering::SeqCst)
    }

    async fn indexing_tip(&self) -> Result<Option<u64>> {
        assert!(
            !self.forbid_calls.load(Ordering::SeqCst),
            "Header wake-up made a source call"
        );
        let tip = self.indexing_tip.load(Ordering::SeqCst);
        Ok((tip != u64::MAX).then_some(tip))
    }

    async fn tip_sequence_counts(&self) -> Result<Option<[(Option<u32>, u32); 4]>> {
        assert!(
            !self.forbid_calls.load(Ordering::SeqCst),
            "Header wake-up made a source call"
        );
        ensure!(
            !self.fail_tip_counts.load(Ordering::SeqCst),
            "Tip counts unavailable"
        );
        Ok(*self.tip_counts.lock().unwrap())
    }
}

fn gas_event(height: u64, index: u64) -> Event {
    Event {
        block_number: height,
        block_hash: H256::from_low_u64_be(height.saturating_add(1)),
        tx_hash: Some(H256::from_low_u64_be(index.saturating_add(10_000)).into()),
        tx_index: index,
        log_index: index,
        address: H160::repeat_byte(3).into(),
        sequence: None,
        data: EventData::Gas {
            message_id: H256::from_low_u64_be(index).into(),
            destination: 2,
            gas: "1".into(),
            payment: "1".into(),
        },
    }
}

fn dispatch_event(height: u64, nonce: u32) -> Event {
    Event {
        block_number: height,
        block_hash: H256::from_low_u64_be(height.saturating_add(1)),
        tx_hash: Some(H256::from_low_u64_be(u64::from(nonce).saturating_add(10_000)).into()),
        tx_index: u64::from(nonce),
        log_index: u64::from(nonce),
        address: H160::repeat_byte(1).into(),
        sequence: Some(nonce),
        data: EventData::Dispatch(hyperlane_core::HyperlaneMessage {
            nonce,
            origin: 1,
            destination: 2,
            ..Default::default()
        }),
    }
}

fn contracts() -> Contracts {
    Contracts {
        mailbox: H160::repeat_byte(1).into(),
        hook: H160::repeat_byte(2).into(),
        paymaster: H160::repeat_byte(3).into(),
    }
}

async fn worker(db: DatabaseConnection, source: Arc<Chain>) -> Result<Arc<Worker>> {
    migration::Migrator::up(&db, None).await?;
    let store = Store { db, domain: 1 };
    store
        .initialize(&source.header(0u64.into()).await?, &contracts())
        .await?;
    let metrics = CoreMetrics::new("scraper", 0, prometheus::Registry::new())?;
    Ok(Arc::new(Worker {
        source: Box::new(source),
        store,
        domain: KnownHyperlaneDomain::Ethereum.into(),
        period: ReorgPeriod::Tag("finalized".into()),
        chunk_size: 20_000,
        poll_interval: Duration::from_millis(20),
        wakeup: watch::channel(IndexWakeup::default()).0,
        dispatch_wakeup: Arc::new(Notify::new()),
        receipt_wakeup: watch::channel(()).0,
        polled_head: watch::channel(0).0,
        polled_event_slots: watch::channel(None).0,
        critical_failure_grace: Duration::from_millis(60),
        chain_metrics: ChainMetrics::new(&metrics)?,
        sync_metrics: Arc::new(ContractSyncMetrics::new(&metrics)),
    }))
}

#[tokio::test]
async fn transient_failures_do_not_set_critical_error() {
    let mut failures = FailureStreak::default();
    let grace = Duration::from_millis(40);

    assert!(!failures.record(true, grace));
    sleep(Duration::from_millis(20)).await;
    assert!(!failures.record(true, grace));
    assert!(!failures.record(false, grace));
    sleep(Duration::from_millis(40)).await;
    assert!(!failures.record(true, grace));
    sleep(grace).await;
    assert!(failures.record(true, grace));
}

fn critical(worker: &Worker) -> i64 {
    worker
        .chain_metrics
        .critical_error
        .with_label_values(&[worker.domain.name()])
        .get()
}

#[tokio::test]
async fn newly_ingested_events_publish_immediately_and_full_pages_keep_draining() -> Result<()> {
    let postgres = Postgres::default().with_tag("16-alpine").start().await?;
    let db = Database::connect(format!(
        "postgresql://postgres:postgres@127.0.0.1:{}/postgres",
        postgres.get_host_port_ipv4(5432).await?
    ))
    .await?;
    let chain = Arc::new(Chain::new(2, false));
    chain.tag.store(2, Ordering::SeqCst);
    chain.events.lock().unwrap().extend(
        (0..999)
            .map(|index| gas_event(1, index))
            .chain((999..1500).map(|index| gas_event(2, index))),
    );
    let worker = worker(db, chain).await?;
    let mut cache = CountCache::default();

    assert!(worker.cycle(&mut cache).await?.more);
    let first = worker.store.state().await?.unwrap();
    assert_eq!((first.indexed, first.confirmed), (2, 1));
    assert!(!worker.cycle(&mut cache).await?.more);
    assert_eq!(worker.store.state().await?.unwrap().confirmed, 2);
    Ok(())
}

#[tokio::test]
async fn ingestion_errors_do_not_block_existing_publication() -> Result<()> {
    let postgres = Postgres::default().with_tag("16-alpine").start().await?;
    let db = Database::connect(format!(
        "postgresql://postgres:postgres@127.0.0.1:{}/postgres",
        postgres.get_host_port_ipv4(5432).await?
    ))
    .await?;
    let chain = Arc::new(Chain::new(2, false));
    chain.events.lock().unwrap().extend(
        (0..999)
            .map(|index| gas_event(1, index))
            .chain((999..1500).map(|index| gas_event(2, index))),
    );
    let worker = worker(db, chain.clone()).await?;
    let mut cache = CountCache::default();
    worker.cycle(&mut cache).await?;
    assert_eq!(worker.store.state().await?.unwrap().confirmed, 0);

    chain.head.store(3, Ordering::SeqCst);
    chain.tag.store(2, Ordering::SeqCst);
    chain.fail_events.store(true, Ordering::SeqCst);
    // A limited page keeps draining and reports the ingestion failure.
    let outcome = worker.cycle(&mut cache).await?;
    assert!(outcome.more && outcome.ingestion_failed);
    assert_eq!(worker.store.state().await?.unwrap().confirmed, 1);
    // Once the backlog is drained the ingestion error surfaces.
    assert!(worker.cycle(&mut cache).await.is_err());
    assert_eq!(worker.store.state().await?.unwrap().confirmed, 2);
    Ok(())
}

#[tokio::test]
async fn backlog_drains_without_polls_while_ingestion_fails_then_recovers() -> Result<()> {
    let postgres = Postgres::default().with_tag("16-alpine").start().await?;
    let db = Database::connect(format!(
        "postgresql://postgres:postgres@127.0.0.1:{}/postgres",
        postgres.get_host_port_ipv4(5432).await?
    ))
    .await?;
    let chain = Arc::new(Chain::new(2, false));
    chain.events.lock().unwrap().extend(
        (0..999)
            .map(|index| gas_event(1, index))
            .chain((999..1500).map(|index| gas_event(2, index))),
    );
    let worker = worker(db, chain.clone()).await?;
    worker.cycle(&mut CountCache::default()).await?;
    assert_eq!(worker.store.state().await?.unwrap().confirmed, 0);

    // A poll interval far beyond the test timeout: draining both pages proves
    // the limited page did not wait for a poll.
    let worker = Arc::new(Worker {
        poll_interval: Duration::from_secs(3_600),
        ..Arc::into_inner(worker).expect("sole worker handle")
    });
    chain.head.store(3, Ordering::SeqCst);
    chain.tag.store(2, Ordering::SeqCst);
    chain.fail_events.store(true, Ordering::SeqCst);
    let task = tokio::spawn({
        let worker = worker.clone();
        async move { worker.run_cycles(mpsc::channel(1).1).await }
    });
    wait_for(&worker, |state| {
        state.confirmed == 2 && critical(&worker) == 1
    })
    .await?;
    task.abort();
    assert!(task
        .await
        .expect_err("worker runs until aborted")
        .is_cancelled());

    // Critical clears once ingestion recovers.
    let worker = Arc::new(Worker {
        poll_interval: Duration::from_millis(20),
        ..Arc::into_inner(worker).expect("sole worker handle")
    });
    chain.fail_events.store(false, Ordering::SeqCst);
    let task = tokio::spawn({
        let worker = worker.clone();
        async move { worker.run_cycles(mpsc::channel(1).1).await }
    });
    wait_for(&worker, |state| {
        state.indexed == 3 && critical(&worker) == 0
    })
    .await?;
    task.abort();
    assert!(task
        .await
        .expect_err("worker runs until aborted")
        .is_cancelled());
    Ok(())
}

#[tokio::test]
async fn finality_tag_on_another_fork_releases_nothing() -> Result<()> {
    let postgres = Postgres::default().with_tag("16-alpine").start().await?;
    let db = Database::connect(format!(
        "postgresql://postgres:postgres@127.0.0.1:{}/postgres",
        postgres.get_host_port_ipv4(5432).await?
    ))
    .await?;
    let chain = Arc::new(Chain::new(2, false));
    chain.tag.store(1, Ordering::SeqCst);
    chain.events.lock().unwrap().push(gas_event(1, 0));
    let worker = worker(db, chain.clone()).await?;
    let mut cache = CountCache::default();
    worker.cycle(&mut cache).await?;
    assert_eq!(worker.store.state().await?.unwrap().confirmed, 1);

    chain.head.store(3, Ordering::SeqCst);
    chain.tag.store(2, Ordering::SeqCst);
    chain.wrong_tag.store(true, Ordering::SeqCst);
    chain.events.lock().unwrap().push(gas_event(3, 1));
    let error = worker.cycle(&mut cache).await.unwrap_err();
    assert!(
        format!("{error:#}").contains("Confirmation boundary is on another fork"),
        "unexpected error: {error:#}"
    );
    let state = worker.store.state().await?.unwrap();
    assert_eq!((state.indexed, state.confirmed), (3, 1));
    Ok(())
}

async fn wait_for(worker: &Worker, predicate: impl Fn(&State) -> bool) -> Result<()> {
    tokio::time::timeout(Duration::from_secs(15), async {
        loop {
            let state = worker
                .store
                .state()
                .await?
                .ok_or_else(|| eyre::eyre!("Missing worker state"))?;
            if predicate(&state) {
                return Ok::<_, eyre::Report>(());
            }
            sleep(Duration::from_millis(10)).await;
        }
    })
    .await??;
    Ok(())
}

#[tokio::test]
async fn confirmation_errors_survive_healthy_observations_and_recover() -> Result<()> {
    let postgres = Postgres::default().with_tag("16-alpine").start().await?;
    let db = Database::connect(format!(
        "postgresql://postgres:postgres@127.0.0.1:{}/postgres",
        postgres.get_host_port_ipv4(5432).await?
    ))
    .await?;
    let chain = Arc::new(Chain::new(100, true));
    let worker = worker(db, chain.clone()).await?;
    let task = tokio::spawn({
        let worker = worker.clone();
        async move { worker.run(mpsc::channel(1).1).await }
    });

    wait_for(&worker, |state| {
        state.indexed == 100 && state.confirmed == 0 && critical(&worker) == 1
    })
    .await?;
    // Ingestion may advance while the finality tag is unavailable, but the
    // confirmation failure must keep the chain critical.
    let observations = chain.observations.load(Ordering::SeqCst);
    chain.head.store(200, Ordering::SeqCst);
    wait_for(&worker, |state| {
        state.head == 200
            && chain.observations.load(Ordering::SeqCst) >= observations.saturating_add(3)
    })
    .await?;
    let state = worker.store.state().await?.expect("initialized state");
    assert_eq!((state.indexed, state.confirmed), (200, 0));
    assert_eq!(critical(&worker), 1);

    chain.tag.store(200, Ordering::SeqCst);
    chain.fail_tag.store(false, Ordering::SeqCst);
    wait_for(&worker, |state| {
        state.indexed == 200 && state.confirmed == 200 && critical(&worker) == 0
    })
    .await?;
    task.abort();
    assert!(task
        .await
        .expect_err("worker runs until aborted")
        .is_cancelled());
    Ok(())
}

#[tokio::test]
async fn stationary_finality_tag_bounds_ingestion_then_resumes() -> Result<()> {
    let postgres = Postgres::default().with_tag("16-alpine").start().await?;
    let db = Database::connect(format!(
        "postgresql://postgres:postgres@127.0.0.1:{}/postgres",
        postgres.get_host_port_ipv4(5432).await?
    ))
    .await?;
    let chain = Arc::new(Chain::new(10_001, false));
    let worker = worker(db, chain.clone()).await?;
    let task = tokio::spawn({
        let worker = worker.clone();
        async move { worker.run(mpsc::channel(1).1).await }
    });

    wait_for(&worker, |state| {
        state.indexed == 10_000 && state.confirmed == 0 && critical(&worker) == 1
    })
    .await?;
    let observations = chain.observations.load(Ordering::SeqCst);
    wait_for(&worker, |_| {
        chain.observations.load(Ordering::SeqCst) >= observations.saturating_add(3)
    })
    .await?;
    let state = worker.store.state().await?.expect("initialized state");
    assert_eq!((state.indexed, state.confirmed), (10_000, 0));
    assert_eq!(critical(&worker), 1);

    // Publishing 100 blocks opens the cap; ingestion can now consume block 10,001
    // without requiring the finality tag to catch all the way up to the head.
    chain.tag.store(100, Ordering::SeqCst);
    wait_for(&worker, |state| {
        state.indexed == 10_001 && state.confirmed == 100 && critical(&worker) == 0
    })
    .await?;
    task.abort();
    assert!(task
        .await
        .expect_err("worker runs until aborted")
        .is_cancelled());
    Ok(())
}

#[tokio::test]
async fn restart_waits_for_an_rpc_behind_saved_progress() -> Result<()> {
    let postgres = Postgres::default().with_tag("16-alpine").start().await?;
    let db = Database::connect(format!(
        "postgresql://postgres:postgres@127.0.0.1:{}/postgres",
        postgres.get_host_port_ipv4(5432).await?
    ))
    .await?;
    let chain = Arc::new(Chain::new(5, false));
    let worker = worker(db, chain.clone()).await?;
    let state = crate::near_head::pipeline::observe(&chain, &worker.store).await?;
    crate::near_head::tests::ingest(&chain, &worker.store, &state, 20_000).await?;
    assert_eq!(worker.store.state().await?.unwrap().indexed, 5);

    chain.head.store(3, Ordering::SeqCst);
    super::super::prepare(
        worker.source.as_ref(),
        &worker.store,
        None,
        &Contracts {
            mailbox: H160::repeat_byte(1).into(),
            hook: H160::repeat_byte(2).into(),
            paymaster: H160::repeat_byte(3).into(),
        },
        &worker.period,
    )
    .await?;
    assert!(crate::near_head::pipeline::observe(&chain, &worker.store)
        .await
        .is_err());
    chain.head.store(5, Ordering::SeqCst);
    crate::near_head::pipeline::observe(&chain, &worker.store).await?;
    Ok(())
}

#[tokio::test]
async fn block_mode_ingestion_stops_at_the_common_stream_tip() -> Result<()> {
    let postgres = Postgres::default().with_tag("16-alpine").start().await?;
    let db = Database::connect(format!(
        "postgresql://postgres:postgres@127.0.0.1:{}/postgres",
        postgres.get_host_port_ipv4(5432).await?
    ))
    .await?;
    let chain = Arc::new(Chain::new(5, false));
    chain.indexing_tip.store(3, Ordering::SeqCst);
    let worker = worker(db, chain.clone()).await?;
    let state = crate::near_head::pipeline::observe(&chain, &worker.store).await?;
    assert!(crate::near_head::tests::ingest(&chain, &worker.store, &state, 20_000).await?);
    let state = worker.store.state().await?.expect("initialized state");
    assert_eq!((state.indexed, state.head), (3, 5));
    chain.fresh_headers.store(0, Ordering::SeqCst);
    crate::near_head::tests::confirm(&chain, &worker.store, &ReorgPeriod::from_blocks(3)).await?;
    assert_eq!(chain.fresh_headers.load(Ordering::SeqCst), 1);
    Ok(())
}

#[tokio::test]
async fn block_mode_replays_provisional_history_after_a_sequence_gap() -> Result<()> {
    let postgres = Postgres::default().with_tag("16-alpine").start().await?;
    let db = Database::connect(format!(
        "postgresql://postgres:postgres@127.0.0.1:{}/postgres",
        postgres.get_host_port_ipv4(5432).await?
    ))
    .await?;
    let chain = Arc::new(Chain::new(3, false));
    chain.counts.store(false, Ordering::SeqCst);
    chain.events.lock().unwrap().push(dispatch_event(2, 0));
    let worker = worker(db, chain.clone()).await?;
    let mut cache = CountCache::default();
    worker.cycle(&mut cache).await?;
    assert_eq!(worker.store.state().await?.unwrap().indexed, 3);

    chain
        .events
        .lock()
        .unwrap()
        .extend([dispatch_event(3, 1), dispatch_event(4, 2)]);
    chain.head.store(4, Ordering::SeqCst);
    assert!(worker.cycle(&mut cache).await.is_err());
    assert_eq!(worker.store.state().await?.unwrap().indexed, 0);
    worker.cycle(&mut cache).await?;
    assert_eq!(worker.store.state().await?.unwrap().indexed, 4);
    Ok(())
}

#[tokio::test]
async fn block_mode_retries_a_sequence_gap_after_the_confirmed_frontier() -> Result<()> {
    let postgres = Postgres::default().with_tag("16-alpine").start().await?;
    let db = Database::connect(format!(
        "postgresql://postgres:postgres@127.0.0.1:{}/postgres",
        postgres.get_host_port_ipv4(5432).await?
    ))
    .await?;
    let chain = Arc::new(Chain::new(3, false));
    chain.counts.store(false, Ordering::SeqCst);
    chain.events.lock().unwrap().push(dispatch_event(3, 1));
    let worker = worker(db, chain.clone()).await?;
    let mut cache = CountCache::default();

    assert!(worker.cycle(&mut cache).await.is_err());
    let rejected = worker.store.state().await?.unwrap();
    assert_eq!((rejected.indexed, rejected.confirmed), (0, 0));
    assert!(!rejected.halted);

    chain.events.lock().unwrap().insert(0, dispatch_event(2, 0));
    worker.cycle(&mut cache).await?;
    assert_eq!(worker.store.state().await?.unwrap().indexed, 3);
    Ok(())
}

#[tokio::test]
async fn block_mode_keeps_retrying_a_gap_at_the_confirmed_frontier() -> Result<()> {
    let postgres = Postgres::default().with_tag("16-alpine").start().await?;
    let db = Database::connect(format!(
        "postgresql://postgres:postgres@127.0.0.1:{}/postgres",
        postgres.get_host_port_ipv4(5432).await?
    ))
    .await?;
    let chain = Arc::new(Chain::new(3, false));
    chain.counts.store(false, Ordering::SeqCst);
    chain.events.lock().unwrap().push(dispatch_event(3, 1));
    let worker = worker(db, chain.clone()).await?;
    let mut cache = CountCache::default();

    assert!(worker.cycle(&mut cache).await.is_err());
    assert!(!worker.store.state().await?.unwrap().halted);
    assert!(worker.cycle(&mut cache).await.is_err());
    let retried = worker.store.state().await?.unwrap();
    assert_eq!((retried.indexed, retried.confirmed), (0, 0));
    assert!(!retried.halted);

    chain.events.lock().unwrap().insert(0, dispatch_event(2, 0));
    worker.cycle(&mut cache).await?;
    assert_eq!(worker.store.state().await?.unwrap().indexed, 3);
    Ok(())
}

#[tokio::test]
async fn block_mode_does_not_publish_an_unproven_chunk_after_ingestion_fails() -> Result<()> {
    let postgres = Postgres::default().with_tag("16-alpine").start().await?;
    let db = Database::connect(format!(
        "postgresql://postgres:postgres@127.0.0.1:{}/postgres",
        postgres.get_host_port_ipv4(5432).await?
    ))
    .await?;
    let chain = Arc::new(Chain::new(20, false));
    chain.counts.store(false, Ordering::SeqCst);
    chain.tag.store(10, Ordering::SeqCst);
    *chain.tip_counts.lock().unwrap() = Some([(Some(1), 20), (None, 20), (None, 20), (None, 20)]);
    let worker = worker(db, chain.clone()).await?;
    let worker = Worker {
        chunk_size: 10,
        ..Arc::into_inner(worker).expect("sole worker handle")
    };
    let mut cache = CountCache::default();

    assert!(worker.cycle(&mut cache).await?.more);
    let partial = worker.store.state().await?.unwrap();
    assert_eq!((partial.indexed, partial.confirmed), (10, 0));

    chain.fail_events.store(true, Ordering::SeqCst);
    assert!(worker.cycle(&mut cache).await.is_err());
    let failed = worker.store.state().await?.unwrap();
    assert_eq!((failed.indexed, failed.confirmed), (10, 0));
    Ok(())
}

#[tokio::test]
async fn tip_count_errors_leave_provisional_history_unpublished() -> Result<()> {
    let postgres = Postgres::default().with_tag("16-alpine").start().await?;
    let db = Database::connect(format!(
        "postgresql://postgres:postgres@127.0.0.1:{}/postgres",
        postgres.get_host_port_ipv4(5432).await?
    ))
    .await?;
    let chain = Arc::new(Chain::new(20, false));
    chain.counts.store(false, Ordering::SeqCst);
    *chain.tip_counts.lock().unwrap() = Some([(Some(0), 10), (None, 10), (None, 10), (None, 10)]);
    let worker = worker(db, chain.clone()).await?;
    let worker = Worker {
        chunk_size: 10,
        ..Arc::into_inner(worker).expect("sole worker handle")
    };
    let mut cache = CountCache::default();

    assert!(worker.cycle(&mut cache).await?.more);
    let provisional = worker.store.state().await?.unwrap();
    assert_eq!((provisional.indexed, provisional.confirmed), (10, 0));

    chain.fail_tip_counts.store(true, Ordering::SeqCst);
    chain.tag.store(10, Ordering::SeqCst);
    assert!(worker.cycle(&mut cache).await.is_err());
    let unchanged = worker.store.state().await?.unwrap();
    assert_eq!((unchanged.indexed, unchanged.confirmed), (10, 0));
    Ok(())
}

#[tokio::test]
async fn block_mode_does_not_publish_until_tip_counts_are_complete() -> Result<()> {
    let postgres = Postgres::default().with_tag("16-alpine").start().await?;
    let db = Database::connect(format!(
        "postgresql://postgres:postgres@127.0.0.1:{}/postgres",
        postgres.get_host_port_ipv4(5432).await?
    ))
    .await?;
    let chain = Arc::new(Chain::new(20, false));
    chain.counts.store(false, Ordering::SeqCst);
    chain.tag.store(20, Ordering::SeqCst);
    *chain.tip_counts.lock().unwrap() = Some([(Some(0), 11), (None, 11), (None, 11), (None, 11)]);
    let worker = worker(db, chain.clone()).await?;
    let worker = Worker {
        chunk_size: 10,
        ..Arc::into_inner(worker).expect("sole worker handle")
    };
    let mut cache = CountCache::default();

    assert!(worker.cycle(&mut cache).await?.more);
    let partial = worker.store.state().await?.unwrap();
    assert_eq!((partial.indexed, partial.confirmed), (10, 10));

    *chain.tip_counts.lock().unwrap() = Some([(Some(1), 21), (None, 21), (None, 21), (None, 21)]);
    assert!(!worker.cycle(&mut cache).await?.more);
    let newer_tip = worker.store.state().await?.unwrap();
    assert_eq!((newer_tip.indexed, newer_tip.confirmed), (20, 10));

    *chain.tip_counts.lock().unwrap() = Some([(Some(1), 20), (None, 20), (None, 20), (None, 20)]);
    assert!(worker.cycle(&mut cache).await.is_err());
    let rejected = worker.store.state().await?.unwrap();
    assert_eq!((rejected.indexed, rejected.confirmed), (10, 10));
    assert!(!rejected.halted);

    chain.events.lock().unwrap().push(dispatch_event(15, 0));
    assert!(!worker.cycle(&mut cache).await?.more);
    let recovered = worker.store.state().await?.unwrap();
    assert_eq!((recovered.indexed, recovered.confirmed), (20, 20));
    assert!(!recovered.halted);

    *chain.tip_counts.lock().unwrap() = Some([(Some(0), 10), (None, 10), (None, 10), (None, 10)]);
    assert!(!worker.cycle(&mut cache).await?.more);
    assert_eq!(worker.store.state().await?.unwrap().confirmed, 20);
    Ok(())
}

/// Without historical counts, a range's tail cannot be checked: an RPC that drops
/// the last logs of a range would otherwise be confirmed and lost for good.
#[tokio::test]
async fn ranges_without_historical_counts_stay_provisional_until_proven() -> Result<()> {
    let postgres = Postgres::default().with_tag("16-alpine").start().await?;
    let db = Database::connect(format!(
        "postgresql://postgres:postgres@127.0.0.1:{}/postgres",
        postgres.get_host_port_ipv4(5432).await?
    ))
    .await?;
    let chain = Arc::new(Chain::new(2, false));
    chain.tag.store(2, Ordering::SeqCst);
    chain.counts.store(false, Ordering::SeqCst);
    chain
        .events
        .lock()
        .unwrap()
        .extend([gas_event(1, 0), gas_event(2, 1)]);
    let worker = worker(db, chain.clone()).await?;
    let mut cache = CountCache::default();

    worker.cycle(&mut cache).await?;
    let state = worker.store.state().await?.unwrap();
    assert_eq!((state.indexed, state.confirmed), (2, 0));

    // A later range whose end counts are available proves everything before it.
    chain.counts.store(true, Ordering::SeqCst);
    chain.head.store(3, Ordering::SeqCst);
    chain.tag.store(3, Ordering::SeqCst);
    worker.cycle(&mut cache).await?;
    let state = worker.store.state().await?.unwrap();
    assert_eq!((state.indexed, state.confirmed), (3, 3));
    Ok(())
}

/// A restart forgets earlier proofs, so a provisional suffix left by unproven
/// ranges is held until the next proven range.
#[tokio::test]
async fn restart_holds_an_unproven_provisional_suffix() -> Result<()> {
    let postgres = Postgres::default().with_tag("16-alpine").start().await?;
    let db = Database::connect(format!(
        "postgresql://postgres:postgres@127.0.0.1:{}/postgres",
        postgres.get_host_port_ipv4(5432).await?
    ))
    .await?;
    let chain = Arc::new(Chain::new(2, false));
    chain.counts.store(false, Ordering::SeqCst);
    let worker = worker(db, chain.clone()).await?;
    worker.cycle(&mut CountCache::default()).await?;
    assert_eq!(worker.store.state().await?.unwrap().indexed, 2);

    chain.tag.store(2, Ordering::SeqCst);
    let mut restarted = CountCache::default();
    worker.cycle(&mut restarted).await?;
    assert_eq!(worker.store.state().await?.unwrap().confirmed, 0);

    chain.counts.store(true, Ordering::SeqCst);
    chain.head.store(3, Ordering::SeqCst);
    chain.tag.store(3, Ordering::SeqCst);
    worker.cycle(&mut restarted).await?;
    assert_eq!(worker.store.state().await?.unwrap().confirmed, 3);
    Ok(())
}

/// Confirmation prunes checkpoints below the frontier, so a provider whose tip
/// lags behind confirmed history must not look one up.
#[tokio::test]
async fn tip_counts_below_the_confirmed_frontier_do_not_fail_the_cycle() -> Result<()> {
    let postgres = Postgres::default().with_tag("16-alpine").start().await?;
    let db = Database::connect(format!(
        "postgresql://postgres:postgres@127.0.0.1:{}/postgres",
        postgres.get_host_port_ipv4(5432).await?
    ))
    .await?;
    let chain = Arc::new(Chain::new(20, false));
    chain.counts.store(false, Ordering::SeqCst);
    chain.tag.store(20, Ordering::SeqCst);
    chain.events.lock().unwrap().push(dispatch_event(15, 0));
    *chain.tip_counts.lock().unwrap() = Some([(Some(1), 20), (None, 20), (None, 20), (None, 20)]);
    let worker = worker(db, chain.clone()).await?;
    let mut cache = CountCache::default();
    worker.cycle(&mut cache).await?;
    let confirmed = worker.store.state().await?.unwrap();
    assert_eq!((confirmed.indexed, confirmed.confirmed), (20, 20));

    *chain.tip_counts.lock().unwrap() = Some([(Some(1), 16), (None, 16), (None, 16), (None, 16)]);
    worker.cycle(&mut cache).await?;
    assert_eq!(worker.store.state().await?.unwrap().confirmed, 20);
    Ok(())
}

/// A dispatch dropped from an unproven range is only exposed by a later range's
/// end counts. The provisional suffix must be replayed, not retried forever.
#[tokio::test]
async fn incomplete_range_replays_an_unproven_suffix() -> Result<()> {
    let postgres = Postgres::default().with_tag("16-alpine").start().await?;
    let db = Database::connect(format!(
        "postgresql://postgres:postgres@127.0.0.1:{}/postgres",
        postgres.get_host_port_ipv4(5432).await?
    ))
    .await?;
    let chain = Arc::new(Chain::new(2, false));
    chain.tag.store(2, Ordering::SeqCst);
    chain.counts.store(false, Ordering::SeqCst);
    let worker = worker(db, chain.clone()).await?;
    let mut cache = CountCache::default();
    // The provider omits the dispatch at height 1 and cannot serve counts.
    worker.cycle(&mut cache).await?;
    let state = worker.store.state().await?.unwrap();
    assert_eq!((state.indexed, state.confirmed), (2, 0));

    chain.events.lock().unwrap().push(dispatch_event(1, 0));
    *chain.count_values.lock().unwrap() = [1, 0];
    chain.counts.store(true, Ordering::SeqCst);
    // The indexed boundary's state is pruned, so only the next range's end
    // counts can expose the gap.
    chain.pruned_below.store(3, Ordering::SeqCst);
    chain.head.store(3, Ordering::SeqCst);
    chain.tag.store(3, Ordering::SeqCst);
    let error = worker.cycle(&mut cache).await.unwrap_err();
    assert!(error.to_string().contains("Incomplete event range"));
    assert_eq!(worker.store.state().await?.unwrap().indexed, 0);

    worker.cycle(&mut cache).await?;
    let state = worker.store.state().await?.unwrap();
    assert_eq!((state.indexed, state.confirmed), (3, 3));
    assert_eq!(worker.store.sequence_counts().await?[0], 1);
    Ok(())
}

/// Rewinding an incomplete suffix also deletes its previously proven prefix.
/// An incomplete replay must not inherit that deleted prefix's count proof.
#[tokio::test]
async fn indexed_boundary_rewind_invalidates_the_deleted_prefix_proof() -> Result<()> {
    let postgres = Postgres::default().with_tag("16-alpine").start().await?;
    let db = Database::connect(format!(
        "postgresql://postgres:postgres@127.0.0.1:{}/postgres",
        postgres.get_host_port_ipv4(5432).await?
    ))
    .await?;
    let chain = Arc::new(Chain::new(20, false));
    chain
        .events
        .lock()
        .expect("events")
        .push(dispatch_event(5, 0));
    *chain.count_values.lock().expect("counts") = [1, 0];
    let worker = worker(db, chain.clone()).await?;
    let worker = Worker {
        chunk_size: 10,
        ..Arc::into_inner(worker).expect("sole worker handle")
    };
    let mut cache = CountCache::default();

    // Prove 0->10 but keep it provisional while finality remains at zero.
    assert!(worker.cycle(&mut cache).await?.more);
    assert_eq!(cache.proven_through, Some(10));
    let proven = worker.store.state().await?.expect("state");
    assert_eq!((proven.indexed, proven.confirmed), (10, 0));
    assert_eq!(worker.store.sequence_counts().await?[0], 1);

    // Append an unproven 10->20 range whose final dispatch was omitted.
    chain.counts.store(false, Ordering::SeqCst);
    worker.cycle(&mut cache).await?;
    let suffix = worker.store.state().await?.expect("state");
    assert_eq!((suffix.indexed, suffix.confirmed), (20, 0));
    assert_eq!(cache.proven_through, Some(10));

    // Counts at 20 expose the gap. Replaying 0->10 now drops its dispatch,
    // and pruned counts cannot prove that replacement range complete.
    chain.counts.store(true, Ordering::SeqCst);
    chain.pruned_below.store(20, Ordering::SeqCst);
    *chain.count_values.lock().expect("counts") = [2, 0];
    chain.events.lock().expect("events").clear();
    chain.tag.store(10, Ordering::SeqCst);
    assert!(worker.cycle(&mut cache).await?.more);
    let replayed = worker.store.state().await?.expect("state");
    assert_eq!((replayed.indexed, replayed.confirmed), (10, 0));
    assert_eq!(worker.store.sequence_counts().await?[0], 0);
    assert_eq!(cache.proven_through, Some(0));
    assert!(!replayed.halted);
    Ok(())
}

/// Sources without hash-pinned historical counts (e.g. Sealevel sequence mode)
/// keep publishing; only sources that can prove a range wait for that proof.
#[tokio::test]
async fn sources_without_historical_counts_are_not_proof_gated() -> Result<()> {
    let postgres = Postgres::default().with_tag("16-alpine").start().await?;
    let db = Database::connect(format!(
        "postgresql://postgres:postgres@127.0.0.1:{}/postgres",
        postgres.get_host_port_ipv4(5432).await?
    ))
    .await?;
    let chain = Chain::sequence_indexed(2);
    chain.tag.store(2, Ordering::SeqCst);
    let worker = worker(db, chain).await?;
    worker.cycle(&mut CountCache::default()).await?;
    let state = worker.store.state().await?.unwrap();
    assert_eq!((state.indexed, state.confirmed), (2, 2));
    Ok(())
}

/// Re-proving at the indexed boundary also repairs a stationary chain: no new
/// block is needed to replay a provably incomplete suffix.
#[tokio::test]
async fn reproof_replays_an_incomplete_suffix_without_a_new_block() -> Result<()> {
    let postgres = Postgres::default().with_tag("16-alpine").start().await?;
    let db = Database::connect(format!(
        "postgresql://postgres:postgres@127.0.0.1:{}/postgres",
        postgres.get_host_port_ipv4(5432).await?
    ))
    .await?;
    let chain = Arc::new(Chain::new(2, false));
    chain.tag.store(2, Ordering::SeqCst);
    chain.counts.store(false, Ordering::SeqCst);
    let worker = worker(db, chain.clone()).await?;
    let mut cache = CountCache::default();
    worker.cycle(&mut cache).await?;
    assert_eq!(worker.store.state().await?.unwrap().confirmed, 0);

    chain.events.lock().unwrap().push(dispatch_event(1, 0));
    *chain.count_values.lock().unwrap() = [1, 0];
    chain.counts.store(true, Ordering::SeqCst);
    worker.cycle(&mut cache).await?;
    let state = worker.store.state().await?.unwrap();
    assert_eq!((state.indexed, state.confirmed), (2, 2));
    assert_eq!(worker.store.sequence_counts().await?[0], 1);
    Ok(())
}

fn streamed_header(height: u64) -> Header {
    Header {
        height,
        timestamp: 1,
        hash: H256::from_low_u64_be(height.saturating_add(1)),
        parent: H256::from_low_u64_be(height),
    }
}

async fn header_worker(
    chain: Arc<Chain>,
    depth: u32,
) -> Result<(testcontainers::ContainerAsync<Postgres>, Worker)> {
    let postgres = Postgres::default().with_tag("16-alpine").start().await?;
    let db = Database::connect(format!(
        "postgresql://postgres:postgres@127.0.0.1:{}/postgres",
        postgres.get_host_port_ipv4(5432).await?
    ))
    .await?;
    let worker = Worker {
        period: ReorgPeriod::from_blocks(depth),
        ..Arc::into_inner(worker(db, chain).await?).expect("sole worker")
    };
    Ok((postgres, worker))
}

fn finalized_state(height: u64, counts: [u32; 4]) -> FinalizedEventState {
    let header = streamed_header(height);
    FinalizedEventState {
        block: BlockInfo {
            number: height,
            hash: header.hash.into(),
            timestamp: header.timestamp,
        },
        counts,
        tree: Default::default(),
    }
}

#[tokio::test]
async fn pruned_checkpoint_advances_before_and_on_the_first_dispatch() -> Result<()> {
    let chain = Chain::sequence_indexed(1);
    let (_postgres, worker) = header_worker(chain.clone(), 0).await?;
    let worker = Worker {
        domain: KnownHyperlaneDomain::SolanaMainnet.into(),
        ..worker
    };
    let mut cache = CountCache::default();
    worker.cycle(&mut cache).await?;
    chain.head.store(8, Ordering::SeqCst);
    chain.first_available_block.store(5, Ordering::SeqCst);
    *chain.pruned_checkpoint.lock().expect("proof") = Some(finalized_state(8, [0; 4]));
    worker.cycle(&mut cache).await?;
    assert_eq!(worker.store.state().await?.expect("head").confirmed, 8);

    // The usual head RPC fails again. A different endpoint can prove pruning
    // and supply the finalized dispatch right at its latest slot.
    let receipts = worker.receipt_wakeup.subscribe();
    let reads = chain.event_reads.load(Ordering::SeqCst);
    chain.fail_latest.store(true, Ordering::SeqCst);
    chain.head.store(16, Ordering::SeqCst);
    chain.first_available_block.store(13, Ordering::SeqCst);
    chain.events.lock().unwrap().push(dispatch_event(16, 0));
    *chain.pruned_checkpoint.lock().unwrap() = Some(finalized_state(16, [1, 0, 0, 0]));
    crate::near_head::prepare(&chain, &worker.store, None, &contracts(), &worker.period).await?;
    worker.cycle(&mut cache).await?;
    assert_eq!(worker.store.state().await?.unwrap().confirmed, 16);
    assert_eq!(chain.event_reads.load(Ordering::SeqCst), reads + 1);
    assert!(receipts.has_changed()?);
    assert_eq!(
        *worker.polled_event_slots.borrow(),
        Some(PolledEventSlots {
            startup_head: 1,
            indexed: [16, 0, 0],
        })
    );
    Ok(())
}

#[tokio::test]
async fn pruned_checkpoint_requires_complete_finalized_state_and_survives_restart() -> Result<()> {
    let chain = Chain::sequence_indexed(1);
    let (_postgres, worker) = header_worker(chain.clone(), 0).await?;
    let msg_id = H256::repeat_byte(7).into();
    chain.events.lock().expect("events").extend([
        dispatch_event(1, 0),
        dispatch_event(1, 1),
        Event {
            address: H160::repeat_byte(2).into(),
            data: EventData::Insertion {
                message_id: msg_id,
                index: 0,
            },
            ..gas_event(1, 2)
        },
    ]);
    let mut cache = CountCache::default();
    worker.cycle(&mut cache).await?;
    let original = worker.store.state().await?.expect("head");
    assert_eq!(original.confirmed, 1);

    let mut tree = hyperlane_core::accumulator::incremental::IncrementalMerkle::default();
    tree.ingest(msg_id);
    let proof = FinalizedEventState {
        tree,
        ..finalized_state(8, [2, 0, 0, 1])
    };
    chain.head.store(8, Ordering::SeqCst);
    chain.first_available_block.store(5, Ordering::SeqCst);
    let mut wrong_tree = proof.clone();
    wrong_tree.tree.branch[0] = H256::repeat_byte(8).into();
    let mut wrong_hash = proof.clone();
    wrong_hash.block.hash = H256::repeat_byte(31).into();
    for (invalid, reason) in [
        FinalizedEventState {
            counts: [2, 0, 1, 1],
            ..proof.clone()
        },
        FinalizedEventState {
            counts: [2, 1, 0, 1],
            ..proof.clone()
        },
        wrong_tree,
        wrong_hash,
    ]
    .into_iter()
    .zip([
        "sequence counts",
        "sequence counts",
        "Merkle tree",
        "block hash",
    ]) {
        *chain.pruned_checkpoint.lock().expect("proof") = Some(invalid);
        let error = worker
            .cycle(&mut cache)
            .await
            .expect_err("unproven recovery");
        assert!(error.root_cause().to_string().contains(reason), "{error:#}");
        let state = worker.store.state().await?.expect("head");
        assert_eq!(
            (state.indexed, state.confirmed, state.hash),
            (1, 1, original.hash)
        );
        assert!(worker.store.hash(8).await?.is_none());
    }
    *chain.pruned_checkpoint.lock().expect("proof") = Some(proof);
    worker.cycle(&mut cache).await?;
    let recovered = worker.store.state().await?.expect("head");
    assert_eq!((recovered.indexed, recovered.confirmed), (8, 8));
    let snapshot = worker.store.db.query_one(Statement::from_string(DbBackend::Postgres,
        "SELECT confirmed_height,block_hash,leaf_count FROM merkle_tree_snapshot WHERE domain=1")).await?.expect("snapshot");
    assert_eq!(snapshot.try_get::<i64>("", "confirmed_height")?, 8);
    assert_eq!(
        snapshot.try_get::<Vec<u8>>("", "block_hash")?,
        recovered.hash.as_bytes()
    );
    assert_eq!(snapshot.try_get::<i64>("", "leaf_count")?, 1);

    chain.head.store(9, Ordering::SeqCst);
    chain.events.lock().expect("events").push(Event {
        sequence: Some(0),
        ..gas_event(9, 0)
    });
    let mut restarted = CountCache::default();
    worker.cycle(&mut restarted).await?;
    worker.cycle(&mut restarted).await?;
    assert_eq!(worker.store.state().await?.expect("head").confirmed, 9);
    assert_eq!(worker.store.sequence_counts().await?, [2, 0, 1, 1]);
    Ok(())
}

#[tokio::test]
async fn pruned_checkpoint_recovers_retained_activity_with_provisional_history() -> Result<()> {
    let chain = Chain::sequence_indexed(3);
    let (_postgres, worker) = header_worker(chain.clone(), 2).await?;
    chain.events.lock().unwrap().push(Event {
        sequence: Some(0),
        ..gas_event(3, 0)
    });
    worker.cycle(&mut CountCache::default()).await?;
    let before = worker.store.state().await?.unwrap();
    assert_eq!((before.indexed, before.confirmed), (3, 1));

    chain.first_available_block.store(5, Ordering::SeqCst);
    chain.head.store(8, Ordering::SeqCst);
    chain.events.lock().unwrap().push(dispatch_event(6, 1));
    *chain.pruned_checkpoint.lock().unwrap() = Some(finalized_state(8, [2, 0, 1, 0]));
    let mut restarted = CountCache::default();
    let error = worker
        .cycle(&mut restarted)
        .await
        .expect_err("nonce zero missing");
    assert!(
        error.root_cause().to_string().contains("dispatch sequence"),
        "{error:#}"
    );
    let unchanged = worker.store.state().await?.unwrap();
    assert_eq!((unchanged.indexed, unchanged.confirmed), (3, 1));
    assert_eq!(worker.store.sequence_counts().await?, [0, 0, 1, 0]);

    chain.events.lock().unwrap().insert(1, dispatch_event(5, 0));
    let error = worker
        .cycle(&mut restarted)
        .await
        .expect_err("the provisional gas row has no canonical evidence");
    assert!(
        error
            .root_cause()
            .to_string()
            .contains("sequence counts disagree"),
        "{error:#}"
    );
    // The canonical payment with sequence zero is still available at block seven.
    chain.events.lock().unwrap().push(Event {
        sequence: Some(0),
        ..gas_event(7, 9)
    });
    for _ in 0..3 {
        worker.cycle(&mut restarted).await?;
    }
    let recovered = worker.store.state().await?.unwrap();
    assert_eq!((recovered.indexed, recovered.confirmed), (8, 6));
    assert_eq!(worker.store.sequence_counts().await?, [2, 0, 1, 0]);
    assert!(worker.store.hash(5).await?.is_some());
    assert!(worker.store.hash(6).await?.is_some());
    let payment = worker
        .store
        .db
        .query_one(Statement::from_string(
            DbBackend::Postgres,
            "SELECT block_number FROM gas_payment WHERE domain=1 AND sequence=0",
        ))
        .await?
        .expect("canonical payment");
    assert_eq!(payment.try_get::<i64>("", "block_number")?, 7);

    chain.head.store(10, Ordering::SeqCst);
    worker.cycle(&mut CountCache::default()).await?;
    assert_eq!(worker.store.state().await?.unwrap().confirmed, 8);
    Ok(())
}

#[tokio::test]
async fn pruned_checkpoint_halts_after_a_conflicting_confirmed_hash() -> Result<()> {
    let chain = Chain::sequence_indexed(3);
    let (_postgres, worker) = header_worker(chain.clone(), 2).await?;
    let mut cache = CountCache::default();
    worker.cycle(&mut cache).await?;
    let state = worker.store.state().await?.unwrap();
    assert_eq!((state.indexed, state.confirmed), (3, 1));

    chain.head.store(8, Ordering::SeqCst);
    chain.first_available_block.store(5, Ordering::SeqCst);
    *chain.pruned_checkpoint.lock().unwrap() = Some(finalized_state(8, [0; 4]));
    *chain.archived_header.lock().unwrap() = Some(Header {
        hash: H256::repeat_byte(31),
        ..streamed_header(1)
    });
    assert!(worker.cycle(&mut cache).await.is_err());
    assert!(worker.store.state().await?.unwrap().halted);

    *chain.archived_header.lock().unwrap() = None;
    assert!(worker.cycle(&mut CountCache::default()).await.is_err());
    let halted = worker.store.state().await?.unwrap();
    assert!(halted.halted);
    assert_eq!((halted.indexed, halted.confirmed), (3, 1));
    Ok(())
}

#[tokio::test]
async fn forward_gap_allows_confirmation_of_a_complete_prefix() -> Result<()> {
    // (later nonce returned, boundary counts match, expected error, confirmed)
    for (later_nonce, boundary_matches, reason, confirmed) in [
        (false, true, "Incomplete event range", 2),
        (true, true, "dispatch sequence", 2),
        (true, false, "dispatch sequence", 0),
    ] {
        let chain = Arc::new(Chain::new(2, false));
        chain.events.lock().expect("events").push(gas_event(2, 0));
        let (_postgres, worker) = header_worker(chain.clone(), 3).await?;
        let mut cache = CountCache::default();
        worker.cycle(&mut cache).await?;
        let state = worker.store.state().await?.expect("state");
        assert_eq!((state.indexed, state.confirmed), (2, 0));

        // Block 2 becomes final while the RPC omits nonce 0 at block 3,
        // optionally returning nonce 1 at block 4.
        let first_counted = if boundary_matches { 3 } else { 2 };
        chain
            .first_counted_block
            .store(first_counted, Ordering::SeqCst);
        *chain.count_values.lock().expect("counts") = [1 + u32::from(later_nonce), 0];
        if later_nonce {
            chain
                .events
                .lock()
                .expect("events")
                .push(dispatch_event(4, 1));
        }
        chain.head.store(5, Ordering::SeqCst);
        let error = worker
            .cycle(&mut cache)
            .await
            .expect_err("missing dispatch must be retried");
        assert!(error.to_string().contains(reason), "{error:#}");
        let state = worker.store.state().await?.expect("state");
        assert_eq!((state.indexed, state.confirmed), (2, confirmed));
        if !boundary_matches {
            // An unproven prefix is still replayed on the next cycle.
            assert!(worker.cycle(&mut cache).await.is_err());
            let state = worker.store.state().await?.expect("state");
            assert_eq!((state.indexed, state.confirmed), (0, 0));
        }
    }
    Ok(())
}

/// The first read of the indexed checkpoint fails on one RPC, then another RPC
/// serves a conflicting hash for that confirmed checkpoint during recovery.
#[tokio::test]
async fn pruned_recovery_rechecks_a_confirmed_indexed_checkpoint() -> Result<()> {
    let chain = Chain::sequence_indexed(1);
    let (_postgres, worker) = header_worker(chain.clone(), 0).await?;
    let mut cache = CountCache::default();
    worker.cycle(&mut cache).await?;
    let state = worker.store.state().await?.expect("head");
    assert_eq!((state.indexed, state.confirmed), (1, 1));

    chain.head.store(8, Ordering::SeqCst);
    chain.first_available_block.store(5, Ordering::SeqCst);
    *chain.pruned_checkpoint.lock().expect("proof") = Some(finalized_state(8, [0; 4]));
    *chain.archived_header.lock().expect("header") = Some(Header {
        hash: H256::repeat_byte(31),
        ..streamed_header(1)
    });
    chain.fail_header_once.store(1, Ordering::SeqCst);
    assert!(worker.cycle(&mut cache).await.is_err());
    let halted = worker.store.state().await?.expect("head");
    assert!(halted.halted);
    assert_eq!((halted.indexed, halted.confirmed), (1, 1));
    assert!(worker.store.hash(8).await?.is_none());
    Ok(())
}

/// Recovery replaces the provisional suffix when the diverged tip has a
/// pruned ancestor, including when that ancestor is the confirmed checkpoint.
#[tokio::test]
async fn pruned_ancestor_of_a_diverged_provisional_tip_recovers() -> Result<()> {
    for has_intermediate_checkpoint in [false, true] {
        let chain = Chain::sequence_indexed(3);
        let (_postgres, worker) = header_worker(chain.clone(), 2).await?;
        if has_intermediate_checkpoint {
            chain.events.lock().expect("events").push(Event {
                sequence: Some(0),
                ..gas_event(2, 0)
            });
        }
        worker.cycle(&mut CountCache::default()).await?;
        let before = worker.store.state().await?.expect("head");
        assert_eq!((before.indexed, before.confirmed), (3, 1));
        assert_eq!(
            worker.store.hash(2).await?.is_some(),
            has_intermediate_checkpoint
        );

        // Blocks from 2 reorg away, and the RPC has pruned everything below 3.
        chain.events.lock().expect("events").clear();
        chain.fork_from.store(2, Ordering::SeqCst);
        chain.first_available_block.store(3, Ordering::SeqCst);
        chain.head.store(8, Ordering::SeqCst);
        let mut proof = finalized_state(8, [0; 4]);
        proof.block.hash = H256::repeat_byte(99).into();
        *chain.pruned_checkpoint.lock().expect("proof") = Some(proof);
        worker.cycle(&mut CountCache::default()).await?;
        let recovered = worker.store.state().await?.expect("head");
        assert!(!recovered.halted);
        assert_eq!(recovered.indexed, 8);
        assert_eq!(recovered.hash, H256::repeat_byte(99));
        assert_eq!(worker.store.sequence_counts().await?, [0; 4]);
    }
    Ok(())
}

#[tokio::test]
async fn restart_recovers_missing_events_behind_an_empty_confirmed_checkpoint() -> Result<()> {
    let chain = Arc::new(Chain::new(1, false));
    let (_postgres, worker) = header_worker(chain.clone(), 0).await?;
    let add_dispatch = |height, nonce| {
        chain.events.lock().expect("events").extend([
            dispatch_event(height, nonce),
            gas_event(height, u64::from(nonce).saturating_add(10)),
            Event {
                address: H160::repeat_byte(2).into(),
                data: EventData::Insertion {
                    message_id: H256::from_low_u64_be(nonce.into()).into(),
                    index: nonce,
                },
                ..gas_event(height, u64::from(nonce).saturating_add(20))
            },
        ]);
    };
    add_dispatch(1, 0);
    *chain.count_values.lock().expect("counts") = [1, 1];
    let mut cache = CountCache::default();
    worker.cycle(&mut cache).await?;
    chain.head.store(3, Ordering::SeqCst);
    worker.cycle(&mut cache).await?;
    assert_eq!(worker.store.state().await?.expect("head").confirmed, 3);

    // A restart inherits the confirmed checkpoint. The corrected provider now
    // returns nonce 1 at that checkpoint and nonce 2 in the next forward range.
    add_dispatch(3, 1);
    add_dispatch(4, 2);
    chain.head.store(4, Ordering::SeqCst);
    *chain.count_values.lock().expect("counts") = [3, 3];
    let mut restarted = CountCache::default();
    assert!(worker.cycle(&mut restarted).await.is_err());
    let replay = worker.store.state().await?.expect("head");
    assert_eq!((replay.indexed, replay.confirmed), (1, 1));
    worker.cycle(&mut restarted).await?;
    worker.cycle(&mut restarted).await?;
    assert_eq!(worker.store.state().await?.expect("head").confirmed, 4);
    let published = worker.store.state().await?.expect("head");
    let anchor = chain.header(1.into()).await?;
    assert!(worker
        .store
        .rewind(&published, Some(&anchor))
        .await
        .is_err());
    let row = worker
        .store
        .db
        .query_one(Statement::from_string(
            DbBackend::Postgres,
            "SELECT confirmed_height,leaf_count,
           (SELECT count(*) FROM gas_payment_stream_cursor WHERE domain=1) AS payments,
           (SELECT count(*) FROM raw_message_dispatch WHERE origin_domain=1) AS dispatches
         FROM merkle_tree_snapshot WHERE domain=1",
        ))
        .await?
        .expect("snapshot");
    for (field, expected) in [
        ("confirmed_height", 4),
        ("leaf_count", 3),
        ("payments", 3),
        ("dispatches", 3),
    ] {
        assert_eq!(row.try_get::<i64>("", field)?, expected, "{field}");
    }
    Ok(())
}

#[tokio::test]
async fn sequence_pages_recover_an_event_without_a_log_hash() -> Result<()> {
    // With depth zero the missing event is confirmed; at depth two it is provisional.
    for (depth, confirmed, anchor) in [(0, 10u64, 0), (2, 8, 8)] {
        let chain = Chain::sequence_indexed(10);
        let (_postgres, worker) = header_worker(chain.clone(), depth).await?;
        let worker = Worker {
            chunk_size: 1,
            ..worker
        };
        let mut cache = CountCache::default();
        worker.cycle(&mut cache).await?;
        assert_eq!(
            worker.store.state().await?.expect("head").confirmed,
            confirmed
        );

        chain.events.lock().expect("events").push(Event {
            block_hash: H256::zero(),
            ..dispatch_event(10, 0)
        });
        chain.head.store(11, Ordering::SeqCst);
        let reads = chain.event_reads.load(Ordering::SeqCst);
        assert!(worker.cycle(&mut cache).await.is_err());
        // One forward page and one historical page, regardless of the slot span.
        assert_eq!(
            chain.event_reads.load(Ordering::SeqCst),
            reads.saturating_add(2)
        );
        assert_eq!(worker.store.state().await?.expect("head").confirmed, anchor);
        worker.cycle(&mut cache).await?;
        assert_eq!(
            worker.store.state().await?.expect("head").confirmed,
            confirmed.saturating_add(1)
        );
        assert_eq!(worker.store.sequence_counts().await?[0], 1);
    }
    Ok(())
}

#[tokio::test]
async fn streamed_headers_preserve_proofs_ancestry_health_and_http_bounds() -> Result<()> {
    let chain = Arc::new(Chain::new(1, false));
    chain.events.lock().expect("events").push(gas_event(1, 0));
    chain.counts.store(false, Ordering::SeqCst);
    let (_postgres, worker) = header_worker(chain.clone(), 2).await?;
    let mut cache = CountCache::default();
    assert!(worker.cycle(&mut cache).await?.ingestion_failed);
    let mut recent = VecDeque::new();
    for height in 2..=3 {
        remember_header(&mut recent, streamed_header(height));
    }
    chain.forbid_calls.store(true, Ordering::SeqCst);
    worker.header_cycle(&recent, &cache).await?;
    assert_eq!(worker.store.state().await?.expect("state").confirmed, 0);
    // HTTP remains at 1; proving its indexed boundary must retain the WS ancestry.
    chain.forbid_calls.store(false, Ordering::SeqCst);
    chain.counts.store(true, Ordering::SeqCst);
    worker.cycle(&mut cache).await?;
    chain.forbid_calls.store(true, Ordering::SeqCst);
    worker.header_cycle(&recent, &cache).await?;
    worker.header_cycle(&recent, &cache).await?; // Duplicate cannot republish.
    assert_eq!(worker.store.state().await?.expect("state").confirmed, 1);
    for height in 4..=66 {
        remember_header(&mut recent, streamed_header(height));
    }
    worker.header_cycle(&recent, &cache).await?;
    assert_eq!(worker.store.state().await?.expect("state").head, 3); // HTTP+64 cap.
    let mut fork = streamed_header(4);
    fork.parent = H256::repeat_byte(99);
    remember_header(&mut recent, fork);
    worker.header_cycle(&recent, &cache).await?;
    assert_eq!(worker.store.state().await?.expect("state").head, 3);
    for height in 2..=4 {
        remember_header(&mut recent, streamed_header(height));
    }
    worker.store.pause(false).await?;
    assert!(worker.header_cycle(&recent, &cache).await.is_err());
    for height in 5..=300 {
        remember_header(&mut recent, streamed_header(height));
    }
    assert_eq!(recent.len(), RECENT_HEADERS);
    assert!(linked_tip(&recent, &worker.store.state().await?.expect("state")).is_none());
    Ok(())
}

#[tokio::test]
async fn streamed_headers_refresh_tagged_finality_without_reindexing() -> Result<()> {
    for tag in ["safe", "finalized"] {
        let chain = Arc::new(Chain::new(2, false));
        chain
            .events
            .lock()
            .expect("events")
            .extend([dispatch_event(1, 0), gas_event(2, 0)]);
        *chain.count_values.lock().expect("counts") = [1, 0];
        let (_postgres, worker) = header_worker(chain.clone(), 0).await?;
        let worker = Worker {
            period: ReorgPeriod::Tag(tag.into()),
            ..worker
        };
        let mut cache = CountCache::default();
        worker.cycle(&mut cache).await?;
        assert_eq!(worker.store.state().await?.expect("state").confirmed, 0);
        let reads = chain.event_reads.load(Ordering::SeqCst);
        let mut recent = VecDeque::new();
        remember_header(&mut recent, streamed_header(3));
        chain.head.store(3, Ordering::SeqCst);

        // A new head alone cannot confirm anything while the tag stays behind.
        worker.header_cycle(&recent, &cache).await?;
        assert_eq!(worker.store.state().await?.expect("state").confirmed, 0);
        chain.tag.store(1, Ordering::SeqCst);
        worker.header_cycle(&recent, &cache).await?;
        assert_eq!(worker.store.state().await?.expect("state").confirmed, 1);
        assert!(worker.dispatch_wakeup.notified().now_or_never().is_some());
        worker.header_cycle(&recent, &cache).await?;
        assert!(worker.dispatch_wakeup.notified().now_or_never().is_none());

        chain.fail_tag.store(true, Ordering::SeqCst);
        assert!(worker.header_cycle(&recent, &cache).await.is_err());
        assert_eq!(worker.store.state().await?.expect("state").confirmed, 1);
        chain.fail_tag.store(false, Ordering::SeqCst);
        chain.tag.store(3, Ordering::SeqCst);
        worker.header_cycle(&recent, &cache).await?;
        // Tagged finality cannot publish beyond complete indexed history.
        assert_eq!(worker.store.state().await?.expect("state").confirmed, 2);
        assert_eq!(chain.event_reads.load(Ordering::SeqCst), reads);
    }
    Ok(())
}

#[tokio::test]
async fn indexing_wakes_all_receipt_pages_before_confirmation() -> Result<()> {
    let chain = Arc::new(Chain::new(1, false));
    chain.events.lock().expect("events").extend([
        dispatch_event(1, 0),
        gas_event(1, 10),
        Event {
            address: H160::repeat_byte(1).into(),
            data: EventData::Delivery(H256::repeat_byte(4).into()),
            ..gas_event(1, 20)
        },
    ]);
    *chain.count_values.lock().expect("counts") = [1, 0];
    let (_postgres, worker) = header_worker(chain.clone(), 2).await?;
    let mut wakeup = worker.receipt_wakeup.subscribe();
    let mut cache = CountCache::default();
    worker.cycle(&mut cache).await?;
    assert_eq!(worker.store.state().await?.expect("state").confirmed, 0);
    assert!(wakeup.has_changed()?);
    wakeup.borrow_and_update();
    assert!(worker.dispatch_wakeup.notified().now_or_never().is_none());

    let mut recent = VecDeque::new();
    for height in 2..=3 {
        remember_header(&mut recent, streamed_header(height));
    }
    worker.header_cycle(&recent, &cache).await?;
    assert_eq!(worker.store.state().await?.expect("state").confirmed, 1);
    assert!(!wakeup.has_changed()?);
    assert!(worker.dispatch_wakeup.notified().now_or_never().is_some());
    worker.header_cycle(&recent, &cache).await?;
    assert!(worker.dispatch_wakeup.notified().now_or_never().is_none());

    chain
        .events
        .lock()
        .expect("events")
        .push(dispatch_event(4, 1));
    *chain.count_values.lock().expect("counts") = [2, 0];
    chain.head.store(6, Ordering::SeqCst);
    worker.cycle(&mut cache).await?;
    assert_eq!(worker.store.state().await?.expect("state").confirmed, 4);
    assert!(wakeup.has_changed()?);
    assert!(worker.dispatch_wakeup.notified().now_or_never().is_some());
    Ok(())
}

#[tokio::test]
async fn coalesced_headers_drain_sparse_confirmation_pages_without_rpcs() -> Result<()> {
    let chain = Arc::new(Chain::new(100, false));
    chain.events.lock().expect("events").extend(
        (0..1001)
            .map(|index| gas_event(1, index))
            .chain([gas_event(2, 1001)]),
    );
    let (_postgres, worker) = header_worker(chain.clone(), 100).await?;
    let mut cache = CountCache::default();
    worker.cycle(&mut cache).await?;
    let mut wakeup = worker.receipt_wakeup.subscribe();
    wakeup.borrow_and_update();
    chain.forbid_calls.store(true, Ordering::SeqCst);
    let mut recent = VecDeque::new();
    for height in [101, 102] {
        remember_header(&mut recent, streamed_header(height));
    }
    assert!(worker.header_cycle(&recent, &cache).await?);
    assert_eq!(worker.store.state().await?.expect("state").confirmed, 1);
    assert!(!worker.header_cycle(&recent, &cache).await?);
    assert_eq!(worker.store.state().await?.expect("state").confirmed, 2);
    assert!(worker.dispatch_wakeup.notified().now_or_never().is_none());
    assert!(!wakeup.has_changed()?);
    Ok(())
}

#[tokio::test]
async fn sealevel_wake_publishes_a_finalized_dispatch_in_the_next_cycle() -> Result<()> {
    let chain = Chain::sequence_indexed(1);
    *chain.tip_counts.lock().expect("tip counts") = Some([(Some(0), 1); 4]);
    let (_postgres, worker) = header_worker(chain.clone(), 0).await?;
    let worker = Arc::new(Worker {
        domain: KnownHyperlaneDomain::SolanaMainnet.into(),
        poll_interval: Duration::from_secs(60),
        ..worker
    });
    let task = tokio::spawn({
        let worker = worker.clone();
        async move { worker.run_cycles(mpsc::channel(1).1).await }
    });
    wait_for(&worker, |state| state.confirmed == 1).await?;
    chain
        .events
        .lock()
        .expect("events")
        .push(dispatch_event(2, 0));
    *chain.tip_counts.lock().expect("tip counts") =
        Some([(Some(1), 2), (Some(0), 2), (Some(0), 2), (Some(0), 2)]);
    chain.head.store(2, Ordering::SeqCst);
    IndexWakeup {
        height: 2,
        reconcile: false,
    }
    .send(&worker.wakeup);
    tokio::time::timeout(Duration::from_secs(1), worker.dispatch_wakeup.notified()).await?;
    let state = worker.store.state().await?.expect("state");
    assert_eq!((state.indexed, state.confirmed), (2, 2));
    assert_eq!(
        *worker.polled_event_slots.borrow(),
        Some(PolledEventSlots {
            startup_head: 1,
            indexed: [2, 0, 0],
        })
    );
    task.abort();
    assert!(task.await.expect_err("aborted worker").is_cancelled());
    Ok(())
}

#[tokio::test]
async fn continuous_log_wakeups_still_drain_headers() -> Result<()> {
    let chain = Arc::new(Chain {
        observation_delay: Duration::from_millis(350),
        ..Chain::new(1, false)
    });
    let (_postgres, worker) = header_worker(chain.clone(), 2).await?;
    let (headers, receiver) = mpsc::channel(4);
    let worker = Arc::new(Worker {
        poll_interval: Duration::from_secs(60),
        ..worker
    });
    let task = tokio::spawn({
        let worker = worker.clone();
        async move { worker.run_cycles(receiver).await }
    });
    for (observation, height) in (1..=8).zip(2..=9) {
        wait_for(&worker, |_| {
            chain.observations.load(Ordering::SeqCst) >= observation
        })
        .await?;
        headers.try_send(streamed_header(height))?;
        IndexWakeup {
            height: 0,
            reconcile: true,
        }
        .send(&worker.wakeup);
    }
    wait_for(&worker, |state| state.head == 9).await?;
    task.abort();
    assert!(task.await.expect_err("aborted worker").is_cancelled());
    Ok(())
}

#[tokio::test]
async fn run_cycles_retries_a_log_ahead_of_http_then_stops_at_indexed_height() -> Result<()> {
    let chain = Arc::new(Chain::new(1, false));
    let (_postgres, worker) = header_worker(chain.clone(), 2).await?;
    let worker = Arc::new(Worker {
        poll_interval: Duration::from_secs(5),
        ..worker
    });
    let started = Instant::now();
    let task = tokio::spawn({
        let worker = worker.clone();
        async move { worker.run_cycles(mpsc::channel(1).1).await }
    });
    wait_for(&worker, |state| state.indexed == 1).await?;
    let initial = chain.observations.load(Ordering::SeqCst);
    for _ in 0..10 {
        IndexWakeup {
            height: 2,
            reconcile: false,
        }
        .send(&worker.wakeup);
    }
    // First wake still observes the lagging HTTP head. A second retry must run
    // without a new log or the five-second scheduled poll.
    wait_for(&worker, |_| {
        chain.observations.load(Ordering::SeqCst) > initial
    })
    .await?;
    let first = chain.observations.load(Ordering::SeqCst);
    IndexWakeup {
        height: 3,
        reconcile: false,
    }
    .send(&worker.wakeup);
    sleep(Duration::from_millis(100)).await;
    assert_eq!(chain.observations.load(Ordering::SeqCst), first);
    chain.head.store(3, Ordering::SeqCst);
    wait_for(&worker, |state| state.indexed == 3).await?;
    IndexWakeup {
        height: 3,
        reconcile: false,
    }
    .send(&worker.wakeup);
    let caught_up = chain.observations.load(Ordering::SeqCst);
    sleep(Duration::from_millis(1100)).await;
    assert_eq!(chain.observations.load(Ordering::SeqCst), caught_up);
    wait_for(&worker, |_| {
        chain.observations.load(Ordering::SeqCst) > caught_up
    })
    .await?;
    assert!(
        started.elapsed() < Duration::from_secs(6),
        "wake cycles postponed the five-second poll"
    );
    task.abort();
    assert!(task.await.unwrap_err().is_cancelled());
    Ok(())
}

#[tokio::test]
async fn durable_progress_resets_retries_while_newer_hints_remain_paced() -> Result<()> {
    let chain = Arc::new(Chain::new(1, false));
    let (_postgres, worker) = header_worker(chain.clone(), 2).await?;
    let worker = Arc::new(Worker {
        poll_interval: Duration::from_secs(60),
        ..worker
    });
    let task = tokio::spawn({
        let worker = worker.clone();
        async move { worker.run_cycles(mpsc::channel(1).1).await }
    });
    wait_for(&worker, |state| state.indexed == 1).await?;
    let initial = chain.observations.load(Ordering::SeqCst);
    IndexWakeup {
        height: 2,
        reconcile: false,
    }
    .send(&worker.wakeup);
    wait_for(&worker, |_| {
        chain.observations.load(Ordering::SeqCst) > initial
    })
    .await?;

    // HTTP advances on every retry but stays one block behind the latest hint.
    // Run past the three fast retries to catch a tier that never resets.
    for height in 2..=7 {
        let before = chain.observations.load(Ordering::SeqCst);
        chain.head.store(height, Ordering::SeqCst);
        IndexWakeup {
            height: height + 1,
            reconcile: false,
        }
        .send(&worker.wakeup);
        sleep(Duration::from_millis(100)).await;
        assert_eq!(
            chain.observations.load(Ordering::SeqCst),
            before,
            "newer hint bypassed the retry deadline"
        );
        tokio::time::timeout(
            Duration::from_millis(600),
            wait_for(&worker, |state| state.indexed == height),
        )
        .await??;
    }
    task.abort();
    assert!(task.await.expect_err("aborted worker").is_cancelled());
    Ok(())
}

#[test]
fn wakeups_keep_the_highest_block_and_reconciliation() {
    let (tx, _rx) = watch::channel(IndexWakeup::default());
    IndexWakeup {
        height: 12,
        reconcile: false,
    }
    .send(&tx);
    IndexWakeup {
        height: 10,
        reconcile: true,
    }
    .send(&tx);
    IndexWakeup {
        height: 12,
        reconcile: false,
    }
    .send(&tx);
    let wake = IndexWakeup::take(&tx);
    assert_eq!(wake.height, 12);
    assert!(wake.reconcile);
    assert_eq!(IndexWakeup::take(&tx).height, 0);
    assert!(!tx.borrow().reconcile);
}

#[tokio::test]
async fn only_appended_events_wake_receipts_including_unsequenced_gas() -> Result<()> {
    let chain = Arc::new(Chain::new(1, false));
    let (_postgres, worker) = header_worker(chain.clone(), 5).await?;
    let mut wakeup = worker.receipt_wakeup.subscribe();
    let mut cache = CountCache::default();
    worker.cycle(&mut cache).await?;
    assert!(!wakeup.has_changed()?);
    chain.events.lock().expect("events").push(gas_event(2, 0));
    chain.head.store(2, Ordering::SeqCst);
    worker.cycle(&mut cache).await?;
    assert!(wakeup.has_changed()?);
    wakeup.borrow_and_update();
    chain.head.store(3, Ordering::SeqCst);
    worker.cycle(&mut cache).await?;
    assert!(!wakeup.has_changed()?);
    Ok(())
}
