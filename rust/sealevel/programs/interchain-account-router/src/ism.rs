//! ISM validation, account discovery and child queries.

use borsh::{BorshDeserialize, BorshSerialize};
use hyperlane_core::{Decode, HyperlaneMessage, ModuleType, H256};
use hyperlane_sealevel_interchain_security_module_interface::{
    InterchainSecurityModuleInstruction as IsmInstruction, MetadataSpec, MetadataSpecResult,
    VERIFY_ACCOUNT_METAS_PDA_SEEDS,
};
use multisig_ism::{domain_data_pda, interface::MultisigIsmInstruction, ValidatorsAndThreshold};
use serializable_account_meta::SimulationReturnData;
use solana_program::{
    account_info::AccountInfo,
    entrypoint::ProgramResult,
    program::{get_return_data, invoke},
    program_error::ProgramError,
    pubkey::Pubkey,
};

use crate::{
    accounts::RouterConfig, instruction::child_ism_instruction, message::InterchainAccountMessage,
};

pub(crate) fn validate_default_ism(
    program_id: &Pubkey,
    mailbox: &Pubkey,
    ism: &AccountInfo,
) -> ProgramResult {
    if ism.key == &Pubkey::default() {
        return Err(ProgramError::InvalidArgument);
    }
    if !ism.executable {
        return Err(ProgramError::IncorrectProgramId);
    }
    reject_recursive_ism(program_id, mailbox, ism.key)
}

fn reject_recursive_ism(program_id: &Pubkey, mailbox: &Pubkey, ism: &Pubkey) -> ProgramResult {
    if ism == program_id || ism == mailbox {
        return Err(ProgramError::InvalidArgument);
    }
    Ok(())
}

pub(crate) struct IsmRoute {
    pub config: Pubkey,
    pub ism: Pubkey,
    origin: u32,
}

impl IsmRoute {
    pub fn resolve(
        program_id: &Pubkey,
        accounts: &[AccountInfo],
        mut message: &[u8],
    ) -> Result<Self, ProgramError> {
        let message = HyperlaneMessage::read_from(&mut message)
            .map_err(|_| ProgramError::InvalidInstructionData)?;
        if message.recipient != H256::from(program_id.to_bytes()) {
            return Err(ProgramError::InvalidInstructionData);
        }
        let config = accounts.first().ok_or(ProgramError::NotEnoughAccountKeys)?;
        let (mailbox, default_ism) = RouterConfig::load_verification_config(program_id, config)?;
        let ism = InterchainAccountMessage::resolve_ism(&message.body, default_ism)?;
        if ism != default_ism {
            reject_recursive_ism(program_id, &mailbox, &ism)?;
        }
        Ok(Self {
            config: *config.key,
            ism,
            origin: message.origin,
        })
    }

    pub fn discovery_pda(&self) -> Pubkey {
        Pubkey::find_program_address(VERIFY_ACCOUNT_METAS_PDA_SEEDS, &self.ism).0
    }

    /// The child owns the complete account list after the config and program.
    pub fn child_accounts<'a, 'info>(
        &self,
        accounts: &'a [AccountInfo<'info>],
    ) -> Option<&'a [AccountInfo<'info>]> {
        match accounts {
            [_, program, child @ ..] if program.key == &self.ism => Some(child),
            _ => None,
        }
    }

    pub fn query<T: BorshSerialize + BorshDeserialize>(
        &self,
        accounts: &[AccountInfo],
        data: &[u8],
    ) -> Result<Option<T>, ProgramError> {
        invoke(&child_ism_instruction(self.ism, accounts, data), accounts)?;
        let Some((program, bytes)) = get_return_data() else {
            return Ok(None);
        };
        if program != self.ism {
            return Err(ProgramError::IncorrectProgramId);
        }
        // Native ProgramTest returns an empty buffer where SBF returns None.
        if bytes.is_empty() {
            return Ok(None);
        }
        Ok(Some(
            SimulationReturnData::<T>::try_from_slice(&bytes)?.return_data,
        ))
    }

    /// Older MessageIdMultisig deployments only expose ValidatorsAndThreshold.
    pub fn metadata_spec(
        &self,
        child: &[AccountInfo],
        message: &[u8],
        data: &[u8],
    ) -> Result<MetadataSpecResult, ProgramError> {
        let module: u32 = self
            .query(&child[..1], &IsmInstruction::Type.encode()?)?
            .ok_or(ProgramError::InvalidAccountData)?;
        if module != ModuleType::MessageIdMultisig as u32 {
            return self
                .query(child, data)?
                .ok_or(ProgramError::InvalidAccountData);
        }
        let domain = domain_data_pda(&self.ism, self.origin).0;
        if child.get(1).map(|info| *info.key) != Some(domain) {
            return Ok(MetadataSpecResult {
                spec: None,
                accounts: vec![*child[0].key, domain],
            });
        }
        let ix = MultisigIsmInstruction::ValidatorsAndThreshold(message.to_vec());
        let ValidatorsAndThreshold {
            validators,
            threshold,
        } = self
            .query(&child[1..2], &ix.encode()?)?
            .ok_or(ProgramError::InvalidAccountData)?;
        Ok(MetadataSpecResult {
            spec: Some(MetadataSpec::MultisigMessageId {
                validators,
                threshold,
            }),
            accounts: vec![],
        })
    }
}
