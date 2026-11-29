use std::sync::Arc;

use hyperlane::checkpoint::CheckpointStorage;
use hyperlane::config::ValidatorConfig;
use hyperlane::types::Checkpoint;
use hyperlane::contract_clients::OnchainCheckpointClient;

pub struct CheckpointSyncer {
    storage: Arc<dyn CheckpointStorage>,
    config: ValidatorConfig,
    onchain_client: Arc<OnchainCheckpointClient>,
}

impl CheckpointSyncer {
    pub async fn submit_checkpoint(&self, checkpoint: Checkpoint) -> Result<(), anyhow::Error> {
        match self.config.checkpoint_storage_url.as_str() {
            "onchain://chainName/contractAddress" => {
                self.onchain_client
                    .submit_checkpoint(checkpoint)
                    .await
            }
            _ => self.storage.write_checkpoint(checkpoint).await,
        }
    }
}