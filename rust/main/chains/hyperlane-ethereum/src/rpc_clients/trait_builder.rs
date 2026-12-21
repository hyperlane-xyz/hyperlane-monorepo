use std::fmt::Debug;
use std::sync::{Arc, OnceLock};
use std::time::Duration;

use super::http::StatusAwareHttp;
use async_trait::async_trait;
use dashmap::DashMap;
use ethers::middleware::gas_escalator::{
    Frequency, GasEscalatorMiddleware, GeometricGasPrice, InitialSendFailurePolicy,
};
use ethers::middleware::gas_oracle::{
    GasCategory, GasOracle, GasOracleMiddleware, Polygon, ProviderOracle,
};
use ethers::prelude::{
    JsonRpcClient, Middleware, NonceManagerMiddleware, Provider, Quorum, SignerMiddleware, Ws,
    WsClientError,
};
use ethers::types::Address;
use ethers_signers::Signer;
use hyperlane_core::rpc_clients::FallbackProvider;
use hyperlane_metric::utils::url_to_host_info;
use reqwest::{Client, Url};
use reqwest_utils::parse_custom_rpc_headers;
use thiserror::Error;

use ethers_prometheus::json_rpc_client::{JsonRpcBlockGetter, PrometheusJsonRpcClient};
use ethers_prometheus::middleware::PrometheusMiddlewareConf;
use hyperlane_core::{
    ChainCommunicationError, ChainResult, ContractLocator, HyperlaneDomain, KnownHyperlaneDomain,
};
use hyperlane_metric::prometheus_metric::{
    ClientConnectionType, NodeInfo, PrometheusClientMetrics, PrometheusClientMetricsBuilder,
    PrometheusConfig,
};
use tracing::instrument;

use crate::signer::Signers;
use crate::tx::PENDING_TX_TIMEOUT_SECS;
use crate::{
    ConnectionConf, DynamicTagQuorumProvider, EthereumFallbackProvider, RetryingProvider,
    RpcConnectionConf,
};

// This should be whatever the prometheus scrape interval is
const HTTP_CLIENT_TIMEOUT: Duration = Duration::from_secs(60);

/// An error when connecting to an ethereum provider.
#[derive(Error, Debug)]
pub enum EthereumProviderConnectionError {
    /// Underlying reqwest lib threw an error
    #[error(transparent)]
    ReqwestError(#[from] reqwest::Error),
    /// Underlying websocket library threw an error
    #[error(transparent)]
    WebsocketClientError(#[from] WsClientError),
}

/// The signer capability required by a provider builder.
#[derive(Debug, Copy, Clone, Eq, PartialEq)]
pub enum SignerRequirement {
    /// The provider does not need signer information.
    None,
    /// The provider only needs the signer's address as its default sender.
    Sender,
    /// The provider needs middleware capable of signing transactions.
    Signer,
}

impl From<EthereumProviderConnectionError> for ChainCommunicationError {
    fn from(e: EthereumProviderConnectionError) -> Self {
        ChainCommunicationError::from_other(e)
    }
}

/// The client built for `RpcConnectionConf::HttpFallback`.
pub type HttpFallbackClient = EthereumFallbackProvider<
    PrometheusJsonRpcClient<StatusAwareHttp>,
    JsonRpcBlockGetter<PrometheusJsonRpcClient<StatusAwareHttp>>,
>;

/// Lazily built `HttpFallbackClient`, shared by every clone of a `ConnectionConf`.
#[derive(Clone, Default)]
pub struct SharedFallbackClient(Arc<OnceLock<HttpFallbackClient>>);

impl Debug for SharedFallbackClient {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("SharedFallbackClient")
    }
}

/// A trait for dynamic trait creation with provider initialization.
#[async_trait]
pub trait BuildableWithProvider {
    /// The type that will be created.
    type Output;

    /// Whether this provider requires a signer.
    const NEEDS_SIGNER: bool;

    /// The signer capability required by this provider.
    const SIGNER_REQUIREMENT: SignerRequirement = if Self::NEEDS_SIGNER {
        SignerRequirement::Signer
    } else {
        SignerRequirement::None
    };

    /// Whether this provider requires submission middleware such as gas oracle,
    /// gas escalator, nonce manager. It defaults to true, since it's only Lander
    /// that doesn't require it.
    fn uses_ethers_submission_middleware(&self) -> bool {
        true
    }

    /// Controls whether the gas escalator retains a transaction when its initial broadcast
    /// returned an error and therefore no transaction hash. Most submission paths preserve the
    /// historical retry behavior; callers with their own bounded retry loop may opt out.
    fn gas_escalator_initial_send_failure_policy(&self) -> InitialSendFailurePolicy {
        InitialSendFailurePolicy::Monitor
    }

    /// Whether to cache and increment transaction nonces locally.
    fn uses_nonce_manager(&self) -> bool {
        true
    }

    /// Reuse the `HttpFallback` client stored on the connection config, so short-lived
    /// handles share provider priorities instead of each starting from the configured order.
    /// The first opted-in builder's metrics and `uses_dynamic_block_cache` set up the client,
    /// so every builder that opts in must agree on them.
    fn shares_fallback_client(&self) -> bool {
        false
    }

    /// Whether identical dynamic block-tip reads should be coalesced per concrete endpoint.
    fn uses_dynamic_block_cache(&self) -> bool {
        false
    }

    /// Reuse an already resolved chain ID when constructing a signing provider.
    fn signer_chain_id(&self) -> Option<u64> {
        None
    }

    /// Construct a new instance of the associated trait using a connection
    /// config. This is the first step and will wrap the provider with
    /// metrics and a signer as needed.
    async fn build_with_connection_conf(
        &self,
        conn: &ConnectionConf,
        locator: &ContractLocator,
        signer: Option<Signers>,
        client_metrics: Option<PrometheusClientMetrics>,
        metrics_conf: Option<PrometheusMiddlewareConf>,
    ) -> ChainResult<Self::Output> {
        Ok(match &conn.rpc_connection {
            RpcConnectionConf::HttpQuorum { urls } => {
                let urls = urls.expose_secret();
                let mut providers = Vec::with_capacity(urls.len());
                for url in urls {
                    let http_provider = build_http_provider(url.clone())?;
                    // Wrap the inner providers as RetryingProviders rather than the QuorumProvider.
                    // We've observed issues where the QuorumProvider will first get the latest
                    // block number and then submit an RPC at that block height,
                    // sometimes resulting in the second RPC getting serviced by
                    // a node that isn't aware of the requested block
                    // height yet. Retrying at the QuorumProvider level will result in both those
                    // RPCs being retried, while retrying at the inner provider
                    // level will result in only the second RPC being retried
                    // (the one with the error), which is the desired behavior.
                    let metrics_provider = self.wrap_rpc_with_metrics(
                        http_provider,
                        url.clone(),
                        &client_metrics,
                        &metrics_conf,
                    );
                    let retrying_provider =
                        RetryingProvider::new(metrics_provider, Some(5), Some(1000));
                    providers.push(retrying_provider);
                }
                let quorum_provider = DynamicTagQuorumProvider::new(Quorum::Majority, providers);
                self.build(quorum_provider, conn, locator, signer).await?
            }
            RpcConnectionConf::HttpFallback { urls } => {
                let build_client = || -> ChainResult<HttpFallbackClient> {
                    let urls = urls.expose_secret();
                    let mut builder = FallbackProvider::builder();
                    for url in urls {
                        let http_provider = build_http_provider(url.clone())?;
                        let metrics_provider = self.wrap_rpc_with_metrics(
                            http_provider,
                            url.clone(),
                            &client_metrics,
                            &metrics_conf,
                        );
                        builder = builder.add_provider(metrics_provider);
                    }
                    let fallback_provider = builder.build().with_rpc_context(
                        locator.domain.name().to_owned(),
                        "rpcUrls",
                        urls.iter().map(url_to_host_info).collect(),
                    );
                    Ok(EthereumFallbackProvider::new(
                        fallback_provider,
                        conn.consider_null_transaction_receipt,
                    )
                    .with_hedging(conn.fallback_hedge, client_metrics.clone()))
                };
                let client = if self.shares_fallback_client() {
                    let shared = &conn.shared_fallback_client.0;
                    match shared.get() {
                        Some(client) => client.clone(),
                        None => {
                            let client = build_client()?;
                            shared.get_or_init(|| client).clone()
                        }
                    }
                } else {
                    build_client()?
                };
                self.build(client, conn, locator, signer).await?
            }
            RpcConnectionConf::Http { url } => {
                let url = url.expose_secret();
                let http_provider = build_http_provider(url.clone())?;
                let metrics_provider = self.wrap_rpc_with_metrics(
                    http_provider,
                    url.clone(),
                    &client_metrics,
                    &metrics_conf,
                );
                let retrying_http_provider = RetryingProvider::new(metrics_provider, None, None);
                self.build(retrying_http_provider, conn, locator, signer)
                    .await?
            }
            RpcConnectionConf::Ws { url } => {
                let ws = Ws::connect(url.expose_secret())
                    .await
                    .map_err(EthereumProviderConnectionError::from)?;
                self.build(ws, conn, locator, signer).await?
            }
        })
    }

    /// Wrap a JsonRpcClient with metrics for use with a quorum provider.
    fn wrap_rpc_with_metrics<C>(
        &self,
        client: C,
        url: Url,
        client_metrics: &Option<PrometheusClientMetrics>,
        metrics_conf: &Option<PrometheusMiddlewareConf>,
    ) -> PrometheusJsonRpcClient<C> {
        let client = PrometheusJsonRpcClient::new(
            client,
            client_metrics.clone().unwrap_or_else(|| {
                PrometheusClientMetricsBuilder::default()
                    .build()
                    .expect("Failed to build PrometheusJsonRpcClient")
            }),
            PrometheusConfig {
                connection_type: ClientConnectionType::Rpc,
                node: Some(NodeInfo {
                    host: url_to_host_info(&url),
                }),
                chain: metrics_conf.as_ref().and_then(|v| v.chain.clone()),
                rpc_role: metrics_conf
                    .as_ref()
                    .map(|v| v.rpc_role)
                    .unwrap_or_default(),
            },
        );
        if self.uses_dynamic_block_cache() {
            client.with_dynamic_block_cache(url.as_str())
        } else {
            client
        }
    }

    /// Create the provider, applying any middlewares (e.g. gas oracle, signer) as needed,
    /// and then create the associated trait.
    async fn build<P>(
        &self,
        client: P,
        conn: &ConnectionConf,
        locator: &ContractLocator,
        signer: Option<Signers>,
    ) -> ChainResult<Self::Output>
    where
        P: JsonRpcClient + 'static,
    {
        let provider = Provider::new(client);
        match Self::SIGNER_REQUIREMENT {
            SignerRequirement::None => Ok(self.build_with_provider(provider, conn, locator).await),
            SignerRequirement::Sender => {
                let provider = match signer {
                    Some(signer) => provider.with_sender(signer.address()),
                    None => provider,
                };
                Ok(self.build_with_provider(provider, conn, locator).await)
            }
            SignerRequirement::Signer => {
                self.build_with_signer(provider, conn, locator, signer)
                    .await
            }
        }
    }

    /// Wrap the provider creation with a signing provider if signers were
    /// provided, and then create the associated trait.
    #[instrument(skip(self, provider, conn, locator, signer), fields(domain=locator.domain.name()), level = "debug")]
    async fn build_with_signer<M>(
        &self,
        provider: M,
        conn: &ConnectionConf,
        locator: &ContractLocator,
        signer: Option<Signers>,
    ) -> ChainResult<Self::Output>
    where
        M: Middleware + 'static,
    {
        let Some(signer) = signer else {
            return Ok(self.build_with_provider(provider, conn, locator).await);
        };
        let signing_provider = if let Some(chain_id) = self.signer_chain_id() {
            SignerMiddleware::new(provider, signer.clone().with_chain_id(chain_id))
        } else {
            wrap_with_signer(provider, signer.clone())
                .await
                .map_err(ChainCommunicationError::from_other)?
        };

        if !self.uses_ethers_submission_middleware() {
            // don't wrap the signing provider in any middlewares
            return Ok(self
                .build_with_provider(signing_provider, conn, locator)
                .await);
        }

        // The signing provider is used for sending txs, which may end up stuck in the mempool due to
        // gas pricing issues. We first wrap the provider in a signer middleware, to sign any new txs sent by the gas escalator middleware.
        // We keep nonce manager as the outermost middleware, so that resubmitting a tx with a higher gas price reuses its initial nonce.
        let gas_escalator_provider = wrap_with_gas_escalator(
            signing_provider,
            self.gas_escalator_initial_send_failure_policy(),
        );
        let gas_oracle_provider = wrap_with_gas_oracle(gas_escalator_provider, locator.domain)?;
        if !self.uses_nonce_manager() {
            // Without a nonce manager, the signer/provider refetches the pending nonce for every
            // outer retry. This is required when initial send failures are not retained by the gas
            // escalator: a local increment must not leave an unfillable nonce hole.
            return Ok(self
                .build_with_provider(gas_oracle_provider, conn, locator)
                .await);
        }
        let nonce_manager_provider = wrap_with_nonce_manager(gas_oracle_provider, signer.address())
            .await
            .map_err(ChainCommunicationError::from_other)?;

        Ok(self
            .build_with_provider(nonce_manager_provider, conn, locator)
            .await)
    }

    /// Construct a new instance of the associated trait using a provider.
    async fn build_with_provider<M>(
        &self,
        provider: M,
        conn: &ConnectionConf,
        locator: &ContractLocator,
    ) -> Self::Output
    where
        M: Middleware + 'static;
}

async fn wrap_with_signer<M: Middleware>(
    provider: M,
    signer: Signers,
) -> Result<SignerMiddleware<M, Signers>, M::Error> {
    let provider_chain_id = provider.get_chainid().await?;
    let signer = ethers::signers::Signer::with_chain_id(signer, provider_chain_id.as_u64());

    Ok(SignerMiddleware::new(provider, signer))
}

async fn wrap_with_nonce_manager<M: Middleware>(
    provider: M,
    signer_address: Address,
) -> Result<NonceManagerMiddleware<M>, M::Error> {
    let nonce_manager_provider = NonceManagerMiddleware::new(provider, signer_address);
    Ok(nonce_manager_provider)
}

fn build_polygon_gas_oracle(chain: ethers_core::types::Chain) -> ChainResult<Box<dyn GasOracle>> {
    let gas_oracle = Polygon::new(chain)
        .map_err(ChainCommunicationError::from_other)?
        .category(GasCategory::Standard);
    Ok(Box::new(gas_oracle) as Box<dyn GasOracle>)
}

/// Wrap the provider with a gas oracle middleware.
/// Polygon requires using the Polygon gas oracle, see discussion here
/// https://github.com/foundry-rs/foundry/issues/1703.
/// Defaults to using the provider's gas oracle.
fn wrap_with_gas_oracle<M>(
    provider: M,
    domain: &HyperlaneDomain,
) -> ChainResult<GasOracleMiddleware<Arc<M>, Box<dyn GasOracle>>>
where
    M: Middleware + 'static,
{
    let provider = Arc::new(provider);
    let gas_oracle: Box<dyn GasOracle> = {
        match domain {
            HyperlaneDomain::Known(KnownHyperlaneDomain::Polygon) => {
                build_polygon_gas_oracle(ethers_core::types::Chain::Polygon)?
            }
            _ => Box::new(ProviderOracle::new(provider.clone())),
        }
    };
    Ok(GasOracleMiddleware::new(provider, gas_oracle))
}

fn wrap_with_gas_escalator<M>(
    provider: M,
    initial_send_failure_policy: InitialSendFailurePolicy,
) -> GasEscalatorMiddleware<M>
where
    M: Middleware + 'static,
{
    // Increase the gas price by 25% every 90 seconds
    const COEFFICIENT: f64 = 1.125;

    // escalating creates a new tx hash, and the submitter tracks each tx hash for at most
    // `PENDING_TX_TIMEOUT_SECS`. So the escalator will send a new tx when the initial
    // tx hash stops being tracked.
    const EVERY_SECS: u64 = PENDING_TX_TIMEOUT_SECS;
    // a 50k gwei limit is chosen to account for `treasure` chain, where the highest gas price observed is 1.2k gwei
    const MAX_GAS_PRICE: u128 = 3_000 * 10u128.pow(9);
    let escalator = GeometricGasPrice::new(COEFFICIENT, EVERY_SECS, MAX_GAS_PRICE.into());
    // Check the status of sent txs every eth block or so. The alternative is to subscribe to new blocks and check then,
    // which adds unnecessary load on the provider.
    const FREQUENCY: Frequency = Frequency::Duration(Duration::from_secs(12).as_millis() as _);
    GasEscalatorMiddleware::new_with_initial_send_failure_policy(
        provider,
        escalator,
        FREQUENCY,
        initial_send_failure_policy,
    )
}

/// Builds an HTTP provider, extracting custom headers from the URL query.
/// Reuses a client cached by the full URL to keep different credentials isolated.
pub fn build_http_provider(url: Url) -> ChainResult<StatusAwareHttp> {
    // Cache by the original URL so clients with different credentials stay isolated.
    let client = get_reqwest_client(&url)?;
    let (_, url) = parse_custom_rpc_headers(&url).map_err(ChainCommunicationError::from_other)?;
    Ok(StatusAwareHttp::new(url, client))
}

/// Gets a cached reqwest client for the given URL, or builds a new one if it doesn't exist.
fn get_reqwest_client(url: &Url) -> ChainResult<Client> {
    let client_cache = get_reqwest_client_cache();
    if let Some(client) = client_cache.get(url) {
        return Ok(client.clone());
    }
    let (headers, _) =
        parse_custom_rpc_headers(url).map_err(ChainCommunicationError::from_other)?;
    let client = Client::builder()
        // Avoid platform TLS negotiation failures (notably Secure Transport on macOS).
        .use_rustls_tls()
        .timeout(HTTP_CLIENT_TIMEOUT)
        .default_headers(headers)
        .build()
        .map_err(EthereumProviderConnectionError::from)?;
    client_cache.insert(url.clone(), client.clone());
    Ok(client)
}

/// A cache for reqwest clients, indexed by URL.
/// Generally creating a new Reqwest client is expensive due to some DNS
/// resolutions, so we cache them for reuse.
static REQWEST_CLIENT_CACHE: OnceLock<DashMap<Url, Client>> = OnceLock::new();

fn get_reqwest_client_cache() -> &'static DashMap<Url, Client> {
    REQWEST_CLIENT_CACHE.get_or_init(DashMap::new)
}

#[cfg(test)]
mod tests {
    use std::sync::{
        atomic::{AtomicUsize, Ordering},
        Arc, Mutex as StdMutex,
    };

    use ethers::middleware::gas_escalator::GasEscalator;
    use ethers::providers::HttpClientError;
    use ethers::signers::LocalWallet;
    use ethers::types::{transaction::eip2718::TypedTransaction, TransactionRequest, U256};
    use serde::{de::DeserializeOwned, Serialize};
    use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
    use tokio::net::TcpListener;

    use super::*;
    use crate::tx::fill_tx_nonce;

    #[tokio::test]
    async fn test_http_provider_custom_headers_and_cached_credentials() {
        let listener = TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind test server");
        let address = listener.local_addr().expect("read test server address");
        let server = tokio::spawn(async move {
            for expected_key in [Some("first"), Some("second"), Some("first"), None] {
                let (stream, _) = listener.accept().await.expect("accept RPC request");
                let mut stream = BufReader::new(stream);
                let mut line = String::new();
                stream
                    .read_line(&mut line)
                    .await
                    .expect("read request line");
                assert_eq!(line, "POST /rpc?keep=value HTTP/1.1\r\n");

                let mut api_key = None;
                let mut content_length = 0;
                loop {
                    line.clear();
                    assert_ne!(
                        stream
                            .read_line(&mut line)
                            .await
                            .expect("read request header"),
                        0
                    );
                    if line == "\r\n" {
                        break;
                    }
                    let (name, value) = line.split_once(':').expect("parse request header");
                    if name.eq_ignore_ascii_case("x-api-key") {
                        api_key = Some(value.trim().to_owned());
                    } else if name.eq_ignore_ascii_case("content-length") {
                        content_length =
                            value.trim().parse::<usize>().expect("parse content length");
                    }
                }
                assert_eq!(api_key.as_deref(), expected_key);
                let mut body = vec![0; content_length];
                stream
                    .read_exact(&mut body)
                    .await
                    .expect("read request body");
                let request: serde_json::Value =
                    serde_json::from_slice(&body).expect("decode RPC request");
                assert_eq!(request["method"], "eth_chainId");
                let response = serde_json::json!({
                    "jsonrpc": "2.0",
                    "id": request["id"],
                    "result": "0xf6a",
                })
                .to_string();
                stream
                    .write_all(
                        format!(
                            "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                            response.len(),
                            response
                        )
                        .as_bytes(),
                    )
                    .await
                    .expect("write RPC response");
            }
        });

        for key in [Some("first"), Some("second"), Some("first"), None] {
            let mut url =
                Url::parse(&format!("http://{address}/rpc?keep=value")).expect("parse test URL");
            if let Some(key) = key {
                url.query_pairs_mut()
                    .append_pair("custom_rpc_header", &format!("X-Api-Key:{key}"));
            }
            let provider = build_http_provider(url).expect("build HTTP provider");
            let chain_id: U256 = provider
                .request("eth_chainId", ())
                .await
                .expect("query chain ID");
            assert_eq!(chain_id, U256::from(3946));
        }
        server.await.expect("join test server");
    }

    #[derive(Clone, Debug, Default)]
    struct CountingClient {
        chain_id_requests: Arc<AtomicUsize>,
        requests: Arc<StdMutex<Vec<String>>>,
    }

    #[async_trait]
    impl JsonRpcClient for CountingClient {
        type Error = HttpClientError;

        async fn request<T, R>(&self, method: &str, _params: T) -> Result<R, Self::Error>
        where
            T: Debug + Serialize + Send + Sync,
            R: DeserializeOwned,
        {
            self.requests
                .lock()
                .expect("request log")
                .push(method.to_owned());
            if method == "eth_call" {
                let encoded = ethers::abi::encode(&[ethers::abi::Token::Array(vec![
                    ethers::abi::Token::Array(vec![ethers::abi::Token::String(
                        "test-location".to_owned(),
                    )]),
                ])]);
                return serde_json::from_value(serde_json::json!(ethers::types::Bytes::from(
                    encoded
                )))
                .map_err(|err| HttpClientError::SerdeJson {
                    err,
                    text: "announcement response".into(),
                });
            }
            let response = if method == "eth_chainId" {
                self.chain_id_requests.fetch_add(1, Ordering::Relaxed);
                r#""0x1""#
            } else {
                "not valid json"
            };
            serde_json::from_str(response).map_err(|err| HttpClientError::SerdeJson {
                err,
                text: response.to_owned(),
            })
        }
    }

    struct SenderBuilder;

    #[derive(Clone, Debug, Default)]
    struct SuccessfulSendClient {
        nonce_requests: Arc<AtomicUsize>,
        raw_transactions: Arc<StdMutex<Vec<serde_json::Value>>>,
    }

    #[async_trait]
    impl JsonRpcClient for SuccessfulSendClient {
        type Error = HttpClientError;

        async fn request<T, R>(&self, method: &str, params: T) -> Result<R, Self::Error>
        where
            T: Debug + Serialize + Send + Sync,
            R: DeserializeOwned,
        {
            let response = match method {
                "eth_chainId" => r#""0x1""#.to_owned(),
                "eth_getTransactionCount" => {
                    self.nonce_requests.fetch_add(1, Ordering::Relaxed);
                    r#""0x7""#.to_owned()
                }
                "eth_sendRawTransaction" => {
                    let params =
                        serde_json::to_value(params).map_err(|err| HttpClientError::SerdeJson {
                            err,
                            text: "failed to serialize raw transaction parameters".to_owned(),
                        })?;
                    let send_index = {
                        let mut raw_transactions = self
                            .raw_transactions
                            .lock()
                            .expect("raw transaction mutex poisoned");
                        raw_transactions.push(params);
                        raw_transactions.len()
                    };
                    format!(r#""0x{send_index:064x}""#)
                }
                "eth_getBlockByNumber" | "eth_getTransactionReceipt" => "null".to_owned(),
                "eth_gasPrice" => r#""0x1""#.to_owned(),
                _ => "not valid json".to_owned(),
            };
            serde_json::from_str(&response).map_err(|err| HttpClientError::SerdeJson {
                err,
                text: response,
            })
        }
    }

    #[derive(Clone, Debug)]
    struct AlwaysBump;

    impl GasEscalator for AlwaysBump {
        fn get_gas_price(&self, initial_price: U256, _time_elapsed: u64) -> U256 {
            initial_price.saturating_add(U256::one())
        }
    }

    fn decode_raw_transaction(value: &serde_json::Value) -> TypedTransaction {
        let raw: ethers::types::Bytes =
            serde_json::from_value(value[0].clone()).expect("raw transaction is bytes");
        TypedTransaction::decode_signed(&ethers::utils::rlp::Rlp::new(raw.as_ref()))
            .expect("raw transaction decodes")
            .0
    }

    #[async_trait]
    impl BuildableWithProvider for SenderBuilder {
        type Output = Option<Address>;
        const NEEDS_SIGNER: bool = true;
        const SIGNER_REQUIREMENT: SignerRequirement = SignerRequirement::Sender;

        async fn build_with_provider<M>(
            &self,
            provider: M,
            _conn: &ConnectionConf,
            _locator: &ContractLocator,
        ) -> Self::Output
        where
            M: Middleware + 'static,
        {
            provider.default_sender()
        }
    }

    struct SignerBuilder;

    #[async_trait]
    impl BuildableWithProvider for SignerBuilder {
        type Output = Option<Address>;
        const NEEDS_SIGNER: bool = true;

        async fn build_with_provider<M>(
            &self,
            provider: M,
            _conn: &ConnectionConf,
            _locator: &ContractLocator,
        ) -> Self::Output
        where
            M: Middleware + 'static,
        {
            provider.default_sender()
        }
    }

    #[derive(Clone, Debug, Default)]
    struct FailingSendClient {
        nonce_requests: Arc<AtomicUsize>,
        raw_transactions: Arc<StdMutex<Vec<serde_json::Value>>>,
    }

    #[async_trait]
    impl JsonRpcClient for FailingSendClient {
        type Error = HttpClientError;

        async fn request<T, R>(&self, method: &str, params: T) -> Result<R, Self::Error>
        where
            T: Debug + Serialize + Send + Sync,
            R: DeserializeOwned,
        {
            let response = match method {
                "eth_chainId" => r#""0x1""#,
                "eth_getTransactionCount" => {
                    self.nonce_requests.fetch_add(1, Ordering::Relaxed);
                    r#""0x7""#
                }
                "eth_sendRawTransaction" => {
                    let params =
                        serde_json::to_value(params).map_err(|err| HttpClientError::SerdeJson {
                            err,
                            text: "failed to serialize raw transaction parameters".to_owned(),
                        })?;
                    self.raw_transactions
                        .lock()
                        .expect("raw transaction mutex poisoned")
                        .push(params);
                    "initial send failed"
                }
                _ => "not valid json",
            };
            serde_json::from_str(response).map_err(|err| HttpClientError::SerdeJson {
                err,
                text: response.to_owned(),
            })
        }
    }

    fn test_signer() -> Result<Signers, ethers::core::k256::elliptic_curve::Error> {
        ethers::core::k256::SecretKey::from_be_bytes(&[1_u8; 32])
            .map(LocalWallet::from)
            .map(Signers::Local)
    }

    fn test_locator() -> (HyperlaneDomain, hyperlane_core::H256) {
        (
            HyperlaneDomain::Known(KnownHyperlaneDomain::Ethereum),
            hyperlane_core::H256::zero(),
        )
    }

    #[tokio::test]
    async fn sender_requirement_sets_default_sender_without_chain_id_request(
    ) -> Result<(), Box<dyn std::error::Error>> {
        assert_eq!(
            crate::InterchainSecurityModuleBuilder::SIGNER_REQUIREMENT,
            SignerRequirement::Sender
        );
        let client = CountingClient::default();
        let signer = test_signer()?;
        let expected_sender = signer.address();
        let (domain, address) = test_locator();
        let locator = ContractLocator {
            domain: &domain,
            address,
        };

        let sender = SenderBuilder
            .build(
                client.clone(),
                &ConnectionConf::default(),
                &locator,
                Some(signer),
            )
            .await?;

        assert_eq!(sender, Some(expected_sender));
        assert_eq!(client.chain_id_requests.load(Ordering::Relaxed), 0);
        Ok(())
    }

    #[tokio::test(start_paused = true)]
    async fn announcement_reader_does_not_start_background_rpc_polling(
    ) -> Result<(), Box<dyn std::error::Error>> {
        let client = CountingClient::default();
        let (domain, address) = test_locator();
        let locator = ContractLocator {
            domain: &domain,
            address,
        };
        let reader = crate::ValidatorAnnounceReaderBuilder {}
            .build(
                client.clone(),
                &ConnectionConf::default(),
                &locator,
                Some(test_signer()?),
            )
            .await?;
        assert!(client.requests.lock().expect("requests").is_empty());
        let locations = reader.get_announced_storage_locations(&[address]).await?;
        assert_eq!(locations, vec![vec!["test-location".to_owned()]]);
        for _ in 0..5 {
            tokio::time::advance(Duration::from_secs(12)).await;
            tokio::task::yield_now().await;
        }
        assert_eq!(*client.requests.lock().expect("requests"), vec!["eth_call"]);
        drop(reader);
        tokio::time::advance(Duration::from_secs(60)).await;
        tokio::task::yield_now().await;
        assert_eq!(*client.requests.lock().expect("requests"), vec!["eth_call"]);
        Ok(())
    }

    #[tokio::test]
    async fn legacy_needs_signer_flag_fetches_chain_id() -> Result<(), Box<dyn std::error::Error>> {
        let client = CountingClient::default();
        let signer = test_signer()?;
        let expected_sender = signer.address();
        let (domain, address) = test_locator();
        let locator = ContractLocator {
            domain: &domain,
            address,
        };

        let sender = SignerBuilder
            .build(
                client.clone(),
                &ConnectionConf::default(),
                &locator,
                Some(signer),
            )
            .await?;

        assert_eq!(sender, Some(expected_sender));
        assert_eq!(client.chain_id_requests.load(Ordering::Relaxed), 1);
        Ok(())
    }

    #[tokio::test]
    async fn retries_without_nonce_manager_reuse_pending_nonce_after_initial_send_failure(
    ) -> Result<(), Box<dyn std::error::Error>> {
        let client = FailingSendClient::default();
        let signer = test_signer()?;
        let provider = Provider::new(client.clone());
        let signing_provider = wrap_with_signer(provider, signer).await?;
        let gas_escalator_provider =
            wrap_with_gas_escalator(signing_provider, InitialSendFailurePolicy::Drop);
        let domain = HyperlaneDomain::Known(KnownHyperlaneDomain::Ethereum);
        let provider = wrap_with_gas_oracle(gas_escalator_provider, &domain)?;
        let tx = TransactionRequest::new()
            .to(Address::zero())
            .gas(21_000_u64)
            .gas_price(1_u64)
            .value(1_u64);

        assert!(provider.send_transaction(tx.clone(), None).await.is_err());
        assert!(provider.send_transaction(tx, None).await.is_err());

        assert_eq!(client.nonce_requests.load(Ordering::Relaxed), 2);
        let raw_transactions = client
            .raw_transactions
            .lock()
            .expect("raw transaction mutex poisoned");
        assert_eq!(raw_transactions.len(), 2);
        assert_eq!(raw_transactions[0], raw_transactions[1]);
        Ok(())
    }

    #[tokio::test]
    async fn successful_broadcast_and_gas_escalation_reuse_explicit_nonce(
    ) -> Result<(), Box<dyn std::error::Error>> {
        let client = SuccessfulSendClient::default();
        let signer = test_signer()?;
        let provider = Provider::new(client.clone());
        let signing_provider = wrap_with_signer(provider, signer).await?;
        let provider = GasEscalatorMiddleware::new_with_initial_send_failure_policy(
            signing_provider,
            AlwaysBump,
            Frequency::Duration(1),
            InitialSendFailurePolicy::Drop,
        );
        let mut tx: TypedTransaction = TransactionRequest::new()
            .to(Address::zero())
            .gas(21_000_u64)
            .gas_price(1_u64)
            .value(1_u64)
            .into();
        fill_tx_nonce(&mut tx, &provider).await?;

        let _pending = provider.send_transaction(tx, None).await?;
        tokio::time::timeout(Duration::from_secs(1), async {
            loop {
                if client
                    .raw_transactions
                    .lock()
                    .expect("raw transaction mutex poisoned")
                    .len()
                    >= 2
                {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await?;

        assert_eq!(client.nonce_requests.load(Ordering::Relaxed), 1);
        let raw_transactions = client
            .raw_transactions
            .lock()
            .expect("raw transaction mutex poisoned");
        let initial = decode_raw_transaction(&raw_transactions[0]);
        let replacement = decode_raw_transaction(&raw_transactions[1]);
        assert_eq!(initial.nonce(), Some(&U256::from(7_u64)));
        assert_eq!(replacement.nonce(), initial.nonce());
        assert!(replacement.gas_price() > initial.gas_price());
        Ok(())
    }

    #[derive(Clone, Copy)]
    enum MockRpc {
        /// `module_type` (eth_call) returns 5 (message ID multisig).
        Healthy,
        /// Every request gets HTTP 503.
        Unavailable,
        /// Every request reverts, like `getOffchainVerifyInfo` does by design.
        Reverts,
    }

    /// Serves JSON-RPC over HTTP, one request per connection, and counts requests.
    async fn spawn_rpc(mode: MockRpc) -> (Url, Arc<AtomicUsize>) {
        let listener = TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind test server");
        let url = Url::parse(&format!(
            "http://{}",
            listener.local_addr().expect("read test server address")
        ))
        .expect("parse test URL");
        let hits = Arc::new(AtomicUsize::new(0));
        let counter = hits.clone();
        tokio::spawn(async move {
            loop {
                let Ok((stream, _)) = listener.accept().await else {
                    return;
                };
                let mut stream = BufReader::new(stream);
                let mut line = String::new();
                let mut content_length = 0;
                loop {
                    line.clear();
                    if stream.read_line(&mut line).await.unwrap_or(0) == 0 || line == "\r\n" {
                        break;
                    }
                    if let Some((name, value)) = line.split_once(':') {
                        if name.eq_ignore_ascii_case("content-length") {
                            content_length = value.trim().parse().unwrap_or(0);
                        }
                    }
                }
                let mut body = vec![0; content_length];
                if stream.read_exact(&mut body).await.is_err() {
                    continue;
                }
                counter.fetch_add(1, Ordering::SeqCst);
                let request: serde_json::Value =
                    serde_json::from_slice(&body).expect("decode RPC request");
                let body = match mode {
                    MockRpc::Healthy => serde_json::json!({
                        "jsonrpc": "2.0",
                        "id": request["id"],
                        "result": format!("0x{:064x}", 5),
                    }),
                    MockRpc::Reverts => serde_json::json!({
                        "jsonrpc": "2.0",
                        "id": request["id"],
                        "error": { "code": 3, "message": "execution reverted", "data": "0x" },
                    }),
                    MockRpc::Unavailable => {
                        let _ = stream
                            .write_all(
                                b"HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                            )
                            .await;
                        continue;
                    }
                }
                .to_string();
                let response = format!(
                    "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = stream.write_all(response.as_bytes()).await;
            }
        });
        (url, hits)
    }

    /// ISM handles are built per message. A failing primary must be demoted once
    /// for the destination, not retried first by every new handle.
    #[tokio::test]
    async fn ism_handles_share_fallback_priorities() {
        let (primary, primary_hits) = spawn_rpc(MockRpc::Unavailable).await;
        let (secondary, secondary_hits) = spawn_rpc(MockRpc::Healthy).await;
        let conn = ConnectionConf {
            rpc_connection: RpcConnectionConf::HttpFallback {
                urls: redact::Secret::new(vec![primary, secondary]),
            },
            ..Default::default()
        };
        let (domain, address) = test_locator();
        let locator = ContractLocator::new(&domain, address);

        const HANDLES: usize = 30;
        for _ in 0..HANDLES {
            let ism = crate::InterchainSecurityModuleBuilder {}
                .build_with_connection_conf(&conn, &locator, None, None, None)
                .await
                .expect("build ISM");
            assert_eq!(
                ism.module_type().await.expect("read module type"),
                hyperlane_core::ModuleType::MessageIdMultisig
            );
        }

        assert_eq!(secondary_hits.load(Ordering::SeqCst), HANDLES);
        // Demoted once, after `FallbackProvider`'s 10-failure threshold. Each handle
        // built its own client before, so every one of them hit the primary first.
        assert_eq!(primary_hits.load(Ordering::SeqCst), 10);
    }

    /// Reverts mean the provider answered. A destination-wide client must not
    /// demote a healthy primary because CCIP-read ISMs revert by design.
    #[tokio::test]
    async fn reverts_do_not_demote_shared_primary() {
        let (primary, primary_hits) = spawn_rpc(MockRpc::Reverts).await;
        let (secondary, secondary_hits) = spawn_rpc(MockRpc::Healthy).await;
        let conn = ConnectionConf {
            rpc_connection: RpcConnectionConf::HttpFallback {
                urls: redact::Secret::new(vec![primary, secondary]),
            },
            ..Default::default()
        };
        let (domain, address) = test_locator();
        let locator = ContractLocator::new(&domain, address);

        const HANDLES: usize = 30;
        for _ in 0..HANDLES {
            let ism = crate::InterchainSecurityModuleBuilder {}
                .build_with_connection_conf(&conn, &locator, None, None, None)
                .await
                .expect("build ISM");
            assert!(ism.module_type().await.is_err());
        }

        assert_eq!(primary_hits.load(Ordering::SeqCst), HANDLES);
        assert_eq!(secondary_hits.load(Ordering::SeqCst), 0);
    }
}
