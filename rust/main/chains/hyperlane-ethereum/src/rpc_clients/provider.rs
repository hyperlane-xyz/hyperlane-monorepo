use std::error::Error as StdError;
use std::fmt::Debug;
use std::future::Future;
use std::marker::PhantomData;
use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;
use derive_new::new;
use ethers::middleware::signer::SignerMiddlewareError;
use ethers::prelude::Middleware;
use ethers::providers::{HttpClientError, Provider, ProviderError};
use ethers::types::{
    Block, Bytes, Transaction, TransactionReceipt, H160, H256 as EthersH256, U64 as EthersU64,
};
use ethers_contract::{builders::ContractCall, ContractError, Multicall, MulticallResult};
use ethers_core::abi::{Address, Function};
use ethers_core::types::transaction::eip2718::TypedTransaction;
use ethers_core::types::{BlockId, BlockNumber, FeeHistory, U256 as EthersU256};
use ethers_prometheus::json_rpc_client::PrometheusJsonRpcClient;
use tokio::sync::Mutex;
use tokio::time::sleep;
use tracing::instrument;

use hyperlane_core::{
    ethers_core_types, BlockInfo, ChainCommunicationError, ChainInfo, ChainResult, ContractLocator,
    HyperlaneChain, HyperlaneCustomErrorWrapper, HyperlaneDomain, HyperlaneProvider,
    HyperlaneProviderError, TxnInfo, TxnReceiptInfo, H256, H512, U256,
};

use crate::contracts::multicall::BatchCache;
use crate::rpc_clients::{RetryingProviderError, StatusAwareHttp};
use crate::{
    get_finalized_block_number, multicall, BuildableWithProvider, ConnectionConf,
    EthereumReorgPeriod, Signers,
};

// From
// gas_limit: QUANTITY, 32 bytes - The maximum amount of gas that can be used.
// max_fee_per_gas: QUANTITY, 32 bytes - The maximum fee per unit of gas that the sender is willing to pay.
// max_priority_fee_per_gas: QUANTITY, 32 bytes - The maximum priority fee per unit of gas to incentivize miners.
// gas_per_pubdata_limit: QUANTITY, 32 bytes - The gas limit per unit of public data.
/// Response from the zkSync estimate fee endpoint.
#[derive(Debug, Clone, PartialEq, Eq, serde::Deserialize, serde::Serialize)]
pub struct ZksyncEstimateFeeResponse {
    /// Gas limit
    pub gas_limit: EthersU256,
    /// Max fee
    pub max_fee_per_gas: EthersU256,
    /// Max priority fee
    pub max_priority_fee_per_gas: EthersU256,
    /// Gas per pubdata limit
    pub gas_per_pubdata_limit: EthersU256,
}

const ZKSYNC_PRIORITY_OPERATION_TRANSACTION_TYPE: u64 = 0x71;

/// Read-only fields returned for zkSync priority operations.
///
/// Priority operations are unsigned L1-originated transactions, so their RPC
/// representation legitimately omits the `v`, `r`, and `s` fields required by
/// ethers' generic [`Transaction`] type.
#[derive(Debug, serde::Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct ZkSyncPriorityOperation {
    hash: EthersH256,
    from: H160,
    to: Option<H160>,
    gas: EthersU256,
    gas_price: Option<EthersU256>,
    max_fee_per_gas: Option<EthersU256>,
    max_priority_fee_per_gas: Option<EthersU256>,
    nonce: EthersU256,
    input: Bytes,
    #[serde(rename = "type")]
    transaction_type: EthersU64,
}

enum TransactionForInfo {
    Signed(Box<Transaction>),
    ZkSyncPriorityOperation(Box<ZkSyncPriorityOperation>),
}

impl TransactionForInfo {
    fn into_txn_info(
        self,
        requested_hash: H512,
        receipt: Option<TxnReceiptInfo>,
    ) -> ChainResult<TxnInfo> {
        match self {
            Self::Signed(txn) => Ok(TxnInfo {
                hash: requested_hash,
                max_fee_per_gas: txn.max_fee_per_gas.map(Into::into),
                max_priority_fee_per_gas: txn.max_priority_fee_per_gas.map(Into::into),
                gas_price: txn.gas_price.map(Into::into),
                gas_limit: txn.gas.into(),
                nonce: txn.nonce.as_u64(),
                sender: txn.from.into(),
                recipient: txn.to.map(Into::into),
                receipt,
                raw_input_data: Some(txn.input.to_vec()),
            }),
            Self::ZkSyncPriorityOperation(txn) => {
                if txn.transaction_type.as_u64() != ZKSYNC_PRIORITY_OPERATION_TRANSACTION_TYPE {
                    return Err(ChainCommunicationError::InvalidRequest {
                        msg: format!(
                            "unsigned zkSync transaction has unexpected type {:#x}",
                            txn.transaction_type
                        ),
                    });
                }

                let response_hash = H512::from(txn.hash);
                if response_hash != requested_hash {
                    return Err(ChainCommunicationError::InvalidRequest {
                        msg: format!(
                            "requested transaction {requested_hash:?}, received {response_hash:?}"
                        ),
                    });
                }

                Ok(TxnInfo {
                    hash: requested_hash,
                    max_fee_per_gas: txn.max_fee_per_gas.map(Into::into),
                    max_priority_fee_per_gas: txn.max_priority_fee_per_gas.map(Into::into),
                    gas_price: txn.gas_price.map(Into::into),
                    gas_limit: txn.gas.into(),
                    nonce: txn.nonce.as_u64(),
                    sender: txn.from.into(),
                    recipient: txn.to.map(Into::into),
                    receipt,
                    raw_input_data: Some(txn.input.to_vec()),
                })
            }
        }
    }
}

fn caused_by_missing_signature_v(error: &(dyn StdError + 'static)) -> bool {
    let mut source = Some(error);
    while let Some(error) = source {
        // `ProviderError::SerdeJson` does not expose its serde error as a
        // source, so retain the exact serde diagnostic across wrappers.
        if error.to_string().starts_with("missing field `v`") {
            return true;
        }
        if let Some(ethers::providers::ProviderError::SerdeJson(error)) =
            error.downcast_ref::<ethers::providers::ProviderError>()
        {
            return error.to_string().starts_with("missing field `v`");
        }
        if let Some(error) = error.downcast_ref::<serde_json::Error>() {
            return error.to_string().starts_with("missing field `v`");
        }
        source = error.source();
    }
    false
}

/// Revert reason from Mailbox.process when the message has already been delivered.
pub const MAILBOX_ALREADY_DELIVERED: &str = "Mailbox: already delivered";

/// Message prefix geth-style nodes use when a call reverts.
const EXECUTION_REVERTED: &str = "execution reverted";

/// Returns the revert reason when a JSON-RPC error reports an execution revert.
///
/// A reverted call is reported with code 3 or -32000 and either `Error(string)`
/// revert data or a message that is `execution reverted`, optionally followed by
/// `: <reason>`. Decoded revert data wins over the message. Other -32000 errors,
/// such as `nonce too low`, and messages that only contain the phrase are not
/// reverts.
fn execution_revert_reason(
    code: i64,
    message: &str,
    data: Option<&serde_json::Value>,
) -> Option<String> {
    if !matches!(code, 3 | -32000) {
        return None;
    }

    let decoded = data
        .and_then(|data| serde_json::from_value::<Bytes>(data.clone()).ok())
        .and_then(|data| crate::decode_revert_reason(&data));
    if decoded.is_some() {
        return decoded;
    }

    match message.strip_prefix(EXECUTION_REVERTED)? {
        "" => Some(message.to_owned()),
        rest => rest.strip_prefix(": ").map(str::to_owned),
    }
}

/// Returns the HTTP client error carried by a boxed transport error.
///
/// The HTTP fallback transport boxes the [`HttpClientError`] itself. The single
/// HTTP transport boxes the [`RetryingProviderError`] that wraps it. Errors from
/// other transports, including quorum, are not recognised.
fn http_client_error<'a>(
    source: &'a (dyn StdError + Send + Sync + 'static),
) -> Option<&'a HttpClientError> {
    source.downcast_ref::<HttpClientError>().or_else(|| {
        match source
            .downcast_ref::<RetryingProviderError<PrometheusJsonRpcClient<StatusAwareHttp>>>()
        {
            Some(RetryingProviderError::JsonRpcClientError(error)) => Some(error),
            _ => None,
        }
    })
}

/// Classifies a failed `Mailbox.process` gas estimate.
///
/// An execution revert becomes [`ChainCommunicationError::SimulationFailed`]
/// with the revert reason. The destination contracts produce that reason, so
/// callers must not treat its text as a node error.
fn classify_gas_estimate_error<M: Middleware + 'static>(
    error: ContractError<M>,
) -> ChainCommunicationError {
    let provider_error = match &error {
        ContractError::ProviderError(error) => Some(error),
        ContractError::MiddlewareError(error) => {
            let source: &(dyn StdError + 'static) = error;
            source.downcast_ref::<ProviderError>().or_else(|| {
                match source.downcast_ref::<SignerMiddlewareError<Provider<M::Provider>, Signers>>()
                {
                    Some(SignerMiddlewareError::MiddlewareError(error)) => Some(error),
                    _ => None,
                }
            })
        }
        _ => None,
    };
    if let Some(ProviderError::JsonRpcClientError(source)) = provider_error {
        if let Some(HttpClientError::JsonRpcError(rpc)) = http_client_error(source.as_ref()) {
            if let Some(reason) = execution_revert_reason(rpc.code, &rpc.message, rpc.data.as_ref())
            {
                return ChainCommunicationError::SimulationFailed(reason);
            }
        }
    }
    error.into()
}

/// Connection to an ethereum provider. Useful for querying information about
/// the blockchain.
#[derive(Debug, Clone, new)]
pub struct EthereumProvider<M> {
    provider: Arc<M>,
    domain: HyperlaneDomain,
}

impl<M> HyperlaneChain for EthereumProvider<M>
where
    M: Middleware + 'static,
{
    fn domain(&self) -> &HyperlaneDomain {
        &self.domain
    }

    fn provider(&self) -> Box<dyn HyperlaneProvider> {
        Box::new(EthereumProvider::new(
            self.provider.clone(),
            self.domain.clone(),
        ))
    }
}

/// Methods of provider which are used in submitter
#[async_trait]
pub trait EvmProviderForLander: Send + Sync {
    /// Get the transaction receipt for a given transaction hash
    async fn get_transaction_receipt(
        &self,
        transaction_hash: H256,
    ) -> ChainResult<Option<TransactionReceipt>>;

    /// Get the finalized block number
    async fn get_finalized_block_number(
        &self,
        reorg_period: &EthereumReorgPeriod,
    ) -> ChainResult<u32>;

    /// Get the block for a given block number
    async fn get_block(&self, block_number: BlockNumber) -> ChainResult<Option<Block<EthersH256>>>;

    /// Estimate the gas limit for a transaction
    async fn estimate_gas_limit(
        &self,
        tx: &TypedTransaction,
        function: &Function,
    ) -> ChainResult<U256>;

    /// Batches precursors into a single transaction
    async fn batch(
        &self,
        cache: Arc<Mutex<BatchCache>>,
        batch_contract_address: H256,
        precursors: Vec<(TypedTransaction, Function)>,
        signer: H160,
    ) -> ChainResult<(TypedTransaction, Function)>;

    /// Simulate the batch transaction without sending it to the blockchain
    async fn simulate_batch(
        &self,
        multi_precursor: (TypedTransaction, Function),
    ) -> ChainResult<(Vec<usize>, Vec<(usize, String)>)>;

    /// Estimate the batch transaction, which includes a multi-precursor transaction
    async fn estimate_batch(
        &self,
        multi_precursor: (TypedTransaction, Function),
        precursors: Vec<(TypedTransaction, Function)>,
    ) -> ChainResult<U256>;

    /// Send transaction into blockchain
    async fn send(&self, tx: &TypedTransaction, function: &Function) -> ChainResult<H256>;

    /// Fill and sign a transaction without broadcasting it.
    async fn sign_transaction(&self, tx: &TypedTransaction) -> ChainResult<Bytes>;

    /// Broadcast already signed bytes, allowing callers to record their hash first.
    async fn send_raw_transaction(&self, tx: Bytes) -> ChainResult<H256>;

    /// Read-only call into blockchain which returns a boolean
    async fn check(&self, tx: &TypedTransaction, function: &Function) -> ChainResult<bool>;

    /// Get the next nonce to use for a given address (using the finalized block)
    async fn get_next_nonce_on_finalized_block(
        &self,
        address: &Address,
        reorg_period: &EthereumReorgPeriod,
    ) -> ChainResult<U256>;

    /// Get the native balance of an address at the latest block
    async fn get_balance(&self, address: &Address) -> ChainResult<U256>;

    /// Get the node's legacy gas price, as ethers fills it for an unpriced send
    async fn get_gas_price(&self) -> ChainResult<U256>;

    /// Get the fee history
    async fn fee_history(
        &self,
        block_count: U256,
        last_block: BlockNumber,
        reward_percentiles: &[f64],
    ) -> ChainResult<FeeHistory>;

    /// Estimate the fee for a zkSync transaction
    async fn zk_estimate_fee(
        &self,
        tx: &TypedTransaction,
    ) -> ChainResult<ZksyncEstimateFeeResponse>;

    /// Get default sender
    fn get_signer(&self) -> Option<H160>;

    /// Resolve the EVM chain ID from the ordinary provider.
    async fn get_chain_id(&self) -> ChainResult<u64>;
}

#[async_trait]
impl<M> EvmProviderForLander for EthereumProvider<M>
where
    M: Middleware + 'static,
{
    async fn get_transaction_receipt(
        &self,
        transaction_hash: H256,
    ) -> ChainResult<Option<TransactionReceipt>> {
        let receipt = self
            .provider
            .get_transaction_receipt(transaction_hash)
            .await
            .map_err(ChainCommunicationError::from_other)?;
        Ok(receipt)
    }

    async fn get_finalized_block_number(
        &self,
        reorg_period: &EthereumReorgPeriod,
    ) -> ChainResult<u32> {
        get_finalized_block_number(&*self.provider, reorg_period).await
    }

    async fn get_block(&self, block_number: BlockNumber) -> ChainResult<Option<Block<EthersH256>>> {
        let block = self
            .provider
            .get_block(block_number)
            .await
            .map_err(ChainCommunicationError::from_other)?;
        Ok(block)
    }

    async fn estimate_gas_limit(
        &self,
        tx: &TypedTransaction,
        function: &Function,
    ) -> ChainResult<U256> {
        let contract_call = self.build_contract_call::<()>(tx.clone(), function.clone());
        let gas_limit = contract_call
            .estimate_gas()
            .await
            .map_err(|error| {
                if function.name == "process" {
                    classify_gas_estimate_error(error)
                } else {
                    error.into()
                }
            })?
            .into();
        Ok(gas_limit)
    }

    async fn batch(
        &self,
        cache: Arc<Mutex<BatchCache>>,
        batch_contract_address: H256,
        precursors: Vec<(TypedTransaction, Function)>,
        signer: H160,
    ) -> ChainResult<(TypedTransaction, Function)> {
        let mut multicall = self.create_multicall(cache, batch_contract_address).await?;
        let contract_calls = self.create_contract_calls(precursors);
        let multicall_contract_call = multicall::batch(&mut multicall, contract_calls);

        let mut tx = multicall_contract_call.tx;
        tx.set_from(signer);

        let function = multicall_contract_call.function;

        Ok((tx, function))
    }

    async fn simulate_batch(
        &self,
        multi_precursor: (TypedTransaction, Function),
    ) -> ChainResult<(Vec<usize>, Vec<(usize, String)>)> {
        let (multi_tx, multi_function) = multi_precursor;
        let multicall_contract_call =
            self.build_contract_call::<Vec<MulticallResult>>(multi_tx, multi_function);
        let call_results = multicall_contract_call.call().await?;

        let (successful, failed) = multicall::filter(&call_results);

        Ok((successful, failed))
    }

    async fn estimate_batch(
        &self,
        multi_precursor: (TypedTransaction, Function),
        precursors: Vec<(TypedTransaction, Function)>,
    ) -> ChainResult<U256> {
        let (multi_tx, multi_function) = multi_precursor;
        let multicall_contract_call = self.build_contract_call::<()>(multi_tx, multi_function);
        let contract_calls = self.create_contract_calls(precursors);

        let gas_limit = multicall::estimate(&multicall_contract_call, contract_calls).await?;
        Ok(gas_limit)
    }

    async fn send(&self, tx: &TypedTransaction, function: &Function) -> ChainResult<H256> {
        let contract_call = self.build_contract_call::<()>(tx.clone(), function.clone());
        let pending = contract_call
            .send()
            .await
            .map_err(|e| ChainCommunicationError::CustomError(e.to_string()))?;

        Ok(pending.tx_hash().into())
    }

    async fn sign_transaction(&self, tx: &TypedTransaction) -> ChainResult<Bytes> {
        let signer = self.get_signer().ok_or_else(|| {
            ChainCommunicationError::CustomError("No signer found in provider".into())
        })?;
        let mut tx = tx.clone();
        self.provider
            .fill_transaction(&mut tx, None)
            .await
            .map_err(ChainCommunicationError::from_other)?;
        let signature = self
            .provider
            .sign_transaction(&tx, signer)
            .await
            .map_err(ChainCommunicationError::from_other)?;
        Ok(tx.rlp_signed(&signature))
    }

    async fn send_raw_transaction(&self, tx: Bytes) -> ChainResult<H256> {
        let pending = self
            .provider
            .send_raw_transaction(tx)
            .await
            .map_err(ChainCommunicationError::from_other)?;
        Ok(pending.tx_hash().into())
    }

    async fn check(&self, tx: &TypedTransaction, function: &Function) -> ChainResult<bool> {
        let contract_call = self.build_contract_call::<bool>(tx.clone(), function.clone());
        let success = contract_call
            .call()
            .await
            .map_err(|e| ChainCommunicationError::CustomError(e.to_string()))?;

        Ok(success)
    }

    async fn get_next_nonce_on_finalized_block(
        &self,
        address: &Address,
        reorg_period: &EthereumReorgPeriod,
    ) -> ChainResult<U256> {
        let finalized_block_number = self.get_finalized_block_number(reorg_period).await?;
        self.provider
            .get_transaction_count(
                *address,
                Some(BlockId::Number(BlockNumber::Number(
                    finalized_block_number.into(),
                ))),
            )
            .await
            .map_err(ChainCommunicationError::from_other)
            .map(Into::into)
    }

    async fn get_balance(&self, address: &Address) -> ChainResult<U256> {
        self.provider
            .get_balance(*address, None)
            .await
            .map_err(ChainCommunicationError::from_other)
            .map(Into::into)
    }

    async fn get_gas_price(&self) -> ChainResult<U256> {
        self.provider
            .get_gas_price()
            .await
            .map_err(ChainCommunicationError::from_other)
            .map(Into::into)
    }

    #[instrument(skip(self), ret)]
    async fn fee_history(
        &self,
        block_count: U256,
        last_block: BlockNumber,
        reward_percentiles: &[f64],
    ) -> ChainResult<FeeHistory> {
        self.provider
            .fee_history(block_count, last_block, reward_percentiles)
            .await
            .map_err(ChainCommunicationError::from_other)
    }

    async fn zk_estimate_fee(
        &self,
        tx: &TypedTransaction,
    ) -> ChainResult<ZksyncEstimateFeeResponse> {
        self.provider
            .provider()
            .request("zks_estimateFee", [tx.clone()])
            .await
            .map_err(ChainCommunicationError::from_other)
    }

    fn get_signer(&self) -> Option<H160> {
        self.provider.default_sender()
    }

    async fn get_chain_id(&self) -> ChainResult<u64> {
        self.provider
            .get_chainid()
            .await
            .map(|id| id.as_u64())
            .map_err(ChainCommunicationError::from_other)
    }
}

impl<M> EthereumProvider<M>
where
    M: 'static + Middleware,
{
    /// Create a ContractCall object for a given transaction and function.
    fn build_contract_call<D>(
        &self,
        tx: TypedTransaction,
        function: Function,
    ) -> ContractCall<M, D> {
        ContractCall {
            tx,
            function,
            block: None,
            client: self.provider.clone(),
            datatype: PhantomData::<D>,
        }
    }

    fn create_contract_calls(
        &self,
        precursors: Vec<(TypedTransaction, Function)>,
    ) -> Vec<ContractCall<M, ()>> {
        precursors
            .into_iter()
            .map(|(tx, f)| self.build_contract_call::<()>(tx, f))
            .collect::<Vec<_>>()
    }

    async fn create_multicall(
        &self,
        cache: Arc<Mutex<BatchCache>>,
        batch_contract_address: H256,
    ) -> ChainResult<Multicall<M>> {
        multicall::build_multicall(
            self.provider.clone(),
            self.domain.clone(),
            cache,
            batch_contract_address,
        )
        .await
    }
}

#[async_trait]
impl<M> HyperlaneProvider for EthereumProvider<M>
where
    M: Middleware + 'static,
{
    #[instrument(err, skip(self))]
    #[allow(clippy::blocks_in_conditions)] // TODO: `rustc` 1.80.1 clippy issue
    async fn get_block_by_height(&self, height: u64) -> ChainResult<BlockInfo> {
        let block = get_with_retry_on_none(
            &height,
            |h| self.provider.get_block(*h),
            |h| HyperlaneProviderError::CouldNotFindBlockByHeight(*h),
        )
        .await?;

        let block_height = block
            .number
            .ok_or(HyperlaneProviderError::CouldNotFindBlockByHeight(height))?
            .as_u64();

        if block_height != height {
            Err(HyperlaneProviderError::IncorrectBlockByHeight(
                height,
                block_height,
            ))?;
        }

        let block_hash = block
            .hash
            .ok_or(HyperlaneProviderError::BlockWithoutHash(height))?;

        let block_info = BlockInfo {
            hash: block_hash.into(),
            timestamp: block.timestamp.as_u64(),
            number: block_height,
        };

        Ok(block_info)
    }

    #[instrument(err, skip(self))]
    #[allow(clippy::blocks_in_conditions)] // TODO: `rustc` 1.80.1 clippy issue
    async fn get_txn_by_hash(&self, hash: &H512) -> ChainResult<TxnInfo> {
        let txn = match get_with_retry_on_none(
            hash,
            |h| self.provider.get_transaction(*h),
            |h| HyperlaneProviderError::CouldNotFindTransactionByHash(*h),
        )
        .await
        {
            Ok(txn) => TransactionForInfo::Signed(Box::new(txn)),
            Err(error)
                if self.domain.is_zksync_stack() && caused_by_missing_signature_v(&error) =>
            {
                let txn = get_with_retry_on_none(
                    hash,
                    |h| {
                        self.provider
                            .provider()
                            .request("eth_getTransactionByHash", [EthersH256::from(*h)])
                    },
                    |h| HyperlaneProviderError::CouldNotFindTransactionByHash(*h),
                )
                .await?;
                TransactionForInfo::ZkSyncPriorityOperation(Box::new(txn))
            }
            Err(error) => return Err(error),
        };

        let receipt = self
            .provider
            .get_transaction_receipt(*hash)
            .await
            .map_err(ChainCommunicationError::from_other)?
            .map(|r| -> Result<_, HyperlaneProviderError> {
                Ok(TxnReceiptInfo {
                    block_hash: Some(
                        r.block_hash
                            .ok_or(HyperlaneProviderError::NoReceiptBlockHash)?
                            .into(),
                    ),
                    gas_used: r.gas_used.ok_or(HyperlaneProviderError::NoGasUsed)?.into(),
                    cumulative_gas_used: r.cumulative_gas_used.into(),
                    effective_gas_price: r.effective_gas_price.map(Into::into),
                })
            })
            .transpose()?;

        txn.into_txn_info(*hash, receipt)
    }

    #[instrument(err, skip(self))]
    #[allow(clippy::blocks_in_conditions)] // TODO: `rustc` 1.80.1 clippy issue
    async fn is_contract(&self, address: &H256) -> ChainResult<bool> {
        let code = self
            .provider
            .get_code(ethers_core_types::H160::from(*address), None)
            .await
            .map_err(ChainCommunicationError::from_other)?;
        Ok(!code.is_empty())
    }

    #[instrument(err, skip(self))]
    #[allow(clippy::blocks_in_conditions)] // TODO: `rustc` 1.80.1 clippy issue
    async fn get_balance(&self, address: String) -> ChainResult<U256> {
        // Can't use the address directly as a string, because ethers interprets it
        // as an ENS name rather than an address.
        let addr: Address = address.parse()?;
        let balance = self
            .provider
            .get_balance(addr, None)
            .await
            .map_err(ChainCommunicationError::from_other)?;
        Ok(balance.into())
    }

    async fn get_chain_metrics(&self) -> ChainResult<Option<ChainInfo>> {
        let Some(block) = self
            .provider
            .get_block(BlockNumber::Latest)
            .await
            .map_err(|e| {
                ChainCommunicationError::Other(HyperlaneCustomErrorWrapper::new(Box::new(e)))
            })?
        else {
            tracing::trace!(domain=?self.domain.name(), "Latest block not found");
            return Ok(None);
        };

        let block_number = block
            .number
            .ok_or_else(|| ChainCommunicationError::CustomError("Block number missing".into()))?;

        let chain_metrics = ChainInfo::new(
            block_number.as_u64(),
            block.base_fee_per_gas.map(Into::into),
        );
        Ok(Some(chain_metrics))
    }
}

/// Builder for hyperlane providers.
#[derive(Default)]
pub struct LanderProviderBuilder {
    /// Chain ID resolved by the ordinary provider; avoids contacting private relays at startup.
    pub chain_id: Option<u64>,
}

#[async_trait]
impl BuildableWithProvider for LanderProviderBuilder {
    type Output = Arc<dyn EvmProviderForLander>;
    const NEEDS_SIGNER: bool = true;

    fn signer_chain_id(&self) -> Option<u64> {
        self.chain_id
    }

    // the submitter does not use the ethers submission middleware.
    // it uses its own logic for setting transaction parameters
    // and landing them onchain
    fn uses_ethers_submission_middleware(&self) -> bool {
        false
    }

    async fn build_with_provider<M: Middleware + 'static>(
        &self,
        provider: M,
        _conn: &ConnectionConf,
        locator: &ContractLocator,
    ) -> Self::Output {
        Arc::new(EthereumProvider::new(
            Arc::new(provider),
            locator.domain.clone(),
        ))
    }
}

/// Builder for hyperlane providers.
pub struct HyperlaneProviderBuilder {}

#[async_trait]
impl BuildableWithProvider for HyperlaneProviderBuilder {
    type Output = Box<dyn HyperlaneProvider>;
    const NEEDS_SIGNER: bool = false;

    async fn build_with_provider<M: Middleware + 'static>(
        &self,
        provider: M,
        _conn: &ConnectionConf,
        locator: &ContractLocator,
    ) -> Self::Output {
        Box::new(EthereumProvider::new(
            Arc::new(provider),
            locator.domain.clone(),
        ))
    }
}

/// Call a get function that returns a Result<Option<T>> and retry if the inner
/// option is None. This can happen because the provider has not discovered the
/// object we are looking for yet.
async fn get_with_retry_on_none<T, F, O, E, I, N>(
    id: &I,
    get: F,
    not_found_error: N,
) -> ChainResult<T>
where
    F: Fn(&I) -> O,
    O: Future<Output = Result<Option<T>, E>>,
    E: std::error::Error + Send + Sync + 'static,
    N: Fn(&I) -> HyperlaneProviderError,
{
    for _ in 0..3 {
        if let Some(t) = get(id).await.map_err(ChainCommunicationError::from_other)? {
            return Ok(t);
        } else {
            sleep(Duration::from_secs(5)).await;
            continue;
        };
    }
    Err(not_found_error(id).into())
}

#[cfg(test)]
mod tests {
    use ethers::providers::{MockProvider, Provider, ProviderError};
    use ethers::signers::{LocalWallet, Signer};
    use ethers::types::TransactionRequest;
    use hyperlane_core::KnownHyperlaneDomain;

    use super::*;

    const ABSTRACT_PRIORITY_OPERATION: &str =
        include_str!("fixtures/abstract_priority_operation.json");

    #[tokio::test]
    async fn lander_uses_resolved_chain_id_without_contacting_private_rpc() {
        let mock = MockProvider::new();
        let wallet = ethers::core::k256::SecretKey::from_be_bytes(&[1_u8; 32])
            .map(LocalWallet::from)
            .unwrap();
        let domain = HyperlaneDomain::Known(KnownHyperlaneDomain::Ethereum);
        let locator = ContractLocator {
            domain: &domain,
            address: H256::zero(),
        };
        // No mock response exists at construction: an eth_chainId query fails.
        let provider = LanderProviderBuilder { chain_id: Some(1) }
            .build(
                mock.clone(),
                &ConnectionConf::default(),
                &locator,
                Some(crate::Signers::Local(wallet.clone().with_chain_id(999_u64))),
            )
            .await
            .unwrap();
        let function = ethers::abi::AbiParser::default()
            .parse_function("ping()")
            .unwrap();
        let tx: TypedTransaction = TransactionRequest::new()
            .to(H160::zero())
            .gas(21_000_u64)
            .gas_price(1_u64)
            .nonce(0_u64)
            .data(function.encode_input(&[]).unwrap())
            .into();
        mock.push(EthersH256::zero()).unwrap();
        let signed = provider.sign_transaction(&tx).await.unwrap();
        let mut expected = tx;
        expected.set_from(wallet.address());
        expected.set_chain_id(1_u64);
        let signature = wallet
            .with_chain_id(1_u64)
            .sign_transaction(&expected)
            .await
            .unwrap();
        assert_eq!(signed, expected.rlp_signed(&signature));
        provider.send_raw_transaction(signed.clone()).await.unwrap();
        mock.assert_request("eth_sendRawTransaction", [signed])
            .unwrap();
    }

    #[test]
    fn parses_unsigned_abstract_priority_operation_for_txn_info() {
        let standard_error =
            serde_json::from_str::<Transaction>(ABSTRACT_PRIORITY_OPERATION).unwrap_err();
        assert!(caused_by_missing_signature_v(&standard_error));

        let wrapped_error =
            ChainCommunicationError::from_other(ProviderError::SerdeJson(standard_error));
        assert!(caused_by_missing_signature_v(&wrapped_error));

        let txn = serde_json::from_str::<ZkSyncPriorityOperation>(ABSTRACT_PRIORITY_OPERATION)
            .expect("fixture should decode as a zkSync priority operation");
        let requested_hash = H512::from(EthersH256::from_slice(
            &hex::decode("189f97ad488ed5ea0c5c7eaff458b01c06bd3bb40f4a0132a0405744317f44d0")
                .expect("fixture hash should be valid hex"),
        ));
        let info = TransactionForInfo::ZkSyncPriorityOperation(Box::new(txn))
            .into_txn_info(requested_hash, None)
            .expect("fixture should convert to transaction info");

        assert_eq!(info.hash, requested_hash);
        assert_eq!(info.nonce, 11);
        assert_eq!(info.gas_limit, U256::from(0x4765c_u64));
        assert_eq!(
            info.sender,
            H256::from(H160::from_slice(
                &hex::decode("ccf60863035a3845a2432424000e42146a21e75f")
                    .expect("fixture sender should be valid hex"),
            ))
        );
        assert_eq!(
            info.recipient,
            Some(H256::from(H160::from_slice(
                &hex::decode("9bbdf86b272d224323136e15594fdce487f40ce7")
                    .expect("fixture recipient should be valid hex"),
            )))
        );
        assert_eq!(
            info.raw_input_data.as_deref().map(|input| &input[..4]),
            Some([0xfa, 0x31, 0xde, 0x01].as_slice())
        );
    }

    #[test]
    fn rejects_wrong_type_or_hash_from_unsigned_transaction_fallback() {
        let mut value: serde_json::Value = serde_json::from_str(ABSTRACT_PRIORITY_OPERATION)
            .expect("fixture should be valid JSON");
        value["type"] = serde_json::Value::String("0x2".to_owned());
        let txn = serde_json::from_value::<ZkSyncPriorityOperation>(value)
            .expect("mutated fixture should still decode");
        let requested_hash = H512::from(EthersH256::zero());
        assert!(TransactionForInfo::ZkSyncPriorityOperation(Box::new(txn))
            .into_txn_info(requested_hash, None)
            .is_err());

        let txn = serde_json::from_str::<ZkSyncPriorityOperation>(ABSTRACT_PRIORITY_OPERATION)
            .expect("fixture should decode");
        assert!(TransactionForInfo::ZkSyncPriorityOperation(Box::new(txn))
            .into_txn_info(requested_hash, None)
            .is_err());
    }

    #[tokio::test]
    async fn fetches_abstract_priority_operation_through_narrow_fallback() {
        let mock_provider = Arc::new(MockProvider::new());
        let provider = EthereumProvider::new(
            Arc::new(Provider::new(mock_provider.clone())),
            HyperlaneDomain::Known(KnownHyperlaneDomain::Abstract),
        );
        let fixture: serde_json::Value = serde_json::from_str(ABSTRACT_PRIORITY_OPERATION)
            .expect("fixture should be valid JSON");
        let requested_hash = H512::from(EthersH256::from_slice(
            &hex::decode("189f97ad488ed5ea0c5c7eaff458b01c06bd3bb40f4a0132a0405744317f44d0")
                .expect("fixture hash should be valid hex"),
        ));
        let block_hash = EthersH256::repeat_byte(0x11);
        let receipt = TransactionReceipt {
            block_hash: Some(block_hash),
            gas_used: Some(EthersU256::from(0x23b8d_u64)),
            cumulative_gas_used: EthersU256::zero(),
            effective_gas_price: Some(EthersU256::from(0x2b275d0_u64)),
            ..Default::default()
        };

        // Mock responses are consumed in LIFO order: generic decode, narrow
        // retry, then receipt.
        mock_provider.push(receipt).expect("push receipt response");
        mock_provider
            .push(fixture.clone())
            .expect("push narrow transaction response");
        mock_provider
            .push(fixture)
            .expect("push generic transaction response");

        let info = provider
            .get_txn_by_hash(&requested_hash)
            .await
            .expect("priority operation should be available for enrichment");

        assert_eq!(info.hash, requested_hash);
        assert_eq!(
            info.receipt.as_ref().expect("receipt").block_hash,
            Some(block_hash.into())
        );
        assert_eq!(
            info.receipt.expect("receipt should be present").gas_used,
            U256::from(0x23b8d_u64)
        );
    }

    #[tokio::test]
    async fn rejects_mined_receipt_without_block_hash() {
        let mock = Arc::new(MockProvider::new());
        let provider = EthereumProvider::new(
            Arc::new(Provider::new(mock.clone())),
            HyperlaneDomain::Known(KnownHyperlaneDomain::Ethereum),
        );
        mock.push(TransactionReceipt {
            gas_used: Some(EthersU256::one()),
            ..Default::default()
        })
        .expect("receipt response");
        mock.push(Transaction::default())
            .expect("transaction response");
        let error = provider
            .get_txn_by_hash(&H512::zero())
            .await
            .expect_err("missing receipt identity");
        assert!(error.to_string().contains("receipt block hash"), "{error}");
    }

    #[tokio::test]
    async fn does_not_fallback_for_unsigned_transaction_on_non_zksync_domain() {
        let mock_provider = Arc::new(MockProvider::new());
        let provider = EthereumProvider::new(
            Arc::new(Provider::new(mock_provider.clone())),
            HyperlaneDomain::Known(KnownHyperlaneDomain::Ethereum),
        );
        let fixture: serde_json::Value = serde_json::from_str(ABSTRACT_PRIORITY_OPERATION)
            .expect("fixture should be valid JSON");
        let requested_hash = H512::from(EthersH256::from_slice(
            &hex::decode("189f97ad488ed5ea0c5c7eaff458b01c06bd3bb40f4a0132a0405744317f44d0")
                .expect("fixture hash should be valid hex"),
        ));
        mock_provider
            .push(fixture)
            .expect("push generic transaction response");

        assert!(provider.get_txn_by_hash(&requested_hash).await.is_err());
        let params = [EthersH256::from(requested_hash)];
        mock_provider
            .assert_request("eth_getTransactionByHash", params)
            .expect("generic transaction request should be issued");
        assert!(mock_provider
            .assert_request("eth_getTransactionByHash", params)
            .is_err());
    }

    #[tokio::test]
    async fn does_not_fallback_for_unrelated_decode_error_on_zksync_domain() {
        let mock_provider = Arc::new(MockProvider::new());
        let provider = EthereumProvider::new(
            Arc::new(Provider::new(mock_provider.clone())),
            HyperlaneDomain::Known(KnownHyperlaneDomain::Abstract),
        );
        let requested_hash = H512::from(EthersH256::zero());
        mock_provider
            .push(serde_json::json!("not a transaction"))
            .expect("push malformed transaction response");

        assert!(provider.get_txn_by_hash(&requested_hash).await.is_err());
        let params = [EthersH256::from(requested_hash)];
        mock_provider
            .assert_request("eth_getTransactionByHash", params)
            .expect("generic transaction request should be issued");
        assert!(mock_provider
            .assert_request("eth_getTransactionByHash", params)
            .is_err());
    }

    fn error_string_data(reason: &str) -> serde_json::Value {
        let mut encoded = ethers::utils::id("Error(string)").to_vec();
        encoded.extend(ethers::abi::encode(&[ethers::abi::Token::String(
            reason.into(),
        )]));
        serde_json::to_value(Bytes::from(encoded)).expect("serialize revert data")
    }

    /// JSON-RPC errors for `eth_estimateGas`, with the reason the classifier must
    /// report. `None` means the error is not an execution revert.
    fn estimate_errors() -> Vec<(serde_json::Value, Option<&'static str>)> {
        vec![
            (
                serde_json::json!({"code": 3, "message": "execution reverted: already known"}),
                Some("already known"),
            ),
            (
                serde_json::json!({
                    "code": -32000,
                    "message": "execution reverted",
                    "data": error_string_data("already known"),
                }),
                Some("already known"),
            ),
            (
                serde_json::json!({"code": -32000, "message": "already known"}),
                None,
            ),
        ]
    }

    fn process_call() -> (TypedTransaction, Function) {
        let function = ethers::abi::AbiParser::default()
            .parse_function("process(bytes,bytes)")
            .unwrap();
        let data = function
            .encode_input(&[
                ethers::abi::Token::Bytes(vec![]),
                ethers::abi::Token::Bytes(vec![]),
            ])
            .unwrap();
        let tx = TransactionRequest::new()
            .to(H160::repeat_byte(1))
            .data(data)
            .into();
        (tx, function)
    }

    fn assert_classified(result: ChainResult<U256>, expected: Option<&str>) {
        let error = result.expect_err("estimate must fail");
        match (&error, expected) {
            (ChainCommunicationError::SimulationFailed(reason), Some(expected)) => {
                assert_eq!(reason, expected)
            }
            (ChainCommunicationError::SimulationFailed(_), None) => {
                panic!("node error classified as a revert: {error:?}")
            }
            (_, Some(_)) => panic!("revert not recognised: {error:?}"),
            (_, None) => {}
        }
    }

    /// Serves every HTTP request with the same JSON-RPC error until aborted.
    async fn json_rpc_error_server(
        error: serde_json::Value,
    ) -> (reqwest::Url, tokio::task::JoinHandle<()>) {
        use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("test listener");
        let url = format!(
            "http://{}",
            listener.local_addr().expect("listener address")
        )
        .parse()
        .expect("test URL");
        let body = serde_json::json!({"jsonrpc": "2.0", "id": 1, "error": error}).to_string();
        let response = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        );
        let server = tokio::spawn(async move {
            loop {
                let (socket, _) = listener.accept().await.expect("accept request");
                let mut socket = BufReader::new(socket);
                let mut content_length = 0;
                loop {
                    let mut line = String::new();
                    if socket.read_line(&mut line).await.expect("request header") == 0 {
                        break;
                    }
                    if line == "\r\n" {
                        break;
                    }
                    if let Some((name, value)) = line.split_once(':') {
                        if name.eq_ignore_ascii_case("content-length") {
                            content_length = value.trim().parse::<usize>().expect("length");
                        }
                    }
                }
                let mut request = vec![0; content_length];
                socket.read_exact(&mut request).await.expect("request body");
                socket
                    .get_mut()
                    .write_all(response.as_bytes())
                    .await
                    .expect("send response");
            }
        });
        (url, server)
    }

    /// With a single RPC URL, Lander's provider boxes a `RetryingProviderError`
    /// around the HTTP client error. Built the way `LanderProviderBuilder` builds
    /// it for `RpcConnectionConf::Http`.
    #[tokio::test]
    async fn classifies_estimate_reverts_through_retrying_provider() {
        let wallet = ethers::core::k256::SecretKey::from_be_bytes(&[1_u8; 32])
            .map(LocalWallet::from)
            .unwrap();
        let domain = HyperlaneDomain::Known(KnownHyperlaneDomain::Ethereum);
        let locator = ContractLocator {
            domain: &domain,
            address: H256::zero(),
        };
        for (error, expected) in estimate_errors() {
            let (url, server) = json_rpc_error_server(error.clone()).await;
            let client = crate::rpc_clients::RetryingProvider::new(
                PrometheusJsonRpcClient::new(
                    StatusAwareHttp::new(url, reqwest::Client::new()),
                    hyperlane_metric::prometheus_metric::PrometheusClientMetricsBuilder::default()
                        .build()
                        .unwrap(),
                    Default::default(),
                ),
                None,
                None,
            );
            let provider = LanderProviderBuilder { chain_id: Some(1) }
                .build(
                    client,
                    &ConnectionConf::default(),
                    &locator,
                    Some(crate::Signers::Local(wallet.clone())),
                )
                .await
                .unwrap();
            let (tx, function) = process_call();
            assert_classified(provider.estimate_gas_limit(&tx, &function).await, expected);
            server.abort();
        }
    }

    /// The fallback provider boxes the HTTP client error itself.
    #[tokio::test]
    async fn classifies_estimate_reverts_through_fallback_provider() {
        use crate::rpc_clients::fallback::mock::EthereumProviderMock;
        use hyperlane_core::rpc_clients::FallbackProviderBuilder;

        for (error, expected) in estimate_errors() {
            let mock = EthereumProviderMock::new(None);
            mock.responses
                .estimate_gas_error
                .lock()
                .unwrap()
                .push_back(error.clone());
            let fallback = FallbackProviderBuilder::default()
                .add_providers(vec![mock])
                .build();
            let provider = EthereumProvider::new(
                Arc::new(Provider::new(
                    crate::rpc_clients::EthereumFallbackProvider::new(fallback, false),
                )),
                HyperlaneDomain::Known(KnownHyperlaneDomain::Ethereum),
            );
            let (tx, function) = process_call();
            assert_classified(provider.estimate_gas_limit(&tx, &function).await, expected);
        }
    }

    #[test]
    fn execution_revert_reason_recognises_reverts_only() {
        let error_string = |reason: &str| {
            let mut encoded = ethers::utils::id("Error(string)").to_vec();
            encoded.extend(ethers::abi::encode(&[ethers::abi::Token::String(
                reason.into(),
            )]));
            serde_json::to_value(Bytes::from(encoded)).expect("serialize revert data")
        };
        let rpc = |code: i64, message: &'static str, data: Option<serde_json::Value>| {
            (code, message, data)
        };

        for ((code, message, data), expected) in [
            // Reason in the message.
            (
                rpc(3, "execution reverted: already known", None),
                Some("already known"),
            ),
            // Decoded revert data wins over the message.
            (
                rpc(
                    -32000,
                    "execution reverted",
                    Some(error_string("prefix already known suffix")),
                ),
                Some("prefix already known suffix"),
            ),
            (
                rpc(
                    3,
                    "execution reverted: from message",
                    Some(error_string("from data")),
                ),
                Some("from data"),
            ),
            // Custom error or panic data that is not Error(string).
            (
                rpc(
                    3,
                    "execution reverted",
                    Some(serde_json::json!("0x12345678")),
                ),
                Some("execution reverted"),
            ),
            // Node errors, not reverts.
            (rpc(-32000, "nonce too low", None), None),
            (rpc(-32000, "already known", None), None),
            (
                rpc(
                    -32000,
                    "SERVER_BUSY: execution reverted: already known",
                    None,
                ),
                None,
            ),
            (rpc(-32000, "execution reverted_by_proxy", None), None),
            (rpc(-32603, "execution reverted: already known", None), None),
        ] {
            assert_eq!(
                execution_revert_reason(code, message, data.as_ref()).as_deref(),
                expected,
                "{code} {message} {data:?}"
            );
        }
    }
}
