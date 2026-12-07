use std::io::{Read, Write};

use async_trait::async_trait;
use ethers_core::types::Address;
use futures_util::{FutureExt, StreamExt};

use hyperlane_base::db::{DbResult, HyperlaneRocksDB};
use hyperlane_core::{Decode, Encode, HyperlaneProtocolError, U256};

use crate::transaction::TransactionUuid;

use super::super::nonce::status::NonceStatus;

const FINALIZED_NONCE_BY_SIGNER_ADDRESS_STORAGE_PREFIX: &str = "finalized_nonce_by_signer_address_";
const FINALIZED_NONCE_PRESENT_BY_SIGNER_ADDRESS_STORAGE_PREFIX: &str =
    "finalized_nonce_present_by_signer_address_";
const UPPER_NONCE_BY_SIGNER_ADDRESS_STORAGE_PREFIX: &str = "upper_nonce_by_signer_address_";
const REORGED_NONCE_RANGE_BY_SIGNER_ADDRESS_STORAGE_PREFIX: &str =
    "reorged_nonce_range_by_signer_address_";
const TRANSACTION_UUID_BY_NONCE_AND_SIGNER_ADDRESS_STORAGE_PREFIX: &str =
    "transaction_uuid_by_nonce_and_signer_address_";
const EVM_NONCE_BY_TRANSACTION_UUID_PREFIX: &str = "evm_nonce_by_transaction_uuid_";

/// Inclusive range of nonces whose finalized transactions may have been reorged.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct ReorgedNonceRange {
    pub(crate) start: U256,
    pub(crate) end: U256,
}

struct StoredReorgedNonceRange(Option<ReorgedNonceRange>);

impl Encode for StoredReorgedNonceRange {
    fn write_to<W>(&self, writer: &mut W) -> std::io::Result<usize>
    where
        W: Write,
    {
        let mut written = self.0.is_some().write_to(writer)?;
        if let Some(range) = self.0 {
            written = written.saturating_add(range.start.write_to(writer)?);
            written = written.saturating_add(range.end.write_to(writer)?);
        }
        Ok(written)
    }
}

impl Decode for StoredReorgedNonceRange {
    fn read_from<R>(reader: &mut R) -> Result<Self, HyperlaneProtocolError>
    where
        R: Read,
    {
        let range = if bool::read_from(reader)? {
            Some(ReorgedNonceRange {
                start: U256::read_from(reader)?,
                end: U256::read_from(reader)?,
            })
        } else {
            None
        };
        Ok(Self(range))
    }
}

#[async_trait]
pub trait NonceDb: Send + Sync {
    async fn retrieve_finalized_nonce_by_signer_address(
        &self,
        signer_address: &Address,
    ) -> DbResult<Option<U256>>;

    async fn store_finalized_nonce_by_signer_address(
        &self,
        signer_address: &Address,
        nonce: &U256,
    ) -> DbResult<()>;

    async fn clear_finalized_nonce_by_signer_address(
        &self,
        signer_address: &Address,
    ) -> DbResult<()>;

    async fn retrieve_upper_nonce_by_signer_address(
        &self,
        signer_address: &Address,
    ) -> DbResult<Option<U256>>;

    async fn store_upper_nonce_by_signer_address(
        &self,
        signer_address: &Address,
        nonce: &U256,
    ) -> DbResult<()>;

    async fn retrieve_reorged_nonce_range_by_signer_address(
        &self,
        signer_address: &Address,
    ) -> DbResult<Option<ReorgedNonceRange>>;

    async fn store_reorged_nonce_range_by_signer_address(
        &self,
        signer_address: &Address,
        range: &ReorgedNonceRange,
    ) -> DbResult<()>;

    async fn clear_reorged_nonce_range_by_signer_address(
        &self,
        signer_address: &Address,
    ) -> DbResult<()>;

    async fn retrieve_transaction_uuid_by_nonce_and_signer_address(
        &self,
        nonce: &U256,
        signer_address: &Address,
    ) -> DbResult<Option<TransactionUuid>>;

    async fn store_transaction_uuid_by_nonce_and_signer_address(
        &self,
        nonce: &U256,
        signer_address: &Address,
        tx_uuid: &TransactionUuid,
    ) -> DbResult<()>;

    async fn retrieve_nonce_by_transaction_uuid(
        &self,
        signer_address: &Address,
        tx_uuid: &TransactionUuid,
    ) -> DbResult<Option<U256>>;

    async fn store_nonce_by_transaction_uuid(
        &self,
        signer_address: &Address,
        tx_uuid: &TransactionUuid,
        nonce: &U256,
    ) -> DbResult<()>;

    /// Clears, in one atomic write, the transaction tracked for the nonce
    /// (set to the default uuid) and the nonce tracked for the transaction
    /// (set to `U256::MAX`), so that neither link is cleared without the other.
    async fn clear_nonce_and_tx_links(
        &self,
        nonce: &U256,
        signer_address: &Address,
        tx_uuid: &TransactionUuid,
    ) -> DbResult<()>;
}

#[async_trait]
impl NonceDb for HyperlaneRocksDB {
    async fn retrieve_finalized_nonce_by_signer_address(
        &self,
        signer_address: &Address,
    ) -> DbResult<Option<U256>> {
        let present: Option<bool> = self.retrieve_value_by_key(
            FINALIZED_NONCE_PRESENT_BY_SIGNER_ADDRESS_STORAGE_PREFIX,
            &SignerAddress(*signer_address),
        )?;
        if present == Some(false) {
            return Ok(None);
        }
        self.retrieve_value_by_key(
            FINALIZED_NONCE_BY_SIGNER_ADDRESS_STORAGE_PREFIX,
            &SignerAddress(*signer_address),
        )
    }

    async fn store_finalized_nonce_by_signer_address(
        &self,
        signer_address: &Address,
        nonce: &U256,
    ) -> DbResult<()> {
        self.store_value_by_key(
            FINALIZED_NONCE_BY_SIGNER_ADDRESS_STORAGE_PREFIX,
            &SignerAddress(*signer_address),
            nonce,
        )?;
        self.store_value_by_key(
            FINALIZED_NONCE_PRESENT_BY_SIGNER_ADDRESS_STORAGE_PREFIX,
            &SignerAddress(*signer_address),
            &true,
        )
    }

    async fn clear_finalized_nonce_by_signer_address(
        &self,
        signer_address: &Address,
    ) -> DbResult<()> {
        self.store_value_by_key(
            FINALIZED_NONCE_PRESENT_BY_SIGNER_ADDRESS_STORAGE_PREFIX,
            &SignerAddress(*signer_address),
            &false,
        )
    }

    async fn retrieve_upper_nonce_by_signer_address(
        &self,
        signer_address: &Address,
    ) -> DbResult<Option<U256>> {
        self.retrieve_value_by_key(
            UPPER_NONCE_BY_SIGNER_ADDRESS_STORAGE_PREFIX,
            &SignerAddress(*signer_address),
        )
    }

    async fn store_upper_nonce_by_signer_address(
        &self,
        signer_address: &Address,
        nonce: &U256,
    ) -> DbResult<()> {
        self.store_value_by_key(
            UPPER_NONCE_BY_SIGNER_ADDRESS_STORAGE_PREFIX,
            &SignerAddress(*signer_address),
            nonce,
        )
    }

    async fn retrieve_reorged_nonce_range_by_signer_address(
        &self,
        signer_address: &Address,
    ) -> DbResult<Option<ReorgedNonceRange>> {
        let stored: Option<StoredReorgedNonceRange> = self.retrieve_value_by_key(
            REORGED_NONCE_RANGE_BY_SIGNER_ADDRESS_STORAGE_PREFIX,
            &SignerAddress(*signer_address),
        )?;
        Ok(stored.and_then(|stored| stored.0))
    }

    async fn store_reorged_nonce_range_by_signer_address(
        &self,
        signer_address: &Address,
        range: &ReorgedNonceRange,
    ) -> DbResult<()> {
        self.store_value_by_key(
            REORGED_NONCE_RANGE_BY_SIGNER_ADDRESS_STORAGE_PREFIX,
            &SignerAddress(*signer_address),
            &StoredReorgedNonceRange(Some(*range)),
        )
    }

    async fn clear_reorged_nonce_range_by_signer_address(
        &self,
        signer_address: &Address,
    ) -> DbResult<()> {
        self.store_value_by_key(
            REORGED_NONCE_RANGE_BY_SIGNER_ADDRESS_STORAGE_PREFIX,
            &SignerAddress(*signer_address),
            &StoredReorgedNonceRange(None),
        )
    }

    async fn retrieve_transaction_uuid_by_nonce_and_signer_address(
        &self,
        nonce: &U256,
        signer_address: &Address,
    ) -> DbResult<Option<TransactionUuid>> {
        self.retrieve_value_by_key(
            TRANSACTION_UUID_BY_NONCE_AND_SIGNER_ADDRESS_STORAGE_PREFIX,
            &NonceAndSignerAddress(*nonce, *signer_address),
        )
    }

    async fn store_transaction_uuid_by_nonce_and_signer_address(
        &self,
        nonce: &U256,
        signer_address: &Address,
        tx_uuid: &TransactionUuid,
    ) -> DbResult<()> {
        self.store_value_by_key(
            TRANSACTION_UUID_BY_NONCE_AND_SIGNER_ADDRESS_STORAGE_PREFIX,
            &NonceAndSignerAddress(*nonce, *signer_address),
            tx_uuid,
        )
    }

    async fn retrieve_nonce_by_transaction_uuid(
        &self,
        signer_address: &Address,
        tx_uuid: &TransactionUuid,
    ) -> DbResult<Option<U256>> {
        self.retrieve_value_by_key(
            EVM_NONCE_BY_TRANSACTION_UUID_PREFIX,
            &SignerAddressAndTransactionUuid(*signer_address, tx_uuid.clone()),
        )
    }

    async fn store_nonce_by_transaction_uuid(
        &self,
        signer_address: &Address,
        tx_uuid: &TransactionUuid,
        nonce: &U256,
    ) -> DbResult<()> {
        self.store_value_by_key(
            EVM_NONCE_BY_TRANSACTION_UUID_PREFIX,
            &SignerAddressAndTransactionUuid(*signer_address, tx_uuid.clone()),
            nonce,
        )
    }

    async fn clear_nonce_and_tx_links(
        &self,
        nonce: &U256,
        signer_address: &Address,
        tx_uuid: &TransactionUuid,
    ) -> DbResult<()> {
        let mut batch = self.batch();
        batch.store_keyed_encodable(
            TRANSACTION_UUID_BY_NONCE_AND_SIGNER_ADDRESS_STORAGE_PREFIX,
            &NonceAndSignerAddress(*nonce, *signer_address),
            &TransactionUuid::default(),
        );
        batch.store_keyed_encodable(
            EVM_NONCE_BY_TRANSACTION_UUID_PREFIX,
            &SignerAddressAndTransactionUuid(*signer_address, tx_uuid.clone()),
            &U256::MAX,
        );
        batch.commit()
    }
}

struct SignerAddress(Address);

impl Encode for SignerAddress {
    fn write_to<W>(&self, writer: &mut W) -> std::io::Result<usize>
    where
        W: Write,
    {
        let address = self.0;
        writer.write(&address.0)
    }
}

struct NonceAndSignerAddress(U256, Address);

impl Encode for NonceAndSignerAddress {
    fn write_to<W>(&self, writer: &mut W) -> std::io::Result<usize>
    where
        W: Write,
    {
        let (nonce, address) = (self.0, SignerAddress(self.1));

        let mut written = nonce.write_to(writer)?;
        written = written.saturating_add(address.write_to(writer)?);
        Ok(written)
    }
}

struct SignerAddressAndTransactionUuid(Address, TransactionUuid);
impl Encode for SignerAddressAndTransactionUuid {
    fn write_to<W>(&self, writer: &mut W) -> std::io::Result<usize>
    where
        W: Write,
    {
        let (address, tx_uuid) = (SignerAddress(self.0), &self.1);

        let mut written = address.write_to(writer)?;
        written = written.saturating_add(tx_uuid.write_to(writer)?);
        Ok(written)
    }
}

#[cfg(test)]
mod tests;
