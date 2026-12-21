use std::{collections::BTreeMap, fs::File, path::Path};

use serde::{Deserialize, Serialize};
use solana_program::{instruction::Instruction, pubkey::Pubkey};

use crate::{
    artifacts::{write_json, SingularProgramIdArtifact},
    cmd_utils::{create_new_directory, deploy_program},
    context::TransactionTooLarge,
    core::adjust_gas_price_if_needed,
    CompositeIsmCmd, CompositeIsmSubCmd, Context,
};
use hyperlane_core::{H160, H256, U256};
use hyperlane_sealevel_composite_ism::{
    accounts::{CompositeIsmAccount, DomainIsmAccount, IsmNode},
    instruction::{
        initialize_instruction, remove_domain_ism_instruction, set_domain_ism_instruction,
        transfer_ownership_instruction, update_config_instruction,
    },
};

/// JSON-friendly mirror of [`IsmNode`].
///
/// Uses `"type"` as the discriminant tag with camelCase variant names,
/// matching the config file format described in `README.md`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub(crate) enum IsmNodeConfig {
    TrustedRelayer {
        #[serde(with = "crate::serde::serde_pubkey")]
        relayer: Pubkey,
    },
    MultisigMessageId {
        validators: Vec<H160>,
        threshold: u8,
    },
    Aggregation {
        threshold: u8,
        sub_isms: Vec<IsmNodeConfig>,
    },
    Routing {
        /// Per-domain ISM configs.  Keys are origin domain IDs.
        ///
        /// This field exists only in the CLI config file — it is not stored in
        /// the root ISM node on-chain.  During `deploy` and `update`, each entry
        /// is submitted as a separate `SetDomainIsm` transaction after the root
        /// `Initialize` / `UpdateConfig` transaction.
        /// JSON object keys must be strings, so domain IDs are stored as decimal
        /// strings (e.g. `"1399811149"`).  `collect_domain_isms` parses them to u32.
        #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
        domains: BTreeMap<String, IsmNodeConfig>,
    },
    /// Like `Routing`, but falls back to a statically-configured composite ISM
    /// when no per-domain ISM is configured for the incoming message's origin.
    FallbackRouting {
        #[serde(with = "crate::serde::serde_pubkey")]
        fallback_ism: Pubkey,
        /// Per-domain ISM configs (same semantics as `Routing.domains`).
        #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
        domains: BTreeMap<String, IsmNodeConfig>,
    },
    Test {
        accept: bool,
    },
    Pausable {
        paused: bool,
    },
    AmountRouting {
        /// Big-endian u256 as a `"0x..."` hex string (64 hex chars = 32 bytes).
        #[serde(with = "serde_u256_decimal")]
        threshold: [u8; 32],
        lower: Box<IsmNodeConfig>,
        upper: Box<IsmNodeConfig>,
    },
    /// Config-only view of a RateLimited node.  Mutable state (`filled_level`,
    /// `last_updated`) is omitted — it is managed on-chain and reset on each
    /// `UpdateConfig` / `SetDomainIsm`.
    RateLimited {
        /// Message units (the remote decimals). Accepts a JSON number (u64) or a
        /// base-10 string (full U256 range); always written as a string.
        #[serde(with = "serde_u256_decimal_str")]
        max_capacity: U256,
        #[serde(with = "crate::serde::serde_pubkey")]
        mailbox: Pubkey,
        #[serde(skip_serializing_if = "Option::is_none")]
        recipient: Option<H256>,
    },
}

impl From<IsmNodeConfig> for IsmNode {
    fn from(val: IsmNodeConfig) -> Self {
        match val {
            IsmNodeConfig::TrustedRelayer { relayer } => IsmNode::TrustedRelayer { relayer },
            IsmNodeConfig::MultisigMessageId {
                validators,
                threshold,
            } => IsmNode::MultisigMessageId {
                validators,
                threshold,
            },
            IsmNodeConfig::Aggregation {
                threshold,
                sub_isms,
            } => IsmNode::Aggregation {
                threshold,
                sub_isms: sub_isms.into_iter().map(Into::into).collect(),
            },
            IsmNodeConfig::Routing {
                domains: _, // domain ISMs are submitted via SetDomainIsm, not stored in the root node
            } => IsmNode::Routing,
            IsmNodeConfig::FallbackRouting {
                fallback_ism,
                domains: _,
            } => IsmNode::FallbackRouting { fallback_ism },
            IsmNodeConfig::Test { accept } => IsmNode::Test { accept },
            IsmNodeConfig::Pausable { paused } => IsmNode::Pausable { paused },
            IsmNodeConfig::AmountRouting {
                threshold,
                lower,
                upper,
            } => IsmNode::AmountRouting {
                threshold: U256::from_big_endian(&threshold),
                lower: Box::new(IsmNode::from(*lower)),
                upper: Box::new(IsmNode::from(*upper)),
            },
            IsmNodeConfig::RateLimited {
                max_capacity,
                mailbox,
                recipient,
            } => IsmNode::RateLimited {
                max_capacity,
                mailbox,
                recipient,
                filled_level: max_capacity, // start full; reset by UpdateConfig/SetDomainIsm
                last_updated: 0,
            },
        }
    }
}

impl TryFrom<IsmNode> for IsmNodeConfig {
    type Error = String;

    fn try_from(val: IsmNode) -> Result<Self, Self::Error> {
        match val {
            IsmNode::TrustedRelayer { relayer } => Ok(IsmNodeConfig::TrustedRelayer { relayer }),
            IsmNode::MultisigMessageId {
                validators,
                threshold,
            } => Ok(IsmNodeConfig::MultisigMessageId {
                validators,
                threshold,
            }),
            IsmNode::Aggregation {
                threshold,
                sub_isms,
            } => {
                let sub_isms: Result<Vec<_>, _> =
                    sub_isms.into_iter().map(IsmNodeConfig::try_from).collect();
                Ok(IsmNodeConfig::Aggregation {
                    threshold,
                    sub_isms: sub_isms?,
                })
            }
            IsmNode::Routing => Ok(IsmNodeConfig::Routing {
                domains: BTreeMap::new(), // on-chain node has no domain map; domain PDAs are separate
            }),
            IsmNode::FallbackRouting { fallback_ism } => Ok(IsmNodeConfig::FallbackRouting {
                fallback_ism,
                domains: BTreeMap::new(),
            }),
            IsmNode::Test { accept } => Ok(IsmNodeConfig::Test { accept }),
            IsmNode::Pausable { paused } => Ok(IsmNodeConfig::Pausable { paused }),
            IsmNode::AmountRouting {
                threshold,
                lower,
                upper,
            } => {
                let mut threshold_bytes = [0u8; 32];
                threshold.to_big_endian(&mut threshold_bytes);
                Ok(IsmNodeConfig::AmountRouting {
                    threshold: threshold_bytes,
                    lower: Box::new(IsmNodeConfig::try_from(*lower)?),
                    upper: Box::new(IsmNodeConfig::try_from(*upper)?),
                })
            }
            IsmNode::RateLimited {
                max_capacity,
                mailbox,
                recipient,
                ..
            } => Ok(IsmNodeConfig::RateLimited {
                max_capacity,
                mailbox,
                recipient,
            }),
        }
    }
}

/// Serde helper: serializes `[u8; 32]` as `"0x<64 hex chars>"`.
mod serde_u256_decimal {
    use hyperlane_core::U256;
    use serde::{Deserialize, Deserializer, Serializer};

    pub fn serialize<S: Serializer>(bytes: &[u8; 32], ser: S) -> Result<S::Ok, S::Error> {
        let u = U256::from_big_endian(bytes);
        ser.serialize_str(&u.to_string())
    }

    pub fn deserialize<'de, D: Deserializer<'de>>(de: D) -> Result<[u8; 32], D::Error> {
        let s = String::deserialize(de)?;
        let u = U256::from_dec_str(&s).map_err(serde::de::Error::custom)?;
        let mut bytes = [0u8; 32];
        u.to_big_endian(&mut bytes);
        Ok(bytes)
    }
}

/// Recursively walks an `IsmNodeConfig` tree and returns the domain ISM map
/// from the first `Routing` node found, as a `Vec<(domain, IsmNodeConfig)>`.
///
/// Returns an empty vec if there is no `Routing` node or its `domains` map is
/// empty.  Since the program enforces at most one `Routing` node per
/// deployment, this always collects at most one batch of domain ISMs.
fn collect_domain_isms(config: &IsmNodeConfig) -> Vec<(u32, IsmNodeConfig)> {
    match config {
        IsmNodeConfig::Routing { domains, .. } | IsmNodeConfig::FallbackRouting { domains, .. } => {
            domains
                .iter()
                .map(|(k, v)| {
                    let domain = k
                        .parse::<u32>()
                        .unwrap_or_else(|_| panic!("domain key {k:?} is not a valid u32"));
                    (domain, v.clone())
                })
                .collect()
        }
        IsmNodeConfig::Aggregation { sub_isms, .. } => {
            sub_isms.iter().flat_map(collect_domain_isms).collect()
        }
        IsmNodeConfig::AmountRouting { lower, upper, .. } => {
            let mut result = collect_domain_isms(lower);
            result.extend(collect_domain_isms(upper));
            result
        }
        _ => vec![],
    }
}

pub(crate) fn process_composite_ism_cmd(mut ctx: Context, cmd: CompositeIsmCmd) {
    match cmd.cmd {
        CompositeIsmSubCmd::Deploy(deploy) => {
            adjust_gas_price_if_needed(&deploy.chain, &mut ctx);

            let environments_dir = create_new_directory(
                &deploy.env_args.environments_dir,
                &deploy.env_args.environment,
            );
            let ism_dir = create_new_directory(&environments_dir, "composite-ism");
            let chain_dir = create_new_directory(&ism_dir, &deploy.chain);
            let key_dir = create_new_directory(&chain_dir, "keys");

            let root = load_config(&deploy.config_file);
            let program_id = deploy_composite_ism(
                &mut ctx,
                &deploy.built_so_dir,
                &key_dir,
                deploy.local_domain,
                root,
            );

            write_json::<SingularProgramIdArtifact>(
                &chain_dir.join("program-ids.json"),
                program_id.into(),
            );
        }
        CompositeIsmSubCmd::Update(update) => {
            let root = load_config(&update.config_file);
            let domain_isms = collect_domain_isms(&root);

            let instruction =
                update_config_instruction(update.program_id, ctx.payer_pubkey, root.into())
                    .unwrap();
            check_composite_ism_txns_fit(
                &ctx,
                update.program_id,
                instruction.clone(),
                &domain_isms,
            )
            .unwrap_or_else(|err| panic!("Composite ISM config is too large to update: {err}"));
            ctx.new_txn()
                .add_with_description(instruction, "Update composite ISM config".to_string())
                .send_with_payer();

            for (domain, ism_config) in &domain_isms {
                let instruction = set_domain_ism_instruction(
                    update.program_id,
                    ctx.payer_pubkey,
                    *domain,
                    ism_config.clone().into(),
                )
                .unwrap();
                ctx.new_txn()
                    .add_with_description(
                        instruction,
                        format!("Set domain ISM for origin domain {domain}"),
                    )
                    .send_with_payer();
            }

            // Remove domain PDAs that are no longer in the config.
            let new_domains: std::collections::HashSet<u32> =
                domain_isms.iter().map(|(d, _)| *d).collect();
            for existing_domain in existing_domain_ids(&ctx, update.program_id) {
                if !new_domains.contains(&existing_domain) {
                    let instruction = remove_domain_ism_instruction(
                        update.program_id,
                        ctx.payer_pubkey,
                        existing_domain,
                    )
                    .unwrap();
                    ctx.new_txn()
                        .add_with_description(
                            instruction,
                            format!("Remove domain ISM for origin domain {existing_domain}"),
                        )
                        .send_with_payer();
                }
            }
        }
        CompositeIsmSubCmd::Read(read) => {
            read_composite_ism(&ctx, read.program_id);
        }
        CompositeIsmSubCmd::SetDomainIsm(set_domain) => {
            let ism_node: IsmNode = load_config(&set_domain.config_file).into();
            let instruction = set_domain_ism_instruction(
                set_domain.program_id,
                ctx.payer_pubkey,
                set_domain.domain,
                ism_node,
            )
            .unwrap();
            ctx.new_txn()
                .add_with_description(
                    instruction,
                    format!("Set domain ISM for origin domain {}", set_domain.domain),
                )
                .send_with_payer();
        }
        CompositeIsmSubCmd::TransferOwnership(transfer_ownership) => {
            let instruction = transfer_ownership_instruction(
                transfer_ownership.program_id,
                ctx.payer_pubkey,
                Some(transfer_ownership.new_owner),
            )
            .unwrap();
            ctx.new_txn()
                .add_with_description(
                    instruction,
                    format!("Transfer ownership to {}", transfer_ownership.new_owner),
                )
                .send_with_payer();
        }
    }
}

/// Cap on the validators of a `multisigMessageId` node, the same as the svm-sdk's
/// `MAX_ROUTING_MESSAGE_ID_MULTISIG_VALIDATORS_PER_DOMAIN`: well below what fits in one
/// transaction, so composite ISM setup transactions stay small.
const MAX_MULTISIG_VALIDATORS: usize = 24;

/// Cap on the threshold of a `multisigMessageId` node, the same as the svm-sdk's
/// `MAX_ROUTING_MESSAGE_ID_MULTISIG_THRESHOLD`.
const MAX_MULTISIG_THRESHOLD: u8 = 8;

/// Checks the validator and threshold caps on every `multisigMessageId` node of the
/// tree, including nested and per-domain ISMs.
fn validate_multisig_caps(config: &IsmNodeConfig) -> Result<(), String> {
    match config {
        IsmNodeConfig::MultisigMessageId {
            validators,
            threshold,
        } => {
            if validators.len() > MAX_MULTISIG_VALIDATORS {
                return Err(format!(
                    "multisigMessageId has {} validators, above the cap of {MAX_MULTISIG_VALIDATORS}",
                    validators.len()
                ));
            }
            if *threshold > MAX_MULTISIG_THRESHOLD {
                return Err(format!(
                    "multisigMessageId threshold ({threshold}) is above the cap of {MAX_MULTISIG_THRESHOLD}"
                ));
            }
            Ok(())
        }
        IsmNodeConfig::Aggregation { sub_isms, .. } => {
            sub_isms.iter().enumerate().try_for_each(|(index, ism)| {
                validate_multisig_caps(ism)
                    .map_err(|err| format!("aggregation sub-ISM {index}: {err}"))
            })
        }
        IsmNodeConfig::AmountRouting { lower, upper, .. } => {
            validate_multisig_caps(lower).map_err(|err| format!("amountRouting lower: {err}"))?;
            validate_multisig_caps(upper).map_err(|err| format!("amountRouting upper: {err}"))
        }
        IsmNodeConfig::Routing { domains, .. } | IsmNodeConfig::FallbackRouting { domains, .. } => {
            domains.iter().try_for_each(|(domain, ism)| {
                validate_multisig_caps(ism).map_err(|err| format!("domain {domain}: {err}"))
            })
        }
        IsmNodeConfig::TrustedRelayer { .. }
        | IsmNodeConfig::Test { .. }
        | IsmNodeConfig::Pausable { .. }
        | IsmNodeConfig::RateLimited { .. } => Ok(()),
    }
}

pub(crate) fn load_config(config_file: &Path) -> IsmNodeConfig {
    let file = File::open(config_file).expect("Failed to open config file");
    let config: IsmNodeConfig =
        serde_json::from_reader(file).expect("Failed to parse config file as IsmNodeConfig");
    validate_multisig_caps(&config)
        .unwrap_or_else(|err| panic!("Invalid composite ISM config: {err}"));
    config
}

/// A composite ISM setup transaction: the root config, or one origin domain's ISM.
#[derive(Debug)]
pub(crate) enum CompositeIsmTxn {
    Root,
    Domain(u32),
}

/// A composite ISM setup transaction that is too large to send.
#[derive(Debug)]
pub(crate) struct CompositeIsmTxnTooLarge {
    pub txn: CompositeIsmTxn,
    pub source: TransactionTooLarge,
}

impl std::fmt::Display for CompositeIsmTxnTooLarge {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self.txn {
            CompositeIsmTxn::Root => write!(f, "root config {}", self.source),
            CompositeIsmTxn::Domain(domain) => {
                write!(f, "domain {domain} ISM {}", self.source)
            }
        }
    }
}

impl std::error::Error for CompositeIsmTxnTooLarge {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        Some(&self.source)
    }
}

/// Size-checks the transactions that set up a composite ISM: the root instruction,
/// which goes first and so carries the context's initial instructions, then one
/// `SetDomainIsm` per domain. Run before anything is deployed or sent, so an oversized
/// tree can't leave a deployed program uninitialized or apply partially.
fn check_composite_ism_txns_fit(
    ctx: &Context,
    program_id: Pubkey,
    root_instruction: Instruction,
    domain_isms: &[(u32, IsmNodeConfig)],
) -> Result<(), CompositeIsmTxnTooLarge> {
    ctx.preview_txn()
        .add(root_instruction)
        .check_size_limit()
        .map_err(|source| CompositeIsmTxnTooLarge {
            txn: CompositeIsmTxn::Root,
            source,
        })?;
    for (domain, ism_config) in domain_isms {
        let instruction = set_domain_ism_instruction(
            program_id,
            ctx.payer_pubkey,
            *domain,
            ism_config.clone().into(),
        )
        .unwrap();
        ctx.preview_txn_without_initial_instructions()
            .add(instruction)
            .check_size_limit()
            .map_err(|source| CompositeIsmTxnTooLarge {
                txn: CompositeIsmTxn::Domain(*domain),
                source,
            })?;
    }
    Ok(())
}

pub(crate) fn deploy_composite_ism(
    ctx: &mut Context,
    built_so_dir: &Path,
    key_dir: &Path,
    local_domain: u32,
    root: IsmNodeConfig,
) -> Pubkey {
    // Check sizes before paying for the program deployment. Pubkeys have a fixed
    // width, so a placeholder program ID gives the same transaction sizes.
    let placeholder_program_id = Pubkey::new_unique();
    check_composite_ism_txns_fit(
        ctx,
        placeholder_program_id,
        initialize_instruction(
            placeholder_program_id,
            ctx.payer_pubkey,
            root.clone().into(),
        )
        .unwrap(),
        &collect_domain_isms(&root),
    )
    .unwrap_or_else(|err| panic!("Composite ISM config is too large to initialize: {err}"));

    let program_id = deploy_program(
        ctx.payer_keypair_path(),
        key_dir,
        "hyperlane_sealevel_composite_ism",
        built_so_dir
            .join("hyperlane_sealevel_composite_ism.so")
            .to_str()
            .unwrap(),
        &ctx.client.url(),
        local_domain,
    )
    .unwrap();

    println!("Deployed Composite ISM at program ID {}", program_id);

    let domain_isms = collect_domain_isms(&root);

    let instruction = initialize_instruction(program_id, ctx.payer_pubkey, root.into()).unwrap();
    ctx.new_txn()
        .add_with_description(
            instruction,
            format!(
                "Initializing Composite ISM with payer & owner {}",
                ctx.payer_pubkey
            ),
        )
        .send_with_payer();
    println!("Initialized Composite ISM at program ID {}", program_id);

    for (domain, ism_config) in &domain_isms {
        let instruction = set_domain_ism_instruction(
            program_id,
            ctx.payer_pubkey,
            *domain,
            ism_config.clone().into(),
        )
        .unwrap();
        ctx.new_txn()
            .add_with_description(
                instruction,
                format!("Set domain ISM for origin domain {domain}"),
            )
            .send_with_payer();
    }

    // Remove domain PDAs no longer in the config (only relevant on re-deploy).
    let new_domains: std::collections::HashSet<u32> = domain_isms.iter().map(|(d, _)| *d).collect();
    for existing_domain in existing_domain_ids(ctx, program_id) {
        if !new_domains.contains(&existing_domain) {
            let instruction =
                remove_domain_ism_instruction(program_id, ctx.payer_pubkey, existing_domain)
                    .unwrap();
            ctx.new_txn()
                .add_with_description(
                    instruction,
                    format!("Remove domain ISM for origin domain {existing_domain}"),
                )
                .send_with_payer();
        }
    }

    program_id
}

/// Returns the domain IDs of all domain PDAs currently registered on-chain for
/// the given composite ISM program.
fn existing_domain_ids(ctx: &Context, program_id: Pubkey) -> Vec<u32> {
    let storage_seeds: &[&[u8]] = &[b"hyperlane_ism", b"-", b"verify", b"-", b"account_metas"];
    let (storage_pda_key, _) = Pubkey::find_program_address(storage_seeds, &program_id);

    let all_accounts = ctx
        .client
        .get_program_accounts(&program_id)
        .expect("Failed to enumerate program accounts");

    let mut domains = Vec::new();
    for (pubkey, acct) in &all_accounts {
        if *pubkey == storage_pda_key {
            continue;
        }
        if let Ok(domain_storage) = DomainIsmAccount::fetch(&mut &acct.data[..]) {
            domains.push(domain_storage.into_inner().domain);
        }
    }
    domains
}

fn read_composite_ism(ctx: &Context, program_id: Pubkey) {
    let (storage_pda_key, _) = Pubkey::find_program_address(
        hyperlane_sealevel_interchain_security_module_interface::VERIFY_ACCOUNT_METAS_PDA_SEEDS,
        &program_id,
    );

    let account = ctx
        .client
        .get_account_with_commitment(&storage_pda_key, ctx.commitment)
        .expect("Failed to fetch storage PDA")
        .value
        .expect("Storage PDA not found — has the program been initialized?");

    let storage = CompositeIsmAccount::fetch(&mut &account.data[..])
        .expect("Failed to deserialize storage PDA")
        .into_inner();

    println!("owner: {:?}", storage.owner);

    match storage.root {
        Some(root) => {
            let mut config: IsmNodeConfig =
                IsmNodeConfig::try_from(root).expect("Failed to convert root ISM node to config");

            // Enumerate all domain PDAs by fetching every account owned by the
            // program.  Each DomainIsmStorage stores its own domain ID inline,
            // so no config file is needed to recover which domain each PDA covers.
            let all_accounts = ctx
                .client
                .get_program_accounts(&program_id)
                .expect("Failed to enumerate program accounts");

            // Build a map of domain → IsmNodeConfig from domain PDAs.
            let mut domain_map: BTreeMap<String, IsmNodeConfig> = BTreeMap::new();
            for (pubkey, acct) in &all_accounts {
                if *pubkey == storage_pda_key {
                    continue; // skip root storage PDA
                }
                if let Ok(domain_storage) = DomainIsmAccount::fetch(&mut &acct.data[..]) {
                    let s = domain_storage.into_inner();
                    if let Some(ism) = s.ism {
                        match IsmNodeConfig::try_from(ism) {
                            Ok(cfg) => {
                                domain_map.insert(s.domain.to_string(), cfg);
                            }
                            Err(e) => {
                                eprintln!("Skipping domain {} ISM: {}", s.domain, e);
                            }
                        }
                    }
                }
            }

            if !domain_map.is_empty() {
                inject_routing_domains(&mut config, &mut domain_map);
            }

            println!(
                "{}",
                serde_json::to_string_pretty(&config).expect("Failed to serialize config")
            );
        }
        None => println!("root: null (uninitialized)"),
    }
}

/// Recursively walks the config tree, and for the first `Routing` node found,
/// drains `domain_map` into its `domains` field.
fn inject_routing_domains(
    config: &mut IsmNodeConfig,
    domain_map: &mut BTreeMap<String, IsmNodeConfig>,
) {
    match config {
        IsmNodeConfig::Routing { domains, .. } | IsmNodeConfig::FallbackRouting { domains, .. } => {
            domains.append(domain_map);
        }
        IsmNodeConfig::Aggregation { sub_isms, .. } => {
            for sub in sub_isms.iter_mut() {
                if domain_map.is_empty() {
                    break;
                }
                inject_routing_domains(sub, domain_map);
            }
        }
        IsmNodeConfig::AmountRouting { lower, upper, .. } => {
            inject_routing_domains(lower, domain_map);
            if !domain_map.is_empty() {
                inject_routing_domains(upper, domain_map);
            }
        }
        _ => {}
    }
}

/// Serde helper: serializes a `U256` as a base-10 string and deserializes it
/// from either a base-10 string or a JSON number (u64), so configs written
/// before the U256 widening keep loading.
mod serde_u256_decimal_str {
    use hyperlane_core::U256;
    use serde::{Deserialize, Deserializer, Serializer};

    #[derive(Deserialize)]
    #[serde(untagged)]
    enum RateLimitCapacity {
        Number(u64),
        String(String),
    }

    pub fn serialize<S: Serializer>(value: &U256, ser: S) -> Result<S::Ok, S::Error> {
        ser.serialize_str(&value.to_string())
    }

    pub fn deserialize<'de, D: Deserializer<'de>>(de: D) -> Result<U256, D::Error> {
        match RateLimitCapacity::deserialize(de)? {
            RateLimitCapacity::Number(n) => Ok(U256::from(n)),
            RateLimitCapacity::String(s) => {
                U256::from_dec_str(&s).map_err(serde::de::Error::custom)
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use std::cell::RefCell;

    use solana_client::rpc_client::RpcClient;
    use solana_commitment_config::CommitmentConfig;

    use solana_sdk::signature::{Keypair, Signer};

    use super::*;
    use crate::context::{InstructionWithDescription, PayerKeypair, MAX_TRANSACTION_SIZE};

    fn multisig_and_limiter_root(validator_count: usize) -> IsmNode {
        IsmNode::Aggregation {
            threshold: 2,
            sub_isms: vec![
                IsmNode::MultisigMessageId {
                    validators: (0..validator_count)
                        .map(|i| H160::from_low_u64_be(i as u64 + 1))
                        .collect(),
                    threshold: 3,
                },
                IsmNode::RateLimited {
                    max_capacity: U256::exp10(24),
                    recipient: Some(H256::repeat_byte(0x11)),
                    filled_level: U256::exp10(24),
                    last_updated: 0,
                    mailbox: Pubkey::new_unique(),
                },
            ],
        }
    }

    fn test_context(payer: Option<Keypair>, initial_instructions: Vec<Instruction>) -> Context {
        let payer_pubkey = payer
            .as_ref()
            .map_or_else(Pubkey::new_unique, |keypair| keypair.pubkey());
        Context::new(
            RpcClient::new("http://127.0.0.1:0".to_string()),
            payer_pubkey,
            payer.map(|keypair| PayerKeypair {
                keypair,
                keypair_path: String::new(),
            }),
            CommitmentConfig::confirmed(),
            RefCell::new(
                initial_instructions
                    .into_iter()
                    .map(|instruction| InstructionWithDescription {
                        instruction,
                        description: None,
                    })
                    .collect(),
            ),
            false,
            false,
        )
    }

    fn initialize(ctx: &Context, program_id: Pubkey, validator_count: usize) -> Instruction {
        initialize_instruction(
            program_id,
            ctx.payer_pubkey,
            multisig_and_limiter_root(validator_count),
        )
        .unwrap()
    }

    #[test]
    fn a_root_with_a_limiter_fits_up_to_40_multisig_validators() {
        let ctx = test_context(Some(Keypair::new()), Vec::new());
        let program_id = Pubkey::new_unique();
        assert!(check_composite_ism_txns_fit(
            &ctx,
            program_id,
            initialize(&ctx, program_id, 40),
            &[]
        )
        .is_ok());

        let err =
            check_composite_ism_txns_fit(&ctx, program_id, initialize(&ctx, program_id, 41), &[])
                .expect_err("a 3-of-41 multisig plus a U256 limiter should not fit");
        assert!(matches!(err.txn, CompositeIsmTxn::Root));
        assert!(err.source.size > MAX_TRANSACTION_SIZE);
    }

    #[test]
    fn an_oversized_domain_ism_is_reported_with_its_domain() {
        let ctx = test_context(Some(Keypair::new()), Vec::new());
        let program_id = Pubkey::new_unique();
        let root = initialize_instruction(
            program_id,
            ctx.payer_pubkey,
            IsmNode::Pausable { paused: false },
        )
        .unwrap();
        let domain_isms = vec![(
            1_399_811_149,
            IsmNodeConfig::MultisigMessageId {
                validators: (0..60).map(|i| H160::from_low_u64_be(i + 1)).collect(),
                threshold: 3,
            },
        )];

        let err = check_composite_ism_txns_fit(&ctx, program_id, root, &domain_isms)
            .expect_err("a 3-of-60 domain multisig should not fit");
        assert!(matches!(err.txn, CompositeIsmTxn::Domain(1_399_811_149)));
        assert!(err
            .to_string()
            .starts_with("domain 1399811149 ISM transaction is"));
    }

    fn multisig(validator_count: u64, threshold: u8) -> IsmNodeConfig {
        IsmNodeConfig::MultisigMessageId {
            validators: (0..validator_count)
                .map(|i| H160::from_low_u64_be(i + 1))
                .collect(),
            threshold,
        }
    }

    #[test]
    fn multisig_caps_accept_24_validators_and_threshold_8() {
        assert!(validate_multisig_caps(&multisig(24, 8)).is_ok());
    }

    #[test]
    fn multisig_caps_reject_too_many_validators_or_too_high_a_threshold() {
        assert!(validate_multisig_caps(&multisig(25, 3))
            .unwrap_err()
            .contains("25 validators"));
        assert!(validate_multisig_caps(&multisig(24, 9))
            .unwrap_err()
            .contains("threshold (9)"));
    }

    #[test]
    fn multisig_caps_apply_to_nested_and_domain_isms() {
        let nested = IsmNodeConfig::Aggregation {
            threshold: 1,
            sub_isms: vec![IsmNodeConfig::Pausable { paused: false }, multisig(25, 3)],
        };
        assert!(validate_multisig_caps(&nested)
            .unwrap_err()
            .starts_with("aggregation sub-ISM 1:"));

        let amount_routing = |lower, upper| IsmNodeConfig::AmountRouting {
            threshold: [0u8; 32],
            lower: Box::new(lower),
            upper: Box::new(upper),
        };
        assert!(
            validate_multisig_caps(&amount_routing(multisig(25, 3), multisig(3, 2)))
                .unwrap_err()
                .starts_with("amountRouting lower:")
        );
        assert!(
            validate_multisig_caps(&amount_routing(multisig(3, 2), multisig(25, 3)))
                .unwrap_err()
                .starts_with("amountRouting upper:")
        );

        let routing = IsmNodeConfig::Routing {
            domains: BTreeMap::from([("1399811149".to_string(), multisig(25, 3))]),
        };
        assert!(validate_multisig_caps(&routing)
            .unwrap_err()
            .starts_with("domain 1399811149:"));
    }

    #[test]
    fn preview_txn_counts_the_initial_instructions_without_taking_them() {
        let ctx = test_context(
            Some(Keypair::new()),
            vec![Instruction::new_with_bytes(
                Pubkey::new_unique(),
                &[0; 64],
                vec![],
            )],
        );
        let instruction = Instruction::new_with_bytes(Pubkey::new_unique(), &[1; 8], vec![]);
        let with_initial = ctx.preview_txn().add(instruction.clone()).serialized_size();
        let without_initial = ctx
            .preview_txn_without_initial_instructions()
            .add(instruction.clone())
            .serialized_size();
        assert!(with_initial > without_initial);
        // The initial instructions are still there for the real first transaction.
        assert_eq!(
            ctx.new_txn().add(instruction).serialized_size(),
            with_initial
        );
    }

    #[test]
    fn rate_limited_config_round_trips_u256_capacity() {
        // 2^128 + 1: above u128, so only a U256 config can carry it.
        let capacity = "340282366920938463463374607431768211457";
        let json = serde_json::json!({
            "type": "rateLimited",
            "max_capacity": capacity,
            "mailbox": Pubkey::new_unique().to_string(),
            "recipient": format!("0x{}", "11".repeat(32)),
        });
        let config: IsmNodeConfig = serde_json::from_value(json).unwrap();

        let node = IsmNode::from(config);
        let IsmNode::RateLimited {
            max_capacity,
            filled_level,
            ..
        } = &node
        else {
            panic!("expected a RateLimited node");
        };
        assert_eq!(*max_capacity, U256::from_dec_str(capacity).unwrap());
        assert_eq!(filled_level, max_capacity);

        let back = serde_json::to_value(IsmNodeConfig::try_from(node).unwrap()).unwrap();
        assert_eq!(back["max_capacity"], capacity);
    }

    #[test]
    fn rate_limited_config_accepts_number_capacity_and_writes_string() {
        let json = serde_json::json!({
            "type": "rateLimited",
            "max_capacity": 10000,
            "mailbox": Pubkey::new_unique().to_string(),
            "recipient": format!("0x{}", "11".repeat(32)),
        });
        let config: IsmNodeConfig = serde_json::from_value(json).unwrap();
        let IsmNodeConfig::RateLimited { max_capacity, .. } = &config else {
            panic!("expected a RateLimited config");
        };
        assert_eq!(*max_capacity, U256::from(10_000));
        let back = serde_json::to_value(&config).unwrap();
        assert_eq!(back["max_capacity"], "10000");
    }

    #[test]
    fn rate_limited_config_accepts_string_capacity_and_writes_string() {
        let json = serde_json::json!({
            "type": "rateLimited",
            "max_capacity": "10000",
            "mailbox": Pubkey::new_unique().to_string(),
            "recipient": format!("0x{}", "11".repeat(32)),
        });
        let config: IsmNodeConfig = serde_json::from_value(json).unwrap();
        let IsmNodeConfig::RateLimited { max_capacity, .. } = &config else {
            panic!("expected a RateLimited config");
        };
        assert_eq!(*max_capacity, U256::from(10_000));
        let back = serde_json::to_value(&config).unwrap();
        assert_eq!(back["max_capacity"], "10000");
    }
}
