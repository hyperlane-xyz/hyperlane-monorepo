#![allow(clippy::clone_on_ref_ptr)] // TODO: `rustc` 1.80.1 clippy issue

use std::{
    collections::HashSet,
    fmt::{Debug, Formatter},
    future::Future,
    sync::Arc,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use async_trait::async_trait;
use eyre::Result;
use futures::future::BoxFuture;
use parking_lot::Mutex;
use prometheus::IntGauge;
use serde::{de::DeserializeOwned, Serialize};
use tokio::sync::{oneshot, Notify, RwLock};
use tracing::{debug, error, info, info_span, instrument, trace, warn, Instrument, Level};

use hyperlane_base::{
    cache::{FunctionCallCache, LocalCache, MeteredCache, OptionalCache},
    db::{HyperlaneDb, HyperlaneRocksDB, PendingMessageRetryState, SignatureRetryState},
    message_retry_delay, signature_retry_delay, with_checkpoint_signature_miss, SignaturePollRetry,
    MESSAGE_RETRY_TERMINAL_DELAY, SIGNATURE_POLL_INTERVAL, SIGNATURE_POLL_WINDOW,
};
use hyperlane_core::{
    gas_used_by_operation, BatchItem, ChainCommunicationError, ChainResult, ConfirmReason,
    FixedPointNumber, HyperlaneChain, HyperlaneDomain, HyperlaneMessage, Mailbox,
    MessageSubmissionData, Metadata, PendingOperation, PendingOperationResult,
    PendingOperationStatus, QueuePrepareResult, ReprepareReason, SubmissionStage, TryBatchAs,
    TxCostEstimate, TxOutcome, H256, U256,
};
use hyperlane_metric::rpc_operation::{with_rpc_operation, RpcOperation};
use hyperlane_operation_verifier::ApplicationOperationVerifier;

use crate::{
    message_activity::{Activity, Outcome, Stage},
    metrics::message_submission::{
        MessageSubmissionMetrics, MetadataBuildMetric, MetadataWaitObservation,
    },
    msg::metadata::MetadataBuildError,
};

use super::{
    gas_payment::{GasPaymentEnforcer, GasPolicyStatus},
    metadata::{BuildsBaseMetadata, MessageMetadataBuilder},
    runtime_denylist::{is_hash_not_stored, OriginSenderCheck},
};

/// a default of 66 is picked, so messages are retried for 2 weeks (period confirmed by @nambrot) before being skipped.
/// See this PR for why 66 retries means 2 weeks:
/// https://github.com/hyperlane-xyz/hyperlane-monorepo/pull/5468
pub const DEFAULT_MAX_MESSAGE_RETRIES: u32 = 66;
/// Failed origin tx signer lookups before relaying without that check.
/// Backoff doubles from `ORIGIN_LOOKUP_BACKOFF` (30+60+120+240s): about 8
/// minutes of failed lookups before giving up.
const ORIGIN_LOOKUP_MAX_FAILURES: u32 = 5;
const ORIGIN_LOOKUP_BACKOFF: Duration = Duration::from_secs(30);
/// How long a given-up message relays without lookups before trying again.
const ORIGIN_LOOKUP_GIVE_UP_COOLDOWN: Duration = Duration::from_secs(300);
/// One wait for a dispatch tx hash that isn't stored yet. It's normally
/// written right after the message; when it never is (Cosmos block-level
/// events, old DB backlog) there's nothing to check, so don't wait longer.
const ORIGIN_HASH_WAIT: Duration = Duration::from_secs(30);
pub const CONFIRM_DELAY: Duration = if cfg!(any(test, feature = "test-utils")) {
    // Wait 5 seconds after submitting the message before confirming in test mode
    Duration::from_secs(5)
} else {
    // Wait 10 min after submitting the message before confirming in normal/production mode
    Duration::from_secs(60 * 10)
};

pub const RETRIEVED_MESSAGE_LOG: &str = "Message status retrieved from db";
pub const USE_CACHE_METADATA_LOG: &str = "Reusing cached metadata";
pub const INVALIDATE_CACHE_METADATA_LOG: &str = "Invalidating cached metadata";
pub const ISM_MAX_DEPTH: u32 = 13;
pub const ISM_MAX_COUNT: u32 = 100;

/// Revert string emitted by the ICA router when the originating commit has not
/// yet been confirmed on-chain. There is no typed error variant for this today —
/// it is an opaque on-chain revert string — so Display-format substring matching
/// is the only available signal. Use Display (not Debug) to avoid a dependency
/// on the internal structure of the error type's Debug representation.
const ICA_INVALID_REVEAL: &str = "ICA: Invalid Reveal";
const REVEAL_POLL_FAST_INTERVAL: Duration = Duration::from_secs(1);
const REVEAL_POLL_FAST_MAX: u32 = 30; // first 30s: poll every 1s
const REVEAL_POLL_SLOW_INTERVAL: Duration = Duration::from_secs(5);
const REVEAL_POLL_SLOW_COUNT: u32 = 36; // next 3min: poll every 5s
const REVEAL_POLL_TOTAL_MAX: u32 = REVEAL_POLL_FAST_MAX + REVEAL_POLL_SLOW_COUNT;

fn is_ica_invalid_reveal(err: &impl std::fmt::Display) -> bool {
    err.to_string().contains(ICA_INVALID_REVEAL)
}

/// The outcome of a gas payment requirement check.
enum GasPaymentRequirementOutcome {
    MeetsRequirement(U256),
    RequirementNotMet(PendingOperationResult),
}

/// The message context contains the links needed to submit a message. Each
/// instance is for a unique origin -> destination pairing.
pub struct MessageContext {
    /// Mailbox on the destination chain.
    pub destination_mailbox: Arc<dyn Mailbox>,
    /// Origin chain database to verify gas payments.
    pub origin_db: Arc<dyn HyperlaneDb>,
    /// Cache to store commonly used data calls.
    pub cache: OptionalCache<MeteredCache<LocalCache>>,
    /// Used to construct the ISM metadata needed to verify a message from the
    /// origin.
    pub metadata_builder: Arc<dyn BuildsBaseMetadata>,
    /// Used to determine if messages from the origin have made sufficient gas
    /// payments.
    pub origin_gas_payment_enforcer: Arc<RwLock<GasPaymentEnforcer>>,
    /// Hard limit on transaction gas when submitting a transaction to the
    /// destination.
    pub transaction_gas_limit: Option<U256>,
    pub metrics: MessageSubmissionMetrics,
    /// Application operation verifier
    pub application_operation_verifier: Arc<dyn ApplicationOperationVerifier>,
    /// Checks the origin tx sender against runtime denylist `address` rules.
    pub origin_sender_check: Option<Arc<OriginSenderCheck>>,
}

/// Keeps an indexed message from being loaded again while its operation is alive.
pub(super) struct LoadedMessageGuard {
    message_id: H256,
    loaded_messages: Arc<Mutex<HashSet<H256>>>,
    db: HyperlaneRocksDB,
    /// Hands the nonce back to the loader on release, when set.
    reconsider: Option<(u32, Arc<Mutex<Vec<u32>>>)>,
    reconsider_on_release: bool,
}

impl LoadedMessageGuard {
    pub(super) fn try_acquire(
        message_id: H256,
        loaded_messages: Arc<Mutex<HashSet<H256>>>,
        db: HyperlaneRocksDB,
    ) -> Option<Self> {
        if !loaded_messages.lock().insert(message_id) {
            return None;
        }
        Some(Self {
            message_id,
            loaded_messages,
            db,
            reconsider: None,
            reconsider_on_release: false,
        })
    }

    /// Where to hand back `nonce` if the message is released for the loader
    /// to look at again.
    pub(super) fn with_reconsideration(
        mut self,
        nonce: u32,
        released: Arc<Mutex<Vec<u32>>>,
    ) -> Self {
        self.reconsider = Some((nonce, released));
        self
    }

    pub(super) fn reconsider_on_release(&mut self) {
        self.reconsider_on_release = true;
    }

    fn mark_terminal(&self) -> hyperlane_base::db::DbResult<()> {
        self.db.store_terminally_dropped_message(&self.message_id)
    }
}

impl Drop for LoadedMessageGuard {
    fn drop(&mut self) {
        self.loaded_messages.lock().remove(&self.message_id);
        if self.reconsider_on_release {
            if let Some((nonce, released)) = &self.reconsider {
                released.lock().push(*nonce);
            }
        }
    }
}

/// How long a metadata build may hold its destination's prepare slot before it
/// is parked. A parked build keeps running, e.g. through an offchain lookup's
/// fallback URLs, and its result is used on the operation's next prepare.
const METADATA_PREPARE_SLOT_BUDGET: Duration = Duration::from_secs(20);

/// Why a metadata build left its prepare slot before finishing.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ParkedBuild {
    /// A validator signature it needs is missing.
    SignatureMiss,
    /// It outlasted `METADATA_PREPARE_SLOT_BUDGET`.
    SlotBudget,
}

/// A build that left its prepare slot, still running, with the notifier its
/// validator signature misses are sent to.
pub(crate) type ParkedBuildFuture<T> = (BoxFuture<'static, T>, ParkedBuild, Arc<Notify>);

/// Prefer a result already available from the first pass over yielding the
/// slot. The build is parked, still running, on a signature miss or once it
/// outlasts the slot budget.
pub(crate) async fn build_until_parked<T>(
    build: impl Future<Output = T> + Send + 'static,
) -> Result<T, ParkedBuildFuture<T>> {
    let missing = Arc::new(Notify::new());
    let mut build: BoxFuture<'static, T> =
        Box::pin(with_checkpoint_signature_miss(Arc::clone(&missing), build));
    tokio::select! {
        biased;
        result = &mut build => Ok(result),
        () = missing.notified() => Err((build, ParkedBuild::SignatureMiss, missing)),
        () = tokio::time::sleep(METADATA_PREPARE_SLOT_BUDGET) => {
            Err((build, ParkedBuild::SlotBudget, missing))
        }
    }
}

/// Runs a build parked on the slot budget to completion, calling
/// `on_signature_miss` once if it misses a validator signature while parked.
async fn finish_slot_budget_park<T>(
    mut build: BoxFuture<'static, T>,
    missing: Arc<Notify>,
    on_signature_miss: impl FnOnce(),
) -> T {
    tokio::select! {
        biased;
        result = &mut build => result,
        () = missing.notified() => {
            on_signature_miss();
            build.await
        }
    }
}

/// A signature wait retains its metadata result until preparation can resume.
struct ParkedMetadataBuild {
    ism: H256,
    started_at: Instant,
    result: oneshot::Receiver<(Result<Metadata, MetadataBuildError>, Instant)>,
}

/// A message that is pending processing and submission.
#[derive(Serialize)]
pub struct PendingMessage {
    pub message: HyperlaneMessage,
    #[serde(skip_serializing)]
    ctx: Arc<MessageContext>,
    status: PendingOperationStatus,
    app_context: Option<String>,
    /// First observation in this process, retained across confirmation retries.
    #[serde(skip_serializing)]
    first_seen: SystemTime,
    #[serde(skip_serializing)]
    first_seen_reported: bool,
    #[serde(skip_serializing)]
    submission_stage: Mutex<Option<SubmissionStage>>,
    #[serde(skip_serializing)]
    pending_tracked: bool,
    #[serde(skip_serializing)]
    max_retries: u32,
    submitted: bool,
    #[serde(skip_serializing)]
    pub(crate) submission_data: Option<Box<MessageSubmissionData>>,
    num_retries: u32,
    #[serde(skip_serializing)]
    last_attempted_at: Instant,
    #[serde(skip_serializing)]
    next_attempt_after: Option<Instant>,
    #[serde(skip_serializing)]
    submission_outcome: Option<TxOutcome>,
    #[serde(skip_serializing)]
    metadata: Option<Metadata>,
    #[serde(skip_serializing)]
    parked_metadata: Option<ParkedMetadataBuild>,
    #[serde(skip_serializing)]
    metric: Option<Arc<IntGauge>>,
    /// When true, drop the message immediately once `num_retries > max_retries`
    /// instead of parking it in the final long backoff arm. Set by the relay API
    /// so that small `max_retries` budgets are respected without touching the
    /// behavior of normal relayer messages.
    ///
    /// Intentionally non-persistent (`skip_serializing`, no `deserialize`): the relay
    /// API injects messages directly into the processor channel without a DB write, so
    /// rehydration via the DB-loader path never sees these messages while fail_fast is
    /// relevant. If a message were recovered through the DB path before the indexer
    /// catches up, it would rehydrate with `fail_fast=false` and follow the normal
    /// long-backoff arm — acceptable degradation, not a correctness issue.
    #[serde(skip_serializing)]
    fail_fast: bool,
    /// Number of consecutive times this message has been returned to the queue
    /// due to an "ICA: Invalid Reveal" simulation failure. Tracked separately
    /// from `num_retries` so these transient waits don't consume the fail-fast
    /// retry budget.
    #[serde(skip_serializing)]
    ica_reveal_attempts: u32,
    #[serde(skip_serializing)]
    loaded_message_guard: Option<LoadedMessageGuard>,
    /// Consecutive failed origin tx signer lookups. Tracked apart from
    /// `num_retries` so an RPC outage can't use up the retry budget.
    #[serde(skip_serializing)]
    origin_lookup_failures: u32,
    /// Whether this message has already waited for its dispatch tx hash.
    #[serde(skip_serializing)]
    origin_hash_waited: bool,
    /// After a give-up, skip lookups until then rather than query a failing
    /// RPC on every prepare.
    #[serde(skip_serializing)]
    origin_lookup_skip_until: Option<Instant>,
    #[serde(skip_serializing)]
    signature_retry: Option<SignatureRetryState>,
}

impl PendingMessage {
    fn report_first_seen(&mut self) {
        if self.first_seen_reported {
            return;
        }
        let at_millis = self
            .first_seen
            .duration_since(UNIX_EPOCH)
            .map(|duration| u64::try_from(duration.as_millis()).unwrap_or(u64::MAX))
            .unwrap_or_default();
        self.ctx
            .metadata_builder
            .report_activity(&self.message, Activity::FirstSeen { at_millis });
        self.first_seen_reported = true;
    }

    fn report_progress(&self, stage: Stage, outcome: Outcome) {
        self.ctx
            .metadata_builder
            .report_activity(&self.message, Activity::Progress { stage, outcome });
    }

    fn report_chain_failure(&self, stage: Stage, error: &ChainCommunicationError) {
        self.ctx.metadata_builder.report_activity(
            &self.message,
            Activity::ChainFailure {
                stage,
                reason: crate::message_activity::chain_error(error),
            },
        );
    }

    pub fn new(
        message: HyperlaneMessage,
        ctx: Arc<MessageContext>,
        status: PendingOperationStatus,
        app_context: Option<String>,
        max_retries: u32,
    ) -> Self {
        let first_seen = SystemTime::now();
        let pending_tracked = !matches!(status, PendingOperationStatus::Confirm(_));
        if pending_tracked {
            ctx.metrics
                .record_pending_message(message.id(), app_context.as_deref(), first_seen);
        }
        Self {
            message,
            ctx,
            status,
            app_context,
            first_seen,
            first_seen_reported: false,
            submission_stage: Mutex::new(None),
            pending_tracked,
            max_retries,
            submitted: false,
            submission_data: None,
            num_retries: 0,
            last_attempted_at: Instant::now(),
            next_attempt_after: None,
            submission_outcome: None,
            metadata: None,
            parked_metadata: None,
            metric: None,
            fail_fast: false,
            ica_reveal_attempts: 0,
            loaded_message_guard: None,
            origin_lookup_failures: 0,
            origin_hash_waited: false,
            origin_lookup_skip_until: None,
            signature_retry: None,
        }
    }

    pub(super) fn set_loaded_message_guard(&mut self, guard: LoadedMessageGuard) {
        self.loaded_message_guard = Some(guard);
    }

    fn set_pending_tracking(&mut self, tracked: bool) {
        if self.pending_tracked == tracked {
            return;
        }
        if tracked {
            self.ctx.metrics.record_pending_message(
                self.message.id(),
                self.app_context.as_deref(),
                self.first_seen,
            );
        } else {
            self.ctx.metrics.finish_pending_message(self.message.id());
        }
        self.pending_tracked = tracked;
    }

    pub(super) fn terminal_drop(&mut self) -> PendingOperationResult {
        if let Some(guard) = self.loaded_message_guard.as_ref() {
            if let Err(err) = guard.mark_terminal() {
                return self
                    .on_reprepare(Some(err), ReprepareReason::ErrorPersistingTerminalMessage);
            }
        }
        self.ctx
            .metadata_builder
            .report_activity(&self.message, Activity::Dropped);
        PendingOperationResult::Drop
    }
}

impl Drop for PendingMessage {
    fn drop(&mut self) {
        self.set_pending_tracking(false);
        self.ctx.metrics.finish_metadata_wait(
            self.message.id(),
            self.app_context.as_deref(),
            false,
        );
    }
}

impl Debug for PendingMessage {
    fn fmt(&self, f: &mut Formatter<'_>) -> std::fmt::Result {
        // intentionally leaves out ctx
        let now = Instant::now();
        let last_attempt = now.duration_since(self.last_attempted_at).as_secs();
        let next_attempt = self
            .next_attempt_after
            .map(|a| {
                if a >= now {
                    a.duration_since(now).as_secs()
                } else {
                    0
                }
            })
            .unwrap_or(0);
        write!(f, "PendingMessage {{ num_retries: {}, since_last_attempt_s: {last_attempt}, next_attempt_after_s: {next_attempt}, message_id: {:?}, status: {:?}, app_context: {:?} }}",
               self.num_retries, self.message.id(), self.status, self.app_context)
    }
}

impl PartialEq for PendingMessage {
    fn eq(&self, other: &Self) -> bool {
        self.num_retries == other.num_retries
            && self.message.nonce == other.message.nonce
            && self.message.origin == other.message.origin
    }
}

impl Eq for PendingMessage {}

impl TryBatchAs<HyperlaneMessage> for PendingMessage {
    fn try_batch(&self) -> ChainResult<BatchItem<HyperlaneMessage>> {
        match self.submission_data.as_ref() {
            None => {
                warn!("Cannot batch message without submission data, returning BatchingFailed");
                Err(ChainCommunicationError::BatchingFailed)
            }
            Some(data) => Ok(BatchItem::new(
                self.message.clone(),
                data.as_ref().clone(),
                self.ctx.destination_mailbox.clone(),
            )),
        }
    }
}

#[async_trait]
#[typetag::serialize]
impl PendingOperation for PendingMessage {
    fn on_runtime_denylist_drop(&mut self) {
        self.ctx.metadata_builder.report_activity(
            &self.message,
            Activity::Filtered {
                reason: crate::message_activity::FilterReason::RuntimeDenylisted,
            },
        );
        if let Some(guard) = self.loaded_message_guard.as_mut() {
            guard.reconsider_on_release();
        }
    }

    fn id(&self) -> H256 {
        self.message.id()
    }

    fn status(&self) -> PendingOperationStatus {
        self.status.clone()
    }

    fn set_status(&mut self, status: PendingOperationStatus) {
        // Exclude normal finality waits. Confirmation errors explicitly resume
        // tracking without changing the queue status.
        self.set_pending_tracking(!matches!(status, PendingOperationStatus::Confirm(_)));
        // Manual status commits atomically with the cleared retry deadline.
        if status != PendingOperationStatus::Retry(ReprepareReason::Manual) {
            if let Err(e) = self
                .ctx
                .origin_db
                .store_status_by_message_id(&self.message.id(), &status)
            {
                warn!(message_id = ?self.message.id(), err = %e, status = %status, "Persisting `status` failed for message");
            }
        }
        if self.status != status {
            self.ctx.metadata_builder.report_activity(
                &self.message,
                Activity::Status {
                    status: status.clone(),
                },
            );
        }
        self.status = status;
    }

    fn priority(&self) -> u32 {
        self.message.nonce
    }

    fn origin_domain_id(&self) -> u32 {
        self.message.origin
    }

    fn destination_domain(&self) -> &HyperlaneDomain {
        self.ctx.destination_mailbox.domain()
    }

    fn sender_address(&self) -> &H256 {
        &self.message.sender
    }

    fn recipient_address(&self) -> &H256 {
        &self.message.recipient
    }

    fn body(&self) -> &[u8] {
        &self.message.body
    }

    fn retrieve_status_from_db(&self) -> Option<PendingOperationStatus> {
        match self.ctx.origin_db.retrieve_status_by_message_id(&self.id()) {
            Ok(status) => status,
            Err(e) => {
                warn!(error=?e, "Failed to retrieve status for message");
                None
            }
        }
    }

    fn app_context(&self) -> Option<String> {
        self.app_context.clone()
    }

    async fn prepare(&mut self) -> PendingOperationResult {
        match self.prepare_for_queue(false).await {
            QueuePrepareResult::Complete(result) => result,
            QueuePrepareResult::WaitingForSignatures(_) => unreachable!("parking is disabled"),
        }
    }

    #[instrument(skip(self), fields(id=?self.id()), level = "debug")]
    async fn prepare_for_queue(&mut self, can_park: bool) -> QueuePrepareResult {
        if !self.is_ready() {
            trace!("Message is not ready to be submitted yet");
            return PendingOperationResult::NotReady.into();
        }

        self.report_first_seen();
        self.report_progress(Stage::Prepare, Outcome::Started);
        // If the message has already been processed, e.g. due to another relayer having
        // already processed, then mark it as already-processed, and move on to
        // the next tick.
        let is_already_delivered = match with_rpc_operation(
            RpcOperation::RelayerDelivery,
            self.ctx.destination_mailbox.delivered(self.message.id()),
        )
        .await
        {
            Ok(is_delivered) => is_delivered,
            Err(err) => {
                return self
                    .on_reprepare(Some(err), ReprepareReason::ErrorCheckingDeliveryStatus)
                    .into();
            }
        };
        if is_already_delivered {
            debug!("Message has already been delivered, marking as submitted.");
            self.parked_metadata = None;
            self.ctx.destination_mailbox.on_delivered(&self.message);
            self.submitted = true;
            self.set_next_attempt_after(CONFIRM_DELAY);
            return PendingOperationResult::Confirm(ConfirmReason::AlreadySubmitted).into();
        }

        // We cannot deliver to an address that is not a contract so check and drop if it isn't.
        let is_contract =
            match with_rpc_operation(RpcOperation::RelayerRecipient, self.is_recipient_contract())
                .await
            {
                Ok(is_contract) => is_contract,
                Err(reprepare_reason) => return reprepare_reason.into(),
            };
        if !is_contract {
            self.ctx
                .metadata_builder
                .report_activity(&self.message, Activity::RecipientNotContract);
            info!(
                recipient=?self.message.recipient,
                "Dropping message because recipient is not a contract"
            );
            return self.terminal_drop().into();
        }

        // Perform a preflight check to see if we can short circuit the gas
        // payment requirement check early without performing expensive
        // operations like metadata building or gas estimation.
        if let GasPaymentRequirementOutcome::RequirementNotMet(op_result) =
            self.meets_gas_payment_requirement_preflight_check().await
        {
            info!("Message does not meet the gas payment requirement preflight check");
            return op_result.into();
        }
        self.report_progress(Stage::GasPreflight, Outcome::Succeeded);

        // After the gas preflight, so unpaid messages don't cost origin RPC
        // lookups that could push real deposits into giving up.
        if let Some(check) = self.ctx.origin_sender_check.clone() {
            let message_id = self.message.id();
            let lookup_paused = self
                .origin_lookup_skip_until
                .is_some_and(|until| Instant::now() < until);
            // While paused after a give-up, skip only the RPC: a signer that
            // is already cached still applies.
            let denial = if lookup_paused {
                Ok(check.cached_deny_reason(&self.message).await)
            } else {
                check
                    .deny_reason(self.ctx.origin_db.as_ref(), &self.message)
                    .await
            };
            match denial {
                Ok(Some(reason)) => {
                    warn!(?message_id, %reason, "Dropping message: origin tx signer matches runtime denylist");
                    self.ctx
                        .metadata_builder
                        .report_activity(&self.message, Activity::OriginSenderDenied);
                    check.record_drop(self.ctx.destination_mailbox.domain().name());
                    // Not terminal: the loader reloads it if the rule is removed.
                    self.on_runtime_denylist_drop();
                    return PendingOperationResult::Drop.into();
                }
                Ok(None) if lookup_paused => {}
                Ok(None) => {
                    self.origin_lookup_failures = 0;
                    self.origin_lookup_skip_until = None;
                }
                // Relay API ops keep their drop-after-budget behaviour.
                Err(err) if self.fail_fast => {
                    return self
                        .on_reprepare(Some(err), ReprepareReason::ErrorFetchingOriginTxSender)
                        .into();
                }
                Err(err) if is_hash_not_stored(&err) => {
                    if !self.origin_hash_waited {
                        self.origin_hash_waited = true;
                        debug!(?message_id, "Dispatch tx hash not stored yet; waiting before the origin sender check");
                        return self
                            .delay_reprepare(
                                ORIGIN_HASH_WAIT,
                                ReprepareReason::ErrorFetchingOriginTxSender,
                            )
                            .into();
                    }
                    // Nothing to check against. Not cached: a later prepare
                    // reads the DB again, so a late hash still gets checked.
                    debug!(
                        ?message_id,
                        "No dispatch tx hash stored; relaying without the origin sender check"
                    );
                }
                Err(err) => {
                    self.origin_lookup_failures = self.origin_lookup_failures.saturating_add(1);
                    if self.origin_lookup_failures < ORIGIN_LOOKUP_MAX_FAILURES {
                        // Fail closed while an address rule exists: wait for
                        // the RPC rather than relay a possibly denied message.
                        warn!(
                            ?message_id,
                            error = ?err,
                            attempt = self.origin_lookup_failures,
                            "Origin tx signer lookup failed; retrying"
                        );
                        let delay = ORIGIN_LOOKUP_BACKOFF
                            .saturating_mul(1 << self.origin_lookup_failures.saturating_sub(1));
                        return self
                            .delay_reprepare(delay, ReprepareReason::ErrorFetchingOriginTxSender)
                            .into();
                    }
                    // Persistent failures are usually permanent (pruned or
                    // unparsable tx), so stop blocking the message. Nothing
                    // is cached; after a cooldown the next prepare looks up
                    // again, so a recovered RPC or a new rule still applies.
                    warn!(
                        ?message_id,
                        error = ?err,
                        attempts = self.origin_lookup_failures,
                        "Origin tx signer lookup keeps failing; relaying without the origin sender check"
                    );
                    self.origin_lookup_skip_until =
                        Instant::now().checked_add(ORIGIN_LOOKUP_GIVE_UP_COOLDOWN);
                    check.record_give_up();
                }
            }
        }

        // If metadata is already built, check gas estimation works.
        // If gas estimation fails, invalidate cache and rebuild it again.
        // Exception: ICA reveal failures are transient (commit not yet confirmed) and
        // unrelated to metadata validity — don't clear the cache so CCIP data isn't
        // re-fetched on every 1s poll cycle.
        let tx_cost_estimate = match self.metadata.as_ref() {
            Some(metadata) => {
                match with_rpc_operation(
                    RpcOperation::RelayerEstimate,
                    self.ctx
                        .destination_mailbox
                        .process_estimate_costs(&self.message, metadata),
                )
                .await
                {
                    Ok(s) => {
                        self.ica_reveal_attempts = 0;
                        tracing::debug!(USE_CACHE_METADATA_LOG);
                        Some(s)
                    }
                    Err(e)
                        if is_ica_invalid_reveal(&e)
                            && self.ica_reveal_attempts < REVEAL_POLL_TOTAL_MAX =>
                    {
                        self.report_progress(Stage::Simulate, Outcome::Failed);
                        return self.requeue_ica_reveal().into();
                    }
                    Err(e) => {
                        self.report_chain_failure(Stage::Simulate, &e);
                        self.report_progress(Stage::Simulate, Outcome::Failed);
                        self.clear_metadata();
                        None
                    }
                }
            }
            None => None,
        };

        match self.metadata.as_ref() {
            Some(_) => tracing::debug!(USE_CACHE_METADATA_LOG),
            None => match self.build_metadata(can_park).await {
                Ok(metadata) => self.metadata = Some(metadata),
                Err(result) => return result,
            },
        }
        let metadata = self
            .metadata
            .as_ref()
            .expect("Metadata was cached or successfully built");

        // Estimate transaction costs for the process call. If there are issues, it's
        // likely that gas estimation has failed because the message is
        // reverting. This is defined behavior, so we just log the error and
        // move onto the next tick.
        let tx_cost_estimate = match tx_cost_estimate {
            // reuse old gas cost estimate if it succeeded
            Some(cost) => cost,
            None => {
                debug!(
                    message_id = ?self.message.id(),
                    "Dry-run simulating process call before submission"
                );
                match with_rpc_operation(
                    RpcOperation::RelayerEstimate,
                    self.ctx
                        .destination_mailbox
                        .process_estimate_costs(&self.message, metadata),
                )
                .await
                {
                    Ok(cost) => {
                        self.ica_reveal_attempts = 0;
                        info!(
                            message_id = ?self.message.id(),
                            gas_limit = ?cost.gas_limit,
                            "Dry-run simulation succeeded"
                        );
                        cost
                    }
                    Err(e) => {
                        self.report_chain_failure(Stage::Simulate, &e);
                        self.report_progress(Stage::Simulate, Outcome::Failed);
                        if is_ica_invalid_reveal(&e)
                            && self.ica_reveal_attempts < REVEAL_POLL_TOTAL_MAX
                        {
                            return self.requeue_ica_reveal().into();
                        }
                        // Only reset on non-reveal errors; leave attempts pinned at cap so a
                        // permanently-failing reveal doesn't re-enter the fast-poll burst.
                        if !is_ica_invalid_reveal(&e) {
                            self.ica_reveal_attempts = 0;
                        }
                        warn!(
                            message_id = ?self.message.id(),
                            error = %e,
                            "Dry-run simulation failed"
                        );
                        let reason = self
                            .clarify_reason(ReprepareReason::ErrorEstimatingGas)
                            .await
                            .unwrap_or(ReprepareReason::ErrorEstimatingGas);
                        self.clear_metadata();
                        return self.on_reprepare(Some(e), reason).into();
                    }
                }
            }
        };

        // Get the gas_limit if the gas payment requirement has been met,
        // otherwise return a PendingOperationResult and move on.
        let gas_limit = match self.meets_gas_payment_requirement(&tx_cost_estimate).await {
            GasPaymentRequirementOutcome::MeetsRequirement(gas_limit) => gas_limit,
            GasPaymentRequirementOutcome::RequirementNotMet(op_result) => {
                info!("Message does not meet the gas payment requirement after gas estimation");
                return op_result.into();
            }
        };

        // Go ahead and attempt processing of message to destination chain.
        debug!(
            ?gas_limit,
            ?tx_cost_estimate,
            "Gas payment requirement met, ready to process message"
        );

        if let Some(max_limit) = self.ctx.transaction_gas_limit {
            if gas_limit > max_limit {
                // TODO: consider dropping instead of repreparing in this case
                self.clear_metadata();
                return self
                    .on_reprepare::<String>(None, ReprepareReason::ExceedsMaxGasLimit)
                    .into();
            }
        }

        self.submission_data = Some(Box::new(MessageSubmissionData {
            // Retries above only need the cached metadata. Copy it once admission
            // succeeds and the submission data needs its own owned buffer.
            metadata: self
                .metadata
                .clone()
                .expect("Successful preparation retains its metadata"),
            gas_limit,
        }));
        PendingOperationResult::Success.into()
    }

    #[instrument(skip(self), fields(id=?self.id(), domain=%self.destination_domain()))]
    async fn submit(&mut self) -> PendingOperationResult {
        if self.submitted {
            // this message has already been submitted, possibly not by us
            return PendingOperationResult::Success;
        }

        let state = self
            .submission_data
            .as_ref()
            .expect("Pending message must be prepared before it can be submitted");
        let gas_limit = state.gas_limit;

        // To avoid spending gas on a tx that will revert, dry-run just before submitting.
        // Note: fail_fast (relay-API) messages never reach this method — they go through
        // submit_via_lander → payload(), not submit(). This dry-run only guards the classic path.
        if let Some(metadata) = self.metadata.as_ref() {
            debug!(
                message_id = ?self.message.id(),
                "Dry-run simulating process call before submission"
            );
            if let Err(e) = with_rpc_operation(
                RpcOperation::RelayerEstimate,
                self.ctx
                    .destination_mailbox
                    .process_estimate_costs(&self.message, metadata),
            )
            .await
            {
                self.report_chain_failure(Stage::Simulate, &e);
                self.report_progress(Stage::Simulate, Outcome::Failed);
                warn!(
                    message_id = ?self.message.id(),
                    error = %e,
                    "Dry-run simulation failed"
                );
                let reason = self
                    .clarify_reason(ReprepareReason::ErrorEstimatingGas)
                    .await
                    .unwrap_or(ReprepareReason::ErrorEstimatingGas);
                self.clear_metadata();
                return self.on_reprepare::<String>(None, reason);
            }
        }

        self.on_submission_stage(SubmissionStage::Submitting);
        self.report_progress(Stage::Submit, Outcome::Started);
        // We use the estimated gas limit from the prior call to
        // `process_estimate_costs` to avoid a second gas estimation.
        let tx_outcome = with_rpc_operation(
            RpcOperation::TransactionLifecycle,
            self.ctx
                .destination_mailbox
                .process(&self.message, &state.metadata, Some(gas_limit)),
        )
        .await;
        match tx_outcome {
            Ok(outcome) => {
                self.set_operation_outcome(outcome, gas_limit).await;
                self.ctx
                    .destination_mailbox
                    .on_submitted_success(&self.message);
                PendingOperationResult::Confirm(ConfirmReason::SubmittedBySelf)
            }
            Err(e) => {
                self.report_chain_failure(Stage::Submit, &e);
                error!(error=?e, "Error when processing message");
                self.clear_metadata();
                return self.on_reprepare::<String>(None, ReprepareReason::ErrorSubmitting);
            }
        }
    }

    fn set_submission_outcome(&mut self, outcome: TxOutcome) {
        self.ctx.metadata_builder.report_activity(
            &self.message,
            Activity::TransactionOutcome {
                transaction_id: outcome.transaction_id,
                executed: outcome.executed,
            },
        );
        self.submission_outcome = Some(outcome);
    }

    fn get_tx_cost_estimate(&self) -> Option<U256> {
        self.submission_data.as_ref().map(|d| d.gas_limit)
    }

    async fn confirm(&mut self) -> PendingOperationResult {
        if !self.is_ready() {
            return PendingOperationResult::NotReady;
        }

        let is_delivered = match with_rpc_operation(
            RpcOperation::RelayerDelivery,
            self.ctx.destination_mailbox.delivered(self.message.id()),
        )
        .await
        {
            Ok(is_delivered) => is_delivered,
            Err(err) => {
                self.report_chain_failure(Stage::Confirm, &err);
                return self.on_reconfirm(Some(err), ConfirmReason::ErrorConfirmingDelivery);
            }
        };

        if is_delivered {
            if let Err(err) = self.record_message_process_success() {
                return self.on_reconfirm(Some(err), ConfirmReason::ErrorRecordingProcessSuccess);
            }
            self.ctx.destination_mailbox.on_delivered(&self.message);
            info!(
                submission=?self.submission_outcome,
                "Message successfully processed"
            );
            PendingOperationResult::Success
        } else {
            warn!(message_id = ?self.message.id(), tx_outcome=?self.submission_outcome, "Transaction attempting to process message either reverted or was reorged");
            let span = info_span!(
                "Error: Transaction attempting to process message either reverted or was reorged",
                tx_outcome=?self.submission_outcome,
                message_id=?self.message.id()
            );
            self.on_reprepare::<String>(None, ReprepareReason::RevertedOrReorged)
                .instrument(span)
                .into_inner()
        }
    }

    async fn set_operation_outcome(
        &mut self,
        submission_outcome: TxOutcome,
        submission_estimated_cost: U256,
    ) {
        let Some(operation_estimate) = self.get_tx_cost_estimate() else {
            warn!("Cannot set operation outcome without a cost estimate set previously");
            return;
        };
        // calculate the gas used by the operation
        let gas_used_by_operation = match gas_used_by_operation(
            &submission_outcome,
            submission_estimated_cost,
            operation_estimate,
        ) {
            Ok(gas_used_by_operation) => gas_used_by_operation,
            Err(e) => {
                warn!(error = %e, "Error when calculating gas used by operation, falling back to charging the full cost of the tx. Are gas estimates enabled for this chain?");
                submission_outcome.gas_used
            }
        };
        let operation_outcome = TxOutcome {
            gas_used: gas_used_by_operation,
            ..submission_outcome
        };
        // record it in the db, to subtract from the sender's igp allowance
        if let Err(e) = self
            .ctx
            .origin_gas_payment_enforcer
            .read()
            .await
            .record_tx_outcome(&self.message, operation_outcome.clone())
        {
            error!(error=?e, "Error when recording tx outcome");
        }
        // set the outcome in `Self` as well, for later logging
        self.set_submission_outcome(operation_outcome);
        debug!(
            actual_gas_for_message = ?gas_used_by_operation,
            message_gas_estimate = ?operation_estimate,
            submission_gas_estimate = ?submission_estimated_cost,
            hyp_message = ?self.message,
            "Gas used by message submission"
        );
    }

    fn next_attempt_after(&self) -> Option<Instant> {
        self.next_attempt_after
    }

    fn set_next_attempt_after(&mut self, delay: Duration) {
        self.next_attempt_after = Instant::now().checked_add(delay);
        self.persist_retry_state(Some(delay), None);
    }

    fn reset_attempts(&mut self) -> bool {
        self.reset_attempts()
    }

    fn set_retries(&mut self, retries: u32) {
        self.set_retries(retries);
    }

    fn get_retries(&self) -> u32 {
        self.num_retries
    }

    fn try_get_mailbox(&self) -> Option<Arc<dyn Mailbox>> {
        Some(self.ctx.destination_mailbox.clone())
    }

    fn on_submitted_success(&self) {
        self.ctx
            .destination_mailbox
            .on_submitted_success(&self.message);
    }

    fn on_submission_stage(&self, stage: SubmissionStage) {
        let mut current = self.submission_stage.lock();
        if current.as_ref() == Some(&stage) {
            return;
        }
        self.ctx
            .metadata_builder
            .report_activity(&self.message, Activity::Submission { stage });
        *current = Some(stage);
    }

    fn get_metric(&self) -> Option<Arc<IntGauge>> {
        self.metric.clone()
    }

    fn set_metric(&mut self, metric: Arc<IntGauge>) {
        self.metric = Some(metric);
    }

    async fn payload(&self) -> ChainResult<Vec<u8>> {
        let mailbox = &self.ctx.destination_mailbox;
        let message = &self.message;
        let submission_data = self
            .submission_data
            .as_ref()
            .expect("Pending message must be prepared before we can create payload for it");
        let metadata = &submission_data.metadata;

        let payload = mailbox
            .process_calldata(message, metadata)
            .await
            .inspect_err(|error| {
                self.report_chain_failure(Stage::BuildPayload, error);
                self.report_progress(Stage::BuildPayload, Outcome::Failed);
            })?;

        Ok(payload)
    }

    fn success_criteria(&self) -> ChainResult<Option<Vec<u8>>> {
        let mailbox = &self.ctx.destination_mailbox;
        let message = &self.message;
        mailbox.delivered_calldata(message.id())
    }

    fn on_reprepare(
        &mut self,
        err: Option<String>,
        reason: ReprepareReason,
    ) -> PendingOperationResult {
        self.on_reprepare(err, reason)
    }
}

impl PendingMessage {
    /// Constructor that tries reading the retry count from the HyperlaneDB in order to recompute the `next_attempt_after`.
    /// If the message has been retried more than `max_retries`, it will return `None`.
    /// In case of failure, behaves like `Self::new(...)`.
    pub fn maybe_from_persisted_retries(
        message: HyperlaneMessage,
        ctx: Arc<MessageContext>,
        app_context: Option<String>,
        max_retries: u32,
    ) -> Option<Self> {
        let message_id = message.id();
        let db = ctx.origin_db.as_ref();
        let retry_state = Self::get_retry_state(db, &message_id);
        let legacy_num_retries = Self::get_num_retries(db, &message_id);
        let (mut num_retries, mut retry_state) =
            Self::reconcile_retry_state(retry_state, legacy_num_retries, &message_id);
        let mut message_status = Self::get_message_status(db, &message_id);
        // Old binaries persist Manual status without clearing the versioned deadline. On
        // roll-forward the operator's manual retry remains authoritative, including at
        // the retry ceiling. Normalize it to the same zero-count state as new binaries.
        let manual_retry = message_status == PendingOperationStatus::Retry(ReprepareReason::Manual);
        if manual_retry
            && (num_retries != 0
                || retry_state
                    .as_ref()
                    .is_some_and(|state| state.next_attempt_at_millis.is_some()))
        {
            let normalized = PendingMessageRetryState::new(0, None, None, None);
            if let Err(err) = db.store_pending_message_retry_state_and_status_by_message_id(
                &message_id,
                &normalized,
                &message_status,
            ) {
                warn!(?message_id, %err, "Failed to normalize legacy manual retry state");
            } else {
                num_retries = 0;
                retry_state = Some(normalized);
            }
        }
        if Self::should_skip(num_retries, max_retries) && !manual_retry {
            // Loading an already-exhausted message is not a new retry-limit
            // transition. Repeated admission scans must not replay diagnostics.
            return None;
        }
        let reprepare_reason = match &message_status {
            PendingOperationStatus::Retry(r) => Some(r.clone()),
            _ => None,
        };
        let next_attempt_after = retry_state
            .as_ref()
            .and_then(|state| {
                Self::restore_retry_deadline(state, SystemTime::now(), Instant::now())
            })
            .or_else(|| {
                if retry_state.is_some() || num_retries == 0 {
                    None
                } else {
                    Self::next_attempt_after(num_retries, max_retries, reprepare_reason.as_ref())
                }
            });
        // While a deadline remains active, the retry record is the atomic source of its
        // reason too. This closes the crash window before the queue persists Retry(status).
        if next_attempt_after.is_some() {
            if let Some(reason) = retry_state.as_ref().and_then(|state| state.reason.clone()) {
                message_status = PendingOperationStatus::Retry(reason);
            }
        }
        // Recovered messages enter the prepare queue, even if their last
        // persisted status was Confirm. Count them throughout the restored
        // backoff until preparation observes delivery again.
        if matches!(message_status, PendingOperationStatus::Confirm(_)) {
            message_status = PendingOperationStatus::FirstPrepareAttempt;
        }
        let mut pending_message = Self::new(message, ctx, message_status, app_context, max_retries);
        pending_message.num_retries = num_retries;
        pending_message.next_attempt_after = next_attempt_after;
        pending_message.signature_retry = retry_state.and_then(|state| state.signature_retry);
        Some(pending_message)
    }

    fn reconcile_retry_state(
        retry_state: Option<PendingMessageRetryState>,
        legacy_num_retries: u32,
        message_id: &H256,
    ) -> (u32, Option<PendingMessageRetryState>) {
        let Some(retry_state) = retry_state else {
            return (legacy_num_retries, None);
        };
        if legacy_num_retries > retry_state.retry_count {
            warn!(
                ?message_id,
                legacy_num_retries,
                retry_state_num_retries = retry_state.retry_count,
                "Ignoring stale durable retry state after legacy retry count advanced"
            );
            return (legacy_num_retries, None);
        }
        (retry_state.retry_count, Some(retry_state))
    }

    /// Set fail-fast mode: drop the message immediately when `num_retries` exceeds
    /// `max_retries` rather than parking it in the final long-backoff arm.
    /// Use this for relay API messages where a small retry budget must be enforced strictly.
    pub fn with_fail_fast(mut self) -> Self {
        self.fail_fast = true;
        self
    }

    fn next_attempt_after(
        num_retries: u32,
        max_retries: u32,
        reason: Option<&ReprepareReason>,
    ) -> Option<Instant> {
        PendingMessage::calculate_msg_backoff(num_retries, max_retries, None, reason)
            .and_then(|dur| Instant::now().checked_add(dur))
    }

    fn restore_retry_deadline(
        state: &PendingMessageRetryState,
        wall_now: SystemTime,
        monotonic_now: Instant,
    ) -> Option<Instant> {
        let deadline =
            UNIX_EPOCH.checked_add(Duration::from_millis(state.next_attempt_at_millis?))?;
        let remaining = deadline.duration_since(wall_now).ok()?;
        let original_delay = Duration::from_millis(state.retry_delay_millis?);
        monotonic_now.checked_add(remaining.min(original_delay))
    }

    fn get_retry_state(
        origin_db: &dyn HyperlaneDb,
        message_id: &H256,
    ) -> Option<PendingMessageRetryState> {
        match origin_db.retrieve_pending_message_retry_state_by_message_id(message_id) {
            Ok(state) => state,
            Err(err) => {
                warn!(?message_id, %err, "Failed to read durable retry state; falling back to legacy retry count");
                None
            }
        }
    }

    #[cfg(test)]
    fn get_retries_or_skip(
        origin_db: &dyn HyperlaneDb,
        message_id: &H256,
        max_retries: u32,
    ) -> Option<u32> {
        let num_retries = Self::get_num_retries(origin_db, message_id);
        if Self::should_skip(num_retries, max_retries) {
            return None;
        }
        Some(num_retries)
    }

    pub fn should_skip(retry_count: u32, max_retries: u32) -> bool {
        retry_count >= max_retries
    }

    fn get_num_retries(origin_db: &dyn HyperlaneDb, message_id: &H256) -> u32 {
        match origin_db.retrieve_pending_message_retry_count_by_message_id(message_id) {
            Ok(Some(num_retries)) => num_retries,
            r => {
                trace!(?message_id, result = ?r, "Failed to read retry count from HyperlaneDB for message.");
                0
            }
        }
    }

    fn get_message_status(
        origin_db: &dyn HyperlaneDb,
        message_id: &H256,
    ) -> PendingOperationStatus {
        // Attempt to fetch status about message from database
        if let Ok(Some(status)) = origin_db.retrieve_status_by_message_id(message_id) {
            // This event is used for E2E tests to ensure message statuses
            // are being properly loaded from the db
            if cfg!(feature = "test-utils") {
                tracing::event!(Level::DEBUG, ?status, id=?message_id, RETRIEVED_MESSAGE_LOG);
            } else {
                tracing::event!(Level::TRACE, ?status, id=?message_id, RETRIEVED_MESSAGE_LOG);
            }
            return status;
        }

        tracing::event!(
            if cfg!(feature = "test-utils") {
                Level::DEBUG
            } else {
                Level::TRACE
            },
            "Message status not found in db"
        );
        PendingOperationStatus::FirstPrepareAttempt
    }

    /// Checks if the recipient is a contract.
    /// This method will attempt to get the value from cache first. If it is a cache miss,
    /// it will request it from the provider. The result will be cached for future use.
    ///
    /// Implicit contract in this method: function name `is_contract` matches
    /// the name of the method `is_contract`.
    async fn is_recipient_contract(&mut self) -> Result<bool, PendingOperationResult> {
        let mailbox = self.ctx.destination_mailbox.clone();
        let domain_name = mailbox.domain().name();
        let fn_key = "is_contract";
        let fn_params = self.message.recipient;
        // Check cache for recipient contract status
        if let Some(is_contract) = self
            .get_from_cache::<bool>(domain_name, fn_key, &fn_params)
            .await
        {
            return Ok(is_contract);
        }

        // Construct the provider only when the cached status cannot answer.
        let provider = mailbox.provider();
        // Check if the recipient is a contract
        let is_contract = provider.is_contract(&fn_params).await.map_err(|err| {
            self.on_reprepare(
                Some(err),
                ReprepareReason::ErrorCheckingIfRecipientIsContract,
            )
        })?;

        // Cache the recipient contract status
        self.store_to_cache(domain_name, fn_key, &fn_params, &is_contract)
            .await;

        Ok(is_contract)
    }

    /// Fetches the recipient ISM address.
    /// This method will attempt to get the value from cache first. If it is a cache miss,
    /// it will request it from the Mailbox contract. The result will be cached for future use.
    ///
    /// Implicit contract in this method: function name `recipient_ism` matches
    /// the name of the method `recipient_ism`.
    async fn recipient_ism_address(
        &mut self,
        refresh: bool,
    ) -> Result<H256, PendingOperationResult> {
        let domain = self.ctx.destination_mailbox.domain().name();
        let fn_key = "recipient_ism";
        let fn_params = self.message.recipient;

        // A parked result may have waited while the recipient changed ISMs.
        if !refresh {
            if let Some(ism_address) = self
                .get_from_cache::<H256>(domain, fn_key, &fn_params)
                .await
            {
                return Ok(ism_address);
            }
        }

        // Fetch the recipient ISM address
        let ism_address = match with_rpc_operation(
            RpcOperation::RelayerRecipient,
            self.ctx
                .destination_mailbox
                .recipient_ism(self.message.recipient),
        )
        .await
        {
            Ok(ism_address) => ism_address,
            Err(err) => {
                return Err(self.on_reprepare(Some(err), ReprepareReason::ErrorFetchingIsmAddress));
            }
        };

        // Cache the recipient ISM address
        self.store_to_cache(domain, fn_key, &fn_params, &ism_address)
            .await;

        Ok(ism_address)
    }

    async fn get_from_cache<U: DeserializeOwned>(
        &self,
        domain_name: &str,
        fn_key: &str,
        fn_params: &(impl Serialize + Send + Sync),
    ) -> Option<U> {
        self.ctx
            .cache
            .get_cached_call_result::<U>(domain_name, fn_key, fn_params)
            .await
            .map_err(|err| {
                warn!(error=?err, ?fn_key, "Error checking cache stored result");
                err
            })
            .ok()
            .flatten()
    }

    async fn store_to_cache(
        &self,
        domain_name: &str,
        fn_key: &str,
        fn_params: &(impl Serialize + Send + Sync),
        result: &(impl Serialize + Send + Sync),
    ) {
        if let Err(err) = self
            .ctx
            .cache
            .cache_call_result(domain_name, fn_key, fn_params, result)
            .await
        {
            warn!(error=?err, ?fn_key, "Error caching result");
        }
    }
    /// A preflight check to see if a message could possibly meet
    /// a gas payment requirement prior to undertaking expensive operations
    /// like metadata building or gas estimation.
    /// If the message does not meet the gas payment requirement,
    /// Err(PendingOperationResult) is returned, with the PendingOperationResult intended
    /// to be propagated up by the prepare fn.
    async fn meets_gas_payment_requirement_preflight_check(
        &mut self,
    ) -> GasPaymentRequirementOutcome {
        // We test if the message may meet the gas payment requirement
        // with the most simple tx cost estimate: one that has zero cost
        // whatsoever. If the message does not meet the gas payment requirement
        // with zero cost, we can skip the metadata building and gas estimation
        // altogether. This covers the case of a message that did not pay our IGP,
        // which may violate the gas payment enforcement policies depending on
        // the configuration, but also allows us to be tolerant of the configuration
        // allowing no payment at all.
        let zero_cost = TxCostEstimate {
            gas_limit: U256::zero(),
            gas_price: FixedPointNumber::zero(),
            l2_gas_limit: None,
        };

        self.meets_gas_payment_requirement(&zero_cost).await
    }

    /// Returns the gas limit if the message meets the gas payment requirement,
    /// otherwise returns an Err(PendingOperationResult), with the PendingOperationResult intended
    /// to be propagated up by the prepare fn.
    async fn meets_gas_payment_requirement(
        &mut self,
        tx_cost_estimate: &TxCostEstimate,
    ) -> GasPaymentRequirementOutcome {
        let gas_limit = self
            .ctx
            .origin_gas_payment_enforcer
            .read()
            .await
            .message_meets_gas_payment_requirement(&self.message, tx_cost_estimate)
            .await;

        let gas_limit = match gas_limit {
            Ok(gas_limit) => gas_limit,
            Err(err) => {
                return GasPaymentRequirementOutcome::RequirementNotMet(
                    self.on_reprepare(Some(err), ReprepareReason::ErrorCheckingGasRequirement),
                );
            }
        };

        let gas_limit = match gas_limit {
            GasPolicyStatus::NoPaymentFound => {
                return GasPaymentRequirementOutcome::RequirementNotMet(
                    self.on_reprepare::<String>(None, ReprepareReason::GasPaymentNotFound),
                )
            }
            GasPolicyStatus::PolicyNotMet => {
                return GasPaymentRequirementOutcome::RequirementNotMet(
                    self.on_reprepare::<String>(None, ReprepareReason::GasPaymentRequirementNotMet),
                )
            }
            GasPolicyStatus::PolicyMet(gas_limit) => gas_limit,
        };

        GasPaymentRequirementOutcome::MeetsRequirement(gas_limit)
    }

    fn requeue_ica_reveal(&mut self) -> PendingOperationResult {
        self.ica_reveal_attempts = self.ica_reveal_attempts.saturating_add(1);
        let (interval, phase) = if self.ica_reveal_attempts <= REVEAL_POLL_FAST_MAX {
            (REVEAL_POLL_FAST_INTERVAL, "fast")
        } else {
            (REVEAL_POLL_SLOW_INTERVAL, "slow")
        };
        warn!(
            message_id = ?self.message.id(),
            attempt = self.ica_reveal_attempts,
            max_attempts = REVEAL_POLL_TOTAL_MAX,
            phase,
            interval_secs = interval.as_secs(),
            "Reveal simulation failed (ICA: Invalid Reveal) — commit not yet confirmed, re-queuing"
        );
        self.delay_reprepare(interval, ReprepareReason::AwaitingIcaReveal)
    }

    /// Return `Reprepare` after `delay` without consuming the fail-fast retry budget.
    /// Used for transient waits (e.g. ICA reveal polling) so that small `max_retries`
    /// budgets are not exhausted by infrastructure delays.
    fn delay_reprepare(
        &mut self,
        delay: Duration,
        reason: ReprepareReason,
    ) -> PendingOperationResult {
        *self.submission_stage.lock() = None;
        self.submitted = false;
        self.last_attempted_at = Instant::now();
        self.next_attempt_after = self.last_attempted_at.checked_add(delay);
        self.persist_retry_state(Some(delay), Some(reason.clone()));
        PendingOperationResult::Reprepare(reason)
    }

    fn on_reprepare<E: Debug>(
        &mut self,
        err: Option<E>,
        reason: ReprepareReason,
    ) -> PendingOperationResult {
        *self.submission_stage.lock() = None;
        self.inc_attempts(Some(&reason));
        self.submitted = false;
        if let Some(e) = err {
            warn!(error = ?e, "Repreparing message: {}", reason.clone());
        } else {
            warn!("Repreparing message: {}", reason.clone());
        }
        self.reprepare_or_drop(reason)
    }

    fn on_metadata_wait(&mut self, observation: MetadataWaitObservation) -> PendingOperationResult {
        let reason = ReprepareReason::AwaitingValidatorSignatures;
        *self.submission_stage.lock() = None;
        self.inc_attempts(Some(&reason));
        self.submitted = false;
        if observation.first_observation {
            warn!(
                wait_seconds = observation.elapsed.as_secs_f64(),
                "Waiting for validator signatures"
            );
        } else {
            debug!(
                wait_seconds = observation.elapsed.as_secs_f64(),
                "Still waiting for validator signatures"
            );
        }
        let result = self.reprepare_or_drop(reason);
        if Self::should_skip(self.num_retries, self.max_retries) {
            self.ctx.metrics.finish_metadata_wait(
                self.message.id(),
                self.app_context.as_deref(),
                false,
            );
        }
        result
    }

    fn reprepare_or_drop(&mut self, reason: ReprepareReason) -> PendingOperationResult {
        // For fail-fast messages (relay API), drop immediately once the retry budget is
        // exceeded. Without this check, a small max_retries value (e.g. 3) would still
        // hit the fixed early-backoff arms (1 => 5s, 2 => 10s, ...) rather than dropping.
        // Normal relayer messages do NOT set fail_fast and continue to the long-backoff arm.
        if self.fail_fast && self.num_retries >= self.max_retries {
            self.ctx.metadata_builder.report_activity(
                &self.message,
                Activity::RetryLimitReached {
                    retries: self.num_retries,
                    limit: self.max_retries,
                },
            );
            warn!(
                message_id = ?self.message.id(),
                num_retries = self.num_retries,
                max_retries = self.max_retries,
                "Relay API message exceeded max retries, dropping"
            );
            return self.terminal_drop();
        }
        PendingOperationResult::Reprepare(reason)
    }

    fn on_reconfirm<E: Debug>(
        &mut self,
        err: Option<E>,
        reason: ConfirmReason,
    ) -> PendingOperationResult {
        self.ctx.metadata_builder.report_activity(
            &self.message,
            Activity::ConfirmationError {
                reason: reason.clone(),
            },
        );
        self.set_pending_tracking(true);
        self.inc_attempts(None);
        if let Some(e) = err {
            warn!(error = ?e, id = ?self.id(), "Reconfirming message: {}", reason);
        } else {
            warn!(id = ?self.id(), "Reconfirming message: {}", reason);
        }
        PendingOperationResult::NotReady
    }

    /// Record in HyperlaneDB and various metrics that this process has observed
    /// the successful processing of a message. An `Ok(())` value returned by
    /// this function is the 'commit' point in a message's lifetime for
    /// final processing -- after this function has been seen to
    /// `return Ok(())`, then without a wiped HyperlaneDB, we will never
    /// re-attempt processing for this message again, even after the relayer
    /// restarts.
    fn record_message_process_success(&mut self) -> Result<()> {
        if let Some(wait_duration) = self.ctx.metrics.finish_metadata_wait(
            self.message.id(),
            self.app_context.as_deref(),
            true,
        ) {
            info!(
                wait_seconds = wait_duration.as_secs_f64(),
                "Validator signature wait recovered after message delivery"
            );
        }
        self.ctx.origin_db.store_message_processed(&self.message)?;
        self.ctx
            .metadata_builder
            .report_activity(&self.message, Activity::Delivered);
        self.ctx.metrics.update_nonce(&self.message);
        self.ctx.metrics.messages_processed.inc();
        Ok(())
    }

    fn reset_attempts(&mut self) -> bool {
        let status = PendingOperationStatus::Retry(ReprepareReason::Manual);
        let state = PendingMessageRetryState::new(0, None, None, None);
        if let Err(e) = self
            .ctx
            .origin_db
            .store_pending_message_retry_state_and_status_by_message_id(
                &self.message.id(),
                &state,
                &status,
            )
        {
            warn!(message_id = ?self.message.id(), err = %e, "Persisting manual retry reset failed for message");
            return false;
        }
        self.set_status(status);
        self.num_retries = 0;
        self.signature_retry = None;
        self.parked_metadata = None;
        self.next_attempt_after = None;
        self.last_attempted_at = Instant::now();
        true
    }

    /// Returns an accelerated polling delay, or `None` to consume a normal retry.
    fn signature_retry_delay(&mut self, now: SystemTime) -> Option<Duration> {
        let state = self.signature_retry.get_or_insert(SignatureRetryState {
            started_at: now,
            backoff_retries: 0,
        });
        // Clock rollback ends the fast window rather than extending it.
        let elapsed = now
            .duration_since(state.started_at)
            .unwrap_or(SIGNATURE_POLL_WINDOW);
        signature_retry_delay(elapsed, &mut state.backoff_retries)
    }

    fn inc_attempts(&mut self, reason: Option<&ReprepareReason>) {
        self.last_attempted_at = Instant::now();
        let signature_delay = if !self.fail_fast
            && self.num_retries < self.max_retries
            && matches!(reason, Some(ReprepareReason::AwaitingValidatorSignatures))
        {
            self.signature_retry_delay(SystemTime::now())
        } else {
            self.signature_retry = None;
            None
        };
        // Only accelerated polls bypass the normal budget. Relay API messages
        // must still consume an attempt so their fail-fast limit is respected.
        let delay = signature_delay.or_else(|| {
            self.num_retries = self.num_retries.saturating_add(1);
            Self::calculate_msg_backoff(
                self.num_retries,
                self.max_retries,
                Some(self.message.id()),
                None,
            )
        });
        self.next_attempt_after = delay.and_then(|dur| self.last_attempted_at.checked_add(dur));
        self.persist_retry_state(delay, reason.cloned());
    }

    fn set_retries(&mut self, retries: u32) {
        self.num_retries = retries;
        let reason = match &self.status {
            PendingOperationStatus::Retry(reason) => Some(reason.clone()),
            _ => None,
        };
        let delay = Self::calculate_msg_backoff(
            self.num_retries,
            self.max_retries,
            Some(self.message.id()),
            reason.as_ref(),
        );
        self.next_attempt_after = delay.and_then(|delay| Instant::now().checked_add(delay));
        self.persist_retry_state(delay, reason);
    }

    fn persist_retry_state(&self, delay: Option<Duration>, reason: Option<ReprepareReason>) {
        let next_attempt_at_millis = delay.and_then(|delay| {
            SystemTime::now()
                .checked_add(delay)?
                .duration_since(UNIX_EPOCH)
                .ok()?
                .as_millis()
                .try_into()
                .ok()
        });
        self.ctx.metadata_builder.report_activity(
            &self.message,
            Activity::Retry {
                reason: reason.clone(),
                retry_count: self.num_retries,
                next_attempt_at_millis,
            },
        );
        let retry_delay_millis = delay.and_then(|delay| delay.as_millis().try_into().ok());
        let mut state = PendingMessageRetryState::new(
            self.num_retries,
            next_attempt_at_millis,
            retry_delay_millis,
            reason,
        );
        state.signature_retry = self.signature_retry.clone();
        if let Err(e) = self
            .ctx
            .origin_db
            .store_pending_message_retry_state_by_message_id(&self.message.id(), &state)
        {
            warn!(message_id = ?self.message.id(), err = %e, "Persisting durable retry state failed for message");
        }
    }

    /// Get duration we should wait before re-attempting to deliver a message
    /// given the number of retries.
    /// `pub(crate)` for testing purposes
    pub(crate) fn calculate_msg_backoff(
        num_retries: u32,
        max_retries: u32,
        message_id: Option<H256>,
        reason: Option<&ReprepareReason>,
    ) -> Option<Duration> {
        // Without a stored deadline, start signature checking promptly. The
        // elapsed-time window and subsequent backoff are handled by signature_retry_delay.
        if (1..max_retries).contains(&num_retries)
            && matches!(reason, Some(ReprepareReason::AwaitingValidatorSignatures))
        {
            return Some(SIGNATURE_POLL_INTERVAL);
        }
        message_retry_delay(num_retries, max_retries, message_id)
    }

    async fn clarify_reason(&self, reason: ReprepareReason) -> Option<ReprepareReason> {
        use ReprepareReason::ApplicationReport;

        match self
            .ctx
            .application_operation_verifier
            .verify(&self.app_context, &self.message)
            .await
        {
            Some(r) => {
                debug!(original = ?reason, report = ?r, app = ?self.app_context, message = ?self.message, "Clarifying reprepare reason with application report");
                Some(ApplicationReport(r.into()))
            }
            None => None,
        }
    }

    async fn build_metadata(&mut self, can_park: bool) -> Result<Metadata, QueuePrepareResult> {
        let refresh_ism = self.parked_metadata.is_some();
        let ism_address = with_rpc_operation(
            RpcOperation::RelayerMetadata,
            self.recipient_ism_address(refresh_ism),
        )
        .await?;
        if let Some(parked) = self.parked_metadata.take() {
            if parked.ism == ism_address {
                // The queue wakes this operation after the driver sends its result.
                let mut result = parked.result;
                if let Ok((result, finished_at)) = result.try_recv() {
                    return self
                        .finish_metadata_build(result, parked.started_at, finished_at)
                        .map_err(QueuePrepareResult::Complete);
                }
            } else {
                return Err(QueuePrepareResult::Complete(self.on_reprepare::<String>(
                    None,
                    ReprepareReason::CouldNotFetchMetadata,
                )));
            }
        }

        let builder = with_rpc_operation(
            RpcOperation::RelayerMetadata,
            MessageMetadataBuilder::new(
                Arc::clone(&self.ctx.metadata_builder),
                ism_address,
                &self.message,
            ),
        )
        .await
        .map_err(|err| {
            self.on_reprepare(Some(err), ReprepareReason::ErrorGettingMetadataBuilder)
        })?;
        let polling = matches!(
            self.status,
            PendingOperationStatus::Retry(ReprepareReason::AwaitingValidatorSignatures)
        );
        let started_at = Instant::now();
        let result = if can_park && !self.fail_fast && self.signature_retry.is_none() {
            let retry = SignaturePollRetry {
                retries: self.num_retries,
                max_retries: self.max_retries,
            };
            let message = self.message.clone();
            let build = async move {
                with_rpc_operation(
                    RpcOperation::RelayerMetadata,
                    builder.build_for_delivery(ism_address, &message, polling, Some(retry)),
                )
                .await
            };
            match build_until_parked(build).await {
                Ok(result) => result,
                Err((build, parked, missing)) => {
                    let (sender, result) = oneshot::channel();
                    self.parked_metadata = Some(ParkedMetadataBuild {
                        ism: ism_address,
                        started_at,
                        result,
                    });
                    let reason = match parked {
                        ParkedBuild::SignatureMiss => {
                            let observation = self.ctx.metrics.record_metadata_wait(
                                self.message.id(),
                                self.app_context.as_deref(),
                            );
                            if observation.first_observation {
                                warn!("Waiting for validator signatures");
                            }
                            ReprepareReason::AwaitingValidatorSignatures
                        }
                        ParkedBuild::SlotBudget => {
                            info!(
                                budget_secs = METADATA_PREPARE_SLOT_BUDGET.as_secs(),
                                "Metadata build outlasted its prepare slot; continuing it parked"
                            );
                            ReprepareReason::AwaitingSlowMetadataBuild
                        }
                    };
                    self.ctx.metadata_builder.report_activity(
                        &self.message,
                        Activity::Retry {
                            reason: Some(reason),
                            retry_count: self.num_retries,
                            next_attempt_at_millis: None,
                        },
                    );
                    // A build parked on the slot budget may still miss a
                    // signature; its wait is then recorded and reported as one.
                    let ctx = Arc::clone(&self.ctx);
                    let message = self.message.clone();
                    let app_context = self.app_context.clone();
                    let retry_count = self.num_retries;
                    return Err(QueuePrepareResult::WaitingForSignatures(Box::pin(
                        async move {
                            let result = match parked {
                                ParkedBuild::SignatureMiss => build.await,
                                ParkedBuild::SlotBudget => {
                                    finish_slot_budget_park(build, missing, || {
                                        let observation = ctx.metrics.record_metadata_wait(
                                            message.id(),
                                            app_context.as_deref(),
                                        );
                                        if observation.first_observation {
                                            warn!(
                                                message_id = ?message.id(),
                                                "Waiting for validator signatures"
                                            );
                                        }
                                        ctx.metadata_builder.report_activity(
                                            &message,
                                            Activity::Retry {
                                                reason: Some(
                                                    ReprepareReason::AwaitingValidatorSignatures,
                                                ),
                                                retry_count,
                                                next_attempt_at_millis: None,
                                            },
                                        );
                                    })
                                    .await
                                }
                            };
                            let _ = sender.send((result, Instant::now()));
                        },
                    )));
                }
            }
        } else {
            with_rpc_operation(
                RpcOperation::RelayerMetadata,
                builder.build_for_delivery(ism_address, &self.message, polling, None),
            )
            .await
        };

        self.finish_metadata_build(result, started_at, Instant::now())
            .map_err(QueuePrepareResult::Complete)
    }

    fn finish_metadata_build(
        &mut self,
        metadata_res: Result<Metadata, MetadataBuildError>,
        build_metadata_start: Instant,
        build_metadata_end: Instant,
    ) -> Result<Metadata, PendingOperationResult> {
        tracing::debug!(?self.message, ?metadata_res, "Metadata build result");

        let metadata_res = match metadata_res {
            Ok(metadata) => {
                self.signature_retry = None;
                if let Some(wait_duration) = self.ctx.metrics.finish_metadata_wait(
                    self.message.id(),
                    self.app_context.as_deref(),
                    true,
                ) {
                    info!(
                        wait_seconds = wait_duration.as_secs_f64(),
                        "Validator signatures became available"
                    );
                }
                Ok(metadata)
            }
            Err(err) => {
                if !matches!(err, MetadataBuildError::AwaitingValidatorSignatures) {
                    self.ctx.metrics.finish_metadata_wait(
                        self.message.id(),
                        self.app_context.as_deref(),
                        false,
                    );
                }
                let reprepare = match &err {
                    MetadataBuildError::CcipReadNotAllowed => {
                        warn!(message_id = ?self.message.id(), %err, "Dropping message blocked by CCIP-read allowlist");
                        self.terminal_drop()
                    }
                    MetadataBuildError::RetryLimitReached(retries) => {
                        let reason = ReprepareReason::AwaitingValidatorSignatures;
                        self.num_retries = self.num_retries.max(*retries);
                        self.signature_retry = None;
                        self.set_status(PendingOperationStatus::Retry(reason.clone()));
                        self.delay_reprepare(MESSAGE_RETRY_TERMINAL_DELAY, reason.clone());
                        self.reprepare_or_drop(reason)
                    }
                    MetadataBuildError::FailedToBuild(_) | MetadataBuildError::FastPathError(_) => {
                        self.on_reprepare(Some(&err), ReprepareReason::ErrorBuildingMetadata)
                    }
                    MetadataBuildError::CouldNotFetch => {
                        self.on_reprepare::<String>(None, ReprepareReason::CouldNotFetchMetadata)
                    }
                    // If metadata building is refused, allow it to be retried later.
                    MetadataBuildError::Refused(reason) => {
                        warn!(?reason, "Metadata building refused");
                        self.on_reprepare::<String>(None, ReprepareReason::MessageMetadataRefused)
                    }
                    // These errors cannot be recovered from, so we drop them.
                    MetadataBuildError::UnsupportedModuleType(reason) => {
                        warn!(?reason, "Unsupported module type");
                        self.on_reprepare(Some(&err), ReprepareReason::ErrorBuildingMetadata)
                    }
                    MetadataBuildError::MaxIsmDepthExceeded(depth) => {
                        warn!(depth, "Max ISM depth reached");
                        self.on_reprepare(Some(&err), ReprepareReason::ErrorBuildingMetadata)
                    }
                    MetadataBuildError::MaxIsmCountReached(count) => {
                        warn!(count, "Max ISM count reached");
                        self.on_reprepare(Some(&err), ReprepareReason::ErrorBuildingMetadata)
                    }
                    MetadataBuildError::AggregationThresholdNotMet(threshold) => {
                        warn!(threshold, "Aggregation threshold not met");
                        self.on_reprepare(Some(&err), ReprepareReason::CouldNotFetchMetadata)
                    }
                    MetadataBuildError::MaxValidatorCountReached(count) => {
                        warn!(count, "Max validator count reached");
                        self.on_reprepare(Some(&err), ReprepareReason::ErrorBuildingMetadata)
                    }
                    MetadataBuildError::MerkleRootMismatch {
                        root,
                        canonical_root,
                    } => {
                        warn!(?root, ?canonical_root, "Merkle root mismatch");
                        self.on_reprepare(Some(&err), ReprepareReason::ErrorBuildingMetadata)
                    }
                    MetadataBuildError::AwaitingValidatorSignatures => {
                        let observation = self
                            .ctx
                            .metrics
                            .record_metadata_wait(self.message.id(), self.app_context.as_deref());
                        self.on_metadata_wait(observation)
                    }
                };
                Err(reprepare)
            }
        };

        let metrics_params = MetadataBuildMetric {
            app_context: self.app_context.clone(),
            success: metadata_res.is_ok(),
            duration: build_metadata_end.saturating_duration_since(build_metadata_start),
        };

        self.ctx
            .metrics
            .insert_metadata_build_metric(metrics_params);

        metadata_res
    }

    /// clear metadata cache
    fn clear_metadata(&mut self) {
        tracing::debug!(id=?self.message.id(), INVALIDATE_CACHE_METADATA_LOG);
        self.metadata = None;
    }
}

#[cfg(test)]
mod test {
    use std::io::Write;
    use std::{
        sync::Arc,
        time::{Duration, Instant, SystemTime, UNIX_EPOCH},
    };

    use chrono::TimeDelta;
    use hyperlane_base::tests::mock_hyperlane_db::MockHyperlaneDb as MockDb;
    use hyperlane_base::{cache::OptionalCache, db::*};
    use hyperlane_core::*;
    use hyperlane_test::mocks::MockMailboxContract;

    use crate::test_utils::dummy_data::{dummy_message_context, dummy_metadata_builder};

    use super::{
        oneshot, MetadataBuildError, ParkedMetadataBuild, PendingMessage,
        DEFAULT_MAX_MESSAGE_RETRIES,
    };

    fn unix_millis(time: SystemTime) -> u64 {
        time.duration_since(UNIX_EPOCH)
            .expect("test time must follow Unix epoch")
            .as_millis()
            .try_into()
            .expect("test timestamp must fit in u64")
    }

    struct RawRetryState(&'static [u8]);

    impl Encode for RawRetryState {
        fn write_to<W: Write>(&self, writer: &mut W) -> std::io::Result<usize> {
            writer.write(self.0)
        }
    }

    #[test]
    fn retry_state_reconciliation_uses_authoritative_count() {
        let message_id = H256::zero();
        let stale_state = PendingMessageRetryState::new(
            1,
            Some(60_000),
            Some(60_000),
            Some(ReprepareReason::CouldNotFetchMetadata),
        );
        assert_eq!(
            PendingMessage::reconcile_retry_state(Some(stale_state), 2, &message_id),
            (2, None)
        );

        let ahead_state = PendingMessageRetryState::new(
            3,
            Some(60_000),
            Some(60_000),
            Some(ReprepareReason::ErrorSubmitting),
        );
        assert_eq!(
            PendingMessage::reconcile_retry_state(Some(ahead_state.clone()), 2, &message_id),
            (3, Some(ahead_state))
        );
    }

    #[test]
    fn restores_remaining_retry_delay_and_bounds_backward_clock_skew() {
        let wall_now = UNIX_EPOCH + Duration::from_secs(1_000);
        let monotonic_now = Instant::now();
        let state = PendingMessageRetryState::new(
            8,
            Some(unix_millis(wall_now + Duration::from_secs(10))),
            Some(60_000),
            Some(ReprepareReason::CouldNotFetchMetadata),
        );

        assert_eq!(
            PendingMessage::restore_retry_deadline(&state, wall_now, monotonic_now),
            monotonic_now.checked_add(Duration::from_secs(10))
        );

        let skewed_wall_now = wall_now - Duration::from_secs(3_600);
        assert_eq!(
            PendingMessage::restore_retry_deadline(&state, skewed_wall_now, monotonic_now),
            monotonic_now.checked_add(Duration::from_secs(60))
        );
    }

    #[test]
    fn expired_retry_deadline_runs_immediately() {
        let wall_now = UNIX_EPOCH + Duration::from_secs(1_000);
        let state = PendingMessageRetryState::new(
            8,
            Some(unix_millis(wall_now - Duration::from_secs(1))),
            Some(60_000),
            Some(ReprepareReason::CouldNotFetchMetadata),
        );

        assert_eq!(
            PendingMessage::restore_retry_deadline(&state, wall_now, Instant::now()),
            None
        );
    }

    #[test]
    fn failed_manual_retry_commit_leaves_memory_unchanged() {
        let origin_domain = HyperlaneDomain::Known(KnownHyperlaneDomain::Arbitrum);
        let destination_domain = HyperlaneDomain::Known(KnownHyperlaneDomain::Ethereum);
        let cache = OptionalCache::new(None);
        let temp_dir = tempfile::tempdir().expect("temp db directory");
        let db = DB::from_path(temp_dir.path()).expect("open temp db");
        let base_db = HyperlaneRocksDB::new(&origin_domain, db);
        let base_metadata_builder =
            dummy_metadata_builder(&origin_domain, &destination_domain, &base_db, cache.clone());
        let mut ctx = dummy_message_context(Arc::new(base_metadata_builder), &base_db, cache);
        let mut failing_db = MockDb::new();
        failing_db
            .expect_store_pending_message_retry_state_and_status_by_message_id()
            .withf(|_, state, status| {
                state.retry_count == 0
                    && *status == PendingOperationStatus::Retry(ReprepareReason::Manual)
            })
            .returning(|_, _, _| Err(DbError::Other("injected failure".to_owned())));
        ctx.origin_db = Arc::new(failing_db);

        let original_status = PendingOperationStatus::Retry(ReprepareReason::ErrorSubmitting);
        let mut pending = PendingMessage::new(
            HyperlaneMessage::default(),
            Arc::new(ctx),
            original_status.clone(),
            None,
            DEFAULT_MAX_MESSAGE_RETRIES,
        );
        pending.num_retries = 5;
        let deadline = Instant::now() + Duration::from_secs(60);
        pending.next_attempt_after = Some(deadline);
        let attempted_at = pending.last_attempted_at;

        assert!(!pending.reset_attempts());
        assert_eq!(pending.status, original_status);
        assert_eq!(pending.num_retries, 5);
        assert_eq!(pending.next_attempt_after, Some(deadline));
        assert_eq!(pending.last_attempted_at, attempted_at);
    }

    #[tokio::test]
    async fn restores_durable_deadline_and_falls_back_from_malformed_state() {
        let origin_domain = HyperlaneDomain::Known(KnownHyperlaneDomain::Arbitrum);
        let destination_domain = HyperlaneDomain::Known(KnownHyperlaneDomain::Ethereum);
        let cache = OptionalCache::new(None);
        let temp_dir = tempfile::tempdir().expect("temp db directory");
        let db = DB::from_path(temp_dir.path()).expect("open temp db");
        let base_db = HyperlaneRocksDB::new(&origin_domain, db);
        let message = HyperlaneMessage {
            nonce: 7,
            origin: KnownHyperlaneDomain::Arbitrum as u32,
            destination: KnownHyperlaneDomain::Ethereum as u32,
            ..Default::default()
        };
        let base_metadata_builder =
            dummy_metadata_builder(&origin_domain, &destination_domain, &base_db, cache.clone());
        let ctx = Arc::new(dummy_message_context(
            Arc::new(base_metadata_builder),
            &base_db,
            cache,
        ));
        let mut pending = PendingMessage::new(
            message.clone(),
            ctx.clone(),
            PendingOperationStatus::FirstPrepareAttempt,
            None,
            DEFAULT_MAX_MESSAGE_RETRIES,
        );
        assert!(matches!(
            pending.on_reprepare::<String>(None, ReprepareReason::CouldNotFetchMetadata),
            PendingOperationResult::Reprepare(ReprepareReason::CouldNotFetchMetadata)
        ));
        let persisted = PendingMessage::maybe_from_persisted_retries(
            message.clone(),
            ctx.clone(),
            None,
            DEFAULT_MAX_MESSAGE_RETRIES,
        )
        .expect("restore production retry state");
        assert_eq!(persisted.get_retries(), 1);
        assert_eq!(
            persisted.status(),
            PendingOperationStatus::Retry(ReprepareReason::CouldNotFetchMetadata)
        );
        assert!(persisted.next_attempt_after().is_some());

        // Simulate rollback to an old binary, which advances only the legacy count,
        // followed by rolling forward to this version.
        base_db
            .store_pending_message_retry_count_by_message_id(&message.id(), &2)
            .expect("advance legacy retry count");
        base_db
            .store_status_by_message_id(
                &message.id(),
                &PendingOperationStatus::Retry(ReprepareReason::ErrorSubmitting),
            )
            .expect("store legacy retry reason");
        let rolled_forward = PendingMessage::maybe_from_persisted_retries(
            message.clone(),
            ctx.clone(),
            None,
            DEFAULT_MAX_MESSAGE_RETRIES,
        )
        .expect("restore after rollback");
        let remaining = rolled_forward
            .next_attempt_after()
            .expect("legacy schedule");
        assert_eq!(rolled_forward.get_retries(), 2);
        assert_eq!(
            rolled_forward.status(),
            PendingOperationStatus::Retry(ReprepareReason::ErrorSubmitting)
        );
        assert!(remaining.duration_since(Instant::now()) <= Duration::from_secs(10));

        // Simulate an old binary applying a manual retry after the v1 record was
        // written at the same count. Roll-forward must not restore its stale deadline.
        let stale_manual_state = PendingMessageRetryState::new(
            2,
            Some(unix_millis(SystemTime::now() + Duration::from_secs(60))),
            Some(60_000),
            Some(ReprepareReason::ErrorSubmitting),
        );
        base_db
            .store_pending_message_retry_state_by_message_id(&message.id(), &stale_manual_state)
            .expect("store stale manual retry state");
        base_db
            .store_status_by_message_id(
                &message.id(),
                &PendingOperationStatus::Retry(ReprepareReason::Manual),
            )
            .expect("store legacy manual status");
        let manual_roll_forward = PendingMessage::maybe_from_persisted_retries(
            message.clone(),
            ctx.clone(),
            None,
            DEFAULT_MAX_MESSAGE_RETRIES,
        )
        .expect("restore legacy manual retry");
        assert_eq!(manual_roll_forward.next_attempt_after(), None);
        assert_eq!(
            manual_roll_forward.status(),
            PendingOperationStatus::Retry(ReprepareReason::Manual)
        );
        let normalized = base_db
            .retrieve_pending_message_retry_state_by_message_id(&message.id())
            .expect("read normalized manual state")
            .expect("normalized manual state");
        assert_eq!(normalized.next_attempt_at_millis, None);
        assert_eq!(normalized.reason, None);

        let deadline = SystemTime::now() + Duration::from_secs(60);
        let state = PendingMessageRetryState::new(
            3,
            Some(unix_millis(deadline)),
            Some(60_000),
            Some(ReprepareReason::CouldNotFetchMetadata),
        );
        base_db
            .store_pending_message_retry_state_by_message_id(&message.id(), &state)
            .expect("store retry state");
        base_db
            .store_status_by_message_id(
                &message.id(),
                &PendingOperationStatus::Retry(ReprepareReason::CouldNotFetchMetadata),
            )
            .expect("store retry reason");
        // Simulate the historical write-order fault where the combined state landed
        // before its legacy mirror. The higher combined count must remain authoritative.
        base_db
            .store_pending_message_retry_count_by_message_id(&message.id(), &2)
            .expect("store lagging legacy retry count");

        let mut restored = PendingMessage::maybe_from_persisted_retries(
            message.clone(),
            ctx.clone(),
            None,
            DEFAULT_MAX_MESSAGE_RETRIES,
        )
        .expect("restore pending message");
        let remaining = restored
            .next_attempt_after()
            .expect("future deadline")
            .duration_since(Instant::now());
        assert_eq!(restored.get_retries(), 3);
        assert_eq!(
            restored.status(),
            PendingOperationStatus::Retry(ReprepareReason::CouldNotFetchMetadata)
        );
        assert!(remaining > Duration::from_secs(58));
        assert!(remaining <= Duration::from_secs(60));

        assert!(restored.reset_attempts());
        assert_eq!(
            base_db
                .retrieve_status_by_message_id(&message.id())
                .expect("read manual retry status"),
            Some(PendingOperationStatus::Retry(ReprepareReason::Manual))
        );
        let manual_state = base_db
            .retrieve_pending_message_retry_state_by_message_id(&message.id())
            .expect("read manual retry state")
            .expect("manual retry state");
        assert_eq!(manual_state.retry_count, 0);
        assert_eq!(manual_state.next_attempt_at_millis, None);
        assert_eq!(manual_state.retry_delay_millis, None);
        assert_eq!(manual_state.reason, None);
        let manual = PendingMessage::maybe_from_persisted_retries(
            message.clone(),
            ctx.clone(),
            None,
            DEFAULT_MAX_MESSAGE_RETRIES,
        )
        .expect("restore manual retry");
        assert_eq!(
            manual.status(),
            PendingOperationStatus::Retry(ReprepareReason::Manual)
        );
        assert_eq!(manual.next_attempt_after(), None);
        assert_eq!(manual.get_retries(), 0);

        // A manual retry written by an old binary at the retry ceiling must also
        // survive restart and normalize to the new zero-count representation.
        let ceiling_state = PendingMessageRetryState::new(
            DEFAULT_MAX_MESSAGE_RETRIES,
            Some(unix_millis(SystemTime::now() + Duration::from_secs(60))),
            Some(60_000),
            Some(ReprepareReason::ErrorSubmitting),
        );
        base_db
            .store_pending_message_retry_state_and_status_by_message_id(
                &message.id(),
                &ceiling_state,
                &PendingOperationStatus::Retry(ReprepareReason::Manual),
            )
            .expect("store ceiling manual retry");
        let ceiling_manual = PendingMessage::maybe_from_persisted_retries(
            message.clone(),
            ctx.clone(),
            None,
            DEFAULT_MAX_MESSAGE_RETRIES,
        )
        .expect("restore ceiling manual retry");
        assert_eq!(ceiling_manual.get_retries(), 0);
        assert_eq!(ceiling_manual.next_attempt_after(), None);
        assert_eq!(
            ceiling_manual.status(),
            PendingOperationStatus::Retry(ReprepareReason::Manual)
        );

        let expired_state = PendingMessageRetryState::new(
            3,
            Some(unix_millis(SystemTime::now() - Duration::from_secs(1))),
            Some(60_000),
            Some(ReprepareReason::CouldNotFetchMetadata),
        );
        base_db
            .store_pending_message_retry_state_and_status_by_message_id(
                &message.id(),
                &expired_state,
                &PendingOperationStatus::Retry(ReprepareReason::CouldNotFetchMetadata),
            )
            .expect("store expired retry state");
        let expired = PendingMessage::maybe_from_persisted_retries(
            message.clone(),
            ctx.clone(),
            None,
            DEFAULT_MAX_MESSAGE_RETRIES,
        )
        .expect("restore expired pending message");
        assert_eq!(expired.get_retries(), 3);
        assert_eq!(expired.next_attempt_after(), None);

        base_db
            .store_value_by_key(
                "pending_message_retry_state_for_message_id_v1_",
                &message.id(),
                &H256::zero(),
            )
            .expect("store malformed retry state");
        base_db
            .store_pending_message_retry_count_by_message_id(&message.id(), &2)
            .expect("store legacy retry count");
        let fallback = PendingMessage::maybe_from_persisted_retries(
            message,
            ctx,
            None,
            DEFAULT_MAX_MESSAGE_RETRIES,
        )
        .expect("fallback to legacy retry state");
        assert_eq!(fallback.get_retries(), 2);
        assert!(fallback.next_attempt_after().is_some());

        let message = fallback.message.clone();
        let ctx = fallback.ctx.clone();
        base_db
            .store_value_by_key(
                "pending_message_retry_state_for_message_id_v1_",
                &message.id(),
                &RawRetryState(
                    br#"{"version":2,"retry_count":9,"next_attempt_at_millis":null,"retry_delay_millis":null,"reason":null}"#,
                ),
            )
            .expect("store unsupported retry state");
        base_db
            .store_pending_message_retry_count_by_message_id(&message.id(), &3)
            .expect("store fallback retry count");
        let mut unsupported = PendingMessage::maybe_from_persisted_retries(
            message.clone(),
            ctx.clone(),
            None,
            DEFAULT_MAX_MESSAGE_RETRIES,
        )
        .expect("fallback from unsupported retry state");
        assert_eq!(unsupported.get_retries(), 3);
        assert!(unsupported.next_attempt_after().is_some());

        // An intentional lower/manual reset must replace both records; otherwise
        // monotonic reconciliation would resurrect the older higher v1 count.
        unsupported.set_retries(0);
        assert_eq!(
            base_db
                .retrieve_pending_message_retry_count_by_message_id(&message.id())
                .expect("read reset legacy count"),
            Some(0)
        );
        assert_eq!(
            base_db
                .retrieve_pending_message_retry_state_by_message_id(&message.id())
                .expect("read reset durable state")
                .expect("reset durable state")
                .retry_count,
            0
        );
        let reset = PendingMessage::maybe_from_persisted_retries(
            message,
            ctx,
            None,
            DEFAULT_MAX_MESSAGE_RETRIES,
        )
        .expect("restore manually reset state");
        assert_eq!(reset.get_retries(), 0);
        assert_eq!(reset.next_attempt_after(), None);
    }

    #[derive(Debug)]
    struct ContractProvider {
        result: Option<bool>,
        calls: Arc<std::sync::atomic::AtomicUsize>,
    }

    impl HyperlaneChain for ContractProvider {
        fn domain(&self) -> &HyperlaneDomain {
            unimplemented!()
        }
        fn provider(&self) -> Box<dyn HyperlaneProvider> {
            unimplemented!()
        }
    }

    #[async_trait::async_trait]
    impl HyperlaneProvider for ContractProvider {
        async fn get_block_by_height(&self, _: u64) -> ChainResult<BlockInfo> {
            unimplemented!()
        }
        async fn get_txn_by_hash(&self, _: &H512) -> ChainResult<TxnInfo> {
            unimplemented!()
        }
        async fn get_balance(&self, _: String) -> ChainResult<U256> {
            unimplemented!()
        }
        async fn get_chain_metrics(&self) -> ChainResult<Option<ChainInfo>> {
            unimplemented!()
        }
        async fn is_contract(&self, _: &H256) -> ChainResult<bool> {
            self.calls.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            self.result.ok_or_else(|| {
                ChainCommunicationError::from_other_str("contract lookup unavailable")
            })
        }
    }

    fn pending_with_mailbox(
        mailbox: hyperlane_test::mocks::MockMailboxContract,
        max_gas: Option<U256>,
    ) -> (tempfile::TempDir, PendingMessage) {
        pending_with_sender_check(mailbox, max_gas, None)
    }

    fn pending_with_sender_check(
        mailbox: hyperlane_test::mocks::MockMailboxContract,
        max_gas: Option<U256>,
        origin_sender_check: Option<Arc<crate::msg::runtime_denylist::OriginSenderCheck>>,
    ) -> (tempfile::TempDir, PendingMessage) {
        use crate::{
            msg::gas_payment::GasPaymentEnforcer,
            settings::{GasPaymentEnforcementConf, GasPaymentEnforcementPolicy},
        };
        use hyperlane_base::cache::{
            LocalCache, MeteredCache, MeteredCacheConfig, MeteredCacheMetricsBuilder,
        };
        let domain = HyperlaneDomain::Known(KnownHyperlaneDomain::Arbitrum);
        let dir = tempfile::tempdir().unwrap();
        let db = HyperlaneRocksDB::new(&domain, DB::from_path(dir.path()).unwrap());
        let cache = OptionalCache::new(Some(MeteredCache::new(
            LocalCache::new("pending-allocation-tests"),
            MeteredCacheMetricsBuilder::default()
                .build()
                .expect("cache metrics should build"),
            MeteredCacheConfig {
                cache_name: "pending-allocation-tests".to_owned(),
            },
        )));
        let base = dummy_metadata_builder(&domain, &domain, &db, cache.clone());
        let mut context = dummy_message_context(Arc::new(base), &db, cache);
        context.destination_mailbox = Arc::new(mailbox);
        context.transaction_gas_limit = max_gas;
        context.origin_sender_check = origin_sender_check;
        context.origin_gas_payment_enforcer =
            Arc::new(tokio::sync::RwLock::new(GasPaymentEnforcer::new(
                [GasPaymentEnforcementConf {
                    policy: GasPaymentEnforcementPolicy::None,
                    matching_list: Default::default(),
                }],
                db,
            )));
        let message = HyperlaneMessage {
            origin: domain.id(),
            destination: domain.id(),
            ..Default::default()
        };
        (
            dir,
            PendingMessage::new(
                message,
                Arc::new(context),
                PendingOperationStatus::FirstPrepareAttempt,
                None,
                DEFAULT_MAX_MESSAGE_RETRIES,
            ),
        )
    }

    fn contract_test_mailbox() -> hyperlane_test::mocks::MockMailboxContract {
        let mut mailbox = hyperlane_test::mocks::MockMailboxContract::new();
        mailbox
            .expect__domain()
            .return_const(HyperlaneDomain::Known(KnownHyperlaneDomain::Arbitrum));
        mailbox
    }

    #[tokio::test(start_paused = true)]
    async fn a_build_that_outlasts_the_slot_budget_is_parked_and_keeps_running() {
        let start = tokio::time::Instant::now();
        let fast = super::build_until_parked(async {
            tokio::time::sleep(Duration::from_secs(5)).await;
            7
        })
        .await;
        assert!(matches!(fast, Ok(7)));
        assert_eq!(start.elapsed(), Duration::from_secs(5));

        let start = tokio::time::Instant::now();
        let (parked, reason, _) = super::build_until_parked(async {
            tokio::time::sleep(Duration::from_secs(70)).await;
            7
        })
        .await
        .err()
        .expect("a build outlasting the budget is parked");
        assert_eq!(reason, super::ParkedBuild::SlotBudget);
        assert_eq!(start.elapsed(), super::METADATA_PREPARE_SLOT_BUDGET);
        // Parking hands back the running build: it is not cancelled.
        assert_eq!(parked.await, 7);
        assert_eq!(start.elapsed(), Duration::from_secs(70));
    }

    #[tokio::test(start_paused = true)]
    async fn a_signature_miss_after_the_slot_budget_is_reported_once() {
        let misses = std::sync::atomic::AtomicUsize::new(0);
        let on_miss = || {
            misses.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        };

        let (parked, _, missing) = super::build_until_parked(async {
            tokio::time::sleep(Duration::from_secs(70)).await;
            7
        })
        .await
        .err()
        .expect("a build outlasting the budget is parked");
        // The build misses a signature while parked, twice.
        missing.notify_one();
        missing.notify_one();
        assert_eq!(
            super::finish_slot_budget_park(parked, missing, on_miss).await,
            7
        );
        assert_eq!(misses.load(std::sync::atomic::Ordering::SeqCst), 1);

        let (parked, _, missing) = super::build_until_parked(async {
            tokio::time::sleep(Duration::from_secs(70)).await;
            7
        })
        .await
        .err()
        .expect("a build outlasting the budget is parked");
        // Without a miss, the build finishes without reporting one.
        assert_eq!(
            super::finish_slot_budget_park(parked, missing, on_miss).await,
            7
        );
        assert_eq!(misses.load(std::sync::atomic::Ordering::SeqCst), 1);
    }

    /// A CCIP-read ISM whose `getOffchainVerifyInfo` answers only after 70s.
    #[derive(Debug)]
    struct SlowCcipReadIsm(Arc<std::sync::atomic::AtomicUsize>);

    impl hyperlane_core::HyperlaneChain for SlowCcipReadIsm {
        fn domain(&self) -> &HyperlaneDomain {
            &HyperlaneDomain::Known(KnownHyperlaneDomain::Arbitrum)
        }

        fn provider(&self) -> Box<dyn hyperlane_core::HyperlaneProvider> {
            unimplemented!()
        }
    }

    impl hyperlane_core::HyperlaneContract for SlowCcipReadIsm {
        fn address(&self) -> H256 {
            H256::zero()
        }
    }

    #[async_trait::async_trait]
    impl hyperlane_core::CcipReadIsm for SlowCcipReadIsm {
        async fn get_offchain_verify_info(
            &self,
            _message: Vec<u8>,
        ) -> hyperlane_core::ChainResult<()> {
            self.0.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            tokio::time::sleep(Duration::from_secs(70)).await;
            // Not reverting with `OffchainLookup` ends the build as could-not-fetch.
            Ok(())
        }
    }

    async fn pending_with_slow_ccip_read_ism(
        reads: Arc<std::sync::atomic::AtomicUsize>,
    ) -> (tempfile::TempDir, PendingMessage) {
        use crate::test_utils::{
            mock_base_builder::build_mock_base_builder, mock_ism::MockInterchainSecurityModule,
        };
        let mut mailbox = contract_test_mailbox();
        mailbox.expect__provider().times(0);
        mailbox.expect__delivered().returning(|_| Ok(false));
        mailbox
            .expect__recipient_ism()
            .returning(|_| Ok(H256::zero()));
        mailbox.expect_process_estimate_costs().times(0);
        let (dir, mut pending) = pending_with_mailbox(mailbox, None);
        let domain = HyperlaneDomain::Known(KnownHyperlaneDomain::Arbitrum);
        let base = build_mock_base_builder(domain.clone(), domain.clone());
        base.responses.push_build_ism_response(
            H256::zero(),
            Ok(Box::new(MockInterchainSecurityModule::new(
                H256::zero(),
                domain,
                ModuleType::CcipRead,
            ))),
        );
        base.responses
            .build_ccip_read_ism
            .lock()
            .expect("lock")
            .push_back(Ok(Box::new(SlowCcipReadIsm(reads))));
        Arc::get_mut(&mut pending.ctx)
            .expect("unshared context")
            .metadata_builder = Arc::new(base);
        pending
            .store_to_cache("arbitrum", "is_contract", &pending.message.recipient, &true)
            .await;
        (dir, pending)
    }

    #[tokio::test(start_paused = true)]
    async fn a_slow_metadata_build_leaves_the_slot_and_its_result_is_used_next() {
        let reads = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let (_dir, mut pending) = pending_with_slow_ccip_read_ism(Arc::clone(&reads)).await;
        let start = tokio::time::Instant::now();

        let QueuePrepareResult::WaitingForSignatures(ready) = pending.prepare_for_queue(true).await
        else {
            unreachable!("a build outlasting the slot budget is parked");
        };
        assert_eq!(start.elapsed(), super::METADATA_PREPARE_SLOT_BUDGET);

        // The parked build runs to its end, off the slot.
        ready.await;
        assert_eq!(start.elapsed(), Duration::from_secs(70));

        // The next prepare takes the parked result instead of rebuilding.
        let result = pending.prepare_for_queue(true).await;
        assert!(matches!(
            result,
            QueuePrepareResult::Complete(PendingOperationResult::Reprepare(
                ReprepareReason::CouldNotFetchMetadata
            ))
        ));
        assert_eq!(start.elapsed(), Duration::from_secs(70));
        assert_eq!(reads.load(std::sync::atomic::Ordering::SeqCst), 1);
    }

    #[tokio::test(start_paused = true)]
    async fn a_parked_result_for_another_ism_is_dropped_with_a_counted_retry() {
        let reads = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let (_dir, mut pending) = pending_with_slow_ccip_read_ism(Arc::clone(&reads)).await;
        let current_ism = H256::zero();
        let (sender, result) = oneshot::channel();
        // Consuming this stale result would drop the message instead.
        sender
            .send((Err(MetadataBuildError::CcipReadNotAllowed), Instant::now()))
            .expect("parked result receiver");
        pending.parked_metadata = Some(ParkedMetadataBuild {
            ism: H256::repeat_byte(1),
            started_at: Instant::now(),
            result,
        });
        let start = tokio::time::Instant::now();

        let result = pending.build_metadata(true).await;

        assert!(matches!(
            result,
            Err(QueuePrepareResult::Complete(
                PendingOperationResult::Reprepare(ReprepareReason::CouldNotFetchMetadata)
            ))
        ));
        assert_eq!(pending.num_retries, 1);
        assert!(pending.next_attempt_after.is_some());
        assert!(pending.parked_metadata.is_none());
        assert_eq!(start.elapsed(), Duration::ZERO);
        let builds_started = reads.load(std::sync::atomic::Ordering::SeqCst);
        assert_eq!(builds_started, 0);

        // The next attempt builds for the current ISM.
        let Err(QueuePrepareResult::WaitingForSignatures(ready)) =
            pending.build_metadata(true).await
        else {
            unreachable!("a build outlasting the slot budget is parked");
        };
        let parked_ism = pending.parked_metadata.as_ref().map(|parked| parked.ism);
        assert_eq!(parked_ism, Some(current_ism));
        ready.await;
        let builds_started = reads.load(std::sync::atomic::Ordering::SeqCst);
        assert_eq!(builds_started, 1);
    }

    #[tokio::test(start_paused = true)]
    async fn a_slow_metadata_build_that_cannot_park_stays_in_the_slot() {
        let reads = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let (_dir, mut pending) = pending_with_slow_ccip_read_ism(Arc::clone(&reads)).await;
        let start = tokio::time::Instant::now();

        let result = pending.prepare_for_queue(false).await;

        assert!(matches!(
            result,
            QueuePrepareResult::Complete(PendingOperationResult::Reprepare(
                ReprepareReason::CouldNotFetchMetadata
            ))
        ));
        assert_eq!(start.elapsed(), Duration::from_secs(70));
        assert_eq!(reads.load(std::sync::atomic::Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn cached_contract_status_skips_provider_construction() {
        for expected in [false, true] {
            let mut mailbox = contract_test_mailbox();
            mailbox.expect__provider().times(0);
            let (_dir, mut pending) = pending_with_mailbox(mailbox, None);
            pending
                .store_to_cache(
                    "arbitrum",
                    "is_contract",
                    &pending.message.recipient,
                    &expected,
                )
                .await;
            for _ in 0..10 {
                assert_eq!(pending.is_recipient_contract().await.unwrap(), expected);
            }
        }
    }

    #[tokio::test]
    async fn contract_status_miss_fetches_once_and_caches_both_results() {
        for expected in [false, true] {
            let calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
            let provider_calls = calls.clone();
            let mut mailbox = contract_test_mailbox();
            mailbox.expect__provider().times(1).returning(move || {
                Box::new(ContractProvider {
                    result: Some(expected),
                    calls: provider_calls.clone(),
                })
            });
            let (_dir, mut pending) = pending_with_mailbox(mailbox, None);
            for _ in 0..10 {
                assert_eq!(pending.is_recipient_contract().await.unwrap(), expected);
            }
            assert_eq!(calls.load(std::sync::atomic::Ordering::SeqCst), 1);
        }
    }

    struct OriginCheckSetup {
        _dir: tempfile::TempDir,
        pending: PendingMessage,
        provider: Arc<crate::msg::runtime_denylist::tests::origin_sender::SenderProvider>,
        denylist: Arc<crate::msg::runtime_denylist::RuntimeDenylist>,
    }

    impl OriginCheckSetup {
        fn lookups(&self) -> usize {
            self.provider
                .calls
                .load(std::sync::atomic::Ordering::SeqCst)
        }
    }

    /// A recipient that is a contract (cached) and a `None` gas policy, so
    /// prepare reaches the origin sender check. `estimate_calls` covers
    /// prepares that get past the check.
    async fn pending_with_origin_check(
        sender: Option<H256>,
        blocked: H256,
        delivered_calls: usize,
        estimate_calls: usize,
        store_hash: bool,
    ) -> OriginCheckSetup {
        use crate::msg::runtime_denylist::{
            tests::origin_sender::{SenderProvider, SignerIndexer},
            OriginSenderCheck, RuntimeDenylist,
        };

        let mut mailbox = contract_test_mailbox();
        mailbox.expect__provider().times(0);
        mailbox
            .expect__delivered()
            .times(delivered_calls)
            .returning(|_| Ok(false));
        mailbox
            .expect_process_estimate_costs()
            .times(estimate_calls)
            .returning(|_, _| {
                Ok(TxCostEstimate {
                    gas_limit: U256::from(100),
                    gas_price: FixedPointNumber::zero(),
                    l2_gas_limit: None,
                })
            });
        let provider = Arc::new(SenderProvider::new(sender));
        let denylist = Arc::new(RuntimeDenylist::from_rules_for_test(serde_json::json!([
            { "reason": "exploit", "addedBy": "test", "address": format!("{blocked:?}") }
        ])));
        let check = Arc::new(OriginSenderCheck::new(
            denylist.clone(),
            provider.clone(),
            Arc::new(SignerIndexer::unsupported()),
        ));
        let (dir, mut pending) = pending_with_sender_check(mailbox, None, Some(check));
        if store_hash {
            pending
                .ctx
                .origin_db
                .store_dispatched_tx_hash_by_message_id(&pending.message.id(), &H512::random())
                .expect("store tx hash");
        }
        pending
            .store_to_cache("arbitrum", "is_contract", &pending.message.recipient, &true)
            .await;
        pending.metadata = Some(Metadata::new(vec![7; 8]));
        OriginCheckSetup {
            _dir: dir,
            pending,
            provider,
            denylist,
        }
    }

    #[tokio::test]
    async fn prepare_drops_message_with_denied_origin_tx_signer() {
        let blocked = H256::random();
        let mut s = pending_with_origin_check(Some(blocked), blocked, 1, 0, true).await;
        assert!(matches!(
            s.pending.prepare().await,
            PendingOperationResult::Drop
        ));
    }

    #[tokio::test]
    async fn prepare_skips_origin_lookup_for_messages_dropped_by_preflight() {
        // Pins the order: the lookup runs after the contract and gas checks,
        // so messages they reject cost no origin RPCs.
        let blocked = H256::random();
        let mut s = pending_with_origin_check(Some(blocked), blocked, 1, 0, true).await;
        s.pending
            .store_to_cache(
                "arbitrum",
                "is_contract",
                &s.pending.message.recipient,
                &false,
            )
            .await;
        assert!(matches!(
            s.pending.prepare().await,
            PendingOperationResult::Drop
        ));
        assert_eq!(s.lookups(), 0);
    }

    #[tokio::test]
    async fn prepare_waits_once_for_a_missing_dispatch_hash() {
        let mut s = pending_with_origin_check(None, H256::random(), 2, 1, false).await;
        assert!(matches!(
            s.pending.prepare().await,
            PendingOperationResult::Reprepare(ReprepareReason::ErrorFetchingOriginTxSender)
        ));
        assert!(s.pending.next_attempt_after.is_some());
        s.pending.next_attempt_after = None;
        // Still no hash: nothing to check, so relay rather than wait again.
        assert!(matches!(
            s.pending.prepare().await,
            PendingOperationResult::Success
        ));
        assert_eq!(s.pending.num_retries, 0);
        assert_eq!(s.lookups(), 0);
    }

    #[tracing_test::traced_test]
    #[tokio::test]
    async fn prepare_retries_failed_origin_lookups_then_gives_up_with_cooldown() {
        let max = super::ORIGIN_LOOKUP_MAX_FAILURES;
        // `None` makes every lookup a transport error.
        let mut s =
            pending_with_origin_check(None, H256::random(), max as usize + 2, 3, true).await;

        for attempt in 1..max {
            assert!(matches!(
                s.pending.prepare().await,
                PendingOperationResult::Reprepare(ReprepareReason::ErrorFetchingOriginTxSender)
            ));
            // Fail closed with backoff, without spending the retry budget.
            assert_eq!(s.pending.num_retries, 0);
            assert!(s.pending.next_attempt_after.is_some(), "attempt {attempt}");
            s.pending.next_attempt_after = None;
        }

        // The last failure gives up and prepare carries on past the check.
        assert!(matches!(
            s.pending.prepare().await,
            PendingOperationResult::Success
        ));
        assert!(logs_contain("relaying without the origin sender check"));
        assert_eq!(s.lookups(), max as usize);

        // During the cooldown, prepares don't hit the failing RPC.
        s.pending.submitted = false;
        assert!(matches!(
            s.pending.prepare().await,
            PendingOperationResult::Success
        ));
        assert_eq!(s.lookups(), max as usize);

        // After it, nothing was cached: the lookup runs again (and, still
        // failing, gives up again straight away).
        s.pending.origin_lookup_skip_until = Some(Instant::now());
        s.pending.submitted = false;
        assert!(matches!(
            s.pending.prepare().await,
            PendingOperationResult::Success
        ));
        assert_eq!(s.lookups(), max as usize + 1);
    }

    #[tokio::test]
    async fn prepare_still_checks_cached_signers_during_the_give_up_pause() {
        let blocked = H256::random();
        let mut s = pending_with_origin_check(None, blocked, 1, 0, true).await;
        s.pending.origin_lookup_skip_until = Instant::now().checked_add(Duration::from_secs(60));
        s.denylist
            .cache_origin_signers_for_test(s.pending.message.id(), vec![blocked])
            .await;
        assert!(matches!(
            s.pending.prepare().await,
            PendingOperationResult::Drop
        ));
        assert_eq!(s.lookups(), 0, "no RPC during the pause");
    }

    #[tokio::test]
    async fn prepare_drops_fail_fast_ops_without_a_hash_after_their_budget() {
        let mut s = pending_with_origin_check(None, H256::random(), 1, 0, false).await;
        s.pending.fail_fast = true;
        s.pending.max_retries = 1;
        assert!(matches!(
            s.pending.prepare().await,
            PendingOperationResult::Drop
        ));
    }

    #[tokio::test]
    async fn prepare_origin_lookup_error_drops_fail_fast_ops_after_their_budget() {
        let mut s = pending_with_origin_check(None, H256::random(), 1, 0, true).await;
        s.pending.fail_fast = true;
        s.pending.max_retries = 1;
        assert!(matches!(
            s.pending.prepare().await,
            PendingOperationResult::Drop
        ));
        assert_eq!(s.pending.num_retries, 1);
    }

    #[tokio::test]
    async fn contract_status_error_reprepares_and_does_not_cache() {
        let calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let provider_calls = calls.clone();
        let mut mailbox = contract_test_mailbox();
        mailbox.expect__provider().times(2).returning(move || {
            Box::new(ContractProvider {
                result: None,
                calls: provider_calls.clone(),
            })
        });
        let (_dir, mut pending) = pending_with_mailbox(mailbox, None);
        for _ in 0..2 {
            assert!(matches!(
                pending.is_recipient_contract().await,
                Err(PendingOperationResult::Reprepare(
                    ReprepareReason::ErrorCheckingIfRecipientIsContract
                ))
            ));
        }
        assert_eq!(calls.load(std::sync::atomic::Ordering::SeqCst), 2);
        assert_eq!(pending.num_retries, 2);
    }

    #[tokio::test]
    async fn prepare_retains_metadata_on_success_and_clears_it_above_gas_limit() {
        for max_gas in [None, Some(U256::one())] {
            let mut mailbox = contract_test_mailbox();
            mailbox.expect__provider().times(0);
            mailbox
                .expect__delivered()
                .times(1)
                .returning(|_| Ok(false));
            mailbox
                .expect_process_estimate_costs()
                .times(1)
                .withf(|_, metadata| metadata == vec![7; 1291].as_slice())
                .returning(|_, _| {
                    Ok(TxCostEstimate {
                        gas_limit: U256::from(100),
                        gas_price: FixedPointNumber::zero(),
                        l2_gas_limit: None,
                    })
                });
            let (_dir, mut pending) = pending_with_mailbox(mailbox, max_gas);
            pending
                .store_to_cache("arbitrum", "is_contract", &pending.message.recipient, &true)
                .await;
            pending.metadata = Some(Metadata::new(vec![7; 1291]));
            let original_buffer = pending.metadata.as_ref().unwrap().as_ptr();
            let result = pending.prepare().await;
            if max_gas.is_some() {
                assert!(matches!(
                    result,
                    PendingOperationResult::Reprepare(ReprepareReason::ExceedsMaxGasLimit)
                ));
                assert!(pending.metadata.is_none());
                assert!(pending.submission_data.is_none());
            } else {
                assert!(matches!(result, PendingOperationResult::Success));
                assert_eq!(pending.metadata.as_ref().unwrap().as_ptr(), original_buffer);
                let submission = pending.submission_data.as_ref().unwrap();
                assert_eq!(
                    submission.metadata.as_ref(),
                    pending.metadata.as_ref().unwrap().as_ref()
                );
                assert_ne!(submission.metadata.as_ptr(), original_buffer);
                assert_eq!(submission.gas_limit, U256::from(100));
            }
        }
    }

    #[tokio::test]
    async fn newly_built_metadata_preserves_success_reveal_and_failure_behavior() {
        use crate::test_utils::{
            mock_base_builder::build_mock_base_builder, mock_ism::MockInterchainSecurityModule,
        };
        for outcome in ["success", "ICA: Invalid Reveal", "simulation failed"] {
            let mut mailbox = contract_test_mailbox();
            mailbox.expect__provider().times(0);
            mailbox
                .expect__delivered()
                .times(1)
                .returning(|_| Ok(false));
            mailbox
                .expect__recipient_ism()
                .times(1)
                .returning(|_| Ok(H256::zero()));
            mailbox
                .expect_process_estimate_costs()
                .times(1)
                .withf(|_, metadata| metadata.is_empty())
                .returning(move |_, _| {
                    if outcome == "success" {
                        Ok(TxCostEstimate {
                            gas_limit: U256::from(100),
                            gas_price: FixedPointNumber::zero(),
                            l2_gas_limit: None,
                        })
                    } else {
                        Err(ChainCommunicationError::from_other_str(outcome))
                    }
                });
            let (_dir, mut pending) = pending_with_mailbox(mailbox, None);
            let domain = HyperlaneDomain::Known(KnownHyperlaneDomain::Arbitrum);
            let base = build_mock_base_builder(domain.clone(), domain.clone());
            base.responses.push_build_ism_response(
                H256::zero(),
                Ok(Box::new(MockInterchainSecurityModule::new(
                    H256::zero(),
                    domain,
                    ModuleType::Null,
                ))),
            );
            Arc::get_mut(&mut pending.ctx).unwrap().metadata_builder = Arc::new(base);
            pending
                .store_to_cache("arbitrum", "is_contract", &pending.message.recipient, &true)
                .await;
            assert!(pending.metadata.is_none());
            let result = pending.prepare().await;
            match outcome {
                "success" => {
                    assert!(matches!(result, PendingOperationResult::Success));
                    assert!(pending.metadata.as_ref().unwrap().is_empty());
                    assert!(pending
                        .submission_data
                        .as_ref()
                        .unwrap()
                        .metadata
                        .is_empty());
                }
                "ICA: Invalid Reveal" => {
                    assert!(matches!(result, PendingOperationResult::Reprepare(_)));
                    assert!(pending.metadata.as_ref().unwrap().is_empty());
                    assert!(pending.submission_data.is_none());
                    assert_eq!(pending.ica_reveal_attempts, 1);
                    assert_eq!(pending.num_retries, 0);
                }
                _ => {
                    assert!(matches!(
                        result,
                        PendingOperationResult::Reprepare(ReprepareReason::ErrorEstimatingGas)
                    ));
                    assert!(pending.metadata.is_none());
                    assert!(pending.submission_data.is_none());
                    assert_eq!(pending.num_retries, 1);
                }
            }
        }
    }

    #[tokio::test]
    async fn classic_submit_borrows_metadata_and_preserves_outcomes() {
        for outcome in ["success", "process failure", "dry-run failure"] {
            let metadata = Metadata::new(vec![7; 1291]);
            let original_pointer = metadata.as_ptr() as usize;
            let mut sequence = mockall::Sequence::new();
            let mut mailbox = contract_test_mailbox();
            mailbox
                .expect_process_estimate_costs()
                .once()
                .in_sequence(&mut sequence)
                .withf(|_, metadata| metadata == [9; 32])
                .returning(move |_, _| {
                    if outcome == "dry-run failure" {
                        Err(ChainCommunicationError::from_other_str(outcome))
                    } else {
                        Ok(TxCostEstimate {
                            gas_limit: U256::from(200),
                            gas_price: FixedPointNumber::zero(),
                            l2_gas_limit: None,
                        })
                    }
                });
            if outcome == "dry-run failure" {
                mailbox.expect_process().times(0);
            } else {
                mailbox
                    .expect_process()
                    .once()
                    .in_sequence(&mut sequence)
                    .withf(move |_, metadata, gas| {
                        metadata.as_ptr() as usize == original_pointer
                            && metadata == [7; 1291]
                            && *gas == Some(U256::from(100))
                    })
                    .returning(move |_, _, _| {
                        if outcome == "process failure" {
                            Err(ChainCommunicationError::from_other_str(outcome))
                        } else {
                            Ok(TxOutcome {
                                transaction_id: H512::zero(),
                                executed: true,
                                gas_used: U256::from(50),
                                gas_price: FixedPointNumber::zero(),
                            })
                        }
                    });
            }
            let (_dir, mut pending) = pending_with_mailbox(mailbox, None);
            pending.metadata = Some(Metadata::new(vec![9; 32]));
            pending.submission_data = Some(Box::new(MessageSubmissionData {
                metadata,
                gas_limit: U256::from(100),
            }));
            let result = pending.submit().await;
            assert_eq!(
                pending.submission_data.as_ref().unwrap().metadata.as_ptr() as usize,
                original_pointer
            );
            match outcome {
                "success" => {
                    assert!(matches!(
                        result,
                        PendingOperationResult::Confirm(ConfirmReason::SubmittedBySelf)
                    ));
                    assert!(pending.metadata.is_some());
                    assert!(pending.submission_outcome.is_some());
                    assert_eq!(pending.num_retries, 0);
                }
                "process failure" => {
                    assert!(matches!(
                        result,
                        PendingOperationResult::Reprepare(ReprepareReason::ErrorSubmitting)
                    ));
                    assert!(pending.metadata.is_none());
                    assert!(pending.submission_outcome.is_none());
                    assert_eq!(pending.num_retries, 1);
                }
                _ => {
                    assert!(matches!(
                        result,
                        PendingOperationResult::Reprepare(ReprepareReason::ErrorEstimatingGas)
                    ));
                    assert!(pending.metadata.is_none());
                    assert!(pending.submission_outcome.is_none());
                    assert_eq!(pending.num_retries, 1);
                }
            }
        }
    }

    #[tokio::test]
    async fn classic_submit_already_submitted_needs_no_prepared_state() {
        let (_dir, mut pending) = pending_with_mailbox(contract_test_mailbox(), None);
        pending.submitted = true;
        assert!(matches!(
            pending.submit().await,
            PendingOperationResult::Success
        ));
    }

    #[tokio::test]
    async fn pending_metric_follows_queue_status() {
        use PendingOperationStatus::{Confirm, ReadyToSubmit, Retry};

        let (_dir, mut pending) = pending_with_mailbox(contract_test_mailbox(), None);
        pending.set_pending_tracking(false);
        pending.first_seen = UNIX_EPOCH + Duration::from_secs(1_700_000_000);
        pending.set_pending_tracking(true);
        let metrics = &pending.ctx.metrics;
        let labels = [
            "Unknown",
            metrics.origin.as_str(),
            metrics.destination.as_str(),
        ];
        let active = metrics.pending_message_active.with_label_values(&labels);
        let oldest = metrics
            .pending_message_oldest_timestamp_seconds
            .with_label_values(&labels);
        assert_eq!(active.get(), 1);
        assert_eq!(oldest.get(), 1_700_000_000);

        for reason in [
            ConfirmReason::SubmittedBySelf,
            ConfirmReason::AlreadySubmitted,
        ] {
            pending.set_status(Confirm(reason.clone()));
            pending.set_status(Confirm(reason));
            assert_eq!(active.get(), 0);
            assert_eq!(oldest.get(), 0);

            for status in [
                Retry(ReprepareReason::RevertedOrReorged),
                Retry(ReprepareReason::ErrorSubmitting),
                ReadyToSubmit,
            ] {
                pending.set_status(status);
                assert_eq!(active.get(), 1);
                assert_eq!(oldest.get(), 1_700_000_000);
            }
        }

        pending.set_status(Confirm(ConfirmReason::SubmittedBySelf));
        assert!(pending.reset_attempts());
        assert_eq!(active.get(), 1);
        assert_eq!(oldest.get(), 1_700_000_000);
        drop(pending);
        assert_eq!(active.get(), 0);
        assert_eq!(oldest.get(), 0);
    }

    #[tokio::test]
    async fn confirmation_errors_resume_pending_metrics_through_backoff() {
        for db_failure in [false, true] {
            let mut mailbox = contract_test_mailbox();
            mailbox.expect__delivered().returning(move |_| {
                if db_failure {
                    Ok(true)
                } else {
                    Err(ChainCommunicationError::from_other_str("RPC unavailable"))
                }
            });
            let (_dir, mut pending) = pending_with_mailbox(mailbox, None);
            pending.first_seen = UNIX_EPOCH + Duration::from_secs(1_700_000_000);
            let status = PendingOperationStatus::Confirm(ConfirmReason::SubmittedBySelf);
            pending.set_status(status.clone());
            if db_failure {
                let mut db = MockDb::new();
                db.expect_store_processed_by_nonce()
                    .returning(|_, _| Err(DbError::Other("DB unavailable".to_owned())));
                db.expect_store_pending_message_retry_state_by_message_id()
                    .returning(|_, _| Ok(()));
                Arc::get_mut(&mut pending.ctx)
                    .expect("unique test context")
                    .origin_db = Arc::new(db);
            }
            let metrics = &pending.ctx.metrics;
            let labels = [
                "Unknown",
                metrics.origin.as_str(),
                metrics.destination.as_str(),
            ];
            let active = metrics.pending_message_active.with_label_values(&labels);
            let oldest = metrics
                .pending_message_oldest_timestamp_seconds
                .with_label_values(&labels);
            assert_eq!(active.get(), 0);

            for retries in 1..=2 {
                // Expire the prior backoff without sleeping.
                pending.next_attempt_after = None;
                assert!(matches!(
                    pending.confirm().await,
                    PendingOperationResult::NotReady
                ));
                assert_eq!(pending.status(), status);
                assert_eq!(pending.get_retries(), retries);
                assert!(pending.next_attempt_after().unwrap() > Instant::now());
                assert_eq!(active.get(), 1);
                assert_eq!(oldest.get(), 1_700_000_000);
                // Waiting out that backoff must keep both gauges active.
                assert!(matches!(
                    pending.confirm().await,
                    PendingOperationResult::NotReady
                ));
                assert_eq!(pending.get_retries(), retries);
                assert_eq!(active.get(), 1);
            }
            drop(pending);
            assert_eq!(active.get(), 0);
            assert_eq!(oldest.get(), 0);
        }
    }

    #[tokio::test]
    async fn restored_confirm_messages_are_pending_during_prepare_backoff() {
        for reconfirm_error in [false, true] {
            let mut mailbox = contract_test_mailbox();
            mailbox.expect__delivered().returning(|_| Ok(true));
            let (_dir, mut pending) = pending_with_mailbox(mailbox, None);
            pending.set_status(PendingOperationStatus::Confirm(
                ConfirmReason::SubmittedBySelf,
            ));
            pending.set_next_attempt_after(Duration::from_secs(60));
            if reconfirm_error {
                pending.on_reconfirm::<String>(None, ConfirmReason::ErrorConfirmingDelivery);
            }
            let message = pending.message.clone();
            let ctx = pending.ctx.clone();
            drop(pending);
            let metrics = &ctx.metrics;
            let labels = [
                "Unknown",
                metrics.origin.as_str(),
                metrics.destination.as_str(),
            ];
            let active = metrics.pending_message_active.with_label_values(&labels);
            let oldest = metrics
                .pending_message_oldest_timestamp_seconds
                .with_label_values(&labels);
            let mut restored = PendingMessage::maybe_from_persisted_retries(
                message,
                ctx,
                None,
                DEFAULT_MAX_MESSAGE_RETRIES,
            )
            .expect("restore confirming message");
            assert_eq!(
                restored.status(),
                PendingOperationStatus::FirstPrepareAttempt
            );
            assert!(restored.next_attempt_after().unwrap() > Instant::now());
            // receive_task re-pushes with the restored status before preparation.
            restored.set_status(restored.status());
            assert!(matches!(
                restored.prepare().await,
                PendingOperationResult::NotReady
            ));
            assert_eq!(active.get(), 1);
            assert!(oldest.get() > 0);

            restored.next_attempt_after = None;
            let result = restored.prepare().await;
            assert!(matches!(
                result,
                PendingOperationResult::Confirm(ConfirmReason::AlreadySubmitted)
            ));
            restored.set_status(PendingOperationStatus::Confirm(
                ConfirmReason::AlreadySubmitted,
            ));
            assert_eq!(active.get(), 0);
            assert_eq!(oldest.get(), 0);
            drop(restored);
            assert_eq!(active.get(), 0);
        }
    }

    #[tokio::test]
    async fn pending_metric_preserves_other_message_references() {
        let (_dir, pending) = pending_with_mailbox(contract_test_mailbox(), None);
        let mut duplicate = PendingMessage::new(
            pending.message.clone(),
            pending.ctx.clone(),
            PendingOperationStatus::Confirm(ConfirmReason::AlreadySubmitted),
            pending.app_context.clone(),
            DEFAULT_MAX_MESSAGE_RETRIES,
        );
        let metrics = &pending.ctx.metrics;
        let active = metrics.pending_message_active.with_label_values(&[
            "Unknown",
            &metrics.origin,
            &metrics.destination,
        ]);
        assert_eq!(active.get(), 1);

        duplicate.set_status(PendingOperationStatus::ReadyToSubmit);
        duplicate.set_status(PendingOperationStatus::Confirm(
            ConfirmReason::SubmittedBySelf,
        ));
        duplicate.set_status(PendingOperationStatus::Confirm(
            ConfirmReason::AlreadySubmitted,
        ));
        drop(duplicate);
        assert_eq!(active.get(), 1);
        drop(pending);
        assert_eq!(active.get(), 0);
    }

    #[tokio::test]
    #[should_panic(expected = "Pending message must be prepared before it can be submitted")]
    async fn classic_submit_requires_prepared_state_before_dry_run() {
        let (_dir, mut pending) = pending_with_mailbox(contract_test_mailbox(), None);
        pending.submit().await;
    }

    #[test]
    fn test_calculate_msg_backoff_does_not_overflow() {
        use super::PendingMessage;
        use std::time::Duration;
        let ten_weeks_from_now = Instant::now()
            + Duration::from_secs(
                chrono::Duration::weeks(10)
                    .num_seconds()
                    .try_into()
                    .unwrap(),
            );

        // this is really an overflow check
        let next_prepare_attempt = PendingMessage::next_attempt_after(
            DEFAULT_MAX_MESSAGE_RETRIES,
            DEFAULT_MAX_MESSAGE_RETRIES,
            None,
        )
        .unwrap();

        // the backoff should be at least 10 weeks into the future
        assert!(next_prepare_attempt.gt(&ten_weeks_from_now));
    }

    #[test]
    fn db_num_retries_are_some_when_not_skipping() {
        let mock_retries = 10;
        let expected_retries = Some(mock_retries);
        let max_retries = DEFAULT_MAX_MESSAGE_RETRIES;

        // retry count is the same, because `max_retries` is `None`
        assert_get_num_retries(mock_retries, expected_retries, max_retries);
    }

    #[test]
    fn db_high_num_retries_are_not_loaded() {
        let mock_retries = u32::MAX;
        let expected_retries = None;
        let max_retries = u32::MAX;

        // retry count is >= than the skipping threshold so it's not loaded
        assert_get_num_retries(mock_retries, expected_retries, max_retries);
    }

    #[test]
    fn db_low_num_retries_are_loaded() {
        let mock_retries = 1;
        let expected_retries = Some(1);
        let max_retries = u32::MAX;

        // retry count is the same, because `max_retries` is `None`
        assert_get_num_retries(mock_retries, expected_retries, max_retries);
    }

    #[test]
    fn test_calculate_msg_backoff_non_decreasing() {
        let mut cumulative = Duration::from_secs(0);
        let mut last_backoff = Duration::from_secs(0);

        // Intentionally only up to 50 because after that we add some randomness that'll cause this test to flake
        for i in 0..=50 {
            let backoff_duration = PendingMessage::calculate_msg_backoff(i, u32::MAX, None, None)
                .unwrap_or(Duration::from_secs(0));
            // Uncomment to show the impact of changes to the backoff duration:

            // println!(
            //     "Retry #{}: cumulative duration from beginning is {}, since last attempt is {}",
            //     i,
            //     duration_fmt(&cumulative),
            //     duration_fmt(&backoff_duration)
            // );
            cumulative += backoff_duration;

            assert!(backoff_duration >= last_backoff);
            last_backoff = backoff_duration;
        }
    }

    #[allow(dead_code)]
    fn duration_fmt(duration: &Duration) -> String {
        let duration_total_secs = duration.as_secs();
        let seconds = duration_total_secs % 60;
        let minutes = (duration_total_secs / 60) % 60;
        let hours = (duration_total_secs / 60) / 60;
        format!("{hours}:{minutes}:{seconds}")
    }

    fn dummy_db_with_retries(retries: u32) -> MockDb {
        let mut db = MockDb::new();
        db.expect_retrieve_pending_message_retry_count_by_message_id()
            .returning(move |_| Ok(Some(retries)));
        db
    }

    fn assert_get_num_retries(mock_retries: u32, expected_retries: Option<u32>, max_retries: u32) {
        let db = dummy_db_with_retries(mock_retries);
        let num_retries = PendingMessage::get_retries_or_skip(&db, &H256::zero(), max_retries);

        assert_eq!(num_retries, expected_retries);
    }

    #[test]
    fn missing_signature_deadlines_restart_with_a_prompt_probe() {
        for retries in [1, 20, DEFAULT_MAX_MESSAGE_RETRIES - 1] {
            assert_eq!(
                PendingMessage::calculate_msg_backoff(
                    retries,
                    DEFAULT_MAX_MESSAGE_RETRIES,
                    None,
                    Some(&ReprepareReason::AwaitingValidatorSignatures),
                ),
                Some(Duration::from_millis(500))
            );
        }
        assert_eq!(
            PendingMessage::calculate_msg_backoff(
                0,
                DEFAULT_MAX_MESSAGE_RETRIES,
                None,
                Some(&ReprepareReason::AwaitingValidatorSignatures),
            ),
            None,
            "the first request has no delay"
        );
    }

    #[test]
    fn signature_retry_window_uses_elapsed_time_not_attempt_count() {
        let (_dir, mut pending) = pending_with_mailbox(contract_test_mailbox(), None);
        pending.num_retries = 50; // Other failures must not consume the signature fast window.
        let start = UNIX_EPOCH + Duration::from_secs(1_000);
        for millis in [0, 500, 1_000, 4_000, 9_500] {
            assert_eq!(
                pending.signature_retry_delay(start + Duration::from_millis(millis)),
                Some(Duration::from_millis(500))
            );
        }
        assert_eq!(
            pending.signature_retry_delay(start + Duration::from_millis(9_900)),
            Some(Duration::from_millis(100))
        );
        for seconds in [1, 2, 3] {
            assert_eq!(
                pending.signature_retry_delay(start + Duration::from_secs(10)),
                Some(Duration::from_secs(seconds))
            );
        }
        assert_eq!(
            pending.signature_retry_delay(start + Duration::from_secs(10)),
            None
        );
        // A backwards clock jump cannot return an already-backed-off message to fast polling.
        assert_eq!(
            pending.signature_retry_delay(start - Duration::from_secs(1)),
            None
        );
        let (_skew_dir, mut skewed) = pending_with_mailbox(contract_test_mailbox(), None);
        assert_eq!(
            skewed.signature_retry_delay(start),
            Some(Duration::from_millis(500))
        );
        assert_eq!(
            skewed.signature_retry_delay(start - Duration::from_secs(1)),
            Some(Duration::from_secs(1))
        );
        assert_eq!(
            skewed.signature_retry_delay(start + Duration::from_secs(1)),
            Some(Duration::from_secs(2))
        );
    }

    #[test]
    fn signature_polls_preserve_existing_retry_budget() {
        let (_dir, mut pending) = pending_with_mailbox(contract_test_mailbox(), None);
        pending.num_retries = DEFAULT_MAX_MESSAGE_RETRIES - 1;
        // Even more polls than the entire normal budget must not exhaust it.
        for _ in 0..DEFAULT_MAX_MESSAGE_RETRIES {
            pending.signature_retry = Some(SignatureRetryState {
                started_at: SystemTime::now(),
                backoff_retries: 0,
            });
            let observation = pending
                .ctx
                .metrics
                .record_metadata_wait(pending.message.id(), None);
            assert!(matches!(
                pending.on_metadata_wait(observation),
                PendingOperationResult::Reprepare(ReprepareReason::AwaitingValidatorSignatures)
            ));
            assert_eq!(pending.num_retries, DEFAULT_MAX_MESSAGE_RETRIES - 1);
        }
        pending.inc_attempts(Some(&ReprepareReason::ErrorBuildingMetadata));
        assert_eq!(pending.num_retries, DEFAULT_MAX_MESSAGE_RETRIES);
        assert!(pending.signature_retry.is_none());
    }

    #[test]
    fn signature_retry_schedule_preserves_normal_retry_lifetime() {
        let (_dir, mut pending) = pending_with_mailbox(contract_test_mailbox(), None);
        let reason = ReprepareReason::AwaitingValidatorSignatures;
        let day = Duration::from_secs(24 * 60 * 60);
        let mut total = Duration::ZERO;
        // Simulate the fast window without sleeping or depending on test runtime.
        for _ in 0..20 {
            pending.signature_retry = Some(SignatureRetryState {
                started_at: SystemTime::now(),
                backoff_retries: 0,
            });
            pending.inc_attempts(Some(&reason));
            let delay = pending
                .next_attempt_after
                .expect("signature poll must have a deadline")
                .duration_since(pending.last_attempted_at);
            assert_eq!(delay, Duration::from_millis(500));
            assert_eq!(pending.num_retries, 0);
            total += delay;
        }
        pending.signature_retry = Some(SignatureRetryState {
            started_at: SystemTime::now() - Duration::from_secs(10),
            backoff_retries: 0,
        });
        for seconds in [1, 2, 3] {
            pending.inc_attempts(Some(&reason));
            let delay = pending
                .next_attempt_after
                .expect("signature ramp must have a deadline")
                .duration_since(pending.last_attempted_at);
            assert_eq!(delay, Duration::from_secs(seconds));
            assert_eq!(pending.num_retries, 0);
            total += delay;
        }
        for retry in 1..=DEFAULT_MAX_MESSAGE_RETRIES {
            pending.inc_attempts(Some(&reason));
            assert_eq!(pending.num_retries, retry);
            let delay = pending
                .next_attempt_after
                .expect("normal retry must have a deadline")
                .duration_since(pending.last_attempted_at);
            if retry == DEFAULT_MAX_MESSAGE_RETRIES {
                assert_eq!(delay, day * 70);
            } else {
                total += delay;
            }
        }
        // Same jitter tolerance as the ordinary retry lifetime test.
        assert!(total > day * 9);
        assert!(total < day * 19);
    }

    #[test]
    fn signature_waits_respect_fail_fast_retry_limit() {
        for max_retries in [1, 3] {
            let (_dir, pending) = pending_with_mailbox(contract_test_mailbox(), None);
            let mut pending = pending.with_fail_fast();
            pending.max_retries = max_retries;
            for retry in 1..=max_retries {
                let observation = pending
                    .ctx
                    .metrics
                    .record_metadata_wait(pending.message.id(), None);
                let result = pending.on_metadata_wait(observation);
                assert_eq!(pending.num_retries, retry);
                assert!(pending.signature_retry.is_none());
                if retry == max_retries {
                    assert!(matches!(result, PendingOperationResult::Drop));
                } else {
                    assert!(matches!(
                        result,
                        PendingOperationResult::Reprepare(
                            ReprepareReason::AwaitingValidatorSignatures
                        )
                    ));
                }
            }
        }
    }

    #[test]
    fn signature_retry_progress_survives_restart_and_manual_reset() {
        let (_dir, mut pending) = pending_with_mailbox(contract_test_mailbox(), None);
        let observation = pending
            .ctx
            .metrics
            .record_metadata_wait(pending.message.id(), None);
        pending.on_metadata_wait(observation);
        let saved =
            PendingMessage::get_retry_state(pending.ctx.origin_db.as_ref(), &pending.message.id())
                .unwrap();
        assert_eq!(saved.retry_delay_millis, Some(500));
        assert_eq!(saved.retry_count, 0);
        let restored = PendingMessage::maybe_from_persisted_retries(
            pending.message.clone(),
            pending.ctx.clone(),
            pending.app_context.clone(),
            pending.max_retries,
        )
        .expect("fast polling progress must survive restart");
        assert_eq!(restored.num_retries, 0);
        assert_eq!(restored.signature_retry, pending.signature_retry);
        pending.signature_retry = None;
        let now = SystemTime::now();
        pending.num_retries = 5;
        assert_eq!(
            pending.signature_retry_delay(now - Duration::from_secs(11)),
            Some(Duration::from_millis(500))
        );
        assert_eq!(
            pending.signature_retry_delay(now),
            Some(Duration::from_secs(1))
        );
        assert_eq!(
            pending.signature_retry_delay(now),
            Some(Duration::from_secs(2))
        );
        pending.persist_retry_state(
            Some(Duration::from_secs(2)),
            Some(ReprepareReason::AwaitingValidatorSignatures),
        );
        let mut restored = PendingMessage::maybe_from_persisted_retries(
            pending.message.clone(),
            pending.ctx.clone(),
            pending.app_context.clone(),
            pending.max_retries,
        )
        .unwrap();
        assert_eq!(restored.signature_retry, pending.signature_retry);
        assert_eq!(restored.num_retries, 5);
        assert_eq!(
            restored.signature_retry_delay(now),
            Some(Duration::from_secs(3))
        );
        restored.inc_attempts(Some(&ReprepareReason::AwaitingValidatorSignatures));
        assert_eq!(restored.num_retries, 6);
        let resumed = PendingMessage::maybe_from_persisted_retries(
            restored.message.clone(),
            restored.ctx.clone(),
            restored.app_context.clone(),
            restored.max_retries,
        )
        .expect("normal retry progress must survive restart");
        assert_eq!(resumed.num_retries, 6);
        assert_eq!(resumed.signature_retry, restored.signature_retry);
        assert!(restored.reset_attempts());
        assert!(restored.signature_retry.is_none());
        assert_eq!(
            restored.signature_retry_delay(now),
            Some(Duration::from_millis(500))
        );
    }

    /// Make sure DEFAULT_MAX_MESSAGE_RETRIES takes around 2 weeks to reach
    /// so that messages doesn't getting dropped earlier than expected
    #[test]
    fn check_default_max_message_retries() {
        let total_backoff_duration: Duration = (0..DEFAULT_MAX_MESSAGE_RETRIES)
            .filter_map(|i| {
                PendingMessage::calculate_msg_backoff(i, DEFAULT_MAX_MESSAGE_RETRIES, None, None)
            })
            .sum();

        // Have a window that is acceptable for "around 2 weeks".
        // The backoff calculation adds random jitter of 0-6 hours for retries 50-65
        // (16 retries), giving up to 96 hours of variance. Use ±5 days tolerance
        // to account for this randomness.
        let max_backoff_duration = chrono::Duration::weeks(2)
            .checked_add(&TimeDelta::days(5))
            .expect("Failed to compute duration")
            .to_std()
            .expect("Failed to convert TimeDelta to Duration");
        let min_backoff_duration = chrono::Duration::weeks(2)
            .checked_sub(&TimeDelta::days(5))
            .expect("Failed to compute duration")
            .to_std()
            .expect("Failed to convert TimeDelta to Duration");

        assert!(total_backoff_duration < max_backoff_duration);
        assert!(total_backoff_duration > min_backoff_duration);
    }

    /// Chainlink's CCIP is known to take upwards of 25mins to
    /// process.
    /// So make sure we have a couple of retries around 25-30min range.
    /// In this test case, we define "couple of retries" = 2
    #[test]
    fn check_ccip_retry() {
        let backoff_durations: Vec<Duration> = (0..DEFAULT_MAX_MESSAGE_RETRIES)
            .filter_map(|i| {
                PendingMessage::calculate_msg_backoff(i, DEFAULT_MAX_MESSAGE_RETRIES, None, None)
            })
            .collect();

        let cumulative_backoff_durations: Vec<Duration> = backoff_durations
            .into_iter()
            .scan(Duration::from_secs(0), |acc, x| {
                *acc += x;
                Some(*acc)
            })
            .collect();

        // 25 mins
        let min_backoff_duration = Duration::from_secs(60 * 25);
        // 30 mins
        let max_backoff_duration = Duration::from_secs(60 * 30);

        let num_retries_in_range = cumulative_backoff_durations
            .into_iter()
            .filter(|d| *d >= min_backoff_duration && *d <= max_backoff_duration)
            .count();

        assert_eq!(num_retries_in_range, 2);
    }

    #[tokio::test]
    async fn check_stored_status() {
        let origin_domain = HyperlaneDomain::Known(hyperlane_core::KnownHyperlaneDomain::Arbitrum);
        let destination_domain =
            HyperlaneDomain::Known(hyperlane_core::KnownHyperlaneDomain::Arbitrum);
        let cache = OptionalCache::new(None);

        let temp_dir = tempfile::tempdir().unwrap();
        let db = DB::from_path(temp_dir.path()).unwrap();
        let base_db = HyperlaneRocksDB::new(&origin_domain, db);

        let message = HyperlaneMessage {
            nonce: 0,
            origin: KnownHyperlaneDomain::Arbitrum as u32,
            destination: KnownHyperlaneDomain::Arbitrum as u32,
            ..Default::default()
        };

        let base_metadata_builder =
            dummy_metadata_builder(&origin_domain, &destination_domain, &base_db, cache.clone());
        let message_context =
            dummy_message_context(Arc::new(base_metadata_builder), &base_db, cache);

        let mut pending_message = PendingMessage::new(
            message.clone(),
            Arc::new(message_context),
            PendingOperationStatus::FirstPrepareAttempt,
            Some(format!("test-{}", 0)),
            2,
        );

        let expected_status = PendingOperationStatus::ReadyToSubmit;
        pending_message.set_status(expected_status.clone());

        let db_status = pending_message
            .ctx
            .origin_db
            .retrieve_status_by_message_id(&pending_message.id())
            .expect("Failed to fetch message status")
            .expect("Message status not found");

        assert_eq!(db_status, expected_status);
    }

    #[tokio::test]
    async fn submit_failure_advances_retry_backoff() {
        let origin_domain = HyperlaneDomain::Known(KnownHyperlaneDomain::Arbitrum);
        let destination_domain = HyperlaneDomain::Known(KnownHyperlaneDomain::Optimism);
        let cache = OptionalCache::new(None);

        let temp_dir = tempfile::tempdir().unwrap();
        let db = DB::from_path(temp_dir.path()).unwrap();
        let base_db = HyperlaneRocksDB::new(&origin_domain, db);
        let base_metadata_builder =
            dummy_metadata_builder(&origin_domain, &destination_domain, &base_db, cache.clone());
        let mut message_context =
            dummy_message_context(Arc::new(base_metadata_builder), &base_db, cache);

        let mut mailbox = MockMailboxContract::new();
        mailbox
            .expect__domain()
            .return_const(destination_domain.clone());
        mailbox.expect_process().once().returning(|_, _, _| {
            Err(ChainCommunicationError::from_other_str(
                "delegated prover unavailable",
            ))
        });
        message_context.destination_mailbox = Arc::new(mailbox);

        let message = HyperlaneMessage {
            origin: origin_domain.id(),
            destination: destination_domain.id(),
            ..Default::default()
        };
        let mut pending_message = PendingMessage::new(
            message,
            Arc::new(message_context),
            PendingOperationStatus::ReadyToSubmit,
            None,
            DEFAULT_MAX_MESSAGE_RETRIES,
        );
        pending_message.submission_data = Some(Box::new(MessageSubmissionData {
            metadata: Metadata::new(vec![]),
            gas_limit: U256::zero(),
        }));

        let result = PendingOperation::submit(&mut pending_message).await;

        assert!(matches!(
            result,
            PendingOperationResult::Reprepare(ReprepareReason::ErrorSubmitting)
        ));
        assert_eq!(pending_message.num_retries, 1);
        assert!(pending_message.next_attempt_after > Some(Instant::now()));
    }

    #[test]
    fn check_debug_print() {
        let origin_domain = HyperlaneDomain::Known(hyperlane_core::KnownHyperlaneDomain::Arbitrum);
        let destination_domain =
            HyperlaneDomain::Known(hyperlane_core::KnownHyperlaneDomain::Arbitrum);
        let cache = OptionalCache::new(None);

        let temp_dir = tempfile::tempdir().unwrap();
        let db = DB::from_path(temp_dir.path()).unwrap();
        let base_db = HyperlaneRocksDB::new(&origin_domain, db);

        let message = HyperlaneMessage {
            nonce: 0,
            origin: KnownHyperlaneDomain::Arbitrum as u32,
            destination: KnownHyperlaneDomain::Arbitrum as u32,
            ..Default::default()
        };

        let base_metadata_builder =
            dummy_metadata_builder(&origin_domain, &destination_domain, &base_db, cache.clone());
        let message_context =
            dummy_message_context(Arc::new(base_metadata_builder), &base_db, cache);

        let pending_message = PendingMessage::new(
            message.clone(),
            Arc::new(message_context),
            PendingOperationStatus::FirstPrepareAttempt,
            Some(format!("test-{}", 0)),
            2,
        );

        let pending_message_debug = format!("{pending_message:?}");
        let expected = r#"PendingMessage { num_retries: 0, since_last_attempt_s: 0, next_attempt_after_s: 0, message_id: 0xaeafdd9f018e66a50d30bb141184d10e57bd956e839f70213c163eb41a3c0d87, status: FirstPrepareAttempt, app_context: Some("test-0") }"#;
        assert_eq!(pending_message_debug, expected);
    }

    #[tokio::test]
    async fn ccip_allowlist_drops_message_without_scheduling_a_retry() {
        let (_dir, mut pending) = pending_with_mailbox(contract_test_mailbox(), None);
        let result = pending.finish_metadata_build(
            Err(MetadataBuildError::CcipReadNotAllowed),
            Instant::now(),
            Instant::now(),
        );
        assert!(matches!(result, Err(PendingOperationResult::Drop)));
        assert_eq!(pending.num_retries, 0);
    }

    #[tokio::test]
    async fn exhausted_parked_signature_retries_are_persisted_without_restarting_polling() {
        for max_retries in [2, DEFAULT_MAX_MESSAGE_RETRIES] {
            let ism = H256::repeat_byte(1);
            let mut mailbox = contract_test_mailbox();
            mailbox
                .expect__recipient_ism()
                .times(2)
                .returning(move |_| Ok(ism));
            let (_dir, mut pending) = pending_with_mailbox(mailbox, None);
            pending.max_retries = max_retries;
            pending.num_retries = max_retries.saturating_sub(1);
            for _ in 0..2 {
                let (sender, result) = oneshot::channel();
                sender
                    .send((
                        Err(MetadataBuildError::RetryLimitReached(max_retries)),
                        Instant::now(),
                    ))
                    .expect("parked result receiver");
                pending.parked_metadata = Some(ParkedMetadataBuild {
                    ism,
                    started_at: Instant::now(),
                    result,
                });

                assert!(matches!(
                    pending.build_metadata(false).await,
                    Err(QueuePrepareResult::Complete(
                        PendingOperationResult::Reprepare(
                            ReprepareReason::AwaitingValidatorSignatures
                        )
                    ))
                ));
                assert!(pending.parked_metadata.is_none());
                assert_eq!(pending.num_retries, max_retries);
                assert!(pending.signature_retry.is_none());
                let state = pending
                    .ctx
                    .origin_db
                    .retrieve_pending_message_retry_state_by_message_id(&pending.message.id())
                    .expect("read durable retry state")
                    .expect("exhausted retry state is persisted");
                assert_eq!(state.retry_count, max_retries);
                assert_eq!(
                    state.reason,
                    Some(ReprepareReason::AwaitingValidatorSignatures)
                );
                assert_eq!(
                    state.retry_delay_millis,
                    Some(10 * 7 * 24 * 60 * 60 * 1_000)
                );
                assert!(state.signature_retry.is_none());
                assert!(!pending.is_ready());
                assert!(PendingMessage::maybe_from_persisted_retries(
                    pending.message.clone(),
                    pending.ctx.clone(),
                    None,
                    max_retries,
                )
                .is_none());
            }
        }
    }

    #[tokio::test]
    async fn a_parked_build_duration_ends_when_the_build_finishes() {
        let ism = H256::repeat_byte(1);
        let mut mailbox = contract_test_mailbox();
        mailbox
            .expect__recipient_ism()
            .times(1)
            .returning(move |_| Ok(ism));
        let (_dir, mut pending) = pending_with_mailbox(mailbox, None);
        let started_at = Instant::now()
            .checked_sub(Duration::from_secs(10))
            .expect("instant ten seconds ago");
        let finished_at = started_at + Duration::from_secs(2);
        let (sender, result) = oneshot::channel();
        sender
            .send((Err(MetadataBuildError::CouldNotFetch), finished_at))
            .expect("parked result receiver");
        pending.parked_metadata = Some(ParkedMetadataBuild {
            ism,
            started_at,
            result,
        });

        assert!(matches!(
            pending.build_metadata(true).await,
            Err(QueuePrepareResult::Complete(
                PendingOperationResult::Reprepare(ReprepareReason::CouldNotFetchMetadata)
            ))
        ));
        let recorded_secs = pending
            .ctx
            .metrics
            .metadata_build_duration
            .with_label_values(&["Unknown", "ethereum", "arbitrum", "failure"])
            .get();
        assert_eq!(recorded_secs, 2.0);
    }

    #[test]
    fn metadata_wait_ends_at_normal_message_retry_limit() {
        let origin_domain = HyperlaneDomain::Known(KnownHyperlaneDomain::Arbitrum);
        let destination_domain = HyperlaneDomain::Known(KnownHyperlaneDomain::Arbitrum);
        let cache = OptionalCache::new(None);
        let temp_dir = tempfile::tempdir().unwrap();
        let db = DB::from_path(temp_dir.path()).unwrap();
        let base_db = HyperlaneRocksDB::new(&origin_domain, db);
        let message = HyperlaneMessage {
            origin: KnownHyperlaneDomain::Arbitrum as u32,
            destination: KnownHyperlaneDomain::Arbitrum as u32,
            ..Default::default()
        };
        let message_id = message.id();
        let app_context = "test-app";
        let base_metadata_builder =
            dummy_metadata_builder(&origin_domain, &destination_domain, &base_db, cache.clone());
        let message_context =
            dummy_message_context(Arc::new(base_metadata_builder), &base_db, cache);
        let mut pending_message = PendingMessage::new(
            message,
            Arc::new(message_context),
            PendingOperationStatus::FirstPrepareAttempt,
            Some(app_context.to_owned()),
            1,
        );
        // Accelerated polls do not consume the normal retry budget.
        pending_message.signature_retry = Some(SignatureRetryState {
            started_at: SystemTime::now() - Duration::from_secs(10),
            backoff_retries: 3,
        });
        let labels = [app_context, "ethereum", "arbitrum"];
        let observation = pending_message
            .ctx
            .metrics
            .record_metadata_wait(message_id, Some(app_context));

        let result = pending_message.on_metadata_wait(observation);

        assert!(matches!(result, PendingOperationResult::Reprepare(_)));
        assert_eq!(
            pending_message
                .ctx
                .metrics
                .metadata_wait_active
                .with_label_values(&labels)
                .get(),
            0
        );
        assert_eq!(
            pending_message
                .ctx
                .metrics
                .metadata_wait_oldest_timestamp_seconds
                .with_label_values(&labels)
                .get(),
            0
        );
        assert_eq!(
            pending_message
                .ctx
                .metrics
                .metadata_wait_event_count
                .with_label_values(&[app_context, "ethereum", "arbitrum", "ended"])
                .get(),
            1
        );
    }

    #[test]
    fn process_success_finishes_metadata_wait_and_deletes_pending_index() {
        let origin_domain = HyperlaneDomain::Known(KnownHyperlaneDomain::Arbitrum);
        let destination_domain = HyperlaneDomain::Known(KnownHyperlaneDomain::Ethereum);
        let cache = OptionalCache::new(None);
        let temp_dir = tempfile::tempdir().unwrap();
        let db = DB::from_path(temp_dir.path()).unwrap();
        let base_db = HyperlaneRocksDB::new(&origin_domain, db);
        let message = HyperlaneMessage {
            nonce: 7,
            origin: origin_domain.id(),
            destination: destination_domain.id(),
            ..Default::default()
        };
        base_db
            .store_message(&message, Default::default())
            .expect("store pending message and index");
        let app_context = "test-app";
        let base_metadata_builder =
            dummy_metadata_builder(&origin_domain, &destination_domain, &base_db, cache.clone());
        let message_context =
            dummy_message_context(Arc::new(base_metadata_builder), &base_db, cache);
        let mut pending_message = PendingMessage::new(
            message.clone(),
            Arc::new(message_context),
            PendingOperationStatus::FirstPrepareAttempt,
            Some(app_context.to_owned()),
            DEFAULT_MAX_MESSAGE_RETRIES,
        );
        pending_message
            .ctx
            .metrics
            .record_metadata_wait(message.id(), Some(app_context));

        pending_message
            .record_message_process_success()
            .expect("commit process success");

        assert_eq!(
            pending_message
                .ctx
                .metrics
                .metadata_wait_active
                .with_label_values(&[app_context, "ethereum", "arbitrum"])
                .get(),
            0
        );
        assert_eq!(
            pending_message
                .ctx
                .metrics
                .metadata_wait_event_count
                .with_label_values(&[app_context, "ethereum", "arbitrum", "recovered"])
                .get(),
            1
        );
        assert_eq!(
            base_db
                .retrieve_pending_message_at_or_after(destination_domain.id(), message.nonce)
                .expect("read pending index"),
            None
        );
        assert_eq!(
            base_db
                .retrieve_processed_by_nonce(&message.nonce)
                .expect("read processed marker"),
            Some(true)
        );
    }
}
