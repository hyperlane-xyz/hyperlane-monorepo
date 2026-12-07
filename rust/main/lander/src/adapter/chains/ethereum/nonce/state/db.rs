use hyperlane_core::U256;

use crate::transaction::{Transaction, TransactionUuid};

use super::super::error::NonceResult;
use super::NonceManagerState;

impl NonceManagerState {
    pub(super) async fn get_boundary_nonces(&self) -> NonceResult<(Option<U256>, U256)> {
        let finalized_nonce = self.get_finalized_nonce().await?;
        let upper_nonce = self.get_upper_nonce().await?;
        Ok((finalized_nonce, upper_nonce))
    }

    pub async fn get_tracked_tx(
        &self,
        tx_uuid: &TransactionUuid,
    ) -> NonceResult<Option<Transaction>> {
        let tx = self.tx_db.retrieve_transaction_by_uuid(tx_uuid).await?;
        Ok(tx)
    }

    pub(super) async fn clear_tracked_tx_uuid(&self, nonce: &U256) -> NonceResult<()> {
        self.nonce_db
            .store_transaction_uuid_by_nonce_and_signer_address(
                nonce,
                &self.address,
                &TransactionUuid::default(),
            )
            .await?;

        Ok(())
    }

    pub(super) async fn set_tracked_tx_uuid(
        &self,
        nonce: &U256,
        tx_uuid: &TransactionUuid,
    ) -> NonceResult<()> {
        self.nonce_db
            .store_transaction_uuid_by_nonce_and_signer_address(nonce, &self.address, tx_uuid)
            .await?;
        self.nonce_db
            .store_nonce_by_transaction_uuid(&self.address, tx_uuid, nonce)
            .await?;

        Ok(())
    }

    pub async fn get_tracked_tx_uuid(&self, nonce: &U256) -> NonceResult<TransactionUuid> {
        let tx_uuid = self
            .nonce_db
            .retrieve_transaction_uuid_by_nonce_and_signer_address(nonce, &self.address)
            .await?
            .unwrap_or_default();

        Ok(tx_uuid)
    }

    pub(super) async fn set_finalized_nonce(&self, nonce: &U256) -> NonceResult<()> {
        self.nonce_db
            .store_finalized_nonce_by_signer_address(&self.address, nonce)
            .await?;

        Ok(())
    }

    pub async fn get_finalized_nonce(&self) -> NonceResult<Option<U256>> {
        let finalized_nonce = self
            .nonce_db
            .retrieve_finalized_nonce_by_signer_address(&self.address)
            .await?;

        Ok(finalized_nonce)
    }

    pub(super) async fn set_upper_nonce(&self, nonce: &U256) -> NonceResult<()> {
        self.nonce_db
            .store_upper_nonce_by_signer_address(&self.address, nonce)
            .await?;

        Ok(())
    }

    pub(super) async fn get_upper_nonce(&self) -> NonceResult<U256> {
        let nonce = self
            .nonce_db
            .retrieve_upper_nonce_by_signer_address(&self.address)
            .await?
            .unwrap_or_default();

        Ok(nonce)
    }

    pub(super) async fn get_tx_nonce(&self, uuid: &TransactionUuid) -> NonceResult<Option<U256>> {
        let nonce = self
            .nonce_db
            .retrieve_nonce_by_transaction_uuid(&self.address, uuid)
            .await?;
        Ok(nonce)
    }

    pub(super) async fn clear_tracked_tx_nonce(&self, uuid: &TransactionUuid) -> NonceResult<()> {
        self.nonce_db
            .store_nonce_by_transaction_uuid(&self.address, uuid, &U256::MAX)
            .await?;

        Ok(())
    }

    /// Clears both the transaction tracked for the nonce and the nonce tracked
    /// for the transaction in a single atomic write.
    pub(super) async fn clear_nonce_and_tx_links(
        &self,
        nonce: &U256,
        uuid: &TransactionUuid,
    ) -> NonceResult<()> {
        self.nonce_db
            .clear_nonce_and_tx_links(nonce, &self.address, uuid)
            .await?;

        Ok(())
    }
}

#[cfg(test)]
impl NonceManagerState {
    pub(crate) async fn set_finalized_nonce_test(&self, nonce: &U256) -> NonceResult<()> {
        self.set_finalized_nonce(nonce).await
    }

    pub(crate) async fn get_finalized_nonce_test(&self) -> NonceResult<Option<U256>> {
        self.get_finalized_nonce().await
    }

    pub(crate) async fn set_upper_nonce_test(&self, nonce: &U256) -> NonceResult<()> {
        self.set_upper_nonce(nonce).await
    }

    pub(crate) async fn get_upper_nonce_test(&self) -> NonceResult<U256> {
        self.get_upper_nonce().await
    }

    pub(crate) async fn set_tracked_tx_uuid_test(
        &self,
        nonce: &U256,
        tx_uuid: &TransactionUuid,
    ) -> NonceResult<()> {
        self.set_tracked_tx_uuid(nonce, tx_uuid).await
    }
}

#[cfg(test)]
mod tests;
