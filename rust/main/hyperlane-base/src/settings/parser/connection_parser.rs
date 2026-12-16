use std::{ops::Add, str::FromStr, time::Duration};

use eyre::eyre;
use hyperlane_sealevel::{
    validate_ccs_url, HeliusPriorityFeeLevel, HeliusPriorityFeeOracleConfig, NonEmptyAltAddresses,
    PriorityFeeOracleConfig, ProcessAltOverride, SealevelTransactionFormat,
    UniversalRouterRevealConfig,
};
use solana_sdk::pubkey::Pubkey;
use url::Url;

use h_eth::TransactionOverrides;

use hyperlane_core::config::{ConfigErrResultExt, OpSubmissionConfig};
use hyperlane_core::{config::ConfigParsingError, HyperlaneDomainProtocol, NativeToken};

use hyperlane_starknet as h_starknet;

use crate::settings::envs::*;
use crate::settings::ChainConnectionConf;

use super::{
    parse_base_and_override_urls, parse_cosmos_gas_price, parse_json_array, parse_matching_list,
    ValueParser,
};

#[allow(clippy::question_mark)] // TODO: `rustc` 1.80.1 clippy issue
pub fn build_ethereum_connection_conf(
    rpcs: &[Url],
    chain: &ValueParser,
    err: &mut ConfigParsingError,
    default_rpc_consensus_type: &str,
    operation_batch: OpSubmissionConfig,
) -> Option<ChainConnectionConf> {
    let Some(first_url) = rpcs.to_owned().clone().into_iter().next() else {
        return None;
    };
    let rpc_consensus_type = chain
        .chain(err)
        .get_opt_key("rpcConsensusType")
        .parse_string()
        .unwrap_or(default_rpc_consensus_type);

    let rpc_connection_conf = match rpc_consensus_type {
        "single" => Some(h_eth::RpcConnectionConf::Http {
            url: first_url.into(),
        }),
        "fallback" => Some(h_eth::RpcConnectionConf::HttpFallback {
            urls: rpcs.to_owned().clone().into(),
        }),
        "quorum" => Some(h_eth::RpcConnectionConf::HttpQuorum {
            urls: rpcs.to_owned().clone().into(),
        }),
        ty => Err(eyre!("unknown rpc consensus type `{ty}`"))
            .take_err(err, || (&chain.cwp).add("rpc_consensus_type")),
    };

    let transaction_overrides = chain
        .get_opt_key("transactionOverrides")
        .take_err(err, || (&chain.cwp).add("transaction_overrides"))
        .flatten()
        .map(|value_parser| TransactionOverrides {
            gas_price: value_parser
                .chain(err)
                .get_opt_key("gasPrice")
                .parse_u256()
                .end(),
            gas_limit: value_parser
                .chain(err)
                .get_opt_key("gasLimit")
                .parse_u256()
                .end(),
            max_fee_per_gas: value_parser
                .chain(err)
                .get_opt_key("maxFeePerGas")
                .parse_u256()
                .end(),
            max_priority_fee_per_gas: value_parser
                .chain(err)
                .get_opt_key("maxPriorityFeePerGas")
                .parse_u256()
                .end(),
            priority_fee_cap: value_parser
                .chain(err)
                .get_opt_key("priorityFeeCap")
                .parse_u256()
                .end(),
            priority_fee_percentile: value_parser
                .chain(err)
                .get_opt_key("priorityFeePercentile")
                .parse_f64()
                .end(),
            priority_fee_escalation_floor: value_parser
                .chain(err)
                .get_opt_key("priorityFeeEscalationFloor")
                .parse_u256()
                .end(),

            min_gas_price: value_parser
                .chain(err)
                .get_opt_key("minGasPrice")
                .parse_u256()
                .end(),
            min_fee_per_gas: value_parser
                .chain(err)
                .get_opt_key("minFeePerGas")
                .parse_u256()
                .end(),
            min_priority_fee_per_gas: value_parser
                .chain(err)
                .get_opt_key("minPriorityFeePerGas")
                .parse_u256()
                .end(),

            gas_price_multiplier_denominator: value_parser
                .chain(err)
                .get_opt_key("gasPriceMultiplierDenominator")
                .parse_u256()
                .end(),
            gas_price_multiplier_numerator: value_parser
                .chain(err)
                .get_opt_key("gasPriceMultiplierNumerator")
                .parse_u256()
                .end(),
            gas_price_cap_multiplier: value_parser
                .chain(err)
                .get_opt_key("gasPriceCapMultiplier")
                .parse_u256()
                .end(),

            gas_price_cap: value_parser
                .chain(err)
                .get_opt_key("gasPriceCap")
                .parse_u256()
                .end(),
            gas_limit_cap: value_parser
                .chain(err)
                .get_opt_key("gasLimitCap")
                .parse_u256()
                .end(),
        })
        .unwrap_or_default();
    // eth_feeHistory rejects percentiles outside [0, 100], which would defer every
    // submission. p0 is the zero-tip collapse; p100 can be an extreme MEV outlier.
    if let Some(percentile) = transaction_overrides.priority_fee_percentile {
        if !(percentile > 0.0 && percentile < 100.0) {
            err.push(
                (&chain.cwp)
                    .add("transaction_overrides")
                    .add("priority_fee_percentile"),
                eyre!("priority fee percentile must be greater than 0 and less than 100"),
            );
        }
    }

    let consider_null_transaction_receipt = chain
        .chain(err)
        .get_opt_key("considerNullTransactionReceipt")
        .parse_bool()
        .unwrap_or(false);

    let fallback_hedge_delay_millis = chain
        .chain(err)
        .get_opt_key("fallbackHedgeDelayMillis")
        .parse_u64()
        .end();
    let fallback_hedge_timeout_millis = chain
        .chain(err)
        .get_opt_key("fallbackHedgeTimeoutMillis")
        .parse_u64()
        .end();
    if fallback_hedge_delay_millis == Some(0) {
        err.push(
            (&chain.cwp).add("fallback_hedge_delay_millis"),
            eyre!("fallback hedge delay must be greater than zero"),
        );
    }
    if fallback_hedge_timeout_millis == Some(0) {
        err.push(
            (&chain.cwp).add("fallback_hedge_timeout_millis"),
            eyre!("fallback hedge timeout must be greater than zero"),
        );
    }
    if fallback_hedge_timeout_millis.is_some() && fallback_hedge_delay_millis.is_none() {
        err.push(
            (&chain.cwp).add("fallback_hedge_timeout_millis"),
            eyre!("fallback hedge timeout requires fallbackHedgeDelayMillis"),
        );
    }
    if fallback_hedge_delay_millis.is_some() && rpc_consensus_type != "fallback" {
        err.push(
            (&chain.cwp).add("fallback_hedge_delay_millis"),
            eyre!("fallback RPC hedging requires rpcConsensusType fallback"),
        );
    }
    let fallback_hedge =
        fallback_hedge_delay_millis
            .filter(|delay| *delay > 0)
            .map(|delay_millis| h_eth::FallbackHedgeConfig {
                delay: Duration::from_millis(delay_millis),
                attempt_timeout: Duration::from_millis(
                    fallback_hedge_timeout_millis
                        .filter(|timeout| *timeout > 0)
                        .unwrap_or(30_000),
                ),
            });

    Some(ChainConnectionConf::Ethereum(h_eth::ConnectionConf {
        rpc_connection: rpc_connection_conf?,
        transaction_overrides,
        op_submission_config: operation_batch,
        consider_null_transaction_receipt,
        fallback_hedge,
        mev_submission: parse_mev_submission_config(chain, err),
        shared_fallback_client: Default::default(),
    }))
}

fn parse_mev_submission_config(
    chain: &ValueParser,
    err: &mut ConfigParsingError,
) -> Option<h_eth::MevSubmissionConfig> {
    let config = chain.chain(err).get_opt_key("mevSubmission").end()?;
    let urls = config.chain(err).get_key("rpcUrls").end()?;
    let Some((path, value)) = parse_json_array(urls) else {
        err.push(
            (&config.cwp).add("rpc_urls"),
            eyre!("Expected MEV RPC URL array"),
        );
        return None;
    };
    let rpc_urls: Vec<Url> = ValueParser::new(path, &value)
        .chain(err)
        .into_array_iter()?
        .filter_map(|url| {
            match url
                .value()
                .as_str()
                .and_then(|value| Url::parse(value).ok())
            {
                Some(url) => Some(url),
                None => {
                    err.push(url.cwp.clone(), eyre!("Invalid MEV RPC URL"));
                    None
                }
            }
        })
        .collect();
    if rpc_urls.is_empty() || rpc_urls.iter().any(|url| url.scheme() != "https") {
        err.push(
            (&config.cwp).add("rpc_urls"),
            eyre!("MEV submission requires HTTPS endpoints"),
        );
        return None;
    }
    let ica_router = config
        .chain(err)
        .get_key("icaRouter")
        .parse_address_hash()
        .end()?;
    let additional_ica_routers = match config.chain(err).get_opt_key("additionalIcaRouters").end() {
        None => Vec::new(),
        Some(routers) => {
            // Helm flattens arrays into indexed env vars, which arrive as index-keyed objects.
            let json;
            let routers = if routers.value().is_string() {
                let Some((path, value)) = parse_json_array(routers) else {
                    err.push(
                        (&config.cwp).add("additional_ica_routers"),
                        eyre!("Expected additional ICA router array"),
                    );
                    return None;
                };
                json = value;
                ValueParser::new(path, &json)
            } else {
                routers
            };
            let parsed = routers
                .chain(err)
                .into_array_iter()?
                .map(|router| router.chain(err).parse_address_hash().end())
                .collect::<Option<Vec<_>>>()?;
            parsed
        }
    };
    Some(h_eth::MevSubmissionConfig {
        rpc_urls: rpc_urls.into(),
        ica_router,
        additional_ica_routers,
    })
}

pub fn build_cosmos_connection_conf(
    rpcs: &[Url],
    chain: &ValueParser,
    err: &mut ConfigParsingError,
    operation_batch: OpSubmissionConfig,
    protocol: HyperlaneDomainProtocol,
) -> Option<ChainConnectionConf> {
    let mut local_err = ConfigParsingError::default();
    let grpcs = parse_base_and_override_urls(
        chain,
        "grpcUrls",
        "customGrpcUrls",
        "http",
        &mut local_err,
        false,
    );

    let chain_id = chain
        .chain(&mut local_err)
        .get_key("chainId")
        .parse_string()
        .end()
        .or_else(|| {
            local_err.push(
                (&chain.cwp).add("chain_id"),
                eyre!("Missing chain id for chain"),
            );
            None
        });

    let prefix = chain
        .chain(err)
        .get_key("bech32Prefix")
        .parse_string()
        .end()
        .or_else(|| {
            local_err.push(
                (&chain.cwp).add("bech32Prefix"),
                eyre!("Missing bech32 prefix for chain"),
            );
            None
        });

    let gas_price = chain
        .chain(err)
        .get_opt_key("gasPrice")
        .and_then(parse_cosmos_gas_price)
        .end();

    let contract_address_bytes = chain
        .chain(err)
        .get_opt_key("contractAddressBytes")
        .parse_u64()
        .end();

    let native_token = parse_native_token(chain, err, 18);

    let gas_multiplier = chain
        .chain(err)
        .get_opt_key("gasMultiplier")
        .parse_f64()
        .end()
        .unwrap_or(1.35);

    let compat_mode = chain
        .chain(err)
        .get_opt_key("compatMode")
        .parse_string()
        .end();

    if !local_err.is_ok() {
        err.merge(local_err);
        return None;
    }

    let chain_id = chain_id?;
    let prefix = prefix?;
    let gas_price = gas_price?;
    let contract_address_bytes = contract_address_bytes?;

    let canonical_asset = match chain
        .chain(err)
        .get_opt_key("canonicalAsset")
        .parse_string()
        .end()
    {
        Some(asset) => asset.to_string(),
        None => format!("u{prefix}"),
    };
    let config = h_cosmos::ConnectionConf::new(
        grpcs,
        rpcs.to_owned(),
        chain_id.to_string(),
        prefix.to_string(),
        canonical_asset,
        gas_price,
        contract_address_bytes as usize,
        operation_batch,
        native_token,
        gas_multiplier,
        compat_mode,
    );

    match config {
        Err(e) => {
            err.push((&chain.cwp).add("compatMode"), eyre!(e));
            None
        }
        Ok(config) => match protocol {
            HyperlaneDomainProtocol::Cosmos => Some(ChainConnectionConf::Cosmos(config)),
            HyperlaneDomainProtocol::CosmosNative => {
                Some(ChainConnectionConf::CosmosNative(config))
            }
            _ => None,
        },
    }
}

fn build_starknet_connection_conf(
    urls: &[Url],
    chain: &ValueParser,
    err: &mut ConfigParsingError,
    operation_batch: OpSubmissionConfig,
) -> Option<ChainConnectionConf> {
    let native_token_address = chain
        .chain(err)
        .get_key("nativeToken")
        .get_key("denom")
        .parse_address_hash()
        .end();

    let Some(native_token_address) = native_token_address else {
        err.push(
            (&chain.cwp).add("nativeToken.denom"),
            eyre!("nativeToken denom required"),
        );
        return None;
    };

    Some(ChainConnectionConf::Starknet(h_starknet::ConnectionConf {
        urls: urls.to_vec().into(),
        native_token_address,
        op_submission_config: operation_batch,
    }))
}

fn build_sealevel_connection_conf(
    urls: &[Url],
    chain: &ValueParser,
    err: &mut ConfigParsingError,
    operation_batch: OpSubmissionConfig,
) -> Option<ChainConnectionConf> {
    let mut local_err = ConfigParsingError::default();

    let max_supported_transaction_version = chain
        .chain(&mut local_err)
        .get_opt_key("maxSupportedTransactionVersion")
        .parse_u64()
        .end()
        .unwrap_or(0);
    let max_supported_transaction_version = match max_supported_transaction_version {
        0 => 0,
        1 => 1,
        _ => {
            local_err.push(
                (&chain.cwp).add("maxsupportedtransactionversion"),
                eyre!("maxSupportedTransactionVersion must be 0 or 1"),
            );
            0
        }
    };

    let native_token = parse_native_token(chain, err, 9);
    let priority_fee_oracle = parse_sealevel_priority_fee_oracle_config(chain, &mut local_err);
    let transaction_submitter = parse_transaction_submitter_config(chain, &mut local_err);
    let mailbox_process_alts = parse_sealevel_mailbox_process_alts(chain, &mut local_err);
    let process_alt_overrides = parse_sealevel_process_alt_overrides(chain, &mut local_err);
    let ur_reveal = parse_sealevel_ur_reveal(chain, &mut local_err);

    if !local_err.is_ok() {
        err.merge(local_err);
        return None;
    }

    let priority_fee_oracle = priority_fee_oracle?;
    let transaction_submitter = transaction_submitter?;
    Some(ChainConnectionConf::Sealevel(h_sealevel::ConnectionConf {
        urls: urls.to_owned().into(),
        op_submission_config: operation_batch,
        native_token,
        priority_fee_oracle,
        transaction_submitter,
        max_supported_transaction_version,
        mailbox_process_alts,
        process_alt_overrides,
        ur_reveal,
    }))
}

/// Parses a single ALT pubkey string, recording a config error on failure.
fn parse_alt_pubkey(
    parser: &ValueParser,
    key: &str,
    value: &str,
    err: &mut ConfigParsingError,
) -> Option<Pubkey> {
    match Pubkey::from_str(value) {
        Ok(pubkey) => Some(pubkey),
        Err(e) => {
            err.push(
                (&parser.cwp).add(key.to_ascii_lowercase()),
                eyre!("Invalid {key} pubkey: {e}"),
            );
            None
        }
    }
}

/// Parses a list of ALT pubkeys, accepting either the plural key (an array of
/// strings) or the legacy singular key (one string).
///
/// The plural key wins when both are present. Empty plural lists are rejected at
/// this config boundary, so downstream code receives proof of non-emptiness.
fn parse_alt_pubkey_list(
    parser: &ValueParser,
    plural_key: &str,
    singular_key: &str,
    err: &mut ConfigParsingError,
) -> Option<NonEmptyAltAddresses> {
    if let Some(plural) = parser.chain(err).get_opt_key(plural_key).end() {
        let Some((cwp, value)) = parse_json_array(plural) else {
            err.push(
                (&parser.cwp).add(plural_key.to_ascii_lowercase()),
                eyre!("Expected {plural_key} to be an array or stringified JSON array"),
            );
            return None;
        };
        let iter = match ValueParser::new(cwp, &value).into_array_iter() {
            Ok(iter) => iter,
            Err(e) => {
                err.merge(e);
                return None;
            }
        };
        let values: Vec<String> = iter
            .filter_map(|entry| entry.chain(err).parse_string().end().map(str::to_owned))
            .collect();
        let addresses: Vec<Pubkey> = values
            .iter()
            .filter_map(|value| parse_alt_pubkey(parser, plural_key, value, err))
            .collect();
        return match NonEmptyAltAddresses::try_from(addresses) {
            Ok(addresses) => Some(addresses),
            Err(error) => {
                err.push(
                    (&parser.cwp).add(plural_key.to_ascii_lowercase()),
                    eyre!("{error}"),
                );
                None
            }
        };
    }

    let singular = parser
        .chain(err)
        .get_opt_key(singular_key)
        .parse_string()
        .end()
        .map(str::to_owned);

    singular
        .and_then(|value| parse_alt_pubkey(parser, singular_key, &value, err))
        .map(Into::into)
}

fn parse_sealevel_mailbox_process_alts(
    chain: &ValueParser,
    err: &mut ConfigParsingError,
) -> SealevelTransactionFormat {
    parse_alt_pubkey_list(chain, "mailboxProcessAlts", "mailboxProcessAlt", err)
        .map(|alt_addresses| SealevelTransactionFormat::V0 { alt_addresses })
        .unwrap_or_default()
}

fn parse_sealevel_ur_reveal(
    chain: &ValueParser,
    err: &mut ConfigParsingError,
) -> Option<UniversalRouterRevealConfig> {
    let ccs_url = chain
        .chain(err)
        .get_opt_key("urReveal")
        .get_opt_key("ccsUrl")
        .parse_string()
        .end()
        .map(|s| s.to_owned());

    let program_id = chain
        .chain(err)
        .get_opt_key("urReveal")
        .get_opt_key("programId")
        .parse_string()
        .end()
        .map(|s| s.to_owned());

    match (ccs_url, program_id) {
        (Some(ccs_url), Some(program_id)) => {
            // Validate at startup so misconfiguration fails fast rather than at first reveal.
            if let Err(error) = validate_ccs_url(&ccs_url) {
                err.push(
                    (&chain.cwp).add("urreveal").add("ccsurl"),
                    eyre!("Invalid urReveal.ccsUrl: {error}"),
                );
                return None;
            }
            if Pubkey::from_str(&program_id).is_err() {
                err.push(
                    (&chain.cwp).add("urreveal").add("programid"),
                    eyre!("urReveal.programId is not a valid Solana pubkey: {program_id}"),
                );
                return None;
            }
            Some(UniversalRouterRevealConfig {
                ccs_url,
                program_id,
            })
        }
        (None, None) => None,
        _ => {
            err.push(
                (&chain.cwp).add("urreveal"),
                eyre!("urReveal requires both ccsUrl and programId"),
            );
            None
        }
    }
}

fn parse_sealevel_process_alt_overrides(
    chain: &ValueParser,
    err: &mut ConfigParsingError,
) -> Vec<ProcessAltOverride> {
    let p = chain.chain(err).get_opt_key("processAltOverrides").end();

    let Some(p) = p else {
        return vec![];
    };

    let Some((cwp, val)) = parse_json_array(p) else {
        return vec![];
    };

    let entries = match ValueParser::new(cwp, &val).into_array_iter() {
        Ok(iter) => iter,
        Err(e) => {
            err.merge(e);
            return vec![];
        }
    };

    entries
        .filter_map(|entry| {
            // If matchingList is absent, defaults to MatchingList(None) which will
            // never match any message (msg_matches is called with default: false).
            let matching_list = entry
                .chain(err)
                .get_opt_key("matchingList")
                .and_then(parse_matching_list)
                .unwrap_or_default();

            let Some(alt_addresses) =
                parse_alt_pubkey_list(&entry, "addressLookupTables", "addressLookupTable", err)
            else {
                err.push(
                    (&entry.cwp).add("addresslookuptables"),
                    eyre!(
                        "processAltOverrides entry must specify at least one ALT via \
                         `addressLookupTables` (array) or `addressLookupTable` (string)"
                    ),
                );
                return None;
            };

            Some(ProcessAltOverride {
                matching_list,
                alt_addresses,
            })
        })
        .collect()
}

fn parse_native_token(
    chain: &ValueParser,
    err: &mut ConfigParsingError,
    default_decimals: u32,
) -> NativeToken {
    let native_token_decimals = chain
        .chain(err)
        .get_opt_key("nativeToken")
        .get_opt_key("decimals")
        .parse_u32()
        .unwrap_or(default_decimals);

    let native_token_symbol = chain
        .chain(err)
        .get_opt_key("nativeToken")
        .get_opt_key("symbol")
        .parse_string()
        .unwrap_or("")
        .to_owned();

    let native_token_denom = chain
        .chain(err)
        .get_opt_key("nativeToken")
        .get_opt_key("denom")
        .parse_string()
        .unwrap_or("");

    NativeToken {
        decimals: native_token_decimals,
        symbol: native_token_symbol,
        denom: native_token_denom.to_owned(),
    }
}

fn parse_sealevel_priority_fee_oracle_config(
    chain: &ValueParser,
    err: &mut ConfigParsingError,
) -> Option<PriorityFeeOracleConfig> {
    let value_parser = chain.chain(err).get_opt_key("priorityFeeOracle").end();

    let priority_fee_oracle = if let Some(value_parser) = value_parser {
        let oracle_type = value_parser
            .chain(err)
            .get_key("type")
            .parse_string()
            .end()
            .or_else(|| {
                err.push(
                    (&value_parser.cwp).add("type"),
                    eyre!("Missing priority fee oracle type"),
                );
                None
            })
            .unwrap_or_default();

        match oracle_type {
            "constant" => {
                let fee = value_parser
                    .chain(err)
                    .get_key("fee")
                    .parse_u64()
                    .end()
                    .unwrap_or(0);
                Some(PriorityFeeOracleConfig::Constant(fee))
            }
            "helius" => {
                let fee_level = parse_helius_priority_fee_level(&value_parser, err);
                if !err.is_ok() {
                    return None;
                }
                let url: Url = value_parser
                    .chain(err)
                    .get_key("url")
                    .parse_from_str("Invalid url")
                    .end()?;
                let fee_level = fee_level?;
                let config = HeliusPriorityFeeOracleConfig {
                    url: url.into(),
                    fee_level,
                };
                Some(PriorityFeeOracleConfig::Helius(config))
            }
            _ => {
                err.push(
                    (&value_parser.cwp).add("type"),
                    eyre!("Unknown priority fee oracle type"),
                );
                None
            }
        }
    } else {
        // If not specified at all, use default
        Some(PriorityFeeOracleConfig::default())
    };

    priority_fee_oracle
}

fn parse_helius_priority_fee_level(
    value_parser: &ValueParser,
    err: &mut ConfigParsingError,
) -> Option<HeliusPriorityFeeLevel> {
    let level = value_parser
        .chain(err)
        .get_opt_key("feeLevel")
        .parse_string()
        .end();

    if let Some(level) = level {
        match level.to_lowercase().as_str() {
            "recommended" => Some(HeliusPriorityFeeLevel::Recommended),
            "min" => Some(HeliusPriorityFeeLevel::Min),
            "low" => Some(HeliusPriorityFeeLevel::Low),
            "medium" => Some(HeliusPriorityFeeLevel::Medium),
            "high" => Some(HeliusPriorityFeeLevel::High),
            "veryhigh" => Some(HeliusPriorityFeeLevel::VeryHigh),
            "unsafemax" => Some(HeliusPriorityFeeLevel::UnsafeMax),
            _ => {
                err.push(
                    (&value_parser.cwp).add("fee_level"),
                    eyre!("Unknown priority fee level"),
                );
                None
            }
        }
    } else {
        // If not specified at all, use the default
        Some(HeliusPriorityFeeLevel::default())
    }
}

fn parse_transaction_submitter_config(
    chain: &ValueParser,
    err: &mut ConfigParsingError,
) -> Option<h_sealevel::config::TransactionSubmitterConfig> {
    let submitter_type = chain
        .chain(err)
        .get_opt_key("transactionSubmitter")
        .get_opt_key("type")
        .parse_string()
        .end();

    if let Some(submitter_type) = submitter_type {
        match submitter_type.to_lowercase().as_str() {
            "rpc" => {
                let urls: Vec<String> = chain
                    .chain(err)
                    .get_opt_key("transactionSubmitter")
                    .get_opt_key("urls")
                    .parse_string()
                    .map(|str| str.split(",").map(|s| s.to_owned()).collect())
                    .unwrap_or_default();
                Some(h_sealevel::config::TransactionSubmitterConfig::Rpc { urls: urls.into() })
            }
            "jito" => {
                let urls: Vec<String> = chain
                    .chain(err)
                    .get_opt_key("transactionSubmitter")
                    .get_opt_key("urls")
                    .parse_string()
                    .map(|str| str.split(",").map(|s| s.to_owned()).collect())
                    .unwrap_or_default();
                Some(h_sealevel::config::TransactionSubmitterConfig::Jito { urls: urls.into() })
            }
            _ => {
                err.push(
                    (&chain.cwp).add("transaction_submitter.type"),
                    eyre!("Unknown transaction submitter type"),
                );
                None
            }
        }
    } else {
        // If not specified at all, use default
        Some(h_sealevel::config::TransactionSubmitterConfig::default())
    }
}

pub fn build_tron_connection_conf(
    rpcs: &[Url],
    chain: &ValueParser,
    err: &mut ConfigParsingError,
    _operation_batch: OpSubmissionConfig,
) -> Option<ChainConnectionConf> {
    let mut local_err = ConfigParsingError::default();
    let wallet_urls = parse_base_and_override_urls(
        chain,
        "walletUrls",
        "customWalletUrls",
        "http",
        &mut local_err,
        false,
    );
    let wallet_solidity_urls = parse_base_and_override_urls(
        chain,
        "walletSolidityUrls",
        "customWalletSolidityUrls",
        "http",
        &mut local_err,
        false,
    );

    let fee_multiplier = chain
        .chain(err)
        .get_opt_key("feeMultiplier")
        .parse_f64()
        .end();

    if !local_err.is_ok() {
        err.merge(local_err);
        return None;
    }

    Some(ChainConnectionConf::Tron(
        hyperlane_tron::ConnectionConf::new(
            rpcs.to_vec(),
            wallet_urls,
            wallet_solidity_urls,
            fee_multiplier,
        ),
    ))
}

pub fn build_radix_connection_conf(
    rpcs: &[Url],
    chain: &ValueParser,
    err: &mut ConfigParsingError,
    _operation_batch: OpSubmissionConfig,
) -> Option<ChainConnectionConf> {
    let mut local_err = ConfigParsingError::default();
    let gateway_urls = parse_base_and_override_urls(
        chain,
        "gatewayUrls",
        "customGatewayUrls",
        "http",
        &mut local_err,
        false,
    );

    let network_name = chain
        .chain(&mut local_err)
        .get_key("networkName")
        .parse_string()
        .end()
        .or_else(|| {
            local_err.push(
                (&chain.cwp).add("network_name"),
                eyre!("Missing network name for chain"),
            );
            None
        });

    if !local_err.is_ok() {
        err.merge(local_err);
        None
    } else {
        Some(ChainConnectionConf::Radix(
            hyperlane_radix::ConnectionConf::new(
                rpcs.to_vec(),
                gateway_urls,
                network_name?.to_string(),
            ),
        ))
    }
}

#[cfg(feature = "aleo")]
pub fn build_aleo_connection_conf(
    rpcs: &[Url],
    chain: &ValueParser,
    err: &mut ConfigParsingError,
    _operation_batch: OpSubmissionConfig,
) -> Option<ChainConnectionConf> {
    let mut local_err = ConfigParsingError::default();

    let mailbox_program = chain
        .chain(&mut local_err)
        .get_key("mailboxProgram")
        .parse_string()
        .end()
        .or_else(|| {
            local_err.push(
                (&chain.cwp).add("mailbox_program"),
                eyre!("Missing mailbox_program for chain"),
            );
            None
        });

    let hook_manager_program = chain
        .chain(&mut local_err)
        .get_key("hookManagerProgram")
        .parse_string()
        .end()
        .or_else(|| {
            local_err.push(
                (&chain.cwp).add("hook_manager_program"),
                eyre!("Missing hook_manager_program for chain"),
            );
            None
        });
    let ism_manager_program = chain
        .chain(&mut local_err)
        .get_key("ismManagerProgram")
        .parse_string()
        .end()
        .or_else(|| {
            local_err.push(
                (&chain.cwp).add("ism_manager_program"),
                eyre!("Missing ism_manager_program for chain"),
            );
            None
        });
    let validator_announce_program = chain
        .chain(&mut local_err)
        .get_key("validatorAnnounceProgram")
        .parse_string()
        .end()
        .or_else(|| {
            local_err.push(
                (&chain.cwp).add("validator_announce_program"),
                eyre!("Missing validator_announce_program for chain"),
            );
            None
        });

    let chain_id = chain
        .chain(err)
        .get_opt_key("chainId")
        .parse_u16()
        .end()
        .or_else(|| {
            local_err.push(
                (&chain.cwp).add("chain_id"),
                eyre!("Missing chain_id for chain"),
            );
            None
        });

    let consensus_heights = chain
        .chain(err)
        .get_opt_key("consensusHeights")
        .into_array_iter()
        .map(|value| {
            value
                .map(|x| x.parse_u32())
                .collect::<Result<Vec<_>, _>>()
                .unwrap_or_default()
        });

    let priority_fee_multiplier = chain
        .chain(err)
        .get_opt_key("priorityFeeMultiplier")
        .parse_f64()
        .end();

    let proving_service_urls = parse_base_and_override_urls(
        chain,
        "provingServiceUrls",
        "customProvingServiceUrls",
        "http",
        &mut local_err,
        true,
    );

    if !local_err.is_ok() {
        err.merge(local_err);
        None
    } else {
        Some(ChainConnectionConf::Aleo(
            hyperlane_aleo::ConnectionConf::new(
                rpcs.to_vec(),
                mailbox_program?.to_string(),
                hook_manager_program?.to_string(),
                ism_manager_program?.to_string(),
                validator_announce_program?.to_string(),
                chain_id?,
                consensus_heights,
                proving_service_urls,
                priority_fee_multiplier.unwrap_or_default(),
            ),
        ))
    }
}

pub fn build_connection_conf(
    domain_protocol: HyperlaneDomainProtocol,
    rpcs: &[Url],
    chain: &ValueParser,
    err: &mut ConfigParsingError,
    default_rpc_consensus_type: &str,
    operation_batch: OpSubmissionConfig,
) -> Option<ChainConnectionConf> {
    match domain_protocol {
        HyperlaneDomainProtocol::Ethereum => build_ethereum_connection_conf(
            rpcs,
            chain,
            err,
            default_rpc_consensus_type,
            operation_batch,
        ),
        HyperlaneDomainProtocol::Sealevel => {
            let urls = rpcs.to_vec();
            build_sealevel_connection_conf(&urls, chain, err, operation_batch)
        }
        HyperlaneDomainProtocol::Cosmos | HyperlaneDomainProtocol::CosmosNative => {
            build_cosmos_connection_conf(rpcs, chain, err, operation_batch, domain_protocol)
        }
        HyperlaneDomainProtocol::Starknet => {
            build_starknet_connection_conf(rpcs, chain, err, operation_batch)
        }
        HyperlaneDomainProtocol::Radix => {
            build_radix_connection_conf(rpcs, chain, err, operation_batch)
        }
        HyperlaneDomainProtocol::Tron => {
            build_tron_connection_conf(rpcs, chain, err, operation_batch)
        }
        #[cfg(feature = "aleo")]
        HyperlaneDomainProtocol::Aleo => {
            build_aleo_connection_conf(rpcs, chain, err, operation_batch)
        }
        #[allow(unreachable_patterns)]
        _ => unreachable!("Unsupported protocol chains are pre-filtered"),
    }
}

/// Check if a protocol is supported in this build.
/// Returns false for protocols that are feature-gated and not compiled in.
pub fn is_protocol_supported(protocol: HyperlaneDomainProtocol) -> bool {
    use HyperlaneDomainProtocol::*;
    match protocol {
        Ethereum | Sealevel | Cosmos | CosmosNative | Starknet | Radix | Tron => true,
        // Aleo is feature-gated - only supported when the "aleo" feature is enabled
        Aleo => cfg!(feature = "aleo"),
    }
}

#[cfg(test)]
mod tests {
    use hyperlane_core::config::ConfigPath;
    use serde_json::json;

    use super::*;

    #[test]
    fn sealevel_read_version_is_opt_in_and_validated() {
        for (value, expected) in [
            (json!({}), Some(0)),
            (json!({"maxsupportedtransactionversion": 0}), Some(0)),
            (json!({"maxsupportedtransactionversion": 1}), Some(1)),
            (json!({"maxsupportedtransactionversion": 2}), None),
            (json!({"maxsupportedtransactionversion": "bad"}), None),
        ] {
            let chain = ValueParser::new(ConfigPath::default(), &value);
            let mut errors = ConfigParsingError::default();
            let result = build_sealevel_connection_conf(
                &[Url::parse("http://localhost:8899").unwrap()],
                &chain,
                &mut errors,
                OpSubmissionConfig::default(),
            );
            let version = result.map(|conf| {
                let ChainConnectionConf::Sealevel(conf) = conf else {
                    panic!("expected sealevel")
                };
                conf.max_supported_transaction_version
            });
            assert_eq!(version, expected);
            assert_eq!(errors.is_ok(), expected.is_some());
        }
    }

    fn parse_ethereum_hedge(value: serde_json::Value) -> (ChainConnectionConf, ConfigParsingError) {
        let chain = ValueParser::new(ConfigPath::default(), &value);
        let mut errors = ConfigParsingError::default();
        let connection = build_ethereum_connection_conf(
            &[Url::parse("http://localhost:8545").unwrap()],
            &chain,
            &mut errors,
            "fallback",
            OpSubmissionConfig::default(),
        )
        .unwrap();
        (connection, errors)
    }

    #[test]
    fn ethereum_priority_fee_cap_is_optional() {
        for cap in [None, Some(0u64), Some(250_000_000_000)] {
            let overrides = cap.map_or(json!({}), |cap| json!({"priorityfeecap": cap.to_string()}));
            let (connection, errors) =
                parse_ethereum_hedge(json!({"transactionoverrides": overrides}));
            assert!(errors.is_ok());
            let ChainConnectionConf::Ethereum(connection) = connection else {
                panic!("expected ethereum connection");
            };
            assert_eq!(
                connection.transaction_overrides.priority_fee_cap,
                cap.map(Into::into)
            );
        }
    }

    #[test]
    fn ethereum_priority_fee_escalation_floor_is_optional() {
        for floor in [None, Some(1_000_000_000u64)] {
            let overrides = floor.map_or(
                json!({}),
                |floor| json!({"priorityfeeescalationfloor": floor.to_string()}),
            );
            let (connection, errors) =
                parse_ethereum_hedge(json!({"transactionoverrides": overrides}));
            assert!(errors.is_ok());
            let ChainConnectionConf::Ethereum(connection) = connection else {
                panic!("expected ethereum connection");
            };
            assert_eq!(
                connection
                    .transaction_overrides
                    .priority_fee_escalation_floor,
                floor.map(Into::into)
            );
        }
    }

    #[test]
    fn ethereum_priority_fee_percentile_is_optional_and_bounded() {
        for (percentile, expected) in [
            (None, Ok(None)),
            (Some(json!(50)), Ok(Some(50.0))),
            (Some(json!("12.5")), Ok(Some(12.5))),
            (Some(json!(0)), Err(())),
            (Some(json!(100)), Err(())),
            (Some(json!(-1)), Err(())),
        ] {
            let overrides = percentile.map_or(json!({}), |p| json!({"priorityfeepercentile": p}));
            let (connection, errors) =
                parse_ethereum_hedge(json!({"transactionoverrides": overrides}));
            match expected {
                Ok(expected) => {
                    assert!(errors.is_ok());
                    let ChainConnectionConf::Ethereum(connection) = connection else {
                        panic!("expected ethereum connection");
                    };
                    assert_eq!(
                        connection.transaction_overrides.priority_fee_percentile,
                        expected
                    );
                }
                Err(()) => assert!(!errors.is_ok()),
            }
        }
    }

    #[test]
    fn ethereum_fallback_hedging_is_default_off() {
        let (connection, errors) = parse_ethereum_hedge(json!({}));
        assert!(errors.is_ok());
        let ChainConnectionConf::Ethereum(connection) = connection else {
            panic!("expected ethereum connection");
        };
        assert_eq!(connection.fallback_hedge, None);
        assert!(connection.mev_submission.is_none());
    }

    #[test]
    fn parses_mev_submission_urls_from_config_and_secret_json() {
        for urls in [
            json!(["https://protected.example/rpc"]),
            json!("[\"https://protected.example/rpc\"]"),
        ] {
            let (connection, errors) = parse_ethereum_hedge(json!({
                "mevsubmission": {
                    "rpcurls": urls,
                    "icarouter": "0x0000000000000000000000000000000000000001",
                },
            }));
            assert!(errors.is_ok(), "{errors:?}");
            let ChainConnectionConf::Ethereum(connection) = connection else {
                panic!("expected EVM")
            };
            let mev = connection.mev_submission.unwrap();
            assert_eq!(mev.rpc_urls.expose_secret().len(), 1);
            assert_eq!(mev.ica_router, hyperlane_core::H256::from_low_u64_be(1));
            assert!(mev.additional_ica_routers.is_empty());
        }
    }

    #[test]
    fn parses_additional_mev_routers_from_arrays_and_environment_json() {
        let router = "0x0000000000000000000000000000000000000002";
        for routers in [
            json!([router]),
            json!(format!("[\"{router}\"]")),
            // Shape produced by Helm's indexed `..._ADDITIONALICAROUTERS_0` env vars.
            json!({ "0": router }),
        ] {
            let (connection, errors) = parse_ethereum_hedge(json!({
                "mevsubmission": {
                    "rpcurls": ["https://protected.example/rpc"],
                    "icarouter": "0x0000000000000000000000000000000000000001",
                    "additionalicarouters": routers,
                },
            }));
            assert!(errors.is_ok(), "{errors:?}");
            let ChainConnectionConf::Ethereum(connection) = connection else {
                panic!("expected EVM")
            };
            assert_eq!(
                connection.mev_submission.unwrap().additional_ica_routers,
                vec![hyperlane_core::H256::from_low_u64_be(2)]
            );
        }
    }

    #[test]
    fn rejects_invalid_additional_mev_router_without_public_fallback() {
        for routers in [
            json!("not json"),
            json!(7),
            json!(["invalid"]),
            json!([7]),
            json!({ "1": "0x0000000000000000000000000000000000000002" }),
            json!({ "router": "0x0000000000000000000000000000000000000002" }),
        ] {
            let (_, errors) = parse_ethereum_hedge(json!({
                "mevsubmission": {
                    "rpcurls": ["https://protected.example/rpc"],
                    "icarouter": "0x0000000000000000000000000000000000000001",
                    "additionalicarouters": routers,
                },
            }));
            assert!(
                !errors.is_ok(),
                "accepted malformed additional MEV router config"
            );
        }
    }

    #[test]
    fn rejects_incomplete_or_invalid_mev_submission_without_fallback() {
        for config in [
            json!({"icarouter": "0x0000000000000000000000000000000000000001"}),
            json!({"rpcurls": [], "icarouter": "0x0000000000000000000000000000000000000001"}),
            json!({"rpcurls": "not json", "icarouter": "0x0000000000000000000000000000000000000001"}),
            json!({"rpcurls": ["wss://protected.example"], "icarouter": "0x0000000000000000000000000000000000000001"}),
            json!({"rpcurls": ["http://protected.example"], "icarouter": "0x0000000000000000000000000000000000000001"}),
            json!({"rpcurls": ["https://protected.example"]}),
            json!({"rpcurls": ["https://protected.example"], "icarouter": ""}),
            json!({"rpcurls": ["https://protected.example"], "icarouter": "bad"}),
            json!({"rpcurls": ["https://protected.example"], "icarouter": []}),
        ] {
            let (_, errors) = parse_ethereum_hedge(json!({"mevsubmission": config}));
            assert!(!errors.is_ok(), "accepted invalid MEV configuration");
        }
    }

    #[test]
    fn mev_submission_endpoint_errors_do_not_expose_credentials() {
        for urls in [
            json!(["http://user:private-credential@protected.example"]),
            json!(["https://protected.example:bad/private-credential"]),
            json!([{"url": "https://protected.example/private-credential"}]),
        ] {
            let (_, errors) = parse_ethereum_hedge(json!({"mevsubmission": {
                "rpcurls": urls,
                "icarouter": "0x0000000000000000000000000000000000000001",
            }}));
            assert!(!errors.is_ok());
            assert!(!errors.to_string().contains("private-credential"));
        }
    }

    #[test]
    fn parses_ethereum_fallback_hedge_settings() {
        let (connection, errors) = parse_ethereum_hedge(json!({
            "fallbackhedgedelaymillis": 250,
            "fallbackhedgetimeoutmillis": 2_000,
        }));
        assert!(errors.is_ok());
        let ChainConnectionConf::Ethereum(connection) = connection else {
            panic!("expected ethereum connection");
        };
        assert_eq!(
            connection.fallback_hedge,
            Some(h_eth::FallbackHedgeConfig {
                delay: Duration::from_millis(250),
                attempt_timeout: Duration::from_secs(2),
            })
        );
    }

    #[test]
    fn rejects_invalid_ethereum_fallback_hedge_settings() {
        let (_, zero_delay_errors) = parse_ethereum_hedge(json!({
            "fallbackhedgedelaymillis": 0,
        }));
        assert!(!zero_delay_errors.is_ok());

        let (_, timeout_only_errors) = parse_ethereum_hedge(json!({
            "fallbackhedgetimeoutmillis": 2_000,
        }));
        assert!(!timeout_only_errors.is_ok());

        let (_, non_fallback_errors) = parse_ethereum_hedge(json!({
            "rpcconsensustype": "single",
            "fallbackhedgedelaymillis": 250,
        }));
        assert!(!non_fallback_errors.is_ok());
    }

    #[test]
    fn parses_legacy_and_plural_mailbox_process_alts() {
        let legacy_alt = Pubkey::new_unique();
        let plural_alts = [Pubkey::new_unique(), Pubkey::new_unique()];

        let legacy = json!({ "mailboxprocessalt": legacy_alt.to_string() });
        let mut legacy_err = ConfigParsingError::default();
        let legacy_parser = ValueParser::new(Default::default(), &legacy);
        assert_eq!(
            parse_sealevel_mailbox_process_alts(&legacy_parser, &mut legacy_err),
            SealevelTransactionFormat::V0 {
                alt_addresses: legacy_alt.into()
            }
        );
        assert!(legacy_err.is_ok());

        let plural = json!({
            "mailboxprocessalts": plural_alts.map(|alt| alt.to_string()),
            "mailboxprocessalt": legacy_alt.to_string(),
        });
        let mut plural_err = ConfigParsingError::default();
        let plural_parser = ValueParser::new(Default::default(), &plural);
        assert_eq!(
            parse_sealevel_mailbox_process_alts(&plural_parser, &mut plural_err),
            SealevelTransactionFormat::V0 {
                alt_addresses: NonEmptyAltAddresses::try_from(plural_alts.to_vec()).unwrap()
            }
        );
        assert!(plural_err.is_ok());

        let stringified = json!({
            "mailboxprocessalts": serde_json::to_string(
                &plural_alts.map(|alt| alt.to_string())
            )
            .unwrap(),
        });
        let mut stringified_err = ConfigParsingError::default();
        let stringified_parser = ValueParser::new(Default::default(), &stringified);
        assert_eq!(
            parse_sealevel_mailbox_process_alts(&stringified_parser, &mut stringified_err),
            SealevelTransactionFormat::V0 {
                alt_addresses: NonEmptyAltAddresses::try_from(plural_alts.to_vec()).unwrap()
            }
        );
        assert!(stringified_err.is_ok());
    }

    #[test]
    fn parses_legacy_and_plural_process_alt_overrides() {
        let legacy_alt = Pubkey::new_unique();
        let plural_alts = [Pubkey::new_unique(), Pubkey::new_unique()];
        let value = json!({
            "processaltoverrides": [
                {
                    "matchinglist": [{}],
                    "addresslookuptable": legacy_alt.to_string(),
                },
                {
                    "matchinglist": [{}],
                    "addresslookuptables": plural_alts.map(|alt| alt.to_string()),
                },
            ],
        });
        let parser = ValueParser::new(Default::default(), &value);
        let mut err = ConfigParsingError::default();

        let overrides = parse_sealevel_process_alt_overrides(&parser, &mut err);

        assert!(err.is_ok());
        assert_eq!(overrides.len(), 2);
        assert_eq!(overrides[0].alt_addresses.as_slice(), &[legacy_alt]);
        assert_eq!(overrides[1].alt_addresses.as_slice(), &plural_alts);
    }

    #[test]
    fn rejects_empty_alt_lists_at_the_config_boundary() {
        let value = json!({ "mailboxprocessalts": [] });
        let parser = ValueParser::new(Default::default(), &value);
        let mut err = ConfigParsingError::default();

        let result = parse_sealevel_mailbox_process_alts(&parser, &mut err);

        assert_eq!(result, SealevelTransactionFormat::Legacy);
        assert!(!err.is_ok());
    }
}
