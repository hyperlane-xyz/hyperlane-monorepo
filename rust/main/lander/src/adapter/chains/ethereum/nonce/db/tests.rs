use ethers_core::types::Address;

use hyperlane_core::U256;

use crate::tests::test_utils::tmp_dbs;
use crate::transaction::TransactionUuid;

use super::super::super::nonce::status::NonceStatus;
use super::ReorgedNonceRange;

#[tokio::test]
async fn test_nonce_db_finalized_and_upper() {
    let (_, _, nonce_db) = tmp_dbs();
    let signer = Address::random();
    let nonce = U256::from(42);

    // Initially, should be None
    assert_eq!(
        nonce_db
            .retrieve_finalized_nonce_by_signer_address(&signer)
            .await
            .unwrap(),
        None
    );
    nonce_db
        .store_finalized_nonce_by_signer_address(&signer, &nonce)
        .await
        .unwrap();
    assert_eq!(
        nonce_db
            .retrieve_finalized_nonce_by_signer_address(&signer)
            .await
            .unwrap(),
        Some(nonce)
    );

    assert_eq!(
        nonce_db
            .retrieve_upper_nonce_by_signer_address(&signer)
            .await
            .unwrap(),
        None
    );
    nonce_db
        .store_upper_nonce_by_signer_address(&signer, &nonce)
        .await
        .unwrap();
    assert_eq!(
        nonce_db
            .retrieve_upper_nonce_by_signer_address(&signer)
            .await
            .unwrap(),
        Some(nonce)
    );
}

#[tokio::test]
async fn test_nonce_db_clear_finalized_nonce() {
    let (_, _, nonce_db) = tmp_dbs();
    let signer = Address::random();
    nonce_db
        .store_finalized_nonce_by_signer_address(&signer, &U256::from(42))
        .await
        .unwrap();

    nonce_db
        .clear_finalized_nonce_by_signer_address(&signer)
        .await
        .unwrap();

    assert_eq!(
        nonce_db
            .retrieve_finalized_nonce_by_signer_address(&signer)
            .await
            .unwrap(),
        None
    );
}

#[tokio::test]
async fn test_nonce_db_reorged_range_round_trip_and_clear() {
    let (_, _, nonce_db) = tmp_dbs();
    let signer = Address::random();
    let range = ReorgedNonceRange {
        start: U256::from(7),
        end: U256::from(11),
    };

    nonce_db
        .store_reorged_nonce_range_by_signer_address(&signer, &range)
        .await
        .unwrap();
    assert_eq!(
        nonce_db
            .retrieve_reorged_nonce_range_by_signer_address(&signer)
            .await
            .unwrap(),
        Some(range)
    );

    nonce_db
        .clear_reorged_nonce_range_by_signer_address(&signer)
        .await
        .unwrap();
    assert_eq!(
        nonce_db
            .retrieve_reorged_nonce_range_by_signer_address(&signer)
            .await
            .unwrap(),
        None
    );
}

#[tokio::test]
async fn test_transaction_uuid_by_nonce_and_signer_address() {
    let (_, _, nonce_db) = tmp_dbs();
    let signer = Address::random();
    let nonce = U256::from(77);
    let tx_uuid = TransactionUuid::random();

    // Should be None initially
    assert_eq!(
        nonce_db
            .retrieve_transaction_uuid_by_nonce_and_signer_address(&nonce, &signer)
            .await
            .unwrap(),
        None
    );

    // Store and retrieve
    nonce_db
        .store_transaction_uuid_by_nonce_and_signer_address(&nonce, &signer, &tx_uuid)
        .await
        .unwrap();
    assert_eq!(
        nonce_db
            .retrieve_transaction_uuid_by_nonce_and_signer_address(&nonce, &signer)
            .await
            .unwrap(),
        Some(tx_uuid)
    );
}

// Optionally, test edge cases for overwriting and multiple keys
#[tokio::test]
async fn test_transaction_uuid_overwrite_and_multiple_keys() {
    let (_, _, nonce_db) = tmp_dbs();
    let signer1 = Address::random();
    let signer2 = Address::random();
    let nonce1 = U256::from(1);
    let nonce2 = U256::from(2);
    let tx_uuid1 = TransactionUuid::random();
    let tx_uuid2 = TransactionUuid::random();

    // Store for (nonce1, signer1)
    nonce_db
        .store_transaction_uuid_by_nonce_and_signer_address(&nonce1, &signer1, &tx_uuid1)
        .await
        .unwrap();
    // Overwrite for (nonce1, signer1)
    nonce_db
        .store_transaction_uuid_by_nonce_and_signer_address(&nonce1, &signer1, &tx_uuid2)
        .await
        .unwrap();
    // Store for (nonce2, signer2)
    nonce_db
        .store_transaction_uuid_by_nonce_and_signer_address(&nonce2, &signer2, &tx_uuid1)
        .await
        .unwrap();

    // Should get the overwritten value for (nonce1, signer1)
    assert_eq!(
        nonce_db
            .retrieve_transaction_uuid_by_nonce_and_signer_address(&nonce1, &signer1)
            .await
            .unwrap(),
        Some(tx_uuid2)
    );
    // Should get the correct value for (nonce2, signer2)
    assert_eq!(
        nonce_db
            .retrieve_transaction_uuid_by_nonce_and_signer_address(&nonce2, &signer2)
            .await
            .unwrap(),
        Some(tx_uuid1)
    );
}

#[tokio::test]
async fn test_clear_nonce_and_tx_links_clears_both_links_only_for_given_nonce_and_tx() {
    let (_, _, nonce_db) = tmp_dbs();
    let signer = Address::random();
    let nonce = U256::from(5);
    let tx_uuid = TransactionUuid::random();
    let other_nonce = U256::from(6);
    let other_tx_uuid = TransactionUuid::random();

    for (n, uuid) in [(&nonce, &tx_uuid), (&other_nonce, &other_tx_uuid)] {
        nonce_db
            .store_transaction_uuid_by_nonce_and_signer_address(n, &signer, uuid)
            .await
            .unwrap();
        nonce_db
            .store_nonce_by_transaction_uuid(&signer, uuid, n)
            .await
            .unwrap();
    }

    nonce_db
        .clear_nonce_and_tx_links(&nonce, &signer, &tx_uuid)
        .await
        .unwrap();

    // Both links of the given nonce and transaction are cleared.
    assert_eq!(
        nonce_db
            .retrieve_transaction_uuid_by_nonce_and_signer_address(&nonce, &signer)
            .await
            .unwrap(),
        Some(TransactionUuid::default())
    );
    assert_eq!(
        nonce_db
            .retrieve_nonce_by_transaction_uuid(&signer, &tx_uuid)
            .await
            .unwrap(),
        Some(U256::MAX)
    );

    // Links of another nonce and transaction are kept.
    assert_eq!(
        nonce_db
            .retrieve_transaction_uuid_by_nonce_and_signer_address(&other_nonce, &signer)
            .await
            .unwrap(),
        Some(other_tx_uuid.clone())
    );
    assert_eq!(
        nonce_db
            .retrieve_nonce_by_transaction_uuid(&signer, &other_tx_uuid)
            .await
            .unwrap(),
        Some(other_nonce)
    );
}
