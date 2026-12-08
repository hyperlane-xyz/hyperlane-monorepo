// TODO: re-enable clippy warnings
#![allow(dead_code)]

use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc,
};

use chrono::format;
use derive_new::new;
use eyre::Result;
use tokio::{
    sync::{oneshot, Mutex, Notify},
    task::JoinHandle,
};
use tracing::{error, info, instrument, instrument::Instrumented, warn};

use hyperlane_base::{
    db::{HyperlaneRocksDB, DB},
    metrics,
    settings::{ChainConf, RawChainConf},
};
use hyperlane_core::HyperlaneDomain;

use crate::{
    adapter::{AdapterFactory, AdaptsChain},
    dispatcher::{
        metrics::DispatcherMetrics, BuildingStageQueue, DatabaseOrPath, DispatcherSettings,
        PayloadDb, TransactionDb,
    },
    payload::{DropReason, PayloadDetails, PayloadStatus},
    transaction::{Transaction, TransactionUuid},
    LanderError, TransactionStatus,
};

/// Outcome of an operator request to drop a transaction.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum DropTransactionOutcome {
    /// The transaction was awaiting inclusion and is now dropped, releasing its
    /// payloads and, on nonce-based chains, its nonce.
    Dropped,
    /// No transaction with this UUID is stored.
    NotFound,
    /// The transaction is not awaiting inclusion, so it was left unchanged.
    NotDroppable(TransactionStatus),
    /// A payload of the transaction is already delivered on chain, so the transaction
    /// may have landed. It was left unchanged for Lander to confirm.
    PayloadDelivered,
    /// Too many drop requests are outstanding for this domain; nothing was queued.
    TooManyPendingRequests,
}

/// Bounds the drop requests a domain holds while its inclusion stage drains them.
pub(crate) const MAX_PENDING_DROP_REQUESTS: usize = 32;

/// An operator request to drop a transaction, answered by the inclusion stage.
pub(crate) struct DropRequest {
    pub(crate) tx_uuid: TransactionUuid,
    pub(crate) respond_to: oneshot::Sender<Result<DropTransactionOutcome, LanderError>>,
}

/// State that is common to all components of the `PayloadDispatcher`
#[derive(Clone)]
pub struct DispatcherState {
    pub(crate) payload_db: Arc<dyn PayloadDb>,
    pub(crate) tx_db: Arc<dyn TransactionDb>,
    pub(crate) adapter: Arc<dyn AdaptsChain>,
    pub(crate) metrics: DispatcherMetrics,
    pub(crate) domain: String,
    pub(crate) building_stage_queue: BuildingStageQueue,
    recovery_gate: Arc<RecoveryGate>,
    reprocess_txs_wakeup: Arc<Notify>,
    // The inclusion stage applies these between status scans, so a drop never
    // races a concurrent resubmission of the same transaction.
    drop_requests: Arc<Mutex<Vec<DropRequest>>>,
}

struct RecoveryGate {
    ready: AtomicBool,
    activity: Notify,
}

impl RecoveryGate {
    fn new(ready: bool) -> Self {
        Self {
            ready: AtomicBool::new(ready),
            activity: Notify::new(),
        }
    }

    async fn wait(&self) {
        while !self.ready.load(Ordering::Acquire) {
            let notified = self.activity.notified();
            if self.ready.load(Ordering::Acquire) {
                break;
            }
            notified.await;
        }
    }

    fn open(&self) {
        self.ready.store(true, Ordering::Release);
        self.activity.notify_waiters();
    }

    fn is_open(&self) -> bool {
        self.ready.load(Ordering::Acquire)
    }
}

impl DispatcherState {
    pub fn new(
        payload_db: Arc<dyn PayloadDb>,
        tx_db: Arc<dyn TransactionDb>,
        adapter: Arc<dyn AdaptsChain>,
        metrics: DispatcherMetrics,
        domain: String,
    ) -> Self {
        Self::new_with_recovery_state(payload_db, tx_db, adapter, metrics, domain, true)
    }

    fn new_with_recovery_state(
        payload_db: Arc<dyn PayloadDb>,
        tx_db: Arc<dyn TransactionDb>,
        adapter: Arc<dyn AdaptsChain>,
        metrics: DispatcherMetrics,
        domain: String,
        recovery_complete: bool,
    ) -> Self {
        Self {
            payload_db,
            tx_db,
            adapter,
            metrics,
            domain,
            building_stage_queue: BuildingStageQueue::new(),
            recovery_gate: Arc::new(RecoveryGate::new(recovery_complete)),
            reprocess_txs_wakeup: Arc::new(Notify::new()),
            drop_requests: Default::default(),
        }
    }

    pub(crate) fn new_recovery_pending(
        payload_db: Arc<dyn PayloadDb>,
        tx_db: Arc<dyn TransactionDb>,
        adapter: Arc<dyn AdaptsChain>,
        metrics: DispatcherMetrics,
        domain: String,
    ) -> Self {
        Self::new_with_recovery_state(payload_db, tx_db, adapter, metrics, domain, false)
    }

    pub(crate) async fn wait_for_recovery(&self) {
        self.recovery_gate.wait().await;
    }

    pub(crate) fn mark_recovery_complete(&self) {
        self.recovery_gate.open();
    }

    pub(crate) fn notify_reprocess_txs_activity(&self) {
        self.reprocess_txs_wakeup.notify_one();
    }

    pub(crate) async fn wait_for_reprocess_txs_activity(&self) {
        self.reprocess_txs_wakeup.notified().await;
    }

    /// Queue a drop request for the inclusion stage, or return `None` when the domain
    /// already holds `MAX_PENDING_DROP_REQUESTS`. A queued request is applied even if
    /// the returned receiver is dropped before the inclusion stage answers.
    pub(crate) async fn request_tx_drop(
        &self,
        tx_uuid: TransactionUuid,
    ) -> Option<oneshot::Receiver<Result<DropTransactionOutcome, LanderError>>> {
        let mut drop_requests = self.drop_requests.lock().await;
        if drop_requests.len() >= MAX_PENDING_DROP_REQUESTS {
            return None;
        }
        let (respond_to, response) = oneshot::channel();
        drop_requests.push(DropRequest {
            tx_uuid,
            respond_to,
        });
        Some(response)
    }

    /// Take up to `limit` of the oldest drop requests. Requests stay queued until
    /// recovery has loaded pending transactions into the inclusion pool, since a
    /// pending transaction absent from the pool would be reported as not droppable.
    pub(crate) async fn take_drop_requests(&self, limit: usize) -> Vec<DropRequest> {
        if !self.recovery_gate.is_open() {
            return Vec::new();
        }
        let mut drop_requests = self.drop_requests.lock().await;
        let taken = limit.min(drop_requests.len());
        drop_requests.drain(..taken).collect()
    }

    pub async fn try_from_settings(
        settings: DispatcherSettings,
        metrics: DispatcherMetrics,
    ) -> Result<Self> {
        let db = match settings.db {
            DatabaseOrPath::Database(db) => db,
            DatabaseOrPath::Path(path) => DB::from_path_with_rollback_wal(&path)?,
        };
        let rocksdb = Arc::new(HyperlaneRocksDB::new(&settings.domain, db));
        let adapter = AdapterFactory::build(
            &settings.chain_conf,
            &settings.raw_chain_conf,
            rocksdb.clone(),
            &settings.metrics,
            metrics.clone(),
        )
        .await?;
        let payload_db = rocksdb.clone() as Arc<dyn PayloadDb>;
        let tx_db = rocksdb as Arc<dyn TransactionDb>;
        let domain = settings.domain.to_string();
        Ok(Self::new_recovery_pending(
            payload_db, tx_db, adapter, metrics, domain,
        ))
    }

    pub(crate) async fn update_status_for_payloads(
        &self,
        details: &[PayloadDetails],
        status: PayloadStatus,
    ) {
        for d in details {
            if let Err(err) = self
                .payload_db
                .store_new_payload_status(&d.uuid, status.clone())
                .await
            {
                error!(
                    ?err,
                    payload_details = ?details,
                    new_status = ?status,
                    "Error updating payload status in the database"
                );
            }
            self.update_payload_metric_if_dropped(&status);
            info!(?details, new_status=?status, "Updated payload status");
        }
    }

    pub(super) fn update_payload_metric_if_dropped(&self, status: &PayloadStatus) {
        match status {
            PayloadStatus::InTransaction(TransactionStatus::Dropped(ref reason)) => {
                self.metrics.update_dropped_payloads_metric(
                    &format!("DroppedInTransaction({reason:?})"),
                    &self.domain,
                );
            }
            PayloadStatus::Dropped(ref reason) => {
                self.metrics
                    .update_dropped_payloads_metric(&format!("{reason:?}"), &self.domain);
            }
            _ => {}
        }
    }

    #[instrument(
        skip_all,
        name = "DispatcherState::store_tx",
        fields(tx_uuid = ?tx.uuid, tx_status = ?tx.status, payloads = ?tx.payload_details)
    )]
    pub(crate) async fn store_tx(&self, tx: &Transaction) {
        if let Err(err) = self.tx_db.store_transaction_by_uuid(tx).await {
            error!(
                ?err,
                payload_details = ?tx.payload_details,
                "Error storing transaction in the database"
            );
        }
        self.update_status_for_payloads(
            &tx.payload_details,
            PayloadStatus::InTransaction(tx.status.clone()),
        )
        .await;
        for payload_detail in &tx.payload_details {
            if let Err(err) = self
                .payload_db
                .store_tx_uuid_by_payload_uuid(&payload_detail.uuid, &tx.uuid)
                .await
            {
                error!(
                    ?err,
                    payload_details = ?tx.payload_details,
                    "Error storing to the payload_uuid to tx_uuid mapping in the database"
                );
            }
        }
    }
}
