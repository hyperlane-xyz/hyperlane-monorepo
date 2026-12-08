use std::sync::Arc;

use hyperlane_base::CheckpointStorage;
use hyperlane_core::Checkpoint;

use crate::config::ValidatorConfig;
use crate::onchain_checkpoint_client::OnchainCheckpointClient;

pub struct CheckpointSyncer {
    storage: Arc<dyn CheckpointStorage>,
    config: ValidatorConfig,
    onchain_client: Arc<OnchainCheckpointClient>,
}

impl CheckpointSyncer {
    pub async fn submit_checkpoint(&self, checkpoint: Checkpoint) -> eyre::Result<()> {
        let url = self.config.checkpoint_storage_url.as_str();
        if url.starts_with("onchain://") {
            self.onchain_client
                .submit_checkpoint(checkpoint)
                .await?;
            Ok(())
        } else {
            self.storage.write_checkpoint(checkpoint).await?;
            Ok(())
        }
    }
}