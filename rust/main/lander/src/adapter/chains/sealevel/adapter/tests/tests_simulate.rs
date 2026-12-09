use crate::adapter::AdaptsChain;
use crate::error::LanderError;

use super::super::TransactionFactory;
use super::tests_common::{adapter, adapter_with_mock_client, payload, precursor, MockClient};

#[tokio::test]
async fn test_simulate_tx() {
    // given
    let adapter = adapter();
    let mut transaction = TransactionFactory::build(precursor(), &payload());

    // when
    let simulated = adapter.simulate_tx(&mut transaction).await.unwrap();

    // then
    assert!(simulated.is_empty());
}

#[tokio::test]
async fn defers_simulation_when_rpc_state_is_temporarily_unavailable() {
    for err in [
        "AccountNotFound",
        "InsufficientFundsForFee",
        "ProgramAccountNotFound",
        "AccountInUse",
        "BlockhashNotFound",
    ] {
        let mut client = MockClient::new();
        client
            .expect_simulate_sealevel_tx()
            .once()
            .returning(move |_| {
                Ok(serde_json::from_value(serde_json::json!({"err": err}))
                    .expect("valid RPC response"))
            });
        let adapter = adapter_with_mock_client(client);
        let mut tx = TransactionFactory::build(precursor(), &payload());
        assert!(matches!(
            adapter.simulate_tx(&mut tx).await,
            Err(LanderError::TxSubmissionDeferred)
        ));
    }
}
