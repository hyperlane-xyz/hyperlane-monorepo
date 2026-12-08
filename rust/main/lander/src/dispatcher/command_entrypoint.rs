use async_trait::async_trait;

use crate::{
    dispatcher::DropTransactionOutcome, transaction::Transaction, AdaptsChainAction,
    DispatcherEntrypoint, LanderError, TransactionUuid,
};

#[async_trait]
pub trait CommandEntrypoint: Sync + Send {
    async fn execute_command(&self, action: AdaptsChainAction) -> Result<(), LanderError>;

    /// Read a transaction as persisted in the database, if it exists.
    async fn transaction(
        &self,
        tx_uuid: &TransactionUuid,
    ) -> Result<Option<Transaction>, LanderError>;

    /// Drop a transaction awaiting inclusion, releasing its payloads and nonce.
    /// The request is queued before this first awaits, and the inclusion stage
    /// applies it even if the caller stops waiting.
    async fn drop_transaction(
        &self,
        tx_uuid: TransactionUuid,
    ) -> Result<DropTransactionOutcome, LanderError>;
}

#[async_trait]
impl CommandEntrypoint for DispatcherEntrypoint {
    async fn execute_command(&self, action: AdaptsChainAction) -> Result<(), LanderError> {
        self.inner.adapter.run_command(action).await
    }

    async fn transaction(
        &self,
        tx_uuid: &TransactionUuid,
    ) -> Result<Option<Transaction>, LanderError> {
        Ok(self
            .inner
            .tx_db
            .retrieve_transaction_by_uuid(tx_uuid)
            .await?)
    }

    async fn drop_transaction(
        &self,
        tx_uuid: TransactionUuid,
    ) -> Result<DropTransactionOutcome, LanderError> {
        // Queue before waiting on anything else: the inclusion stage holds the request
        // until recovery completes, so a caller that times out has still queued it.
        let Some(response) = self.inner.request_tx_drop(tx_uuid).await else {
            return Ok(DropTransactionOutcome::TooManyPendingRequests);
        };
        response.await.map_err(|_| LanderError::ChannelClosed)?
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use crate::{
        dispatcher::{DispatcherMetrics, DispatcherState},
        tests::test_utils::{create_random_txs_and_store_them, tmp_dbs, MockAdapter},
        TransactionStatus,
    };

    use super::*;

    fn entrypoint() -> (DispatcherEntrypoint, DispatcherState) {
        let (payload_db, tx_db, _) = tmp_dbs();
        let state = DispatcherState::new(
            payload_db,
            tx_db,
            Arc::new(MockAdapter::new()),
            DispatcherMetrics::dummy_instance(),
            "test".to_string(),
        );
        (DispatcherEntrypoint::from_inner(state.clone()), state)
    }

    #[tokio::test]
    async fn transaction_is_read_as_persisted() {
        let (entrypoint, state) = entrypoint();
        let txs = create_random_txs_and_store_them(
            1,
            &state.payload_db,
            &state.tx_db,
            TransactionStatus::Mempool,
        )
        .await;

        let stored = entrypoint.transaction(&txs[0].uuid).await.unwrap();

        assert_eq!(stored, Some(txs[0].clone()));
    }

    #[tokio::test]
    async fn missing_transaction_reads_as_none() {
        let (entrypoint, _) = entrypoint();

        let stored = entrypoint
            .transaction(&TransactionUuid::random())
            .await
            .unwrap();

        assert_eq!(stored, None);
    }
}
