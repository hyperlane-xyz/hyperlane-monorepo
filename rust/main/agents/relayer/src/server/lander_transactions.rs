use std::{collections::HashMap, sync::Arc, time::Duration};

use axum::{
    extract::{Path, State},
    http::StatusCode,
    routing::{get, post},
    Json, Router,
};
use derive_new::new;
use serde::{Deserialize, Serialize};
use tracing::{info, warn};

use hyperlane_base::server::utils::{
    ServerErrorBody, ServerErrorResponse, ServerResult, ServerSuccessResponse,
};
use lander::{CommandEntrypoint, DropTransactionOutcome, Transaction, TransactionUuid};

/// Bounds the wait for the inclusion stage, which applies a few drops per scan and
/// only after startup recovery. The request is queued before the wait starts, so
/// one that times out is still applied and calling again reports its outcome.
const DROP_TRANSACTION_TIMEOUT: Duration = Duration::from_secs(60);

#[derive(Clone, new)]
pub struct ServerState {
    pub entrypoints: HashMap<u32, Arc<dyn CommandEntrypoint>>,
}

impl ServerState {
    pub fn router(self) -> Router {
        Router::new()
            .route(
                "/lander/transactions/{domain_id}/{tx_uuid}",
                get(get_transaction),
            )
            .route("/lander/drop_transaction", post(drop_transaction))
            .with_state(self)
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct DropTransactionRequest {
    pub domain_id: u32,
    pub tx_uuid: TransactionUuid,
}

#[derive(Clone, Debug, Deserialize)]
pub struct TransactionPath {
    pub domain_id: u32,
    pub tx_uuid: TransactionUuid,
}

fn error(status_code: StatusCode, message: String) -> ServerErrorResponse {
    ServerErrorResponse::new(status_code, ServerErrorBody { message })
}

fn entrypoint(
    state: &ServerState,
    domain_id: u32,
) -> Result<&Arc<dyn CommandEntrypoint>, ServerErrorResponse> {
    state.entrypoints.get(&domain_id).ok_or_else(|| {
        error(
            StatusCode::NOT_FOUND,
            format!("Domain {domain_id} does not exist"),
        )
    })
}

/// Read a Lander transaction exactly as persisted, to inspect it before acting on it.
async fn get_transaction(
    State(state): State<ServerState>,
    Path(TransactionPath { domain_id, tx_uuid }): Path<TransactionPath>,
) -> ServerResult<ServerSuccessResponse<Transaction>> {
    let tx = entrypoint(&state, domain_id)?
        .transaction(&tx_uuid)
        .await
        .map_err(|err| {
            warn!(domain_id, ?tx_uuid, ?err, "Failed to read transaction");
            error(
                StatusCode::INTERNAL_SERVER_ERROR,
                format!("Failed to read transaction {tx_uuid}: {err}"),
            )
        })?
        .ok_or_else(|| {
            error(
                StatusCode::NOT_FOUND,
                format!("Transaction {tx_uuid} does not exist"),
            )
        })?;
    Ok(ServerSuccessResponse::new(tx))
}

/// Drop a transaction that Lander is still trying to include, releasing its
/// payloads and nonce. Only transactions awaiting inclusion can be dropped.
async fn drop_transaction(
    State(state): State<ServerState>,
    Json(request): Json<DropTransactionRequest>,
) -> ServerResult<ServerSuccessResponse<()>> {
    let DropTransactionRequest { domain_id, tx_uuid } = request;
    let entrypoint = entrypoint(&state, domain_id)?;

    let outcome = tokio::time::timeout(
        DROP_TRANSACTION_TIMEOUT,
        entrypoint.drop_transaction(tx_uuid.clone()),
    )
    .await
    .map_err(|_| {
        warn!(domain_id, ?tx_uuid, "Timed out waiting for transaction drop");
        error(
            StatusCode::GATEWAY_TIMEOUT,
            format!(
                "Timed out waiting for the drop of transaction {tx_uuid}; it is still queued, call again to see the outcome"
            ),
        )
    })?
    .map_err(|err| {
        warn!(domain_id, ?tx_uuid, ?err, "Failed to drop transaction");
        error(
            StatusCode::INTERNAL_SERVER_ERROR,
            format!("Failed to drop transaction {tx_uuid}: {err}"),
        )
    })?;

    match outcome {
        DropTransactionOutcome::Dropped => {
            info!(
                domain_id,
                ?tx_uuid,
                "Dropped transaction on operator request"
            );
            Ok(ServerSuccessResponse::new(()))
        }
        DropTransactionOutcome::NotFound => Err(error(
            StatusCode::NOT_FOUND,
            format!("Transaction {tx_uuid} does not exist"),
        )),
        DropTransactionOutcome::NotDroppable(status) => Err(error(
            StatusCode::CONFLICT,
            format!("Transaction {tx_uuid} is not awaiting inclusion (status: {status:?})"),
        )),
        DropTransactionOutcome::PayloadDelivered => Err(error(
            StatusCode::CONFLICT,
            format!(
                "A payload of transaction {tx_uuid} is already delivered on chain; the transaction may have landed, so it was not dropped. If another transaction delivered it, restarting the relayer drops this one during recovery"
            ),
        )),
        DropTransactionOutcome::TooManyPendingRequests => Err(error(
            StatusCode::SERVICE_UNAVAILABLE,
            format!(
                "Too many drop requests are pending for domain {domain_id}; transaction {tx_uuid} was not queued, retry later"
            ),
        )),
    }
}

#[cfg(test)]
mod tests {
    use async_trait::async_trait;
    use axum::{body::Body, http::Request};
    use tower::ServiceExt;

    use lander::{AdaptsChainAction, LanderError, TransactionStatus};

    use super::*;

    const DOMAIN_ID: u32 = 1;

    type DropResult = Result<DropTransactionOutcome, LanderError>;
    type ReadResult = Result<Option<Transaction>, LanderError>;

    /// Answers drop requests with a fixed outcome (never answering when `None`) and
    /// transaction reads with a fixed result.
    struct StubEntrypoint {
        drop: Option<fn() -> DropResult>,
        read: fn() -> ReadResult,
    }

    impl StubEntrypoint {
        fn dropping(drop: Option<fn() -> DropResult>) -> Self {
            Self {
                drop,
                read: || Ok(None),
            }
        }

        fn reading(read: fn() -> ReadResult) -> Self {
            Self { drop: None, read }
        }
    }

    #[async_trait]
    impl CommandEntrypoint for StubEntrypoint {
        async fn execute_command(&self, _action: AdaptsChainAction) -> Result<(), LanderError> {
            unimplemented!()
        }

        async fn transaction(&self, _tx_uuid: &TransactionUuid) -> ReadResult {
            (self.read)()
        }

        async fn drop_transaction(&self, _tx_uuid: TransactionUuid) -> DropResult {
            match self.drop {
                Some(outcome) => outcome(),
                None => std::future::pending().await,
            }
        }
    }

    /// A transaction as Lander persists it.
    fn stored_transaction_json() -> serde_json::Value {
        serde_json::json!({
            "uuid": "12d77c66-2b1e-44a0-9a83-9d962d9fabe3",
            "tx_hashes": [],
            "vm_specific_data": "CosmWasm",
            "payload_details": [],
            "status": "Mempool",
            "submission_attempts": 63,
            "creation_timestamp": "2026-12-04T23:24:01Z",
            "last_submission_attempt": "2026-12-05T03:18:13Z",
            "last_status_check": "2026-12-05T03:18:13Z"
        })
    }

    fn stored_transaction() -> ReadResult {
        Ok(Some(
            serde_json::from_value(stored_transaction_json()).expect("transaction"),
        ))
    }

    async fn send(stub: StubEntrypoint, request: Request<Body>) -> (StatusCode, serde_json::Value) {
        let entrypoints =
            HashMap::from([(DOMAIN_ID, Arc::new(stub) as Arc<dyn CommandEntrypoint>)]);
        let response = ServerState::new(entrypoints)
            .router()
            .oneshot(request)
            .await
            .expect("response");
        let status = response.status();
        let bytes = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .expect("response body");
        // Extractor rejections answer in plain text.
        let body = serde_json::from_slice(&bytes)
            .unwrap_or_else(|_| String::from_utf8_lossy(&bytes).into_owned().into());
        (status, body)
    }

    async fn post_drop(stub: StubEntrypoint, domain_id: u32) -> (StatusCode, serde_json::Value) {
        let body = serde_json::to_vec(&DropTransactionRequest {
            domain_id,
            tx_uuid: TransactionUuid::random(),
        })
        .expect("request body");
        send(
            stub,
            Request::post("/lander/drop_transaction")
                .header("content-type", "application/json")
                .body(Body::from(body))
                .expect("request"),
        )
        .await
    }

    async fn get_tx(
        stub: StubEntrypoint,
        domain_id: u32,
        tx_uuid: &str,
    ) -> (StatusCode, serde_json::Value) {
        send(
            stub,
            Request::get(format!("/lander/transactions/{domain_id}/{tx_uuid}"))
                .body(Body::empty())
                .expect("request"),
        )
        .await
    }

    #[tokio::test]
    async fn stored_transaction_is_returned_as_persisted() {
        let (status, body) = get_tx(
            StubEntrypoint::reading(stored_transaction),
            DOMAIN_ID,
            "12d77c66-2b1e-44a0-9a83-9d962d9fabe3",
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body, stored_transaction_json());
    }

    #[tokio::test]
    async fn missing_stored_transaction_returns_not_found() {
        let (status, _) = get_tx(
            StubEntrypoint::reading(|| Ok(None)),
            DOMAIN_ID,
            &TransactionUuid::random().to_string(),
        )
        .await;
        assert_eq!(status, StatusCode::NOT_FOUND);
    }

    #[tokio::test]
    async fn transaction_read_from_unknown_domain_returns_not_found() {
        let (status, _) = get_tx(
            StubEntrypoint::reading(stored_transaction),
            DOMAIN_ID + 1,
            &TransactionUuid::random().to_string(),
        )
        .await;
        assert_eq!(status, StatusCode::NOT_FOUND);
    }

    #[tokio::test]
    async fn malformed_transaction_uuid_returns_bad_request() {
        let (status, _) = get_tx(
            StubEntrypoint::reading(stored_transaction),
            DOMAIN_ID,
            "not-a-uuid",
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
    }

    #[tokio::test]
    async fn failed_transaction_read_returns_internal_server_error() {
        let (status, _) = get_tx(
            StubEntrypoint::reading(|| Err(LanderError::ChannelClosed)),
            DOMAIN_ID,
            &TransactionUuid::random().to_string(),
        )
        .await;
        assert_eq!(status, StatusCode::INTERNAL_SERVER_ERROR);
    }

    #[tokio::test]
    async fn dropped_transaction_returns_ok() {
        let (status, _) = post_drop(
            StubEntrypoint::dropping(Some(|| Ok(DropTransactionOutcome::Dropped))),
            DOMAIN_ID,
        )
        .await;
        assert_eq!(status, StatusCode::OK);
    }

    #[tokio::test]
    async fn unknown_transaction_returns_not_found() {
        let (status, _) = post_drop(
            StubEntrypoint::dropping(Some(|| Ok(DropTransactionOutcome::NotFound))),
            DOMAIN_ID,
        )
        .await;
        assert_eq!(status, StatusCode::NOT_FOUND);
    }

    #[tokio::test]
    async fn unknown_domain_returns_not_found() {
        let (status, body) = post_drop(
            StubEntrypoint::dropping(Some(|| Ok(DropTransactionOutcome::Dropped))),
            DOMAIN_ID + 1,
        )
        .await;
        assert_eq!(status, StatusCode::NOT_FOUND);
        assert_eq!(
            body["message"],
            format!("Domain {} does not exist", DOMAIN_ID + 1)
        );
    }

    #[tokio::test]
    async fn transaction_not_awaiting_inclusion_returns_conflict() {
        let (status, body) = post_drop(
            StubEntrypoint::dropping(Some(|| {
                Ok(DropTransactionOutcome::NotDroppable(
                    TransactionStatus::Finalized,
                ))
            })),
            DOMAIN_ID,
        )
        .await;
        assert_eq!(status, StatusCode::CONFLICT);
        assert!(body["message"]
            .as_str()
            .expect("message")
            .contains("Finalized"));
    }

    #[tokio::test]
    async fn delivered_payload_returns_conflict() {
        let (status, body) = post_drop(
            StubEntrypoint::dropping(Some(|| Ok(DropTransactionOutcome::PayloadDelivered))),
            DOMAIN_ID,
        )
        .await;
        assert_eq!(status, StatusCode::CONFLICT);
        assert!(body["message"]
            .as_str()
            .expect("message")
            .contains("already delivered"));
    }

    #[tokio::test]
    async fn full_drop_queue_returns_service_unavailable() {
        let (status, body) = post_drop(
            StubEntrypoint::dropping(Some(|| Ok(DropTransactionOutcome::TooManyPendingRequests))),
            DOMAIN_ID,
        )
        .await;
        assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
        assert!(body["message"]
            .as_str()
            .expect("message")
            .contains("was not queued"));
    }

    #[tokio::test]
    async fn dispatcher_error_returns_internal_server_error() {
        let (status, _) = post_drop(
            StubEntrypoint::dropping(Some(|| Err(LanderError::ChannelClosed))),
            DOMAIN_ID,
        )
        .await;
        assert_eq!(status, StatusCode::INTERNAL_SERVER_ERROR);
    }

    #[tokio::test(start_paused = true)]
    async fn unanswered_request_returns_gateway_timeout() {
        let (status, _) = post_drop(StubEntrypoint::dropping(None), DOMAIN_ID).await;
        assert_eq!(status, StatusCode::GATEWAY_TIMEOUT);
    }
}
