use hyperlane_core::{ChainCommunicationError, ChainResult, FinalizedEventState};
use hyperlane_sealevel_igp::{accounts::ProgramDataAccount, igp_program_data_pda_seeds};
use hyperlane_sealevel_mailbox::{
    accounts::{InboxAccount, OutboxAccount},
    mailbox_inbox_pda_seeds, mailbox_outbox_pda_seeds,
};
use solana_account_decoder::UiAccountEncoding;
use solana_client::rpc_config::RpcAccountInfoConfig;
use solana_commitment_config::CommitmentConfig;
use solana_sdk::pubkey::Pubkey;

use super::SealevelRpcClient;

impl SealevelRpcClient {
    pub(crate) async fn finalized_state_after_pruning(
        &self,
        checkpoint: u64,
        domain: u32,
        mailbox: [u8; 32],
        paymaster: [u8; 32],
    ) -> ChainResult<Option<FinalizedEventState>> {
        // A missing block alone can mean a skipped slot or a lagging backend.
        let first = self
            .client
            .get_first_available_block()
            .await
            .map_err(ChainCommunicationError::from_other)?;
        if first <= checkpoint {
            return Ok(None);
        }
        let mailbox = Pubkey::from(mailbox);
        let paymaster = Pubkey::from(paymaster);
        let igp = self
            .get_account_with_finalized_commitment(&paymaster)
            .await?
            .owner;
        let keys = [
            Pubkey::find_program_address(mailbox_outbox_pda_seeds!(), &mailbox).0,
            Pubkey::find_program_address(mailbox_inbox_pda_seeds!(), &mailbox).0,
            Pubkey::find_program_address(igp_program_data_pda_seeds!(), &igp).0,
            paymaster,
        ];
        let response = self
            .client
            .get_multiple_accounts_with_config(
                &keys,
                RpcAccountInfoConfig {
                    encoding: Some(UiAccountEncoding::Base64),
                    commitment: Some(CommitmentConfig::finalized()),
                    min_context_slot: Some(first),
                    ..Default::default()
                },
            )
            .await
            .map_err(ChainCommunicationError::from_other)?;
        let [Some(outbox), Some(inbox), Some(data), Some(paymaster)] = response.value.as_slice()
        else {
            return Err(ChainCommunicationError::from_other_str(
                "Missing finalized mailbox or IGP account",
            ));
        };
        if response.context.slot < first
            || outbox.owner != mailbox
            || inbox.owner != mailbox
            || data.owner != igp
            || paymaster.owner != igp
        {
            return Err(ChainCommunicationError::from_other_str(
                "Invalid finalized account context or owner",
            ));
        }
        let (Some(outbox), Some(inbox), Some(data)) = (
            OutboxAccount::fetch_data(&mut outbox.data.as_slice())
                .map_err(ChainCommunicationError::from_other)?,
            InboxAccount::fetch_data(&mut inbox.data.as_slice())
                .map_err(ChainCommunicationError::from_other)?,
            ProgramDataAccount::fetch_data(&mut data.data.as_slice())
                .map_err(ChainCommunicationError::from_other)?,
        ) else {
            return Err(ChainCommunicationError::from_other_str(
                "Uninitialized finalized mailbox or IGP account",
            ));
        };
        if outbox.local_domain != domain || inbox.local_domain != domain {
            return Err(ChainCommunicationError::from_other_str(
                "Mailbox domain does not match checkpoint",
            ));
        }
        let slot = response.context.slot;
        // Keep the finalized getBlock on the endpoint that supplied the account bank.
        let block = crate::provider::block_info(slot, self.get_block_info(slot).await?)?;
        let count =
            u32::try_from(outbox.tree.count()).map_err(ChainCommunicationError::from_other)?;
        let deliveries =
            u32::try_from(inbox.processed_count).map_err(ChainCommunicationError::from_other)?;
        let payments =
            u32::try_from(data.payment_count).map_err(ChainCommunicationError::from_other)?;
        Ok(Some(FinalizedEventState {
            block,
            counts: [count, deliveries, payments, count],
            tree: outbox.tree,
        }))
    }
}
