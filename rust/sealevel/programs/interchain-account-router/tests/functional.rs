use account_utils::SizedData;
use borsh::{BorshDeserialize, BorshSerialize};
use hyperlane_core::{Decode, Encode, HyperlaneMessage, H256, U256};
use hyperlane_sealevel_interchain_account_router::{
    accounts::{config_address, interchain_account_address, RouterConfig, RouterConfigAccount},
    instruction::{
        call_remote_instruction, call_remote_with_overrides_instruction, init_instruction,
        router_config_instruction, CallRemote, CallRemoteWithOverrides,
        Instruction as RouterInstruction, RemoteRouterAndIsm,
    },
    message::{Call, InterchainAccountMessage, SealevelCallData},
    processor::{handle_account_metas, process_instruction as router_processor},
};
use hyperlane_sealevel_mailbox::{
    accounts::DispatchedMessageAccount,
    error::Error as MailboxError,
    instruction::{InboxProcess, Instruction as MailboxInstruction},
    mailbox_dispatched_message_pda_seeds, mailbox_process_authority_pda_seeds,
    mailbox_processed_message_pda_seeds,
    protocol_fee::ProtocolFee,
};
use hyperlane_sealevel_message_recipient_interface::{
    HandleInstruction, MessageRecipientInstruction,
};
use hyperlane_sealevel_test_ism::test_client::TestIsmTestClient;
use hyperlane_sealevel_token_lib::{
    accounts::{HyperlaneToken, HyperlaneTokenAccount},
    hyperlane_token_pda_seeds,
    instruction::{set_interchain_security_module_instruction, transfer_ownership_instruction},
};
use hyperlane_sealevel_token_native::plugin::NativePlugin;
use hyperlane_test_utils::{
    get_process_account_metas, get_recipient_ism, initialize_mailbox, mailbox_id,
    process_instruction, simulate_instruction, MailboxAccounts,
};
use serializable_account_meta::SimulationReturnData;
use solana_loader_v3_interface::{get_program_data_address, state::UpgradeableLoaderState};
use solana_program::{
    instruction::{AccountMeta, Instruction, InstructionError},
    pubkey::Pubkey,
    rent::Rent,
};
use solana_program_test::*;
use solana_sdk::{
    account::Account,
    signature::Signer,
    signer::keypair::Keypair,
    transaction::{Transaction, TransactionError},
};

const ROUTER: Pubkey = Pubkey::new_from_array([41; 32]);
const WARP: Pubkey = Pubkey::new_from_array([42; 32]);
const LARGE_TARGET: Pubkey = Pubkey::new_from_array([43; 32]);
const MULTISIG_ISM: Pubkey = Pubkey::new_from_array([44; 32]);
const ORIGIN: u32 = 1;
const DESTINATION: u32 = 1399811149;

fn body(calls: Vec<Call>) -> InterchainAccountMessage {
    InterchainAccountMessage {
        owner: [11; 32].into(),
        ism: H256::zero(),
        salt: H256::zero(),
        calls,
    }
}

fn message(body: InterchainAccountMessage) -> HyperlaneMessage {
    HyperlaneMessage {
        version: 3,
        nonce: 0,
        origin: ORIGIN,
        sender: [22; 32].into(),
        destination: DESTINATION,
        recipient: ROUTER.to_bytes().into(),
        body: body.encode(),
    }
}

fn handle(message: &HyperlaneMessage) -> HandleInstruction {
    HandleInstruction::new(message.origin, message.sender, message.body.clone())
}

fn ica() -> Pubkey {
    let body = body(vec![]);
    interchain_account_address(
        &ROUTER,
        ORIGIN,
        &body.owner,
        &[22; 32].into(),
        &body.ism,
        &body.salt,
    )
    .0
}

fn native_call(instruction: Instruction) -> Call {
    Call {
        to: instruction.program_id.to_bytes().into(),
        value: U256::zero(),
        data: borsh::to_vec(&SealevelCallData {
            accounts: instruction.accounts.into_iter().map(Into::into).collect(),
            data: instruction.data,
        })
        .unwrap(),
    }
}

struct TestContext {
    context: ProgramTestContext,
    mailbox: MailboxAccounts,
    token: Pubkey,
    upgrade_authority: Keypair,
}

impl TestContext {
    async fn new() -> Self {
        let mut test = Self::uninitialized().await;
        test.initialize().await.unwrap();
        test
    }

    async fn uninitialized() -> Self {
        Self::with_extra_programs(|_| {}).await
    }

    async fn with_extra_programs(add: impl FnOnce(&mut ProgramTest)) -> Self {
        let upgrade_authority = Keypair::new();
        let mut test = ProgramTest::new(
            "hyperlane_sealevel_interchain_account_router",
            ROUTER,
            processor!(router_processor),
        );
        test.set_compute_max_units(1_400_000);
        // SBF_OUT_DIR selects compiled programs when available.
        test.add_program(
            "hyperlane_sealevel_mailbox",
            mailbox_id(),
            processor!(hyperlane_sealevel_mailbox::processor::process_instruction),
        );
        add(&mut test);
        test.prefer_bpf(false);
        test.add_program(
            "hyperlane_sealevel_test_ism",
            hyperlane_sealevel_test_ism::id(),
            processor!(hyperlane_sealevel_test_ism::program::process_instruction),
        );
        test.add_program(
            "hyperlane_sealevel_token_native",
            WARP,
            processor!(hyperlane_sealevel_token_native::processor::process_instruction),
        );
        let (token, bump) = Pubkey::find_program_address(hyperlane_token_pda_seeds!(), &WARP);
        let token_state = HyperlaneTokenAccount::from(HyperlaneToken::<NativePlugin> {
            bump,
            owner: Some(ica()),
            interchain_security_module: Some(hyperlane_sealevel_test_ism::id()),
            ..Default::default()
        });
        let mut data = vec![0; token_state.size()];
        token_state.store_in_slice(&mut data).unwrap();
        test.add_account(
            token,
            Account {
                lamports: Rent::default().minimum_balance(data.len()),
                data,
                owner: WARP,
                ..Account::default()
            },
        );
        let data = bincode::serialize(&UpgradeableLoaderState::ProgramData {
            slot: 0,
            upgrade_authority_address: Some(upgrade_authority.pubkey()),
        })
        .unwrap();
        test.add_account(
            get_program_data_address(&ROUTER),
            Account {
                lamports: Rent::default().minimum_balance(data.len()),
                data,
                owner: solana_sdk_ids::bpf_loader_upgradeable::ID,
                ..Account::default()
            },
        );
        test.add_account(
            upgrade_authority.pubkey(),
            Account {
                lamports: 1_000_000_000,
                ..Account::default()
            },
        );
        let mut context = test.start_with_context().await;
        let mailbox = initialize_mailbox(
            &mut context.banks_client,
            &mailbox_id(),
            &context.payer,
            DESTINATION,
            0,
            ProtocolFee {
                fee: 0,
                beneficiary: context.payer.pubkey(),
            },
        )
        .await
        .unwrap();
        Self {
            context,
            mailbox,
            token,
            upgrade_authority,
        }
    }

    async fn initialize(&mut self) -> Result<(), BanksClientError> {
        process_instruction(
            &mut self.context.banks_client,
            init_instruction(
                ROUTER,
                mailbox_id(),
                self.context.payer.pubkey(),
                self.upgrade_authority.pubkey(),
            )
            .unwrap(),
            &self.context.payer,
            &[&self.context.payer, &self.upgrade_authority],
        )
        .await
        .map(|_| ())
    }

    fn store_buffer(&mut self, metadata: &[u8], message: &HyperlaneMessage) -> Pubkey {
        let buffer = Pubkey::new_unique();
        let mut data = borsh::to_vec(metadata).unwrap();
        message.write_to(&mut data).unwrap();
        self.context.set_account(
            &buffer,
            &Account {
                lamports: Rent::default().minimum_balance(data.len()),
                data,
                owner: Pubkey::new_unique(),
                ..Account::default()
            }
            .into(),
        );
        buffer
    }

    async fn delivery_instruction(&mut self, message: &HyperlaneMessage) -> Instruction {
        let accounts = get_process_account_metas(
            &mut self.context.banks_client,
            &self.context.payer,
            &self.mailbox,
            vec![],
            message,
        )
        .await
        .unwrap();
        Instruction {
            program_id: mailbox_id(),
            accounts,
            data: MailboxInstruction::InboxProcess(InboxProcess {
                metadata: vec![],
                message: message.to_vec(),
            })
            .into_instruction_data()
            .unwrap(),
        }
    }

    async fn submit(&mut self, instruction: Instruction) -> Result<(), BanksClientError> {
        process_instruction(
            &mut self.context.banks_client,
            instruction,
            &self.context.payer,
            &[&self.context.payer],
        )
        .await
        .map(|_| ())
    }

    async fn configure(&mut self, instruction: RouterInstruction) -> Result<(), BanksClientError> {
        process_instruction(
            &mut self.context.banks_client,
            router_config_instruction(ROUTER, self.upgrade_authority.pubkey(), instruction)
                .unwrap(),
            &self.context.payer,
            &[&self.context.payer, &self.upgrade_authority],
        )
        .await
        .map(|_| ())
    }

    async fn router_config(&mut self) -> RouterConfig {
        let account = self
            .context
            .banks_client
            .get_account(config_address(&ROUTER).0)
            .await
            .unwrap()
            .unwrap();
        *RouterConfigAccount::fetch(&mut account.data.as_slice())
            .unwrap()
            .into_inner()
    }

    async fn query<T: BorshSerialize + BorshDeserialize>(
        &mut self,
        instruction: RouterInstruction,
    ) -> T {
        simulate_instruction::<SimulationReturnData<T>>(
            &mut self.context.banks_client,
            &self.context.payer,
            Instruction::new_with_bytes(
                ROUTER,
                &borsh::to_vec(&instruction).unwrap(),
                vec![AccountMeta::new_readonly(config_address(&ROUTER).0, false)],
            ),
        )
        .await
        .unwrap()
        .unwrap()
        .return_data
    }

    async fn token_state(&mut self) -> HyperlaneToken<NativePlugin> {
        let account = self
            .context
            .banks_client
            .get_account(self.token)
            .await
            .unwrap()
            .unwrap();
        *HyperlaneTokenAccount::<NativePlugin>::fetch(&mut account.data.as_slice())
            .unwrap()
            .into_inner()
    }

    async fn delivered(&mut self, message: &HyperlaneMessage) -> bool {
        let key = Pubkey::find_program_address(
            mailbox_processed_message_pda_seeds!(message.id()),
            &mailbox_id(),
        )
        .0;
        self.context
            .banks_client
            .get_account(key)
            .await
            .unwrap()
            .is_some()
    }
}

#[tokio::test]
async fn requires_upgrade_authority_to_initialize() {
    let mut test = TestContext::uninitialized().await;
    let unauthorized = init_instruction(
        ROUTER,
        WARP,
        test.context.payer.pubkey(),
        test.context.payer.pubkey(),
    )
    .unwrap();
    assert!(test.submit(unauthorized).await.is_err());
    assert!(test
        .context
        .banks_client
        .get_account(config_address(&ROUTER).0)
        .await
        .unwrap()
        .is_none());

    // A forged account with a matching authority cannot replace canonical ProgramData.
    let mut forged = init_instruction(
        ROUTER,
        WARP,
        test.context.payer.pubkey(),
        test.context.payer.pubkey(),
    )
    .unwrap();
    let fake = Pubkey::new_unique();
    test.context.set_account(
        &fake,
        &Account {
            lamports: 1_000_000,
            owner: solana_sdk_ids::bpf_loader_upgradeable::ID,
            data: bincode::serialize(&UpgradeableLoaderState::ProgramData {
                slot: 0,
                upgrade_authority_address: Some(test.context.payer.pubkey()),
            })
            .unwrap(),
            ..Account::default()
        }
        .into(),
    );
    forged.accounts[3].pubkey = fake;
    assert!(test.submit(forged).await.is_err());
    let mut unsigned = init_instruction(
        ROUTER,
        mailbox_id(),
        test.context.payer.pubkey(),
        test.upgrade_authority.pubkey(),
    )
    .unwrap();
    unsigned.accounts[4].is_signer = false;
    assert!(test.submit(unsigned).await.is_err());
    test.initialize().await.unwrap();
    let config = test
        .context
        .banks_client
        .get_account(config_address(&ROUTER).0)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        RouterConfigAccount::fetch(&mut config.data.as_slice())
            .unwrap()
            .into_inner()
            .mailbox,
        mailbox_id()
    );
    let overwrite = init_instruction(
        ROUTER,
        WARP,
        test.context.payer.pubkey(),
        test.upgrade_authority.pubkey(),
    )
    .unwrap();
    assert!(process_instruction(
        &mut test.context.banks_client,
        overwrite,
        &test.context.payer,
        &[&test.context.payer, &test.upgrade_authority]
    )
    .await
    .is_err());
}

#[tokio::test]
async fn rejects_wrong_programdata_owner_type_and_revoked_authority() {
    for case in 0..3 {
        let mut test = TestContext::uninitialized().await;
        let authority = Some(test.upgrade_authority.pubkey());
        let state = match case {
            1 => UpgradeableLoaderState::Buffer {
                authority_address: authority,
            },
            2 => UpgradeableLoaderState::ProgramData {
                slot: 0,
                upgrade_authority_address: None,
            },
            _ => UpgradeableLoaderState::ProgramData {
                slot: 0,
                upgrade_authority_address: authority,
            },
        };
        test.context.set_account(
            &get_program_data_address(&ROUTER),
            &Account {
                lamports: 1_000_000,
                data: bincode::serialize(&state).unwrap(),
                owner: if case == 0 {
                    Pubkey::new_unique()
                } else {
                    solana_sdk_ids::bpf_loader_upgradeable::ID
                },
                ..Account::default()
            }
            .into(),
        );
        assert!(test.initialize().await.is_err());
    }
}

#[tokio::test]
async fn handle_executes_warp_calls_and_mailbox_prevents_replay() {
    let mut test = TestContext::new().await;
    let new_owner = Pubkey::new_unique();
    let calls = vec![native_call(
        transfer_ownership_instruction(WARP, ica(), Some(new_owner)).unwrap(),
    )];
    let message = message(body(calls));
    let metas = handle_account_metas(&ROUTER, &handle(&message)).unwrap();
    assert_eq!(metas.len(), 4); // Config, ICA, warp program, shared token state.
    assert!(metas.iter().all(|meta| !meta.is_signer));
    let mut delivery = test.delivery_instruction(&message).await;
    let count = delivery.accounts.len();
    delivery.accounts.swap(count - 1, count - 2); // CPI order comes from the message.
    let transaction = Transaction::new_signed_with_payer(
        &[delivery.clone()],
        Some(&test.context.payer.pubkey()),
        &[&test.context.payer],
        test.context.last_blockhash,
    );
    assert!(bincode::serialized_size(&transaction).unwrap() <= 1232);
    test.submit(delivery).await.unwrap();
    let state = test.token_state().await;
    assert_eq!(
        state.interchain_security_module,
        Some(hyperlane_sealevel_test_ism::id())
    );
    assert_eq!(state.owner, Some(new_owner));
    assert!(test.delivered(&message).await);
    let replay = test.delivery_instruction(&message).await;
    assert!(matches!(
        test.submit(replay).await,
        Err(BanksClientError::TransactionError(
            TransactionError::InstructionError(
                0,
                InstructionError::Custom(code)
            )
        )) if code == MailboxError::MessageAlreadyProcessed as u32
    ));
}

#[tokio::test]
async fn buffered_delivery_accepts_the_verify_cpi_limit() {
    let mut test = TestContext::new().await;
    let new_owner = Pubkey::new_unique();
    let message = message(body(vec![native_call(
        transfer_ownership_instruction(WARP, ica(), Some(new_owner)).unwrap(),
    )]));
    let metadata = vec![0x42; 10_224 - message.to_vec().len()];
    let buffer = test.store_buffer(&metadata, &message);
    let mut delivery = test.delivery_instruction(&message).await;
    delivery
        .accounts
        .insert(0, AccountMeta::new_readonly(buffer, false));
    delivery.data = MailboxInstruction::InboxProcessFromAccount
        .into_instruction_data()
        .unwrap();
    test.submit(delivery).await.unwrap();
    assert_eq!(test.token_state().await.owner, Some(new_owner));
    assert!(test.delivered(&message).await);
}

#[tokio::test]
async fn handle_executes_a_large_buffered_instruction() {
    use hyperlane_core::{Checkpoint, CheckpointWithMessageId, Signable};
    use hyperlane_sealevel_mailbox::instruction::set_default_ism_instruction;
    use hyperlane_sealevel_multisig_ism_message_id::{
        domain_data_pda_seeds,
        error::Error as MultisigError,
        instruction::{
            init_instruction as init_ism_instruction, set_validators_and_threshold_instruction,
            ValidatorsAndThreshold,
        },
    };
    use hyperlane_test_utils::{assert_transaction_error, eth_address, sign_hash};
    use k256::ecdsa::SigningKey;
    use solana_compute_budget_interface::ComputeBudgetInstruction;

    const PAYLOAD_LEN: usize = 5 * 1024;
    fn target(
        _program_id: &Pubkey,
        accounts: &[solana_program::account_info::AccountInfo],
        data: &[u8],
    ) -> solana_program::entrypoint::ProgramResult {
        assert_eq!(data, &[7; PAYLOAD_LEN]);
        accounts[0].try_borrow_mut_data()?[0] += 1;
        Ok(())
    }

    let mut test = TestContext::with_extra_programs(|programs| {
        programs.add_program(
            "hyperlane_sealevel_multisig_ism_message_id",
            MULTISIG_ISM,
            processor!(hyperlane_sealevel_multisig_ism_message_id::processor::process_instruction),
        );
        programs.prefer_bpf(false);
        programs.add_program("large_target", LARGE_TARGET, processor!(target));
    })
    .await;
    test.initialize().await.unwrap();
    let signers: Vec<_> = (1..=9)
        .map(|i| SigningKey::from_slice(&[i; 32]).unwrap())
        .collect();
    let validators = signers.iter().map(eth_address).collect();
    let payer = test.context.payer.pubkey();
    test.submit(init_ism_instruction(MULTISIG_ISM, payer).unwrap())
        .await
        .unwrap();
    test.submit(
        set_validators_and_threshold_instruction(
            MULTISIG_ISM,
            payer,
            ORIGIN,
            ValidatorsAndThreshold {
                validators,
                threshold: 4,
            },
        )
        .unwrap(),
    )
    .await
    .unwrap();
    test.submit(set_default_ism_instruction(mailbox_id(), payer, MULTISIG_ISM).unwrap())
        .await
        .unwrap();

    let target_accounts: Vec<_> = (0..8).map(|_| Pubkey::new_unique()).collect();
    for key in &target_accounts {
        test.context.set_account(
            key,
            &Account {
                lamports: 1_000_000,
                data: vec![0],
                owner: LARGE_TARGET,
                ..Account::default()
            }
            .into(),
        );
    }
    let call = native_call(Instruction {
        program_id: LARGE_TARGET,
        accounts: target_accounts
            .iter()
            .map(|key| AccountMeta::new(*key, false))
            .collect(),
        data: vec![7; PAYLOAD_LEN],
    });
    let message = message(body(vec![call]));
    let checkpoint = CheckpointWithMessageId {
        checkpoint: Checkpoint {
            merkle_tree_hook_address: [21; 32].into(),
            mailbox_domain: ORIGIN,
            root: [22; 32].into(),
            index: message.nonce,
        },
        message_id: message.id(),
    };
    let mut metadata = Vec::with_capacity(328);
    metadata.extend_from_slice(checkpoint.merkle_tree_hook_address.as_bytes());
    metadata.extend_from_slice(checkpoint.root.as_bytes());
    metadata.extend_from_slice(&checkpoint.index.to_be_bytes());
    let digest = checkpoint.eth_signed_message_hash();
    for signer in &signers[..4] {
        metadata.extend_from_slice(&sign_hash(signer, digest.as_fixed_bytes()));
    }
    assert_eq!(metadata.len(), 328);

    let buffer = test.store_buffer(&metadata, &message);
    metadata[0] ^= 1;
    let invalid_buffer = test.store_buffer(&metadata, &message);

    // Derive the accounts locally: an RPC simulation carrying the full message
    // would exceed the packet limit just like an inline delivery.
    let mailbox = mailbox_id();
    let authority =
        Pubkey::find_program_address(mailbox_process_authority_pda_seeds!(&ROUTER), &mailbox).0;
    let processed =
        Pubkey::find_program_address(mailbox_processed_message_pda_seeds!(message.id()), &mailbox)
            .0;
    let validators = Pubkey::find_program_address(domain_data_pda_seeds!(ORIGIN), &MULTISIG_ISM).0;
    let mut accounts = vec![
        AccountMeta::new(payer, true),
        AccountMeta::new_readonly(solana_system_interface::program::ID, false),
        AccountMeta::new(test.mailbox.inbox, false),
        AccountMeta::new_readonly(authority, false),
        AccountMeta::new(processed, false),
        AccountMeta::new_readonly(account_utils::SPL_NOOP_PROGRAM_ID, false),
        AccountMeta::new_readonly(MULTISIG_ISM, false),
        AccountMeta::new_readonly(validators, false),
        AccountMeta::new_readonly(ROUTER, false),
    ];
    accounts.extend(handle_account_metas(&ROUTER, &handle(&message)).unwrap());
    let transaction = |buffer, units| {
        let mut delivery_accounts = vec![AccountMeta::new_readonly(buffer, false)];
        delivery_accounts.extend_from_slice(&accounts);
        let deliver = Instruction {
            program_id: mailbox,
            accounts: delivery_accounts,
            data: MailboxInstruction::InboxProcessFromAccount
                .into_instruction_data()
                .unwrap(),
        };
        let tx = Transaction::new_signed_with_payer(
            &[
                ComputeBudgetInstruction::set_compute_unit_limit(units),
                deliver,
            ],
            Some(&payer),
            &[&test.context.payer],
            test.context.last_blockhash,
        );
        let size = bincode::serialized_size(&tx).unwrap();
        assert!(size <= 1232, "delivery is {size} bytes");
        tx
    };
    let bad_proof = transaction(invalid_buffer, 1_400_000);
    let valid = transaction(buffer, 1_400_000);
    let replay = transaction(buffer, 1_399_999);
    let client = &mut test.context.banks_client;
    assert_transaction_error(
        client.process_transaction(bad_proof).await,
        TransactionError::InstructionError(
            1,
            InstructionError::Custom(MultisigError::ThresholdNotMet as u32),
        ),
    );
    assert!(client.get_account(processed).await.unwrap().is_none());
    client.process_transaction(valid).await.unwrap();
    assert!(client.get_account(processed).await.unwrap().is_some());
    assert_transaction_error(
        client.process_transaction(replay).await,
        TransactionError::InstructionError(
            1,
            InstructionError::Custom(MailboxError::MessageAlreadyProcessed as u32),
        ),
    );
    assert_eq!(
        client
            .get_account(target_accounts[0])
            .await
            .unwrap()
            .unwrap()
            .data,
        [1]
    );
}

#[tokio::test]
async fn failed_handle_rolls_back_calls_and_mailbox_delivery() {
    let mut test = TestContext::new().await;
    let message = message(body(vec![
        native_call(
            transfer_ownership_instruction(WARP, ica(), Some(Pubkey::new_unique())).unwrap(),
        ),
        native_call(
            set_interchain_security_module_instruction(WARP, ica(), Some(Pubkey::new_unique()))
                .unwrap(),
        ),
    ]));
    let delivery = test.delivery_instruction(&message).await;
    assert!(test.submit(delivery).await.is_err());
    let state = test.token_state().await;
    assert_eq!(state.owner, Some(ica()));
    assert_eq!(
        state.interchain_security_module,
        Some(hyperlane_sealevel_test_ism::id())
    );
    assert!(!test.delivered(&message).await);
}

#[tokio::test]
async fn uses_mailbox_default_ism_and_rejects_nonzero_incoming_ism() {
    let mut test = TestContext::new().await;
    let selected = simulate_instruction::<Option<Pubkey>>(
        &mut test.context.banks_client,
        &test.context.payer,
        Instruction::new_with_bytes(
            ROUTER,
            &MessageRecipientInstruction::InterchainSecurityModule
                .encode()
                .unwrap(),
            vec![],
        ),
    )
    .await
    .unwrap();
    assert_eq!(selected, Some(None));
    assert_eq!(
        get_recipient_ism(
            &mut test.context.banks_client,
            &test.context.payer,
            &test.mailbox,
            ROUTER,
        )
        .await
        .unwrap(),
        hyperlane_sealevel_test_ism::id()
    );

    let mut custom = body(vec![]);
    custom.ism = Pubkey::new_unique().to_bytes().into();
    let rejected = message(custom);
    assert!(handle_account_metas(&ROUTER, &handle(&rejected)).is_err());
    let zero = message(body(vec![]));
    let mut delivery = test.delivery_instruction(&zero).await;
    let old_processed = Pubkey::find_program_address(
        mailbox_processed_message_pda_seeds!(zero.id()),
        &mailbox_id(),
    )
    .0;
    let new_processed = Pubkey::find_program_address(
        mailbox_processed_message_pda_seeds!(rejected.id()),
        &mailbox_id(),
    )
    .0;
    let rejected_body = InterchainAccountMessage::decode(&rejected.body).unwrap();
    let rejected_ica = interchain_account_address(
        &ROUTER,
        rejected.origin,
        &rejected_body.owner,
        &rejected.sender,
        &rejected_body.ism,
        &rejected_body.salt,
    )
    .0;
    for meta in &mut delivery.accounts {
        if meta.pubkey == old_processed {
            meta.pubkey = new_processed;
        } else if meta.pubkey == ica() {
            meta.pubkey = rejected_ica;
        }
    }
    delivery.data = MailboxInstruction::InboxProcess(InboxProcess {
        metadata: vec![],
        message: rejected.to_vec(),
    })
    .into_instruction_data()
    .unwrap();
    assert!(matches!(
        test.submit(delivery).await,
        Err(BanksClientError::TransactionError(
            TransactionError::InstructionError(0, InstructionError::InvalidInstructionData)
        ))
    ));
    assert!(!test.delivered(&rejected).await);

    let accepted = message(body(vec![]));
    let delivery = test.delivery_instruction(&accepted).await;
    let mut ism = TestIsmTestClient::new(
        test.context.banks_client.clone(),
        test.context.payer.insecure_clone(),
    );
    ism.set_accept(false).await.unwrap();
    assert!(test.submit(delivery).await.is_err());
    assert!(!test.delivered(&accepted).await);
    ism.set_accept(true).await.unwrap();
    let old_blockhash = test
        .context
        .banks_client
        .get_latest_blockhash()
        .await
        .unwrap();
    test.context.warp_to_slot(100).unwrap();
    assert_ne!(
        old_blockhash,
        test.context
            .banks_client
            .get_latest_blockhash()
            .await
            .unwrap()
    );
    let delivery = test.delivery_instruction(&accepted).await;
    test.submit(delivery).await.unwrap();
    assert!(test.delivered(&accepted).await);

    let next_default = Pubkey::new_unique();
    test.submit(Instruction {
        program_id: mailbox_id(),
        accounts: vec![
            AccountMeta::new(test.mailbox.inbox, false),
            AccountMeta::new_readonly(test.mailbox.outbox, false),
            AccountMeta::new_readonly(test.context.payer.pubkey(), true),
        ],
        data: MailboxInstruction::InboxSetDefaultIsm(next_default)
            .into_instruction_data()
            .unwrap(),
    })
    .await
    .unwrap();
    assert_eq!(
        get_recipient_ism(
            &mut test.context.banks_client,
            &test.context.payer,
            &test.mailbox,
            ROUTER,
        )
        .await
        .unwrap(),
        next_default
    );
}

#[tokio::test]
async fn requires_mailbox_authentication_and_ism_acceptance() {
    let mut test = TestContext::new().await;
    let message = message(body(vec![native_call(
        transfer_ownership_instruction(WARP, ica(), Some(Pubkey::new_unique())).unwrap(),
    )]));
    let authority =
        Pubkey::find_program_address(mailbox_process_authority_pda_seeds!(&ROUTER), &mailbox_id())
            .0;
    for (key, signer) in [(test.context.payer.pubkey(), true), (authority, false)] {
        let mut accounts = vec![AccountMeta::new_readonly(key, signer)];
        accounts.extend(handle_account_metas(&ROUTER, &handle(&message)).unwrap());
        let direct = Instruction {
            program_id: ROUTER,
            accounts,
            data: MessageRecipientInstruction::Handle(handle(&message))
                .encode()
                .unwrap(),
        };
        assert!(test.submit(direct).await.is_err());
    }
    let delivery = test.delivery_instruction(&message).await;
    let mut ism = TestIsmTestClient::new(
        test.context.banks_client.clone(),
        test.context.payer.insecure_clone(),
    );
    ism.set_accept(false).await.unwrap();
    assert!(test.submit(delivery).await.is_err());
    assert_eq!(test.token_state().await.owner, Some(ica()));
    assert!(!test.delivered(&message).await);
}

#[tokio::test]
async fn handle_rejects_a_substituted_ica_authority() {
    let mut test = TestContext::new().await;
    let message = message(body(vec![native_call(
        transfer_ownership_instruction(WARP, ica(), Some(Pubkey::new_unique())).unwrap(),
    )]));
    let mut delivery = test.delivery_instruction(&message).await;
    for meta in &mut delivery.accounts {
        if meta.pubkey == ica() {
            meta.pubkey = test.context.payer.pubkey();
        }
    }
    assert!(test.submit(delivery).await.is_err());
    assert_eq!(test.token_state().await.owner, Some(ica()));
    assert!(!test.delivered(&message).await);
}

#[tokio::test]
async fn rejects_zero_destination_router() {
    let mut test = TestContext::new().await;
    let instruction = call_remote_with_overrides_instruction(
        ROUTER,
        mailbox_id(),
        test.context.payer.pubkey(),
        test.context.payer.pubkey(),
        test.context.payer.pubkey(),
        CallRemoteWithOverrides {
            destination: ORIGIN,
            router: H256::zero(),
            ism: H256::zero(),
            salt: H256::zero(),
            calls: vec![],
        },
    )
    .unwrap();
    assert!(test.submit(instruction).await.is_err());
}

#[tokio::test]
async fn retries_failed_delivery_after_funding_the_ica() {
    let mut test = TestContext::new().await;
    let recipient = Pubkey::new_unique();
    let message = message(body(vec![native_call(
        solana_system_interface::instruction::transfer(&ica(), &recipient, 1_000_000),
    )]));
    let delivery = test.delivery_instruction(&message).await;
    assert!(test.submit(delivery).await.is_err());
    assert!(!test.delivered(&message).await);
    test.context.set_account(
        &ica(),
        &Account {
            lamports: 100_000_000,
            ..Account::default()
        }
        .into(),
    );
    // Retry the same message with a fresh transaction signature.
    test.context.warp_to_slot(100).unwrap();
    let retry = test.delivery_instruction(&message).await;
    test.submit(retry).await.unwrap();
    assert!(test.delivered(&message).await);
    assert_eq!(
        test.context
            .banks_client
            .get_account(recipient)
            .await
            .unwrap()
            .unwrap()
            .lamports,
        1_000_000
    );
}

#[tokio::test]
async fn does_not_inherit_writable_privileges() {
    let mut test = TestContext::new().await;
    let mut call = transfer_ownership_instruction(WARP, ica(), Some(Pubkey::new_unique())).unwrap();
    call.accounts[0].is_writable = false;
    let message = message(body(vec![native_call(call)]));
    let mut delivery = test.delivery_instruction(&message).await;
    for meta in &mut delivery.accounts {
        if meta.pubkey == test.token {
            meta.is_writable = true;
        }
    }
    assert!(test.submit(delivery).await.is_err());
    assert_eq!(test.token_state().await.owner, Some(ica()));
    assert!(!test.delivered(&message).await);
}

#[tokio::test]
async fn does_not_inherit_the_relayer_signature() {
    let mut test = TestContext::new().await;
    let recipient = Pubkey::new_unique();
    let mut transfer = solana_system_interface::instruction::transfer(
        &test.context.payer.pubkey(),
        &recipient,
        1_000_000,
    );
    // This account signs the outer transaction, but the authenticated CPI does
    // not request its signature. Passing all AccountInfos must not lend it one.
    transfer.accounts[0].is_signer = false;
    let message = message(body(vec![native_call(transfer)]));
    let delivery = test.delivery_instruction(&message).await;
    assert!(test.submit(delivery).await.is_err());
    assert!(!test.delivered(&message).await);
    assert!(test
        .context
        .banks_client
        .get_account(recipient)
        .await
        .unwrap()
        .is_none());
}

#[tokio::test]
async fn enrollment_matches_evm_immutability_and_unenrollment() {
    let mut test = TestContext::new().await;
    assert_eq!(
        test.query::<Option<Pubkey>>(RouterInstruction::GetOwner)
            .await,
        Some(test.upgrade_authority.pubkey())
    );
    assert_eq!(
        test.query::<H256>(RouterInstruction::Routers(1)).await,
        H256::zero()
    );
    assert_eq!(
        test.query::<H256>(RouterInstruction::Isms(1)).await,
        H256::zero()
    );
    let remote = RemoteRouterAndIsm {
        domain: 1,
        router: [31; 32].into(),
        ism: [32; 32].into(),
    };
    test.configure(RouterInstruction::EnrollRemoteRouterAndIsm(remote.clone()))
        .await
        .unwrap();
    assert_eq!(
        test.query::<H256>(RouterInstruction::Routers(1)).await,
        remote.router
    );
    assert_eq!(
        test.query::<H256>(RouterInstruction::Isms(1)).await,
        remote.ism
    );
    assert!(test
        .configure(RouterInstruction::EnrollRemoteRouter(1, H256::zero()))
        .await
        .is_err());
    // Change the blockhash so this replay is executed, not deduplicated.
    test.context.warp_to_slot(10).unwrap();
    assert!(test
        .configure(RouterInstruction::EnrollRemoteRouterAndIsm(remote.clone()))
        .await
        .is_err());
    test.configure(RouterInstruction::EnrollRemoteRouters(vec![
        (3, [33; 32].into()),
        (2, [34; 32].into()),
    ]))
    .await
    .unwrap();
    test.configure(RouterInstruction::EnrollRemoteRouterAndIsms(vec![
        RemoteRouterAndIsm {
            domain: 4,
            router: [35; 32].into(),
            ism: H256::zero(),
        },
        RemoteRouterAndIsm {
            domain: 5,
            router: [36; 32].into(),
            ism: [37; 32].into(),
        },
    ]))
    .await
    .unwrap();
    assert_eq!(
        test.query::<Vec<u32>>(RouterInstruction::Domains).await,
        vec![1, 2, 3, 4, 5]
    );
    assert!(!test.router_config().await.isms.contains_key(&2));
    assert!(!test.router_config().await.isms.contains_key(&4));
    let config = test
        .context
        .banks_client
        .get_account(config_address(&ROUTER).0)
        .await
        .unwrap()
        .unwrap();
    assert!(Rent::default().is_exempt(config.lamports, config.data.len()));
    assert!(config.data.len() >= RouterConfigAccount::from(test.router_config().await).size());

    // Duplicate domains and late failures roll back the entire batch.
    assert!(test
        .configure(RouterInstruction::EnrollRemoteRouterAndIsms(vec![
            RemoteRouterAndIsm {
                domain: 6,
                router: [38; 32].into(),
                ism: H256::zero()
            },
            remote.clone(),
        ]))
        .await
        .is_err());
    assert!(test
        .configure(RouterInstruction::EnrollRemoteRouters(vec![
            (6, [38; 32].into()),
            (6, [39; 32].into())
        ]))
        .await
        .is_err());
    assert!(test
        .configure(RouterInstruction::UnenrollRemoteRouters(vec![2, 99]))
        .await
        .is_err());
    assert_eq!(
        test.context
            .banks_client
            .get_account(config_address(&ROUTER).0)
            .await
            .unwrap()
            .unwrap(),
        config
    );

    test.configure(RouterInstruction::UnenrollRemoteRouters(vec![2, 3]))
        .await
        .unwrap();
    assert!(!test.router_config().await.isms.contains_key(&2));
    assert!(!test.router_config().await.isms.contains_key(&3));
    test.configure(RouterInstruction::EnrollRemoteRouter(2, [40; 32].into()))
        .await
        .unwrap();
    test.configure(RouterInstruction::UnenrollRemoteRouter(1))
        .await
        .unwrap();
    assert_eq!(test.router_config().await.isms.get(&1), Some(&remote.ism));
    assert_eq!(
        test.query::<H256>(RouterInstruction::Routers(1)).await,
        H256::zero()
    );
    assert_eq!(
        test.query::<H256>(RouterInstruction::Isms(1)).await,
        remote.ism
    );
    assert!(test
        .configure(RouterInstruction::EnrollRemoteRouterAndIsm(
            RemoteRouterAndIsm {
                router: [41; 32].into(),
                ..remote
            }
        ))
        .await
        .is_err());
    assert!(test
        .configure(RouterInstruction::UnenrollRemoteRouter(99))
        .await
        .is_err());
    assert_eq!(
        test.query::<Vec<u32>>(RouterInstruction::Domains).await,
        vec![2, 4, 5]
    );

    // EVM's guard compares values, not presence: an all-zero pair remains replaceable.
    test.configure(RouterInstruction::EnrollRemoteRouterAndIsms(vec![
        RemoteRouterAndIsm {
            domain: 7,
            router: H256::zero(),
            ism: H256::zero(),
        },
        RemoteRouterAndIsm {
            domain: 7,
            router: [42; 32].into(),
            ism: H256::zero(),
        },
    ]))
    .await
    .unwrap();
    assert_eq!(
        test.query::<H256>(RouterInstruction::Routers(7)).await,
        [42; 32].into()
    );
}

#[tokio::test]
async fn configuration_requires_owner_signature_and_supports_ownership_transfer() {
    let mut test = TestContext::new().await;
    for instruction in [
        RouterInstruction::EnrollRemoteRouter(1, [1; 32].into()),
        RouterInstruction::EnrollRemoteRouters(vec![]),
        RouterInstruction::EnrollRemoteRouterAndIsm(RemoteRouterAndIsm {
            domain: 2,
            router: [2; 32].into(),
            ism: [3; 32].into(),
        }),
        RouterInstruction::EnrollRemoteRouterAndIsms(vec![]),
        RouterInstruction::UnenrollRemoteRouter(1),
        RouterInstruction::UnenrollRemoteRouters(vec![]),
        RouterInstruction::TransferOwnership(None),
    ] {
        let mut unsigned =
            router_config_instruction(ROUTER, test.upgrade_authority.pubkey(), instruction)
                .unwrap();
        unsigned.accounts[2].is_signer = false;
        assert!(test.submit(unsigned.clone()).await.is_err());
        unsigned.accounts[2] = AccountMeta::new(test.context.payer.pubkey(), true);
        assert!(test.submit(unsigned).await.is_err());
    }
    assert!(test.router_config().await.routers.is_empty());
    let mut wrong_config = router_config_instruction(
        ROUTER,
        test.upgrade_authority.pubkey(),
        RouterInstruction::EnrollRemoteRouter(1, [1; 32].into()),
    )
    .unwrap();
    wrong_config.accounts[1].pubkey = test.token;
    assert!(process_instruction(
        &mut test.context.banks_client,
        wrong_config,
        &test.context.payer,
        &[&test.context.payer, &test.upgrade_authority]
    )
    .await
    .is_err());

    let new_owner = test.context.payer.pubkey();
    test.configure(RouterInstruction::TransferOwnership(Some(new_owner)))
        .await
        .unwrap();
    assert_eq!(
        test.query::<Option<Pubkey>>(RouterInstruction::GetOwner)
            .await,
        Some(new_owner)
    );
    assert!(test
        .configure(RouterInstruction::EnrollRemoteRouter(1, [1; 32].into()))
        .await
        .is_err());
    let enroll = router_config_instruction(
        ROUTER,
        new_owner,
        RouterInstruction::EnrollRemoteRouter(1, [2; 32].into()),
    )
    .unwrap();
    test.submit(enroll).await.unwrap();
    test.submit(
        router_config_instruction(
            ROUTER,
            new_owner,
            RouterInstruction::TransferOwnership(None),
        )
        .unwrap(),
    )
    .await
    .unwrap();
    assert_eq!(
        test.query::<Option<Pubkey>>(RouterInstruction::GetOwner)
            .await,
        None
    );
    assert!(test
        .submit(
            router_config_instruction(
                ROUTER,
                new_owner,
                RouterInstruction::UnenrollRemoteRouter(1)
            )
            .unwrap()
        )
        .await
        .is_err());
}

#[tokio::test]
async fn dispatch_and_delivery_with_many_enrolled_domains() {
    let mut test = TestContext::new().await;
    // Regression: loading both maps twice exhausted the default SBF heap at 64
    // domains, even with empty calls. Enroll individually within the CU budget.
    for domain in 1..=64 {
        test.configure(RouterInstruction::EnrollRemoteRouterAndIsm(
            RemoteRouterAndIsm {
                domain,
                router: H256::repeat_byte(61),
                ism: H256::repeat_byte(62),
            },
        ))
        .await
        .unwrap();
    }
    let unique = Keypair::new();
    let instruction = call_remote_instruction(
        ROUTER,
        mailbox_id(),
        test.context.payer.pubkey(),
        test.context.payer.pubkey(),
        unique.pubkey(),
        CallRemote {
            destination: ORIGIN,
            calls: vec![],
        },
    )
    .unwrap();
    process_instruction(
        &mut test.context.banks_client,
        instruction,
        &test.context.payer,
        &[&test.context.payer, &unique],
    )
    .await
    .unwrap();

    // Incoming verification and execution need only the mailbox, not the maps.
    let new_owner = Pubkey::new_unique();
    let call = transfer_ownership_instruction(WARP, ica(), Some(new_owner)).unwrap();
    let incoming = message(body(vec![native_call(call)]));
    let delivery = test.delivery_instruction(&incoming).await;
    test.submit(delivery).await.unwrap();
    assert!(test.delivered(&incoming).await);
    assert_eq!(test.token_state().await.owner, Some(new_owner));
}

#[tokio::test]
async fn call_remote_uses_enrolled_defaults_and_overrides_remain_explicit() {
    let mut test = TestContext::new().await;
    let caller = Keypair::new();
    let calls = vec![Call {
        to: [55; 32].into(),
        value: 123.into(),
        data: vec![1, 2, 3],
    }];
    test.configure(RouterInstruction::EnrollRemoteRouterAndIsms(vec![
        RemoteRouterAndIsm {
            domain: ORIGIN,
            router: [61; 32].into(),
            ism: [62; 32].into(),
        },
        RemoteRouterAndIsm {
            domain: 2,
            router: [63; 32].into(),
            ism: H256::zero(),
        },
        RemoteRouterAndIsm {
            domain: 3,
            router: H256::zero(),
            ism: H256::zero(),
        },
    ]))
    .await
    .unwrap();
    for (destination, overrides, expected_router, expected_ism) in [
        (ORIGIN, false, H256::repeat_byte(61), H256::repeat_byte(62)),
        (2, false, H256::repeat_byte(63), H256::zero()),
        (ORIGIN, true, H256::repeat_byte(64), H256::zero()),
        (99, true, H256::repeat_byte(65), H256::repeat_byte(66)),
    ] {
        let unique = Keypair::new();
        let instruction = if overrides {
            call_remote_with_overrides_instruction(
                ROUTER,
                mailbox_id(),
                caller.pubkey(),
                test.context.payer.pubkey(),
                unique.pubkey(),
                CallRemoteWithOverrides {
                    destination,
                    router: expected_router,
                    ism: expected_ism,
                    calls: calls.clone(),
                    salt: [67; 32].into(),
                },
            )
            .unwrap()
        } else {
            call_remote_instruction(
                ROUTER,
                mailbox_id(),
                caller.pubkey(),
                test.context.payer.pubkey(),
                unique.pubkey(),
                CallRemote {
                    destination,
                    calls: calls.clone(),
                },
            )
            .unwrap()
        };
        let dispatched_key = instruction.accounts[9].pubkey;
        process_instruction(
            &mut test.context.banks_client,
            instruction,
            &test.context.payer,
            &[&test.context.payer, &caller, &unique],
        )
        .await
        .unwrap();
        let account = test
            .context
            .banks_client
            .get_account(dispatched_key)
            .await
            .unwrap()
            .unwrap();
        let dispatched = DispatchedMessageAccount::fetch(&mut account.data.as_slice())
            .unwrap()
            .into_inner();
        let message =
            HyperlaneMessage::read_from(&mut dispatched.encoded_message.as_slice()).unwrap();
        assert_eq!(message.sender, ROUTER.to_bytes().into());
        assert_eq!(message.destination, destination);
        assert_eq!(message.recipient, expected_router);
        assert_eq!(
            InterchainAccountMessage::decode(&message.body).unwrap(),
            InterchainAccountMessage {
                owner: caller.pubkey().to_bytes().into(),
                ism: expected_ism,
                salt: if overrides {
                    [67; 32].into()
                } else {
                    H256::zero()
                },
                calls: calls.clone(),
            }
        );
    }
    test.configure(RouterInstruction::UnenrollRemoteRouter(ORIGIN))
        .await
        .unwrap();
    for destination in [ORIGIN, 3, 99] {
        let unique = Keypair::new();
        let instruction = call_remote_instruction(
            ROUTER,
            mailbox_id(),
            caller.pubkey(),
            test.context.payer.pubkey(),
            unique.pubkey(),
            CallRemote {
                destination,
                calls: vec![],
            },
        )
        .unwrap();
        let dispatched = instruction.accounts[9].pubkey;
        assert!(process_instruction(
            &mut test.context.banks_client,
            instruction,
            &test.context.payer,
            &[&test.context.payer, &caller, &unique]
        )
        .await
        .is_err());
        assert!(test
            .context
            .banks_client
            .get_account(dispatched)
            .await
            .unwrap()
            .is_none());
    }
    // Outgoing enrollment never becomes an incoming allowlist or incoming ISM override.
    let incoming = message(body(vec![]));
    let delivery = test.delivery_instruction(&incoming).await;
    test.submit(delivery).await.unwrap();
    assert!(test.delivered(&incoming).await);
}

#[tokio::test]
async fn dispatches_evm_calls_with_authenticated_owner() {
    let mut test = TestContext::new().await;
    let owner = Keypair::new();
    let unique_message = Keypair::new();
    let evm = InterchainAccountMessage {
        owner: owner.pubkey().to_bytes().into(),
        ism: [33; 32].into(),
        salt: [44; 32].into(),
        calls: vec![Call {
            to: [55; 32].into(),
            value: U256::MAX,
            data: vec![0x12, 0x34],
        }],
    };
    let instruction = call_remote_with_overrides_instruction(
        ROUTER,
        mailbox_id(),
        owner.pubkey(),
        test.context.payer.pubkey(),
        unique_message.pubkey(),
        CallRemoteWithOverrides {
            destination: ORIGIN,
            router: [22; 32].into(),
            ism: evm.ism,
            salt: evm.salt,
            calls: evm.calls.clone(),
        },
    )
    .unwrap();
    for missing_signer in [1, 8] {
        let mut unsigned = instruction.clone();
        unsigned.accounts[missing_signer].is_signer = false;
        let signers = if missing_signer == 1 {
            vec![&test.context.payer, &unique_message]
        } else {
            vec![&test.context.payer, &owner]
        };
        assert!(process_instruction(
            &mut test.context.banks_client,
            unsigned,
            &test.context.payer,
            &signers,
        )
        .await
        .is_err());
    }
    let mut wrong_storage = instruction.clone();
    wrong_storage.accounts[9].pubkey = Pubkey::new_unique();
    assert!(process_instruction(
        &mut test.context.banks_client,
        wrong_storage,
        &test.context.payer,
        &[&test.context.payer, &owner, &unique_message],
    )
    .await
    .is_err());
    process_instruction(
        &mut test.context.banks_client,
        instruction,
        &test.context.payer,
        &[&test.context.payer, &owner, &unique_message],
    )
    .await
    .unwrap();
    let unique = unique_message.pubkey();
    let dispatched = Pubkey::find_program_address(
        mailbox_dispatched_message_pda_seeds!(&unique),
        &mailbox_id(),
    )
    .0;
    let account = test
        .context
        .banks_client
        .get_account(dispatched)
        .await
        .unwrap()
        .unwrap();
    let dispatched = DispatchedMessageAccount::fetch(&mut account.data.as_slice())
        .unwrap()
        .into_inner();
    let message = HyperlaneMessage::read_from(&mut dispatched.encoded_message.as_slice()).unwrap();
    assert_eq!(message.sender, ROUTER.to_bytes().into());
    assert_eq!(message.destination, ORIGIN);
    assert_eq!(message.recipient, [22; 32].into());
    assert_eq!(message.body, evm.encode());
}

#[tokio::test]
async fn rejects_reused_unique_message_signer_even_with_a_different_salt() {
    let mut test = TestContext::new().await;
    let first = Keypair::new();
    let second = Keypair::new();
    for (unique, salt, succeeds) in [(&first, 0, true), (&first, 1, false), (&second, 0, true)] {
        let instruction = call_remote_with_overrides_instruction(
            ROUTER,
            mailbox_id(),
            test.context.payer.pubkey(),
            test.context.payer.pubkey(),
            unique.pubkey(),
            CallRemoteWithOverrides {
                destination: ORIGIN,
                router: [22; 32].into(),
                ism: H256::zero(),
                salt: H256::repeat_byte(salt),
                calls: vec![],
            },
        )
        .unwrap();
        // A different salt makes the replay a distinct transaction, while
        // retaining the same unique signer and dispatched-message account.
        let dispatched_key = instruction.accounts[9].pubkey;
        assert_eq!(
            process_instruction(
                &mut test.context.banks_client,
                instruction,
                &test.context.payer,
                &[&test.context.payer, unique],
            )
            .await
            .is_ok(),
            succeeds
        );
        let account = test
            .context
            .banks_client
            .get_account(dispatched_key)
            .await
            .unwrap()
            .unwrap();
        let dispatched = DispatchedMessageAccount::fetch(&mut account.data.as_slice())
            .unwrap()
            .into_inner();
        let message =
            HyperlaneMessage::read_from(&mut dispatched.encoded_message.as_slice()).unwrap();
        // The failed send must not overwrite the original dispatched message.
        assert_eq!(
            InterchainAccountMessage::decode(&message.body)
                .unwrap()
                .salt,
            H256::zero()
        );
    }
}

#[tokio::test]
async fn mailbox_callbacks_fail_and_roll_back_the_batch() {
    let mut test = TestContext::new().await;
    test.context.set_account(
        &ica(),
        &Account {
            lamports: 100_000_000,
            ..Account::default()
        }
        .into(),
    );
    let direct_callback = Instruction {
        program_id: mailbox_id(),
        accounts: vec![AccountMeta::new_readonly(test.mailbox.outbox, false)],
        data: MailboxInstruction::OutboxGetCount
            .into_instruction_data()
            .unwrap(),
    };
    let dispatch_callback = call_remote_with_overrides_instruction(
        ROUTER,
        mailbox_id(),
        ica(),
        ica(),
        ica(),
        CallRemoteWithOverrides {
            destination: ORIGIN,
            router: [22; 32].into(),
            ism: H256::zero(),
            salt: H256::zero(),
            calls: vec![],
        },
    )
    .unwrap();
    for callback in [direct_callback, dispatch_callback] {
        let message = message(body(vec![
            native_call(
                transfer_ownership_instruction(WARP, ica(), Some(Pubkey::new_unique())).unwrap(),
            ),
            native_call(callback),
        ]));
        let delivery = test.delivery_instruction(&message).await;
        let error = test.submit(delivery).await.unwrap_err();
        // ProgramTest's native CPI shim panics when converting the runtime's
        // reentrancy error, surfacing it as ProgramFailedToComplete.
        assert!(
            matches!(
                error,
                BanksClientError::TransactionError(TransactionError::InstructionError(
                    _,
                    InstructionError::ReentrancyNotAllowed
                        | InstructionError::ProgramFailedToComplete
                ))
            ),
            "unexpected callback failure: {error:?}"
        );
        assert_eq!(test.token_state().await.owner, Some(ica()));
        assert!(!test.delivered(&message).await);
    }
}

#[tokio::test]
async fn rejects_value_and_foreign_signers() {
    let mut test = TestContext::new().await;
    let call = native_call(
        transfer_ownership_instruction(WARP, ica(), Some(Pubkey::new_unique())).unwrap(),
    );
    let valid = message(body(vec![call.clone()]));
    let mut valued_call = call;
    valued_call.value = 1.into();
    let foreign_signer_key = Pubkey::new_unique();
    test.context.set_account(
        &foreign_signer_key,
        &Account {
            lamports: 1_000_000,
            ..Account::default()
        }
        .into(),
    );
    let foreign_signer =
        native_call(transfer_ownership_instruction(WARP, foreign_signer_key, None).unwrap());
    for (body, expected_error, extra_account) in [
        (
            body(vec![valued_call]),
            InstructionError::InvalidInstructionData,
            None,
        ),
        (
            body(vec![foreign_signer]),
            InstructionError::MissingRequiredSignature,
            Some(foreign_signer_key),
        ),
    ] {
        let message = message(body);
        assert!(handle_account_metas(&ROUTER, &handle(&message)).is_err());
        // Bypass metadata discovery to prove Handle itself enforces these checks.
        let mut delivery = test.delivery_instruction(&valid).await;
        if let Some(account) = extra_account {
            delivery
                .accounts
                .push(AccountMeta::new_readonly(account, false));
        }
        delivery.accounts[4].pubkey = Pubkey::find_program_address(
            mailbox_processed_message_pda_seeds!(message.id()),
            &mailbox_id(),
        )
        .0;
        delivery.data = MailboxInstruction::InboxProcess(InboxProcess {
            metadata: vec![],
            message: message.to_vec(),
        })
        .into_instruction_data()
        .unwrap();
        let error = test.submit(delivery).await.unwrap_err();
        assert!(
            matches!(
                &error,
                BanksClientError::TransactionError(TransactionError::InstructionError(
                    0,
                    actual_error
                )) if actual_error == &expected_error
            ),
            "unexpected delivery failure: {error:?}"
        );
        assert!(!test.delivered(&message).await);
    }
    assert_eq!(test.token_state().await.owner, Some(ica()));
}

#[test]
fn derives_separate_authorities_for_all_identity_fields() {
    let identity = body(vec![]);
    let sender: H256 = [22; 32].into();
    for (origin, owner, router, ism, salt) in [
        (
            ORIGIN + 1,
            identity.owner,
            sender,
            identity.ism,
            identity.salt,
        ),
        (ORIGIN, [12; 32].into(), sender, identity.ism, identity.salt),
        (
            ORIGIN,
            identity.owner,
            [23; 32].into(),
            identity.ism,
            identity.salt,
        ),
        (
            ORIGIN,
            identity.owner,
            sender,
            [1; 32].into(),
            identity.salt,
        ),
        (ORIGIN, identity.owner, sender, identity.ism, [1; 32].into()),
    ] {
        assert_ne!(
            interchain_account_address(&ROUTER, origin, &owner, &router, &ism, &salt).0,
            ica()
        );
    }
    assert_ne!(config_address(&ROUTER).0, ica());
}
