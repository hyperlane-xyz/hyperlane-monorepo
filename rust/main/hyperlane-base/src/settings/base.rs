use std::{collections::HashMap, fmt::Debug, sync::Arc};

use eyre::{eyre, Context, Result};

use hyperlane_core::{
    HyperlaneBackwardCursorStore, HyperlaneDomain, HyperlaneLogStore,
    HyperlaneSequenceAwareIndexerStoreReader, MerkleTreeHook, MultisigIsm, SequenceAwareIndexer,
    H256,
};

use crate::{
    cursors::Indexable,
    server::Server,
    settings::{chains::ChainConf, trace::TracingConfig},
    ContractSync, ContractSyncMetrics, CoreMetrics, HyperlaneAgentCore, SequenceAwareLogStore,
    SequencedDataContractSync,
};

use super::TryFromWithMetrics;

/// Settings. Usually this should be treated as a base config and used as
/// follows:
///
/// ```ignore
/// use hyperlane_base::*;
/// use serde::Deserialize;
///
/// pub struct OtherSettings { /* anything */ };
///
/// #[derive(Debug, Deserialize)]
/// pub struct MySettings {
///     #[serde(flatten)]
///     base_settings: Settings,
///     #[serde(flatten)]
///     other_settings: (),
/// }
///
/// // Make sure to define MySettings::new()
/// impl MySettings {
///     fn new() -> Self {
///         unimplemented!()
///     }
/// }
/// ```
#[derive(Debug, Default, Clone)]
pub struct Settings {
    /// Mapping from chain name to domain
    pub domains: HashMap<String, HyperlaneDomain>,
    /// Configuration for contracts on each chain
    pub chains: HashMap<HyperlaneDomain, ChainConf>,
    /// Port to listen for prometheus scrape requests
    pub metrics_port: u16,
    /// The tracing configuration
    pub tracing: TracingConfig,
}

impl Settings {
    /// Generate an agent core
    pub fn build_hyperlane_core(&self, metrics: Arc<CoreMetrics>) -> HyperlaneAgentCore {
        HyperlaneAgentCore {
            metrics,
            settings: self.clone(),
        }
    }

    /// Try to get a MultisigIsm
    pub async fn build_multisig_ism(
        &self,
        domain: &HyperlaneDomain,
        address: H256,
        metrics: &CoreMetrics,
    ) -> Result<Box<dyn MultisigIsm>> {
        let setup = self
            .chain_setup(domain)
            .with_context(|| format!("Building multisig ism for {domain}"))?;
        setup.build_multisig_ism(address, metrics).await
    }

    /// Try to get the chain configuration for the given domain.
    pub fn chain_setup(&self, domain: &HyperlaneDomain) -> Result<&ChainConf> {
        self.chains
            .get(domain)
            .ok_or_else(|| eyre!("No chain setup found for {domain}"))
    }

    /// Try to get the domain for a given chain by name.
    pub fn lookup_domain(&self, chain_name: &str) -> Result<HyperlaneDomain> {
        self.domains
            .get(chain_name)
            .ok_or_else(|| eyre!("No chain setup found for {chain_name}"))
            .cloned()
    }

    /// Create the core metrics from the settings given the name of the agent.
    pub fn metrics(&self, name: &str) -> Result<Arc<CoreMetrics>> {
        Ok(Arc::new(CoreMetrics::new(
            name,
            self.metrics_port,
            prometheus::Registry::new(),
        )?))
    }

    /// Create the server from the settings given the name of the agent.
    pub fn server(&self, core_metrics: Arc<CoreMetrics>) -> Result<Arc<Server>> {
        Ok(Arc::new(Server::new(self.metrics_port, core_metrics)))
    }

    /// Private to preserve linearity of AgentCore::from_settings -- creating an
    /// agent consumes the settings.
    fn clone(&self) -> Self {
        Self {
            domains: self.domains.clone(),
            chains: self.chains.clone(),
            metrics_port: self.metrics_port,
            tracing: self.tracing.clone(),
        }
    }
}

/// Arc SequenceAwareIndexer
pub type SequenceIndexer<T> = Arc<dyn SequenceAwareIndexer<T>>;

impl Settings {
    /// Delegates building to ChainSetup
    pub async fn build_merkle_tree_hook(
        &self,
        domain: &HyperlaneDomain,
        metrics: &CoreMetrics,
    ) -> eyre::Result<Box<dyn MerkleTreeHook>> {
        self.chain_setup(domain)?
            .build_merkle_tree_hook(metrics)
            .await
    }

    /// Build a contract sync for type `T` using log store `S`
    pub async fn sequenced_contract_sync<T, S>(
        &self,
        domain: &HyperlaneDomain,
        metrics: &CoreMetrics,
        sync_metrics: &ContractSyncMetrics,
        store: Arc<S>,
        advanced_log_meta: bool,
        broadcast_sender_enabled: bool,
    ) -> eyre::Result<Arc<SequencedDataContractSync<T>>>
    where
        T: Indexable + Debug,
        SequenceIndexer<T>: TryFromWithMetrics<ChainConf>,
        S: HyperlaneLogStore<T>
            + HyperlaneSequenceAwareIndexerStoreReader<T>
            + HyperlaneBackwardCursorStore<T>
            + 'static,
    {
        let setup = self.chain_setup(domain)?;
        // Currently, all indexers are of the `SequenceIndexer` type
        let indexer =
            SequenceIndexer::<T>::try_from_with_metrics(setup, metrics, advanced_log_meta).await?;
        Ok(Arc::new(ContractSync::new(
            domain.clone(),
            store.clone() as SequenceAwareLogStore<_>,
            indexer,
            sync_metrics.clone(),
            broadcast_sender_enabled,
        )))
    }
}
