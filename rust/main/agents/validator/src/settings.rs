//! Validator configuration.
//!
//! The correct settings shape is defined in the TypeScript SDK metadata. While the exact shape
//! and validations it defines are not applied here, we should mirror them.
//! ANY CHANGES HERE NEED TO BE REFLECTED IN THE TYPESCRIPT SDK.

use std::{collections::HashSet, ops::Add, path::PathBuf, time::Duration};

use aws_config::Region;
use derive_more::{AsMut, AsRef, Deref, DerefMut};
use eyre::{eyre, Context};
use hyperlane_base::{
    impl_loadable_from_settings,
    settings::{
        parser::{RawAgentConf, RawAgentSignerConf, ValueParser},
        CheckpointSyncerConf, Settings, SignerConf,
    },
};
use hyperlane_core::{
    cfg_unwrap_all, config::*, HyperlaneDomain, HyperlaneDomainProtocol, HyperlaneDomainType,
    ReorgPeriod,
};
use itertools::Itertools;
use redact::Secret;
use serde::Deserialize;
use serde_json::Value;

use crate::checkpoint_consensus::CheckpointConsensus;

const DEFAULT_MAX_SIGN_CONCURRENCY: usize = 50;
// Bounds per-batch allocation and in-flight signing work while leaving ample
// headroom above the operational default. Keep in sync with the SDK schema.
const MAX_SIGN_CONCURRENCY: usize = 1_000;

/// Settings for RPCs
#[derive(Debug, Clone)]
pub struct RpcConfig {
    pub url: Secret<String>,
    pub public: bool,
}

/// Settings for `Validator`
#[derive(Debug, AsRef, AsMut, Deref, DerefMut, Clone)]
pub struct ValidatorSettings {
    #[as_ref]
    #[as_mut]
    #[deref]
    #[deref_mut]
    base: Settings,

    /// Database path
    pub db: PathBuf,
    /// Chain to validate messages on
    pub origin_chain: HyperlaneDomain,
    /// The validator attestation signer
    pub validator: SignerConf,
    /// The checkpoint syncer configuration
    pub checkpoint_syncer: CheckpointSyncerConf,
    /// The reorg configuration
    pub reorg_period: ReorgPeriod,
    /// RPC-only DB polling and failed-verification retry interval, in fractional seconds.
    /// WebSocket insertions wake verification immediately. Defaults to 2s, overridable
    /// via `interval`, or via `chains.<originChainName>.index.interval` if
    /// `interval` is unset.
    pub interval: Duration,
    /// Live Merkle tree insertion source. Leaves are verified
    /// against on-chain checkpoints before signing, without per-leaf RPC log reads.
    /// Explorer or the configured fallback supplies missing history.
    pub websocket_url: Option<Secret<url::Url>>,
    /// Explorer endpoint for confirmed Merkle insertions.
    pub explorer_api_url: Option<Secret<url::Url>>,
    /// Permit routine RPC insertion indexing when Explorer cannot supply pages.
    /// Root-mismatch recovery and WebSocket session failures can still use RPC.
    pub allow_rpc_indexing_fallback: bool,
    /// Root verification policy; single/fallback retain the classic signing path.
    pub(crate) checkpoint_consensus: Option<CheckpointConsensus>,
    /// A list of RPCs that the validator uses
    pub rpcs: Vec<RpcConfig>,
    /// If the validator oped into public RPCs
    pub allow_public_rpcs: bool,
    /// Test-only: skips on-chain announcement, and pre-start publication when the on-chain
    /// frontier is verified. Never use in production.
    pub skip_announce: bool,
    /// Max sign concurrency
    pub max_sign_concurrency: usize,
}

const PUBLIC_WS: &str = "wss://explorer-api.hyperlane.xyz/validators";
const PUBLIC_GRAPHQL: &str = "https://explorer-api.hyperlane.xyz/graphql";

fn explorer_endpoints(
    public_domain: bool,
    websocket: Option<url::Url>,
    graphql: Option<url::Url>,
) -> (Option<url::Url>, Option<url::Url>) {
    let websocket = websocket.or_else(|| {
        if let Some(api) = &graphql {
            let mut ws = api.clone();
            ws.set_scheme(if api.scheme() == "https" { "wss" } else { "ws" })
                .ok()?;
            ws.set_path("/validators");
            ws.set_query(None);
            ws.set_fragment(None);
            Some(ws)
        } else {
            public_domain.then(|| PUBLIC_WS.parse().expect("public WebSocket URL"))
        }
    });
    // Preserve explicit WebSocket-only installations. Only pair the public endpoints by default.
    let graphql = graphql.or_else(|| {
        websocket
            .as_ref()
            .filter(|url| url.as_str() == PUBLIC_WS)
            .map(|_| PUBLIC_GRAPHQL.parse().expect("public GraphQL URL"))
    });
    (websocket, graphql)
}

#[derive(Debug, Deserialize)]
#[serde(transparent)]
struct RawValidatorSettings(Secret<Value>);

impl_loadable_from_settings!(Validator, RawValidatorSettings -> ValidatorSettings);

impl FromRawConf<RawValidatorSettings> for ValidatorSettings {
    /// Parse validator settings, preserving explicit interval, chain interval, then default precedence.
    fn from_config_filtered(
        raw: RawValidatorSettings,
        cwp: &ConfigPath,
        _filter: (),
        agent_name: &str,
    ) -> ConfigResult<Self> {
        let raw = raw.0.expose_secret().clone();
        let curr_dir = std::env::current_dir().map_err(|err| {
            let mut config_err = ConfigParsingError::default();
            config_err.push(cwp.clone(), eyre::eyre!(err.to_string()));
            config_err
        })?;

        let mut err = ConfigParsingError::default();

        let p = ValueParser::new(cwp.clone(), &raw);
        for removed in ["lightweight", "leightweigt"] {
            if raw.get(removed).is_some() {
                err.push(cwp.add(removed), eyre!(
                    "Remove the obsolete {removed} setting. Frontier bootstrap and checkpoint verification use RPC. Set allowRpcIndexingFallback to false with explorerApiUrl to use Explorer for routine insertion indexing."
                ));
            }
        }

        let origin_chain_name = p
            .chain(&mut err)
            .get_key("originChainName")
            .parse_string()
            .end();

        let allow_public_rpcs = p
            .chain(&mut err)
            .get_opt_key("allowPublicRpcs")
            .parse_bool()
            .unwrap_or(false);

        let skip_announce = p
            .chain(&mut err)
            .get_opt_key("skipAnnounce")
            .parse_bool()
            .unwrap_or(false);

        let origin_chain_name_set = origin_chain_name.map(|s| HashSet::from([s]));

        let consensus_name = origin_chain_name
            .and_then(|name| {
                p.chain(&mut err)
                    .get_key("chains")
                    .get_key(name)
                    .get_opt_key("rpcConsensusType")
                    .parse_string()
                    .end()
            })
            .unwrap_or("majority");
        let configured_consensus = match consensus_name {
            "quorum" => Some(CheckpointConsensus::Quorum),
            "majority" => Some(CheckpointConsensus::Majority),
            "single" | "fallback" => None,
            _ => {
                err.push(
                    cwp.clone(),
                    eyre!("Unknown rpcConsensusType: {consensus_name}"),
                );
                None
            }
        };
        let checkpoint_consensus = configured_consensus;
        // Quorum/majority vote on checkpoint history in the validator, not on raw
        // JSON responses. Indexing and auxiliary reads use ordinary fallback.
        // Normalize only the base parser's copy, preserving the configured endpoint metadata.
        let mut base_raw = raw.clone();
        if configured_consensus.is_some() {
            if let Some(name) = origin_chain_name {
                if let Some(chain) = base_raw
                    .get_mut("chains")
                    .and_then(|chains| chains.get_mut(name.to_ascii_lowercase()))
                    .and_then(Value::as_object_mut)
                {
                    chain.insert("rpcconsensustype".into(), "fallback".into());
                }
            }
        }
        let base_parser = ValueParser::new(cwp.clone(), &base_raw);
        let base: Option<Settings> = base_parser
            .parse_from_raw_config::<Settings, RawAgentConf, Option<&HashSet<&str>>>(
                origin_chain_name_set.as_ref(),
                "Expected valid base agent configuration",
                agent_name.to_string(),
            )
            .take_config_err(&mut err);

        let origin_chain = if let (Some(base), Some(origin_chain_name)) = (&base, origin_chain_name)
        {
            base.lookup_domain(origin_chain_name)
                .context("Missing configuration for the origin chain")
                .take_err(&mut err, || cwp.add("origin_chain_name"))
        } else {
            None
        };

        let validator = p
            .chain(&mut err)
            .get_key("validator")
            .parse_from_raw_config::<SignerConf, RawAgentSignerConf, NoFilter>(
                (),
                "Expected valid validator configuration",
                agent_name.to_string(),
            )
            .end();

        let db = p
            .chain(&mut err)
            .get_opt_key("db")
            .parse_from_str("Expected db file path")
            .unwrap_or_else(|| {
                curr_dir.join(format!("validator_db_{}", origin_chain_name.unwrap_or("")))
            });

        let checkpoint_syncer = p
            .chain(&mut err)
            .get_key("checkpointSyncer")
            .and_then(parse_checkpoint_syncer)
            .end();

        cfg_unwrap_all!(cwp, err: [origin_chain_name]);

        let reorg_period = p
            .chain(&mut err)
            .get_key("chains")
            .get_key(origin_chain_name)
            .get_opt_key("blocks")
            .get_opt_key("reorgPeriod")
            .parse_value("Invalid reorgPeriod")
            .unwrap_or(ReorgPeriod::from_blocks(1));

        // Retains the 2s fallback #8843 established: only the precedence is new (explicit
        // `interval` -> chain's `index.interval` -> this default), not the default itself, to
        // avoid widening checkpoint-availability latency for validators that don't configure
        // either.
        const DEFAULT_INTERVAL: Duration = Duration::from_secs(2);
        let explicit_interval = p
            .chain(&mut err)
            .get_opt_key("interval")
            .parse_poll_interval_seconds()
            .end();
        let chain_interval = p
            .chain(&mut err)
            .get_key("chains")
            .get_key(origin_chain_name)
            .get_opt_key("index")
            .get_opt_key("interval")
            .parse_poll_interval_seconds()
            .end();
        let interval = explicit_interval
            .or(chain_interval)
            .unwrap_or(DEFAULT_INTERVAL);

        let chain = p
            .chain(&mut err)
            .get_key("chains")
            .get_key(origin_chain_name)
            .end()
            .ok_or_else(|| {
                let mut config_err = ConfigParsingError::default();
                config_err.push(cwp.clone(), eyre::eyre!("chains missing".to_string()));
                config_err
            })?;

        let configured_max_sign_concurrency = p
            .chain(&mut err)
            .get_opt_key("maxSignConcurrency")
            .parse_u64()
            .end();
        let max_sign_concurrency =
            parse_max_sign_concurrency(configured_max_sign_concurrency, cwp, &mut err);

        let websocket_url: Option<url::Url> = p
            .chain(&mut err)
            .get_opt_key("websocketUrl")
            .parse_from_str("Expected a valid Merkle tree hook WebSocket URL")
            .end();
        if let Some(url) = &websocket_url {
            if !matches!(url.scheme(), "ws" | "wss") {
                err.push(
                    cwp.clone(),
                    eyre::eyre!("`websocketUrl` must use ws:// or wss://"),
                );
            }
            if url.path() != "/validators" || url.query().is_some() {
                err.push(
                    cwp.clone(),
                    eyre::eyre!("`websocketUrl` must use /validators without query parameters"),
                );
            }
        }

        let allow_rpc_indexing_fallback = p
            .chain(&mut err)
            .get_opt_key("allowRpcIndexingFallback")
            .parse_bool()
            .unwrap_or(true);
        let api_url: Option<url::Url> = p
            .chain(&mut err)
            .get_opt_key("explorerApiUrl")
            .parse_from_str("Expected a valid Explorer GraphQL URL")
            .end();
        if api_url
            .as_ref()
            .is_some_and(|url| !matches!(url.scheme(), "http" | "https"))
        {
            err.push(
                cwp.add("explorerapiurl"),
                eyre!("Expected http:// or https://"),
            );
        }

        let mut rpcs = get_rpc_urls(&chain, "rpcUrls", "customRpcUrls", &mut err);
        // this is only relevant for cosmos
        rpcs.extend(get_rpc_urls(&chain, "grpcUrls", "customGrpcUrls", &mut err));
        // tron wallet urls
        rpcs.extend(get_rpc_urls(
            &chain,
            "walletUrls",
            "customWalletUrls",
            &mut err,
        ));
        rpcs.extend(get_rpc_urls(
            &chain,
            "walletSolidityUrls",
            "customWalletSolidityUrls",
            &mut err,
        ));

        for removed in ["additionalQuorumRpcUrls", "customAdditionalQuorumRpcUrls"] {
            if chain.chain(&mut err).get_opt_key(removed).end().is_some() {
                err.push(cwp.add("chains").add(origin_chain_name).add(&removed.to_ascii_lowercase()), eyre!(
                    "{removed} was removed; move its endpoints into rpcUrls/customRpcUrls and remove the obsolete setting. Validators use rpcConsensusType"
                ));
            }
        }

        cfg_unwrap_all!(cwp, err: [base, origin_chain, validator, checkpoint_syncer]);

        let mut base: Settings = base;
        // Tron and Ethereum both use secp256k1 keys, so the validator attestation
        // signer can double as the origin chain signer (used for self-announce txs).
        if matches!(
            origin_chain.domain_protocol(),
            HyperlaneDomainProtocol::Ethereum | HyperlaneDomainProtocol::Tron
        ) {
            if let Some(origin) = base.chains.get_mut(&origin_chain) {
                origin.signer.get_or_insert_with(|| validator.clone());
            }
        }

        let public_domain = matches!(
            origin_chain.domain_type(),
            HyperlaneDomainType::Mainnet | HyperlaneDomainType::Testnet
        );
        let (websocket_url, api_url) = explorer_endpoints(public_domain, websocket_url, api_url);
        if !allow_rpc_indexing_fallback && api_url.is_none() {
            err.push(
                cwp.add("allowrpcindexingfallback"),
                eyre!("Configure explorerApiUrl for Explorer-only indexing on this domain"),
            );
        }
        err.into_result(Self {
            base,
            db,
            origin_chain,
            validator,
            checkpoint_syncer,
            reorg_period,
            interval,
            websocket_url: websocket_url.map(Secret::new),
            explorer_api_url: api_url.map(Secret::new),
            allow_rpc_indexing_fallback,
            checkpoint_consensus,
            rpcs,
            allow_public_rpcs,
            skip_announce,
            max_sign_concurrency,
        })
    }
}

fn parse_max_sign_concurrency(
    configured: Option<u64>,
    cwp: &ConfigPath,
    err: &mut ConfigParsingError,
) -> usize {
    let configured = configured.unwrap_or(50);
    match usize::try_from(configured) {
        Ok(value @ 1..=MAX_SIGN_CONCURRENCY) => value,
        _ => {
            err.push(
                cwp.add("max_sign_concurrency"),
                eyre::eyre!("`maxSignConcurrency` must be between 1 and {MAX_SIGN_CONCURRENCY}"),
            );
            DEFAULT_MAX_SIGN_CONCURRENCY
        }
    }
}

/// Extracts all of the rpc urls
///
/// rpcKey is either grpcUrls or rpcUrls
/// overrideKey is either customGrpcUrls or customRpcUrls
fn get_rpc_urls(
    chain: &ValueParser,
    rpc_key: &str,
    override_key: &str,
    err: &mut ConfigParsingError,
) -> Vec<RpcConfig> {
    // struct looks like the following
    // ```rust
    // {
    //   rpc: [
    //     {
    //       "http": "http://my-rpc-url.com",
    //       "public": true
    //     }
    //   ]
    // }
    // ```
    let base = chain
        .chain(err)
        .get_opt_key(rpc_key)
        .into_array_iter()
        .map(|urls| {
            urls.filter_map(|v| {
                let public = v
                    .chain(err)
                    .get_opt_key("public")
                    .parse_bool()
                    .unwrap_or(false);
                let url: Option<&str> = v.chain(err).get_key("http").parse_string().end();
                url.map(|url| RpcConfig {
                    url: Secret::new(url.to_owned()),
                    public,
                })
            })
            .collect_vec()
        })
        .unwrap_or_default();
    let overrides = chain
        .chain(err)
        .get_opt_key(override_key)
        .parse_string()
        .end()
        .map(|urls| {
            urls.split(',')
                .map(str::trim)
                .filter(|url| !url.is_empty())
                .map(|url| RpcConfig {
                    url: Secret::new(url.to_owned()),
                    public: false,
                })
                .collect_vec()
        });
    overrides.unwrap_or(base)
}

/// Expects ValidatorAgentConfig.checkpointSyncer
fn parse_checkpoint_syncer(syncer: ValueParser) -> ConfigResult<CheckpointSyncerConf> {
    let mut err = ConfigParsingError::default();
    let syncer_type = syncer.chain(&mut err).get_key("type").parse_string().end();

    match syncer_type {
        Some("localStorage") => {
            let path = syncer
                .chain(&mut err)
                .get_key("path")
                .parse_from_str("Expected checkpoint syncer file path")
                .end();
            cfg_unwrap_all!(&syncer.cwp, err: [path]);
            err.into_result(CheckpointSyncerConf::LocalStorage { path })
        }
        Some("s3") => {
            let bucket = syncer
                .chain(&mut err)
                .get_key("bucket")
                .parse_string()
                .end()
                .map(str::to_owned);
            let region: Option<String> = syncer
                .chain(&mut err)
                .get_key("region")
                .parse_string()
                .end()
                .map(str::to_owned);
            let folder = syncer
                .chain(&mut err)
                .get_opt_key("folder")
                .parse_string()
                .end()
                .map(str::to_owned);

            cfg_unwrap_all!(&syncer.cwp, err: [bucket, region]);
            err.into_result(CheckpointSyncerConf::S3 {
                bucket,
                region: Region::new(region),
                folder,
            })
        }
        Some("gcs") => {
            let bucket = syncer
                .chain(&mut err)
                .get_key("bucket")
                .parse_string()
                .end()
                .map(str::to_owned);
            let folder = syncer
                .chain(&mut err)
                .get_opt_key("folder")
                .parse_string()
                .end()
                .map(str::to_owned);
            let service_account_key = syncer
                .chain(&mut err)
                .get_opt_key("serviceAccountKey")
                .parse_string()
                .end()
                .map(str::to_owned);
            let user_secrets = syncer
                .chain(&mut err)
                .get_opt_key("userSecrets")
                .parse_string()
                .end()
                .map(str::to_owned);
            let use_application_default = syncer
                .chain(&mut err)
                .get_opt_key("useApplicationDefault")
                .parse_bool()
                .end()
                .unwrap_or(false);

            cfg_unwrap_all!(&syncer.cwp, err: [bucket]);
            err.into_result(CheckpointSyncerConf::Gcs {
                bucket,
                folder,
                service_account_key,
                user_secrets,
                use_application_default,
            })
        }
        Some("onchain") => {
            let chain_name = syncer
                .chain(&mut err)
                .get_key("chainName")
                .parse_string()
                .end();
            let contract_address = syncer
                .chain(&mut err)
                .get_key("contractAddress")
                .parse_address_hash()
                .end();
            cfg_unwrap_all!(&syncer.cwp, err: [chain_name, contract_address]);
            err.into_result(CheckpointSyncerConf::Onchain {
                chain_name: chain_name.to_string(),
                contract_address,
            })
        }
        Some(_) => Err(eyre!("Unknown checkpoint syncer type"))
            .into_config_result(|| (&syncer.cwp).add("type")),
        None => Err(err),
    }
}

#[cfg(test)]
mod test {
    use super::*;

    #[test]
    fn explorer_defaults_and_overrides() {
        let ws: url::Url = PUBLIC_WS.parse().expect("WebSocket URL");
        let api: url::Url = PUBLIC_GRAPHQL.parse().expect("GraphQL URL");
        assert_eq!(explorer_endpoints(true, None, None), (Some(ws), Some(api)));
        assert_eq!(explorer_endpoints(false, None, None), (None, None));
        let private: url::Url = "ws://localhost:9000/validators"
            .parse()
            .expect("WebSocket URL");
        assert_eq!(
            explorer_endpoints(true, Some(private.clone()), None),
            (Some(private.clone()), None)
        );
        let api: url::Url = "http://localhost:9000/private/graphql"
            .parse()
            .expect("GraphQL URL");
        assert_eq!(
            explorer_endpoints(false, None, Some(api.clone())),
            (Some(private), Some(api))
        );
    }

    #[test]
    fn max_sign_concurrency_is_bounded() {
        let cwp = ConfigPath::default();
        let max_sign_concurrency =
            u64::try_from(MAX_SIGN_CONCURRENCY).expect("MAX_SIGN_CONCURRENCY must fit in u64");

        for (configured, expected) in [
            (None, DEFAULT_MAX_SIGN_CONCURRENCY),
            (Some(1), 1),
            (Some(max_sign_concurrency), MAX_SIGN_CONCURRENCY),
        ] {
            let mut err = ConfigParsingError::default();
            assert_eq!(
                parse_max_sign_concurrency(configured, &cwp, &mut err),
                expected
            );
            assert!(err.is_ok());
        }

        for configured in [0, max_sign_concurrency + 1, u64::MAX] {
            let mut err = ConfigParsingError::default();
            assert_eq!(
                parse_max_sign_concurrency(Some(configured), &cwp, &mut err),
                DEFAULT_MAX_SIGN_CONCURRENCY
            );
            assert!(!err.is_ok());
            assert!(err.to_string().contains("maxSignConcurrency"));
        }
    }

    #[test]
    fn test_get_rpc_urls_explicit() {
        let expected = [
            RpcConfig {
                url: "http://my-rpc-url.com".to_string().into(),
                public: true,
            },
            RpcConfig {
                url: "http://my-rpc-url-2.com".to_string().into(),
                public: false,
            },
        ];

        let rpcs = expected
            .iter()
            .map(|rpc| {
                serde_json::json!({
                    "http": rpc.url.expose_secret(),
                    "public": rpc.public
                })
            })
            .collect::<Vec<_>>();
        let rpcs = serde_json::json!({
            "rpcurls": rpcs
        });

        let mut err = ConfigParsingError::default();
        let value_parser = ValueParser::new(ConfigPath::default(), &rpcs);
        let parsed = get_rpc_urls(&value_parser, "rpcUrls", "customRpcUrls", &mut err); // why does it convert to lowercase?

        assert_eq!(parsed.len(), expected.len());
        for (i, rpc) in expected.iter().enumerate() {
            assert_eq!(parsed[i].url.expose_secret(), rpc.url.expose_secret());
            assert_eq!(parsed[i].public, rpc.public);
        }
    }

    #[test]
    fn test_get_rpc_urls_implicit_private() {
        let rpcs = r#"
            {
                "rpcurls": [
                    {
                        "http": "http://my-rpc-url.com"
                    },
                    {
                        "http": "http://my-rpc-url-2.com",
                        "public": false
                    }
                ]
            }
        "#;
        let rpcs = serde_json::from_str(rpcs).unwrap();
        let mut err = ConfigParsingError::default();
        let value_parser = ValueParser::new(ConfigPath::default(), &rpcs);
        let parsed = get_rpc_urls(&value_parser, "rpcUrls", "customRpcUrls", &mut err);

        assert_eq!(parsed.len(), 2);
        assert_eq!(parsed[0].url.expose_secret(), "http://my-rpc-url.com");
        assert!(!parsed[0].public);
        assert_eq!(parsed[1].url.expose_secret(), "http://my-rpc-url-2.com");
        assert!(!parsed[1].public);
    }

    #[test]
    fn test_get_rpc_urls_overrides() {
        let rpcs = r#"
            {
                "rpcurls": [
                    {
                        "http": "http://my-rpc-url.com"
                    },
                    {
                        "http": "http://my-rpc-url-2.com",
                        "public": false
                    }
                ],
                "customrpcurls": "http://my-rpc-url-3.com,http://my-rpc-url-4.com"
            }
        "#;
        let rpcs = serde_json::from_str(rpcs).unwrap();
        let mut err = ConfigParsingError::default();
        let value_parser = ValueParser::new(ConfigPath::default(), &rpcs);
        let parsed = get_rpc_urls(&value_parser, "rpcUrls", "customRpcUrls", &mut err);

        assert_eq!(parsed.len(), 2);
        assert_eq!(parsed[0].url.expose_secret(), "http://my-rpc-url-3.com");
        assert!(!parsed[0].public);
        assert_eq!(parsed[1].url.expose_secret(), "http://my-rpc-url-4.com");
        assert!(!parsed[1].public);
    }

    fn validator_settings_fixture() -> Value {
        serde_json::json!({
            "originchainname": "test",
            "websocketurl": "wss://scraper.example/validators",
            "validator": {"type": "hexKey", "key": format!("0x{}", "11".repeat(32))},
            "checkpointsyncer": {"type": "localStorage", "path": "/tmp/validator-checkpoints"},
            "chains": {"test": {
                "name": "test", "domainid": 1337, "chainid": 1337, "protocol": "ethereum",
                "rpcurls": [
                    {"http": "https://public.example", "public": true},
                    {"http": "https://private.example", "public": false}
                ],
                "customrpcurls": "https://private-override.example",
                "mailbox": "0x0000000000000000000000000000000000000001",
                "interchaingaspaymaster": "0x0000000000000000000000000000000000000002",
                "validatorannounce": "0x0000000000000000000000000000000000000003",
                "merkletreehook": "0x0000000000000000000000000000000000000004"
            }}
        })
    }

    #[test]
    fn rpc_indexing_fallback_defaults_on_and_explorer_only_requires_a_history_source() {
        let parse = |raw: Value| {
            ValidatorSettings::from_config_filtered(
                RawValidatorSettings(raw.into()),
                &ConfigPath::default(),
                (),
                "validator",
            )
        };
        let mut raw = validator_settings_fixture();
        assert!(
            parse(raw.clone())
                .expect("default config")
                .allow_rpc_indexing_fallback
        );
        raw["allowrpcindexingfallback"] = false.into();
        assert!(parse(raw.clone()).is_err());
        raw["explorerapiurl"] = "http://127.0.0.1:8080/graphql".into();
        assert!(
            !parse(raw)
                .expect("Explorer-only config")
                .allow_rpc_indexing_fallback
        );
    }

    #[test]
    fn rejects_invalid_validator_websocket_paths_at_startup() {
        for url in [
            "wss://scraper.example/agents",
            "wss://scraper.example/validators?domain=1",
        ] {
            let mut raw = validator_settings_fixture();
            raw["websocketurl"] = url.into();
            let result = ValidatorSettings::from_config_filtered(
                RawValidatorSettings(raw.into()),
                &ConfigPath::default(),
                (),
                "validator",
            );
            assert!(result.is_err());
        }
    }

    #[test]
    fn checkpoint_consensus_is_protocol_independent() {
        for protocol in [
            "ethereum",
            "sealevel",
            "cosmos",
            "cosmosnative",
            "starknet",
            "radix",
            "tron",
            #[cfg(feature = "aleo")]
            "aleo",
        ] {
            for (mode, expected) in [
                ("quorum", Some(CheckpointConsensus::Quorum)),
                ("majority", Some(CheckpointConsensus::Majority)),
                ("single", None),
                ("fallback", None),
            ] {
                let mut raw = validator_settings_fixture();

                let chain = &mut raw["chains"]["test"];
                chain["protocol"] = protocol.into();
                chain["rpcconsensustype"] = mode.into();
                chain["chainid"] = if protocol.starts_with("cosmos") {
                    "test-1"
                } else {
                    "1337"
                }
                .into();
                chain["grpcurls"] = serde_json::json!([{"http":"https://grpc-a.example"},{"http":"https://grpc-b.example"}]);
                chain["walleturls"] = serde_json::json!([{"http":"https://wallet.example"}]);
                chain["walletsolidityurls"] = serde_json::json!([{"http":"https://solid-a.example"},{"http":"https://solid-b.example"}]);
                chain["gatewayurls"] = serde_json::json!([{"http":"https://gateway.example"}]);
                chain["bech32prefix"] = "test".into();
                chain["gasprice"] = serde_json::json!({"denom":"utest","amount":"0.1"});
                chain["contractaddressbytes"] = 32.into();
                chain["networkname"] = "mainnet".into();
                chain["nativetoken"] = serde_json::json!({"denom":"0x0000000000000000000000000000000000000005","decimals":18,"symbol":"TEST"});
                chain["mailboxprogram"] = "mailbox.aleo".into();
                chain["hookmanagerprogram"] = "hooks.aleo".into();
                chain["ismmanagerprogram"] = "isms.aleo".into();
                chain["validatorannounceprogram"] = "announce.aleo".into();
                let settings = ValidatorSettings::from_config_filtered(
                    RawValidatorSettings(raw.into()),
                    &ConfigPath::default(),
                    (),
                    "validator",
                )
                .unwrap_or_else(|err| panic!("{protocol}/{mode}: {err}"));
                assert_eq!(settings.checkpoint_consensus, expected);
                if expected.is_some() {
                    if let hyperlane_base::settings::ChainConnectionConf::Ethereum(conn) =
                        &settings.chains[&settings.origin_chain].connection
                    {
                        assert!(matches!(
                            conn.rpc_connection,
                            hyperlane_ethereum::RpcConnectionConf::HttpFallback { .. }
                        ));
                    }
                }
            }
        }
        let raw = validator_settings_fixture();

        let settings = ValidatorSettings::from_config_filtered(
            RawValidatorSettings(raw.into()),
            &ConfigPath::default(),
            (),
            "validator",
        )
        .unwrap();
        assert_eq!(
            settings.checkpoint_consensus,
            Some(CheckpointConsensus::Majority)
        );
    }

    #[test]
    fn removed_quorum_settings_require_migration() {
        for (key, value) in [
            (
                "additionalquorumrpcurls",
                serde_json::json!([{"http": "https://quorum.example"}]),
            ),
            ("additionalquorumrpcurls", serde_json::json!([])),
            (
                "customadditionalquorumrpcurls",
                serde_json::json!("https://quorum.example"),
            ),
            ("customadditionalquorumrpcurls", serde_json::json!("")),
        ] {
            let mut raw = validator_settings_fixture();

            raw["chains"]["test"][key] = value;
            let error = ValidatorSettings::from_config_filtered(
                RawValidatorSettings(raw.into()),
                &ConfigPath::default(),
                (),
                "validator",
            )
            .expect_err("obsolete quorum configuration must not be silently ignored");
            assert!(error.to_string().contains("was removed"));
        }
    }

    #[test]
    fn accepts_non_evm_validator_configuration() {
        let mut raw = validator_settings_fixture();
        raw["chains"]["test"]["protocol"] = Value::String("sealevel".into());
        let settings = ValidatorSettings::from_config_filtered(
            RawValidatorSettings(raw.into()),
            &ConfigPath::default(),
            (),
            "validator",
        )
        .expect("non-EVM validator");
        assert_eq!(
            settings.origin_chain.domain_protocol(),
            HyperlaneDomainProtocol::Sealevel
        );
    }

    #[test]
    fn keeps_all_rpc_urls_even_with_single_consensus() {
        for consensus in ["single", "fallback", "quorum", "majority"] {
            let mut raw = validator_settings_fixture();
            raw["chains"]["test"]
                .as_object_mut()
                .expect("chain object")
                .remove("customrpcurls");
            raw["chains"]["test"]["rpcconsensustype"] = consensus.into();
            let settings = ValidatorSettings::from_config_filtered(
                RawValidatorSettings(raw.into()),
                &ConfigPath::default(),
                (),
                "validator",
            )
            .expect("validator configuration");
            assert_eq!(settings.rpcs.len(), 2);
            assert!(settings.rpcs[0].public);
            assert!(!settings.rpcs[1].public);
        }
    }

    #[test]
    fn metadata_includes_cosmos_and_tron_state_read_transports() {
        use crate::validator::ValidatorMetadata;
        use hyperlane_base::MetadataFromSettings;

        for protocol in ["cosmos", "cosmosnative", "tron"] {
            let mut raw = validator_settings_fixture();

            let chain = &mut raw["chains"]["test"];
            chain["protocol"] = protocol.into();
            chain["chainid"] = if protocol.starts_with("cosmos") {
                "test-1"
            } else {
                "1337"
            }
            .into();
            chain["bech32prefix"] = "test".into();
            chain["gasprice"] = serde_json::json!({"denom": "utest", "amount": "0.1"});
            chain["contractaddressbytes"] = 32.into();
            chain["grpcurls"] = serde_json::json!([{"http": "https://grpc-registry.example"}]);
            chain["customgrpcurls"] = "https://grpc-private.example".into();
            chain["walleturls"] = serde_json::json!([{"http": "https://wallet.example"}]);
            chain["walletsolidityurls"] =
                serde_json::json!([{"http": "https://solid-registry.example"}]);
            chain["customwalletsolidityurls"] = "https://solid-private.example".into();
            let settings = ValidatorSettings::from_config_filtered(
                RawValidatorSettings(raw.into()),
                &ConfigPath::default(),
                (),
                "validator",
            )
            .expect("valid transport configuration");
            let metadata = serde_json::to_value(ValidatorMetadata::build_metadata(&settings))
                .expect("serialized metadata");
            let hashes: Vec<_> = metadata["rpcs"]
                .as_array()
                .expect("RPC metadata")
                .iter()
                .map(|entry| entry["url_hash"].clone())
                .collect();
            for url in [
                "https://private-override.example",
                "https://grpc-private.example",
                "https://wallet.example",
                "https://solid-private.example",
            ] {
                let expected =
                    serde_json::to_value(hyperlane_core::H256::from(ethers::utils::keccak256(url)))
                        .expect("hash");
                assert!(hashes.contains(&expected), "{protocol}: missing transport");
            }
            assert_eq!(hashes.len(), 4);
        }
    }

    /// Parse real validator settings so interval cases exercise startup validation and precedence.
    fn parse_with_intervals(
        top_level: Option<Value>,
        chain_index: Option<Value>,
    ) -> ConfigResult<ValidatorSettings> {
        let mut raw = validator_settings_fixture();

        if let Some(interval) = top_level {
            raw["interval"] = interval;
        }
        if let Some(interval) = chain_index {
            raw["chains"]["test"]["index"] = serde_json::json!({ "interval": interval });
        }
        ValidatorSettings::from_config_filtered(
            RawValidatorSettings(raw.into()),
            &ConfigPath::default(),
            (),
            "validator",
        )
    }

    /// Top-level `interval` wins over the origin chain's `index.interval`, which wins over the 2s
    /// default; both are seconds and accept fractions as numbers or strings.
    #[test]
    fn interval_precedence_accepts_fractional_seconds() {
        use serde_json::json;
        let ms = Duration::from_millis;
        for (top_level, chain_index, expected) in [
            (None, None, Duration::from_secs(2)),
            (Some(json!(0.1)), None, ms(100)),
            (Some(json!("0.1")), None, ms(100)),
            (None, Some(json!(0.1)), ms(100)),
            (None, Some(json!("0.1")), ms(100)),
            (Some(json!(0.25)), Some(json!(3)), ms(250)),
            (Some(json!(3)), Some(json!(0.25)), Duration::from_secs(3)),
            (Some(json!("1.5")), Some(json!("0.1")), ms(1500)),
            (None, Some(json!(7)), Duration::from_secs(7)),
            (Some(json!(0.01)), None, ms(10)),
            (None, Some(json!("0.01")), ms(10)),
        ] {
            let case = format!("top={top_level:?} chain={chain_index:?}");
            let settings = parse_with_intervals(top_level, chain_index)
                .unwrap_or_else(|err| panic!("{case}: {err}"));
            assert_eq!(settings.interval, expected, "{case}");
        }
    }

    /// Invalid values are rejected wherever they appear, even when the other key is valid, so a
    /// typo never silently falls back to another interval or becomes a near-zero wait.
    #[test]
    fn interval_rejects_nonpositive_malformed_and_unrepresentable_values() {
        use serde_json::json;
        for invalid in [
            json!(0),
            json!("0"),
            json!(0.0),
            json!(-1),
            json!(-0.1),
            json!("-0.1"),
            json!(1e-10),
            json!("1e-10"),
            json!(0.009),
            json!("0.009"),
            json!(1e20),
            json!("1e400"),
            json!("NaN"),
            json!("inf"),
            json!(""),
            json!("abc"),
            json!(true),
        ] {
            let top = "config_path: `interval`";
            let chain = "config_path: `chains.test.index.interval`";
            for (top_level, chain_index, path) in [
                (Some(invalid.clone()), None, top),
                (Some(invalid.clone()), Some(json!(0.1)), top),
                (None, Some(invalid.clone()), chain),
                (Some(json!(0.1)), Some(invalid.clone()), chain),
            ] {
                let case = format!("top={top_level:?} chain={chain_index:?}");
                let error = parse_with_intervals(top_level, chain_index)
                    .expect_err(&format!("{case} must be rejected"))
                    .to_string();
                assert!(error.contains(path), "{case}: {error}");
            }
        }
    }

    #[test]
    fn removed_lightweight_settings_point_to_explorer_indexing() {
        for flag in ["lightweight", "leightweigt"] {
            for value in [
                Value::Bool(true),
                Value::Bool(false),
                Value::String(String::new()),
            ] {
                let mut raw = validator_settings_fixture();
                raw[flag] = value;
                let error = ValidatorSettings::from_config_filtered(
                    RawValidatorSettings(raw.into()),
                    &ConfigPath::default(),
                    (),
                    "validator",
                )
                .expect_err("removed setting");
                assert!(error
                    .to_string()
                    .contains("allowRpcIndexingFallback to false"));
            }
        }
    }
}
