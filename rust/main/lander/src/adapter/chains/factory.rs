// TODO: re-enable clippy warnings
#![allow(dead_code)]

use std::sync::Arc;

use eyre::Result;

use hyperlane_base::{
    db::HyperlaneRocksDB,
    settings::{ChainConf, ChainConnectionConf},
    CoreMetrics,
};
use hyperlane_radix::RadixProvider;

#[cfg(feature = "aleo")]
use crate::adapter::chains::aleo::AleoAdapter;
use crate::adapter::{
    chains::{
        ethereum::EthereumAdapter, radix::adapter::RadixAdapter, sealevel::SealevelAdapter,
        tron::adapter::TronAdapter,
    },
    AdaptsChain,
};
use crate::DispatcherMetrics;

pub struct AdapterFactory {}

impl AdapterFactory {
    pub async fn build(
        conf: &ChainConf,
        db: Arc<HyperlaneRocksDB>,
        core_metrics: &CoreMetrics,
        dispatcher_metrics: DispatcherMetrics,
    ) -> Result<Arc<dyn AdaptsChain>> {
        let adapter: Arc<dyn AdaptsChain> = match conf.connection.clone() {
            ChainConnectionConf::Ethereum(connection_conf) => Arc::new(
                EthereumAdapter::new(
                    conf.clone(),
                    connection_conf,
                    db,
                    core_metrics,
                    dispatcher_metrics,
                )
                .await?,
            ),
            ChainConnectionConf::Sealevel(_) => {
                Arc::new(SealevelAdapter::new(conf.clone(), core_metrics)?)
            }
            ChainConnectionConf::Cosmos(_)
            | ChainConnectionConf::Starknet(_)
            | ChainConnectionConf::CosmosNative(_) => {
                eyre::bail!(
                    "Lander does not support {}; use the classic submitter",
                    conf.domain.domain_protocol()
                )
            }
            ChainConnectionConf::Radix(connection_conf) => {
                let adapter = RadixAdapter::from_conf(conf, core_metrics, &connection_conf)?;
                Arc::new(adapter)
            }
            #[cfg(feature = "aleo")]
            ChainConnectionConf::Aleo(connection_conf) => {
                let adapter = AleoAdapter::from_conf(conf, core_metrics, &connection_conf)?;
                Arc::new(adapter)
            }
            ChainConnectionConf::Tron(connection_conf) => {
                let adapter = TronAdapter::from_conf(conf, core_metrics, &connection_conf).await?;
                Arc::new(adapter)
            }
        };
        Ok(adapter)
    }
}
