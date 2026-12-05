use async_trait::async_trait;

use crate::{
    dispatcher::DropTransactionOutcome, AdaptsChainAction, DispatcherEntrypoint, LanderError,
    TransactionUuid,
};

#[async_trait]
pub trait CommandEntrypoint: Sync + Send {
    async fn execute_command(&self, action: AdaptsChainAction) -> Result<(), LanderError>;

    /// Drop a transaction awaiting inclusion, releasing its payloads and nonce.
    /// The drop is applied by the inclusion stage even if the caller stops waiting.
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

    async fn drop_transaction(
        &self,
        tx_uuid: TransactionUuid,
    ) -> Result<DropTransactionOutcome, LanderError> {
        // Recovery loads pending transactions into the inclusion pool. Before it
        // completes, a pending transaction would be reported as not droppable.
        self.inner.wait_for_recovery().await;
        self.inner
            .request_tx_drop(tx_uuid)
            .await
            .await
            .map_err(|_| LanderError::ChannelClosed)?
    }
}
