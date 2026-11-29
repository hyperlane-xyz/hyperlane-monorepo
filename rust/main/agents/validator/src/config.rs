#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct ValidatorConfig {
    pub chain_id: String,
    pub mailbox_address: String,
    pub checkpoint_storage_url: String,
    pub onchain_contract_address: String,
    // ... other fields
}

impl ValidatorConfig {
    pub fn new(
        chain_id: String,
        mailbox_address: String,
        checkpoint_storage_url: String,
        onchain_contract_address: String,
        // ... other parameters
    ) -> Self {
        Self {
            chain_id,
            mailbox_address,
            checkpoint_storage_url,
            onchain_contract_address,
            // ... other fields
        }
    }