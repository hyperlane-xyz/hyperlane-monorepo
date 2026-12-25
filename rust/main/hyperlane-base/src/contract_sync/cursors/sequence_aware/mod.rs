use std::{
    collections::HashSet,
    fmt::Debug,
    ops::{RangeBounds, RangeInclusive},
    sync::Arc,
    time::Duration,
};

use async_trait::async_trait;
use eyre::Result;

use hyperlane_core::{
    indexed_to_sequence_indexed_array, ChainCommunicationError, ContractSyncCursor, CursorAction,
    HyperlaneDomain, HyperlaneSequenceAwareIndexerStore, IndexMode, Indexed, LogMeta,
    SequenceAwareIndexer, SequenceIndexed,
};

mod backward;
mod forward;

pub(crate) use backward::BackwardSequenceAwareSyncCursor;
pub(crate) use forward::ForwardSequenceAwareSyncCursor;

use crate::cursors::sequence_aware::backward::BackwardSequenceAwareSyncCursorParams;

use super::{CursorMetrics, Indexable};

/// Both cursors keep the first log for each in-range sequence.
fn sorted_sequence_logs<T>(
    logs: Vec<(Indexed<T>, LogMeta)>,
    range: impl RangeBounds<u32>,
) -> Result<Vec<(SequenceIndexed<T>, LogMeta)>> {
    let mut logs = indexed_to_sequence_indexed_array(logs)?;
    let mut seen = HashSet::new();
    logs.retain(|(log, _)| range.contains(&log.sequence) && seen.insert(log.sequence));
    logs.sort_unstable_by_key(|(log, _)| log.sequence);
    Ok(logs)
}

/// The logs are sorted and unique. Only gaps need sets for diagnostics and retry tracking.
fn sequence_mismatch<T>(
    logs: &[(SequenceIndexed<T>, LogMeta)],
    expected: impl Iterator<Item = u32> + Clone,
) -> Option<(HashSet<u32>, HashSet<u32>)> {
    let actual = logs.iter().map(|(log, _)| log.sequence);
    if actual.clone().eq(expected.clone()) {
        return None;
    }
    Some((actual.collect(), expected.collect()))
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct LastIndexedSnapshot {
    /// The last sequence that was indexed.
    /// It's possible for this to be None if nothing has been indexed yet
    /// e.g. upon first starting up or if no sequenced data exists yet.
    pub sequence: Option<u32>,
    /// The block number at which the last sequence was indexed.
    /// If the sequence is None, this can be thought of as the starting block
    /// number to index from.
    pub at_block: u32,
}

/// Used to avoid going over the `instrument` macro limit.
#[derive(Debug, Clone)]
pub struct MetricsData {
    pub domain: HyperlaneDomain,
    pub metrics: Arc<CursorMetrics>,
}

impl LastIndexedSnapshot {
    fn next_target(&self) -> TargetSnapshot {
        TargetSnapshot {
            // If we haven't indexed anything yet, we start at 0, otherwise we increment.
            sequence: self.sequence.map(|s| s.saturating_add(1)).unwrap_or(0),
            at_block: self.at_block,
        }
    }

    fn previous_target(&self) -> Option<TargetSnapshot> {
        match &self.sequence {
            // A previous target doesn't exist if we're trying to go backward
            // from sequence 0 or if nothing has been indexed yet.
            Some(0) | None => None,
            Some(s) => Some(TargetSnapshot {
                sequence: s.saturating_sub(1),
                at_block: self.at_block,
            }),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct TargetSnapshot {
    pub sequence: u32,
    pub at_block: u32,
}

#[derive(Debug)]
pub enum SyncDirection {
    Forward,
    Backward,
}

/// A cursor that prefers to sync forward, but will sync backward if there is nothing to
/// sync forward.
#[derive(Debug)]
pub(crate) struct ForwardBackwardSequenceAwareSyncCursor<T> {
    forward: ForwardSequenceAwareSyncCursor<T>,
    backward: BackwardSequenceAwareSyncCursor<T>,
    last_direction: SyncDirection,
    idle_sleep_duration: Duration,
    caught_up: bool,
}

impl<T: Debug + Indexable + Clone + Sync + Send + 'static>
    ForwardBackwardSequenceAwareSyncCursor<T>
{
    pub(crate) fn with_sequence_floor(mut self, first: u32) -> Self {
        self.backward.sequence_floor = first;
        self
    }

    /// Construct a new contract sync helper.
    #[allow(clippy::too_many_arguments)]
    pub async fn new(
        domain: &HyperlaneDomain,
        metrics: Arc<CursorMetrics>,
        latest_sequence_querier: Arc<dyn SequenceAwareIndexer<T>>,
        store: Arc<dyn HyperlaneSequenceAwareIndexerStore<T>>,
        chunk_size: u32,
        lowest_block_height_or_sequence: i64,
        mode: IndexMode,
        idle_sleep_duration: Duration,
    ) -> Result<Self> {
        let (sequence_count, tip) = latest_sequence_querier
            .latest_sequence_count_and_tip()
            .await?;
        let sequence_count = sequence_count.ok_or(ChainCommunicationError::from_other_str(
            "Failed to query sequence",
        ))?;
        let metrics_data = MetricsData {
            domain: domain.to_owned(),
            metrics,
        };
        let forward_cursor = ForwardSequenceAwareSyncCursor::new(
            chunk_size,
            latest_sequence_querier.clone(),
            store.clone(),
            sequence_count,
            tip,
            mode,
            metrics_data.clone(),
        );

        let persisted_progress = if matches!(mode, IndexMode::Block) {
            store.retrieve_backward_cursors().await?
        } else {
            Vec::new()
        };
        let coverage = store.retrieve_sequence_coverage().await?;
        let params = BackwardSequenceAwareSyncCursorParams {
            chunk_size,
            latest_sequence_querier: latest_sequence_querier.clone(),
            lowest_block_height_or_sequence,
            persisted_progress,
            store,
            current_sequence_count: sequence_count,
            start_block: tip,
            index_mode: mode,
            metrics_data,
        };
        let mut backward_cursor = BackwardSequenceAwareSyncCursor::new(params);
        backward_cursor.coverage = coverage;
        Ok(Self {
            forward: forward_cursor,
            backward: backward_cursor,
            last_direction: SyncDirection::Forward,
            idle_sleep_duration,
            caught_up: false,
        })
    }
}

#[async_trait]
impl<T: Send + Sync + Clone + Debug + 'static + Indexable> ContractSyncCursor<T>
    for ForwardBackwardSequenceAwareSyncCursor<T>
{
    async fn next_action(&mut self) -> Result<(CursorAction, Duration)> {
        self.caught_up = false;
        // TODO: Proper ETA for backwards sync
        let eta = Duration::from_secs(0);
        // Prioritize forward syncing over backward syncing.
        if let Some(forward_range) = self.forward.get_next_range().await? {
            self.last_direction = SyncDirection::Forward;
            return Ok((CursorAction::Query(forward_range), eta));
        }

        if let Some(backward_range) = self.backward.get_next_range().await? {
            self.last_direction = SyncDirection::Backward;
            return Ok((CursorAction::Query(backward_range), eta));
        }
        self.caught_up = self.forward.caught_up && self.backward.is_caught_up();
        return Ok((CursorAction::Sleep(self.idle_sleep_duration), eta));
    }

    fn latest_queried_block(&self) -> u32 {
        self.forward.latest_queried_block()
    }

    fn next_sequence(&self) -> Option<u32> {
        Some(self.forward.next_sequence())
    }

    fn is_caught_up(&self) -> bool {
        self.caught_up
    }

    async fn update(
        &mut self,
        logs: Vec<(Indexed<T>, LogMeta)>,
        range: RangeInclusive<u32>,
    ) -> Result<()> {
        match self.last_direction {
            SyncDirection::Forward => self.forward.update(logs, range).await,
            SyncDirection::Backward => self.backward.update(logs, range).await,
        }
    }
}

#[cfg(test)]
mod tests {
    use std::{fmt::Debug, ops::RangeInclusive, sync::Arc, time::Duration};

    use hyperlane_core::{
        BackwardCursorProgress, ChainResult, HyperlaneBackwardCursorStore, HyperlaneDomain,
        HyperlaneLogStore, HyperlaneSequenceAwareIndexerStore,
        HyperlaneSequenceAwareIndexerStoreReader, HyperlaneWatermarkedLogStore, IndexMode, Indexed,
        Indexer, KnownHyperlaneDomain, LogMeta, SequenceAwareIndexer, H256, H512,
    };

    use crate::cursors::{CursorMetrics, ForwardBackwardSequenceAwareSyncCursor, Indexable};

    #[test]
    fn sequence_logs_keep_first_duplicate_and_compare_the_whole_range() {
        let logs = [4, 3, 2, 3, 1]
            .into_iter()
            .enumerate()
            .map(|(i, sequence)| (Indexed::new(i).with_sequence(sequence), LogMeta::default()))
            .collect();
        let logs = super::sorted_sequence_logs(logs, 2..=3).unwrap();
        assert_eq!(logs[1].0, hyperlane_core::SequenceIndexed::new(1, 3));
        assert!(super::sequence_mismatch(&logs, 2..=3).is_none());
        assert!(super::sequence_mismatch(&logs, 2..=4).is_some());
        assert!(super::sequence_mismatch(&logs, 2..=2).is_some());
    }

    mockall::mock! {
        pub Db<T: Indexable + Send + Sync> {}

        impl<T: Indexable + Send + Sync> Debug for Db<T> {
            fn fmt<'a>(&self, f: &mut std::fmt::Formatter<'a>) -> std::fmt::Result;
        }

        #[async_trait::async_trait]
        impl<T: Indexable + Send + Sync> HyperlaneLogStore<T> for Db<T> {
            async fn store_logs(&self, logs: &[(hyperlane_core::Indexed<T>, LogMeta)]) -> eyre::Result<u32>;
        }

        #[async_trait::async_trait]
        impl<T: Indexable + Send + Sync> HyperlaneWatermarkedLogStore<T> for Db<T> {
            async fn retrieve_high_watermark(&self) -> eyre::Result<Option<u32>>;
            async fn store_high_watermark(&self, block_number: u32) -> eyre::Result<()>;
        }

        #[async_trait::async_trait]
        impl<T: Indexable + Send + Sync> HyperlaneSequenceAwareIndexerStoreReader<T> for Db<T> {
            async fn retrieve_by_sequence(&self, sequence: u32) -> eyre::Result<Option<T>>;
            async fn retrieve_log_block_number_by_sequence(&self, sequence: u32) -> eyre::Result<Option<u64>>;
        }

        #[async_trait::async_trait]
        impl<T: Indexable + Send + Sync> HyperlaneBackwardCursorStore<T> for Db<T> {
            async fn retrieve_sequence_coverage(&self) -> eyre::Result<Option<hyperlane_core::SequenceCoverage>>;
            async fn store_sequence_coverage(&self, coverage: hyperlane_core::SequenceCoverage) -> eyre::Result<()>;
            async fn retrieve_backward_cursors(&self) -> eyre::Result<Vec<BackwardCursorProgress>>;
            async fn store_backward_cursor(&self, progress: BackwardCursorProgress) -> eyre::Result<()>;
            async fn reset_backward_cursor(&self, progress: BackwardCursorProgress) -> eyre::Result<()>;
            async fn delete_backward_cursor(&self, sequence: u32) -> eyre::Result<()>;
        }
    }

    mockall::mock! {
        #[auto_impl::auto_impl(&, Box, Arc)]
        #[derive(Clone, Debug)]
        pub SequenceAwareIndexerMock<T> {}

        #[async_trait::async_trait]
        impl<T: Indexable + Send + Sync> Indexer<T> for SequenceAwareIndexerMock<T> {
            async fn fetch_logs_in_range(
                &self,
                range: RangeInclusive<u32>,
            ) -> ChainResult<Vec<(Indexed<T>, LogMeta)>>;

            async fn get_finalized_block_number(&self) -> ChainResult<u32>;

            async fn fetch_logs_by_tx_hash(
                &self,
                _tx_hash: H512,
            ) -> ChainResult<Vec<(Indexed<T>, LogMeta)>>;
        }

        #[async_trait::async_trait]
        impl<T: Indexable + Send + Sync> SequenceAwareIndexer<T> for SequenceAwareIndexerMock<T> {
            async fn latest_sequence_count_and_tip(&self) -> ChainResult<(Option<u32>, u32)>;
        }
    }

    fn mock_cursor_metrics() -> CursorMetrics {
        CursorMetrics {
            cursor_current_block: prometheus::IntGaugeVec::new(
                prometheus::Opts::new("cursor_current_block", "Current block of the cursor")
                    .namespace("mock")
                    .subsystem("cursor"),
                &["event_type", "chain", "cursor_type"],
            )
            .unwrap(),
            cursor_current_sequence: prometheus::IntGaugeVec::new(
                prometheus::Opts::new("cursor_current_sequence", "Current sequence of the cursor")
                    .namespace("mock")
                    .subsystem("cursor"),
                &["event_type", "chain", "cursor_type"],
            )
            .unwrap(),
            cursor_max_sequence: prometheus::IntGaugeVec::new(
                prometheus::Opts::new("cursor_max_sequence", "Max sequence of the cursor")
                    .namespace("mock")
                    .subsystem("cursor"),
                &["event_type", "chain"],
            )
            .unwrap(),
            cursor_sequence_gap_retries: prometheus::IntCounterVec::new(
                prometheus::Opts::new("cursor_sequence_gap_retries", "Sequence gap retries")
                    .namespace("mock")
                    .subsystem("cursor"),
                &["event_type", "chain"],
            )
            .unwrap(),
            cursor_sequence_gap_backoff_seconds: prometheus::IntGaugeVec::new(
                prometheus::Opts::new(
                    "cursor_sequence_gap_backoff_seconds",
                    "Sequence gap backoff",
                )
                .namespace("mock")
                .subsystem("cursor"),
                &["event_type", "chain"],
            )
            .unwrap(),
        }
    }

    #[tokio::test]
    async fn test_relative_block_height_or_sequence() {
        let domain = HyperlaneDomain::Known(KnownHyperlaneDomain::Arbitrum);

        let metrics = mock_cursor_metrics();

        let mut sequencer = MockSequenceAwareIndexerMock::<H256>::new();

        sequencer
            .expect_latest_sequence_count_and_tip()
            .returning(|| Ok((Some(100), 100)));

        let latest_sequence_querier = Arc::new(sequencer);
        let mut store = MockDb::new();
        store
            .expect_retrieve_sequence_coverage()
            .once()
            .returning(|| Ok(None));

        store.expect_retrieve_by_sequence().returning(|_| Ok(None));
        store
            .expect_retrieve_log_block_number_by_sequence()
            .returning(|_| Ok(None));

        let chunk_size = 20;
        let lowest_block_height_or_sequence: i64 = -10;
        let mode = IndexMode::Sequence;

        let store_arc: Arc<dyn HyperlaneSequenceAwareIndexerStore<H256>> = Arc::new(store);

        let cursor = ForwardBackwardSequenceAwareSyncCursor::new(
            &domain,
            Arc::new(metrics),
            latest_sequence_querier,
            store_arc,
            chunk_size,
            lowest_block_height_or_sequence,
            mode,
            Duration::from_secs(5),
        )
        .await
        .expect("Failed to instantiate ForwardBackwardSequenceAwareSyncCursor");

        assert_eq!(
            cursor.backward.lowest_block_height_or_sequence,
            lowest_block_height_or_sequence
        );
    }

    /// Both directions report where they start before any range has been indexed.
    #[tokio::test]
    async fn starting_position_is_reported_on_instantiation() {
        let domain = HyperlaneDomain::new_test_domain("start");
        let mut indexer = MockSequenceAwareIndexerMock::<H256>::new();
        indexer
            .expect_latest_sequence_count_and_tip()
            .returning(|| Ok((Some(10), 1000)));
        let mut store = MockDb::<H256>::new();
        store
            .expect_retrieve_sequence_coverage()
            .returning(|| Ok(None));
        let metrics = Arc::new(mock_cursor_metrics());

        let _cursor = ForwardBackwardSequenceAwareSyncCursor::new(
            &domain,
            metrics.clone(),
            Arc::new(indexer),
            Arc::new(store),
            20,
            0,
            IndexMode::Sequence,
            Duration::from_secs(5),
        )
        .await
        .expect("test cursor initialization");

        for (cursor_type, sequence) in [("forward_sequenced", 9), ("backward_sequenced", 10)] {
            let labels = [H256::name(), "start", cursor_type];
            assert_eq!(
                metrics
                    .cursor_current_block
                    .with_label_values(&labels)
                    .get(),
                1000,
                "{cursor_type}"
            );
            assert_eq!(
                metrics
                    .cursor_current_sequence
                    .with_label_values(&labels)
                    .get(),
                sequence,
                "{cursor_type}"
            );
        }
    }

    #[tokio::test]
    async fn coverage_skips_only_verified_history() {
        use hyperlane_core::SequenceCoverage;
        for (mode, first, count, floor, missing, reads, expected) in [
            (IndexMode::Block, 0, 100, 0, None, vec![99, 0], None),
            (IndexMode::Sequence, 0, 100, 0, None, vec![99, 0], None),
            (
                IndexMode::Block,
                20,
                100,
                110,
                Some(19),
                vec![99, 20, 19],
                Some(110..=120),
            ),
            (
                IndexMode::Block,
                0,
                101,
                0,
                Some(100),
                vec![100],
                Some(980..=1000),
            ),
        ] {
            let domain = HyperlaneDomain::new_test_domain("coverage");
            let mut indexer = MockSequenceAwareIndexerMock::<H256>::new();
            indexer
                .expect_latest_sequence_count_and_tip()
                .returning(move || Ok((Some(count), 1000)));
            let mut store = MockDb::<H256>::new();
            store
                .expect_retrieve_sequence_coverage()
                .once()
                .return_once(move || Ok(Some(SequenceCoverage { first, last: 98 })));
            store
                .expect_store_sequence_coverage()
                .times(usize::from(missing != Some(100)))
                .returning(move |coverage| {
                    assert_eq!(coverage, SequenceCoverage { first, last: 99 });
                    Ok(())
                });
            store
                .expect_retrieve_backward_cursors()
                .returning(|| Ok(vec![]));
            store
                .expect_retrieve_by_sequence()
                .times(reads.len())
                .returning(move |sequence| {
                    assert!(
                        reads.contains(&sequence),
                        "covered history must not be walked"
                    );
                    Ok((missing != Some(sequence)).then_some(H256::zero()))
                });
            store
                .expect_retrieve_log_block_number_by_sequence()
                .returning(|sequence| Ok(Some(100 + u64::from(sequence))));
            let mut cursor = ForwardBackwardSequenceAwareSyncCursor::new(
                &domain,
                Arc::new(mock_cursor_metrics()),
                Arc::new(indexer),
                Arc::new(store),
                20,
                floor,
                mode,
                Duration::from_secs(5),
            )
            .await
            .unwrap();
            assert_eq!(cursor.backward.get_next_range().await.unwrap(), expected);
        }
    }

    #[tokio::test]
    async fn block_cursor_stops_before_unpublished_snapshot_history() {
        let mut indexer = MockSequenceAwareIndexerMock::<H256>::new();
        indexer
            .expect_latest_sequence_count_and_tip()
            .returning(|| Ok((Some(101), 300)));
        let mut store = MockDb::new();
        store
            .expect_retrieve_sequence_coverage()
            .return_once(|| Ok(None));
        store
            .expect_retrieve_backward_cursors()
            .return_once(|| Ok(vec![]));
        store
            .expect_retrieve_by_sequence()
            .with(mockall::predicate::eq(100))
            .once()
            .returning(|_| Ok(Some(H256::zero())));
        store
            .expect_retrieve_log_block_number_by_sequence()
            .with(mockall::predicate::eq(100))
            .returning(|_| Ok(Some(250)));
        store
            .expect_store_sequence_coverage()
            .withf(|range| range.first == 100 && range.last == 100)
            .once()
            .returning(|_| Ok(()));
        let mut cursor = ForwardBackwardSequenceAwareSyncCursor::new(
            &HyperlaneDomain::new_test_domain("snapshot"),
            Arc::new(mock_cursor_metrics()),
            Arc::new(indexer),
            Arc::new(store),
            20,
            0,
            IndexMode::Block,
            Duration::from_secs(5),
        )
        .await
        .expect("block cursor")
        .with_sequence_floor(100);
        assert_eq!(
            cursor
                .backward
                .get_next_range()
                .await
                .expect("completed floor"),
            None
        );
        assert!(cursor.backward.is_caught_up());
    }

    #[tokio::test]
    async fn restores_backward_block_progress() {
        let domain = HyperlaneDomain::Known(KnownHyperlaneDomain::Arbitrum);
        let mut sequencer = MockSequenceAwareIndexerMock::<H256>::new();
        sequencer
            .expect_latest_sequence_count_and_tip()
            .returning(|| Ok((Some(100), 1_000)));

        let progress = BackwardCursorProgress {
            sequence: 99,
            block: 500,
        };
        let mut store = MockDb::new();
        store
            .expect_retrieve_sequence_coverage()
            .once()
            .returning(|| Ok(None));
        store.expect_retrieve_by_sequence().returning(|_| Ok(None));
        store
            .expect_retrieve_backward_cursors()
            .once()
            .return_once(move || Ok(vec![progress]));

        let mut cursor = ForwardBackwardSequenceAwareSyncCursor::new(
            &domain,
            Arc::new(mock_cursor_metrics()),
            Arc::new(sequencer),
            Arc::new(store),
            20,
            0,
            IndexMode::Block,
            Duration::from_secs(5),
        )
        .await
        .expect("restore backward cursor");

        assert_eq!(
            cursor.backward.get_next_range().await.unwrap(),
            Some(480..=500)
        );
    }
}
