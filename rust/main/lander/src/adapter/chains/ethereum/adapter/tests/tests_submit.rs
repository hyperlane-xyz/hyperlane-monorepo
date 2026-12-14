use std::sync::Arc;
use std::time::Duration;

use ethers::abi::{Function, StateMutability};
use ethers::types::transaction::eip2718::TypedTransaction;
use ethers::types::transaction::eip2930::AccessList;
use ethers::types::{Address, Eip1559TransactionRequest, NameOrAddress, U256 as EthersU256, U64};
use hyperlane_core::{ChainCommunicationError, H256, U256};

use crate::adapter::chains::ethereum::tests::{mock_ample_balance, MockEvmProvider};
use crate::adapter::chains::ethereum::transaction::Precursor;
use crate::adapter::{AdaptsChain, AdaptsChainAction};
use crate::tests::evm::test_utils::mock_ethereum_adapter;
use crate::tests::test_utils::tmp_dbs;
use crate::{FullPayload, LanderError, TransactionUuid};

fn build_mock_typed_tx_and_function() -> (TypedTransaction, Function) {
    let typed_tx = TypedTransaction::Eip1559(Eip1559TransactionRequest {
        from: Some(Address::random()),
        to: Some(NameOrAddress::Address(Address::random())),
        gas: Some(EthersU256::from(21000)),
        value: None,
        data: None,
        nonce: None, // Start with no nonce
        access_list: AccessList::default(),
        max_fee_per_gas: Some(EthersU256::from(1000)),
        max_priority_fee_per_gas: Some(EthersU256::from(1000)),
        chain_id: Some(U64::from(1)),
    });

    #[allow(deprecated)]
    let function = Function {
        name: "test_function".into(),
        inputs: Vec::new(),
        outputs: Vec::new(),
        constant: None,
        state_mutability: StateMutability::Pure,
    };

    (typed_tx, function)
}

/// Test that adapter.submit assigns a nonce to a transaction
#[tokio::test]
async fn test_submit_assigns_nonce() {
    let (payload_db, tx_db, nonce_db) = tmp_dbs();

    let mut provider = MockEvmProvider::new();

    provider
        .expect_get_finalized_block_number()
        .returning(|_| Ok(43));

    // Provider returns next nonce = 51, so finalized will be 50
    provider
        .expect_get_next_nonce_on_finalized_block()
        .returning(|_, _| Ok(hyperlane_core::U256::from(51)));

    provider.expect_get_block().returning(|_| {
        Ok(Some(ethers::types::Block {
            number: Some(42.into()),
            base_fee_per_gas: Some(100.into()),
            gas_limit: 30000000.into(),
            ..Default::default()
        }))
    });

    mock_ample_balance(&mut provider);
    provider.expect_fee_history().returning(|_, _, _| {
        Ok(ethers::types::FeeHistory {
            oldest_block: 0.into(),
            reward: vec![vec![10.into()]],
            base_fee_per_gas: vec![200000.into()],
            gas_used_ratio: vec![0.0],
        })
    });

    provider.expect_send().returning(|_, _| Ok(H256::random()));

    let signer = Address::random();
    let block_time = Duration::from_millis(100);
    let minimum_time_between_resubmissions = Duration::from_millis(100);

    let adapter = mock_ethereum_adapter(
        provider,
        payload_db.clone(),
        tx_db.clone(),
        nonce_db.clone(),
        signer,
        block_time,
        minimum_time_between_resubmissions,
    );

    // Build a transaction
    let data = build_mock_typed_tx_and_function();
    let json_data = serde_json::to_vec(&data).expect("Failed to serialize data");

    let mut payload = FullPayload::random();
    payload.data = json_data;
    payload_db.store_payload_by_uuid(&payload).await.unwrap();

    let tx_results = adapter.build_transactions(&[payload]).await;
    assert_eq!(tx_results.len(), 1);

    let mut tx = tx_results[0].maybe_tx.clone().unwrap();

    // Verify transaction has no nonce initially
    assert!(
        tx.precursor().tx.nonce().is_none(),
        "Transaction should not have a nonce before submit"
    );

    // Submit the transaction - this will call update_boundaries which sets finalized=50, upper=51
    adapter
        .submit(&mut tx)
        .await
        .expect("Failed to submit transaction");

    // Verify the transaction was assigned a nonce
    let assigned_nonce = tx
        .precursor()
        .tx
        .nonce()
        .expect("Transaction should have a nonce after submit");
    assert_eq!(
        *assigned_nonce,
        EthersU256::from(51),
        "Transaction should be assigned nonce 51 (first available nonce)"
    );
}

/// Test that after run_command resets the nonce, submit assigns the correct new nonce
#[tokio::test]
async fn test_submit_assigns_correct_nonce_after_reset() {
    let (payload_db, tx_db, nonce_db) = tmp_dbs();

    let mut provider = MockEvmProvider::new();

    provider
        .expect_get_finalized_block_number()
        .returning(|_| Ok(43));

    // Provider returns next nonce = 91, so finalized will be 90
    provider
        .expect_get_next_nonce_on_finalized_block()
        .returning(|_, _| Ok(hyperlane_core::U256::from(91)));

    provider.expect_get_block().returning(|_| {
        Ok(Some(ethers::types::Block {
            number: Some(42.into()),
            base_fee_per_gas: Some(100.into()),
            gas_limit: 30000000.into(),
            ..Default::default()
        }))
    });

    mock_ample_balance(&mut provider);
    provider.expect_fee_history().returning(|_, _, _| {
        Ok(ethers::types::FeeHistory {
            oldest_block: 0.into(),
            reward: vec![vec![10.into()]],
            base_fee_per_gas: vec![200000.into()],
            gas_used_ratio: vec![0.0],
        })
    });

    provider.expect_send().returning(|_, _| Ok(H256::random()));

    let signer = Address::random();
    let block_time = Duration::from_millis(100);
    let minimum_time_between_resubmissions = Duration::from_millis(100);

    let adapter = mock_ethereum_adapter(
        provider,
        payload_db.clone(),
        tx_db.clone(),
        nonce_db.clone(),
        signer,
        block_time,
        minimum_time_between_resubmissions,
    );

    // Set up initial state: finalized = 90, upper = 150
    // This simulates a situation where we have many pending transactions
    adapter
        .nonce_manager
        .state
        .set_finalized_nonce_test(&hyperlane_core::U256::from(90))
        .await
        .unwrap();
    adapter
        .nonce_manager
        .state
        .set_upper_nonce_test(&hyperlane_core::U256::from(150))
        .await
        .unwrap();

    // Build and submit a transaction
    let data = build_mock_typed_tx_and_function();
    let json_data = serde_json::to_vec(&data).expect("Failed to serialize data");

    let mut payload = FullPayload::random();
    payload.data = json_data;
    payload_db.store_payload_by_uuid(&payload).await.unwrap();

    let tx_results = adapter.build_transactions(&[payload]).await;
    assert_eq!(tx_results.len(), 1);

    let mut tx = tx_results[0].maybe_tx.clone().unwrap();

    // Make sure all the nonces are in use.
    for i in 90..150 {
        let tx_nonce = U256::from(i);
        let tx_uuid = TransactionUuid::random();
        adapter
            .nonce_manager
            .state
            .set_tracked_tx_uuid_test(&tx_nonce, &tx_uuid)
            .await
            .expect("Failed to store nonce and transaction uuid");
        let mut tx_clone = tx.clone();
        tx_clone.uuid = tx_uuid;
        tx_db.store_transaction_by_uuid(&tx_clone).await.unwrap();
    }

    // Submit the transaction - update_boundaries will set finalized=90, but upper stays at 150
    // because finalized (90) < upper (150)
    adapter
        .submit(&mut tx)
        .await
        .expect("Failed to submit transaction");

    // Verify the transaction was assigned nonce 150 (upper nonce)
    // This demonstrates that upper nonce has not been reset yet
    let assigned_nonce = tx
        .precursor()
        .tx
        .nonce()
        .expect("Transaction should have a nonce");
    assert_eq!(
        *assigned_nonce,
        EthersU256::from(150),
        "New transaction should be assigned nonce 150 (upper nonce)"
    );

    // Overwrite upper nonce to 100 using run_command
    adapter
        .run_command(AdaptsChainAction::OverwriteUpperNonce { nonce: Some(100) })
        .await
        .expect("Failed to overwrite nonce");

    // Submit the transaction - update_boundaries will set finalized=90, but upper stays at 100
    // because finalized (90) < upper (100)
    adapter
        .submit(&mut tx)
        .await
        .expect("Failed to submit transaction");

    // Verify the transaction was assigned nonce 100 (upper nonce)
    // This demonstrates that run_command successfully overwrite the nonce
    let assigned_nonce = tx
        .precursor()
        .tx
        .nonce()
        .expect("Transaction should have a nonce");
    assert_eq!(
        *assigned_nonce,
        EthersU256::from(100),
        "New transaction should be assigned nonce 100 (upper after reset)"
    );

    // Verify the upper nonce was incremented to 101
    let new_upper_nonce = adapter
        .nonce_manager
        .state
        .get_upper_nonce_test()
        .await
        .unwrap();
    assert_eq!(
        new_upper_nonce,
        hyperlane_core::U256::from(101),
        "Upper nonce should be incremented to 101 after transaction submission"
    );
}

/// Test that multiple submissions after reset increment nonces correctly
#[tokio::test]
async fn test_multiple_submissions_after_reset() {
    let (payload_db, tx_db, nonce_db) = tmp_dbs();

    let mut provider = MockEvmProvider::new();

    provider
        .expect_get_finalized_block_number()
        .returning(|_| Ok(43));

    provider
        .expect_get_next_nonce_on_finalized_block()
        .returning(|_, _| Ok(hyperlane_core::U256::from(100)));

    provider.expect_get_block().returning(|_| {
        Ok(Some(ethers::types::Block {
            number: Some(42.into()),
            base_fee_per_gas: Some(100.into()),
            gas_limit: 30000000.into(),
            ..Default::default()
        }))
    });

    mock_ample_balance(&mut provider);
    provider.expect_fee_history().returning(|_, _, _| {
        Ok(ethers::types::FeeHistory {
            oldest_block: 0.into(),
            reward: vec![vec![10.into()]],
            base_fee_per_gas: vec![200000.into()],
            gas_used_ratio: vec![0.0],
        })
    });

    provider.expect_send().returning(|_, _| Ok(H256::random()));

    let signer = Address::random();
    let block_time = Duration::from_millis(100);
    let minimum_time_between_resubmissions = Duration::from_millis(100);

    let adapter = mock_ethereum_adapter(
        provider,
        payload_db.clone(),
        tx_db.clone(),
        nonce_db.clone(),
        signer,
        block_time,
        minimum_time_between_resubmissions,
    );

    // Set up initial state: finalized = 100, upper = 150
    adapter
        .nonce_manager
        .state
        .set_finalized_nonce_test(&hyperlane_core::U256::from(100))
        .await
        .unwrap();
    adapter
        .nonce_manager
        .state
        .set_upper_nonce_test(&hyperlane_core::U256::from(150))
        .await
        .unwrap();

    // Overwrite upper nonce to 101 using run_command
    adapter
        .run_command(AdaptsChainAction::OverwriteUpperNonce { nonce: Some(101) })
        .await
        .expect("Failed to overwrite nonce");

    let tx1 = build_and_store_transaction(&adapter, &payload_db).await;
    // Make sure all the nonces are in use.
    for i in 100..101 {
        let tx_nonce = U256::from(i);
        let tx_uuid = TransactionUuid::random();
        adapter
            .nonce_manager
            .state
            .set_tracked_tx_uuid_test(&tx_nonce, &tx_uuid)
            .await
            .expect("Failed to store nonce and transaction uuid");
        let mut tx_clone = tx1.clone();
        tx_clone.uuid = tx_uuid;
        tx_db.store_transaction_by_uuid(&tx_clone).await.unwrap();
    }

    // Submit three transactions and verify nonce increments
    // First submit will call update_boundaries (setting finalized=100, upper=101)
    // Subsequent submits happen too quickly to trigger another update_boundaries
    let expected_nonces = vec![101, 102, 103];

    for expected_nonce in expected_nonces {
        let data = build_mock_typed_tx_and_function();
        let json_data = serde_json::to_vec(&data).expect("Failed to serialize data");

        let mut payload = FullPayload::random();
        payload.data = json_data;
        payload_db.store_payload_by_uuid(&payload).await.unwrap();

        let tx_results = adapter.build_transactions(&[payload]).await;
        assert_eq!(tx_results.len(), 1);

        let mut tx = tx_results[0].maybe_tx.clone().unwrap();
        tx_db.store_transaction_by_uuid(&tx).await.unwrap();

        // Submit the transaction
        adapter
            .submit(&mut tx)
            .await
            .expect("Failed to submit transaction");

        // Verify the nonce
        let assigned_nonce = tx
            .precursor()
            .tx
            .nonce()
            .expect("Transaction should have a nonce");
        assert_eq!(
            *assigned_nonce,
            EthersU256::from(expected_nonce),
            "Transaction should be assigned nonce {}",
            expected_nonce
        );
    }

    // Verify the final upper nonce
    let db_upper_nonce = adapter
        .nonce_manager
        .state
        .get_upper_nonce_test()
        .await
        .unwrap();
    assert_eq!(
        db_upper_nonce,
        hyperlane_core::U256::from(104),
        "Upper nonce should be 104 after three submissions"
    );
}

/// Submits a fresh transaction whose first broadcast fails with `send_error`.
async fn submit_first_send_with_error(
    send_error: &str,
) -> (Result<(), LanderError>, crate::transaction::Transaction) {
    let (payload_db, tx_db, nonce_db) = tmp_dbs();

    let mut provider = MockEvmProvider::new();

    provider
        .expect_get_finalized_block_number()
        .returning(|_| Ok(43));

    provider
        .expect_get_next_nonce_on_finalized_block()
        .returning(|_, _| Ok(hyperlane_core::U256::from(51)));

    provider.expect_get_block().returning(|_| {
        Ok(Some(ethers::types::Block {
            number: Some(42.into()),
            base_fee_per_gas: Some(100.into()),
            gas_limit: 30000000.into(),
            ..Default::default()
        }))
    });

    mock_ample_balance(&mut provider);
    provider.expect_fee_history().returning(|_, _, _| {
        Ok(ethers::types::FeeHistory {
            oldest_block: 0.into(),
            reward: vec![vec![10.into()]],
            base_fee_per_gas: vec![200000.into()],
            gas_used_ratio: vec![0.0],
        })
    });

    let send_error_str = send_error.to_string();
    provider
        .expect_send()
        .returning(move |_, _| Err(ChainCommunicationError::CustomError(send_error_str.clone())));

    let signer = Address::random();
    let block_time = Duration::from_millis(100);
    let minimum_time_between_resubmissions = Duration::from_millis(100);

    let adapter = mock_ethereum_adapter(
        provider,
        payload_db.clone(),
        tx_db,
        nonce_db,
        signer,
        block_time,
        minimum_time_between_resubmissions,
    );

    let mut tx = build_and_store_transaction(&adapter, &payload_db).await;
    let result = adapter.submit(&mut tx).await;
    (result, tx)
}

#[tokio::test]
async fn test_submit_treats_ethermint_nonce_errors_as_tx_already_exists() {
    let send_errors = [
        "nonce too low",
        "gas wanted -1, gas fee is insufficient",
        "tx already exists in tx pool cache",
        "Tx already exist in the fetch queue",
    ];

    for send_error in send_errors {
        let (result, _) = submit_first_send_with_error(send_error).await;
        assert!(
            matches!(result, Err(LanderError::TxAlreadyExists)),
            "Expected TxAlreadyExists for send error: {send_error:?}, got: {result:?}"
        );
    }
}

/// "already known" on a first send can follow a lost response, before any hash was
/// recorded. It must stay a retryable submission error rather than mark the
/// transaction as already broadcast with nothing to poll.
#[tokio::test]
async fn test_submit_keeps_first_send_already_known_retryable() {
    use crate::error::IsRetryable;

    let (result, tx) = submit_first_send_with_error("already known").await;
    let error = result.expect_err("first send must fail");
    assert!(
        !matches!(
            error,
            LanderError::TxAlreadyExists | LanderError::TxGasCapReached
        ),
        "unexpected classification: {error:?}"
    );
    assert!(error.is_retryable(), "expected retryable, got: {error:?}");
    assert!(tx.precursor().tx.nonce().is_none());
    assert!(tx.tx_hashes.is_empty());
}

/// Test that submit handles nonce reset to finalized + 1
#[tokio::test]
async fn test_submit_after_reset_to_finalized_plus_one() {
    let (payload_db, tx_db, nonce_db) = tmp_dbs();

    let mut provider = MockEvmProvider::new();

    provider
        .expect_get_finalized_block_number()
        .returning(|_| Ok(43));

    // Provider returns next nonce = 76, so finalized will be 75
    provider
        .expect_get_next_nonce_on_finalized_block()
        .returning(|_, _| Ok(hyperlane_core::U256::from(76)));

    provider.expect_get_block().returning(|_| {
        Ok(Some(ethers::types::Block {
            number: Some(42.into()),
            base_fee_per_gas: Some(100.into()),
            gas_limit: 30000000.into(),
            ..Default::default()
        }))
    });

    mock_ample_balance(&mut provider);
    provider.expect_fee_history().returning(|_, _, _| {
        Ok(ethers::types::FeeHistory {
            oldest_block: 0.into(),
            reward: vec![vec![10.into()]],
            base_fee_per_gas: vec![200000.into()],
            gas_used_ratio: vec![0.0],
        })
    });

    provider.expect_send().returning(|_, _| Ok(H256::random()));

    let signer = Address::random();
    let block_time = Duration::from_millis(100);
    let minimum_time_between_resubmissions = Duration::from_millis(100);

    let adapter = mock_ethereum_adapter(
        provider,
        payload_db.clone(),
        tx_db.clone(),
        nonce_db.clone(),
        signer,
        block_time,
        minimum_time_between_resubmissions,
    );

    // Set up initial state: finalized = 75, upper = 200
    adapter
        .nonce_manager
        .state
        .set_finalized_nonce_test(&hyperlane_core::U256::from(75))
        .await
        .unwrap();
    adapter
        .nonce_manager
        .state
        .set_upper_nonce_test(&hyperlane_core::U256::from(200))
        .await
        .unwrap();

    // Overwrite upper nonce to None (finalized + 1 = 76)
    adapter
        .run_command(AdaptsChainAction::OverwriteUpperNonce { nonce: None })
        .await
        .expect("Failed to overwrite nonce to finalized + 1");

    // Build and submit a transaction
    let data = build_mock_typed_tx_and_function();
    let json_data = serde_json::to_vec(&data).expect("Failed to serialize data");

    let mut payload = FullPayload::random();
    payload.data = json_data;
    payload_db.store_payload_by_uuid(&payload).await.unwrap();

    let tx_results = adapter.build_transactions(&[payload]).await;
    assert_eq!(tx_results.len(), 1);

    let mut tx = tx_results[0].maybe_tx.clone().unwrap();

    // Submit the transaction - update_boundaries sets finalized=75, upper stays at 76 (from run_command)
    adapter
        .submit(&mut tx)
        .await
        .expect("Failed to submit transaction");

    // Verify the transaction was assigned nonce 76 (upper nonce after reset to finalized+1)
    let assigned_nonce = tx
        .precursor()
        .tx
        .nonce()
        .expect("Transaction should have a nonce");
    assert_eq!(
        *assigned_nonce,
        EthersU256::from(76),
        "Transaction should be assigned nonce 76 (upper after reset to finalized+1)"
    );

    // Verify the upper nonce
    let new_upper_nonce = adapter
        .nonce_manager
        .state
        .get_upper_nonce_test()
        .await
        .unwrap();
    assert_eq!(
        new_upper_nonce,
        hyperlane_core::U256::from(77),
        "Upper nonce should be 77 after submission"
    );
}

/// Test that submit correctly handles interleaved resets and submissions
#[tokio::test]
async fn test_submit_with_interleaved_resets() {
    let (payload_db, tx_db, nonce_db) = tmp_dbs();

    let mut provider = MockEvmProvider::new();

    provider
        .expect_get_finalized_block_number()
        .returning(|_| Ok(43));

    provider
        .expect_get_next_nonce_on_finalized_block()
        .returning(|_, _| Ok(hyperlane_core::U256::from(51)));

    provider.expect_get_block().returning(|_| {
        Ok(Some(ethers::types::Block {
            number: Some(42.into()),
            base_fee_per_gas: Some(100.into()),
            gas_limit: 30000000.into(),
            ..Default::default()
        }))
    });

    mock_ample_balance(&mut provider);
    provider.expect_fee_history().returning(|_, _, _| {
        Ok(ethers::types::FeeHistory {
            oldest_block: 0.into(),
            reward: vec![vec![10.into()]],
            base_fee_per_gas: vec![200000.into()],
            gas_used_ratio: vec![0.0],
        })
    });

    provider.expect_send().returning(|_, _| Ok(H256::random()));

    let signer = Address::random();
    let block_time = Duration::from_millis(100);
    let minimum_time_between_resubmissions = Duration::from_millis(100);

    let adapter = mock_ethereum_adapter(
        provider,
        payload_db.clone(),
        tx_db.clone(),
        nonce_db.clone(),
        signer,
        block_time,
        minimum_time_between_resubmissions,
    );

    // Set up initial state: finalized = 50, upper = 100
    adapter
        .nonce_manager
        .state
        .set_finalized_nonce_test(&hyperlane_core::U256::from(50))
        .await
        .unwrap();
    adapter
        .nonce_manager
        .state
        .set_upper_nonce_test(&hyperlane_core::U256::from(100))
        .await
        .unwrap();

    // First submission - update_boundaries sets finalized=50, upper stays at 100
    // Next nonce will be 100
    let mut tx1 = build_and_store_transaction(&adapter, &payload_db).await;

    // Make sure all the nonces are in use.
    for i in 50..100 {
        let tx_nonce = U256::from(i);
        let tx_uuid = TransactionUuid::random();
        adapter
            .nonce_manager
            .state
            .set_tracked_tx_uuid_test(&tx_nonce, &tx_uuid)
            .await
            .expect("Failed to store nonce and transaction uuid");
        let mut tx_clone = tx1.clone();
        tx_clone.uuid = tx_uuid;
        tx_db.store_transaction_by_uuid(&tx_clone).await.unwrap();
    }

    adapter
        .submit(&mut tx1)
        .await
        .expect("Failed to submit transaction 1");
    assert_eq!(
        *tx1.precursor().tx.nonce().unwrap(),
        EthersU256::from(100),
        "First transaction should have nonce 100"
    );

    // Reset to 80 - effectively rolling back the nonce
    adapter
        .run_command(AdaptsChainAction::OverwriteUpperNonce { nonce: Some(80) })
        .await
        .expect("Failed to overwrite nonce to 80");

    // Second submission - upper is now 80
    let mut tx2 = build_and_store_transaction(&adapter, &payload_db).await;
    tx_db.store_transaction_by_uuid(&tx2).await.unwrap();
    adapter
        .submit(&mut tx2)
        .await
        .expect("Failed to submit transaction 2");
    assert_eq!(
        *tx2.precursor().tx.nonce().unwrap(),
        EthersU256::from(80),
        "Second transaction should have nonce 80 after reset"
    );

    // Third submission - upper is now 81, so next nonce is 81
    let mut tx3 = build_and_store_transaction(&adapter, &payload_db).await;
    adapter
        .submit(&mut tx3)
        .await
        .expect("Failed to submit transaction 3");
    tx_db.store_transaction_by_uuid(&tx3).await.unwrap();
    assert_eq!(
        *tx3.precursor().tx.nonce().unwrap(),
        EthersU256::from(81),
        "Third transaction should have nonce 81"
    );

    // Final upper nonce should be 82
    let db_upper_nonce = adapter
        .nonce_manager
        .state
        .get_upper_nonce_test()
        .await
        .unwrap();
    assert_eq!(
        db_upper_nonce,
        hyperlane_core::U256::from(82),
        "Final upper nonce should be 82"
    );
}

// Helper function to build and store a transaction
async fn build_and_store_transaction(
    adapter: &crate::adapter::chains::ethereum::EthereumAdapter,
    payload_db: &Arc<dyn crate::dispatcher::PayloadDb>,
) -> crate::transaction::Transaction {
    let data = build_mock_typed_tx_and_function();
    let json_data = serde_json::to_vec(&data).expect("Failed to serialize data");

    let mut payload = FullPayload::random();
    payload.data = json_data;
    payload_db.store_payload_by_uuid(&payload).await.unwrap();

    let tx_results = adapter.build_transactions(&[payload]).await;
    assert_eq!(tx_results.len(), 1);

    tx_results[0].maybe_tx.clone().unwrap()
}

#[tokio::test]
async fn failed_nonce_read_keeps_transaction_and_nonce_state_unchanged() {
    let (payload_db, tx_db, nonce_db) = tmp_dbs();
    let signer = Address::random();
    let mut provider = MockEvmProvider::new();
    provider
        .expect_get_next_nonce_on_finalized_block()
        .once()
        .returning(|_, _| {
            Err(ChainCommunicationError::CustomError(
                "nonce read failure".to_owned(),
            ))
        });
    // Gas reads may be polled before the nonce failure. They remain read-only;
    // no send expectation means submitting before both reads finish would fail.
    provider.expect_get_block().returning(|_| {
        Ok(Some(ethers::types::Block {
            number: Some(42.into()),
            base_fee_per_gas: Some(100.into()),
            gas_limit: 30_000_000.into(),
            ..Default::default()
        }))
    });
    mock_ample_balance(&mut provider);
    provider.expect_fee_history().returning(|_, _, _| {
        Ok(ethers::types::FeeHistory {
            oldest_block: 0.into(),
            reward: vec![vec![10.into()]],
            base_fee_per_gas: vec![200_000.into()],
            gas_used_ratio: vec![0.0],
        })
    });
    let adapter = mock_ethereum_adapter(
        provider,
        payload_db.clone(),
        tx_db,
        nonce_db.clone(),
        signer,
        Duration::from_millis(100),
        Duration::from_millis(100),
    );
    let mut tx = build_and_store_transaction(&adapter, &payload_db).await;
    tx.payload_details[0].success_criteria = Some(vec![7; 4096]);
    let before = tx.clone();
    let error = adapter.submit(&mut tx).await.unwrap_err();
    assert_eq!(
        error.to_string(),
        "Failed to update boundary nonces: Provider error"
    );
    assert_eq!(tx, before);
    assert!(nonce_db
        .retrieve_finalized_nonce_by_signer_address(&signer)
        .await
        .unwrap()
        .is_none());
    assert!(nonce_db
        .retrieve_upper_nonce_by_signer_address(&signer)
        .await
        .unwrap()
        .is_none());
}

#[tokio::test]
async fn legacy_gas_capped_transaction_is_rebroadcast_after_missing_receipts() {
    assert_gas_capped_transaction_is_rebroadcast(
        crate::adapter::chains::ethereum::tests::ExpectedTxType::Legacy,
    )
    .await;
}

#[tokio::test]
async fn eip1559_gas_capped_transaction_is_rebroadcast_after_missing_receipts() {
    assert_gas_capped_transaction_is_rebroadcast(
        crate::adapter::chains::ethereum::tests::ExpectedTxType::Eip1559,
    )
    .await;
}

/// A failed send at a newly reserved nonce must stay in the submission retry
/// loop. Polling an older hash could finalize its UUID and strand the reservation.
#[tokio::test]
async fn capped_fee_rejection_after_renonce_keeps_submission_retryable() {
    use crate::adapter::chains::ethereum::gas_price::GasPrice;
    use crate::adapter::chains::ethereum::tests::{dummy_evm_tx, ExpectedTxType};
    use crate::adapter::chains::ethereum::EthereumAdapter;
    use crate::error::IsRetryable;
    use crate::TransactionStatus;

    for tx_type in [ExpectedTxType::Legacy, ExpectedTxType::Eip1559] {
        for send_error in [
            "insufficient fee",
            "replacement transaction underpriced",
            "already known",
        ] {
            let (payload_db, tx_db, nonce_db) = tmp_dbs();
            let signer = Address::random();
            let old_hash = H256::random();
            let new_hash = H256::random();
            let mut provider = MockEvmProvider::new();
            provider.expect_get_block().returning(|_| {
                Ok(Some(ethers::types::Block {
                    base_fee_per_gas: Some(100.into()),
                    ..Default::default()
                }))
            });
            mock_ample_balance(&mut provider);
            provider
                .expect_fee_history()
                .returning(|_, _, _| Ok(crate::tests::evm::test_utils::mock_fee_history(100, 10)));
            // Nonce 51 finalized, but the receipt lookup temporarily misses it.
            provider
                .expect_get_next_nonce_on_finalized_block()
                .returning(|_, _| Ok(52.into()));
            provider
                .expect_get_transaction_receipt()
                .once()
                .returning(|_| Ok(None));
            let mut send_sequence = mockall::Sequence::new();
            provider
                .expect_send()
                .withf(|tx, _| {
                    tx.nonce() == Some(&EthersU256::from(52))
                        && tx.gas_price() == Some(EthersU256::from(1_000))
                })
                .once()
                .in_sequence(&mut send_sequence)
                .returning(move |_, _| {
                    Err(ChainCommunicationError::CustomError(send_error.to_owned()))
                });
            provider
                .expect_send()
                .withf(|tx, _| tx.nonce() == Some(&EthersU256::from(52)))
                .once()
                .in_sequence(&mut send_sequence)
                .returning(move |_, _| Ok(new_hash));

            let mut adapter = mock_ethereum_adapter(
                provider,
                payload_db,
                tx_db.clone(),
                nonce_db,
                signer,
                Duration::ZERO,
                Duration::ZERO,
            );
            adapter.transaction_overrides.gas_price_cap_multiplier = Some(1.into());
            let gas_price = match tx_type {
                ExpectedTxType::Legacy => {
                    adapter.transaction_overrides.gas_price = Some(1_000.into());
                    GasPrice::NonEip1559 {
                        gas_price: 1_000.into(),
                    }
                }
                ExpectedTxType::Eip1559 => {
                    adapter.transaction_overrides.max_fee_per_gas = Some(1_000.into());
                    adapter.transaction_overrides.max_priority_fee_per_gas = Some(1_000.into());
                    GasPrice::Eip1559 {
                        max_fee: 1_000.into(),
                        max_priority_fee: 1_000.into(),
                    }
                }
                ExpectedTxType::Eip2930 => unreachable!(),
            };
            let mut tx = dummy_evm_tx(tx_type, vec![], TransactionStatus::Mempool, signer);
            tx.precursor_mut().tx.set_nonce(51);
            tx.precursor_mut().tx.set_gas(21_000);
            EthereumAdapter::update_tx_gas_price(&mut tx, gas_price);
            tx.tx_hashes.push(old_hash.into());
            adapter
                .nonce_manager
                .state
                .set_tracked_tx_uuid_test(&51.into(), &tx.uuid)
                .await
                .unwrap();
            tx_db.store_transaction_by_uuid(&tx).await.unwrap();

            tx.status = adapter.tx_statuses(&[tx.clone()]).await[0]
                .as_ref()
                .unwrap()
                .clone();
            assert_eq!(tx.status, TransactionStatus::PendingInclusion);
            let error = adapter.submit(&mut tx).await.unwrap_err();
            assert!(error.is_retryable(), "{tx_type:?}: {send_error}: {error:?}");
            assert_eq!(tx.precursor().tx.nonce(), Some(&EthersU256::from(51)));
            assert_eq!(tx.tx_hashes, vec![old_hash.into()]);
            assert_eq!(
                adapter
                    .nonce_manager
                    .state
                    .get_tracked_tx_uuid(&52.into())
                    .await
                    .unwrap(),
                tx.uuid
            );

            // The inclusion stage retries this error instead of parking the tx and
            // polling the old hash. Retry the same reserved nonce until accepted.
            adapter.submit(&mut tx).await.unwrap();
            assert_eq!(tx.precursor().tx.nonce(), Some(&EthersU256::from(52)));
            assert_eq!(tx.tx_hashes, vec![old_hash.into(), new_hash.into()]);
            tx_db.store_transaction_by_uuid(&tx).await.unwrap();
            let fresh = dummy_evm_tx(tx_type, vec![], TransactionStatus::PendingInclusion, signer);
            assert_eq!(
                adapter.calculate_nonce(&fresh).await.unwrap(),
                U256::from(53)
            );
        }
    }
}

async fn assert_gas_capped_transaction_is_rebroadcast(
    tx_type: crate::adapter::chains::ethereum::tests::ExpectedTxType,
) {
    use crate::adapter::chains::ethereum::gas_price::GasPrice;
    use crate::adapter::chains::ethereum::tests::{dummy_evm_tx, ExpectedTxType};
    use crate::adapter::chains::ethereum::EthereumAdapter;
    use crate::TransactionStatus;

    let (payload_db, tx_db, nonce_db) = tmp_dbs();
    let signer = Address::random();
    let gas_price = match tx_type {
        ExpectedTxType::Legacy => GasPrice::NonEip1559 {
            gas_price: 1_000.into(),
        },
        ExpectedTxType::Eip1559 => GasPrice::Eip1559 {
            max_fee: 1_000.into(),
            max_priority_fee: 1_000.into(),
        },
        ExpectedTxType::Eip2930 => unreachable!(),
    };
    let mut tx = dummy_evm_tx(tx_type, vec![], TransactionStatus::Mempool, signer);
    tx.precursor_mut().tx.set_nonce(51);
    tx.precursor_mut().tx.set_gas(21_000);
    EthereumAdapter::update_tx_gas_price(&mut tx, gas_price.clone());
    let replacement_hash = H256::random();
    tx.tx_hashes = vec![H256::random().into(), replacement_hash.into()];
    let original = tx.clone();

    let mut provider = MockEvmProvider::new();
    provider
        .expect_get_next_nonce_on_finalized_block()
        .returning(|_, _| Ok(51.into()));
    provider
        .expect_get_transaction_receipt()
        .times(2)
        .returning(|_| Ok(None));
    provider.expect_get_block().returning(|_| {
        Ok(Some(ethers::types::Block {
            base_fee_per_gas: Some(100.into()),
            ..Default::default()
        }))
    });
    mock_ample_balance(&mut provider);
    provider
        .expect_fee_history()
        .returning(|_, _, _| Ok(crate::tests::evm::test_utils::mock_fee_history(100, 10)));
    let expected_tx = tx.precursor().tx.clone();
    provider
        .expect_send()
        .withf(move |tx, _| *tx == expected_tx)
        .once()
        .returning(move |_, _| Ok(replacement_hash));
    provider.expect_send().once().returning(|_, _| {
        Err(ChainCommunicationError::CustomError(
            "temporary send failure".to_owned(),
        ))
    });
    provider.expect_send().once().returning(|_, _| {
        Err(ChainCommunicationError::CustomError(
            "already known".to_owned(),
        ))
    });
    for error in [
        "replacement transaction underpriced",
        "insufficient fee",
        "Fair pubdata price too high",
    ] {
        provider
            .expect_send()
            .once()
            .returning(move |_, _| Err(ChainCommunicationError::CustomError(error.to_owned())));
    }
    provider
        .expect_send()
        .once()
        .returning(move |_, _| Ok(replacement_hash));

    let mut adapter = mock_ethereum_adapter(
        provider,
        payload_db,
        tx_db.clone(),
        nonce_db,
        signer,
        Duration::from_millis(100),
        Duration::from_millis(100),
    );
    adapter.transaction_overrides.gas_price_cap_multiplier = Some(1.into());
    match tx_type {
        ExpectedTxType::Legacy => adapter.transaction_overrides.gas_price = Some(1_000.into()),
        ExpectedTxType::Eip1559 => {
            adapter.transaction_overrides.max_fee_per_gas = Some(1_000.into());
            adapter.transaction_overrides.max_priority_fee_per_gas = Some(1_000.into());
        }
        ExpectedTxType::Eip2930 => unreachable!(),
    }
    adapter
        .nonce_manager
        .state
        .set_tracked_tx_uuid_test(&51.into(), &tx.uuid)
        .await
        .unwrap();
    tx_db.store_transaction_by_uuid(&tx).await.unwrap();

    // Receipt absence after a successful broadcast transitions the transaction back
    // to pending. It must still send when escalation cannot increase either fee.
    tx.status = adapter.tx_statuses(&[tx.clone()]).await[0]
        .as_ref()
        .unwrap()
        .clone();
    assert_eq!(tx.status, TransactionStatus::PendingInclusion);
    adapter.submit(&mut tx).await.unwrap();
    // A failed identical rebroadcast parks the transaction for status polling; it
    // must never surface as a non-retryable error that drops it and frees the nonce.
    assert!(matches!(
        adapter.submit(&mut tx).await,
        Err(LanderError::TxGasCapReached)
    ));
    assert!(matches!(
        adapter.submit(&mut tx).await,
        Err(LanderError::TxAlreadyExists)
    ));
    for _ in 0..3 {
        assert!(matches!(
            adapter.submit(&mut tx).await,
            Err(LanderError::TxGasCapReached)
        ));
    }
    adapter.submit(&mut tx).await.unwrap();

    assert_eq!(tx.precursor().tx, original.precursor().tx);
    assert_eq!(tx.precursor().extract_gas_price(), gas_price);
    assert_eq!(tx.tx_hashes, original.tx_hashes);
}

/// Once the nonce manager reassigns an outdated nonce it has already persisted the
/// new one, so `submit` must broadcast it even at unchanged fees and in `Mempool`.
/// Skipping the send would leave the new nonce unused and stall every later
/// transaction; a duplicate delivery only reverts on the Mailbox.
#[tokio::test]
async fn reassigned_nonce_is_broadcast_even_when_fees_are_unchanged() {
    use crate::adapter::chains::ethereum::gas_price::GasPrice;
    use crate::adapter::chains::ethereum::tests::{dummy_evm_tx, ExpectedTxType};
    use crate::adapter::chains::ethereum::EthereumAdapter;
    use crate::TransactionStatus;

    let (payload_db, tx_db, nonce_db) = tmp_dbs();
    let signer = Address::random();
    let gas_price = GasPrice::Eip1559 {
        max_fee: 1_000.into(),
        max_priority_fee: 1_000.into(),
    };
    let mut tx = dummy_evm_tx(
        ExpectedTxType::Eip1559,
        vec![],
        TransactionStatus::Mempool,
        signer,
    );
    tx.precursor_mut().tx.set_nonce(51);
    tx.precursor_mut().tx.set_gas(21_000);
    EthereumAdapter::update_tx_gas_price(&mut tx, gas_price.clone());
    tx.tx_hashes = vec![H256::random().into()];

    let mut provider = MockEvmProvider::new();
    // Finalized nonce 59 is past the transaction's nonce 51.
    provider
        .expect_get_next_nonce_on_finalized_block()
        .returning(|_, _| Ok(60.into()));
    provider.expect_get_block().returning(|_| {
        Ok(Some(ethers::types::Block {
            base_fee_per_gas: Some(100.into()),
            ..Default::default()
        }))
    });
    mock_ample_balance(&mut provider);
    provider
        .expect_fee_history()
        .returning(|_, _, _| Ok(crate::tests::evm::test_utils::mock_fee_history(100, 10)));
    let new_hash = H256::random();
    provider
        .expect_send()
        .withf(|tx, _| tx.nonce().is_some_and(|nonce| *nonce != 51.into()))
        .once()
        .returning(move |_, _| Ok(new_hash));

    let mut adapter = mock_ethereum_adapter(
        provider,
        payload_db,
        tx_db.clone(),
        nonce_db,
        signer,
        Duration::from_millis(100),
        Duration::from_millis(100),
    );
    adapter.transaction_overrides.gas_price_cap_multiplier = Some(1.into());
    adapter.transaction_overrides.max_fee_per_gas = Some(1_000.into());
    adapter.transaction_overrides.max_priority_fee_per_gas = Some(1_000.into());
    adapter
        .nonce_manager
        .state
        .set_finalized_nonce_test(&59.into())
        .await
        .unwrap();
    adapter
        .nonce_manager
        .state
        .set_upper_nonce_test(&60.into())
        .await
        .unwrap();
    adapter
        .nonce_manager
        .state
        .set_tracked_tx_uuid_test(&51.into(), &tx.uuid)
        .await
        .unwrap();
    tx_db.store_transaction_by_uuid(&tx).await.unwrap();

    adapter.submit(&mut tx).await.unwrap();
    assert_ne!(tx.precursor().tx.nonce(), Some(&51.into()));
    assert_eq!(tx.precursor().extract_gas_price(), gas_price);
    assert_eq!(tx.tx_hashes.last(), Some(&new_hash.into()));
}

/// Initial submissions and retries must respect both default and custom ceilings.
#[tokio::test]
async fn test_submit_obeys_priority_fee_cap() {
    for custom_cap in [None, Some(25_000_000_000u64)] {
        let cap = custom_cap.unwrap_or(5_000_000_000);
        for old_tip in [0, cap, cap + 1] {
            let (payload_db, tx_db, nonce_db) = tmp_dbs();
            let mut provider = MockEvmProvider::new();
            provider
                .expect_get_finalized_block_number()
                .returning(|_| Ok(43));
            provider
                .expect_get_next_nonce_on_finalized_block()
                .returning(|_, _| Ok(51.into()));
            provider.expect_get_block().returning(|_| {
                Ok(Some(ethers::types::Block {
                    number: Some(42.into()),
                    base_fee_per_gas: Some(1_000_000_000u64.into()),
                    ..Default::default()
                }))
            });
            mock_ample_balance(&mut provider);
            provider.expect_fee_history().returning(|_, _, _| {
                Ok(ethers::types::FeeHistory {
                    oldest_block: 0.into(),
                    reward: vec![vec![100_000_000_000u64.into()]],
                    base_fee_per_gas: vec![1_000_000_000u64.into()],
                    gas_used_ratio: vec![0.5],
                })
            });
            provider.expect_send().times(usize::from(old_tip <= cap))
                .withf(move |tx, _| matches!(tx, TypedTransaction::Eip1559(tx) if tx.max_priority_fee_per_gas == Some(cap.into())))
                .returning(|_, _| Ok(H256::random()));
            provider.expect_sign_transaction().never();
            let mut adapter = mock_ethereum_adapter(
                provider,
                payload_db.clone(),
                tx_db,
                nonce_db,
                Address::random(),
                Duration::from_millis(100),
                Duration::from_millis(100),
            );
            adapter.transaction_overrides.priority_fee_cap = custom_cap.map(Into::into);
            let mut data = build_mock_typed_tx_and_function();
            data.0.set_gas_price(old_tip);
            let mut payload = FullPayload::random();
            payload.data = serde_json::to_vec(&data).unwrap();
            payload_db.store_payload_by_uuid(&payload).await.unwrap();
            let results = adapter.build_transactions(&[payload]).await;
            let mut tx = results[0].maybe_tx.clone().unwrap();
            let original_price = tx.precursor().extract_gas_price();
            let result = adapter.submit(&mut tx).await;
            if old_tip > cap {
                assert!(matches!(result, Err(LanderError::TxGasCapReached)));
                assert_eq!(tx.precursor().extract_gas_price(), original_price);
                assert!(tx.tx_hashes.is_empty());
            } else {
                result.unwrap();
                assert_eq!(tx.tx_hashes.len(), 1);
                if old_tip == cap {
                    assert_eq!(tx.precursor().extract_gas_price(), original_price);
                }
            }
        }
    }
}

#[tokio::test]
async fn fee_estimation_deferral_does_not_reserve_a_nonce() {
    use crate::adapter::chains::ethereum::tests::{dummy_evm_tx, ExpectedTxType};
    use hyperlane_core::{HyperlaneDomain, HyperlaneDomainProtocol, HyperlaneDomainTechnicalStack};

    for zksync in [false, true] {
        let (payload_db, tx_db, nonce_db) = tmp_dbs();
        let signer = Address::random();
        let mut provider = MockEvmProvider::new();
        provider.expect_get_block().returning(|_| {
            Ok(Some(ethers::types::Block {
                base_fee_per_gas: Some(1_000_000_000u64.into()),
                ..Default::default()
            }))
        });
        provider.expect_get_finalized_block_number().never();
        provider.expect_get_next_nonce_on_finalized_block().never();
        provider.expect_send().never();
        if zksync {
            provider.expect_get_signer().returning(|| None);
            provider.expect_zk_estimate_fee().returning(|_| {
                Err(ChainCommunicationError::CustomError(
                    "execution reverted".into(),
                ))
            });
        } else {
            mock_ample_balance(&mut provider);
            provider.expect_fee_history().returning(|_, _, _| {
                Err(ChainCommunicationError::CustomError(
                    "RPC unavailable".into(),
                ))
            });
        }
        let mut adapter = mock_ethereum_adapter(
            provider,
            payload_db,
            tx_db,
            nonce_db.clone(),
            signer,
            Duration::from_millis(100),
            Duration::from_millis(100),
        );
        if zksync {
            adapter.domain = HyperlaneDomain::from_config(
                999_999,
                "testzksync",
                HyperlaneDomainProtocol::Ethereum,
                HyperlaneDomainTechnicalStack::ZkSync,
            )
            .unwrap();
        }
        let mut tx = dummy_evm_tx(
            ExpectedTxType::Eip1559,
            vec![],
            crate::TransactionStatus::PendingInclusion,
            signer,
        );
        for _ in 0..2 {
            assert!(matches!(
                adapter.submit(&mut tx).await,
                Err(LanderError::TxSubmissionDeferred)
            ));
            assert_eq!(tx.precursor().tx.nonce(), None);
            assert_eq!(
                nonce_db
                    .retrieve_nonce_by_transaction_uuid(&signer, &tx.uuid)
                    .await
                    .unwrap(),
                None
            );
            assert!(tx.tx_hashes.is_empty());
        }
    }
}

/// 12-05: the first price (552 gwei × 2,213,892 gas = 1.22 ETH) exceeded the
/// 0.497 ETH balance. Submission defers without reserving a nonce or writing a price.
#[tokio::test]
async fn unaffordable_first_send_defers_without_a_nonce_or_price() {
    use crate::adapter::chains::ethereum::gas_price::GasPrice;
    use crate::adapter::chains::ethereum::tests::{dummy_evm_tx, ExpectedTxType};
    use hyperlane_ethereum::TransactionOverrides;

    const GWEI: u64 = 1_000_000_000;
    let (payload_db, tx_db, nonce_db) = tmp_dbs();
    let signer = Address::random();
    let mut provider = MockEvmProvider::new();
    provider.expect_get_block().returning(|_| {
        Ok(Some(ethers::types::Block {
            base_fee_per_gas: Some((100 * GWEI).into()),
            ..Default::default()
        }))
    });
    provider.expect_fee_history().returning(|_, _, _| {
        Ok(crate::tests::evm::test_utils::mock_fee_history(
            0,
            GWEI as u32,
        ))
    });
    provider
        .expect_get_balance()
        .withf(move |address| *address == signer)
        .returning(|_| Ok(U256::from(497) * U256::from(10u64.pow(15))));
    provider.expect_get_finalized_block_number().never();
    provider.expect_get_next_nonce_on_finalized_block().never();
    provider.expect_send().never();
    let mut adapter = mock_ethereum_adapter(
        provider,
        payload_db,
        tx_db,
        nonce_db.clone(),
        signer,
        Duration::from_millis(100),
        Duration::from_millis(100),
    );
    adapter.transaction_overrides = TransactionOverrides {
        max_fee_per_gas: Some((552 * GWEI).into()),
        max_priority_fee_per_gas: Some((2 * GWEI).into()),
        ..Default::default()
    };
    let mut tx = dummy_evm_tx(
        ExpectedTxType::Eip1559,
        vec![],
        crate::TransactionStatus::PendingInclusion,
        signer,
    );
    tx.precursor_mut().tx.set_gas(2_213_892);
    for _ in 0..2 {
        assert!(matches!(
            adapter.submit(&mut tx).await,
            Err(LanderError::TxSubmissionDeferred)
        ));
        assert_eq!(tx.precursor().tx.nonce(), None);
        assert_eq!(tx.precursor().extract_gas_price(), GasPrice::None);
        assert_eq!(
            nonce_db
                .retrieve_nonce_by_transaction_uuid(&signer, &tx.uuid)
                .await
                .unwrap(),
            None
        );
        assert!(tx.tx_hashes.is_empty());
    }
}

/// Retries of a transaction whose first, unprotected send failed with a retryable
/// error. The failure leaves its nonce linked in the nonce db, no nonce on the
/// request, the price it was sent at stored, and no hashes.
mod failed_first_send {
    use std::sync::atomic::{AtomicBool, AtomicU64, Ordering::Relaxed};
    use std::sync::Mutex;

    use hyperlane_ethereum::TransactionOverrides;

    use super::*;
    use crate::adapter::chains::ethereum::gas_price::GasPrice;
    use crate::adapter::chains::ethereum::tests::{dummy_evm_tx, ExpectedTxType};
    use crate::adapter::chains::ethereum::{EthereumAdapter, NonceDb};
    use crate::dispatcher::TransactionDb;
    use crate::error::IsRetryable;
    use crate::tests::evm::test_utils::mock_fee_history;
    use crate::transaction::Transaction;
    use crate::TransactionStatus;

    /// A send error the dispatcher retries rather than drops.
    const RETRYABLE_SEND_ERROR: &str = "replacement transaction underpriced";
    const GWEI: u64 = 1_000_000_000;
    const MILLI_ETH: u64 = 1_000_000_000_000_000;
    const GAS_LIMIT: u64 = 2_213_892;
    /// The first send's price, fixed by the overrides: 1.222 ETH at the gas limit.
    const MAX_FEE: u64 = 552 * GWEI;
    const TIP: u64 = 2 * GWEI;
    /// The stored price bumped by 10%: 1.344 ETH at the gas limit.
    const BUMPED_MAX_FEE: u64 = 607_200_000_000;
    const BUMPED_TIP: u64 = 2_200_000_000;
    /// Covers the first price but not its bump.
    const BALANCE_BELOW_BUMP: u64 = 1_300 * MILLI_ETH;
    /// The first nonce above the finalized nonce 50.
    const FIRST_NONCE: u64 = 51;

    fn fee_overrides(max_fee: u64, tip: u64) -> TransactionOverrides {
        TransactionOverrides {
            max_fee_per_gas: Some(max_fee.into()),
            max_priority_fee_per_gas: Some(tip.into()),
            ..Default::default()
        }
    }

    /// (nonce, max fee, tip) of a sent request.
    fn nonce_and_fees(tx: &TypedTransaction) -> (Option<u64>, u64, u64) {
        let TypedTransaction::Eip1559(request) = tx else {
            panic!("expected an EIP-1559 request, got {tx:?}");
        };
        (
            request.nonce.map(|nonce| nonce.as_u64()),
            request.max_fee_per_gas.unwrap().as_u64(),
            request.max_priority_fee_per_gas.unwrap().as_u64(),
        )
    }

    struct Fixture {
        adapter: EthereumAdapter,
        tx_db: Arc<dyn TransactionDb>,
        nonce_db: Arc<dyn NonceDb>,
        signer: Address,
        /// The signer balance, in wei.
        balance: Arc<AtomicU64>,
        send_fails: Arc<AtomicBool>,
        sent: Arc<Mutex<Vec<TypedTransaction>>>,
    }

    impl Fixture {
        fn new() -> Self {
            let (payload_db, tx_db, nonce_db) = tmp_dbs();
            let signer = Address::random();
            let balance = Arc::new(AtomicU64::new(u64::MAX));
            let send_fails = Arc::new(AtomicBool::new(false));
            let sent = Arc::new(Mutex::new(Vec::new()));
            let mut provider = MockEvmProvider::new();
            provider.expect_get_block().returning(|_| {
                Ok(Some(ethers::types::Block {
                    number: Some(42.into()),
                    base_fee_per_gas: Some((100 * GWEI).into()),
                    ..Default::default()
                }))
            });
            provider
                .expect_fee_history()
                .returning(|_, _, _| Ok(mock_fee_history(0, GWEI as u32)));
            let signer_balance = balance.clone();
            provider
                .expect_get_balance()
                .withf(move |address| *address == signer)
                .returning(move |_| Ok(signer_balance.load(Relaxed).into()));
            provider
                .expect_get_finalized_block_number()
                .returning(|_| Ok(43));
            provider
                .expect_get_next_nonce_on_finalized_block()
                .returning(|_, _| Ok(FIRST_NONCE.into()));
            let (fails, sent_requests) = (send_fails.clone(), sent.clone());
            provider.expect_send().returning(move |tx, _| {
                sent_requests.lock().unwrap().push(tx.clone());
                if fails.load(Relaxed) {
                    Err(ChainCommunicationError::CustomError(
                        RETRYABLE_SEND_ERROR.into(),
                    ))
                } else {
                    Ok(H256::random())
                }
            });
            let mut adapter = mock_ethereum_adapter(
                provider,
                payload_db,
                tx_db.clone(),
                nonce_db.clone(),
                signer,
                Duration::from_millis(100),
                Duration::from_millis(100),
            );
            adapter.transaction_overrides = fee_overrides(MAX_FEE, TIP);
            Self {
                adapter,
                tx_db,
                nonce_db,
                signer,
                balance,
                send_fails,
                sent,
            }
        }

        /// A new transaction, stored as the dispatcher stores it.
        async fn new_tx(&self) -> Transaction {
            let mut tx = dummy_evm_tx(
                ExpectedTxType::Eip1559,
                vec![],
                TransactionStatus::PendingInclusion,
                self.signer,
            );
            tx.precursor_mut().tx.set_gas(GAS_LIMIT);
            self.tx_db.store_transaction_by_uuid(&tx).await.unwrap();
            tx
        }

        async fn linked_nonce(&self, tx: &Transaction) -> Option<U256> {
            self.nonce_db
                .retrieve_nonce_by_transaction_uuid(&self.signer, &tx.uuid)
                .await
                .unwrap()
        }

        fn sent(&self) -> Vec<TypedTransaction> {
            self.sent.lock().unwrap().clone()
        }

        /// Submits a new transaction whose send fails with an error the dispatcher
        /// retries, and checks the state it leaves.
        async fn tx_after_failed_send(&self) -> Transaction {
            let mut tx = self.new_tx().await;
            self.send_fails.store(true, Relaxed);
            let result = self.adapter.submit(&mut tx).await;
            self.send_fails.store(false, Relaxed);
            assert!(
                result.is_err() && !matches!(result, Err(LanderError::TxSubmissionDeferred)),
                "{result:?}"
            );
            assert!(
                result.as_ref().is_err_and(|error| error.is_retryable()),
                "{result:?}"
            );
            assert_eq!(
                nonce_and_fees(&self.sent()[0]),
                (Some(FIRST_NONCE), MAX_FEE, TIP)
            );
            self.assert_unsent(&tx, 1).await;
            self.tx_db.store_transaction_by_uuid(&tx).await.unwrap();
            tx
        }

        /// The state a failed send leaves, after `sends` send attempts in total.
        async fn assert_unsent(&self, tx: &Transaction, sends: usize) {
            assert_eq!(self.sent().len(), sends);
            assert!(tx.tx_hashes.is_empty());
            assert_eq!(tx.precursor().tx.nonce(), None);
            assert_eq!(self.linked_nonce(tx).await, Some(FIRST_NONCE.into()));
            assert_eq!(
                tx.precursor().extract_gas_price(),
                GasPrice::Eip1559 {
                    max_fee: MAX_FEE.into(),
                    max_priority_fee: TIP.into(),
                }
            );
        }

        async fn assert_deferred(&self, tx: &mut Transaction) {
            let result = self.adapter.submit(tx).await;
            assert!(
                matches!(result, Err(LanderError::TxSubmissionDeferred)),
                "{result:?}"
            );
        }
    }

    /// A send that failed may still have reached the node, so the retry bumps the
    /// stored price by 10% and resends on the nonce the failed send reserved.
    #[tokio::test]
    async fn unsent_tx_with_stored_price_is_resent_with_a_fee_bump_on_its_reserved_nonce() {
        let fixture = Fixture::new();
        let mut tx = fixture.tx_after_failed_send().await;
        fixture.adapter.submit(&mut tx).await.unwrap();
        let sent = fixture.sent();
        assert_eq!(sent.len(), 2);
        assert_eq!(
            nonce_and_fees(&sent[1]),
            (Some(FIRST_NONCE), BUMPED_MAX_FEE, BUMPED_TIP)
        );
        assert_eq!(tx.tx_hashes.len(), 1);
        assert_eq!(fixture.linked_nonce(&tx).await, Some(FIRST_NONCE.into()));
    }

    /// The stored price was never broadcast, so it is not resent when its bump exceeds
    /// the balance, even though the stored price itself is affordable: submission
    /// defers, and the transaction keeps its nonce link and stored price.
    #[tokio::test]
    async fn unaffordable_unsent_tx_with_stored_price_defers_without_sending() {
        let fixture = Fixture::new();
        let mut tx = fixture.tx_after_failed_send().await;
        fixture.balance.store(BALANCE_BELOW_BUMP, Relaxed);
        for _ in 0..2 {
            fixture.assert_deferred(&mut tx).await;
            fixture.assert_unsent(&tx, 1).await;
        }
    }

    /// Lowered overrides put the escalation cap, 3× the fresh estimate (450 gwei max
    /// fee, 1.5 gwei tip), below the stored price. The escalation holds the stored
    /// price, which an unsent transaction is not sent at: submission defers.
    #[tokio::test]
    async fn unsent_tx_with_stored_price_above_the_escalation_cap_defers() {
        let mut fixture = Fixture::new();
        let mut tx = fixture.tx_after_failed_send().await;
        fixture.adapter.transaction_overrides = fee_overrides(150 * GWEI, GWEI / 2);
        for _ in 0..2 {
            fixture.assert_deferred(&mut tx).await;
            fixture.assert_unsent(&tx, 1).await;
        }
    }

    /// The same lowered overrides, for a broadcast transaction: the escalation holds
    /// its price, and it is rebroadcast unchanged on its nonce.
    #[tokio::test]
    async fn broadcast_tx_with_stored_price_above_the_escalation_cap_is_rebroadcast_unchanged() {
        let mut fixture = Fixture::new();
        let mut tx = fixture.new_tx().await;
        fixture.adapter.submit(&mut tx).await.unwrap();
        fixture.adapter.transaction_overrides = fee_overrides(150 * GWEI, GWEI / 2);
        fixture.adapter.submit(&mut tx).await.unwrap();
        let sent = fixture.sent();
        assert_eq!(sent.len(), 2);
        assert_eq!(nonce_and_fees(&sent[1]), (Some(FIRST_NONCE), MAX_FEE, TIP));
        assert_eq!(tx.tx_hashes.len(), 2);
    }

    /// A transaction without a stored price is sent at the fresh estimate, here with a
    /// balance that covers nothing more.
    #[tokio::test]
    async fn unsent_tx_without_a_stored_price_is_sent_at_the_fresh_estimate() {
        let fixture = Fixture::new();
        fixture.balance.store(BALANCE_BELOW_BUMP, Relaxed);
        let mut tx = fixture.new_tx().await;
        fixture.adapter.submit(&mut tx).await.unwrap();
        let sent = fixture.sent();
        assert_eq!(sent.len(), 1);
        assert_eq!(nonce_and_fees(&sent[0]), (Some(FIRST_NONCE), MAX_FEE, TIP));
    }

    /// A deferred transaction keeps the nonce its failed send reserved, so the next
    /// transaction is assigned the following nonce.
    #[tokio::test]
    async fn deferred_unsent_tx_keeps_its_reserved_nonce() {
        let fixture = Fixture::new();
        let mut tx = fixture.tx_after_failed_send().await;
        fixture.balance.store(BALANCE_BELOW_BUMP, Relaxed);
        fixture.assert_deferred(&mut tx).await;
        fixture.tx_db.store_transaction_by_uuid(&tx).await.unwrap();

        let mut next = fixture.new_tx().await;
        fixture.adapter.submit(&mut next).await.unwrap();
        let sent = fixture.sent();
        assert_eq!(sent.len(), 2);
        assert_eq!(
            nonce_and_fees(&sent[1]),
            (Some(FIRST_NONCE + 1), MAX_FEE, TIP)
        );
        assert_eq!(fixture.linked_nonce(&tx).await, Some(FIRST_NONCE.into()));
        assert_eq!(
            fixture.linked_nonce(&next).await,
            Some((FIRST_NONCE + 1).into())
        );
    }

    /// Once the balance covers the bumped price, the deferred transaction is sent on
    /// the nonce its failed send reserved.
    #[tokio::test]
    async fn deferred_unsent_tx_sends_on_its_reserved_nonce_once_affordable() {
        let fixture = Fixture::new();
        let mut tx = fixture.tx_after_failed_send().await;
        fixture.balance.store(BALANCE_BELOW_BUMP, Relaxed);
        fixture.assert_deferred(&mut tx).await;
        fixture.assert_unsent(&tx, 1).await;

        fixture.balance.store(1_400 * MILLI_ETH, Relaxed);
        fixture.adapter.submit(&mut tx).await.unwrap();
        let sent = fixture.sent();
        assert_eq!(sent.len(), 2);
        assert_eq!(
            nonce_and_fees(&sent[1]),
            (Some(FIRST_NONCE), BUMPED_MAX_FEE, BUMPED_TIP)
        );
        assert_eq!(tx.tx_hashes.len(), 1);
    }
}
