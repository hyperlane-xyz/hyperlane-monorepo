#![allow(clippy::enum_variant_names)]
#![allow(missing_docs)]

use std::sync::Arc;

use async_trait::async_trait;
use ethers::providers::Middleware;
use tracing::instrument;

use hyperlane_core::{
    CcipReadIsm, ChainResult, ContractLocator, HyperlaneChain, HyperlaneContract, HyperlaneDomain,
    HyperlaneProvider, H256,
};

pub use crate::interfaces::i_ccip_read_ism::{
    ICcipReadIsm as EthereumCcipReadIsmInternal, OffchainLookup, ICCIPREADISM_ABI,
};
use crate::{BuildableWithProvider, ConnectionConf, EthereumProvider};

pub struct CcipReadIsmBuilder {}

#[async_trait]
impl BuildableWithProvider for CcipReadIsmBuilder {
    type Output = Box<dyn CcipReadIsm>;
    const NEEDS_SIGNER: bool = false;

    fn shares_fallback_client(&self) -> bool {
        true
    }

    async fn build_with_provider<M: Middleware + 'static>(
        &self,
        provider: M,
        _conn: &ConnectionConf,
        locator: &ContractLocator,
    ) -> Self::Output {
        Box::new(EthereumCcipReadIsm::new(Arc::new(provider), locator))
    }
}

/// A reference to an CcipReadIsm contract on some Ethereum chain
#[derive(Debug)]
pub struct EthereumCcipReadIsm<M>
where
    M: Middleware,
{
    contract: Arc<EthereumCcipReadIsmInternal<M>>,
    domain: HyperlaneDomain,
}

impl<M> EthereumCcipReadIsm<M>
where
    M: Middleware + 'static,
{
    /// Create a reference to a mailbox at a specific Ethereum address on some
    /// chain
    pub fn new(provider: Arc<M>, locator: &ContractLocator) -> Self {
        Self {
            contract: Arc::new(EthereumCcipReadIsmInternal::new(locator.address, provider)),
            domain: locator.domain.clone(),
        }
    }
}

impl<M> HyperlaneChain for EthereumCcipReadIsm<M>
where
    M: Middleware + 'static,
{
    fn domain(&self) -> &HyperlaneDomain {
        &self.domain
    }

    fn provider(&self) -> Box<dyn HyperlaneProvider> {
        Box::new(EthereumProvider::new(
            self.contract.client(),
            self.domain.clone(),
        ))
    }
}

impl<M> HyperlaneContract for EthereumCcipReadIsm<M>
where
    M: Middleware + 'static,
{
    fn address(&self) -> H256 {
        self.contract.address().into()
    }
}

#[async_trait]
impl<M> CcipReadIsm for EthereumCcipReadIsm<M>
where
    M: Middleware + 'static,
{
    #[instrument(err)]
    #[allow(clippy::blocks_in_conditions)] // TODO: `rustc` 1.80.1 clippy issue
    async fn get_offchain_verify_info(&self, message: Vec<u8>) -> ChainResult<()> {
        self.contract
            .get_offchain_verify_info(message.into())
            .call()
            .await?;
        Ok(())
    }
}
