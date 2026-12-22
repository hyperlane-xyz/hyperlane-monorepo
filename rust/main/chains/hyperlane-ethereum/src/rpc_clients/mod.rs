use ethers::providers::HttpClientError;
use tracing::{error, trace, warn};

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

/// Whether an error should count toward demoting the provider. A contract revert means
/// the provider answered, so it says nothing about the provider's health. Everything else
/// still counts, including failed gas estimates: an out-of-gas or insufficient-funds
/// estimate can come from one endpoint's gas cap or stale state, and estimates are never
/// retried on the next provider, so demotion is the only way off such an endpoint.
fn is_provider_failure(error: &HttpClientError) -> bool {
    !matches!(error, HttpClientError::JsonRpcError(e)
        if e.code == 3 || e.message.to_ascii_lowercase().contains("revert"))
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
            warn!(provider_host, method, "RPC rate limit exceeded");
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
            warn!(provider_host, method, error=%err, response_bytes=text.len(), "SerdeJson error in http provider");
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
                warn!(provider_host, method, code=e.code, error=%e.message, "Retryable JsonRpcError in http provider");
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
    #[tracing_test::traced_test]
    fn rate_limit_warning_identifies_the_request_without_the_response() {
        let error = rpc_error(429, "private response body");
        let result = categorize_client_response::<()>("rpc.example", "eth_call", Err(error));
        assert!(matches!(result, CategorizedResponse::RateLimitErr(_)));
        assert!(logs_contain("WARN"));
        assert!(logs_contain("rpc.example"));
        assert!(logs_contain("eth_call"));
        assert!(!logs_contain("private response body"));
    }

    #[test]
    fn reverts_are_not_provider_failures() {
        assert!(!is_provider_failure(&rpc_error(3, "execution reverted")));
        assert!(!is_provider_failure(&rpc_error(3, "execution error")));
        assert!(!is_provider_failure(&rpc_error(
            -32000,
            "execution reverted: x"
        )));
    }

    #[test]
    fn other_errors_are_provider_failures() {
        for message in [
            "the method eth_estimateGas does not exist/is not available",
            "header not found",
            "out of gas",
            "gas required exceeds allowance (30000000)",
            "insufficient funds for gas * price + value",
        ] {
            assert!(
                is_provider_failure(&rpc_error(-32000, message)),
                "{message}"
            );
        }
        assert!(is_provider_failure(&HttpClientError::SerdeJson {
            err: serde_json::from_str::<u8>("x").unwrap_err(),
            text: "<html>".to_owned(),
        }));
    }
}
