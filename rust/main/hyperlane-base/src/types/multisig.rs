use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::sync::Arc;

use derive_new::new;
use eyre::Result;
use futures::{stream, StreamExt};
use serde::Serialize;
use tokio::{
    sync::Notify,
    time::{sleep, Instant},
};
use tracing::{debug, instrument, warn};

use hyperlane_core::{
    HyperlaneDomain, MultisigSignedCheckpoint, Signable, Signature, SignedCheckpointWithMessageId,
    H160, H256, U256,
};

use crate::{settings::CheckpointSyncerBuildError, CheckpointSyncer, CoreMetrics};

use super::{message_retry_delay, signature_retry_delay};

tokio::task_local! {
    static SIGNATURE_MISS: Arc<Notify>;
}

/// Notify when an independently retried validator first reports a missing checkpoint.
pub async fn with_checkpoint_signature_miss<F>(notify: Arc<Notify>, future: F) -> F::Output
where
    F: Future,
{
    SIGNATURE_MISS.scope(notify, future).await
}

/// Sanitized observations from existing checkpoint reads; no additional I/O.
#[derive(Clone, Debug, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum CheckpointObservation {
    /// Latest advertised index; not a count of verified signatures.
    LatestIndex {
        /// Validator whose storage was queried.
        validator: H160,
        /// Advertised checkpoint index, if available.
        index: Option<u32>,
    },
    /// A checkpoint collection attempt is starting.
    Fetching {
        /// Requested checkpoint index.
        index: u32,
    },
    /// Verified signatures for one index and root, stopping at quorum.
    Signature {
        /// Checkpoint index.
        index: u32,
        /// Signed root.
        root: H256,
        /// Verified signers for this root and each exact checkpoint object location.
        signers: Vec<CheckpointSigner>,
    },
    /// A validator's flag was checked and found absent.
    ReorgNotFound {
        /// Validator whose flag was checked.
        validator: H160,
    },
    /// A validator's storage contained a reorg flag.
    ReorgReported {
        /// Validator whose flag was read.
        validator: H160,
        /// Whether the explicit override applied.
        ignored: bool,
    },
    /// A validator's reorg flag could not be read.
    ReorgCheckFailed {
        /// Validator whose flag read failed.
        validator: H160,
    },
    /// A failed read does not imply that a validator is down.
    Unavailable {
        /// Validator whose checkpoint was unavailable.
        validator: H256,
        /// Requested index, absent during latest-index discovery.
        index: Option<u32>,
        /// Safe classification; never contains storage URLs or raw errors.
        reason: CheckpointUnavailableReason,
    },
}

/// A verified checkpoint signer and its checkpoint object location.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct CheckpointSigner {
    /// Recovered validator address.
    pub validator: H256,
    /// Exact public checkpoint object URL; local storage is `local`.
    pub location: Option<String>,
}

/// Public failure classifications without external error text.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum CheckpointUnavailableReason {
    /// No usable storage was discovered.
    NoStorage,
    /// Checkpoint or latest index was absent.
    Missing,
    /// Reading storage failed.
    FetchError,
    /// Checkpoint had a different index.
    IndexMismatch,
    /// Signature recovery failed.
    InvalidSignature,
    /// Recovered signer did not match the expected validator.
    SignerMismatch,
}

/// Observers must return immediately without blocking checkpoint collection.
pub trait CheckpointObserver: std::fmt::Debug + Send + Sync {
    /// Record an observation from the existing collection attempt.
    fn observe(&self, observation: CheckpointObservation);

    /// Publish known progress when independent signature collection starts waiting.
    fn report_signature_wait(&self) {}
}

/// Ordinary message retry progress when independent signature polling starts.
#[derive(Clone, Copy, Debug)]
pub struct SignaturePollRetry {
    /// Ordinary retries already consumed by the message.
    pub retries: u32,
    /// Configured maximum ordinary message retries.
    pub max_retries: u32,
}

#[derive(Clone, Copy, Debug)]
struct SignaturePolling {
    message_id: Option<H256>,
    retry: Option<SignaturePollRetry>,
}

/// For a particular validator set, fetches signed checkpoints from multiple
/// validators to create MultisigSignedCheckpoints.
#[derive(Clone, Debug, new)]
pub struct MultisigCheckpointSyncer {
    /// The checkpoint syncer for each valid validator signer address
    checkpoint_syncers: HashMap<H160, Arc<dyn CheckpointSyncer>>,
    metrics: Option<(Arc<CoreMetrics>, String)>, // first arg is the metrics, second is the app context
    #[new(default)]
    observer: Option<Arc<dyn CheckpointObserver>>,
    #[new(default)]
    polling: Option<SignaturePolling>,
}

impl MultisigCheckpointSyncer {
    /// Fetch signatures concurrently, optionally restricting message ID and retrying misses.
    pub fn with_signature_polling(
        mut self,
        message_id: Option<H256>,
        retry: Option<SignaturePollRetry>,
    ) -> Self {
        self.polling = Some(SignaturePolling { message_id, retry });
        self
    }

    /// Exclude readers whose positive reorg flags were explicitly ignored for this build.
    pub fn without_readers(mut self, excluded: &[H160]) -> Self {
        for validator in excluded {
            self.checkpoint_syncers.remove(validator);
        }
        self
    }

    /// Read announced-location flags and return readers excluded by the positive flag override.
    /// A read error is logged and leaves the reader eligible.
    pub async fn read_reorg_flags(
        &self,
        validators: &[H256],
        ignore_reorg_reports: bool,
    ) -> Result<Vec<H160>> {
        let mut seen = HashSet::new();
        let mut reads = stream::FuturesUnordered::new();
        for &address in validators {
            let validator = H160::from(address);
            if H256::from(validator) != address {
                self.unavailable(address, None, CheckpointUnavailableReason::SignerMismatch);
                continue;
            }
            if !seen.insert(validator) {
                continue;
            }
            if let Some(reader) = self.checkpoint_syncers.get(&validator) {
                reads.push(async move {
                    (validator, reader.reorg_status_at_announced_location().await)
                });
            } else {
                self.unavailable(address, None, CheckpointUnavailableReason::NoStorage);
            }
        }

        let mut excluded = Vec::new();
        while let Some((validator, status)) = reads.next().await {
            match status {
                Ok(flag) if !flag.exists => {
                    self.observe(CheckpointObservation::ReorgNotFound { validator });
                }
                Ok(flag) => {
                    self.observe(CheckpointObservation::ReorgReported {
                        validator,
                        ignored: ignore_reorg_reports,
                    });
                    if !ignore_reorg_reports {
                        return Err(CheckpointSyncerBuildError::ReorgFlag(flag).into());
                    }
                    warn!(
                        ?validator,
                        "Ignoring reorg report and excluding checkpoint reader"
                    );
                    excluded.push(validator);
                }
                Err(error) => {
                    self.observe(CheckpointObservation::ReorgCheckFailed { validator });
                    warn!(?validator, ?error, "Failed to read checkpoint reorg status");
                }
            }
        }
        Ok(excluded)
    }

    /// Whether the configured readers could supply enough distinct signers.
    pub fn has_quorum_readers(&self, validators: &[H256], threshold: usize) -> bool {
        if threshold == 0 {
            return false;
        }
        let mut seen = HashSet::new();
        validators
            .iter()
            .filter(|&&address| {
                let signer = H160::from(address);
                H256::from(signer) == address
                    && self.checkpoint_syncers.contains_key(&signer)
                    && seen.insert(signer)
            })
            .take(threshold)
            .count()
            == threshold
    }

    /// Attach an observer scoped to this metadata build, not the pooled syncers.
    pub fn with_observer(mut self, observer: Arc<dyn CheckpointObserver>) -> Self {
        self.observer = Some(observer);
        self
    }

    fn observe(&self, observation: CheckpointObservation) {
        if let Some(observer) = &self.observer {
            observer.observe(observation);
        }
    }

    fn unavailable(
        &self,
        validator: H256,
        index: Option<u32>,
        reason: CheckpointUnavailableReason,
    ) {
        self.observe(CheckpointObservation::Unavailable {
            validator,
            index,
            reason,
        });
    }

    /// Gets the latest checkpoint index from each validator's checkpoint syncer.
    /// Returns a vector of the latest indices, in an unspecified order, and does
    /// not contain indices for validators that did not provide a latest index.
    /// Also updates the validator latest checkpoint metrics.
    pub async fn get_validator_latest_checkpoints_and_update_metrics(
        &self,
        validators: &[H256],
        origin: &HyperlaneDomain,
        destination: &HyperlaneDomain,
    ) -> eyre::Result<Vec<(H160, u32)>> {
        // Get the latest_index from each validator's checkpoint syncer.
        // If a validator does not return a latest index, None is recorded so
        // this can be surfaced in the metrics.
        let mut latest_indices: HashMap<H160, Option<u32>> =
            HashMap::with_capacity(validators.len());

        let syncer = validators
            .iter()
            .map(|v| H160::from(*v))
            .filter_map(|v| {
                if let Some(checkpoint_syncer) = self.checkpoint_syncers.get(&v) {
                    Some((v, checkpoint_syncer))
                } else {
                    self.unavailable(v.into(), None, CheckpointUnavailableReason::NoStorage);
                    warn!(validator=%v, "Checkpoint syncer is not provided for validator");
                    None
                }
            })
            .collect::<Vec<_>>();
        let futures = syncer
            .iter()
            .map(
                |(v, checkpoint_syncer)| async move { (v, checkpoint_syncer.latest_index().await) },
            )
            .collect::<Vec<_>>();

        let validator_index_results = futures::stream::iter(futures)
            .buffer_unordered(10)
            .collect::<Vec<_>>()
            .await;

        for (validator, latest_index) in validator_index_results {
            self.observe(CheckpointObservation::LatestIndex {
                validator: *validator,
                index: latest_index.as_ref().ok().copied().flatten(),
            });
            match latest_index {
                Ok(Some(index)) => {
                    tracing::trace!(?validator, ?index, "Validator returned latest index");
                    latest_indices.insert(*validator, Some(index));
                }
                result => {
                    self.unavailable(
                        (*validator).into(),
                        None,
                        if result.is_err() {
                            CheckpointUnavailableReason::FetchError
                        } else {
                            CheckpointUnavailableReason::Missing
                        },
                    );
                    debug!(
                        ?validator,
                        ?result,
                        "Failed to get latest index from validator"
                    );
                    latest_indices.insert(*validator, None);
                }
            }
        }

        if let Some((metrics, app_context)) = &self.metrics {
            metrics
                .validator_metrics
                .set_validator_latest_checkpoints(
                    origin,
                    destination,
                    app_context.clone(),
                    &latest_indices,
                )
                .await?;
        }

        // Filter out any validators that did not return a latest index
        Ok(latest_indices
            .into_iter()
            .filter_map(|(address, index)| index.map(|i| (address, i)))
            .collect())
    }

    /// Attempts to get the latest checkpoint with a quorum of signatures among
    /// validators.
    ///
    /// First iterates through the `latest_index` of each validator's checkpoint
    /// syncer, looking for the highest index that >= `threshold` validators
    /// have returned.
    ///
    /// Attempts to find a quorum of signed checkpoints from that index,
    /// iterating backwards if unsuccessful, until the (optional) index is
    /// reached.
    ///
    /// Note it's possible to not find a quorum.
    #[instrument(err, skip(self))]
    pub async fn fetch_checkpoint_in_range(
        &self,
        validators: &[H256],
        threshold: usize,
        minimum_index: u32,
        maximum_index: u32,
        origin: &HyperlaneDomain,
        destination: &HyperlaneDomain,
    ) -> Result<Option<MultisigSignedCheckpoint>> {
        let mut latest_indices = self
            .get_validator_latest_checkpoints_and_update_metrics(validators, origin, destination)
            .await?;

        debug!(
            ?latest_indices,
            "Fetched latest indices from checkpoint syncers"
        );

        if latest_indices.is_empty() {
            debug!("No validators returned a latest index");
            return Ok(None);
        }

        // Sort in descending order. The n'th index will represent
        // the highest index for which we (supposedly) have (n+1) signed checkpoints
        latest_indices.sort_by(|a, b| b.1.cmp(&a.1));

        if let Some(&(_, highest_quorum_index)) = latest_indices.get(threshold.saturating_sub(1)) {
            // The highest viable checkpoint index is the minimum of the highest index
            // we (supposedly) have a quorum for, and the maximum index for which we can
            // generate a proof.
            let start_index = highest_quorum_index.min(maximum_index);
            if minimum_index > start_index {
                debug!(%start_index, %highest_quorum_index, "Highest quorum index is below the minimum index");
                return Ok(None);
            }

            for index in (minimum_index..=start_index).rev() {
                let checkpoint_res = self
                    .collect_checkpoint(validators, threshold, index, destination, None)
                    .await;
                if let Ok(Some(checkpoint)) = checkpoint_res {
                    return Ok(Some(checkpoint));
                }
            }
        }
        debug!("No checkpoint found in range");
        Ok(None)
    }

    /// Fetches a MultisigSignedCheckpointWithMessageId if there is a quorum.
    /// Validators must reflect the onchain ordering of the set
    /// Returns Ok(None) if there is no quorum.
    pub async fn fetch_checkpoint(
        &self,
        validators: &[H256],
        threshold: usize,
        index: u32,
        destination: &HyperlaneDomain,
    ) -> Result<Option<MultisigSignedCheckpoint>> {
        let retry = self.polling.and_then(|polling| polling.retry);
        self.collect_checkpoint(validators, threshold, index, destination, retry)
            .await
    }

    #[instrument(name = "fetch_checkpoint", err, skip(self, retry))]
    async fn collect_checkpoint(
        &self,
        validators: &[H256],
        threshold: usize,
        index: u32,
        destination: &HyperlaneDomain,
        retry: Option<SignaturePollRetry>,
    ) -> Result<Option<MultisigSignedCheckpoint>> {
        self.observe(CheckpointObservation::Fetching { index });
        // Keeps track of signed validator checkpoints for a particular root.
        // In practice, it's likely that validators will all sign the same root for a
        // particular index, but we'd like to be robust to this not being the case
        let mut signed_checkpoints_per_root: HashMap<
            H256,
            Vec<(usize, SignedCheckpointWithMessageId)>,
        > = HashMap::new();

        // Keep at most threshold * 1.5 requests in flight, capped at ten. Refill
        // completed slots immediately so a slow validator cannot hold up later
        // validators after a fast miss. Returning a quorum drops pending reads.
        let concurrency = (threshold as f64 * 1.5) as usize;
        let concurrency = concurrency.clamp(1, 10);
        let concurrency = self
            .polling
            .map_or(concurrency, |_| validators.len().max(1));
        let mut seen = HashSet::new();
        // Materialize owned futures before constructing the stream so the lazy
        // iterator's borrowed closures do not cross async-trait's Send boundary.
        let requests = validators
            .iter()
            .copied()
            .enumerate()
            .filter_map(|(validator_index, address)| {
                let signer = H160::from(address);
                if self.polling.is_some() && (H256::from(signer) != address || !seen.insert(signer))
                {
                    return None;
                }
                if let Some(syncer) = self.checkpoint_syncers.get(&signer) {
                    Some((validator_index, address, Arc::clone(syncer)))
                } else {
                    self.unavailable(address, Some(index), CheckpointUnavailableReason::NoStorage);
                    debug!(validator=%address, "Checkpoint syncer not found");
                    None
                }
            })
            .map(|(validator_index, address, syncer)| async move {
                let mut first_missing = None;
                let mut fast_backoff_retries = 0;
                let mut retry = retry;
                loop {
                    let checkpoint = syncer.fetch_checkpoint(index).await;
                    let (Some(retry), Ok(None)) = (retry.as_mut(), &checkpoint) else {
                        break (validator_index, address, checkpoint);
                    };
                    let started_at = first_missing.get_or_insert_with(|| {
                        let now = Instant::now();
                        self.unavailable(
                            address,
                            Some(index),
                            CheckpointUnavailableReason::Missing,
                        );
                        if retry.retries < retry.max_retries {
                            if let Some(observer) = &self.observer {
                                observer.report_signature_wait();
                            }
                            let _ = SIGNATURE_MISS.try_with(|notify| notify.notify_one());
                        }
                        now
                    });
                    let delay = if retry.retries < retry.max_retries {
                        signature_retry_delay(started_at.elapsed(), &mut fast_backoff_retries)
                    } else {
                        None
                    };
                    let delay = if let Some(delay) = delay {
                        delay
                    } else {
                        if retry.retries < retry.max_retries {
                            retry.retries = retry.retries.saturating_add(1);
                        }
                        if retry.retries >= retry.max_retries {
                            break (
                                validator_index,
                                address,
                                Err(CheckpointSyncerBuildError::RetryLimitReached(retry.retries)
                                    .into()),
                            );
                        }
                        message_retry_delay(retry.retries, retry.max_retries, None)
                            .expect("ordinary retry count is positive")
                    };
                    sleep(delay).await;
                }
            })
            .collect::<Vec<_>>();
        let mut remaining = requests.len();
        let mut best = 0;
        let mut exhausted = None;
        let mut futures = stream::iter(requests).buffer_unordered(concurrency);
        let message_id = self.polling.and_then(|polling| polling.message_id);

        while retry.is_none() || remaining.saturating_add(best) >= threshold {
            let Some((validator_index, validator, checkpoint)) = futures.next().await else {
                break;
            };
            remaining = remaining.saturating_sub(1);
            // Gracefully ignore an error fetching the checkpoint from a validator's
            // checkpoint syncer, which can happen if the validator has not
            // signed the checkpoint at `index`.
            let signed_checkpoint = match checkpoint {
                Ok(Some(c)) => c,
                Err(error)
                    if matches!(
                        error.downcast_ref::<CheckpointSyncerBuildError>(),
                        Some(CheckpointSyncerBuildError::RetryLimitReached(_))
                    ) =>
                {
                    exhausted = Some(error);
                    continue;
                }
                result => {
                    self.unavailable(
                        validator,
                        Some(index),
                        if result.is_err() {
                            CheckpointUnavailableReason::FetchError
                        } else {
                            CheckpointUnavailableReason::Missing
                        },
                    );
                    debug!(
                        validator = format!("{:#x}", validator),
                        index = index,
                        "Unable to find signed checkpoint"
                    );
                    continue;
                }
            };

            // If the signed checkpoint is for a different index, ignore it
            if signed_checkpoint.value.index != index {
                self.unavailable(
                    validator,
                    Some(index),
                    CheckpointUnavailableReason::IndexMismatch,
                );
                debug!(
                    validator = format!("{:#x}", validator),
                    index = index,
                    checkpoint_index = signed_checkpoint.value.index,
                    "Checkpoint index mismatch"
                );
                continue;
            }
            if message_id.is_some_and(|id| id != signed_checkpoint.value.message_id) {
                continue;
            }

            // Ensure that the signature is actually by the validator
            let signer = match signed_checkpoint.recover() {
                Ok(signer) => signer,
                Err(error) => {
                    self.unavailable(
                        validator,
                        Some(index),
                        CheckpointUnavailableReason::InvalidSignature,
                    );
                    warn!(
                        ?validator,
                        index,
                        ?error,
                        "Unable to recover checkpoint signer"
                    );
                    continue;
                }
            };

            if H256::from(signer) != validator {
                self.unavailable(
                    validator,
                    Some(index),
                    CheckpointUnavailableReason::SignerMismatch,
                );
                debug!(
                    validator = format!("{:#x}", validator),
                    index = index,
                    "Checkpoint signature mismatch"
                );
                continue;
            }

            // Push the signed checkpoint into the hashmap
            let value = signed_checkpoint.value;
            let root = value.root;
            let key = self.polling.map_or(root, |_| value.signing_hash());
            let signed_checkpoints = signed_checkpoints_per_root.entry(key).or_default();
            signed_checkpoints.push((validator_index, signed_checkpoint));

            // Count the number of signatures for this signed checkpoint
            let signature_count = signed_checkpoints.len();
            best = best.max(signature_count);
            if self.observer.is_some() {
                let mut signer_indices = signed_checkpoints
                    .iter()
                    .map(|(validator_index, _)| *validator_index)
                    .collect::<Vec<_>>();
                signer_indices.sort_unstable();
                let signers = signer_indices
                    .into_iter()
                    .map(|validator_index| {
                        let validator = validators[validator_index];
                        CheckpointSigner {
                            validator,
                            location: self
                                .checkpoint_syncers
                                .get(&H160::from(validator))
                                .and_then(|syncer| syncer.checkpoint_location(index)),
                        }
                    })
                    .collect();
                self.observe(CheckpointObservation::Signature {
                    index,
                    root,
                    signers,
                });
            }
            tracing::trace!(
                validator = format!("{:#x}", validator),
                index = index,
                root = format!("{:#x}", root),
                signature_count = signature_count,
                "Found signed checkpoint"
            );

            // If we've hit a quorum, create a MultisigSignedCheckpoint
            if signature_count >= threshold {
                signed_checkpoints.sort_by_key(|(validator_index, _)| *validator_index);
                let mut ordered_signed_checkpoints = signed_checkpoints
                    .iter()
                    .map(|(_, signed_checkpoint)| signed_checkpoint.clone())
                    .collect::<Vec<_>>();
                let mut checkpoint: MultisigSignedCheckpoint =
                    (&mut ordered_signed_checkpoints).try_into()?;

                // Ensure the signatures are in the correct order, padding with empty signatures if necessary
                if destination.is_aleo_protocol() {
                    checkpoint.signatures =
                        self.ensure_validator_ordering(validators, &ordered_signed_checkpoints);
                }

                debug!(checkpoint=?checkpoint, "Fetched multisig checkpoint");
                return Ok(Some(checkpoint));
            }
        }

        if let Some(error) = exhausted {
            return Err(error);
        }
        debug!("No quorum checkpoint found for message");
        Ok(None)
    }

    /// Aleo protocols have an exception where they need the full set of validator to be included in the metadata
    /// This means we pad missing checkpoints with invalid signatures to keep the ordering and positions correct
    fn ensure_validator_ordering(
        &self,
        validators: &[H256],
        signed_checkpoints: &[SignedCheckpointWithMessageId],
    ) -> Vec<Signature> {
        // Pre-compute signer to signature mapping to avoid repeated recover() calls
        let signer_to_signature: HashMap<H256, Signature> = signed_checkpoints
            .iter()
            .filter_map(|sc| {
                sc.recover()
                    .ok()
                    .map(|signer| (H256::from(signer), sc.signature))
            })
            .collect();

        // Pad with non-empty signature
        // This is necessary because Aleos signature recovery expects non-zero signatures
        let padded_signature = Signature {
            r: U256::one(),
            s: U256::one(),
            v: 1,
        };

        validators
            .iter()
            .map(|validator| {
                signer_to_signature
                    .get(validator)
                    .copied()
                    .unwrap_or(padded_signature)
            })
            .collect()
    }
}

#[cfg(test)]
mod test {
    use std::{
        str::FromStr,
        sync::atomic::{AtomicUsize, Ordering},
        time::Duration,
    };

    use aws_config::Region;
    use hyperlane_core::{
        Checkpoint, CheckpointWithMessageId, HyperlaneSignerExt, KnownHyperlaneDomain, ReorgEvent,
        ReorgEventResponse, SignedAnnouncement,
    };
    use hyperlane_ethereum::Signers;

    use super::*;
    use crate::{
        tests::{
            mock_checkpoint_syncer::MockCheckpointSyncer,
            test_validators::{dummy_validators, TestValidator},
        },
        S3Storage,
    };

    #[derive(Debug, Default)]
    struct Observations(std::sync::Mutex<Vec<CheckpointObservation>>);

    impl CheckpointObserver for Observations {
        fn observe(&self, observation: CheckpointObservation) {
            self.0.lock().expect("observation lock").push(observation);
        }
    }

    async fn build_mock_checkpoint_syncs(
        validators: &[TestValidator],
    ) -> HashMap<H160, Arc<dyn CheckpointSyncer + 'static>> {
        let mut syncers: HashMap<_, _> = HashMap::new();
        for validator in validators {
            let signer: Signers = validator
                .private_key
                .parse::<ethers::signers::LocalWallet>()
                .unwrap()
                .into();
            let syncer = MockCheckpointSyncer::new();
            syncer
                .responses
                .latest_index
                .lock()
                .unwrap()
                .push_back(Ok(validator.latest_index));
            let sig = match validator.fetch_checkpoint {
                Some(checkpoint) => Ok(Some(signer.sign(checkpoint).await.unwrap())),
                None => Ok(None),
            };
            syncer
                .responses
                .fetch_checkpoint
                .lock()
                .unwrap()
                .push_back(sig);
            let key = H160::from_str(&validator.public_key).unwrap();
            let val = Arc::new(syncer) as Arc<dyn CheckpointSyncer>;
            syncers.insert(key, val);
        }
        syncers
    }

    #[derive(Debug)]
    struct DelayedCheckpointSyncer {
        delay: Duration,
        latest_index: Option<u32>,
        checkpoint: Option<SignedCheckpointWithMessageId>,
        checkpoint_location: Option<String>,
        activity: Arc<FetchActivity>,
    }

    #[derive(Debug, Default)]
    struct FetchActivity {
        active: AtomicUsize,
        peak: AtomicUsize,
    }

    struct ActiveFetch<'a>(&'a AtomicUsize);

    impl Drop for ActiveFetch<'_> {
        fn drop(&mut self) {
            self.0.fetch_sub(1, Ordering::Relaxed);
        }
    }

    #[async_trait::async_trait]
    impl CheckpointSyncer for DelayedCheckpointSyncer {
        async fn latest_index(&self) -> Result<Option<u32>> {
            Ok(self.latest_index)
        }

        async fn write_latest_index(&self, _: u32) -> Result<()> {
            Ok(())
        }

        async fn fetch_checkpoint(&self, _: u32) -> Result<Option<SignedCheckpointWithMessageId>> {
            let active = self
                .activity
                .active
                .fetch_add(1, Ordering::Relaxed)
                .saturating_add(1);
            self.activity.peak.fetch_max(active, Ordering::Relaxed);
            let _active = ActiveFetch(&self.activity.active);
            tokio::time::sleep(self.delay).await;
            Ok(self.checkpoint.clone())
        }

        async fn write_checkpoint(&self, _: &SignedCheckpointWithMessageId) -> Result<()> {
            Ok(())
        }

        async fn write_metadata(&self, _: &str) -> Result<()> {
            Ok(())
        }

        async fn write_announcement(&self, _: &SignedAnnouncement) -> Result<()> {
            Ok(())
        }

        fn announcement_location(&self) -> String {
            "test".to_string()
        }

        fn checkpoint_location(&self, _index: u32) -> Option<String> {
            self.checkpoint_location.clone()
        }

        async fn write_reorg_status(&self, _: &ReorgEvent) -> Result<()> {
            Ok(())
        }

        async fn reorg_status(&self) -> Result<ReorgEventResponse> {
            Ok(ReorgEventResponse {
                exists: false,
                event: None,
                content: None,
            })
        }
    }

    async fn generate_multisig_signed_checkpoint(
        validators: &[TestValidator],
        checkpoint: CheckpointWithMessageId,
    ) -> MultisigSignedCheckpoint {
        let mut signatures = Vec::new();
        for validator in validators.iter().filter(|v| v.fetch_checkpoint.is_some()) {
            let signer: Signers = validator
                .private_key
                .parse::<ethers::signers::LocalWallet>()
                .unwrap()
                .into();
            let sig = signer.sign(checkpoint).await.unwrap();
            signatures.push(sig.signature);
        }

        MultisigSignedCheckpoint {
            checkpoint,
            signatures,
        }
    }

    #[tokio::test]
    #[ignore]
    #[tracing_test::traced_test]
    async fn test_s3_checkpoint_syncer() {
        let validators = vec![
            (
                "0x4d966438fe9E2B1e7124c87bBB90cB4F0F6C59a1",
                (
                    "hyperlane-mainnet3-arbitrum-validator-0".to_string(),
                    Region::new("us-east-1"),
                ),
            ),
            (
                "0x5450447aeE7B544c462C9352bEF7cAD049B0C2Dc",
                (
                    "zpl-hyperlane-v3-arbitrum".to_string(),
                    Region::new("eu-central-1"),
                ),
            ),
            (
                "0xec68258A7c882AC2Fc46b81Ce80380054fFB4eF2",
                (
                    "dsrv-hyperlane-v3-validator-signatures-validator7-arbitrum".to_string(),
                    Region::new("eu-central-1"),
                ),
            ),
            (
                "0x38C7A4ca1273ead2E867d096aDBCDD0e2AcB21D8",
                (
                    "hyperlane-v3-validator-signatures-everstake-one-arbitrum".to_string(),
                    Region::new("us-east-2"),
                ),
            ),
            (
                "0xb3AC35d3988bCA8C2fFD195b1c6bee18536B317b",
                (
                    "can-outrun-imperial-starships-v3-arbitrum".to_string(),
                    Region::new("eu-west-1"),
                ),
            ),
            (
                "0x14d0B24d3a8F3aAD17DB4b62cBcEC12821c98Cb3",
                (
                    "hyperlane-validator-signatures-bwarelabs-ethereum/arbitrum".to_string(),
                    Region::new("eu-north-1"),
                ),
            ),
            (
                "0xc4b877Dd49ABe9B38EA9184683f9664c0F9FADe3",
                (
                    "arbitrum-validator-signatures/arbitrum".to_string(),
                    Region::new("us-east-1"),
                ),
            ),
        ];

        let syncers = validators
            .iter()
            .map(|(address, (bucket, region))| {
                let syncer = S3Storage::new(bucket.clone(), None, region.clone(), None);
                (
                    H160::from_str(address).unwrap(),
                    Arc::new(syncer) as Arc<dyn CheckpointSyncer>,
                )
            })
            .collect::<HashMap<_, _>>();

        // Create a multisig checkpoint syncer
        let multisig_syncer = MultisigCheckpointSyncer::new(syncers, None);

        let validators = validators
            .iter()
            .map(|(address, _)| {
                let address: H256 = H160::from_str(address).unwrap().into();
                address
            })
            .collect::<Vec<_>>();

        // get the latest checkpoint from each validator
        let mut latest_indices = multisig_syncer
            .get_validator_latest_checkpoints_and_update_metrics(
                validators.as_slice(),
                &HyperlaneDomain::Known(KnownHyperlaneDomain::Arbitrum),
                &HyperlaneDomain::Known(KnownHyperlaneDomain::Arbitrum),
            )
            .await
            .expect("Failed to get_validator_latest_checkpoints_and_update_metrics");
        latest_indices.sort_by(|a, b| b.cmp(a));

        let lowest_index = *latest_indices.last().unwrap();

        let start_time = std::time::Instant::now();

        for threshold in 2..=6 {
            println!("Starting to fetch checkpoints with threshold {threshold}");
            if let Some(&(_, highest_quorum_index)) = latest_indices.get(threshold - 1) {
                let result = multisig_syncer
                    .fetch_checkpoint_in_range(
                        validators.as_slice(),
                        threshold,
                        lowest_index.1,
                        highest_quorum_index,
                        &HyperlaneDomain::Known(KnownHyperlaneDomain::Arbitrum),
                        &HyperlaneDomain::Known(KnownHyperlaneDomain::Arbitrum),
                    )
                    .await;
                assert!(result.is_ok(), "Failed to fetch checkpoint");
            }
        }

        let elapsed = start_time.elapsed();
        println!("Fetched checkpoints in {}ms", elapsed.as_millis());
    }

    #[tokio::test]
    async fn test_get_validator_latest_checkpoints_and_update_metrics() {
        let mut validators = dummy_validators();
        validators[0].latest_index = Some(200);
        validators[1].latest_index = Some(300);
        validators[3].latest_index = Some(500);
        validators[5].latest_index = Some(700);
        validators[6].latest_index = Some(800);

        let syncers = build_mock_checkpoint_syncs(&validators).await;
        let validator_addresses = validators
            .iter()
            .map(|validator| {
                let address: H256 = H160::from_str(&validator.public_key).unwrap().into();
                address
            })
            .collect::<Vec<_>>();

        // Create a multisig checkpoint syncer
        let multisig_syncer = MultisigCheckpointSyncer::new(syncers, None);

        // get the latest checkpoint from each validator
        let latest_indices: HashMap<_, _> = multisig_syncer
            .get_validator_latest_checkpoints_and_update_metrics(
                validator_addresses.as_slice(),
                &HyperlaneDomain::Known(KnownHyperlaneDomain::Arbitrum),
                &HyperlaneDomain::Known(KnownHyperlaneDomain::Arbitrum),
            )
            .await
            .expect("Failed to get_validator_latest_checkpoints_and_update_metrics")
            .into_iter()
            .collect();

        for validator in validators {
            let validator_address = H160::from_str(&validator.public_key).unwrap();
            let validator_latest_index = latest_indices.get(&validator_address).cloned();
            assert_eq!(validator_latest_index, validator.latest_index);
        }
    }

    #[tracing_test::traced_test]
    #[tokio::test]
    async fn test_fetch_checkpoint_in_range_correct_order() {
        let checkpoint = CheckpointWithMessageId {
            checkpoint: Checkpoint {
                mailbox_domain: 100,
                merkle_tree_hook_address: H256::zero(),
                root: H256::zero(),
                index: 1000,
            },
            message_id: H256::zero(),
        };

        let mut validators: Vec<_> = dummy_validators().drain(..).take(5).collect();
        validators[0].latest_index = Some(1010);
        validators[0].fetch_checkpoint = Some(checkpoint);
        validators[1].latest_index = Some(1008);
        validators[2].latest_index = Some(1006);
        validators[3].latest_index = Some(1004);
        validators[3].fetch_checkpoint = Some(checkpoint);
        validators[4].latest_index = Some(1002);
        validators[4].fetch_checkpoint = Some(checkpoint);

        let syncers = build_mock_checkpoint_syncs(&validators).await;
        let validator_addresses = validators
            .iter()
            .map(|validator| {
                let address: H256 = H160::from_str(&validator.public_key).unwrap().into();
                address
            })
            .collect::<Vec<_>>();

        // Create a multisig checkpoint syncer
        let multisig_syncer = MultisigCheckpointSyncer::new(syncers, None);

        let threshold = 3;
        let minimum_index = 990;
        let maximum_index = 1000;
        let result = multisig_syncer
            .fetch_checkpoint_in_range(
                validator_addresses.as_slice(),
                threshold,
                minimum_index,
                maximum_index,
                &HyperlaneDomain::Known(KnownHyperlaneDomain::Arbitrum),
                &HyperlaneDomain::Known(KnownHyperlaneDomain::Arbitrum),
            )
            .await
            .unwrap();

        let expected = Some(generate_multisig_signed_checkpoint(&validators, checkpoint).await);
        assert_eq!(result, expected);
    }

    #[tracing_test::traced_test]
    #[tokio::test]
    async fn test_fetch_checkpoint_correct_order() {
        let checkpoint = CheckpointWithMessageId {
            checkpoint: Checkpoint {
                mailbox_domain: 100,
                merkle_tree_hook_address: H256::zero(),
                root: H256::zero(),
                index: 1000,
            },
            message_id: H256::zero(),
        };

        let mut validators: Vec<_> = dummy_validators().drain(..).take(5).collect();
        validators[0].latest_index = Some(1010);
        validators[0].fetch_checkpoint = Some(checkpoint);
        validators[1].latest_index = Some(1008);
        validators[2].latest_index = Some(1006);
        validators[3].latest_index = Some(1004);
        validators[3].fetch_checkpoint = Some(checkpoint);
        validators[4].latest_index = Some(1002);
        validators[4].fetch_checkpoint = Some(checkpoint);

        let syncers = build_mock_checkpoint_syncs(&validators).await;
        let validator_addresses = validators
            .iter()
            .map(|validator| {
                let address: H256 = H160::from_str(&validator.public_key).unwrap().into();
                address
            })
            .collect::<Vec<_>>();

        // Create a multisig checkpoint syncer
        let multisig_syncer = MultisigCheckpointSyncer::new(syncers, None);

        let threshold = 3;
        let index = 1000;
        let result = multisig_syncer
            .fetch_checkpoint(
                validator_addresses.as_slice(),
                threshold,
                index,
                &HyperlaneDomain::Known(KnownHyperlaneDomain::Arbitrum),
            )
            .await
            .expect("Failed to fetch checkpoint");

        let expected = Some(generate_multisig_signed_checkpoint(&validators, checkpoint).await);
        assert_eq!(result, expected);
    }

    #[tokio::test(start_paused = true)]
    async fn missing_signature_retries_and_cancels_the_slow_read_at_quorum() {
        let checkpoint = CheckpointWithMessageId {
            checkpoint: Checkpoint {
                mailbox_domain: 100,
                merkle_tree_hook_address: H256::zero(),
                root: H256::zero(),
                index: 1000,
            },
            message_id: H256::zero(),
        };
        let validators = dummy_validators();
        let slow_address =
            H160::from_str(&validators[0].public_key).expect("slow validator address is valid");
        let retry_address =
            H160::from_str(&validators[1].public_key).expect("retrying validator address is valid");
        let signer: Signers = validators[1]
            .private_key
            .parse::<ethers::signers::LocalWallet>()
            .expect("retrying validator private key is valid")
            .into();
        let signed = signer
            .sign(checkpoint)
            .await
            .expect("signing the test checkpoint succeeds");
        let retrying = MockCheckpointSyncer::new();
        retrying
            .responses
            .fetch_checkpoint
            .lock()
            .expect("checkpoint response lock is available")
            .extend((0..27).map(|_| Ok(None)).chain([Ok(Some(signed))]));
        let activity = Arc::new(FetchActivity::default());
        let slow = DelayedCheckpointSyncer {
            delay: Duration::from_secs(180),
            latest_index: None,
            checkpoint: None,
            checkpoint_location: None,
            activity: activity.clone(),
        };
        let mut syncers: HashMap<H160, Arc<dyn CheckpointSyncer>> = HashMap::new();
        syncers.insert(slow_address, Arc::new(slow));
        syncers.insert(retry_address, Arc::new(retrying));
        let syncer = MultisigCheckpointSyncer::new(syncers, None).with_signature_polling(
            Some(checkpoint.message_id),
            Some(SignaturePollRetry {
                retries: 0,
                max_retries: 66,
            }),
        );
        let destination = HyperlaneDomain::Known(KnownHyperlaneDomain::Ethereum);
        let validators = [H256::from(slow_address), H256::from(retry_address)];
        let start = Instant::now();
        let fetch = syncer.fetch_checkpoint(&validators, 1, checkpoint.index, &destination);
        let result = tokio::time::timeout(Duration::from_millis(121_010), fetch)
            .await
            .expect("quorum while the other read is pending")
            .expect("checkpoint collection succeeds");
        assert_eq!(
            result
                .expect("collected signatures form a quorum")
                .checkpoint,
            checkpoint
        );
        assert!(start.elapsed() >= Duration::from_secs(121));
        assert_eq!(activity.peak.load(Ordering::Relaxed), 1);
        assert_eq!(activity.active.load(Ordering::Relaxed), 0);
    }

    #[tokio::test(start_paused = true)]
    async fn missing_signature_stops_at_the_ordinary_retry_limit() {
        let address = H160::repeat_byte(1);
        let validators = [address.into()];
        let destination = HyperlaneDomain::Known(KnownHyperlaneDomain::Ethereum);
        for (retries, max_retries, misses, seconds) in
            [(0, 2, 25, 21), (1, 3, 25, 26), (3, 3, 1, 0)]
        {
            let reader = MockCheckpointSyncer::new();
            reader
                .responses
                .fetch_checkpoint
                .lock()
                .expect("checkpoint response lock")
                .extend((0..misses).map(|_| Ok(None)));
            let reader: Arc<dyn CheckpointSyncer> = Arc::new(reader);
            let syncer = MultisigCheckpointSyncer::new(HashMap::from([(address, reader)]), None)
                .with_signature_polling(
                    None,
                    Some(SignaturePollRetry {
                        retries,
                        max_retries,
                    }),
                );
            let start = Instant::now();
            let expected = Duration::from_secs(seconds);
            let error = tokio::time::timeout(
                expected + Duration::from_millis(10),
                syncer.fetch_checkpoint(&validators, 1, 1000, &destination),
            )
            .await
            .expect("the retry ceiling returns promptly")
            .expect_err("missing signature exhausts the budget");
            assert!(start.elapsed() >= expected);
            assert!(matches!(
                error.downcast_ref::<CheckpointSyncerBuildError>(),
                Some(CheckpointSyncerBuildError::RetryLimitReached(count)) if *count == max_retries
            ));
        }
    }

    #[tokio::test(start_paused = true)]
    async fn exhausted_optional_reader_does_not_block_quorum() {
        let checkpoint = CheckpointWithMessageId {
            checkpoint: Checkpoint {
                mailbox_domain: 100,
                merkle_tree_hook_address: H256::zero(),
                root: H256::zero(),
                index: 1000,
            },
            message_id: H256::zero(),
        };
        let validators = dummy_validators();
        let missing = H160::from_str(&validators[0].public_key).expect("valid validator address");
        let signing = H160::from_str(&validators[1].public_key).expect("valid validator address");
        let signer: Signers = validators[1]
            .private_key
            .parse::<ethers::signers::LocalWallet>()
            .expect("valid validator key")
            .into();
        let reader = MockCheckpointSyncer::new();
        reader
            .responses
            .fetch_checkpoint
            .lock()
            .expect("checkpoint response lock")
            .extend((0..24).map(|_| Ok(None)));
        let missing_reader: Arc<dyn CheckpointSyncer> = Arc::new(reader);
        let signing_reader: Arc<dyn CheckpointSyncer> = Arc::new(DelayedCheckpointSyncer {
            delay: Duration::from_secs(18),
            latest_index: None,
            checkpoint: Some(signer.sign(checkpoint).await.expect("signed checkpoint")),
            checkpoint_location: None,
            activity: Arc::default(),
        });
        let syncer = MultisigCheckpointSyncer::new(
            HashMap::from([(missing, missing_reader), (signing, signing_reader)]),
            None,
        )
        .with_signature_polling(
            Some(checkpoint.message_id),
            Some(SignaturePollRetry {
                retries: 0,
                max_retries: 1,
            }),
        );
        let destination = HyperlaneDomain::Known(KnownHyperlaneDomain::Ethereum);
        let validators = [missing.into(), signing.into()];
        let result = tokio::time::timeout(
            Duration::from_secs(19),
            syncer.fetch_checkpoint(&validators, 1, checkpoint.index, &destination),
        )
        .await
        .expect("quorum follows the optional reader exhausting its budget")
        .expect("optional reader exhaustion does not fail the collector")
        .expect("valid signer supplied quorum");
        assert_eq!(result.checkpoint, checkpoint);
    }

    #[tokio::test]
    async fn only_overridden_positive_reorg_flags_exclude_readers() {
        let validator =
            H160::from_str(&dummy_validators()[0].public_key).expect("validator address is valid");
        let reader = MockCheckpointSyncer::new();
        let positive = ReorgEventResponse {
            exists: true,
            event: None,
            content: None,
        };
        reader
            .responses
            .reorg_status
            .lock()
            .expect("reorg response lock is available")
            .extend([
                Err(eyre::eyre!("unreadable flag")),
                Ok(positive.clone()),
                Ok(positive),
            ]);
        let reader: Arc<dyn CheckpointSyncer> = Arc::new(reader);
        let syncer = MultisigCheckpointSyncer::new(HashMap::from([(validator, reader)]), None);
        let validators = [validator.into()];
        assert!(syncer
            .read_reorg_flags(&[H256::zero()], true)
            .await
            .expect("no reader is present to exclude")
            .is_empty());
        assert!(syncer
            .read_reorg_flags(&validators, false)
            .await
            .expect("an unreadable flag leaves the reader eligible")
            .is_empty());
        let error = syncer
            .read_reorg_flags(&validators, false)
            .await
            .expect_err("positive flag veto");
        assert!(matches!(
            error.downcast_ref::<CheckpointSyncerBuildError>(),
            Some(CheckpointSyncerBuildError::ReorgFlag(flag)) if flag.exists
        ));
        let excluded = syncer
            .read_reorg_flags(&validators, true)
            .await
            .expect("override permits exclusion");
        assert_eq!(excluded, [validator]);
        let destination = HyperlaneDomain::Known(KnownHyperlaneDomain::Ethereum);
        let result = syncer
            .without_readers(&excluded)
            .fetch_checkpoint(&validators, 1, 1000, &destination)
            .await
            .expect("signature collection without flagged validator");
        assert!(result.is_none());
    }

    #[tracing_test::traced_test]
    #[tokio::test]
    async fn test_fetch_checkpoint_does_not_wait_for_slow_validator_after_quorum() {
        let checkpoint = CheckpointWithMessageId {
            checkpoint: Checkpoint {
                mailbox_domain: 100,
                merkle_tree_hook_address: H256::zero(),
                root: H256::zero(),
                index: 1000,
            },
            message_id: H256::zero(),
        };

        let mut validators: Vec<_> = dummy_validators().drain(..).take(3).collect();
        for validator in &mut validators {
            validator.latest_index = Some(1000);
            validator.fetch_checkpoint = Some(checkpoint);
        }

        let mut syncers: HashMap<H160, Arc<dyn CheckpointSyncer + 'static>> = HashMap::new();
        for (validator_index, validator) in validators.iter().enumerate() {
            let signer: Signers = validator
                .private_key
                .parse::<ethers::signers::LocalWallet>()
                .unwrap()
                .into();
            let delay = if validator_index == 0 {
                Duration::from_secs(2)
            } else {
                Duration::ZERO
            };
            let signed_checkpoint = signer.sign(checkpoint).await.unwrap();
            let syncer = DelayedCheckpointSyncer {
                delay,
                latest_index: validator.latest_index,
                checkpoint: Some(signed_checkpoint),
                checkpoint_location: Some(format!(
                    "https://validator-{validator_index}.example/checkpoint_1000_with_id.json"
                )),
                activity: Arc::new(FetchActivity::default()),
            };
            let key = H160::from_str(&validator.public_key).unwrap();
            syncers.insert(key, Arc::new(syncer) as Arc<dyn CheckpointSyncer>);
        }

        let validator_addresses = validators
            .iter()
            .map(|validator| {
                let address: H256 = H160::from_str(&validator.public_key).unwrap().into();
                address
            })
            .collect::<Vec<_>>();
        let observations = Arc::new(Observations::default());
        let multisig_syncer =
            MultisigCheckpointSyncer::new(syncers, None).with_observer(observations.clone());

        let start = tokio::time::Instant::now();
        let result = multisig_syncer
            .fetch_checkpoint(
                validator_addresses.as_slice(),
                2,
                1000,
                &HyperlaneDomain::Known(KnownHyperlaneDomain::Ethereum),
            )
            .await
            .expect("Failed to fetch checkpoint")
            .expect("Expected checkpoint");

        assert!(
            start.elapsed() < Duration::from_secs(1),
            "fetch_checkpoint should return after fast quorum"
        );

        let counts = observations
            .0
            .lock()
            .expect("observation lock")
            .iter()
            .filter_map(|event| match event {
                CheckpointObservation::Signature {
                    index,
                    root,
                    signers,
                    ..
                } => Some((*index, *root, signers.len())),
                _ => None,
            })
            .collect::<Vec<_>>();
        assert_eq!(
            counts,
            vec![(1000, checkpoint.root, 1), (1000, checkpoint.root, 2)]
        );
        let signers = observations
            .0
            .lock()
            .expect("observation lock")
            .iter()
            .filter_map(|event| match event {
                CheckpointObservation::Signature { signers, .. } => Some(signers),
                _ => None,
            })
            .last()
            .cloned()
            .expect("signature observation");
        assert_eq!(
            signers,
            vec![
                CheckpointSigner {
                    validator: validator_addresses[1],
                    location: Some(
                        "https://validator-1.example/checkpoint_1000_with_id.json".into(),
                    ),
                },
                CheckpointSigner {
                    validator: validator_addresses[2],
                    location: Some(
                        "https://validator-2.example/checkpoint_1000_with_id.json".into(),
                    ),
                },
            ]
        );
        let expected = generate_multisig_signed_checkpoint(&validators[1..], checkpoint).await;
        assert_eq!(result, expected);
    }

    #[tokio::test]
    async fn malformed_signatures_do_not_abort_a_pending_quorum() {
        let checkpoint = CheckpointWithMessageId {
            checkpoint: Checkpoint {
                mailbox_domain: 100,
                merkle_tree_hook_address: H256::zero(),
                root: H256::zero(),
                index: 1000,
            },
            message_id: H256::zero(),
        };
        let mut validators: Vec<_> = dummy_validators().into_iter().take(3).collect();
        let mut syncers: HashMap<H160, Arc<dyn CheckpointSyncer>> = HashMap::new();
        let mut addresses = Vec::new();
        let activity = Arc::new(FetchActivity::default());
        for (index, validator) in validators.iter_mut().enumerate() {
            validator.fetch_checkpoint = Some(checkpoint);
            let signer: Signers = validator
                .private_key
                .parse::<ethers::signers::LocalWallet>()
                .expect("valid test signer")
                .into();
            let mut signed = signer.sign(checkpoint).await.expect("sign checkpoint");
            if index == 0 {
                signed.signature = Signature {
                    r: U256::zero(),
                    s: U256::zero(),
                    v: 27,
                };
                assert!(signed.recover().is_err());
            }
            let address = H160::from_str(&validator.public_key).expect("valid validator");
            syncers.insert(
                address,
                Arc::new(DelayedCheckpointSyncer {
                    delay: if index == 0 {
                        Duration::ZERO
                    } else {
                        Duration::from_millis(20)
                    },
                    latest_index: None,
                    checkpoint: Some(signed),
                    checkpoint_location: None,
                    activity: activity.clone(),
                }),
            );
            addresses.push(H256::from(address));
        }
        let syncer = MultisigCheckpointSyncer::new(syncers, None);
        let destination = HyperlaneDomain::Known(KnownHyperlaneDomain::Ethereum);
        let expected = generate_multisig_signed_checkpoint(&validators[1..], checkpoint).await;
        assert_eq!(
            syncer
                .fetch_checkpoint(&addresses, 2, 1000, &destination)
                .await
                .expect("invalid signature must not abort quorum"),
            Some(expected)
        );
        assert!(syncer
            .fetch_checkpoint(&addresses, 3, 1000, &destination)
            .await
            .expect("invalid signature is skipped even without quorum")
            .is_none());
        assert_eq!(activity.active.load(Ordering::Relaxed), 0);
    }

    #[tokio::test]
    async fn checkpoint_fetch_refills_bounded_window_before_slow_reads_finish() {
        fn assert_send(_: &impl Send) {}

        let checkpoint = CheckpointWithMessageId {
            checkpoint: Checkpoint {
                mailbox_domain: 100,
                merkle_tree_hook_address: H256::zero(),
                root: H256::zero(),
                index: 1000,
            },
            message_id: H256::zero(),
        };
        let mut validators: Vec<_> = dummy_validators().into_iter().take(5).collect();
        // Threshold two opens three slots. The first never finishes within the
        // test; the second misses. The fourth validator must start without
        // waiting for the first, and completes before the third.
        validators[2].fetch_checkpoint = Some(checkpoint);
        validators[3].fetch_checkpoint = Some(checkpoint);
        let activity = Arc::new(FetchActivity::default());
        let mut syncers: HashMap<H160, Arc<dyn CheckpointSyncer>> = HashMap::new();
        let mut addresses = Vec::new();
        for (index, validator) in validators.iter().enumerate() {
            let signer: Signers = validator
                .private_key
                .parse::<ethers::signers::LocalWallet>()
                .expect("valid test checkpoint")
                .into();
            let signed = match validator.fetch_checkpoint {
                Some(checkpoint) => Some(
                    signer
                        .sign(checkpoint)
                        .await
                        .expect("valid test checkpoint"),
                ),
                None => None,
            };
            let delay = match index {
                0 => Duration::from_secs(60),
                2 => Duration::from_millis(20),
                _ => Duration::ZERO,
            };
            let address = H160::from_str(&validator.public_key).expect("valid test checkpoint");
            syncers.insert(
                address,
                Arc::new(DelayedCheckpointSyncer {
                    delay,
                    latest_index: None,
                    checkpoint: signed,
                    checkpoint_location: None,
                    activity: activity.clone(),
                }),
            );
            addresses.push(H256::from(address));
        }
        let syncer = MultisigCheckpointSyncer::new(syncers, None);
        let destination = HyperlaneDomain::Known(KnownHyperlaneDomain::Ethereum);
        let fetch = syncer.fetch_checkpoint(&addresses, 2, 1000, &destination);
        // Metadata builders use async_trait's Send future; direct awaiting
        // alone does not exercise that executor requirement.
        assert_send(&fetch);
        let result = tokio::time::timeout(Duration::from_secs(1), fetch)
            .await
            .expect("slow first validator must not block later quorum")
            .expect("valid test checkpoint")
            .expect("valid test checkpoint");

        let expected = generate_multisig_signed_checkpoint(&validators[2..4], checkpoint).await;
        assert_eq!(result, expected, "signatures retain validator order");
        assert_eq!(activity.peak.load(Ordering::Relaxed), 3);
        assert_eq!(activity.active.load(Ordering::Relaxed), 0);
    }

    #[tracing_test::traced_test]
    #[tokio::test]
    async fn test_fetch_checkpoint_aleo_protocol_pads_signatures() {
        let checkpoint = CheckpointWithMessageId {
            checkpoint: Checkpoint {
                mailbox_domain: 100,
                merkle_tree_hook_address: H256::zero(),
                root: H256::zero(),
                index: 1000,
            },
            message_id: H256::zero(),
        };

        // Create 5 validators, but only 3 will return checkpoints
        let mut validators: Vec<_> = dummy_validators().drain(..).take(5).collect();
        validators[0].latest_index = Some(1000);
        validators[0].fetch_checkpoint = Some(checkpoint);
        validators[1].latest_index = Some(1000);
        // validator[1] does NOT return a checkpoint
        validators[2].latest_index = Some(1000);
        validators[2].fetch_checkpoint = Some(checkpoint);
        validators[3].latest_index = Some(1000);
        // validator[3] does NOT return a checkpoint
        validators[4].latest_index = Some(1000);
        validators[4].fetch_checkpoint = Some(checkpoint);

        let syncers = build_mock_checkpoint_syncs(&validators).await;
        let validator_addresses = validators
            .iter()
            .map(|validator| {
                let address: H256 = H160::from_str(&validator.public_key).unwrap().into();
                address
            })
            .collect::<Vec<_>>();

        let multisig_syncer = MultisigCheckpointSyncer::new(syncers, None);

        let threshold = 3;
        let index = 1000;

        // Use Aleo as the destination protocol
        let aleo_domain = HyperlaneDomain::Known(KnownHyperlaneDomain::Aleo);

        let result = multisig_syncer
            .fetch_checkpoint(
                validator_addresses.as_slice(),
                threshold,
                index,
                &aleo_domain,
            )
            .await
            .expect("Failed to fetch checkpoint");

        assert!(result.is_some(), "Expected to find a checkpoint");
        let multisig_checkpoint = result.unwrap();

        // The key assertion: signatures length should match validator length
        assert_eq!(
            multisig_checkpoint.signatures.len(),
            validators.len(),
            "For Aleo protocols, signatures length should match validator length"
        );

        let padded_signature = Signature {
            r: U256::one(),
            s: U256::one(),
            v: 1,
        };

        // Verify that empty signatures are inserted at the correct positions
        assert_ne!(multisig_checkpoint.signatures[0], padded_signature);
        assert_eq!(multisig_checkpoint.signatures[1], padded_signature);
        assert_ne!(multisig_checkpoint.signatures[2], padded_signature);
        assert_eq!(multisig_checkpoint.signatures[3], padded_signature);
        assert_ne!(multisig_checkpoint.signatures[4], padded_signature);
    }

    #[tracing_test::traced_test]
    #[tokio::test]
    async fn test_fetch_checkpoint_non_aleo_protocol_no_padding() {
        let checkpoint = CheckpointWithMessageId {
            checkpoint: Checkpoint {
                mailbox_domain: 100,
                merkle_tree_hook_address: H256::zero(),
                root: H256::zero(),
                index: 1000,
            },
            message_id: H256::zero(),
        };

        // Create 5 validators, but only 3 will return checkpoints
        let mut validators: Vec<_> = dummy_validators().drain(..).take(5).collect();
        validators[0].latest_index = Some(1000);
        validators[0].fetch_checkpoint = Some(checkpoint);
        validators[1].latest_index = Some(1000);
        // validator[1] does NOT return a checkpoint
        validators[2].latest_index = Some(1000);
        validators[2].fetch_checkpoint = Some(checkpoint);
        validators[3].latest_index = Some(1000);
        // validator[3] does NOT return a checkpoint
        validators[4].latest_index = Some(1000);
        validators[4].fetch_checkpoint = Some(checkpoint);

        let syncers = build_mock_checkpoint_syncs(&validators).await;
        let validator_addresses = validators
            .iter()
            .map(|validator| {
                let address: H256 = H160::from_str(&validator.public_key).unwrap().into();
                address
            })
            .collect::<Vec<_>>();

        let multisig_syncer = MultisigCheckpointSyncer::new(syncers, None);

        let threshold = 3;
        let index = 1000;

        // Use non-Aleo protocol (e.g., Ethereum)
        let ethereum_domain = HyperlaneDomain::Known(KnownHyperlaneDomain::Ethereum);

        let result = multisig_syncer
            .fetch_checkpoint(
                validator_addresses.as_slice(),
                threshold,
                index,
                &ethereum_domain,
            )
            .await
            .expect("Failed to fetch checkpoint");

        assert!(result.is_some(), "Expected to find a checkpoint");
        let multisig_checkpoint = result.unwrap();

        // For non-Aleo protocols, signatures length should equal threshold (no padding)
        assert_eq!(
            multisig_checkpoint.signatures.len(),
            threshold,
            "For non-Aleo protocols, signatures length should equal threshold"
        );

        let padded_signature = Signature {
            r: U256::one(),
            s: U256::one(),
            v: 1,
        };

        // All signatures should be non-empty
        for sig in &multisig_checkpoint.signatures {
            assert_ne!(*sig, padded_signature);
        }
    }
}
