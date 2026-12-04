use hyperlane_core::Checkpoint;

pub struct OnchainCheckpointClient {
    contract_address: String,
    chain_id: String,
}

impl OnchainCheckpointClient {
    pub fn new(contract_address: String, chain_id: String) -> Self {
        Self {
            contract_address,
            chain_id,
        }
    }

    pub async fn submit_checkpoint(
        &self,
        _checkpoint: Checkpoint,
    ) -> eyre::Result<()> {
        // Implementation to interact with the onchain contract and submit using chain signer
        Ok(())
    }
}