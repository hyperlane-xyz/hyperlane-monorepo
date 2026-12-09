use std::{ops::Sub, sync::Arc, time::Duration};

use async_trait::async_trait;
use chrono::Utc;
use dashmap::DashMap;
use eyre::eyre;
use futures_util::future::join_all;
use serde_json::json;
use solana_client::rpc_response::{Response, RpcSimulateTransactionResult};
use solana_compute_budget_interface::ComputeBudgetInstruction;
use solana_sdk::{
    instruction::AccountMeta,
    message::Message,
    pubkey::Pubkey,
    signature::{Signature, Signer},
    transaction::TransactionError,
};
use solana_transaction_status::{
    TransactionConfirmationStatus, TransactionStatus as SealevelTransactionStatus,
};

use hyperlane_sealevel::SealevelTxType;
use tokio::sync::Semaphore;
use tracing::{error, info, instrument, warn};
use uuid::Uuid;

use hyperlane_base::{
    settings::{
        parser::h_sealevel::{
            client_builder::SealevelRpcClientBuilder, ConnectionConf, PriorityFeeOracle,
            SealevelKeypair, TransactionSubmitter,
        },
        BuildableWithSignerConf, ChainConf, ChainConnectionConf, RawChainConf, SignerConf,
    },
    CoreMetrics,
};
use hyperlane_core::{ChainCommunicationError, ChainResult, ReorgPeriod, H256, H512};
use hyperlane_sealevel::{
    fallback::{SealevelFallbackRpcClient, SubmitSealevelRpc},
    PriorityFeeOracleConfig, SealevelProvider, SealevelProviderForLander, SealevelTxCostEstimate,
};

use crate::{
    adapter::{
        chains::sealevel::{
            conf::{create_identity_keypair, create_keypair, get_connection_conf},
            payload::processed_account,
            transaction::{Precursor, TransactionFactory, Update},
            SealevelTxPrecursor,
        },
        core::TxBuildingResult,
        AdaptsChain, GasLimit,
    },
    error::{self, LanderError},
    payload::{FullPayload, PayloadDetails},
    transaction::{
        SignerAddress, Transaction, TransactionStatus, TransactionUuid, VmSpecificTxData,
    },
    DispatcherMetrics, TransactionDropReason,
};

const TX_RESUBMISSION_BLOCK_TIME_MULTIPLIER: f32 = 3.0;
const STATUS_TX_BATCH_SIZE: usize = 16;
const MAX_SIGNATURES_PER_STATUS_REQUEST: usize = 256;
const MAX_CONCURRENT_ESTIMATES: usize = 16;

pub struct SealevelAdapter {
    estimated_block_time: Duration,
    max_batch_size: u32,
    keypair: SealevelKeypair,
    /// Optional identity keypair for co-signing transactions when a TrustedRelayer ISM is used.
    /// Only set when the identity key differs from the payer key.
    identity: Option<SealevelKeypair>,
    client: Arc<dyn SubmitSealevelRpc>,
    provider: Arc<dyn SealevelProviderForLander>,
    oracle: Arc<dyn PriorityFeeOracle>,
    submitter: Arc<dyn TransactionSubmitter>,
    /// One-shot tokens for estimates prepared immediately before submission.
    /// Sharded by transaction; no guard is held across provider calls.
    fresh_estimates: DashMap<TransactionUuid, ()>,
    estimate_permits: Semaphore,
}

impl SealevelAdapter {
    pub fn new(
        conf: ChainConf,
        raw_conf: RawChainConf,
        metrics: &CoreMetrics,
    ) -> eyre::Result<Self> {
        let connection_conf = get_connection_conf(&conf);
        let urls = connection_conf.urls.expose_secret();
        let chain_info = conf.metrics_conf().chain;
        let client_metrics = metrics.client_metrics();

        let client = SealevelFallbackRpcClient::from_urls(
            "rpcUrls",
            chain_info.clone(),
            urls.clone(),
            client_metrics.clone(),
            connection_conf.max_supported_transaction_version,
        );

        let provider = SealevelProvider::new(
            client.clone(),
            conf.domain.clone(),
            &[H256::zero()],
            connection_conf,
        );

        let oracle = connection_conf.priority_fee_oracle.create_oracle();

        let submitter = connection_conf.transaction_submitter.create_submitter(
            &Arc::new(provider.clone()),
            client_metrics.clone(),
            chain_info.clone(),
            conf.domain.clone(),
            connection_conf,
        );

        Self::new_internal(
            conf,
            raw_conf,
            Arc::new(client),
            Arc::new(provider),
            oracle,
            submitter,
        )
    }

    fn new_internal(
        conf: ChainConf,
        _raw_conf: RawChainConf,
        client: Arc<dyn SubmitSealevelRpc>,
        provider: Arc<dyn SealevelProviderForLander>,
        oracle: Arc<dyn PriorityFeeOracle>,
        submitter: Arc<dyn TransactionSubmitter>,
    ) -> eyre::Result<Self> {
        let estimated_block_time = conf.estimated_block_time;
        let max_batch_size = Self::batch_size(&conf)?;
        let keypair = create_keypair(&conf)?;
        let identity = create_identity_keypair(&conf, &keypair)?;
        Ok(Self {
            estimated_block_time,
            max_batch_size,
            keypair,
            identity,
            provider,
            client,
            oracle,
            submitter,
            fresh_estimates: DashMap::new(),
            estimate_permits: Semaphore::new(MAX_CONCURRENT_ESTIMATES),
        })
    }

    #[cfg(test)]
    fn new_internal_default_with_identity(
        identity: SealevelKeypair,
        client: Arc<dyn SubmitSealevelRpc>,
        provider: Arc<dyn SealevelProviderForLander>,
        oracle: Arc<dyn PriorityFeeOracle>,
        submitter: Arc<dyn TransactionSubmitter>,
    ) -> Self {
        Self {
            estimated_block_time: Duration::from_secs(1),
            max_batch_size: 1,
            keypair: SealevelKeypair::default(),
            identity: Some(identity),
            provider,
            client,
            oracle,
            submitter,
            fresh_estimates: DashMap::new(),
            estimate_permits: Semaphore::new(MAX_CONCURRENT_ESTIMATES),
        }
    }

    #[cfg(test)]
    fn new_internal_default(
        client: Arc<dyn SubmitSealevelRpc>,
        provider: Arc<dyn SealevelProviderForLander>,
        oracle: Arc<dyn PriorityFeeOracle>,
        submitter: Arc<dyn TransactionSubmitter>,
    ) -> Self {
        Self::new_internal_with_block_time(
            Duration::from_secs(1),
            client,
            provider,
            oracle,
            submitter,
        )
    }

    /// Create a SealevelAdapter for testing with custom block time
    /// This is used by unit tests (with #[cfg(test)]) and integration tests (via feature gate)
    #[cfg(any(test, feature = "integration_test"))]
    pub(crate) fn new_internal_with_block_time(
        estimated_block_time: Duration,
        client: Arc<dyn SubmitSealevelRpc>,
        provider: Arc<dyn SealevelProviderForLander>,
        oracle: Arc<dyn PriorityFeeOracle>,
        submitter: Arc<dyn TransactionSubmitter>,
    ) -> Self {
        Self {
            estimated_block_time,
            max_batch_size: 1,
            keypair: SealevelKeypair::default(),
            identity: None,
            provider,
            client,
            oracle,
            submitter,
            fresh_estimates: DashMap::new(),
            estimate_permits: Semaphore::new(MAX_CONCURRENT_ESTIMATES),
        }
    }

    fn batch_size(conf: &ChainConf) -> eyre::Result<u32> {
        Ok(conf
            .connection
            .operation_submission_config()
            .ok_or_else(|| eyre!("no operation batch config"))?
            .max_batch_size)
    }

    async fn estimate(
        &self,
        precursor: &SealevelTxPrecursor,
    ) -> Result<SealevelTxPrecursor, LanderError> {
        let _permit = self
            .estimate_permits
            .acquire()
            .await
            .map_err(ChainCommunicationError::from_other)?;
        let estimate = self
            .provider
            .get_estimated_costs_for_instruction(
                precursor.instruction.clone(),
                &self.keypair,
                self.submitter.clone(),
                self.oracle.clone(),
                &precursor.alt_addresses,
            )
            .await?;
        Ok(SealevelTxPrecursor::new(
            precursor.instruction.clone(),
            precursor.alt_addresses.clone(),
            estimate,
        ))
    }

    async fn create_unsigned_transaction(
        &self,
        precursor: &SealevelTxPrecursor,
    ) -> ChainResult<SealevelTxType> {
        self.create_sealevel_transaction(precursor, false).await
    }

    async fn create_signed_transaction(
        &self,
        precursor: &SealevelTxPrecursor,
    ) -> ChainResult<SealevelTxType> {
        self.create_sealevel_transaction(precursor, true).await
    }

    async fn create_sealevel_transaction(
        &self,
        precursor: &SealevelTxPrecursor,
        sign: bool,
    ) -> ChainResult<SealevelTxType> {
        let SealevelTxPrecursor {
            instruction,
            alt_addresses,
            estimate,
        } = precursor;

        let additional_signers: Vec<&SealevelKeypair> = self
            .identity
            .iter()
            .filter(|signer| {
                instruction
                    .accounts
                    .iter()
                    .any(|meta| meta.pubkey == signer.pubkey() && meta.is_signer)
            })
            .collect();
        self.provider
            .create_transaction_for_instruction(
                estimate.compute_units,
                estimate.compute_unit_price_micro_lamports,
                instruction.clone(),
                &self.keypair,
                self.submitter.clone(),
                sign,
                alt_addresses,
                &additional_signers,
            )
            .await
    }

    #[instrument(skip(self))]
    async fn get_tx_hash_status(&self, tx_hash: H512) -> Result<TransactionStatus, LanderError> {
        let signature = Signature::try_from(tx_hash.as_ref())
            .map_err(|e| LanderError::TxSubmissionError(format!("Invalid signature: {e}")))?;

        let status = self
            .signature_status_results(std::slice::from_ref(&signature))
            .await?
            .into_iter()
            .next()
            .expect("single-signature result length was validated")?;
        let Some(status) = status else {
            return Err(LanderError::TxHashNotFound(format!(
                "Transaction signature {signature} was not found"
            )));
        };

        Ok(Self::classify_signature_status(status))
    }

    async fn signature_status_results(
        &self,
        signatures: &[Signature],
    ) -> Result<Vec<ChainResult<Option<SealevelTransactionStatus>>>, LanderError> {
        let statuses = self
            .client
            .get_signature_statuses_with_history(signatures)
            .await;
        if statuses.len() != signatures.len() {
            return Err(LanderError::NetworkError(format!(
                "Signature status response length {} did not match request length {}",
                statuses.len(),
                signatures.len()
            )));
        }
        Ok(statuses)
    }

    fn classify_signature_status(status: SealevelTransactionStatus) -> TransactionStatus {
        match status.confirmation_status() {
            TransactionConfirmationStatus::Finalized => {
                info!("transaction finalized");
                TransactionStatus::Finalized
            }
            TransactionConfirmationStatus::Confirmed => {
                info!("transaction included");
                TransactionStatus::Included
            }
            TransactionConfirmationStatus::Processed => {
                info!("transaction is in mempool");
                TransactionStatus::Mempool
            }
        }
    }

    /// wait some blocks before resubmitting a transaction
    fn time_before_resubmission(&self) -> Duration {
        self.estimated_block_time
            .mul_f32(TX_RESUBMISSION_BLOCK_TIME_MULTIPLIER)
    }
}

#[async_trait]
impl AdaptsChain for SealevelAdapter {
    async fn estimate_gas_limit(
        &self,
        payload: &FullPayload,
    ) -> Result<Option<GasLimit>, LanderError> {
        info!(?payload, "estimating payload");
        let not_estimated = SealevelTxPrecursor::from_payload(payload);
        let estimated = self.estimate(&not_estimated).await?;
        info!(?payload, ?estimated, "estimated payload");
        Ok(Some(estimated.estimate.compute_units.into()))
    }

    async fn build_transactions(&self, payloads: &[FullPayload]) -> Vec<TxBuildingResult> {
        info!(?payloads, "building transactions for payloads");
        let payloads_and_precursors = payloads
            .iter()
            .map(|payload| (SealevelTxPrecursor::from_payload(payload), payload))
            .collect::<Vec<(SealevelTxPrecursor, &FullPayload)>>();

        let mut transactions = Vec::new();
        for (not_estimated, payload) in payloads_and_precursors.into_iter() {
            // We are not estimating transaction here since we will estimate it just before submission
            let transaction = TransactionFactory::build(not_estimated, payload);
            transactions.push(TxBuildingResult::new(
                vec![payload.details.clone()],
                Some(transaction),
            ))
        }

        info!(?payloads, ?transactions, "built transactions for payloads");
        transactions
    }

    async fn simulate_tx(&self, tx: &mut Transaction) -> Result<Vec<PayloadDetails>, LanderError> {
        info!(?tx, "simulating transaction");
        let precursor = tx.precursor();
        let svm_transaction = self.create_unsigned_transaction(precursor).await?;

        let result = self
            .client
            .simulate_sealevel_tx(&svm_transaction)
            .await
            .map_err(|e| {
                error!(?tx, ?e, "failed to simulate transaction");
                LanderError::SimulationFailed(vec![e.to_string()])
            })?;
        if let Some(err) = result.err {
            return Err(match TransactionError::from(err) {
                err @ (TransactionError::AccountNotFound
                | TransactionError::InsufficientFundsForFee
                | TransactionError::ProgramAccountNotFound
                | TransactionError::AccountInUse
                | TransactionError::BlockhashNotFound) => {
                    warn!(?tx, ?err, "deferring transaction after simulation error");
                    LanderError::TxSubmissionDeferred
                }
                err => LanderError::SimulationFailed(vec![err.to_string()]),
            });
        }
        info!(?tx, "simulated transaction successfully");
        Ok(vec![])
    }

    async fn estimate_tx(&self, tx: &mut Transaction) -> Result<(), LanderError> {
        info!(?tx, "estimating transaction");
        // A failed or cancelled refresh must not reuse an earlier estimate.
        self.fresh_estimates.remove(&tx.uuid);
        let not_estimated = tx.precursor();
        let estimated = self.estimate(not_estimated).await?;
        tx.vm_specific_data = VmSpecificTxData::Svm(Box::new(estimated));
        self.fresh_estimates.insert(tx.uuid.clone(), ());
        info!(?tx, "estimated transaction");
        Ok(())
    }

    async fn submit(&self, tx: &mut Transaction) -> Result<(), LanderError> {
        info!(?tx, "submitting transaction");

        let previous = tx.precursor();
        let estimated = if self.fresh_estimates.remove(&tx.uuid).is_some() {
            previous.clone()
        } else {
            self.estimate(previous).await?
        };

        let svm_transaction = self.create_signed_transaction(&estimated).await?;
        let signature = self
            .submitter
            .send_transaction(&svm_transaction, true)
            .await?;

        let hash = signature.into();
        tx.update_after_submission(hash, estimated);

        info!(?tx, "submitted transaction");

        Ok(())
    }

    async fn get_tx_hash_status(&self, hash: H512) -> Result<TransactionStatus, LanderError> {
        info!(?hash, "getting transaction hash status");
        let status = self.get_tx_hash_status(hash).await?;
        info!(?hash, ?status, "got transaction hash status");
        Ok(status)
    }

    async fn tx_statuses(
        &self,
        txs: &[Transaction],
    ) -> Vec<Result<TransactionStatus, LanderError>> {
        let mut statuses_by_tx = (0..txs.len()).map(|_| Vec::new()).collect::<Vec<_>>();
        let mut signatures = Vec::new();

        for (tx_index, tx) in txs.iter().enumerate() {
            for hash in &tx.tx_hashes {
                match Signature::try_from(hash.as_ref()) {
                    Ok(signature) => signatures.push((tx_index, signature)),
                    Err(err) => statuses_by_tx[tx_index].push(Err(LanderError::TxSubmissionError(
                        format!("Invalid signature: {err}"),
                    ))),
                }
            }
        }

        for signature_batch in signatures.chunks(MAX_SIGNATURES_PER_STATUS_REQUEST) {
            let batch_signatures = signature_batch
                .iter()
                .map(|(_, signature)| *signature)
                .collect::<Vec<_>>();
            let batch_statuses: Vec<Result<Option<SealevelTransactionStatus>, LanderError>> =
                match self.signature_status_results(&batch_signatures).await {
                    Ok(statuses) => statuses
                        .into_iter()
                        .map(|status| {
                            status.map_err(|error| LanderError::NetworkError(error.to_string()))
                        })
                        .collect(),
                    Err(error) => (0..signature_batch.len())
                        .map(|_| Err(LanderError::NetworkError(error.to_string())))
                        .collect(),
                };

            for ((tx_index, signature), status) in signature_batch.iter().zip(batch_statuses) {
                let status = status.and_then(|status| {
                    status.map(Self::classify_signature_status).ok_or_else(|| {
                        LanderError::TxHashNotFound(format!(
                            "Transaction signature {signature} was not found"
                        ))
                    })
                });
                statuses_by_tx[*tx_index].push(status);
            }
        }

        statuses_by_tx
            .into_iter()
            .map(|mut statuses| {
                if statuses.iter().all(Result::is_err) {
                    if let Some(index) = statuses.iter().position(|status| {
                        status.as_ref().is_err_and(|error| error.is_infra_error())
                    }) {
                        statuses.swap_remove(index)?;
                    }
                }
                Ok(TransactionStatus::classify_tx_status_from_hash_statuses(
                    statuses,
                ))
            })
            .collect()
    }

    fn tx_status_batch_size(&self) -> usize {
        STATUS_TX_BATCH_SIZE
    }

    async fn tx_ready_for_resubmission(&self, tx: &Transaction) -> bool {
        let time_before_resubmission = self.time_before_resubmission();
        if let Some(ref last_submission_time) = tx.last_submission_attempt {
            let seconds_since_last_submission =
                Utc::now().sub(last_submission_time).num_milliseconds() as u64;
            return seconds_since_last_submission >= time_before_resubmission.as_millis() as u64;
        }
        true
    }

    async fn reverted_payloads(
        &self,
        tx: &Transaction,
    ) -> Result<Vec<PayloadDetails>, LanderError> {
        if tx.status != TransactionStatus::Finalized {
            // if transaction is not finalized, we cannot know if any payloads were reverted
            // since the processed account should not exist on the chain yet
            return Ok(Vec::new());
        }

        let processed_accounts = tx
            .payload_details
            .iter()
            .filter_map(|d| processed_account(d).map(|a| (d, a)))
            .collect::<Vec<_>>();

        let mut reverted = Vec::new();
        for (detail, processed_account) in processed_accounts {
            let account = self.provider.get_account(processed_account).await?;
            if account.is_none() {
                reverted.push(detail.clone());
            }
        }

        if !reverted.is_empty() {
            warn!(?tx, ?reverted, "reverted payloads");
        }

        Ok(reverted)
    }

    fn update_vm_specific_metrics(&self, _tx: &Transaction, _metrics: &DispatcherMetrics) {}

    fn estimated_block_time(&self) -> &Duration {
        &self.estimated_block_time
    }

    fn max_batch_size(&self) -> u32 {
        self.max_batch_size
    }
}

#[cfg(test)]
pub mod tests;
