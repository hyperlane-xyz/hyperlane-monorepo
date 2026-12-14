use std::sync::Arc;

use ethers_core::types::Address;

use hyperlane_core::U256;

use crate::tests::test_utils::tmp_dbs;
use crate::transaction::{DropReason, Transaction, TransactionStatus, TransactionUuid};

use super::super::super::super::super::EthereumAdapterMetrics;
use super::super::super::super::tests::dummy_tx;
use super::super::NonceManagerState;

fn create_tx(uuid: TransactionUuid, status: TransactionStatus) -> Transaction {
    dummy_tx(uuid, status, None, None)
}

#[tokio::test]
async fn test_assign_next_nonce_and_keep_old_linkage() {
    let (_, tx_db, nonce_db) = tmp_dbs();
    let address = Address::random();
    let metrics = EthereumAdapterMetrics::dummy_instance();
    let state = Arc::new(NonceManagerState::new(nonce_db, tx_db, address, metrics));

    let other_tx_uuid = TransactionUuid::random();

    // Assign nonce and build linkage for other tx
    let nonce = state
        .assign_next_nonce(&other_tx_uuid, &None)
        .await
        .unwrap();
    let other_tx = create_tx(other_tx_uuid.clone(), TransactionStatus::PendingInclusion);
    state
        .tx_db
        .store_transaction_by_uuid(&other_tx)
        .await
        .unwrap();

    let tx_uuid = TransactionUuid::random();
    // Now assign a new nonce to a new tx but with an old nonce of the other tx
    let new_nonce = state
        .assign_next_nonce(&tx_uuid, &Some(nonce))
        .await
        .unwrap();

    let tracked_tx_uuid = state.get_tracked_tx_uuid(&nonce).await.unwrap();
    let tracked_nonce = state.get_tx_nonce(&other_tx_uuid).await.unwrap();
    // Assert that linkage of the old tx id & nonce was not removed
    assert_eq!(tracked_tx_uuid, other_tx_uuid);
    assert_eq!(tracked_nonce, Some(nonce));
    assert_eq!(nonce + 1, new_nonce);
}

#[tokio::test]
async fn test_assign_next_nonce_no_previous_nonce() {
    let (_, tx_db, nonce_db) = tmp_dbs();
    let address = Address::random();
    let metrics = EthereumAdapterMetrics::dummy_instance();
    let state = Arc::new(NonceManagerState::new(nonce_db, tx_db, address, metrics));

    let tx_uuid = TransactionUuid::random();

    // No previous nonce assigned, should assign 0
    let assigned = state.assign_next_nonce(&tx_uuid, &None).await.unwrap();
    assert_eq!(assigned, U256::zero());
    // Should be tracked
    let tracked = state.get_tracked_tx_uuid(&U256::zero()).await.unwrap();
    assert_eq!(tracked, tx_uuid);
}

#[tokio::test]
async fn test_assign_next_nonce_with_previous_nonce_clears_tracked() {
    let (_, tx_db, nonce_db) = tmp_dbs();
    let address = Address::random();
    let metrics = EthereumAdapterMetrics::dummy_instance();
    let state = Arc::new(NonceManagerState::new(nonce_db, tx_db, address, metrics));

    let tx_uuid = TransactionUuid::random();
    let prev_nonce = U256::from(5);

    // Set tracked for previous nonce
    state
        .set_tracked_tx_uuid(&prev_nonce, &tx_uuid)
        .await
        .unwrap();

    // Assign next nonce with previous nonce set
    let assigned = state
        .assign_next_nonce(&tx_uuid, &Some(prev_nonce))
        .await
        .unwrap();
    // Should clear previous and assign new
    assert_ne!(assigned, prev_nonce);
    let tracked_prev = state.get_tracked_tx_uuid(&prev_nonce).await.unwrap();
    assert_eq!(tracked_prev, TransactionUuid::default());
}

#[tokio::test]
async fn test_assign_next_nonce_extends_upper_nonce() {
    let (_, tx_db, nonce_db) = tmp_dbs();
    let address = Address::random();
    let metrics = EthereumAdapterMetrics::dummy_instance();
    let state = Arc::new(NonceManagerState::new(nonce_db, tx_db, address, metrics));

    let tx_uuid = TransactionUuid::random();

    // Set finalized and upper nonce
    state.set_finalized_nonce(&U256::from(0)).await.unwrap();
    state.set_upper_nonce(&U256::from(1)).await.unwrap();

    // Add tracked nonces and transactions for all nonces in [0, upper_nonce)
    let upper_nonce = U256::from(1);
    for i in 0..upper_nonce.as_u64() {
        let nonce = U256::from(i);
        let uuid = TransactionUuid::random();
        state.set_tracked_tx_uuid(&nonce, &uuid).await.unwrap();
        let tx = create_tx(uuid, TransactionStatus::PendingInclusion);
        state.tx_db.store_transaction_by_uuid(&tx).await.unwrap();
    }

    // All nonces taken, so next should be upper (1), and upper should be incremented to 2
    let assigned = state.assign_next_nonce(&tx_uuid, &None).await.unwrap();
    assert_eq!(assigned, U256::from(1));
    let upper = state.get_upper_nonce().await.unwrap();
    assert_eq!(upper, U256::from(2));
}

#[tokio::test]
async fn test_assign_next_nonce_reuses_freed_nonce() {
    let (_, tx_db, nonce_db) = tmp_dbs();
    let address = Address::random();
    let metrics = EthereumAdapterMetrics::dummy_instance();
    let state = Arc::new(NonceManagerState::new(nonce_db, tx_db, address, metrics));

    let tx_uuid = TransactionUuid::random();

    // Set finalized and upper nonce
    state.set_finalized_nonce(&U256::from(0)).await.unwrap();
    state.set_upper_nonce(&U256::from(3)).await.unwrap();

    // 0: tracked (Taken), 1: tracked (Freed), 2: tracked (Taken)
    let uuid0 = TransactionUuid::random();
    let uuid1 = TransactionUuid::random();
    let uuid2 = TransactionUuid::random();

    state
        .set_tracked_tx_uuid(&U256::from(0), &uuid0)
        .await
        .unwrap();
    let tx0 = create_tx(uuid0, TransactionStatus::PendingInclusion);
    state.tx_db.store_transaction_by_uuid(&tx0).await.unwrap();

    state
        .set_tracked_tx_uuid(&U256::from(1), &uuid1)
        .await
        .unwrap();
    let tx1 = create_tx(
        uuid1,
        TransactionStatus::Dropped(DropReason::DroppedByChain),
    );
    state.tx_db.store_transaction_by_uuid(&tx1).await.unwrap();

    state
        .set_tracked_tx_uuid(&U256::from(2), &uuid2)
        .await
        .unwrap();
    let tx2 = create_tx(uuid2, TransactionStatus::PendingInclusion);
    state.tx_db.store_transaction_by_uuid(&tx2).await.unwrap();

    // Should assign 1 (the Freed nonce)
    let assigned = state.assign_next_nonce(&tx_uuid, &None).await.unwrap();
    assert_eq!(assigned, U256::from(1));
}

#[tokio::test]
async fn test_assign_next_nonce_gap_in_tracked_nonces() {
    let (_, tx_db, nonce_db) = tmp_dbs();
    let address = Address::random();
    let metrics = EthereumAdapterMetrics::dummy_instance();
    let state = Arc::new(NonceManagerState::new(nonce_db, tx_db, address, metrics));

    let tx_uuid = TransactionUuid::random();

    // Set finalized and upper nonce
    state.set_finalized_nonce(&U256::from(0)).await.unwrap();
    state.set_upper_nonce(&U256::from(4)).await.unwrap();

    // 0: tracked (Taken), 2: tracked (Taken), 1 and 3 not tracked
    let uuid0 = TransactionUuid::random();
    let uuid2 = TransactionUuid::random();

    state
        .set_tracked_tx_uuid(&U256::from(0), &uuid0)
        .await
        .unwrap();
    let tx0 = create_tx(uuid0, TransactionStatus::PendingInclusion);
    state.tx_db.store_transaction_by_uuid(&tx0).await.unwrap();

    state
        .set_tracked_tx_uuid(&U256::from(2), &uuid2)
        .await
        .unwrap();
    let tx2 = create_tx(uuid2, TransactionStatus::PendingInclusion);
    state.tx_db.store_transaction_by_uuid(&tx2).await.unwrap();

    // Should assign 1 (first not tracked)
    let assigned = state.assign_next_nonce(&tx_uuid, &None).await.unwrap();
    assert_eq!(assigned, U256::from(1));
}

#[tokio::test]
async fn test_assign_next_nonce_non_existing_tracked_tx() {
    let (_, tx_db, nonce_db) = tmp_dbs();
    let address = Address::random();
    let metrics = EthereumAdapterMetrics::dummy_instance();
    let state = Arc::new(NonceManagerState::new(nonce_db, tx_db, address, metrics));

    let tx_uuid = TransactionUuid::random();

    // Set finalized and upper nonce
    state.set_finalized_nonce(&U256::from(0)).await.unwrap();
    state.set_upper_nonce(&U256::from(2)).await.unwrap();

    // 0: tracked, but transaction does not exist
    let uuid = TransactionUuid::random();
    state
        .set_tracked_tx_uuid(&U256::from(0), &uuid)
        .await
        .unwrap();
    // Do not store transaction for uuid

    // Should assign 1 (since tracked tx does not exist, should break and assign current)
    let assigned = state.assign_next_nonce(&tx_uuid, &None).await.unwrap();
    assert_eq!(assigned, U256::from(1));
}

#[tokio::test]
async fn test_assign_next_nonce_all_taken_extends_upper() {
    let (_, tx_db, nonce_db) = tmp_dbs();
    let address = Address::random();
    let metrics = EthereumAdapterMetrics::dummy_instance();
    let state = Arc::new(NonceManagerState::new(nonce_db, tx_db, address, metrics));

    let tx_uuid = TransactionUuid::random();

    // Set finalized and upper nonce
    state.set_finalized_nonce(&U256::from(0)).await.unwrap();
    state.set_upper_nonce(&U256::from(3)).await.unwrap();

    // 0: tracked (Taken), 1: tracked (Taken), 2: tracked (Taken)
    for i in 0..3 {
        let uuid = TransactionUuid::random();
        state
            .set_tracked_tx_uuid(&U256::from(i), &uuid)
            .await
            .unwrap();
        let tx = create_tx(uuid, TransactionStatus::PendingInclusion);
        state.tx_db.store_transaction_by_uuid(&tx).await.unwrap();
    }

    // Should assign 3 (upper), and upper should be incremented to 4
    let assigned = state.assign_next_nonce(&tx_uuid, &None).await.unwrap();
    assert_eq!(assigned, U256::from(3));
    let upper = state.get_upper_nonce().await.unwrap();
    assert_eq!(upper, U256::from(4));
}

/// Assigns the next nonce to a new pending transaction stored in the database.
async fn assign_to_pending_tx(state: &NonceManagerState) -> (TransactionUuid, U256) {
    let uuid = TransactionUuid::random();
    let nonce = state.assign_next_nonce(&uuid, &None).await.unwrap();
    let tx = create_tx(uuid.clone(), TransactionStatus::PendingInclusion);
    state.tx_db.store_transaction_by_uuid(&tx).await.unwrap();
    (uuid, nonce)
}

#[tokio::test]
async fn test_release_nonce_clears_both_links_and_frees_nonce() {
    let (_, tx_db, nonce_db) = tmp_dbs();
    let address = Address::random();
    let metrics = EthereumAdapterMetrics::dummy_instance();
    let state = Arc::new(NonceManagerState::new(nonce_db, tx_db, address, metrics));
    state.set_finalized_nonce(&U256::from(0)).await.unwrap();
    state.set_upper_nonce(&U256::from(1)).await.unwrap();

    let (released_uuid, nonce) = assign_to_pending_tx(&state).await;
    assert_eq!(nonce, U256::from(1));
    let (held_uuid, held_nonce) = assign_to_pending_tx(&state).await;
    assert_eq!(held_nonce, U256::from(2));

    state.release_nonce(&released_uuid).await.unwrap();

    assert_eq!(
        state.get_tracked_tx_uuid(&nonce).await.unwrap(),
        TransactionUuid::default()
    );
    assert_eq!(
        state.get_tx_nonce(&released_uuid).await.unwrap(),
        Some(U256::MAX)
    );
    // Other links are kept.
    assert_eq!(
        state.get_tracked_tx_uuid(&held_nonce).await.unwrap(),
        held_uuid
    );
    assert_eq!(
        state.get_tx_nonce(&held_uuid).await.unwrap(),
        Some(held_nonce)
    );

    // The released nonce is the next one assigned, then assignment continues
    // above the held nonce.
    let (_, reused) = assign_to_pending_tx(&state).await;
    assert_eq!(reused, nonce);
    let (_, next) = assign_to_pending_tx(&state).await;
    assert_eq!(next, U256::from(3));
}

#[tokio::test]
async fn test_release_nonce_then_boundary_update_reassigns_released_nonce() {
    let (_, tx_db, nonce_db) = tmp_dbs();
    let address = Address::random();
    let metrics = EthereumAdapterMetrics::dummy_instance();
    let state = Arc::new(NonceManagerState::new(nonce_db, tx_db, address, metrics));
    state.update_boundary_nonces(&U256::from(0)).await.unwrap();

    // The released nonce is the highest assigned one: the boundary update
    // lowers the upper nonce to it.
    let (released_uuid, nonce) = assign_to_pending_tx(&state).await;
    assert_eq!(nonce, U256::from(1));
    state.release_nonce(&released_uuid).await.unwrap();
    state.update_boundary_nonces(&U256::from(0)).await.unwrap();
    assert_eq!(state.get_upper_nonce().await.unwrap(), nonce);
    let (_, reused) = assign_to_pending_tx(&state).await;
    assert_eq!(reused, nonce);
    assert_eq!(state.get_upper_nonce().await.unwrap(), U256::from(2));

    // The released nonce is below a held one: the upper nonce is kept.
    let (released_uuid, nonce) = assign_to_pending_tx(&state).await;
    assert_eq!(nonce, U256::from(2));
    let (_, held_nonce) = assign_to_pending_tx(&state).await;
    assert_eq!(held_nonce, U256::from(3));
    state.release_nonce(&released_uuid).await.unwrap();
    state.update_boundary_nonces(&U256::from(0)).await.unwrap();
    assert_eq!(state.get_upper_nonce().await.unwrap(), U256::from(4));
    let (_, reused) = assign_to_pending_tx(&state).await;
    assert_eq!(reused, nonce);
    let (_, next) = assign_to_pending_tx(&state).await;
    assert_eq!(next, U256::from(4));
}

#[tokio::test]
async fn test_release_nonce_without_tracked_nonce_is_noop() {
    let (_, tx_db, nonce_db) = tmp_dbs();
    let address = Address::random();
    let metrics = EthereumAdapterMetrics::dummy_instance();
    let state = Arc::new(NonceManagerState::new(nonce_db, tx_db, address, metrics));
    state.set_finalized_nonce(&U256::from(0)).await.unwrap();
    state.set_upper_nonce(&U256::from(1)).await.unwrap();
    let (held_uuid, held_nonce) = assign_to_pending_tx(&state).await;

    // Never assigned.
    let untracked_uuid = TransactionUuid::random();
    state.release_nonce(&untracked_uuid).await.unwrap();
    assert_eq!(state.get_tx_nonce(&untracked_uuid).await.unwrap(), None);

    // Already released.
    let (released_uuid, released_nonce) = assign_to_pending_tx(&state).await;
    state.release_nonce(&released_uuid).await.unwrap();
    state.release_nonce(&released_uuid).await.unwrap();
    assert_eq!(
        state.get_tx_nonce(&released_uuid).await.unwrap(),
        Some(U256::MAX)
    );
    assert_eq!(
        state.get_tracked_tx_uuid(&released_nonce).await.unwrap(),
        TransactionUuid::default()
    );

    assert_eq!(
        state.get_tracked_tx_uuid(&held_nonce).await.unwrap(),
        held_uuid
    );
    assert_eq!(
        state.get_tx_nonce(&held_uuid).await.unwrap(),
        Some(held_nonce)
    );
}

#[tokio::test]
async fn test_release_nonce_keeps_nonce_tracked_by_another_tx() {
    let (_, tx_db, nonce_db) = tmp_dbs();
    let address = Address::random();
    let metrics = EthereumAdapterMetrics::dummy_instance();
    let state = Arc::new(NonceManagerState::new(nonce_db, tx_db, address, metrics));
    state.set_finalized_nonce(&U256::from(0)).await.unwrap();
    state.set_upper_nonce(&U256::from(1)).await.unwrap();

    // The first transaction still records the nonce, but it is now tracked by
    // another transaction.
    let (stale_uuid, nonce) = assign_to_pending_tx(&state).await;
    let owner_uuid = TransactionUuid::random();
    state
        .set_tracked_tx_uuid(&nonce, &owner_uuid)
        .await
        .unwrap();
    let owner = create_tx(owner_uuid.clone(), TransactionStatus::PendingInclusion);
    state.tx_db.store_transaction_by_uuid(&owner).await.unwrap();

    state.release_nonce(&stale_uuid).await.unwrap();

    assert_eq!(state.get_tracked_tx_uuid(&nonce).await.unwrap(), owner_uuid);
    assert_eq!(state.get_tx_nonce(&owner_uuid).await.unwrap(), Some(nonce));
    // The calling transaction's own link to the nonce is left as it was.
    assert_eq!(state.get_tx_nonce(&stale_uuid).await.unwrap(), Some(nonce));
    let (_, next) = assign_to_pending_tx(&state).await;
    assert_ne!(next, nonce);
}
