use std::collections::HashMap;
use std::sync::Arc;

use async_trait::async_trait;
use base64::Engine;
use borsh::{BorshDeserialize, BorshSerialize};
use serializable_account_meta::{SerializableAccountMeta, SimulationReturnData};
use solana_client::rpc_response::Response;
use solana_commitment_config::CommitmentConfig;
use solana_compute_budget_interface::ComputeBudgetInstruction;
use solana_sdk::account::Account;
use solana_sdk::hash::Hash;
use solana_sdk::instruction::{AccountMeta, Instruction};
use solana_sdk::message::v0::Message as MessageV0;
use solana_sdk::message::AddressLookupTableAccount;
use solana_sdk::message::{Message, VersionedMessage};
use solana_sdk::pubkey::Pubkey;
use solana_sdk::signature::Signature;
use solana_sdk::signer::Signer;
use solana_sdk::transaction::{Transaction, VersionedTransaction};
use solana_transaction_status::{
    option_serializer::OptionSerializer, EncodedTransactionWithStatusMeta, UiConfirmedBlock,
    UiTransaction, UiTransactionStatusMeta,
};
use solana_transaction_status::{TransactionStatus, UiReturnDataEncoding};
use tokio::sync::{OnceCell, RwLock};
use tracing::warn;

use hyperlane_core::{
    utils::to_atto, BlockInfo, ChainCommunicationError, ChainInfo, ChainResult,
    FinalizedEventState, HyperlaneChain, HyperlaneDomain, HyperlaneProvider,
    HyperlaneProviderError, NativeToken, TxnInfo, TxnReceiptInfo, H256, H512, U256,
};
use hyperlane_sealevel_interchain_security_module_interface::{
    InterchainSecurityModuleInstruction, VerifyInstruction, VERIFY_ACCOUNT_METAS_PDA_SEEDS,
};

use crate::alt::{fetch_alt, NonEmptyAltAddresses};
use crate::error::HyperlaneSealevelError;
use crate::fallback::{SealevelFallbackRpcClient, SubmitSealevelRpc};
use crate::priority_fee::PriorityFeeOracle;
use crate::provider::recipient::RecipientProvider;
use crate::provider::transaction::{parsed_message, txn};
use crate::tx_type::SealevelTxType;
use crate::utils::{decode_h256, decode_h512, decode_pubkey};
use crate::{ConnectionConf, SealevelKeypair, SealevelTransactionFormat, TransactionSubmitter};
use hyperlane_core::utils::read_concurrently;

mod recipient;
pub(crate) mod transaction;

type AltAccountCell =
    Arc<OnceCell<Result<Arc<AddressLookupTableAccount>, Arc<ChainCommunicationError>>>>;

const COMPUTE_UNIT_MULTIPLIER_NUMERATOR: u32 = 11;
const COMPUTE_UNIT_MULTIPLIER_DENOMINATOR: u32 = 10;

const PRIORITY_FEE_MULTIPLIER_NUMERATOR: u64 = 110;
const PRIORITY_FEE_MULTIPLIER_DENOMINATOR: u64 = 100;

/// The max amount of compute units for a transaction.
const MAX_COMPUTE_UNITS: u32 = 1_400_000;

/// Transaction cost estimate
#[derive(Debug, serde::Serialize, serde::Deserialize, Clone, PartialEq, Eq)]
pub struct SealevelTxCostEstimate {
    /// Compute units estimate
    pub compute_units: u32,
    /// Compute unit price estimate
    pub compute_unit_price_micro_lamports: u64,
}

impl Default for SealevelTxCostEstimate {
    fn default() -> Self {
        Self {
            compute_units: MAX_COMPUTE_UNITS,
            compute_unit_price_micro_lamports: 0,
        }
    }
}

/// Methods of provider which are used in submitter
#[async_trait]
#[allow(clippy::too_many_arguments)]
pub trait SealevelProviderForLander: Send + Sync {
    /// Creates Sealevel transaction for instruction.
    /// Solana uses v1. On other SVM chains, `alt_addresses` selects legacy or v0.
    async fn create_transaction_for_instruction<'a>(
        &self,
        compute_unit_limit: u32,
        compute_unit_price_micro_lamports: u64,
        instruction: Instruction,
        payer: &'a SealevelKeypair,
        tx_submitter: Arc<dyn TransactionSubmitter>,
        sign: bool,
        alt_addresses: &SealevelTransactionFormat,
        additional_signers: &'a [&'a SealevelKeypair],
    ) -> ChainResult<SealevelTxType>;

    /// Estimates cost for Sealevel instruction.
    /// Uses the same transaction representation as submission.
    async fn get_estimated_costs_for_instruction(
        &self,
        instruction: Instruction,
        payer: &SealevelKeypair,
        tx_submitter: Arc<dyn TransactionSubmitter>,
        priority_fee_oracle: Arc<dyn PriorityFeeOracle>,
        alt_addresses: &SealevelTransactionFormat,
    ) -> ChainResult<SealevelTxCostEstimate>;

    /// Waits for Sealevel transaction confirmation with processed commitment level
    async fn wait_for_transaction_confirmation(
        &self,
        transaction: &SealevelTxType,
    ) -> ChainResult<()>;

    /// Confirm transaction
    async fn confirm_transaction(
        &self,
        signature: Signature,
        commitment: CommitmentConfig,
    ) -> ChainResult<bool>;

    /// Request account with processed commitment level
    /// We use this method to identify if payload was or was not reverted
    /// by checking if the account exists. That's why if the account
    /// exits at the processed commitment level (as opposite to finalized),
    /// it should be enough.
    async fn get_account(&self, account: Pubkey) -> ChainResult<Option<Account>>;
}

pub(crate) fn block_info(slot: u64, block: UiConfirmedBlock) -> ChainResult<BlockInfo> {
    let timestamp = block
        .block_time
        .ok_or(HyperlaneProviderError::CouldNotFindBlockByHeight(slot))?;
    Ok(BlockInfo {
        hash: decode_h256(&block.blockhash)?,
        timestamp: timestamp as u64,
        number: slot,
    })
}

/// A wrapper around a Sealevel provider to get generic blockchain information.
#[derive(Clone)]
pub struct SealevelProvider {
    rpc_client: SealevelFallbackRpcClient,
    domain: HyperlaneDomain,
    pub(crate) use_v1_transactions: bool,
    native_token: NativeToken,
    recipient_provider: RecipientProvider,
    /// Lazily fetched ALT cache for transaction size reduction.
    /// Maps ALT address to fetched account data. ALTs are assumed static once fetched.
    /// Note: Keep the number of different ALTs small to avoid memory bloat.
    alt_cache: Arc<RwLock<HashMap<Pubkey, AltAccountCell>>>,
    /// Materialized ALT sets in compile order. This avoids cloning every ALT's
    /// account-address vector for every simulation and submission.
    alt_set_cache: Arc<RwLock<HashMap<NonEmptyAltAddresses, Arc<[AddressLookupTableAccount]>>>>,
}

impl std::fmt::Debug for SealevelProvider {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SealevelProvider")
            .field("domain", &self.domain)
            .finish_non_exhaustive()
    }
}

#[async_trait]
impl SealevelProviderForLander for SealevelProvider {
    /// Creates a transaction for a given instruction.
    /// Solana uses v1. On other SVM chains, `alt_addresses` selects legacy or v0.
    /// If `sign` is true, the transaction will be signed.
    async fn create_transaction_for_instruction<'a>(
        &self,
        compute_unit_limit: u32,
        compute_unit_price_micro_lamports: u64,
        instruction: Instruction,
        payer: &'a SealevelKeypair,
        tx_submitter: Arc<dyn TransactionSubmitter>,
        sign: bool,
        alt_addresses: &SealevelTransactionFormat,
        additional_signers: &'a [&'a SealevelKeypair],
    ) -> ChainResult<SealevelTxType> {
        let fee_instruction = tx_submitter.get_priority_fee_instruction(
            compute_unit_price_micro_lamports,
            compute_unit_limit.into(),
            &payer.pubkey(),
        );

        // Get blockhash for signed transactions
        let recent_blockhash = if sign {
            // Getting the finalized blockhash eliminates the chance the blockhash
            // gets reorged out, causing the tx to be invalid. The tradeoff is this
            // will cause the tx to expire in about 47 seconds (instead of the typical 60).
            self.rpc_client()
                .get_latest_blockhash_with_commitment(CommitmentConfig::finalized())
                .await
                .map_err(ChainCommunicationError::from_other)?
        } else {
            Hash::default()
        };

        let signers = sign.then(|| {
            std::iter::once(payer.keypair())
                .chain(additional_signers.iter().map(|s| s.keypair()))
                .collect::<Vec<_>>()
        });

        if self.use_v1_transactions {
            // RPC submitters price compute in the header. Jito tips remain transfers.
            let (instructions, price) =
                if fee_instruction.program_id == solana_sdk_ids::compute_budget::id() {
                    (vec![instruction], Some(compute_unit_price_micro_lamports))
                } else {
                    (vec![fee_instruction, instruction], None)
                };
            return crate::v1::build(
                &payer.pubkey(),
                &instructions,
                recent_blockhash,
                compute_unit_limit,
                price,
                signers.as_deref(),
            );
        }
        let instructions = vec![
            ComputeBudgetInstruction::set_compute_unit_limit(compute_unit_limit),
            fee_instruction,
            instruction,
        ];

        match alt_addresses {
            SealevelTransactionFormat::V0 { alt_addresses } => {
                // Lazily fetch any ALTs not already cached, preserving config order so
                // account indexes stay deterministic across runs.
                let alt_accounts = self.get_or_fetch_alts(alt_addresses).await?;

                let message = MessageV0::try_compile(
                    &payer.pubkey(),
                    &instructions,
                    alt_accounts.as_ref(),
                    recent_blockhash,
                )
                .map_err(ChainCommunicationError::from_other)?;

                let message = VersionedMessage::V0(message);
                let versioned_tx = if let Some(signers) = &signers {
                    VersionedTransaction::try_new(message, signers)
                        .map_err(ChainCommunicationError::from_other)?
                } else {
                    let num_required_signatures =
                        usize::from(message.header().num_required_signatures);
                    VersionedTransaction {
                        signatures: vec![Signature::default(); num_required_signatures],
                        message,
                    }
                };

                Ok(SealevelTxType::Versioned(versioned_tx))
            }
            SealevelTransactionFormat::Legacy => {
                // No ALT - use pure legacy Transaction (NOT wrapped in VersionedTransaction)
                let message = Message::new(&instructions, Some(&payer.pubkey()));
                let mut legacy_tx = Transaction::new_unsigned(message);
                if let Some(signers) = &signers {
                    legacy_tx
                        .try_sign(signers, recent_blockhash)
                        .map_err(ChainCommunicationError::from_other)?;
                }
                Ok(SealevelTxType::Legacy(legacy_tx))
            }
        }
    }

    /// Gets the estimated costs for a given instruction.
    /// The return value is `Some(SealevelTxCostEstimate)` if the instruction was successfully simulated,
    /// `None` if the simulation failed.
    async fn get_estimated_costs_for_instruction(
        &self,
        instruction: Instruction,
        payer: &SealevelKeypair,
        tx_submitter: Arc<dyn TransactionSubmitter>,
        priority_fee_oracle: Arc<dyn PriorityFeeOracle>,
        alt_addresses: &SealevelTransactionFormat,
    ) -> ChainResult<SealevelTxCostEstimate> {
        // Build a transaction that sets the max compute units and a dummy compute unit price.
        // This is used for simulation to get the actual compute unit limit. We set dummy values
        // for the compute unit limit and price because we want to include the instructions that
        // set these in the cost estimate.
        let simulation_tx = self
            .create_transaction_for_instruction(
                MAX_COMPUTE_UNITS,
                0,
                instruction,
                payer,
                tx_submitter,
                false,
                alt_addresses,
                &[],
            )
            .await?;

        // Both reads depend only on the built transaction. Complete the oracle
        // read even if simulation fails, keeping simulation errors first.
        let (simulation_result, priority_fee) = tokio::join!(
            self.rpc_client().simulate_sealevel_tx(&simulation_tx),
            priority_fee_oracle.get_priority_fee(&simulation_tx),
        );
        let simulation_result = simulation_result?;

        // If there was an error in the simulation result, return an error.
        if simulation_result.err.is_some() {
            // Log the wire tx for replay. Base64 is linear and is the encoding
            // simulateTransaction accepts; base58 is quadratic in tx size.
            // A serialization error must not replace the simulation error.
            let tx_base64 = simulation_tx
                .wire_bytes()
                .map(|bytes| base64::engine::general_purpose::STANDARD.encode(bytes))
                .unwrap_or_else(|e| format!("<wire_bytes failed: {e}>"));
            tracing::error!(
                ?simulation_result,
                tx_base64,
                "Simulation failed - transaction for replay"
            );
            return Err(ChainCommunicationError::from_other_str(
                format!("Error in simulation result: {:?}", simulation_result.err).as_str(),
            ));
        } else {
            tracing::debug!(?simulation_result, "Got simulation result for transaction");
        }

        // Get the compute units used in the simulation result, requiring
        // that it is greater than 0.
        let simulation_compute_units: u32 = simulation_result
            .units_consumed
            .unwrap_or_default()
            .try_into()
            .map_err(ChainCommunicationError::from_other)?;
        if simulation_compute_units == 0 {
            return Err(ChainCommunicationError::from_other_str(
                "Empty or zero compute units returned in simulation result",
            ));
        }

        // Bump the compute units to be conservative
        let simulation_compute_units = MAX_COMPUTE_UNITS.min(
            simulation_compute_units
                .saturating_mul(COMPUTE_UNIT_MULTIPLIER_NUMERATOR)
                .saturating_div(COMPUTE_UNIT_MULTIPLIER_DENOMINATOR),
        );

        let mut priority_fee = priority_fee?;

        if let Ok(max_priority_fee) = std::env::var("SVM_MAX_PRIORITY_FEE") {
            let max_priority_fee = max_priority_fee.parse()?;
            if priority_fee > max_priority_fee {
                tracing::info!(
                    priority_fee,
                    max_priority_fee,
                    "Estimated priority fee is very high, capping to a max",
                );
                priority_fee = max_priority_fee;
            }
        }

        let priority_fee_numerator: u64 = std::env::var("SVM_PRIORITY_FEE_NUMERATOR")
            .ok()
            .and_then(|s| s.parse::<u64>().ok())
            .unwrap_or(PRIORITY_FEE_MULTIPLIER_NUMERATOR);

        // Bump the priority fee to be conservative
        let priority_fee = priority_fee
            .saturating_mul(priority_fee_numerator)
            .saturating_div(PRIORITY_FEE_MULTIPLIER_DENOMINATOR);

        Ok(SealevelTxCostEstimate {
            compute_units: simulation_compute_units,
            compute_unit_price_micro_lamports: priority_fee,
        })
    }

    /// Polls the RPC until the transaction is confirmed or the blockhash
    /// expires.
    /// Standalone logic stolen from Solana's non-blocking client,
    /// decoupled from the sending of a transaction.
    async fn wait_for_transaction_confirmation(
        &self,
        transaction: &SealevelTxType,
    ) -> ChainResult<()> {
        let signature = transaction.signature().ok_or_else(|| {
            ChainCommunicationError::from_other_str("No signature in transaction")
        })?;

        const GET_STATUS_RETRIES: usize = usize::MAX;

        let recent_blockhash = transaction.blockhash();

        for status_retry in 0..GET_STATUS_RETRIES {
            let signature_statuses: Response<Vec<Option<TransactionStatus>>> = self
                .rpc_client()
                .get_signature_statuses(&[*signature])
                .await?;
            let signature_status = signature_statuses.value.first().cloned().flatten();
            match signature_status {
                Some(_) => return Ok(()),
                None => {
                    if !self
                        .rpc_client()
                        .is_blockhash_valid(recent_blockhash)
                        .await?
                    {
                        // Block hash is not found by some reason
                        break;
                    } else if cfg!(not(test))
                        // Ignore sleep at last step.
                        && status_retry < GET_STATUS_RETRIES
                    {
                        // Retry twice a second
                        tokio::time::sleep(std::time::Duration::from_millis(500)).await;
                        continue;
                    }
                }
            }
        }

        Err(ChainCommunicationError::from_other(
            solana_client::rpc_request::RpcError::ForUser(
                "unable to confirm transaction. \
                This can happen in situations such as transaction expiration \
                and insufficient fee-payer funds"
                    .to_string(),
            ),
        ))
    }

    async fn confirm_transaction(
        &self,
        signature: Signature,
        commitment: CommitmentConfig,
    ) -> ChainResult<bool> {
        self.rpc_client()
            .confirm_transaction_with_commitment(signature, commitment)
            .await
    }

    async fn get_account(&self, account: Pubkey) -> ChainResult<Option<Account>> {
        self.rpc_client()
            .get_account_option_with_commitment(account, CommitmentConfig::processed())
            .await
    }
}

impl SealevelProvider {
    /// Constructor.
    pub fn new(
        rpc_client: SealevelFallbackRpcClient,
        domain: HyperlaneDomain,
        contract_addresses: &[H256],
        conf: &ConnectionConf,
    ) -> Self {
        let native_token = conf.native_token.clone();
        let recipient_provider = RecipientProvider::new(contract_addresses);
        Self {
            rpc_client,
            domain,
            native_token,
            use_v1_transactions: conf.max_supported_transaction_version == 1,
            recipient_provider,
            alt_cache: Arc::new(RwLock::new(HashMap::new())),
            alt_set_cache: Arc::new(RwLock::new(HashMap::new())),
        }
    }

    /// Lazily fetches each ALT from the chain if not already cached.
    ///
    /// Order is preserved: `MessageV0::try_compile` assigns account indexes by ALT
    /// position, so a stable order keeps compiled transactions deterministic.
    async fn get_or_fetch_alts(
        &self,
        alt_addresses: &NonEmptyAltAddresses,
    ) -> ChainResult<Arc<[AddressLookupTableAccount]>> {
        {
            let cache = self.alt_set_cache.read().await;
            if let Some(alt_accounts) = cache.get(alt_addresses) {
                return Ok(Arc::clone(alt_accounts));
            }
        }

        let alt_accounts = read_concurrently(alt_addresses.as_slice(), |alt_address| async move {
            self.get_or_fetch_alt(*alt_address)
                .await
                .map(|account| (*account).clone())
        })
        .await?;
        let alt_accounts: Arc<[AddressLookupTableAccount]> = alt_accounts.into();

        let mut cache = self.alt_set_cache.write().await;
        let cached = cache
            .entry(alt_addresses.clone())
            .or_insert_with(|| Arc::clone(&alt_accounts));
        Ok(Arc::clone(cached))
    }

    /// Lazily fetches an ALT from the chain if not already cached.
    /// Returns the cached or newly fetched ALT account.
    async fn get_or_fetch_alt(
        &self,
        alt_address: Pubkey,
    ) -> ChainResult<Arc<AddressLookupTableAccount>> {
        let cached = self.alt_cache.read().await.get(&alt_address).cloned();
        let cell = match cached {
            Some(cell) => cell,
            None => self
                .alt_cache
                .write()
                .await
                .entry(alt_address)
                .or_default()
                .clone(),
        };
        // Store the whole result so current waiters share failures too, rather
        // than retrying one at a time as get_or_try_init would. Cancellation
        // still lets another waiter take over the unfinished initialization.
        let result = cell
            .get_or_init(|| async {
                let account = Arc::new(
                    fetch_alt(&self.rpc_client, alt_address)
                        .await
                        .map_err(Arc::new)?,
                );
                tracing::info!(
                    domain = %self.domain,
                    alt_address = %alt_address,
                    num_accounts = account.addresses.len(),
                    "Fetched and cached ALT"
                );
                Ok(account)
            })
            .await;
        if result.is_err() {
            let mut cache = self.alt_cache.write().await;
            // A delayed waiter must not evict a newer retry's cell.
            if cache
                .get(&alt_address)
                .is_some_and(|cached| Arc::ptr_eq(cached, &cell))
            {
                cache.remove(&alt_address);
            }
        }
        result.clone().map_err(ChainCommunicationError::from_other)
    }

    /// Get an rpc client
    pub fn rpc_client(&self) -> &SealevelFallbackRpcClient {
        &self.rpc_client
    }

    fn validate_transaction(hash: &H512, txn: &UiTransaction) -> ChainResult<()> {
        let received_signature = txn
            .signatures
            .first()
            .ok_or(HyperlaneSealevelError::UnsignedTransaction(Box::new(*hash)))?;
        let received_hash = decode_h512(received_signature)?;

        if &received_hash != hash {
            Err(Into::<ChainCommunicationError>::into(
                HyperlaneSealevelError::IncorrectTransaction(
                    Box::new(*hash),
                    Box::new(received_hash),
                ),
            ))?;
        }
        Ok(())
    }

    fn sender(hash: &H512, txn: &UiTransaction) -> ChainResult<H256> {
        let message = parsed_message(txn)?;

        let signer = message
            .account_keys
            .first()
            .ok_or(HyperlaneSealevelError::UnsignedTransaction(Box::new(*hash)))?;
        let pubkey = decode_pubkey(&signer.pubkey)?;
        let sender = H256::from_slice(&pubkey.to_bytes());
        Ok(sender)
    }

    fn gas(meta: &UiTransactionStatusMeta) -> ChainResult<U256> {
        let OptionSerializer::Some(gas) = meta.compute_units_consumed else {
            Err(HyperlaneSealevelError::EmptyComputeUnitsConsumed)?
        };

        Ok(U256::from(gas))
    }

    /// Extracts and converts fees into atto (10^-18) units.
    ///
    /// We convert fees into atto units since otherwise a compute unit price (gas price)
    /// becomes smaller than 1 lamport (or 1 unit of native token) and the price is rounded
    /// to zero. We normalise the gas price for all the chain to be expressed in atto units.
    fn fee(&self, meta: &UiTransactionStatusMeta) -> ChainResult<U256> {
        let amount_in_native_denom = U256::from(meta.fee);

        to_atto(amount_in_native_denom, self.native_token.decimals).ok_or(
            ChainCommunicationError::CustomError("Overflow in calculating fees".to_owned()),
        )
    }

    fn meta(txn: &EncodedTransactionWithStatusMeta) -> ChainResult<&UiTransactionStatusMeta> {
        let meta = txn
            .meta
            .as_ref()
            .ok_or(HyperlaneSealevelError::EmptyMetadata)?;
        Ok(meta)
    }

    /// Builds a transaction with estimated costs for a given instruction.
    /// Solana uses v1. Other SVM chains retain their configured legacy/v0 format.
    ///
    /// `additional_signers` are extra keypairs that must co-sign the transaction (e.g. the
    /// identity keypair when a TrustedRelayer ISM is in use). Pass an empty slice when not
    /// needed.
    pub async fn build_estimated_tx_for_instruction(
        &self,
        instruction: Instruction,
        payer: &SealevelKeypair,
        tx_submitter: Arc<dyn TransactionSubmitter>,
        priority_fee_oracle: Arc<dyn PriorityFeeOracle>,
        alt_addresses: SealevelTransactionFormat,
        additional_signers: &[&SealevelKeypair],
    ) -> ChainResult<SealevelTxType> {
        // Get the estimated costs for the instruction.
        let SealevelTxCostEstimate {
            compute_units,
            compute_unit_price_micro_lamports,
        } = self
            .get_estimated_costs_for_instruction(
                instruction.clone(),
                payer,
                tx_submitter.clone(),
                priority_fee_oracle,
                &alt_addresses,
            )
            .await?;

        tracing::info!(
            ?compute_units,
            ?compute_unit_price_micro_lamports,
            "Got compute units and compute unit price / priority fee for transaction"
        );

        self.create_transaction_for_instruction(
            compute_units,
            compute_unit_price_micro_lamports,
            instruction,
            payer,
            tx_submitter,
            true,
            &alt_addresses,
            additional_signers,
        )
        .await
    }

    /// Simulates an Instruction that will return a list of AccountMetas.
    pub async fn get_account_metas(
        &self,
        payer: &SealevelKeypair,
        instruction: Instruction,
    ) -> ChainResult<Vec<AccountMeta>> {
        // If there's no data at all, default to an empty vec.
        let account_metas = self
            .simulate_instruction::<SimulationReturnData<Vec<SerializableAccountMeta>>>(
                &payer.pubkey(),
                instruction,
            )
            .await?
            .map(|serializable_account_metas| {
                serializable_account_metas
                    .return_data
                    .into_iter()
                    .map(|serializable_account_meta| serializable_account_meta.into())
                    .collect()
            })
            .unwrap_or_else(Vec::new);

        Ok(account_metas)
    }

    /// Runs a fixpoint loop over `VerifyAccountMetas` on `ism` until the returned
    /// account set converges, then returns it.  Callers are responsible for any
    /// post-processing (e.g. signer-stripping via `sanitize_dynamic_accounts`).
    pub async fn get_ism_verify_account_metas(
        &self,
        payer: &Pubkey,
        ism: Pubkey,
        metadata: Vec<u8>,
        message: Vec<u8>,
    ) -> ChainResult<Vec<AccountMeta>> {
        let (vam_pda, _) = Pubkey::find_program_address(VERIFY_ACCOUNT_METAS_PDA_SEEDS, &ism);

        const MAX_VAM_ITERATIONS: usize = 10;
        let mut accounts = vec![AccountMeta::new(vam_pda, false)];

        let instruction_data =
            InterchainSecurityModuleInstruction::VerifyAccountMetas(VerifyInstruction {
                metadata,
                message,
            })
            .encode()
            .map_err(ChainCommunicationError::from_other)?;

        for _ in 0..MAX_VAM_ITERATIONS {
            let ix = Instruction::new_with_bytes(ism, &instruction_data, accounts.clone());
            let result: Vec<AccountMeta> = self
                .simulate_instruction::<SimulationReturnData<Vec<SerializableAccountMeta>>>(
                    payer, ix,
                )
                .await?
                .map(|s| s.return_data.into_iter().map(|m| m.into()).collect())
                .unwrap_or_default();

            // Converged when the full AccountMeta list (pubkeys AND flags) stabilises.
            // Key-only comparison would miss is_writable/is_signer flips: the
            // last iteration's flags would silently take effect.
            if result == accounts {
                return Ok(result);
            }
            accounts = result;
        }

        Err(ChainCommunicationError::from_other_str(
            "ISM verify account metas did not converge within MAX_VAM_ITERATIONS iterations",
        ))
    }

    /// Simulates an instruction, and attempts to deserialize it into a T.
    /// If no return data at all was returned, returns Ok(None).
    /// If some return data was returned but deserialization was unsuccessful,
    /// an Err is returned.
    pub async fn simulate_instruction<T: BorshDeserialize + BorshSerialize>(
        &self,
        pubkey: &Pubkey,
        instruction: Instruction,
    ) -> ChainResult<Option<T>> {
        // Simulation already sets replace_recent_blockhash=true and disables
        // signature verification, so fetching a blockhash adds an unused RPC.
        let transaction = if self.use_v1_transactions {
            crate::v1::build(
                pubkey,
                &[instruction],
                Hash::default(),
                MAX_COMPUTE_UNITS,
                None,
                None,
            )?
        } else {
            Transaction::new_unsigned(Message::new(&[instruction], Some(pubkey))).into()
        };
        let simulation = self.rpc_client().simulate_sealevel_tx(&transaction).await?;

        if let Some(err) = simulation.err {
            return Err(ChainCommunicationError::from_other(err));
        }

        if let Some(return_data) = simulation.return_data {
            let bytes = match return_data.data.1 {
                UiReturnDataEncoding::Base64 => base64::engine::general_purpose::STANDARD
                    .decode(return_data.data.0)
                    .map_err(ChainCommunicationError::from_other)?,
            };

            // Workaround for when the response is missing the trailing byte expected as a workaround in SimulationReturnData
            // here https://github.com/hyperlane-xyz/hyperlane-monorepo/blob/25c1d1fb4341bbafeaca5a858e357cbf18c57293/rust/sealevel/libraries/serializable-account-meta/src/lib.rs#L32
            // The return data struct includes a non-zero trailing_byte field to work around Solana's bug where return data ending with zero bytes
            // gets truncated. However, some programs may return data without this trailing byte,
            // causing Borsh deserialization to fail with "Unexpected length of input".
            //
            // If deserialization fails with this specific error, we retry by adding the missing
            // trailing byte (255) to match the expected SimulationReturnData format.
            let decoded_data = match T::try_from_slice(bytes.as_slice()) {
                Ok(data) => data,
                Err(e) if e.to_string().contains("Unexpected length of input") => {
                    // Try adding the expected trailing byte (255) for SimulationReturnData
                    let mut bytes_with_trailing = bytes.clone();
                    bytes_with_trailing.push(255u8);
                    T::try_from_slice(bytes_with_trailing.as_slice())
                        .map_err(|_| ChainCommunicationError::from_other(e))?
                }
                Err(e) => return Err(ChainCommunicationError::from_other(e)),
            };

            return Ok(Some(decoded_data));
        }

        Ok(None)
    }
}

impl HyperlaneChain for SealevelProvider {
    fn domain(&self) -> &HyperlaneDomain {
        &self.domain
    }

    fn provider(&self) -> Box<dyn HyperlaneProvider> {
        Box::new(self.clone())
    }
}

#[async_trait]
impl HyperlaneProvider for SealevelProvider {
    async fn get_block_by_height(&self, slot: u64) -> ChainResult<BlockInfo> {
        block_info(slot, self.rpc_client.get_block_info(slot).await?)
    }

    async fn finalized_state_after_pruning(
        &self,
        checkpoint: u64,
        mailbox: H256,
        hook: H256,
        paymaster: H256,
    ) -> ChainResult<Option<FinalizedEventState>> {
        // The Sealevel mailbox is the Merkle hook and emits one leaf per dispatch.
        if hook != mailbox {
            return Ok(None);
        }
        self.rpc_client
            .finalized_state_after_pruning(checkpoint, self.domain.id(), mailbox, paymaster)
            .await
    }

    fn is_block_unavailable(&self, error: &ChainCommunicationError) -> bool {
        crate::error::is_get_block_unresolvable_after_retries(error)
    }

    /// TODO This method is superfluous for Solana.
    /// Since we have to request full block to find transaction hash and transaction index
    /// for Solana, we have all the data about transaction mach earlier before this
    /// method is invoked.
    /// We can refactor abstractions so that our chain-agnostic code is more suitable
    /// for all chains, not only Ethereum-like chains.
    async fn get_txn_by_hash(&self, hash: &H512) -> ChainResult<TxnInfo> {
        let signature = Signature::try_from(hash.as_bytes()).map_err(|e| {
            ChainCommunicationError::from_other_str(&format!("Invalid signature: {e}"))
        })?;

        let txn_confirmed = self.rpc_client.get_transaction(signature).await?;
        let txn_with_meta = &txn_confirmed.transaction;

        let txn = txn(txn_with_meta)?;

        Self::validate_transaction(hash, txn)?;
        let sender = Self::sender(hash, txn)?;
        let recipient = self.recipient_provider.recipient(hash, txn)?;
        let meta = Self::meta(txn_with_meta)?;
        let gas_used = Self::gas(meta)?;
        let fee = self.fee(meta)?;

        if fee < gas_used {
            warn!(tx_hash = ?hash, ?fee, ?gas_used, "calculated fee is less than gas used. it will result in zero gas price");
        }

        let gas_price = fee.checked_div(gas_used);

        let receipt = TxnReceiptInfo {
            block_hash: None,
            gas_used,
            cumulative_gas_used: gas_used,
            effective_gas_price: gas_price,
        };

        Ok(TxnInfo {
            hash: *hash,
            gas_limit: gas_used,
            max_priority_fee_per_gas: None,
            max_fee_per_gas: None,
            gas_price,
            nonce: 0,
            sender,
            recipient: Some(recipient),
            receipt: Some(receipt),
            raw_input_data: None,
        })
    }

    async fn is_contract(&self, _address: &H256) -> ChainResult<bool> {
        // FIXME
        Ok(true)
    }

    async fn get_balance(&self, address: String) -> ChainResult<U256> {
        let pubkey = decode_pubkey(&address)?;
        self.rpc_client.get_balance(pubkey).await
    }

    async fn get_chain_metrics(&self) -> ChainResult<Option<ChainInfo>> {
        let slot = self.rpc_client.get_slot_raw().await?;
        let chain_info = ChainInfo {
            block_height: slot,
            min_gas_price: None,
        };
        Ok(Some(chain_info))
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Mutex;

    use hyperlane_core::{rpc_clients::FallbackProvider, KnownHyperlaneDomain};
    use serde_json::{json, Value};
    use solana_client::{
        client_error::Result as ClientResult,
        nonblocking::rpc_client::RpcClient,
        rpc_client::RpcClientConfig,
        rpc_request::RpcRequest,
        rpc_sender::{RpcSender, RpcTransportStats},
    };

    use super::*;
    use crate::client::SealevelRpcClient;

    #[derive(Clone, Default)]
    struct RecordingRpcSender {
        calls: Arc<Mutex<Vec<(RpcRequest, Value)>>>,
        slot: u64,
        accounts: Arc<Mutex<HashMap<Pubkey, Vec<u8>>>>,
        simulation_accounts: Vec<AccountMeta>,
        simulation_barrier: Option<Arc<tokio::sync::Barrier>>,
        simulation_failure: bool,
        account_gate: Option<Arc<tokio::sync::Notify>>,
        account_waiters: Arc<std::sync::atomic::AtomicUsize>,
        fail_accounts: Arc<std::sync::atomic::AtomicBool>,
    }

    #[async_trait]
    impl RpcSender for RecordingRpcSender {
        async fn send(&self, request: RpcRequest, params: Value) -> ClientResult<Value> {
            self.calls
                .lock()
                .expect("recording sender mutex should not be poisoned")
                .push((request, params.clone()));
            // Ensure concurrent callers overlap while a fetch is in flight.
            tokio::task::yield_now().await;
            let response = match &request {
                RpcRequest::GetSlot => json!(self.slot),
                RpcRequest::GetVersion => json!({"solana-core": "3.0.0", "feature-set": 1}),
                RpcRequest::GetAccountInfo => {
                    if let Some(gate) = &self.account_gate {
                        let wait = gate.notified();
                        tokio::pin!(wait);
                        wait.as_mut().enable();
                        self.account_waiters
                            .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                        wait.await;
                    }
                    if self.fail_accounts.load(std::sync::atomic::Ordering::SeqCst) {
                        return Err(std::io::Error::other("ALT RPC unavailable").into());
                    }
                    let key: Pubkey = params[0]
                        .as_str()
                        .expect("test fixture should be valid")
                        .parse()
                        .expect("test fixture should be valid");
                    let accounts = self.accounts.lock().expect("test fixture should be valid");
                    let data = accounts.get(&key).expect("fixture account must exist");
                    json!({"context": {"slot": self.slot}, "value": {
                        "data": [base64::engine::general_purpose::STANDARD.encode(data), "base64"],
                        "owner": solana_sdk_ids::address_lookup_table::id().to_string(),
                        "lamports": 1, "executable": false, "rentEpoch": 0,
                        "space": data.len(),
                    }})
                }
                RpcRequest::SimulateTransaction => {
                    if let Some(barrier) = &self.simulation_barrier {
                        barrier.wait().await;
                    }
                    let bytes = borsh::to_vec(&SimulationReturnData::new(
                        self.simulation_accounts
                            .iter()
                            .cloned()
                            .map(SerializableAccountMeta::from)
                            .collect::<Vec<_>>(),
                    ))
                    .expect("test fixture should be valid");
                    json!({"context": {"slot": self.slot}, "value": {
                        "err": if self.simulation_failure { json!("AccountNotFound") } else { Value::Null }, "logs": [], "unitsConsumed": 1,
                        "returnData": {
                            "programId": Pubkey::default().to_string(),
                            "data": [base64::engine::general_purpose::STANDARD.encode(bytes), "base64"],
                        },
                    }})
                }
                _ => {
                    return Err(
                        std::io::Error::other(format!("unexpected RPC: {request:?}")).into(),
                    )
                }
            };
            Ok(response)
        }

        fn get_transport_stats(&self) -> RpcTransportStats {
            RpcTransportStats::default()
        }

        fn url(&self) -> String {
            "recording://sealevel-provider-test".to_owned()
        }
    }

    fn recording_provider(sender: RecordingRpcSender) -> SealevelProvider {
        let rpc_client = RpcClient::new_sender(
            sender,
            RpcClientConfig::with_commitment(CommitmentConfig::processed()),
        );
        let client = SealevelRpcClient::from_rpc_client(Arc::new(rpc_client));
        let fallback_provider = FallbackProvider::new(vec![client]);
        SealevelProvider {
            rpc_client: SealevelFallbackRpcClient::new(fallback_provider),
            domain: HyperlaneDomain::Known(KnownHyperlaneDomain::SolanaMainnet),
            use_v1_transactions: true,
            native_token: NativeToken::default(),
            recipient_provider: RecipientProvider::new(&[]),
            alt_cache: Arc::new(RwLock::new(HashMap::new())),
            alt_set_cache: Arc::new(RwLock::new(HashMap::new())),
        }
    }

    fn alt_fixture(addresses: Vec<Pubkey>) -> Vec<u8> {
        solana_address_lookup_table_interface::state::AddressLookupTable {
            meta: solana_address_lookup_table_interface::state::LookupTableMeta::default(),
            addresses: std::borrow::Cow::Owned(addresses),
        }
        .serialize_for_tests()
        .expect("test fixture should be valid")
    }

    struct GatedPriorityFeeOracle {
        barrier: Arc<tokio::sync::Barrier>,
        gate: Arc<tokio::sync::Notify>,
        finished: Arc<std::sync::atomic::AtomicBool>,
        fail: bool,
    }

    #[async_trait]
    impl PriorityFeeOracle for GatedPriorityFeeOracle {
        async fn get_priority_fee(&self, _transaction: &SealevelTxType) -> ChainResult<u64> {
            self.barrier.wait().await;
            self.gate.notified().await;
            self.finished
                .store(true, std::sync::atomic::Ordering::SeqCst);
            if self.fail {
                Err(ChainCommunicationError::CustomError(
                    "oracle unavailable".to_owned(),
                ))
            } else {
                Ok(0)
            }
        }
    }

    #[tokio::test]
    async fn estimation_overlaps_simulation_and_oracle_and_drains_failures() {
        for (simulation_failure, oracle_failure) in
            [(false, false), (true, false), (false, true), (true, true)]
        {
            let barrier = Arc::new(tokio::sync::Barrier::new(2));
            let gate = Arc::new(tokio::sync::Notify::new());
            let finished = Arc::new(std::sync::atomic::AtomicBool::new(false));
            let sender = RecordingRpcSender {
                simulation_barrier: Some(barrier.clone()),
                simulation_failure,
                ..Default::default()
            };
            let provider = Arc::new(recording_provider(sender.clone()));
            let oracle = Arc::new(GatedPriorityFeeOracle {
                barrier,
                gate: gate.clone(),
                finished: finished.clone(),
                fail: oracle_failure,
            });
            let payer = SealevelKeypair::default();
            let read = provider.get_estimated_costs_for_instruction(
                Instruction {
                    program_id: Pubkey::new_unique(),
                    accounts: vec![],
                    data: vec![],
                },
                &payer,
                Arc::new(crate::tx_submitter::RpcTransactionSubmitter::new(
                    provider.clone(),
                )),
                oracle,
                &SealevelTransactionFormat::Legacy,
            );
            tokio::pin!(read);
            // The recorder yields once before simulation reaches the barrier.
            for _ in 0..3 {
                assert!(futures_util::poll!(read.as_mut()).is_pending());
            }
            assert!(!finished.load(std::sync::atomic::Ordering::SeqCst));
            assert_eq!(
                sender
                    .calls
                    .lock()
                    .unwrap()
                    .iter()
                    .filter(|(request, _)| *request == RpcRequest::SimulateTransaction)
                    .count(),
                1
            );
            gate.notify_one();
            let result = tokio::time::timeout(std::time::Duration::from_secs(2), read)
                .await
                .expect("both independent reads must run");
            assert!(finished.load(std::sync::atomic::Ordering::SeqCst));
            if simulation_failure {
                assert!(result
                    .unwrap_err()
                    .to_string()
                    .contains("Error in simulation result"));
            } else if oracle_failure {
                assert!(result
                    .unwrap_err()
                    .to_string()
                    .contains("oracle unavailable"));
            } else {
                assert!(result.unwrap().compute_units > 0);
            }
        }
    }

    #[tokio::test]
    async fn one_alt_bundle_fetches_independent_tables_before_waiting_for_either() {
        let keys = [Pubkey::new_unique(), Pubkey::new_unique()];
        let gate = Arc::new(tokio::sync::Notify::new());
        let sender = RecordingRpcSender {
            account_gate: Some(gate.clone()),
            ..Default::default()
        };
        for key in keys {
            sender
                .accounts
                .lock()
                .unwrap()
                .insert(key, alt_fixture(vec![]));
        }
        let provider = recording_provider(sender.clone());
        let addresses = NonEmptyAltAddresses::try_from(keys.to_vec()).unwrap();
        let release = async {
            while sender
                .account_waiters
                .load(std::sync::atomic::Ordering::SeqCst)
                < keys.len()
            {
                tokio::task::yield_now().await;
            }
            gate.notify_waiters();
        };
        let (accounts, ()) = tokio::time::timeout(std::time::Duration::from_secs(2), async {
            tokio::join!(provider.get_or_fetch_alts(&addresses), release)
        })
        .await
        .expect("both ALT reads must start before either completes");
        assert_eq!(
            accounts
                .unwrap()
                .iter()
                .map(|account| account.key)
                .collect::<Vec<_>>(),
            keys
        );
        assert_eq!(
            sender
                .calls
                .lock()
                .unwrap()
                .iter()
                .filter(|(request, _)| *request == RpcRequest::GetAccountInfo)
                .count(),
            keys.len()
        );
    }

    #[tokio::test]
    async fn concurrent_alt_bundles_share_fetches_and_preserve_order() {
        let core = Pubkey::new_unique();
        let route = Pubkey::new_unique();
        let core_accounts = vec![Pubkey::new_unique()];
        let route_accounts = vec![Pubkey::new_unique(), Pubkey::new_unique()];
        let sender = RecordingRpcSender::default();
        sender
            .accounts
            .lock()
            .expect("test fixture should be valid")
            .extend([
                (core, alt_fixture(core_accounts.clone())),
                (route, alt_fixture(route_accounts.clone())),
            ]);
        let provider = recording_provider(sender.clone());
        let forward = NonEmptyAltAddresses::try_from(vec![core, route])
            .expect("test fixture should be valid");
        let reverse = NonEmptyAltAddresses::try_from(vec![route, core])
            .expect("test fixture should be valid");
        let (a, b, c) = tokio::try_join!(
            provider.get_or_fetch_alts(&forward),
            provider.get_or_fetch_alts(&reverse),
            provider.get_or_fetch_alts(&forward),
        )
        .expect("test fixture should be valid");
        assert_eq!(
            a.iter().map(|a| a.key).collect::<Vec<_>>(),
            vec![core, route]
        );
        assert_eq!(
            b.iter().map(|a| a.key).collect::<Vec<_>>(),
            vec![route, core]
        );
        assert_eq!(a[0].addresses, core_accounts);
        assert_eq!(a[1].addresses, route_accounts);
        assert!(Arc::ptr_eq(&a, &c));
        assert!(Arc::ptr_eq(
            &a,
            &provider
                .get_or_fetch_alts(&forward)
                .await
                .expect("test fixture should be valid")
        ));
        let calls = sender.calls.lock().expect("test fixture should be valid");
        assert_eq!(
            calls
                .iter()
                .filter(|(r, _)| *r == RpcRequest::GetAccountInfo)
                .count(),
            2
        );
    }

    #[tokio::test]
    async fn concurrent_alt_failures_share_one_attempt_and_later_calls_retry() {
        for rpc_failure in [false, true] {
            let key = Pubkey::new_unique();
            let sender = RecordingRpcSender::default();
            sender
                .fail_accounts
                .store(rpc_failure, std::sync::atomic::Ordering::SeqCst);
            sender
                .accounts
                .lock()
                .expect("fixture lock")
                .insert(key, vec![]);
            let provider = recording_provider(sender.clone());
            let (a, b, c) = tokio::join!(
                provider.get_or_fetch_alt(key),
                provider.get_or_fetch_alt(key),
                provider.get_or_fetch_alt(key),
            );
            let errors = [a, b, c].map(|r| r.expect_err("all waiters must fail").to_string());
            assert_eq!(errors[0], errors[1]);
            assert_eq!(errors[1], errors[2]);
            // The fallback client retries transport errors four times per
            // fetch_alt attempt. Decode failures happen after its one RPC.
            let expected_calls = if rpc_failure { 4 } else { 1 };
            assert_eq!(
                sender
                    .calls
                    .lock()
                    .expect("fixture lock")
                    .iter()
                    .filter(|(r, _)| *r == RpcRequest::GetAccountInfo)
                    .count(),
                expected_calls
            );
            assert!(provider.alt_cache.read().await.get(&key).is_none());
            sender
                .fail_accounts
                .store(false, std::sync::atomic::Ordering::SeqCst);
            sender
                .accounts
                .lock()
                .expect("fixture lock")
                .insert(key, alt_fixture(vec![]));
            assert_eq!(
                provider
                    .get_or_fetch_alt(key)
                    .await
                    .expect("later batch should retry")
                    .key,
                key
            );
            assert_eq!(
                sender
                    .calls
                    .lock()
                    .expect("fixture lock")
                    .iter()
                    .filter(|(r, _)| *r == RpcRequest::GetAccountInfo)
                    .count(),
                if rpc_failure { 5 } else { 2 }
            );
        }
    }

    #[tokio::test]
    async fn failed_alt_decode_can_be_retried() {
        let key = Pubkey::new_unique();
        let sender = RecordingRpcSender::default();
        sender
            .accounts
            .lock()
            .expect("test fixture should be valid")
            .insert(key, vec![]);
        let provider = recording_provider(sender.clone());
        assert!(provider.get_or_fetch_alt(key).await.is_err());
        let expected = vec![Pubkey::new_unique()];
        sender
            .accounts
            .lock()
            .expect("test fixture should be valid")
            .insert(key, alt_fixture(expected.clone()));
        assert_eq!(
            provider
                .get_or_fetch_alt(key)
                .await
                .expect("test fixture should be valid")
                .addresses,
            expected
        );
        assert_eq!(
            sender
                .calls
                .lock()
                .expect("test fixture should be valid")
                .iter()
                .filter(|(r, _)| *r == RpcRequest::GetAccountInfo)
                .count(),
            2
        );
    }

    #[tokio::test]
    async fn cancelled_alt_fetch_can_be_retried() {
        let key = Pubkey::new_unique();
        let gate = Arc::new(tokio::sync::Notify::new());
        let sender = RecordingRpcSender {
            account_gate: Some(gate.clone()),
            ..Default::default()
        };
        sender
            .accounts
            .lock()
            .expect("test fixture should be valid")
            .insert(key, alt_fixture(vec![]));
        let provider = recording_provider(sender.clone());
        let initial_provider = provider.clone();
        let initial = tokio::spawn(async move { initial_provider.get_or_fetch_alt(key).await });
        tokio::time::timeout(std::time::Duration::from_secs(1), async {
            while sender
                .calls
                .lock()
                .expect("test fixture should be valid")
                .is_empty()
            {
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("test fixture should be valid");
        initial.abort();
        assert!(initial
            .await
            .expect_err("cancelled task should fail")
            .is_cancelled());
        gate.notify_one();
        let result = tokio::time::timeout(
            std::time::Duration::from_secs(1),
            provider.get_or_fetch_alt(key),
        )
        .await
        .expect("test fixture should be valid")
        .expect("test fixture should be valid");
        assert_eq!(result.key, key);
    }

    #[tokio::test]
    async fn v1_skips_configured_alts_and_preserves_jito_tips() {
        let provider = Arc::new(recording_provider(Default::default()));
        let payer = SealevelKeypair::default();
        let submitter = Arc::new(crate::JitoTransactionSubmitter::new(
            provider.clone(),
            provider.clone(),
        ));
        let instruction = Instruction {
            program_id: Pubkey::new_unique(),
            accounts: vec![],
            data: vec![1],
        };
        let configured_alt = SealevelTransactionFormat::V0 {
            alt_addresses: Pubkey::new_unique().into(),
        };
        let transaction = provider
            .create_transaction_for_instruction(
                400_000,
                10,
                instruction,
                &payer,
                submitter,
                false,
                &configured_alt,
                &[],
            )
            .await
            .expect("v1 needs no ALT lookup");
        let message = match &transaction {
            SealevelTxType::V1(tx) => match &tx.message {
                solana_message_v1::VersionedMessage::V1(message) => Some(message),
                _ => None,
            },
            _ => None,
        }
        .expect("expected v1");
        assert_eq!(message.config.priority_fee, None);
        assert_eq!(message.instructions.len(), 2);
        let tip = &message.instructions[0];
        assert_eq!(
            message.account_keys[usize::from(tip.program_id_index)],
            solana_sdk_ids::system_program::id()
        );
        assert_eq!(
            tip.data,
            solana_system_interface::instruction::transfer(
                &payer.pubkey(),
                &Pubkey::new_unique(),
                1000
            )
            .data
        );
    }

    #[tokio::test]
    async fn vam_simulations_reuse_instruction_data_without_fetching_blockhashes() {
        // Solana uses v1; other SVM chains must keep simulating legacy views.
        for use_v1 in [true, false] {
            let payer = Pubkey::new_unique();
            let ism = Pubkey::new_unique();
            let (vam, _) = Pubkey::find_program_address(VERIFY_ACCOUNT_METAS_PDA_SEEDS, &ism);
            // Same key, different writable flag: convergence must compare flags too.
            let expected = vec![AccountMeta::new_readonly(vam, false)];
            let sender = RecordingRpcSender {
                simulation_accounts: expected.clone(),
                ..Default::default()
            };
            let mut provider = recording_provider(sender.clone());
            provider.use_v1_transactions = use_v1;
            let metadata = vec![1, 2, 3];
            let message = vec![4, 5, 6];
            let encoded =
                InterchainSecurityModuleInstruction::VerifyAccountMetas(VerifyInstruction {
                    metadata: metadata.clone(),
                    message: message.clone(),
                })
                .encode()
                .expect("test fixture should be valid");
            assert_eq!(
                provider
                    .get_ism_verify_account_metas(&payer, ism, metadata, message)
                    .await
                    .expect("test fixture should be valid"),
                expected
            );
            let calls = sender.calls.lock().expect("test fixture should be valid");
            assert!(!calls
                .iter()
                .any(|(r, _)| *r == RpcRequest::GetLatestBlockhash));
            let simulations = calls
                .iter()
                .filter(|(r, _)| *r == RpcRequest::SimulateTransaction)
                .map(|(_, p)| p)
                .collect::<Vec<_>>();
            assert_eq!(simulations.len(), 2);
            for params in simulations {
                assert_eq!(params[1]["replaceRecentBlockhash"], true);
                assert_eq!(params[1]["sigVerify"], false);
                let bytes = base64::engine::general_purpose::STANDARD
                    .decode(params[0].as_str().expect("test fixture should be valid"))
                    .expect("test fixture should be valid");
                if use_v1 {
                    let tx: solana_transaction_v1::versioned::VersionedTransaction =
                        wincode::deserialize(&bytes).expect("valid v1 transaction");
                    assert!(matches!(
                        tx.message,
                        solana_message_v1::VersionedMessage::V1(_)
                    ));
                    assert_eq!(
                        tx.message.recent_blockhash().to_bytes(),
                        Hash::default().to_bytes()
                    );
                    assert_eq!(tx.message.instructions()[0].data, encoded);
                } else {
                    let tx: Transaction =
                        bincode::deserialize(&bytes).expect("valid legacy transaction");
                    assert_eq!(tx.message.recent_blockhash, Hash::default());
                    assert_eq!(tx.message.instructions[0].data, encoded);
                }
            }
        }
    }

    #[tokio::test]
    async fn chain_metrics_only_fetch_finalized_slot() {
        let calls = Arc::new(Mutex::new(Vec::new()));
        let sender = RecordingRpcSender {
            calls: calls.clone(),
            slot: 42,
            ..Default::default()
        };
        let provider = recording_provider(sender);

        let chain_info = provider
            .get_chain_metrics()
            .await
            .expect("chain metrics request should succeed")
            .expect("Sealevel should expose chain metrics");

        assert_eq!(chain_info.block_height, 42);
        assert_eq!(
            *calls
                .lock()
                .expect("recording sender mutex should not be poisoned"),
            vec![(RpcRequest::GetSlot, json!([CommitmentConfig::finalized()]),)]
        );
    }
}
