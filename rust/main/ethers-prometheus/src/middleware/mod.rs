//! Chain and RPC role labels attached to provider metrics.

use hyperlane_metric::prometheus_metric::{ChainInfo, RpcRole};

/// Chain and RPC role labels for provider metrics.
#[derive(Default, Clone, Debug)]
pub struct PrometheusMiddlewareConf {
    /// Information about the chain this provider is for.
    pub chain: Option<ChainInfo>,

    /// Which pool this connection belongs to (primary vs. verification-only). Defaults to `Primary`.
    pub rpc_role: RpcRole,
}
