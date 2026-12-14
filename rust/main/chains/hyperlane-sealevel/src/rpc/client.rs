use std::sync::Arc;

use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::{json, Value};
use solana_client::{
    client_error::ClientError,
    nonblocking::rpc_client::RpcClient,
    rpc_client::{GetConfirmedSignaturesForAddress2Config, SerializableTransaction},
    rpc_config::{
        RpcBlockConfig, RpcProgramAccountsConfig, RpcSendTransactionConfig,
        RpcSimulateTransactionConfig, RpcTransactionConfig,
    },
    rpc_request::RpcRequest,
    rpc_response::{
        Response, RpcConfirmedTransactionStatusWithSignature, RpcSimulateTransactionResult,
    },
};
use solana_commitment_config::CommitmentConfig;
use solana_program::clock::Slot;
use solana_sdk::{
    account::Account,
    hash::Hash,
    pubkey::Pubkey,
    signature::Signature,
    transaction::{Transaction, VersionedTransaction},
};
use solana_transaction_status::{
    EncodedConfirmedTransactionWithStatusMeta, TransactionDetails, TransactionStatus,
    UiConfirmedBlock, UiTransactionEncoding,
};

use hyperlane_core::{rpc_clients::BlockNumberGetter, ChainCommunicationError, ChainResult, U256};

use crate::error::HyperlaneSealevelError;
use crate::tx_type::SealevelTxType;

mod checkpoint;

/// Wrapper struct around Solana's RpcClient
#[derive(Clone)]
pub struct SealevelRpcClient {
    client: Arc<RpcClient>,
    max_supported_transaction_version: u8,
}

impl SealevelRpcClient {
    async fn get_signature_statuses_with_config(
        &self,
        signatures: &[Signature],
        search_transaction_history: bool,
    ) -> ChainResult<Response<Vec<Option<TransactionStatus>>>> {
        let signatures = signatures
            .iter()
            .map(ToString::to_string)
            .collect::<Vec<_>>();
        let params = if search_transaction_history {
            json!([signatures, { "searchTransactionHistory": true }])
        } else {
            json!([signatures])
        };
        let mut response: Value = self
            .client
            .send(RpcRequest::GetSignatureStatuses, params)
            .await
            .map_err(ChainCommunicationError::from_other)?;

        // Some providers return an empty optional API version. Preserve valid
        // versions while treating only the empty value as absent.
        if let Some(api_version) = response.pointer_mut("/context/apiVersion") {
            if api_version.as_str() == Some("") {
                *api_version = Value::Null;
            }
        }

        serde_json::from_value(response)
            .map_err(|error| {
                ClientError::new_with_request(error.into(), RpcRequest::GetSignatureStatuses)
            })
            .map_err(Box::new)
            .map_err(HyperlaneSealevelError::ClientError)
            .map_err(Into::into)
    }

    /// constructor
    pub fn new(rpc_endpoint: String) -> Self {
        let rpc_client =
            RpcClient::new_with_commitment(rpc_endpoint, CommitmentConfig::processed());
        Self::from_rpc_client(Arc::new(rpc_client))
    }

    /// constructor with an rpc client
    pub fn from_rpc_client(rpc_client: Arc<RpcClient>) -> Self {
        Self {
            client: rpc_client,
            max_supported_transaction_version: 0,
        }
    }

    /// Select the highest transaction version accepted by this chain's JSON readers.
    /// This does not change the format used to submit transactions.
    pub fn with_max_supported_transaction_version(mut self, version: u8) -> Self {
        self.max_supported_transaction_version = version;
        self
    }

    /// Get Url
    pub fn url(&self) -> String {
        self.client.url()
    }

    /// confirm transaction with given commitment
    pub async fn confirm_transaction_with_commitment(
        &self,
        signature: &Signature,
        commitment: CommitmentConfig,
    ) -> ChainResult<bool> {
        self.client
            .confirm_transaction_with_commitment(signature, commitment)
            .await
            .map(|ctx| ctx.value)
            .map_err(Box::new)
            .map_err(HyperlaneSealevelError::ClientError)
            .map_err(Into::into)
    }

    /// get account with finalized commitment
    pub async fn get_account_with_finalized_commitment(
        &self,
        pubkey: &Pubkey,
    ) -> ChainResult<Account> {
        Ok(self
            .get_account_with_finalized_commitment_and_context(pubkey)
            .await?
            .value)
    }

    /// Get an account and the slot at which it was read.
    pub async fn get_account_with_finalized_commitment_and_context(
        &self,
        pubkey: &Pubkey,
    ) -> ChainResult<Response<Account>> {
        let response = self
            .client
            .get_account_with_commitment(pubkey, CommitmentConfig::finalized())
            .await
            .map_err(ChainCommunicationError::from_other)?;
        let account = response.value.ok_or_else(|| {
            ChainCommunicationError::from_other_str("Could not find account data")
        })?;
        Ok(Response {
            context: response.context,
            value: account,
        })
    }

    /// get account option with finalized commitment
    pub async fn get_account_option_with_finalized_commitment(
        &self,
        pubkey: &Pubkey,
    ) -> ChainResult<Option<Account>> {
        self.get_account_option_with_commitment(pubkey, CommitmentConfig::finalized())
            .await
    }

    /// get account option with the given commitment
    pub async fn get_account_option_with_commitment(
        &self,
        pubkey: &Pubkey,
        commitment: CommitmentConfig,
    ) -> ChainResult<Option<Account>> {
        let account = self
            .client
            .get_account_with_commitment(pubkey, commitment)
            .await
            .map_err(ChainCommunicationError::from_other)?
            .value;
        Ok(account)
    }

    /// get balance
    pub async fn get_balance(&self, pubkey: &Pubkey) -> ChainResult<U256> {
        let balance = self
            .client
            .get_balance(pubkey)
            .await
            .map_err(Box::new)
            .map_err(Into::<HyperlaneSealevelError>::into)
            .map_err(ChainCommunicationError::from)?;

        Ok(balance.into())
    }

    /// get block with commitment
    pub async fn get_block_with_commitment(
        &self,
        slot: u64,
        commitment: CommitmentConfig,
    ) -> ChainResult<UiConfirmedBlock> {
        self.client
            .get_block_with_config(
                slot,
                block_config(commitment, self.max_supported_transaction_version),
            )
            .await
            .map_err(Box::new)
            .map_err(HyperlaneSealevelError::ClientError)
            .map_err(Into::into)
    }

    /// get block
    pub async fn get_block(&self, slot: u64) -> ChainResult<UiConfirmedBlock> {
        self.get_block_with_commitment(slot, CommitmentConfig::finalized())
            .await
    }

    /// Get block metadata without downloading transactions.
    pub async fn get_block_info(&self, slot: u64) -> ChainResult<UiConfirmedBlock> {
        self.client
            .get_block_with_config(slot, block_info_config(CommitmentConfig::finalized()))
            .await
            .map_err(Box::new)
            .map_err(HyperlaneSealevelError::ClientError)
            .map_err(Into::into)
    }

    /// get block_height
    pub async fn get_block_height(&self) -> ChainResult<u64> {
        self.client
            .get_block_height()
            .await
            .map_err(Box::new)
            .map_err(HyperlaneSealevelError::ClientError)
            .map_err(Into::into)
    }

    /// get minimum balance for rent exemption
    pub async fn get_minimum_balance_for_rent_exemption(&self, len: usize) -> ChainResult<u64> {
        self.client
            .get_minimum_balance_for_rent_exemption(len)
            .await
            .map_err(ChainCommunicationError::from_other)
    }

    /// get multiple accounts with finalized commitment
    pub async fn get_multiple_accounts_with_finalized_commitment(
        &self,
        pubkeys: &[Pubkey],
    ) -> ChainResult<Vec<Option<Account>>> {
        let accounts = self
            .client
            .get_multiple_accounts_with_commitment(pubkeys, CommitmentConfig::finalized())
            .await
            .map_err(ChainCommunicationError::from_other)?
            .value;

        Ok(accounts)
    }

    /// get latest block hash with commitment
    pub async fn get_latest_blockhash_with_commitment(
        &self,
        commitment: CommitmentConfig,
    ) -> ChainResult<Hash> {
        self.client
            .get_latest_blockhash_with_commitment(commitment)
            .await
            .map_err(ChainCommunicationError::from_other)
            .map(|(blockhash, _)| blockhash)
    }

    /// get program accounts with config
    pub async fn get_program_accounts_with_config(
        &self,
        pubkey: &Pubkey,
        config: RpcProgramAccountsConfig,
    ) -> ChainResult<Vec<(Pubkey, Account)>> {
        self.client
            .get_program_accounts_with_config(pubkey, config)
            .await
            .map_err(ChainCommunicationError::from_other)
    }

    /// Returns up to `limit` transaction signatures that reference `address`,
    /// ordered newest-first. Returns an empty vec if the address has no history.
    pub async fn get_signatures_for_address_with_limit(
        &self,
        address: &Pubkey,
        limit: usize,
    ) -> ChainResult<Vec<RpcConfirmedTransactionStatusWithSignature>> {
        let config = GetConfirmedSignaturesForAddress2Config {
            limit: Some(limit),
            ..Default::default()
        };
        self.client
            .get_signatures_for_address_with_config(address, config)
            .await
            .map_err(ChainCommunicationError::from_other)
    }

    /// get statuses based on signatures
    pub async fn get_signature_statuses(
        &self,
        signatures: &[Signature],
    ) -> ChainResult<Response<Vec<Option<TransactionStatus>>>> {
        self.get_signature_statuses_with_config(signatures, false)
            .await
    }

    /// Get signature statuses, including rooted transaction history.
    pub async fn get_signature_statuses_with_history(
        &self,
        signatures: &[Signature],
    ) -> ChainResult<Response<Vec<Option<TransactionStatus>>>> {
        self.get_signature_statuses_with_config(signatures, true)
            .await
    }

    /// get slot
    pub async fn get_slot(&self) -> ChainResult<u32> {
        let slot = self
            .get_slot_raw()
            .await?
            .try_into()
            // FIXME solana block height is u64...
            .expect("sealevel block slot exceeds u32::MAX");
        Ok(slot)
    }

    /// get slot
    pub async fn get_slot_raw(&self) -> ChainResult<Slot> {
        self.client
            .get_slot_with_commitment(CommitmentConfig::finalized())
            .await
            .map_err(ChainCommunicationError::from_other)
    }

    /// get transaction
    pub async fn get_transaction_with_commitment(
        &self,
        signature: &Signature,
        commitment: CommitmentConfig,
    ) -> ChainResult<EncodedConfirmedTransactionWithStatusMeta> {
        let config = RpcTransactionConfig {
            encoding: Some(UiTransactionEncoding::JsonParsed),
            commitment: Some(commitment),
            max_supported_transaction_version: Some(self.max_supported_transaction_version),
        };
        self.client
            .get_transaction_with_config(signature, config)
            .await
            .map_err(Box::new)
            .map_err(HyperlaneSealevelError::ClientError)
            .map_err(Into::into)
    }

    /// get transaction
    pub async fn get_transaction(
        &self,
        signature: &Signature,
    ) -> ChainResult<EncodedConfirmedTransactionWithStatusMeta> {
        self.get_transaction_with_commitment(signature, CommitmentConfig::finalized())
            .await
    }

    /// check if block hash is valid
    pub async fn is_blockhash_valid(&self, hash: &Hash) -> ChainResult<bool> {
        self.client
            .is_blockhash_valid(hash, CommitmentConfig::processed())
            .await
            .map_err(ChainCommunicationError::from_other)
    }

    /// send legacy transaction
    pub async fn send_transaction(
        &self,
        transaction: &Transaction,
        skip_preflight: bool,
    ) -> ChainResult<Signature> {
        self.client
            .send_transaction_with_config(
                transaction,
                RpcSendTransactionConfig {
                    skip_preflight,
                    ..Default::default()
                },
            )
            .await
            .map_err(ChainCommunicationError::from_other)
    }

    /// send versioned transaction
    pub async fn send_versioned_transaction(
        &self,
        transaction: &VersionedTransaction,
        skip_preflight: bool,
    ) -> ChainResult<Signature> {
        self.client
            .send_transaction_with_config(
                transaction,
                RpcSendTransactionConfig {
                    skip_preflight,
                    ..Default::default()
                },
            )
            .await
            .map_err(ChainCommunicationError::from_other)
    }

    /// simulate a legacy transaction
    pub async fn simulate_transaction(
        &self,
        transaction: &Transaction,
    ) -> ChainResult<RpcSimulateTransactionResult> {
        self.simulate_transaction_impl(transaction).await
    }

    /// simulate a versioned transaction
    pub async fn simulate_versioned_transaction(
        &self,
        transaction: &VersionedTransaction,
    ) -> ChainResult<RpcSimulateTransactionResult> {
        self.simulate_transaction_impl(transaction).await
    }

    /// Internal helper for transaction simulation.
    /// Accepts any type implementing SerializableTransaction (Transaction or VersionedTransaction).
    async fn simulate_transaction_impl(
        &self,
        transaction: &impl SerializableTransaction,
    ) -> ChainResult<RpcSimulateTransactionResult> {
        let result = self
            .client
            .simulate_transaction_with_config(
                transaction,
                RpcSimulateTransactionConfig {
                    sig_verify: false,
                    replace_recent_blockhash: true,
                    ..Default::default()
                },
            )
            .await
            .map_err(ChainCommunicationError::from_other)?
            .value;

        Ok(result)
    }

    /// Send a transaction (dispatches based on type).
    pub async fn send_sealevel_tx(
        &self,
        tx: &SealevelTxType,
        skip_preflight: bool,
    ) -> ChainResult<Signature> {
        match tx {
            SealevelTxType::V1(_) => {
                let wire = STANDARD.encode(tx.wire_bytes()?);
                let config = RpcSendTransactionConfig {
                    skip_preflight,
                    encoding: Some(UiTransactionEncoding::Base64),
                    preflight_commitment: Some(CommitmentConfig::default().commitment),
                    ..Default::default()
                };
                let signature: String = self
                    .client
                    .send(RpcRequest::SendTransaction, json!([wire, config]))
                    .await
                    .map_err(ChainCommunicationError::from_other)?;
                let signature = signature
                    .parse::<Signature>()
                    .map_err(ChainCommunicationError::from_other)?;
                if Some(&signature) != tx.signature() {
                    return Err(ChainCommunicationError::from_other_str(
                        "RPC returned a different transaction signature",
                    ));
                }
                Ok(signature)
            }
            SealevelTxType::Legacy(t) => self.send_transaction(t, skip_preflight).await,
            SealevelTxType::Versioned(t) => {
                self.send_versioned_transaction(t, skip_preflight).await
            }
        }
    }

    /// Simulate a transaction (dispatches based on type).
    pub async fn simulate_sealevel_tx(
        &self,
        tx: &SealevelTxType,
    ) -> ChainResult<RpcSimulateTransactionResult> {
        match tx {
            SealevelTxType::V1(_) => {
                let wire = STANDARD.encode(tx.wire_bytes()?);
                let config = RpcSimulateTransactionConfig {
                    encoding: Some(UiTransactionEncoding::Base64),
                    commitment: Some(CommitmentConfig::default()),
                    replace_recent_blockhash: true,
                    ..Default::default()
                };
                let response: Response<RpcSimulateTransactionResult> = self
                    .client
                    .send(RpcRequest::SimulateTransaction, json!([wire, config]))
                    .await
                    .map_err(ChainCommunicationError::from_other)?;
                Ok(response.value)
            }
            SealevelTxType::Legacy(t) => self.simulate_transaction(t).await,
            SealevelTxType::Versioned(t) => self.simulate_versioned_transaction(t).await,
        }
    }
}

impl std::fmt::Debug for SealevelRpcClient {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SealevelRpcClient")
            .field(
                "rpc_host",
                &url::Url::parse(&self.client.url())
                    .ok()
                    .and_then(|url| hyperlane_metric::utils::url_to_host_info(&url)),
            )
            .field("commitment", &self.client.commitment())
            .field(
                "max_supported_transaction_version",
                &self.max_supported_transaction_version,
            )
            .finish_non_exhaustive()
    }
}

#[async_trait::async_trait]
impl BlockNumberGetter for SealevelRpcClient {
    async fn get_block_number(&self) -> ChainResult<u64> {
        self.get_block_height().await
    }
}

/// Builds the `getBlock` request config. Rewards are explicitly disabled: the
/// scraper/indexer only reads blockhash, block_time, and transactions, never
/// rewards. Requesting rewards makes getBlock fail to deserialize when a block
/// carries a reward_type our pinned solana crates don't know (e.g.
/// `DeactivatedStake`), and because SerdeJson errors aren't classified as
/// skippable this permanently stalls the sequence-aware cursor.
fn block_config(commitment: CommitmentConfig, max_version: u8) -> RpcBlockConfig {
    RpcBlockConfig {
        commitment: Some(commitment),
        // JSON exposes the accounts/instructions we index for legacy, v0 and v1.
        // Never request binary: the sending SDK does not decode v1 wire messages.
        encoding: Some(UiTransactionEncoding::Json),
        max_supported_transaction_version: Some(max_version),
        rewards: Some(false),
        ..Default::default()
    }
}

fn block_info_config(commitment: CommitmentConfig) -> RpcBlockConfig {
    RpcBlockConfig {
        transaction_details: Some(TransactionDetails::None),
        ..block_config(commitment, 0)
    }
}

#[cfg(test)]
mod tests;
