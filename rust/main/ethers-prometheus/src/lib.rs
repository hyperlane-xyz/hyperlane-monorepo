//! Prometheus instrumentation for JSON-RPC clients.

#![forbid(unsafe_code)]
#![warn(missing_docs)]
#![deny(clippy::unwrap_used, clippy::panic)]
#![deny(clippy::arithmetic_side_effects)]

pub mod json_rpc_client;
pub mod middleware;
