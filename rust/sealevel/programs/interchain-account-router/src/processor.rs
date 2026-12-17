//! Mailbox-authenticated execution and outbound dispatch.

use access_control::AccessControl;
use account_utils::{create_pda_account, verify_account_uninitialized, SizedData};
use borsh::{BorshDeserialize, BorshSerialize};
use hyperlane_core::{ModuleType, H256};
use hyperlane_sealevel_interchain_security_module_interface::{
    InterchainSecurityModuleInstruction as IsmInstruction, MetadataSpecResult,
    VERIFY_ACCOUNT_METAS_PDA_SEEDS,
};
use hyperlane_sealevel_mailbox::{
    instruction::{Instruction as MailboxInstruction, OutboxDispatch},
    mailbox_message_dispatch_authority_pda_seeds, mailbox_process_authority_pda_seeds,
};
use hyperlane_sealevel_message_recipient_interface::{
    HandleInstruction, MessageRecipientInstruction,
};
use serializable_account_meta::{SerializableAccountMeta, SimulationReturnData};
use solana_loader_v3_interface::{get_program_data_address, state::UpgradeableLoaderState};
use solana_program::{
    account_info::AccountInfo,
    entrypoint::ProgramResult,
    instruction::{AccountMeta, Instruction},
    msg,
    program::{invoke, invoke_signed, set_return_data, MAX_RETURN_DATA},
    program_error::ProgramError,
    pubkey::Pubkey,
    rent::Rent,
    sysvar::Sysvar,
};
use solana_system_interface::program as system_program;

use crate::{
    accounts::{config_address, interchain_account_address, RouterConfig, RouterConfigAccount},
    instruction::{
        child_ism_instruction, CallRemote, CallRemoteWithOverrides,
        Instruction as RouterInstruction,
    },
    interchain_account_seeds,
    ism::{validate_default_ism, IsmRoute},
    message::{Call, InterchainAccountMessage, SealevelCallData},
};

#[cfg(not(feature = "no-entrypoint"))]
solana_program::entrypoint!(process_instruction);

/// Version-query marker.
pub struct InterchainAccountRouterProgram;
impl package_versioned::PackageVersioned for InterchainAccountRouterProgram {}

/// Router program entrypoint.
pub fn process_instruction(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    data: &[u8],
) -> ProgramResult {
    if package_versioned::is_get_program_version(data) {
        return package_versioned::process_get_program_version::<InterchainAccountRouterProgram>();
    }

    if let Ok(instruction) = MessageRecipientInstruction::decode(data) {
        return match instruction {
            MessageRecipientInstruction::InterchainSecurityModule => {
                set_return_data(&borsh::to_vec(&Some(*program_id))?);
                Ok(())
            }
            MessageRecipientInstruction::InterchainSecurityModuleAccountMetas => {
                simulation_result(Vec::<SerializableAccountMeta>::new())
            }
            MessageRecipientInstruction::Handle(handle) => {
                handle_message(program_id, accounts, handle)
            }
            MessageRecipientInstruction::HandleAccountMetas(handle) => {
                let metas = handle_account_metas(program_id, &handle)?;
                simulation_result(
                    metas
                        .into_iter()
                        .map(SerializableAccountMeta::from)
                        .collect::<Vec<_>>(),
                )
            }
        };
    }

    if let Ok(instruction) = IsmInstruction::decode(data) {
        return match instruction {
            // The Sealevel relayer uses Composite for metadata discovery.
            IsmInstruction::Type => simulation_result(ModuleType::Composite as u32),
            IsmInstruction::Verify(ix) => verify(program_id, accounts, &ix.message, data),
            IsmInstruction::VerifyAccountMetas(ix) => {
                verify_account_metas(program_id, accounts, &ix.message, data)
            }
            IsmInstruction::VerifyMetadataSpec(ix) => {
                verify_metadata_spec(program_id, accounts, &ix.message, data)
            }
        };
    }

    match RouterInstruction::try_from_slice(data)
        .map_err(|_| ProgramError::InvalidInstructionData)?
    {
        RouterInstruction::Init => initialize(program_id, accounts),
        RouterInstruction::CallRemote(call) => call_remote(program_id, accounts, call),
        RouterInstruction::CallRemoteWithOverrides(call) => {
            let config = accounts.first().ok_or(ProgramError::NotEnoughAccountKeys)?;
            let (mailbox, _) = RouterConfig::load_verification_config(program_id, config)?;
            dispatch(program_id, accounts, mailbox, call)
        }
        instruction @ (RouterInstruction::GetOwner
        | RouterInstruction::GetDefaultIsm
        | RouterInstruction::Routers(_)
        | RouterInstruction::Isms(_)
        | RouterInstruction::Domains) => query_router(program_id, accounts, instruction),
        instruction => update_router(program_id, accounts, instruction),
    }
}

/// Accounts: system, payer, config, canonical loader ProgramData, upgrade authority, mailbox, default ISM.
fn initialize(program_id: &Pubkey, accounts: &[AccountInfo]) -> ProgramResult {
    let [system, payer, config, program_data, authority, mailbox, default_ism] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };

    let (key, bump) = config_address(program_id);
    if system.key != &system_program::ID || config.key != &key || !mailbox.executable {
        return Err(ProgramError::InvalidArgument);
    }

    if !payer.is_signer || !authority.is_signer {
        return Err(ProgramError::MissingRequiredSignature);
    }

    if program_data.key != &get_program_data_address(program_id)
        || program_data.owner != &solana_sdk_ids::bpf_loader_upgradeable::ID
    {
        return Err(ProgramError::InvalidAccountData);
    }

    let state = bincode::deserialize(&program_data.try_borrow_data()?)
        .map_err(|_| ProgramError::InvalidAccountData)?;
    match state {
        UpgradeableLoaderState::ProgramData {
            upgrade_authority_address: Some(expected),
            ..
        } if expected == *authority.key => {}
        _ => return Err(ProgramError::MissingRequiredSignature),
    }

    verify_account_uninitialized(config)?;
    validate_default_ism(program_id, mailbox.key, default_ism)?;

    let state = RouterConfigAccount::from(RouterConfig {
        mailbox: *mailbox.key,
        default_ism: *default_ism.key,
        owner: Some(*authority.key),
        ..RouterConfig::default()
    });

    let bump_seed = [bump];
    let mut seeds = VERIFY_ACCOUNT_METAS_PDA_SEEDS.to_vec();
    seeds.push(&bump_seed);
    create_pda_account(
        payer,
        &Rent::get()?,
        state.size(),
        program_id,
        system,
        config,
        &seeds,
    )?;

    state.store(config, false)?;
    msg!("Initialized ICA router with mailbox {}", mailbox.key);

    Ok(())
}

/// Updates router configuration atomically. The current owner funds any additional rent.
fn update_router(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    instruction: RouterInstruction,
) -> ProgramResult {
    let [system, config_info, owner, extra @ ..] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };

    if system.key != &system_program::ID {
        return Err(ProgramError::IncorrectProgramId);
    }

    if !extra.is_empty() && !matches!(instruction, RouterInstruction::SetDefaultIsm) {
        return Err(ProgramError::InvalidArgument);
    }
    let mut config = RouterConfig::load(program_id, config_info)?;
    if let RouterInstruction::TransferOwnership(new_owner) = instruction {
        config.transfer_ownership(owner, new_owner)?;
    } else {
        config.ensure_owner_signer(owner)?;
        match instruction {
            RouterInstruction::SetDefaultIsm => {
                let [program] = extra else {
                    return Err(ProgramError::NotEnoughAccountKeys);
                };
                validate_default_ism(program_id, &config.mailbox, program)?;
                config.default_ism = *program.key;
                msg!("Set default ISM to {}", program.key);
            }
            RouterInstruction::EnrollRemoteRouter(domain, router) => {
                config.enroll(domain, router, H256::zero())?;
            }
            RouterInstruction::EnrollRemoteRouters(routers) => {
                for (domain, router) in routers {
                    config.enroll(domain, router, H256::zero())?;
                }
            }
            RouterInstruction::EnrollRemoteRouterAndIsm(remote) => {
                config.enroll(remote.domain, remote.router, remote.ism)?;
            }
            RouterInstruction::EnrollRemoteRouterAndIsms(remotes) => {
                for remote in remotes {
                    config.enroll(remote.domain, remote.router, remote.ism)?;
                }
            }
            RouterInstruction::UnenrollRemoteRouter(domain) => config.unenroll(domain)?,
            RouterInstruction::UnenrollRemoteRouters(domains) => {
                for domain in domains {
                    config.unenroll(domain)?;
                }
            }
            _ => return Err(ProgramError::InvalidInstructionData),
        }
    }

    RouterConfigAccount::from(config).store_with_rent_exempt_realloc(
        config_info,
        &Rent::get()?,
        owner,
        system,
    )
}

/// Getters take only the canonical config account, read-only.
fn query_router(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    instruction: RouterInstruction,
) -> ProgramResult {
    let [config_info] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };

    let config = RouterConfig::load(program_id, config_info)?;
    match instruction {
        RouterInstruction::GetDefaultIsm => simulation_result(config.default_ism),
        RouterInstruction::GetOwner => simulation_result(config.owner),
        RouterInstruction::Routers(domain) => simulation_result(config.router(domain)),
        RouterInstruction::Isms(domain) => simulation_result(config.ism(domain)),
        RouterInstruction::Domains => {
            simulation_result(config.routers.keys().copied().collect::<Vec<_>>())
        }
        _ => Err(ProgramError::InvalidInstructionData),
    }
}

fn simulation_result<T: BorshSerialize + BorshDeserialize>(value: T) -> ProgramResult {
    let data = borsh::to_vec(&SimulationReturnData::new(value))?;
    if data.len() > MAX_RETURN_DATA {
        return Err(ProgramError::AccountDataTooSmall);
    }

    set_return_data(&data);
    Ok(())
}

fn verify(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    message: &[u8],
    data: &[u8],
) -> ProgramResult {
    let route = IsmRoute::resolve(program_id, accounts, message)?;
    let child = route
        .child_accounts(accounts)
        .ok_or(ProgramError::InvalidArgument)?;
    invoke(&child_ism_instruction(route.ism, child, data), child)
}

fn verify_account_metas(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    message: &[u8],
    data: &[u8],
) -> ProgramResult {
    let route = IsmRoute::resolve(program_id, accounts, message)?;
    let readonly = |key| SerializableAccountMeta::from(AccountMeta::new_readonly(key, false));
    let mut metas = vec![readonly(route.config), readonly(route.ism)];
    // Mirror the relayer: bootstrap with the VAM, then replay exactly the
    // account list the child requested, including flags and repeated keys.
    if let Some(child) = route.child_accounts(accounts) {
        // The relayer treats a successful query with no return data as no accounts.
        if let Some(requested) = route.query::<Vec<SerializableAccountMeta>>(child, data)? {
            metas.extend(requested);
        }
    } else {
        metas.push(AccountMeta::new(route.discovery_pda(), false).into());
    }
    simulation_result(metas)
}

fn verify_metadata_spec(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    message: &[u8],
    data: &[u8],
) -> ProgramResult {
    let route = IsmRoute::resolve(program_id, accounts, message)?;
    let vam = route.discovery_pda();
    let Some(child) = route
        .child_accounts(accounts)
        .filter(|child| child.first().map(|a| *a.key) == Some(vam))
    else {
        return simulation_result(MetadataSpecResult {
            spec: None,
            accounts: vec![route.config, route.ism, vam],
        });
    };
    let mut result = route.metadata_spec(child, message, data)?;
    if result.spec.is_none() {
        if result.accounts.first() != Some(&vam) {
            return Err(ProgramError::InvalidAccountData);
        }
        result.accounts.splice(..0, [route.config, route.ism]);
    }
    simulation_result(result)
}

fn incoming_message(
    program_id: &Pubkey,
    handle: &HandleInstruction,
) -> Result<(InterchainAccountMessage, (Pubkey, u8)), ProgramError> {
    let body = InterchainAccountMessage::decode(&handle.message)?;
    let authority = interchain_account_address(
        program_id,
        handle.origin,
        &body.owner,
        &handle.sender,
        &body.ism,
        &body.salt,
    );
    Ok((body, authority))
}

fn native_instruction(call: Call, ica: &Pubkey) -> Result<Instruction, ProgramError> {
    if !call.value.is_zero() {
        return Err(ProgramError::InvalidInstructionData);
    }

    let data = SealevelCallData::try_from_slice(&call.data)
        .map_err(|_| ProgramError::InvalidInstructionData)?;

    // Never lend the relayer's or mailbox's signature to remote code. Even an
    // account signed elsewhere in the transaction must not become an ICA signer.
    if data
        .accounts
        .iter()
        .any(|meta| meta.is_signer && &meta.pubkey != ica)
    {
        return Err(ProgramError::MissingRequiredSignature);
    }

    Ok(Instruction {
        program_id: Pubkey::new_from_array(call.to.0),
        accounts: data.accounts.into_iter().map(Into::into).collect(),
        data: data.data,
    })
}

/// Returns the config, ICA authority, and deduplicated target accounts for Handle.
/// The mailbox prepends its process authority, as for Hyp token handlers.
/// Each CPI restores its own authenticated account order and privileges.
pub fn handle_account_metas(
    program_id: &Pubkey,
    handle: &HandleInstruction,
) -> Result<Vec<AccountMeta>, ProgramError> {
    let (body, (ica, _)) = incoming_message(program_id, handle)?;
    let mut metas = vec![
        AccountMeta::new_readonly(config_address(program_id).0, false),
        AccountMeta::new_readonly(ica, false),
    ];
    for call in body.calls {
        let instruction = native_instruction(call, &ica)?;
        for mut meta in std::iter::once(AccountMeta::new_readonly(instruction.program_id, false))
            .chain(instruction.accounts)
        {
            meta.is_signer = false;
            if let Some(existing) = metas
                .iter_mut()
                .find(|existing| existing.pubkey == meta.pubkey)
            {
                existing.is_writable |= meta.is_writable;
            } else {
                metas.push(meta);
            }
        }
    }
    Ok(metas)
}

/// Authenticates the mailbox and executes the batch atomically during delivery.
/// Calls back into the active mailbox are unsupported: Solana rejects indirect
/// reentrancy, including outbound dispatch through this router or a warp route.
fn handle_message(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    handle: HandleInstruction,
) -> ProgramResult {
    let [process_authority, config, authority, ..] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };

    let (mailbox, _) = RouterConfig::load_verification_config(program_id, config)?;
    let (expected, _) =
        Pubkey::find_program_address(mailbox_process_authority_pda_seeds!(program_id), &mailbox);
    if process_authority.key != &expected {
        return Err(ProgramError::InvalidArgument);
    }

    if !process_authority.is_signer {
        return Err(ProgramError::MissingRequiredSignature);
    }

    let (body, (ica, bump)) = incoming_message(program_id, &handle)?;
    if authority.key != &ica {
        return Err(ProgramError::InvalidArgument);
    }

    let seeds = interchain_account_seeds!(
        handle.origin,
        body.owner,
        handle.sender,
        body.ism,
        body.salt,
        bump
    );

    for call in body.calls {
        let instruction = native_instruction(call, &ica)?;
        // The runtime resolves accounts by pubkey and applies the instruction's
        // authenticated order and privileges, regardless of this slice's order.
        invoke_signed(&instruction, accounts, &[seeds])?;
    }

    msg!("Executed ICA calls for {}", ica);
    Ok(())
}

/// Resolves enrolled defaults and delegates to the explicit-override path, as on EVM.
fn call_remote(program_id: &Pubkey, accounts: &[AccountInfo], call: CallRemote) -> ProgramResult {
    let config_info = accounts.first().ok_or(ProgramError::NotEnoughAccountKeys)?;
    let config = RouterConfig::load(program_id, config_info)?;
    dispatch(
        program_id,
        accounts,
        config.mailbox,
        CallRemoteWithOverrides {
            destination: call.destination,
            router: config.router(call.destination),
            ism: config.ism(call.destination),
            calls: call.calls,
            salt: H256::zero(),
        },
    )
}

/// Accounts: config, owner (signer), mailbox, followed by the seven mailbox
/// dispatch accounts. Both outbound instructions use the configured mailbox.
fn dispatch(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    configured_mailbox: Pubkey,
    call: CallRemoteWithOverrides,
) -> ProgramResult {
    let [_, owner, mailbox, outbox, dispatch_authority, system, noop, payer, unique, dispatched] =
        accounts
    else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };

    if call.router == H256::zero() {
        return Err(ProgramError::InvalidArgument);
    }

    if !owner.is_signer || !payer.is_signer {
        return Err(ProgramError::MissingRequiredSignature);
    }

    if mailbox.key != &configured_mailbox || !mailbox.executable {
        return Err(ProgramError::IncorrectProgramId);
    }

    let (authority, bump) =
        Pubkey::find_program_address(mailbox_message_dispatch_authority_pda_seeds!(), program_id);
    if dispatch_authority.key != &authority {
        return Err(ProgramError::InvalidArgument);
    }

    let message = InterchainAccountMessage {
        owner: owner.key.to_bytes().into(),
        ism: call.ism,
        salt: call.salt,
        calls: call.calls,
    };

    let data = MailboxInstruction::OutboxDispatch(OutboxDispatch {
        sender: *program_id,
        destination_domain: call.destination,
        recipient: call.router,
        message_body: message.encode(),
    })
    .into_instruction_data()?;

    let metas = vec![
        AccountMeta::new(*outbox.key, false),
        AccountMeta::new_readonly(*dispatch_authority.key, true),
        AccountMeta::new_readonly(*system.key, false),
        AccountMeta::new_readonly(*noop.key, false),
        AccountMeta::new(*payer.key, true),
        AccountMeta::new_readonly(*unique.key, true),
        AccountMeta::new(*dispatched.key, false),
    ];

    // Forward the caller's unique signer. The mailbox verifies its signature
    // and message-storage PDA, matching Hyp token dispatch.
    invoke_signed(
        &Instruction {
            program_id: configured_mailbox,
            accounts: metas,
            data,
        },
        &accounts[3..],
        &[mailbox_message_dispatch_authority_pda_seeds!(bump)],
    )?;

    // Preserve the mailbox's message-ID return data.
    msg!(
        "Dispatched ICA calls to {} for {}",
        call.destination,
        owner.key
    );
    Ok(())
}
