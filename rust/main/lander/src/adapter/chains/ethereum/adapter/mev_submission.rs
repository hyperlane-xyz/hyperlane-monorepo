use std::{sync::Arc, time::Duration};

use ethers::{
    abi::{Function, Token},
    types::{transaction::eip2718::TypedTransaction, NameOrAddress, H160},
};
use eyre::{ensure, eyre, Result};
use hyperlane_core::{Decode, HyperlaneMessage};
use hyperlane_ethereum::{EvmProviderForLander, MevSubmissionConfig};
use tracing::{info, warn};

use crate::{payload::FullPayload, transaction::Transaction, LanderError};

use super::EthereumAdapter;

pub(super) const RPC_TIMEOUT: Duration = Duration::from_secs(5);

pub(super) async fn with_rpc_timeout<F: std::future::Future>(
    protected: bool,
    request: F,
) -> Result<F::Output, LanderError> {
    if !protected {
        return Ok(request.await);
    }
    tokio::time::timeout(RPC_TIMEOUT, request)
        .await
        .map_err(|_| LanderError::TxSubmissionDeferred)
}

pub(super) async fn preflight<T, E: Into<LanderError>>(
    protected: bool,
    request: impl std::future::Future<Output = Result<T, E>>,
) -> Result<T, LanderError> {
    with_rpc_timeout(protected, request).await?.map_err(|err| {
        let err = err.into();
        if protected && !matches!(err, LanderError::NonRetryableError(_)) {
            warn!(?err, "Protected preflight failed; retrying later");
            LanderError::TxSubmissionDeferred
        } else {
            err
        }
    })
}

pub(crate) struct MevSubmission {
    pub mailbox: H160,
    pub policy: MevSubmissionConfig,
    pub provider: Arc<dyn EvmProviderForLander>,
}

impl MevSubmission {
    pub(super) fn matches(&self, payload: &FullPayload) -> Result<bool> {
        let (tx, function): (TypedTransaction, Function) = serde_json::from_slice(&payload.data)?;
        if tx.to() != Some(&NameOrAddress::Address(self.mailbox)) {
            return Ok(false);
        }
        let data = tx
            .data()
            .ok_or_else(|| eyre!("Mailbox payload has no calldata"))?;
        ensure!(
            function.name == "process" && data.starts_with(&function.short_signature()),
            "Expected Mailbox.process payload for MEV classification"
        );
        let args = function.decode_input(
            data.get(4..)
                .ok_or_else(|| eyre!("Missing function arguments"))?,
        )?;
        let [Token::Bytes(_), Token::Bytes(message)] = args.as_slice() else {
            return Err(eyre!("Invalid Mailbox.process arguments"));
        };
        let message = HyperlaneMessage::read_from(&mut message.as_slice())?;
        Ok(self.policy.matches(&message))
    }
}

impl EthereumAdapter {
    pub(super) async fn submission_provider(
        &self,
        tx: &Transaction,
    ) -> Result<&Arc<dyn EvmProviderForLander>, LanderError> {
        if self.mev_submission.is_none() {
            return Ok(&self.provider);
        }
        self.provider_for_payloads(&self.load_payloads(tx).await?)
    }

    pub(super) fn is_protected_provider(&self, provider: &Arc<dyn EvmProviderForLander>) -> bool {
        self.mev_submission
            .as_ref()
            .is_some_and(|mev| Arc::ptr_eq(provider, &mev.provider))
    }

    pub(super) fn provider_for_payloads(
        &self,
        payloads: &[FullPayload],
    ) -> Result<&Arc<dyn EvmProviderForLander>, LanderError> {
        let Some(mev) = &self.mev_submission else {
            return Ok(&self.provider);
        };
        // Inspect original payloads, not the Multicall wrapper. This also applies
        // after batch rebuilding, gas escalation, and recovery from the database.
        for payload in payloads {
            if mev.matches(payload)? {
                info!("Using MEV-protected RPCs");
                return Ok(&mev.provider);
            }
        }
        Ok(&self.provider)
    }
}

#[cfg(test)]
mod tests {
    use std::{
        sync::atomic::{AtomicUsize, Ordering},
        time::Duration,
    };

    use ethers::{
        abi::AbiParser,
        middleware::SignerMiddleware,
        providers::{HttpClientError, JsonRpcClient, Provider},
        signers::{LocalWallet, Signer},
        types::TransactionRequest,
    };
    use hyperlane_core::{ChainCommunicationError, Encode, HyperlaneDomain, H256};
    use hyperlane_ethereum::{EthereumProvider, Signers};

    use crate::{
        adapter::{
            chains::ethereum::{
                tests::{dummy_evm_tx, mock_ample_balance, ExpectedTxType, MockEvmProvider},
                transaction::Precursor,
            },
            AdaptsChain,
        },
        tests::{
            evm::test_utils::{
                mock_default_fee_history, mock_ethereum_adapter, mock_finalized_block_number,
                mock_get_block, mock_get_next_nonce_on_finalized_block,
            },
            test_utils::tmp_dbs,
        },
        TransactionStatus,
    };

    use super::*;

    const MAILBOX: H160 = H160([1; 20]);
    const ROUTER: H256 = H256([2; 32]);

    fn wallet() -> LocalWallet {
        LocalWallet::from(ethers::core::k256::SecretKey::from_be_bytes(&[1; 32]).unwrap())
            .with_chain_id(1_u64)
    }

    /// JSON-RPC client whose `eth_estimateGas` fails with `error`. With
    /// `reverting_calldata` set, only calls with that calldata fail; the others
    /// are estimated at `MEMBER_GAS`.
    #[derive(Debug)]
    struct EstimateRpc {
        error: serde_json::Value,
        estimates: Arc<AtomicUsize>,
        reverting_calldata: Vec<ethers::types::Bytes>,
    }

    const MEMBER_GAS: u64 = 100_000;

    #[async_trait::async_trait]
    impl JsonRpcClient for EstimateRpc {
        type Error = HttpClientError;

        async fn request<T, R>(&self, method: &str, _params: T) -> Result<R, Self::Error>
        where
            T: std::fmt::Debug + serde::Serialize + Send + Sync,
            R: serde::de::DeserializeOwned,
        {
            match method {
                "eth_estimateGas" => {
                    self.estimates.fetch_add(1, Ordering::SeqCst);
                    let calldata = &serde_json::to_value(&_params).unwrap()[0]["data"];
                    let reverts = self.reverting_calldata.is_empty()
                        || self
                            .reverting_calldata
                            .iter()
                            .any(|data| *calldata == serde_json::to_value(data).unwrap());
                    if !reverts {
                        return Ok(serde_json::from_value(serde_json::json!(
                            ethers::types::U256::from(MEMBER_GAS)
                        ))
                        .unwrap());
                    }
                    Err(HttpClientError::JsonRpcError(
                        serde_json::from_value(self.error.clone()).unwrap(),
                    ))
                }
                "eth_getBlockByNumber" => Ok(serde_json::from_value(
                    serde_json::to_value(ethers::types::Block::<ethers::types::H256> {
                        gas_limit: 30_000_000_u64.into(),
                        ..Default::default()
                    })
                    .unwrap(),
                )
                .unwrap()),
                _ => panic!("Unexpected RPC call before terminal preflight: {method}"),
            }
        }
    }

    /// A real `EthereumProvider` whose gas estimates fail with the given JSON-RPC
    /// error. `reason` is ABI-encoded as `Error(string)` revert data.
    fn estimate_error_provider(
        code: i64,
        message: &str,
        reason: Option<&str>,
        estimates: &Arc<AtomicUsize>,
        domain: &HyperlaneDomain,
    ) -> Arc<dyn EvmProviderForLander> {
        member_estimate_provider(code, message, reason, vec![], estimates, domain)
    }

    /// Like [`estimate_error_provider`], but only the estimates of the given
    /// payloads fail.
    fn member_estimate_provider(
        code: i64,
        message: &str,
        reason: Option<&str>,
        reverting: Vec<&FullPayload>,
        estimates: &Arc<AtomicUsize>,
        domain: &HyperlaneDomain,
    ) -> Arc<dyn EvmProviderForLander> {
        let reverting_calldata = reverting
            .into_iter()
            .map(|payload| {
                let (tx, _): (TypedTransaction, Function) =
                    serde_json::from_slice(&payload.data).unwrap();
                tx.data().unwrap().clone()
            })
            .collect();
        let data = reason.map(|reason| {
            let mut encoded = ethers::utils::id("Error(string)").to_vec();
            encoded.extend(ethers::abi::encode(&[Token::String(reason.into())]));
            serde_json::to_value(ethers::types::Bytes::from(encoded)).unwrap()
        });
        let rpc = EstimateRpc {
            error: serde_json::json!({ "code": code, "message": message, "data": data }),
            estimates: estimates.clone(),
            reverting_calldata,
        };
        Arc::new(EthereumProvider::new(
            Arc::new(SignerMiddleware::new(
                Provider::new(rpc),
                Signers::Local(wallet()),
            )),
            domain.clone(),
        ))
    }

    fn payload(message_type: u8, router: H256, mailbox: H160) -> FullPayload {
        let message = HyperlaneMessage {
            sender: router,
            recipient: router,
            body: [vec![message_type], vec![0; 64]].concat(),
            ..Default::default()
        };
        let mut bytes = Vec::new();
        message.write_to(&mut bytes).unwrap();
        envelope_payload(bytes, mailbox)
    }

    fn envelope_payload(bytes: Vec<u8>, mailbox: H160) -> FullPayload {
        let function = AbiParser::default()
            .parse_function("process(bytes,bytes)")
            .unwrap();
        let data = function
            .encode_input(&[Token::Bytes(vec![]), Token::Bytes(bytes)])
            .unwrap();
        let tx: TypedTransaction = TransactionRequest::new().to(mailbox).data(data).into();
        let mut payload = FullPayload::random();
        payload.data = serde_json::to_vec(&(tx, function)).unwrap();
        payload
    }

    fn adapter(
        normal_sends: usize,
        protected_sends: usize,
        fail_protected: bool,
    ) -> EthereumAdapter {
        let (payload_db, tx_db, nonce_db) = tmp_dbs();
        let mut normal = MockEvmProvider::new();
        mock_finalized_block_number(&mut normal);
        mock_get_block(&mut normal);
        mock_get_next_nonce_on_finalized_block(&mut normal);
        mock_default_fee_history(&mut normal);
        mock_ample_balance(&mut normal);
        normal
            .expect_batch()
            .returning(|_, _, precursors, _| Ok(precursors[0].clone()));
        normal
            .expect_send()
            .times(normal_sends)
            .returning(|_, _| Ok(H256::zero()));
        let mut protected = MockEvmProvider::new();
        protected
            .expect_sign_transaction()
            .times(protected_sends)
            .returning(|tx| Ok(serde_json::to_vec(tx).unwrap().into()));
        protected
            .expect_send_raw_transaction()
            .times(protected_sends)
            .returning(move |bytes| {
                if fail_protected {
                    Err(ChainCommunicationError::CustomError(
                        "protected endpoint unavailable".into(),
                    ))
                } else {
                    Ok(ethers::utils::keccak256(bytes).into())
                }
            });
        let mut adapter = mock_ethereum_adapter(
            normal,
            payload_db,
            tx_db,
            nonce_db,
            wallet().address(),
            Duration::from_secs(1),
            Duration::ZERO,
        );
        adapter.mev_submission = Some(MevSubmission {
            mailbox: MAILBOX,
            policy: MevSubmissionConfig {
                rpc_urls: vec![].into(),
                ica_router: ROUTER,
                additional_ica_routers: vec![H256([3; 32])],
            },
            provider: Arc::new(protected),
        });
        adapter
    }

    async fn transaction(adapter: &EthereumAdapter, payloads: Vec<FullPayload>) -> Transaction {
        for payload in &payloads {
            adapter
                .payload_db
                .store_payload_by_uuid(payload)
                .await
                .unwrap();
        }
        dummy_evm_tx(
            ExpectedTxType::Eip1559,
            payloads,
            TransactionStatus::PendingInclusion,
            adapter.signer,
        )
    }

    #[tokio::test]
    async fn reveal_and_replacement_never_use_normal_provider() {
        for router in [ROUTER, H256([3; 32])] {
            let mut adapter = adapter(0, 2, false);
            let mut tx = transaction(&adapter, vec![payload(2, router, MAILBOX)]).await;
            adapter.submit(&mut tx).await.unwrap();
            let nonce = tx.precursor().tx.nonce().copied();
            // Deserialize as recovery does, then submit a replacement using stored payloads.
            let mut recovered: Transaction =
                serde_json::from_slice(&serde_json::to_vec(&tx).unwrap()).unwrap();
            adapter.submit(&mut recovered).await.unwrap();
            assert_eq!(recovered.precursor().tx.nonce().copied(), nonce);
            let hashes = recovered.tx_hashes.clone();
            let mut unavailable = MockEvmProvider::new();
            unavailable
                .expect_sign_transaction()
                .times(1)
                .returning(|tx| Ok(serde_json::to_vec(tx).unwrap().into()));
            unavailable
                .expect_send_raw_transaction()
                .times(1)
                .returning(|_| {
                    Err(ChainCommunicationError::CustomError(
                        "relay unavailable".into(),
                    ))
                });
            adapter.mev_submission.as_mut().unwrap().provider = Arc::new(unavailable);
            // Force different signed bytes, rather than rebroadcasting the original price.
            adapter.transaction_overrides.gas_price = Some(1_000.into());
            assert!(matches!(
                adapter.submit(&mut recovered).await,
                Err(LanderError::TxSubmissionDeferred)
            ));
            assert_eq!(recovered.precursor().tx.gas_price(), Some(1_000.into()));
            assert_eq!(recovered.precursor().tx.nonce().copied(), nonce);
            assert!(recovered.tx_hashes.starts_with(&hashes));
            assert_eq!(recovered.tx_hashes.len(), hashes.len() + 1);
        }
    }

    #[tokio::test]
    async fn live_ethereum_to_arbitrum_ica_reveal_uses_protected_provider() {
        // Authentic ICA Dispatch envelope, Ethereum block 26185203, nonce 296883.
        // https://etherscan.io/block/26185203 (not attributed to the Aero MetaRouter).
        let message = ethers::utils::hex::decode(concat!(
            "03000487b300000001000000000000000000000000c00b94c115742f711a6f9ea90373c33e9b72a4a9",
            "0000a4b1000000000000000000000000f90a3d406c6f8321fe118861a357f4d7107760d7",
            "0200000000000000000000000000000000000000000000000000000000000000001c14b4c9f8dada31b01ccc6bc312277317371542f985b5832ee3d4f2a09faea5",
        ))
        .unwrap();
        let mailbox: H160 = "0x979ca5202784112f4738403dbec5d0f3b9daabb9"
            .parse()
            .unwrap();
        let mut adapter = adapter(0, 1, false);
        let mev = adapter.mev_submission.as_mut().unwrap();
        mev.mailbox = mailbox;
        mev.policy.ica_router = "0xf90a3d406c6f8321fe118861a357f4d7107760d7"
            .parse::<H160>()
            .unwrap()
            .into();
        let mut tx = transaction(&adapter, vec![envelope_payload(message, mailbox)]).await;
        adapter.submit(&mut tx).await.unwrap();
    }

    #[tokio::test]
    async fn routes_reveals_and_mixed_batches_but_not_commits_or_unrelated_messages() {
        for (enabled, payloads, private) in [
            (true, vec![payload(2, ROUTER, MAILBOX)], true),
            (
                true,
                vec![payload(1, ROUTER, MAILBOX), payload(2, ROUTER, MAILBOX)],
                true,
            ),
            (
                true,
                vec![
                    payload(1, ROUTER, MAILBOX),
                    payload(0, ROUTER, MAILBOX),
                    payload(2, H256::zero(), MAILBOX),
                    payload(2, ROUTER, H160::zero()),
                ],
                false,
            ),
            (false, vec![payload(2, ROUTER, MAILBOX)], false),
        ] {
            let mut adapter = adapter(usize::from(!private), usize::from(private), false);
            if !enabled {
                adapter.mev_submission = None;
            }
            let mut tx = transaction(&adapter, payloads).await;
            adapter.submit(&mut tx).await.unwrap();
        }
    }

    #[tokio::test]
    async fn protected_failure_retries_without_public_fallback() {
        let mut adapter = adapter(0, 2, true);
        let mut signer = MockEvmProvider::new();
        signer.expect_sign_transaction().times(1).returning(|_| {
            Err(ChainCommunicationError::CustomError(
                "KMS unavailable".into(),
            ))
        });
        let protected = std::mem::replace(
            &mut adapter.mev_submission.as_mut().unwrap().provider,
            Arc::new(signer),
        );
        let mut tx = transaction(&adapter, vec![payload(2, ROUTER, MAILBOX)]).await;
        assert!(matches!(
            adapter.submit(&mut tx).await,
            Err(LanderError::TxSubmissionDeferred)
        ));
        assert!(tx.precursor().tx.nonce().is_none());
        assert!(tx.tx_hashes.is_empty());
        adapter.mev_submission.as_mut().unwrap().provider = protected;
        assert!(matches!(
            adapter.submit(&mut tx).await,
            Err(LanderError::TxSubmissionDeferred)
        ));
        assert!(tx.precursor().tx.nonce().is_none());
        assert_ne!(
            tx.precursor().extract_gas_price(),
            crate::adapter::chains::ethereum::gas_price::GasPrice::None
        );
        assert_eq!(tx.tx_hashes.len(), 1);
        assert!(adapter.submit(&mut tx).await.is_err());
    }

    #[tokio::test]
    async fn signing_failure_restores_fees_before_retrying_under_a_lower_cap() {
        use std::sync::atomic::{AtomicU64, Ordering};

        for initial_fee in [None, Some(1_000_000_000_u64)] {
            for initial_nonce in [None, Some(1_u64)] {
                let mut adapter = adapter(0, 1, false);
                let base_fee = Arc::new(AtomicU64::new(2_000_000_000));
                let mut estimator = MockEvmProvider::new();
                let observed_base_fee = base_fee.clone();
                estimator.expect_get_block().returning(move |_| {
                    Ok(Some(ethers::types::Block {
                        base_fee_per_gas: Some(observed_base_fee.load(Ordering::Relaxed).into()),
                        ..Default::default()
                    }))
                });
                mock_ample_balance(&mut estimator);
                estimator.expect_fee_history().returning(|_, _, _| {
                    Ok(ethers::types::FeeHistory {
                        reward: vec![vec![8_000_000_000_u64.into()]],
                        oldest_block: 0.into(),
                        base_fee_per_gas: vec![],
                        gas_used_ratio: vec![],
                    })
                });
                estimator.expect_send().never();
                adapter.provider = Arc::new(estimator);

                let mut signer = MockEvmProvider::new();
                signer.expect_sign_transaction().times(1).returning(|tx| {
                    let TypedTransaction::Eip1559(request) = tx else {
                        panic!("expected EIP-1559 request");
                    };
                    assert_eq!(
                        request.max_priority_fee_per_gas,
                        Some(8_000_000_000_u64.into())
                    );
                    Err(ChainCommunicationError::CustomError(
                        "KMS unavailable".into(),
                    ))
                });
                signer.expect_send_raw_transaction().never();
                let protected = std::mem::replace(
                    &mut adapter.mev_submission.as_mut().unwrap().provider,
                    Arc::new(signer),
                );
                let mut tx = transaction(&adapter, vec![payload(2, ROUTER, MAILBOX)]).await;
                let TypedTransaction::Eip1559(request) = &mut tx.precursor_mut().tx else {
                    panic!("expected EIP-1559 request");
                };
                request.max_fee_per_gas = initial_fee.map(Into::into);
                request.max_priority_fee_per_gas = initial_fee.map(Into::into);
                request.nonce = initial_nonce.map(Into::into);
                let before = tx.precursor().tx.clone();

                assert!(matches!(
                    adapter.submit(&mut tx).await,
                    Err(LanderError::TxSubmissionDeferred)
                ));
                assert_eq!(tx.precursor().tx, before);
                assert!(tx.tx_hashes.is_empty());

                // Cap falls from 8 to 5 gwei. Unsigned fees from the first attempt
                // must not force a replacement bump or prevent the first send.
                base_fee.store(1_000_000_000, Ordering::Relaxed);
                adapter.mev_submission.as_mut().unwrap().provider = protected;
                adapter.submit(&mut tx).await.unwrap();
                let TypedTransaction::Eip1559(request) = &tx.precursor().tx else {
                    panic!("expected EIP-1559 request");
                };
                assert_eq!(
                    request.max_priority_fee_per_gas,
                    Some(5_000_000_000_u64.into())
                );
                assert_eq!(request.nonce, Some(1_u64.into()));
                assert_eq!(tx.tx_hashes.len(), 1);
            }
        }
    }

    #[tokio::test]
    async fn already_delivered_rpc_reverts_drop_through_protected_inclusion() {
        use crate::{
            dispatcher::{DispatcherState, InclusionStage, InclusionStagePool},
            DispatcherMetrics, PayloadStatus, TransactionDropReason,
        };
        for (code, message, reason, terminal) in [
            (
                3,
                "execution reverted: Mailbox: already delivered",
                None,
                true,
            ),
            (
                -32000,
                "execution reverted",
                Some("Mailbox: already delivered"),
                true,
            ),
            (
                -32000,
                "SERVER_BUSY: execution reverted: Mailbox: already delivered",
                None,
                false,
            ),
            (
                3,
                "execution reverted: Mailbox: already delivered",
                Some("another revert"),
                false,
            ),
        ] {
            let mut adapter = adapter(0, 0, false);
            let estimates = Arc::new(AtomicUsize::new(0));
            adapter.mev_submission.as_mut().unwrap().provider =
                estimate_error_provider(code, message, reason, &estimates, &adapter.domain);
            let reveal = payload(2, ROUTER, MAILBOX);
            adapter
                .payload_db
                .store_payload_by_uuid(&reveal)
                .await
                .unwrap();
            let built = adapter.build_transactions(&[reveal]).await;
            let tx = built[0].maybe_tx.as_ref().unwrap();
            let (_, tx_db, _) = tmp_dbs();
            let state = DispatcherState::new(
                adapter.payload_db.clone(),
                tx_db,
                Arc::new(adapter),
                DispatcherMetrics::dummy_instance(),
                "test".into(),
            );
            let pool = InclusionStagePool::default();
            pool.lock().await.insert(tx.uuid.clone(), tx.clone());
            let (sender, mut receiver) = tokio::sync::mpsc::channel(1);
            tokio::time::timeout(
                Duration::from_secs(1),
                InclusionStage::process_txs_step(&pool, &sender, &state, "test"),
            )
            .await
            .unwrap()
            .unwrap();

            assert_eq!(estimates.load(Ordering::SeqCst), 1);
            assert!(receiver.try_recv().is_err());
            assert_eq!(pool.lock().await.is_empty(), terminal);
            let stored = state
                .tx_db
                .retrieve_transaction_by_uuid(&tx.uuid)
                .await
                .unwrap()
                .unwrap();
            if terminal {
                assert!(matches!(&stored.status,
                    TransactionStatus::Dropped(TransactionDropReason::Other(reason))
                        if reason.contains("Mailbox: already delivered")));
            } else {
                assert_eq!(stored.status, TransactionStatus::PendingInclusion);
            }
            for detail in &tx.payload_details {
                assert_eq!(
                    state
                        .payload_db
                        .retrieve_payload_status_by_uuid(&detail.uuid)
                        .await
                        .unwrap(),
                    Some(PayloadStatus::InTransaction(stored.status.clone())),
                );
            }
        }
    }

    /// An execution revert during an unprotected estimate reports the destination
    /// contracts' state, and the recipient chooses its text. It must drop the
    /// transaction, handing the message back to the relayer, instead of being
    /// retried in place: that retry holds every later transaction to the chain.
    #[tokio::test]
    async fn execution_reverts_drop_unprotected_transactions_without_retrying() {
        use crate::{
            dispatcher::{DispatcherState, InclusionStage, InclusionStagePool},
            DispatcherMetrics, PayloadStatus, TransactionDropReason,
        };

        // Each reason contains a string `LanderError::is_retryable` treats as transient.
        for (code, message, reason, expected) in [
            (
                3,
                "execution reverted: already known",
                None,
                "already known",
            ),
            (
                3,
                "execution reverted: replacement transaction underpriced",
                None,
                "replacement transaction underpriced",
            ),
            (
                3,
                "execution reverted: Fair pubdata price too high",
                None,
                "Fair pubdata price too high",
            ),
            (
                3,
                "execution reverted: insufficient fee",
                None,
                "insufficient fee",
            ),
            (
                3,
                "execution reverted: block hash ends in 0",
                None,
                "block hash ends in 0",
            ),
            (
                -32000,
                "execution reverted",
                Some("prefix already known suffix"),
                "prefix already known suffix",
            ),
        ] {
            let mut adapter = adapter(0, 0, false);
            let estimates = Arc::new(AtomicUsize::new(0));
            adapter.provider =
                estimate_error_provider(code, message, reason, &estimates, &adapter.domain);
            // Two transactions, so the test also shows the first does not hold the second.
            let mut txs = Vec::new();
            for _ in 0..2 {
                // Not an ICA reveal, so it uses the normal, unprotected provider.
                let unprotected = payload(1, ROUTER, MAILBOX);
                adapter
                    .payload_db
                    .store_payload_by_uuid(&unprotected)
                    .await
                    .unwrap();
                let built = adapter.build_transactions(&[unprotected]).await;
                txs.push(built[0].maybe_tx.clone().unwrap());
            }
            let (_, tx_db, _) = tmp_dbs();
            let state = DispatcherState::new(
                adapter.payload_db.clone(),
                tx_db,
                Arc::new(adapter),
                DispatcherMetrics::dummy_instance(),
                "test".into(),
            );
            let pool = InclusionStagePool::default();
            for tx in &txs {
                pool.lock().await.insert(tx.uuid.clone(), tx.clone());
            }
            let (sender, mut receiver) = tokio::sync::mpsc::channel(1);
            tokio::time::timeout(
                Duration::from_secs(1),
                InclusionStage::process_txs_step(&pool, &sender, &state, "test"),
            )
            .await
            .expect("an estimate revert must not be retried in place")
            .unwrap();

            assert_eq!(estimates.load(Ordering::SeqCst), 2, "{message}");
            assert!(receiver.try_recv().is_err());
            assert!(pool.lock().await.is_empty(), "{message}");
            for tx in &txs {
                let stored = state
                    .tx_db
                    .retrieve_transaction_by_uuid(&tx.uuid)
                    .await
                    .unwrap()
                    .unwrap();
                assert!(
                    matches!(&stored.status,
                        TransactionStatus::Dropped(TransactionDropReason::Other(dropped))
                            if dropped.contains(expected)),
                    "{message}: {:?}",
                    stored.status
                );
                for detail in &tx.payload_details {
                    assert_eq!(
                        state
                            .payload_db
                            .retrieve_payload_status_by_uuid(&detail.uuid)
                            .await
                            .unwrap(),
                        Some(PayloadStatus::InTransaction(stored.status.clone())),
                    );
                }
            }
        }
    }

    #[tokio::test]
    async fn fast_preflight_errors_defer_only_protected_transactions() {
        for protected in [true, false] {
            let mut adapter = adapter(0, 0, false);
            let mut provider = MockEvmProvider::new();
            provider
                .expect_estimate_gas_limit()
                .times(2)
                .returning(|_, _| {
                    Err(ChainCommunicationError::CustomError(
                        "RPC unavailable".into(),
                    ))
                });
            provider.expect_simulate_batch().times(1).returning(|_| {
                Err(ChainCommunicationError::CustomError(
                    "RPC unavailable".into(),
                ))
            });
            if protected {
                adapter.mev_submission.as_mut().unwrap().provider = Arc::new(provider);
            } else {
                adapter.mev_submission = None;
                adapter.provider = Arc::new(provider);
            }
            let mut single = transaction(&adapter, vec![payload(2, ROUTER, MAILBOX)]).await;
            let mut mixed = transaction(
                &adapter,
                vec![payload(1, ROUTER, MAILBOX), payload(2, ROUTER, MAILBOX)],
            )
            .await;
            let original = mixed.clone();
            let results = [
                adapter.simulate_tx(&mut mixed).await.map(|_| ()),
                adapter.estimate_tx(&mut single).await,
                adapter.estimate_tx(&mut mixed).await,
            ];
            for result in results {
                if protected {
                    assert!(matches!(result, Err(LanderError::TxSubmissionDeferred)));
                } else {
                    assert!(matches!(
                        result,
                        Err(LanderError::ChainCommunicationError(_))
                    ));
                }
            }
            assert_eq!(mixed, original);
        }
    }

    #[tokio::test]
    async fn missing_or_malformed_payload_blocks_submission_before_nonce_assignment() {
        let adapter = adapter(0, 0, false);
        let mut tx = dummy_evm_tx(
            ExpectedTxType::Eip1559,
            vec![FullPayload::random()],
            TransactionStatus::PendingInclusion,
            adapter.signer,
        );
        assert!(matches!(
            adapter.submit(&mut tx).await,
            Err(LanderError::PayloadNotFound)
        ));
        assert!(tx.precursor().tx.nonce().is_none());
        let mut tx = transaction(&adapter, vec![FullPayload::random()]).await;
        assert!(adapter.submit(&mut tx).await.is_err());
        assert!(tx.precursor().tx.nonce().is_none());
    }
    #[tokio::test]
    async fn protected_preflights_cover_single_and_recovered_mixed_transactions() {
        let mut adapter = adapter(0, 0, false);
        let mut protected = MockEvmProvider::new();
        mock_get_block(&mut protected);
        protected
            .expect_estimate_gas_limit()
            .times(5)
            .returning(|_, _| Ok(100_000.into()));
        protected
            .expect_simulate_batch()
            .times(1)
            .returning(|_| Ok((vec![0, 1], vec![])));
        let mut estimates = mockall::Sequence::new();
        protected
            .expect_estimate_batch()
            .times(1)
            .in_sequence(&mut estimates)
            .returning(|_, _| {
                Err(ChainCommunicationError::CustomError(
                    "RPC unavailable".into(),
                ))
            });
        protected
            .expect_estimate_batch()
            .times(1)
            .in_sequence(&mut estimates)
            .returning(|_, _| Ok(300_000.into()));
        adapter.mev_submission.as_mut().unwrap().provider = Arc::new(protected);

        let reveal = payload(2, ROUTER, MAILBOX);
        let mut single = transaction(&adapter, vec![reveal.clone()]).await;
        adapter.estimate_tx(&mut single).await.unwrap();
        assert!(single.precursor().tx.gas().is_some());

        // Old database entries may contain mixed batches; every preflight stays private.
        let mut recovered = transaction(&adapter, vec![payload(1, ROUTER, MAILBOX), reveal]).await;
        assert!(adapter
            .simulate_tx(&mut recovered)
            .await
            .unwrap()
            .is_empty());
        assert_eq!(recovered.payload_details.len(), 2);
        assert!(matches!(
            adapter.estimate_tx(&mut recovered).await,
            Err(LanderError::TxSubmissionDeferred)
        ));
        assert_eq!(recovered.payload_details.len(), 2);
        assert!(recovered.precursor().tx.gas().is_none());
        adapter.estimate_tx(&mut recovered).await.unwrap();
        assert_eq!(
            recovered.precursor().tx.gas().copied(),
            Some(300_000.into())
        );
    }
    #[derive(Debug)]
    struct StalledRpc(Arc<std::sync::Mutex<Option<ethers::types::Bytes>>>);

    #[async_trait::async_trait]
    impl ethers::providers::JsonRpcClient for StalledRpc {
        type Error = ethers::providers::ProviderError;

        async fn request<T, R>(&self, method: &str, params: T) -> Result<R, Self::Error>
        where
            T: std::fmt::Debug + serde::Serialize + Send + Sync,
            R: serde::de::DeserializeOwned,
        {
            assert_eq!(method, "eth_sendRawTransaction");
            let bytes: Vec<ethers::types::Bytes> =
                serde_json::from_value(serde_json::to_value(params).unwrap()).unwrap();
            *self.0.lock().unwrap() = Some(bytes[0].clone());
            std::future::pending().await
        }
    }

    #[tokio::test(start_paused = true)]
    async fn accepted_protected_send_with_lost_response_is_detected_after_recovery() {
        use ethers::{middleware::SignerMiddleware, providers::Provider};
        let accepted_bytes = Arc::new(std::sync::Mutex::new(None));
        let mut adapter = adapter(0, 0, false);
        adapter.mev_submission.as_mut().unwrap().provider =
            Arc::new(hyperlane_ethereum::EthereumProvider::new(
                Arc::new(SignerMiddleware::new(
                    Provider::new(StalledRpc(accepted_bytes.clone())),
                    wallet(),
                )),
                adapter.domain.clone(),
            ));
        let mut tx = transaction(&adapter, vec![payload(2, ROUTER, MAILBOX)]).await;
        tx.precursor_mut().tx.set_gas(100_000_u64);
        let started = tokio::time::Instant::now();
        let result = adapter.submit(&mut tx).await;
        assert!(
            matches!(result, Err(LanderError::TxSubmissionDeferred)),
            "{result:?}"
        );
        assert_eq!(started.elapsed(), RPC_TIMEOUT);
        let assigned_nonce = tx.precursor().tx.nonce().copied();
        assert!(assigned_nonce.is_some());
        let hash = H256::from(ethers::utils::keccak256(
            accepted_bytes.lock().unwrap().as_ref().unwrap(),
        ));
        assert_eq!(tx.tx_hashes, vec![hash.into()]);
        // Retention persists these fields. Recover as the inclusion stage does,
        // then observe the accepted send finalizing instead of resubmitting it.
        let recovered: Transaction =
            serde_json::from_slice(&serde_json::to_vec(&tx).unwrap()).unwrap();
        let mut normal = MockEvmProvider::new();
        normal
            .expect_get_transaction_receipt()
            .times(1)
            .withf(move |h| *h == hash)
            .returning(|_| {
                Ok(Some(ethers::types::TransactionReceipt {
                    block_number: Some(10.into()),
                    ..Default::default()
                }))
            });
        normal
            .expect_get_finalized_block_number()
            .times(1)
            .returning(|_| Ok(10));
        adapter.provider = Arc::new(normal);
        let statuses = adapter.tx_statuses(&[recovered]).await;
        assert!(matches!(
            statuses.as_slice(),
            [Ok(TransactionStatus::Finalized)]
        ));
    }

    /// Routes gas estimates to `estimates` and every other call to `rest`.
    struct SplitEstimates {
        estimates: Arc<dyn EvmProviderForLander>,
        rest: MockEvmProvider,
    }

    #[async_trait::async_trait]
    impl EvmProviderForLander for SplitEstimates {
        async fn get_transaction_receipt(
            &self,
            hash: H256,
        ) -> hyperlane_core::ChainResult<Option<ethers::types::TransactionReceipt>> {
            self.rest.get_transaction_receipt(hash).await
        }
        async fn get_finalized_block_number(
            &self,
            reorg_period: &hyperlane_ethereum::EthereumReorgPeriod,
        ) -> hyperlane_core::ChainResult<u32> {
            self.rest.get_finalized_block_number(reorg_period).await
        }
        async fn get_block(
            &self,
            block_number: ethers::types::BlockNumber,
        ) -> hyperlane_core::ChainResult<Option<ethers::types::Block<ethers::types::H256>>>
        {
            self.rest.get_block(block_number).await
        }
        async fn estimate_gas_limit(
            &self,
            tx: &TypedTransaction,
            function: &Function,
        ) -> hyperlane_core::ChainResult<hyperlane_core::U256> {
            self.estimates.estimate_gas_limit(tx, function).await
        }
        async fn batch(
            &self,
            cache: Arc<tokio::sync::Mutex<hyperlane_ethereum::multicall::BatchCache>>,
            batch_contract_address: H256,
            precursors: Vec<(TypedTransaction, Function)>,
            signer: H160,
        ) -> hyperlane_core::ChainResult<(TypedTransaction, Function)> {
            self.rest
                .batch(cache, batch_contract_address, precursors, signer)
                .await
        }
        async fn simulate_batch(
            &self,
            multi_precursor: (TypedTransaction, Function),
        ) -> hyperlane_core::ChainResult<(Vec<usize>, Vec<(usize, String)>)> {
            self.rest.simulate_batch(multi_precursor).await
        }
        async fn estimate_batch(
            &self,
            multi_precursor: (TypedTransaction, Function),
            precursors: Vec<(TypedTransaction, Function)>,
        ) -> hyperlane_core::ChainResult<hyperlane_core::U256> {
            self.rest.estimate_batch(multi_precursor, precursors).await
        }
        async fn send(
            &self,
            tx: &TypedTransaction,
            function: &Function,
        ) -> hyperlane_core::ChainResult<H256> {
            self.rest.send(tx, function).await
        }
        async fn sign_transaction(
            &self,
            tx: &TypedTransaction,
        ) -> hyperlane_core::ChainResult<ethers::types::Bytes> {
            self.rest.sign_transaction(tx).await
        }
        async fn send_raw_transaction(
            &self,
            tx: ethers::types::Bytes,
        ) -> hyperlane_core::ChainResult<H256> {
            self.rest.send_raw_transaction(tx).await
        }
        async fn check(
            &self,
            tx: &TypedTransaction,
            function: &Function,
        ) -> hyperlane_core::ChainResult<bool> {
            self.rest.check(tx, function).await
        }
        async fn get_next_nonce_on_finalized_block(
            &self,
            address: &H160,
            reorg_period: &hyperlane_ethereum::EthereumReorgPeriod,
        ) -> hyperlane_core::ChainResult<hyperlane_core::U256> {
            self.rest
                .get_next_nonce_on_finalized_block(address, reorg_period)
                .await
        }
        async fn fee_history(
            &self,
            block_count: hyperlane_core::U256,
            last_block: ethers::types::BlockNumber,
            reward_percentiles: &[f64],
        ) -> hyperlane_core::ChainResult<ethers::types::FeeHistory> {
            self.rest
                .fee_history(block_count, last_block, reward_percentiles)
                .await
        }
        async fn zk_estimate_fee(
            &self,
            tx: &TypedTransaction,
        ) -> hyperlane_core::ChainResult<hyperlane_ethereum::ZksyncEstimateFeeResponse> {
            self.rest.zk_estimate_fee(tx).await
        }
        async fn get_balance(
            &self,
            address: &ethers::types::Address,
        ) -> hyperlane_core::ChainResult<hyperlane_core::U256> {
            self.rest.get_balance(address).await
        }
        async fn get_gas_price(&self) -> hyperlane_core::ChainResult<hyperlane_core::U256> {
            self.rest.get_gas_price().await
        }
        fn get_signer(&self) -> Option<H160> {
            self.rest.get_signer()
        }
        async fn get_chain_id(&self) -> hyperlane_core::ChainResult<u64> {
            self.rest.get_chain_id().await
        }
    }

    const BATCH_GAS: u64 = 300_000;

    /// A Mailbox.process payload for a type 1 message with the given nonce.
    /// Distinct nonces give distinct calldata.
    fn member_payload(nonce: u32) -> FullPayload {
        let message = HyperlaneMessage {
            nonce,
            sender: ROUTER,
            recipient: ROUTER,
            body: [vec![1], vec![0; 64]].concat(),
            ..Default::default()
        };
        let mut bytes = Vec::new();
        message.write_to(&mut bytes).unwrap();
        envelope_payload(bytes, MAILBOX)
    }

    /// Mocks every unprotected call except gas estimates. Simulation reports
    /// every member of a `simulated_members` batch as successful. The member
    /// count of each aggregate estimate is recorded in `aggregate_estimates`.
    fn rest_provider(
        sends: usize,
        simulated_members: usize,
        aggregate_estimates: &Arc<std::sync::Mutex<Vec<usize>>>,
    ) -> MockEvmProvider {
        rest_provider_with_aggregate(sends, simulated_members, aggregate_estimates, || {
            Ok(BATCH_GAS.into())
        })
    }

    /// Like [`rest_provider`], with the given aggregate estimate result.
    fn rest_provider_with_aggregate(
        sends: usize,
        simulated_members: usize,
        aggregate_estimates: &Arc<std::sync::Mutex<Vec<usize>>>,
        aggregate: fn() -> hyperlane_core::ChainResult<hyperlane_core::U256>,
    ) -> MockEvmProvider {
        let mut rest = MockEvmProvider::new();
        mock_finalized_block_number(&mut rest);
        mock_get_block(&mut rest);
        mock_get_next_nonce_on_finalized_block(&mut rest);
        mock_default_fee_history(&mut rest);
        mock_ample_balance(&mut rest);
        // The aggregate precursor targets a separate address, so it cannot be
        // mistaken for a member.
        rest.expect_batch().returning(|_, _, precursors, _| {
            let (mut tx, function) = precursors[0].clone();
            tx.set_to(H160([9; 20]));
            Ok((tx, function))
        });
        rest.expect_simulate_batch()
            .returning(move |_| Ok(((0..simulated_members).collect(), vec![])));
        let aggregate_estimates = aggregate_estimates.clone();
        rest.expect_estimate_batch()
            .returning(move |multi_precursor, precursors| {
                assert_eq!(multi_precursor.0.to(), Some(&H160([9; 20]).into()));
                aggregate_estimates.lock().unwrap().push(precursors.len());
                aggregate()
            });
        rest.expect_send()
            .times(sends)
            .returning(|_, _| Ok(H256::zero()));
        rest
    }

    /// Unprotected adapter whose member estimates go through a real
    /// `EthereumProvider`; the estimates of `reverting` fail with the given error.
    fn split_adapter(
        code: i64,
        message: &str,
        reason: Option<&str>,
        reverting: Vec<&FullPayload>,
        estimates: &Arc<AtomicUsize>,
        rest: MockEvmProvider,
    ) -> EthereumAdapter {
        let mut adapter = adapter(0, 0, false);
        adapter.provider = Arc::new(SplitEstimates {
            estimates: member_estimate_provider(
                code,
                message,
                reason,
                reverting,
                estimates,
                &adapter.domain,
            ),
            rest,
        });
        adapter
    }

    async fn built_transaction(adapter: &EthereumAdapter, payloads: &[FullPayload]) -> Transaction {
        for payload in payloads {
            adapter
                .payload_db
                .store_payload_by_uuid(payload)
                .await
                .unwrap();
        }
        let built = adapter.build_transactions(payloads).await;
        assert_eq!(built.len(), 1);
        built[0].maybe_tx.clone().unwrap()
    }

    /// Runs one inclusion stage pass over `txs`, failing if it does not finish
    /// within a second.
    async fn run_inclusion_pass(
        adapter: EthereumAdapter,
        txs: &[Transaction],
    ) -> (
        crate::dispatcher::DispatcherState,
        crate::dispatcher::InclusionStagePool,
    ) {
        use crate::{
            dispatcher::{DispatcherState, InclusionStage, InclusionStagePool},
            DispatcherMetrics,
        };
        let (_, tx_db, _) = tmp_dbs();
        let state = DispatcherState::new(
            adapter.payload_db.clone(),
            tx_db,
            Arc::new(adapter),
            DispatcherMetrics::dummy_instance(),
            "test".into(),
        );
        let pool = InclusionStagePool::default();
        for tx in txs {
            pool.lock().await.insert(tx.uuid.clone(), tx.clone());
        }
        let (sender, mut receiver) = tokio::sync::mpsc::channel(1);
        tokio::time::timeout(
            Duration::from_secs(1),
            InclusionStage::process_txs_step(&pool, &sender, &state, "test"),
        )
        .await
        .expect("a reverting estimate must not be retried in place")
        .unwrap();
        assert!(receiver.try_recv().is_err());
        (state, pool)
    }

    async fn payload_status(
        state: &crate::dispatcher::DispatcherState,
        payload: &FullPayload,
    ) -> Option<crate::PayloadStatus> {
        state
            .payload_db
            .retrieve_payload_status_by_uuid(&payload.details.uuid)
            .await
            .unwrap()
    }

    async fn stored_tx(
        state: &crate::dispatcher::DispatcherState,
        tx: &Transaction,
    ) -> Transaction {
        state
            .tx_db
            .retrieve_transaction_by_uuid(&tx.uuid)
            .await
            .unwrap()
            .unwrap()
    }

    /// Strings `LanderError::is_retryable` matches as transient node errors.
    const RETRY_LIST_REASONS: [&str; 6] = [
        "already known",
        "replacement transaction underpriced",
        "Fair pubdata price too high",
        "insufficient fee",
        "Blockhash not found",
        "block hash ends in 0",
    ];

    /// The JSON-RPC error shapes of a revert: the reason in the message, or only
    /// in `Error(string)` revert data.
    fn revert_shapes(reason: &str) -> [(i64, String, Option<&str>); 2] {
        [
            (3, format!("execution reverted: {reason}"), None),
            (-32000, "execution reverted".to_owned(), Some(reason)),
        ]
    }

    /// A batch member whose own estimate reverts is removed from the batch and
    /// dropped. The other members stay in one transaction that is submitted, and
    /// a later transaction is not held.
    #[tokio::test]
    async fn reverting_batch_member_is_removed_and_the_rest_proceeds() {
        use crate::{payload::DropReason, PayloadStatus};

        for reason in RETRY_LIST_REASONS {
            for (code, message, data_reason) in revert_shapes(reason) {
                let estimates = Arc::new(AtomicUsize::new(0));
                let aggregate_estimates = Arc::default();
                let [first, reverting, last, later] = [1, 2, 3, 4].map(member_payload);
                let adapter = split_adapter(
                    code,
                    &message,
                    data_reason,
                    vec![&reverting],
                    &estimates,
                    rest_provider(2, 3, &aggregate_estimates),
                );
                let batch =
                    built_transaction(&adapter, &[first.clone(), reverting.clone(), last.clone()])
                        .await;
                let single = built_transaction(&adapter, &[later.clone()]).await;

                let (state, pool) =
                    run_inclusion_pass(adapter, &[batch.clone(), single.clone()]).await;

                // Three members of the batch, then the later transaction: no member
                // estimate is repeated.
                assert_eq!(estimates.load(Ordering::SeqCst), 4, "{message}");
                assert_eq!(*aggregate_estimates.lock().unwrap(), vec![2], "{message}");
                assert_eq!(
                    payload_status(&state, &reverting).await,
                    Some(PayloadStatus::Dropped(DropReason::FailedSimulation)),
                    "{message}"
                );
                let batch = stored_tx(&state, &batch).await;
                assert_eq!(batch.status, TransactionStatus::Mempool, "{message}");
                assert_eq!(
                    batch.payload_details,
                    vec![first.details.clone(), last.details.clone()],
                    "{message}"
                );
                assert_eq!(
                    batch.precursor().tx.gas().copied(),
                    Some(BATCH_GAS.into()),
                    "{message}"
                );
                for payload in [&first, &last, &later] {
                    assert_eq!(
                        payload_status(&state, payload).await,
                        Some(PayloadStatus::InTransaction(TransactionStatus::Mempool)),
                        "{message}"
                    );
                }
                assert_eq!(
                    stored_tx(&state, &single).await.status,
                    TransactionStatus::Mempool,
                    "{message}"
                );
                assert_eq!(pool.lock().await.len(), 2);
            }
        }
    }

    /// When every batch member's own estimate reverts, the transaction is
    /// dropped without being retried in place, and a later transaction is not
    /// held.
    #[tokio::test]
    async fn batch_whose_members_all_revert_is_dropped() {
        use crate::{PayloadStatus, TransactionDropReason};

        for reason in RETRY_LIST_REASONS {
            for (code, message, data_reason) in revert_shapes(reason) {
                let estimates = Arc::new(AtomicUsize::new(0));
                let aggregate_estimates = Arc::default();
                let [first, second, later] = [1, 2, 3].map(member_payload);
                let adapter = split_adapter(
                    code,
                    &message,
                    data_reason,
                    vec![&first, &second],
                    &estimates,
                    rest_provider(1, 2, &aggregate_estimates),
                );
                let batch = built_transaction(&adapter, &[first.clone(), second.clone()]).await;
                let single = built_transaction(&adapter, &[later.clone()]).await;

                let (state, pool) =
                    run_inclusion_pass(adapter, &[batch.clone(), single.clone()]).await;

                assert_eq!(estimates.load(Ordering::SeqCst), 3, "{message}");
                assert!(aggregate_estimates.lock().unwrap().is_empty());
                let dropped = stored_tx(&state, &batch).await;
                assert!(
                    matches!(&dropped.status,
                        TransactionStatus::Dropped(TransactionDropReason::Other(dropped))
                            if dropped.contains(reason)),
                    "{message}: {:?}",
                    dropped.status
                );
                for payload in [&first, &second] {
                    assert_eq!(
                        payload_status(&state, payload).await,
                        Some(PayloadStatus::InTransaction(dropped.status.clone())),
                        "{message}"
                    );
                }
                assert_eq!(
                    stored_tx(&state, &single).await.status,
                    TransactionStatus::Mempool
                );
                assert_eq!(pool.lock().await.len(), 1);
            }
        }
    }

    /// With one member left, the transaction becomes a single-payload
    /// transaction, estimated with the single-payload rules: the payload's gas
    /// floor and the gas limit buffer apply.
    #[tokio::test]
    async fn batch_with_one_remaining_member_proceeds_as_single_payload_transaction() {
        use crate::{payload::DropReason, PayloadStatus};

        const GAS_FLOOR: u64 = 150_000;
        let estimates = Arc::new(AtomicUsize::new(0));
        let aggregate_estimates = Arc::default();
        let mut survivor = member_payload(1);
        survivor.gas_limit = GAS_FLOOR.into();
        let reverting = member_payload(2);
        let adapter = split_adapter(
            3,
            "execution reverted: already known",
            None,
            vec![&reverting],
            &estimates,
            rest_provider(1, 2, &aggregate_estimates),
        );
        let batch = built_transaction(&adapter, &[survivor.clone(), reverting.clone()]).await;
        let expected_gas = super::super::gas_limit_estimator::apply_gas_estimate_buffer(
            GAS_FLOOR.into(),
            &adapter.domain,
        )
        .unwrap();

        let (state, _) = run_inclusion_pass(adapter, &[batch.clone()]).await;

        // Both members, then the remaining payload with the single-payload rules.
        assert_eq!(estimates.load(Ordering::SeqCst), 3);
        assert!(aggregate_estimates.lock().unwrap().is_empty());
        assert_eq!(
            payload_status(&state, &reverting).await,
            Some(PayloadStatus::Dropped(DropReason::FailedSimulation))
        );
        let stored = stored_tx(&state, &batch).await;
        assert_eq!(stored.status, TransactionStatus::Mempool);
        assert_eq!(stored.payload_details, vec![survivor.details.clone()]);
        assert!(expected_gas > GAS_FLOOR.into());
        assert_eq!(
            stored.precursor().tx.gas().copied(),
            Some(expected_gas.into())
        );
        assert_eq!(
            stored.precursor().tx.to(),
            Some(&MAILBOX.into()),
            "the remaining payload is sent to the Mailbox directly"
        );
    }

    /// If the aggregate estimate of the rebuilt batch then fails, the whole
    /// transaction is dropped; the members are not estimated again.
    #[tokio::test]
    async fn rebuilt_batch_whose_aggregate_estimate_fails_is_dropped() {
        use crate::{payload::DropReason, PayloadStatus, TransactionDropReason};

        let estimates = Arc::new(AtomicUsize::new(0));
        let aggregate_estimates = Arc::default();
        let [first, reverting, last] = [1, 2, 3].map(member_payload);
        let adapter = split_adapter(
            3,
            "execution reverted: already known",
            None,
            vec![&reverting],
            &estimates,
            rest_provider_with_aggregate(0, 3, &aggregate_estimates, || {
                Err(ChainCommunicationError::CustomError(
                    "execution reverted: Multicall3: value mismatch".into(),
                ))
            }),
        );
        let batch =
            built_transaction(&adapter, &[first.clone(), reverting.clone(), last.clone()]).await;

        let (state, pool) = run_inclusion_pass(adapter, &[batch.clone()]).await;

        assert_eq!(estimates.load(Ordering::SeqCst), 3);
        assert_eq!(*aggregate_estimates.lock().unwrap(), vec![2]);
        let dropped = stored_tx(&state, &batch).await;
        assert!(
            matches!(&dropped.status,
                TransactionStatus::Dropped(TransactionDropReason::Other(reason))
                    if reason.contains("Multicall3: value mismatch")),
            "{:?}",
            dropped.status
        );
        // The failed estimate is discarded with its rebuilt transaction, so the
        // whole original transaction is dropped and every payload is re-prepared.
        for payload in [&first, &reverting, &last] {
            assert_eq!(
                payload_status(&state, payload).await,
                Some(PayloadStatus::InTransaction(dropped.status.clone()))
            );
        }
        assert_ne!(
            payload_status(&state, &reverting).await,
            Some(PayloadStatus::Dropped(DropReason::FailedSimulation))
        );
        assert!(pool.lock().await.is_empty());
    }

    /// A member estimate that fails for a reason other than a revert fails the
    /// whole transaction, as before; no member is removed.
    #[tokio::test]
    async fn non_revert_member_estimate_error_fails_the_whole_batch() {
        use crate::{PayloadStatus, TransactionDropReason};

        let estimates = Arc::new(AtomicUsize::new(0));
        let aggregate_estimates = Arc::default();
        let [first, failing, last] = [1, 2, 3].map(member_payload);
        let adapter = split_adapter(
            -32602,
            "invalid argument 0: json: cannot unmarshal",
            None,
            vec![&failing],
            &estimates,
            rest_provider(0, 3, &aggregate_estimates),
        );
        let batch =
            built_transaction(&adapter, &[first.clone(), failing.clone(), last.clone()]).await;

        let (state, pool) = run_inclusion_pass(adapter, &[batch.clone()]).await;

        assert!(aggregate_estimates.lock().unwrap().is_empty());
        let dropped = stored_tx(&state, &batch).await;
        assert!(
            matches!(&dropped.status,
                TransactionStatus::Dropped(TransactionDropReason::Other(reason))
                    if reason.contains("invalid argument")),
            "{:?}",
            dropped.status
        );
        assert_eq!(dropped.payload_details, batch.payload_details);
        for payload in [&first, &failing, &last] {
            assert_eq!(
                payload_status(&state, payload).await,
                Some(PayloadStatus::InTransaction(dropped.status.clone()))
            );
        }
        assert!(pool.lock().await.is_empty());
    }

    /// Members are only removed before the first broadcast. A transaction that
    /// has been broadcast fails as a whole and keeps its payloads.
    #[tokio::test]
    async fn broadcast_batch_is_not_rebuilt() {
        let estimates = Arc::new(AtomicUsize::new(0));
        let aggregate_estimates = Arc::default();
        let [first, reverting] = [1, 2].map(member_payload);
        let adapter = split_adapter(
            3,
            "execution reverted: already known",
            None,
            vec![&reverting],
            &estimates,
            rest_provider(0, 2, &aggregate_estimates),
        );
        let mut batch = built_transaction(&adapter, &[first.clone(), reverting.clone()]).await;
        batch.tx_hashes.push(H256::zero().into());
        let original = batch.clone();

        let result = adapter.estimate_tx(&mut batch).await;

        assert!(
            matches!(&result, Err(LanderError::NonRetryableError(reason))
                if reason.contains("already known")),
            "{result:?}"
        );
        assert_eq!(batch, original);
    }

    /// A protected batch keeps deferring when a member's estimate reverts; no
    /// member is removed.
    #[tokio::test]
    async fn protected_batch_member_revert_still_defers() {
        let mut adapter = adapter(0, 0, false);
        let estimates = Arc::new(AtomicUsize::new(0));
        let reveal = payload(2, ROUTER, MAILBOX);
        let reverting = member_payload(7);
        adapter.mev_submission.as_mut().unwrap().provider = member_estimate_provider(
            3,
            "execution reverted: already known",
            None,
            vec![&reverting],
            &estimates,
            &adapter.domain,
        );
        let mut batch = transaction(&adapter, vec![reveal, reverting]).await;
        let original = batch.clone();

        let result = adapter.estimate_tx(&mut batch).await;

        assert!(
            matches!(result, Err(LanderError::TxSubmissionDeferred)),
            "{result:?}"
        );
        assert_eq!(batch, original);
    }

    /// When batch simulation fails for every member with the test contracts'
    /// simulated delivery failure, the transaction is retried in place only in
    /// builds with the `integration_test` feature, and at most
    /// `MAX_PREFLIGHT_ATTEMPTS` times. A later transaction is not held.
    #[tokio::test(start_paused = true)]
    async fn batch_simulation_failing_for_every_member_is_not_retried_in_production_builds() {
        use crate::dispatcher::{
            DispatcherState, InclusionStage, InclusionStagePool, MAX_PREFLIGHT_ATTEMPTS,
        };
        use crate::{DispatcherMetrics, TransactionDropReason};

        let simulations = Arc::new(AtomicUsize::new(0));
        let estimates = Arc::new(AtomicUsize::new(0));
        let mut rest = MockEvmProvider::new();
        mock_finalized_block_number(&mut rest);
        mock_get_block(&mut rest);
        mock_default_fee_history(&mut rest);
        mock_ample_balance(&mut rest);
        rest.expect_batch()
            .returning(|_, _, precursors, _| Ok(precursors[0].clone()));
        let counter = simulations.clone();
        rest.expect_simulate_batch().returning(move |_| {
            counter.fetch_add(1, Ordering::SeqCst);
            Ok((
                vec![],
                vec![
                    (0, "block hash ends in 0".to_owned()),
                    (1, "block hash ends in 0".to_owned()),
                ],
            ))
        });
        rest.expect_send()
            .times(1)
            .returning(|_, _| Ok(H256::zero()));
        // Only an unrelated payload's estimate reverts: the later transaction's
        // estimate succeeds.
        let unrelated = member_payload(99);
        let adapter = split_adapter(
            3,
            "execution reverted: unused",
            None,
            vec![&unrelated],
            &estimates,
            rest,
        );
        let [first, second, later] = [1, 2, 3].map(member_payload);
        let batch = built_transaction(&adapter, &[first, second]).await;
        let single = built_transaction(&adapter, &[later]).await;

        let (_, tx_db, _) = tmp_dbs();
        let state = DispatcherState::new(
            adapter.payload_db.clone(),
            tx_db,
            Arc::new(adapter),
            DispatcherMetrics::dummy_instance(),
            "test".into(),
        );
        let pool = InclusionStagePool::default();
        for tx in [&batch, &single] {
            pool.lock().await.insert(tx.uuid.clone(), tx.clone());
        }
        let (sender, _receiver) = tokio::sync::mpsc::channel(1);
        tokio::time::timeout(
            Duration::from_secs(60),
            InclusionStage::process_txs_step(&pool, &sender, &state, "test"),
        )
        .await
        .expect("batch simulation retries must be bounded")
        .unwrap();

        let expected_simulations = if cfg!(feature = "integration_test") {
            MAX_PREFLIGHT_ATTEMPTS as usize
        } else {
            1
        };
        assert_eq!(simulations.load(Ordering::SeqCst), expected_simulations);
        let dropped = stored_tx(&state, &batch).await;
        assert!(
            matches!(
                dropped.status,
                TransactionStatus::Dropped(TransactionDropReason::Other(_))
            ),
            "{:?}",
            dropped.status
        );
        assert_eq!(
            stored_tx(&state, &single).await.status,
            TransactionStatus::Mempool
        );
    }

    type Dbs = (
        Arc<dyn crate::dispatcher::PayloadDb>,
        Arc<dyn crate::dispatcher::TransactionDb>,
        Arc<dyn crate::adapter::chains::ethereum::NonceDb>,
    );

    /// Controls the protected provider's results and records the nonce of
    /// every transaction it signs or sends.
    #[derive(Default)]
    struct ProtectedLane {
        estimate_reverts: std::sync::atomic::AtomicBool,
        signing_fails: std::sync::atomic::AtomicBool,
        send_fails: std::sync::atomic::AtomicBool,
        signed: std::sync::Mutex<Vec<u64>>,
        sent: std::sync::Mutex<Vec<u64>>,
    }

    fn lane_provider(lane: &Arc<ProtectedLane>) -> MockEvmProvider {
        let mut protected = MockEvmProvider::new();
        mock_get_block(&mut protected);
        let estimate_lane = lane.clone();
        protected
            .expect_estimate_gas_limit()
            .returning(move |_, _| {
                if estimate_lane.estimate_reverts.load(Ordering::SeqCst) {
                    Err(ChainCommunicationError::SimulationFailed(
                        "execution reverted".into(),
                    ))
                } else {
                    Ok(100_000.into())
                }
            });
        let sign_lane = lane.clone();
        protected.expect_sign_transaction().returning(move |tx| {
            sign_lane
                .signed
                .lock()
                .unwrap()
                .push(tx.nonce().unwrap().as_u64());
            if sign_lane.signing_fails.load(Ordering::SeqCst) {
                Err(ChainCommunicationError::CustomError(
                    "signer unavailable".into(),
                ))
            } else {
                Ok(serde_json::to_vec(tx).unwrap().into())
            }
        });
        let send_lane = lane.clone();
        protected
            .expect_send_raw_transaction()
            .returning(move |bytes| {
                let tx: TypedTransaction = serde_json::from_slice(&bytes).unwrap();
                send_lane
                    .sent
                    .lock()
                    .unwrap()
                    .push(tx.nonce().unwrap().as_u64());
                if send_lane.send_fails.load(Ordering::SeqCst) {
                    Err(ChainCommunicationError::CustomError(
                        "relay unavailable".into(),
                    ))
                } else {
                    Ok(ethers::utils::keccak256(bytes).into())
                }
            });
        protected
    }

    /// Unprotected provider whose finalized next nonce is read from
    /// `next_nonce`. Records the nonce of every transaction it sends; every
    /// sent transaction is included.
    fn recording_provider(
        next_nonce: &Arc<std::sync::atomic::AtomicU64>,
        sent: &Arc<std::sync::Mutex<Vec<u64>>>,
    ) -> MockEvmProvider {
        let mut normal = MockEvmProvider::new();
        mock_finalized_block_number(&mut normal);
        mock_get_block(&mut normal);
        mock_default_fee_history(&mut normal);
        mock_ample_balance(&mut normal);
        let next_nonce = next_nonce.clone();
        normal
            .expect_get_next_nonce_on_finalized_block()
            .returning(move |_, _| Ok(next_nonce.load(Ordering::SeqCst).into()));
        normal
            .expect_estimate_gas_limit()
            .returning(|_, _| Ok(100_000.into()));
        normal.expect_get_transaction_receipt().returning(|_| {
            Ok(Some(ethers::types::TransactionReceipt {
                block_number: Some(40.into()),
                ..Default::default()
            }))
        });
        let sent = sent.clone();
        normal.expect_send().returning(move |tx, _| {
            sent.lock().unwrap().push(tx.nonce().unwrap().as_u64());
            Ok(H256::random())
        });
        normal
    }

    /// Protected adapter whose nonce manager uses `dbs`, so it sees the
    /// transactions the dispatcher stores. With a zero block time every pass
    /// resubmits and updates the nonce boundaries.
    fn shared_db_adapter(
        dbs: &Dbs,
        normal: MockEvmProvider,
        protected: MockEvmProvider,
    ) -> EthereumAdapter {
        let (payload_db, tx_db, nonce_db) = dbs.clone();
        let mut adapter = mock_ethereum_adapter(
            normal,
            payload_db,
            tx_db,
            nonce_db,
            wallet().address(),
            Duration::ZERO,
            Duration::ZERO,
        );
        adapter.mev_submission = Some(MevSubmission {
            mailbox: MAILBOX,
            policy: MevSubmissionConfig {
                rpc_urls: vec![].into(),
                ica_router: ROUTER,
                additional_ica_routers: vec![],
            },
            provider: Arc::new(protected),
        });
        adapter
    }

    async fn tracked_uuid(dbs: &Dbs, nonce: u64) -> crate::transaction::TransactionUuid {
        dbs.2
            .retrieve_transaction_uuid_by_nonce_and_signer_address(
                &nonce.into(),
                &wallet().address(),
            )
            .await
            .unwrap()
            .unwrap_or_default()
    }

    /// The nonce the database tracks for the transaction, if any.
    async fn tracked_nonce(dbs: &Dbs, tx: &Transaction) -> Option<u64> {
        dbs.2
            .retrieve_nonce_by_transaction_uuid(&wallet().address(), &tx.uuid)
            .await
            .unwrap()
            .filter(|nonce| *nonce != hyperlane_core::U256::MAX)
            .map(|nonce| nonce.as_u64())
    }

    async fn inclusion_pass(
        pool: &crate::dispatcher::InclusionStagePool,
        state: &crate::dispatcher::DispatcherState,
        finality: &tokio::sync::mpsc::Sender<Transaction>,
    ) {
        tokio::time::timeout(
            Duration::from_secs(1),
            crate::dispatcher::InclusionStage::process_txs_step(pool, finality, state, "test"),
        )
        .await
        .unwrap()
        .unwrap();
    }

    /// A protected transaction whose signing fails, and whose estimate then
    /// keeps reverting, does not hold the nonce it was assigned: a later
    /// transaction is sent with it. The first transaction is sent with a
    /// different nonce once its estimate succeeds.
    #[tokio::test]
    async fn signing_failure_releases_nonce_for_later_transactions() {
        use crate::dispatcher::{DispatcherState, InclusionStagePool};
        use crate::DispatcherMetrics;

        let dbs = tmp_dbs();
        let lane = Arc::new(ProtectedLane::default());
        let normal_sent = Arc::default();
        let next_nonce = Arc::new(std::sync::atomic::AtomicU64::new(1));
        let adapter = shared_db_adapter(
            &dbs,
            recording_provider(&next_nonce, &normal_sent),
            lane_provider(&lane),
        );
        let reveal = transaction(&adapter, vec![payload(2, ROUTER, MAILBOX)]).await;
        let mut later = transaction(&adapter, vec![payload(1, ROUTER, MAILBOX)]).await;
        later.creation_timestamp = reveal.creation_timestamp + chrono::Duration::seconds(1);
        let state = DispatcherState::new(
            dbs.0.clone(),
            dbs.1.clone(),
            Arc::new(adapter),
            DispatcherMetrics::dummy_instance(),
            "test".into(),
        );
        let pool = InclusionStagePool::default();
        let (finality, _finality_receiver) = tokio::sync::mpsc::channel(10);
        pool.lock()
            .await
            .insert(reveal.uuid.clone(), reveal.clone());

        // Signing fails: nothing is sent and the nonce is released.
        lane.signing_fails.store(true, Ordering::SeqCst);
        inclusion_pass(&pool, &state, &finality).await;
        assert_eq!(*lane.signed.lock().unwrap(), vec![1]);
        let stored = stored_tx(&state, &reveal).await;
        assert_eq!(stored.status, TransactionStatus::PendingInclusion);
        assert!(stored.tx_hashes.is_empty());
        assert_eq!(stored.precursor().tx.nonce(), None);
        assert_eq!(stored.submission_attempts, 0);
        assert_eq!(tracked_nonce(&dbs, &reveal).await, None);
        assert_eq!(
            tracked_uuid(&dbs, 1).await,
            crate::transaction::TransactionUuid::default()
        );

        // The estimate now reverts, so the transaction defers before submission.
        lane.signing_fails.store(false, Ordering::SeqCst);
        lane.estimate_reverts.store(true, Ordering::SeqCst);
        for _ in 0..2 {
            inclusion_pass(&pool, &state, &finality).await;
        }
        assert_eq!(*lane.signed.lock().unwrap(), vec![1]);

        // A later transaction is sent with the released nonce.
        pool.lock().await.insert(later.uuid.clone(), later.clone());
        inclusion_pass(&pool, &state, &finality).await;
        assert_eq!(*normal_sent.lock().unwrap(), vec![1]);
        assert_eq!(
            stored_tx(&state, &later).await.status,
            TransactionStatus::Mempool
        );
        assert_eq!(tracked_uuid(&dbs, 1).await, later.uuid);
        assert_eq!(tracked_nonce(&dbs, &reveal).await, None);
        assert_eq!(
            stored_tx(&state, &reveal).await.status,
            TransactionStatus::PendingInclusion
        );

        // Once the estimate succeeds, the first transaction gets the next nonce.
        lane.estimate_reverts.store(false, Ordering::SeqCst);
        inclusion_pass(&pool, &state, &finality).await;
        assert_eq!(*lane.signed.lock().unwrap(), vec![1, 2]);
        assert_eq!(*lane.sent.lock().unwrap(), vec![2]);
        assert_eq!(*normal_sent.lock().unwrap(), vec![1]);
        let stored = stored_tx(&state, &reveal).await;
        assert_eq!(stored.status, TransactionStatus::Mempool);
        assert_eq!(stored.precursor().tx.nonce(), Some(&2.into()));
        assert_eq!(stored.tx_hashes.len(), 1);
        assert_eq!(stored.submission_attempts, 1);
        assert_eq!(tracked_uuid(&dbs, 2).await, reveal.uuid);
        assert_eq!(tracked_nonce(&dbs, &reveal).await, Some(2));
    }

    /// After a signing failure, the next pass sends the transaction once, with
    /// the first nonce. A later transaction gets the following nonce.
    #[tokio::test]
    async fn signing_failure_then_success_sends_once_without_nonce_gap() {
        use crate::dispatcher::{DispatcherState, InclusionStagePool};
        use crate::DispatcherMetrics;

        let dbs = tmp_dbs();
        let lane = Arc::new(ProtectedLane::default());
        let normal_sent = Arc::default();
        let next_nonce = Arc::new(std::sync::atomic::AtomicU64::new(1));
        let adapter = shared_db_adapter(
            &dbs,
            recording_provider(&next_nonce, &normal_sent),
            lane_provider(&lane),
        );
        let reveal = transaction(&adapter, vec![payload(2, ROUTER, MAILBOX)]).await;
        let mut later = transaction(&adapter, vec![payload(1, ROUTER, MAILBOX)]).await;
        later.creation_timestamp = reveal.creation_timestamp + chrono::Duration::seconds(1);
        let state = DispatcherState::new(
            dbs.0.clone(),
            dbs.1.clone(),
            Arc::new(adapter),
            DispatcherMetrics::dummy_instance(),
            "test".into(),
        );
        let pool = InclusionStagePool::default();
        let (finality, _finality_receiver) = tokio::sync::mpsc::channel(10);
        pool.lock()
            .await
            .insert(reveal.uuid.clone(), reveal.clone());

        lane.signing_fails.store(true, Ordering::SeqCst);
        inclusion_pass(&pool, &state, &finality).await;
        lane.signing_fails.store(false, Ordering::SeqCst);
        inclusion_pass(&pool, &state, &finality).await;

        assert_eq!(*lane.signed.lock().unwrap(), vec![1, 1]);
        assert_eq!(*lane.sent.lock().unwrap(), vec![1]);
        let stored = stored_tx(&state, &reveal).await;
        assert_eq!(stored.status, TransactionStatus::Mempool);
        assert_eq!(stored.precursor().tx.nonce(), Some(&1.into()));
        assert_eq!(stored.tx_hashes.len(), 1);
        assert_eq!(stored.submission_attempts, 1);
        assert_eq!(tracked_uuid(&dbs, 1).await, reveal.uuid);
        assert_eq!(tracked_nonce(&dbs, &reveal).await, Some(1));

        pool.lock().await.insert(later.uuid.clone(), later.clone());
        inclusion_pass(&pool, &state, &finality).await;
        assert_eq!(*normal_sent.lock().unwrap(), vec![2]);
        assert_eq!(*lane.sent.lock().unwrap(), vec![1]);
        assert_eq!(tracked_uuid(&dbs, 2).await, later.uuid);
    }

    /// A transaction reassigned a new nonce after its first nonce was used on
    /// chain keeps its earlier hash. If signing for the new nonce fails, that
    /// nonce is released for a later transaction, and the first transaction
    /// gets the next free nonce.
    #[tokio::test]
    async fn signing_failure_after_nonce_reassignment_releases_new_nonce() {
        let dbs = tmp_dbs();
        let lane = Arc::new(ProtectedLane::default());
        let normal_sent = Arc::default();
        let next_nonce = Arc::new(std::sync::atomic::AtomicU64::new(1));
        let adapter = shared_db_adapter(
            &dbs,
            recording_provider(&next_nonce, &normal_sent),
            lane_provider(&lane),
        );
        let mut reveal = transaction(&adapter, vec![payload(2, ROUTER, MAILBOX)]).await;
        let mut later = transaction(&adapter, vec![payload(1, ROUTER, MAILBOX)]).await;
        dbs.1.store_transaction_by_uuid(&later).await.unwrap();

        adapter.submit(&mut reveal).await.unwrap();
        reveal.status = TransactionStatus::Mempool;
        dbs.1.store_transaction_by_uuid(&reveal).await.unwrap();
        let first_hashes = reveal.tx_hashes.clone();
        assert_eq!(*lane.sent.lock().unwrap(), vec![1]);

        // Nonce 1 is finalized without this transaction: it gets nonce 2.
        next_nonce.store(2, Ordering::SeqCst);
        lane.signing_fails.store(true, Ordering::SeqCst);
        assert!(matches!(
            adapter.submit(&mut reveal).await,
            Err(LanderError::TxSubmissionDeferred)
        ));
        assert_eq!(*lane.signed.lock().unwrap(), vec![1, 2]);
        assert_eq!(reveal.precursor().tx.nonce(), Some(&1.into()));
        assert_eq!(reveal.tx_hashes, first_hashes);
        assert_eq!(tracked_nonce(&dbs, &reveal).await, None);
        assert_eq!(
            tracked_uuid(&dbs, 2).await,
            crate::transaction::TransactionUuid::default()
        );

        adapter.submit(&mut later).await.unwrap();
        assert_eq!(*normal_sent.lock().unwrap(), vec![2]);
        assert_eq!(tracked_uuid(&dbs, 2).await, later.uuid);

        lane.signing_fails.store(false, Ordering::SeqCst);
        adapter.submit(&mut reveal).await.unwrap();
        assert_eq!(*lane.signed.lock().unwrap(), vec![1, 2, 3]);
        assert_eq!(*lane.sent.lock().unwrap(), vec![1, 3]);
        assert!(reveal.tx_hashes.starts_with(&first_hashes));
        assert_eq!(reveal.tx_hashes.len(), 2);
        assert_eq!(tracked_uuid(&dbs, 3).await, reveal.uuid);
        assert_eq!(tracked_nonce(&dbs, &reveal).await, Some(3));
    }

    /// A nonce that was already signed for the transaction stays reserved when
    /// a later signing fails, whether the earlier send succeeded or returned an
    /// error. A later transaction gets the next nonce, and the first
    /// transaction signs its nonce again.
    #[tokio::test]
    async fn signing_failure_keeps_previously_signed_nonce() {
        for first_send_fails in [false, true] {
            let dbs = tmp_dbs();
            let lane = Arc::new(ProtectedLane::default());
            let normal_sent = Arc::default();
            let next_nonce = Arc::new(std::sync::atomic::AtomicU64::new(1));
            let adapter = shared_db_adapter(
                &dbs,
                recording_provider(&next_nonce, &normal_sent),
                lane_provider(&lane),
            );
            let mut reveal = transaction(&adapter, vec![payload(2, ROUTER, MAILBOX)]).await;
            let mut later = transaction(&adapter, vec![payload(1, ROUTER, MAILBOX)]).await;
            dbs.1.store_transaction_by_uuid(&later).await.unwrap();

            lane.send_fails.store(first_send_fails, Ordering::SeqCst);
            let first = adapter.submit(&mut reveal).await;
            assert_eq!(first.is_err(), first_send_fails, "{first:?}");
            assert_eq!(reveal.tx_hashes.len(), 1);
            // No receipt yet, so the next pass rebroadcasts.
            reveal.status = TransactionStatus::PendingInclusion;
            dbs.1.store_transaction_by_uuid(&reveal).await.unwrap();

            lane.send_fails.store(false, Ordering::SeqCst);
            lane.signing_fails.store(true, Ordering::SeqCst);
            assert!(matches!(
                adapter.submit(&mut reveal).await,
                Err(LanderError::TxSubmissionDeferred)
            ));
            let case = format!("first send fails: {first_send_fails}");
            assert_eq!(*lane.signed.lock().unwrap(), vec![1, 1], "{case}");
            assert_eq!(tracked_uuid(&dbs, 1).await, reveal.uuid, "{case}");
            assert_eq!(tracked_nonce(&dbs, &reveal).await, Some(1), "{case}");

            adapter.submit(&mut later).await.unwrap();
            assert_eq!(*normal_sent.lock().unwrap(), vec![2], "{case}");

            lane.signing_fails.store(false, Ordering::SeqCst);
            adapter.submit(&mut reveal).await.unwrap();
            assert_eq!(*lane.signed.lock().unwrap(), vec![1, 1, 1], "{case}");
            assert_eq!(*lane.sent.lock().unwrap(), vec![1, 1], "{case}");
            assert_eq!(tracked_uuid(&dbs, 1).await, reveal.uuid, "{case}");
            assert_eq!(tracked_uuid(&dbs, 2).await, later.uuid, "{case}");
        }
    }

    /// A transaction signed with a nonce whose links were cleared by an upper
    /// nonce overwrite is assigned the same nonce again. If signing then fails,
    /// the nonce stays reserved: it was signed before.
    #[tokio::test]
    async fn signing_failure_keeps_signed_nonce_reassigned_after_overwrite() {
        use crate::{AdaptsChainAction, TransactionUuid};

        let dbs = tmp_dbs();
        let lane = Arc::new(ProtectedLane::default());
        let normal_sent = Arc::default();
        let next_nonce = Arc::new(std::sync::atomic::AtomicU64::new(1));
        let adapter = shared_db_adapter(
            &dbs,
            recording_provider(&next_nonce, &normal_sent),
            lane_provider(&lane),
        );
        let mut reveal = transaction(&adapter, vec![payload(2, ROUTER, MAILBOX)]).await;
        let mut later = transaction(&adapter, vec![payload(1, ROUTER, MAILBOX)]).await;
        dbs.1.store_transaction_by_uuid(&later).await.unwrap();

        adapter.submit(&mut reveal).await.unwrap();
        dbs.1.store_transaction_by_uuid(&reveal).await.unwrap();
        adapter
            .run_command(AdaptsChainAction::OverwriteUpperNonce { nonce: None })
            .await
            .unwrap();
        assert_eq!(tracked_uuid(&dbs, 1).await, TransactionUuid::default());

        lane.signing_fails.store(true, Ordering::SeqCst);
        assert!(matches!(
            adapter.submit(&mut reveal).await,
            Err(LanderError::TxSubmissionDeferred)
        ));
        assert_eq!(*lane.signed.lock().unwrap(), vec![1, 1]);
        assert_eq!(tracked_uuid(&dbs, 1).await, reveal.uuid);
        assert_eq!(tracked_nonce(&dbs, &reveal).await, Some(1));

        adapter.submit(&mut later).await.unwrap();
        assert_eq!(*normal_sent.lock().unwrap(), vec![2]);

        lane.signing_fails.store(false, Ordering::SeqCst);
        adapter.submit(&mut reveal).await.unwrap();
        assert_eq!(*lane.signed.lock().unwrap(), vec![1, 1, 1]);
        assert_eq!(*lane.sent.lock().unwrap(), vec![1, 1]);
    }
}
