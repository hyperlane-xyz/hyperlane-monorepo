use eyre::{ensure, ContextCompat};
use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;
use std::time::{Duration, Instant};
use std::vec;

use futures::{future::join_all, FutureExt, StreamExt};
use prometheus::{IntCounter, IntGauge};
use tokio::{
    sync::{oneshot, watch, Notify},
    time::sleep,
};
use tracing::{debug, error, info, warn};

use hyperlane_base::db::HyperlaneDb;
use hyperlane_base::{CheckpointSyncer, CoreMetrics};
use hyperlane_core::rpc_clients::call_and_retry_indefinitely;
use hyperlane_core::{
    accumulator::incremental::{IncrementalMerkle, MerkleTreeSnapshot},
    Checkpoint, CheckpointAtBlock, CheckpointWithMessageId, HyperlaneChain, HyperlaneContract,
    HyperlaneDomain, HyperlaneSignerExt, IncrementalMerkleAtBlock, MerkleTreeInsertion, H256,
};
use hyperlane_core::{
    ChainResult, HyperlaneSigner, MerkleTreeHook, ReorgEvent, ReorgPeriod, SignedType,
};
use hyperlane_ethereum::{Signers, SingletonSignerHandle};

use crate::checkpoint_consensus::{CheckpointConsensus, CheckpointReader};
use crate::merkle_tree_hook_sync::{MerkleTreeRecovery, RecoveryProgress};
use crate::reorg_reporter::ReorgReporter;
use crate::server::ValidatorReadiness;

pub(crate) struct VerifiedStart {
    previous_tree: IncrementalMerkle,
    last_insertion: (MerkleTreeInsertion, u64),
}

impl VerifiedStart {
    /// The signing worker reads this leaf from RocksDB even if the socket is offline.
    pub(crate) fn resume(
        self,
        db: &hyperlane_base::db::HyperlaneRocksDB,
    ) -> eyre::Result<IncrementalMerkle> {
        let (leaf, height) = self.last_insertion;
        db.process_tree_insertion(&leaf, height)?;
        Ok(self.previous_tree)
    }
}

const IDLE_CHECKPOINT_AUDIT_INTERVAL: Duration = Duration::from_secs(300);

// A confirmed insertion can arrive before the RPC quorum sees its block.
const CHECKPOINT_LAG_RETRY_INTERVAL: Duration = Duration::from_millis(500);

const CHECKPOINT_SAMPLE_REFRESH_INTERVAL: Duration = Duration::from_secs(30);

const CHECKPOINT_RECOVERY_TIMEOUT: Duration = Duration::from_secs(120);

const REORG_STATUS_WRITE_TIMEOUT: Duration = Duration::from_secs(20);

const REORG_STATUS_RETRY_INTERVAL: Duration = Duration::from_secs(5);

const REORG_REPORT_TIMEOUT: Duration = Duration::from_secs(20);

const CHECKPOINT_SUBMISSION_CHUNK_INTERVAL: Duration = Duration::from_millis(100);

const MERKLE_REPLAY_YIELD_INTERVAL: usize = 256;

// All queued checkpoints share the hook address and domain of the final verified
// checkpoint. Retain only the fields that vary until that correctness gate passes.
struct QueuedCheckpoint {
    root: H256,
    index: u32,
    message_id: H256,
}

impl QueuedCheckpoint {
    fn into_checkpoint(self, verified_checkpoint: Checkpoint) -> CheckpointWithMessageId {
        CheckpointWithMessageId {
            checkpoint: Checkpoint {
                root: self.root,
                index: self.index,
                ..verified_checkpoint
            },
            message_id: self.message_id,
        }
    }
}

// Keep frontiers only at sampled endpoint indices. Historical publication replays
// the DB separately, so live verification must not retain a per-message queue.
struct CheckpointTree {
    committed: IncrementalMerkle,
    accumulated: IncrementalMerkle,
    sampled: BTreeMap<u32, (IncrementalMerkle, H256)>,
}

impl CheckpointTree {
    fn new(tree: IncrementalMerkle) -> Self {
        Self {
            accumulated: tree.clone(),
            committed: tree,
            sampled: BTreeMap::new(),
        }
    }

    fn prepare_samples(&mut self, indices: &BTreeSet<u32>) {
        self.sampled.retain(|index, _| indices.contains(index));
        // A refreshed endpoint can retreat to an index we did not capture.
        // Reconstruct it from the last committed frontier, using cached DB leaves.
        if indices.iter().any(|index| {
            usize::try_from(*index).expect("leaf index fits in usize") >= self.committed.count()
                && usize::try_from(*index).expect("leaf index fits in usize")
                    < self.accumulated.count()
                && !self.sampled.contains_key(index)
        }) {
            self.accumulated = self.committed.clone();
            self.sampled.clear();
        }
    }

    fn root_at(&self, index: u32) -> Option<H256> {
        if self.committed.count() > 0 && index == self.committed.index() {
            return Some(self.committed.root());
        }
        self.sampled.get(&index).map(|(tree, _)| tree.root())
    }

    fn ingest(&mut self, message_id: H256, capture: bool) {
        self.accumulated.ingest(message_id);
        if capture {
            self.sampled.insert(
                self.accumulated.index(),
                (self.accumulated.clone(), message_id),
            );
        }
    }

    fn commit(&mut self, index: u32) -> Option<QueuedCheckpoint> {
        if self.committed.count() > 0 && self.committed.index() == index {
            return None;
        }
        let (tree, message_id) = self
            .sampled
            .remove(&index)
            .expect("verified sampled frontier");
        let latest = QueuedCheckpoint {
            root: tree.root(),
            index,
            message_id,
        };
        self.committed = tree;
        self.sampled.retain(|sample_index, _| *sample_index > index);
        Some(latest)
    }
}

enum CheckpointBatch {
    WaitingForInsertions,
    WaitingForRpc,
    Verified {
        checkpoint: CheckpointAtBlock,
        latest: Option<QueuedCheckpoint>,
    },
}

#[derive(Clone)]
pub(crate) struct ValidatorSubmitter {
    interval: Duration,
    reorg_period: ReorgPeriod,
    #[allow(unused)]
    singleton_signer: SingletonSignerHandle,
    signer: Signers,
    merkle_tree_hook: Arc<dyn MerkleTreeHook>,
    checkpoint_syncer: Arc<dyn CheckpointSyncer>,
    // Classic live and historical workers share the storage read/compare/write.
    latest_index_lock: Arc<tokio::sync::Mutex<()>>,
    db: Arc<dyn HyperlaneDb>,
    metrics: ValidatorSubmitterMetrics,
    max_sign_concurrency: usize,
    reorg_reporter: Option<Arc<dyn ReorgReporter>>,
    readiness: Arc<ValidatorReadiness>,
    reorg_halt: watch::Sender<bool>,
    checkpoint_wake: Option<Arc<Notify>>,
    insertion_recovery: Option<MerkleTreeRecovery>,
    recovery_progress: Arc<tokio::sync::Mutex<RecoveryProgress>>,
    historical_publication: bool,
    checkpoint_consensus: CheckpointConsensus,
}

impl ValidatorSubmitter {
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn new(
        interval: Duration,
        reorg_period: ReorgPeriod,
        merkle_tree_hook: Arc<dyn MerkleTreeHook>,
        singleton_signer: SingletonSignerHandle,
        signer: Signers,
        checkpoint_syncer: Arc<dyn CheckpointSyncer>,
        db: Arc<dyn HyperlaneDb>,
        metrics: ValidatorSubmitterMetrics,
        max_sign_concurrency: usize,
        reorg_reporter: Option<Arc<dyn ReorgReporter>>,
        readiness: Arc<ValidatorReadiness>,
    ) -> Self {
        assert!(
            max_sign_concurrency > 0,
            "maxSignConcurrency must be greater than zero"
        );
        Self {
            reorg_period,
            interval,
            merkle_tree_hook,
            singleton_signer,
            signer,
            checkpoint_syncer,
            latest_index_lock: Arc::default(),
            db,
            metrics,
            max_sign_concurrency,
            reorg_reporter,
            readiness,
            reorg_halt: watch::channel(false).0,
            checkpoint_wake: None,
            insertion_recovery: None,
            recovery_progress: Arc::default(),
            historical_publication: false,
            checkpoint_consensus: CheckpointConsensus::Majority,
        }
    }

    pub(crate) fn with_checkpoint_wake(mut self, checkpoint_wake: Option<Arc<Notify>>) -> Self {
        self.checkpoint_wake = checkpoint_wake;
        self
    }

    pub(crate) fn with_insertion_recovery(mut self, recovery: MerkleTreeRecovery) -> Self {
        self.insertion_recovery = Some(recovery);
        self
    }

    fn has_pending_insertion(&self, next_index: u32) -> bool {
        self.db
            .retrieve_merkle_tree_insertion_by_leaf_index(&next_index)
            .expect("Failed to fetch merkle tree insertion")
            .is_some()
    }

    /// Both indexers persist before notifying. With no notification source, poll
    /// the local DB at the configured RPC-indexing interval, not the RPC endpoint.
    async fn wait_for_checkpoint_work(
        &self,
        next_index: u32,
        last_rpc_audit: tokio::time::Instant,
    ) {
        while !self.has_pending_insertion(next_index) {
            let audit_wait = if next_index == 0 {
                IDLE_CHECKPOINT_AUDIT_INTERVAL
            } else {
                IDLE_CHECKPOINT_AUDIT_INTERVAL.saturating_sub(last_rpc_audit.elapsed())
            };
            if audit_wait.is_zero() {
                return;
            }
            let wait = if self.checkpoint_wake.is_some() {
                audit_wait
            } else {
                audit_wait.min(self.interval)
            };
            self.wait_for_checkpoint_check(wait).await;
        }
    }

    async fn wait_for_checkpoint_check(&self, duration: Duration) {
        if let Some(checkpoint_wake) = &self.checkpoint_wake {
            tokio::select! {
                _ = sleep(duration) => {}
                _ = checkpoint_wake.notified() => {}
            }
        } else {
            sleep(duration).await;
        }
    }

    fn checkpoint_lag_retry_interval(&self) -> Duration {
        if self.checkpoint_wake.is_some() {
            CHECKPOINT_LAG_RETRY_INTERVAL.min(self.interval)
        } else {
            self.interval
        }
    }

    /// Keep the first stale retry fast, then back off until checkpoint progress resets it.
    async fn wait_for_checkpoint_lag(&self, retry_interval: &mut Duration) {
        sleep(*retry_interval).await;
        *retry_interval = retry_interval.saturating_mul(2).min(self.interval);
    }

    fn checkpoint(&self, root: H256, index: u32) -> Checkpoint {
        Checkpoint {
            merkle_tree_hook_address: self.merkle_tree_hook.address(),
            mailbox_domain: self.merkle_tree_hook.domain().id(),
            root,
            index,
        }
    }

    pub(crate) fn checkpoint_at_block(&self, tree: &IncrementalMerkleAtBlock) -> CheckpointAtBlock {
        let checkpoint = self.checkpoint(tree.tree.root(), tree.tree.index());

        CheckpointAtBlock {
            checkpoint,
            block_height: tree.block_height,
        }
    }

    /// Submits signed checkpoints from `tree` until the target checkpoint (inclusive),
    /// then releases the tip worker's snapshot writes through `prefix_published`.
    pub(crate) async fn backfill_checkpoint_submitter(
        mut self,
        target_checkpoint: CheckpointAtBlock,
        mut tree: IncrementalMerkle,
        prefix_published: oneshot::Sender<()>,
    ) {
        self.start_historical_publication(&tree);
        self.submit_checkpoints_until_correctness_checkpoint(&mut tree, &target_checkpoint)
            .await;

        match MerkleTreeSnapshot::capture(&tree) {
            Ok(snapshot) => {
                if let Err(err) = self
                    .unless_reorg(self.checkpoint_syncer.write_merkle_snapshot(&snapshot))
                    .await
                {
                    warn!(
                        ?err,
                        index = snapshot.index,
                        "Failed to write merkle snapshot"
                    );
                }
            }
            Err(err) => {
                warn!(?err, "Failed to capture merkle snapshot");
            }
        }
        // Every checkpoint through the target is durable, and this worker's own
        // snapshot write has finished, so later tip snapshots cannot be overtaken.
        let _ = prefix_published.send(());

        info!(
            ?target_checkpoint,
            "Backfill checkpoint submitter successfully reached target checkpoint"
        );

        // Set that backfill is completed in metrics
        self.metrics.backfill_complete.set(1);
    }

    /// Restore the last authenticated, fully published prefix.
    pub(crate) async fn restore_published_tree(&self) -> IncrementalMerkle {
        let restored = self.restored_snapshot_tree(u32::MAX).await;
        if restored.is_some() {
            self.readiness.mark_operation_ready("checkpoint_snapshot");
            self.metrics.backfill_complete.set(1);
        }
        restored.unwrap_or_default()
    }

    pub(crate) async fn bootstrap_frontier(
        &self,
        reader: &CheckpointReader,
        recovery: &MerkleTreeRecovery,
        explorer: Option<&crate::explorer::Explorer>,
    ) -> Option<IncrementalMerkle> {
        // On retry use the configured recovery source directly. With RPC indexing
        // allowed, this bypasses a reachable Explorer serving incorrect leaves.
        for (attempt, api) in [explorer, None].into_iter().enumerate() {
            if attempt > 0 {
                sleep(Duration::from_secs(1)).await;
            }
            // Each candidate shares a short count-lookup budget across its pages.
            // It starts at the first RPC count lookup, after any Explorer read.
            let count_lookup_deadlines: Vec<std::sync::OnceLock<tokio::time::Instant>> =
                vec![std::sync::OnceLock::new(); reader.endpoint_count()];
            let deadlines = &count_lookup_deadlines;
            let bootstrap = async {
                let start = self
                    .chain_start(reader, move |slot, first, end, height| {
                        recovery.frontier_page(api, first, end, height, &deadlines[slot])
                    })
                    .await?;
                start.map(|start| start.resume(&recovery.db)).transpose()
            };
            match tokio::time::timeout(Duration::from_secs(45), bootstrap).await {
                Ok(Ok(tree)) => return tree,
                Ok(Err(err)) => warn!(?err, "On-chain frontier bootstrap unavailable"),
                Err(_) => warn!("On-chain frontier bootstrap timed out"),
            }
        }
        None
    }

    pub(crate) async fn chain_start<F, Fut>(
        &self,
        reader: &CheckpointReader,
        page: F,
    ) -> eyre::Result<Option<VerifiedStart>>
    where
        F: Fn(usize, u32, u32, Option<u64>) -> Fut,
        Fut: std::future::Future<Output = eyre::Result<Vec<(MerkleTreeInsertion, u64)>>>,
    {
        let previous = self.checkpoint_syncer.latest_index().await?;
        // The first checkpoint can be durable before its latest-index pointer.
        // If storage cannot prove this is a fresh signer, replay from history.
        if previous.is_some() || self.checkpoint_syncer.has_checkpoint_objects().await? {
            return Ok(None);
        }
        let mut failure = None;
        // Leave time for the outer bootstrap attempt to observe the failure.
        let candidate_timeout = Duration::from_secs(40)
            .checked_div(
                u32::try_from(reader.endpoint_count()).expect("endpoint count fits in u32"),
            )
            .expect("nonempty endpoint set");
        for slot in 0..reader.endpoint_count() {
            let verified = tokio::time::timeout(candidate_timeout, async {
                let candidate = reader.frontier(slot, &self.reorg_period).await?;
                if candidate.count() == 0 {
                    return Ok(None);
                }
                self.verify_frontier(reader, candidate, &|first, end, height| {
                    page(slot, first, end, height)
                })
                .await
            })
            .await;
            match verified {
                Err(_) => {
                    warn!(endpoint_index = slot, "Timed out verifying Merkle frontier");
                    failure = Some(eyre::eyre!(
                        "Timed out verifying Merkle frontier from endpoint {slot}"
                    ));
                }
                Ok(Err(err)) => {
                    warn!(
                        ?err,
                        endpoint_index = slot,
                        "Could not verify Merkle frontier"
                    );
                    failure = Some(err);
                }
                Ok(Ok(None)) => continue,
                Ok(Ok(Some(start))) => return Ok(Some(start)),
            }
        }
        match failure {
            Some(err) => Err(err),
            None => Ok(None),
        }
    }

    async fn verify_frontier<F, Fut>(
        &self,
        reader: &CheckpointReader,
        candidate: IncrementalMerkleAtBlock,
        page: &F,
    ) -> eyre::Result<Option<VerifiedStart>>
    where
        F: Fn(u32, u32, Option<u64>) -> Fut,
        Fut: std::future::Future<Output = eyre::Result<Vec<(MerkleTreeInsertion, u64)>>>,
    {
        let expected = self.checkpoint(candidate.root(), candidate.index());
        let required = reader.consensus.required(reader.endpoint_count());
        let mut stream = reader.frontier_checkpoint_stream(
            &self.reorg_period,
            candidate.block_height,
            expected,
            &self.metrics.checkpoint_reads,
        );
        let index = expected.index;
        let mut votes = Vec::new();
        let mut failure = None;
        let valid_vote = |vote: &CheckpointAtBlock| {
            vote.mailbox_domain == expected.mailbox_domain
                && vote.merkle_tree_hook_address == expected.merkle_tree_hook_address
                && (index..u32::MAX).contains(&vote.index)
        };
        enum FrontierUpdate {
            Verified(eyre::Result<Box<VerifiedStart>>),
            Vote(CheckpointAtBlock),
        }
        while let Some(vote) = stream.next().await {
            if !valid_vote(&vote) {
                continue;
            }
            votes.push(vote);
            if votes.len() < required {
                continue;
            }
            loop {
                let update = {
                    let verification =
                        self.verify_frontier_votes(&candidate, &votes, page, required);
                    tokio::pin!(verification);
                    let mut stream_exhausted = false;
                    loop {
                        tokio::select! {
                            result = &mut verification => break FrontierUpdate::Verified(result.map(Box::new)),
                            vote = stream.next(), if !stream_exhausted => match vote {
                                Some(vote) if valid_vote(&vote) => break FrontierUpdate::Vote(vote),
                                Some(_) => {}
                                None => stream_exhausted = true,
                            },
                        }
                    }
                };
                match update {
                    FrontierUpdate::Verified(Ok(start)) => return Ok(Some(*start)),
                    FrontierUpdate::Verified(Err(err)) => {
                        failure = Some(err);
                        break;
                    }
                    // Recheck with the additional vote instead of waiting for a
                    // distant page that the new vote may make unnecessary.
                    FrontierUpdate::Vote(vote) => votes.push(vote),
                }
            }
        }
        match failure {
            Some(err) => Err(err),
            None => eyre::bail!("Insufficient finalized checkpoints for frontier"),
        }
    }

    async fn verify_frontier_votes<F, Fut>(
        &self,
        candidate: &IncrementalMerkleAtBlock,
        votes: &[CheckpointAtBlock],
        page: &F,
        required: usize,
    ) -> eyre::Result<VerifiedStart>
    where
        F: Fn(u32, u32, Option<u64>) -> Fut,
        Fut: std::future::Future<Output = eyre::Result<Vec<(MerkleTreeInsertion, u64)>>>,
    {
        let mut tree = candidate.tree.clone();
        let expected = self.checkpoint(tree.root(), tree.index());
        let index = expected.index;
        tree.count = index as usize;
        let start = tree.clone();
        // Verify the candidate leaf first, then extend through voted indices in
        // order. A distant tip must not set the scan height for a nearer vote.
        let end = votes
            .iter()
            .map(|v| v.index)
            .max()
            .and_then(|index| index.checked_add(1))
            .context("Invalid frontier vote index")?;
        let mut next = index;
        let mut matching = 0usize;
        let mut last_insertion = None;
        while next < end {
            let target = if next == index {
                index
            } else {
                votes
                    .iter()
                    .filter(|v| v.index >= next)
                    .map(|v| v.index)
                    .min()
                    .context("Missing next frontier vote")?
            };
            let page_end = target
                .checked_add(1)
                .context("Invalid frontier vote index")?;
            let mut heights: Vec<_> = votes
                .iter()
                .filter(|v| v.index >= target)
                .filter_map(|v| v.block_height)
                .map(Some)
                .collect();
            heights.sort_unstable();
            heights.dedup();
            if target == index {
                if let Some(height) = candidate.block_height {
                    heights.retain(|voted| *voted != Some(height));
                    heights.insert(0, Some(height));
                }
            }
            let mut failure = eyre::eyre!("Missing frontier insertion {next}");
            let mut leaves = None;
            if heights.is_empty() {
                heights.push(None);
            }
            for height in heights {
                match page(next, page_end, height).await {
                    Ok(rows) if !rows.is_empty() => {
                        leaves = Some(rows);
                        break;
                    }
                    Ok(_) => {}
                    Err(err) => failure = err,
                }
            }
            let leaves = match leaves {
                Some(leaves) => leaves,
                None => return Err(failure),
            };
            for (leaf, block) in leaves {
                ensure!(
                    leaf.index() == next && next < page_end,
                    "Non-contiguous frontier insertions"
                );
                tree.ingest(leaf.message_id());
                next = u32::try_from(tree.count())?;
                if leaf.index() == index {
                    ensure!(
                        tree.root() == expected.root,
                        "Frontier does not authenticate its last leaf"
                    );
                    last_insertion = Some((leaf, block));
                }
                // Pages end at the next voted index, so only that leaf can match a vote.
                if leaf.index() == target {
                    let root = tree.root();
                    matching = matching.saturating_add(
                        votes
                            .iter()
                            .filter(|v| v.index == leaf.index() && v.root == root)
                            .count(),
                    );
                    if matching >= required {
                        return Ok(VerifiedStart {
                            previous_tree: start,
                            last_insertion: last_insertion.context("Missing frontier tip")?,
                        });
                    }
                }
            }
        }
        eyre::bail!("On-chain frontier disagrees with configured RPC checkpoints")
    }

    /// Authenticate indexed insertions against the configured endpoint threshold. Historical
    /// publication cannot block new verified messages.
    pub(crate) async fn consensus_checkpoint_submitter(
        mut self,
        reader: Arc<CheckpointReader>,
        restored_tree: Option<IncrementalMerkle>,
        live_tree: IncrementalMerkle,
    ) {
        self.checkpoint_consensus = reader.consensus;
        let started = Instant::now();
        let mut initial_verification_complete = false;
        self.record_tree_progress(&live_tree).await;
        let (history_target, history_targets) = watch::channel(None);
        let mut history = tokio::task::JoinSet::new();
        history.spawn(self.clone().checkpoint_history_submitter(
            restored_tree,
            live_tree.clone(),
            history_targets,
        ));
        let mut tree = CheckpointTree::new(live_tree);
        let mut samples: Option<Vec<Option<CheckpointAtBlock>>> = None;
        let mut last_rpc_audit = tokio::time::Instant::now();
        // Authenticate a restored nonempty tip immediately. Failed RPC rounds
        // retry after their backoff instead of entering the idle audit gate.
        let mut retry_rpc = tree.committed.count() > 0;
        let mut lag_retry_interval = self.checkpoint_lag_retry_interval();
        loop {
            // The single worker is cancelled when the signing task exits.
            if let Some(result) = history.try_join_next() {
                result.expect("Historical checkpoint publication failed");
                panic!("Historical checkpoint publication stopped unexpectedly");
            }
            let next_index =
                u32::try_from(tree.committed.count()).expect("Merkle leaf count fits in u32");
            if samples.is_none() && !retry_rpc {
                self.wait_for_checkpoint_work(next_index, last_rpc_audit)
                    .await;
            }
            let mut verified_batch = None;
            if samples.is_none() || last_rpc_audit.elapsed() >= CHECKPOINT_SAMPLE_REFRESH_INTERVAL {
                let mut responses =
                    reader.checkpoint_stream(&self.reorg_period, &self.metrics.checkpoint_reads);
                let mut received = vec![None; reader.endpoint_count()];
                let mut verified = None;
                let merge_response =
                    |tree: &CheckpointTree,
                     received: &mut [Option<CheckpointAtBlock>],
                     slot: usize,
                     checkpoint: Option<CheckpointAtBlock>| {
                        let old = samples.as_ref().and_then(|samples| samples[slot].as_ref());
                        received[slot] = match (old, checkpoint) {
                            (Some(old), Some(new))
                                if new.index > old.index
                                    && !tree_exceeds_checkpoint(old, &tree.committed)
                                    && tree.root_at(old.index).is_none_or(|root| {
                                        self.checkpoint(root, old.index) == old.checkpoint
                                    }) =>
                            {
                                Some(old.clone())
                            }
                            (_, new) => new,
                        };
                    };
                let mut responses_done = false;
                loop {
                    // Drain ready votes before replaying a potentially distant sample.
                    while !responses_done {
                        match responses.next().now_or_never() {
                            Some(Some((slot, checkpoint))) => {
                                merge_response(&tree, &mut received, slot, checkpoint);
                            }
                            Some(None) => responses_done = true,
                            None => break,
                        }
                    }
                    if received.iter().flatten().count()
                        >= reader.consensus.required(received.len())
                    {
                        match self
                            .verify_checkpoint_batch_step(
                                &mut tree,
                                &received,
                                MERKLE_REPLAY_YIELD_INTERVAL,
                            )
                            .await
                        {
                            Some(
                                batch @ CheckpointBatch::Verified {
                                    latest: Some(_), ..
                                },
                            ) => {
                                verified = Some(batch);
                                break;
                            }
                            None => {
                                // Keep replay progress, but let pending RPCs run and consume
                                // their responses before the next bounded replay step.
                                tokio::task::yield_now().await;
                                continue;
                            }
                            Some(_) => {}
                        }
                    }
                    if responses_done {
                        break;
                    }
                    match responses.next().await {
                        Some((slot, checkpoint)) => {
                            merge_response(&tree, &mut received, slot, checkpoint)
                        }
                        None => responses_done = true,
                    }
                }
                if received.iter().flatten().count() < reader.consensus.required(received.len()) {
                    self.readiness
                        .mark_operation_blocked("checkpoint_consensus_reads");
                    // Notifications never bypass a failed RPC round's backoff.
                    retry_rpc = true;
                    sleep(self.interval).await;
                    continue;
                }
                self.readiness
                    .mark_operation_ready("checkpoint_consensus_reads");
                samples = Some(received);
                last_rpc_audit = tokio::time::Instant::now();
                verified_batch = verified;
            }
            let checkpoints = samples.as_ref().expect("checkpoint samples");
            let mut batch = match verified_batch {
                Some(batch) => batch,
                None => self.verify_checkpoint_batch(&mut tree, checkpoints).await,
            };
            if matches!(batch, CheckpointBatch::WaitingForRpc) {
                if let Some(recovered) = self.recover_checkpoint_batch(&mut tree, checkpoints).await
                {
                    batch = recovered;
                }
            }
            match batch {
                CheckpointBatch::WaitingForInsertions => {
                    let refresh =
                        CHECKPOINT_SAMPLE_REFRESH_INTERVAL.saturating_sub(last_rpc_audit.elapsed());
                    let wait = if self.checkpoint_wake.is_some() {
                        refresh
                    } else {
                        refresh.min(self.interval)
                    };
                    self.wait_for_checkpoint_check(wait).await;
                }
                CheckpointBatch::WaitingForRpc => {
                    samples = None;
                    retry_rpc = true;
                    sleep(self.interval).await;
                }
                CheckpointBatch::Verified { checkpoint, latest } => {
                    retry_rpc = false;
                    self.readiness.mark_operation_ready("checkpoint_recovery");
                    if !initial_verification_complete {
                        info!(
                            domain = checkpoint.mailbox_domain,
                            verified_index = checkpoint.index,
                            root = ?checkpoint.root,
                            rpc_endpoints = samples.as_ref().expect("verified checkpoint samples").len(),
                            elapsed = ?started.elapsed(),
                            "Initial consensus backfill verified: local roots match the configured RPC threshold"
                        );
                        initial_verification_complete = true;
                    }
                    samples = None;
                    let advanced = latest.is_some();
                    if advanced {
                        lag_retry_interval = self.checkpoint_lag_retry_interval();
                    }
                    if let Some(latest) = latest {
                        // Publish the tip first, then wake publication of intermediate indices.
                        self.sign_and_submit_checkpoints(std::iter::once(
                            latest.into_checkpoint(checkpoint.checkpoint),
                        ))
                        .await;
                        history_target
                            .send(Some(checkpoint.clone()))
                            .expect("Historical checkpoint worker is running");
                    }
                    self.metrics
                        .latest_checkpoint_processed
                        .set(i64::from(checkpoint.index));
                    self.metrics.reached_initial_consistency.set(1);
                    if self.checkpoint_wake.is_none()
                        || (!advanced && self.has_pending_insertion(next_index))
                    {
                        self.wait_for_checkpoint_lag(&mut lag_retry_interval).await;
                    }
                }
            }
        }
    }

    /// Publish every intermediate checkpoint from the live frontier independently of
    /// pre-start history. Each channel retains only the newest target.
    async fn checkpoint_history_submitter(
        mut self,
        restored: Option<IncrementalMerkle>,
        mut live: IncrementalMerkle,
        mut targets: watch::Receiver<Option<CheckpointAtBlock>>,
    ) {
        if let Some(tree) = &restored {
            self.start_historical_publication(tree);
        }
        let started = Instant::now();
        // Startup authenticates this frontier by re-ingesting its last leaf.
        let pre_start_target = restored
            .as_ref()
            .is_some_and(|tree| tree.count() < live.count())
            .then(|| CheckpointAtBlock {
                checkpoint: self.checkpoint(live.root(), live.index()),
                block_height: None,
            });
        let (published, mut snapshots) = watch::channel(None);
        let sign_live = async {
            while targets.changed().await.is_ok() {
                let target = targets
                    .borrow_and_update()
                    .clone()
                    .expect("verified target");
                let mut queue = self.verified_checkpoints(&mut live, &target, true).await;
                // The live verifier already published this target before notifying us.
                if queue.pop().is_some() && self.historical_publication {
                    self.metrics.backfill_merkle_tree_leaf_count.inc();
                }
                self.submit_checkpoints(
                    queue
                        .into_iter()
                        .map(|q| q.into_checkpoint(target.checkpoint)),
                    false,
                )
                .await;
                if self.historical_publication {
                    published.send_replace(Some(live.clone()));
                }
            }
            drop(published);
        };
        let finish_history = async {
            // A live-only run cannot attest to a fully published prefix.
            let Some(mut restored) = restored else { return };
            let mut initial = true;
            if let Some(target) = pre_start_target {
                info!(
                    reconstructed_leaf_count = restored.count(),
                    through_index = target.index,
                    "Reconstructing historical checkpoints from cached insertions before publication"
                );
                let queue = self
                    .verified_checkpoints(&mut restored, &target, true)
                    .await;
                self.submit_checkpoints(
                    queue
                        .into_iter()
                        .map(|q| q.into_checkpoint(target.checkpoint)),
                    false,
                )
                .await;
                while !self.persist_consensus_snapshot(&restored).await {
                    sleep(hyperlane_core::rpc_clients::RPC_RETRY_SLEEP_DURATION).await;
                }
                let progress = &self.metrics.historical_reconstruction_leaf_count;
                progress.set(
                    progress.get().max(
                        i64::try_from(restored.count()).expect("Merkle leaf count fits in i64"),
                    ),
                );
                self.metrics.backfill_complete.set(1);
                info!(
                    domain = self.merkle_tree_hook.domain().id(),
                    through_index = restored.index(),
                    root = ?restored.root(),
                    elapsed = ?started.elapsed(),
                    "Initial historical checkpoint publication complete"
                );
                initial = false;
            }
            while snapshots.changed().await.is_ok() {
                let mut tree = snapshots
                    .borrow_and_update()
                    .clone()
                    .expect("published tree");
                // Only a contiguous, durable prefix can be restored on restart.
                while !self.persist_consensus_snapshot(&tree).await {
                    sleep(hyperlane_core::rpc_clients::RPC_RETRY_SLEEP_DURATION).await;
                    if snapshots.has_changed().unwrap_or(false) {
                        tree = snapshots
                            .borrow_and_update()
                            .clone()
                            .expect("published tree");
                    }
                }
                // Live replay may have finished while reconstruction was waiting on old leaves.
                let progress = &self.metrics.historical_reconstruction_leaf_count;
                progress.set(
                    progress
                        .get()
                        .max(i64::from(tree.index()).saturating_add(1)),
                );
                self.metrics.backfill_complete.set(1);
                if initial {
                    info!(
                        domain = self.merkle_tree_hook.domain().id(),
                        through_index = tree.index(),
                        root = ?tree.root(),
                        elapsed = ?started.elapsed(),
                        "Initial historical checkpoint publication complete"
                    );
                    initial = false;
                }
            }
        };
        tokio::join!(sign_live, finish_history);
    }

    async fn persist_consensus_snapshot(&self, tree: &IncrementalMerkle) -> bool {
        let snapshot = MerkleTreeSnapshot::capture(tree).expect("verified nonempty tree");
        match self
            .unless_reorg(tokio::time::timeout(
                REORG_STATUS_WRITE_TIMEOUT,
                self.checkpoint_syncer.write_merkle_snapshot(&snapshot),
            ))
            .await
        {
            Ok(Ok(())) => return true,
            Ok(Err(err)) => warn!(?err, "Failed to persist consensus snapshot"),
            Err(_) => warn!("Timed out persisting consensus snapshot"),
        }
        false
    }

    async fn verify_checkpoint_batch(
        &self,
        tree: &mut CheckpointTree,
        checkpoints: &[Option<CheckpointAtBlock>],
    ) -> CheckpointBatch {
        self.verify_checkpoint_batch_step(tree, checkpoints, usize::MAX)
            .await
            .expect("unbounded replay completes")
    }

    /// None means more cached leaves remain; callers may incorporate newly arrived
    /// votes before continuing. Tree frontiers survive between bounded steps.
    async fn verify_checkpoint_batch_step(
        &self,
        tree: &mut CheckpointTree,
        checkpoints: &[Option<CheckpointAtBlock>],
        limit: usize,
    ) -> Option<CheckpointBatch> {
        if tree.committed.count() > 0 {
            let local = self.checkpoint(tree.committed.root(), tree.committed.index());
            let required = self.checkpoint_consensus.required(checkpoints.len());
            for observed in checkpoints.iter().flatten() {
                if observed.index == local.index
                    && observed.mailbox_domain == local.mailbox_domain
                    && observed.merkle_tree_hook_address == local.merkle_tree_hook_address
                    && observed.root != local.root
                    && checkpoints
                        .iter()
                        .flatten()
                        .filter(|other| other.checkpoint == observed.checkpoint)
                        .count()
                        >= required
                {
                    // The vote authenticates a conflicting committed root. Persist the
                    // relayer safety flag before halting; extra diagnostic RPCs must not delay it.
                    self.verify_checkpoint(local, observed, false).await;
                }
            }
        }
        self.record_tree_progress(&tree.accumulated).await;
        let indices: BTreeSet<_> = checkpoints
            .iter()
            .flatten()
            .map(|checkpoint| checkpoint.index)
            .collect();
        tree.prepare_samples(&indices);
        let Some(max_index) = indices.last().copied() else {
            self.readiness
                .mark_operation_blocked("checkpoint_consensus_progress");
            return Some(CheckpointBatch::WaitingForRpc);
        };
        if self.replay_cannot_improve_vote(tree, checkpoints) {
            return Some(self.evaluate_checkpoint_batch(tree, checkpoints));
        }
        let stop_count = tree.accumulated.count().saturating_add(limit);
        while tree.accumulated.count() <= max_index as usize {
            if tree.accumulated.count() >= stop_count {
                return None;
            }
            let index =
                u32::try_from(tree.accumulated.count()).expect("Merkle leaf count fits in u32");
            let Some(insertion) = self
                .db
                .retrieve_merkle_tree_insertion_by_leaf_index(&index)
                .expect("Failed to fetch merkle tree insertion")
            else {
                break;
            };
            tree.ingest(insertion.message_id(), indices.contains(&index));
            self.record_tree_progress(&tree.accumulated).await;
            if indices.contains(&index) && self.replay_cannot_improve_vote(tree, checkpoints) {
                break;
            }
        }
        Some(self.evaluate_checkpoint_batch(tree, checkpoints))
    }

    fn replay_cannot_improve_vote(
        &self,
        tree: &CheckpointTree,
        checkpoints: &[Option<CheckpointAtBlock>],
    ) -> bool {
        let required = self.checkpoint_consensus.required(checkpoints.len());
        let mut matching = Vec::new();
        let mut possible = Vec::new();
        for checkpoint in checkpoints.iter().flatten() {
            if tree_exceeds_checkpoint(checkpoint, &tree.committed) {
                continue;
            }
            match tree.root_at(checkpoint.index) {
                Some(root) if self.checkpoint(root, checkpoint.index) == checkpoint.checkpoint => {
                    matching.push(checkpoint.index);
                    possible.push(checkpoint.index);
                }
                None => possible.push(checkpoint.index),
                _ => {}
            }
        }
        if matching.len() < required {
            return false;
        }
        matching.sort_unstable_by(|a, b| b.cmp(a));
        possible.sort_unstable_by(|a, b| b.cmp(a));
        let position = required
            .checked_sub(1)
            .expect("nonempty endpoint threshold");
        matching[position] == possible[position]
    }

    fn evaluate_checkpoint_batch(
        &self,
        tree: &mut CheckpointTree,
        checkpoints: &[Option<CheckpointAtBlock>],
    ) -> CheckpointBatch {
        let required = self.checkpoint_consensus.required(checkpoints.len());
        let mut matching = Vec::new();
        let mut missing: usize = 0;
        for (endpoint_index, observed) in checkpoints.iter().enumerate() {
            let Some(observed) = observed else { continue };
            if tree_exceeds_checkpoint(observed, &tree.committed) {
                continue;
            }
            if let Some(root) = tree.root_at(observed.index) {
                if self.checkpoint(root, observed.index) == observed.checkpoint {
                    matching.push(observed);
                } else {
                    warn!(
                        endpoint_index,
                        index = observed.index,
                        "RPC checkpoint does not match local history"
                    );
                }
            } else {
                missing = missing.saturating_add(1);
            }
        }
        if matching.len() < required {
            self.readiness
                .mark_operation_blocked("checkpoint_consensus_progress");
            if matching.len().saturating_add(missing) >= required {
                self.readiness
                    .mark_operation_blocked("checkpoint_consensus_insertions");
                return CheckpointBatch::WaitingForInsertions;
            }
            self.readiness
                .mark_operation_ready("checkpoint_consensus_insertions");
            warn!(
                matching = matching.len(),
                required, "Waiting for configured RPC agreement with local history"
            );
            return CheckpointBatch::WaitingForRpc;
        }
        // A matching later root authenticates every earlier insertion. The
        // required-th highest matching index is therefore the signing boundary.
        matching.sort_unstable_by_key(|checkpoint| std::cmp::Reverse(checkpoint.index));
        let target = matching[required.saturating_sub(1)];
        self.metrics.set_latest_checkpoint_observed(target);
        self.readiness
            .mark_operation_ready("checkpoint_consensus_insertions");
        self.readiness
            .mark_operation_ready("checkpoint_consensus_progress");
        let latest = tree.commit(target.index);
        CheckpointBatch::Verified {
            checkpoint: target.clone(),
            latest,
        }
    }

    /// Recover a mismatching uncommitted suffix, then apply the same endpoint vote
    /// before repairing storage. A single RPC root can never authorize recovery.
    async fn recover_checkpoint_batch(
        &self,
        tree: &mut CheckpointTree,
        checkpoints: &[Option<CheckpointAtBlock>],
    ) -> Option<CheckpointBatch> {
        let recovery = self.insertion_recovery.as_ref()?;
        // Ignore samples beyond the locally available suffix; a minority's invented
        // high index must not make recovery wait for nonexistent insertions.
        let mut target = checkpoints
            .iter()
            .flatten()
            .filter(|checkpoint| {
                let index = usize::try_from(checkpoint.index).expect("leaf index fits in usize");
                index >= tree.committed.count() && index < tree.accumulated.count()
            })
            .max_by_key(|checkpoint| checkpoint.index)?
            .clone();
        // Checkpoint agreement authenticates roots and indices, not block metadata.
        target.block_height = None;
        self.readiness.mark_operation_blocked("checkpoint_recovery");
        let first = u32::try_from(tree.committed.count()).expect("leaf count fits in u32");
        let mut progress = self.recovery_progress.lock().await;
        let leaves = match tokio::time::timeout(
            CHECKPOINT_RECOVERY_TIMEOUT,
            recovery.fetch_insertions_with_progress(first, &target, &mut progress),
        )
        .await
        {
            Ok(Ok(leaves)) => leaves,
            Ok(Err(err)) => {
                warn!(
                    ?err,
                    "Consensus checkpoint recovery failed; signing remains blocked"
                );
                *progress = RecoveryProgress::default();
                return None;
            }
            Err(_) => {
                warn!("Consensus checkpoint recovery timed out; resampling endpoints");
                return None;
            }
        };
        *progress = RecoveryProgress::default();
        let indices: BTreeSet<_> = checkpoints.iter().flatten().map(|c| c.index).collect();
        let mut recovered = CheckpointTree::new(tree.committed.clone());
        for (insertion, _) in &leaves {
            recovered.ingest(insertion.message_id(), indices.contains(&insertion.index()));
            self.record_tree_progress(&recovered.accumulated).await;
        }
        let batch = self.evaluate_checkpoint_batch(&mut recovered, checkpoints);
        let CheckpointBatch::Verified {
            latest: Some(_), ..
        } = &batch
        else {
            return None;
        };
        let count = recovered
            .committed
            .count()
            .checked_sub(tree.committed.count())
            .expect("verified recovery advances the committed frontier");
        if let Err(err) = recovery.store_verified_insertions(&leaves[..count]) {
            warn!(
                ?err,
                "Persisting consensus-verified recovery failed; signing remains blocked"
            );
            return None;
        }
        // Discard the unauthenticated suffix, including cached roots from the bad batch.
        recovered.accumulated = recovered.committed.clone();
        recovered.sampled.clear();
        *tree = recovered;
        Some(batch)
    }

    /// Submits signed checkpoints indefinitely, starting from the `tree`. Snapshots are
    /// persisted only after `prefix_published` resolves, once every checkpoint before
    /// `tree` is durable. Without it (a live-only run) no snapshot is written.
    pub(crate) async fn checkpoint_submitter(
        self,
        tree: IncrementalMerkle,
        prefix_published: Option<oneshot::Receiver<()>>,
    ) {
        let Some(prefix_published) = prefix_published else {
            return self.submit_tip(tree, None).await;
        };
        // Keep the newest durable frontier available while storage is retrying.
        let (published, mut pending) = watch::channel(tree.clone());
        let signer = self.clone();
        let persist = async move {
            // A dropped sender means the prefix was never published.
            if prefix_published.await.is_err() {
                return;
            }
            while pending.changed().await.is_ok() {
                loop {
                    let tree = pending.borrow_and_update().clone();
                    if self.persist_consensus_snapshot(&tree).await {
                        break;
                    }
                    sleep(hyperlane_core::rpc_clients::RPC_RETRY_SLEEP_DURATION).await;
                }
            }
        };
        tokio::join!(signer.submit_tip(tree, Some(published)), persist);
    }

    async fn submit_tip(
        mut self,
        mut tree: IncrementalMerkle,
        snapshots: Option<watch::Sender<IncrementalMerkle>>,
    ) {
        self.record_tree_progress(&tree).await;
        // How often to log checkpoint info - once every minute
        let checkpoint_info_log_period = Duration::from_secs(60);
        // The instant in which we last logged checkpoint info, if at all
        let mut latest_checkpoint_info_log: Option<Instant> = None;
        // Returns whether checkpoint info should be logged based off the
        // checkpoint_info_log_period having elapsed since the last log.
        // Sets latest_checkpoint_info_log to the current instant if true.
        let mut should_log_checkpoint_info = || {
            if let Some(instant) = latest_checkpoint_info_log {
                if instant.elapsed() < checkpoint_info_log_period {
                    return false;
                }
            }
            latest_checkpoint_info_log = Some(Instant::now());
            true
        };

        let mut last_rpc_audit = tokio::time::Instant::now();
        let mut retry_rpc = tree.count() > 0;
        let mut lag_retry_interval = self.checkpoint_lag_retry_interval();
        loop {
            let next_index = u32::try_from(tree.count()).expect("Merkle leaf count fits in u32");
            if !retry_rpc {
                self.wait_for_checkpoint_work(next_index, last_rpc_audit)
                    .await;
            }
            let previous_count = tree.count();
            // Lag by reorg period because this is our correctness checkpoint.
            let latest_checkpoint = call_and_retry_indefinitely(|| {
                let merkle_tree_hook = self.merkle_tree_hook.clone();
                let reorg_period = self.reorg_period.clone();
                self.metrics.checkpoint_reads.inc();
                Box::pin(async move { merkle_tree_hook.latest_checkpoint(&reorg_period).await })
            })
            .await;

            last_rpc_audit = tokio::time::Instant::now();

            self.metrics
                .set_latest_checkpoint_observed(&latest_checkpoint);

            if should_log_checkpoint_info() {
                info!(
                    ?latest_checkpoint,
                    tree_count = tree.count(),
                    "Latest checkpoint"
                );
            }

            // This may occur e.g. if RPC providers are unreliable and make calls against
            // inconsistent block tips.
            //
            // In this case, we just sleep a bit until we fetch a new latest checkpoint
            // that at least meets the tree.
            if tree_exceeds_checkpoint(&latest_checkpoint, &tree) {
                retry_rpc = true;
                debug!(
                    ?latest_checkpoint,
                    tree_count = tree.count(),
                    "Latest checkpoint is behind tree, sleeping briefly"
                );
                self.wait_for_checkpoint_lag(&mut lag_retry_interval).await;
                continue;
            }
            retry_rpc = false;
            self.submit_checkpoints_until_correctness_checkpoint(&mut tree, &latest_checkpoint)
                .await;
            if let Some(sender) = snapshots
                .as_ref()
                .filter(|s| tree.count() != previous_count && !s.is_closed())
            {
                sender.send_replace(tree.clone());
            }
            if self.historical_publication {
                self.metrics.backfill_complete.set(1);
                self.historical_publication = false;
            }
            if let Some(recovery) = &mut self.insertion_recovery {
                if let Some(height) = latest_checkpoint.block_height {
                    recovery.from_block = Some(height);
                }
            }

            self.metrics
                .latest_checkpoint_processed
                .set(latest_checkpoint.index as i64);

            // Set that initial consistency has been reached on first loop run. Subsequent runs are idempotent.
            self.metrics.reached_initial_consistency.set(1);

            if tree.count() > previous_count {
                lag_retry_interval = self.checkpoint_lag_retry_interval();
            }
            if self.checkpoint_wake.is_none()
                || (tree.count() == previous_count && self.has_pending_insertion(next_index))
            {
                self.wait_for_checkpoint_lag(&mut lag_retry_interval).await;
            }
        }
    }

    /// Submits signed checkpoints relating to the given tree until the correctness checkpoint (inclusive).
    /// Only submits the signed checkpoints once the correctness checkpoint is reached.
    async fn submit_checkpoints_until_correctness_checkpoint(
        &self,
        tree: &mut IncrementalMerkle,
        correctness_checkpoint: &CheckpointAtBlock,
    ) {
        let queue = self
            .verified_checkpoints(tree, correctness_checkpoint, false)
            .await;
        self.sign_and_submit_checkpoints(
            queue
                .into_iter()
                .map(|queued| queued.into_checkpoint(correctness_checkpoint.checkpoint)),
        )
        .await;
    }

    async fn queue_insertion(
        &self,
        tree: &mut IncrementalMerkle,
        message_id: H256,
        queue: &mut Vec<QueuedCheckpoint>,
    ) {
        tree.ingest(message_id);
        queue.push(QueuedCheckpoint {
            root: tree.root(),
            index: tree.index(),
            message_id,
        });
        self.record_tree_progress(tree).await;
    }

    /// Reconstruct a complete prefix and verify it before exposing checkpoints to signing.
    /// A `consensus_target` was authenticated by checkpoint votes, so recovered leaves that
    /// still disagree with it are an input failure from one log source, not a reorg.
    async fn verified_checkpoints(
        &self,
        tree: &mut IncrementalMerkle,
        correctness_checkpoint: &CheckpointAtBlock,
        consensus_target: bool,
    ) -> Vec<QueuedCheckpoint> {
        self.record_tree_progress(tree).await;
        let start = Instant::now();
        // This should never be called with a tree that is ahead of the correctness checkpoint.
        assert!(
            !tree_exceeds_checkpoint(correctness_checkpoint, tree),
            "tree (count: {}) is ahead of correctness checkpoint {:?}",
            tree.count(),
            correctness_checkpoint,
        );

        // All intermediate checkpoints will be stored here and signed once the correctness
        // checkpoint is reached.
        let mut checkpoint_queue = vec![];
        // Retain the last verified tree so untrusted websocket leaves can be
        // recovered and checked without advancing the signing boundary.
        let verified_tree = self.insertion_recovery.as_ref().map(|_| tree.clone());
        let mut blocked_insertion_operation: Option<String> = None;

        // If the correctness checkpoint is ahead of the tree, we need to ingest more messages.
        //
        // tree.index() will panic if the tree is empty, so we use tree.count() instead
        // and convert the correctness_checkpoint.index to a count by adding 1.
        while tree.count() as u32 <= correctness_checkpoint.index {
            let res = self
                .db
                .retrieve_merkle_tree_insertion_by_leaf_index(&(tree.count() as u32))
                .expect("Failed to fetch merkle tree insertion");

            let insertion = match res {
                Some(insertion) => {
                    if let Some(operation) = blocked_insertion_operation.take() {
                        self.readiness.mark_operation_ready(&operation);
                    }
                    insertion
                }
                None => {
                    if blocked_insertion_operation.is_none() {
                        let operation = format!("merkle_tree_insertion[{}]", tree.count());
                        let snapshot = self.readiness.mark_operation_blocked(&operation);
                        warn!(
                            operation,
                            consecutive_failures = snapshot.consecutive_failures,
                            failure_duration_ms = snapshot.failure_duration_ms,
                            signing_blocked = snapshot.signing_blocked,
                            "Validator checkpoint production is waiting for an indexed merkle tree insertion"
                        );
                        blocked_insertion_operation = Some(operation);
                    }
                    // If we haven't yet indexed the next merkle tree insertion but know that
                    // it will soon exist (because we know the correctness checkpoint), wait a bit and
                    // try again.
                    sleep(Duration::from_millis(100)).await;
                    continue;
                }
            };

            self.queue_insertion(tree, insertion.message_id(), &mut checkpoint_queue)
                .await;
        }

        let mut checkpoint = self.checkpoint(tree.root(), tree.index());
        if let (Some(recovery), Some(verified_tree)) = (&self.insertion_recovery, verified_tree) {
            if !checkpoint_queue.is_empty() && checkpoint != correctness_checkpoint.checkpoint {
                let operation = format!(
                    "websocket_checkpoint_recovery[{}]",
                    correctness_checkpoint.index
                );
                self.readiness.mark_operation_blocked(&operation);
                warn!(
                    first_sequence = verified_tree.count(),
                    last_sequence = correctness_checkpoint.index,
                    "Indexed batch failed root verification; recovering insertions"
                );
                let first_sequence = u32::try_from(verified_tree.count())
                    .expect("Merkle tree count fits in u32 before the target checkpoint");
                let leaves = loop {
                    let leaves = match recovery
                        .fetch_insertions(first_sequence, correctness_checkpoint)
                        .await
                    {
                        Ok(leaves) => leaves,
                        Err(err) => {
                            warn!(?err, "Insertion recovery failed; signing remains blocked");
                            sleep(self.interval).await;
                            continue;
                        }
                    };
                    *tree = verified_tree.clone();
                    self.record_tree_progress(tree).await;
                    checkpoint_queue.clear();
                    for (insertion, _) in &leaves {
                        self.queue_insertion(tree, insertion.message_id(), &mut checkpoint_queue)
                            .await;
                    }
                    checkpoint = self.checkpoint(tree.root(), tree.index());
                    // One log source cannot disprove a consensus-verified root. Retry
                    // without writing a permanent reorg flag.
                    if consensus_target && checkpoint != correctness_checkpoint.checkpoint {
                        warn!("Recovered insertions disagree with the consensus root; signing remains blocked");
                        sleep(self.interval).await;
                        continue;
                    }
                    break leaves;
                };
                // Only repair durable rows after the recovered batch passes the
                // same checkpoint gate. Persistent disagreement still halts below.
                if checkpoint == correctness_checkpoint.checkpoint {
                    loop {
                        match recovery.store_verified_insertions(&leaves) {
                            Ok(()) => break,
                            Err(err) => {
                                warn!(
                                    ?err,
                                    "Persisting verified recovery failed; signing remains blocked"
                                );
                                sleep(self.interval).await;
                            }
                        }
                    }
                    self.readiness.mark_operation_ready(&operation);
                }
            }
        }

        assert_eq!(checkpoint.index, correctness_checkpoint.index);
        self.verify_checkpoint(
            checkpoint,
            correctness_checkpoint,
            self.reorg_reporter.is_some(),
        )
        .await;

        if !checkpoint_queue.is_empty() {
            info!(
                root = ?checkpoint.root,
                queue_length = checkpoint_queue.len(),
                elapsed = ?start.elapsed(),
                "Checkpoint submitter reached correctness checkpoint"
            );
        }
        checkpoint_queue
    }

    pub(crate) fn start_historical_publication(&mut self, tree: &IncrementalMerkle) {
        self.historical_publication = true;
        // Restored snapshots cover checkpoints already published by this worker.
        self.metrics
            .backfill_merkle_tree_leaf_count
            .set(i64::try_from(tree.count()).expect("Merkle leaf count fits in i64"));
        self.metrics
            .historical_reconstruction_leaf_count
            .set(i64::try_from(tree.count()).expect("Merkle leaf count fits in i64"));
    }

    async fn record_tree_progress(&self, tree: &IncrementalMerkle) {
        let count = i64::try_from(tree.count()).expect("Merkle leaf count fits in i64");
        if self.historical_publication {
            // Report contiguous reconstruction when live and pre-start ranges run together.
            let progress = &self.metrics.historical_reconstruction_leaf_count;
            if progress.get().checked_add(1) == Some(count) {
                progress.set(count);
            }
        } else {
            self.metrics.merkle_tree_leaf_count.set(count);
        }
        yield_during_merkle_replay(tree.count()).await;
    }

    async fn verify_checkpoint(
        &self,
        checkpoint: Checkpoint,
        correctness_checkpoint: &CheckpointAtBlock,
        report_rpc: bool,
    ) {
        // If the tree's checkpoint doesn't match the correctness checkpoint, something went wrong
        // and we bail loudly.
        if checkpoint != correctness_checkpoint.checkpoint {
            self.reorg_halt.send_replace(true);
            self.readiness.mark_operation_blocked("checkpoint_reorg");
            let reorg_event = ReorgEvent::new(
                checkpoint.root,
                correctness_checkpoint.root,
                checkpoint.index,
                chrono::Utc::now().timestamp() as u64,
                self.reorg_period.clone(),
            );
            error!(
                ?checkpoint,
                ?correctness_checkpoint,
                ?reorg_event,
                "Incorrect tree root. Most likely a reorg has occurred. Please reach out for help, this is a potentially serious error impacting signed messages. Do NOT forcefully resume operation of this validator. Keep it crashlooping or shut down until you receive support."
            );

            // Persist the restart guard before best-effort diagnostics: an RPC can
            // stall or retry indefinitely when the requested block was pruned.
            let panic_message = "Incorrect tree root. Most likely a reorg has occurred. Please reach out for help, this is a potentially serious error impacting signed messages. Do NOT forcefully resume operation of this validator. Keep it crashlooping or shut down until you receive support.";
            self.persist_reorg_guard(&reorg_event).await;

            // Checkpoint consensus uses its own endpoint verification.
            // Bound the whole report, including optional diagnostic storage writes.
            if report_rpc {
                let report = async {
                    let reporter = self
                        .reorg_reporter
                        .as_ref()
                        .expect("normal-mode reorg reporter");
                    if let Some(height) = correctness_checkpoint.block_height {
                        reporter.report_at_block(height).await;
                    } else {
                        info!(
                            "Blockchain does not support block height, reporting with reorg period"
                        );
                        reporter.report_with_reorg_period(&self.reorg_period).await;
                    }
                };
                if tokio::time::timeout(REORG_REPORT_TIMEOUT, report)
                    .await
                    .is_err()
                {
                    warn!("Timed out collecting reorg diagnostics; halting validator");
                }
            }
            panic!("{panic_message}");
        }
    }

    /// Stay halted until a durable guard prevents unprotected restarts.
    async fn persist_reorg_guard(&self, reorg_event: &ReorgEvent) {
        loop {
            let result = tokio::time::timeout(
                REORG_STATUS_WRITE_TIMEOUT,
                self.checkpoint_syncer.write_reorg_status(reorg_event),
            )
            .await
            .unwrap_or_else(|_| Err(eyre::eyre!("Timed out writing reorg status")));
            match result {
                Ok(()) => return,
                Err(err) => {
                    error!(?err, "Failed to persist reorg status; signing remains halted while retrying. Do NOT restart: checkpoint storage has no confirmed restart guard");
                    // A restart without a durable guard could resume signing.
                    sleep(REORG_STATUS_RETRY_INTERVAL).await;
                }
            }
        }
    }

    /// Restores a snapshot after validating it against the signed checkpoint.
    pub(crate) async fn restored_snapshot_tree(
        &self,
        target_index: u32,
    ) -> Option<IncrementalMerkle> {
        let snapshot = match self.checkpoint_syncer.read_merkle_snapshot().await {
            Ok(Some(snapshot)) => snapshot,
            Ok(None) => return None,
            Err(err) => {
                warn!(?err, "Failed to read merkle snapshot, rebuilding tree");
                return None;
            }
        };
        if snapshot.index > target_index {
            debug!(
                snapshot_index = snapshot.index,
                target_index, "Snapshot is ahead of target, rebuilding tree"
            );
            return None;
        }
        let tree = match snapshot.restore() {
            Ok(tree) => tree,
            Err(err) => {
                warn!(?err, "Stored merkle snapshot is corrupt, rebuilding tree");
                return None;
            }
        };
        match self
            .checkpoint_syncer
            .fetch_checkpoint(snapshot.index)
            .await
        {
            Ok(Some(existing)) => match existing.recover() {
                Ok(signer)
                    if signer == self.signer.eth_address()
                        && existing.value.checkpoint
                            == self.checkpoint(tree.root(), tree.index()) =>
                {
                    info!(
                        snapshot_index = snapshot.index,
                        "Restored merkle tree from validated snapshot"
                    );
                    Some(tree)
                }
                _ => {
                    warn!(
                        snapshot_index = snapshot.index,
                        "Snapshot checkpoint mismatch, rebuilding tree"
                    );
                    None
                }
            },
            Ok(None) => {
                warn!(
                    snapshot_index = snapshot.index,
                    "Snapshot checkpoint missing, rebuilding tree"
                );
                None
            }
            Err(err) => {
                warn!(
                    ?err,
                    snapshot_index = snapshot.index,
                    "Snapshot checkpoint fetch failed, rebuilding tree"
                );
                None
            }
        }
    }

    // Every cloned live/historical submitter shares this irreversible halt.
    // Drop pending signing/publication futures on reorg, then stay halted until
    // the detecting worker persists the guard and terminates the process.
    async fn unless_reorg<T>(&self, action: impl std::future::Future<Output = T>) -> T {
        let mut halted = self.reorg_halt.subscribe();
        tokio::select! {
            biased;
            _ = async {
                let _ = halted.wait_for(|halted| *halted).await;
            } => std::future::pending().await,
            result = action => result,
        }
    }

    async fn sign_checkpoint(
        &self,
        checkpoint: CheckpointWithMessageId,
    ) -> ChainResult<SignedType<CheckpointWithMessageId>> {
        let signer_retries = 5;

        for i in 0..signer_retries {
            match self.unless_reorg(self.signer.sign(checkpoint)).await {
                Ok(signed_checkpoint) => return Ok(signed_checkpoint),
                Err(err) => {
                    tracing::warn!(
                        ?checkpoint,
                        attempt = i,
                        retries = signer_retries,
                        ?err,
                        "Error signing checkpoint with direct signer"
                    );
                    sleep(Duration::from_millis(100)).await;
                }
            }
        }

        tracing::warn!(
            ?checkpoint,
            retries = signer_retries,
            "Error signing checkpoint with direct signer after all retries, falling back to singleton signer"
        );

        // Now try the singleton signer as a last resort
        Ok(self
            .unless_reorg(self.singleton_signer.sign(checkpoint))
            .await?)
    }

    async fn sign_and_submit_checkpoint(
        &self,
        checkpoint: CheckpointWithMessageId,
    ) -> ChainResult<bool> {
        let start = Instant::now();
        let existing = self
            .unless_reorg(self.checkpoint_syncer.fetch_checkpoint(checkpoint.index))
            .await?;
        tracing::trace!(
            elapsed=?start.elapsed(),
            "Fetched checkpoint from checkpoint storage",
        );

        if let Some(existing) = existing.as_ref() {
            let existing_signer = existing.recover()?;
            let signer = self.signer.eth_address();
            if existing_signer == signer && existing.value == checkpoint {
                debug!(index = checkpoint.index, "Checkpoint already submitted");
                return Ok(false);
            } else if existing_signer == signer
                && existing.value.index == checkpoint.index
                && existing.value.mailbox_domain == checkpoint.mailbox_domain
                && existing.value.merkle_tree_hook_address == checkpoint.merkle_tree_hook_address
            {
                // A restart can replay a different finalized history without a restored
                // frontier. Never sign a second value for an
                // index we already signed, even if current RPCs agree with that value.
                self.reorg_halt.send_replace(true);
                self.readiness.mark_operation_blocked("checkpoint_reorg");
                let reorg_event = ReorgEvent::new(
                    existing.value.root,
                    checkpoint.root,
                    checkpoint.index,
                    chrono::Utc::now().timestamp() as u64,
                    self.reorg_period.clone(),
                );
                error!(
                    existing_checkpoint = ?existing.value,
                    proposed_checkpoint = ?checkpoint,
                    "Refusing to overwrite a conflicting checkpoint signed by this validator"
                );
                self.persist_reorg_guard(&reorg_event).await;
                panic!(
                    "Conflicting checkpoint already signed by this validator; publication halted"
                );
            } else {
                warn!(
                    index = checkpoint.index,
                    existing_checkpoint = ?existing.value,
                    existing_signer = ?existing_signer,
                    new_checkpoint = ?checkpoint,
                    new_signer = ?signer,
                    "Checkpoint already submitted, but with different values, overwriting"
                );
            }
        }

        let start = Instant::now();
        let signed_checkpoint = self.sign_checkpoint(checkpoint).await?;
        tracing::trace!(
            elapsed=?start.elapsed(),
            "Signed checkpoint",
        );

        let start = Instant::now();
        self.unless_reorg(self.checkpoint_syncer.write_checkpoint(&signed_checkpoint))
            .await?;
        tracing::trace!(
            elapsed=?start.elapsed(),
            "Stored checkpoint",
        );

        Ok(true)
    }

    /// Publishes availability only after the highest checkpoint itself is durable.
    async fn publish_latest_checkpoint_index(self: &Arc<Self>, index: u32) {
        call_and_retry_indefinitely(|| {
            let self_clone = self.clone();
            Box::pin(async move {
                let start = Instant::now();
                let result = self_clone
                    .unless_reorg(async {
                        let _guard = self_clone.latest_index_lock.lock().await;
                        self_clone
                            .checkpoint_syncer
                            .update_latest_index(index)
                            .await
                    })
                    .await;
                match result {
                    Ok(()) => self_clone
                        .readiness
                        .mark_operation_ready("checkpoint_latest_index"),
                    Err(error) => {
                        let snapshot = self_clone
                            .readiness
                            .mark_operation_blocked("checkpoint_latest_index");
                        warn!(
                            operation = "checkpoint_latest_index",
                            consecutive_failures = snapshot.consecutive_failures,
                            failure_duration_ms = snapshot.failure_duration_ms,
                            signing_blocked = snapshot.signing_blocked,
                            "Validator latest checkpoint index update is blocked"
                        );
                        return Err(error.into());
                    }
                }
                tracing::trace!(
                    elapsed=?start.elapsed(),
                    "Updated latest index",
                );
                Ok(())
            })
        })
        .await;
    }

    /// Signs and submits any previously unsubmitted checkpoints.
    async fn sign_and_submit_checkpoints<I>(&self, checkpoints: I)
    where
        I: IntoIterator<Item = CheckpointWithMessageId>,
        I::IntoIter: DoubleEndedIterator + ExactSizeIterator,
    {
        self.submit_checkpoints(checkpoints, true).await;
    }

    /// Historical publication must not race the live writer's latest-index update.
    async fn submit_checkpoints<I>(&self, checkpoints: I, publish_latest: bool)
    where
        I: IntoIterator<Item = CheckpointWithMessageId>,
        I::IntoIter: DoubleEndedIterator + ExactSizeIterator,
    {
        // Reconstruct compact queue entries only as their signing chunk is consumed.
        // The input is ordered by index, so reversing starts with the highest index.
        let mut checkpoints = checkpoints.into_iter().rev().peekable();
        let mut latest_index_to_publish = match checkpoints.peek() {
            Some(c) => publish_latest.then_some(c.index),
            None => return,
        };

        let arc_self = Arc::new(self.clone());

        while checkpoints.len() > 0 {
            let start = Instant::now();

            // Take a chunk of checkpoints, starting with the highest index.
            // This speeds up processing historic checkpoints (those before the validator is spun up),
            // since those are the most likely to make messages become processable.
            // A side effect is that new checkpoints will also be submitted in reverse order.

            // Keep bounded chunks so a storage/signing burst is paced before the next chunk.
            let chunk_len = checkpoints.len().min(self.max_sign_concurrency);
            let chunk = checkpoints.by_ref().take(self.max_sign_concurrency);
            let futures = chunk.map(|checkpoint| {
                let self_clone = arc_self.clone();
                // The first popped checkpoint alone owns publication, even if a caller
                // supplied the same maximum index more than once.
                let latest_index = latest_index_to_publish.take();
                async move {
                    let operation = format!("checkpoint_submission[{}]", checkpoint.index);
                    let wrote_checkpoint = call_and_retry_indefinitely(|| {
                        let self_clone = self_clone.clone();
                        let operation = operation.clone();
                        Box::pin(async move {
                            let start = Instant::now();
                            let checkpoint_index = checkpoint.index;
                            let result = self_clone.sign_and_submit_checkpoint(checkpoint).await;
                            let wrote_checkpoint = match result {
                                Ok(wrote_checkpoint) => {
                                    self_clone.readiness.mark_operation_ready(&operation);
                                    wrote_checkpoint
                                }
                                Err(error) => {
                                    let snapshot =
                                        self_clone.readiness.mark_operation_blocked(&operation);
                                    warn!(
                                        operation,
                                        consecutive_failures = snapshot.consecutive_failures,
                                        failure_duration_ms = snapshot.failure_duration_ms,
                                        signing_blocked = snapshot.signing_blocked,
                                        "Validator checkpoint submission is blocked"
                                    );
                                    return Err(error);
                                }
                            };
                            tracing::trace!(
                                index = checkpoint_index,
                                wrote_checkpoint,
                                elapsed=?start.elapsed(),
                                "Processed checkpoint",
                            );
                            Ok(wrote_checkpoint)
                        })
                    })
                    .await;
                    // Count each checkpoint once, after a successful write or confirmation
                    // that the matching checkpoint already exists, never on failed attempts.
                    if self_clone.historical_publication {
                        self_clone.metrics.backfill_merkle_tree_leaf_count.inc();
                    }
                    // Lower checkpoints may still be retrying. The latest index is an upper
                    // bound, not a claim that every historical checkpoint has been uploaded.
                    if let Some(index) = latest_index {
                        self_clone.publish_latest_checkpoint_index(index).await;
                    }
                    wrote_checkpoint
                }
            });

            let wrote_checkpoint = join_all(futures).await.into_iter().any(|wrote| wrote);

            if wrote_checkpoint {
                tracing::info!(
                    elapsed=?start.elapsed(),
                    chunk_len,
                    remaining_checkpoints = checkpoints.len(),
                    "Signed and submitted checkpoint chunk",
                );
            } else {
                tracing::trace!(
                    elapsed=?start.elapsed(),
                    chunk_len,
                    remaining_checkpoints = checkpoints.len(),
                    "Checkpoint chunk already existed",
                );
            }

            // Pace storage/signing bursts between chunks without delaying the latest-index
            // update, throttling all-existing backfills, or adding a final-chunk tail.
            if wrote_checkpoint && checkpoints.len() > 0 {
                sleep(CHECKPOINT_SUBMISSION_CHUNK_INTERVAL).await;
            }
        }
    }
}

// Reconstruction is CPU-bound and reads RocksDB synchronously. Yield so socket
// heartbeats and metrics scrapes can run while millions of cached leaves replay.
async fn yield_during_merkle_replay(count: usize) {
    if count > 0 && count.is_multiple_of(MERKLE_REPLAY_YIELD_INTERVAL) {
        tokio::task::yield_now().await;
    }
}

/// Returns whether the tree exceeds the checkpoint.
fn tree_exceeds_checkpoint(checkpoint: &Checkpoint, tree: &IncrementalMerkle) -> bool {
    // tree.index() will panic if the tree is empty, so we use tree.count() instead
    // and convert the correctness_checkpoint.index to a count by adding 1.
    checkpoint.index.saturating_add(1) < tree.count() as u32
}

#[derive(Clone)]
pub(crate) struct ValidatorSubmitterMetrics {
    checkpoint_reads: IntCounter,
    merkle_tree_leaf_count: IntGauge,
    historical_reconstruction_leaf_count: IntGauge,
    backfill_merkle_tree_leaf_count: IntGauge,
    latest_checkpoint_observed: IntGauge,
    latest_checkpoint_processed: IntGauge,
    backfill_complete: IntGauge,
    reached_initial_consistency: IntGauge,
}

impl ValidatorSubmitterMetrics {
    pub fn new(metrics: &CoreMetrics, mailbox_chain: &HyperlaneDomain) -> Self {
        let chain_name = mailbox_chain.name();
        Self {
            checkpoint_reads: metrics
                .new_int_counter(
                    "validator_checkpoint_reads_total",
                    "Checkpoint verification read attempts, including failed and timed-out endpoints",
                    &["chain"],
                )
                .expect("Failed to register validator checkpoint read counter")
                .with_label_values(&[chain_name]),
            merkle_tree_leaf_count: metrics
                .validator_merkle_tree_leaf_count()
                .with_label_values(&[chain_name, "verification"]),
            historical_reconstruction_leaf_count: metrics
                .validator_merkle_tree_leaf_count()
                .with_label_values(&[chain_name, "historical_reconstruction"]),
            backfill_merkle_tree_leaf_count: metrics
                .validator_merkle_tree_leaf_count()
                .with_label_values(&[chain_name, "historical_publication"]),
            latest_checkpoint_observed: metrics
                .latest_checkpoint()
                .with_label_values(&["validator_observed", chain_name]),
            latest_checkpoint_processed: metrics
                .latest_checkpoint()
                .with_label_values(&["validator_processed", chain_name]),
            backfill_complete: metrics.backfill_complete().with_label_values(&[chain_name]),
            reached_initial_consistency: metrics
                .reached_initial_consistency()
                .with_label_values(&[chain_name]),
        }
    }

    fn set_latest_checkpoint_observed(&self, checkpoint: &CheckpointAtBlock) {
        let prev_checkpoint_index = self.latest_checkpoint_observed.get();

        if prev_checkpoint_index > checkpoint.index as i64 {
            tracing::warn!(
                ?checkpoint,
                prev_checkpoint_index,
                checkpoint_index=checkpoint.index, "Observed a checkpoint with index that is lower than previous checkpoint. Did a reorg occur?");
        }
        self.latest_checkpoint_observed.set(checkpoint.index as i64);
    }
}

#[cfg(test)]
mod tests;
