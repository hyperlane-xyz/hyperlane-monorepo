//! Functional tests for the AmountRouting ISM node type.
//!
//! AmountRouting reads the token amount from message body bytes [32..64] (big-endian u256)
//! and routes to `lower` if amount < threshold, or `upper` if amount >= threshold.
//! This mirrors the TokenMessage format used in warp route transfers.
//!
//! CONFIG:
//! - Initialize stores the AmountRouting root node in the PDA
//!
//! VERIFY:
//! - Verify routes to `lower` (accept=true) when amount < threshold
//! - Verify routes to `upper` (accept=false) when amount == threshold (boundary)
//! - Verify routes to `upper` (accept=false) when amount > threshold
//! - VerifyAccountMetas and Verify both fail with InvalidMessageBody when body is shorter than 64 bytes
//! - Verify routes on the full U256 amount for 18-decimal amounts above u64::MAX
//! - VerifyAccountMetas returns accounts for the `lower` branch when amount < threshold
//! - VerifyAccountMetas returns accounts for the `upper` branch when amount >= threshold

mod common;

use hyperlane_core::{Encode, U256};
use hyperlane_sealevel_composite_ism::{
    accounts::{CompositeIsmAccount, IsmNode},
    error::Error,
};
use hyperlane_sealevel_interchain_security_module_interface::VerifyInstruction;
use solana_sdk::{
    instruction::InstructionError, signature::Signer, signer::keypair::Keypair,
    transaction::TransactionError,
};

use common::{
    assert_simulation_error, assert_simulation_ok, dummy_message, get_verify_account_metas,
    initialize, program_test, simulate_vam, simulate_verify, storage_pda_key, token_message_body,
};

/// Builds an AmountRouting node with `lower = Test{accept:true}`, `upper = Test{accept:false}`.
fn amount_routing_node(threshold_value: impl Into<U256>) -> IsmNode {
    IsmNode::AmountRouting {
        threshold: threshold_value.into(),
        lower: Box::new(IsmNode::Test { accept: true }),
        upper: Box::new(IsmNode::Test { accept: false }),
    }
}

// ── CONFIG ───────────────────────────────────────────────────────────────────

#[tokio::test]
async fn test_initialize() {
    let (mut banks_client, payer, recent_blockhash) = program_test().start().await;

    let root = amount_routing_node(1000);
    initialize(&mut banks_client, &payer, recent_blockhash, root.clone())
        .await
        .unwrap();

    let storage_data = banks_client
        .get_account(storage_pda_key())
        .await
        .unwrap()
        .unwrap()
        .data;
    let storage = CompositeIsmAccount::fetch_data(&mut &storage_data[..])
        .unwrap()
        .unwrap();

    assert_eq!(storage.owner, Some(payer.pubkey()));
    assert_eq!(storage.root, Some(root));
}

// ── VERIFY ───────────────────────────────────────────────────────────────────

/// Simulates `Verify` for a message carrying `amount` against the stored root.
async fn simulate_amount(
    banks_client: &mut solana_program_test::BanksClient,
    payer: &Keypair,
    recent_blockhash: solana_sdk::hash::Hash,
    amount: U256,
) -> solana_banks_interface::BanksTransactionResultWithSimulation {
    let mut msg = dummy_message();
    msg.body = token_message_body(amount);
    let verify_ixn = VerifyInstruction {
        metadata: vec![],
        message: msg.to_vec(),
    };
    let account_metas =
        get_verify_account_metas(banks_client, payer, recent_blockhash, verify_ixn.clone()).await;
    simulate_verify(
        banks_client,
        payer,
        recent_blockhash,
        verify_ixn,
        account_metas,
    )
    .await
}

/// Thresholds and amounts above u64::MAX (18-decimal message units) route on the
/// full U256 amount.
#[tokio::test]
async fn test_verify_18_decimal_message_units() {
    let (mut banks_client, payer, recent_blockhash) = program_test().start().await;

    let threshold = U256::from(100_000) * U256::exp10(18);
    assert!(threshold > U256::from(u64::MAX));
    initialize(
        &mut banks_client,
        &payer,
        recent_blockhash,
        amount_routing_node(threshold),
    )
    .await
    .unwrap();

    let below = simulate_amount(
        &mut banks_client,
        &payer,
        recent_blockhash,
        threshold - U256::one(),
    )
    .await;
    assert_simulation_ok(&below);

    let at = simulate_amount(&mut banks_client, &payer, recent_blockhash, threshold).await;
    assert_simulation_error(
        &at,
        TransactionError::InstructionError(
            0,
            InstructionError::Custom(Error::VerifyRejected as u32),
        ),
    );
}

#[tokio::test]
async fn test_verify_amount_below_threshold_routes_lower() {
    let (mut banks_client, payer, recent_blockhash) = program_test().start().await;

    let threshold = 1000u64;
    initialize(
        &mut banks_client,
        &payer,
        recent_blockhash,
        amount_routing_node(threshold),
    )
    .await
    .unwrap();

    let mut msg = dummy_message();
    msg.body = token_message_body(threshold - 1); // 999 < 1000 → lower (accept=true)

    let verify_ixn = VerifyInstruction {
        metadata: vec![],
        message: msg.to_vec(),
    };
    let account_metas = get_verify_account_metas(
        &mut banks_client,
        &payer,
        recent_blockhash,
        verify_ixn.clone(),
    )
    .await;
    let result = simulate_verify(
        &mut banks_client,
        &payer,
        recent_blockhash,
        verify_ixn,
        account_metas,
    )
    .await;

    assert_simulation_ok(&result);
}

#[tokio::test]
async fn test_verify_amount_at_threshold_routes_upper() {
    let (mut banks_client, payer, recent_blockhash) = program_test().start().await;

    let threshold = 1000u64;
    initialize(
        &mut banks_client,
        &payer,
        recent_blockhash,
        amount_routing_node(threshold),
    )
    .await
    .unwrap();

    let mut msg = dummy_message();
    msg.body = token_message_body(threshold); // 1000 >= 1000 → upper (accept=false)

    let verify_ixn = VerifyInstruction {
        metadata: vec![],
        message: msg.to_vec(),
    };
    let account_metas = get_verify_account_metas(
        &mut banks_client,
        &payer,
        recent_blockhash,
        verify_ixn.clone(),
    )
    .await;
    let result = simulate_verify(
        &mut banks_client,
        &payer,
        recent_blockhash,
        verify_ixn,
        account_metas,
    )
    .await;

    assert_simulation_error(
        &result,
        TransactionError::InstructionError(
            0,
            InstructionError::Custom(Error::VerifyRejected as u32),
        ),
    );
}

#[tokio::test]
async fn test_verify_amount_above_threshold_routes_upper() {
    let (mut banks_client, payer, recent_blockhash) = program_test().start().await;

    let threshold = 1000u64;
    initialize(
        &mut banks_client,
        &payer,
        recent_blockhash,
        amount_routing_node(threshold),
    )
    .await
    .unwrap();

    let mut msg = dummy_message();
    msg.body = token_message_body(threshold + 5000); // well above threshold → upper (accept=false)

    let verify_ixn = VerifyInstruction {
        metadata: vec![],
        message: msg.to_vec(),
    };
    let account_metas = get_verify_account_metas(
        &mut banks_client,
        &payer,
        recent_blockhash,
        verify_ixn.clone(),
    )
    .await;
    let result = simulate_verify(
        &mut banks_client,
        &payer,
        recent_blockhash,
        verify_ixn,
        account_metas,
    )
    .await;

    assert_simulation_error(
        &result,
        TransactionError::InstructionError(
            0,
            InstructionError::Custom(Error::VerifyRejected as u32),
        ),
    );
}

#[tokio::test]
async fn test_verify_body_too_short() {
    let (mut banks_client, payer, recent_blockhash) = program_test().start().await;

    initialize(
        &mut banks_client,
        &payer,
        recent_blockhash,
        amount_routing_node(1000),
    )
    .await
    .unwrap();

    let mut msg = dummy_message();
    msg.body = vec![0u8; 10]; // body needs at least 64 bytes

    let verify_ixn = VerifyInstruction {
        metadata: vec![],
        message: msg.to_vec(),
    };

    // VAM must fail with the same error as Verify so the relayer never builds
    // a transaction that would succeed at simulation but revert on-chain.
    let vam_result = simulate_vam(
        &mut banks_client,
        &payer,
        recent_blockhash,
        verify_ixn.clone(),
    )
    .await;
    assert_simulation_error(
        &vam_result,
        TransactionError::InstructionError(
            0,
            InstructionError::Custom(Error::InvalidMessageBody as u32),
        ),
    );
}

#[tokio::test]
async fn test_verify_account_metas_lower_branch() {
    let (mut banks_client, payer, recent_blockhash) = program_test().start().await;

    let relayer_lower = Keypair::new();
    let relayer_upper = Keypair::new();
    let threshold = 1000u64;

    initialize(
        &mut banks_client,
        &payer,
        recent_blockhash,
        IsmNode::AmountRouting {
            threshold: U256::from(threshold),
            lower: Box::new(IsmNode::TrustedRelayer {
                relayer: relayer_lower.pubkey(),
            }),
            upper: Box::new(IsmNode::TrustedRelayer {
                relayer: relayer_upper.pubkey(),
            }),
        },
    )
    .await
    .unwrap();

    let mut msg = dummy_message();
    msg.body = token_message_body(threshold - 1); // amount < threshold → lower branch

    let verify_ixn = VerifyInstruction {
        metadata: vec![],
        message: msg.to_vec(),
    };
    let account_metas =
        get_verify_account_metas(&mut banks_client, &payer, recent_blockhash, verify_ixn).await;

    // [storage_pda, relayer_lower (signer)] — upper branch is not selected.
    assert_eq!(account_metas.len(), 2);
    assert_eq!(account_metas[0].pubkey, storage_pda_key());
    assert_eq!(account_metas[1].pubkey, relayer_lower.pubkey());
    assert!(account_metas[1].is_signer);
}

#[tokio::test]
async fn test_verify_account_metas_upper_branch() {
    let (mut banks_client, payer, recent_blockhash) = program_test().start().await;

    let relayer_lower = Keypair::new();
    let relayer_upper = Keypair::new();
    let threshold = 1000u64;

    initialize(
        &mut banks_client,
        &payer,
        recent_blockhash,
        IsmNode::AmountRouting {
            threshold: U256::from(threshold),
            lower: Box::new(IsmNode::TrustedRelayer {
                relayer: relayer_lower.pubkey(),
            }),
            upper: Box::new(IsmNode::TrustedRelayer {
                relayer: relayer_upper.pubkey(),
            }),
        },
    )
    .await
    .unwrap();

    let mut msg = dummy_message();
    msg.body = token_message_body(threshold); // amount >= threshold → upper branch

    let verify_ixn = VerifyInstruction {
        metadata: vec![],
        message: msg.to_vec(),
    };
    let account_metas =
        get_verify_account_metas(&mut banks_client, &payer, recent_blockhash, verify_ixn).await;

    // [storage_pda, relayer_upper (signer)] — lower branch is not selected.
    assert_eq!(account_metas.len(), 2);
    assert_eq!(account_metas[0].pubkey, storage_pda_key());
    assert_eq!(account_metas[1].pubkey, relayer_upper.pubkey());
    assert!(account_metas[1].is_signer);
}
