use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;
use ethers::prelude::Selector;
use ethers_prometheus::middleware::{ContractInfo, PrometheusMiddlewareConf};
use eyre::{eyre, Context, Report, Result};
use serde_json::Value;
use tracing::{instrument, warn};

use hyperlane_core::{
    config::OpSubmissionConfig, AggregationIsm, CcipReadIsm, ChainResult, ContractLocator,
    HyperlaneAbi, HyperlaneDomain, HyperlaneDomainProtocol, HyperlaneMessage, HyperlaneProvider,
    IndexMode, Indexer, InterchainGasPaymaster, InterchainGasPayment, InterchainSecurityModule,
    Mailbox, MerkleTreeHook, MerkleTreeInsertion, MultisigIsm, NativeToken, ReorgPeriod,
    RoutingIsm, SameChainCcrSwap, SequenceAwareIndexer, SubmitterType, ValidatorAnnounce, H160,
    H256,
};
use hyperlane_metric::prometheus_metric::ChainInfo;
use hyperlane_operation_verifier::ApplicationOperationVerifier;
use redact::Secret;

#[cfg(feature = "aleo")]
use hyperlane_aleo::{self as h_aleo, AleoProvider};
use hyperlane_cosmos::{
    self as h_cosmos, cw::CwQueryClient, native::ModuleQueryClient, CosmosProvider,
};
use hyperlane_ethereum::{
    self as h_eth, BuildableWithProvider, EthereumInterchainGasPaymasterAbi, EthereumMailboxAbi,
    EthereumReorgPeriod, EthereumValidatorAnnounceAbi,
};
use hyperlane_radix::{self as h_radix, RadixProvider};
use hyperlane_sealevel::{
    self as h_sealevel, fallback::SealevelFallbackRpcClient, SealevelProvider, TransactionSubmitter,
};
use hyperlane_starknet::{self as h_starknet, StarknetProvider};
use hyperlane_tron::{self as h_tron, TronProvider};

use crate::{
    metrics::AgentMetricsConf,
    settings::signers::{BuildableWithSignerConf, SignerConf},
    CoreMetrics,
};

use super::ChainSigner;

/// A trait for converting to a type from a chain configuration with metrics
#[async_trait]
pub trait TryFromWithMetrics<T>: Sized {
    /// Try to convert the chain configuration into the type
    async fn try_from_with_metrics(
        conf: &ChainConf,
        metrics: &CoreMetrics,
        advanced_log_meta: bool,
    ) -> Result<Self>;
}

/// Contains JSON value which can contain chain-specific configuration which is parsed by
/// AdaptsChain trait implementation.
#[allow(dead_code)]
#[derive(Clone, Debug, Default)]
pub struct RawChainConf(Secret<Value>);

impl From<Value> for RawChainConf {
    fn from(value: Value) -> Self {
        Self(value.into())
    }
}

/// A chain setup is a domain ID, an address on that chain (where the mailbox is
/// deployed) and details for connecting to the chain API.
#[derive(Clone, Debug)]
pub struct ChainConf {
    /// The domain
    pub domain: HyperlaneDomain,
    /// Signer configuration for this chain
    pub signer: Option<SignerConf>,
    /// EVM signer used for authenticated CCS reads on Sealevel.
    pub ccs_signer: Option<SignerConf>,
    /// Identity keypair used as the relayer's on-chain identity (e.g. for TrustedRelayer ISMs).
    /// Only valid for Sealevel chains — an error is returned if set on other protocols.
    /// Falls back to `signer` if not set.
    pub identity: Option<SignerConf>,
    /// Submitter type for this chain
    pub submitter: SubmitterType,
    /// The estimated block time, i.e. the average time the next block is added to the chain
    pub estimated_block_time: Duration,
    /// The reorg period of the chain, i.e. the number of blocks until finality
    pub reorg_period: ReorgPeriod,
    /// Addresses of contracts on the chain
    pub addresses: CoreContractAddresses,
    /// The chain connection details
    pub connection: ChainConnectionConf,
    /// Configure chain-specific metrics information. This will automatically
    /// add all contract addresses but will not override any set explicitly.
    /// Use `metrics_conf()` to get the metrics.
    pub metrics_conf: PrometheusMiddlewareConf,
    /// Settings for event indexing
    pub index: IndexSettings,
    /// Number of blocks to wait before considering a transaction confirmed
    pub confirmations: u32,
    /// The chain ID (may differ from domain ID, e.g. Cosmos string chain IDs)
    pub chain_id: String,
    /// Whether to ignore reorg reports from this chain
    /// when it is the origin of a message.
    pub ignore_reorg_reports: bool,
    /// The native token denomination and decimal places
    pub native_token: NativeToken,
}

/// A sequence-aware indexer for messages
pub type MessageIndexer = Arc<dyn SequenceAwareIndexer<HyperlaneMessage>>;

/// A sequence-aware indexer for deliveries
pub type DeliveryIndexer = Arc<dyn SequenceAwareIndexer<H256>>;

/// A sequence-aware indexer for interchain gas payments
pub type IgpIndexer = Arc<dyn SequenceAwareIndexer<InterchainGasPayment>>;

/// A sequence-aware indexer for merkle tree hooks
pub type MerkleTreeHookIndexer = Arc<dyn SequenceAwareIndexer<MerkleTreeInsertion>>;

#[async_trait]
impl TryFromWithMetrics<ChainConf> for MessageIndexer {
    async fn try_from_with_metrics(
        conf: &ChainConf,
        metrics: &CoreMetrics,
        advanced_log_meta: bool,
    ) -> Result<Self> {
        conf.build_message_indexer(metrics, advanced_log_meta)
            .await
            .map(Into::into)
    }
}

#[async_trait]
impl TryFromWithMetrics<ChainConf> for DeliveryIndexer {
    async fn try_from_with_metrics(
        conf: &ChainConf,
        metrics: &CoreMetrics,
        advanced_log_meta: bool,
    ) -> Result<Self> {
        conf.build_delivery_indexer(metrics, advanced_log_meta)
            .await
            .map(Into::into)
    }
}

#[async_trait]
impl TryFromWithMetrics<ChainConf> for IgpIndexer {
    async fn try_from_with_metrics(
        conf: &ChainConf,
        metrics: &CoreMetrics,
        advanced_log_meta: bool,
    ) -> Result<Self> {
        conf.build_interchain_gas_payment_indexer(metrics, advanced_log_meta)
            .await
            .map(Into::into)
    }
}

#[async_trait]
impl TryFromWithMetrics<ChainConf> for MerkleTreeHookIndexer {
    async fn try_from_with_metrics(
        conf: &ChainConf,
        metrics: &CoreMetrics,
        advanced_log_meta: bool,
    ) -> Result<Self> {
        conf.build_merkle_tree_hook_indexer(metrics, advanced_log_meta)
            .await
            .map(Into::into)
    }
}

/// A connection to _some_ blockchain.
#[derive(Clone, Debug)]
// TODO: re-enable this clippy check once the new submitter is shipped,
// since it might take in configs in a different way
#[allow(clippy::large_enum_variant)]
pub enum ChainConnectionConf {
    /// Ethereum configuration
    Ethereum(h_eth::ConnectionConf),
    /// Sealevel configuration.
    Sealevel(h_sealevel::ConnectionConf),
    /// Cosmos configuration.
    Cosmos(h_cosmos::ConnectionConf),
    /// Starknet configuration.
    Starknet(h_starknet::ConnectionConf),
    /// Cosmos native configuration
    CosmosNative(h_cosmos::ConnectionConf),
    /// Radix configuration
    Radix(h_radix::ConnectionConf),
    /// Aleo configuration
    #[cfg(feature = "aleo")]
    Aleo(h_aleo::ConnectionConf),
    /// Tron configuration
    Tron(h_tron::ConnectionConf),
}

impl ChainConnectionConf {
    /// Get what hyperlane protocol is in use for this chain.
    pub fn protocol(&self) -> HyperlaneDomainProtocol {
        match self {
            Self::Ethereum(_) => HyperlaneDomainProtocol::Ethereum,
            Self::Sealevel(_) => HyperlaneDomainProtocol::Sealevel,
            Self::Cosmos(_) => HyperlaneDomainProtocol::Cosmos,
            Self::Starknet(_) => HyperlaneDomainProtocol::Starknet,
            Self::CosmosNative(_) => HyperlaneDomainProtocol::CosmosNative,
            Self::Radix(_) => HyperlaneDomainProtocol::Radix,
            Self::Tron(_) => HyperlaneDomainProtocol::Tron,
            #[cfg(feature = "aleo")]
            Self::Aleo(_) => HyperlaneDomainProtocol::Aleo,
        }
    }

    /// Get the message batch configuration for this chain.
    pub fn operation_submission_config(&self) -> Option<&OpSubmissionConfig> {
        match self {
            Self::Ethereum(conf) => Some(&conf.op_submission_config),
            Self::Cosmos(conf) => Some(&conf.op_submission_config),
            Self::Sealevel(conf) => Some(&conf.op_submission_config),
            Self::Starknet(config) => Some(&config.op_submission_config),
            _ => None,
        }
    }
}

/// Addresses for mailbox chain contracts
#[derive(Clone, Debug, Default)]
pub struct CoreContractAddresses {
    /// Address of the mailbox contract
    pub mailbox: H256,
    /// Address of the InterchainGasPaymaster contract
    pub interchain_gas_paymaster: H256,
    /// Address of the ValidatorAnnounce contract
    pub validator_announce: H256,
    /// Address of the MerkleTreeHook contract
    pub merkle_tree_hook: H256,
}

/// Indexing settings
#[derive(Debug, Clone)]
pub struct IndexSettings {
    /// The height at which to start indexing contracts for watermark synchs.
    /// The lowest sequence to index for sequence-aware synchs.
    pub from: i64,
    /// The number of blocks to query at once when indexing contracts.
    pub chunk_size: u32,
    /// The indexing mode.
    pub mode: IndexMode,
    /// How long a cursor sleeps when it's caught up and has nothing new to
    /// index. Defaults to 5s, overridable via `index.interval` (fractional seconds) in
    /// the chain config.
    pub idle_sleep_duration: Duration,
    /// The raw `index.interval` as explicitly configured, if any. `None` means the chain didn't
    /// set it, distinct from `idle_sleep_duration` (which always has the 5s default baked in) -
    /// callers that need to distinguish "operator opted into a faster/slower poll" from "using
    /// the default" (e.g. the rate-limited cursor's near-tip tip-refresh throttle, which
    /// otherwise defaults to 30s) should use this instead.
    pub configured_interval: Option<Duration>,
}

impl Default for IndexSettings {
    fn default() -> Self {
        Self {
            from: 0,
            chunk_size: 0,
            mode: IndexMode::default(),
            idle_sleep_duration: Duration::from_secs(5),
            configured_interval: None,
        }
    }
}

impl ChainConf {
    /// Fetch the index settings and index mode, since they are often used together.
    pub fn index_settings(&self) -> IndexSettings {
        self.index.clone()
    }

    /// Try to convert the chain settings into an ApplicationOperationVerifier.
    pub async fn build_application_operation_verifier(
        &self,
        metrics: &CoreMetrics,
    ) -> Result<Box<dyn ApplicationOperationVerifier>> {
        let ctx = "Building application operation verifier";
        let locator = self.locator(H256::zero());
        let result: Result<Box<dyn ApplicationOperationVerifier>, Report> = match &self.connection {
            ChainConnectionConf::Ethereum(_conf) => Ok(Box::new(
                h_eth::application::EthereumApplicationOperationVerifier::new(),
            )
                as Box<dyn ApplicationOperationVerifier>),
            ChainConnectionConf::Tron(_conf) => Ok(Box::new(
                h_eth::application::EthereumApplicationOperationVerifier::new(),
            )
                as Box<dyn ApplicationOperationVerifier>),
            ChainConnectionConf::Sealevel(conf) => {
                let provider =
                    Arc::new(build_sealevel_provider(self, &locator, &[], conf, metrics));
                let verifier =
                    h_sealevel::application::SealevelApplicationOperationVerifier::new(provider);
                Ok(Box::new(verifier) as Box<dyn ApplicationOperationVerifier>)
            }
            ChainConnectionConf::Cosmos(_conf) => Ok(Box::new(
                h_cosmos::application::CosmosApplicationOperationVerifier::new(),
            )
                as Box<dyn ApplicationOperationVerifier>),
            ChainConnectionConf::Starknet(_conf) => Ok(Box::new(
                h_starknet::application::StarknetApplicationOperationVerifier::new(),
            )
                as Box<dyn ApplicationOperationVerifier>),
            ChainConnectionConf::CosmosNative(_) => Ok(Box::new(
                h_cosmos::application::CosmosApplicationOperationVerifier::new(),
            )
                as Box<dyn ApplicationOperationVerifier>),
            ChainConnectionConf::Radix(_) => Ok(Box::new(
                h_radix::application::RadixApplicationOperationVerifier::new(),
            )
                as Box<dyn ApplicationOperationVerifier>),
            #[cfg(feature = "aleo")]
            ChainConnectionConf::Aleo(_) => Ok(Box::new(
                h_aleo::application::AleoApplicationOperationVerifier::new(),
            )
                as Box<dyn ApplicationOperationVerifier>),
        };

        result.context(ctx)
    }

    /// Try to convert the chain settings into an HyperlaneProvider.
    pub async fn build_provider(
        &self,
        metrics: &CoreMetrics,
    ) -> Result<Box<dyn HyperlaneProvider>> {
        let ctx = "Building provider";
        let locator = self.locator(H256::zero());
        match &self.connection {
            ChainConnectionConf::Ethereum(conf) => {
                self.build_ethereum(conf, &locator, metrics, h_eth::HyperlaneProviderBuilder {})
                    .await
            }
            ChainConnectionConf::Sealevel(conf) => {
                let provider = build_sealevel_provider(
                    self,
                    &locator,
                    &[
                        self.addresses.mailbox,
                        self.addresses.interchain_gas_paymaster,
                    ],
                    conf,
                    metrics,
                );
                Ok(Box::new(provider) as Box<dyn HyperlaneProvider>)
            }
            ChainConnectionConf::Cosmos(conf) => {
                let provider = build_cosmos_wasm_provider(self, conf, metrics, &locator, None)?;
                Ok(Box::new(provider) as Box<dyn HyperlaneProvider>)
            }
            ChainConnectionConf::Starknet(conf) => {
                let provider = build_starknet_provider(self, conf, metrics, &locator)?;
                Ok(Box::new(provider) as Box<dyn HyperlaneProvider>)
            }
            ChainConnectionConf::CosmosNative(conf) => {
                let provider = build_cosmos_native_provider(self, conf, metrics, &locator, None)?;
                Ok(Box::new(provider) as Box<dyn HyperlaneProvider>)
            }
            ChainConnectionConf::Radix(conf) => {
                let provider = build_radix_provider(self, conf, metrics, &locator, None)?;
                Ok(Box::new(provider) as Box<dyn HyperlaneProvider>)
            }
            ChainConnectionConf::Tron(conf) => {
                let provider = build_tron_provider(self, conf, metrics, &locator, None)?;
                Ok(Box::new(provider) as Box<dyn HyperlaneProvider>)
            }
            #[cfg(feature = "aleo")]
            ChainConnectionConf::Aleo(conf) => {
                let provider = build_aleo_provider(self, conf, metrics, &locator, None)?;
                Ok(Box::new(provider) as Box<dyn HyperlaneProvider>)
            }
        }
        .context(ctx)
    }

    /// Validate mailbox configuration before constructing providers or signers.
    pub fn validate_mailbox_config(&self) -> Result<()> {
        if self.identity.is_some()
            && self.connection.protocol() != HyperlaneDomainProtocol::Sealevel
        {
            return Err(eyre!(
                "'identity' is only supported for Sealevel chains, but chain '{}' uses protocol '{:?}'",
                self.domain.name(),
                self.connection.protocol()
            ));
        }

        if let ChainConnectionConf::Sealevel(conf) = &self.connection {
            if let Some(reveal) = &conf.ur_reveal {
                h_sealevel::validate_ccs_url(&reveal.ccs_url).context("Invalid urReveal.ccsUrl")?;
            }
        }
        Ok(())
    }

    /// Try to convert the chain setting into a Mailbox contract
    pub async fn build_mailbox(&self, metrics: &CoreMetrics) -> Result<Box<dyn Mailbox>> {
        let ctx = "Building mailbox";
        self.validate_mailbox_config()?;

        let locator = self.locator(self.addresses.mailbox);

        match &self.connection {
            ChainConnectionConf::Ethereum(conf) => {
                let protected_estimator = if let Some(config) = &conf.mev_submission {
                    let mut protected_conf = conf.clone();
                    protected_conf.rpc_connection = h_eth::RpcConnectionConf::HttpFallback {
                        urls: config.rpc_urls.clone(),
                    };
                    protected_conf.mev_submission = None;
                    Some(
                        self.build_ethereum(
                            &protected_conf,
                            &locator,
                            metrics,
                            h_eth::MailboxEstimateBuilder {},
                        )
                        .await?,
                    )
                } else {
                    None
                };
                self.build_ethereum(
                    conf,
                    &locator,
                    metrics,
                    h_eth::MailboxBuilder {
                        protected_estimator,
                    },
                )
                .await
            }
            ChainConnectionConf::Sealevel(conf) => {
                let keypair = self.sealevel_signer().await.context(ctx)?;
                let identity_keypair = self.sealevel_identity_signer().await.context(ctx)?;

                let provider =
                    Arc::new(build_sealevel_provider(self, &locator, &[], conf, metrics));
                let tx_submitter =
                    build_sealevel_tx_submitter(&provider, self, conf, &locator, metrics);

                let ccs_signer: Option<Arc<dyn hyperlane_core::HyperlaneSigner>> =
                    if conf.ur_reveal.is_some() && keypair.is_some() {
                        match &self.ccs_signer {
                            Some(config) => match config.build::<h_eth::Signers>().await {
                                Ok(signer) => Some(Arc::new(signer)),
                                Err(error) => {
                                    warn!(chain = %self.domain.name(), %error, "CCS signer unavailable; automated UR reveals disabled");
                                    None
                                }
                            },
                            None => {
                                warn!(chain = %self.domain.name(), "No ccsSigner configured; automated UR reveals disabled");
                                None
                            }
                        }
                    } else {
                        None
                    };
                h_sealevel::SealevelMailbox::new(
                    provider,
                    tx_submitter,
                    conf,
                    &locator,
                    keypair.map(h_sealevel::SealevelKeypair::new),
                    identity_keypair.map(h_sealevel::SealevelKeypair::new),
                )
                .map(|m| Box::new(m.with_ccs_signer(ccs_signer)) as Box<dyn Mailbox>)
                .map_err(Into::into)
            }
            ChainConnectionConf::Cosmos(conf) => {
                let signer = self.cosmos_signer().await.context(ctx)?;
                let provider = build_cosmos_wasm_provider(self, conf, metrics, &locator, signer)?;

                h_cosmos::cw::CwMailbox::new(provider, conf.clone(), locator.clone())
                    .map(|m| Box::new(m) as Box<dyn Mailbox>)
                    .map_err(Into::into)
            }
            ChainConnectionConf::Starknet(conf) => {
                let signer = self.starknet_signer().await.context(ctx)?;
                let provider = build_starknet_provider(self, conf, metrics, &locator)?;
                h_starknet::StarknetMailbox::new(provider, conf, &locator, signer)
                    .await
                    .map(|m| Box::new(m) as Box<dyn Mailbox>)
                    .map_err(Into::into)
            }
            ChainConnectionConf::CosmosNative(conf) => {
                let signer = self.cosmos_signer().await.context(ctx)?;
                let provider = build_cosmos_native_provider(self, conf, metrics, &locator, signer)?;
                h_cosmos::native::CosmosNativeMailbox::new(provider, locator.clone())
                    .map(|m| Box::new(m) as Box<dyn Mailbox>)
                    .map_err(Into::into)
            }
            ChainConnectionConf::Radix(conf) => {
                let signer = self.radix_signer().await?;
                let provider = build_radix_provider(self, conf, metrics, &locator, signer)?;
                let mailbox = h_radix::RadixMailbox::new(provider, &locator, conf)?;
                Ok(Box::new(mailbox) as Box<dyn Mailbox>)
            }
            ChainConnectionConf::Tron(conf) => {
                let signer = self.tron_signer().await.context(ctx)?;
                let provider = build_tron_provider(self, conf, metrics, &locator, signer)?;
                let mailbox = h_tron::TronMailbox::new(provider, &locator);
                Ok(Box::new(mailbox) as Box<dyn Mailbox>)
            }
            #[cfg(feature = "aleo")]
            ChainConnectionConf::Aleo(conf) => {
                let signer = self.aleo_signer().await?;
                let provider = build_aleo_provider(self, conf, metrics, &locator, signer)?;
                let mailbox = h_aleo::AleoMailbox::new(provider, &locator, conf);
                Ok(Box::new(mailbox) as Box<dyn Mailbox>)
            }
        }
        .context(ctx)
    }

    /// Try to convert the chain setting into a Merkle Tree Hook contract
    pub async fn build_merkle_tree_hook(
        &self,
        metrics: &CoreMetrics,
    ) -> Result<Box<dyn MerkleTreeHook>> {
        let ctx = "Building merkle tree hook";
        let locator = self.locator(self.addresses.merkle_tree_hook);

        match &self.connection {
            ChainConnectionConf::Ethereum(conf) => {
                self.build_ethereum(conf, &locator, metrics, h_eth::MerkleTreeHookBuilder {})
                    .await
            }
            ChainConnectionConf::Sealevel(conf) => {
                let provider =
                    Arc::new(build_sealevel_provider(self, &locator, &[], conf, metrics));
                let tx_submitter =
                    build_sealevel_tx_submitter(&provider, self, conf, &locator, metrics);

                h_sealevel::SealevelMailbox::new(provider, tx_submitter, conf, &locator, None, None)
                    .map(|m| Box::new(m) as Box<dyn MerkleTreeHook>)
                    .map_err(Into::into)
            }
            ChainConnectionConf::Cosmos(conf) => {
                let signer = self.cosmos_signer().await.context(ctx)?;
                let provider = build_cosmos_wasm_provider(self, conf, metrics, &locator, signer)?;
                let hook = h_cosmos::cw::CwMerkleTreeHook::new(provider, locator.clone())?;

                Ok(Box::new(hook) as Box<dyn MerkleTreeHook>)
            }
            ChainConnectionConf::Starknet(conf) => {
                let provider = build_starknet_provider(self, conf, metrics, &locator)?;
                let hook = h_starknet::StarknetMerkleTreeHook::new(provider, conf, &locator)?;
                Ok(Box::new(hook) as Box<dyn MerkleTreeHook>)
            }
            ChainConnectionConf::CosmosNative(conf) => {
                let provider = build_cosmos_native_provider(self, conf, metrics, &locator, None)?;
                let hook =
                    h_cosmos::native::CosmosNativeMerkleTreeHook::new(provider, locator.clone())?;

                Ok(Box::new(hook) as Box<dyn MerkleTreeHook>)
            }
            ChainConnectionConf::Radix(conf) => {
                let provider = build_radix_provider(self, conf, metrics, &locator, None)?;
                let hook = h_radix::indexer::RadixMerkleTreeIndexer::new(provider, &locator, conf)?;

                Ok(Box::new(hook) as Box<dyn MerkleTreeHook>)
            }
            ChainConnectionConf::Tron(conf) => {
                let provider = build_tron_provider(self, conf, metrics, &locator, None)?;
                let hook = h_tron::TronMerkleTreeHook::new(provider, &locator);

                Ok(Box::new(hook) as Box<dyn MerkleTreeHook>)
            }
            #[cfg(feature = "aleo")]
            ChainConnectionConf::Aleo(conf) => {
                let provider = build_aleo_provider(self, conf, metrics, &locator, None)?;
                let hook = h_aleo::AleoMerkleTreeHook::new(provider, &locator, conf)?;

                Ok(Box::new(hook) as Box<dyn MerkleTreeHook>)
            }
        }
        .context(ctx)
    }

    /// Try to convert the chain settings into a message indexer
    pub async fn build_message_indexer(
        &self,
        metrics: &CoreMetrics,
        advanced_log_meta: bool,
    ) -> Result<Box<dyn SequenceAwareIndexer<HyperlaneMessage>>> {
        let ctx = "Building delivery indexer";
        let locator = self.locator(self.addresses.mailbox);

        match &self.connection {
            ChainConnectionConf::Ethereum(conf) => {
                let reorg_period =
                    EthereumReorgPeriod::try_from(&self.reorg_period).context(ctx)?;
                self.build_ethereum(
                    conf,
                    &locator,
                    metrics,
                    h_eth::SequenceIndexerBuilder { reorg_period },
                )
                .await
            }
            ChainConnectionConf::Sealevel(conf) => {
                let provider =
                    Arc::new(build_sealevel_provider(self, &locator, &[], conf, metrics));
                let tx_submitter =
                    build_sealevel_tx_submitter(&provider, self, conf, &locator, metrics);

                let indexer = Box::new(h_sealevel::SealevelMailboxIndexer::new(
                    provider,
                    tx_submitter,
                    &locator,
                    conf,
                    advanced_log_meta,
                )?);
                Ok(indexer as Box<dyn SequenceAwareIndexer<HyperlaneMessage>>)
            }
            ChainConnectionConf::Cosmos(conf) => {
                let provider = build_cosmos_wasm_provider(self, conf, metrics, &locator, None)?;

                let mailbox =
                    h_cosmos::cw::CwMailbox::new(provider.clone(), conf.clone(), locator.clone())?;
                let indexer = Box::new(
                    h_cosmos::cw::dispatch_indexer::CwMailboxDispatchIndexer::new(
                        provider, mailbox, &locator,
                    )?,
                );
                Ok(indexer as Box<dyn SequenceAwareIndexer<HyperlaneMessage>>)
            }
            ChainConnectionConf::Starknet(conf) => {
                let provider = build_starknet_provider(self, conf, metrics, &locator)?;
                let indexer = Box::new(h_starknet::StarknetMailboxIndexer::new(
                    provider,
                    locator,
                    &self.reorg_period,
                )?);
                Ok(indexer as Box<dyn SequenceAwareIndexer<HyperlaneMessage>>)
            }
            ChainConnectionConf::CosmosNative(conf) => {
                let provider = build_cosmos_native_provider(self, conf, metrics, &locator, None)?;
                let indexer = Box::new(h_cosmos::native::CosmosNativeDispatchIndexer::new(
                    provider, locator,
                )?);
                Ok(indexer as Box<dyn SequenceAwareIndexer<HyperlaneMessage>>)
            }
            ChainConnectionConf::Radix(conf) => {
                let provider = build_radix_provider(self, conf, metrics, &locator, None)?;
                let indexer =
                    h_radix::indexer::RadixDispatchIndexer::new(provider, &locator, conf)?;

                Ok(Box::new(indexer) as Box<dyn SequenceAwareIndexer<HyperlaneMessage>>)
            }
            ChainConnectionConf::Tron(conf) => {
                let provider = build_tron_provider(self, conf, metrics, &locator, None)?;
                let indexer = h_tron::TronMailboxIndexer::new(provider, &locator);

                Ok(Box::new(indexer) as Box<dyn SequenceAwareIndexer<HyperlaneMessage>>)
            }
            #[cfg(feature = "aleo")]
            ChainConnectionConf::Aleo(conf) => {
                let provider = build_aleo_provider(self, conf, metrics, &locator, None)?;
                let indexer = h_aleo::AleoDispatchIndexer::new(provider, &locator, conf);

                Ok(Box::new(indexer) as Box<dyn SequenceAwareIndexer<HyperlaneMessage>>)
            }
        }
        .context(ctx)
    }

    /// Try to convert the chain settings into a delivery indexer
    pub async fn build_delivery_indexer(
        &self,
        metrics: &CoreMetrics,
        advanced_log_meta: bool,
    ) -> Result<Box<dyn SequenceAwareIndexer<H256>>> {
        let ctx = "Building delivery indexer";
        let locator = self.locator(self.addresses.mailbox);

        match &self.connection {
            ChainConnectionConf::Ethereum(conf) => {
                let reorg_period =
                    EthereumReorgPeriod::try_from(&self.reorg_period).context(ctx)?;
                self.build_ethereum(
                    conf,
                    &locator,
                    metrics,
                    h_eth::DeliveryIndexerBuilder { reorg_period },
                )
                .await
            }
            ChainConnectionConf::Sealevel(conf) => {
                let provider =
                    Arc::new(build_sealevel_provider(self, &locator, &[], conf, metrics));
                let tx_submitter =
                    build_sealevel_tx_submitter(&provider, self, conf, &locator, metrics);
                let indexer = Box::new(h_sealevel::SealevelMailboxIndexer::new(
                    provider,
                    tx_submitter,
                    &locator,
                    conf,
                    advanced_log_meta,
                )?);
                Ok(indexer as Box<dyn SequenceAwareIndexer<H256>>)
            }
            ChainConnectionConf::Cosmos(conf) => {
                let provider = build_cosmos_wasm_provider(self, conf, metrics, &locator, None)?;
                let indexer = Box::new(
                    h_cosmos::cw::delivery_indexer::CwMailboxDeliveryIndexer::new(
                        provider, &locator,
                    ),
                );
                Ok(indexer as Box<dyn SequenceAwareIndexer<H256>>)
            }
            ChainConnectionConf::Starknet(conf) => {
                let provider = build_starknet_provider(self, conf, metrics, &locator)?;
                let indexer = Box::new(h_starknet::StarknetMailboxIndexer::new(
                    provider,
                    locator,
                    &self.reorg_period,
                )?);
                Ok(indexer as Box<dyn SequenceAwareIndexer<H256>>)
            }
            ChainConnectionConf::CosmosNative(conf) => {
                let provider = build_cosmos_native_provider(self, conf, metrics, &locator, None)?;
                let indexer = Box::new(h_cosmos::native::CosmosNativeDeliveryIndexer::new(
                    provider, locator,
                )?);
                Ok(indexer as Box<dyn SequenceAwareIndexer<H256>>)
            }
            ChainConnectionConf::Radix(conf) => {
                let provider = build_radix_provider(self, conf, metrics, &locator, None)?;
                let indexer =
                    h_radix::indexer::RadixDeliveryIndexer::new(provider, &locator, conf)?;

                Ok(Box::new(indexer) as Box<dyn SequenceAwareIndexer<H256>>)
            }
            ChainConnectionConf::Tron(conf) => {
                let provider = build_tron_provider(self, conf, metrics, &locator, None)?;
                let indexer = h_tron::TronMailboxIndexer::new(provider, &locator);

                Ok(Box::new(indexer) as Box<dyn SequenceAwareIndexer<H256>>)
            }
            #[cfg(feature = "aleo")]
            ChainConnectionConf::Aleo(conf) => {
                let provider = build_aleo_provider(self, conf, metrics, &locator, None)?;
                let indexer = h_aleo::AleoDeliveryIndexer::new(provider, &locator, conf);

                Ok(Box::new(indexer) as Box<dyn SequenceAwareIndexer<H256>>)
            }
        }
        .context(ctx)
    }

    /// Try to convert the chain setting into an interchain gas paymaster
    /// contract
    pub async fn build_interchain_gas_paymaster(
        &self,
        metrics: &CoreMetrics,
    ) -> Result<Box<dyn InterchainGasPaymaster>> {
        let ctx = "Building IGP";
        let locator = self.locator(self.addresses.interchain_gas_paymaster);

        match &self.connection {
            ChainConnectionConf::Ethereum(conf) => {
                self.build_ethereum(
                    conf,
                    &locator,
                    metrics,
                    h_eth::InterchainGasPaymasterBuilder {},
                )
                .await
            }
            ChainConnectionConf::Sealevel(conf) => {
                let provider =
                    Arc::new(build_sealevel_provider(self, &locator, &[], conf, metrics));
                let paymaster = Box::new(
                    h_sealevel::SealevelInterchainGasPaymaster::new(provider, &locator).await?,
                );
                Ok(paymaster as Box<dyn InterchainGasPaymaster>)
            }
            ChainConnectionConf::Cosmos(conf) => {
                let signer = self.cosmos_signer().await.context(ctx)?;
                let provider = build_cosmos_wasm_provider(self, conf, metrics, &locator, signer)?;

                let paymaster = Box::new(h_cosmos::cw::CwInterchainGasPaymaster::new(
                    provider,
                    locator.clone(),
                )?);
                Ok(paymaster as Box<dyn InterchainGasPaymaster>)
            }
            ChainConnectionConf::Starknet(conf) => {
                let provider = build_starknet_provider(self, conf, metrics, &locator)?;
                let paymaster = Box::new(h_starknet::StarknetInterchainGasPaymaster::new(
                    provider,
                    conf.clone(),
                )?);
                Ok(paymaster as Box<dyn InterchainGasPaymaster>)
            }
            ChainConnectionConf::CosmosNative(conf) => {
                let provider = build_cosmos_native_provider(self, conf, metrics, &locator, None)?;
                let indexer = Box::new(h_cosmos::native::CosmosNativeInterchainGas::new(
                    provider, conf, locator,
                )?);
                Ok(indexer as Box<dyn InterchainGasPaymaster>)
            }
            ChainConnectionConf::Radix(conf) => {
                let provider = build_radix_provider(self, conf, metrics, &locator, None)?;
                let indexer = Box::new(h_radix::indexer::RadixInterchainGasIndexer::new(
                    provider, &locator, conf,
                )?);
                Ok(indexer as Box<dyn InterchainGasPaymaster>)
            }
            ChainConnectionConf::Tron(conf) => {
                let provider = build_tron_provider(self, conf, metrics, &locator, None)?;
                let paymaster =
                    Box::new(h_tron::TronInterchainGasPaymaster::new(provider, &locator));
                Ok(paymaster as Box<dyn InterchainGasPaymaster>)
            }
            #[cfg(feature = "aleo")]
            ChainConnectionConf::Aleo(conf) => {
                let provider = build_aleo_provider(self, conf, metrics, &locator, None)?;
                let indexer = h_aleo::AleoInterchainGasIndexer::new(provider, &locator, conf)?;

                Ok(Box::new(indexer) as Box<dyn InterchainGasPaymaster>)
            }
        }
        .context(ctx)
    }

    /// Try to convert the chain settings into a gas payment indexer
    pub async fn build_interchain_gas_payment_indexer(
        &self,
        metrics: &CoreMetrics,
        advanced_log_meta: bool,
    ) -> Result<Box<dyn SequenceAwareIndexer<InterchainGasPayment>>> {
        let ctx = "Building IGP indexer";
        let locator = self.locator(self.addresses.interchain_gas_paymaster);

        match &self.connection {
            ChainConnectionConf::Ethereum(conf) => {
                let reorg_period =
                    EthereumReorgPeriod::try_from(&self.reorg_period).context(ctx)?;
                self.build_ethereum(
                    conf,
                    &locator,
                    metrics,
                    h_eth::InterchainGasPaymasterIndexerBuilder {
                        mailbox_address: self.addresses.mailbox.into(),
                        reorg_period,
                    },
                )
                .await
            }
            ChainConnectionConf::Sealevel(conf) => {
                let provider =
                    Arc::new(build_sealevel_provider(self, &locator, &[], conf, metrics));
                let indexer = Box::new(
                    h_sealevel::SealevelInterchainGasPaymasterIndexer::new(
                        provider,
                        locator,
                        advanced_log_meta,
                    )
                    .await?,
                );
                Ok(indexer as Box<dyn SequenceAwareIndexer<InterchainGasPayment>>)
            }
            ChainConnectionConf::Cosmos(conf) => {
                let provider = build_cosmos_wasm_provider(self, conf, metrics, &locator, None)?;

                let indexer = Box::new(h_cosmos::cw::CwInterchainGasPaymasterIndexer::new(
                    provider, &locator,
                ));
                Ok(indexer as Box<dyn SequenceAwareIndexer<InterchainGasPayment>>)
            }
            ChainConnectionConf::Starknet(conf) => {
                let provider = build_starknet_provider(self, conf, metrics, &locator)?;
                let indexer = Box::new(h_starknet::StarknetInterchainGasPaymasterIndexer::new(
                    provider,
                    locator.address,
                    &self.reorg_period,
                )?);
                Ok(indexer as Box<dyn SequenceAwareIndexer<InterchainGasPayment>>)
            }
            ChainConnectionConf::CosmosNative(conf) => {
                let provider = build_cosmos_native_provider(self, conf, metrics, &locator, None)?;
                let indexer = Box::new(h_cosmos::native::CosmosNativeInterchainGas::new(
                    provider, conf, locator,
                )?);
                Ok(indexer as Box<dyn SequenceAwareIndexer<InterchainGasPayment>>)
            }
            ChainConnectionConf::Radix(conf) => {
                let provider = build_radix_provider(self, conf, metrics, &locator, None)?;
                let indexer = Box::new(h_radix::indexer::RadixInterchainGasIndexer::new(
                    provider, &locator, conf,
                )?);
                Ok(indexer as Box<dyn SequenceAwareIndexer<InterchainGasPayment>>)
            }
            ChainConnectionConf::Tron(conf) => {
                let provider = build_tron_provider(self, conf, metrics, &locator, None)?;
                let indexer = Box::new(h_tron::TronInterchainGasPaymaster::new(provider, &locator));
                Ok(indexer as Box<dyn SequenceAwareIndexer<InterchainGasPayment>>)
            }
            #[cfg(feature = "aleo")]
            ChainConnectionConf::Aleo(conf) => {
                let provider = build_aleo_provider(self, conf, metrics, &locator, None)?;
                let indexer = h_aleo::AleoInterchainGasIndexer::new(provider, &locator, conf)?;

                Ok(Box::new(indexer) as Box<dyn SequenceAwareIndexer<InterchainGasPayment>>)
            }
        }
        .context(ctx)
    }

    /// Build a CCR same-chain swap indexer for EVM chains.
    /// Only supported for Ethereum connections; returns `Ok(None)` for other chain types.
    pub async fn build_ccr_swap_indexer(
        &self,
        metrics: &CoreMetrics,
        local_domain: u32,
        ccr_to_erc20: std::collections::HashMap<H160, H160>,
    ) -> Result<Option<Box<dyn Indexer<SameChainCcrSwap>>>> {
        let ctx = "Building CCR swap indexer";
        // Use a zero address as the locator — CcrSwapIndexer uses ccr_to_erc20 keys instead.
        let locator = self.locator(H256::zero());

        match &self.connection {
            ChainConnectionConf::Ethereum(conf) => {
                let reorg_period =
                    EthereumReorgPeriod::try_from(&self.reorg_period).context(ctx)?;
                let indexer = self
                    .build_ethereum(
                        conf,
                        &locator,
                        metrics,
                        h_eth::CcrSwapIndexerBuilder {
                            local_domain,
                            ccr_to_erc20,
                            reorg_period,
                        },
                    )
                    .await
                    .context(ctx)?;
                Ok(Some(indexer))
            }
            _ => {
                warn!(
                    domain = %self.domain.name(),
                    "CCR swap indexer is only supported for Ethereum chains; skipping"
                );
                Ok(None)
            }
        }
    }

    /// Try to convert the chain settings into a merkle tree hook indexer
    pub async fn build_merkle_tree_hook_indexer(
        &self,
        metrics: &CoreMetrics,
        advanced_log_meta: bool,
    ) -> Result<Box<dyn SequenceAwareIndexer<MerkleTreeInsertion>>> {
        let ctx = "Building merkle tree hook indexer";
        let locator = self.locator(self.addresses.merkle_tree_hook);

        match &self.connection {
            ChainConnectionConf::Ethereum(conf) => {
                let reorg_period =
                    EthereumReorgPeriod::try_from(&self.reorg_period).context(ctx)?;
                self.build_ethereum(
                    conf,
                    &locator,
                    metrics,
                    h_eth::MerkleTreeHookIndexerBuilder { reorg_period },
                )
                .await
            }
            ChainConnectionConf::Sealevel(conf) => {
                let provider =
                    Arc::new(build_sealevel_provider(self, &locator, &[], conf, metrics));
                let tx_submitter =
                    build_sealevel_tx_submitter(&provider, self, conf, &locator, metrics);

                let mailbox_indexer = Box::new(h_sealevel::SealevelMailboxIndexer::new(
                    provider,
                    tx_submitter,
                    &locator,
                    conf,
                    advanced_log_meta,
                )?);
                let indexer = Box::new(h_sealevel::SealevelMerkleTreeHookIndexer::new(
                    *mailbox_indexer,
                ));
                Ok(indexer as Box<dyn SequenceAwareIndexer<MerkleTreeInsertion>>)
            }
            ChainConnectionConf::Cosmos(conf) => {
                let signer = self.cosmos_signer().await.context(ctx)?;

                let provider = build_cosmos_wasm_provider(self, conf, metrics, &locator, signer)?;
                let indexer = Box::new(h_cosmos::cw::CwMerkleTreeHookIndexer::new(
                    provider, locator,
                )?);
                Ok(indexer as Box<dyn SequenceAwareIndexer<MerkleTreeInsertion>>)
            }
            ChainConnectionConf::Starknet(conf) => {
                let provider = build_starknet_provider(self, conf, metrics, &locator)?;
                let indexer = Box::new(h_starknet::StarknetMerkleTreeHookIndexer::new(
                    provider,
                    locator,
                    &self.reorg_period,
                )?);
                Ok(indexer as Box<dyn SequenceAwareIndexer<MerkleTreeInsertion>>)
            }
            ChainConnectionConf::CosmosNative(conf) => {
                let provider = build_cosmos_native_provider(self, conf, metrics, &locator, None)?;
                let indexer = Box::new(h_cosmos::native::CosmosNativeMerkleTreeHook::new(
                    provider, locator,
                )?);
                Ok(indexer as Box<dyn SequenceAwareIndexer<MerkleTreeInsertion>>)
            }
            ChainConnectionConf::Radix(conf) => {
                let provider = build_radix_provider(self, conf, metrics, &locator, None)?;
                let indexer = Box::new(h_radix::indexer::RadixMerkleTreeIndexer::new(
                    provider, &locator, conf,
                )?);
                Ok(indexer as Box<dyn SequenceAwareIndexer<MerkleTreeInsertion>>)
            }
            ChainConnectionConf::Tron(conf) => {
                let provider = build_tron_provider(self, conf, metrics, &locator, None)?;
                let indexer = Box::new(h_tron::TronMerkleTreeHookIndexer::new(provider, &locator));
                Ok(indexer as Box<dyn SequenceAwareIndexer<MerkleTreeInsertion>>)
            }
            #[cfg(feature = "aleo")]
            ChainConnectionConf::Aleo(conf) => {
                let provider = build_aleo_provider(self, conf, metrics, &locator, None)?;
                let indexer = h_aleo::AleoMerkleTreeHook::new(provider, &locator, conf)?;

                Ok(Box::new(indexer) as Box<dyn SequenceAwareIndexer<MerkleTreeInsertion>>)
            }
        }
        .context(ctx)
    }

    /// Build an announcement reader without Ethereum transaction middleware.
    pub async fn build_validator_announce_reader(
        &self,
        metrics: &CoreMetrics,
    ) -> Result<Box<dyn ValidatorAnnounce>> {
        if let ChainConnectionConf::Ethereum(conf) = &self.connection {
            let locator = self.locator(self.addresses.validator_announce);
            self.build_ethereum(
                conf,
                &locator,
                metrics,
                h_eth::ValidatorAnnounceReaderBuilder {},
            )
            .await
        } else {
            self.build_validator_announce(metrics).await
        }
    }

    /// Try to convert the chain settings into a ValidatorAnnounce
    pub async fn build_validator_announce(
        &self,
        metrics: &CoreMetrics,
    ) -> Result<Box<dyn ValidatorAnnounce>> {
        let ctx = "Building validator announce";
        let locator = self.locator(self.addresses.validator_announce);
        match &self.connection {
            ChainConnectionConf::Ethereum(conf) => {
                self.build_ethereum(conf, &locator, metrics, h_eth::ValidatorAnnounceBuilder {})
                    .await
            }
            ChainConnectionConf::Sealevel(conf) => {
                let signer = self.sealevel_signer().await.context(ctx)?;
                let provider =
                    Arc::new(build_sealevel_provider(self, &locator, &[], conf, metrics));
                let tx_submitter =
                    build_sealevel_tx_submitter(&provider, self, conf, &locator, metrics);
                let va = Box::new(h_sealevel::SealevelValidatorAnnounce::new(
                    provider,
                    tx_submitter,
                    conf.clone(),
                    &locator,
                    signer.map(h_sealevel::SealevelKeypair::new),
                ));
                Ok(va as Box<dyn ValidatorAnnounce>)
            }
            ChainConnectionConf::Cosmos(conf) => {
                let signer = self.cosmos_signer().await.context(ctx)?;
                let provider = build_cosmos_wasm_provider(self, conf, metrics, &locator, signer)?;

                let va = Box::new(h_cosmos::cw::CwValidatorAnnounce::new(
                    provider,
                    locator.clone(),
                )?);

                Ok(va as Box<dyn ValidatorAnnounce>)
            }
            ChainConnectionConf::Starknet(conf) => {
                let signer = self.starknet_signer().await.context(ctx)?;
                let provider = build_starknet_provider(self, conf, metrics, &locator)?;
                let va = Box::new(
                    h_starknet::StarknetValidatorAnnounce::new(
                        provider,
                        conf,
                        &locator.clone(),
                        signer,
                    )
                    .await?,
                );
                Ok(va as Box<dyn ValidatorAnnounce>)
            }
            ChainConnectionConf::CosmosNative(conf) => {
                let signer = self.cosmos_signer().await.context(ctx)?;
                let provider = build_cosmos_native_provider(self, conf, metrics, &locator, signer)?;
                let va = Box::new(h_cosmos::native::CosmosNativeValidatorAnnounce::new(
                    provider,
                    locator.clone(),
                )?);

                Ok(va as Box<dyn ValidatorAnnounce>)
            }
            ChainConnectionConf::Radix(conf) => {
                let signer = self.radix_signer().await?;
                let provider = build_radix_provider(self, conf, metrics, &locator, signer)?;
                let validator_announce =
                    h_radix::RadixValidatorAnnounce::new(provider, &locator, conf)?;
                Ok(Box::new(validator_announce) as Box<dyn ValidatorAnnounce>)
            }
            ChainConnectionConf::Tron(conf) => {
                let signer = self.tron_signer().await.context(ctx)?;
                let provider = build_tron_provider(self, conf, metrics, &locator, signer)?;
                let validator_announce = h_tron::TronValidatorAnnounce::new(provider, &locator);
                Ok(Box::new(validator_announce) as Box<dyn ValidatorAnnounce>)
            }
            #[cfg(feature = "aleo")]
            ChainConnectionConf::Aleo(conf) => {
                let signer = self.aleo_signer().await?;
                let provider = build_aleo_provider(self, conf, metrics, &locator, signer)?;
                let validator_announce =
                    h_aleo::AleoValidatorAnnounce::new(provider, &locator, conf);
                Ok(Box::new(validator_announce) as Box<dyn ValidatorAnnounce>)
            }
        }
        .context("Building ValidatorAnnounce")
    }

    /// Try to convert the chain setting into an InterchainSecurityModule
    /// contract
    pub async fn build_ism(
        &self,
        address: H256,
        metrics: &CoreMetrics,
    ) -> Result<Box<dyn InterchainSecurityModule>> {
        let ctx = "Building ISM";
        let locator = self.locator(address);

        match &self.connection {
            ChainConnectionConf::Ethereum(conf) => {
                self.build_ethereum(
                    conf,
                    &locator,
                    metrics,
                    h_eth::InterchainSecurityModuleBuilder {},
                )
                .await
            }
            ChainConnectionConf::Sealevel(conf) => {
                let keypair = self.sealevel_signer().await.context(ctx)?;
                let provider =
                    Arc::new(build_sealevel_provider(self, &locator, &[], conf, metrics));
                let ism = Box::new(h_sealevel::SealevelInterchainSecurityModule::new(
                    provider,
                    locator,
                    keypair.map(h_sealevel::SealevelKeypair::new),
                ));
                Ok(ism as Box<dyn InterchainSecurityModule>)
            }
            ChainConnectionConf::Cosmos(conf) => {
                let signer = self.cosmos_signer().await.context(ctx)?;
                let provider = build_cosmos_wasm_provider(self, conf, metrics, &locator, signer)?;

                let ism = Box::new(h_cosmos::cw::CwInterchainSecurityModule::new(
                    provider, locator,
                )?);
                Ok(ism as Box<dyn InterchainSecurityModule>)
            }
            ChainConnectionConf::Starknet(conf) => {
                let provider = build_starknet_provider(self, conf, metrics, &locator)?;
                let ism = Box::new(h_starknet::StarknetInterchainSecurityModule::new(
                    provider, conf, &locator,
                )?);
                Ok(ism as Box<dyn InterchainSecurityModule>)
            }
            ChainConnectionConf::CosmosNative(conf) => {
                let provider = build_cosmos_native_provider(self, conf, metrics, &locator, None)?;
                let ism = Box::new(h_cosmos::native::CosmosNativeIsm::new(provider, locator)?);
                Ok(ism as Box<dyn InterchainSecurityModule>)
            }
            ChainConnectionConf::Radix(conf) => {
                let provider = build_radix_provider(self, conf, metrics, &locator, None)?;
                let ism = h_radix::RadixIsm::new(provider, &locator, conf)?;
                Ok(Box::new(ism) as Box<dyn InterchainSecurityModule>)
            }
            ChainConnectionConf::Tron(conf) => {
                let signer = self.tron_signer().await.context(ctx)?;
                let provider = build_tron_provider(self, conf, metrics, &locator, signer)?;
                let ism = h_tron::TronInterchainSecurityModule::new(provider, &locator);
                Ok(Box::new(ism) as Box<dyn InterchainSecurityModule>)
            }
            #[cfg(feature = "aleo")]
            ChainConnectionConf::Aleo(conf) => {
                let provider = build_aleo_provider(self, conf, metrics, &locator, None)?;
                let ism = h_aleo::AleoIsm::new(provider, &locator, conf)?;
                Ok(Box::new(ism) as Box<dyn InterchainSecurityModule>)
            }
        }
        .context(ctx)
    }

    /// Try to convert the chain setting into a Multisig Ism contract
    pub async fn build_multisig_ism(
        &self,
        address: H256,
        metrics: &CoreMetrics,
    ) -> Result<Box<dyn MultisigIsm>> {
        let ctx = "Building multisig ISM";
        let locator = self.locator(address);

        match &self.connection {
            ChainConnectionConf::Ethereum(conf) => {
                self.build_ethereum(conf, &locator, metrics, h_eth::MultisigIsmBuilder {})
                    .await
            }
            ChainConnectionConf::Sealevel(conf) => {
                let keypair = self.sealevel_signer().await.context(ctx)?;
                let provider =
                    Arc::new(build_sealevel_provider(self, &locator, &[], conf, metrics));
                let ism = Box::new(h_sealevel::SealevelMultisigIsm::new(
                    provider,
                    locator,
                    keypair.map(h_sealevel::SealevelKeypair::new),
                ));
                Ok(ism as Box<dyn MultisigIsm>)
            }
            ChainConnectionConf::Cosmos(conf) => {
                let signer = self.cosmos_signer().await.context(ctx)?;
                let provider = build_cosmos_wasm_provider(self, conf, metrics, &locator, signer)?;

                let ism = Box::new(h_cosmos::cw::CwMultisigIsm::new(provider, locator.clone())?);
                Ok(ism as Box<dyn MultisigIsm>)
            }
            ChainConnectionConf::Starknet(conf) => {
                let provider = build_starknet_provider(self, conf, metrics, &locator)?;
                let ism = Box::new(h_starknet::StarknetMultisigIsm::new(
                    provider, conf, &locator,
                )?);
                Ok(ism as Box<dyn MultisigIsm>)
            }
            ChainConnectionConf::CosmosNative(conf) => {
                let provider = build_cosmos_native_provider(self, conf, metrics, &locator, None)?;
                let ism = Box::new(h_cosmos::native::CosmosNativeIsm::new(provider, locator)?);
                Ok(ism as Box<dyn MultisigIsm>)
            }
            ChainConnectionConf::Radix(conf) => {
                let provider = build_radix_provider(self, conf, metrics, &locator, None)?;
                let ism = h_radix::RadixIsm::new(provider, &locator, conf)?;
                Ok(Box::new(ism) as Box<dyn MultisigIsm>)
            }
            ChainConnectionConf::Tron(conf) => {
                let provider = build_tron_provider(self, conf, metrics, &locator, None)?;
                let ism = h_tron::TronMultisigIsm::new(provider, &locator);
                Ok(Box::new(ism) as Box<dyn MultisigIsm>)
            }
            #[cfg(feature = "aleo")]
            ChainConnectionConf::Aleo(conf) => {
                let provider = build_aleo_provider(self, conf, metrics, &locator, None)?;
                let ism = h_aleo::AleoIsm::new(provider, &locator, conf)?;
                Ok(Box::new(ism) as Box<dyn MultisigIsm>)
            }
        }
        .context(ctx)
    }

    /// Creates a [`h_sealevel::SealevelCompositeIsm`] for a composite ISM program.
    ///
    /// Only valid for Sealevel chains; returns an error for all others.
    pub async fn build_sealevel_composite_ism(
        &self,
        address: H256,
        metrics: &CoreMetrics,
    ) -> Result<h_sealevel::SealevelCompositeIsm> {
        let ctx = "Building Sealevel composite ISM";
        let locator = self.locator(address);

        match &self.connection {
            ChainConnectionConf::Sealevel(conf) => {
                let keypair = self.sealevel_signer().await.context(ctx)?;
                let identity_keypair = self.sealevel_identity_signer().await.context(ctx)?;
                let provider =
                    Arc::new(build_sealevel_provider(self, &locator, &[], conf, metrics));
                Ok(h_sealevel::SealevelCompositeIsm::new(
                    provider,
                    locator,
                    keypair.map(h_sealevel::SealevelKeypair::new),
                    identity_keypair.map(h_sealevel::SealevelKeypair::new),
                ))
            }
            _ => eyre::bail!("SealevelCompositeIsm is only supported on Sealevel chains"),
        }
    }

    /// Try to convert the chain setting into a RoutingIsm Ism contract
    pub async fn build_routing_ism(
        &self,
        address: H256,
        metrics: &CoreMetrics,
    ) -> Result<Box<dyn RoutingIsm>> {
        let ctx = "Building routing ISM";
        let locator = ContractLocator {
            domain: &self.domain,
            address,
        };

        match &self.connection {
            ChainConnectionConf::Ethereum(conf) => {
                self.build_ethereum(conf, &locator, metrics, h_eth::RoutingIsmBuilder {})
                    .await
            }
            ChainConnectionConf::Sealevel(_) => {
                Err(eyre!("Sealevel does not support routing ISM yet")).context(ctx)
            }
            ChainConnectionConf::Cosmos(conf) => {
                let signer = self.cosmos_signer().await.context(ctx)?;
                let provider = build_cosmos_wasm_provider(self, conf, metrics, &locator, signer)?;

                let ism = Box::new(h_cosmos::cw::CwRoutingIsm::new(provider, locator.clone())?);
                Ok(ism as Box<dyn RoutingIsm>)
            }
            ChainConnectionConf::Starknet(conf) => {
                let provider = build_starknet_provider(self, conf, metrics, &locator)?;
                let ism = Box::new(h_starknet::StarknetRoutingIsm::new(
                    provider, conf, &locator,
                )?);
                Ok(ism as Box<dyn RoutingIsm>)
            }
            ChainConnectionConf::CosmosNative(conf) => {
                let provider = build_cosmos_native_provider(self, conf, metrics, &locator, None)?;
                let ism = Box::new(h_cosmos::native::CosmosNativeIsm::new(provider, locator)?);
                Ok(ism as Box<dyn RoutingIsm>)
            }
            ChainConnectionConf::Radix(conf) => {
                let provider = build_radix_provider(self, conf, metrics, &locator, None)?;
                let ism = h_radix::RadixIsm::new(provider, &locator, conf)?;
                Ok(Box::new(ism) as Box<dyn RoutingIsm>)
            }
            ChainConnectionConf::Tron(conf) => {
                let provider = build_tron_provider(self, conf, metrics, &locator, None)?;
                let ism = h_tron::TronRoutingIsm::new(provider, &locator);
                Ok(Box::new(ism) as Box<dyn RoutingIsm>)
            }
            #[cfg(feature = "aleo")]
            ChainConnectionConf::Aleo(conf) => {
                let provider = build_aleo_provider(self, conf, metrics, &locator, None)?;
                let ism = h_aleo::AleoIsm::new(provider, &locator, conf)?;
                Ok(Box::new(ism) as Box<dyn RoutingIsm>)
            }
        }
        .context(ctx)
    }

    /// Try to convert the chain setting into an AggregationIsm Ism contract
    pub async fn build_aggregation_ism(
        &self,
        address: H256,
        metrics: &CoreMetrics,
    ) -> Result<Box<dyn AggregationIsm>> {
        let ctx = "Building aggregation ISM";
        let locator = ContractLocator {
            domain: &self.domain,
            address,
        };

        match &self.connection {
            ChainConnectionConf::Ethereum(conf) => {
                self.build_ethereum(conf, &locator, metrics, h_eth::AggregationIsmBuilder {})
                    .await
            }
            ChainConnectionConf::Sealevel(_) => {
                Err(eyre!("Sealevel does not support aggregation ISM yet")).context(ctx)
            }
            ChainConnectionConf::Cosmos(conf) => {
                let signer = self.cosmos_signer().await.context(ctx)?;
                let provider = build_cosmos_wasm_provider(self, conf, metrics, &locator, signer)?;
                let ism = Box::new(h_cosmos::cw::CwAggregationIsm::new(
                    provider,
                    locator.clone(),
                )?);

                Ok(ism as Box<dyn AggregationIsm>)
            }
            ChainConnectionConf::Starknet(conf) => {
                let provider = build_starknet_provider(self, conf, metrics, &locator)?;
                let ism = Box::new(h_starknet::StarknetAggregationIsm::new(
                    provider, conf, &locator,
                )?);

                Ok(ism as Box<dyn AggregationIsm>)
            }
            ChainConnectionConf::CosmosNative(_) => {
                Err(eyre!("Cosmos Native does not support aggregation ISM yet")).context(ctx)
            }
            ChainConnectionConf::Radix(_) => {
                todo!("Radix aggregation ISM not yet implemented")
            }
            ChainConnectionConf::Tron(conf) => {
                let provider = build_tron_provider(self, conf, metrics, &locator, None)?;
                let ism = h_tron::TronAggregationIsm::new(provider, &locator);
                Ok(Box::new(ism) as Box<dyn AggregationIsm>)
            }
            #[cfg(feature = "aleo")]
            ChainConnectionConf::Aleo(_) => Err(eyre!("Aleo support missing")).context(ctx),
        }
        .context(ctx)
    }

    /// Try to convert the chain setting into a CcipRead Ism contract
    pub async fn build_ccip_read_ism(
        &self,
        address: H256,
        metrics: &CoreMetrics,
    ) -> Result<Box<dyn CcipReadIsm>> {
        let ctx = "Building CcipRead ISM";
        let locator = ContractLocator {
            domain: &self.domain,
            address,
        };

        match &self.connection {
            ChainConnectionConf::Ethereum(conf) => {
                self.build_ethereum(conf, &locator, metrics, h_eth::CcipReadIsmBuilder {})
                    .await
            }
            ChainConnectionConf::Sealevel(_) => {
                Err(eyre!("Sealevel does not support CCIP read ISM yet")).context(ctx)
            }
            ChainConnectionConf::Cosmos(_) => {
                Err(eyre!("Cosmos does not support CCIP read ISM yet")).context(ctx)
            }
            ChainConnectionConf::Starknet(_) => {
                Err(eyre!("Starknet does not support CCIP read ISM yet")).context(ctx)
            }
            ChainConnectionConf::CosmosNative(_) => {
                Err(eyre!("Cosmos Native does not support CCIP read ISM yet")).context(ctx)
            }
            ChainConnectionConf::Radix(_) => {
                Err(eyre!("Radix does not support CCIP read ISM yet")).context(ctx)
            }
            ChainConnectionConf::Tron(conf) => {
                let provider = build_tron_provider(self, conf, metrics, &locator, None)?;
                let ism = h_tron::TronCcipReadIsm::new(provider, &locator);
                Ok(Box::new(ism) as Box<dyn CcipReadIsm>)
            }
            #[cfg(feature = "aleo")]
            ChainConnectionConf::Aleo(_) => Err(eyre!("Aleo support missing")).context(ctx),
        }
        .context(ctx)
    }

    #[instrument(skip_all, fields(domain=%self.domain.name()))]
    async fn signer<S: BuildableWithSignerConf>(&self) -> Result<Option<S>> {
        if let Some(conf) = &self.signer {
            Ok(Some(conf.build::<S>().await?))
        } else {
            Ok(None)
        }
    }

    /// Returns a ChainSigner for the flavor of chain this is, if one is configured.
    pub async fn chain_signer(&self) -> Result<Option<Box<dyn ChainSigner>>> {
        if let Some(conf) = &self.signer {
            let chain_signer: Box<dyn ChainSigner> = match &self.connection {
                ChainConnectionConf::Ethereum(_) => Box::new(conf.build::<h_eth::Signers>().await?),
                ChainConnectionConf::Sealevel(_) => {
                    Box::new(conf.build::<h_sealevel::Keypair>().await?)
                }
                ChainConnectionConf::Cosmos(_) | ChainConnectionConf::CosmosNative(_) => {
                    Box::new(conf.build::<h_cosmos::Signer>().await?)
                }
                ChainConnectionConf::Starknet(_) => {
                    Box::new(conf.build::<h_starknet::Signer>().await?)
                }
                ChainConnectionConf::Radix(_) => {
                    Box::new(conf.build::<h_radix::RadixSigner>().await?)
                }
                ChainConnectionConf::Tron(_) => Box::new(conf.build::<h_tron::TronSigner>().await?),
                #[cfg(feature = "aleo")]
                ChainConnectionConf::Aleo(_) => Box::new(conf.build::<h_aleo::AleoSigner>().await?),
            };
            Ok(Some(chain_signer))
        } else {
            Ok(None)
        }
    }

    /// Build an ethereum signer
    async fn ethereum_signer(&self) -> Result<Option<h_eth::Signers>> {
        self.signer().await
    }

    async fn sealevel_signer(&self) -> Result<Option<h_sealevel::Keypair>> {
        self.signer().await
    }

    /// Returns the identity keypair for Sealevel chains — the relayer's on-chain identity used
    /// e.g. by TrustedRelayer ISMs.
    ///
    /// Returns `None` when `identity` is not configured.  Callers that need a fallback (e.g.
    /// `SealevelMailbox`) handle the None case themselves.  This matches the lander path in
    /// `create_identity_keypair`: both return None when identity is absent, so the two paths
    /// always agree on whether a distinct identity key is in use.
    async fn sealevel_identity_signer(&self) -> Result<Option<h_sealevel::Keypair>> {
        if let Some(conf) = &self.identity {
            Ok(Some(conf.build::<h_sealevel::Keypair>().await?))
        } else {
            Ok(None)
        }
    }

    async fn cosmos_signer(&self) -> Result<Option<h_cosmos::Signer>> {
        self.signer().await
    }

    async fn starknet_signer(&self) -> Result<Option<h_starknet::Signer>> {
        self.signer().await
    }

    async fn radix_signer(&self) -> Result<Option<hyperlane_radix::RadixSigner>> {
        self.signer().await
    }

    #[cfg(feature = "aleo")]
    async fn aleo_signer(&self) -> Result<Option<hyperlane_aleo::AleoSigner>> {
        self.signer().await
    }

    async fn tron_signer(&self) -> Result<Option<h_tron::TronSigner>> {
        self.signer().await
    }

    /// Try to build an agent metrics configuration from the chain config
    pub async fn agent_metrics_conf(&self, agent_name: String) -> Result<AgentMetricsConf> {
        let chain_signer_address = self.chain_signer().await?.map(|s| s.address_string());
        Ok(AgentMetricsConf {
            address: chain_signer_address,
            domain: self.domain.clone(),
            name: agent_name,
            reorg_period: self.reorg_period.clone(),
            estimated_block_time: self.estimated_block_time,
            confirmations: self.confirmations,
            chain_id: self.chain_id.clone(),
            native_token: self.native_token.clone(),
        })
    }

    /// Get a clone of the ethereum metrics conf with correctly configured
    /// contract information.
    pub fn metrics_conf(&self) -> PrometheusMiddlewareConf {
        let mut cfg = self.metrics_conf.clone();

        if cfg.chain.is_none() {
            cfg.chain = Some(ChainInfo {
                name: Some(self.domain.name().into()),
            });
        }

        let mut register_contract = |name: &str, address: H256, fns: HashMap<Vec<u8>, String>| {
            cfg.contracts
                .entry(address.into())
                .or_insert_with(|| ContractInfo {
                    name: Some(name.into()),
                    functions: fns
                        .into_iter()
                        .map(|s| (Selector::try_from(s.0).expect("Failed to parse bytes"), s.1))
                        .collect(),
                });
        };

        register_contract(
            "mailbox",
            self.addresses.mailbox,
            EthereumMailboxAbi::fn_map_owned(),
        );
        register_contract(
            "validator_announce",
            self.addresses.validator_announce,
            EthereumValidatorAnnounceAbi::fn_map_owned(),
        );
        register_contract(
            "igp",
            self.addresses.interchain_gas_paymaster,
            EthereumInterchainGasPaymasterAbi::fn_map_owned(),
        );
        register_contract(
            "merkle_tree_hook",
            self.addresses.merkle_tree_hook,
            EthereumInterchainGasPaymasterAbi::fn_map_owned(),
        );

        cfg
    }

    fn locator(&self, address: H256) -> ContractLocator<'_> {
        ContractLocator {
            domain: &self.domain,
            address,
        }
    }

    /// Try to convert the chain settings into a provider
    pub async fn build_ethereum<B>(
        &self,
        conf: &h_eth::ConnectionConf,
        locator: &ContractLocator<'_>,
        metrics: &CoreMetrics,
        builder: B,
    ) -> Result<B::Output>
    where
        B: BuildableWithProvider + Sync,
    {
        let mut signer = None;
        if B::SIGNER_REQUIREMENT != h_eth::SignerRequirement::None {
            signer = self.ethereum_signer().await?;
        }
        let metrics_conf = self.metrics_conf();
        let client_metrics = metrics.client_metrics();

        let client_metrics = Some(client_metrics);
        let middleware_metrics = Some((metrics.provider_metrics(), metrics_conf));

        let res = builder
            .build_with_connection_conf(conf, locator, signer, client_metrics, middleware_metrics)
            .await;
        Ok(res?)
    }
}

/// Helper to build a sealevel provider
fn build_sealevel_provider(
    chain_conf: &ChainConf,
    locator: &ContractLocator<'_>,
    contract_addresses: &[H256],
    conf: &h_sealevel::ConnectionConf,
    metrics: &CoreMetrics,
) -> SealevelProvider {
    let middleware_metrics = chain_conf.metrics_conf();
    let client_metrics = metrics.client_metrics();

    let chain = middleware_metrics.chain.clone();
    let urls = conf.urls.expose_secret().clone();
    let rpc_client = SealevelFallbackRpcClient::from_urls(
        "rpcUrls",
        chain,
        urls,
        client_metrics,
        conf.max_supported_transaction_version,
    );
    SealevelProvider::new(rpc_client, locator.domain.clone(), contract_addresses, conf)
}

fn build_sealevel_tx_submitter(
    provider: &Arc<SealevelProvider>,
    chain_conf: &ChainConf,
    connection_conf: &h_sealevel::ConnectionConf,
    locator: &ContractLocator,
    metrics: &CoreMetrics,
) -> Arc<dyn TransactionSubmitter> {
    let middleware_metrics = chain_conf.metrics_conf();
    let client_metrics = metrics.client_metrics();
    connection_conf.transaction_submitter.create_submitter(
        provider,
        client_metrics,
        middleware_metrics.chain.clone(),
        locator.domain.clone(),
        connection_conf,
    )
}

fn build_cosmos_wasm_provider(
    chain_conf: &ChainConf,
    connection_conf: &h_cosmos::ConnectionConf,
    metrics: &CoreMetrics,
    locator: &ContractLocator,
    signer: Option<hyperlane_cosmos::Signer>,
) -> ChainResult<CosmosProvider<CwQueryClient>> {
    let middleware_metrics = chain_conf.metrics_conf();
    let metrics = metrics.client_metrics();
    CosmosProvider::new(
        connection_conf,
        locator,
        signer,
        metrics,
        middleware_metrics.chain.clone(),
    )
}

fn build_cosmos_native_provider(
    chain_conf: &ChainConf,
    connection_conf: &h_cosmos::ConnectionConf,
    metrics: &CoreMetrics,
    locator: &ContractLocator,
    signer: Option<hyperlane_cosmos::Signer>,
) -> ChainResult<CosmosProvider<ModuleQueryClient>> {
    let middleware_metrics = chain_conf.metrics_conf();
    let metrics = metrics.client_metrics();
    CosmosProvider::new(
        connection_conf,
        locator,
        signer,
        metrics,
        middleware_metrics.chain.clone(),
    )
}

fn build_radix_provider(
    chain_conf: &ChainConf,
    connection_conf: &h_radix::ConnectionConf,
    metrics: &CoreMetrics,
    locator: &ContractLocator,
    signer: Option<h_radix::RadixSigner>,
) -> ChainResult<RadixProvider> {
    let middleware_metrics = chain_conf.metrics_conf();
    let metrics = metrics.client_metrics();
    RadixProvider::new(
        signer,
        connection_conf,
        locator,
        &chain_conf.reorg_period,
        metrics,
        middleware_metrics.chain,
    )
}

fn build_starknet_provider(
    chain_conf: &ChainConf,
    connection_conf: &h_starknet::ConnectionConf,
    metrics: &CoreMetrics,
    locator: &ContractLocator,
) -> ChainResult<StarknetProvider> {
    let middleware_metrics = chain_conf.metrics_conf();
    let metrics = metrics.client_metrics();
    StarknetProvider::new(
        locator.domain.clone(),
        connection_conf,
        metrics.clone(),
        middleware_metrics.chain.clone(),
    )
}

#[cfg(feature = "aleo")]
fn build_aleo_provider(
    chain_conf: &ChainConf,
    connection_conf: &h_aleo::ConnectionConf,
    metrics: &CoreMetrics,
    locator: &ContractLocator,
    signer: Option<h_aleo::AleoSigner>,
) -> ChainResult<AleoProvider> {
    let middleware_metrics = chain_conf.metrics_conf();
    let metrics = metrics.client_metrics();
    AleoProvider::new(
        connection_conf,
        locator.domain.clone(),
        signer,
        metrics.clone(),
        middleware_metrics.chain.clone(),
    )
}

fn build_tron_provider(
    chain_conf: &ChainConf,
    connection_conf: &h_tron::ConnectionConf,
    metrics: &CoreMetrics,
    locator: &ContractLocator,
    signer: Option<h_tron::TronSigner>,
) -> ChainResult<TronProvider> {
    let middleware_metrics = chain_conf.metrics_conf();
    let metrics = metrics.client_metrics();
    TronProvider::new(
        connection_conf,
        locator,
        signer,
        metrics,
        middleware_metrics.chain.clone(),
    )
}
