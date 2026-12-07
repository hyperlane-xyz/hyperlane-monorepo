//! Solana v1 delivery using the SIMD-0385 message and wire codecs.

use hyperlane_core::{ChainCommunicationError, ChainResult};
use solana_message_v1::{v1, VersionedMessage};
use solana_sdk::{hash::Hash, instruction::Instruction, pubkey::Pubkey, signature::Keypair};
use solana_transaction_v1::versioned::VersionedTransaction;

use crate::SealevelTxType;

pub(crate) fn build(
    payer: &Pubkey,
    instructions: &[Instruction],
    blockhash: Hash,
    compute_units: u32,
    micro_lamports_per_cu: Option<u64>,
    signers: Option<&[&Keypair]>,
) -> ChainResult<SealevelTxType> {
    // Keep the fee field present for RPC probes even before the oracle returns a price.
    let priority_fee = micro_lamports_per_cu
        .map(|price| {
            let fee = u128::from(compute_units)
                .saturating_mul(u128::from(price))
                .div_ceil(1_000_000);
            u64::try_from(fee)
        })
        .transpose()
        .map_err(ChainCommunicationError::from_other)?;
    let config = v1::TransactionConfig {
        compute_unit_limit: Some(compute_units),
        // v1 defaults to zero. Match the legacy loaded-account budget.
        loaded_accounts_data_size_limit: Some(64 * 1024 * 1024),
        priority_fee,
        heap_size: None,
    };
    let message = v1::Message::try_compile_with_config(
        payer,
        instructions,
        blockhash.to_bytes().into(),
        config,
    )
    .map_err(ChainCommunicationError::from_other)?;
    message
        .validate()
        .map_err(ChainCommunicationError::from_other)?;
    let required = usize::from(message.header.num_required_signatures);
    let message = VersionedMessage::V1(message);
    let tx = match signers {
        Some(signers) => VersionedTransaction::try_new(message, signers)
            .map_err(ChainCommunicationError::from_other)?,
        None => VersionedTransaction {
            signatures: vec![Default::default(); required],
            message,
        },
    };
    let size = wincode::serialized_size(&tx).map_err(ChainCommunicationError::from_other)?;
    if size > v1::MAX_TRANSACTION_SIZE as u64 {
        return Err(ChainCommunicationError::from_other_str(
            "Solana v1 transaction exceeds 4096 bytes",
        ));
    }
    Ok(SealevelTxType::V1(tx))
}

#[cfg(test)]
mod tests {
    use super::*;
    use solana_sdk::{instruction::AccountMeta, signer::Signer};

    #[test]
    fn signs_large_transactions_in_required_order_and_rounds_the_total_fee_up() {
        let payer = Keypair::new();
        let authority = Keypair::new();
        let ix = Instruction {
            program_id: Pubkey::new_unique(),
            accounts: vec![AccountMeta::new_readonly(authority.pubkey(), true)],
            data: vec![7; 1600],
        };
        let blockhash = Hash::new_unique();
        let transaction = build(
            &payer.pubkey(),
            &[ix],
            blockhash,
            500_001,
            Some(3),
            Some(&[&authority, &payer]),
        )
        .expect("valid v1 fixture");
        let wire = transaction.wire_bytes().expect("valid v1 fixture");
        assert!(wire.len() > 1232);
        let decoded: VersionedTransaction = wincode::deserialize(&wire).expect("valid v1 fixture");
        let message = match &decoded.message {
            VersionedMessage::V1(message) => Some(message),
            _ => None,
        }
        .expect("expected v1");
        assert_eq!(message.config.priority_fee, Some(2));
        assert_eq!(message.config.compute_unit_limit, Some(500_001));
        assert_eq!(
            message.config.loaded_accounts_data_size_limit,
            Some(64 * 1024 * 1024)
        );
        assert_eq!(message.instructions.len(), 1);
        assert_eq!(transaction.blockhash(), blockhash);
        for (signature, key) in decoded.signatures.iter().zip(&message.account_keys) {
            assert!(signature.verify(key.as_ref(), &message.serialize()));
        }
    }

    #[test]
    fn enforces_signed_wire_limit_for_simulations_too() {
        let payer = Keypair::new();
        let mut ix = Instruction {
            program_id: Pubkey::new_unique(),
            accounts: vec![],
            data: vec![],
        };
        let compile = |ix: &Instruction, price, signers| {
            build(
                &payer.pubkey(),
                std::slice::from_ref(ix),
                Hash::default(),
                200_000,
                Some(price),
                signers,
            )
        };
        let signers = [&payer];
        let overhead = compile(&ix, 0, None)
            .expect("valid v1 fixture")
            .wire_bytes()
            .expect("valid v1 fixture")
            .len();
        ix.data
            .resize(4096usize.checked_sub(overhead).expect("fixture fits"), 0);
        assert_eq!(
            compile(&ix, 1, Some(&signers))
                .expect("valid v1 fixture")
                .wire_bytes()
                .expect("valid v1 fixture")
                .len(),
            4096
        );
        ix.data.push(0);
        assert!(compile(&ix, 0, None).is_err());
    }
}
