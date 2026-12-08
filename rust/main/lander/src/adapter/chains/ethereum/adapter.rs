use std::ops::Sub;
use std::{marker::PhantomData, sync::Arc, time::Duration};

use async_trait::async_trait;
use ethers::prelude::{Address, H160};
use ethers::{
    contract::builders::ContractCall, prelude::U64, providers::Middleware,
    types::transaction::eip2718::TypedTransaction,
};
use ethers_core::abi::Function;
use ethers_core::types::Eip1559TransactionRequest;
use eyre::eyre;
use futures_util::{future, stream, StreamExt, TryFutureExt, TryStreamExt};
use tokio::sync::Mutex;
use tracing::{debug, error, info, instrument, warn};
use uuid::Uuid;

use hyperlane_base::{
    db::HyperlaneRocksDB,
    settings::{
        parser::h_eth::{BuildableWithProvider, ConnectionConf},
        ChainConf, RawChainConf,
    },
    CoreMetrics,
};
use hyperlane_core::{
    config::OpSubmissionConfig, ChainCommunicationError, ContractLocator, HyperlaneDomain, H256,
    U256,
};
use hyperlane_ethereum::multicall::BatchCache;
use hyperlane_ethereum::{
    multicall, EthereumReorgPeriod, EvmProviderForLander, LanderProviderBuilder,
};

use crate::adapter::chains::ethereum::metrics::{
    LABEL_BATCHED_TRANSACTION_FAILED, LABEL_BATCHED_TRANSACTION_SUCCESS,
};
use crate::AdaptsChainAction;
use crate::{
    adapter::{core::TxBuildingResult, AdaptsChain, GasLimit},
    dispatcher::{PayloadDb, PostInclusionMetricsSource, TransactionDb},
    payload::{FullPayload, PayloadDetails},
    transaction::{Transaction, TransactionStatus, TransactionUuid, VmSpecificTxData},
    DispatcherMetrics, LanderError,
};

use super::{
    gas_price::GasPrice, metrics::EthereumAdapterMetrics, nonce::NonceManager,
    transaction::Precursor, EthereumTxPrecursor,
};

mod gas_limit_estimator;
mod gas_price;
mod mev_submission;
mod tx_status_checker;

use mev_submission::MevSubmission;

/// Geth's reply when the exact signed transaction is already in its pool.
const ALREADY_KNOWN_ERROR: &str = "already known";

/// Error strings that indicate a nonce conflict or duplicate transaction.
/// Matched case-insensitively against the lowercased error message.
const NONCE_TOO_LOW_ERRORS: [&str; 4] = [
    "nonce too low",
    // Ethermint/CometBFT chains (e.g. ENI) return non-standard errors for nonce conflicts.
    "gas wanted -1, gas fee is insufficient",
    "tx already exists in tx pool cache",
    "tx already exist in the fetch queue",
];
const DEFAULT_MINIMUM_TIME_BETWEEN_RESUBMISSIONS: Duration = Duration::from_secs(1);
const PAYLOAD_STATUS_READ_CONCURRENCY: usize = 16;

pub struct EthereumAdapter {
    pub estimated_block_time: Duration,
    pub domain: HyperlaneDomain,
    pub transaction_overrides: hyperlane_ethereum::TransactionOverrides,
    pub submission_config: OpSubmissionConfig,
    pub provider: Arc<dyn EvmProviderForLander>,
    pub mev_submission: Option<MevSubmission>,
    pub reorg_period: EthereumReorgPeriod,
    pub nonce_manager: NonceManager,
    pub batch_cache: Arc<Mutex<BatchCache>>,
    pub batch_contract_address: H256,
    pub payload_db: Arc<dyn PayloadDb>,
    pub signer: H160,
    pub minimum_time_between_resubmissions: Duration,
    pub metrics: EthereumAdapterMetrics,
}

impl EthereumAdapter {
    pub async fn new(
        conf: ChainConf,
        connection_conf: ConnectionConf,
        _raw_conf: RawChainConf,
        db: Arc<HyperlaneRocksDB>,
        metrics: &CoreMetrics,
        dispatcher_metrics: DispatcherMetrics,
    ) -> eyre::Result<Self> {
        let domain = conf.domain.name();

        let locator = ContractLocator {
            domain: &conf.domain,
            address: H256::zero(),
        };
        let provider = conf
            .build_ethereum(
                &connection_conf,
                &locator,
                metrics,
                LanderProviderBuilder::default(),
            )
            .await?;

        let signer = provider
            .get_signer()
            .ok_or_else(|| eyre!("No signer found in provider for domain {}", domain))?;

        let mev_submission = match &connection_conf.mev_submission {
            Some(config) => {
                let mut protected_conf = connection_conf.clone();
                protected_conf.rpc_connection =
                    hyperlane_ethereum::RpcConnectionConf::HttpFallback {
                        urls: config.rpc_urls.clone(),
                    };
                protected_conf.mev_submission = None;
                let protected_provider = conf
                    .build_ethereum(
                        &protected_conf,
                        &locator,
                        metrics,
                        LanderProviderBuilder {
                            chain_id: Some(provider.get_chain_id().await?),
                        },
                    )
                    .await?;
                Some(MevSubmission {
                    mailbox: conf.addresses.mailbox.into(),
                    policy: config.clone(),
                    provider: protected_provider,
                })
            }
            None => None,
        };

        let metrics = EthereumAdapterMetrics::new(
            conf.domain.clone(),
            dispatcher_metrics.get_batched_transactions(),
            dispatcher_metrics.get_finalized_nonce(domain, &signer.to_string()),
            dispatcher_metrics.get_upper_nonce(domain, &signer.to_string()),
            dispatcher_metrics.get_mismatched_nonce(domain, &signer.to_string()),
            dispatcher_metrics.mev_submissions.clone(),
        );

        let payload_db = db.clone() as Arc<dyn PayloadDb>;

        let reorg_period = EthereumReorgPeriod::try_from(&conf.reorg_period)?;
        let nonce_manager = NonceManager::new(&conf, db, provider.clone(), metrics.clone()).await?;

        let adapter = Self {
            estimated_block_time: conf.estimated_block_time,
            domain: conf.domain.clone(),
            transaction_overrides: connection_conf.transaction_overrides.clone(),
            submission_config: connection_conf.op_submission_config.clone(),
            provider,
            mev_submission,
            reorg_period,
            nonce_manager,
            batch_cache: Default::default(),
            batch_contract_address: connection_conf.batch_contract_address(),
            payload_db,
            signer,
            minimum_time_between_resubmissions: DEFAULT_MINIMUM_TIME_BETWEEN_RESUBMISSIONS,
            metrics,
        };

        Ok(adapter)
    }

    #[cfg(test)]
    async fn calculate_nonce(&self, tx: &Transaction) -> Result<U256, LanderError> {
        self.nonce_manager.calculate_next_nonce(tx).await
    }

    fn check_if_resubmission_makes_sense(
        tx: &Transaction,
        gas_price: &GasPrice,
    ) -> Result<(), LanderError> {
        use TransactionStatus::*;

        let precursor = tx.precursor();
        let tx_gas_price = precursor.extract_gas_price();

        if tx_gas_price == GasPrice::None {
            // If transaction has no gas price set, it is the first submission
            return Ok(());
        }

        if gas_price == &tx_gas_price {
            // Missing receipts put the transaction back in PendingInclusion, even if it
            // was previously accepted by the node. Rebroadcast at the same price so a
            // transaction evicted from the mempool cannot leave a permanent nonce gap.
            info!(
                ?tx,
                "transaction gas price is unchanged; rebroadcasting if still pending"
            );

            return match &tx.status {
                PendingInclusion => Ok(()),
                Dropped(reason) => Err(LanderError::TxDropped(reason.clone())),
                Mempool | Included | Finalized => Err(LanderError::TxAlreadyExists),
            };
        }

        Ok(())
    }

    fn update_tx_nonce(tx: &mut Transaction, nonce: U256) {
        let precursor = tx.precursor_mut();
        precursor.tx.set_nonce(nonce);
        info!(?tx, "updated transaction with nonce");
    }

    fn update_tx_gas_price(tx: &mut Transaction, gas_price: GasPrice) {
        let precursor = tx.precursor_mut();

        if let GasPrice::Eip1559 {
            max_fee,
            max_priority_fee,
        } = gas_price
        {
            // Re-create the whole EIP-1559 transaction request in this case
            let tx = precursor.tx.clone();

            let mut request = Eip1559TransactionRequest::new();
            if let Some(from) = tx.from() {
                request = request.from(*from);
            }
            if let Some(to) = tx.to() {
                request = request.to(to.clone());
            }
            if let Some(data) = tx.data() {
                request = request.data(data.clone());
            }
            if let Some(value) = tx.value() {
                request = request.value(*value);
            }
            if let Some(nonce) = tx.nonce() {
                request = request.nonce(*nonce);
            }
            if let Some(gas_limit) = tx.gas() {
                request = request.gas(*gas_limit);
            }
            if let Some(chain_id) = tx.chain_id() {
                request = request.chain_id(chain_id);
            }
            request = request.max_fee_per_gas(max_fee);
            request = request.max_priority_fee_per_gas(max_priority_fee);

            let eip_1559_tx = TypedTransaction::Eip1559(request);
            precursor.tx = eip_1559_tx.clone();
        }

        match gas_price {
            GasPrice::None => {}
            GasPrice::NonEip1559 { gas_price } => {
                precursor.tx.set_gas_price(gas_price);
            }
            GasPrice::Eip1559 { .. } => {}
        }
        info!(?tx, "updated transaction with gas price");
    }

    fn filter<I: Clone>(items: &[I], indices: Vec<usize>) -> Vec<I> {
        items
            .iter()
            .enumerate()
            .filter(|(index, _)| indices.contains(index))
            .map(|(_, item)| item.clone())
            .collect::<Vec<_>>()
    }

    async fn load_payloads(&self, tx: &Transaction) -> Result<Vec<FullPayload>, LanderError> {
        use itertools::{Either, Itertools};

        // while we are using RocksDB as the payload database, querying payloads by UUID will be
        // a blocking operation which becomes more and more expensive as the number of payloads
        // increases.
        let payload_futures = tx
            .payload_details
            .iter()
            .map(|p| async {
                self.payload_db
                    .retrieve_payload_by_uuid(&p.uuid)
                    .await
                    .map(|payload| (*p.uuid, payload))
            })
            .collect::<Vec<_>>();
        let payloads = future::try_join_all(payload_futures).await?;
        let (payloads, missing_uuids): (Vec<FullPayload>, Vec<Uuid>) = payloads
            .into_iter()
            .partition_map(|(uuid, payload)| match payload {
                Some(payload) => Either::Left(payload),
                None => Either::Right(uuid),
            });

        if !missing_uuids.is_empty() {
            error!(
                ?tx,
                ?missing_uuids,
                "Failed to find payloads in the database for transaction simulation"
            );
            return Err(LanderError::PayloadNotFound);
        }

        Ok(payloads)
    }

    fn create_precursors(&self, payloads: &[FullPayload]) -> Vec<EthereumTxPrecursor> {
        payloads
            .iter()
            .map(|p| EthereumTxPrecursor::from_payload(p, self.signer))
            .collect::<Vec<_>>()
    }

    fn batch_gas_floor(payloads: &[FullPayload]) -> U256 {
        let gas_floor = payloads.iter().fold(U256::zero(), |sum, payload| {
            sum.saturating_add(payload.gas_limit)
        });
        if gas_floor.is_zero() {
            return gas_floor;
        }
        let overhead = U256::from(multicall::MULTICALL_OVERHEAD_PER_CALL)
            .saturating_mul(payloads.len().into());
        gas_floor.saturating_add(overhead)
    }

    fn extract_vm_specific_metrics(tx: &Transaction) -> PostInclusionMetricsSource {
        let mut metrics_source = PostInclusionMetricsSource::default();
        let precursor = tx.precursor().clone();

        if let TypedTransaction::Eip1559(precursor) = &precursor.tx {
            if let Some(max_prio_fee) = precursor.max_priority_fee_per_gas {
                metrics_source.priority_fee = Some(max_prio_fee.as_u64());
            }
            if let Some(max_fee) = precursor.max_fee_per_gas {
                metrics_source.gas_price = Some(max_fee.as_u64());
            }
        } else {
            // for legacy transactions, we can only set the gas price
            if let Some(gas_price) = precursor.tx.gas_price() {
                metrics_source.gas_price = Some(gas_price.as_u64());
            }
        }
        metrics_source.gas_limit = precursor.tx.gas().map(|g| g.as_u64());
        metrics_source
    }

    /// Helper to build a single transaction from a precursor and payload details.
    fn build_single_transaction(
        &self,
        precursor: EthereumTxPrecursor,
        payload_details: Vec<PayloadDetails>,
    ) -> TxBuildingResult {
        use super::transaction::TransactionFactory;
        let transaction = TransactionFactory::build(precursor, payload_details.clone());
        TxBuildingResult {
            payloads: payload_details,
            maybe_tx: Some(transaction),
        }
    }

    /// Helper to build a batched transaction from multiple precursors and payload details.
    async fn build_batched_transaction(
        &self,
        precursors: Vec<(TypedTransaction, Function)>,
        payload_details: Vec<PayloadDetails>,
        gas_floor: U256,
    ) -> Result<Vec<TxBuildingResult>, LanderError> {
        use super::transaction::TransactionFactory;

        // Reject oversized batches here so build_transactions falls back to singles.
        if !gas_floor.is_zero() {
            let gas_floor =
                gas_limit_estimator::apply_gas_estimate_buffer(gas_floor, &self.domain)?;
            gas_limit_estimator::apply_gas_limit_caps(
                self.provider.as_ref(),
                &self.transaction_overrides,
                gas_floor,
                gas_floor,
            )
            .await?;
        }
        let multi_precursor = self
            .provider
            .batch(
                self.batch_cache.clone(),
                self.batch_contract_address,
                precursors,
                self.signer,
            )
            .await
            .map(|(tx, f)| EthereumTxPrecursor::new(tx, f))?;

        let transaction = TransactionFactory::build(multi_precursor, payload_details.clone());

        let tx_building_result = TxBuildingResult {
            payloads: payload_details,
            maybe_tx: Some(transaction),
        };
        Ok(vec![tx_building_result])
    }

    pub fn metrics(&self) -> &EthereumAdapterMetrics {
        &self.metrics
    }

    /// Rebuilds `tx` as the transaction `build_transactions` produces for
    /// `payloads`. The transaction keeps its uuid; its payloads and precursor
    /// are replaced.
    async fn rebuild_with_payloads(
        &self,
        tx: &mut Transaction,
        payloads: &[FullPayload],
    ) -> Result<(), LanderError> {
        // Batch construction only fetches the Multicall code; calldata is encoded locally.
        let tx_building_results = self.build_transactions(payloads).await;
        let [tx_building_result] = tx_building_results.as_slice() else {
            error!(
                ?payloads,
                "Batch rebuild did not produce a single transaction"
            );
            return Err(LanderError::SimulationFailed(vec![
                "Batch rebuild did not produce a single transaction".into(),
            ]));
        };

        let Some(transaction) = tx_building_result.maybe_tx.clone() else {
            error!(
                ?payloads,
                "Failed to build transaction for payloads, transaction was not built"
            );
            return Err(LanderError::SimulationFailed(vec![
                "transaction was not built".to_string(),
            ]));
        };

        info!(rebuilt_transaction = ?transaction, "rebuilt transaction");

        tx.payload_details = transaction.payload_details;
        tx.vm_specific_data = transaction.vm_specific_data;

        info!(?tx, "updated transaction after rebuild");
        Ok(())
    }

    /// Estimates the gas limit of a transaction with a single payload, applying
    /// the gas limit buffer, overrides, caps and the payload's gas floor.
    async fn estimate_single_payload_tx(
        &self,
        tx: &mut Transaction,
        provider: &Arc<dyn EvmProviderForLander>,
        protected: bool,
    ) -> Result<(), LanderError> {
        let unsent = tx.tx_hashes.is_empty();
        let precursor = tx.precursor_mut();
        mev_submission::preflight(
            protected,
            gas_limit_estimator::estimate_gas_limit(
                provider.clone(),
                precursor,
                &self.transaction_overrides,
                &self.domain,
                true,
            )
            .map_err(|err| {
                if let Some(reason) = unprotected_revert_reason(protected, &err) {
                    return reverted_estimate_error(reason);
                }
                match &err {
                    LanderError::ChainCommunicationError(
                        ChainCommunicationError::SimulationFailed(reason),
                    ) if protected
                        && unsent
                        && reason == hyperlane_ethereum::MAILBOX_ALREADY_DELIVERED =>
                    {
                        LanderError::NonRetryableError(reason.clone())
                    }
                    _ => err,
                }
            }),
        )
        .await
    }

    /// Removes the batch members whose own gas estimate reverted and rebuilds
    /// `tx` from the remaining payloads. Returns the remaining payloads with
    /// their already estimated precursors, in batch order.
    ///
    /// The removed payloads leave `tx.payload_details`; the inclusion stage marks
    /// them dropped, so the relayer re-prepares their messages. Members are only
    /// removed before the transaction is first broadcast. If the transaction has
    /// been broadcast, or every member reverted, the whole transaction fails with
    /// a non-retryable error instead.
    async fn exclude_reverted_members(
        &self,
        tx: &mut Transaction,
        payloads: Vec<FullPayload>,
        precursors: Vec<EthereumTxPrecursor>,
        reverted: Vec<(usize, String)>,
    ) -> Result<(Vec<FullPayload>, Vec<EthereumTxPrecursor>), LanderError> {
        if !tx.tx_hashes.is_empty() || reverted.len() >= payloads.len() {
            let reasons = reverted
                .iter()
                .map(|(_, reason)| reason.as_str())
                .collect::<Vec<_>>()
                .join("; ");
            return Err(reverted_estimate_error(&reasons));
        }
        let (remaining, excluded): (Vec<_>, Vec<_>) = payloads
            .into_iter()
            .zip(precursors)
            .enumerate()
            .partition(|(index, _)| !reverted.iter().any(|(reverted, _)| reverted == index));
        warn!(
            ?tx,
            excluded = ?excluded.iter().map(|(_, (payload, _))| &payload.details).collect::<Vec<_>>(),
            ?reverted,
            "Removing batch members whose gas estimate reverted"
        );
        let (payloads, precursors): (Vec<_>, Vec<_>) =
            remaining.into_iter().map(|(_, member)| member).unzip();
        self.rebuild_with_payloads(tx, &payloads).await?;
        Ok((payloads, precursors))
    }
}

/// Returns the revert reason when an unprotected estimate failed because the
/// destination contracts reverted.
///
/// Their state decides whether the call reverts and the message recipient
/// chooses the reason, so the text must not be matched against transient node
/// errors. Protected estimates return `None`: their preflight failures keep
/// deferring instead.
fn unprotected_revert_reason(protected: bool, err: &LanderError) -> Option<&str> {
    match err {
        LanderError::ChainCommunicationError(ChainCommunicationError::SimulationFailed(reason))
            if !protected =>
        {
            Some(reason)
        }
        _ => None,
    }
}

/// A non-retryable error for a reverted estimate. The transaction is dropped
/// instead of being retried in place, and the relayer re-prepares its messages.
fn reverted_estimate_error(reason: &str) -> LanderError {
    LanderError::NonRetryableError(format!("execution reverted: {reason}"))
}

#[async_trait]
impl AdaptsChain for EthereumAdapter {
    async fn estimate_gas_limit(
        &self,
        _payload: &FullPayload,
    ) -> Result<Option<GasLimit>, LanderError> {
        todo!()
    }

    async fn tx_ready_for_resubmission(&self, tx: &Transaction) -> bool {
        let estimated_block_time = self.estimated_block_time();
        let ready_time = estimated_block_time.max(&self.minimum_time_between_resubmissions);

        let Some(last_submission_time) = tx.last_submission_attempt else {
            // If the transaction has never been submitted, it is ready for resubmission
            return true;
        };
        let elapsed = chrono::Utc::now().sub(last_submission_time);
        let elapsed = match elapsed.to_std() {
            Ok(duration) => duration,
            Err(err) => {
                warn!(
                    ?elapsed,
                    ?err,
                    "Failed to convert elapsed time to std::time::Duration, defaulting to considering the tx ready for resubmission"
                );
                return true;
            }
        };
        elapsed > *ready_time
    }

    /// Builds transactions for the given payloads.
    ///
    /// If there is only one payload, it builds a transaction without batching.
    /// If there are multiple payloads, it batches them into a single transaction.
    /// The order of individual calls in the batched transaction is determined
    /// by the order of payloads.
    /// The order should not change since the simulation and estimation of the batched transaction
    /// depend on the order of payloads.
    /// If batching fails, it will fallback to building multiple transactions with a
    /// single payload for each of them.
    async fn build_transactions(&self, payloads: &[FullPayload]) -> Vec<TxBuildingResult> {
        use super::transaction::TransactionFactory;

        info!(?payloads, "building transactions for payloads");

        if payloads.is_empty() {
            error!("No payloads found! Cannot build transactions");
            return vec![];
        }

        let (payload_details, precursors): (
            Vec<PayloadDetails>,
            Vec<(TypedTransaction, Function)>,
        ) = payloads
            .iter()
            .map(|payload| {
                let precursor = EthereumTxPrecursor::from_payload(payload, self.signer);
                (payload.details.clone(), (precursor.tx, precursor.function))
            })
            .unzip();

        if precursors.len() == 1 {
            // If there's only one payload, we can build a single transaction directly
            let (tx, function) = precursors[0].clone();
            let precursor = EthereumTxPrecursor::new(tx, function);
            let results = vec![self.build_single_transaction(precursor, payload_details)];
            info!(
                ?payloads,
                ?results,
                "built transaction for a single payload"
            );
            return results;
        }

        let gas_floor = Self::batch_gas_floor(payloads);
        match self
            .build_batched_transaction(precursors.clone(), payload_details.clone(), gas_floor)
            .await
        {
            Ok(results) => {
                self.metrics().increment_batched_transactions(
                    LABEL_BATCHED_TRANSACTION_SUCCESS,
                    payloads.len() as u64,
                );
                info!(
                    ?payloads,
                    ?results,
                    "built batched transaction for payloads"
                );
                // Batched transaction
                return results;
            }
            Err(err) => {
                self.metrics().increment_batched_transactions(
                    LABEL_BATCHED_TRANSACTION_FAILED,
                    payloads.len() as u64,
                );
                warn!(
                    domain = self.domain.name(),
                    ?err,
                    "Failed to build batch transaction. Fallback to single tx submission"
                );
            }
        }

        let results: Vec<_> = payloads
            .iter()
            .map(|payload| {
                let precursor = EthereumTxPrecursor::from_payload(payload, self.signer);
                self.build_single_transaction(precursor, vec![payload.details.clone()])
            })
            .collect();
        info!(
            ?payloads,
            ?results,
            "built multiple transactions for multiple payloads"
        );
        results
    }

    #[instrument(
        skip_all,
        name = "EthereumAdapter::simulate_tx",
        fields(tx_uuid = ?tx.uuid, tx_status = ?tx.status, payloads = ?tx.payload_details)
    )]
    async fn simulate_tx(&self, tx: &mut Transaction) -> Result<Vec<PayloadDetails>, LanderError> {
        if tx.payload_details.len() == 1 {
            // We assume simulation successful for transaction containing a single payload
            return Ok(vec![]);
        }

        // Batching case, simulate batch

        info!(?tx, "simulating transaction with batching");

        // Load payloads from the database first so that remote call of simulation is not wasted
        let payloads = self.load_payloads(tx).await?;

        let precursor = tx.precursor().clone();

        let provider = self.provider_for_payloads(&payloads)?;
        let (successful, failed) = mev_submission::preflight(
            self.is_protected_provider(provider),
            provider.simulate_batch((precursor.tx, precursor.function)),
        )
        .await?;

        let payloads_successful = Self::filter(&payloads, successful);
        let payloads_details_failed = Self::filter(
            &tx.payload_details,
            failed.iter().map(|(i, _)| *i).collect(),
        );

        info!(
            ?payloads_successful,
            ?payloads_details_failed,
            "successful and failed payloads after simulation"
        );

        if payloads_successful.is_empty() {
            error!(
                ?payloads_successful,
                ?payloads_details_failed,
                ?failed,
                "Failed to build transaction for payloads, no successful payloads after simulation"
            );
            let reasons = failed
                .iter()
                .map(|(_, reason)| reason.to_string())
                .collect::<Vec<_>>();
            return Err(LanderError::SimulationFailed(reasons));
        }

        self.rebuild_with_payloads(tx, &payloads_successful).await?;

        Ok(payloads_details_failed)
    }

    async fn estimate_tx(&self, tx: &mut Transaction) -> Result<(), LanderError> {
        // First submission still needs current estimates, buffers, and caps even
        // when the payload carries a prepared gas floor. Reuse the final limit on retries.
        if tx.submission_attempts > 1 && tx.precursor().tx.gas().is_some() {
            return Ok(());
        }
        let provider = self.submission_provider(tx).await?;
        let protected = self.is_protected_provider(provider);
        if tx.payload_details.len() == 1 {
            // No batching, estimate gas limit for the single payload. A deferred,
            // never-broadcast transaction is estimated again: start from the payload's
            // gas budget, as `from_payload` does, since the stored limit already
            // includes the buffer.
            let payloads = self.load_payloads(tx).await?;
            let gas_floor = payloads.iter().fold(U256::zero(), |sum, payload| {
                sum.saturating_add(payload.gas_limit)
            });
            *tx.precursor_mut().tx.gas_mut() = (!gas_floor.is_zero()).then(|| gas_floor.into());
            return self
                .estimate_single_payload_tx(tx, provider, protected)
                .await;
        }

        // Batching case, estimate batch
        let mut payloads = self.load_payloads(tx).await?;
        let mut precursors = self.create_precursors(&payloads);

        // A member whose own estimate reverted yields its revert reason, so it can
        // be removed from the batch. Any other error fails the whole transaction.
        let payload_estimate_futures = precursors
            .iter_mut()
            .map(|p| async move {
                let estimate = mev_submission::preflight(
                    protected,
                    gas_limit_estimator::estimate_gas_limit(
                        provider.clone(),
                        p,
                        &self.transaction_overrides,
                        &self.domain,
                        false,
                    ),
                )
                .await;
                match estimate {
                    Ok(()) => Ok(None),
                    Err(err) => match unprotected_revert_reason(protected, &err) {
                        Some(reason) => Ok(Some(reason.to_owned())),
                        None => Err(err),
                    },
                }
            })
            .collect::<Vec<_>>();
        let reverted = future::try_join_all(payload_estimate_futures)
            .await?
            .into_iter()
            .enumerate()
            .filter_map(|(index, reason)| reason.map(|reason| (index, reason)))
            .collect::<Vec<_>>();
        if !reverted.is_empty() {
            (payloads, precursors) = self
                .exclude_reverted_members(tx, payloads, precursors, reverted)
                .await?;
            if tx.payload_details.len() == 1 {
                return self
                    .estimate_single_payload_tx(tx, provider, protected)
                    .await;
            }
        }

        let mut multi_precursor = tx.precursor().clone();
        let gas_floor = Self::batch_gas_floor(&payloads);
        *multi_precursor.tx.gas_mut() = None;
        let multi_precursor = (multi_precursor.tx, multi_precursor.function);
        let precursors = precursors
            .into_iter()
            .map(|p| (p.tx, p.function))
            .collect::<Vec<_>>();

        let gas_limit = mev_submission::preflight(
            protected,
            provider.estimate_batch(multi_precursor, precursors),
        )
        .await?;

        // Buffer the total once, rather than adding a flat buffer for every member.
        let gas_limit = if gas_floor.is_zero() {
            gas_limit
        } else {
            gas_limit_estimator::apply_gas_estimate_buffer(gas_limit.max(gas_floor), &self.domain)?
        };
        let gas_limit = mev_submission::preflight(
            protected,
            gas_limit_estimator::apply_gas_limit_caps(
                provider.as_ref(),
                &self.transaction_overrides,
                gas_limit.max(gas_floor),
                gas_floor,
            ),
        )
        .await?;
        tx.precursor_mut().tx.set_gas(gas_limit);

        Ok(())
    }

    async fn submit(&self, tx: &mut Transaction) -> Result<(), LanderError> {
        use super::transaction::Precursor;
        use LanderError::TxAlreadyExists;

        let provider = self.submission_provider(tx).await?;

        // Fee estimation can defer indefinitely. Do not reserve a fresh nonce
        // until it succeeds, or later transactions could queue behind a gap. A
        // transaction whose earlier send failed keeps its nonce while it defers.
        let gas_price = gas_price::estimate_gas_price(
            &self.provider,
            tx.precursor(),
            &self.transaction_overrides,
            &self.domain,
            !tx.tx_hashes.is_empty(),
        )
        .await?;
        let (nonce, nonce_assigned) = self
            .nonce_manager
            .calculate_next_nonce_with_assignment(tx)
            .await?;
        let gas_price_unchanged =
            gas_price != GasPrice::None && tx.precursor().extract_gas_price() == gas_price;

        let protected = self.is_protected_provider(provider);
        let previous_request = protected.then(|| tx.precursor().tx.clone());
        let previous_nonce: Option<U256> = tx.precursor().tx.nonce().map(|n| (*n).into());
        let nonce_changed = previous_nonce != Some(nonce);

        // Update the transaction with nonce before checking if resubmission makes sense
        // This ensures the nonce is stored even if we decide not to resubmit due to gas price limits
        Self::update_tx_nonce(tx, nonce);

        // Existing hashes were signed for the previous nonce, so an unchanged gas price
        // does not mean this nonce has been broadcast. The nonce manager has already
        // persisted the reassigned nonce: skipping this send would leave it unused and
        // stall later transactions, while a duplicate delivery only reverts.
        if nonce_changed {
            info!(
                ?tx,
                ?previous_nonce,
                ?nonce,
                "nonce changed, broadcasting regardless of gas price"
            );
        } else {
            Self::check_if_resubmission_makes_sense(tx, &gas_price)?;
        }

        Self::update_tx_gas_price(tx, gas_price);

        info!(?tx, "submitting transaction");

        let send_result = if let Some(previous_request) = previous_request {
            let signed = match mev_submission::preflight(
                true,
                provider.sign_transaction(&tx.precursor().tx),
            )
            .await
            {
                Ok(signed) => signed,
                Err(err) => {
                    // Signing cannot broadcast. Restore nonce and fees so a failed
                    // attempt cannot pin an unsent transaction above a later cap.
                    tx.precursor_mut().tx = previous_request;
                    // A nonce assigned in this call was never signed for this
                    // transaction. Release it so later transactions do not wait
                    // behind it while this one keeps deferring.
                    if nonce_assigned && nonce_changed {
                        if let Err(release_err) = self.nonce_manager.release_nonce(&tx.uuid).await {
                            warn!(?release_err, ?nonce, "Failed to release unsigned nonce");
                        }
                    }
                    return Err(err);
                }
            };
            // A relay can accept the bytes but lose its response. Keep the exact
            // signed hash so receipt polling can discover inclusion after a timeout.
            let hash = H256::from(ethers::utils::keccak256(&signed)).into();
            if !tx.tx_hashes.contains(&hash) {
                tx.tx_hashes.push(hash);
            }
            let result =
                mev_submission::with_rpc_timeout(true, provider.send_raw_transaction(signed)).await;
            self.metrics
                .increment_mev_submissions(if matches!(result, Ok(Ok(_))) {
                    "success"
                } else {
                    "error"
                });
            match result {
                Ok(result) => result,
                Err(err) => return Err(err),
            }
        } else {
            let precursor = tx.precursor();
            provider.send(&precursor.tx, &precursor.function).await
        };
        let hash = match send_result {
            Ok(hash) => hash,
            Err(e) => {
                warn!(?e, "submitting transaction error");
                if nonce_changed {
                    // Nothing was broadcast for the new nonce. Keep the previous nonce so the
                    // next attempt still treats the nonce as changed and broadcasts it.
                    match previous_nonce {
                        Some(previous_nonce) => {
                            tx.precursor_mut().tx.set_nonce(previous_nonce);
                        }
                        None => clear_nonce(&mut tx.precursor_mut().tx),
                    }
                }
                // Resending identical signed bytes whose hash is already recorded. A
                // failed resend is never a reason to drop the transaction or free its
                // nonce: it was broadcast before and may still land.
                let rebroadcast = !nonce_changed && gas_price_unchanged;
                let err_str = e.to_string().to_lowercase();
                // "already known" only proves an existing hash for a rebroadcast. On a
                // first send it can follow a lost response, with no hash recorded yet.
                let already_exists = NONCE_TOO_LOW_ERRORS.iter().any(|s| err_str.contains(s))
                    || (rebroadcast && err_str.contains(ALREADY_KNOWN_ERROR));
                return if already_exists {
                    Err(TxAlreadyExists)
                } else {
                    let error = LanderError::from(e);
                    if rebroadcast {
                        // Poll recorded hashes after a failed same-nonce rebroadcast.
                        // A changed-nonce failure must keep retrying its reservation
                        // before an older hash can finalize the transaction.
                        Err(LanderError::TxGasCapReached)
                    } else if protected {
                        Err(LanderError::TxSubmissionDeferred)
                    } else {
                        Err(error)
                    }
                };
            }
        };

        // A rebroadcast from a deterministic signer returns an existing hash. Avoid
        // reading its receipt more than once per status scan, while retaining
        // distinct replacement hashes.
        let hash = hash.into();
        if !tx.tx_hashes.contains(&hash) {
            tx.tx_hashes.push(hash);
        }

        info!(?tx, "submitted transaction");

        Ok(())
    }

    async fn get_tx_hash_status(
        &self,
        hash: hyperlane_core::H512,
    ) -> Result<TransactionStatus, LanderError> {
        tx_status_checker::get_tx_hash_status(&self.provider, hash, &self.reorg_period).await
    }

    async fn tx_statuses(
        &self,
        txs: &[Transaction],
    ) -> Vec<Result<TransactionStatus, LanderError>> {
        tx_status_checker::get_tx_statuses(&self.provider, txs, &self.reorg_period).await
    }

    fn tx_status_batch_size(&self) -> usize {
        tx_status_checker::STATUS_READ_BATCH_SIZE
    }

    async fn reverted_payloads(
        &self,
        tx: &Transaction,
    ) -> Result<Vec<PayloadDetails>, LanderError> {
        let payload_details_and_precursors = tx
            .payload_details
            .iter()
            .enumerate()
            .filter_map(|(index, detail)| {
                EthereumTxPrecursor::from_success_criteria(detail, self.signer)
                    .map(|precursor| (index, precursor))
            })
            .collect::<Vec<_>>();
        let provider = self.provider.as_ref();

        let mut reverted: Vec<_> = stream::iter(payload_details_and_precursors)
            .map(|(index, precursor)| async move {
                let success = provider.check(&precursor.tx, &precursor.function).await?;
                Ok::<_, ChainCommunicationError>((!success).then_some(index))
            })
            .buffer_unordered(PAYLOAD_STATUS_READ_CONCURRENCY)
            .try_filter_map(|index| future::ready(Ok(index)))
            .try_collect()
            .await?;

        reverted.sort_unstable();
        Ok(reverted
            .into_iter()
            .map(|index| tx.payload_details[index].clone())
            .collect())
    }

    async fn payload_delivered(&self, payload: &PayloadDetails) -> Result<bool, LanderError> {
        let Some(precursor) = EthereumTxPrecursor::from_success_criteria(payload, self.signer)
        else {
            return Ok(false);
        };
        Ok(self
            .provider
            .check(&precursor.tx, &precursor.function)
            .await?)
    }

    fn reprocess_txs_poll_rate(&self) -> Option<Duration> {
        // if the block time is too short, we want to cap it at 5s because we don't want
        // to query the nonce too much. 5s should be quick enough for a reorg
        Some((*self.estimated_block_time()).max(Duration::from_secs(5)))
    }

    async fn get_reprocess_txs(&self) -> Result<Vec<Transaction>, LanderError> {
        self.nonce_manager.nonce_updater.update_boundaries().await?;
        let Some(reorged_nonce_range) = self.nonce_manager.state.get_reorged_nonce_range().await?
        else {
            return Ok(Vec::new());
        };

        warn!(
            ?reorged_nonce_range,
            "Reprocessing transactions from a persisted finalized nonce regression"
        );

        let mut txs = Vec::new();
        let mut nonce = reorged_nonce_range.start;
        while nonce <= reorged_nonce_range.end {
            let tx_uuid = self.nonce_manager.state.get_tracked_tx_uuid(&nonce).await?;
            if tx_uuid == TransactionUuid::default() {
                debug!(
                    ?nonce,
                    "No tracked transaction UUID for nonce in reorg range"
                );
            } else if let Some(tx) = self.nonce_manager.state.get_tracked_tx(&tx_uuid).await? {
                txs.push(tx);
            } else {
                debug!(
                    ?nonce,
                    ?tx_uuid,
                    "No transaction found for nonce in reorg range"
                );
            }
            if nonce == reorged_nonce_range.end {
                break;
            }
            nonce = nonce.saturating_add(U256::one());
        }

        Ok(txs)
    }

    fn estimated_block_time(&self) -> &std::time::Duration {
        &self.estimated_block_time
    }

    fn max_batch_size(&self) -> u32 {
        self.submission_config.max_batch_size
    }

    fn update_vm_specific_metrics(&self, tx: &Transaction, metrics: &DispatcherMetrics) {
        let metrics_source = Self::extract_vm_specific_metrics(tx);
        metrics.set_post_inclusion_metrics(&metrics_source, self.domain.as_ref());
    }

    async fn post_finalized(&self) -> Result<(), LanderError> {
        self.nonce_manager
            .nonce_updater
            .update_boundaries()
            .await
            .map_err(Into::into)
    }

    async fn run_command(&self, action: AdaptsChainAction) -> Result<(), LanderError> {
        match action {
            AdaptsChainAction::OverwriteUpperNonce { nonce } => {
                self.nonce_manager
                    .state
                    .overwrite_upper_nonce(nonce)
                    .await?;
            }
        }
        Ok(())
    }
}

fn clear_nonce(tx: &mut TypedTransaction) {
    match tx {
        TypedTransaction::Legacy(request) => request.nonce = None,
        TypedTransaction::Eip2930(request) => request.tx.nonce = None,
        TypedTransaction::Eip1559(request) => request.nonce = None,
    }
}

#[cfg(test)]
pub use gas_limit_estimator::tests::apply_estimate_buffer_to_ethers;

#[cfg(test)]
mod tests;
