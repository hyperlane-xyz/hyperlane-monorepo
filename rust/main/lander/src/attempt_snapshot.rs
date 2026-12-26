//! Read-only locator export from historical EVM Lander database snapshots.

use std::path::Path;

use chrono::{DateTime, Utc};
use eyre::{ensure, Result, WrapErr};
use hyperlane_base::db::{HyperlaneRocksDB, DB};
use hyperlane_core::{HyperlaneDomain, HyperlaneDomainProtocol, H160, H256, H512};
use serde::Serialize;

use crate::{
    dispatcher::{PayloadDb, TransactionDb},
    transaction::{Transaction, VmSpecificTxData},
    PayloadUuid, TransactionStatus, TransactionUuid,
};

const MAX_ROWS: u32 = 1_000;

/// A bounded page of candidate locators and index gaps.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AttemptSnapshot {
    schema_version: u8,
    accounting_complete: bool,
    domain_name: String,
    domain_id: u32,
    first_index: u32,
    last_index: u32,
    highest_index: u32,
    snapshot_sequence: u64,
    rows: Vec<SnapshotRow>,
}

#[derive(Serialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
enum SnapshotRow {
    MissingIndex {
        index: u32,
    },
    MissingTransaction {
        index: u32,
        transaction_uuid: TransactionUuid,
    },
    Transaction {
        index: u32,
        transaction_uuid: TransactionUuid,
        candidate_hashes: Vec<H256>,
        precursor_signer: Option<H160>,
        precursor_chain_id: Option<u64>,
        stored_status: &'static str,
        submission_attempts: u32,
        created_at: DateTime<Utc>,
        last_submission_attempt: Option<DateTime<Utc>>,
        payloads: Vec<PayloadLocator>,
    },
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct PayloadLocator {
    payload_uuid: PayloadUuid,
    /// Relayer metadata is an ID candidate until bound to a canonical receipt.
    message_id_candidate: Option<H256>,
    payload_target: Option<H160>,
}

/// Reads an inclusive Lander transaction index range from a stopped or copied database.
/// The returned hashes must be independently reconciled with canonical receipts.
pub async fn read_attempt_snapshot(
    path: &Path,
    domain: &HyperlaneDomain,
    first_index: u32,
    last_index: u32,
) -> Result<AttemptSnapshot> {
    ensure!(
        HyperlaneDomainProtocol::from(domain) == HyperlaneDomainProtocol::Ethereum,
        "attempt snapshot export supports EVM databases"
    );
    ensure!(
        first_index > 0
            && last_index >= first_index
            && last_index.saturating_sub(first_index) < MAX_ROWS,
        "index range must contain between 1 and {MAX_ROWS} rows"
    );
    let source = DB::open_snapshot(path).wrap_err("open offline Lander snapshot")?;
    let snapshot_sequence = source.latest_sequence_number();
    let db = HyperlaneRocksDB::new(domain, source);
    let highest_index = db.retrieve_highest_transaction_index().await?;
    ensure!(
        last_index <= highest_index,
        "requested end index {last_index} exceeds snapshot index {highest_index} for {}",
        domain.name()
    );

    let mut rows = Vec::new();
    for index in first_index..=last_index {
        let Some(transaction_uuid) = db.retrieve_transaction_uuid_by_index(index).await? else {
            rows.push(SnapshotRow::MissingIndex { index });
            continue;
        };
        let Some(tx) = db.retrieve_transaction_by_uuid(&transaction_uuid).await? else {
            rows.push(SnapshotRow::MissingTransaction {
                index,
                transaction_uuid,
            });
            continue;
        };
        ensure!(
            tx.uuid == transaction_uuid
                && db
                    .retrieve_transaction_index_by_uuid(&transaction_uuid)
                    .await?
                    == Some(index),
            "inconsistent transaction identity at snapshot index {index}"
        );
        rows.push(transaction_row(&db, index, tx).await?);
    }

    Ok(AttemptSnapshot {
        schema_version: 1,
        accounting_complete: false,
        domain_name: domain.name().to_owned(),
        domain_id: domain.id(),
        first_index,
        last_index,
        highest_index,
        snapshot_sequence,
        rows,
    })
}

async fn transaction_row(
    db: &HyperlaneRocksDB,
    index: u32,
    tx: Transaction,
) -> Result<SnapshotRow> {
    let VmSpecificTxData::Evm(precursor) = tx.vm_specific_data else {
        eyre::bail!("non-EVM transaction in snapshot at index {index}");
    };
    let mut candidate_hashes = Vec::with_capacity(tx.tx_hashes.len());
    for stored_hash in tx.tx_hashes {
        let hash = H256::from(stored_hash);
        ensure!(
            !hash.is_zero() && H512::from(hash) == stored_hash,
            "invalid EVM transaction hash at snapshot index {index}"
        );
        candidate_hashes.push(hash);
    }

    let mut payloads = Vec::with_capacity(tx.payload_details.len());
    for details in tx.payload_details {
        let payload = db.retrieve_payload_by_uuid(&details.uuid).await?;
        let payload_target = if let Some(saved) = payload {
            let target = H160::from(saved.to);
            ensure!(
                saved.uuid() == &details.uuid && H256::from(target) == saved.to,
                "inconsistent EVM payload identity at snapshot index {index}"
            );
            Some(target)
        } else {
            None
        };
        let message_id_candidate = details
            .metadata
            .strip_prefix("0x")
            .filter(|hex| hex.len() == 64)
            .and_then(|hex| hex.parse().ok());
        payloads.push(PayloadLocator {
            payload_uuid: details.uuid,
            message_id_candidate,
            payload_target,
        });
    }

    let stored_status = match tx.status {
        TransactionStatus::PendingInclusion => "pendingInclusion",
        TransactionStatus::Mempool => "mempool",
        TransactionStatus::Included => "included",
        TransactionStatus::Finalized => "finalized",
        TransactionStatus::Dropped(_) => "dropped",
    };
    Ok(SnapshotRow::Transaction {
        index,
        transaction_uuid: tx.uuid,
        candidate_hashes,
        precursor_signer: precursor.tx.from().copied().map(Into::into),
        precursor_chain_id: precursor.tx.chain_id().map(|id| id.as_u64()),
        stored_status,
        submission_attempts: tx.submission_attempts,
        created_at: tx.creation_timestamp,
        last_submission_attempt: tx.last_submission_attempt,
        payloads,
    })
}

#[cfg(test)]
mod tests;
