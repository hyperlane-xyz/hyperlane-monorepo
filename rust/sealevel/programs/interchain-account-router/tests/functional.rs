//! Functional tests for the Sealevel interchain account router.

use account_utils::SizedData;
use borsh::{BorshDeserialize, BorshSerialize};
use hyperlane_core::{Decode, Encode, HyperlaneMessage, H256, U256};
use hyperlane_sealevel_connection_client::{
    gas_router::GasRouterConfig, router::RemoteRouterConfig,
};
use hyperlane_sealevel_fee::{
    accounts::{FeeData, LeafFeeConfig},
    fee_account_pda_seeds,
    fee_math::{FeeDataStrategy, FeeParams},
    instruction::init_fee_instruction,
};
use hyperlane_sealevel_igp::accounts::InterchainGasPaymasterType;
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
    accounts::{FeeConfig, HyperlaneToken, HyperlaneTokenAccount},
    hyperlane_token_pda_seeds,
    instruction::{
        enroll_remote_routers_instruction, set_destination_gas_configs, set_fee_config_instruction,
        set_igp_instruction, set_interchain_security_module_instruction,
        transfer_ownership_instruction,
    },
};
use hyperlane_sealevel_token_native::plugin::NativePlugin;
use hyperlane_test_utils::{
    assert_lamports, assert_transaction_error, get_process_account_metas, get_recipient_ism,
    initialize_mailbox, mailbox_id, process_instruction, simulate_instruction, MailboxAccounts,
};
use serializable_account_meta::SimulationReturnData;
use solana_loader_v3_interface::{get_program_data_address, state::UpgradeableLoaderState};
use solana_program::{
    instruction::{AccountMeta, Instruction, InstructionError},
    program_error::ProgramError,
    pubkey::Pubkey,
    rent::Rent,
};
use solana_program_test::{
    processor, tokio, BanksClientError, ProgramTest, ProgramTestBanksClientExt, ProgramTestContext,
};
use solana_sdk::{
    account::Account,
    signature::Signer,
    signer::keypair::Keypair,
    transaction::{Transaction, TransactionError},
};

const ROUTER: Pubkey = Pubkey::new_from_array([41; 32]);
const WARP: Pubkey = Pubkey::new_from_array([42; 32]);
const FEE: Pubkey = Pubkey::new_from_array([43; 32]);
const SECOND_WARP: Pubkey = Pubkey::new_from_array([44; 32]);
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
    message_with_nonce(body, 0)
}

fn message_with_nonce(body: InterchainAccountMessage, nonce: u32) -> HyperlaneMessage {
    HyperlaneMessage {
        version: 3,
        nonce,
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
    interchain_account_address(&ROUTER, ORIGIN, &body.owner, &[22; 32].into(), &body.salt).0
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

async fn submit_signed(
    context: &mut ProgramTestContext,
    instruction: Instruction,
    extra_signers: &[&Keypair],
) -> Result<(), BanksClientError> {
    let mut signers = vec![&context.payer];
    signers.extend_from_slice(extra_signers);
    process_instruction(
        &mut context.banks_client,
        instruction,
        &context.payer,
        &signers,
    )
    .await
    .map(|_| ())
}

fn assert_instruction_error(result: Result<(), BanksClientError>, error: InstructionError) {
    assert_transaction_error(result, TransactionError::InstructionError(0, error));
}

fn processed_message(message: &HyperlaneMessage) -> Pubkey {
    Pubkey::find_program_address(
        mailbox_processed_message_pda_seeds!(message.id()),
        &mailbox_id(),
    )
    .0
}

fn inbox_process(message: &HyperlaneMessage) -> Vec<u8> {
    MailboxInstruction::InboxProcess(InboxProcess {
        metadata: vec![],
        message: message.to_vec(),
    })
    .into_instruction_data()
    .unwrap()
}

fn program_data(authority: Option<Pubkey>) -> UpgradeableLoaderState {
    UpgradeableLoaderState::ProgramData {
        slot: 0,
        upgrade_authority_address: authority,
    }
}

fn rent_exempt_account(owner: Pubkey, data: Vec<u8>) -> Account {
    Account {
        lamports: Rent::default().minimum_balance(data.len()),
        data,
        owner,
        ..Account::default()
    }
}

fn remote(domain: u32, router: u8, ism: u8) -> RemoteRouterAndIsm {
    RemoteRouterAndIsm {
        domain,
        router: H256::repeat_byte(router),
        ism: H256::repeat_byte(ism),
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
        test.add_program(
            "hyperlane_sealevel_token_native",
            SECOND_WARP,
            processor!(hyperlane_sealevel_token_native::processor::process_instruction),
        );
        test.add_program(
            "hyperlane_sealevel_fee",
            FEE,
            processor!(hyperlane_sealevel_fee::processor::process_instruction),
        );
        let token = Pubkey::find_program_address(hyperlane_token_pda_seeds!(), &WARP).0;
        for program_id in [WARP, SECOND_WARP] {
            let (token_key, bump) =
                Pubkey::find_program_address(hyperlane_token_pda_seeds!(), &program_id);
            let token_state = HyperlaneTokenAccount::from(HyperlaneToken::<NativePlugin> {
                bump,
                mailbox: mailbox_id(),
                owner: Some(ica()),
                interchain_security_module: Some(hyperlane_sealevel_test_ism::id()),
                ..Default::default()
            });
            let mut data = vec![0; token_state.size()];
            token_state.store_in_slice(&mut data).unwrap();
            test.add_account(token_key, rent_exempt_account(program_id, data));
        }
        test.add_account(
            get_program_data_address(&ROUTER),
            rent_exempt_account(
                solana_sdk_ids::bpf_loader_upgradeable::ID,
                bincode::serialize(&program_data(Some(upgrade_authority.pubkey()))).unwrap(),
            ),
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

    fn init(&self, mailbox: Pubkey, authority: Pubkey) -> Instruction {
        init_instruction(ROUTER, mailbox, self.context.payer.pubkey(), authority).unwrap()
    }

    async fn initialize(&mut self) -> Result<(), BanksClientError> {
        let instruction = self.init(mailbox_id(), self.upgrade_authority.pubkey());
        self.submit_as_authority(instruction).await
    }

    async fn deliver(&mut self, message: &HyperlaneMessage) -> Result<(), BanksClientError> {
        let instruction = self.delivery_instruction(message).await;
        self.submit(instruction).await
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
            data: inbox_process(message),
        }
    }

    async fn submit(&mut self, instruction: Instruction) -> Result<(), BanksClientError> {
        submit_signed(&mut self.context, instruction, &[]).await
    }

    async fn submit_as_authority(
        &mut self,
        instruction: Instruction,
    ) -> Result<(), BanksClientError> {
        submit_signed(&mut self.context, instruction, &[&self.upgrade_authority]).await
    }

    async fn configure(&mut self, instruction: RouterInstruction) -> Result<(), BanksClientError> {
        let instruction =
            router_config_instruction(ROUTER, self.upgrade_authority.pubkey(), instruction)
                .unwrap();
        self.submit_as_authority(instruction).await
    }

    async fn account(&mut self, key: Pubkey) -> Option<Account> {
        self.context.banks_client.get_account(key).await.unwrap()
    }

    async fn dispatched_message(&mut self, unique: &Keypair) -> HyperlaneMessage {
        let key = Pubkey::find_program_address(
            mailbox_dispatched_message_pda_seeds!(&unique.pubkey()),
            &mailbox_id(),
        )
        .0;
        let account = self.account(key).await.unwrap();
        let data = DispatchedMessageAccount::fetch(&mut account.data.as_slice())
            .unwrap()
            .into_inner();
        HyperlaneMessage::read_from(&mut data.encoded_message.as_slice()).unwrap()
    }

    async fn recipient_ism(&mut self) -> Pubkey {
        get_recipient_ism(
            &mut self.context.banks_client,
            &self.context.payer,
            &self.mailbox,
            ROUTER,
        )
        .await
        .unwrap()
    }

    fn ism_client(&self) -> TestIsmTestClient {
        TestIsmTestClient::new(
            self.context.banks_client.clone(),
            self.context.payer.insecure_clone(),
        )
    }

    fn fund(&mut self, address: Pubkey, lamports: u64) {
        self.context.set_account(
            &address,
            &Account {
                lamports,
                ..Account::default()
            }
            .into(),
        );
    }

    async fn router_config(&mut self) -> RouterConfig {
        let account = self.account(config_address(&ROUTER).0).await.unwrap();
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
        let account = self.account(self.token).await.unwrap();
        *HyperlaneTokenAccount::<NativePlugin>::fetch(&mut account.data.as_slice())
            .unwrap()
            .into_inner()
    }

    async fn delivered(&mut self, message: &HyperlaneMessage) -> bool {
        self.account(processed_message(message)).await.is_some()
    }
}

#[tokio::test]
async fn requires_upgrade_authority_to_initialize() {
    let mut test = TestContext::uninitialized().await;
    let payer = test.context.payer.pubkey();
    let mut forged = test.init(WARP, payer);
    assert_instruction_error(
        test.submit(forged.clone()).await,
        InstructionError::MissingRequiredSignature,
    );
    assert!(test.account(config_address(&ROUTER).0).await.is_none());

    // A forged account with a matching authority cannot replace canonical ProgramData.
    let fake = Pubkey::new_unique();
    test.context.set_account(
        &fake,
        &rent_exempt_account(
            solana_sdk_ids::bpf_loader_upgradeable::ID,
            bincode::serialize(&program_data(Some(payer))).unwrap(),
        )
        .into(),
    );
    forged.accounts[3].pubkey = fake;
    assert_instruction_error(
        test.submit(forged).await,
        InstructionError::InvalidAccountData,
    );
    let mut unsigned = test.init(mailbox_id(), test.upgrade_authority.pubkey());
    unsigned.accounts[4].is_signer = false;
    assert_instruction_error(
        test.submit(unsigned).await,
        InstructionError::MissingRequiredSignature,
    );
    test.initialize().await.unwrap();
    assert_eq!(test.router_config().await.mailbox, mailbox_id());
    let overwrite = test.init(WARP, test.upgrade_authority.pubkey());
    assert_instruction_error(
        test.submit_as_authority(overwrite).await,
        InstructionError::AccountAlreadyInitialized,
    );
}

#[tokio::test]
async fn rejects_wrong_programdata_owner_type_and_revoked_authority() {
    let mut test = TestContext::uninitialized().await;
    let authority = Some(test.upgrade_authority.pubkey());
    let loader = solana_sdk_ids::bpf_loader_upgradeable::ID;
    for (slot, (owner, state, error)) in (10..).zip([
        (
            Pubkey::new_unique(),
            program_data(authority),
            InstructionError::InvalidAccountData,
        ),
        (
            loader,
            UpgradeableLoaderState::Buffer {
                authority_address: authority,
            },
            InstructionError::MissingRequiredSignature,
        ),
        (
            loader,
            program_data(None),
            InstructionError::MissingRequiredSignature,
        ),
    ]) {
        test.context.warp_to_slot(slot).unwrap();
        test.context.set_account(
            &get_program_data_address(&ROUTER),
            &rent_exempt_account(owner, bincode::serialize(&state).unwrap()).into(),
        );
        assert_instruction_error(test.initialize().await, error);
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
    assert_instruction_error(
        test.deliver(&message).await,
        InstructionError::Custom(MailboxError::MessageAlreadyProcessed as u32),
    );
}

#[tokio::test]
async fn maintains_warp_route_through_mailbox() {
    let mut test = TestContext::new().await;
    test.fund(ica(), 1_000_000_000);

    let fee_salt = H256::zero();
    let fee_account = Pubkey::find_program_address(fee_account_pda_seeds!(fee_salt), &FEE).0;
    test.submit(
        init_fee_instruction(
            FEE,
            test.context.payer.pubkey(),
            fee_salt,
            Pubkey::new_unique(),
            FeeData::Leaf(LeafFeeConfig {
                strategy: FeeDataStrategy::Linear(FeeParams {
                    max_fee: 1,
                    half_amount: 1,
                }),
                signers: None,
            }),
            DESTINATION,
        )
        .unwrap(),
    )
    .await
    .unwrap();

    let ism = Pubkey::new_unique();
    let igp_program = Pubkey::new_unique();
    let igp_account = Pubkey::new_unique();
    let new_owner = Pubkey::new_unique();
    let fee_config = FeeConfig {
        fee_program: FEE,
        fee_account,
    };
    let batches = [
        vec![
            enroll_remote_routers_instruction(
                WARP,
                ica(),
                vec![RemoteRouterConfig {
                    domain: ORIGIN,
                    router: Some(H256::repeat_byte(7)),
                }],
            )
            .unwrap(),
            set_destination_gas_configs(
                WARP,
                ica(),
                vec![GasRouterConfig {
                    domain: ORIGIN,
                    gas: Some(200_000),
                }],
            )
            .unwrap(),
        ],
        vec![
            set_interchain_security_module_instruction(WARP, ica(), Some(ism)).unwrap(),
            set_igp_instruction(
                WARP,
                ica(),
                Some((igp_program, InterchainGasPaymasterType::Igp(igp_account))),
            )
            .unwrap(),
        ],
        vec![
            set_fee_config_instruction(WARP, ica(), mailbox_id(), Some(fee_config.clone()))
                .unwrap(),
        ],
        vec![transfer_ownership_instruction(WARP, ica(), Some(new_owner)).unwrap()],
    ];
    for (nonce, calls) in batches.into_iter().enumerate() {
        let message = message_with_nonce(
            body(calls.into_iter().map(native_call).collect()),
            nonce.try_into().unwrap(),
        );
        test.deliver(&message).await.unwrap();
        assert!(test.delivered(&message).await);
    }

    let state = test.token_state().await;
    assert_eq!(
        state.remote_routers.get(&ORIGIN),
        Some(&H256::repeat_byte(7))
    );
    assert_eq!(state.destination_gas.get(&ORIGIN), Some(&200_000));
    assert_eq!(state.interchain_security_module, Some(ism));
    assert_eq!(
        state.interchain_gas_paymaster,
        Some((igp_program, InterchainGasPaymasterType::Igp(igp_account)))
    );
    assert_eq!(state.fee_config, Some(fee_config));
    assert_eq!(state.owner, Some(new_owner));

    let stale_owner_call = message_with_nonce(
        body(vec![native_call(
            set_interchain_security_module_instruction(WARP, ica(), None).unwrap(),
        )]),
        4,
    );
    assert_instruction_error(
        test.deliver(&stale_owner_call).await,
        InstructionError::InvalidArgument,
    );
    assert!(!test.delivered(&stale_owner_call).await);
    assert_eq!(
        test.token_state().await.interchain_security_module,
        Some(ism)
    );
}

#[tokio::test]
async fn retries_route_expansion_after_funding_ica() {
    let mut test = TestContext::new().await;
    let message = message(body(vec![native_call(
        enroll_remote_routers_instruction(
            WARP,
            ica(),
            vec![RemoteRouterConfig {
                domain: ORIGIN,
                router: Some(H256::repeat_byte(7)),
            }],
        )
        .unwrap(),
    )]));
    assert!(test.deliver(&message).await.is_err());
    assert!(!test.delivered(&message).await);
    assert!(test.token_state().await.remote_routers.is_empty());

    test.fund(ica(), 1_000_000_000);
    test.context.warp_to_slot(100).unwrap();
    test.deliver(&message).await.unwrap();
    assert_eq!(
        test.token_state().await.remote_routers.get(&ORIGIN),
        Some(&H256::repeat_byte(7))
    );
    assert!(test.delivered(&message).await);
}

#[tokio::test]
async fn transfers_ownership_of_multiple_warp_routes_in_one_message() {
    let mut test = TestContext::new().await;
    let new_owner = Pubkey::new_unique();
    let calls = [WARP, SECOND_WARP]
        .into_iter()
        .map(|program_id| {
            native_call(transfer_ownership_instruction(program_id, ica(), Some(new_owner)).unwrap())
        })
        .collect();
    let message = message(body(calls));
    test.deliver(&message).await.unwrap();
    for program_id in [WARP, SECOND_WARP] {
        let token = Pubkey::find_program_address(hyperlane_token_pda_seeds!(), &program_id).0;
        let account = test.account(token).await.unwrap();
        let state = HyperlaneTokenAccount::<NativePlugin>::fetch(&mut account.data.as_slice())
            .unwrap()
            .into_inner();
        assert_eq!(state.owner, Some(new_owner));
    }
    assert!(test.delivered(&message).await);
}

#[tokio::test]
async fn executes_calls_in_order_and_rolls_back_a_failed_batch() {
    let mut test = TestContext::new().await;
    let new_owner = Pubkey::new_unique();
    let new_ism = Pubkey::new_unique();
    let transfer =
        native_call(transfer_ownership_instruction(WARP, ica(), Some(new_owner)).unwrap());
    let set_ism = native_call(
        set_interchain_security_module_instruction(WARP, ica(), Some(new_ism)).unwrap(),
    );
    let revoked = message(body(vec![transfer.clone(), set_ism.clone()]));
    assert!(test.deliver(&revoked).await.is_err());
    let state = test.token_state().await;
    assert_eq!(state.owner, Some(ica()));
    assert_eq!(
        state.interchain_security_module,
        Some(hyperlane_sealevel_test_ism::id())
    );
    assert!(!test.delivered(&revoked).await);

    let ordered = message(body(vec![set_ism, transfer]));
    test.deliver(&ordered).await.unwrap();
    let state = test.token_state().await;
    assert_eq!(state.interchain_security_module, Some(new_ism));
    assert_eq!(state.owner, Some(new_owner));
    assert!(test.delivered(&ordered).await);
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
        test.recipient_ism().await,
        hyperlane_sealevel_test_ism::id()
    );

    let mut custom = body(vec![]);
    custom.ism = Pubkey::new_unique().to_bytes().into();
    let rejected = message(custom);
    assert!(handle_account_metas(&ROUTER, &handle(&rejected)).is_err());
    let accepted = message(body(vec![]));
    let mut delivery = test.delivery_instruction(&accepted).await;
    // Keep valid delivery metas and substitute the rejected payload and its replay PDA.
    delivery.accounts[4].pubkey = processed_message(&rejected);
    delivery.data = inbox_process(&rejected);
    assert_instruction_error(
        test.submit(delivery).await,
        InstructionError::InvalidInstructionData,
    );
    assert!(!test.delivered(&rejected).await);

    let delivery = test.delivery_instruction(&accepted).await;
    let mut ism = test.ism_client();
    ism.set_accept(false).await.unwrap();
    assert!(test.submit(delivery).await.is_err());
    assert!(!test.delivered(&accepted).await);
    ism.set_accept(true).await.unwrap();
    let previous = test
        .context
        .banks_client
        .get_latest_blockhash()
        .await
        .unwrap();
    // ProgramTest waits for a new blockhash, so this retry gets a distinct signature.
    test.context
        .banks_client
        .get_new_latest_blockhash(&previous)
        .await
        .unwrap();
    test.deliver(&accepted).await.unwrap();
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
    assert_eq!(test.recipient_ism().await, next_default);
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
    for (key, signer, error) in [
        (
            test.context.payer.pubkey(),
            true,
            InstructionError::InvalidArgument,
        ),
        (authority, false, InstructionError::MissingRequiredSignature),
    ] {
        let mut accounts = vec![AccountMeta::new_readonly(key, signer)];
        accounts.extend(handle_account_metas(&ROUTER, &handle(&message)).unwrap());
        let direct = Instruction {
            program_id: ROUTER,
            accounts,
            data: MessageRecipientInstruction::Handle(handle(&message))
                .encode()
                .unwrap(),
        };
        assert_instruction_error(test.submit(direct).await, error);
    }
    let delivery = test.delivery_instruction(&message).await;
    let mut ism = test.ism_client();
    ism.set_accept(false).await.unwrap();
    assert!(test.submit(delivery).await.is_err());
    assert_eq!(test.token_state().await.owner, Some(ica()));
    assert!(!test.delivered(&message).await);
}

#[tokio::test]
async fn handle_rejects_a_substituted_ica_authority() {
    let mut test = TestContext::new().await;
    let message = message(body(vec![]));
    let mut delivery = test.delivery_instruction(&message).await;
    for meta in &mut delivery.accounts {
        if meta.pubkey == ica() {
            meta.pubkey = test.context.payer.pubkey();
        }
    }
    assert_instruction_error(
        test.submit(delivery).await,
        InstructionError::InvalidArgument,
    );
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
    assert_instruction_error(
        test.submit(instruction).await,
        InstructionError::InvalidArgument,
    );
}

fn v3_message(vector: &str) -> HyperlaneMessage {
    let bytes = hex::decode(vector.trim().strip_prefix("0x").unwrap()).unwrap();
    HyperlaneMessage::read_from(&mut bytes.as_slice()).unwrap()
}

#[tokio::test]
async fn retries_evm_v3_transfer_after_funding_the_ica() {
    let mut test = TestContext::new().await;
    let message = v3_message(include_str!(
        "../../../../../vectors/ica-v3-evm-to-sealevel.hex"
    ));
    let owner = H256::from_low_u64_be(0xabcd);
    let (authority, _) =
        interchain_account_address(&ROUTER, ORIGIN, &owner, &message.sender, &H256::zero());
    assert!(test.deliver(&message).await.is_err());
    assert!(!test.delivered(&message).await);
    test.fund(authority, 100_000_000);
    // Retry the same message with a fresh transaction signature.
    test.context.warp_to_slot(100).unwrap();
    test.deliver(&message).await.unwrap();
    assert!(test.delivered(&message).await);
    assert_lamports(
        &mut test.context.banks_client,
        &Pubkey::new_from_array([7; 32]),
        1_000_000,
    )
    .await;
}

#[tokio::test]
async fn basic_call_remote_matches_evm_v3_delivery() {
    let mut test = TestContext::new().await;
    let expected = v3_message(include_str!(
        "../../../../../vectors/ica-v3-sealevel-to-evm.hex"
    ));
    test.configure(RouterInstruction::EnrollRemoteRouter(
        ORIGIN,
        expected.recipient,
    ))
    .await
    .unwrap();
    let owner = Keypair::new_from_array([3; 32]);
    let unique = Keypair::new();
    let mut calldata = vec![0xdb, 0x80, 0x81, 0x3f]; // set(bytes32)
    calldata.extend_from_slice(H256::from_low_u64_be(0x42).as_bytes());
    let instruction = call_remote_instruction(
        ROUTER,
        mailbox_id(),
        owner.pubkey(),
        test.context.payer.pubkey(),
        unique.pubkey(),
        CallRemote {
            destination: ORIGIN,
            calls: vec![Call {
                to: H256::from_low_u64_be(0xcafe),
                value: U256::zero(),
                data: calldata,
            }],
        },
    )
    .unwrap();
    submit_signed(&mut test.context, instruction, &[&owner, &unique])
        .await
        .unwrap();
    assert_eq!(
        test.dispatched_message(&unique).await.to_vec(),
        expected.to_vec()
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
    assert!(test.deliver(&message).await.is_err());
    assert!(!test.delivered(&message).await);
    assert!(test.account(recipient).await.is_none());
}

#[tokio::test]
async fn enrollment_matches_evm_immutability_and_unenrollment() {
    use RouterInstruction::*;

    let mut test = TestContext::new().await;
    assert_eq!(
        test.query::<Option<Pubkey>>(GetOwner).await,
        Some(test.upgrade_authority.pubkey())
    );
    assert_eq!(test.query::<H256>(Routers(1)).await, H256::zero());
    assert_eq!(test.query::<H256>(Isms(1)).await, H256::zero());
    let existing = remote(1, 31, 32);
    test.configure(EnrollRemoteRouterAndIsm(existing.clone()))
        .await
        .unwrap();
    assert_eq!(test.query::<H256>(Routers(1)).await, existing.router);
    assert_eq!(test.query::<H256>(Isms(1)).await, existing.ism);
    assert!(test
        .configure(EnrollRemoteRouter(1, H256::zero()))
        .await
        .is_err());
    // Change the blockhash so this replay is executed, not deduplicated.
    test.context.warp_to_slot(10).unwrap();
    assert!(test
        .configure(EnrollRemoteRouterAndIsm(existing.clone()))
        .await
        .is_err());
    test.configure(EnrollRemoteRouters(vec![
        (3, [33; 32].into()),
        (2, [34; 32].into()),
    ]))
    .await
    .unwrap();
    test.configure(EnrollRemoteRouterAndIsms(vec![
        remote(4, 35, 0),
        remote(5, 36, 37),
    ]))
    .await
    .unwrap();
    assert_eq!(test.query::<Vec<u32>>(Domains).await, vec![1, 2, 3, 4, 5]);
    let state = test.router_config().await;
    assert!(!state.isms.contains_key(&2));
    assert!(!state.isms.contains_key(&4));
    let config = test.account(config_address(&ROUTER).0).await.unwrap();
    assert!(Rent::default().is_exempt(config.lamports, config.data.len()));
    assert!(config.data.len() >= RouterConfigAccount::from(state).size());

    // Duplicate domains and late failures roll back the entire batch.
    for instruction in [
        EnrollRemoteRouterAndIsms(vec![remote(6, 38, 0), existing.clone()]),
        EnrollRemoteRouters(vec![(6, [38; 32].into()), (6, [39; 32].into())]),
        UnenrollRemoteRouters(vec![2, 99]),
    ] {
        assert_instruction_error(
            test.configure(instruction).await,
            InstructionError::InvalidArgument,
        );
    }
    assert_eq!(
        test.account(config_address(&ROUTER).0).await.unwrap(),
        config
    );

    test.configure(UnenrollRemoteRouters(vec![2, 3]))
        .await
        .unwrap();
    let state = test.router_config().await;
    assert!(!state.isms.contains_key(&2));
    assert!(!state.isms.contains_key(&3));
    test.configure(EnrollRemoteRouter(2, [40; 32].into()))
        .await
        .unwrap();
    test.configure(UnenrollRemoteRouter(1)).await.unwrap();
    assert_eq!(test.router_config().await.isms.get(&1), Some(&existing.ism));
    assert_eq!(test.query::<H256>(Routers(1)).await, H256::zero());
    assert_eq!(test.query::<H256>(Isms(1)).await, existing.ism);
    assert!(test
        .configure(EnrollRemoteRouterAndIsm(RemoteRouterAndIsm {
            router: [41; 32].into(),
            ..existing
        }))
        .await
        .is_err());
    assert!(test.configure(UnenrollRemoteRouter(99)).await.is_err());
    assert_eq!(test.query::<Vec<u32>>(Domains).await, vec![2, 4, 5]);

    // EVM's guard compares values, not presence: an all-zero pair remains replaceable.
    test.configure(EnrollRemoteRouterAndIsms(vec![
        remote(7, 0, 0),
        remote(7, 42, 0),
    ]))
    .await
    .unwrap();
    assert_eq!(test.query::<H256>(Routers(7)).await, [42; 32].into());
}

#[tokio::test]
async fn configuration_requires_owner_signature_and_supports_ownership_transfer() {
    use RouterInstruction::*;

    let mut test = TestContext::new().await;
    let enrolled_domain = 3;
    let enrolled_router = H256::repeat_byte(3);
    test.configure(EnrollRemoteRouter(enrolled_domain, enrolled_router))
        .await
        .unwrap();
    for instruction in [
        EnrollRemoteRouter(1, [1; 32].into()),
        EnrollRemoteRouters(vec![]),
        EnrollRemoteRouterAndIsm(remote(2, 2, 3)),
        EnrollRemoteRouterAndIsms(vec![]),
        UnenrollRemoteRouter(enrolled_domain),
        UnenrollRemoteRouters(vec![enrolled_domain]),
        TransferOwnership(None),
    ] {
        let mut unsigned =
            router_config_instruction(ROUTER, test.upgrade_authority.pubkey(), instruction)
                .unwrap();
        unsigned.accounts[2].is_signer = false;
        assert_instruction_error(
            test.submit(unsigned.clone()).await,
            InstructionError::MissingRequiredSignature,
        );
        unsigned.accounts[2] = AccountMeta::new(test.context.payer.pubkey(), true);
        assert_instruction_error(
            test.submit(unsigned).await,
            InstructionError::InvalidArgument,
        );
    }
    let config = test.router_config().await;
    assert_eq!(config.routers.len(), 1);
    assert_eq!(config.router(enrolled_domain), enrolled_router);
    let mut wrong_config = router_config_instruction(
        ROUTER,
        test.upgrade_authority.pubkey(),
        EnrollRemoteRouter(1, [1; 32].into()),
    )
    .unwrap();
    wrong_config.accounts[1].pubkey = test.token;
    assert_instruction_error(
        test.submit_as_authority(wrong_config).await,
        InstructionError::InvalidArgument,
    );

    let new_owner = test.context.payer.pubkey();
    test.configure(TransferOwnership(Some(new_owner)))
        .await
        .unwrap();
    assert_eq!(
        test.query::<Option<Pubkey>>(GetOwner).await,
        Some(new_owner)
    );
    assert!(test
        .configure(EnrollRemoteRouter(1, [1; 32].into()))
        .await
        .is_err());
    let enroll =
        router_config_instruction(ROUTER, new_owner, EnrollRemoteRouter(1, [2; 32].into()))
            .unwrap();
    test.submit(enroll).await.unwrap();
    test.submit(router_config_instruction(ROUTER, new_owner, TransferOwnership(None)).unwrap())
        .await
        .unwrap();
    assert_eq!(test.query::<Option<Pubkey>>(GetOwner).await, None);
    assert!(test
        .submit(router_config_instruction(ROUTER, new_owner, UnenrollRemoteRouter(1)).unwrap())
        .await
        .is_err());
}

#[tokio::test]
async fn dispatch_and_delivery_with_many_enrolled_domains() {
    let mut test = TestContext::new().await;
    // Regression: loading both maps twice exhausted the default SBF heap at 64
    // domains, even with empty calls. Enroll individually within the CU budget.
    for domain in 1..=64 {
        test.configure(RouterInstruction::EnrollRemoteRouterAndIsm(remote(
            domain, 61, 62,
        )))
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
    submit_signed(&mut test.context, instruction, &[&unique])
        .await
        .unwrap();

    // Incoming verification and execution need only the mailbox, not the maps.
    let new_owner = Pubkey::new_unique();
    let call = transfer_ownership_instruction(WARP, ica(), Some(new_owner)).unwrap();
    let incoming = message(body(vec![native_call(call)]));
    test.deliver(&incoming).await.unwrap();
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
        remote(ORIGIN, 61, 62),
        remote(2, 63, 0),
        remote(3, 0, 0),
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
        submit_signed(&mut test.context, instruction, &[&caller, &unique])
            .await
            .unwrap();
        let message = test.dispatched_message(&unique).await;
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
        assert!(
            submit_signed(&mut test.context, instruction, &[&caller, &unique])
                .await
                .is_err()
        );
        assert!(test.account(dispatched).await.is_none());
    }
    // Outgoing enrollment never becomes an incoming allowlist or incoming ISM override.
    let incoming = message(body(vec![]));
    test.deliver(&incoming).await.unwrap();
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
    for (missing_signer, signer) in [(1, &unique_message), (8, &owner)] {
        let mut unsigned = instruction.clone();
        unsigned.accounts[missing_signer].is_signer = false;
        assert!(submit_signed(&mut test.context, unsigned, &[signer])
            .await
            .is_err());
    }
    let mut wrong_storage = instruction.clone();
    wrong_storage.accounts[9].pubkey = Pubkey::new_unique();
    assert!(
        submit_signed(&mut test.context, wrong_storage, &[&owner, &unique_message])
            .await
            .is_err()
    );
    submit_signed(&mut test.context, instruction, &[&owner, &unique_message])
        .await
        .unwrap();
    let message = test.dispatched_message(&unique_message).await;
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
        assert_eq!(
            submit_signed(&mut test.context, instruction, &[unique])
                .await
                .is_ok(),
            succeeds
        );
        let message = test.dispatched_message(unique).await;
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
    test.fund(ica(), 100_000_000);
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
        let error = test.deliver(&message).await.unwrap_err();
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
    test.fund(foreign_signer_key, 1_000_000);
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
        delivery.accounts[4].pubkey = processed_message(&message);
        delivery.data = inbox_process(&message);
        assert_instruction_error(test.submit(delivery).await, expected_error);
        assert!(!test.delivered(&message).await);
    }
    assert_eq!(test.token_state().await.owner, Some(ica()));
}

#[test]
fn derives_separate_authorities_for_all_identity_fields() {
    let identity = body(vec![]);
    let owner = identity.owner;
    let sender = H256::repeat_byte(22);
    let salt = identity.salt;
    let expected = Pubkey::find_program_address(
        &[
            b"ica",
            &ORIGIN.to_be_bytes(),
            owner.as_bytes(),
            sender.as_bytes(),
            &[0; 32],
            salt.as_bytes(),
        ],
        &ROUTER,
    );
    assert_eq!(
        interchain_account_address(&ROUTER, ORIGIN, &owner, &sender, &salt),
        expected
    );
    for (origin, owner, sender, salt) in [
        (ORIGIN + 1, owner, sender, salt),
        (ORIGIN, H256::repeat_byte(12), sender, salt),
        (ORIGIN, owner, H256::repeat_byte(23), salt),
        (ORIGIN, owner, sender, H256::repeat_byte(1)),
    ] {
        assert_ne!(
            interchain_account_address(&ROUTER, origin, &owner, &sender, &salt).0,
            ica()
        );
    }
    assert_ne!(config_address(&ROUTER).0, ica());
}

#[test]
fn rejects_handle_account_metas_exceeding_return_data_limit() {
    // Config, ICA, target program, and 27 CPI accounts need 1,025 bytes of return data.
    let call = native_call(Instruction {
        program_id: WARP,
        accounts: (0..27)
            .map(|_| AccountMeta::new_readonly(Pubkey::new_unique(), false))
            .collect(),
        data: vec![],
    });
    let query = MessageRecipientInstruction::HandleAccountMetas(handle(&message(body(vec![call]))));
    assert_eq!(
        router_processor(&ROUTER, &[], &query.encode().unwrap()),
        Err(ProgramError::AccountDataTooSmall)
    );
}
