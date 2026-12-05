use hyperlane_core::{KnownHyperlaneDomain, U256};

use crate::{
    adapter::chains::{ethereum::tests::dummy_evm_function, EthereumTxPrecursor},
    FullPayload, TransactionDropReason,
};

use super::*;

#[tokio::test]
async fn exports_retained_candidates_and_gaps_from_an_offline_db() {
    let temp = tempfile::tempdir().unwrap();
    let domain = KnownHyperlaneDomain::Ethereum.into();
    let db = HyperlaneRocksDB::new(&domain, DB::from_path(temp.path()).unwrap());
    let message_id = H256::from_low_u64_be(42);
    let to = H160::from_low_u64_be(11);
    let payload = FullPayload::new(
        PayloadUuid::random(),
        format!("{message_id:?}"),
        vec![0xde, 0xad, 0xbe, 0xef],
        U256::zero(),
        None,
        to.into(),
    );
    db.store_payload_by_uuid(&payload).await.unwrap();
    let mut missing_payload = payload.details.clone();
    missing_payload.uuid = PayloadUuid::random();
    missing_payload.metadata = "private metadata that must not appear".to_owned();
    let mut tx = Transaction::new(
        EthereumTxPrecursor::new(Default::default(), dummy_evm_function()),
        vec![payload.details, missing_payload],
    );
    let first_hash = H256::from_low_u64_be(101);
    let replacement_hash = H256::from_low_u64_be(102);
    tx.tx_hashes = vec![first_hash.into(), replacement_hash.into()];
    tx.status = TransactionStatus::Dropped(TransactionDropReason::Other("private reason".into()));
    db.store_transaction_by_uuid(&tx).await.unwrap();
    db.store_transaction_uuid_by_index(3, &TransactionUuid::random())
        .await
        .unwrap();
    db.store_highest_transaction_index(3).await.unwrap();
    drop(db);

    let report = read_attempt_snapshot(temp.path(), &domain, 1, 3)
        .await
        .unwrap();
    let json = serde_json::to_value(report).unwrap();
    assert_eq!(json["accountingComplete"], false);
    assert_eq!(json["highestIndex"], 3);
    let row = &json["rows"][0];
    assert_eq!(row["storedStatus"], "dropped");
    assert_eq!(
        row["candidateHashes"],
        serde_json::json!([first_hash, replacement_hash])
    );
    assert_eq!(
        row["payloads"][0]["messageIdCandidate"],
        serde_json::json!(message_id)
    );
    assert_eq!(row["payloads"][0]["payloadTarget"], serde_json::json!(to));
    assert!(row["payloads"][1]["messageIdCandidate"].is_null());
    assert!(row["payloads"][1]["payloadTarget"].is_null());
    assert_eq!(json["rows"][1]["kind"], "missingIndex");
    assert_eq!(json["rows"][2]["kind"], "missingTransaction");
    assert!(!json.to_string().contains("private"));
    assert!(!json.to_string().contains("deadbeef"));
    assert!(read_attempt_snapshot(temp.path(), &domain, 1, 4)
        .await
        .is_err());
}
