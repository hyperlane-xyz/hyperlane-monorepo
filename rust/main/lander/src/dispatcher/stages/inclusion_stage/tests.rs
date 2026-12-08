use std::sync::{
    atomic::{AtomicUsize, Ordering},
    Arc,
};
use std::time::Duration;

use tokio::sync::mpsc;
use tokio::time::sleep;

use crate::dispatcher::{
    metrics::DispatcherMetrics, DispatcherState, DropTransactionOutcome, InclusionStage,
    InclusionStagePool, PayloadDb, TransactionDb, MAX_PENDING_DROP_REQUESTS,
};
use crate::error::LanderError;
use crate::payload::{DropReason as PayloadDropReason, PayloadStatus};
use crate::tests::test_utils::{
    are_all_txs_in_pool, are_no_txs_in_pool, create_random_txs_and_store_them, dummy_tx,
    initialize_payload_db, tmp_dbs, MockAdapter,
};
use crate::transaction::{
    DropReason as TxDropReason, Transaction, TransactionStatus, TransactionUuid,
};
use crate::{CommandEntrypoint, DispatcherEntrypoint, FullPayload};

use super::{
    with_guard_deadline, SubmitOutcome, MAX_DROPS_PER_SCAN, MAX_REPROCESS_TXS_POLL_RATE,
    MAX_TX_STATUS_CHECK_DELAY, REPROCESS_TXS_LIVENESS_RATE, STAGE_NAME,
};

async fn yield_to_reprocess_task() {
    tokio::task::yield_now().await;
    tokio::task::yield_now().await;
}

fn reprocess_test_state(mock_adapter: MockAdapter) -> (DispatcherState, InclusionStagePool) {
    let (payload_db, tx_db, _) = tmp_dbs();
    let state = DispatcherState::new(
        payload_db,
        tx_db,
        Arc::new(mock_adapter),
        DispatcherMetrics::dummy_instance(),
        "test".to_string(),
    );
    (state, Default::default())
}

#[tokio::test(start_paused = true)]
async fn test_reprocess_empty_results_back_off_to_bounded_poll_rate() {
    let calls = Arc::new(AtomicUsize::new(0));
    let calls_for_mock = calls.clone();
    let mut mock_adapter = MockAdapter::new();
    mock_adapter
        .expect_reprocess_txs_poll_rate()
        .return_const(Some(Duration::from_secs(5)));
    mock_adapter.expect_get_reprocess_txs().returning(move || {
        calls_for_mock.fetch_add(1, Ordering::SeqCst);
        Ok(Vec::new())
    });
    let (state, pool) = reprocess_test_state(mock_adapter);

    let task = tokio::spawn(InclusionStage::receive_reprocess_txs(
        "test".to_string(),
        pool,
        state,
    ));
    yield_to_reprocess_task().await;

    for (expected_calls, delay) in [5, 10, 20, 40, 80, 160, 300, 300].into_iter().enumerate() {
        tokio::time::advance(Duration::from_secs(delay - 1)).await;
        yield_to_reprocess_task().await;
        assert_eq!(calls.load(Ordering::SeqCst), expected_calls);

        tokio::time::advance(Duration::from_secs(1)).await;
        yield_to_reprocess_task().await;
        assert_eq!(calls.load(Ordering::SeqCst), expected_calls + 1);
    }

    task.abort();
}

#[tokio::test(start_paused = true)]
async fn test_reprocess_activity_wakeup_is_coalesced_and_resets_backoff() {
    let calls = Arc::new(AtomicUsize::new(0));
    let calls_for_mock = calls.clone();
    let mut mock_adapter = MockAdapter::new();
    mock_adapter
        .expect_reprocess_txs_poll_rate()
        .return_const(Some(Duration::from_secs(5)));
    mock_adapter.expect_get_reprocess_txs().returning(move || {
        calls_for_mock.fetch_add(1, Ordering::SeqCst);
        Ok(Vec::new())
    });
    let (state, pool) = reprocess_test_state(mock_adapter);

    // A notification just before the poller waits is retained. Multiple local
    // activity notifications coalesce into one immediate check.
    state.notify_reprocess_txs_activity();
    state.notify_reprocess_txs_activity();
    let task = tokio::spawn(InclusionStage::receive_reprocess_txs(
        "test".to_string(),
        pool,
        state.clone(),
    ));
    yield_to_reprocess_task().await;
    assert_eq!(calls.load(Ordering::SeqCst), 1);

    tokio::time::advance(Duration::from_secs(10)).await;
    yield_to_reprocess_task().await;
    assert_eq!(calls.load(Ordering::SeqCst), 2);

    // The poller is now waiting for 20s. Activity wakes it halfway through,
    // then the successful empty check starts backoff again from the 5s base.
    tokio::time::advance(Duration::from_secs(10)).await;
    state.notify_reprocess_txs_activity();
    yield_to_reprocess_task().await;
    assert_eq!(calls.load(Ordering::SeqCst), 3);

    tokio::time::advance(Duration::from_secs(9)).await;
    yield_to_reprocess_task().await;
    assert_eq!(calls.load(Ordering::SeqCst), 3);
    tokio::time::advance(Duration::from_secs(1)).await;
    yield_to_reprocess_task().await;
    assert_eq!(calls.load(Ordering::SeqCst), 4);

    task.abort();
}

#[tokio::test(start_paused = true)]
async fn test_reprocess_long_idle_wait_keeps_liveness_without_polling() {
    let calls = Arc::new(AtomicUsize::new(0));
    let calls_for_mock = calls.clone();
    let mut mock_adapter = MockAdapter::new();
    mock_adapter
        .expect_reprocess_txs_poll_rate()
        .return_const(Some(MAX_REPROCESS_TXS_POLL_RATE));
    mock_adapter.expect_get_reprocess_txs().returning(move || {
        calls_for_mock.fetch_add(1, Ordering::SeqCst);
        Ok(Vec::new())
    });
    let (state, pool) = reprocess_test_state(mock_adapter);
    let metrics = state.metrics.clone();
    let stage = format!("{STAGE_NAME}::receive_reprocess_txs");
    let task = tokio::spawn(InclusionStage::receive_reprocess_txs(
        "test".to_string(),
        pool,
        state.clone(),
    ));
    yield_to_reprocess_task().await;

    metrics
        .task_liveness
        .remove_label_values(&["test", &stage])
        .unwrap();
    assert!(!String::from_utf8(metrics.gather().unwrap())
        .unwrap()
        .contains(&stage));

    tokio::time::advance(REPROCESS_TXS_LIVENESS_RATE).await;
    yield_to_reprocess_task().await;
    assert_eq!(calls.load(Ordering::SeqCst), 0);
    assert!(String::from_utf8(metrics.gather().unwrap())
        .unwrap()
        .contains(&stage));

    state.notify_reprocess_txs_activity();
    yield_to_reprocess_task().await;
    assert_eq!(calls.load(Ordering::SeqCst), 1);

    task.abort();
}

#[tokio::test(start_paused = true)]
async fn test_reprocess_nonempty_and_error_results_reset_backoff() {
    let calls = Arc::new(AtomicUsize::new(0));
    let calls_for_mock = calls.clone();
    let reprocessed_tx = dummy_tx(Vec::new(), TransactionStatus::PendingInclusion);
    let tx_for_mock = reprocessed_tx.clone();
    let mut mock_adapter = MockAdapter::new();
    mock_adapter
        .expect_reprocess_txs_poll_rate()
        .return_const(Some(Duration::from_secs(5)));
    mock_adapter.expect_get_reprocess_txs().returning(move || {
        let call = calls_for_mock.fetch_add(1, Ordering::SeqCst) + 1;
        match call {
            2 => Err(LanderError::NetworkError("test error".to_string())),
            4 => Ok(vec![tx_for_mock.clone()]),
            _ => Ok(Vec::new()),
        }
    });
    let (state, pool) = reprocess_test_state(mock_adapter);
    let task = tokio::spawn(InclusionStage::receive_reprocess_txs(
        "test".to_string(),
        pool.clone(),
        state,
    ));
    yield_to_reprocess_task().await;

    tokio::time::advance(Duration::from_secs(5)).await;
    yield_to_reprocess_task().await;
    assert_eq!(calls.load(Ordering::SeqCst), 1);
    tokio::time::advance(Duration::from_secs(10)).await;
    yield_to_reprocess_task().await;
    assert_eq!(calls.load(Ordering::SeqCst), 2);

    // An error restores the 5s base instead of suppressing retries.
    tokio::time::advance(Duration::from_secs(5)).await;
    yield_to_reprocess_task().await;
    assert_eq!(calls.load(Ordering::SeqCst), 3);
    tokio::time::advance(Duration::from_secs(10)).await;
    yield_to_reprocess_task().await;
    assert_eq!(calls.load(Ordering::SeqCst), 4);
    assert!(pool.lock().await.contains_key(&reprocessed_tx.uuid));

    // Finding work also restores the 5s base.
    tokio::time::advance(Duration::from_secs(5)).await;
    yield_to_reprocess_task().await;
    assert_eq!(calls.load(Ordering::SeqCst), 5);

    task.abort();
}

#[tokio::test]
async fn test_successful_submission_notifies_reprocess_poller() {
    let mut mock_adapter = MockAdapter::new();
    mock_adapter.expect_submit().returning(|_| Ok(()));
    let (state, _) = reprocess_test_state(mock_adapter);
    let tx = dummy_tx(Vec::new(), TransactionStatus::PendingInclusion);

    InclusionStage::submit_tx(tx, &state).await.unwrap();

    tokio::time::timeout(
        Duration::from_millis(10),
        state.wait_for_reprocess_txs_activity(),
    )
    .await
    .expect("submission activity notification was not retained");
}

#[tokio::test]
async fn test_processing_included_txs() {
    const TXS_TO_PROCESS: usize = 3;

    let mut mock_adapter = MockAdapter::new();
    mock_adapter
        .expect_reprocess_txs_poll_rate()
        .returning(|| None);
    mock_adapter
        .expect_estimated_block_time()
        .return_const(Duration::from_millis(400));

    mock_adapter
        .expect_tx_status()
        .returning(|_| Ok(TransactionStatus::Included));
    mock_adapter.expect_tx_ready_for_resubmission().never();
    mock_adapter.expect_submit().never();

    let (txs_created, txs_received, tx_db, payload_db, pool) =
        set_up_test_and_run_stage(mock_adapter, TXS_TO_PROCESS).await;

    assert_eq!(txs_received.len(), TXS_TO_PROCESS);
    assert!(are_no_txs_in_pool(txs_created.clone(), &pool).await);
    assert_tx_status(
        txs_received.clone(),
        &tx_db,
        &payload_db,
        TransactionStatus::Included,
    )
    .await;
}

#[tokio::test(start_paused = true)]
async fn completed_prefix_is_applied_before_later_status_error() {
    let mut earlier_tx = dummy_tx(Vec::new(), TransactionStatus::PendingInclusion);
    let mut later_tx = dummy_tx(Vec::new(), TransactionStatus::PendingInclusion);
    let now = chrono::Utc::now();
    earlier_tx.creation_timestamp = now - chrono::Duration::seconds(2);
    later_tx.creation_timestamp = now - chrono::Duration::seconds(1);
    let mut mock_adapter = MockAdapter::new();
    mock_adapter
        .expect_estimated_block_time()
        .return_const(Duration::from_secs(1));
    let later_uuid = later_tx.uuid.clone();
    mock_adapter.expect_tx_status().returning(move |tx| {
        (tx.uuid != later_uuid)
            .then_some(TransactionStatus::Included)
            .ok_or_else(|| LanderError::TxSubmissionError("status read failed".to_string()))
    });

    let (payload_db, tx_db, _) = tmp_dbs();
    let state = DispatcherState::new(
        payload_db,
        tx_db,
        Arc::new(mock_adapter),
        DispatcherMetrics::dummy_instance(),
        "test".to_string(),
    );
    let pool = InclusionStagePool::default();
    pool.lock()
        .await
        .insert(earlier_tx.uuid.clone(), earlier_tx.clone());
    pool.lock()
        .await
        .insert(later_tx.uuid.clone(), later_tx.clone());
    let (finality_stage_sender, mut finality_stage_receiver) = mpsc::channel(2);

    let scan_pool = pool.clone();
    let scan_state = state.clone();
    let scan = tokio::spawn(async move {
        InclusionStage::process_txs_step(&scan_pool, &finality_stage_sender, &scan_state, "test")
            .await
    });

    let forwarded = tokio::time::timeout(Duration::from_millis(1), finality_stage_receiver.recv())
        .await
        .expect("the completed prefix should be applied before the later error")
        .expect("the finality stage receiver should remain open");
    assert_eq!(forwarded.uuid, earlier_tx.uuid);
    assert!(!pool.lock().await.contains_key(&earlier_tx.uuid));
    assert!(pool.lock().await.contains_key(&later_tx.uuid));

    scan.await.unwrap().unwrap();
}

#[tokio::test]
async fn test_unincluded_txs_reach_mempool() {
    const TXS_TO_PROCESS: usize = 3;

    let mut mock_adapter = MockAdapter::new();
    mock_adapter
        .expect_reprocess_txs_poll_rate()
        .returning(|| None);
    mock_adapter
        .expect_estimated_block_time()
        .return_const(Duration::from_millis(400));

    mock_adapter
        .expect_tx_ready_for_resubmission()
        .returning(|_| true);

    mock_adapter
        .expect_tx_status()
        .returning(|_| Ok(TransactionStatus::PendingInclusion));

    mock_adapter.expect_simulate_tx().returning(|_| Ok(vec![]));

    mock_adapter.expect_estimate_tx().returning(|_| Ok(()));

    mock_adapter.expect_submit().returning(|_| Ok(()));

    mock_adapter
        .expect_update_vm_specific_metrics()
        .returning(|_, _| ());

    let (txs_created, txs_received, tx_db, payload_db, pool) =
        set_up_test_and_run_stage(mock_adapter, TXS_TO_PROCESS).await;

    assert_eq!(txs_received.len(), 0);
    assert!(are_all_txs_in_pool(txs_created.clone(), &pool).await);
    assert_tx_status(
        txs_received.clone(),
        &tx_db,
        &payload_db,
        TransactionStatus::Mempool,
    )
    .await;
}

#[tokio::test]
async fn test_status_provider_error_keeps_tx_for_later_retry() {
    let mut mock_adapter = MockAdapter::new();
    mock_adapter
        .expect_estimated_block_time()
        .return_const(Duration::from_secs(1));
    mock_adapter.expect_tx_status().once().returning(|_| {
        Err(LanderError::ChainCommunicationError(
            hyperlane_core::ChainCommunicationError::from_other_str("temporary RPC failure"),
        ))
    });

    let (state, pool) = reprocess_test_state(mock_adapter);
    let tx = dummy_tx(Vec::new(), TransactionStatus::PendingInclusion);
    state.store_tx(&tx).await;
    pool.lock().await.insert(tx.uuid.clone(), tx.clone());
    let (finality_stage_sender, mut finality_stage_receiver) = mpsc::channel(1);

    InclusionStage::process_txs_step(&pool, &finality_stage_sender, &state, "test")
        .await
        .unwrap();

    let retained_tx = pool.lock().await.get(&tx.uuid).cloned().unwrap();
    assert!(retained_tx.last_status_check.is_some());
    let persisted_tx = state
        .tx_db
        .retrieve_transaction_by_uuid(&tx.uuid)
        .await
        .unwrap()
        .unwrap();
    assert!(persisted_tx.last_status_check.is_some());
    assert!(finality_stage_receiver.try_recv().is_err());
}

#[tokio::test]
async fn finalized_reprocessed_tx_is_rechecked_and_resubmitted() {
    let mut mock_adapter = MockAdapter::new();
    mock_adapter
        .expect_estimated_block_time()
        .return_const(Duration::from_secs(1));
    mock_adapter
        .expect_tx_status()
        .withf(|tx| tx.status == TransactionStatus::Finalized)
        .once()
        .returning(|_| Ok(TransactionStatus::PendingInclusion));
    mock_adapter
        .expect_tx_ready_for_resubmission()
        .once()
        .return_const(true);
    mock_adapter.expect_simulate_tx().returning(|_| Ok(vec![]));
    mock_adapter
        .expect_estimate_tx()
        .once()
        .returning(|_| Ok(()));
    mock_adapter.expect_submit().once().returning(|_| Ok(()));
    mock_adapter
        .expect_update_vm_specific_metrics()
        .once()
        .returning(|_, _| ());

    let (state, pool) = reprocess_test_state(mock_adapter);
    let tx = dummy_tx(Vec::new(), TransactionStatus::Finalized);
    state.store_tx(&tx).await;
    pool.lock().await.insert(tx.uuid.clone(), tx.clone());
    let (finality_stage_sender, mut finality_stage_receiver) = mpsc::channel(1);

    InclusionStage::process_txs_step(&pool, &finality_stage_sender, &state, "test")
        .await
        .unwrap();

    let reprocessed_tx = pool.lock().await.get(&tx.uuid).cloned().unwrap();
    assert_eq!(reprocessed_tx.status, TransactionStatus::Mempool);
    assert_eq!(
        reprocessed_tx.submission_attempts,
        tx.submission_attempts + 1
    );
    assert!(finality_stage_receiver.try_recv().is_err());
}

#[tokio::test]
async fn test_status_provider_error_preserves_latest_persisted_status() {
    let calls = Arc::new(AtomicUsize::new(0));
    let calls_for_mock = calls.clone();
    let mut mock_adapter = MockAdapter::new();
    mock_adapter
        .expect_estimated_block_time()
        .return_const(Duration::from_secs(1));
    mock_adapter
        .expect_tx_status()
        .times(2)
        .returning(
            move |_| match calls_for_mock.fetch_add(1, Ordering::SeqCst) {
                0 => Ok(TransactionStatus::Mempool),
                _ => Err(LanderError::ChainCommunicationError(
                    hyperlane_core::ChainCommunicationError::from_other_str(
                        "temporary RPC failure",
                    ),
                )),
            },
        );
    mock_adapter
        .expect_tx_ready_for_resubmission()
        .once()
        .return_const(false);

    let (state, pool) = reprocess_test_state(mock_adapter);
    let tx = dummy_tx(Vec::new(), TransactionStatus::PendingInclusion);
    state.store_tx(&tx).await;
    pool.lock().await.insert(tx.uuid.clone(), tx.clone());
    let (finality_stage_sender, _finality_stage_receiver) = mpsc::channel(1);

    InclusionStage::process_txs_step(&pool, &finality_stage_sender, &state, "test")
        .await
        .unwrap();
    InclusionStage::process_txs_step(&pool, &finality_stage_sender, &state, "test")
        .await
        .unwrap();

    let retained_tx = pool.lock().await.get(&tx.uuid).cloned().unwrap();
    assert_eq!(retained_tx.status, TransactionStatus::Mempool);
    assert!(retained_tx.last_status_check.is_some());
    let persisted_tx = state
        .tx_db
        .retrieve_transaction_by_uuid(&tx.uuid)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(persisted_tx.status, TransactionStatus::Mempool);
    assert!(persisted_tx.last_status_check.is_some());
}

#[tokio::test]
async fn test_finality_channel_error_preserves_latest_persisted_status() {
    let mut mock_adapter = MockAdapter::new();
    mock_adapter
        .expect_estimated_block_time()
        .return_const(Duration::from_secs(1));
    mock_adapter
        .expect_tx_status()
        .once()
        .returning(|_| Ok(TransactionStatus::Included));

    let (state, pool) = reprocess_test_state(mock_adapter);
    let payload = FullPayload::random();
    initialize_payload_db(&state.payload_db, &payload).await;
    let tx = dummy_tx(vec![payload], TransactionStatus::PendingInclusion);
    state.store_tx(&tx).await;
    pool.lock().await.insert(tx.uuid.clone(), tx.clone());
    let (finality_stage_sender, finality_stage_receiver) = mpsc::channel(1);
    drop(finality_stage_receiver);

    InclusionStage::process_txs_step(&pool, &finality_stage_sender, &state, "test")
        .await
        .unwrap();

    let retained_tx = pool.lock().await.get(&tx.uuid).cloned().unwrap();
    assert_eq!(retained_tx.status, TransactionStatus::Included);
    assert_tx_status(
        vec![tx],
        &state.tx_db,
        &state.payload_db,
        TransactionStatus::Included,
    )
    .await;
}

#[tokio::test]
async fn test_failed_simulation() {
    const TXS_TO_PROCESS: usize = 3;

    let mut mock_adapter = MockAdapter::new();
    mock_adapter
        .expect_reprocess_txs_poll_rate()
        .returning(|| None);
    mock_adapter
        .expect_estimated_block_time()
        .return_const(Duration::from_millis(400));

    mock_adapter
        .expect_tx_ready_for_resubmission()
        .returning(|_| true);

    mock_adapter
        .expect_tx_status()
        .returning(|_| Ok(TransactionStatus::PendingInclusion));

    mock_adapter.expect_simulate_tx().returning(|_| {
        Err(LanderError::SimulationFailed(vec![
            "simulation error".to_string()
        ]))
    });

    let (txs_created, txs_received, tx_db, payload_db, pool) =
        set_up_test_and_run_stage(mock_adapter, TXS_TO_PROCESS).await;

    assert_eq!(txs_received.len(), 0);
    assert!(are_no_txs_in_pool(txs_created.clone(), &pool).await);
    assert_tx_status(
        txs_received.clone(),
        &tx_db,
        &payload_db,
        TransactionStatus::Dropped(TxDropReason::FailedSimulation),
    )
    .await;
}

#[tokio::test]
async fn test_failed_estimation() {
    const TXS_TO_PROCESS: usize = 3;

    let mut mock_adapter = MockAdapter::new();
    mock_adapter
        .expect_reprocess_txs_poll_rate()
        .returning(|| None);
    mock_adapter
        .expect_estimated_block_time()
        .return_const(Duration::from_millis(400));

    mock_adapter
        .expect_tx_status()
        .returning(|_| Ok(TransactionStatus::PendingInclusion));

    mock_adapter
        .expect_tx_ready_for_resubmission()
        .returning(|_| true);

    mock_adapter.expect_simulate_tx().returning(|_| Ok(vec![]));

    mock_adapter
        .expect_estimate_tx()
        .returning(|_| Err(LanderError::EstimationFailed));

    let (txs_created, txs_received, tx_db, payload_db, pool) =
        set_up_test_and_run_stage(mock_adapter, TXS_TO_PROCESS).await;

    assert_eq!(txs_received.len(), 0);
    assert!(are_no_txs_in_pool(txs_created.clone(), &pool).await);
    assert_tx_status(
        txs_received.clone(),
        &tx_db,
        &payload_db,
        TransactionStatus::Dropped(TxDropReason::FailedSimulation),
    )
    .await;
}

#[tokio::test]
async fn failed_finalized_handoff_keeps_database_and_pool_recoverable() {
    let mut adapter = MockAdapter::new();
    adapter
        .expect_estimated_block_time()
        .return_const(Duration::from_secs(1));
    adapter
        .expect_tx_status()
        .once()
        .returning(|_| Ok(TransactionStatus::Finalized));
    let (state, pool) = reprocess_test_state(adapter);
    let tx = create_random_txs_and_store_them(
        1,
        &state.payload_db,
        &state.tx_db,
        TransactionStatus::PendingInclusion,
    )
    .await
    .pop()
    .unwrap();
    pool.lock().await.insert(tx.uuid.clone(), tx.clone());
    let (sender, receiver) = mpsc::channel(1);
    drop(receiver);

    InclusionStage::process_txs_step(&pool, &sender, &state, "test")
        .await
        .unwrap();
    assert_eq!(
        pool.lock().await.get(&tx.uuid).unwrap().status,
        TransactionStatus::Included
    );
    assert_tx_status(
        vec![tx],
        &state.tx_db,
        &state.payload_db,
        TransactionStatus::Included,
    )
    .await;
}

#[tokio::test]
async fn test_channel_closed_before_any_tx() {
    let (payload_db, tx_db, _) = tmp_dbs();
    let (building_stage_sender, building_stage_receiver) = mpsc::channel(1);
    let (finality_stage_sender, _finality_stage_receiver) = mpsc::channel(1);

    let state = DispatcherState::new(
        payload_db.clone(),
        tx_db.clone(),
        Arc::new(MockAdapter::new()),
        DispatcherMetrics::dummy_instance(),
        "test".to_string(),
    );
    let inclusion_stage = InclusionStage::new(
        building_stage_receiver,
        finality_stage_sender,
        state,
        "test".to_string(),
    );

    // Drop sender before running stage
    drop(building_stage_sender);

    // Should return error due to closed channel
    let result = tokio::time::timeout(
        Duration::from_millis(100),
        InclusionStage::receive_txs(
            inclusion_stage.tx_receiver,
            inclusion_stage.pool.clone(),
            inclusion_stage.state.clone(),
            inclusion_stage.domain.clone(),
        ),
    )
    .await
    .unwrap();
    assert!(matches!(result, Err(LanderError::ChannelClosed))); // run() should not panic
}

#[tokio::test]
async fn test_transaction_status_dropped() {
    let mut mock_adapter = MockAdapter::new();
    mock_adapter
        .expect_reprocess_txs_poll_rate()
        .returning(|| None);
    mock_adapter
        .expect_estimated_block_time()
        .return_const(Duration::from_millis(400));
    mock_adapter
        .expect_tx_status()
        .returning(|_| Ok(TransactionStatus::Dropped(TxDropReason::FailedSimulation)));

    let (txs_created, txs_received, tx_db, payload_db, pool) =
        set_up_test_and_run_stage(mock_adapter, 1).await;

    assert_eq!(txs_received.len(), 0);
    assert!(are_no_txs_in_pool(txs_created.clone(), &pool).await);
    assert_tx_status(
        txs_received.clone(),
        &tx_db,
        &payload_db,
        TransactionStatus::Dropped(TxDropReason::FailedSimulation),
    )
    .await;
}

#[tokio::test]
async fn test_transaction_not_ready_for_resubmission() {
    let mut mock_adapter = MockAdapter::new();
    mock_adapter
        .expect_reprocess_txs_poll_rate()
        .returning(|| None);
    mock_adapter
        .expect_estimated_block_time()
        .return_const(Duration::from_millis(400));
    mock_adapter
        .expect_tx_status()
        .returning(|_| Ok(TransactionStatus::PendingInclusion));
    mock_adapter
        .expect_tx_ready_for_resubmission()
        .returning(|_| false);

    let (txs_created, txs_received, tx_db, payload_db, pool) =
        set_up_test_and_run_stage(mock_adapter, 1).await;

    assert_eq!(txs_received.len(), 0);
    assert!(are_all_txs_in_pool(txs_created.clone(), &pool).await);
    assert_tx_status(
        txs_received.clone(),
        &tx_db,
        &payload_db,
        TransactionStatus::PendingInclusion,
    )
    .await;
}

#[tokio::test]
async fn test_failed_submission_after_simulation_and_estimation() {
    let mut mock_adapter = MockAdapter::new();
    mock_adapter
        .expect_reprocess_txs_poll_rate()
        .returning(|| None);
    mock_adapter
        .expect_estimated_block_time()
        .return_const(Duration::from_millis(400));
    mock_adapter
        .expect_tx_status()
        .returning(|_| Ok(TransactionStatus::PendingInclusion));
    mock_adapter
        .expect_tx_ready_for_resubmission()
        .returning(|_| true);
    mock_adapter.expect_simulate_tx().returning(|_| Ok(vec![]));
    mock_adapter.expect_estimate_tx().returning(|_| Ok(()));
    mock_adapter.expect_submit().returning(|_| {
        Err(LanderError::SimulationFailed(vec![
            "simulation error".to_string()
        ]))
    });

    let (txs_created, txs_received, tx_db, payload_db, pool) =
        set_up_test_and_run_stage(mock_adapter, 1).await;

    assert_eq!(txs_received.len(), 0);
    assert!(are_no_txs_in_pool(txs_created.clone(), &pool).await);
    assert_tx_status(
        txs_received.clone(),
        &tx_db,
        &payload_db,
        TransactionStatus::Dropped(TxDropReason::FailedSimulation),
    )
    .await;
}

#[tokio::test]
async fn test_transaction_included_immediately() {
    let mut mock_adapter = MockAdapter::new();
    mock_adapter
        .expect_reprocess_txs_poll_rate()
        .returning(|| None);
    mock_adapter
        .expect_estimated_block_time()
        .return_const(Duration::from_millis(400));
    mock_adapter
        .expect_tx_status()
        .returning(|_| Ok(TransactionStatus::Included));

    let (txs_created, txs_received, tx_db, payload_db, pool) =
        set_up_test_and_run_stage(mock_adapter, 1).await;

    assert_eq!(txs_received.len(), 1);
    assert!(are_no_txs_in_pool(txs_created.clone(), &pool).await);
    assert_tx_status(
        txs_received.clone(),
        &tx_db,
        &payload_db,
        TransactionStatus::Included,
    )
    .await;
}

#[tokio::test]
async fn test_transaction_pending_then_included() {
    let mut mock_adapter = MockAdapter::new();
    mock_adapter
        .expect_reprocess_txs_poll_rate()
        .returning(|| None);
    mock_adapter
        .expect_estimated_block_time()
        .return_const(Duration::from_millis(400));
    let mut call_count = 0;
    mock_adapter.expect_tx_status().returning(move |_| {
        call_count += 1;
        if call_count == 1 {
            Ok(TransactionStatus::PendingInclusion)
        } else {
            Ok(TransactionStatus::Included)
        }
    });
    mock_adapter
        .expect_tx_ready_for_resubmission()
        .returning(|_| true);
    mock_adapter.expect_simulate_tx().returning(|_| Ok(vec![]));
    mock_adapter.expect_estimate_tx().returning(|_| Ok(()));
    mock_adapter.expect_submit().returning(|_| Ok(()));
    mock_adapter
        .expect_update_vm_specific_metrics()
        .returning(|_, _| ());

    let (txs_created, txs_received, tx_db, payload_db, pool) =
        set_up_test_and_run_stage(mock_adapter, 1).await;

    // Should eventually be included
    assert_eq!(txs_received.len(), 1);
    assert!(are_no_txs_in_pool(txs_created.clone(), &pool).await);
    assert_tx_status(
        txs_received.clone(),
        &tx_db,
        &payload_db,
        TransactionStatus::Included,
    )
    .await;
}

async fn set_up_test_and_run_stage(
    mock_adapter: MockAdapter,
    txs_to_process: usize,
) -> (
    Vec<Transaction>,
    Vec<Transaction>,
    Arc<dyn TransactionDb>,
    Arc<dyn PayloadDb>,
    InclusionStagePool,
) {
    let (payload_db, tx_db, _) = tmp_dbs();
    let (building_stage_sender, building_stage_receiver) = mpsc::channel(txs_to_process);
    let (finality_stage_sender, mut finality_stage_receiver) = mpsc::channel(txs_to_process);

    let state = DispatcherState::new(
        payload_db.clone(),
        tx_db.clone(),
        Arc::new(mock_adapter),
        DispatcherMetrics::dummy_instance(),
        "test".to_string(),
    );
    let inclusion_stage = InclusionStage::new(
        building_stage_receiver,
        finality_stage_sender,
        state,
        "test".to_string(),
    );
    let pool = inclusion_stage.pool.clone();

    let txs_created = create_random_txs_and_store_them(
        txs_to_process,
        &payload_db,
        &tx_db,
        TransactionStatus::PendingInclusion,
    )
    .await;
    for tx in txs_created.iter() {
        building_stage_sender.send(tx.clone()).await.unwrap();
    }
    let txs_received = run_stage(
        txs_to_process,
        inclusion_stage,
        &mut finality_stage_receiver,
    )
    .await;
    (txs_created, txs_received, tx_db, payload_db, pool)
}

async fn run_stage(
    sent_txs_count: usize,
    stage: InclusionStage,
    receiver: &mut mpsc::Receiver<Transaction>,
) -> Vec<Transaction> {
    // future that receives `sent_txs_count` payloads for the finality stage
    let receiving_closure = async {
        let mut received = Vec::new();
        while received.len() < sent_txs_count {
            tracing::debug!("Received transaction for finality stage");
            let tx_received = receiver.recv().await.unwrap();
            received.push(tx_received);
        }
        received
    };

    let stage = tokio::spawn(async move { stage.run().await });

    // give the inclusion stage more time to send the transaction(s) to the receiver
    // with adaptive polling, we need at least 2 polling cycles (200ms minimum)
    let _ = tokio::select! {
        // this arm runs indefinitely
        res = stage => res,
        // this arm runs until all sent payloads are sent as txs
        received = receiving_closure => {
            return received;
        },
        // this arm is the timeout - increased to accommodate adaptive polling
        _ = sleep(Duration::from_millis(500)) => {
            return vec![]
        },
    };
    vec![]
}

async fn assert_tx_status(
    txs: Vec<Transaction>,
    tx_db: &Arc<dyn TransactionDb>,
    payload_db: &Arc<dyn PayloadDb>,
    expected_status: TransactionStatus,
) {
    // check that the payload and tx dbs were updated
    for tx in txs {
        let tx_from_db = tx_db
            .retrieve_transaction_by_uuid(&tx.uuid)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(tx_from_db.status, expected_status.clone());

        for detail in tx.payload_details.iter() {
            let payload = payload_db
                .retrieve_payload_by_uuid(&detail.uuid)
                .await
                .unwrap()
                .unwrap();
            assert_eq!(
                payload.status,
                PayloadStatus::InTransaction(expected_status.clone())
            );
        }
    }
}

#[tokio::test]
async fn test_already_delivered_drop_reason_stored_in_db() {
    // A terminal Mailbox revert must exit submit after one call and persist both drop statuses.
    const TXS_TO_PROCESS: usize = 1;

    let mut mock_adapter = MockAdapter::new();
    mock_adapter
        .expect_reprocess_txs_poll_rate()
        .returning(|| None);
    mock_adapter
        .expect_estimated_block_time()
        .return_const(Duration::from_millis(400));
    mock_adapter
        .expect_tx_status()
        .returning(|_| Ok(TransactionStatus::PendingInclusion));
    mock_adapter
        .expect_tx_ready_for_resubmission()
        .returning(|_| true);
    mock_adapter.expect_simulate_tx().returning(|_| Ok(vec![]));
    mock_adapter.expect_estimate_tx().returning(|_| Ok(()));

    // The EVM preflight classifies the Mailbox revert before it reaches inclusion.
    mock_adapter.expect_submit().once().returning(|_| {
        Err(LanderError::NonRetryableError(
            "execution reverted: Mailbox: already delivered".to_string(),
        ))
    });

    let (txs_created, txs_received, tx_db, payload_db, pool) =
        set_up_test_and_run_stage(mock_adapter, TXS_TO_PROCESS).await;

    // Transaction should be dropped from the pool
    assert_eq!(txs_received.len(), 0);
    assert!(are_no_txs_in_pool(txs_created.clone(), &pool).await);

    // Verify the transaction was dropped with the Other variant containing the error message
    for tx in txs_created {
        let tx_from_db = tx_db
            .retrieve_transaction_by_uuid(&tx.uuid)
            .await
            .unwrap()
            .unwrap();

        match tx_from_db.status {
            TransactionStatus::Dropped(TxDropReason::Other(ref msg)) => {
                assert!(
                    msg.contains("execution reverted: Mailbox: already delivered"),
                    "Expected error message to contain 'execution reverted: Mailbox: already delivered', but got: {}",
                    msg
                );
            }
            _ => panic!(
                "Expected TransactionStatus::Dropped(TxDropReason::Other(_)), but got: {:?}",
                tx_from_db.status
            ),
        }

        // Verify payloads are also marked as dropped
        for detail in tx.payload_details.iter() {
            let payload = payload_db
                .retrieve_payload_by_uuid(&detail.uuid)
                .await
                .unwrap()
                .unwrap();

            match payload.status {
                PayloadStatus::InTransaction(TransactionStatus::Dropped(TxDropReason::Other(ref msg))) => {
                    assert!(
                        msg.contains("execution reverted: Mailbox: already delivered"),
                        "Expected payload error message to contain 'execution reverted: Mailbox: already delivered', but got: {}",
                        msg
                    );
                }
                _ => panic!(
                    "Expected PayloadStatus::InTransaction(TransactionStatus::Dropped(TxDropReason::Other(_))), but got: {:?}",
                    payload.status
                ),
            }
        }
    }
}

#[tokio::test]
async fn test_reasonable_receipt_query_frequency() {
    // This test enforces reasonable eth_getTransactionReceipt query frequency
    // It will FAIL with the current 10ms polling implementation
    // and PASS once we implement adaptive polling based on block time

    use std::sync::atomic::{AtomicU32, Ordering};
    use std::sync::Arc as StdArc;

    let call_counter = StdArc::new(AtomicU32::new(0));
    let call_counter_clone = call_counter.clone();

    let mut mock_adapter = MockAdapter::new();
    mock_adapter
        .expect_reprocess_txs_poll_rate()
        .returning(|| None);
    mock_adapter
        .expect_estimated_block_time()
        .return_const(Duration::from_millis(12000)); // Ethereum block time ~12s

    // Track how many times tx_status is called (which triggers get_transaction_receipt)
    mock_adapter.expect_tx_status().returning(move |_| {
        call_counter_clone.fetch_add(1, Ordering::SeqCst);
        Ok(TransactionStatus::PendingInclusion) // Always pending to keep it in the pool
    });

    mock_adapter
        .expect_tx_ready_for_resubmission()
        .returning(|_| false); // Don't resubmit to avoid extra complexity

    let (payload_db, tx_db, _) = tmp_dbs();
    let (building_stage_sender, building_stage_receiver) = mpsc::channel(5);
    let (finality_stage_sender, _finality_stage_receiver) = mpsc::channel(5);

    let state = DispatcherState::new(
        payload_db.clone(),
        tx_db.clone(),
        Arc::new(mock_adapter),
        DispatcherMetrics::dummy_instance(),
        "test".to_string(),
    );

    let inclusion_stage = InclusionStage::new(
        building_stage_receiver,
        finality_stage_sender,
        state,
        "test".to_string(),
    );

    // Create 3 transactions that will stay pending
    const NUM_TXS: usize = 3;
    let txs_created = create_random_txs_and_store_them(
        NUM_TXS,
        &payload_db,
        &tx_db,
        TransactionStatus::PendingInclusion,
    )
    .await;

    // Send transactions to inclusion stage
    for tx in txs_created.iter() {
        building_stage_sender.send(tx.clone()).await.unwrap();
    }

    // Let the inclusion stage run for 1 second to get a good sample
    let stage_handle = tokio::spawn(async move { inclusion_stage.run().await });

    sleep(Duration::from_millis(1000)).await;
    stage_handle.abort();

    let total_calls = call_counter.load(Ordering::SeqCst);
    let queries_per_second = total_calls as f64 / 1.0;
    let queries_per_second_per_tx = queries_per_second / NUM_TXS as f64;

    println!("Total tx_status calls (receipt queries) in 1 second: {total_calls}");
    println!("Queries per second per transaction: {queries_per_second_per_tx:.2}");

    // REASONABLE EXPECTATIONS FOR ETHEREUM (12s block time):
    // - New transactions: Check every 3s (1/4 block time) = 0.33 queries/sec/tx
    // - Older transactions: Exponential backoff, average ~0.1 queries/sec/tx
    // - For 3 transactions: Maximum ~1 query/sec total

    // This test will FAIL with current 10ms implementation (making ~80 queries/sec/tx)
    // but PASS with adaptive polling (making ~0.1-0.3 queries/sec/tx)

    assert!(
        queries_per_second <= 5.0,
        "Too many receipt queries! Expected ≤5 queries/sec total, got {queries_per_second:.1}. \
        Current implementation makes {queries_per_second_per_tx:.1} queries/sec/tx but should make ≤0.5 queries/sec/tx"
    );

    assert!(
        queries_per_second_per_tx <= 1.0,
        "Receipt queries per transaction too high! Expected ≤1.0 queries/sec/tx, got {queries_per_second_per_tx:.2}. \
        With 12s Ethereum blocks, should check at most every 3s (0.33 queries/sec/tx)"
    );
}

#[tokio::test]
async fn test_processing_reprocess_txs() {
    let txs_to_process = 4;
    let (payload_db, tx_db, _) = tmp_dbs();
    let (_sender, building_stage_receiver) = mpsc::channel(txs_to_process);
    let (finality_stage_sender, _receiver) = mpsc::channel(txs_to_process);
    let txs_created = create_random_txs_and_store_them(
        txs_to_process,
        &payload_db,
        &tx_db,
        TransactionStatus::PendingInclusion,
    )
    .await;

    let mut mock_adapter = MockAdapter::new();
    mock_adapter
        .expect_estimated_block_time()
        .return_const(Duration::from_millis(400));
    mock_adapter
        .expect_tx_status()
        .returning(|_| Ok(TransactionStatus::PendingInclusion));
    mock_adapter
        .expect_tx_ready_for_resubmission()
        .returning(|_| false);

    mock_adapter
        .expect_reprocess_txs_poll_rate()
        .return_const(Some(Duration::from_millis(50)));
    let mut txs_created_option = Some(txs_created.clone());
    mock_adapter.expect_get_reprocess_txs().returning(move || {
        if let Some(txs) = txs_created_option.take() {
            Ok(txs)
        } else {
            Ok(Vec::new())
        }
    });

    let state = DispatcherState::new(
        payload_db.clone(),
        tx_db.clone(),
        Arc::new(mock_adapter),
        DispatcherMetrics::dummy_instance(),
        "test".to_string(),
    );
    let inclusion_stage = InclusionStage::new(
        building_stage_receiver,
        finality_stage_sender,
        state,
        "test".to_string(),
    );
    let pool = inclusion_stage.pool.clone();

    let stage = tokio::spawn(async move { inclusion_stage.run().await });
    tokio::select! {
        // this arm runs indefinitely
        _ = stage => {
        },
        // this arm is the timeout - increased to accommodate adaptive polling
        _ = sleep(Duration::from_millis(500)) => {
        }
    };

    assert!(are_all_txs_in_pool(txs_created.clone(), &pool).await);
}

#[test]
fn test_aged_pending_tx_backoff_is_escalated_and_capped() {
    let base_interval = Duration::from_secs(1);
    let now = chrono::Utc::now();

    // At 10 minutes old, the interval has doubled from one to two seconds.
    let mut escalating = dummy_tx(Vec::new(), TransactionStatus::PendingInclusion);
    escalating.creation_timestamp = now - chrono::Duration::minutes(10);
    escalating.last_status_check = Some(now - chrono::Duration::seconds(1));
    assert!(!InclusionStage::tx_ready_for_processing(
        base_interval,
        now,
        &escalating
    ));
    escalating.last_status_check = Some(now - chrono::Duration::seconds(2));
    assert!(InclusionStage::tx_ready_for_processing(
        base_interval,
        now,
        &escalating
    ));

    // A long-pending tx (1h old, e.g. one that never landed on-chain) checked
    // 30s ago must be skipped: the aged backoff has escalated far past a single
    // block time and is capped at MAX_TX_STATUS_CHECK_DELAY (5 min), so
    // 30s < cap => not ready. Under the previous flat `base_interval` backoff
    // this tx would have been re-polled every second, spamming the RPC.
    let mut aged = dummy_tx(Vec::new(), TransactionStatus::PendingInclusion);
    aged.creation_timestamp = now - chrono::Duration::seconds(3600);
    aged.last_status_check = Some(now - chrono::Duration::seconds(30));
    assert!(!InclusionStage::tx_ready_for_processing(
        base_interval,
        now,
        &aged
    ));

    // Once the capped interval elapses, the aged tx is polled again.
    let past_cap = i64::try_from(MAX_TX_STATUS_CHECK_DELAY.as_secs())
        .expect("maximum delay fits in i64")
        .saturating_add(1);
    aged.last_status_check = Some(now - chrono::Duration::seconds(past_cap));
    assert!(InclusionStage::tx_ready_for_processing(
        base_interval,
        now,
        &aged
    ));

    // A fresh tx stays responsive: quarter-block backoff, checked 30s ago => ready.
    let mut fresh = dummy_tx(Vec::new(), TransactionStatus::PendingInclusion);
    fresh.creation_timestamp = now - chrono::Duration::seconds(5);
    fresh.last_status_check = Some(now - chrono::Duration::seconds(30));
    assert!(InclusionStage::tx_ready_for_processing(
        base_interval,
        now,
        &fresh
    ));
}

fn retry_clone_fixture() -> Transaction {
    let mut payload = FullPayload::default();
    payload.details.success_criteria = Some(vec![7; 4096]);
    dummy_tx(vec![payload], TransactionStatus::PendingInclusion)
}

#[tokio::test(start_paused = true)]
async fn retry_attempts_start_from_original_and_return_successful_mutations() {
    for simulate in [false, true] {
        let tx = retry_clone_fixture();
        let original = tx.clone();
        let calls = Arc::new(AtomicUsize::new(0));
        let attempt_calls = calls.clone();
        let mutate_attempt = move |tx: &mut Transaction| {
            assert_eq!(tx.submission_attempts, 0);
            let bytes = tx.payload_details[0].success_criteria.as_mut().unwrap();
            assert_eq!(bytes.as_slice(), vec![7; 4096]);
            let attempt = attempt_calls.fetch_add(1, Ordering::SeqCst);
            bytes[0] = 9;
            tx.submission_attempts = 3;
            if attempt == 0 {
                Err(LanderError::TxSubmissionError("retry fixture".to_owned()))
            } else {
                Ok(())
            }
        };
        let mut adapter = MockAdapter::new();
        if simulate {
            adapter.expect_simulate_tx().times(2).returning(move |tx| {
                mutate_attempt(tx)?;
                Ok(Vec::new())
            });
        } else {
            adapter
                .expect_estimate_tx()
                .times(2)
                .returning(mutate_attempt);
        }
        let (state, _) = reprocess_test_state(adapter);
        let result = if simulate {
            InclusionStage::simulate_tx(tx.clone(), &state)
                .await
                .unwrap()
        } else {
            InclusionStage::estimate_tx(&tx, &state).await.unwrap()
        };
        assert_eq!(calls.load(Ordering::SeqCst), 2);
        assert_eq!(tx, original);
        assert_eq!(result.submission_attempts, 3);
        assert_eq!(
            result.payload_details[0].success_criteria.as_ref().unwrap()[0],
            9
        );
    }
}

#[tokio::test(start_paused = true)]
async fn retry_attempt_cancellation_discards_mutation_before_next_attempt() {
    for simulate in [false, true] {
        let tx = retry_clone_fixture();
        let original = tx.clone();
        let calls = Arc::new(AtomicUsize::new(0));
        let attempt_calls = calls.clone();
        let fail_attempt = move |tx: &mut Transaction| {
            attempt_calls.fetch_add(1, Ordering::SeqCst);
            tx.payload_details[0].success_criteria.as_mut().unwrap()[0] = 9;
            Err(LanderError::TxSubmissionError("retry fixture".to_owned()))
        };
        let mut adapter = MockAdapter::new();
        if simulate {
            adapter.expect_simulate_tx().times(1).returning(move |tx| {
                fail_attempt(tx)?;
                Ok(Vec::new())
            });
        } else {
            adapter
                .expect_estimate_tx()
                .times(1)
                .returning(fail_attempt);
        }
        let (state, _) = reprocess_test_state(adapter);
        let timeout = Duration::from_millis(10);
        if simulate {
            assert!(
                tokio::time::timeout(timeout, InclusionStage::simulate_tx(tx.clone(), &state))
                    .await
                    .is_err()
            );
        } else {
            assert!(
                tokio::time::timeout(timeout, InclusionStage::estimate_tx(&tx, &state))
                    .await
                    .is_err()
            );
        }
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        assert_eq!(tx, original);
    }
}

#[tokio::test]
async fn retry_attempt_terminal_errors_return_without_retrying() {
    for simulate in [false, true] {
        let tx = retry_clone_fixture();
        let original = tx.clone();
        let mut adapter = MockAdapter::new();
        if simulate {
            adapter.expect_simulate_tx().times(1).returning(|tx| {
                tx.submission_attempts = 3;
                Err(LanderError::SimulationFailed(vec!["fixture".to_owned()]))
            });
        } else {
            adapter.expect_estimate_tx().times(1).returning(|tx| {
                tx.submission_attempts = 3;
                Err(LanderError::EstimationFailed)
            });
        }
        let (state, _) = reprocess_test_state(adapter);
        let expected = if simulate {
            LanderError::SimulationFailed(vec!["fixture".to_owned()])
        } else {
            LanderError::EstimationFailed
        };
        let expected = LanderError::NonRetryableError(expected.to_string()).to_string();
        let actual = if simulate {
            InclusionStage::simulate_tx(tx.clone(), &state)
                .await
                .unwrap_err()
                .to_string()
        } else {
            InclusionStage::estimate_tx(&tx, &state)
                .await
                .unwrap_err()
                .to_string()
        };
        assert_eq!(actual, expected);
        assert_eq!(tx, original);
    }
}

#[tokio::test(start_paused = true)]
async fn owned_submission_preserves_retry_mutations_and_notifies_only_on_success() {
    for already_exists in [false, true] {
        let tx = retry_clone_fixture();
        let pointer = tx.payload_details[0]
            .success_criteria
            .as_ref()
            .unwrap()
            .as_ptr() as usize;
        let calls = Arc::new(AtomicUsize::new(0));
        let attempt_calls = calls.clone();
        let mut adapter = MockAdapter::new();
        adapter.expect_submit().times(2).returning(move |tx| {
            let attempt = attempt_calls.fetch_add(1, Ordering::SeqCst);
            let bytes = tx.payload_details[0].success_criteria.as_mut().unwrap();
            assert_eq!(bytes.as_ptr() as usize, pointer);
            assert_eq!(bytes[0], if attempt == 0 { 7 } else { 9 });
            bytes[0] = if attempt == 0 { 9 } else { 11 };
            if attempt == 0 {
                Err(LanderError::TxSubmissionError("retry fixture".to_owned()))
            } else if already_exists {
                Err(LanderError::TxAlreadyExists)
            } else {
                Ok(())
            }
        });
        let (state, _) = reprocess_test_state(adapter);
        let task_state = state.clone();
        let task = tokio::spawn(async move { InclusionStage::submit_tx(tx, &task_state).await });
        tokio::time::timeout(Duration::from_secs(1), async {
            while calls.load(Ordering::SeqCst) == 0 {
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("first submission attempt must start");
        assert!(tokio::time::timeout(
            Duration::from_millis(10),
            state.wait_for_reprocess_txs_activity()
        )
        .await
        .is_err());
        let SubmitOutcome::Submitted(result) = task.await.unwrap().unwrap() else {
            panic!("successful submission should not be deferred");
        };
        assert_eq!(calls.load(Ordering::SeqCst), 2);
        let bytes = result.payload_details[0].success_criteria.as_ref().unwrap();
        assert_eq!(bytes.as_ptr() as usize, pointer);
        assert_eq!(bytes[0], 11);
        tokio::time::timeout(
            Duration::from_millis(10),
            state.wait_for_reprocess_txs_activity(),
        )
        .await
        .expect("success must notify");
        assert!(tokio::time::timeout(
            Duration::from_millis(10),
            state.wait_for_reprocess_txs_activity()
        )
        .await
        .is_err());
    }
}

#[tokio::test(start_paused = true)]
async fn owned_submission_errors_and_cancellation_do_not_notify() {
    for cancel in [false, true] {
        let calls = Arc::new(AtomicUsize::new(0));
        let attempt_calls = calls.clone();
        let mut adapter = MockAdapter::new();
        adapter.expect_submit().times(1).returning(move |tx| {
            attempt_calls.fetch_add(1, Ordering::SeqCst);
            tx.payload_details[0].success_criteria.as_mut().unwrap()[0] = 9;
            if cancel {
                Err(LanderError::TxSubmissionError("retry fixture".to_owned()))
            } else {
                Err(LanderError::EstimationFailed)
            }
        });
        let (state, _) = reprocess_test_state(adapter);
        let tx = retry_clone_fixture();
        if cancel {
            assert!(tokio::time::timeout(
                Duration::from_millis(10),
                InclusionStage::submit_tx(tx, &state)
            )
            .await
            .is_err());
        } else {
            let error = InclusionStage::submit_tx(tx, &state).await.unwrap_err();
            assert_eq!(
                error.to_string(),
                LanderError::NonRetryableError(LanderError::EstimationFailed.to_string())
                    .to_string()
            );
        }
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        assert!(tokio::time::timeout(
            Duration::from_millis(10),
            state.wait_for_reprocess_txs_activity()
        )
        .await
        .is_err());
    }
}

#[tokio::test]
async fn mev_deferrals_keep_state_and_retry_unfinished_simulation() {
    for phase in ["simulation", "estimate", "send"] {
        let calls = Arc::new(AtomicUsize::new(0));
        let attempts = calls.clone();
        let mut adapter = MockAdapter::new();
        adapter.expect_simulate_tx().returning(move |_| {
            if attempts.fetch_add(1, Ordering::SeqCst) == 0 && phase == "simulation" {
                Err(LanderError::TxSubmissionDeferred)
            } else {
                Ok(vec![])
            }
        });
        adapter.expect_estimate_tx().returning(move |_| {
            if phase == "estimate" {
                Err(LanderError::TxSubmissionDeferred)
            } else {
                Ok(())
            }
        });
        adapter
            .expect_submit()
            .times(usize::from(phase != "estimate"))
            .returning(|_| Err(LanderError::TxSubmissionDeferred));
        let (state, pool) = reprocess_test_state(adapter);
        let mut tx = create_random_txs_and_store_them(
            1,
            &state.payload_db,
            &state.tx_db,
            TransactionStatus::PendingInclusion,
        )
        .await
        .remove(0);
        for pass in 0..if phase == "simulation" { 2 } else { 1 } {
            InclusionStage::process_pending_tx(tx.clone(), &state, &pool, "test")
                .await
                .unwrap();
            tx = pool.lock().await.get(&tx.uuid).cloned().unwrap();
            assert_eq!(tx.status, TransactionStatus::PendingInclusion);
            assert!(tx.last_submission_attempt.is_some());
            assert_eq!(
                tx.submission_attempts,
                u32::from(phase == "send" || pass == 1)
            );
            assert_tx_status(
                vec![tx.clone()],
                &state.tx_db,
                &state.payload_db,
                TransactionStatus::PendingInclusion,
            )
            .await;
        }
        assert_eq!(
            calls.load(Ordering::SeqCst),
            if phase == "simulation" { 2 } else { 1 }
        );
    }
}

fn drop_request_test_state(
    mock_adapter: MockAdapter,
) -> (
    DispatcherState,
    InclusionStagePool,
    Arc<dyn PayloadDb>,
    Arc<dyn TransactionDb>,
) {
    let (payload_db, tx_db, _) = tmp_dbs();
    let state = DispatcherState::new(
        payload_db.clone(),
        tx_db.clone(),
        Arc::new(mock_adapter),
        DispatcherMetrics::dummy_instance(),
        "test".to_string(),
    );
    (state, Default::default(), payload_db, tx_db)
}

/// An adapter answering the drop checks: payload delivery, then on-chain status.
fn drop_check_adapter(
    delivered: fn() -> Result<bool, LanderError>,
    chain_status: fn() -> Result<TransactionStatus, LanderError>,
) -> MockAdapter {
    let mut mock_adapter = MockAdapter::new();
    mock_adapter
        .expect_payload_delivered()
        .returning(move |_| delivered());
    mock_adapter
        .expect_tx_status()
        .returning(move |_| chain_status());
    mock_adapter
}

fn undelivered_and_pending() -> MockAdapter {
    drop_check_adapter(|| Ok(false), || Ok(TransactionStatus::PendingInclusion))
}

/// Store one transaction with the given status and place it in the inclusion pool.
async fn pooled_tx(
    pool: &InclusionStagePool,
    payload_db: &Arc<dyn PayloadDb>,
    tx_db: &Arc<dyn TransactionDb>,
    status: TransactionStatus,
) -> Vec<Transaction> {
    let txs = create_random_txs_and_store_them(1, payload_db, tx_db, status).await;
    pool.lock()
        .await
        .insert(txs[0].uuid.clone(), txs[0].clone());
    txs
}

/// Request a drop through the command entrypoint while the inclusion stage runs one scan.
/// Callers leave the pool empty after the drop, so the scan needs no further adapter calls.
async fn drop_during_scan(
    state: &DispatcherState,
    pool: &InclusionStagePool,
    tx_uuid: TransactionUuid,
) -> Result<DropTransactionOutcome, LanderError> {
    let entrypoint = DispatcherEntrypoint::from_inner(state.clone());
    let (finality_sender, _finality_receiver) = mpsc::channel(1);
    // `join!` polls the request first, so it is queued before the scan applies it.
    let (outcome, step) = tokio::join!(
        entrypoint.drop_transaction(tx_uuid),
        InclusionStage::process_txs_step(pool, &finality_sender, state, "test"),
    );
    step.unwrap();
    outcome
}

/// Request a drop and apply it without scanning, for transactions that stay pooled.
async fn drop_without_scan(
    state: &DispatcherState,
    pool: &InclusionStagePool,
    tx_uuid: TransactionUuid,
) -> Result<DropTransactionOutcome, LanderError> {
    let entrypoint = DispatcherEntrypoint::from_inner(state.clone());
    tokio::join!(
        entrypoint.drop_transaction(tx_uuid),
        InclusionStage::apply_drop_requests(pool, state),
    )
    .0
}

fn operator_dropped() -> TransactionStatus {
    TransactionStatus::Dropped(TxDropReason::OperatorRequest)
}

/// Assert a refused drop left the pending transaction pooled and unchanged.
async fn assert_still_pending(
    txs: Vec<Transaction>,
    pool: &InclusionStagePool,
    payload_db: &Arc<dyn PayloadDb>,
    tx_db: &Arc<dyn TransactionDb>,
) {
    assert!(are_all_txs_in_pool(txs.clone(), pool).await);
    assert_tx_status(txs, tx_db, payload_db, TransactionStatus::PendingInclusion).await;
}

#[tokio::test]
async fn drop_request_drops_pending_tx_and_releases_its_payloads() {
    let (state, pool, payload_db, tx_db) = drop_request_test_state(undelivered_and_pending());
    let txs = pooled_tx(
        &pool,
        &payload_db,
        &tx_db,
        TransactionStatus::PendingInclusion,
    )
    .await;

    let outcome = drop_during_scan(&state, &pool, txs[0].uuid.clone()).await;

    assert_eq!(outcome.unwrap(), DropTransactionOutcome::Dropped);
    assert!(are_no_txs_in_pool(txs.clone(), &pool).await);
    assert_tx_status(txs, &tx_db, &payload_db, operator_dropped()).await;
}

#[tokio::test]
async fn drop_request_keeps_tx_whose_payload_is_delivered() {
    let (state, pool, payload_db, tx_db) = drop_request_test_state(drop_check_adapter(
        || Ok(true),
        || Ok(TransactionStatus::PendingInclusion),
    ));
    let txs = pooled_tx(
        &pool,
        &payload_db,
        &tx_db,
        TransactionStatus::PendingInclusion,
    )
    .await;

    let outcome = drop_without_scan(&state, &pool, txs[0].uuid.clone()).await;

    assert_eq!(outcome.unwrap(), DropTransactionOutcome::PayloadDelivered);
    assert_still_pending(txs, &pool, &payload_db, &tx_db).await;
}

#[tokio::test]
async fn drop_request_keeps_tx_when_payload_delivery_cannot_be_read() {
    let (state, pool, payload_db, tx_db) = drop_request_test_state(drop_check_adapter(
        || Err(LanderError::NetworkError("rpc down".to_owned())),
        || Ok(TransactionStatus::PendingInclusion),
    ));
    let txs = pooled_tx(
        &pool,
        &payload_db,
        &tx_db,
        TransactionStatus::PendingInclusion,
    )
    .await;

    let outcome = drop_without_scan(&state, &pool, txs[0].uuid.clone()).await;

    assert!(matches!(outcome, Err(LanderError::NetworkError(_))));
    assert_still_pending(txs, &pool, &payload_db, &tx_db).await;
}

#[tokio::test]
async fn drop_request_keeps_tx_that_landed_since_the_last_scan() {
    let (state, pool, payload_db, tx_db) = drop_request_test_state(drop_check_adapter(
        || Ok(false),
        || Ok(TransactionStatus::Included),
    ));
    let txs = pooled_tx(
        &pool,
        &payload_db,
        &tx_db,
        TransactionStatus::PendingInclusion,
    )
    .await;

    let outcome = drop_without_scan(&state, &pool, txs[0].uuid.clone()).await;

    assert_eq!(
        outcome.unwrap(),
        DropTransactionOutcome::NotDroppable(TransactionStatus::Included)
    );
    assert_still_pending(txs, &pool, &payload_db, &tx_db).await;
}

#[tokio::test]
async fn drop_request_keeps_tx_when_its_chain_status_cannot_be_read() {
    let (state, pool, payload_db, tx_db) = drop_request_test_state(drop_check_adapter(
        || Ok(false),
        || Err(LanderError::NetworkError("rpc down".to_owned())),
    ));
    let txs = pooled_tx(
        &pool,
        &payload_db,
        &tx_db,
        TransactionStatus::PendingInclusion,
    )
    .await;

    let outcome = drop_without_scan(&state, &pool, txs[0].uuid.clone()).await;

    assert!(matches!(outcome, Err(LanderError::NetworkError(_))));
    assert_still_pending(txs, &pool, &payload_db, &tx_db).await;
}

#[tokio::test]
async fn second_drop_request_reports_tx_already_dropped() {
    let (state, pool, payload_db, tx_db) = drop_request_test_state(undelivered_and_pending());
    let txs = pooled_tx(
        &pool,
        &payload_db,
        &tx_db,
        TransactionStatus::PendingInclusion,
    )
    .await;
    let first = drop_during_scan(&state, &pool, txs[0].uuid.clone()).await;
    assert_eq!(first.unwrap(), DropTransactionOutcome::Dropped);

    let second = drop_during_scan(&state, &pool, txs[0].uuid.clone()).await;

    assert_eq!(
        second.unwrap(),
        DropTransactionOutcome::NotDroppable(operator_dropped())
    );
    assert_tx_status(txs, &tx_db, &payload_db, operator_dropped()).await;
}

#[tokio::test]
async fn drop_request_for_unknown_tx_reports_not_found() {
    let (state, pool, _, _) = drop_request_test_state(MockAdapter::new());

    let outcome = drop_during_scan(&state, &pool, TransactionUuid::random()).await;

    assert_eq!(outcome.unwrap(), DropTransactionOutcome::NotFound);
}

#[tokio::test]
async fn drop_request_leaves_tx_outside_inclusion_pool_unchanged() {
    let (state, pool, payload_db, tx_db) = drop_request_test_state(MockAdapter::new());
    let txs =
        create_random_txs_and_store_them(1, &payload_db, &tx_db, TransactionStatus::Finalized)
            .await;

    let outcome = drop_during_scan(&state, &pool, txs[0].uuid.clone()).await;

    assert_eq!(
        outcome.unwrap(),
        DropTransactionOutcome::NotDroppable(TransactionStatus::Finalized)
    );
    assert_tx_status(txs, &tx_db, &payload_db, TransactionStatus::Finalized).await;
}

#[tokio::test]
async fn drop_request_applies_after_requester_stops_waiting() {
    let (state, pool, payload_db, tx_db) = drop_request_test_state(undelivered_and_pending());
    let txs = pooled_tx(
        &pool,
        &payload_db,
        &tx_db,
        TransactionStatus::PendingInclusion,
    )
    .await;

    drop(state.request_tx_drop(txs[0].uuid.clone()).await);
    InclusionStage::apply_drop_requests(&pool, &state).await;

    assert!(are_no_txs_in_pool(txs.clone(), &pool).await);
    assert_tx_status(txs, &tx_db, &payload_db, operator_dropped()).await;
}

#[tokio::test]
async fn drop_request_waits_for_recovery_before_applying() {
    let (payload_db, tx_db, _) = tmp_dbs();
    let state = DispatcherState::new_recovery_pending(
        payload_db.clone(),
        tx_db.clone(),
        Arc::new(undelivered_and_pending()),
        DispatcherMetrics::dummy_instance(),
        "test".to_string(),
    );
    let pool = InclusionStagePool::default();
    let txs = pooled_tx(
        &pool,
        &payload_db,
        &tx_db,
        TransactionStatus::PendingInclusion,
    )
    .await;
    let mut response = state
        .request_tx_drop(txs[0].uuid.clone())
        .await
        .expect("request queued");

    InclusionStage::apply_drop_requests(&pool, &state).await;
    assert!(response.try_recv().is_err());
    assert_still_pending(txs.clone(), &pool, &payload_db, &tx_db).await;

    state.mark_recovery_complete();
    InclusionStage::apply_drop_requests(&pool, &state).await;

    assert_eq!(
        response.await.unwrap().unwrap(),
        DropTransactionOutcome::Dropped
    );
    assert_tx_status(txs, &tx_db, &payload_db, operator_dropped()).await;
}

#[tokio::test]
async fn drop_requests_beyond_the_pending_limit_are_rejected() {
    let (state, _, _, _) = drop_request_test_state(MockAdapter::new());
    let mut queued = Vec::new();
    for _ in 0..MAX_PENDING_DROP_REQUESTS {
        queued.push(
            state
                .request_tx_drop(TransactionUuid::random())
                .await
                .expect("request queued"),
        );
    }

    let outcome = DispatcherEntrypoint::from_inner(state.clone())
        .drop_transaction(TransactionUuid::random())
        .await;

    assert_eq!(
        outcome.unwrap(),
        DropTransactionOutcome::TooManyPendingRequests
    );
}

#[tokio::test]
async fn each_scan_applies_a_bounded_number_of_drop_requests() {
    let (state, pool, _, _) = drop_request_test_state(MockAdapter::new());
    let mut responses = Vec::new();
    for _ in 0..=MAX_DROPS_PER_SCAN {
        responses.push(
            state
                .request_tx_drop(TransactionUuid::random())
                .await
                .expect("request queued"),
        );
    }

    InclusionStage::apply_drop_requests(&pool, &state).await;
    let mut last = responses.pop().expect("last response");
    for response in responses {
        assert_eq!(
            response.await.unwrap().unwrap(),
            DropTransactionOutcome::NotFound
        );
    }
    assert!(last.try_recv().is_err());

    InclusionStage::apply_drop_requests(&pool, &state).await;
    assert_eq!(
        last.await.unwrap().unwrap(),
        DropTransactionOutcome::NotFound
    );
}

#[tokio::test(start_paused = true)]
async fn drop_guard_read_that_never_answers_times_out() {
    let outcome = with_guard_deadline(std::future::pending::<()>()).await;

    assert!(matches!(outcome, Err(LanderError::NetworkError(_))));
}
