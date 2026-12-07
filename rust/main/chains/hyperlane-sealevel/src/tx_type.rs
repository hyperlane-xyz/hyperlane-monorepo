//! Transaction type abstraction for Sealevel chains.
//!
//! Some SVM chains (e.g., Solaxy) only support legacy transactions,
//! while Solana uses v1 with inline accounts.

use serde::{Deserialize, Serialize};
use solana_sdk::{
    hash::Hash,
    message::VersionedMessage,
    signature::Signature,
    transaction::{Transaction, VersionedTransaction},
};

/// Transaction type that can be either legacy or versioned.
///
/// - `Legacy`: Used for chains without ALT support (e.g., Eclipse)
/// - `Versioned`: v0 transactions with lookup tables
/// - `V1`: Solana transactions with inline resource budgets
#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum SealevelTxType {
    /// Legacy transaction format, compatible with all SVM chains.
    Legacy(Transaction),
    /// Versioned transaction format with ALT support, only for chains that support it.
    Versioned(VersionedTransaction),
    /// Solana v1 with inline resource budgets and account addresses.
    V1(solana_transaction_v1::versioned::VersionedTransaction),
}

impl SealevelTxType {
    /// Get the first signature from the transaction.
    pub fn signature(&self) -> Option<&Signature> {
        match self {
            SealevelTxType::Legacy(tx) => tx.signatures.first(),
            SealevelTxType::Versioned(tx) => tx.signatures.first(),
            SealevelTxType::V1(tx) => tx.signatures.first(),
        }
    }

    /// Get the recent blockhash from the transaction.
    pub fn blockhash(&self) -> Hash {
        match self {
            SealevelTxType::Legacy(tx) => tx.message.recent_blockhash,
            SealevelTxType::V1(tx) => tx.message.recent_blockhash().to_bytes().into(),
            SealevelTxType::Versioned(tx) => match &tx.message {
                VersionedMessage::Legacy(msg) => msg.recent_blockhash,
                VersionedMessage::V0(msg) => msg.recent_blockhash,
            },
        }
    }

    /// Canonical signed transaction bytes used by RPCs and fee oracles.
    pub fn wire_bytes(&self) -> hyperlane_core::ChainResult<Vec<u8>> {
        use hyperlane_core::ChainCommunicationError;
        match self {
            SealevelTxType::Legacy(tx) => {
                bincode::serialize(tx).map_err(ChainCommunicationError::from_other)
            }
            SealevelTxType::Versioned(tx) => {
                bincode::serialize(tx).map_err(ChainCommunicationError::from_other)
            }
            SealevelTxType::V1(tx) => {
                wincode::serialize(tx).map_err(ChainCommunicationError::from_other)
            }
        }
    }

    /// Check if this is a legacy transaction.
    pub fn is_legacy(&self) -> bool {
        matches!(self, SealevelTxType::Legacy(_))
    }

    /// Check if this is a versioned transaction.
    pub fn is_versioned(&self) -> bool {
        !self.is_legacy()
    }
}

impl From<Transaction> for SealevelTxType {
    fn from(tx: Transaction) -> Self {
        SealevelTxType::Legacy(tx)
    }
}

impl From<VersionedTransaction> for SealevelTxType {
    fn from(tx: VersionedTransaction) -> Self {
        SealevelTxType::Versioned(tx)
    }
}
