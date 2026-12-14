use std::sync::Arc;
use std::time::Duration;

use ethers::signers::Signer;
use ethers_core::types::Address;
use tracing::{debug, info};

use hyperlane_base::db::HyperlaneRocksDB;
use hyperlane_base::settings::{ChainConf, SignerConf};
use hyperlane_core::U256;
use hyperlane_ethereum::{EthereumReorgPeriod, EvmProviderForLander, Signers};

use crate::dispatcher::TransactionDb;
use crate::transaction::{Transaction, TransactionUuid};
use crate::{LanderError, TransactionStatus};

use super::super::metrics::EthereumAdapterMetrics;
use super::super::transaction::Precursor;
use super::db::NonceDb;
use super::state::{NonceAction, NonceManagerState};
use super::status::NonceStatus;
use super::updater::NonceUpdater;

pub struct NonceManager {
    pub address: Address,
    pub state: Arc<NonceManagerState>,
    pub nonce_updater: NonceUpdater,
}

impl NonceManager {
    pub async fn new(
        chain_conf: &ChainConf,
        db: Arc<HyperlaneRocksDB>,
        provider: Arc<dyn EvmProviderForLander>,
        metrics: EthereumAdapterMetrics,
    ) -> eyre::Result<Self> {
        let address = Self::address(chain_conf).await?;
        let reorg_period = EthereumReorgPeriod::try_from(&chain_conf.reorg_period)?;
        let block_time = chain_conf.estimated_block_time;

        let nonce_db = db.clone() as Arc<dyn NonceDb>;
        let tx_db = db.clone() as Arc<dyn TransactionDb>;
        let state = Arc::new(NonceManagerState::new(nonce_db, tx_db, address, metrics));

        let nonce_updater = NonceUpdater::new(
            address,
            reorg_period,
            block_time,
            provider.clone(),
            state.clone(),
        );

        let manager = Self {
            address,
            state,
            nonce_updater,
        };

        Ok(manager)
    }

    #[cfg(test)]
    pub(crate) async fn calculate_next_nonce(
        &self,
        tx: &Transaction,
    ) -> eyre::Result<U256, LanderError> {
        self.calculate_next_nonce_with_assignment(tx)
            .await
            .map(|(nonce, _)| nonce)
    }

    /// Returns the nonce to use for the transaction, and whether this call
    /// newly assigned it to the transaction.
    pub(crate) async fn calculate_next_nonce_with_assignment(
        &self,
        tx: &Transaction,
    ) -> eyre::Result<(U256, bool), LanderError> {
        let tx_uuid = tx.uuid.clone();
        let precursor = tx.precursor();

        let from = *precursor.tx.from().ok_or(LanderError::TxSubmissionError(
            "Transaction missing address".to_string(),
        ))?;

        if from != self.address {
            return Err(LanderError::TxSubmissionError(
                "Transaction from address does not match nonce manager address".to_string(),
            ));
        }

        self.nonce_updater
            .update_boundaries()
            .await
            .map_err(|e| eyre::eyre!("Failed to update boundary nonces: {}", e))?;

        let nonce_action = self
            .state
            .validate_assigned_nonce(tx)
            .await
            .map_err(|e| eyre::eyre!("Failed to validate assigned nonce: {}", e))?;

        debug!(tx_uuid = tx.uuid.to_string(), ?nonce_action, "nonce action");

        match nonce_action {
            NonceAction::Assign { nonce } => Ok((nonce, false)),
            NonceAction::AssignNext { old_nonce } => {
                let next_nonce = self
                    .state
                    .assign_next_nonce(&tx_uuid, &old_nonce)
                    .await
                    .map_err(|e| {
                        eyre::eyre!(
                            "Failed to assign next nonce for transaction {}: {}",
                            tx_uuid,
                            e
                        )
                    })?;
                Ok((next_nonce, true))
            }
        }
    }

    /// Releases the nonce tracked for the transaction, so another transaction
    /// can use it. Only for a nonce that was never signed for the transaction.
    pub(crate) async fn release_nonce(&self, tx_uuid: &TransactionUuid) -> Result<(), LanderError> {
        Ok(self.state.release_nonce(tx_uuid).await?)
    }

    async fn address(chain_conf: &ChainConf) -> eyre::Result<Address> {
        let signer_conf = chain_conf
            .signer
            .as_ref()
            .ok_or_else(|| eyre::eyre!("Signer configuration is missing"))?;
        let signer: Signers = signer_conf.build().await?;
        let address = signer.address();
        Ok(address)
    }
}

#[cfg(test)]
mod tests;
