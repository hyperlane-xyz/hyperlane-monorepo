use std::{
    fmt::Debug,
    sync::{
        atomic::{AtomicBool, AtomicUsize, Ordering},
        Arc,
    },
    time::Duration,
};

use async_trait::async_trait;
use eyre::Result;
use prometheus::Registry;
use tokio::sync::{mpsc, oneshot};

use hyperlane_base::tests::mock_hyperlane_db::MockHyperlaneDb as MockDb;
use hyperlane_core::{
    test_utils::dummy_domain, HyperlaneChain, HyperlaneContract, HyperlaneDomain,
    HyperlaneProvider, MerkleTreeHook, MerkleTreeInsertion, ReorgEvent, ReorgEventResponse,
    SignedAnnouncement, SignedCheckpointWithMessageId, H160, H256,
};

use super::*;
use crate::server::ValidatorReadinessState;

mockall::mock! {
    pub MerkleTreeHook {}

    impl Debug for MerkleTreeHook {
        fn fmt<'a>(&self, f: &mut std::fmt::Formatter<'a>) -> std::fmt::Result;
    }

    impl HyperlaneChain for MerkleTreeHook {
        fn domain(&self) -> &HyperlaneDomain;
        fn provider(&self) -> Box<dyn HyperlaneProvider>;
    }

    impl HyperlaneContract for MerkleTreeHook {
        fn address(&self) -> H256;
    }

    #[async_trait]
    impl MerkleTreeHook for MerkleTreeHook {
        async fn tree(&self, reorg_period: &ReorgPeriod) -> ChainResult<IncrementalMerkleAtBlock>;
        async fn count(&self, reorg_period: &ReorgPeriod) -> ChainResult<u32>;
        async fn latest_checkpoint(&self, reorg_period: &ReorgPeriod) -> ChainResult<CheckpointAtBlock>;
        async fn latest_checkpoint_at_block(&self, height: u64) -> ChainResult<CheckpointAtBlock>;
    }
}

mockall::mock! {
    pub CheckpointSyncer {}

    impl Debug for CheckpointSyncer {
        fn fmt<'a>(&self, f: &mut std::fmt::Formatter<'a>) -> std::fmt::Result;
    }

    #[async_trait]
    impl CheckpointSyncer for CheckpointSyncer {
        async fn read_merkle_snapshot(&self) -> Result<Option<MerkleTreeSnapshot>>;
        async fn write_merkle_snapshot(&self, snapshot: &MerkleTreeSnapshot) -> Result<()>;
        async fn latest_index(&self) -> Result<Option<u32>>;
        async fn has_checkpoint_objects(&self) -> Result<bool>;
        async fn write_latest_index(&self, index: u32) -> Result<()>;
        async fn update_latest_index(&self, index: u32) -> Result<()>;
        async fn fetch_checkpoint(&self, index: u32) -> Result<Option<SignedCheckpointWithMessageId>>;
        async fn write_checkpoint(
            &self,
            signed_checkpoint: &SignedCheckpointWithMessageId,
        ) -> Result<()>;
        async fn write_metadata(&self, metadata: &str) -> Result<()>;
        async fn write_announcement(&self, signed_announcement: &SignedAnnouncement) -> Result<()>;
        fn announcement_location(&self) -> String;
        async fn write_reorg_status(&self, reorg_event: &ReorgEvent) -> Result<()>;
        async fn reorg_status(&self) -> Result<ReorgEventResponse>;
    }
}

mockall::mock! {
    pub ReorgReporter {}

    impl Debug for ReorgReporter {
        fn fmt<'a>(&self, f: &mut std::fmt::Formatter<'a>) -> std::fmt::Result;
    }

    #[async_trait]
    impl ReorgReporter for ReorgReporter {
        async fn report_at_block(&self, block_height: u64);
        async fn report_with_reorg_period(&self, reorg_period: &ReorgPeriod);
    }
}

fn dummy_metrics() -> ValidatorSubmitterMetrics {
    let origin_domain = dummy_domain(0, "dummy_origin_domain");
    let core_metrics = CoreMetrics::new("dummy_relayer", 37582, Registry::new()).unwrap();
    ValidatorSubmitterMetrics::new(&core_metrics, &origin_domain)
}

fn dummy_singleton_handle() -> SingletonSignerHandle {
    SingletonSignerHandle::new(H160::from_low_u64_be(0), mpsc::unbounded_channel().0)
}

fn dummy_readiness() -> Arc<ValidatorReadiness> {
    Arc::new(ValidatorReadiness::default())
}

fn dummy_submitter(interval: Duration) -> ValidatorSubmitter {
    let signer: Signers = ethers::signers::LocalWallet::new(&mut rand::thread_rng()).into();
    ValidatorSubmitter::new(
        interval,
        ReorgPeriod::from_blocks(1),
        Arc::new(MockMerkleTreeHook::new()),
        dummy_singleton_handle(),
        signer,
        Arc::new(MockCheckpointSyncer::new()),
        Arc::new(MockDb::new()),
        dummy_metrics(),
        1,
        Some(Arc::new(MockReorgReporter::new())),
        dummy_readiness(),
    )
}

#[tokio::test(start_paused = true)]
async fn new_websocket_insertions_verify_and_sign_before_the_poll_interval() {
    for consensus in [
        None,
        Some(CheckpointConsensus::Quorum),
        Some(CheckpointConsensus::Majority),
    ] {
        let available = Arc::new(AtomicUsize::new(1));
        let signed = Arc::new(std::sync::Mutex::new(Vec::new()));
        let wake = Arc::new(Notify::new());
        let reads = Arc::new(AtomicUsize::new(0));
        let mut submitter = consensus_test_submitter(available.clone(), signed.clone())
            .with_checkpoint_wake(Some(wake.clone()));
        submitter.interval = Duration::from_secs(5);
        let checkpoint_reads = submitter.metrics.checkpoint_reads.clone();
        submitter.max_sign_concurrency = 5;
        let endpoints = if consensus.is_some() { 3 } else { 1 };
        let mut hooks: Vec<Arc<dyn MerkleTreeHook>> = Vec::new();
        for _ in 0..endpoints {
            let indexed = available.clone();
            let observed = reads.clone();
            let checkpoints = consensus_checkpoints(6);
            let mut hook = MockMerkleTreeHook::new();
            hook.expect_domain().return_const(dummy_domain(0, "test"));
            hook.expect_address().return_const(H256::zero());
            hook.expect_latest_checkpoint().returning(move |period| {
                assert_eq!(period, &ReorgPeriod::from_blocks(1));
                observed.fetch_add(1, Ordering::SeqCst);
                Ok(checkpoints[indexed.load(Ordering::SeqCst) - 1].clone())
            });
            hooks.push(Arc::new(hook));
        }
        let task = match consensus {
            Some(policy) => {
                let reader = Arc::new(CheckpointReader::new(policy, hooks).unwrap());
                tokio::spawn(start_consensus_submitter(submitter, reader))
            }
            None => {
                submitter.merkle_tree_hook = hooks.pop().unwrap();
                tokio::spawn(submitter.checkpoint_submitter(IncrementalMerkle::default(), None))
            }
        };
        let started = tokio::time::Instant::now();
        for count in [1, 2, 6] {
            available.store(count, Ordering::SeqCst);
            // A burst is coalesced into one verification of the latest frontier.
            for _ in 0..100 {
                wake.notify_one();
            }
            for _ in 0..200 {
                tokio::task::yield_now().await;
                if signed.lock().unwrap().len() == count {
                    break;
                }
            }
            let mut indices = signed.lock().unwrap().clone();
            indices.sort_unstable();
            assert_eq!(
                indices,
                (0..count as u32).collect::<Vec<_>>(),
                "{consensus:?}"
            );
            assert_eq!(started.elapsed(), Duration::ZERO);
        }
        assert_eq!(reads.load(Ordering::SeqCst), 3 * endpoints);
        assert_eq!(
            checkpoint_reads.get(),
            u64::try_from(reads.load(Ordering::SeqCst)).expect("read count")
        );
        task.abort();
        assert!(task.await.unwrap_err().is_cancelled());
    }
}

#[tokio::test(start_paused = true)]
async fn websocket_insertion_received_during_rpc_wakes_the_next_round() {
    for consensus in [false, true] {
        let available = Arc::new(AtomicUsize::new(1));
        let wake = Arc::new(Notify::new());
        let signed = Arc::new(std::sync::Mutex::new(Vec::new()));
        let mut submitter = consensus_test_submitter(available.clone(), signed.clone())
            .with_checkpoint_wake(Some(wake.clone()));
        submitter.interval = Duration::from_secs(5);
        let reads = Arc::new(AtomicUsize::new(0));
        let observed = reads.clone();
        let checkpoints = consensus_checkpoints(2);
        let mut hook = MockMerkleTreeHook::new();
        hook.expect_domain().return_const(dummy_domain(0, "test"));
        hook.expect_address().return_const(H256::zero());
        hook.expect_latest_checkpoint().returning(move |_| {
            let call = observed.fetch_add(1, Ordering::SeqCst);
            if call == 0 {
                // The request already sampled index 0 when another insertion arrived.
                available.store(2, Ordering::SeqCst);
                wake.notify_one();
            }
            Ok(checkpoints[call.min(1)].clone())
        });
        let started = tokio::time::Instant::now();
        let task = if consensus {
            let reader = Arc::new(
                CheckpointReader::new(CheckpointConsensus::Majority, vec![Arc::new(hook)]).unwrap(),
            );
            tokio::spawn(start_consensus_submitter(submitter, reader))
        } else {
            submitter.merkle_tree_hook = Arc::new(hook);
            tokio::spawn(submitter.checkpoint_submitter(IncrementalMerkle::default(), None))
        };
        for _ in 0..200 {
            tokio::task::yield_now().await;
            if signed.lock().unwrap().contains(&1) {
                break;
            }
        }
        assert!(signed.lock().unwrap().contains(&1));
        assert_eq!(reads.load(Ordering::SeqCst), 2);
        assert_eq!(started.elapsed(), Duration::ZERO);
        task.abort();
        assert!(task.await.unwrap_err().is_cancelled());
    }
}

#[tokio::test(start_paused = true)]
async fn stale_rpc_checkpoint_retries_back_off_and_reset_after_progress() {
    for (consensus, interval) in [
        (false, Duration::from_secs(5)),
        (true, Duration::from_secs(5)),
        (false, Duration::from_millis(250)),
        (true, Duration::from_millis(250)),
    ] {
        let signed = Arc::new(std::sync::Mutex::new(Vec::new()));
        let wake = Arc::new(Notify::new());
        let mut submitter = consensus_test_submitter(Arc::new(AtomicUsize::new(3)), signed.clone())
            .with_checkpoint_wake(Some(wake.clone()));
        submitter.interval = interval;
        let checkpoint_reads = submitter.metrics.checkpoint_reads.clone();
        let reads = Arc::new(AtomicUsize::new(0));
        let observed = reads.clone();
        let rpc_index = Arc::new(AtomicUsize::new(0));
        let frontier = rpc_index.clone();
        let checkpoints = consensus_checkpoints(3);
        let mut hook = MockMerkleTreeHook::new();
        hook.expect_domain().return_const(dummy_domain(0, "test"));
        hook.expect_address().return_const(H256::zero());
        hook.expect_latest_checkpoint().returning(move |_| {
            observed.fetch_add(1, Ordering::SeqCst);
            Ok(checkpoints[frontier.load(Ordering::SeqCst)].clone())
        });
        let task = if consensus {
            let reader = Arc::new(
                CheckpointReader::new(CheckpointConsensus::Majority, vec![Arc::new(hook)])
                    .expect("test fixture"),
            );
            tokio::spawn(start_consensus_submitter(submitter, reader))
        } else {
            submitter.merkle_tree_hook = Arc::new(hook);
            tokio::spawn(submitter.checkpoint_submitter(IncrementalMerkle::default(), None))
        };
        for _ in 0..200 {
            tokio::task::yield_now().await;
        }
        assert_eq!(*signed.lock().expect("test fixture"), vec![0]);
        let mut expected_reads = 2;
        assert_eq!(reads.load(Ordering::SeqCst), expected_reads);
        for millis in [500, 1_000, 2_000, 4_000, 5_000, 5_000] {
            // Notifications cannot bypass backoff, even after reaching its cap.
            for _ in 0..100 {
                wake.notify_one();
                tokio::task::yield_now().await;
            }
            let delay = Duration::from_millis(millis).min(interval);
            tokio::time::advance(delay.saturating_sub(Duration::from_millis(1))).await;
            tokio::task::yield_now().await;
            assert_eq!(reads.load(Ordering::SeqCst), expected_reads);
            tokio::time::advance(Duration::from_millis(1)).await;
            for _ in 0..200 {
                tokio::task::yield_now().await;
            }
            expected_reads = expected_reads.saturating_add(1);
            assert_eq!(reads.load(Ordering::SeqCst), expected_reads);
        }

        // Advancing one checkpoint resets the backoff for the remaining leaf.
        rpc_index.store(1, Ordering::SeqCst);
        tokio::time::advance(interval).await;
        for _ in 0..200 {
            tokio::task::yield_now().await;
        }
        assert_eq!(*signed.lock().expect("test fixture"), vec![0, 1]);
        expected_reads = expected_reads.saturating_add(2);
        assert_eq!(reads.load(Ordering::SeqCst), expected_reads);
        rpc_index.store(2, Ordering::SeqCst);
        let first_retry = CHECKPOINT_LAG_RETRY_INTERVAL.min(interval);
        tokio::time::advance(first_retry.saturating_sub(Duration::from_millis(1))).await;
        tokio::task::yield_now().await;
        assert_eq!(reads.load(Ordering::SeqCst), expected_reads);
        tokio::time::advance(Duration::from_millis(1)).await;
        for _ in 0..200 {
            tokio::task::yield_now().await;
        }
        assert_eq!(*signed.lock().expect("test fixture"), vec![0, 1, 2]);
        assert_eq!(
            reads.load(Ordering::SeqCst),
            expected_reads.saturating_add(1)
        );
        assert_eq!(
            checkpoint_reads.get(),
            u64::try_from(expected_reads.saturating_add(1)).expect("read count")
        );
        task.abort();
        assert!(task.await.expect_err("cancelled task").is_cancelled());
    }
}

#[tokio::test(start_paused = true)]
async fn immediate_websocket_verification_preserves_agreement_and_failure_backoff() {
    for invalid in ["root", "domain", "hook", "split", "errors"] {
        let available = Arc::new(AtomicUsize::new(1));
        let signed = Arc::new(std::sync::Mutex::new(Vec::new()));
        let wake = Arc::new(Notify::new());
        let reads = Arc::new(AtomicUsize::new(0));
        let recovered = Arc::new(AtomicBool::new(false));
        let mut submitter = consensus_test_submitter(available.clone(), signed.clone())
            .with_checkpoint_wake(Some(wake.clone()));
        submitter.interval = Duration::from_secs(5);
        let checkpoint_reads = submitter.metrics.checkpoint_reads.clone();
        let mut hooks: Vec<Arc<dyn MerkleTreeHook>> = Vec::new();
        for endpoint in 0..3 {
            let observed = reads.clone();
            let recovered = recovered.clone();
            let indexed = available.clone();
            let checkpoints = consensus_checkpoints(3);
            let mut hook = MockMerkleTreeHook::new();
            hook.expect_latest_checkpoint().returning(move |period| {
                assert_eq!(period, &ReorgPeriod::from_blocks(1));
                observed.fetch_add(1, Ordering::SeqCst);
                let mut checkpoint = checkpoints[indexed.load(Ordering::SeqCst) - 1].clone();
                if !recovered.load(Ordering::SeqCst) {
                    match invalid {
                        "root" => checkpoint.checkpoint.root = H256::repeat_byte(99),
                        "domain" => checkpoint.checkpoint.mailbox_domain = 999,
                        "hook" => {
                            checkpoint.checkpoint.merkle_tree_hook_address = H256::repeat_byte(99)
                        }
                        "split" if endpoint > 0 => {
                            checkpoint.checkpoint.root = H256::from_low_u64_be(endpoint);
                        }
                        "errors" if endpoint > 0 => {
                            return Err(hyperlane_core::ChainCommunicationError::from_other_str(
                                "rate limited",
                            ));
                        }
                        _ => {}
                    }
                }
                Ok(checkpoint)
            });
            hooks.push(Arc::new(hook));
        }
        let reader = Arc::new(CheckpointReader::new(CheckpointConsensus::Majority, hooks).unwrap());
        let task = tokio::spawn(start_consensus_submitter(submitter, reader));
        let started = tokio::time::Instant::now();
        for _ in 0..100 {
            tokio::task::yield_now().await;
        }
        assert_eq!(reads.load(Ordering::SeqCst), 3, "{invalid}");
        assert!(signed.lock().unwrap().is_empty(), "{invalid}");

        // Even real new insertions cannot bypass a failed verification's backoff.
        available.store(2, Ordering::SeqCst);
        recovered.store(true, Ordering::SeqCst);
        for _ in 0..100 {
            wake.notify_one();
            tokio::task::yield_now().await;
        }
        assert_eq!(reads.load(Ordering::SeqCst), 3, "{invalid}");
        assert!(signed.lock().unwrap().is_empty(), "{invalid}");
        assert_eq!(started.elapsed(), Duration::ZERO);
        tokio::time::advance(Duration::from_secs(5)).await;
        for _ in 0..200 {
            tokio::task::yield_now().await;
            if signed.lock().unwrap().contains(&1) {
                break;
            }
        }
        assert!(signed.lock().unwrap().contains(&1), "{invalid}");
        assert_eq!(reads.load(Ordering::SeqCst), 6, "{invalid}");

        // Successful verification clears backoff for subsequent new insertions.
        available.store(3, Ordering::SeqCst);
        wake.notify_one();
        for _ in 0..200 {
            tokio::task::yield_now().await;
            if signed.lock().unwrap().contains(&2) {
                break;
            }
        }
        assert!(signed.lock().unwrap().contains(&2), "{invalid}");
        assert_eq!(reads.load(Ordering::SeqCst), 9, "{invalid}");
        assert_eq!(started.elapsed(), Duration::from_secs(5));
        assert_eq!(
            checkpoint_reads.get(),
            u64::try_from(reads.load(Ordering::SeqCst)).expect("read count")
        );
        task.abort();
        assert!(task.await.unwrap_err().is_cancelled());
    }
}

#[test]
#[should_panic(expected = "maxSignConcurrency must be greater than zero")]
fn validator_submitter_rejects_zero_sign_concurrency() {
    let signer: Signers = ethers::signers::LocalWallet::new(&mut rand::thread_rng()).into();
    ValidatorSubmitter::new(
        Duration::from_secs(1),
        ReorgPeriod::from_blocks(1),
        Arc::new(MockMerkleTreeHook::new()),
        dummy_singleton_handle(),
        signer,
        Arc::new(MockCheckpointSyncer::new()),
        Arc::new(MockDb::new()),
        dummy_metrics(),
        0,
        Some(Arc::new(MockReorgReporter::new())),
        dummy_readiness(),
    );
}

fn submission_test_submitter(
    syncer: MockCheckpointSyncer,
    readiness: Arc<ValidatorReadiness>,
) -> ValidatorSubmitter {
    let signer: Signers = ethers::signers::LocalWallet::new(&mut rand::thread_rng()).into();
    ValidatorSubmitter::new(
        Duration::from_secs(1),
        ReorgPeriod::from_blocks(1),
        Arc::new(MockMerkleTreeHook::new()),
        dummy_singleton_handle(),
        signer,
        Arc::new(syncer),
        Arc::new(MockDb::new()),
        dummy_metrics(),
        2,
        Some(Arc::new(MockReorgReporter::new())),
        readiness,
    )
}

fn submission_checkpoint(index: u32) -> CheckpointWithMessageId {
    CheckpointWithMessageId {
        checkpoint: Checkpoint {
            root: H256::zero(),
            merkle_tree_hook_address: H256::zero(),
            mailbox_domain: 0,
            index,
        },
        message_id: H256::zero(),
    }
}

#[test]
fn compact_checkpoint_queue_entry_layout() {
    let full = std::mem::size_of::<CheckpointWithMessageId>();
    let compact = std::mem::size_of::<QueuedCheckpoint>();
    println!("checkpoint queue logical entry bytes: {full} -> {compact}");
    assert!(compact < full);
}

#[tokio::test(start_paused = true)]
async fn compact_queue_replays_exact_checkpoints_only_after_final_insertion() {
    let namespace = Checkpoint {
        root: H256::zero(),
        merkle_tree_hook_address: H256::from_low_u64_be(123),
        mailbox_domain: 17,
        index: 0,
    };
    let mut tree = IncrementalMerkle::default();
    let expected: Vec<_> = (0..5)
        .map(|index| {
            let message_id = H256::from_low_u64_be(u64::from(index) + 1);
            tree.ingest(message_id);
            CheckpointWithMessageId {
                checkpoint: Checkpoint {
                    root: tree.root(),
                    index,
                    ..namespace
                },
                message_id,
            }
        })
        .collect();
    let final_read = Arc::new(AtomicBool::new(false));
    let mut db = MockDb::new();
    db.expect_retrieve_merkle_tree_insertion_by_leaf_index()
        .times(5)
        .returning({
            let expected = expected.clone();
            let final_read = Arc::clone(&final_read);
            move |index| {
                let index = *index;
                if index == 4 {
                    final_read.store(true, Ordering::SeqCst);
                }
                Ok(Some(MerkleTreeInsertion::new(
                    index,
                    expected[index as usize].message_id,
                )))
            }
        });
    let signer: Signers = ethers::signers::LocalWallet::new(&mut rand::thread_rng()).into();
    let signer_address = signer.eth_address();
    let writes = Arc::new(std::sync::Mutex::new(Vec::new()));
    let mut syncer = MockCheckpointSyncer::new();
    syncer.expect_fetch_checkpoint().times(5).returning({
        let final_read = Arc::clone(&final_read);
        move |_| {
            assert!(final_read.load(Ordering::SeqCst));
            Ok(None)
        }
    });
    syncer.expect_write_checkpoint().times(5).returning({
        let expected = expected.clone();
        let writes = Arc::clone(&writes);
        move |signed| {
            assert_eq!(signed.value, expected[signed.value.index as usize]);
            assert_eq!(signed.recover().unwrap(), signer_address);
            writes.lock().unwrap().push(signed.value.index);
            Ok(())
        }
    });
    syncer
        .expect_update_latest_index()
        .with(mockall::predicate::eq(4))
        .once()
        .returning(|_| Ok(()));
    let mut hook = MockMerkleTreeHook::new();
    hook.expect_address()
        .return_const(namespace.merkle_tree_hook_address);
    hook.expect_domain()
        .return_const(dummy_domain(17, "queue_domain"));
    let submitter = ValidatorSubmitter::new(
        Duration::from_secs(1),
        ReorgPeriod::from_blocks(1),
        Arc::new(hook),
        dummy_singleton_handle(),
        signer,
        Arc::new(syncer),
        Arc::new(db),
        dummy_metrics(),
        2,
        Some(Arc::new(MockReorgReporter::new())),
        dummy_readiness(),
    );
    submitter
        .submit_checkpoints_until_correctness_checkpoint(
            &mut IncrementalMerkle::default(),
            &CheckpointAtBlock {
                checkpoint: expected[4].checkpoint,
                block_height: Some(1),
            },
        )
        .await;
    // Each chunk completes before the next starts; sibling completion order is unconstrained.
    let writes = writes.lock().unwrap();
    let mut first = writes[..2].to_vec();
    first.sort_unstable();
    let mut second = writes[2..4].to_vec();
    second.sort_unstable();
    assert_eq!(first, vec![3, 4]);
    assert_eq!(second, vec![1, 2]);
    assert_eq!(writes[4], 0);
}

#[tokio::test(start_paused = true)]
async fn compact_queue_materializes_only_the_active_chunk() {
    let materialized = Arc::new(AtomicUsize::new(0));
    let attempts = Arc::new(AtomicUsize::new(0));
    let mut syncer = MockCheckpointSyncer::new();
    syncer.expect_fetch_checkpoint().times(2).returning({
        let attempts = Arc::clone(&attempts);
        move |_| {
            attempts.fetch_add(1, Ordering::SeqCst);
            Err(eyre::eyre!("storage temporarily unavailable"))
        }
    });
    let submitter = submission_test_submitter(syncer, dummy_readiness());
    let task = tokio::spawn({
        let materialized = Arc::clone(&materialized);
        async move {
            submitter
                .sign_and_submit_checkpoints((0..100).map(move |index| {
                    materialized.fetch_add(1, Ordering::SeqCst);
                    QueuedCheckpoint {
                        root: H256::zero(),
                        index,
                        message_id: H256::zero(),
                    }
                    .into_checkpoint(submission_checkpoint(99).checkpoint)
                }))
                .await;
        }
    });
    while attempts.load(Ordering::SeqCst) < 2 {
        tokio::task::yield_now().await;
    }
    assert_eq!(materialized.load(Ordering::SeqCst), 2);
    task.abort();
    assert!(task.await.unwrap_err().is_cancelled());
    assert_eq!(materialized.load(Ordering::SeqCst), 2);
}

#[tokio::test(start_paused = true)]
async fn checkpoint_chunks_preserve_boundaries_and_publication_across_join_all_threshold() {
    for chunk_size in [1, 6, 30, 31, 50] {
        let count = chunk_size * 2 + 1;
        let writes = Arc::new(std::sync::Mutex::new(Vec::new()));
        let mut syncer = MockCheckpointSyncer::new();
        syncer
            .expect_fetch_checkpoint()
            .times(count)
            .returning(|_| Ok(None));
        syncer.expect_write_checkpoint().times(count).returning({
            let writes = Arc::clone(&writes);
            move |checkpoint| {
                writes.lock().unwrap().push(checkpoint.value.index);
                Ok(())
            }
        });
        syncer
            .expect_update_latest_index()
            .with(mockall::predicate::eq((count - 1) as u32))
            .once()
            .returning(|_| Ok(()));
        let mut submitter = submission_test_submitter(syncer, dummy_readiness());
        submitter.max_sign_concurrency = chunk_size;
        let start = tokio::time::Instant::now();
        submitter
            .sign_and_submit_checkpoints((0..count as u32).map(submission_checkpoint))
            .await;
        assert_eq!(start.elapsed(), Duration::from_millis(200));
        let writes = writes.lock().unwrap();
        for (chunk, expected) in writes.chunks(chunk_size).zip(
            (0..count as u32)
                .rev()
                .collect::<Vec<_>>()
                .chunks(chunk_size),
        ) {
            let mut actual = chunk.to_vec();
            actual.sort_unstable();
            let mut expected = expected.to_vec();
            expected.sort_unstable();
            assert_eq!(actual, expected);
        }
    }
}

#[tokio::test(start_paused = true)]
async fn latest_index_waits_for_newest_checkpoint_but_not_older_siblings() {
    for failing_index in [7, 8] {
        let attempts = Arc::new(AtomicUsize::new(0));
        let failures = Arc::new(AtomicUsize::new(0));
        let newest_written = Arc::new(AtomicBool::new(false));
        let published = Arc::new(AtomicBool::new(false));
        let mut syncer = MockCheckpointSyncer::new();
        syncer
            .expect_fetch_checkpoint()
            .times(3)
            .returning(|_| Ok(None));
        syncer.expect_write_checkpoint().times(3).returning({
            let attempts = Arc::clone(&attempts);
            let failures = Arc::clone(&failures);
            let newest_written = Arc::clone(&newest_written);
            move |checkpoint| {
                attempts.fetch_add(1, Ordering::SeqCst);
                if checkpoint.value.index == failing_index
                    && failures.fetch_add(1, Ordering::SeqCst) == 0
                {
                    return Err(eyre::eyre!("transient checkpoint upload failure"));
                }
                if checkpoint.value.index == 8 {
                    newest_written.store(true, Ordering::SeqCst);
                }
                Ok(())
            }
        });
        syncer
            .expect_update_latest_index()
            .with(mockall::predicate::eq(8))
            .once()
            .returning({
                let newest_written = Arc::clone(&newest_written);
                let published = Arc::clone(&published);
                move |_| {
                    assert!(newest_written.load(Ordering::SeqCst));
                    published.store(true, Ordering::SeqCst);
                    Ok(())
                }
            });
        let readiness = dummy_readiness();
        let submitter = submission_test_submitter(syncer, Arc::clone(&readiness));
        let task = tokio::spawn(async move {
            submitter
                .sign_and_submit_checkpoints(vec![
                    submission_checkpoint(7),
                    submission_checkpoint(8),
                ])
                .await;
        });
        while attempts.load(Ordering::SeqCst) < 2 {
            tokio::task::yield_now().await;
        }
        assert_eq!(published.load(Ordering::SeqCst), failing_index == 7);
        assert!(
            !task.is_finished(),
            "the failed sibling must still be retried"
        );
        assert_eq!(
            readiness.snapshot().blocked_operations,
            vec![format!("checkpoint_submission[{failing_index}]")]
        );
        tokio::time::advance(hyperlane_core::rpc_clients::RPC_RETRY_SLEEP_DURATION).await;
        task.await.unwrap();
        assert!(published.load(Ordering::SeqCst));
        assert_eq!(attempts.load(Ordering::SeqCst), 3);
        assert_eq!(readiness.snapshot().state, ValidatorReadinessState::Ready);
    }
}

#[tokio::test(start_paused = true)]
async fn latest_index_retry_does_not_repeat_checkpoint_upload() {
    let updates = Arc::new(AtomicUsize::new(0));
    let mut syncer = MockCheckpointSyncer::new();
    syncer
        .expect_fetch_checkpoint()
        .once()
        .returning(|_| Ok(None));
    syncer
        .expect_write_checkpoint()
        .once()
        .returning(|_| Ok(()));
    syncer
        .expect_update_latest_index()
        .with(mockall::predicate::eq(8))
        .times(2)
        .returning({
            let updates = Arc::clone(&updates);
            move |_| {
                if updates.fetch_add(1, Ordering::SeqCst) == 0 {
                    Err(eyre::eyre!("latest index unavailable"))
                } else {
                    Ok(())
                }
            }
        });
    let readiness = dummy_readiness();
    let submitter = submission_test_submitter(syncer, Arc::clone(&readiness));
    let task = tokio::spawn(async move {
        submitter
            .sign_and_submit_checkpoints(vec![submission_checkpoint(8)])
            .await;
    });
    while updates.load(Ordering::SeqCst) == 0 {
        tokio::task::yield_now().await;
    }
    assert_eq!(
        readiness.snapshot().blocked_operations,
        vec!["checkpoint_latest_index"]
    );
    tokio::time::advance(hyperlane_core::rpc_clients::RPC_RETRY_SLEEP_DURATION).await;
    task.await.unwrap();
    assert_eq!(updates.load(Ordering::SeqCst), 2);
    assert_eq!(readiness.snapshot().state, ValidatorReadinessState::Ready);
}

#[tokio::test(start_paused = true)]
async fn only_first_checkpoint_publishes_batch_maximum() {
    let mut syncer = MockCheckpointSyncer::new();
    syncer
        .expect_fetch_checkpoint()
        .times(3)
        .returning(|_| Ok(None));
    syncer
        .expect_write_checkpoint()
        .times(3)
        .returning(|_| Ok(()));
    syncer
        .expect_update_latest_index()
        .with(mockall::predicate::eq(8))
        .once()
        .returning(|_| Ok(()));
    let submitter = submission_test_submitter(syncer, dummy_readiness());
    submitter
        .sign_and_submit_checkpoints(vec![
            submission_checkpoint(7),
            submission_checkpoint(8),
            submission_checkpoint(8),
        ])
        .await;
}

#[tokio::test(start_paused = true)]
async fn single_checkpoint_chunk_has_no_throttle_tail() {
    let checkpoint = CheckpointWithMessageId {
        checkpoint: Checkpoint {
            root: H256::zero(),
            merkle_tree_hook_address: H256::zero(),
            mailbox_domain: 0,
            index: 7,
        },
        message_id: H256::zero(),
    };

    let mut checkpoint_syncer = MockCheckpointSyncer::new();
    checkpoint_syncer
        .expect_fetch_checkpoint()
        .once()
        .returning(|_| Ok(None));
    checkpoint_syncer
        .expect_write_checkpoint()
        .once()
        .returning(|_| Ok(()));
    checkpoint_syncer
        .expect_update_latest_index()
        .with(mockall::predicate::eq(checkpoint.index))
        .once()
        .returning(|_| Ok(()));

    let signer: Signers = ethers::signers::LocalWallet::new(&mut rand::thread_rng()).into();
    let submitter = ValidatorSubmitter::new(
        Duration::from_secs(1),
        ReorgPeriod::from_blocks(1),
        Arc::new(MockMerkleTreeHook::new()),
        dummy_singleton_handle(),
        signer,
        Arc::new(checkpoint_syncer),
        Arc::new(MockDb::new()),
        dummy_metrics(),
        1,
        Some(Arc::new(MockReorgReporter::new())),
        dummy_readiness(),
    );

    let task = tokio::spawn(async move {
        submitter
            .sign_and_submit_checkpoints(vec![checkpoint])
            .await;
    });
    tokio::task::yield_now().await;
    tokio::time::advance(Duration::from_millis(99)).await;
    tokio::task::yield_now().await;

    assert!(
        task.is_finished(),
        "a final checkpoint chunk must not wait for the 100ms inter-chunk throttle"
    );
    task.await.unwrap();
}

#[tokio::test(start_paused = true)]
async fn checkpoint_submission_failure_blocks_readiness_until_recovery() {
    let checkpoint = CheckpointWithMessageId {
        checkpoint: Checkpoint {
            root: H256::zero(),
            merkle_tree_hook_address: H256::zero(),
            mailbox_domain: 0,
            index: 7,
        },
        message_id: H256::zero(),
    };

    let mut checkpoint_syncer = MockCheckpointSyncer::new();
    checkpoint_syncer
        .expect_fetch_checkpoint()
        .times(2)
        .returning(|_| Ok(None));
    let write_calls = Arc::new(AtomicUsize::new(0));
    checkpoint_syncer
        .expect_write_checkpoint()
        .times(2)
        .returning({
            let write_calls = Arc::clone(&write_calls);
            move |_| {
                if write_calls.fetch_add(1, Ordering::SeqCst) == 0 {
                    Err(eyre::eyre!("storage unavailable"))
                } else {
                    Ok(())
                }
            }
        });
    checkpoint_syncer
        .expect_update_latest_index()
        .with(mockall::predicate::eq(checkpoint.index))
        .once()
        .returning(|_| Ok(()));

    let readiness = Arc::new(ValidatorReadiness::default());
    let signer: Signers = ethers::signers::LocalWallet::new(&mut rand::thread_rng()).into();
    let submitter = ValidatorSubmitter::new(
        Duration::from_secs(1),
        ReorgPeriod::from_blocks(1),
        Arc::new(MockMerkleTreeHook::new()),
        dummy_singleton_handle(),
        signer,
        Arc::new(checkpoint_syncer),
        Arc::new(MockDb::new()),
        dummy_metrics(),
        1,
        Some(Arc::new(MockReorgReporter::new())),
        Arc::clone(&readiness),
    );

    let task = tokio::spawn(async move {
        submitter
            .sign_and_submit_checkpoints(vec![checkpoint])
            .await;
    });
    while write_calls.load(Ordering::SeqCst) == 0 {
        tokio::task::yield_now().await;
    }

    let blocked = readiness.snapshot();
    assert_eq!(blocked.state, ValidatorReadinessState::SigningBlocked);
    assert_eq!(
        blocked.blocked_operations,
        vec!["checkpoint_submission[7]".to_owned()]
    );

    tokio::time::advance(Duration::from_secs(2)).await;
    task.await.expect("checkpoint submission should recover");
    assert_eq!(readiness.snapshot().state, ValidatorReadinessState::Ready);
}

#[tokio::test(start_paused = true)]
async fn missing_merkle_insertion_blocks_readiness_until_indexer_recovers() {
    let insertion = MerkleTreeInsertion::new(0, H256::random());
    let mut expected_tree = IncrementalMerkle::default();
    expected_tree.ingest(insertion.message_id());

    let db_calls = Arc::new(AtomicUsize::new(0));
    let mut db = MockDb::new();
    db.expect_retrieve_merkle_tree_insertion_by_leaf_index()
        .with(mockall::predicate::eq(0))
        .times(2)
        .returning({
            let db_calls = Arc::clone(&db_calls);
            move |_| {
                if db_calls.fetch_add(1, Ordering::SeqCst) == 0 {
                    Ok(None)
                } else {
                    Ok(Some(insertion))
                }
            }
        });

    let domain = dummy_domain(0, "dummy_domain");
    let mut merkle_tree_hook = MockMerkleTreeHook::new();
    merkle_tree_hook.expect_address().returning(H256::zero);
    merkle_tree_hook
        .expect_domain()
        .return_const(domain.clone());

    let mut checkpoint_syncer = MockCheckpointSyncer::new();
    checkpoint_syncer
        .expect_fetch_checkpoint()
        .once()
        .returning(|_| Ok(None));
    checkpoint_syncer
        .expect_write_checkpoint()
        .once()
        .returning(|_| Ok(()));
    checkpoint_syncer
        .expect_update_latest_index()
        .with(mockall::predicate::eq(0))
        .once()
        .returning(|_| Ok(()));

    let readiness = Arc::new(ValidatorReadiness::default());
    let signer: Signers = ethers::signers::LocalWallet::new(&mut rand::thread_rng()).into();
    let submitter = ValidatorSubmitter::new(
        Duration::from_secs(1),
        ReorgPeriod::from_blocks(1),
        Arc::new(merkle_tree_hook),
        dummy_singleton_handle(),
        signer,
        Arc::new(checkpoint_syncer),
        Arc::new(db),
        dummy_metrics(),
        1,
        Some(Arc::new(MockReorgReporter::new())),
        Arc::clone(&readiness),
    );
    let correctness_checkpoint = CheckpointAtBlock {
        checkpoint: Checkpoint {
            root: expected_tree.root(),
            merkle_tree_hook_address: H256::zero(),
            mailbox_domain: domain.id(),
            index: 0,
        },
        block_height: Some(1),
    };

    let task = tokio::spawn(async move {
        submitter
            .submit_checkpoints_until_correctness_checkpoint(
                &mut IncrementalMerkle::default(),
                &correctness_checkpoint,
            )
            .await;
    });
    while db_calls.load(Ordering::SeqCst) == 0 {
        tokio::task::yield_now().await;
    }

    let blocked = readiness.snapshot();
    assert_eq!(blocked.state, ValidatorReadinessState::SigningBlocked);
    assert_eq!(
        blocked.blocked_operations,
        vec!["merkle_tree_insertion[0]".to_owned()]
    );

    tokio::time::advance(Duration::from_millis(100)).await;
    task.await.expect("checkpoint submission should recover");
    assert_eq!(readiness.snapshot().state, ValidatorReadinessState::Ready);
}

#[tokio::test(start_paused = true)]
async fn two_written_chunks_have_one_inter_chunk_throttle() {
    let checkpoints = [7, 8].map(|index| CheckpointWithMessageId {
        checkpoint: Checkpoint {
            root: H256::zero(),
            merkle_tree_hook_address: H256::zero(),
            mailbox_domain: 0,
            index,
        },
        message_id: H256::zero(),
    });

    let mut checkpoint_syncer = MockCheckpointSyncer::new();
    checkpoint_syncer
        .expect_fetch_checkpoint()
        .times(checkpoints.len())
        .returning(|_| Ok(None));
    checkpoint_syncer
        .expect_write_checkpoint()
        .times(checkpoints.len())
        .returning(|_| Ok(()));
    checkpoint_syncer
        .expect_update_latest_index()
        .with(mockall::predicate::eq(checkpoints[1].index))
        .once()
        .returning(|_| Ok(()));

    let signer: Signers = ethers::signers::LocalWallet::new(&mut rand::thread_rng()).into();
    let submitter = ValidatorSubmitter::new(
        Duration::from_secs(1),
        ReorgPeriod::from_blocks(1),
        Arc::new(MockMerkleTreeHook::new()),
        dummy_singleton_handle(),
        signer,
        Arc::new(checkpoint_syncer),
        Arc::new(MockDb::new()),
        dummy_metrics(),
        1,
        Some(Arc::new(MockReorgReporter::new())),
        dummy_readiness(),
    );

    let task = tokio::spawn(async move {
        submitter
            .sign_and_submit_checkpoints(checkpoints.to_vec())
            .await;
    });
    tokio::task::yield_now().await;
    tokio::time::advance(Duration::from_millis(99)).await;
    tokio::task::yield_now().await;

    assert!(
        !task.is_finished(),
        "two written chunks must wait for the 100ms inter-chunk throttle"
    );

    tokio::time::advance(Duration::from_millis(1)).await;
    tokio::task::yield_now().await;

    assert!(
        task.is_finished(),
        "the final written chunk must not add another throttle delay"
    );
    task.await.unwrap();
}

#[tokio::test(start_paused = true)]
async fn all_existing_chunks_skip_inter_chunk_throttle() {
    let checkpoints = [7, 8].map(|index| CheckpointWithMessageId {
        checkpoint: Checkpoint {
            root: H256::zero(),
            merkle_tree_hook_address: H256::zero(),
            mailbox_domain: 0,
            index,
        },
        message_id: H256::zero(),
    });

    let signer: Signers = ethers::signers::LocalWallet::new(&mut rand::thread_rng()).into();
    let signed_checkpoints = [
        signer.sign(checkpoints[0]).await.unwrap(),
        signer.sign(checkpoints[1]).await.unwrap(),
    ];

    let mut checkpoint_syncer = MockCheckpointSyncer::new();
    checkpoint_syncer
        .expect_fetch_checkpoint()
        .times(checkpoints.len())
        .returning(move |index| {
            Ok(signed_checkpoints
                .iter()
                .find(|signed| signed.value.index == index)
                .cloned())
        });
    checkpoint_syncer.expect_write_checkpoint().never();
    checkpoint_syncer
        .expect_update_latest_index()
        .with(mockall::predicate::eq(checkpoints[1].index))
        .once()
        .returning(|_| Ok(()));

    let submitter = ValidatorSubmitter::new(
        Duration::from_secs(1),
        ReorgPeriod::from_blocks(1),
        Arc::new(MockMerkleTreeHook::new()),
        dummy_singleton_handle(),
        signer,
        Arc::new(checkpoint_syncer),
        Arc::new(MockDb::new()),
        dummy_metrics(),
        1,
        Some(Arc::new(MockReorgReporter::new())),
        dummy_readiness(),
    );

    let task = tokio::spawn(async move {
        submitter
            .sign_and_submit_checkpoints(checkpoints.to_vec())
            .await;
    });
    tokio::task::yield_now().await;

    assert!(
        task.is_finished(),
        "all-existing chunks must not wait for the inter-chunk throttle"
    );
    task.await.unwrap();
}

/// Regression test for same-index reorg detection: an unchanged count with a changed root
/// must still go through the normal reorg reporting/panic path.
#[tokio::test(start_paused = true)]
async fn checkpoint_submitter_detects_reorg_when_count_is_unchanged() {
    let expected_reorg_period = 12;

    let mut local_tree = IncrementalMerkle::default();
    local_tree.ingest(H256::from_low_u64_be(1));
    local_tree.ingest(H256::from_low_u64_be(2));
    local_tree.ingest(H256::from_low_u64_be(3));

    let mut onchain_tree = IncrementalMerkle::default();
    onchain_tree.ingest(H256::from_low_u64_be(1));
    onchain_tree.ingest(H256::from_low_u64_be(2));
    onchain_tree.ingest(H256::from_low_u64_be(4));

    assert_eq!(local_tree.count(), onchain_tree.count());
    assert_ne!(local_tree.root(), onchain_tree.root());

    let dummy_domain = dummy_domain(0, "dummy_domain");

    let mut mock_quorum_merkle_tree_hook = MockMerkleTreeHook::new();
    mock_quorum_merkle_tree_hook
        .expect_address()
        .returning(|| H256::from_low_u64_be(0));
    mock_quorum_merkle_tree_hook
        .expect_domain()
        .return_const(dummy_domain.clone());

    let onchain_checkpoint = CheckpointAtBlock {
        checkpoint: Checkpoint {
            root: onchain_tree.root(),
            index: onchain_tree.index(),
            merkle_tree_hook_address: H256::from_low_u64_be(0),
            mailbox_domain: dummy_domain.id(),
        },
        block_height: Some(42),
    };
    let quorum_checkpoint = onchain_checkpoint.clone();
    mock_quorum_merkle_tree_hook
        .expect_latest_checkpoint()
        .once()
        .returning(move |_| Ok(quorum_checkpoint.clone()));

    let unix_timestamp = chrono::Utc::now().timestamp() as u64;
    let mut mock_checkpoint_syncer = MockCheckpointSyncer::new();
    let expected_local_tree = local_tree.clone();
    let expected_onchain_tree = onchain_tree.clone();
    mock_checkpoint_syncer
        .expect_write_reorg_status()
        .once()
        .returning(move |reorg_event| {
            reorg_event_is_correct(
                reorg_event,
                &expected_local_tree,
                &expected_onchain_tree,
                unix_timestamp,
                ReorgPeriod::from_blocks(expected_reorg_period),
            );
            Ok(())
        });

    let mut mock_reorg_reporter = MockReorgReporter::new();
    mock_reorg_reporter
        .expect_report_at_block()
        .with(mockall::predicate::eq(42))
        .once()
        .return_once(|_| {});

    let signer: Signers = ethers::signers::LocalWallet::new(&mut rand::thread_rng()).into();
    let submitter = ValidatorSubmitter::new(
        Duration::from_secs(1),
        ReorgPeriod::from_blocks(expected_reorg_period),
        Arc::new(mock_quorum_merkle_tree_hook),
        dummy_singleton_handle(),
        signer,
        Arc::new(mock_checkpoint_syncer),
        Arc::new(MockDb::new()),
        dummy_metrics(),
        1,
        Some(Arc::new(mock_reorg_reporter)),
        dummy_readiness(),
    );

    let task = tokio::spawn(async move {
        submitter.checkpoint_submitter(local_tree, None).await;
    });
    tokio::task::yield_now().await;

    assert!(
        task.is_finished(),
        "unchanged-count root mismatch should panic in the first loop"
    );
    let result = task.await;
    assert!(result.unwrap_err().is_panic());
}

/// The safety audit checks the configured hook even with an unchanged tree.
/// Unexpected count reads or extra provider calls fail the mock.
#[tokio::test(start_paused = true)]
async fn rpc_indexed_validator_audits_roots_without_pending_insertions() {
    let mut tree = IncrementalMerkle::default();
    tree.ingest(H256::from_low_u64_be(1));
    tree.ingest(H256::from_low_u64_be(2));
    let unchanged_tree = tree.clone();

    let latest_checkpoint_called = Arc::new(AtomicBool::new(false));
    let latest_checkpoint_called_clone = latest_checkpoint_called.clone();

    let mut mock_quorum_merkle_tree_hook = MockMerkleTreeHook::new();
    mock_quorum_merkle_tree_hook
        .expect_address()
        .returning(|| H256::from_low_u64_be(0));
    let dummy_domain = dummy_domain(0, "dummy_domain");
    mock_quorum_merkle_tree_hook
        .expect_domain()
        .return_const(dummy_domain.clone());
    mock_quorum_merkle_tree_hook
        .expect_latest_checkpoint()
        .returning(move |_| {
            latest_checkpoint_called_clone.store(true, Ordering::SeqCst);
            // Reports the checkpoint as already matching the current tree, so the
            // submitter has nothing further to ingest/sign in this test.
            Ok(CheckpointAtBlock {
                checkpoint: Checkpoint {
                    root: unchanged_tree.root(),
                    index: unchanged_tree.index(),
                    merkle_tree_hook_address: H256::from_low_u64_be(0),
                    mailbox_domain: dummy_domain.id(),
                },
                block_height: Some(1),
            })
        });

    let mut db = MockDb::new();
    db.expect_retrieve_merkle_tree_insertion_by_leaf_index()
        .returning(|_| Ok(None));
    let signer: Signers = ethers::signers::LocalWallet::new(&mut rand::thread_rng()).into();
    let submitter = ValidatorSubmitter::new(
        Duration::from_secs(1),
        ReorgPeriod::from_blocks(1),
        Arc::new(mock_quorum_merkle_tree_hook),
        dummy_singleton_handle(),
        signer,
        Arc::new(MockCheckpointSyncer::new()),
        Arc::new(db),
        dummy_metrics(),
        1,
        Some(Arc::new(MockReorgReporter::new())),
        dummy_readiness(),
    );

    let task = tokio::spawn(async move {
        submitter.checkpoint_submitter(tree, None).await;
    });

    tokio::task::yield_now().await;
    tokio::time::advance(Duration::from_secs(1)).await;
    tokio::task::yield_now().await;
    assert!(!latest_checkpoint_called.load(Ordering::SeqCst));
    tokio::time::advance(IDLE_CHECKPOINT_AUDIT_INTERVAL).await;
    tokio::task::yield_now().await;
    assert!(!task.is_finished(), "unexpected RPC call or root mismatch");
    task.abort();
    assert!(task.await.unwrap_err().is_cancelled());

    assert!(
        latest_checkpoint_called.load(Ordering::SeqCst),
        "the safety audit must check the root even without new leaves"
    );
}

fn reorg_event_is_correct(
    reorg_event: &ReorgEvent,
    expected_local_merkle_tree: &IncrementalMerkle,
    mock_onchain_merkle_tree: &IncrementalMerkle,
    unix_timestamp: u64,
    expected_reorg_period: ReorgPeriod,
) {
    assert_eq!(
        reorg_event.canonical_merkle_root,
        mock_onchain_merkle_tree.root()
    );
    assert_eq!(
        reorg_event.local_merkle_root,
        expected_local_merkle_tree.root()
    );
    assert_eq!(
        reorg_event.checkpoint_index,
        expected_local_merkle_tree.index()
    );
    // timestamp diff should be less than 5 seconds
    let timestamp_diff = reorg_event.unix_timestamp as i64 - unix_timestamp as i64;
    assert!(
        timestamp_diff.abs() < 5,
        "timestamp_diff {} should be < 5",
        timestamp_diff
    );

    assert_eq!(reorg_event.reorg_period, expected_reorg_period);
}

#[tokio::test]
#[should_panic(
    expected = "Incorrect tree root. Most likely a reorg has occurred. Please reach out for help, this is a potentially serious error impacting signed messages. Do NOT forcefully resume operation of this validator. Keep it crashlooping or shut down until you receive support."
)]
async fn reorg_is_detected_and_persisted_to_checkpoint_storage() {
    let expected_reorg_period = 12;

    let pre_reorg_merke_insertions = [
        MerkleTreeInsertion::new(0, H256::random()),
        MerkleTreeInsertion::new(1, H256::random()),
        MerkleTreeInsertion::new(2, H256::random()),
    ];
    let mut expected_local_merkle_tree = IncrementalMerkle::default();
    for insertion in pre_reorg_merke_insertions.iter() {
        expected_local_merkle_tree.ingest(insertion.message_id());
    }

    // the last leaf is different post-reorg
    let post_reorg_merkle_insertions = [
        pre_reorg_merke_insertions[0],
        pre_reorg_merke_insertions[1],
        MerkleTreeInsertion::new(2, H256::random()),
    ];
    let mut mock_onchain_merkle_tree = IncrementalMerkle::default();
    for insertion in post_reorg_merkle_insertions.iter() {
        mock_onchain_merkle_tree.ingest(insertion.message_id());
    }

    // assert the reorg resulted in different merkle tree roots
    assert_ne!(
        mock_onchain_merkle_tree.root(),
        expected_local_merkle_tree.root()
    );

    // the db returns the pre-reorg merkle tree insertions
    let mut db = MockDb::new();
    db.expect_retrieve_merkle_tree_insertion_by_leaf_index()
        .returning(move |sequence| Ok(Some(pre_reorg_merke_insertions[*sequence as usize])));

    // boilerplate mocks
    let mut mock_merkle_tree_hook = MockMerkleTreeHook::new();
    mock_merkle_tree_hook
        .expect_address()
        .returning(|| H256::from_low_u64_be(0));
    let dummy_domain = dummy_domain(0, "dummy_domain");
    mock_merkle_tree_hook
        .expect_domain()
        .return_const(dummy_domain.clone());

    // expect the checkpoint syncer to post the reorg event to the checkpoint storage
    // and not submit any checkpoints (this is checked implicitly, by not setting any `expect`s)
    let unix_timestamp = chrono::Utc::now().timestamp() as u64;
    let mut mock_checkpoint_syncer = MockCheckpointSyncer::new();
    let mock_onchain_merkle_tree_clone = mock_onchain_merkle_tree.clone();
    mock_checkpoint_syncer
        .expect_write_reorg_status()
        .once()
        .returning(move |reorg_event| {
            // unit test correctness criteria
            reorg_event_is_correct(
                reorg_event,
                &expected_local_merkle_tree,
                &mock_onchain_merkle_tree_clone,
                unix_timestamp,
                ReorgPeriod::from_blocks(expected_reorg_period),
            );
            Ok(())
        });

    let signer: Signers = "1111111111111111111111111111111111111111111111111111111111111111"
        .parse::<ethers::signers::LocalWallet>()
        .unwrap()
        .into();

    let mut mock_reorg_reporter = MockReorgReporter::new();
    mock_reorg_reporter
        .expect_report_at_block()
        .once()
        .return_once(|_| {});

    // instantiate the validator submitter
    let validator_submitter = ValidatorSubmitter::new(
        Duration::from_secs(1),
        ReorgPeriod::from_blocks(expected_reorg_period),
        Arc::new(mock_merkle_tree_hook),
        dummy_singleton_handle(),
        signer,
        Arc::new(mock_checkpoint_syncer),
        Arc::new(db),
        dummy_metrics(),
        50,
        Some(Arc::new(mock_reorg_reporter)),
        dummy_readiness(),
    );

    // mock the correctness checkpoint response
    let mock_onchain_checkpoint = Checkpoint {
        root: mock_onchain_merkle_tree.root(),
        index: mock_onchain_merkle_tree.index(),
        merkle_tree_hook_address: H256::from_low_u64_be(0),
        mailbox_domain: dummy_domain.id(),
    };
    let mock_onchain_checkpoint = CheckpointAtBlock {
        checkpoint: mock_onchain_checkpoint,
        block_height: Some(42),
    };

    // Start the submitter with an empty merkle tree, so it gets rebuilt from the db.
    // A panic is expected here, as the merkle root inconsistency is a critical error that may indicate fraud.
    validator_submitter
        .submit_checkpoints_until_correctness_checkpoint(
            &mut IncrementalMerkle::default(),
            &mock_onchain_checkpoint,
        )
        .await;
}

#[derive(Debug)]
struct StalledReorgReporter {
    status_written: Arc<AtomicBool>,
}

#[async_trait]
impl ReorgReporter for StalledReorgReporter {
    async fn report_at_block(&self, _height: u64) {
        assert!(self.status_written.load(Ordering::SeqCst));
        std::future::pending().await
    }

    async fn report_with_reorg_period(&self, _reorg_period: &ReorgPeriod) {
        assert!(self.status_written.load(Ordering::SeqCst));
        std::future::pending().await
    }
}

#[tokio::test(start_paused = true)]
async fn reorg_status_precedes_stalled_diagnostics_and_signing_halts() {
    for block_height in [Some(42), None] {
        let (domain, insertions, _, mut target, _) = three_leaf_snapshot_fixture();
        target.block_height = block_height;
        target.checkpoint.root = H256::repeat_byte(99);
        let mut db = MockDb::new();
        db.expect_retrieve_merkle_tree_insertion_by_leaf_index()
            .returning(move |index| Ok(Some(insertions[*index as usize])));

        // No signed checkpoint or latest index may be read or written.
        let status_written = Arc::new(AtomicBool::new(false));
        let written = status_written.clone();
        let mut syncer = MockCheckpointSyncer::new();
        syncer
            .expect_write_reorg_status()
            .once()
            .returning(move |_| {
                written.store(true, Ordering::SeqCst);
                Ok(())
            });
        let signer: Signers = ethers::signers::LocalWallet::new(&mut rand::thread_rng()).into();
        let mut submitter = snapshot_test_submitter(domain, signer, syncer, db);
        submitter.reorg_reporter = Some(Arc::new(StalledReorgReporter {
            status_written: status_written.clone(),
        }));
        let mut tree = IncrementalMerkle::default();
        let start = tokio::time::Instant::now();
        let panic = tokio::time::timeout(
            REORG_REPORT_TIMEOUT + Duration::from_secs(1),
            std::panic::AssertUnwindSafe(
                submitter.submit_checkpoints_until_correctness_checkpoint(&mut tree, &target),
            )
            .catch_unwind(),
        )
        .await
        .expect("stalled diagnostics must not prevent termination")
        .expect_err("a conflicting root must halt signing");
        assert!(status_written.load(Ordering::SeqCst));
        assert!(panic
            .downcast_ref::<String>()
            .expect("reorg panic contains a formatted diagnostic")
            .contains("Incorrect tree root"));
        assert_eq!(start.elapsed(), REORG_REPORT_TIMEOUT);
    }
}

#[derive(Debug)]
struct RetryingReorgSyncer {
    attempts: Arc<AtomicUsize>,
    stall_write: bool,
    succeed_after: Option<usize>,
    publication: Option<Arc<BlockedPublication>>,
}

#[derive(Debug, Default)]
struct BlockedPublication {
    started: Notify,
    release: Notify,
    cancelled: Notify,
    completed: AtomicBool,
}

struct PublicationDrop(Arc<BlockedPublication>);

impl Drop for PublicationDrop {
    fn drop(&mut self) {
        self.0.cancelled.notify_one();
    }
}

impl RetryingReorgSyncer {
    async fn publish(&self) -> Result<()> {
        let publication = self.publication.as_ref().expect("unexpected publication");
        let _drop = PublicationDrop(publication.clone());
        publication.started.notify_one();
        publication.release.notified().await;
        publication.completed.store(true, Ordering::SeqCst);
        Ok(())
    }
}

#[async_trait]
impl CheckpointSyncer for RetryingReorgSyncer {
    async fn latest_index(&self) -> Result<Option<u32>> {
        assert!(self.publication.is_some(), "unexpected checkpoint read");
        Ok(None)
    }
    async fn write_latest_index(&self, _index: u32) -> Result<()> {
        self.publish().await
    }
    async fn fetch_checkpoint(&self, _index: u32) -> Result<Option<SignedCheckpointWithMessageId>> {
        assert!(self.publication.is_some(), "unexpected checkpoint read");
        Ok(None)
    }
    async fn write_checkpoint(&self, _checkpoint: &SignedCheckpointWithMessageId) -> Result<()> {
        self.publish().await
    }
    async fn write_metadata(&self, _metadata: &str) -> Result<()> {
        panic!("unexpected metadata write")
    }
    async fn write_announcement(&self, _announcement: &SignedAnnouncement) -> Result<()> {
        panic!("unexpected announcement write")
    }
    fn announcement_location(&self) -> String {
        panic!("unexpected announcement location")
    }
    async fn write_reorg_status(&self, _event: &ReorgEvent) -> Result<()> {
        let attempt = self.attempts.fetch_add(1, Ordering::SeqCst);
        if self
            .succeed_after
            .is_some_and(|failures| attempt >= failures)
        {
            return Ok(());
        }
        if self.stall_write {
            std::future::pending().await
        } else {
            Err(eyre::eyre!("checkpoint storage unavailable"))
        }
    }
    async fn reorg_status(&self) -> Result<ReorgEventResponse> {
        panic!("unexpected reorg status read")
    }
}

#[tokio::test(start_paused = true)]
async fn reorg_status_failure_blocks_readiness_without_unguarded_restart() {
    for report_rpc in [false, true] {
        for stall_write in [false, true] {
            let mut submitter = dummy_submitter(Duration::from_secs(1));
            let attempts = Arc::new(AtomicUsize::new(0));
            submitter.checkpoint_syncer = Arc::new(RetryingReorgSyncer {
                attempts: attempts.clone(),
                stall_write,
                succeed_after: None,
                publication: None,
            });
            // Neither diagnostics nor checkpoint publication may run without a guard.
            let readiness = submitter.readiness.clone();
            readiness.mark_operation_ready("initial_checkpoint");
            let (_, _, _, target, _) = three_leaf_snapshot_fixture();
            let checkpoint = Checkpoint {
                root: H256::repeat_byte(99),
                ..target.checkpoint
            };
            let sibling = Arc::new(submitter.clone());
            let task = tokio::spawn(async move {
                submitter
                    .verify_checkpoint(checkpoint, &target, report_rpc)
                    .await;
            });
            tokio::task::yield_now().await;
            assert_eq!(
                readiness.snapshot().state,
                ValidatorReadinessState::SigningBlocked
            );
            assert_eq!(
                readiness.snapshot().blocked_operations,
                vec!["checkpoint_reorg"]
            );
            let checkpoint = CheckpointWithMessageId {
                checkpoint,
                message_id: H256::zero(),
            };
            // All live/history/consensus workers clone the same signing and publication gate.
            assert!(tokio::time::timeout(
                Duration::from_millis(1),
                sibling.sign_checkpoint(checkpoint)
            )
            .await
            .is_err());
            assert!(tokio::time::timeout(
                Duration::from_millis(1),
                sibling.sign_and_submit_checkpoint(checkpoint)
            )
            .await
            .is_err());
            assert!(tokio::time::timeout(
                Duration::from_millis(1),
                sibling.publish_latest_checkpoint_index(checkpoint.index)
            )
            .await
            .is_err());
            // Multiple timed-out/error attempts must remain halted in this process.
            tokio::time::sleep(Duration::from_secs(61)).await;
            assert!(
                !task.is_finished(),
                "must not restart without a persisted guard"
            );
            assert!(attempts.load(Ordering::SeqCst) >= 3);
            assert!(readiness.snapshot().signing_blocked);
            task.abort();
            assert!(task
                .await
                .expect_err("abort halted test task")
                .is_cancelled());
        }
    }
}

#[tokio::test(start_paused = true)]
async fn reorg_status_retries_until_guard_is_persisted_then_exits() {
    for report_rpc in [false, true] {
        for stall_write in [false, true] {
            let mut submitter = dummy_submitter(Duration::from_secs(1));
            let attempts = Arc::new(AtomicUsize::new(0));
            submitter.checkpoint_syncer = Arc::new(RetryingReorgSyncer {
                attempts: attempts.clone(),
                stall_write,
                succeed_after: Some(2),
                publication: None,
            });
            let mut reporter = MockReorgReporter::new();
            let observed_attempts = attempts.clone();
            reporter
                .expect_report_at_block()
                .times(usize::from(report_rpc))
                .returning(move |_| assert_eq!(observed_attempts.load(Ordering::SeqCst), 3));
            submitter.reorg_reporter = Some(Arc::new(reporter));
            let readiness = submitter.readiness.clone();
            let (_, _, _, target, _) = three_leaf_snapshot_fixture();
            let target = CheckpointAtBlock {
                block_height: Some(42),
                ..target
            };
            let checkpoint = Checkpoint {
                root: H256::repeat_byte(99),
                ..target.checkpoint
            };
            let panic = tokio::time::timeout(
                Duration::from_secs(51),
                std::panic::AssertUnwindSafe(
                    submitter.verify_checkpoint(checkpoint, &target, report_rpc),
                )
                .catch_unwind(),
            )
            .await
            .expect("guard persistence permits a bounded exit")
            .expect_err("conflicting root must never resume signing");
            assert!(panic
                .downcast_ref::<String>()
                .expect("reorg diagnostic")
                .contains("Incorrect tree root"));
            assert_eq!(attempts.load(Ordering::SeqCst), 3);
            assert!(readiness.snapshot().signing_blocked);
        }
    }
}

#[tokio::test(start_paused = true)]
async fn historical_and_live_workers_serialize_latest_index_updates() {
    let mut submitter = dummy_submitter(Duration::from_secs(1));
    let publication = Arc::new(BlockedPublication::default());
    submitter.checkpoint_syncer = Arc::new(RetryingReorgSyncer {
        attempts: Arc::default(),
        stall_write: false,
        succeed_after: None,
        publication: Some(publication.clone()),
    });
    let history = Arc::new(submitter.clone());
    let live = Arc::new(submitter);
    let first = history.publish_latest_checkpoint_index(7);
    let second = live.publish_latest_checkpoint_index(8);
    tokio::pin!(first, second);
    assert!(first.as_mut().now_or_never().is_none());
    publication.started.notified().await;
    assert!(second.as_mut().now_or_never().is_none());
    assert!(publication.started.notified().now_or_never().is_none());
    publication.release.notify_one();
    first.await;
    publication.release.notify_one();
    second.await;
}

#[tokio::test(start_paused = true)]
async fn reorg_cancels_sibling_publication_already_waiting_on_storage() {
    for latest_index in [false, true] {
        let mut submitter = dummy_submitter(Duration::from_secs(1));
        let publication = Arc::new(BlockedPublication::default());
        submitter.checkpoint_syncer = Arc::new(RetryingReorgSyncer {
            attempts: Arc::new(AtomicUsize::new(0)),
            stall_write: true,
            succeed_after: None,
            publication: Some(publication.clone()),
        });
        let sibling = Arc::new(submitter.clone());
        let (_, _, checkpoint, target, _) = three_leaf_snapshot_fixture();
        let publisher = tokio::spawn(async move {
            if latest_index {
                sibling
                    .publish_latest_checkpoint_index(checkpoint.index)
                    .await;
            } else {
                sibling
                    .sign_and_submit_checkpoint(checkpoint)
                    .await
                    .expect("checkpoint publication");
            }
        });
        publication.started.notified().await;
        let conflicting = Checkpoint {
            root: H256::repeat_byte(99),
            ..target.checkpoint
        };
        let detector = tokio::spawn(async move {
            submitter
                .verify_checkpoint(conflicting, &target, false)
                .await;
        });
        tokio::time::timeout(Duration::from_secs(1), publication.cancelled.notified())
            .await
            .expect("reorg must drop the pending publication future");
        publication.release.notify_one();
        tokio::task::yield_now().await;
        assert!(!publication.completed.load(Ordering::SeqCst));
        assert!(!publisher.is_finished(), "sibling publication stays halted");
        assert!(
            !detector.is_finished(),
            "guard storage is still unavailable"
        );
        publisher.abort();
        detector.abort();
        assert!(publisher
            .await
            .expect_err("abort halted publisher")
            .is_cancelled());
        assert!(detector
            .await
            .expect_err("abort halted detector")
            .is_cancelled());
    }
}

#[tokio::test(start_paused = true)]
async fn reorg_closes_queued_singleton_signing_callbacks() {
    let mut submitter = dummy_submitter(Duration::from_secs(1));
    let (tx, mut queue) = mpsc::unbounded_channel();
    submitter.singleton_signer = SingletonSignerHandle::new(H160::zero(), tx);
    submitter.checkpoint_syncer = Arc::new(RetryingReorgSyncer {
        attempts: Arc::new(AtomicUsize::new(0)),
        stall_write: true,
        succeed_after: None,
        publication: None,
    });
    let (_, _, checkpoint, target, _) = three_leaf_snapshot_fixture();
    let mut waiters = Vec::new();
    for _ in 0..2 {
        let sibling = submitter.clone();
        waiters.push(tokio::spawn(async move {
            // Exercise the actual singleton fallback gate with queued requests.
            sibling
                .unless_reorg(sibling.singleton_signer.sign(checkpoint))
                .await
        }));
    }
    let (_, mut first) = queue.recv().await.expect("first queued fallback");
    let (_, mut second) = queue.recv().await.expect("second queued fallback");
    let conflicting = Checkpoint {
        root: H256::repeat_byte(99),
        ..target.checkpoint
    };
    let detector = tokio::spawn(async move {
        submitter
            .verify_checkpoint(conflicting, &target, false)
            .await;
    });
    tokio::time::timeout(Duration::from_secs(1), async {
        first.closed().await;
        second.closed().await;
    })
    .await
    .expect("reorg must close queued singleton response receivers");
    for waiter in waiters {
        assert!(!waiter.is_finished(), "fallback caller remains halted");
        waiter.abort();
        assert!(waiter
            .await
            .expect_err("abort halted fallback")
            .is_cancelled());
    }
    detector.abort();
    assert!(detector
        .await
        .expect_err("abort halted detector")
        .is_cancelled());
}

#[tokio::test]
#[tracing_test::traced_test]
async fn sign_and_submit_checkpoint_same_signature() {
    let expected_reorg_period = 12;

    let pre_reorg_merke_insertions = [
        MerkleTreeInsertion::new(0, H256::random()),
        MerkleTreeInsertion::new(1, H256::random()),
        MerkleTreeInsertion::new(2, H256::random()),
    ];
    let mut expected_local_merkle_tree = IncrementalMerkle::default();
    for insertion in pre_reorg_merke_insertions.iter() {
        expected_local_merkle_tree.ingest(insertion.message_id());
    }

    // the last leaf is different post-reorg
    let post_reorg_merkle_insertions = [
        pre_reorg_merke_insertions[0],
        pre_reorg_merke_insertions[1],
        MerkleTreeInsertion::new(2, H256::random()),
    ];
    let mut mock_onchain_merkle_tree = IncrementalMerkle::default();
    for insertion in post_reorg_merkle_insertions.iter() {
        mock_onchain_merkle_tree.ingest(insertion.message_id());
    }

    // assert the reorg resulted in different merkle tree roots
    assert_ne!(
        mock_onchain_merkle_tree.root(),
        expected_local_merkle_tree.root()
    );

    // the db returns the pre-reorg merkle tree insertions
    let mut db = MockDb::new();
    db.expect_retrieve_merkle_tree_insertion_by_leaf_index()
        .returning(move |sequence| Ok(Some(pre_reorg_merke_insertions[*sequence as usize])));

    // boilerplate mocks
    let mut mock_merkle_tree_hook = MockMerkleTreeHook::new();
    mock_merkle_tree_hook
        .expect_address()
        .returning(|| H256::from_low_u64_be(0));
    let dummy_domain = dummy_domain(0, "dummy_domain");
    mock_merkle_tree_hook
        .expect_domain()
        .return_const(dummy_domain.clone());

    // expect the checkpoint syncer to post the reorg event to the checkpoint storage
    // and not submit any checkpoints (this is checked implicitly, by not setting any `expect`s)
    let mut mock_checkpoint_syncer = MockCheckpointSyncer::new();

    // mock the correctness checkpoint response
    let mock_onchain_checkpoint = Checkpoint {
        root: mock_onchain_merkle_tree.root(),
        index: mock_onchain_merkle_tree.index(),
        merkle_tree_hook_address: H256::from_low_u64_be(0),
        mailbox_domain: dummy_domain.id(),
    };
    let mock_onchain_checkpoint = CheckpointWithMessageId {
        checkpoint: mock_onchain_checkpoint,
        message_id: H256::zero(),
    };

    let signer: Signers = "1111111111111111111111111111111111111111111111111111111111111111"
        .parse::<ethers::signers::LocalWallet>()
        .unwrap()
        .into();

    let mock_onchain_checkpoint_clone = mock_onchain_checkpoint;
    let signed_type = signer.sign(mock_onchain_checkpoint_clone).await.unwrap();
    mock_checkpoint_syncer
        .expect_fetch_checkpoint()
        .once()
        .returning(move |_| {
            Ok(Some(SignedType {
                value: signed_type.value,
                signature: signed_type.signature,
            }))
        });

    let mock_reorg_reporter = MockReorgReporter::new();

    // instantiate the validator submitter
    let validator_submitter = ValidatorSubmitter::new(
        Duration::from_secs(1),
        ReorgPeriod::from_blocks(expected_reorg_period),
        Arc::new(mock_merkle_tree_hook),
        dummy_singleton_handle(),
        signer,
        Arc::new(mock_checkpoint_syncer),
        Arc::new(db),
        dummy_metrics(),
        50,
        Some(Arc::new(mock_reorg_reporter)),
        dummy_readiness(),
    );

    // Start the submitter with an empty merkle tree, so it gets rebuilt from the db.
    // A panic is expected here, as the merkle root inconsistency is a critical error that may indicate fraud.
    let _ = validator_submitter
        .sign_and_submit_checkpoint(mock_onchain_checkpoint)
        .await;

    logs_contain("Checkpoint already submitted");
}

#[tokio::test]
#[tracing_test::traced_test]
async fn sign_and_submit_checkpoint_different_signature() {
    let expected_reorg_period = 12;

    let pre_reorg_merke_insertions = [
        MerkleTreeInsertion::new(0, H256::random()),
        MerkleTreeInsertion::new(1, H256::random()),
        MerkleTreeInsertion::new(2, H256::random()),
    ];
    let mut expected_local_merkle_tree = IncrementalMerkle::default();
    for insertion in pre_reorg_merke_insertions.iter() {
        expected_local_merkle_tree.ingest(insertion.message_id());
    }

    // the last leaf is different post-reorg
    let post_reorg_merkle_insertions = [
        pre_reorg_merke_insertions[0],
        pre_reorg_merke_insertions[1],
        MerkleTreeInsertion::new(2, H256::random()),
    ];
    let mut mock_onchain_merkle_tree = IncrementalMerkle::default();
    for insertion in post_reorg_merkle_insertions.iter() {
        mock_onchain_merkle_tree.ingest(insertion.message_id());
    }

    // assert the reorg resulted in different merkle tree roots
    assert_ne!(
        mock_onchain_merkle_tree.root(),
        expected_local_merkle_tree.root()
    );

    // the db returns the pre-reorg merkle tree insertions
    let mut db = MockDb::new();
    db.expect_retrieve_merkle_tree_insertion_by_leaf_index()
        .returning(move |sequence| Ok(Some(pre_reorg_merke_insertions[*sequence as usize])));

    // boilerplate mocks
    let mut mock_merkle_tree_hook = MockMerkleTreeHook::new();
    mock_merkle_tree_hook
        .expect_address()
        .returning(|| H256::from_low_u64_be(0));
    let dummy_domain = dummy_domain(0, "dummy_domain");
    mock_merkle_tree_hook
        .expect_domain()
        .return_const(dummy_domain.clone());

    // expect the checkpoint syncer to post the reorg event to the checkpoint storage
    // and not submit any checkpoints (this is checked implicitly, by not setting any `expect`s)
    let mut mock_checkpoint_syncer = MockCheckpointSyncer::new();

    // mock the correctness checkpoint response
    let mock_onchain_checkpoint = Checkpoint {
        root: mock_onchain_merkle_tree.root(),
        index: mock_onchain_merkle_tree.index(),
        merkle_tree_hook_address: H256::from_low_u64_be(0),
        mailbox_domain: dummy_domain.id(),
    };
    let mock_onchain_checkpoint = CheckpointWithMessageId {
        checkpoint: mock_onchain_checkpoint,
        message_id: H256::zero(),
    };

    let signer: Signers = "1111111111111111111111111111111111111111111111111111111111111111"
        .parse::<ethers::signers::LocalWallet>()
        .unwrap()
        .into();

    let signed_type = signer
        .sign(CheckpointWithMessageId {
            checkpoint: Checkpoint {
                root: H256::zero(),
                merkle_tree_hook_address: H256::zero(),
                mailbox_domain: 0,
                index: 0,
            },
            message_id: H256::zero(),
        })
        .await
        .unwrap();
    mock_checkpoint_syncer
        .expect_fetch_checkpoint()
        .once()
        .returning(move |_| {
            Ok(Some(SignedType {
                value: signed_type.value,
                signature: signed_type.signature,
            }))
        });
    mock_checkpoint_syncer
        .expect_write_checkpoint()
        .once()
        .returning(|_| Ok(()));

    let mock_reorg_reporter = MockReorgReporter::new();

    // instantiate the validator submitter
    let validator_submitter = ValidatorSubmitter::new(
        Duration::from_secs(1),
        ReorgPeriod::from_blocks(expected_reorg_period),
        Arc::new(mock_merkle_tree_hook),
        dummy_singleton_handle(),
        signer,
        Arc::new(mock_checkpoint_syncer),
        Arc::new(db),
        dummy_metrics(),
        50,
        Some(Arc::new(mock_reorg_reporter)),
        dummy_readiness(),
    );

    // Start the submitter with an empty merkle tree, so it gets rebuilt from the db.
    // A panic is expected here, as the merkle root inconsistency is a critical error that may indicate fraud.
    let _ = validator_submitter
        .sign_and_submit_checkpoint(mock_onchain_checkpoint)
        .await;

    logs_contain("Checkpoint already submitted, but with different signature, overwriting");
}

#[tokio::test(start_paused = true)]
async fn conflicting_checkpoint_halts_before_overwriting_root_or_message_id() {
    for message_id_only in [false, true] {
        let signer: Signers = ethers::signers::LocalWallet::new(&mut rand::thread_rng()).into();
        let existing = submission_checkpoint(7);
        let signed = signer.sign(existing).await.unwrap();
        let mut proposed = existing;
        if message_id_only {
            proposed.message_id = H256::repeat_byte(1);
        } else {
            proposed.checkpoint.root = H256::repeat_byte(1);
        }
        let mut syncer = MockCheckpointSyncer::new();
        syncer
            .expect_fetch_checkpoint()
            .once()
            .returning(move |index| {
                assert_eq!(index, existing.index);
                Ok(Some(signed.clone()))
            });
        syncer.expect_write_checkpoint().never();
        syncer.expect_update_latest_index().never();
        syncer
            .expect_write_reorg_status()
            .once()
            .returning(move |event| {
                assert_eq!(event.local_merkle_root, existing.root);
                assert_eq!(event.canonical_merkle_root, proposed.root);
                assert_eq!(event.checkpoint_index, proposed.index);
                Ok(())
            });
        let readiness = dummy_readiness();
        let mut submitter = submission_test_submitter(syncer, readiness.clone());
        submitter.signer = signer;
        let panic = std::panic::AssertUnwindSafe(submitter.sign_and_submit_checkpoint(proposed))
            .catch_unwind()
            .await;
        assert!(
            panic.is_err(),
            "must halt after making the restart guard durable"
        );
        assert!(*submitter.reorg_halt.borrow());
        assert_eq!(
            readiness.snapshot().blocked_operations,
            vec!["checkpoint_reorg"]
        );
        // A cloned live or historical worker shares the halt before its signer is called.
        assert!(tokio::time::timeout(
            Duration::from_millis(1),
            submitter.clone().sign_checkpoint(submission_checkpoint(8)),
        )
        .await
        .is_err());
    }
}

#[tokio::test(start_paused = true)]
async fn conflicting_checkpoint_waits_for_durable_guard_while_siblings_remain_halted() {
    let signer: Signers = ethers::signers::LocalWallet::new(&mut rand::thread_rng()).into();
    let existing = submission_checkpoint(7);
    let signed = signer.sign(existing).await.unwrap();
    let mut proposed = existing;
    proposed.checkpoint.root = H256::repeat_byte(1);
    let attempts = Arc::new(AtomicUsize::new(0));
    let observed = attempts.clone();
    let mut syncer = MockCheckpointSyncer::new();
    syncer
        .expect_fetch_checkpoint()
        .once()
        .returning(move |_| Ok(Some(signed.clone())));
    syncer.expect_write_checkpoint().never();
    syncer
        .expect_write_reorg_status()
        .times(3)
        .returning(move |_| {
            if observed.fetch_add(1, Ordering::SeqCst) < 2 {
                Err(eyre::eyre!("guard unavailable"))
            } else {
                Ok(())
            }
        });
    let readiness = dummy_readiness();
    let mut submitter = submission_test_submitter(syncer, readiness.clone());
    submitter.signer = signer;
    let sibling = submitter.clone();
    let detector =
        tokio::spawn(async move { submitter.sign_and_submit_checkpoint(proposed).await });
    tokio::task::yield_now().await;
    assert_eq!(attempts.load(Ordering::SeqCst), 1);
    assert!(!detector.is_finished());
    assert!(readiness.snapshot().signing_blocked);
    assert!(tokio::time::timeout(
        Duration::from_millis(1),
        sibling.sign_and_submit_checkpoint(submission_checkpoint(8)),
    )
    .await
    .is_err());
    let error = tokio::time::timeout(Duration::from_secs(11), detector)
        .await
        .unwrap()
        .expect_err("exit only after guard persistence");
    assert!(error.is_panic());
    assert_eq!(attempts.load(Ordering::SeqCst), 3);
}

#[tokio::test]
async fn conflicting_checkpoint_cold_replay_refuses_previously_signed_history() {
    let signer: Signers = ethers::signers::LocalWallet::new(&mut rand::thread_rng()).into();
    let (domain, insertions, _, target, _) = three_leaf_snapshot_fixture();
    let proposed = CheckpointWithMessageId {
        checkpoint: target.checkpoint,
        message_id: insertions[2].message_id(),
    };
    let mut existing = proposed;
    existing.checkpoint.root = H256::repeat_byte(99);
    let signed = signer.sign(existing).await.unwrap();
    let mut db = MockDb::new();
    db.expect_retrieve_merkle_tree_insertion_by_leaf_index()
        .returning(move |index| Ok(Some(insertions[*index as usize])));
    let mut syncer = MockCheckpointSyncer::new();
    syncer
        .expect_fetch_checkpoint()
        .once()
        .returning(move |index| {
            assert_eq!(index, proposed.index, "newest checkpoint is checked first");
            Ok(Some(signed.clone()))
        });
    syncer.expect_write_checkpoint().never();
    syncer
        .expect_write_reorg_status()
        .once()
        .returning(|_| Ok(()));
    let mut submitter = snapshot_test_submitter(domain, signer, syncer, db);
    // A single-entry chunk makes the no-sibling-write assertion deterministic.
    submitter.max_sign_concurrency = 1;
    let mut tree = IncrementalMerkle::default();
    assert!(std::panic::AssertUnwindSafe(
        submitter.submit_checkpoints_until_correctness_checkpoint(&mut tree, &target)
    )
    .catch_unwind()
    .await
    .is_err());
    assert_eq!(
        tree.root(),
        target.root,
        "current history itself passed verification"
    );
    assert!(submitter.readiness.snapshot().signing_blocked);
}

#[tokio::test]
async fn unrelated_checkpoint_signature_does_not_trigger_reorg_guard() {
    for unrelated in ["signer", "domain", "hook", "index"] {
        let signer: Signers = ethers::signers::LocalWallet::new(&mut rand::thread_rng()).into();
        let other: Signers = ethers::signers::LocalWallet::new(&mut rand::thread_rng()).into();
        let proposed = submission_checkpoint(7);
        let mut existing = proposed;
        existing.checkpoint.root = H256::repeat_byte(1);
        match unrelated {
            "domain" => existing.checkpoint.mailbox_domain += 1,
            "hook" => existing.checkpoint.merkle_tree_hook_address = H256::repeat_byte(1),
            "index" => existing.checkpoint.index += 1,
            _ => {}
        }
        let signed = if unrelated == "signer" {
            other.sign(existing).await.unwrap()
        } else {
            signer.sign(existing).await.unwrap()
        };
        let expected_signer = signer.eth_address();
        let mut syncer = MockCheckpointSyncer::new();
        syncer
            .expect_fetch_checkpoint()
            .once()
            .returning(move |_| Ok(Some(signed.clone())));
        syncer.expect_write_reorg_status().never();
        syncer
            .expect_write_checkpoint()
            .once()
            .returning(move |checkpoint| {
                assert_eq!(checkpoint.value, proposed);
                assert_eq!(checkpoint.recover().unwrap(), expected_signer);
                Ok(())
            });
        let mut submitter = submission_test_submitter(syncer, dummy_readiness());
        submitter.signer = signer;
        assert!(submitter
            .sign_and_submit_checkpoint(proposed)
            .await
            .unwrap());
        assert!(!*submitter.reorg_halt.borrow());
    }
}

#[tokio::test]
async fn corrupt_checkpoint_signature_is_an_error_without_reorg_guard() {
    let signer: Signers = ethers::signers::LocalWallet::new(&mut rand::thread_rng()).into();
    let proposed = submission_checkpoint(7);
    let mut signed = signer.sign(proposed).await.unwrap();
    signed.signature.r = hyperlane_core::U256::zero();
    signed.signature.s = hyperlane_core::U256::zero();
    let mut syncer = MockCheckpointSyncer::new();
    syncer
        .expect_fetch_checkpoint()
        .once()
        .returning(move |_| Ok(Some(signed.clone())));
    syncer.expect_write_checkpoint().never();
    syncer.expect_write_reorg_status().never();
    let mut submitter = submission_test_submitter(syncer, dummy_readiness());
    submitter.signer = signer;
    assert!(submitter
        .sign_and_submit_checkpoint(proposed)
        .await
        .is_err());
    assert!(!*submitter.reorg_halt.borrow());
}

fn snapshot_test_submitter(
    domain: HyperlaneDomain,
    signer: Signers,
    checkpoint_syncer: MockCheckpointSyncer,
    db: MockDb,
) -> ValidatorSubmitter {
    let mut merkle_tree_hook = MockMerkleTreeHook::new();
    merkle_tree_hook.expect_address().returning(H256::zero);
    merkle_tree_hook
        .expect_domain()
        .return_const(domain.clone());
    ValidatorSubmitter::new(
        Duration::from_secs(1),
        ReorgPeriod::from_blocks(1),
        Arc::new(merkle_tree_hook),
        dummy_singleton_handle(),
        signer,
        Arc::new(checkpoint_syncer),
        Arc::new(db),
        dummy_metrics(),
        50,
        Some(Arc::new(MockReorgReporter::new())),
        dummy_readiness(),
    )
}

fn three_leaf_snapshot_fixture() -> (
    HyperlaneDomain,
    Vec<MerkleTreeInsertion>,
    CheckpointWithMessageId,
    CheckpointAtBlock,
    MerkleTreeSnapshot,
) {
    let domain = dummy_domain(0, "dummy_domain");
    let insertions: Vec<MerkleTreeInsertion> = (0..3)
        .map(|i| MerkleTreeInsertion::new(i, H256::from_low_u64_be(11 * (i as u64 + 1))))
        .collect();

    let mut tree = IncrementalMerkle::default();
    for insertion in insertions.iter().take(2) {
        tree.ingest(insertion.message_id());
    }
    let checkpoint_at_snapshot = CheckpointWithMessageId {
        checkpoint: Checkpoint {
            root: tree.root(),
            merkle_tree_hook_address: H256::zero(),
            mailbox_domain: domain.id(),
            index: 1,
        },
        message_id: insertions[1].message_id(),
    };
    let snapshot = MerkleTreeSnapshot::capture(&tree).unwrap();
    tree.ingest(insertions[2].message_id());
    let target = CheckpointAtBlock {
        checkpoint: Checkpoint {
            root: tree.root(),
            merkle_tree_hook_address: H256::zero(),
            mailbox_domain: domain.id(),
            index: 2,
        },
        block_height: Some(1),
    };
    (domain, insertions, checkpoint_at_snapshot, target, snapshot)
}

#[tokio::test(start_paused = true)]
async fn backfill_restores_validated_snapshot_and_replays_tail() {
    let (domain, insertions, checkpoint_at_snapshot, target, snapshot) =
        three_leaf_snapshot_fixture();
    let signer: Signers = ethers::signers::LocalWallet::new(&mut rand::thread_rng()).into();
    let signed_at_snapshot = signer.sign(checkpoint_at_snapshot).await.unwrap();

    // Only the post-snapshot leaf is read from the local database.
    let mut db = MockDb::new();
    db.expect_retrieve_merkle_tree_insertion_by_leaf_index()
        .with(mockall::predicate::eq(2))
        .times(1)
        .returning(move |_| Ok(Some(insertions[2])));

    let mut checkpoint_syncer = MockCheckpointSyncer::new();
    checkpoint_syncer
        .expect_read_merkle_snapshot()
        .times(1)
        .return_once(move || Ok(Some(snapshot)));
    // One validation read for the snapshot, one fetch for the tail checkpoint.
    checkpoint_syncer
        .expect_fetch_checkpoint()
        .times(2)
        .returning(move |index| {
            if index == 1 {
                Ok(Some(signed_at_snapshot.clone()))
            } else {
                Ok(None)
            }
        });
    checkpoint_syncer
        .expect_write_checkpoint()
        .times(1)
        .returning(|_| Ok(()));
    checkpoint_syncer
        .expect_update_latest_index()
        .with(mockall::predicate::eq(2))
        .once()
        .returning(|_| Ok(()));
    // The completed tree is persisted for the next restart.
    checkpoint_syncer
        .expect_write_merkle_snapshot()
        .withf(|snapshot| snapshot.index == 2)
        .times(1)
        .returning(|_| Ok(()));

    let submitter = snapshot_test_submitter(domain, signer, checkpoint_syncer, db);
    let restored = submitter
        .restored_snapshot_tree(target.index)
        .await
        .unwrap_or_default();
    submitter
        .backfill_checkpoint_submitter(target, restored, oneshot::channel().0)
        .await;
}

#[tokio::test(start_paused = true)]
async fn backfill_progress_counts_published_checkpoints_not_reconstruction_or_retries() {
    let (domain, insertions, existing, target, _) = three_leaf_snapshot_fixture();
    let signer: Signers = ethers::signers::LocalWallet::new(&mut rand::thread_rng()).into();
    let existing = signer.sign(existing).await.unwrap();
    let metrics = dummy_metrics();
    metrics.merkle_tree_leaf_count.set(99);

    let observed = metrics.clone();
    let mut db = MockDb::new();
    db.expect_retrieve_merkle_tree_insertion_by_leaf_index()
        .times(3)
        .returning(move |index| {
            assert_eq!(observed.backfill_merkle_tree_leaf_count.get(), 0);
            assert_eq!(
                observed.historical_reconstruction_leaf_count.get(),
                i64::from(*index)
            );
            Ok(Some(insertions[*index as usize]))
        });
    let ready = Arc::new(AtomicBool::new(false));
    let attempts = Arc::new(AtomicUsize::new(0));
    let ready_for_write = ready.clone();
    let observed_attempts = attempts.clone();
    let mut syncer = MockCheckpointSyncer::new();
    syncer
        .expect_fetch_checkpoint()
        .returning(move |index| Ok((index == 1).then(|| existing.clone())));
    syncer
        .expect_write_checkpoint()
        .returning(move |checkpoint| {
            assert_ne!(
                checkpoint.value.index, 1,
                "existing checkpoint is not rewritten"
            );
            if checkpoint.value.index == 0 {
                observed_attempts.fetch_add(1, Ordering::SeqCst);
                if !ready_for_write.load(Ordering::SeqCst) {
                    return Err(eyre::eyre!("historical storage unavailable"));
                }
            }
            Ok(())
        });
    syncer
        .expect_update_latest_index()
        .with(mockall::predicate::eq(2))
        .once()
        .returning(|_| Ok(()));
    syncer
        .expect_write_merkle_snapshot()
        .withf(|snapshot| snapshot.index == 2)
        .once()
        .returning(|_| Ok(()));

    let mut submitter = snapshot_test_submitter(domain, signer, syncer, db);
    submitter.metrics = metrics.clone();
    let task = tokio::spawn(submitter.backfill_checkpoint_submitter(
        target,
        IncrementalMerkle::default(),
        oneshot::channel().0,
    ));
    for _ in 0..40 {
        tokio::time::advance(Duration::from_secs(1)).await;
        tokio::task::yield_now().await;
    }
    assert!(attempts.load(Ordering::SeqCst) > 1);
    assert!(!task.is_finished());
    assert_eq!(metrics.backfill_merkle_tree_leaf_count.get(), 2);
    assert_eq!(metrics.merkle_tree_leaf_count.get(), 99);
    assert_eq!(metrics.historical_reconstruction_leaf_count.get(), 3);

    ready.store(true, Ordering::SeqCst);
    task.await.unwrap();
    assert_eq!(metrics.backfill_merkle_tree_leaf_count.get(), 3);
    assert_eq!(metrics.merkle_tree_leaf_count.get(), 99);
}

#[tokio::test(start_paused = true)]
async fn backfill_restores_snapshot_at_target_without_replay() {
    let (domain, _, checkpoint_at_snapshot, _, snapshot) = three_leaf_snapshot_fixture();
    let signer: Signers = ethers::signers::LocalWallet::new(&mut rand::thread_rng()).into();
    let target = CheckpointAtBlock {
        checkpoint: checkpoint_at_snapshot.checkpoint.clone(),
        block_height: Some(1),
    };
    let signed_at_snapshot = signer.sign(checkpoint_at_snapshot).await.unwrap();

    let db = MockDb::new();
    let mut checkpoint_syncer = MockCheckpointSyncer::new();
    checkpoint_syncer
        .expect_read_merkle_snapshot()
        .once()
        .return_once(move || Ok(Some(snapshot)));
    checkpoint_syncer
        .expect_fetch_checkpoint()
        .once()
        .return_once(move |_| Ok(Some(signed_at_snapshot)));
    checkpoint_syncer
        .expect_write_merkle_snapshot()
        .withf(|snapshot| snapshot.index == 1)
        .once()
        .returning(|_| Ok(()));

    let submitter = snapshot_test_submitter(domain, signer, checkpoint_syncer, db);
    let metrics = submitter.metrics.clone();
    let restored = submitter
        .restored_snapshot_tree(target.index)
        .await
        .unwrap_or_default();
    submitter
        .backfill_checkpoint_submitter(target, restored, oneshot::channel().0)
        .await;
    assert_eq!(metrics.backfill_merkle_tree_leaf_count.get(), 2);
    assert_eq!(metrics.merkle_tree_leaf_count.get(), 0);
    assert_eq!(metrics.historical_reconstruction_leaf_count.get(), 2);
}

#[tokio::test(start_paused = true)]
async fn backfill_rebuilds_tree_when_snapshot_is_corrupt() {
    let (_, _, _, _, mut snapshot) = three_leaf_snapshot_fixture();
    snapshot.root = H256::from_low_u64_be(0xdead);
    assert_backfill_rebuilds_tree(Ok(Some(snapshot))).await;
}

#[tokio::test(start_paused = true)]
async fn backfill_rebuilds_tree_when_snapshot_is_unavailable() {
    assert_backfill_rebuilds_tree(Ok(None)).await;
    assert_backfill_rebuilds_tree(Err(eyre::eyre!("Snapshot exceeds size limit"))).await;
}

async fn assert_backfill_rebuilds_tree(snapshot: Result<Option<MerkleTreeSnapshot>>) {
    let (domain, insertions, _, target, _) = three_leaf_snapshot_fixture();

    let mut db = MockDb::new();
    db.expect_retrieve_merkle_tree_insertion_by_leaf_index()
        .times(3)
        .returning(move |sequence| Ok(Some(insertions[*sequence as usize])));

    let mut checkpoint_syncer = MockCheckpointSyncer::new();
    checkpoint_syncer
        .expect_read_merkle_snapshot()
        .times(1)
        .return_once(move || snapshot);
    // No validation read happens without a usable snapshot; every checkpoint
    // is fetched and written as in a cold backfill.
    checkpoint_syncer
        .expect_fetch_checkpoint()
        .times(3)
        .returning(|_| Ok(None));
    checkpoint_syncer
        .expect_write_checkpoint()
        .times(3)
        .returning(|_| Ok(()));
    checkpoint_syncer
        .expect_update_latest_index()
        .with(mockall::predicate::eq(2))
        .once()
        .returning(|_| Ok(()));
    checkpoint_syncer
        .expect_write_merkle_snapshot()
        .withf(|snapshot| snapshot.index == 2)
        .times(1)
        .returning(|_| Ok(()));

    let signer: Signers = ethers::signers::LocalWallet::new(&mut rand::thread_rng()).into();
    let submitter = snapshot_test_submitter(domain, signer, checkpoint_syncer, db);
    let restored = submitter
        .restored_snapshot_tree(target.index)
        .await
        .unwrap_or_default();
    submitter
        .backfill_checkpoint_submitter(target, restored, oneshot::channel().0)
        .await;
}

#[tokio::test(start_paused = true)]
async fn normal_backfill_replays_skipped_history_after_snapshot_loss() {
    use hyperlane_base::db::{HyperlaneRocksDB, DB};

    for corrupt in [false, true] {
        let (domain, insertions, _, target, mut snapshot) = three_leaf_snapshot_fixture();
        let directory = tempfile::tempdir().expect("test database");
        let db = HyperlaneRocksDB::new(
            &domain,
            DB::from_path(directory.path()).expect("test database"),
        );
        // A previous consensus run skipped the prefix covered by its snapshot.
        db.store_tree_insertion(&insertions[2], 1).unwrap();

        snapshot.root = H256::repeat_byte(0xff);
        let mut syncer = MockCheckpointSyncer::new();
        syncer
            .expect_read_merkle_snapshot()
            .once()
            .return_once(move || Ok(corrupt.then_some(snapshot)));
        syncer
            .expect_fetch_checkpoint()
            .times(3)
            .returning(|_| Ok(None));
        let published = Arc::new(std::sync::Mutex::new(Vec::new()));
        let observed = published.clone();
        syncer
            .expect_write_checkpoint()
            .times(3)
            .returning(move |signed| {
                observed.lock().unwrap().push(signed.value.index);
                Ok(())
            });
        syncer
            .expect_update_latest_index()
            .with(mockall::predicate::eq(2))
            .once()
            .returning(|_| Ok(()));
        syncer
            .expect_write_merkle_snapshot()
            .withf(|snapshot| snapshot.index == 2)
            .once()
            .returning(|_| Ok(()));
        let signer: Signers = ethers::signers::LocalWallet::new(&mut rand::thread_rng()).into();
        let mut submitter = snapshot_test_submitter(domain, signer, syncer, MockDb::new());
        submitter.db = Arc::new(db.clone());

        // Normal-mode startup shares this single restore with replay and backfill.
        let tree = submitter
            .restored_snapshot_tree(target.index)
            .await
            .unwrap_or_default();
        let replay_from = tree.count();
        assert_eq!(
            replay_from, 0,
            "must ignore the old cursor after snapshot loss"
        );
        for insertion in &insertions[replay_from..2] {
            db.store_tree_insertion(insertion, 1).unwrap();
        }
        submitter
            .backfill_checkpoint_submitter(target, tree, oneshot::channel().0)
            .await;
        let mut indices = published.lock().unwrap().clone();
        indices.sort_unstable();
        assert_eq!(indices, vec![0, 1, 2]);
    }
}

#[tokio::test]
async fn unchanged_tree_checkpoint_preserves_root_index_namespace_and_block() {
    for leaf_count in [1, 5] {
        let mut tree = IncrementalMerkle::default();
        for index in 0..leaf_count {
            tree.ingest(H256::from_low_u64_be(index + 1));
        }
        let expected = Checkpoint {
            root: tree.root(),
            index: tree.index(),
            merkle_tree_hook_address: H256::from_low_u64_be(123),
            mailbox_domain: 17,
        };
        let mut hook = MockMerkleTreeHook::new();
        hook.expect_address()
            .return_const(expected.merkle_tree_hook_address);
        hook.expect_domain()
            .return_const(dummy_domain(17, "root_reuse_domain"));
        let signer: Signers = ethers::signers::LocalWallet::new(&mut rand::thread_rng()).into();
        let submitter = ValidatorSubmitter::new(
            Duration::from_secs(1),
            ReorgPeriod::from_blocks(1),
            Arc::new(hook),
            dummy_singleton_handle(),
            signer,
            Arc::new(MockCheckpointSyncer::new()),
            Arc::new(MockDb::new()),
            dummy_metrics(),
            2,
            Some(Arc::new(MockReorgReporter::new())),
            dummy_readiness(),
        );
        let at_block = IncrementalMerkleAtBlock {
            tree: tree.clone(),
            block_height: Some(42),
        };
        let checkpoint = submitter.checkpoint_at_block(&at_block);
        assert_eq!(checkpoint.checkpoint, expected);
        assert_eq!(checkpoint.block_height, Some(42));
        // No DB reads, signing/storage calls, or reorg reports are expected when
        // the complete checkpoint already matches and no leaves are ingested.
        submitter
            .submit_checkpoints_until_correctness_checkpoint(&mut tree, &checkpoint)
            .await;
        assert_eq!(tree.root(), expected.root);
        assert_eq!(tree.index(), expected.index);
    }
}

#[tokio::test(start_paused = true)]
async fn latest_index_publication_reuses_submitter_handles_across_retries() {
    let attempts = Arc::new(AtomicUsize::new(0));
    let syncer = Arc::new_cyclic(|weak: &std::sync::Weak<MockCheckpointSyncer>| {
        let weak = weak.clone();
        let attempts = Arc::clone(&attempts);
        let mut syncer = MockCheckpointSyncer::new();
        syncer
            .expect_update_latest_index()
            .with(mockall::predicate::eq(8))
            .times(2)
            .returning(move |_| {
                assert_eq!(
                    weak.strong_count(),
                    1,
                    "publication must reuse the submitter, not clone its storage handle"
                );
                if attempts.fetch_add(1, Ordering::SeqCst) == 0 {
                    Err(eyre::eyre!("latest index unavailable"))
                } else {
                    Ok(())
                }
            });
        syncer
    });
    let readiness = dummy_readiness();
    let mut submitter =
        submission_test_submitter(MockCheckpointSyncer::new(), Arc::clone(&readiness));
    submitter.checkpoint_syncer = syncer;
    let submitter = Arc::new(submitter);
    let start = tokio::time::Instant::now();
    submitter.publish_latest_checkpoint_index(8).await;
    let base_delay = hyperlane_core::rpc_clients::RPC_RETRY_SLEEP_DURATION;
    assert!(start.elapsed() >= base_delay);
    assert!(start.elapsed() <= base_delay.mul_f64(1.25));
    assert_eq!(attempts.load(Ordering::SeqCst), 2);
    assert_eq!(Arc::strong_count(&submitter), 1);
    assert_eq!(readiness.snapshot().state, ValidatorReadinessState::Ready);
}

#[tokio::test(start_paused = true)]
async fn latest_index_publication_cancellation_stops_retry_and_releases_submitter() {
    let attempts = Arc::new(AtomicUsize::new(0));
    let mut syncer = MockCheckpointSyncer::new();
    syncer.expect_update_latest_index().once().returning({
        let attempts = Arc::clone(&attempts);
        move |_| {
            attempts.fetch_add(1, Ordering::SeqCst);
            Err(eyre::eyre!("latest index unavailable"))
        }
    });
    let readiness = dummy_readiness();
    let submitter = Arc::new(submission_test_submitter(syncer, Arc::clone(&readiness)));
    let task = tokio::spawn({
        let submitter = Arc::clone(&submitter);
        async move { submitter.publish_latest_checkpoint_index(8).await }
    });
    while attempts.load(Ordering::SeqCst) == 0 {
        tokio::task::yield_now().await;
    }
    assert_eq!(
        readiness.snapshot().blocked_operations,
        vec!["checkpoint_latest_index"]
    );
    task.abort();
    assert!(task.await.unwrap_err().is_cancelled());
    assert_eq!(Arc::strong_count(&submitter), 1);
    tokio::time::advance(hyperlane_core::rpc_clients::RPC_RETRY_SLEEP_DURATION).await;
    assert_eq!(attempts.load(Ordering::SeqCst), 1);
}

mockall::mock! {
    #[derive(Debug)]
    RecoveryIndexer {}

    #[async_trait]
    impl hyperlane_core::Indexer<MerkleTreeInsertion> for RecoveryIndexer {
        async fn fetch_logs_in_range(
            &self,
            range: std::ops::RangeInclusive<u32>,
        ) -> ChainResult<Vec<(hyperlane_core::Indexed<MerkleTreeInsertion>, hyperlane_core::LogMeta)>>;
        async fn get_finalized_block_number(&self) -> ChainResult<u32>;
    }

    #[async_trait]
    impl hyperlane_core::SequenceAwareIndexer<MerkleTreeInsertion> for RecoveryIndexer {
        async fn sequence_count_at_block(&self, block: u32) -> ChainResult<Option<u32>>;
        async fn latest_sequence_count_and_tip(&self) -> ChainResult<(Option<u32>, u32)>;
    }
}

fn rpc_recovery_fixture(
    indexer: impl hyperlane_core::SequenceAwareIndexer<MerkleTreeInsertion> + 'static,
) -> (MerkleTreeRecovery, tempfile::TempDir) {
    use hyperlane_base::{
        db::{HyperlaneRocksDB, DB},
        settings::IndexSettings,
        ContractSyncMetrics,
    };
    let directory = tempfile::tempdir().expect("valid recovery test fixture");
    let domain = dummy_domain(0, "recovery");
    let db = HyperlaneRocksDB::new(
        &domain,
        DB::from_path(directory.path()).expect("valid recovery test fixture"),
    );
    let metrics =
        CoreMetrics::new("recovery", 0, Registry::new()).expect("valid recovery test fixture");
    let sync = hyperlane_base::SequencedDataContractSync::new(
        domain,
        Arc::new(db.clone()),
        Arc::new(indexer),
        ContractSyncMetrics::new(&metrics),
        false,
    );
    (
        MerkleTreeRecovery {
            source: crate::merkle_tree_hook_sync::RecoverySource::Rpc(Arc::new(sync)),
            db,
            index_settings: IndexSettings {
                mode: hyperlane_core::IndexMode::Block,
                chunk_size: 1,
                ..Default::default()
            },
            from_block: Some(10),
        },
        directory,
    )
}

#[test]
fn verified_bootstrap_refreshes_reincluded_leaf_height() {
    let (recovery, _directory) = rpc_recovery_fixture(MockRecoveryIndexer::new());
    let leaf = MerkleTreeInsertion::new(0, H256::from_low_u64_be(1));
    recovery
        .db
        .store_tree_insertion(&leaf, 10)
        .expect("old insertion");
    VerifiedStart {
        previous_tree: IncrementalMerkle::default(),
        last_insertion: (leaf, 20),
    }
    .resume(&recovery.db)
    .expect("verified insertion");
    assert_eq!(
        recovery
            .db
            .retrieve_merkle_tree_insertion_block_number_by_leaf_index(&0)
            .expect("stored height"),
        Some(20)
    );
}

#[tokio::test]
async fn websocket_batches_only_fetch_rpc_logs_on_root_mismatch() {
    for (corrupt_stream, height) in [(false, Some(11)), (true, Some(11)), (true, None)] {
        let (domain, insertions, _, mut target, _) = three_leaf_snapshot_fixture();
        target.block_height = height;
        let mut indexer = MockRecoveryIndexer::new();
        if height.is_none() {
            indexer
                .expect_get_finalized_block_number()
                .once()
                .returning(|| Ok(11));
        }
        let recovered = Arc::new(AtomicBool::new(false));
        if corrupt_stream {
            let canonical = insertions.clone();
            let recovered = recovered.clone();
            indexer
                .expect_fetch_logs_in_range()
                .times(2)
                .returning(move |range| {
                    assert!(*range.start() >= 10 && *range.end() <= 11);
                    if *range.end() == 11 {
                        recovered.store(true, Ordering::SeqCst);
                    }
                    // Out-of-order logs and exact duplicates are valid RPC responses.
                    let mut logs: Vec<_> = canonical
                        .iter()
                        .rev()
                        .filter_map(|leaf| {
                            let block = 10 + leaf.index() / 2;
                            range.contains(&block).then_some((
                                (*leaf).into(),
                                hyperlane_core::LogMeta {
                                    block_number: u64::from(block),
                                    ..Default::default()
                                },
                            ))
                        })
                        .collect();
                    logs.push(logs[0].clone());
                    Ok(logs)
                });
        }
        // With a valid websocket batch, any indexer call fails this test.
        let (recovery, _directory) = rpc_recovery_fixture(indexer);
        for leaf in &insertions {
            let candidate = if corrupt_stream && leaf.index() == 1 {
                MerkleTreeInsertion::new(1, H256::repeat_byte(99))
            } else {
                *leaf
            };
            // Websocket block metadata is unauthenticated and cannot bound recovery.
            recovery
                .db
                .store_tree_insertion(&candidate, u64::MAX)
                .expect("valid recovery test fixture");
        }
        let mut expected_tree = IncrementalMerkle::default();
        let expected: Vec<_> = insertions
            .iter()
            .map(|leaf| {
                expected_tree.ingest(leaf.message_id());
                CheckpointWithMessageId {
                    checkpoint: Checkpoint {
                        root: expected_tree.root(),
                        index: leaf.index(),
                        ..target.checkpoint
                    },
                    message_id: leaf.message_id(),
                }
            })
            .collect();
        let mut syncer = MockCheckpointSyncer::new();
        syncer
            .expect_fetch_checkpoint()
            .times(3)
            .returning(|_| Ok(None));
        syncer
            .expect_write_checkpoint()
            .times(3)
            .returning(move |signed| {
                assert!(!corrupt_stream || recovered.load(Ordering::SeqCst));
                assert_eq!(
                    signed.value,
                    expected
                        [usize::try_from(signed.value.index).expect("valid recovery test fixture")]
                );
                Ok(())
            });
        syncer
            .expect_update_latest_index()
            .with(mockall::predicate::eq(2))
            .once()
            .returning(|_| Ok(()));
        let signer: Signers = ethers::signers::LocalWallet::new(&mut rand::thread_rng()).into();
        let mut submitter = snapshot_test_submitter(domain, signer, syncer, MockDb::new());
        submitter.db = Arc::new(recovery.db.clone());
        submitter = submitter.with_insertion_recovery(recovery.clone());
        let mut tree = IncrementalMerkle::default();
        submitter
            .submit_checkpoints_until_correctness_checkpoint(&mut tree, &target)
            .await;
        assert_eq!(tree.root(), target.root);
        for leaf in &insertions {
            assert_eq!(
                recovery
                    .db
                    .retrieve_merkle_tree_insertion_by_leaf_index(&leaf.index())
                    .expect("valid recovery test fixture"),
                Some(*leaf)
            );
        }
    }
}

#[tokio::test(start_paused = true)]
async fn tag_recovery_honors_configured_start_and_retries_only_failed_range() {
    for configured_start in [999_990, -10] {
        let (_, insertions, _, mut target, _) = three_leaf_snapshot_fixture();
        target.block_height = None;
        let mut indexer = MockRecoveryIndexer::new();
        indexer
            .expect_get_finalized_block_number()
            .once()
            .returning(|| Ok(1_000_000));
        let attempts = Arc::new(std::sync::Mutex::new(Vec::new()));
        let observed = attempts.clone();
        let leaves = insertions.clone();
        indexer
            .expect_fetch_logs_in_range()
            .times(4)
            .returning(move |range| {
                let mut attempts = observed.lock().expect("attempts");
                attempts.push(range.clone());
                if attempts.len() == 2 {
                    return Err(hyperlane_core::ChainCommunicationError::from_other_str(
                        "temporary failure",
                    ));
                }
                let index = if *range.start() == 999_990 {
                    0
                } else if *range.start() == 999_995 {
                    1
                } else {
                    2
                };
                Ok(vec![(
                    leaves[index].into(),
                    hyperlane_core::LogMeta {
                        block_number: u64::from(*range.start()),
                        ..Default::default()
                    },
                )])
            });
        let (mut recovery, _directory) = rpc_recovery_fixture(indexer);
        recovery.from_block = None;
        recovery.index_settings.from = configured_start;
        recovery.index_settings.chunk_size = 5;
        let recovered = recovery
            .fetch_insertions(0, &target)
            .await
            .expect("recovered batch");
        assert_eq!(recovered.len(), 3);
        assert_eq!(
            *attempts.lock().expect("attempts"),
            vec![
                999_990..=999_994,
                999_995..=999_999,
                999_995..=999_999,
                1_000_000..=1_000_000
            ]
        );
    }
}

#[tokio::test]
async fn historical_backfill_rechecks_explorer_between_rpc_batches() {
    use crate::explorer::tests::{fixture, serve};
    use crate::merkle_tree_hook_sync::MerkleTreeHookWebSocketSync;
    use hyperlane_core::IndexMode;

    for (mode, start) in [(IndexMode::Block, 10), (IndexMode::Sequence, 0)] {
        let (_, leaves, _, mut target, _) = three_leaf_snapshot_fixture();
        target.block_height = Some(20);
        let mut indexer = MockRecoveryIndexer::new();
        let mut calls = mockall::Sequence::new();
        for position in start..=start + 1 {
            let leaf = leaves[0];
            indexer
                .expect_fetch_logs_in_range()
                .once()
                .in_sequence(&mut calls)
                .with(mockall::predicate::eq(position..=position))
                .returning(move |_| {
                    if position == start {
                        Ok(vec![(leaf.into(), hyperlane_core::LogMeta::default())])
                    } else {
                        Err(hyperlane_core::ChainCommunicationError::from_other_str(
                            "RPC unavailable",
                        ))
                    }
                });
        }
        let (mut recovery, _dir) = rpc_recovery_fixture(indexer);
        recovery.index_settings.mode = mode;
        let db = recovery.db.clone();
        let mut sync = MerkleTreeHookWebSocketSync::new(
            db.clone(),
            0,
            H256::zero(),
            "ws://localhost/validators".parse().expect("url"),
            IntGauge::new("ws", "test").expect("gauge"),
            IntGauge::new("rpc", "test").expect("gauge"),
        );
        let requests = Arc::new(AtomicUsize::new(0));
        let attempts = requests.clone();
        sync.explorer = Some(
            serve(
                move |request| {
                    let attempt = attempts.fetch_add(1, Ordering::SeqCst);
                    assert_eq!(request["variables"]["from"], u32::from(attempt > 0));
                    if attempt > 0 {
                        assert_eq!(
                            db.retrieve_merkle_tree_insertion_by_leaf_index(&0)
                                .expect("stored leaf"),
                            Some(leaves[0])
                        );
                    }
                    fixture(request, if attempt < 2 { 0 } else { 3 })
                },
                0,
                H256::zero(),
            )
            .await,
        );
        tokio::time::timeout(Duration::from_secs(15), sync.fill_history(recovery, target))
            .await
            .expect("Explorer completes history after the RPC failure");
        assert_eq!(requests.load(Ordering::SeqCst), 3);
    }
}

#[tokio::test(start_paused = true)]
async fn historical_backfill_retries_a_failed_range_at_full_chunk_size() {
    use crate::merkle_tree_hook_sync::MerkleTreeHookWebSocketSync;

    let (_, leaves, _, mut target, _) = three_leaf_snapshot_fixture();
    target.block_height = Some(12);
    let mut indexer = MockRecoveryIndexer::new();
    let ranges = Arc::new(std::sync::Mutex::new(Vec::new()));
    let observed = ranges.clone();
    indexer
        .expect_fetch_logs_in_range()
        .returning(move |range| {
            let mut calls = observed.lock().expect("RPC ranges");
            calls.push(range.clone());
            if calls.len() == 1 {
                return Err(eyre::eyre!("rate limited").into());
            }
            Ok(leaves
                .iter()
                .enumerate()
                .filter(|(index, _)| range.contains(&(10 + *index as u32)))
                .map(|(index, leaf)| {
                    (
                        (*leaf).into(),
                        hyperlane_core::LogMeta {
                            block_number: 10 + index as u64,
                            ..Default::default()
                        },
                    )
                })
                .collect())
        });
    let (mut recovery, _directory) = rpc_recovery_fixture(indexer);
    recovery.index_settings.chunk_size = 3;
    let sync = MerkleTreeHookWebSocketSync::new(
        recovery.db.clone(),
        0,
        H256::zero(),
        "ws://localhost/validators".parse().expect("url"),
        IntGauge::new("ws_span", "test").expect("gauge"),
        IntGauge::new("rpc_span", "test").expect("gauge"),
    );
    tokio::time::timeout(Duration::from_secs(30), sync.fill_history(recovery, target))
        .await
        .expect("history completes");
    // A transient failure must not shrink later queries.
    assert_eq!(*ranges.lock().expect("RPC ranges"), vec![10..=12, 10..=12]);
}

#[tokio::test]
async fn rpc_recovery_rejects_incomplete_batch() {
    let (_, _, _, mut target, _) = three_leaf_snapshot_fixture();
    target.block_height = Some(10);
    let mut indexer = MockRecoveryIndexer::new();
    indexer
        .expect_fetch_logs_in_range()
        .once()
        .returning(|_| Ok(vec![]));
    let (recovery, _directory) = rpc_recovery_fixture(indexer);
    assert!(recovery
        .fetch_insertions(0, &target)
        .await
        .expect_err("incomplete batch must fail")
        .to_string()
        .contains("every insertion"));
}

#[tokio::test]
async fn rpc_recovery_cannot_sign_a_batch_that_still_mismatches() {
    use futures_util::FutureExt;
    for enable_recovery in [false, true] {
        let (domain, insertions, _, mut target, _) = three_leaf_snapshot_fixture();
        target.block_height = Some(10);
        target.checkpoint.root = H256::repeat_byte(99);
        let mut indexer = MockRecoveryIndexer::new();
        let rpc_leaves = insertions.clone();
        if enable_recovery {
            indexer
                .expect_fetch_logs_in_range()
                .once()
                .returning(move |_| {
                    Ok(rpc_leaves
                        .iter()
                        .map(|leaf| {
                            (
                                (*leaf).into(),
                                hyperlane_core::LogMeta {
                                    block_number: 10,
                                    ..Default::default()
                                },
                            )
                        })
                        .collect())
                });
        }
        let (recovery, _directory) = rpc_recovery_fixture(indexer);
        for leaf in &insertions {
            recovery
                .db
                .store_tree_insertion(leaf, 10)
                .expect("valid recovery test fixture");
        }
        // No checkpoint fetch, signature publication, or latest-index update is allowed.
        let mut syncer = MockCheckpointSyncer::new();
        syncer
            .expect_write_reorg_status()
            .once()
            .returning(|_| Ok(()));
        let mut reporter = MockReorgReporter::new();
        reporter
            .expect_report_at_block()
            .with(mockall::predicate::eq(10))
            .once()
            .returning(|_| ());
        let signer: Signers = ethers::signers::LocalWallet::new(&mut rand::thread_rng()).into();
        let mut submitter = snapshot_test_submitter(domain, signer, syncer, MockDb::new());
        submitter.db = Arc::new(recovery.db.clone());
        submitter.reorg_reporter = Some(Arc::new(reporter));
        if enable_recovery {
            submitter = submitter.with_insertion_recovery(recovery);
        }
        let mut tree = IncrementalMerkle::default();
        assert!(std::panic::AssertUnwindSafe(
            submitter.submit_checkpoints_until_correctness_checkpoint(&mut tree, &target)
        )
        .catch_unwind()
        .await
        .is_err());
    }
}

#[tokio::test]
async fn sequence_recovery_only_fetches_the_unverified_prefix() {
    let (_, insertions, _, mut target, _) = three_leaf_snapshot_fixture();
    target.block_height = None;
    let expected = insertions[1..].to_vec();
    let mut indexer = MockRecoveryIndexer::new();
    indexer
        .expect_fetch_logs_in_range()
        .times(2)
        .returning(move |range| {
            assert_eq!(range.start(), range.end());
            assert!(*range.start() >= 1 && *range.end() <= 2);
            Ok(vec![(
                insertions[usize::try_from(*range.start()).expect("leaf index")].into(),
                Default::default(),
            )])
        });
    let (mut recovery, _directory) = rpc_recovery_fixture(indexer);
    recovery.index_settings.mode = hyperlane_core::IndexMode::Sequence;
    let logs = recovery
        .fetch_insertions(1, &target)
        .await
        .expect("complete sequence range");
    assert_eq!(
        logs.iter().map(|(leaf, _)| *leaf).collect::<Vec<_>>(),
        expected
    );
}

fn consensus_checkpoints(count: u32) -> Vec<CheckpointAtBlock> {
    let mut tree = IncrementalMerkle::default();
    (0..count)
        .map(|index| {
            tree.ingest(H256::from_low_u64_be(u64::from(index) + 1));
            CheckpointAtBlock {
                checkpoint: Checkpoint {
                    root: tree.root(),
                    index,
                    merkle_tree_hook_address: H256::zero(),
                    mailbox_domain: 0,
                },
                block_height: None,
            }
        })
        .collect()
}

fn consensus_test_submitter(
    available: Arc<AtomicUsize>,
    signed: Arc<std::sync::Mutex<Vec<u32>>>,
) -> ValidatorSubmitter {
    let mut hook = MockMerkleTreeHook::new();
    hook.expect_domain().return_const(dummy_domain(0, "test"));
    hook.expect_address().return_const(H256::zero());
    let mut db = MockDb::new();
    db.expect_retrieve_merkle_tree_insertion_by_leaf_index()
        .returning(move |index| {
            Ok(
                ((*index as usize) < available.load(Ordering::SeqCst)).then(|| {
                    MerkleTreeInsertion::new(*index, H256::from_low_u64_be(u64::from(*index) + 1))
                }),
            )
        });
    let mut syncer = MockCheckpointSyncer::new();
    syncer.expect_latest_index().returning(|| Ok(None));
    syncer
        .expect_has_checkpoint_objects()
        .returning(|| Ok(false));
    syncer.expect_read_merkle_snapshot().returning(|| Ok(None));
    syncer.expect_write_merkle_snapshot().returning(|_| Ok(()));
    syncer.expect_fetch_checkpoint().returning(|_| Ok(None));
    syncer
        .expect_write_checkpoint()
        .returning(move |checkpoint| {
            signed.lock().unwrap().push(checkpoint.value.index);
            Ok(())
        });
    syncer.expect_update_latest_index().returning(|_| Ok(()));
    let mut submitter = dummy_submitter(Duration::from_secs(1));
    submitter.merkle_tree_hook = Arc::new(hook);
    submitter.db = Arc::new(db);
    submitter.checkpoint_syncer = Arc::new(syncer);
    submitter
}

#[test]
fn consensus_large_replay_retains_only_sampled_frontiers() {
    let started = Instant::now();
    let mut tree = CheckpointTree::new(IncrementalMerkle::default());
    let indices = BTreeSet::from([0, 500_000, 999_999]);
    tree.prepare_samples(&indices);
    for index in 0..1_000_000_u32 {
        tree.ingest(
            H256::from_low_u64_be(u64::from(index)),
            indices.contains(&index),
        );
    }
    assert_eq!(tree.sampled.len(), 3);
    let expected = tree.accumulated.root();
    let latest = tree.commit(999_999).expect("latest checkpoint");
    assert_eq!(latest.root, expected);
    assert_eq!(tree.committed.root(), expected);
    assert!(
        tree.sampled.is_empty(),
        "no replay-sized allocation survives commit"
    );
    eprintln!(
        "Replayed one million insertions with three retained frontiers in {:?}",
        started.elapsed()
    );
}

#[tokio::test]
async fn consensus_tree_progress_tracks_unverified_replay_and_live_updates() {
    let available = Arc::new(AtomicUsize::new(3));
    let submitter = consensus_test_submitter(
        available.clone(),
        Arc::new(std::sync::Mutex::new(Vec::new())),
    );
    let checkpoints = consensus_checkpoints(6);
    let mut tree = CheckpointTree::new(IncrementalMerkle::default());
    assert_eq!(submitter.metrics.merkle_tree_leaf_count.get(), 0);
    assert!(matches!(
        submitter
            .verify_checkpoint_batch(&mut tree, &[Some(checkpoints[4].clone())])
            .await,
        CheckpointBatch::WaitingForInsertions
    ));
    assert_eq!(submitter.metrics.merkle_tree_leaf_count.get(), 3);
    assert_eq!(
        tree.committed.count(),
        0,
        "reconstruction is not verification"
    );

    available.store(5, Ordering::SeqCst);
    assert!(matches!(
        submitter
            .verify_checkpoint_batch(
                &mut tree,
                &[Some(checkpoints[1].clone()), Some(checkpoints[4].clone())]
            )
            .await,
        CheckpointBatch::Verified { .. }
    ));
    assert_eq!(submitter.metrics.merkle_tree_leaf_count.get(), 5);
    assert_eq!(tree.committed.count(), 2, "slowest endpoint bounds signing");

    available.store(6, Ordering::SeqCst);
    assert!(matches!(
        submitter
            .verify_checkpoint_batch(&mut tree, &[Some(checkpoints[5].clone())])
            .await,
        CheckpointBatch::Verified { .. }
    ));
    assert_eq!(submitter.metrics.merkle_tree_leaf_count.get(), 6);
    assert_eq!(tree.committed.count(), 6);
    assert_eq!(submitter.metrics.backfill_merkle_tree_leaf_count.get(), 0);
}

#[tokio::test]
async fn merkle_reconstruction_exposes_progress_before_completion() {
    let count = 513;
    let checkpoints = consensus_checkpoints(count);
    let target = checkpoints.last().expect("checkpoint fixture");
    let submitter = consensus_test_submitter(
        Arc::new(AtomicUsize::new(count as usize)),
        Arc::new(std::sync::Mutex::new(Vec::new())),
    );
    for (consensus, historical) in [(false, false), (true, false), (false, true)] {
        let mut submitter = submitter.clone();
        submitter.metrics.merkle_tree_leaf_count.set(0);
        let progress = if historical {
            submitter.start_historical_publication(&IncrementalMerkle::default());
            &submitter.metrics.historical_reconstruction_leaf_count
        } else {
            &submitter.metrics.merkle_tree_leaf_count
        };
        let ((), ()) = tokio::join!(
            biased;
            async {
                if consensus {
                    let mut tree = CheckpointTree::new(IncrementalMerkle::default());
                    assert!(matches!(
                        submitter.verify_checkpoint_batch(&mut tree, &[Some(target.clone())]).await,
                        CheckpointBatch::Verified { .. }
                    ));
                    assert_eq!(tree.committed.root(), target.root);
                } else {
                    let mut tree = IncrementalMerkle::default();
                    let queue = submitter.verified_checkpoints(&mut tree, target, false).await;
                    assert_eq!(queue.len(), count as usize);
                    assert_eq!(tree.root(), target.root);
                }
            },
            async {
                // This task must run while reconstruction is still in progress,
                // just as the metrics server and socket heartbeat tasks must.
                let observed = progress.get();
                assert!(observed > 0 && observed < i64::from(count));
                assert_eq!(submitter.metrics.backfill_merkle_tree_leaf_count.get(), 0);
            }
        );
        assert_eq!(progress.get(), i64::from(count));
        if historical {
            assert_eq!(submitter.metrics.merkle_tree_leaf_count.get(), 0);
        }
    }
}

#[tokio::test(start_paused = true)]
async fn consensus_different_indices_sign_through_two_thirds_supported_prefix() {
    let signed = Arc::new(std::sync::Mutex::new(Vec::new()));
    let submitter = consensus_test_submitter(Arc::new(AtomicUsize::new(5)), signed.clone());
    let checkpoints = consensus_checkpoints(5);
    let mut tree = IncrementalMerkle::default();
    // Deliberately unordered providers and duplicate indices.
    submitter
        .submit_consensus_batch(
            &mut tree,
            vec![
                checkpoints[3].clone(),
                checkpoints[0].clone(),
                checkpoints[2].clone(),
                checkpoints[0].clone(),
            ],
        )
        .await;
    assert_eq!(tree.count(), 1);
    assert_eq!(*signed.lock().unwrap(), vec![0]);
    submitter
        .submit_consensus_batch(
            &mut tree,
            vec![
                checkpoints[4].clone(),
                checkpoints[1].clone(),
                checkpoints[3].clone(),
            ],
        )
        .await;
    assert_eq!(tree.root(), checkpoints[3].root);
    assert_eq!(*signed.lock().unwrap(), vec![0, 3, 2, 1]);
}

#[tokio::test]
async fn consensus_minority_cannot_veto_but_split_cannot_authorize_signing() {
    for mismatch in ["root", "domain", "hook"] {
        let checkpoints = consensus_checkpoints(5);
        let mut bad = checkpoints[4].clone();
        match mismatch {
            "root" => bad.checkpoint.root = H256::zero(),
            "domain" => bad.checkpoint.mailbox_domain = 999,
            _ => bad.checkpoint.merkle_tree_hook_address = H256::from_low_u64_be(999),
        }
        for minority in [
            Some(bad.clone()),
            None,
            Some(consensus_checkpoints(10).pop().expect("ahead checkpoint")),
        ] {
            let submitter = consensus_test_submitter(
                Arc::new(AtomicUsize::new(5)),
                Arc::new(std::sync::Mutex::new(Vec::new())),
            );
            let mut tree = CheckpointTree::new(IncrementalMerkle::default());
            let batch = submitter
                .verify_checkpoint_batch(
                    &mut tree,
                    &[
                        Some(checkpoints[1].clone()),
                        minority,
                        Some(checkpoints[3].clone()),
                        Some(checkpoints[4].clone()),
                    ],
                )
                .await;
            let CheckpointBatch::Verified { checkpoint, latest } = batch else {
                panic!("three matching endpoints must authorize signing");
            };
            assert_eq!(checkpoint.index, 1);
            assert_eq!(latest.expect("new checkpoint").index, 1);
            assert!(!submitter.readiness.snapshot().signing_blocked);
        }

        let signed = Arc::new(std::sync::Mutex::new(Vec::new()));
        let submitter = consensus_test_submitter(Arc::new(AtomicUsize::new(5)), signed.clone());
        let mut tree = IncrementalMerkle::default();
        submitter
            .submit_consensus_batch(
                &mut tree,
                vec![
                    checkpoints[3].clone(),
                    checkpoints[4].clone(),
                    bad.clone(),
                    bad,
                ],
            )
            .await;
        assert!(signed.lock().expect("signatures").is_empty());
        assert_eq!(tree.count(), 0);
        assert!(submitter.readiness.snapshot().signing_blocked);
    }
}

#[tokio::test]
async fn consensus_failed_endpoints_do_not_reduce_threshold() {
    let submitter = consensus_test_submitter(
        Arc::new(AtomicUsize::new(5)),
        Arc::new(std::sync::Mutex::new(Vec::new())),
    );
    let checkpoints = consensus_checkpoints(5);
    let mut tree = CheckpointTree::new(IncrementalMerkle::default());
    assert!(matches!(
        submitter
            .verify_checkpoint_batch(
                &mut tree,
                &[
                    Some(checkpoints[3].clone()),
                    None,
                    Some(checkpoints[4].clone()),
                    None,
                ]
            )
            .await,
        CheckpointBatch::WaitingForRpc
    ));
    assert_eq!(tree.committed.count(), 0);
    assert!(matches!(
        submitter
            .verify_checkpoint_batch(
                &mut tree,
                &[
                    Some(checkpoints[3].clone()),
                    Some(checkpoints[2].clone()),
                    Some(checkpoints[4].clone()),
                    None,
                ]
            )
            .await,
        CheckpointBatch::Verified { .. }
    ));
    assert_eq!(tree.committed.index(), 2);
}

#[tokio::test]
async fn consensus_lagging_minority_does_not_block_progress() {
    let submitter = consensus_test_submitter(
        Arc::new(AtomicUsize::new(5)),
        Arc::new(std::sync::Mutex::new(Vec::new())),
    );
    let checkpoints = consensus_checkpoints(5);
    let mut tree = CheckpointTree::new(IncrementalMerkle::default());
    submitter
        .verify_checkpoint_batch(&mut tree, &[Some(checkpoints[2].clone())])
        .await;
    let batch = submitter
        .verify_checkpoint_batch(
            &mut tree,
            &[
                Some(checkpoints[0].clone()),
                Some(checkpoints[3].clone()),
                Some(checkpoints[4].clone()),
            ],
        )
        .await;
    let CheckpointBatch::Verified { checkpoint, .. } = batch else {
        panic!("two matching endpoints must advance past a lagging minority");
    };
    assert_eq!(checkpoint.index, 3);
    assert_eq!(tree.committed.index(), 3);
}

#[tokio::test(start_paused = true)]
async fn consensus_provider_behind_signed_frontier_pauses_then_recovers() {
    let signed = Arc::new(std::sync::Mutex::new(Vec::new()));
    let submitter = consensus_test_submitter(Arc::new(AtomicUsize::new(5)), signed.clone());
    let checkpoints = consensus_checkpoints(5);
    let mut tree = IncrementalMerkle::default();
    submitter
        .submit_consensus_batch(&mut tree, vec![checkpoints[2].clone()])
        .await;
    let before = signed.lock().unwrap().clone();
    submitter
        .submit_consensus_batch(
            &mut tree,
            vec![checkpoints[0].clone(), checkpoints[4].clone()],
        )
        .await;
    assert_eq!(tree.root(), checkpoints[2].root);
    assert_eq!(*signed.lock().unwrap(), before);
    assert!(submitter.readiness.snapshot().signing_blocked);
    submitter
        .submit_consensus_batch(
            &mut tree,
            vec![checkpoints[3].clone(), checkpoints[4].clone()],
        )
        .await;
    assert_eq!(tree.root(), checkpoints[3].root);
    assert_eq!(signed.lock().unwrap().last(), Some(&3));
    assert!(!submitter.readiness.snapshot().signing_blocked);
}

#[tokio::test(start_paused = true)]
async fn consensus_waits_for_websocket_to_reach_every_captured_checkpoint() {
    let signed = Arc::new(std::sync::Mutex::new(Vec::new()));
    let available = Arc::new(AtomicUsize::new(1));
    let wake = Arc::new(Notify::new());
    let submitter = consensus_test_submitter(available.clone(), signed.clone())
        .with_checkpoint_wake(Some(wake.clone()));
    let checkpoints = consensus_checkpoints(3);
    let readiness = submitter.readiness.clone();
    let task = tokio::spawn(async move {
        let mut tree = IncrementalMerkle::default();
        submitter
            .submit_consensus_batch(
                &mut tree,
                vec![checkpoints[0].clone(), checkpoints[2].clone()],
            )
            .await;
        tree
    });
    tokio::task::yield_now().await;
    assert!(!task.is_finished());
    assert!(signed.lock().unwrap().is_empty());
    assert!(readiness.snapshot().signing_blocked);
    available.store(3, Ordering::SeqCst);
    wake.notify_one();
    let tree = task.await.expect("websocket catchup resumes verification");
    assert_eq!(tree.count(), 1);
    assert_eq!(*signed.lock().unwrap(), vec![0]);
    assert!(!readiness.snapshot().signing_blocked);
}

#[tokio::test(start_paused = true)]
async fn consensus_batches_insertions_with_one_checkpoint_read_and_no_idle_rpc_reads() {
    let signed = Arc::new(std::sync::Mutex::new(Vec::new()));
    let submitter = consensus_test_submitter(Arc::new(AtomicUsize::new(3)), signed.clone());
    let checkpoint = consensus_checkpoints(3).pop().unwrap();
    let mut hook = MockMerkleTreeHook::new();
    hook.expect_latest_checkpoint()
        .once()
        .return_once(move |_| Ok(checkpoint));
    let reader = Arc::new(
        CheckpointReader::new(CheckpointConsensus::Majority, vec![Arc::new(hook)])
            .expect("endpoint"),
    );
    let task = tokio::spawn(start_consensus_submitter(submitter, reader));
    for _ in 0..10 {
        tokio::time::advance(Duration::from_secs(1)).await;
        tokio::task::yield_now().await;
    }
    assert_eq!(*signed.lock().unwrap(), vec![2, 1, 0]);
    assert!(
        !task.is_finished(),
        "idle validator must not call unconfigured RPC methods"
    );
    task.abort();
    assert!(task.await.expect_err("cancelled loop").is_cancelled());
}

#[tokio::test(start_paused = true)]
async fn consensus_empty_chain_waits_without_any_rpc_calls() {
    let signed = Arc::new(std::sync::Mutex::new(Vec::new()));
    let submitter = consensus_test_submitter(Arc::new(AtomicUsize::new(0)), signed.clone());
    let reader = Arc::new(
        CheckpointReader::new(
            CheckpointConsensus::Majority,
            vec![Arc::new(MockMerkleTreeHook::new())],
        )
        .expect("endpoint"),
    );
    let task = tokio::spawn(start_consensus_submitter(submitter, reader));
    for _ in 0..5 {
        tokio::time::advance(Duration::from_secs(1)).await;
        tokio::task::yield_now().await;
    }
    assert!(!task.is_finished());
    assert!(signed.lock().unwrap().is_empty());
    task.abort();
    assert!(task.await.expect_err("cancelled loop").is_cancelled());
}

impl ValidatorSubmitter {
    async fn submit_consensus_batch(
        &self,
        signed_tree: &mut IncrementalMerkle,
        checkpoints: Vec<CheckpointAtBlock>,
    ) {
        let checkpoints: Vec<_> = checkpoints.into_iter().map(Some).collect();
        let mut tree = CheckpointTree::new(signed_tree.clone());
        loop {
            match self.verify_checkpoint_batch(&mut tree, &checkpoints).await {
                CheckpointBatch::WaitingForInsertions => {
                    self.wait_for_checkpoint_check(self.interval).await
                }
                CheckpointBatch::WaitingForRpc => return,
                CheckpointBatch::Verified { checkpoint, .. } => {
                    let queue = self
                        .verified_checkpoints(signed_tree, &checkpoint, true)
                        .await;
                    self.sign_and_submit_checkpoints(
                        queue
                            .into_iter()
                            .map(|queued| queued.into_checkpoint(checkpoint.checkpoint)),
                    )
                    .await;
                    *signed_tree = tree.committed;
                    return;
                }
            }
        }
    }
}

#[tokio::test(start_paused = true)]
async fn consensus_refresh_replaces_a_conflicting_checkpoint_even_when_rpc_advances() {
    let signed = Arc::new(std::sync::Mutex::new(Vec::new()));
    let submitter = consensus_test_submitter(Arc::new(AtomicUsize::new(3)), signed.clone());
    let mut hooks: Vec<Arc<dyn MerkleTreeHook>> = Vec::new();
    for endpoint in 0..3 {
        let checkpoints = consensus_checkpoints(11);
        let mut calls = 0_u32;
        let mut hook = MockMerkleTreeHook::new();
        hook.expect_latest_checkpoint().returning(move |_| {
            calls = calls.saturating_add(1);
            let checkpoint = match (endpoint, calls) {
                (0, 1) => {
                    let mut bad = checkpoints[1].clone();
                    bad.checkpoint.root = H256::zero();
                    bad
                }
                (1, 1) => checkpoints[0].clone(),
                (2, _) => checkpoints[10].clone(), // Minority remains ahead of replay.
                _ => checkpoints[2].clone(),
            };
            Ok(checkpoint)
        });
        hooks.push(Arc::new(hook));
    }
    let reader =
        Arc::new(CheckpointReader::new(CheckpointConsensus::Majority, hooks).expect("endpoints"));
    let task = tokio::spawn(start_consensus_submitter(submitter, reader));
    for _ in 0..5 {
        tokio::time::advance(Duration::from_secs(1)).await;
        tokio::task::yield_now().await;
    }
    assert!(signed.lock().expect("signatures").is_empty());
    for _ in 0..40 {
        tokio::time::advance(Duration::from_secs(1)).await;
        tokio::task::yield_now().await;
    }
    let published = signed.lock().expect("signatures").clone();
    task.abort();
    assert!(task.await.expect_err("cancelled loop").is_cancelled());
    assert!(
        published.contains(&2),
        "recovered majority must replace the conflicting sample"
    );
}

#[tokio::test(start_paused = true)]
async fn consensus_refreshes_ahead_checkpoint_when_websocket_progress_stalls() {
    let signed = Arc::new(std::sync::Mutex::new(Vec::new()));
    let submitter = consensus_test_submitter(Arc::new(AtomicUsize::new(1)), signed.clone());
    let checkpoints = consensus_checkpoints(3);
    let reads = Arc::new(AtomicUsize::new(0));
    let calls = reads.clone();
    let mut hook = MockMerkleTreeHook::new();
    hook.expect_latest_checkpoint()
        .times(2)
        .returning(move |_| {
            let index = if calls.fetch_add(1, Ordering::SeqCst) == 0 {
                2
            } else {
                0
            };
            Ok(checkpoints[index].clone())
        });
    let reader = Arc::new(
        CheckpointReader::new(CheckpointConsensus::Majority, vec![Arc::new(hook)]).unwrap(),
    );
    let task = tokio::spawn(start_consensus_submitter(submitter, reader));
    for _ in 0..5 {
        tokio::time::advance(Duration::from_secs(1)).await;
        tokio::task::yield_now().await;
    }
    assert_eq!(reads.load(Ordering::SeqCst), 1);
    assert!(signed.lock().unwrap().is_empty());
    for _ in 0..40 {
        tokio::time::advance(Duration::from_secs(1)).await;
        tokio::task::yield_now().await;
    }
    assert_eq!(reads.load(Ordering::SeqCst), 2);
    assert_eq!(*signed.lock().unwrap(), vec![0]);
    assert!(!task.is_finished());
    task.abort();
    assert!(task.await.unwrap_err().is_cancelled());
}

#[tokio::test]
async fn consensus_reconstructs_unsampled_indices_without_retaining_history() {
    let mut submitter = consensus_test_submitter(
        Arc::new(AtomicUsize::new(5)),
        Arc::new(std::sync::Mutex::new(Vec::new())),
    );
    let mut db = MockDb::new();
    // Unsampled intermediate indices may be replayed from the committed frontier.
    for index in 0..5 {
        db.expect_retrieve_merkle_tree_insertion_by_leaf_index()
            .with(mockall::predicate::eq(index))
            .returning(move |_| {
                Ok(Some(MerkleTreeInsertion::new(
                    index,
                    H256::from_low_u64_be(u64::from(index) + 1),
                )))
            });
    }
    submitter.db = Arc::new(db);
    let checkpoints = consensus_checkpoints(5);
    let mut tree = CheckpointTree::new(IncrementalMerkle::default());
    for (slow_index, expected_queue) in [(0, 1), (0, 0), (2, 2), (4, 2)] {
        let batch = submitter
            .verify_checkpoint_batch(
                &mut tree,
                &[
                    Some(checkpoints[slow_index].clone()),
                    Some(checkpoints[4].clone()),
                ],
            )
            .await;
        let CheckpointBatch::Verified { latest, .. } = batch else {
            panic!("verified batch");
        };
        assert_eq!(latest.is_some(), expected_queue > 0);
        assert_eq!(tree.committed.index(), slow_index as u32);
        assert_eq!(tree.committed.root(), checkpoints[slow_index].root);
    }
    assert!(tree.sampled.is_empty());
}

#[tokio::test(start_paused = true)]
async fn consensus_restores_signed_snapshot_without_republishing_history() {
    let (domain, insertions, checkpoint_at_snapshot, target, snapshot) =
        three_leaf_snapshot_fixture();
    let signer: Signers = ethers::signers::LocalWallet::new(&mut rand::thread_rng()).into();
    let signed_at_snapshot = signer.sign(checkpoint_at_snapshot).await.unwrap();
    let mut db = MockDb::new();
    db.expect_retrieve_merkle_tree_insertion_by_leaf_index()
        .returning(move |index| match index {
            2 => Ok(Some(insertions[2])),
            3 => Ok(None),
            _ => panic!("must not replay pre-snapshot leaves"),
        });
    let mut syncer = MockCheckpointSyncer::new();
    syncer
        .expect_read_merkle_snapshot()
        .once()
        .return_once(move || Ok(Some(snapshot)));
    syncer
        .expect_fetch_checkpoint()
        .times(2)
        .returning(move |index| match index {
            1 => Ok(Some(signed_at_snapshot.clone())),
            2 => Ok(None),
            _ => panic!("must not fetch pre-snapshot checkpoints"),
        });
    let published = Arc::new(AtomicBool::new(false));
    let wrote = published.clone();
    syncer
        .expect_write_checkpoint()
        .once()
        .returning(move |checkpoint| {
            assert_eq!(checkpoint.value.index, 2);
            wrote.store(true, Ordering::SeqCst);
            Ok(())
        });
    syncer
        .expect_update_latest_index()
        .with(mockall::predicate::eq(2))
        .once()
        .returning(|_| Ok(()));
    syncer
        .expect_write_merkle_snapshot()
        .withf(|snapshot| snapshot.index == 2)
        .once()
        .returning(|_| Ok(()));
    let submitter = snapshot_test_submitter(domain, signer, syncer, db);
    let mut hook = MockMerkleTreeHook::new();
    hook.expect_latest_checkpoint()
        .once()
        .return_once(move |_| Ok(target));
    let reader = Arc::new(
        CheckpointReader::new(CheckpointConsensus::Majority, vec![Arc::new(hook)]).unwrap(),
    );
    let task = tokio::spawn(start_consensus_submitter(submitter, reader));
    for _ in 0..10 {
        tokio::time::advance(Duration::from_secs(1)).await;
        tokio::task::yield_now().await;
    }
    assert!(published.load(Ordering::SeqCst));
    assert!(!task.is_finished());
    task.abort();
    assert!(task.await.unwrap_err().is_cancelled());
}

#[tokio::test(start_paused = true)]
async fn consensus_live_signing_continues_while_history_uploads_retry() {
    let available = Arc::new(AtomicUsize::new(3));
    let signed = Arc::new(std::sync::Mutex::new(Vec::new()));
    let mut submitter = consensus_test_submitter(available.clone(), signed.clone());
    let history_ready = Arc::new(AtomicBool::new(false));
    let ready = history_ready.clone();
    let observed = signed.clone();
    let mut syncer = MockCheckpointSyncer::new();
    syncer
        .expect_read_merkle_snapshot()
        .once()
        .returning(|| Ok(None));
    syncer.expect_fetch_checkpoint().returning(|_| Ok(None));
    syncer
        .expect_write_checkpoint()
        .returning(move |checkpoint| {
            if checkpoint.value.index < 2 && !ready.load(Ordering::SeqCst) {
                return Err(eyre::eyre!("historical object unavailable"));
            }
            observed.lock().unwrap().push(checkpoint.value.index);
            Ok(())
        });
    // Historical uploads must never write the latest-index pointer.
    syncer
        .expect_update_latest_index()
        .withf(|index| *index >= 2)
        .times(2)
        .returning(|_| Ok(()));
    let snapshots = Arc::new(std::sync::Mutex::new(Vec::new()));
    let stored = snapshots.clone();
    let failed = Arc::new(AtomicBool::new(false));
    let fail_once = failed.clone();
    syncer
        .expect_write_merkle_snapshot()
        .returning(move |snapshot| {
            if snapshot.index == 3 && !fail_once.swap(true, Ordering::SeqCst) {
                return Err(eyre::eyre!("temporary snapshot write failure"));
            }
            stored.lock().unwrap().push(snapshot.index);
            Ok(())
        });
    submitter.checkpoint_syncer = Arc::new(syncer);
    let checkpoints = consensus_checkpoints(4);
    let indexed = available.clone();
    let mut hook = MockMerkleTreeHook::new();
    hook.expect_latest_checkpoint()
        .times(2)
        .returning(move |_| Ok(checkpoints[indexed.load(Ordering::SeqCst) - 1].clone()));
    let reader = Arc::new(
        CheckpointReader::new(CheckpointConsensus::Majority, vec![Arc::new(hook)]).unwrap(),
    );
    let task = tokio::spawn(start_consensus_submitter(submitter, reader));
    for _ in 0..10 {
        tokio::time::advance(Duration::from_secs(1)).await;
        tokio::task::yield_now().await;
    }
    assert_eq!(*signed.lock().unwrap(), vec![2]);
    available.store(4, Ordering::SeqCst);
    for _ in 0..10 {
        tokio::time::advance(Duration::from_secs(1)).await;
        tokio::task::yield_now().await;
    }
    assert_eq!(*signed.lock().unwrap(), vec![2, 3]);
    assert!(
        snapshots.lock().unwrap().is_empty(),
        "snapshot must not skip unpublished history"
    );
    history_ready.store(true, Ordering::SeqCst);
    for _ in 0..40 {
        tokio::time::advance(Duration::from_secs(1)).await;
        tokio::task::yield_now().await;
    }
    let mut all_signed = signed.lock().unwrap().clone();
    all_signed.sort_unstable();
    assert_eq!(all_signed, vec![0, 1, 2, 3]);
    // The single stored snapshot may coalesce complete ranges while uploads catch up.
    let snapshots = snapshots.lock().unwrap().clone();
    assert_eq!(snapshots.last(), Some(&3));
    assert!(failed.load(Ordering::SeqCst));
    assert!(snapshots.iter().all(|index| *index >= 2));
    assert!(snapshots.windows(2).all(|pair| pair[0] < pair[1]));
    assert!(!task.is_finished());
    task.abort();
    assert!(task.await.unwrap_err().is_cancelled());
}

#[tokio::test(start_paused = true)]
async fn consensus_later_history_stalls_do_not_block_live_signing_or_skip_snapshots() {
    let available = Arc::new(AtomicUsize::new(1));
    let signed = Arc::new(std::sync::Mutex::new(Vec::new()));
    let mut submitter = consensus_test_submitter(available.clone(), signed.clone());
    let metrics = submitter.metrics.clone();
    let history_ready = Arc::new(AtomicBool::new(false));
    let durable = Arc::new(std::sync::Mutex::new(std::collections::BTreeMap::<
        u32,
        SignedCheckpointWithMessageId,
    >::new()));
    let mut syncer = MockCheckpointSyncer::new();
    syncer
        .expect_read_merkle_snapshot()
        .once()
        .returning(|| Ok(None));
    let stored = durable.clone();
    syncer
        .expect_fetch_checkpoint()
        .returning(move |index| Ok(stored.lock().unwrap().get(&index).cloned()));
    let stored = durable.clone();
    let ready = history_ready.clone();
    let observed = signed.clone();
    syncer
        .expect_write_checkpoint()
        .returning(move |checkpoint| {
            let index = checkpoint.value.index;
            if index == 1 && !ready.load(Ordering::SeqCst) {
                return Err(eyre::eyre!("historical object unavailable"));
            }
            assert!(stored
                .lock()
                .unwrap()
                .insert(index, checkpoint.clone())
                .is_none());
            observed.lock().unwrap().push(index);
            Ok(())
        });
    let latest = Arc::new(std::sync::Mutex::new(Vec::new()));
    let observed = latest.clone();
    syncer.expect_update_latest_index().returning(move |index| {
        observed.lock().unwrap().push(index);
        Ok(())
    });
    let snapshots = Arc::new(std::sync::Mutex::new(Vec::new()));
    let observed = snapshots.clone();
    let stored = durable.clone();
    syncer
        .expect_write_merkle_snapshot()
        .returning(move |snapshot| {
            let stored = stored.lock().unwrap();
            assert!((0..=snapshot.index).all(|index| stored.contains_key(&index)));
            observed.lock().unwrap().push(snapshot.index);
            Ok(())
        });
    submitter.checkpoint_syncer = Arc::new(syncer);
    let checkpoints = consensus_checkpoints(6);
    let indexed = available.clone();
    let mut hook = MockMerkleTreeHook::new();
    hook.expect_latest_checkpoint()
        .times(4)
        .returning(move |_| Ok(checkpoints[indexed.load(Ordering::SeqCst) - 1].clone()));
    let reader = Arc::new(
        CheckpointReader::new(CheckpointConsensus::Majority, vec![Arc::new(hook)]).unwrap(),
    );
    let task = tokio::spawn(start_consensus_submitter(submitter, reader));
    // Complete the first batch, then stall history in the second while two more arrive.
    for count in [1, 3, 4, 6] {
        available.store(count, Ordering::SeqCst);
        for _ in 0..10 {
            tokio::time::advance(Duration::from_secs(1)).await;
            tokio::task::yield_now().await;
        }
        assert!(durable.lock().unwrap().contains_key(&(count as u32 - 1)));
        assert_eq!(*snapshots.lock().unwrap(), vec![0]);
    }
    assert_eq!(*signed.lock().unwrap(), vec![0, 2, 3, 5]);
    assert_eq!(metrics.merkle_tree_leaf_count.get(), 6);
    assert_eq!(metrics.backfill_merkle_tree_leaf_count.get(), 2);
    history_ready.store(true, Ordering::SeqCst);
    for _ in 0..40 {
        tokio::time::advance(Duration::from_secs(1)).await;
        tokio::task::yield_now().await;
    }
    assert_eq!(
        durable.lock().unwrap().keys().copied().collect::<Vec<_>>(),
        vec![0, 1, 2, 3, 4, 5]
    );
    assert_eq!(*latest.lock().unwrap(), vec![0, 2, 3, 5]);
    assert_eq!(*snapshots.lock().unwrap(), vec![0, 2, 5]);
    assert_eq!(metrics.merkle_tree_leaf_count.get(), 6);
    assert_eq!(metrics.backfill_merkle_tree_leaf_count.get(), 6);
    assert!(!task.is_finished());
    task.abort();
    assert!(task.await.unwrap_err().is_cancelled());
}

#[tokio::test(start_paused = true)]
async fn consensus_refreshes_ahead_checkpoint_during_continuous_websocket_progress() {
    let available = Arc::new(AtomicUsize::new(1));
    let signed = Arc::new(std::sync::Mutex::new(Vec::new()));
    let submitter = consensus_test_submitter(available.clone(), signed.clone());
    let checkpoints = consensus_checkpoints(1001);
    let reads = Arc::new(AtomicUsize::new(0));
    let calls = reads.clone();
    let indexed = available.clone();
    let mut hook = MockMerkleTreeHook::new();
    hook.expect_latest_checkpoint().returning(move |_| {
        let index = if calls.fetch_add(1, Ordering::SeqCst) == 0 {
            1000 // Transiently incorrect ahead response; subsequent reads recover.
        } else {
            indexed.load(Ordering::SeqCst) - 1
        };
        Ok(checkpoints[index].clone())
    });
    let reader = Arc::new(
        CheckpointReader::new(CheckpointConsensus::Majority, vec![Arc::new(hook)]).unwrap(),
    );
    let task = tokio::spawn(start_consensus_submitter(submitter, reader));
    tokio::task::yield_now().await;
    for count in 2..=51 {
        // Progress every second must not extend the captured sample's lifetime.
        available.store(count, Ordering::SeqCst);
        tokio::time::advance(Duration::from_secs(1)).await;
        tokio::task::yield_now().await;
    }
    assert!(
        reads.load(Ordering::SeqCst) >= 2,
        "must refresh despite continuous progress"
    );
    assert!(
        signed.lock().unwrap().iter().any(|index| *index >= 30),
        "must resume live signing"
    );
    assert!(!task.is_finished());
    task.abort();
    assert!(task.await.unwrap_err().is_cancelled());
}

#[tokio::test(start_paused = true)]
async fn consensus_refresh_preserves_reachable_targets_during_slow_replay() {
    let available = Arc::new(AtomicUsize::new(1));
    let signed = Arc::new(std::sync::Mutex::new(Vec::new()));
    let submitter = consensus_test_submitter(available.clone(), signed.clone());
    let checkpoints = consensus_checkpoints(200);
    let indexed = available.clone();
    let reads = Arc::new(AtomicUsize::new(0));
    let calls = reads.clone();
    let mut hook = MockMerkleTreeHook::new();
    hook.expect_latest_checkpoint().returning(move |_| {
        calls.fetch_add(1, Ordering::SeqCst);
        // The chain is consistently 45 insertions ahead of websocket delivery.
        Ok(checkpoints[indexed.load(Ordering::SeqCst) + 44].clone())
    });
    let reader = Arc::new(
        CheckpointReader::new(CheckpointConsensus::Majority, vec![Arc::new(hook)]).unwrap(),
    );
    let task = tokio::spawn(start_consensus_submitter(submitter, reader));
    tokio::task::yield_now().await;
    for count in 2..=61 {
        available.store(count, Ordering::SeqCst);
        tokio::time::advance(Duration::from_secs(1)).await;
        tokio::task::yield_now().await;
    }
    assert!(
        reads.load(Ordering::SeqCst) >= 2,
        "periodic endpoint refresh"
    );
    assert!(
        signed.lock().unwrap().contains(&45),
        "replay must reach the original target despite an advancing tip"
    );
    assert!(!task.is_finished());
    task.abort();
    assert!(task.await.unwrap_err().is_cancelled());
}

fn frontier_fixture(count: u32) -> IncrementalMerkleAtBlock {
    let mut tree = IncrementalMerkle::default();
    for i in 1..=count {
        tree.ingest(H256::from_low_u64_be(u64::from(i)));
    }
    IncrementalMerkleAtBlock {
        tree,
        block_height: Some(100),
    }
}

#[tokio::test]
async fn chain_frontier_requires_matching_rpc_threshold_and_tip_leaf() {
    for (ahead, matching, valid_leaf, accepted) in [
        (false, 2, true, true),
        (true, 2, true, true),
        (true, 1, true, false),
        (true, 2, false, false),
    ] {
        let submitter = consensus_test_submitter(Arc::default(), Arc::default());
        let mut hooks: Vec<Arc<dyn MerkleTreeHook>> = vec![];
        for i in 0..3 {
            let mut rpc = MockMerkleTreeHook::new();
            if i == 0 {
                rpc.expect_tree().once().returning(move |_| {
                    if ahead {
                        Ok(frontier_fixture(9))
                    } else {
                        Err(eyre::eyre!("offline").into())
                    }
                });
            } else {
                rpc.expect_tree().returning(|_| Ok(frontier_fixture(8)));
            }
            let mut vote = consensus_checkpoints(8).pop().expect("nonempty fixture");
            if i >= matching {
                vote.checkpoint.root = H256::zero();
            }
            rpc.expect_latest_checkpoint()
                .returning(move |_| Ok(vote.clone()));
            hooks.push(Arc::new(rpc));
        }
        let reader =
            CheckpointReader::new(CheckpointConsensus::Majority, hooks).expect("configured reader");
        let result = submitter
            .chain_start(&reader, |_, index, _, _| async move {
                let id = if valid_leaf {
                    H256::from_low_u64_be(8)
                } else {
                    H256::zero()
                };
                Ok(vec![(MerkleTreeInsertion::new(index, id), 100)])
            })
            .await;
        assert_eq!(result.is_ok_and(|v| v.is_some()), accepted);
    }
}

#[tokio::test(start_paused = true)]
async fn chain_frontier_tries_another_endpoint_after_candidate_timeout() {
    let submitter = consensus_test_submitter(Arc::default(), Arc::default());
    let mut hooks: Vec<Arc<dyn MerkleTreeHook>> = vec![];
    for _slot in 0..3 {
        let mut rpc = MockMerkleTreeHook::new();
        rpc.expect_tree().returning(|_| Ok(frontier_fixture(8)));
        rpc.expect_latest_checkpoint()
            .returning(|_| Ok(consensus_checkpoints(8).pop().expect("vote")));
        hooks.push(Arc::new(rpc));
    }
    let reader = CheckpointReader::new(CheckpointConsensus::Majority, hooks).expect("reader");
    let calls = Arc::new(AtomicUsize::new(0));
    let start = tokio::time::timeout(
        Duration::from_secs(30),
        submitter.chain_start(&reader, |_, index, _, _| {
            let calls = calls.clone();
            async move {
                if calls.fetch_add(1, Ordering::SeqCst) == 0 {
                    std::future::pending::<()>().await;
                }
                Ok(vec![(
                    MerkleTreeInsertion::new(index, H256::from_low_u64_be(8)),
                    100,
                )])
            }
        }),
    )
    .await
    .expect("next endpoint must be tried")
    .expect("frontier verification");
    assert!(start.is_some());
}

#[tokio::test(start_paused = true)]
async fn chain_frontier_timeout_retries_when_other_candidates_are_empty() {
    let submitter = consensus_test_submitter(Arc::default(), Arc::default());
    let mut hooks: Vec<Arc<dyn MerkleTreeHook>> = vec![];
    for slot in 0..3 {
        let mut rpc = MockMerkleTreeHook::new();
        rpc.expect_tree()
            .returning(move |_| Ok(frontier_fixture(if slot == 0 { 8 } else { 0 })));
        rpc.expect_latest_checkpoint()
            .returning(|_| Ok(consensus_checkpoints(8).pop().expect("vote")));
        hooks.push(Arc::new(rpc));
    }
    let reader = CheckpointReader::new(CheckpointConsensus::Majority, hooks).expect("reader");
    let result = tokio::time::timeout(
        Duration::from_secs(30),
        submitter.chain_start(&reader, |_, _, _, _| async {
            std::future::pending::<()>().await;
            unreachable!("page read must be cancelled")
        }),
    )
    .await
    .expect("candidate timeout");
    assert!(result.is_err(), "timeout must trigger bootstrap retry");
}

#[tokio::test]
async fn exact_frontier_votes_use_candidate_height_for_tip_leaf() {
    let submitter = consensus_test_submitter(Arc::default(), Arc::default());
    let mut hooks: Vec<Arc<dyn MerkleTreeHook>> = vec![];
    for slot in 0..3 {
        let mut rpc = MockMerkleTreeHook::new();
        if slot == 0 {
            rpc.expect_tree().returning(|_| Ok(frontier_fixture(8)));
        }
        let mut vote = consensus_checkpoints(if slot == 0 { 9 } else { 8 })
            .pop()
            .expect("vote");
        vote.block_height = Some(if slot == 0 { 1_000_000 } else { 100 });
        rpc.expect_latest_checkpoint()
            .returning(move |_| Ok(vote.clone()));
        if slot == 0 {
            rpc.expect_latest_checkpoint_at_block()
                .returning(|_| Err(eyre::eyre!("historical lookup unavailable").into()));
        }
        hooks.push(Arc::new(rpc));
    }
    let reader = CheckpointReader::new(CheckpointConsensus::Majority, hooks).expect("reader");
    let start = submitter
        .chain_start(&reader, |_, first, end, height| async move {
            if first == 7 {
                assert_eq!((end, height), (8, Some(100)));
                Ok(vec![(
                    MerkleTreeInsertion::new(first, H256::from_low_u64_be(8)),
                    100,
                )])
            } else {
                // A faster distant vote can trigger an extension before the
                // second exact vote arrives. It cannot verify the frontier.
                Err(eyre::eyre!("distant insertion unavailable"))
            }
        })
        .await
        .expect("frontier verification");
    assert!(start.is_some());
}

#[tokio::test]
async fn mixed_frontier_votes_scan_near_height_before_distant_tip() {
    let submitter = consensus_test_submitter(Arc::default(), Arc::default());
    let mut hooks: Vec<Arc<dyn MerkleTreeHook>> = vec![];
    for slot in 0..3 {
        let mut rpc = MockMerkleTreeHook::new();
        if slot == 0 {
            rpc.expect_tree().returning(|_| Ok(frontier_fixture(8)));
        }
        let mut vote = consensus_checkpoints(8 + slot).pop().expect("vote");
        vote.block_height = Some(match slot {
            0 => 100,
            1 => 110,
            _ => 1_000_000,
        });
        rpc.expect_latest_checkpoint()
            .returning(move |_| Ok(vote.clone()));
        if slot > 0 {
            rpc.expect_latest_checkpoint_at_block()
                .returning(|_| Err(eyre::eyre!("historical lookup unavailable").into()));
        }
        hooks.push(Arc::new(rpc));
    }
    let reader = CheckpointReader::new(CheckpointConsensus::Majority, hooks).expect("reader");
    let pages = Arc::new(std::sync::Mutex::new(Vec::new()));
    let seen = pages.clone();
    let start = submitter
        .chain_start(&reader, move |_, first, end, height| {
            let seen = seen.clone();
            async move {
                seen.lock().expect("pages").push((first, end, height));
                Ok(vec![(
                    MerkleTreeInsertion::new(first, H256::from_low_u64_be(u64::from(first) + 1)),
                    height.expect("voted height"),
                )])
            }
        })
        .await
        .expect("frontier verification");
    assert!(start.is_some());
    assert_eq!(
        *pages.lock().expect("pages"),
        vec![(7, 8, Some(100)), (8, 9, Some(110))]
    );
}

#[tokio::test(start_paused = true)]
async fn frontier_uses_matching_votes_without_waiting_for_surplus_endpoint() {
    let submitter = consensus_test_submitter(Arc::default(), Arc::default());
    let mut candidate = MockMerkleTreeHook::new();
    candidate
        .expect_tree()
        .returning(|_| Ok(frontier_fixture(8)));
    candidate
        .expect_latest_checkpoint()
        .returning(|_| Ok(consensus_checkpoints(8).pop().expect("candidate vote")));
    let mut near = consensus_checkpoints(9).pop().expect("near vote");
    near.block_height = Some(110);
    let mut far = consensus_checkpoints(10).pop().expect("far vote");
    far.block_height = Some(1_000_000);
    let hooks: Vec<Arc<dyn MerkleTreeHook>> = vec![
        Arc::new(candidate),
        Arc::new(DelayedCheckpointHook {
            delay: Duration::ZERO,
            historical_delay: Duration::ZERO,
            checkpoint: near.clone(),
        }),
        Arc::new(DelayedCheckpointHook {
            delay: Duration::ZERO,
            historical_delay: Duration::ZERO,
            checkpoint: near,
        }),
        Arc::new(DelayedCheckpointHook {
            delay: Duration::ZERO,
            historical_delay: Duration::from_secs(60),
            checkpoint: far,
        }),
    ];
    let reader = CheckpointReader::new(CheckpointConsensus::Majority, hooks).expect("reader");
    let start = tokio::time::timeout(
        Duration::from_secs(5),
        submitter.chain_start(&reader, |_, first, _, _| async move {
            Ok(vec![(
                MerkleTreeInsertion::new(first, H256::from_low_u64_be(u64::from(first) + 1)),
                110,
            )])
        }),
    )
    .await
    .expect("surplus endpoint must not block")
    .expect("verified frontier");
    assert!(start.is_some());
}

#[tokio::test(start_paused = true)]
async fn frontier_accepts_new_vote_while_distant_page_is_pending() {
    let submitter = consensus_test_submitter(Arc::default(), Arc::default());
    let mut candidate = MockMerkleTreeHook::new();
    candidate.expect_tree().returning(|_| {
        let mut tree = frontier_fixture(8);
        tree.block_height = None;
        Ok(tree)
    });
    candidate
        .expect_latest_checkpoint()
        .returning(|_| Ok(consensus_checkpoints(8).pop().expect("candidate vote")));
    let near = consensus_checkpoints(9).pop().expect("near vote");
    let far = consensus_checkpoints(100).pop().expect("far vote");
    let hooks: Vec<Arc<dyn MerkleTreeHook>> = vec![
        Arc::new(candidate),
        Arc::new(DelayedCheckpointHook {
            delay: Duration::ZERO,
            historical_delay: Duration::ZERO,
            checkpoint: near.clone(),
        }),
        Arc::new(DelayedCheckpointHook {
            delay: Duration::ZERO,
            historical_delay: Duration::ZERO,
            checkpoint: far,
        }),
        Arc::new(DelayedCheckpointHook {
            delay: Duration::from_secs(1),
            historical_delay: Duration::ZERO,
            checkpoint: near,
        }),
    ];
    let reader = CheckpointReader::new(CheckpointConsensus::Majority, hooks).expect("reader");
    let start = tokio::time::timeout(
        Duration::from_secs(5),
        submitter.chain_start(&reader, |_, first, end, _| async move {
            if end > 9 {
                sleep(Duration::from_secs(60)).await;
                return Err(eyre::eyre!("distant page unavailable"));
            }
            Ok(vec![(
                MerkleTreeInsertion::new(first, H256::from_low_u64_be(u64::from(first) + 1)),
                110,
            )])
        }),
    )
    .await
    .expect("new vote must preempt distant page")
    .expect("verified frontier");
    assert!(start.is_some());
}

#[tokio::test(start_paused = true)]
async fn frontier_retries_later_height_without_counting_bad_vote() {
    let submitter = consensus_test_submitter(Arc::default(), Arc::default());
    let mut candidate = MockMerkleTreeHook::new();
    candidate
        .expect_tree()
        .returning(|_| Ok(frontier_fixture(8)));
    candidate
        .expect_latest_checkpoint()
        .returning(|_| Ok(consensus_checkpoints(8).pop().expect("candidate vote")));
    let mut bad = consensus_checkpoints(9).pop().expect("early vote");
    bad.block_height = Some(105);
    bad.checkpoint.root = H256::zero();
    let mut good = consensus_checkpoints(10).pop().expect("later vote");
    good.block_height = Some(120);
    let hooks: Vec<Arc<dyn MerkleTreeHook>> = vec![
        Arc::new(candidate),
        Arc::new(DelayedCheckpointHook {
            delay: Duration::ZERO,
            historical_delay: Duration::ZERO,
            checkpoint: bad,
        }),
        Arc::new(DelayedCheckpointHook {
            delay: Duration::from_secs(1),
            historical_delay: Duration::ZERO,
            checkpoint: good,
        }),
    ];
    let reader = CheckpointReader::new(CheckpointConsensus::Majority, hooks).expect("reader");
    let heights = Arc::new(std::sync::Mutex::new(Vec::new()));
    let seen = heights.clone();
    let start = submitter
        .chain_start(&reader, move |_, first, _, height| {
            let seen = seen.clone();
            async move {
                seen.lock().expect("heights").push((first, height));
                if height == Some(105) {
                    return Err(eyre::eyre!("insertion is above this block"));
                }
                Ok(vec![(
                    MerkleTreeInsertion::new(first, H256::from_low_u64_be(u64::from(first) + 1)),
                    height.expect("voted height"),
                )])
            }
        })
        .await
        .expect("verified frontier");
    assert!(start.is_some());
    let heights = heights.lock().expect("heights");
    assert!(heights.contains(&(8, Some(105))));
    assert!(heights.contains(&(8, Some(120))));
    assert!(heights.contains(&(9, Some(120))));
}

#[tokio::test]
async fn announced_restart_without_a_publication_snapshot_cannot_skip_a_gap() {
    let mut submitter = consensus_test_submitter(Arc::default(), Arc::default());
    let mut store = MockCheckpointSyncer::new();
    store.expect_latest_index().return_once(|| Ok(Some(100)));
    submitter.checkpoint_syncer = Arc::new(store);
    let reader = CheckpointReader::single(Arc::new(MockMerkleTreeHook::new()));
    assert!(submitter
        .chain_start(&reader, |_, _, _, _| async {
            panic!("an announced restart must recover publication history")
        })
        .await
        .expect("frontier fixture")
        .is_none());
}

#[tokio::test]
async fn rpc_only_bootstrap_finds_last_insertion_on_quiet_block_indexed_chain() {
    let mut indexer = MockRecoveryIndexer::new();
    indexer
        .expect_sequence_count_at_block()
        .returning(|_| Ok(None));
    indexer
        .expect_fetch_logs_in_range()
        .times(3)
        .returning(|range| {
            if range == (97..=100) {
                return Err(eyre::eyre!("RPC range limit").into());
            }
            if range == (99..=100) {
                return Ok(vec![]);
            }
            assert_eq!(range, 97..=98);
            Ok(vec![(
                MerkleTreeInsertion::new(7, H256::from_low_u64_be(8)).into(),
                Default::default(),
            )])
        });
    let (mut recovery, _directory) = rpc_recovery_fixture(indexer);
    recovery.index_settings.chunk_size = 4;
    let page = recovery
        .frontier_page(None, 7, 8, Some(100), &std::sync::OnceLock::new())
        .await
        .expect("frontier fixture");
    assert_eq!(page[0].0.index(), 7);
}

#[tokio::test]
async fn rpc_frontier_fetches_only_the_insertion_block_when_counts_are_available() {
    let mut indexer = MockRecoveryIndexer::new();
    indexer
        .expect_sequence_count_at_block()
        .returning(|block| Ok(Some(if block < 111 { 7 } else { 8 })));
    indexer
        .expect_fetch_logs_in_range()
        .once()
        .returning(|range| {
            assert_eq!(range, 111..=111);
            Ok(vec![(
                MerkleTreeInsertion::new(7, H256::from_low_u64_be(8)).into(),
                Default::default(),
            )])
        });
    let (recovery, _directory) = rpc_recovery_fixture(indexer);
    let rows = recovery
        .frontier_page(None, 7, 8, Some(100000), &std::sync::OnceLock::new())
        .await
        .expect("tip insertion");
    assert_eq!(rows.len(), 1);
}

#[tokio::test]
async fn chain_bootstrap_signs_every_live_insertion_while_history_is_missing() {
    use crate::explorer::tests::{fixture, serve};
    let api = serve(|r| fixture(r, 8), 0, H256::zero()).await;
    let signed = Arc::new(std::sync::Mutex::new(Vec::new()));
    let mut submitter = consensus_test_submitter(Arc::default(), signed.clone());
    let (recovery, _dir) = rpc_recovery_fixture(MockRecoveryIndexer::new());
    let db = recovery.db;
    submitter.db = Arc::new(db.clone());
    let count = Arc::new(AtomicUsize::new(8));
    let observed = count.clone();
    let checkpoints = consensus_checkpoints(12);
    let mut rpc = MockMerkleTreeHook::new();
    rpc.expect_tree()
        .once()
        .returning(|_| Ok(frontier_fixture(8)));
    rpc.expect_latest_checkpoint()
        .returning(move |_| Ok(checkpoints[observed.load(Ordering::SeqCst) - 1].clone()));
    let reader = Arc::new(
        CheckpointReader::new(CheckpointConsensus::Majority, vec![Arc::new(rpc)])
            .expect("checkpoint reader"),
    );
    let live = submitter
        .chain_start(&reader, |_, a, b, _| api.page(a, b))
        .await
        .expect("verified fixture")
        .expect("snapshot")
        .resume(&db)
        .expect("seed last insertion");
    assert_eq!(live.count(), 7);
    let wake = Arc::new(Notify::new());
    submitter = submitter.with_checkpoint_wake(Some(wake.clone()));
    let metrics = submitter.metrics.clone();
    let task = tokio::spawn(submitter.consensus_checkpoint_submitter(
        reader,
        Some(IncrementalMerkle::default()),
        live,
    ));
    tokio::time::timeout(Duration::from_secs(5), async {
        while signed.lock().expect("signed checkpoints").is_empty() {
            tokio::task::yield_now().await;
        }
        // No socket, RPC log scan, or prior history was needed to publish the tip.
        assert_eq!(*signed.lock().expect("signed checkpoints"), [7]);
        // Four leaves in the same block while leaf zero is still unavailable.
        for index in 8..12 {
            let leaf = MerkleTreeInsertion::new(index, H256::from_low_u64_be(u64::from(index) + 1));
            db.store_tree_insertion(&leaf, 100).unwrap();
        }
        count.store(12, Ordering::SeqCst);
        wake.notify_one();
        while signed.lock().unwrap().len() < 5 {
            tokio::task::yield_now().await;
        }
        let mut live = signed.lock().unwrap().clone();
        live.sort_unstable();
        assert_eq!(live, [7, 8, 9, 10, 11]);
        assert_eq!(metrics.backfill_complete.get(), 0);
        assert_eq!(metrics.historical_reconstruction_leaf_count.get(), 0);
        for (leaf, height) in api.page(0, 7).await.expect("historical page") {
            db.store_tree_insertion(&leaf, height).expect("history");
        }
        while metrics.backfill_complete.get() == 0
            || metrics.historical_reconstruction_leaf_count.get() < 12
        {
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("published both live and pre-start checkpoints");
    let mut indices = signed.lock().expect("signed checkpoints").clone();
    assert_eq!(indices[0], 7);
    indices.sort_unstable();
    assert_eq!(indices, (0..12).collect::<Vec<_>>());
    task.abort();
}

#[tokio::test]
async fn signed_restart_replays_history_before_using_a_new_frontier() {
    let mut submitter = consensus_test_submitter(Arc::default(), Arc::default());
    let mut store = MockCheckpointSyncer::new();
    store.expect_latest_index().return_once(|| Ok(Some(3)));
    submitter.checkpoint_syncer = Arc::new(store);
    let reader = CheckpointReader::single(Arc::new(MockMerkleTreeHook::new()));
    assert!(submitter
        .chain_start(&reader, |_, _, _, _| async {
            panic!("signed restart must replay stored checkpoint history")
        })
        .await
        .expect("signed restart")
        .is_none());
}

#[tokio::test]
async fn first_signed_checkpoint_without_an_index_prevents_frontier_bootstrap() {
    let mut submitter = consensus_test_submitter(Arc::default(), Arc::default());
    let mut store = MockCheckpointSyncer::new();
    store.expect_latest_index().return_once(|| Ok(None));
    store
        .expect_has_checkpoint_objects()
        .return_once(|| Ok(true));
    submitter.checkpoint_syncer = Arc::new(store);
    let reader = CheckpointReader::single(Arc::new(MockMerkleTreeHook::new()));
    assert!(submitter
        .chain_start(&reader, |_, _, _, _| async {
            panic!("stored signature must be checked during historical replay")
        })
        .await
        .expect("crash window")
        .is_none());
}

#[tokio::test]
async fn live_only_publishes_intermediates_without_a_full_history_snapshot() {
    let signed = Arc::new(std::sync::Mutex::new(Vec::new()));
    let mut submitter = consensus_test_submitter(Arc::new(AtomicUsize::new(8)), signed.clone());
    let mut store = MockCheckpointSyncer::new();
    store.expect_fetch_checkpoint().returning(|_| Ok(None));
    let observed = signed.clone();
    store.expect_write_checkpoint().returning(move |cp| {
        observed
            .lock()
            .expect("signed checkpoint list")
            .push(cp.value.index);
        Ok(())
    });
    // Any full-history snapshot write fails this mock.
    submitter.checkpoint_syncer = Arc::new(store);
    let mut live = IncrementalMerkle::default();
    for i in 1..=4 {
        live.ingest(H256::from_low_u64_be(i));
    }
    let (send, receive) = watch::channel(None);
    send.send(consensus_checkpoints(8).pop())
        .expect("worker receiver");
    drop(send);
    submitter
        .checkpoint_history_submitter(None, live, receive)
        .await;
    let mut actual = signed.lock().expect("signed checkpoint list").clone();
    actual.sort_unstable();
    assert_eq!(actual, [4, 5, 6]); // The verifier has already published index 7.
}

#[tokio::test]
async fn pre_start_publication_persists_snapshot_without_a_live_target() {
    let signed = Arc::new(std::sync::Mutex::new(Vec::new()));
    let mut submitter = consensus_test_submitter(Arc::new(AtomicUsize::new(3)), signed.clone());
    let mut store = MockCheckpointSyncer::new();
    store.expect_fetch_checkpoint().returning(|_| Ok(None));
    store
        .expect_write_checkpoint()
        .returning(move |checkpoint| {
            signed
                .lock()
                .expect("signed checkpoints")
                .push(checkpoint.value.index);
            Ok(())
        });
    let persisted = Arc::new(AtomicBool::new(false));
    let wrote = persisted.clone();
    store
        .expect_write_merkle_snapshot()
        .returning(move |snapshot| {
            assert_eq!(snapshot.index, 2);
            wrote.store(true, Ordering::SeqCst);
            Ok(())
        });
    submitter.checkpoint_syncer = Arc::new(store);
    let mut live = IncrementalMerkle::default();
    for i in 1..=3 {
        live.ingest(H256::from_low_u64_be(i));
    }
    let (send, receive) = watch::channel(None);
    let metrics = submitter.metrics.clone();
    let task = tokio::spawn(submitter.checkpoint_history_submitter(
        Some(IncrementalMerkle::default()),
        live,
        receive,
    ));
    tokio::time::timeout(Duration::from_secs(5), async {
        while !persisted.load(Ordering::SeqCst) {
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("pre-start snapshot");
    assert_eq!(metrics.backfill_complete.get(), 1);
    drop(send);
    task.await.expect("history worker");
}

#[tokio::test(start_paused = true)]
async fn pre_start_recovery_mismatch_against_consensus_root_retries_without_reorg_flag() {
    // One log source keeps returning the same wrong leaves for a consensus-verified target.
    let mut indexer = MockRecoveryIndexer::new();
    indexer.expect_fetch_logs_in_range().returning(|range| {
        Ok(range
            .map(|index| {
                (
                    MerkleTreeInsertion::new(index, H256::from_low_u64_be(999)).into(),
                    hyperlane_core::LogMeta::default(),
                )
            })
            .collect())
    });
    let (mut recovery, _dir) = rpc_recovery_fixture(indexer);
    recovery.index_settings.mode = hyperlane_core::IndexMode::Sequence;
    recovery.index_settings.chunk_size = 10;
    for index in 0..3 {
        recovery
            .db
            .store_tree_insertion(
                &MerkleTreeInsertion::new(index, H256::from_low_u64_be(999)),
                0,
            )
            .expect("store fixture");
    }
    let mut submitter = consensus_test_submitter(Arc::new(AtomicUsize::new(3)), Arc::default());
    submitter.db = Arc::new(recovery.db.clone());
    submitter = submitter.with_insertion_recovery(recovery);
    let mut store = MockCheckpointSyncer::new();
    store.expect_write_reorg_status().never();
    store.expect_write_checkpoint().never();
    store.expect_write_merkle_snapshot().never();
    submitter.checkpoint_syncer = Arc::new(store);
    let mut live = IncrementalMerkle::default();
    for i in 1..=3 {
        live.ingest(H256::from_low_u64_be(i));
    }
    let (_send, receive) = watch::channel(None);
    let task = tokio::spawn(submitter.checkpoint_history_submitter(
        Some(IncrementalMerkle::default()),
        live,
        receive,
    ));
    for _ in 0..30 {
        tokio::time::advance(Duration::from_secs(1)).await;
        tokio::task::yield_now().await;
    }
    assert!(!task.is_finished(), "history must retry, not halt");
    task.abort();
    assert!(task.await.expect_err("cancel worker").is_cancelled());
}

// Mirror production startup: authenticate once, then pass that same tree to signing.
async fn start_consensus_submitter(submitter: ValidatorSubmitter, reader: Arc<CheckpointReader>) {
    let tree = submitter.restore_published_tree().await;
    submitter
        .consensus_checkpoint_submitter(reader, Some(tree.clone()), tree)
        .await;
}

#[tokio::test]
async fn consensus_votes_at_each_leaf_index_without_historical_rpc_queries() {
    for (policy, expected_index) in [
        (CheckpointConsensus::Quorum, 4),
        (CheckpointConsensus::Majority, 1),
    ] {
        let mut submitter = consensus_test_submitter(
            Arc::new(AtomicUsize::new(6)),
            Arc::new(std::sync::Mutex::new(Vec::new())),
        );
        submitter.checkpoint_consensus = policy;
        let checkpoints = consensus_checkpoints(6);
        let samples: Vec<_> = [0, 1, 4, 5]
            .map(|index| {
                let mut checkpoint = checkpoints[index].clone();
                checkpoint.block_height = None;
                Some(checkpoint)
            })
            .into();
        let mut tree = CheckpointTree::new(IncrementalMerkle::default());
        let CheckpointBatch::Verified { checkpoint, latest } =
            submitter.verify_checkpoint_batch(&mut tree, &samples).await
        else {
            panic!("different checkpoint indices must agree on a common prefix");
        };
        assert_eq!(checkpoint.index, expected_index);
        assert_eq!(latest.expect("new checkpoint").index, expected_index);
    }
}

#[tokio::test]
async fn quorum_allows_half_but_majority_blocks_split_or_failed_pool() {
    for policy in [CheckpointConsensus::Quorum, CheckpointConsensus::Majority] {
        for failures in [false, true] {
            let mut submitter = consensus_test_submitter(
                Arc::new(AtomicUsize::new(3)),
                Arc::new(std::sync::Mutex::new(Vec::new())),
            );
            submitter.checkpoint_consensus = policy;
            let checkpoints = consensus_checkpoints(3);
            let mut conflicting = checkpoints[2].clone();
            conflicting.checkpoint.root = H256::from_low_u64_be(999);
            let minority = if failures { None } else { Some(conflicting) };
            let samples = [
                Some(checkpoints[1].clone()),
                Some(checkpoints[2].clone()),
                minority.clone(),
                minority,
            ];
            let mut tree = CheckpointTree::new(IncrementalMerkle::default());
            let batch = submitter.verify_checkpoint_batch(&mut tree, &samples).await;
            if policy == CheckpointConsensus::Quorum {
                assert!(matches!(batch, CheckpointBatch::Verified { .. }));
                assert_eq!(tree.committed.index(), 1);
            } else {
                assert!(matches!(batch, CheckpointBatch::WaitingForRpc));
                assert_eq!(tree.committed.count(), 0);
            }
        }
    }
}

#[tokio::test]
async fn normal_consensus_recovery_requires_votes_before_repairing_or_signing() {
    for policy in [CheckpointConsensus::Quorum, CheckpointConsensus::Majority] {
        let required = policy.required(4);
        for matching in [required - 1, required] {
            let mut indexer = MockRecoveryIndexer::new();
            indexer
                .expect_fetch_logs_in_range()
                .once()
                .returning(|range| {
                    assert_eq!(range, 0..=2);
                    Ok((0..3)
                        .map(|index| {
                            (
                                MerkleTreeInsertion::new(
                                    index,
                                    H256::from_low_u64_be(u64::from(index) + 1),
                                )
                                .into(),
                                hyperlane_core::LogMeta::default(),
                            )
                        })
                        .collect())
                });
            let (mut recovery, _directory) = rpc_recovery_fixture(indexer);
            recovery.index_settings.mode = hyperlane_core::IndexMode::Sequence;
            recovery.index_settings.chunk_size = 10;
            for index in 0..3 {
                recovery
                    .db
                    .store_tree_insertion(
                        &MerkleTreeInsertion::new(index, H256::from_low_u64_be(999)),
                        0,
                    )
                    .unwrap();
            }
            let signed = Arc::new(std::sync::Mutex::new(Vec::new()));
            let mut submitter =
                consensus_test_submitter(Arc::new(AtomicUsize::new(3)), signed.clone());
            submitter.db = Arc::new(recovery.db.clone());
            submitter = submitter.with_insertion_recovery(recovery);
            submitter.checkpoint_consensus = policy;
            let checkpoints = consensus_checkpoints(3);
            let samples: Vec<_> = (0..4)
                .map(|i| {
                    let mut checkpoint = checkpoints[if i == 0 { 1 } else { 2 }].clone();
                    if i >= matching {
                        checkpoint.checkpoint.root = H256::from_low_u64_be(777);
                    }
                    // Neither this height nor a single matching root can authorize a repair.
                    checkpoint.block_height = Some(u64::MAX);
                    Some(checkpoint)
                })
                .collect();
            let mut tree = CheckpointTree::new(IncrementalMerkle::default());
            assert!(matches!(
                submitter.verify_checkpoint_batch(&mut tree, &samples).await,
                CheckpointBatch::WaitingForRpc
            ));
            let result = submitter
                .recover_checkpoint_batch(&mut tree, &samples)
                .await;
            if matching == required {
                let Some(CheckpointBatch::Verified { checkpoint, latest }) = result else {
                    panic!("recovery must reach configured agreement");
                };
                assert_eq!(checkpoint.index, 1);
                for index in 0..2 {
                    assert_eq!(
                        submitter
                            .db
                            .retrieve_merkle_tree_insertion_by_leaf_index(&index)
                            .unwrap()
                            .unwrap()
                            .message_id(),
                        H256::from_low_u64_be(u64::from(index) + 1)
                    );
                }
                // Index 2 was fetched but lies beyond the authenticated signing boundary.
                assert_eq!(
                    submitter
                        .db
                        .retrieve_merkle_tree_insertion_by_leaf_index(&2)
                        .unwrap()
                        .unwrap()
                        .message_id(),
                    H256::from_low_u64_be(999)
                );
                submitter
                    .sign_and_submit_checkpoints(std::iter::once(
                        latest.unwrap().into_checkpoint(checkpoint.checkpoint),
                    ))
                    .await;
                assert_eq!(*signed.lock().unwrap(), vec![1]);
                assert_eq!(tree.accumulated.count(), 2);
            } else {
                assert!(result.is_none());
                assert_eq!(tree.committed.count(), 0);
                assert!(signed.lock().unwrap().is_empty());
                assert_eq!(
                    submitter
                        .db
                        .retrieve_merkle_tree_insertion_by_leaf_index(&0)
                        .unwrap()
                        .unwrap()
                        .message_id(),
                    H256::from_low_u64_be(999)
                );
            }
        }
    }
}

#[tokio::test(start_paused = true)]
async fn rpc_indexed_insertions_wake_the_same_idle_verifier() {
    let available = Arc::new(AtomicUsize::new(1));
    let indexed = available.clone();
    let calls = Arc::new(AtomicUsize::new(0));
    let observed = calls.clone();
    let checkpoints = consensus_checkpoints(2);
    let mut hook = MockMerkleTreeHook::new();
    hook.expect_latest_checkpoint().returning(move |_| {
        observed.fetch_add(1, Ordering::SeqCst);
        Ok(checkpoints[indexed.load(Ordering::SeqCst) - 1].clone())
    });
    let reader = Arc::new(
        CheckpointReader::new(CheckpointConsensus::Majority, vec![Arc::new(hook)])
            .expect("test fixture"),
    );
    let (recovery, _directory) = rpc_recovery_fixture(MockRecoveryIndexer::new());
    let wake = Arc::new(Notify::new());
    let signed = Arc::new(std::sync::Mutex::new(Vec::new()));
    let submitter = consensus_test_submitter(available.clone(), signed.clone())
        .with_insertion_recovery(recovery)
        .with_checkpoint_wake(Some(wake.clone()));
    let task = tokio::spawn(start_consensus_submitter(submitter, reader));
    for _ in 0..200 {
        tokio::task::yield_now().await;
    }
    assert_eq!(*signed.lock().expect("test fixture"), vec![0]);
    tokio::time::advance(Duration::from_secs(10)).await;
    tokio::task::yield_now().await;
    assert_eq!(
        calls.load(Ordering::SeqCst),
        1,
        "no idle checkpoint RPC polling"
    );
    // RPC fallback persists and notifies exactly as WebSocket indexing does.
    available.store(2, Ordering::SeqCst);
    wake.notify_one();
    for _ in 0..200 {
        tokio::task::yield_now().await;
        if signed.lock().expect("test fixture").contains(&1) {
            break;
        }
    }
    assert_eq!(*signed.lock().expect("test fixture"), vec![0, 1]);
    assert_eq!(calls.load(Ordering::SeqCst), 2);
    task.abort();
    assert!(task.await.expect_err("cancelled task").is_cancelled());
}

#[tokio::test(start_paused = true)]
async fn healthy_websocket_idle_audit_detects_same_count_consensus_reorg() {
    for policy in [CheckpointConsensus::Quorum, CheckpointConsensus::Majority] {
        let mut committed = IncrementalMerkle::default();
        committed.ingest(H256::from_low_u64_be(1));
        let mut conflicting = consensus_checkpoints(1).pop().unwrap();
        conflicting.checkpoint.root = H256::from_low_u64_be(999);
        let hooks = (0..3)
            .map(|_| {
                let checkpoint = conflicting.clone();
                let mut hook = MockMerkleTreeHook::new();
                hook.expect_latest_checkpoint()
                    .returning(move |_| Ok(checkpoint.clone()));
                Arc::new(hook) as Arc<dyn MerkleTreeHook>
            })
            .collect();
        let reader = Arc::new(CheckpointReader::new(policy, hooks).unwrap());
        let mut syncer = MockCheckpointSyncer::new();
        let recorded = Arc::new(AtomicBool::new(false));
        let observed = recorded.clone();
        syncer
            .expect_write_reorg_status()
            .once()
            .returning(move |event| {
                assert_eq!(event.checkpoint_index, 0);
                observed.store(true, Ordering::SeqCst);
                Ok(())
            });
        let mut submitter = consensus_test_submitter(Arc::new(AtomicUsize::new(1)), Arc::default());
        submitter.checkpoint_syncer = Arc::new(syncer);
        let (recovery, _dir) = rpc_recovery_fixture(MockRecoveryIndexer::new());
        submitter = submitter.with_insertion_recovery(recovery);
        let task = tokio::spawn(submitter.consensus_checkpoint_submitter(
            reader,
            Some(committed.clone()),
            committed,
        ));
        tokio::task::yield_now().await;
        tokio::time::advance(Duration::from_secs(59)).await;
        tokio::task::yield_now().await;
        assert!(!task.is_finished());
        assert!(!recorded.load(Ordering::SeqCst));
        tokio::time::advance(Duration::from_secs(2)).await;
        assert!(task.await.unwrap_err().is_panic());
        assert!(recorded.load(Ordering::SeqCst));
    }
}

#[tokio::test]
async fn minority_conflict_at_committed_index_does_not_report_reorg() {
    let submitter = consensus_test_submitter(Arc::new(AtomicUsize::new(1)), Arc::default());
    let canonical = consensus_checkpoints(1).pop().unwrap();
    let mut conflicting = canonical.clone();
    conflicting.checkpoint.root = H256::from_low_u64_be(999);
    let mut committed = IncrementalMerkle::default();
    committed.ingest(H256::from_low_u64_be(1));
    let mut tree = CheckpointTree::new(committed);
    assert!(matches!(
        submitter
            .verify_checkpoint_batch(
                &mut tree,
                &[Some(canonical.clone()), Some(canonical), Some(conflicting)]
            )
            .await,
        CheckpointBatch::Verified { latest: None, .. }
    ));
}

#[tokio::test]
async fn consensus_does_not_replay_minority_tail_on_consecutive_advances() {
    let mut submitter = consensus_test_submitter(Arc::new(AtomicUsize::new(1000)), Arc::default());
    let reads = Arc::new(AtomicUsize::new(0));
    let observed = reads.clone();
    let mut db = MockDb::new();
    db.expect_retrieve_merkle_tree_insertion_by_leaf_index()
        .returning(move |index| {
            observed.fetch_add(1, Ordering::SeqCst);
            Ok(Some(MerkleTreeInsertion::new(
                *index,
                H256::from_low_u64_be(u64::from(*index) + 1),
            )))
        });
    submitter.db = Arc::new(db);
    let checkpoints = consensus_checkpoints(1000);
    let mut committed = IncrementalMerkle::default();
    for index in 0..100 {
        committed.ingest(H256::from_low_u64_be(index + 1));
    }
    let mut tree = CheckpointTree::new(committed);
    for index in [100, 101] {
        assert!(matches!(
            submitter
                .verify_checkpoint_batch(
                    &mut tree,
                    &[
                        Some(checkpoints[index].clone()),
                        Some(checkpoints[index].clone()),
                        Some(checkpoints[999].clone())
                    ]
                )
                .await,
            CheckpointBatch::Verified { .. }
        ));
        assert_eq!(tree.committed.index(), index as u32);
    }
    assert_eq!(reads.load(Ordering::SeqCst), 2);
    // Two higher samples can improve the signing boundary, so they must be replayed.
    let result = submitter
        .verify_checkpoint_batch(
            &mut tree,
            &[
                Some(checkpoints[102].clone()),
                Some(checkpoints[105].clone()),
                Some(checkpoints[106].clone()),
            ],
        )
        .await;
    assert!(
        matches!(result, CheckpointBatch::Verified { checkpoint, .. } if checkpoint.index == 105)
    );
}

#[tokio::test]
async fn rpc_recovery_repairs_only_the_prefix_verified_by_votes() {
    let mut indexer = MockRecoveryIndexer::new();
    indexer
        .expect_fetch_logs_in_range()
        .once()
        .returning(|range| {
            assert_eq!(range, 0..=2);
            Ok((0..2)
                .map(|index| {
                    (
                        MerkleTreeInsertion::new(
                            index,
                            H256::from_low_u64_be(u64::from(index) + 1),
                        )
                        .into(),
                        hyperlane_core::LogMeta::default(),
                    )
                })
                .collect())
        });
    let (mut recovery, _dir) = rpc_recovery_fixture(indexer);
    recovery.index_settings.mode = hyperlane_core::IndexMode::Sequence;
    recovery.index_settings.chunk_size = 10;
    {
        for index in 0..3 {
            recovery
                .db
                .store_tree_insertion(
                    &MerkleTreeInsertion::new(index, H256::from_low_u64_be(999)),
                    0,
                )
                .expect("store fixture");
        }
        let mut submitter = consensus_test_submitter(Arc::new(AtomicUsize::new(3)), Arc::default());
        submitter.db = Arc::new(recovery.db.clone());
        submitter = submitter.with_insertion_recovery(recovery);
        let checkpoints = consensus_checkpoints(3);
        let mut invented = checkpoints[2].clone();
        invented.checkpoint.root = H256::from_low_u64_be(555);
        let samples = [
            Some(checkpoints[1].clone()),
            Some(checkpoints[1].clone()),
            Some(invented),
        ];
        let mut tree = CheckpointTree::new(IncrementalMerkle::default());
        assert!(matches!(
            submitter.verify_checkpoint_batch(&mut tree, &samples).await,
            CheckpointBatch::WaitingForRpc
        ));
        assert!(
            matches!(submitter.recover_checkpoint_batch(&mut tree, &samples).await, Some(CheckpointBatch::Verified { checkpoint, .. }) if checkpoint.index == 1)
        );
        assert_eq!(
            submitter
                .db
                .retrieve_merkle_tree_insertion_by_leaf_index(&0)
                .expect("read")
                .expect("cached leaf")
                .message_id(),
            H256::from_low_u64_be(1)
        );
        assert_eq!(
            submitter
                .db
                .retrieve_merkle_tree_insertion_by_leaf_index(&2)
                .expect("read")
                .expect("cached leaf")
                .message_id(),
            H256::from_low_u64_be(999)
        );
    }
}

#[derive(Debug)]
struct SlowRecoveryIndexer {
    ranges: Arc<std::sync::Mutex<Vec<u32>>>,
    count_stalls: bool,
}
#[async_trait]
impl hyperlane_core::Indexer<MerkleTreeInsertion> for SlowRecoveryIndexer {
    async fn fetch_logs_in_range(
        &self,
        range: std::ops::RangeInclusive<u32>,
    ) -> ChainResult<
        Vec<(
            hyperlane_core::Indexed<MerkleTreeInsertion>,
            hyperlane_core::LogMeta,
        )>,
    > {
        self.ranges.lock().unwrap().push(*range.start());
        sleep(Duration::from_millis(200)).await;
        Ok(if *range.start() == 1_000_000 {
            vec![(
                MerkleTreeInsertion::new(0, H256::from_low_u64_be(1)).into(),
                hyperlane_core::LogMeta::default(),
            )]
        } else {
            vec![]
        })
    }
    async fn get_finalized_block_number(&self) -> ChainResult<u32> {
        Ok(1_000_000)
    }
}
#[async_trait]
impl hyperlane_core::SequenceAwareIndexer<MerkleTreeInsertion> for SlowRecoveryIndexer {
    async fn sequence_count_at_block(&self, block: u32) -> ChainResult<Option<u32>> {
        if self.count_stalls {
            std::future::pending().await
        } else {
            sleep(Duration::from_millis(100)).await;
            Ok(Some(u32::from(block >= 1_000_000)))
        }
    }

    async fn latest_sequence_count_and_tip(&self) -> ChainResult<(Option<u32>, u32)> {
        Ok((Some(1), 1_000_000))
    }
}

#[tokio::test]
async fn bootstrap_retries_unverified_explorer_leaves_only_with_rpc_indexing_enabled() {
    use crate::explorer::tests::{fixture, serve};
    use crate::merkle_tree_hook_sync::RecoverySource;

    for allow_rpc in [true, false] {
        let requests = Arc::new(AtomicUsize::new(0));
        let calls = requests.clone();
        let api = serve(
            move |r| {
                calls.fetch_add(1, Ordering::SeqCst);
                let mut data = fixture(r, 1);
                data["data"]["merkle_tree_insertions"]["insertions"][0]["message_id"] =
                    serde_json::json!(format!("{:#x}", H256::zero()));
                data
            },
            0,
            H256::zero(),
        )
        .await;
        let ranges = Arc::new(std::sync::Mutex::new(Vec::new()));
        let (mut recovery, _dir) = rpc_recovery_fixture(SlowRecoveryIndexer {
            ranges: ranges.clone(),
            count_stalls: true,
        });
        if !allow_rpc {
            recovery.source = RecoverySource::Explorer(api.clone());
        }
        let mut hook = MockMerkleTreeHook::new();
        hook.expect_tree().times(2).returning(|_| {
            let mut candidate = frontier_fixture(1);
            candidate.block_height = Some(1_000_000);
            Ok(candidate)
        });
        hook.expect_latest_checkpoint()
            .returning(|_| Ok(consensus_checkpoints(1).remove(0)));
        let reader = CheckpointReader::single(Arc::new(hook));
        let submitter = consensus_test_submitter(Arc::default(), Arc::default());
        // The optional count search never answers. The log scan must still get
        // its chance well within the 45-second deadline for a single attempt.
        let start = tokio::time::timeout(
            Duration::from_secs(15),
            submitter.bootstrap_frontier(&reader, &recovery, Some(&api)),
        )
        .await
        .expect("bounded bootstrap");
        assert_eq!(start.is_some(), allow_rpc);
        assert_eq!(
            requests.load(Ordering::SeqCst),
            if allow_rpc { 1 } else { 2 }
        );
        assert_eq!(
            ranges.lock().expect("RPC scans").len(),
            usize::from(allow_rpc)
        );
        assert_eq!(
            recovery
                .db
                .retrieve_merkle_tree_insertion_by_leaf_index(&0)
                .expect("stored insertion"),
            allow_rpc.then(|| MerkleTreeInsertion::new(0, H256::from_low_u64_be(1)))
        );
    }
}

#[tokio::test(start_paused = true)]
async fn eight_endpoint_bootstrap_scans_logs_after_count_lookup_stalls() {
    let ranges = Arc::new(std::sync::Mutex::new(Vec::new()));
    let (recovery, _directory) = rpc_recovery_fixture(SlowRecoveryIndexer {
        ranges: ranges.clone(),
        count_stalls: true,
    });
    let mut hooks: Vec<Arc<dyn MerkleTreeHook>> = vec![];
    for slot in 0..8 {
        let mut hook = MockMerkleTreeHook::new();
        if slot == 0 {
            hook.expect_tree().returning(|_| {
                let mut candidate = frontier_fixture(1);
                candidate.block_height = Some(1_000_000);
                Ok(candidate)
            });
        }
        hook.expect_latest_checkpoint()
            .returning(|_| Ok(consensus_checkpoints(1).pop().expect("vote")));
        hooks.push(Arc::new(hook));
    }
    let reader = CheckpointReader::new(CheckpointConsensus::Majority, hooks).expect("reader");
    let submitter = consensus_test_submitter(Arc::default(), Arc::default());
    let start = tokio::time::timeout(
        Duration::from_secs(5),
        submitter.bootstrap_frontier(&reader, &recovery, None),
    )
    .await
    .expect("bounded bootstrap");
    assert!(start.is_some());
    assert_eq!(*ranges.lock().expect("RPC scans"), vec![1_000_000]);
}

#[tokio::test(start_paused = true)]
async fn count_lookup_budget_starts_with_each_candidate_page() {
    let ranges = Arc::new(std::sync::Mutex::new(Vec::new()));
    let (mut recovery, _directory) = rpc_recovery_fixture(SlowRecoveryIndexer {
        ranges: ranges.clone(),
        count_stalls: false,
    });
    recovery.index_settings.chunk_size = 4;
    let mut candidate = MockMerkleTreeHook::new();
    candidate.expect_tree().returning(|_| {
        let mut tree = frontier_fixture(1);
        tree.block_height = Some(1_000_000);
        Ok(tree)
    });
    candidate
        .expect_latest_checkpoint()
        .returning(|_| Ok(consensus_checkpoints(1).pop().expect("vote")));
    let vote = consensus_checkpoints(1).pop().expect("vote");
    let mut hooks: Vec<Arc<dyn MerkleTreeHook>> = vec![Arc::new(candidate)];
    for _ in 1..8 {
        hooks.push(Arc::new(DelayedCheckpointHook {
            delay: Duration::from_secs(2),
            historical_delay: Duration::ZERO,
            checkpoint: vote.clone(),
        }));
    }
    let reader = CheckpointReader::new(CheckpointConsensus::Majority, hooks).expect("reader");
    let submitter = consensus_test_submitter(Arc::default(), Arc::default());
    let start = tokio::time::timeout(
        Duration::from_secs(5),
        submitter.bootstrap_frontier(&reader, &recovery, None),
    )
    .await
    .expect("candidate deadline");
    assert!(start.is_some());
    assert_eq!(*ranges.lock().expect("RPC scans"), vec![1_000_000]);
}

/// Explorer fails only after the one-second count budget would have elapsed.
/// The RPC count lookup must still get its budget and avoid a log scan.
#[tokio::test]
async fn slow_explorer_failure_leaves_the_count_lookup_budget() {
    use crate::explorer::tests::serve_async;

    let ranges = Arc::new(std::sync::Mutex::new(Vec::new()));
    let (mut recovery, _directory) = rpc_recovery_fixture(SlowRecoveryIndexer {
        ranges: ranges.clone(),
        count_stalls: false,
    });
    // A log scan would walk back from the tip in four-block ranges.
    recovery.index_settings.chunk_size = 4;
    let api = serve_async(
        |_| async {
            sleep(Duration::from_millis(1500)).await;
            serde_json::json!({"errors": [{"message": "unavailable"}]})
        },
        0,
        H256::zero(),
    )
    .await;
    let mut hook = MockMerkleTreeHook::new();
    hook.expect_tree().returning(|_| {
        let mut tree = frontier_fixture(1);
        tree.block_height = Some(1_000_000);
        Ok(tree)
    });
    hook.expect_latest_checkpoint()
        .returning(|_| Ok(consensus_checkpoints(1).pop().expect("vote")));
    let reader = CheckpointReader::single(Arc::new(hook));
    let submitter = consensus_test_submitter(Arc::default(), Arc::default());
    let start = tokio::time::timeout(
        Duration::from_secs(10),
        submitter.bootstrap_frontier(&reader, &recovery, Some(&api)),
    )
    .await
    .expect("bounded bootstrap");
    assert!(start.is_some());
    assert_eq!(*ranges.lock().expect("RPC scans"), vec![1_000_000]);
}

#[tokio::test(start_paused = true)]
async fn recovery_resumes_completed_ranges_after_resample_timeout() {
    let ranges = Arc::new(std::sync::Mutex::new(Vec::new()));
    let (mut recovery, _dir) = rpc_recovery_fixture(SlowRecoveryIndexer {
        ranges: ranges.clone(),
        count_stalls: true,
    });
    recovery.from_block = None;
    recovery.index_settings.chunk_size = 1000;
    let mut target = consensus_checkpoints(1).pop().unwrap();
    target.block_height = None;
    let mut progress = RecoveryProgress::default();
    assert!(tokio::time::timeout(
        CHECKPOINT_RECOVERY_TIMEOUT,
        recovery.fetch_insertions_with_progress(0, &target, &mut progress)
    )
    .await
    .is_err());
    let before = ranges.lock().unwrap().len();
    let leaves = tokio::time::timeout(
        CHECKPOINT_RECOVERY_TIMEOUT,
        recovery.fetch_insertions_with_progress(0, &target, &mut progress),
    )
    .await
    .unwrap()
    .unwrap();
    assert_eq!(leaves.len(), 1);
    let ranges = ranges.lock().unwrap();
    assert!(ranges[before] >= ranges[before - 1]);
    assert_eq!(ranges.iter().filter(|start| **start == 0).count(), 1);
    assert_eq!(*ranges.last().unwrap(), 1_000_000);
}

#[derive(Debug)]
struct DelayedCheckpointHook {
    delay: Duration,
    historical_delay: Duration,
    checkpoint: CheckpointAtBlock,
}
impl HyperlaneChain for DelayedCheckpointHook {
    fn domain(&self) -> &HyperlaneDomain {
        unreachable!()
    }
    fn provider(&self) -> Box<dyn HyperlaneProvider> {
        unreachable!()
    }
}
impl HyperlaneContract for DelayedCheckpointHook {
    fn address(&self) -> H256 {
        unreachable!()
    }
}
#[async_trait]
impl MerkleTreeHook for DelayedCheckpointHook {
    async fn tree(&self, _: &ReorgPeriod) -> ChainResult<IncrementalMerkleAtBlock> {
        unreachable!()
    }
    async fn count(&self, _: &ReorgPeriod) -> ChainResult<u32> {
        unreachable!()
    }
    async fn latest_checkpoint_at_block(&self, _: u64) -> ChainResult<CheckpointAtBlock> {
        sleep(self.historical_delay).await;
        Err(eyre::eyre!("historical lookup unavailable").into())
    }
    async fn latest_checkpoint(&self, _: &ReorgPeriod) -> ChainResult<CheckpointAtBlock> {
        sleep(self.delay).await;
        Ok(self.checkpoint.clone())
    }
}

#[tokio::test(start_paused = true)]
async fn consensus_signs_before_stalled_minority_but_waits_for_deciding_vote() {
    for conflicting in [false, true] {
        let checkpoint = consensus_checkpoints(1).pop().unwrap();
        let hooks = (0..3)
            .map(|i| {
                let mut checkpoint = checkpoint.clone();
                if conflicting && i == 0 {
                    checkpoint.checkpoint.root = H256::from_low_u64_be(999);
                }
                Arc::new(DelayedCheckpointHook {
                    checkpoint,
                    historical_delay: Duration::ZERO,
                    delay: if i == 2 {
                        Duration::from_secs(if conflicting { 5 } else { 60 })
                    } else {
                        Duration::ZERO
                    },
                }) as Arc<dyn MerkleTreeHook>
            })
            .collect();
        let reader = Arc::new(CheckpointReader::new(CheckpointConsensus::Majority, hooks).unwrap());
        let signed = Arc::new(std::sync::Mutex::new(Vec::new()));
        let submitter = consensus_test_submitter(Arc::new(AtomicUsize::new(1)), signed.clone());
        let task = tokio::spawn(submitter.consensus_checkpoint_submitter(
            reader,
            Some(IncrementalMerkle::default()),
            IncrementalMerkle::default(),
        ));
        tokio::time::advance(Duration::from_millis(10)).await;
        for _ in 0..20 {
            tokio::task::yield_now().await;
        }
        if conflicting {
            assert!(signed.lock().unwrap().is_empty());
            tokio::time::advance(Duration::from_secs(5)).await;
            for _ in 0..20 {
                tokio::task::yield_now().await;
            }
        }
        assert_eq!(*signed.lock().unwrap(), vec![0]);
        task.abort();
        assert!(task.await.unwrap_err().is_cancelled());
    }
}

#[derive(Debug)]
struct ReplayTriggeredCheckpointHook {
    ready: Arc<Notify>,
    index: Arc<AtomicUsize>,
    checkpoints: Vec<CheckpointAtBlock>,
}
impl HyperlaneChain for ReplayTriggeredCheckpointHook {
    fn domain(&self) -> &HyperlaneDomain {
        unreachable!()
    }
    fn provider(&self) -> Box<dyn HyperlaneProvider> {
        unreachable!()
    }
}
impl HyperlaneContract for ReplayTriggeredCheckpointHook {
    fn address(&self) -> H256 {
        unreachable!()
    }
}
#[async_trait]
impl MerkleTreeHook for ReplayTriggeredCheckpointHook {
    async fn tree(&self, _: &ReorgPeriod) -> ChainResult<IncrementalMerkleAtBlock> {
        unreachable!()
    }
    async fn count(&self, _: &ReorgPeriod) -> ChainResult<u32> {
        unreachable!()
    }
    async fn latest_checkpoint_at_block(&self, _: u64) -> ChainResult<CheckpointAtBlock> {
        unreachable!()
    }
    async fn latest_checkpoint(&self, _: &ReorgPeriod) -> ChainResult<CheckpointAtBlock> {
        self.ready.notified().await;
        Ok(self.checkpoints[self.index.load(Ordering::SeqCst)].clone())
    }
}

#[tokio::test(start_paused = true)]
async fn consensus_loop_consumes_ready_and_mid_replay_votes_before_minority_tail() {
    for during_replay in [false, true] {
        let checkpoints = consensus_checkpoints(1000);
        let frontier = Arc::new(AtomicUsize::new(100));
        let ready = Arc::new(Notify::new());
        let mut hooks: Vec<Arc<dyn MerkleTreeHook>> = Vec::new();
        for slot in 0..3 {
            if slot == 2 && during_replay {
                hooks.push(Arc::new(ReplayTriggeredCheckpointHook {
                    ready: ready.clone(),
                    index: frontier.clone(),
                    checkpoints: checkpoints.clone(),
                }));
            } else {
                let mut hook = MockMerkleTreeHook::new();
                let checkpoints = checkpoints.clone();
                let frontier = frontier.clone();
                hook.expect_latest_checkpoint().returning(move |_| {
                    Ok(checkpoints[if slot == 0 {
                        999
                    } else {
                        frontier.load(Ordering::SeqCst)
                    }]
                    .clone())
                });
                hooks.push(Arc::new(hook));
            }
        }
        let reader = Arc::new(CheckpointReader::new(CheckpointConsensus::Majority, hooks).unwrap());
        let reads = Arc::new(std::sync::Mutex::new(Vec::new()));
        let observed = reads.clone();
        let mut db = MockDb::new();
        db.expect_retrieve_merkle_tree_insertion_by_leaf_index()
            .returning(move |index| {
                observed.lock().unwrap().push(*index);
                if *index >= 200 {
                    ready.notify_one();
                }
                Ok(Some(MerkleTreeInsertion::new(
                    *index,
                    H256::from_low_u64_be(u64::from(*index) + 1),
                )))
            });
        let signed = Arc::new(std::sync::Mutex::new(Vec::new()));
        let mut submitter =
            consensus_test_submitter(Arc::new(AtomicUsize::new(1000)), signed.clone());
        submitter.db = Arc::new(db);
        // Exercise normal-mode polling without the lightmode idle insertion probe.
        let (recovery, _dir) = rpc_recovery_fixture(MockRecoveryIndexer::new());
        submitter = submitter.with_insertion_recovery(recovery);
        let mut committed = IncrementalMerkle::default();
        for index in 0..100 {
            committed.ingest(H256::from_low_u64_be(index + 1));
        }
        let task = tokio::spawn(submitter.consensus_checkpoint_submitter(
            reader,
            Some(committed.clone()),
            committed,
        ));
        for target in [100, 101] {
            frontier.store(target, Ordering::SeqCst);
            for _ in 0..20 {
                for _ in 0..20 {
                    tokio::task::yield_now().await;
                }
                if signed.lock().unwrap().contains(&(target as u32)) {
                    break;
                }
                tokio::time::advance(Duration::from_secs(1)).await;
            }
            assert!(
                signed.lock().unwrap().contains(&(target as u32)),
                "failed to sign {target}"
            );
        }
        task.abort();
        assert!(task.await.unwrap_err().is_cancelled());
        let reads = reads.lock().unwrap();
        if during_replay {
            assert!(
                reads.iter().all(|index| *index < 400),
                "replay must consume the deciding vote at the next bounded step: {reads:?}"
            );
        } else {
            // Availability checks, live replay and history: at most three reads
            // per new insertion, never the distant minority tail at 900+899.
            assert!(reads.len() <= 6, "unnecessary replay reads: {reads:?}");
            assert!(reads.iter().all(|index| [100, 101].contains(index)));
        }
    }
}

#[tokio::test(start_paused = true)]
async fn classic_signing_keeps_snapshots_current_after_initial_retry() {
    let available = Arc::new(AtomicUsize::new(1));
    let wake = Arc::new(Notify::new());
    let mut submitter = consensus_test_submitter(available.clone(), Arc::default())
        .with_checkpoint_wake(Some(wake.clone()));
    let tip = available.clone();
    let checkpoints = consensus_checkpoints(3);
    let mut hook = MockMerkleTreeHook::new();
    hook.expect_domain().return_const(dummy_domain(0, "test"));
    hook.expect_address().return_const(H256::zero());
    hook.expect_latest_checkpoint()
        .returning(move |_| Ok(checkpoints[tip.load(Ordering::SeqCst) - 1].clone()));
    submitter.merkle_tree_hook = Arc::new(hook);

    let (snapshots, mut writes) = tokio::sync::mpsc::unbounded_channel();
    let (checkpoints, mut signatures) = tokio::sync::mpsc::unbounded_channel();
    let mut store = MockCheckpointSyncer::new();
    store.expect_fetch_checkpoint().returning(|_| Ok(None));
    store.expect_update_latest_index().returning(|_| Ok(()));
    store.expect_write_checkpoint().returning(move |cp| {
        checkpoints.send(cp.value.index).expect("record signature");
        Ok(())
    });
    store
        .expect_write_merkle_snapshot()
        .returning(move |snapshot| {
            snapshots.send(snapshot.index).expect("record snapshot");
            if snapshot.index == 0 {
                return Err(eyre::eyre!("bucket unavailable"));
            }
            Ok(())
        });
    submitter.checkpoint_syncer = Arc::new(store);
    let tree = IncrementalMerkle::default();
    submitter.start_historical_publication(&tree);
    let task = tokio::spawn(submitter.checkpoint_submitter(tree, published_prefix()));
    tokio::time::timeout(Duration::from_secs(15), async {
        assert_eq!(signatures.recv().await, Some(0));
        assert_eq!(writes.recv().await, Some(0));
        available.store(2, Ordering::SeqCst);
        wake.notify_one();
        assert_eq!(signatures.recv().await, Some(1));
        assert_eq!(writes.recv().await, Some(1));
        available.store(3, Ordering::SeqCst);
        wake.notify_one();
        assert_eq!(signatures.recv().await, Some(2));
        assert_eq!(writes.recv().await, Some(2));
    })
    .await
    .expect("signing and snapshot retry progress");
    task.abort();
    assert!(task.await.expect_err("cancel worker").is_cancelled());
}

/// A prefix that is already fully published, as after a restored start.
fn published_prefix() -> Option<oneshot::Receiver<()>> {
    let (published, prefix) = oneshot::channel();
    published.send(()).expect("receiver alive");
    Some(prefix)
}

#[tokio::test(start_paused = true)]
async fn classic_signing_advances_snapshots_after_restored_start() {
    let available = Arc::new(AtomicUsize::new(1));
    let wake = Arc::new(Notify::new());
    let mut submitter = consensus_test_submitter(available.clone(), Arc::default())
        .with_checkpoint_wake(Some(wake.clone()));
    let tip = available.clone();
    let checkpoints = consensus_checkpoints(3);
    let mut hook = MockMerkleTreeHook::new();
    hook.expect_domain().return_const(dummy_domain(0, "test"));
    hook.expect_address().return_const(H256::zero());
    hook.expect_latest_checkpoint()
        .returning(move |_| Ok(checkpoints[tip.load(Ordering::SeqCst) - 1].clone()));
    submitter.merkle_tree_hook = Arc::new(hook);
    let (snapshots, mut writes) = tokio::sync::mpsc::unbounded_channel();
    let mut store = MockCheckpointSyncer::new();
    store.expect_fetch_checkpoint().returning(|_| Ok(None));
    store.expect_update_latest_index().returning(|_| Ok(()));
    store.expect_write_checkpoint().returning(|_| Ok(()));
    store
        .expect_write_merkle_snapshot()
        .returning(move |snapshot| {
            snapshots.send(snapshot.index).expect("record snapshot");
            Ok(())
        });
    submitter.checkpoint_syncer = Arc::new(store);
    // A restart restores the published prefix through leaf 0.
    let mut tree = IncrementalMerkle::default();
    tree.ingest(H256::from_low_u64_be(1));
    let task = tokio::spawn(submitter.checkpoint_submitter(tree, published_prefix()));
    tokio::time::timeout(Duration::from_secs(15), async {
        available.store(2, Ordering::SeqCst);
        wake.notify_one();
        assert_eq!(writes.recv().await, Some(1));
    })
    .await
    .expect("restored signer advances its snapshot");
    // Idle audits that find no new leaf must not rewrite the same snapshot.
    for _ in 0..120 {
        tokio::time::advance(Duration::from_secs(1)).await;
        tokio::task::yield_now().await;
    }
    assert!(writes.try_recv().is_err(), "duplicate snapshot write");
    tokio::time::timeout(Duration::from_secs(15), async {
        available.store(3, Ordering::SeqCst);
        wake.notify_one();
        assert_eq!(writes.recv().await, Some(2));
    })
    .await
    .expect("restored signer advances its snapshot again");
    task.abort();
    assert!(task.await.expect_err("cancel worker").is_cancelled());
}

#[tokio::test(start_paused = true)]
async fn classic_tip_snapshots_wait_for_the_published_prefix() {
    let available = Arc::new(AtomicUsize::new(2));
    let wake = Arc::new(Notify::new());
    let mut submitter = consensus_test_submitter(available.clone(), Arc::default())
        .with_checkpoint_wake(Some(wake.clone()));
    let tip = available.clone();
    let checkpoints = consensus_checkpoints(3);
    let mut hook = MockMerkleTreeHook::new();
    hook.expect_domain().return_const(dummy_domain(0, "test"));
    hook.expect_address().return_const(H256::zero());
    hook.expect_latest_checkpoint()
        .returning(move |_| Ok(checkpoints[tip.load(Ordering::SeqCst) - 1].clone()));
    submitter.merkle_tree_hook = Arc::new(hook);
    let (snapshots, mut writes) = tokio::sync::mpsc::unbounded_channel();
    let (signatures, mut signed) = tokio::sync::mpsc::unbounded_channel();
    let mut store = MockCheckpointSyncer::new();
    store.expect_fetch_checkpoint().returning(|_| Ok(None));
    store.expect_update_latest_index().returning(|_| Ok(()));
    store.expect_write_checkpoint().returning(move |cp| {
        signatures.send(cp.value.index).expect("record signature");
        Ok(())
    });
    store
        .expect_write_merkle_snapshot()
        .returning(move |snapshot| {
            snapshots.send(snapshot.index).expect("record snapshot");
            Ok(())
        });
    submitter.checkpoint_syncer = Arc::new(store);
    // The startup frontier is leaf 0; a backfill worker still owns checkpoint 0.
    let mut tree = IncrementalMerkle::default();
    tree.ingest(H256::from_low_u64_be(1));
    let (published, prefix) = oneshot::channel();
    let task = tokio::spawn(submitter.checkpoint_submitter(tree, Some(prefix)));
    tokio::time::timeout(Duration::from_secs(15), async {
        assert_eq!(signed.recv().await, Some(1));
        available.store(3, Ordering::SeqCst);
        wake.notify_one();
        assert_eq!(signed.recv().await, Some(2));
    })
    .await
    .expect("tip signs while the prefix is pending");
    for _ in 0..10 {
        tokio::time::advance(Duration::from_secs(1)).await;
        tokio::task::yield_now().await;
    }
    assert!(
        writes.try_recv().is_err(),
        "snapshot ahead of an unpublished prefix"
    );
    published.send(()).expect("tip worker alive");
    let write = tokio::time::timeout(Duration::from_secs(15), writes.recv())
        .await
        .expect("snapshot after the prefix is published");
    assert_eq!(write, Some(2));
    task.abort();
    assert!(task.await.expect_err("cancel worker").is_cancelled());
}

#[tokio::test(start_paused = true)]
async fn single_checkpoint_websocket_skips_idle_reads_and_verifies_pending_insertions() {
    let available = Arc::new(AtomicUsize::new(1));
    let signed = Arc::new(std::sync::Mutex::new(Vec::new()));
    let wake = Arc::new(Notify::new());
    let mut submitter = consensus_test_submitter(available.clone(), signed.clone())
        .with_checkpoint_wake(Some(wake.clone()));
    let checkpoints = consensus_checkpoints(2);
    let calls = Arc::new(AtomicUsize::new(0));
    let observed = calls.clone();
    let mut hook = MockMerkleTreeHook::new();
    hook.expect_domain().return_const(dummy_domain(0, "test"));
    hook.expect_address().return_const(H256::zero());
    hook.expect_latest_checkpoint()
        .times(2)
        .returning(move |_| {
            let call = observed.fetch_add(1, Ordering::SeqCst);
            Ok(checkpoints[call].clone())
        });
    submitter.merkle_tree_hook = Arc::new(hook);
    let mut tree = IncrementalMerkle::default();
    tree.ingest(H256::from_low_u64_be(1));
    let task = tokio::spawn(submitter.checkpoint_submitter(tree, None));
    for _ in 0..10 {
        tokio::time::advance(Duration::from_secs(1)).await;
        tokio::task::yield_now().await;
    }
    assert_eq!(calls.load(Ordering::SeqCst), 0);
    available.store(2, Ordering::SeqCst);
    wake.notify_one();
    for _ in 0..10 {
        tokio::time::advance(Duration::from_secs(1)).await;
        tokio::task::yield_now().await;
    }
    assert_eq!(
        calls.load(Ordering::SeqCst),
        2,
        "pending leaf retries until finality, then goes idle"
    );
    assert_eq!(*signed.lock().unwrap(), vec![1]);
    assert!(!task.is_finished());
    task.abort();
    assert!(task.await.unwrap_err().is_cancelled());
}

#[tokio::test(start_paused = true)]
async fn healthy_websocket_idle_audit_detects_same_count_single_provider_reorg() {
    let mut submitter = consensus_test_submitter(Arc::new(AtomicUsize::new(1)), Arc::default());
    let mut reporter = MockReorgReporter::new();
    reporter
        .expect_report_with_reorg_period()
        .once()
        .return_once(|_| {});
    submitter.reorg_reporter = Some(Arc::new(reporter));
    let mut committed = IncrementalMerkle::default();
    committed.ingest(H256::from_low_u64_be(1));
    let mut conflicting = consensus_checkpoints(1).pop().unwrap();
    conflicting.checkpoint.root = H256::from_low_u64_be(999);
    let mut hook = MockMerkleTreeHook::new();
    hook.expect_domain().return_const(dummy_domain(0, "test"));
    hook.expect_address().return_const(H256::zero());
    hook.expect_latest_checkpoint()
        .once()
        .return_once(move |_| Ok(conflicting));
    submitter.merkle_tree_hook = Arc::new(hook);
    let recorded = Arc::new(AtomicBool::new(false));
    let observed = recorded.clone();
    let mut syncer = MockCheckpointSyncer::new();
    syncer
        .expect_write_reorg_status()
        .once()
        .returning(move |_| {
            observed.store(true, Ordering::SeqCst);
            Ok(())
        });
    submitter.checkpoint_syncer = Arc::new(syncer);
    let task = tokio::spawn(submitter.checkpoint_submitter(committed, None));
    tokio::task::yield_now().await;
    tokio::time::advance(Duration::from_secs(59)).await;
    tokio::task::yield_now().await;
    assert!(!task.is_finished());
    assert!(!recorded.load(Ordering::SeqCst));
    tokio::time::advance(Duration::from_secs(2)).await;
    assert!(task.await.unwrap_err().is_panic());
    assert!(recorded.load(Ordering::SeqCst));
}

#[tokio::test]
async fn snapshot_restore_rejects_foreign_signer_and_checkpoint_fields() {
    for field in ["signer", "domain", "hook", "index", "root"] {
        let (domain, _, mut checkpoint, target, snapshot) = three_leaf_snapshot_fixture();
        let signer: Signers = ethers::signers::LocalWallet::new(&mut rand::thread_rng()).into();
        match field {
            "domain" => checkpoint.checkpoint.mailbox_domain += 1,
            "hook" => checkpoint.checkpoint.merkle_tree_hook_address = H256::repeat_byte(1),
            "index" => checkpoint.checkpoint.index += 1,
            "root" => checkpoint.checkpoint.root = H256::repeat_byte(1),
            _ => {}
        }
        let signed = if field == "signer" {
            let other: Signers = ethers::signers::LocalWallet::new(&mut rand::thread_rng()).into();
            other.sign(checkpoint).await.unwrap()
        } else {
            signer.sign(checkpoint).await.unwrap()
        };
        let mut syncer = MockCheckpointSyncer::new();
        syncer
            .expect_read_merkle_snapshot()
            .once()
            .return_once(move || Ok(Some(snapshot)));
        syncer
            .expect_fetch_checkpoint()
            .once()
            .return_once(move |_| Ok(Some(signed)));
        let submitter = snapshot_test_submitter(domain, signer, syncer, MockDb::new());
        assert!(
            submitter
                .restored_snapshot_tree(target.index)
                .await
                .is_none(),
            "{field}"
        );
    }
}

#[tokio::test]
async fn snapshot_restore_rejects_future_and_malformed_frontiers_before_checkpoint_get() {
    for mutation in ["future", "index", "root", "truncated", "count"] {
        let (domain, _, _, target, mut snapshot) = three_leaf_snapshot_fixture();
        let mut target_index = target.index;
        match mutation {
            "future" => target_index = 0,
            "index" => snapshot.index = 0,
            "root" => snapshot.root = H256::repeat_byte(1),
            "truncated" => {
                snapshot.tree.pop();
            }
            "count" => {
                snapshot.tree[1024..].fill(0);
            }
            _ => unreachable!(),
        }
        let signer: Signers = ethers::signers::LocalWallet::new(&mut rand::thread_rng()).into();
        let mut syncer = MockCheckpointSyncer::new();
        syncer
            .expect_read_merkle_snapshot()
            .once()
            .return_once(move || Ok(Some(snapshot)));
        let submitter = snapshot_test_submitter(domain, signer, syncer, MockDb::new());
        assert!(
            submitter
                .restored_snapshot_tree(target_index)
                .await
                .is_none(),
            "{mutation}"
        );
    }
}

#[tokio::test]
async fn authenticated_snapshot_cannot_authorize_a_conflicting_canonical_tail() {
    let (domain, insertions, checkpoint, mut target, snapshot) = three_leaf_snapshot_fixture();
    let signer: Signers = ethers::signers::LocalWallet::new(&mut rand::thread_rng()).into();
    let signed = signer.sign(checkpoint).await.unwrap();
    let mut syncer = MockCheckpointSyncer::new();
    syncer
        .expect_read_merkle_snapshot()
        .once()
        .return_once(move || Ok(Some(snapshot)));
    syncer
        .expect_fetch_checkpoint()
        .once()
        .return_once(move |_| Ok(Some(signed)));
    let mut db = MockDb::new();
    db.expect_retrieve_merkle_tree_insertion_by_leaf_index()
        .with(mockall::predicate::eq(2))
        .once()
        .return_once(move |_| Ok(Some(insertions[2])));
    let submitter = snapshot_test_submitter(domain, signer, syncer, db);
    let restored = submitter
        .restored_snapshot_tree(target.index)
        .await
        .unwrap();
    let committed_root = restored.root();
    let mut tree = CheckpointTree::new(restored);
    target.checkpoint.root = H256::repeat_byte(42);
    let batch = submitter
        .verify_checkpoint_batch(&mut tree, &[Some(target)])
        .await;
    assert!(matches!(batch, CheckpointBatch::WaitingForRpc));
    assert_eq!(tree.committed.index(), 1);
    assert_eq!(tree.committed.root(), committed_root);
    // No signing/publication mock is configured: neither may be called.
    assert!(submitter.readiness.snapshot().signing_blocked);
}

#[tokio::test]
async fn future_authenticated_snapshot_waits_for_canonical_rpc_progress() {
    let (domain, _, checkpoint, mut target, snapshot) = three_leaf_snapshot_fixture();
    let signer: Signers = ethers::signers::LocalWallet::new(&mut rand::thread_rng()).into();
    let signed = signer.sign(checkpoint).await.unwrap();
    let mut syncer = MockCheckpointSyncer::new();
    syncer
        .expect_read_merkle_snapshot()
        .once()
        .return_once(move || Ok(Some(snapshot)));
    syncer
        .expect_fetch_checkpoint()
        .once()
        .return_once(move |_| Ok(Some(signed)));
    let submitter = snapshot_test_submitter(domain, signer, syncer, MockDb::new());
    let restored = submitter.restore_published_tree().await;
    let mut tree = CheckpointTree::new(restored);
    target.checkpoint.index = 0;
    let batch = submitter
        .verify_checkpoint_batch(&mut tree, &[Some(target)])
        .await;
    assert!(matches!(batch, CheckpointBatch::WaitingForRpc));
    assert_eq!(tree.committed.index(), 1);
    assert!(submitter.readiness.snapshot().signing_blocked);
}
