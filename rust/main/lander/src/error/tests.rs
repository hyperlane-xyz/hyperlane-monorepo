use hyperlane_core::ChainCommunicationError;

use crate::error::{IsRetryable, LanderError, SIMULATED_DELIVERY_FAILURE_ERROR};

fn make_chain_comm_err(msg: &str) -> LanderError {
    LanderError::ChainCommunicationError(ChainCommunicationError::from(eyre::eyre!(msg.to_owned())))
}

#[test]
fn test_exceeds_block_gas_limit_non_retryable() {
    let err = make_chain_comm_err("exceeds block gas limit");
    assert!(
        !err.is_retryable(),
        "Should not be retryable if exceeds block gas limit"
    );
}

#[test]
fn test_exceeds_block_gas_limit_with_retryable_string_non_retryable() {
    let err = make_chain_comm_err("already known; exceeds block gas limit");
    assert!(
        !err.is_retryable(),
        "Should not be retryable if exceeds block gas limit is present, even with retryable string"
    );
}

#[test]
fn test_retryable_string_only() {
    let err = make_chain_comm_err("already known");
    assert!(
        err.is_retryable(),
        "Should be retryable if only retryable string is present"
    );
}

/// The test contracts' simulated delivery failure is retried in place only in
/// builds with the `integration_test` feature. Production builds treat it like
/// any other revert reason.
#[test]
fn simulated_delivery_failure_is_retryable_only_with_integration_test_feature() {
    let expected = cfg!(feature = "integration_test");
    let reason = format!("execution reverted: {SIMULATED_DELIVERY_FAILURE_ERROR}");
    let cases = [
        make_chain_comm_err(&reason),
        LanderError::SimulationFailed(vec![reason.clone()]),
        LanderError::SimulationFailed(vec![reason.clone(), reason]),
    ];
    for err in cases {
        assert_eq!(err.is_retryable(), expected, "{err:?}");
    }
}

#[test]
fn simulation_failures_without_the_simulated_reason_are_not_retryable() {
    let err = LanderError::SimulationFailed(vec![
        SIMULATED_DELIVERY_FAILURE_ERROR.to_owned(),
        "other revert".to_owned(),
    ]);
    assert!(!err.is_retryable());
}
