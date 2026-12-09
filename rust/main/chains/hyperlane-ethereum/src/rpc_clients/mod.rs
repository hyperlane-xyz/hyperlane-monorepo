use ethers::providers::HttpClientError;
use tracing::{error, info, trace, warn};

pub use self::{dynamic_tag_quorum::*, fallback::*, provider::*, retrying::*, trait_builder::*};
pub use error::decode_revert_reason;
pub use http::StatusAwareHttp;

mod dynamic_tag_quorum;
mod error;
mod fallback;
mod http;
mod provider;
mod rate_limit;
mod retrying;
mod trait_builder;

enum CategorizedResponse<R> {
    IsOk(R),
    /// An error that is (probably) not our fault
    RetryableErr(HttpClientError),
    /// retryable error, but caller should backoff
    RateLimitErr(HttpClientError),
    /// An error that will (probably) keep happening no matter how many times we
    /// retry
    NonRetryableErr(HttpClientError),
}

const METHODS_TO_NOT_RETRY: &[&str] = &["eth_estimateGas"];
const METHOD_TO_NOT_RETRY_WHEN_NOT_SUPPORTED: &[&str] = &["eth_feeHistory"];
const METHODS_TO_NOT_RETRY_ON_REVERT: &[&str] =
    &["eth_call", "eth_sendTransaction", "eth_sendRawTransaction"];
const METHODS_TO_NOT_RETRY_ON_NONCE_ERROR: &[&str] =
    &["eth_sendRawTransaction", "eth_sendTransaction"];
const METHODS_TO_NOT_RETRY_ON_ALREADY_KNOWN: &[&str] =
    &["eth_sendRawTransaction", "eth_sendTransaction"];
const METHODS_TO_NOT_RETRY_ON_UNDERPRICED: &[&str] =
    &["eth_sendRawTransaction", "eth_sendTransaction"];
const METHODS_TO_NOT_RETRY_ON_INSUFFICIENT_FUNDS: &[&str] =
    &["eth_sendRawTransaction", "eth_sendTransaction"];

const ESTIMATE_EXECUTION_ERRORS: &[&str] = &[
    "out of gas",
    "gas required exceeds",
    "intrinsic gas too low",
    "insufficient funds",
];

/// Whether an error should count toward demoting the provider. A contract revert or
/// a gas estimate that fails in execution (out of gas) means the provider answered,
/// so it says nothing about the provider's health. Transport, timeout, rate-limit and
/// other JSON-RPC errors, such as an unsupported method, still count.
fn is_provider_failure(method: &str, error: &HttpClientError) -> bool {
    let HttpClientError::JsonRpcError(e) = error else {
        return true;
    };
    let msg = e.message.to_ascii_lowercase();
    let execution_failure = e.code == 3
        || msg.contains("revert")
        || (method == "eth_estimateGas"
            && ESTIMATE_EXECUTION_ERRORS.iter().any(|m| msg.contains(m)));
    !execution_failure
}

/// Figure out how best to handle a response from an HTTP client.
///
/// Caller is responsible for adding a log span with additional context.
fn categorize_client_response<R>(
    provider_host: &str,
    method: &str,
    resp: Result<R, HttpClientError>,
) -> CategorizedResponse<R> {
    use CategorizedResponse::*;
    use HttpClientError::*;
    match resp {
        Err(error) if rate_limit::is_rate_limited(&error) => {
            info!(provider_host, "RPC endpoint returned a rate limit response");
            RateLimitErr(error)
        }
        Ok(res) => {
            trace!(provider_host, "Received Ok response from http client");
            IsOk(res)
        }
        Err(ReqwestError(e)) => {
            warn!(provider_host, error=%e, "ReqwestError in http provider");
            RetryableErr(ReqwestError(e))
        }
        Err(SerdeJson { err, text }) => {
            warn!(provider_host, error=%err, text, "SerdeJson error in http provider");
            RetryableErr(SerdeJson { err, text })
        }

        Err(JsonRpcError(e)) => {
            let msg = e.message.to_ascii_lowercase().replace('_', " ");
            if METHODS_TO_NOT_RETRY.contains(&method)
                || (METHOD_TO_NOT_RETRY_WHEN_NOT_SUPPORTED.contains(&method)
                    && (msg.contains("support")
                        || msg.contains("invalid type")
                        || msg.contains("does not exist")
                        || msg.contains("not available")))
                || (METHODS_TO_NOT_RETRY_ON_REVERT.contains(&method) && msg.contains("revert"))
                || (METHODS_TO_NOT_RETRY_ON_ALREADY_KNOWN.contains(&method)
                    && msg.contains("known"))
                || (METHODS_TO_NOT_RETRY_ON_NONCE_ERROR.contains(&method) && msg.contains("nonce"))
                || (METHODS_TO_NOT_RETRY_ON_UNDERPRICED.contains(&method)
                    && msg.contains("underpriced"))
                || (METHODS_TO_NOT_RETRY_ON_INSUFFICIENT_FUNDS.contains(&method)
                    && (msg.contains("insufficient funds") || msg.contains("insufficient balance")))
            {
                // We don't want to retry errors that are probably not going to work if we keep
                // retrying them or that indicate an error in higher-order logic and not
                // transient provider (connection or other) errors.
                error!(provider_host, error=%e, "Non-retryable JsonRpcError in http provider");
                NonRetryableErr(JsonRpcError(e))
            } else {
                // the assumption is this is not a "provider error" but rather an invalid
                // request, e.g. nonce too low, not enough gas, ...
                warn!(provider_host, error=%e, "Retryable JsonRpcError in http provider");
                RetryableErr(JsonRpcError(e))
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rpc_error(code: i64, message: &str) -> HttpClientError {
        HttpClientError::JsonRpcError(
            serde_json::from_value(serde_json::json!({ "code": code, "message": message }))
                .expect("valid JSON-RPC error"),
        )
    }

    #[test]
    fn simulation_errors_are_not_provider_failures() {
        assert!(!is_provider_failure(
            "eth_call",
            &rpc_error(3, "execution reverted")
        ));
        assert!(!is_provider_failure(
            "eth_call",
            &rpc_error(-32000, "execution reverted: x")
        ));
        assert!(!is_provider_failure(
            "eth_estimateGas",
            &rpc_error(-32000, "out of gas")
        ));
        assert!(!is_provider_failure(
            "eth_estimateGas",
            &rpc_error(-32000, "gas required exceeds allowance (30000000)")
        ));
    }

    #[test]
    fn provider_errors_are_failures() {
        assert!(is_provider_failure(
            "eth_estimateGas",
            &rpc_error(
                -32601,
                "the method eth_estimateGas does not exist/is not available"
            )
        ));
        assert!(is_provider_failure(
            "eth_call",
            &rpc_error(-32601, "method not found")
        ));
        assert!(is_provider_failure(
            "eth_call",
            &rpc_error(-32000, "header not found")
        ));
        assert!(is_provider_failure(
            "eth_feeHistory",
            &rpc_error(-32601, "not supported")
        ));
        assert!(is_provider_failure(
            "eth_call",
            &HttpClientError::SerdeJson {
                err: serde_json::from_str::<u8>("x").unwrap_err(),
                text: "<html>".to_owned(),
            }
        ));
    }
}
