use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, LazyLock};
use std::time::{Duration, Instant, SystemTime};

use chrono::{TimeZone, Utc};
use ethers::types::transaction::eip2718::TypedTransaction;
use ethers::types::{
    Address, Bloom, Eip1559TransactionRequest, TransactionReceipt, H160, U256 as EthersU256, U64,
};
use ethers::utils::EIP1559_FEE_ESTIMATION_DEFAULT_PRIORITY_FEE;
use hyperlane_ethereum::TransactionOverrides;
use tokio::{select, sync::mpsc};
use tracing_test::traced_test;

use hyperlane_core::{ChainCommunicationError, KnownHyperlaneDomain, H256, H512, U256};

use crate::adapter::chains::ethereum::{
    apply_estimate_buffer_to_ethers,
    tests::{mock_ample_balance, ExpectedEvmTxState, ExpectedTxType, MockEvmProvider},
    Precursor,
};
use crate::dispatcher::{DispatcherState, InclusionStage, TransactionDb};
use crate::tests::test_utils::tmp_dbs;
use crate::transaction::Transaction;
use crate::{DispatcherMetrics, PayloadStatus, TransactionStatus};

use super::test_utils::*;

/// This is block time for unit tests which assume that we are ready to re-submit every time,
/// so, it is set to 0 nanoseconds so that we can test the inclusion stage without waiting
const TEST_BLOCK_TIME: Duration = Duration::from_nanos(0);
const TEST_MINIMUM_TIME_BETWEEN_RESUBMISSIONS: Duration = Duration::from_nanos(0);
const TEST_DOMAIN: KnownHyperlaneDomain = KnownHyperlaneDomain::Arbitrum;
static TEST_GAS_LIMIT: LazyLock<EthersU256> = LazyLock::new(|| {
    apply_estimate_buffer_to_ethers(EthersU256::from(21000), &TEST_DOMAIN.into()).unwrap()
});

#[tokio::test]
#[traced_test]
async fn test_inclusion_happy_path() {
    let block_time = TEST_BLOCK_TIME;
    let mock_evm_provider = mocked_evm_provider();

    let expected_tx_states = vec![
        ExpectedEvmTxState {
            nonce: None,
            gas_limit: None,
            gas_price: None,
            priority_fee: None,
            status: TransactionStatus::PendingInclusion,
            retries: 0,
            tx_type: ExpectedTxType::Eip1559,
        },
        ExpectedEvmTxState {
            nonce: Some(EthersU256::from(1)),
            gas_limit: Some(*TEST_GAS_LIMIT),
            gas_price: Some(EthersU256::from(200000)), // Default fee used by the `ethers` lib estimation logic
            priority_fee: Some(EthersU256::from(
                EIP1559_FEE_ESTIMATION_DEFAULT_PRIORITY_FEE,
            )),
            status: TransactionStatus::Mempool,
            retries: 1,
            tx_type: ExpectedTxType::Eip1559,
        },
        ExpectedEvmTxState {
            nonce: Some(EthersU256::from(1)),
            gas_limit: Some(*TEST_GAS_LIMIT),
            gas_price: Some(EthersU256::from(200000)),
            priority_fee: Some(EthersU256::from(
                EIP1559_FEE_ESTIMATION_DEFAULT_PRIORITY_FEE,
            )),
            status: TransactionStatus::Included,
            retries: 1,
            tx_type: ExpectedTxType::Eip1559,
        },
    ];
    run_and_expect_successful_inclusion(
        ExpectedTxType::Eip1559,
        expected_tx_states,
        mock_evm_provider,
        block_time,
        TEST_MINIMUM_TIME_BETWEEN_RESUBMISSIONS,
    )
    .await;
}

#[tokio::test]
#[traced_test]
async fn test_inclusion_gas_spike() {
    let block_time = TEST_BLOCK_TIME;
    let hash = H256::random(); // Mocked transaction hash

    let mut mock_evm_provider = MockEvmProvider::new();
    mock_finalized_block_number(&mut mock_evm_provider);
    mock_estimate_gas_limit(&mut mock_evm_provider);
    mock_get_block(&mut mock_evm_provider);
    mock_ample_balance(&mut mock_evm_provider);
    mock_get_next_nonce_on_finalized_block(&mut mock_evm_provider);

    // One receipt read per unique hash: include after the third submission.
    let mut tx_receipt_call_counter = 0;
    mock_evm_provider
        .expect_get_transaction_receipt()
        .returning(move |_| {
            tx_receipt_call_counter += 1;
            if tx_receipt_call_counter < 3 {
                Ok(Some(mock_tx_receipt(None, hash)))
            } else {
                Ok(Some(mock_tx_receipt(Some(50), hash)))
            }
        });

    let mut fee_history_call_counter = 0;
    mock_evm_provider
        .expect_fee_history()
        .returning(move |_, _, _| {
            fee_history_call_counter += 1;
            let base_fee = match fee_history_call_counter {
                1 => 200000,
                // second submission, price spikes less than 10% spike (to test that we escalate 10% correctly, so the pending mempool tx actually gets replaced)
                2 => 219000,
                // third submission, price spikes less than 10% spike (to test that we escalate 10% correctly, so the pending mempool tx actually gets replaced)
                3 => 220000,
                // fourth submission, price spikes more than 10% spike (to test that the escalation matches the spike)
                _ => 300000, // This will be the price for the last submission
            };
            let prio_fee = if fee_history_call_counter < 4 {
                0 // No priority fee for the first three submissions
            } else {
                10 // Priority fee for the last submission
            };
            Ok(mock_fee_history(base_fee, prio_fee))
        });

    // assert each expected price by mocking the `send` method of the provider
    let mut send_call_counter = 0;
    let elapsed = Instant::now();
    let base_processing_delay = Duration::from_millis(500);
    let inclusion_stage_processing_delay = Duration::from_millis(100);
    let block_time_clone = block_time;
    mock_evm_provider.expect_send().returning(move |tx, _| {
        send_call_counter += 1;
        // assert the timing of resubmissions to make sure they don't happen more than once per block
        assert_gas_prices_and_timings(
            send_call_counter,
            elapsed,
            base_processing_delay,
            inclusion_stage_processing_delay,
            block_time_clone,
            tx,
            // First submission, price is 200000 - the default fee used by the `ethers` estimation logic
            // Second submission, price is 10% higher, even though the spike was smaller
            // Third submission, price is 10% higher again, even though the spike was smaller
            // Fourth submission, price matches the spike, because it was greater than 10%
            vec![200000, 220000, 242000],
        );
        Ok(hash)
    });

    let expected_tx_states = vec![
        ExpectedEvmTxState {
            nonce: None,
            gas_limit: None,
            gas_price: None,
            priority_fee: None,
            status: TransactionStatus::PendingInclusion,
            retries: 0,
            tx_type: ExpectedTxType::Eip1559,
        },
        ExpectedEvmTxState {
            nonce: Some(EthersU256::from(1)),
            gas_limit: Some(*TEST_GAS_LIMIT),
            gas_price: Some(EthersU256::from(200000)),
            priority_fee: Some(EthersU256::from(
                EIP1559_FEE_ESTIMATION_DEFAULT_PRIORITY_FEE,
            )),
            status: TransactionStatus::Mempool,
            retries: 1,
            tx_type: ExpectedTxType::Eip1559,
        },
        ExpectedEvmTxState {
            nonce: Some(EthersU256::from(1)),
            gas_limit: Some(*TEST_GAS_LIMIT),
            gas_price: Some(EthersU256::from(220000)), // This is the price that gets included
            priority_fee: Some(EthersU256::from(
                EIP1559_FEE_ESTIMATION_DEFAULT_PRIORITY_FEE * 11 / 10, // 10% increase
            )),
            status: TransactionStatus::Mempool,
            retries: 2,
            tx_type: ExpectedTxType::Eip1559,
        },
        ExpectedEvmTxState {
            nonce: Some(EthersU256::from(1)),
            gas_limit: Some(*TEST_GAS_LIMIT),
            gas_price: Some(EthersU256::from(242000)), // This is the price that gets included
            priority_fee: Some(EthersU256::from(
                EIP1559_FEE_ESTIMATION_DEFAULT_PRIORITY_FEE * 121 / 100, // another 10% increase
            )),
            status: TransactionStatus::Mempool,
            retries: 3,
            tx_type: ExpectedTxType::Eip1559,
        },
        ExpectedEvmTxState {
            nonce: Some(EthersU256::from(1)),
            gas_limit: Some(*TEST_GAS_LIMIT),
            gas_price: Some(EthersU256::from(242000)),
            priority_fee: Some(EthersU256::from(
                EIP1559_FEE_ESTIMATION_DEFAULT_PRIORITY_FEE * 121 / 100,
            )),
            status: TransactionStatus::Included,
            retries: 3,
            tx_type: ExpectedTxType::Eip1559,
        },
    ];
    run_and_expect_successful_inclusion(
        ExpectedTxType::Eip1559,
        expected_tx_states,
        mock_evm_provider,
        block_time,
        TEST_MINIMUM_TIME_BETWEEN_RESUBMISSIONS,
    )
    .await;
}

#[tokio::test]
#[traced_test]
async fn test_inclusion_gas_underpriced() {
    let block_time = TEST_BLOCK_TIME;
    let hash = H256::random();

    let mut mock_evm_provider = MockEvmProvider::new();
    mock_finalized_block_number(&mut mock_evm_provider);
    mock_estimate_gas_limit(&mut mock_evm_provider);
    mock_default_fee_history(&mut mock_evm_provider);
    mock_get_block(&mut mock_evm_provider);
    mock_ample_balance(&mut mock_evm_provider);
    mock_get_next_nonce_on_finalized_block(&mut mock_evm_provider);

    // after the tx is sent and gets a tx hash, immediately report it in a finalized block
    // The chain can report Finalized directly; persistence must remain Included
    // until the finality stage verifies the payloads.
    mock_evm_provider
        .expect_get_transaction_receipt()
        .returning(move |_| Ok(Some(mock_tx_receipt(Some(42), hash))));

    // assert each expected price by mocking the `send` method of the provider
    let mut send_call_counter = 0;
    let elapsed = Instant::now();
    let base_processing_delay = Duration::from_millis(500);
    // assume 1 second more than usual because that's the retry delay when an error occurs
    let inclusion_stage_processing_delay = Duration::from_millis(1100);
    let block_time_clone = block_time;
    mock_evm_provider.expect_send().returning(move |tx, _| {
        send_call_counter += 1;
        // assert the timing of resubmissions to make sure they don't happen more than once per block
        assert_gas_prices_and_timings(
            send_call_counter,
            elapsed,
            base_processing_delay,
            inclusion_stage_processing_delay,
            block_time_clone,
            tx,
            // First submission, price is 200000 - the default fee used by the `ethers` estimation logic
            // Second submission, price is 10% higher, to due to the underpriced error
            vec![200000, 220000],
        );
        if send_call_counter < 2 {
            Err(ChainCommunicationError::CustomError(
                "replacement transaction underpriced".to_string(),
            ))
        } else {
            // For the second one, we assume it goes through successfully
            Ok(hash)
        }
    });

    let expected_tx_states = vec![
        ExpectedEvmTxState {
            nonce: None,
            gas_limit: None,
            gas_price: None,
            priority_fee: None,
            status: TransactionStatus::PendingInclusion,
            retries: 0,
            tx_type: ExpectedTxType::Eip1559,
        },
        ExpectedEvmTxState {
            nonce: Some(EthersU256::from(1)),
            gas_limit: Some(*TEST_GAS_LIMIT),
            // immediately returning an error causes a submission retry, with a 10% increase in gas price
            gas_price: Some(EthersU256::from(220000)),
            priority_fee: Some(EthersU256::from(
                EIP1559_FEE_ESTIMATION_DEFAULT_PRIORITY_FEE * 11 / 10,
            )),
            status: TransactionStatus::Mempool,
            retries: 1,
            tx_type: ExpectedTxType::Eip1559,
        },
        ExpectedEvmTxState {
            nonce: Some(EthersU256::from(1)),
            gas_limit: Some(*TEST_GAS_LIMIT),
            gas_price: Some(EthersU256::from(220000)),
            priority_fee: Some(EthersU256::from(
                EIP1559_FEE_ESTIMATION_DEFAULT_PRIORITY_FEE * 11 / 10,
            )),
            status: TransactionStatus::Finalized,
            retries: 1,
            tx_type: ExpectedTxType::Eip1559,
        },
    ];
    run_and_expect_successful_inclusion(
        ExpectedTxType::Eip1559,
        expected_tx_states,
        mock_evm_provider,
        block_time,
        TEST_MINIMUM_TIME_BETWEEN_RESUBMISSIONS,
    )
    .await;
}

#[tokio::test]
#[traced_test]
async fn test_tx_which_fails_simulation_after_submission_is_delivered() {
    let block_time = TEST_BLOCK_TIME;
    let hash1 = H256::random();
    let hash2 = H256::random();
    let hash3 = H256::random();
    let hash4 = H256::random();

    let mut mock_evm_provider = MockEvmProvider::new();
    mock_finalized_block_number(&mut mock_evm_provider);
    mock_get_block(&mut mock_evm_provider);
    mock_ample_balance(&mut mock_evm_provider);
    mock_default_fee_history(&mut mock_evm_provider);
    mock_get_next_nonce_on_finalized_block(&mut mock_evm_provider);

    // assume the tx stays stuck for the first 3 submissions, and in spite of it failing simulation,
    // we keep resubmitting it until it finally gets included
    let mut tx_receipt_call_counter = 0;
    mock_evm_provider
        .expect_get_transaction_receipt()
        .returning(move |_| {
            tx_receipt_call_counter += 1;
            match tx_receipt_call_counter {
                1 => Ok(Some(mock_tx_receipt(None, hash1))), // No block number for the first submission
                2 => Ok(Some(mock_tx_receipt(None, hash2))), // No block number for the first submission
                3 => Ok(Some(mock_tx_receipt(None, hash3))), // No block number for the first submission
                _ => Ok(Some(mock_tx_receipt(Some(45), hash4))), // Block number for the last submission
            }
        });

    let mut simulate_call_counter = 0;
    mock_evm_provider
        .expect_simulate_batch()
        .returning(move |_| {
            simulate_call_counter += 1;
            // simulation passes on the first call but fails on the second
            if simulate_call_counter < 2 {
                Ok((vec![], vec![]))
            } else {
                Err(ChainCommunicationError::CustomError(
                    "transaction simulation failed".to_string(),
                ))
            }
        });

    let mut estimate_gas_call_counter = 0;
    mock_evm_provider
        .expect_estimate_gas_limit()
        .returning(move |_, _| {
            estimate_gas_call_counter += 1;
            // simulation passes on the first call but fails on the second
            if estimate_gas_call_counter < 2 {
                // estimation passes on the first call but fails on the second
                Ok(21000.into())
            } else {
                Err(ChainCommunicationError::CustomError(
                    "transaction estimation failed".to_string(),
                ))
            }
        });

    // assert sending the tx always works
    let mut send_counter = 0;
    mock_evm_provider.expect_send().returning(move |_, _| {
        send_counter += 1;
        match send_counter {
            1 => Ok(hash1),
            2 => Ok(hash2),
            3 => Ok(hash3),
            _ => Ok(hash4),
        }
    });

    let expected_tx_states = vec![
        ExpectedEvmTxState {
            nonce: None,
            gas_limit: None,
            gas_price: None,
            priority_fee: None,
            status: TransactionStatus::PendingInclusion,
            retries: 0,
            tx_type: ExpectedTxType::Eip1559,
        },
        ExpectedEvmTxState {
            nonce: Some(EthersU256::from(1)),
            gas_limit: Some(*TEST_GAS_LIMIT),
            gas_price: Some(EthersU256::from(200000)),
            priority_fee: Some(EthersU256::from(
                EIP1559_FEE_ESTIMATION_DEFAULT_PRIORITY_FEE,
            )),
            status: TransactionStatus::Mempool,
            retries: 1,
            tx_type: ExpectedTxType::Eip1559,
        },
        ExpectedEvmTxState {
            nonce: Some(EthersU256::from(1)),
            gas_limit: Some(*TEST_GAS_LIMIT),
            gas_price: Some(EthersU256::from(220000)),
            priority_fee: Some(EthersU256::from(
                EIP1559_FEE_ESTIMATION_DEFAULT_PRIORITY_FEE * 11 / 10,
            )),
            status: TransactionStatus::Mempool,
            retries: 2,
            tx_type: ExpectedTxType::Eip1559,
        },
        ExpectedEvmTxState {
            nonce: Some(EthersU256::from(1)),
            gas_limit: Some(*TEST_GAS_LIMIT),
            gas_price: Some(EthersU256::from(242000)),
            priority_fee: Some(EthersU256::from(
                EIP1559_FEE_ESTIMATION_DEFAULT_PRIORITY_FEE * 121 / 100,
            )),
            status: TransactionStatus::Mempool,
            retries: 3,
            tx_type: ExpectedTxType::Eip1559,
        },
        ExpectedEvmTxState {
            nonce: Some(EthersU256::from(1)),
            gas_limit: Some(*TEST_GAS_LIMIT),
            gas_price: Some(EthersU256::from(242000)), // This is the price that gets included
            priority_fee: Some(EthersU256::from(
                EIP1559_FEE_ESTIMATION_DEFAULT_PRIORITY_FEE * 121 / 100,
            )),
            status: TransactionStatus::Included, // Finally, included after 3 failed simulations
            retries: 3, // still 3 retries, because we don't increment it after successful inclusion
            tx_type: ExpectedTxType::Eip1559,
        },
    ];
    run_and_expect_successful_inclusion(
        ExpectedTxType::Eip1559,
        expected_tx_states,
        mock_evm_provider,
        block_time,
        TEST_MINIMUM_TIME_BETWEEN_RESUBMISSIONS,
    )
    .await;
}

#[tokio::test]
#[traced_test]
async fn test_inclusion_escalate_but_old_hash_finalized() {
    let block_time = TEST_BLOCK_TIME;
    let hash1 = H256::random();
    let hash2 = H256::random();

    let mut mock_evm_provider = MockEvmProvider::new();
    mock_finalized_block_number(&mut mock_evm_provider);
    mock_estimate_gas_limit(&mut mock_evm_provider);
    mock_get_block(&mut mock_evm_provider);
    mock_ample_balance(&mut mock_evm_provider);
    mock_get_next_nonce_on_finalized_block(&mut mock_evm_provider);
    mock_default_fee_history(&mut mock_evm_provider);

    // Simulate receipt: first check returns None, then the old hash (hash1) is included/finalized
    let mut receipt_call_counter = 0;
    mock_evm_provider
        .expect_get_transaction_receipt()
        .returning(move |tx_hash| {
            receipt_call_counter += 1;
            if receipt_call_counter < 2 {
                Ok(None)
            } else if tx_hash == hash1 {
                Ok(Some(mock_tx_receipt(Some(42), hash1)))
            } else {
                Ok(None)
            }
        });

    // Simulate escalation: first `send` returns hash1, second send returns hash2 (higher gas)
    let mut send_call_counter = 0;
    mock_evm_provider.expect_send().returning(move |_tx, _| {
        send_call_counter += 1;
        if send_call_counter == 1 {
            Ok(hash1)
        } else {
            Ok(hash2)
        }
    });

    let expected_tx_states = vec![
        ExpectedEvmTxState {
            nonce: None,
            gas_limit: None,
            gas_price: None,
            priority_fee: None,
            status: TransactionStatus::PendingInclusion,
            retries: 0,
            tx_type: ExpectedTxType::Eip1559,
        },
        ExpectedEvmTxState {
            nonce: Some(EthersU256::from(1)),
            gas_limit: Some(*TEST_GAS_LIMIT),
            gas_price: Some(EthersU256::from(200000)),
            priority_fee: Some(EthersU256::from(
                EIP1559_FEE_ESTIMATION_DEFAULT_PRIORITY_FEE,
            )),
            status: TransactionStatus::Mempool,
            retries: 1,
            tx_type: ExpectedTxType::Eip1559,
        },
        ExpectedEvmTxState {
            nonce: Some(EthersU256::from(1)),
            gas_limit: Some(*TEST_GAS_LIMIT),
            gas_price: Some(EthersU256::from(220000)),
            priority_fee: Some(EthersU256::from(
                EIP1559_FEE_ESTIMATION_DEFAULT_PRIORITY_FEE * 11 / 10,
            )),
            status: TransactionStatus::Mempool,
            retries: 2,
            tx_type: ExpectedTxType::Eip1559,
        },
        ExpectedEvmTxState {
            nonce: Some(EthersU256::from(1)),
            gas_limit: Some(*TEST_GAS_LIMIT),
            gas_price: Some(EthersU256::from(220000)),
            priority_fee: Some(EthersU256::from(
                EIP1559_FEE_ESTIMATION_DEFAULT_PRIORITY_FEE * 11 / 10,
            )),
            status: TransactionStatus::Finalized,
            retries: 2,
            tx_type: ExpectedTxType::Eip1559,
        },
    ];
    run_and_expect_successful_inclusion(
        ExpectedTxType::Eip1559,
        expected_tx_states,
        mock_evm_provider,
        block_time,
        TEST_MINIMUM_TIME_BETWEEN_RESUBMISSIONS,
    )
    .await;
}

#[tokio::test]
#[traced_test]
async fn test_escalate_gas_and_upgrade_legacy_to_eip1559() {
    let block_time = TEST_BLOCK_TIME;
    let hash = H256::random();

    let mut mock_evm_provider = MockEvmProvider::new();
    mock_finalized_block_number(&mut mock_evm_provider);
    mock_get_block(&mut mock_evm_provider);
    mock_ample_balance(&mut mock_evm_provider);
    mock_default_fee_history(&mut mock_evm_provider);
    mock_get_next_nonce_on_finalized_block(&mut mock_evm_provider);

    // Simulate estimate_gas_limit returning Ok
    mock_evm_provider
        .expect_estimate_gas_limit()
        .returning(|_, _| Ok(21000.into()));

    // Simulate `send` always returning the same hash
    mock_evm_provider
        .expect_send()
        .returning(move |_, _| Ok(hash));

    // Simulate receipt: first check returns None, then included
    let mut receipt_call_counter = 0;
    mock_evm_provider
        .expect_get_transaction_receipt()
        .returning(move |_| {
            receipt_call_counter += 1;
            if receipt_call_counter < 2 {
                Ok(None)
            } else {
                Ok(Some(mock_tx_receipt(Some(42), hash)))
            }
        });

    // Prepare expected transaction states:
    // 1. Legacy transaction (before escalation)
    // 2. EIP-1559 transaction (after estimation)
    // 3. EIP-1559 transaction (after escalation)
    // 4. EIP-1559 transaction (after finalization)
    let expected_tx_states = vec![
        ExpectedEvmTxState {
            nonce: None,
            gas_limit: None,
            gas_price: Some(EthersU256::from(200000)),
            priority_fee: Some(EthersU256::from(
                EIP1559_FEE_ESTIMATION_DEFAULT_PRIORITY_FEE,
            )),
            status: TransactionStatus::PendingInclusion,
            retries: 0,
            tx_type: ExpectedTxType::Legacy,
        },
        ExpectedEvmTxState {
            nonce: Some(EthersU256::from(1)),
            gas_limit: Some(*TEST_GAS_LIMIT),
            gas_price: Some(EthersU256::from(200000)),
            priority_fee: Some(EthersU256::from(
                EIP1559_FEE_ESTIMATION_DEFAULT_PRIORITY_FEE,
            )),
            status: TransactionStatus::Mempool,
            retries: 1,
            tx_type: ExpectedTxType::Eip1559,
        },
        ExpectedEvmTxState {
            nonce: Some(EthersU256::from(1)),
            gas_limit: Some(*TEST_GAS_LIMIT),
            gas_price: Some(EthersU256::from(220000)),
            priority_fee: Some(EthersU256::from(
                EIP1559_FEE_ESTIMATION_DEFAULT_PRIORITY_FEE * 11 / 10, // 10% increase
            )),
            status: TransactionStatus::Mempool,
            retries: 2,
            tx_type: ExpectedTxType::Eip1559,
        },
        ExpectedEvmTxState {
            nonce: Some(EthersU256::from(1)),
            gas_limit: Some(*TEST_GAS_LIMIT),
            gas_price: Some(EthersU256::from(220000)),
            priority_fee: Some(EthersU256::from(
                EIP1559_FEE_ESTIMATION_DEFAULT_PRIORITY_FEE * 11 / 10, // 10% increase
            )),
            status: TransactionStatus::Finalized,
            retries: 2,
            tx_type: ExpectedTxType::Eip1559,
        },
    ];

    run_and_expect_successful_inclusion(
        ExpectedTxType::Legacy,
        expected_tx_states,
        mock_evm_provider,
        block_time,
        TEST_MINIMUM_TIME_BETWEEN_RESUBMISSIONS,
    )
    .await;
}

#[tokio::test]
#[traced_test]
async fn test_inclusion_estimate_gas_limit_error_drops_tx_and_payload() {
    let block_time = TEST_BLOCK_TIME;

    let mut mock_evm_provider = MockEvmProvider::new();
    mock_finalized_block_number(&mut mock_evm_provider);
    mock_get_block(&mut mock_evm_provider);
    mock_ample_balance(&mut mock_evm_provider);
    mock_default_fee_history(&mut mock_evm_provider);
    mock_get_next_nonce_on_finalized_block(&mut mock_evm_provider);

    // Simulate estimate_gas_limit returning an error
    mock_evm_provider
        .expect_estimate_gas_limit()
        .returning(|_, _| {
            Err(ChainCommunicationError::CustomError(
                "gas estimation failed".to_string(),
            ))
        });

    let signer = H160::random();
    let dispatcher_state = mock_dispatcher_state_with_provider(
        mock_evm_provider,
        signer,
        block_time,
        TEST_MINIMUM_TIME_BETWEEN_RESUBMISSIONS,
    );
    let (finality_stage_sender, mut finality_stage_receiver) = mpsc::channel(100);
    let inclusion_stage_pool = Arc::new(tokio::sync::Mutex::new(HashMap::new()));

    let created_txs = mock_evm_txs(
        1,
        &dispatcher_state.payload_db,
        &dispatcher_state.tx_db,
        TransactionStatus::PendingInclusion,
        signer,
        ExpectedTxType::Eip1559,
    )
    .await;
    let created_tx = created_txs[0].clone();
    let mock_domain = TEST_DOMAIN.into();
    inclusion_stage_pool
        .lock()
        .await
        .insert(created_tx.uuid.clone(), created_tx.clone());

    // Run the inclusion stage step, which should drop the tx and payload due to gas estimation error
    let result = InclusionStage::process_txs_step(
        &inclusion_stage_pool,
        &finality_stage_sender,
        &dispatcher_state,
        mock_domain,
    )
    .await;

    // The result should be Ok, but the tx should be dropped from the pool and DB
    assert!(result.is_ok());

    // The pool should be empty
    assert!(inclusion_stage_pool.lock().await.is_empty());

    // The transaction should be marked as Dropped in the DB
    let retrieved_tx = dispatcher_state
        .tx_db
        .retrieve_transaction_by_uuid(&created_tx.uuid)
        .await
        .unwrap()
        .unwrap();
    assert!(
        matches!(retrieved_tx.status, TransactionStatus::Dropped(_)),
        "Transaction should be dropped"
    );

    // The payload should be marked as Dropped in the DB
    for detail in &created_tx.payload_details {
        let payload = dispatcher_state
            .payload_db
            .retrieve_payload_by_uuid(&detail.uuid)
            .await
            .unwrap()
            .unwrap();
        assert!(
            matches!(
                payload.status,
                PayloadStatus::InTransaction(TransactionStatus::Dropped(_))
            ),
            "Payload should be dropped"
        );
    }

    // No transaction should be sent to the finality stage
    let maybe_tx = tokio::time::timeout(Duration::from_millis(100), finality_stage_receiver.recv())
        .await
        .ok()
        .flatten();
    assert!(
        maybe_tx.is_none(),
        "No transaction should be sent to finality stage"
    );
}

#[tokio::test]
#[traced_test]
async fn test_inclusion_stage_nonce_too_low_error_does_not_drop_tx() {
    let block_time = TEST_BLOCK_TIME;
    let hash = H256::random();

    let mut mock_evm_provider = MockEvmProvider::new();
    mock_finalized_block_number(&mut mock_evm_provider);
    mock_estimate_gas_limit(&mut mock_evm_provider);
    mock_get_block(&mut mock_evm_provider);
    mock_ample_balance(&mut mock_evm_provider);
    mock_get_next_nonce_on_finalized_block(&mut mock_evm_provider);
    mock_default_fee_history(&mut mock_evm_provider);

    // Simulate provider returning "nonce too low" error on send
    let mut send_call_counter = 0;
    mock_evm_provider.expect_send().returning(move |_, _| {
        send_call_counter += 1;
        if send_call_counter == 1 {
            Err(ChainCommunicationError::CustomError(
                "nonce too low".to_string(),
            ))
        } else {
            Ok(hash)
        }
    });

    // Simulate receipt: always returns None (not included yet)
    mock_evm_provider
        .expect_get_transaction_receipt()
        .returning(move |_| Ok(None));

    let signer = H160::random();
    let dispatcher_state = mock_dispatcher_state_with_provider(
        mock_evm_provider,
        signer,
        block_time,
        TEST_MINIMUM_TIME_BETWEEN_RESUBMISSIONS,
    );
    let (finality_stage_sender, mut finality_stage_receiver) = mpsc::channel(100);
    let inclusion_stage_pool = Arc::new(tokio::sync::Mutex::new(HashMap::new()));

    let created_txs = mock_evm_txs(
        1,
        &dispatcher_state.payload_db,
        &dispatcher_state.tx_db,
        TransactionStatus::PendingInclusion,
        signer,
        ExpectedTxType::Eip1559,
    )
    .await;
    let created_tx = created_txs[0].clone();
    let mock_domain = TEST_DOMAIN.into();
    inclusion_stage_pool
        .lock()
        .await
        .insert(created_tx.uuid.clone(), created_tx.clone());

    // Run the inclusion stage step, which should NOT drop the tx due to "nonce too low" error
    let result = InclusionStage::process_txs_step(
        &inclusion_stage_pool,
        &finality_stage_sender,
        &dispatcher_state,
        mock_domain,
    )
    .await;

    // The result should be Ok, and the tx should still be in the pool
    assert!(
        result.is_ok(),
        "Inclusion stage should not error on nonce too low"
    );
    let pool = inclusion_stage_pool.lock().await;
    assert!(
        pool.contains_key(&created_tx.uuid),
        "Transaction should not be dropped from the pool on nonce too low error"
    );

    // The transaction should not be marked as Dropped in the DB
    let retrieved_tx = dispatcher_state
        .tx_db
        .retrieve_transaction_by_uuid(&created_tx.uuid)
        .await
        .unwrap()
        .unwrap();
    assert!(
        !matches!(retrieved_tx.status, TransactionStatus::Dropped(_)),
        "Transaction should not be dropped in DB on nonce too low error"
    );

    // No transaction should be sent to the finality stage
    let maybe_tx = tokio::time::timeout(Duration::from_millis(100), finality_stage_receiver.recv())
        .await
        .ok()
        .flatten();
    assert!(
        maybe_tx.is_none(),
        "No transaction should be sent to finality stage"
    );
}

#[tokio::test]
#[traced_test]
async fn test_tx_ready_for_resubmission_block_time() {
    let block_time = Duration::from_millis(20);
    let mut mock_evm_provider = MockEvmProvider::new();
    mock_finalized_block_number(&mut mock_evm_provider);

    let signer = H160::random();
    let dispatcher_state = mock_dispatcher_state_with_provider(
        mock_evm_provider,
        signer,
        block_time,
        TEST_MINIMUM_TIME_BETWEEN_RESUBMISSIONS,
    );

    let mut created_txs = mock_evm_txs(
        1,
        &dispatcher_state.payload_db,
        &dispatcher_state.tx_db,
        TransactionStatus::PendingInclusion,
        signer,
        ExpectedTxType::Eip1559,
    )
    .await;
    let mut tx = created_txs.remove(0);
    let duration_since_epoch = SystemTime::now()
        .duration_since(SystemTime::UNIX_EPOCH)
        .unwrap();
    #[allow(deprecated)]
    let mock_last_submission_attempt = Utc.timestamp(
        duration_since_epoch.as_secs() as i64,
        duration_since_epoch.subsec_nanos(),
    );
    tx.last_submission_attempt = Some(mock_last_submission_attempt);

    // Ensure the transaction is not ready for resubmission immediately
    assert!(
        !dispatcher_state
            .adapter
            .tx_ready_for_resubmission(&tx)
            .await
    );

    // Simulate sufficient time passing
    tokio::time::sleep(block_time * 2).await;

    // Ensure the transaction is now ready for resubmission
    assert!(
        dispatcher_state
            .adapter
            .tx_ready_for_resubmission(&tx)
            .await
    );
}

#[tokio::test]
#[traced_test]
async fn test_tx_ready_for_resubmission_minimum_time_between_submissions() {
    let block_time = Duration::from_millis(20);
    let minimum_time_between_resubmissions = block_time * 2;
    let mut mock_evm_provider = MockEvmProvider::new();
    mock_finalized_block_number(&mut mock_evm_provider);

    let signer = H160::random();
    let dispatcher_state = mock_dispatcher_state_with_provider(
        mock_evm_provider,
        signer,
        block_time,
        minimum_time_between_resubmissions,
    );

    let mut created_txs = mock_evm_txs(
        1,
        &dispatcher_state.payload_db,
        &dispatcher_state.tx_db,
        TransactionStatus::PendingInclusion,
        signer,
        ExpectedTxType::Eip1559,
    )
    .await;
    let mut tx = created_txs.remove(0);
    let duration_since_epoch = SystemTime::now()
        .duration_since(SystemTime::UNIX_EPOCH)
        .unwrap();
    #[allow(deprecated)]
    let mock_last_submission_attempt = Utc.timestamp(
        duration_since_epoch.as_secs() as i64,
        duration_since_epoch.subsec_nanos(),
    );
    tx.last_submission_attempt = Some(mock_last_submission_attempt);

    // Ensure the transaction is not ready for resubmission immediately
    assert!(
        !dispatcher_state
            .adapter
            .tx_ready_for_resubmission(&tx)
            .await
    );

    // Simulate block time passing
    tokio::time::sleep(block_time).await;

    // Ensure the transaction is not ready for resubmission after block time
    assert!(
        !dispatcher_state
            .adapter
            .tx_ready_for_resubmission(&tx)
            .await
    );

    // Simulate another block time passing
    tokio::time::sleep(block_time).await;

    // Ensure the transaction is now ready for resubmission
    assert!(
        dispatcher_state
            .adapter
            .tx_ready_for_resubmission(&tx)
            .await
    );
}

#[tokio::test]
#[traced_test]
async fn test_tx_finalized_but_failed() {
    let block_time = TEST_BLOCK_TIME;

    let mut mock_evm_provider = MockEvmProvider::new();
    mock_finalized_block_number(&mut mock_evm_provider);
    mock_get_block(&mut mock_evm_provider);
    mock_ample_balance(&mut mock_evm_provider);
    mock_default_fee_history(&mut mock_evm_provider);
    mock_get_next_nonce_on_finalized_block(&mut mock_evm_provider);

    mock_evm_provider
        .expect_estimate_gas_limit()
        .returning(|_, _| Ok(21000.into()));
    mock_evm_provider
        .expect_send()
        .returning(|_, _| Ok(H256::random()));
    mock_evm_provider
        .expect_get_transaction_receipt()
        .returning(|_| {
            Ok(Some(TransactionReceipt {
                transaction_hash: ethers::types::H256::random(),
                transaction_index: U64::one(),
                block_hash: Some(ethers::types::H256::random()),
                block_number: Some(U64::one()),
                from: Address::random(),
                to: None,
                cumulative_gas_used: ethers::types::U256::one(),
                gas_used: Some(ethers::types::U256::one()),
                contract_address: Some(Address::random()),
                logs: Vec::new(),
                status: Some(U64::zero()),
                root: Some(ethers::types::H256::random()),
                logs_bloom: Bloom::default(),
                transaction_type: Some(U64::one()),
                effective_gas_price: Some(ethers::types::U256::one()),
                ..Default::default()
            }))
        });

    let signer = H160::random();
    let dispatcher_state = mock_dispatcher_state_with_provider(
        mock_evm_provider,
        signer,
        block_time,
        TEST_MINIMUM_TIME_BETWEEN_RESUBMISSIONS,
    );
    let (finality_stage_sender, mut finality_stage_receiver) = mpsc::channel(100);
    let inclusion_stage_pool = Arc::new(tokio::sync::Mutex::new(HashMap::new()));

    let created_txs = mock_evm_txs(
        1,
        &dispatcher_state.payload_db,
        &dispatcher_state.tx_db,
        TransactionStatus::PendingInclusion,
        signer,
        ExpectedTxType::Eip1559,
    )
    .await;
    let created_tx = created_txs[0].clone();
    let mock_domain = TEST_DOMAIN.into();
    inclusion_stage_pool
        .lock()
        .await
        .insert(created_tx.uuid.clone(), created_tx.clone());

    // tx should be successfully sent and move to mempool
    let result = InclusionStage::process_txs_step(
        &inclusion_stage_pool,
        &finality_stage_sender,
        &dispatcher_state,
        mock_domain,
    )
    .await;
    assert!(result.is_ok());

    let retrieved_tx = dispatcher_state
        .tx_db
        .retrieve_transaction_by_uuid(&created_tx.uuid)
        .await
        .unwrap()
        .unwrap();
    assert!(
        matches!(retrieved_tx.status, TransactionStatus::Mempool),
        "Transaction should be mempool"
    );

    let result = InclusionStage::process_txs_step(
        &inclusion_stage_pool,
        &finality_stage_sender,
        &dispatcher_state,
        mock_domain,
    )
    .await;
    assert!(result.is_ok());

    let retrieved_tx = dispatcher_state
        .tx_db
        .retrieve_transaction_by_uuid(&created_tx.uuid)
        .await
        .unwrap()
        .unwrap();
    assert!(
        matches!(retrieved_tx.status, TransactionStatus::Included),
        "Transaction must remain recoverable until payload verification"
    );
    // The pool should be empty
    assert!(inclusion_stage_pool.lock().await.is_empty());

    for detail in &created_tx.payload_details {
        let payload = dispatcher_state
            .payload_db
            .retrieve_payload_by_uuid(&detail.uuid)
            .await
            .unwrap()
            .unwrap();
        assert!(
            matches!(
                payload.status,
                PayloadStatus::InTransaction(TransactionStatus::Included)
            ),
            "Payload must await finality-stage verification"
        );
    }

    let maybe_tx = tokio::time::timeout(Duration::from_millis(100), finality_stage_receiver.recv())
        .await
        .ok()
        .flatten();
    assert_eq!(
        maybe_tx
            .expect("Transaction should be sent to finality stage")
            .status,
        TransactionStatus::Finalized,
        "Forward the observed status without persisting terminal state"
    );
}

/// Test case where tx is already in mempool, but is assigned a new
/// nonce. In this case, we still need to make sure tx has new nonce
/// stored.
#[tokio::test]
#[traced_test]
async fn test_tx_mempool_but_assigned_new_nonce() {
    let block_time = TEST_BLOCK_TIME;

    let mut mock_evm_provider = MockEvmProvider::new();
    mock_finalized_block_number(&mut mock_evm_provider);
    mock_estimate_gas_limit(&mut mock_evm_provider);
    mock_get_block(&mut mock_evm_provider);
    mock_ample_balance(&mut mock_evm_provider);
    mock_get_next_nonce_on_finalized_block(&mut mock_evm_provider);

    mock_evm_provider.expect_fee_history().returning(|_, _, _| {
        let base_fee = 10;
        let prio_fee = 10;
        Ok(mock_fee_history(base_fee, prio_fee))
    });
    mock_evm_provider
        .expect_send()
        .returning(|_, _| Ok(H256::random()));
    mock_evm_provider
        .expect_get_transaction_receipt()
        .returning(move |_| {
            Ok(Some(TransactionReceipt {
                transaction_hash: H256::random().into(),
                block_number: None,
                ..Default::default()
            }))
        });

    let signer = H160::random();
    let (payload_db, tx_db, nonce_db) = tmp_dbs();
    let mut adapter = mock_ethereum_adapter(
        mock_evm_provider,
        payload_db.clone(),
        tx_db.clone(),
        nonce_db.clone(),
        signer,
        block_time,
        TEST_MINIMUM_TIME_BETWEEN_RESUBMISSIONS,
    );
    // Set transactions override so transaction
    // reaches max gas cap.
    adapter.transaction_overrides = TransactionOverrides {
        gas_price_cap: Some(U256::from(1000)),
        max_priority_fee_per_gas: Some(U256::from(1000)),
        ..Default::default()
    };
    let dispatcher_state = DispatcherState::new(
        payload_db,
        tx_db.clone(),
        Arc::new(adapter),
        DispatcherMetrics::dummy_instance(),
        "test".to_string(),
    );
    let (finality_stage_sender, _receiver) = mpsc::channel(100);
    let inclusion_stage_pool = Arc::new(tokio::sync::Mutex::new(HashMap::new()));

    let created_txs = mock_evm_txs(
        1,
        &dispatcher_state.payload_db,
        &dispatcher_state.tx_db,
        TransactionStatus::Mempool,
        signer,
        ExpectedTxType::Eip1559,
    )
    .await;

    // set nonce to 100, set gas to something that is already really high
    // compared to fee history
    let mut created_tx = created_txs[0].clone();
    created_tx.tx_hashes.push(H512::random());
    let precursor = created_tx.precursor_mut();
    precursor.tx = TypedTransaction::Eip1559(Eip1559TransactionRequest {
        from: Some(signer),
        to: Some(ethers::types::NameOrAddress::Address(H160::random())),
        nonce: Some(EthersU256::from(100)),
        max_fee_per_gas: Some(EthersU256::from(300_000)),
        max_priority_fee_per_gas: Some(EthersU256::from(100_000)),
        ..Default::default()
    });

    inclusion_stage_pool
        .lock()
        .await
        .insert(created_tx.uuid.clone(), created_tx.clone());

    let mock_domain = TEST_DOMAIN.as_str();
    InclusionStage::process_txs_step(
        &inclusion_stage_pool,
        &finality_stage_sender,
        &dispatcher_state,
        mock_domain,
    )
    .await
    .unwrap();

    // check nonce is stored correctly in db
    let stored_nonce = nonce_db
        .retrieve_nonce_by_transaction_uuid(&signer, &created_tx.uuid)
        .await
        .unwrap();
    assert_eq!(stored_nonce, Some(U256::from(1)));

    let retrieved_tx = tx_db
        .retrieve_transaction_by_uuid(&created_tx.uuid)
        .await
        .unwrap()
        .unwrap();
    let evm_tx = &retrieved_tx.precursor().tx;
    assert_eq!(evm_tx.nonce(), Some(&EthersU256::from(1)));
    assert_eq!(retrieved_tx.status, TransactionStatus::Mempool,);
}

async fn run_and_expect_successful_inclusion(
    initial_tx_type: ExpectedTxType,
    mut expected_tx_states: Vec<ExpectedEvmTxState>,
    mock_evm_provider: MockEvmProvider,
    block_time: Duration,
    minimum_time_between_resubmissions: Duration,
) {
    let signer = H160::random();
    let dispatcher_state = mock_dispatcher_state_with_provider(
        mock_evm_provider,
        signer,
        block_time,
        minimum_time_between_resubmissions,
    );
    let (finality_stage_sender, mut finality_stage_receiver) = mpsc::channel(100);
    let inclusion_stage_pool = Arc::new(tokio::sync::Mutex::new(HashMap::new()));

    let created_txs = mock_evm_txs(
        1,
        &dispatcher_state.payload_db,
        &dispatcher_state.tx_db,
        TransactionStatus::PendingInclusion,
        signer,
        initial_tx_type,
    )
    .await;
    let created_tx = created_txs[0].clone();
    let mock_domain = TEST_DOMAIN.into();
    inclusion_stage_pool
        .lock()
        .await
        .insert(created_tx.uuid.clone(), created_tx.clone());

    let expected_tx_state = expected_tx_states.remove(0);
    assert_tx_db_state(&expected_tx_state, &dispatcher_state.tx_db, &created_tx).await;

    for (i, expected_tx_state) in expected_tx_states.iter().enumerate() {
        tracing::debug!(iteration = i, "run_and_expect_successful_inclusion");
        InclusionStage::process_txs_step(
            &inclusion_stage_pool,
            &finality_stage_sender,
            &dispatcher_state,
            mock_domain,
        )
        .await
        .unwrap();

        assert_tx_db_state(expected_tx_state, &dispatcher_state.tx_db, &created_tx).await;
    }

    // need to manually set this because panics don't propagate through the select! macro
    // the `select!` macro interferes with the lints, so need to manually `allow`` here
    #[allow(unused_assignments)]
    let mut success = false;
    select! {
        tx_received = finality_stage_receiver.recv() => {
            let tx_received = tx_received.unwrap();
            assert_eq!(tx_received.payload_details[0].uuid, created_tx.payload_details[0].uuid);
            assert_eq!(tx_received.status, expected_tx_states.last().unwrap().status);
            success = true;
        },
        _ = tokio::time::sleep(Duration::from_millis(5000)) => {}
    }
    assert!(
        success,
        "Inclusion stage did not process the txs successfully"
    );
}

#[tokio::test]
#[traced_test]
async fn test_tx_kept_pending_when_gas_reaches_3x_cap() {
    assert_capped_rebroadcast_failure_keeps_tx("replacement transaction underpriced").await;
}

/// A transport failure on an identical capped rebroadcast must not drop the
/// transaction: it was broadcast before and its nonce must stay reserved.
#[tokio::test]
#[traced_test]
async fn test_capped_tx_kept_pending_when_rebroadcast_send_fails() {
    assert_capped_rebroadcast_failure_keeps_tx("connection reset by peer").await;
}

async fn assert_capped_rebroadcast_failure_keeps_tx(send_error: &'static str) {
    let block_time = TEST_BLOCK_TIME;
    let signer = H160::random();

    let mut mock_evm_provider = MockEvmProvider::new();
    mock_finalized_block_number(&mut mock_evm_provider);
    mock_estimate_gas_limit(&mut mock_evm_provider);
    mock_get_block(&mut mock_evm_provider);
    mock_ample_balance(&mut mock_evm_provider);
    mock_get_next_nonce_on_finalized_block(&mut mock_evm_provider);

    // Mock fee_history to return a gas price that ethers will use (200000 default)
    // With this setup:
    // - Estimated gas from ethers: 200000
    // - Gas cap: 200000 * 3 = 600000
    // - Old gas price: 600000 (set below)
    // - Escalated: 600000 * 1.1 = 660000
    // - Capped: min(660000, 600000) = 600000
    // - RBF protected: max(600000, 600000) = 600000 (stays the same!)
    // A same-price broadcast is attempted; a fee rejection returns TxGasCapReached.
    mock_evm_provider
        .expect_fee_history()
        .returning(|_, _, _| Ok(mock_fee_history(200000, 10)));

    // Never return a receipt, so the transaction never gets included
    mock_evm_provider
        .expect_get_transaction_receipt()
        .returning(|_| Ok(None));
    mock_evm_provider.expect_send().once().returning(|tx, _| {
        assert_eq!(tx.nonce(), Some(&EthersU256::from(1)));
        assert_eq!(tx.gas_price(), Some(EthersU256::from(600000)));
        Err(ChainCommunicationError::CustomError(send_error.to_owned()))
    });

    let (payload_db, tx_db, nonce_db) = tmp_dbs();
    let mut adapter = mock_ethereum_adapter(
        mock_evm_provider,
        payload_db.clone(),
        tx_db.clone(),
        nonce_db.clone(),
        signer,
        block_time,
        TEST_MINIMUM_TIME_BETWEEN_RESUBMISSIONS,
    );

    // Set transaction overrides with gas price cap multiplier of 3
    adapter.transaction_overrides = TransactionOverrides {
        gas_price_cap_multiplier: Some(U256::from(3)),
        ..Default::default()
    };

    let dispatcher_state = DispatcherState::new(
        payload_db,
        tx_db.clone(),
        Arc::new(adapter),
        DispatcherMetrics::dummy_instance(),
        "test".to_string(),
    );

    let (finality_stage_sender, mut finality_stage_receiver) = mpsc::channel(100);
    let inclusion_stage_pool = Arc::new(tokio::sync::Mutex::new(HashMap::new()));

    // Create a transaction that's already been submitted with high gas price
    let created_txs = mock_evm_txs(
        1,
        &dispatcher_state.payload_db,
        &dispatcher_state.tx_db,
        TransactionStatus::Mempool,
        signer,
        ExpectedTxType::Eip1559,
    )
    .await;
    let mut created_tx = created_txs[0].clone();

    // Simulate that this transaction has already been submitted multiple times
    // and has escalated to exactly the gas cap (600000 wei)
    // With estimated gas at 200000 and cap multiplier of 3, the cap is 600000
    // So when we try to escalate from 600000:
    // - Escalated: 600000 * 1.1 = 660000
    // - Cap: 200000 * 3 = 600000
    // - Capped: min(660000, 600000) = 600000
    // - RBF protected: max(600000, 600000) = 600000 (stays the same!)
    // A rejected rebroadcast at this unchanged price triggers TxGasCapReached.
    created_tx.tx_hashes.push(H512::random());
    created_tx.submission_attempts = 5; // Simulate multiple submissions
    let precursor = created_tx.precursor_mut();
    precursor.tx = TypedTransaction::Eip1559(Eip1559TransactionRequest {
        from: Some(signer),
        to: Some(ethers::types::NameOrAddress::Address(H160::random())),
        nonce: Some(EthersU256::from(1)),
        max_fee_per_gas: Some(EthersU256::from(600000)),
        max_priority_fee_per_gas: Some(EthersU256::from(300000)),
        gas: Some(*TEST_GAS_LIMIT),
        ..Default::default()
    });

    let tx_uuid = created_tx.uuid.clone();
    let mock_domain = TEST_DOMAIN.as_str();

    // Store transaction and nonce in DB
    tx_db.store_transaction_by_uuid(&created_tx).await.unwrap();
    nonce_db
        .store_nonce_by_transaction_uuid(&signer, &tx_uuid, &U256::from(1))
        .await
        .unwrap();

    inclusion_stage_pool
        .lock()
        .await
        .insert(tx_uuid.clone(), created_tx.clone());

    // Process the transaction - it should remain pending after hitting the gas cap
    let result = InclusionStage::process_txs_step(
        &inclusion_stage_pool,
        &finality_stage_sender,
        &dispatcher_state,
        mock_domain,
    )
    .await;

    // The result should be Ok (error is handled internally)
    assert!(result.is_ok(), "Inclusion stage should handle the error");

    // The transaction remains in the pool for a later resubmission attempt.
    assert!(
        inclusion_stage_pool.lock().await.contains_key(&tx_uuid),
        "Transaction should remain in pool"
    );

    // The failed attempt is persisted without dropping the transaction or payload.
    let retrieved_tx = tx_db
        .retrieve_transaction_by_uuid(&tx_uuid)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(retrieved_tx.status, TransactionStatus::PendingInclusion);
    assert_eq!(retrieved_tx.submission_attempts, 6);
    assert!(retrieved_tx.last_submission_attempt.is_some());

    for detail in &created_tx.payload_details {
        let payload = dispatcher_state
            .payload_db
            .retrieve_payload_by_uuid(&detail.uuid)
            .await
            .unwrap()
            .unwrap();
        assert!(
            matches!(
                payload.status,
                PayloadStatus::InTransaction(TransactionStatus::PendingInclusion)
            ),
            "Payload should remain pending"
        );
    }

    // No transaction should be sent to the finality stage
    let maybe_tx = tokio::time::timeout(Duration::from_millis(100), finality_stage_receiver.recv())
        .await
        .ok()
        .flatten();
    assert!(
        maybe_tx.is_none(),
        "No transaction should be sent to finality stage"
    );

    // The pending transaction keeps ownership of its nonce.
    let stored_nonce = nonce_db
        .retrieve_nonce_by_transaction_uuid(&signer, &tx_uuid)
        .await
        .unwrap();
    assert_eq!(
        stored_nonce,
        Some(U256::from(1)),
        "Pending transaction should retain its nonce"
    );
    assert_eq!(
        dispatcher_state
            .metrics
            .inclusion_stage_error
            .with_label_values(&[mock_domain, "TxGasCapReached", "false"])
            .get(),
        1
    );
}

async fn assert_tx_db_state(
    expected: &ExpectedEvmTxState,
    tx_db: &Arc<dyn TransactionDb>,
    created_tx: &Transaction,
) {
    let retrieved_tx = tx_db
        .retrieve_transaction_by_uuid(&created_tx.uuid)
        .await
        .unwrap()
        .unwrap();
    let evm_tx = &retrieved_tx.precursor().tx;

    // Finalized is the observed chain status; verification is still pending.
    let expected_persisted_status = match &expected.status {
        TransactionStatus::Finalized => TransactionStatus::Included,
        status => status.clone(),
    };
    assert_eq!(
        retrieved_tx.status, expected_persisted_status,
        "Persisted transaction status mismatch"
    );
    assert_eq!(
        retrieved_tx.payload_details, created_tx.payload_details,
        "Payload details mismatch"
    );
    assert_eq!(
        retrieved_tx.submission_attempts, expected.retries,
        "Submission attempts mismatch"
    );

    // Check the transaction type
    let actual_type = match evm_tx {
        TypedTransaction::Legacy(_) => ExpectedTxType::Legacy,
        TypedTransaction::Eip2930(_) => ExpectedTxType::Eip2930,
        TypedTransaction::Eip1559(_) => ExpectedTxType::Eip1559,
    };
    assert_eq!(
        actual_type, expected.tx_type,
        "Transaction type mismatch: expected {:?}, got {:?}",
        expected.tx_type, actual_type
    );
    match expected.nonce {
        Some(ref expected_nonce) => {
            assert_eq!(evm_tx.nonce(), Some(expected_nonce), "Nonce mismatch");
        }
        None => {
            assert!(evm_tx.nonce().is_none(), "Expected nonce to be None");
        }
    }
    match expected.gas_limit {
        Some(ref expected_gas_limit) => {
            assert_eq!(evm_tx.gas(), Some(expected_gas_limit), "Gas limit mismatch");
        }
        None => {
            assert!(evm_tx.gas().is_none(), "Expected gas limit to be None");
        }
    }
    if let TypedTransaction::Eip1559(eip1559_tx) = evm_tx {
        assert_eq!(
            eip1559_tx.max_priority_fee_per_gas, expected.priority_fee,
            "Priority fee mismatch"
        );
        assert_eq!(
            eip1559_tx.max_fee_per_gas,
            expected.gas_price.map(|v| v),
            "Max fee per gas mismatch"
        );
    }
}

/// A pending first send the signer cannot afford stays pending with no nonce
/// and no price, and is never dropped. After a top-up it goes out at the fresh price.
#[tokio::test]
#[traced_test]
async fn test_unaffordable_tx_stays_pending_without_a_nonce_until_top_up() {
    let signer = H160::random();
    let balance = Arc::new(AtomicU64::new(1));
    let mut mock_evm_provider = MockEvmProvider::new();
    mock_finalized_block_number(&mut mock_evm_provider);
    mock_get_next_nonce_on_finalized_block(&mut mock_evm_provider);
    // The fee inputs change at the top-up: the send must use the new quote, not the
    // one computed while the transaction was deferred. Before the top-up, the surged
    // base fee floor and the default tip give a max fee of 200_000 (tip 100_000).
    // After it, a base fee of 100_000 surges to 200_000 and the observed tip is
    // 300_000, so the max fee is 500_000.
    let block_balance = balance.clone();
    mock_evm_provider.expect_get_block().returning(move |_| {
        let base_fee = match block_balance.load(Ordering::Relaxed) {
            1 => 100,
            _ => 100_000,
        };
        Ok(Some(mock_block(42, base_fee)))
    });
    let fee_history_balance = balance.clone();
    mock_evm_provider
        .expect_fee_history()
        .returning(move |_, _, _| {
            let tip = match fee_history_balance.load(Ordering::Relaxed) {
                1 => 0,
                _ => 300_000,
            };
            Ok(mock_fee_history(0, tip))
        });
    let fresh_max_fee = EthersU256::from(500_000);
    let fresh_priority_fee = EthersU256::from(300_000);
    // The gas limit estimate changes after the top-up: the send must not reuse a stale one.
    let estimate_balance = balance.clone();
    mock_evm_provider
        .expect_estimate_gas_limit()
        .returning(move |_, _| {
            Ok(match estimate_balance.load(Ordering::Relaxed) {
                1 => 21_000,
                _ => 30_000,
            }
            .into())
        });
    let fresh_gas_limit =
        apply_estimate_buffer_to_ethers(EthersU256::from(30_000), &TEST_DOMAIN.into()).unwrap();
    let observed_balance = balance.clone();
    mock_evm_provider
        .expect_get_balance()
        .withf(move |address| *address == signer)
        .returning(move |_| Ok(observed_balance.load(Ordering::Relaxed).into()));
    mock_evm_provider
        .expect_get_transaction_receipt()
        .returning(|_| Ok(None));
    mock_evm_provider
        .expect_send()
        .once()
        .returning(move |tx, _| {
            assert_eq!(tx.nonce(), Some(&EthersU256::from(1)));
            assert_eq!(tx.gas(), Some(&fresh_gas_limit));
            let TypedTransaction::Eip1559(tx) = tx else {
                panic!("Expected an EIP-1559 transaction, got {tx:?}");
            };
            assert_eq!(tx.max_fee_per_gas, Some(fresh_max_fee));
            assert_eq!(tx.max_priority_fee_per_gas, Some(fresh_priority_fee));
            Ok(H256::random())
        });

    let dispatcher_state = mock_dispatcher_state_with_provider(
        mock_evm_provider,
        signer,
        TEST_BLOCK_TIME,
        TEST_MINIMUM_TIME_BETWEEN_RESUBMISSIONS,
    );
    let (finality_stage_sender, _finality_stage_receiver) = mpsc::channel(100);
    let inclusion_stage_pool = Arc::new(tokio::sync::Mutex::new(HashMap::new()));
    let created_tx = mock_evm_txs(
        1,
        &dispatcher_state.payload_db,
        &dispatcher_state.tx_db,
        TransactionStatus::PendingInclusion,
        signer,
        ExpectedTxType::Eip1559,
    )
    .await
    .remove(0);
    inclusion_stage_pool
        .lock()
        .await
        .insert(created_tx.uuid.clone(), created_tx.clone());
    let mock_domain = TEST_DOMAIN.as_str();

    // A send deferred before broadcast is not an attempt, so preflight keeps running.
    let expected = ExpectedEvmTxState {
        nonce: None,
        gas_limit: Some(*TEST_GAS_LIMIT),
        gas_price: None,
        priority_fee: None,
        status: TransactionStatus::PendingInclusion,
        retries: 0,
        tx_type: ExpectedTxType::Eip1559,
    };
    for _ in 0..3 {
        InclusionStage::process_txs_step(
            &inclusion_stage_pool,
            &finality_stage_sender,
            &dispatcher_state,
            mock_domain,
        )
        .await
        .unwrap();
        assert_tx_db_state(&expected, &dispatcher_state.tx_db, &created_tx).await;
        assert!(inclusion_stage_pool
            .lock()
            .await
            .contains_key(&created_tx.uuid));
        let payload = dispatcher_state
            .payload_db
            .retrieve_payload_by_uuid(&created_tx.payload_details[0].uuid)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            payload.status,
            PayloadStatus::InTransaction(TransactionStatus::PendingInclusion)
        );
    }

    balance.store(u64::MAX, Ordering::Relaxed);
    InclusionStage::process_txs_step(
        &inclusion_stage_pool,
        &finality_stage_sender,
        &dispatcher_state,
        mock_domain,
    )
    .await
    .unwrap();
    let sent = ExpectedEvmTxState {
        nonce: Some(EthersU256::from(1)),
        gas_price: Some(fresh_max_fee),
        priority_fee: Some(fresh_priority_fee),
        status: TransactionStatus::Mempool,
        gas_limit: Some(fresh_gas_limit),
        retries: 1,
        ..expected
    };
    assert_tx_db_state(&sent, &dispatcher_state.tx_db, &created_tx).await;
}
