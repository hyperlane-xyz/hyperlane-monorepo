use crate::{HyperlaneDomain, HyperlaneProvider, H256};
use std::fmt;

/// Interface for features of something deployed on/in a domain or is otherwise
/// connected to it.
#[auto_impl::auto_impl(Box, Arc)]
pub trait HyperlaneChain {
    /// Return the domain
    fn domain(&self) -> &HyperlaneDomain;
    /// A provider for the chain
    fn provider(&self) -> Box<dyn HyperlaneProvider>;
}

/// Interface for a deployed contract.
/// This trait is intended to expose attributes of any contract, and
/// should not consider the purpose or implementation details of the contract.
#[auto_impl::auto_impl(Box, Arc)]
pub trait HyperlaneContract: HyperlaneChain {
    /// Return the address of this contract.
    fn address(&self) -> H256;
}

impl fmt::Debug for dyn HyperlaneChain {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let domain = self.domain();
        #[cfg(feature = "strum")]
        {
            write!(f, "HyperlaneChain({domain} ({}))", domain.id())
        }
        #[cfg(not(feature = "strum"))]
        {
            write!(f, "HyperlaneChain({})", domain.id())
        }
    }
}

impl fmt::Debug for dyn HyperlaneContract {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let domain = self.domain();
        #[cfg(feature = "strum")]
        {
            write!(
                f,
                "HyperlaneContract({:?} @ {domain} ({}))",
                self.address(),
                domain.id(),
            )
        }
        #[cfg(not(feature = "strum"))]
        {
            write!(
                f,
                "HyperlaneContract({:?} @ {})",
                self.address(),
                domain.id(),
            )
        }
    }
}
