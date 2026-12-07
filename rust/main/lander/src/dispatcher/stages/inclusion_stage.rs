use std::cmp::max;
use std::collections::{HashMap, VecDeque};
use std::future::Future;
use std::sync::Arc;
use std::time::{Duration, Instant};

use chrono::{DateTime, Utc};
use derive_new::new;
use eyre::{eyre, Result};
use futures_util::{future::try_join_all, try_join, StreamExt};
use hyperlane_metric::rpc_operation::{with_rpc_operation, RpcOperation};
use tokio::sync::{mpsc, Mutex};
use tokio::time::sleep;
use tracing::{error, info, info_span, instrument, warn, Instrument};

use crate::{
    dispatcher::stages::utils::update_tx_status,
    error::LanderError,
    payload::{DropReason as PayloadDropReason, FullPayload, PayloadStatus},
    transaction::{DropReason as TxDropReason, Transaction, TransactionStatus, TransactionUuid},
};

use super::{
    utils::{
        buffer_ordered_bounded, call_until_success_or_nonretryable_error,
        read_transaction_status_batch, FinalizedStatusRead,
    },
    DispatcherState, DropTransactionOutcome,
};

#[cfg(test)]
pub mod tests;

pub type InclusionStagePool = Arc<Mutex<HashMap<TransactionUuid, Transaction>>>;

pub const STAGE_NAME: &str = "InclusionStage";

// Each scan applies a few drop requests, so a backlog cannot delay inclusion work.
const MAX_DROPS_PER_SCAN: usize = 4;
// A slow chain read keeps the transaction rather than holding up the scan.
const DROP_GUARD_READ_TIMEOUT: Duration = Duration::from_secs(15);

const MIN_TX_STATUS_CHECK_DELAY: Duration = Duration::from_millis(100);
// Upper bound on how rarely a long-pending tx is re-checked. Caps the
// exponential backoff so a tx that never lands on-chain stops spamming the RPC
// while still being polled occasionally in case it eventually confirms.
const MAX_TX_STATUS_CHECK_DELAY: Duration = Duration::from_secs(5 * 60);
const REPROCESS_TXS_LIVENESS_RATE: Duration = Duration::from_secs(5);
// Bounds idle reorg-detection latency without reducing the liveness heartbeat rate.
const MAX_REPROCESS_TXS_POLL_RATE: Duration = Duration::from_secs(5 * 60);
const STATUS_READ_CONCURRENCY: usize = 16;

#[derive(Debug)]
enum SubmitOutcome {
    Submitted(Transaction),
    RetryLater(Transaction, LanderError),
}

pub struct InclusionStage {
    pub(crate) pool: InclusionStagePool,
    tx_receiver: mpsc::Receiver<Transaction>,
    finality_stage_sender: mpsc::Sender<Transaction>,
    state: DispatcherState,
    domain: String,
}

impl InclusionStage {
    pub fn new(
        tx_receiver: mpsc::Receiver<Transaction>,
        finality_stage_sender: mpsc::Sender<Transaction>,
        state: DispatcherState,
        domain: String,
    ) -> Self {
        Self {
            pool: Arc::new(Mutex::new(HashMap::new())),
            tx_receiver,
            finality_stage_sender,
            state,
            domain,
        }
    }

    pub async fn run(self) {
        let InclusionStage {
            pool,
            tx_receiver,
            finality_stage_sender,
            state,
            domain,
        } = self;
        let futures = vec![
            tokio::spawn(
                Self::receive_reprocess_txs(domain.clone(), pool.clone(), state.clone())
                    .instrument(info_span!("receive_reprocess_txs_task")),
            ),
            tokio::spawn(
                Self::receive_txs(tx_receiver, pool.clone(), state.clone(), domain.clone())
                    .instrument(info_span!("receive_txs_task")),
            ),
            tokio::spawn(
                Self::process_txs(pool, finality_stage_sender, state, domain)
                    .instrument(info_span!("process_txs_task")),
            ),
        ];
        if let Err(err) = try_join_all(futures).await {
            error!(
                error=?err,
                "Inclusion stage future panicked"
            );
        }
    }

    #[instrument(skip_all, fields(?domain))]
    pub async fn receive_txs(
        mut building_stage_receiver: mpsc::Receiver<Transaction>,
        pool: InclusionStagePool,
        state: DispatcherState,
        domain: String,
    ) -> Result<(), LanderError> {
        loop {
            state
                .metrics
                .update_liveness_metric(format!("{STAGE_NAME}::receive_txs").as_str(), &domain);
            if let Some(tx) = building_stage_receiver.recv().await {
                let pool_len = {
                    let mut pool_lock = pool.lock().await;
                    let pool_len = pool_lock.len();
                    pool_lock.insert(tx.uuid.clone(), tx.clone());
                    pool_len
                };
                info!(?tx, "Received transaction");
                state
                    .metrics
                    .update_queue_length_metric(STAGE_NAME, pool_len as u64, &domain);
            } else {
                error!("Building stage channel closed");
                return Err(LanderError::ChannelClosed);
            }
        }
    }

    #[instrument(skip_all, fields(?domain))]
    async fn process_txs(
        pool: InclusionStagePool,
        finality_stage_sender: mpsc::Sender<Transaction>,
        state: DispatcherState,
        domain: String,
    ) -> Result<(), LanderError> {
        let base_interval = *state.adapter.estimated_block_time();
        // Use adaptive polling interval based on block time, but never faster than 100ms
        // for small block time chains, and never slower than 1/4 block time for responsiveness
        let polling_interval = max(
            base_interval.div_f64(4.0), // Never slower than 1/4 block time for responsiveness
            MIN_TX_STATUS_CHECK_DELAY,  // Never faster than 100ms to avoid excessive RPC calls
        );

        loop {
            sleep(polling_interval).await;
            Self::process_txs_step(&pool, &finality_stage_sender, &state, &domain).await?;
        }
    }

    pub async fn process_txs_step(
        pool: &InclusionStagePool,
        finality_stage_sender: &mpsc::Sender<Transaction>,
        state: &DispatcherState,
        domain: &str,
    ) -> Result<(), LanderError> {
        state
            .metrics
            .update_liveness_metric(format!("{STAGE_NAME}::process_txs").as_str(), domain);

        Self::apply_drop_requests(pool, state).await;

        let scan_started = Instant::now();
        let pool_snapshot = {
            let pool_snapshot = pool.lock().await;
            state.metrics.update_queue_length_metric(
                STAGE_NAME,
                pool_snapshot.len() as u64,
                domain,
            );
            pool_snapshot.values().cloned().collect::<Vec<_>>()
        };
        let now = chrono::Utc::now();
        let oldest_unchecked_age = pool_snapshot
            .iter()
            .filter_map(|tx| {
                now.signed_duration_since(tx.last_status_check.unwrap_or(tx.creation_timestamp))
                    .to_std()
                    .ok()
            })
            .max()
            .unwrap_or_default();
        state
            .metrics
            .update_oldest_unchecked_transaction_age_metric(
                STAGE_NAME,
                oldest_unchecked_age,
                domain,
            );
        if pool_snapshot.is_empty() {
            state.metrics.update_status_scan_duration_metric(
                STAGE_NAME,
                scan_started.elapsed(),
                domain,
            );
            return Ok(());
        }
        info!(pool_size=?pool_snapshot.len() , "Processing transactions in inclusion pool");

        let base_interval = *state.adapter.estimated_block_time();
        let mut eligible_txs = pool_snapshot
            .into_iter()
            .filter(|tx| Self::tx_ready_for_processing(base_interval, now, tx))
            .collect::<Vec<_>>();
        super::utils::sort_transactions_for_mutation(&mut eligible_txs);
        let status_batch_size = state
            .adapter
            .tx_status_batch_size()
            .clamp(1, STATUS_READ_CONCURRENCY);
        let status_batch_concurrency = STATUS_READ_CONCURRENCY.div_ceil(status_batch_size);
        let batch_count = eligible_txs.len().div_ceil(status_batch_size);
        let mut remaining_txs = eligible_txs.into_iter();
        let status_batches = (0..batch_count)
            .map(|_| {
                remaining_txs
                    .by_ref()
                    .take(status_batch_size)
                    .collect::<Vec<_>>()
            })
            .collect::<Vec<_>>();
        drop(remaining_txs);
        let status_reads = status_batches.into_iter().map(|batch| {
            read_transaction_status_batch(state, batch, FinalizedStatusRead::Query, STAGE_NAME)
        });
        let status_reads = buffer_ordered_bounded(status_reads, status_batch_concurrency);
        let status_reads = status_reads.flat_map(futures_util::stream::iter);
        futures_util::pin_mut!(status_reads);

        let result = async {
            while let Some((snapshot_tx, mut checked_tx, status)) = status_reads.next().await {
                // Update liveness metric on every tx as well.
                // This prevents alert misfires when there are many txs to process.
                state
                    .metrics
                    .update_liveness_metric(format!("{STAGE_NAME}::process_txs").as_str(), domain);

                if !Self::replace_if_unchanged(pool, &snapshot_tx, checked_tx.clone()).await {
                    info!(tx_uuid = ?snapshot_tx.uuid, "Skipping stale transaction status result");
                    continue;
                }

                let tx_status = match status {
                    Ok(status) => status,
                    Err(err) if err.is_infra_error() => {
                        warn!(
                            ?err,
                            tx = ?checked_tx,
                            "Error reading transaction status. Retrying later"
                        );
                        Self::update_inclusion_stage_metric(state, domain, &err);
                        state.store_tx(&checked_tx).await;
                        continue;
                    }
                    Err(err) => {
                        error!(?err, tx = ?checked_tx, "Error processing transaction. Dropping it");
                        let drop_reason = match &err {
                            LanderError::TxDropped(reason) => reason.clone(),
                            _ => TxDropReason::Other(err.to_string()),
                        };
                        Self::drop_tx(state, &mut checked_tx, drop_reason, pool).await?;
                        Self::update_inclusion_stage_metric(state, domain, &err);
                        continue;
                    }
                };
                info!(tx = ?checked_tx, next_tx_status = ?tx_status, "Transaction status");
                if let Err(err) = Self::try_process_tx_with_next_status(
                    checked_tx.clone(),
                    tx_status,
                    finality_stage_sender,
                    state,
                    pool,
                    domain,
                )
                .await
                {
                    if matches!(err, LanderError::ChannelSendFailure(_)) {
                        error!(
                            ?err,
                            tx = ?checked_tx,
                            "Failed to forward transaction. Retaining it for retry"
                        );
                        Self::update_inclusion_stage_metric(state, domain, &err);
                        continue;
                    }

                    error!(?err, tx = ?checked_tx, "Error processing transaction. Dropping it");
                    let drop_reason = match &err {
                        LanderError::TxDropped(reason) => reason.clone(),
                        _ => TxDropReason::Other(err.to_string()),
                    };
                    Self::drop_tx(state, &mut checked_tx, drop_reason, pool).await?;
                    Self::update_inclusion_stage_metric(state, domain, &err);
                }
            }
            Ok(())
        }
        .await;
        state.metrics.update_status_scan_duration_metric(
            STAGE_NAME,
            scan_started.elapsed(),
            domain,
        );
        result
    }

    #[instrument(skip_all, fields(?domain))]
    pub async fn receive_reprocess_txs(
        domain: String,
        pool: InclusionStagePool,
        state: DispatcherState,
    ) -> Result<(), LanderError> {
        let base_poll_rate = match state.adapter.reprocess_txs_poll_rate() {
            Some(s) => s,
            // if no poll rate, then that means we don't worry about reprocessing txs
            None => return Ok(()),
        };
        let max_poll_rate = MAX_REPROCESS_TXS_POLL_RATE.max(base_poll_rate);
        let mut poll_rate = base_poll_rate;
        let liveness_stage = format!("{STAGE_NAME}::receive_reprocess_txs");
        loop {
            state
                .metrics
                .update_liveness_metric(&liveness_stage, &domain);

            let poll_sleep = tokio::time::sleep(poll_rate);
            tokio::pin!(poll_sleep);
            let woke_for_activity = loop {
                tokio::select! {
                    biased;
                    _ = state.wait_for_reprocess_txs_activity() => break true,
                    _ = &mut poll_sleep => break false,
                    _ = tokio::time::sleep(REPROCESS_TXS_LIVENESS_RATE) => {
                        state.metrics.update_liveness_metric(&liveness_stage, &domain);
                    },
                }
            };
            if woke_for_activity {
                poll_rate = base_poll_rate;
            }
            tracing::debug!(
                domain,
                "Checking for any transactions that needs reprocessing"
            );

            let txs = match with_rpc_operation(
                RpcOperation::TransactionLifecycle,
                state.adapter.get_reprocess_txs(),
            )
            .await
            {
                Ok(s) => s,
                Err(err) => {
                    poll_rate = base_poll_rate;
                    warn!(
                        ?err,
                        domain, "Failed to check for transactions that need reprocessing"
                    );
                    continue;
                }
            };
            if txs.is_empty() {
                poll_rate = poll_rate.saturating_mul(2).min(max_poll_rate);
                continue;
            }

            poll_rate = base_poll_rate;
            tracing::debug!(?txs, "Reprocessing transactions");
            let mut locked_pool = pool.lock().await;
            for tx in txs {
                locked_pool.insert(tx.uuid.clone(), tx);
            }
        }
    }

    fn tx_ready_for_processing(
        base_interval: Duration,
        now: DateTime<Utc>,
        tx: &Transaction,
    ) -> bool {
        // Implement per-transaction backoff: don't check transactions too frequently
        if let Some(last_check) = tx.last_status_check {
            let time_since_last_check = now.signed_duration_since(last_check);

            // Calculate the backoff interval based on how long the transaction has been pending
            let tx_age = now.signed_duration_since(tx.creation_timestamp);
            let backoff_interval = if tx_age.num_seconds() < 30 {
                // New transactions: check every quarter of block time (responsive)
                // But for very new transactions (< 1 second), allow immediate recheck for testing
                if tx_age.num_seconds() < 1 {
                    Duration::ZERO // Immediate recheck for tests
                } else {
                    max(
                        base_interval.div_f64(4.0),
                        MIN_TX_STATUS_CHECK_DELAY.div_f64(4.0),
                    )
                }
            } else if tx_age.num_seconds() < 300 {
                // Medium age transactions: check every half of block time
                max(
                    base_interval.div_f64(2.0),
                    MIN_TX_STATUS_CHECK_DELAY.div_f64(2.0),
                )
            } else {
                // Old transactions (likely stuck, e.g. a tx that never landed
                // on-chain): exponentially back off from one block time, doubling
                // every 5 minutes of age, capped at MAX_TX_STATUS_CHECK_DELAY.
                // This stops us from hammering the RPC's confirmation endpoint for
                // transactions that may never confirm, while still polling them
                // occasionally in case they eventually do.
                let base = max(base_interval, MIN_TX_STATUS_CHECK_DELAY);
                let steps = tx_age
                    .num_seconds()
                    .saturating_sub(300)
                    .checked_div(300)
                    .unwrap_or_default()
                    .clamp(0, 16);
                let steps = u32::try_from(steps).expect("backoff steps are clamped to u32 range");
                base.saturating_mul(2u32.saturating_pow(steps))
                    .min(MAX_TX_STATUS_CHECK_DELAY)
            };

            // Skip this transaction if we checked it too recently
            if time_since_last_check
                .to_std()
                .unwrap_or(Duration::from_secs(0))
                < backoff_interval
            {
                return false;
            }
        }
        true
    }

    async fn replace_if_unchanged(
        pool: &InclusionStagePool,
        snapshot_tx: &Transaction,
        checked_tx: Transaction,
    ) -> bool {
        let mut pool = pool.lock().await;
        if pool.get(&snapshot_tx.uuid) != Some(snapshot_tx) {
            return false;
        }
        pool.insert(checked_tx.uuid.clone(), checked_tx);
        true
    }

    #[instrument(
        skip_all,
        name = "InclusionStage::try_process_tx_with_next_status",
        fields(tx_uuid = ?tx.uuid, previous_tx_status = ?tx.status, next_tx_status = ?tx_status, payloads = ?tx.payload_details)
    )]
    async fn try_process_tx_with_next_status(
        mut tx: Transaction,
        tx_status: TransactionStatus,
        finality_stage_sender: &mpsc::Sender<Transaction>,
        state: &DispatcherState,
        pool: &InclusionStagePool,
        domain: &str,
    ) -> Result<(), LanderError> {
        match tx_status {
            TransactionStatus::PendingInclusion | TransactionStatus::Mempool => {
                info!(tx_uuid = ?tx.uuid, ?tx_status, "Transaction is pending inclusion");
                update_tx_status(state, &mut tx, tx_status.clone()).await?;
                pool.lock().await.insert(tx.uuid.clone(), tx.clone());
                if !with_rpc_operation(
                    RpcOperation::TransactionLifecycle,
                    state.adapter.tx_ready_for_resubmission(&tx),
                )
                .await
                {
                    info!(?tx, "Transaction is not ready for resubmission");
                    return Ok(());
                }
                Self::process_pending_tx(tx, state, pool, domain).await
            }
            TransactionStatus::Included | TransactionStatus::Finalized => {
                // Finality owns the terminal commit, after payload verification.
                // Keep failed/cancelled handoffs recoverable in the DB and pool.
                update_tx_status(state, &mut tx, TransactionStatus::Included).await?;
                let tx_uuid = tx.uuid.clone();
                pool.lock().await.insert(tx_uuid.clone(), tx.clone());
                // Preserve the observed status in the handoff to avoid another
                // RPC for transactions already known to be finalized.
                tx.status = tx_status.clone();
                finality_stage_sender.send(tx).await.map_err(|err| {
                    tracing::error!(?err, "Failed to send tx to finality stage");
                    LanderError::ChannelSendFailure(Box::new(err))
                })?;
                info!(?tx_uuid, ?tx_status, "Transaction included in block");
                pool.lock().await.remove(&tx_uuid);
                Ok(())
            }
            TransactionStatus::Dropped(ref reason) => {
                error!(
                    ?tx,
                    ?tx_status,
                    "Transaction has invalid status for inclusion stage"
                );
                Err(LanderError::TxDropped(reason.clone()))
            }
        }
    }

    #[instrument(skip_all, name = "InclusionStage::process_pending_tx")]
    async fn process_pending_tx(
        mut tx: Transaction,
        state: &DispatcherState,
        pool: &InclusionStagePool,
        domain: &str,
    ) -> Result<(), LanderError> {
        info!(?tx, "Processing pending transaction");

        // update tx submission attempts
        tx.submission_attempts = tx.submission_attempts.saturating_add(1);
        tx.last_submission_attempt = Some(chrono::Utc::now());

        let preflight = async {
            tx = Self::simulate_tx(tx.clone(), state).await?;
            tx = Self::estimate_tx(&tx, state).await?;
            Ok::<_, LanderError>(())
        }
        .await;
        match preflight {
            Ok(()) => {}
            Err(reason @ LanderError::TxSubmissionDeferred) => {
                // No broadcast attempt occurred. In particular, a timed-out
                // simulation must run again on the next pass.
                tx.submission_attempts = tx.submission_attempts.saturating_sub(1);
                return Self::retain_for_retry(tx, reason, state, pool, domain).await;
            }
            Err(err) => return Err(err),
        }

        // Submitting transaction to the node
        tx = match Self::submit_tx(tx, state).await? {
            SubmitOutcome::Submitted(tx) => tx,
            SubmitOutcome::RetryLater(tx, reason) => {
                return Self::retain_for_retry(tx, reason, state, pool, domain).await;
            }
        };
        info!(?tx, "Transaction submitted to node");

        state
            .metrics
            .update_transaction_submissions_metric(&state.domain);
        state
            .adapter
            .update_vm_specific_metrics(&tx, &state.metrics);
        // update tx status in db
        update_tx_status(state, &mut tx, TransactionStatus::Mempool).await?;

        // update the pool entry of this tx, to reflect any changes such as
        // the gas price, hash, etc
        pool.lock().await.insert(tx.uuid.clone(), tx.clone());

        Ok(())
    }

    async fn retain_for_retry(
        mut tx: Transaction,
        reason: LanderError,
        state: &DispatcherState,
        pool: &InclusionStagePool,
        domain: &str,
    ) -> Result<(), LanderError> {
        warn!(?tx, ?reason, "Retaining transaction for a later retry");
        Self::update_inclusion_stage_metric(state, domain, &reason);
        let status = tx.status.clone();
        update_tx_status(state, &mut tx, status).await?;
        pool.lock().await.insert(tx.uuid.clone(), tx);
        Ok(())
    }

    async fn submit_tx(
        tx: Transaction,
        state: &DispatcherState,
    ) -> Result<SubmitOutcome, LanderError> {
        // Submission retries retain tx fields (e.g. gas price) set by previous
        // attempts. The retry future borrows this local mutex until it completes.
        let tx_shared = Mutex::new(tx);
        // successively calling `submit` will result in escalating gas price until the tx is accepted
        // by the node.
        // at this point, not all VMs return information about whether the tx was reverted.
        // so dropping reverted payloads has to happen in the finality step
        let deferred_reason = call_until_success_or_nonretryable_error(
            || async {
                let mut tx_guard = tx_shared.lock().await;
                let submit_result = with_rpc_operation(RpcOperation::TransactionLifecycle, state.adapter.submit(&mut tx_guard)).await;

                match submit_result {
                    Ok(()) => Ok(None),
                    Err(err) if matches!(err, LanderError::TxAlreadyExists) => {
                        warn!(tx=?tx_guard, ?err, "Transaction resubmission failed, will check the status of transaction before dropping it");
                        Ok(None)
                    }
                    Err(err @ (LanderError::TxGasCapReached | LanderError::TxSubmissionDeferred)) => Ok(Some(err)),
                    Err(err) => Err(err),
                }
            },
            "Submitting transaction",
            state,
        )
        .await?;
        let submitted_tx = tx_shared.into_inner();
        if let Some(reason) = deferred_reason {
            Ok(SubmitOutcome::RetryLater(submitted_tx, reason))
        } else {
            state.notify_reprocess_txs_activity();
            Ok(SubmitOutcome::Submitted(submitted_tx))
        }
    }

    async fn estimate_tx(
        tx: &Transaction,
        state: &DispatcherState,
    ) -> Result<Transaction, LanderError> {
        call_until_success_or_nonretryable_error(
            || {
                let tx_clone = tx.clone();
                async move {
                    let mut tx_clone_inner = tx_clone;
                    with_rpc_operation(
                        RpcOperation::RelayerEstimate,
                        state.adapter.estimate_tx(&mut tx_clone_inner),
                    )
                    .await?;
                    Ok(tx_clone_inner)
                }
            },
            "Estimating transaction",
            state,
        )
        .await
    }

    async fn simulate_tx(
        tx: Transaction,
        state: &DispatcherState,
    ) -> Result<Transaction, LanderError> {
        if tx.submission_attempts > 1 {
            info!(
                ?tx,
                "Skipping simulation for transaction with submission attempts > 1"
            );
            return Ok(tx);
        }

        // simulate transaction if the transaction has not been submitted yet
        let (transaction, failed_payloads) = call_until_success_or_nonretryable_error(
            || {
                let tx_clone = tx.clone();
                async move {
                    let mut tx_clone_inner = tx_clone;
                    let failed_payloads = with_rpc_operation(
                        RpcOperation::RelayerEstimate,
                        state.adapter.simulate_tx(&mut tx_clone_inner),
                    )
                    .await?;
                    Ok((tx_clone_inner, failed_payloads))
                }
            },
            "Simulating transaction",
            state,
        )
        .await?;

        // drop failed payloads
        state
            .update_status_for_payloads(
                &failed_payloads,
                PayloadStatus::Dropped(PayloadDropReason::FailedSimulation),
            )
            .await;

        Ok(transaction)
    }

    async fn drop_tx(
        state: &DispatcherState,
        tx: &mut Transaction,
        reason: TxDropReason,
        pool: &InclusionStagePool,
    ) -> Result<()> {
        warn!(?tx, "Dropping tx");
        let new_tx_status = TransactionStatus::Dropped(reason);
        // this will drop the payloads as well
        update_tx_status(state, tx, new_tx_status.clone()).await?;
        pool.lock().await.remove(&tx.uuid);
        Ok(())
    }

    /// Apply queued operator drop requests. This runs in the task that resubmits
    /// transactions, so no in-flight submission can restore a dropped transaction.
    async fn apply_drop_requests(pool: &InclusionStagePool, state: &DispatcherState) {
        for request in state.take_drop_requests(MAX_DROPS_PER_SCAN).await {
            let outcome = Self::drop_on_request(&request.tx_uuid, pool, state).await;
            info!(tx_uuid = ?request.tx_uuid, ?outcome, "Applied transaction drop request");
            // The requester may have stopped waiting; the outcome stands regardless.
            let _ = request.respond_to.send(outcome);
        }
    }

    async fn drop_on_request(
        tx_uuid: &TransactionUuid,
        pool: &InclusionStagePool,
        state: &DispatcherState,
    ) -> Result<DropTransactionOutcome, LanderError> {
        let pooled = pool.lock().await.get(tx_uuid).cloned();
        let Some(mut tx) = pooled else {
            // Only the inclusion pool can be dropped safely. A stored transaction outside
            // it is either terminal or owned by another stage.
            return Ok(
                match state.tx_db.retrieve_transaction_by_uuid(tx_uuid).await? {
                    Some(tx) => DropTransactionOutcome::NotDroppable(tx.status),
                    None => DropTransactionOutcome::NotFound,
                },
            );
        };
        if !Self::awaiting_inclusion(&tx.status) {
            return Ok(DropTransactionOutcome::NotDroppable(tx.status));
        }
        // The pooled status can be a scan old, so check the chain before dropping.
        // Delivery is the reliable guard: a transaction that landed successfully has
        // delivered its payloads. Keep the transaction if delivery cannot be read.
        for payload in &tx.payload_details {
            let delivered = with_guard_deadline(with_rpc_operation(
                RpcOperation::TransactionLifecycle,
                state.adapter.payload_delivered(payload),
            ))
            .await??;
            if delivered {
                return Ok(DropTransactionOutcome::PayloadDelivered);
            }
        }
        // Best effort: some adapters, EVM included, report failed receipt reads as
        // pending. Use the adapter's bounded batch read, since a long-pending
        // transaction can carry many replacement hashes.
        let chain_status = with_guard_deadline(with_rpc_operation(
            RpcOperation::TransactionLifecycle,
            state.adapter.tx_statuses(std::slice::from_ref(&tx)),
        ))
        .await?
        .into_iter()
        .next()
        .ok_or_else(|| eyre!("No status returned for transaction {tx_uuid}"))??;
        if !Self::awaiting_inclusion(&chain_status) {
            return Ok(DropTransactionOutcome::NotDroppable(chain_status));
        }
        warn!(?tx, "Dropping transaction on operator request");
        Self::drop_tx(state, &mut tx, TxDropReason::OperatorRequest, pool).await?;
        Ok(DropTransactionOutcome::Dropped)
    }

    fn awaiting_inclusion(status: &TransactionStatus) -> bool {
        matches!(
            status,
            TransactionStatus::PendingInclusion | TransactionStatus::Mempool
        )
    }

    fn update_inclusion_stage_metric(state: &DispatcherState, domain: &str, err: &LanderError) {
        state.metrics.update_inclusion_stage_error_metric(
            domain,
            &err.to_metrics_label(),
            err.is_infra_error(),
        )
    }
}

/// Bound a chain read made before an operator drop. A timeout keeps the transaction.
async fn with_guard_deadline<F: Future>(read: F) -> Result<F::Output, LanderError> {
    tokio::time::timeout(DROP_GUARD_READ_TIMEOUT, read)
        .await
        .map_err(|_| {
            LanderError::NetworkError("Timed out reading transaction state before drop".to_owned())
        })
}
