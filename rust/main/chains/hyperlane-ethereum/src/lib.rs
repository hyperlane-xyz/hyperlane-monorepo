//! Interfaces to the ethereum contracts

#![forbid(unsafe_code)]
#![warn(missing_docs)]
#![deny(clippy::unwrap_used, clippy::panic)]
#![deny(clippy::arithmetic_side_effects)]

use ethers::prelude::Middleware;

pub use self::{config::*, contracts::*, ism::*, rpc_clients::*, signer::*};

/// ABI event decoders for scraper range ingestion.
pub mod event_filters {
    pub use crate::interfaces::{
        i_interchain_gas_paymaster::GasPaymentFilter,
        mailbox::{DispatchFilter, ProcessIdFilter},
        merkle_tree_hook::InsertedIntoTreeFilter,
    };
}

/// Hyperlane Application specific functionality
pub mod application;
mod config;
mod error;
mod ism;
/// Ethers JSONRPC Client implementations
mod rpc_clients;
mod signer;
mod tx;

#[allow(clippy::arithmetic_side_effects, clippy::unwrap_used)]
mod contracts;
#[allow(clippy::unwrap_used)]
mod interfaces;
