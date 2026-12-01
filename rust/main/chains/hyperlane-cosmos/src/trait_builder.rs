use std::str::FromStr;

use cometbft_rpc::client::CompatMode;
use derive_new::new;
use url::Url;

use hyperlane_core::{
    config::OpSubmissionConfig, ChainCommunicationError, FixedPointNumber, NativeToken,
};
use redact::Secret;

/// Cosmos connection configuration
#[derive(Clone, Debug)]
pub struct ConnectionConf {
    /// The GRPC urls to connect to
    pub grpc_urls: Secret<Vec<Url>>,
    /// The RPC url to connect to
    rpc_urls: Secret<Vec<Url>>,
    /// The chain ID
    chain_id: String,
    /// The human readable address prefix for the chains using bech32.
    bech32_prefix: String,
    /// Canonical Assets Denom
    canonical_asset: String,
    /// The gas price set by the cosmos-sdk validator. Note that this represents the
    /// minimum price set by the validator.
    /// More details here: https://docs.cosmos.network/main/learn/beginner/gas-fees#antehandler
    gas_price: RawCosmosAmount,
    /// The number of bytes used to represent a contract address.
    /// Cosmos address lengths are sometimes less than 32 bytes, so this helps to serialize it in
    /// bech32 with the appropriate length.
    contract_address_bytes: usize,
    /// Operation batching configuration
    pub op_submission_config: OpSubmissionConfig,
    /// Native Token
    native_token: NativeToken,
    /// Gas Multiplier
    gas_multiplier: f64,
    /// RPC Compatibility Mode
    /// This is useful to support different tendermin/cometbft spec versions
    pub compat_mode: CompatMode,
    /// Set for chains built on cosmos/evm (and ethermint descendants), whose
    /// ante handler accepts only eth_secp256k1 signers: the signer public key
    /// is sent under this type URL and the SignDoc is signed as
    /// keccak256(SignDoc) with a 64-byte low-S signature. Unset keeps the
    /// standard cosmos secp256k1 / sha256 signing.
    eth_secp256k1_pub_key_type_url: Option<String>,
}

/// Untyped cosmos amount
#[derive(serde::Serialize, serde::Deserialize, new, Clone, Debug)]
pub struct RawCosmosAmount {
    /// Coin denom (e.g. `untrn`)
    pub denom: String,
    /// Amount in the given denom
    pub amount: String,
}

/// Typed cosmos amount
#[derive(Clone, Debug)]
pub struct CosmosAmount {
    /// Coin denom (e.g. `untrn`)
    pub denom: String,
    /// Amount in the given denom
    pub amount: FixedPointNumber,
}

impl TryFrom<RawCosmosAmount> for CosmosAmount {
    type Error = ChainCommunicationError;
    fn try_from(raw: RawCosmosAmount) -> Result<Self, ChainCommunicationError> {
        Ok(Self {
            denom: raw.denom,
            amount: FixedPointNumber::from_str(&raw.amount)?,
        })
    }
}

/// An error type when parsing a connection configuration.
#[derive(thiserror::Error, Debug)]
pub enum ConnectionConfError {
    /// Missing `rpc_url` for connection configuration
    #[error("Missing `rpc_url` for connection configuration")]
    MissingConnectionRpcUrl,
    /// Missing `grpc_url` for connection configuration
    #[error("Missing `grpc_url` for connection configuration")]
    MissingConnectionGrpcUrl,
    /// Missing `chainId` for connection configuration
    #[error("Missing `chainId` for connection configuration")]
    MissingChainId,
    /// Missing `prefix` for connection configuration
    #[error("Missing `prefix` for connection configuration")]
    MissingPrefix,
    /// Invalid `url` for connection configuration
    #[error("Invalid `url` for connection configuration ({1})")]
    InvalidConnectionUrl(Secret<String>, url::ParseError),
}

impl ConnectionConf {
    /// Get the GRPC url
    pub fn get_grpc_urls(&self) -> Vec<Url> {
        self.grpc_urls.expose_secret().clone()
    }

    /// Get the RPC urls
    pub fn get_rpc_urls(&self) -> Vec<Url> {
        self.rpc_urls.expose_secret().clone()
    }

    /// Get the chain ID
    pub fn get_chain_id(&self) -> String {
        self.chain_id.clone()
    }

    /// Get the bech32 prefix
    pub fn get_bech32_prefix(&self) -> String {
        self.bech32_prefix.clone()
    }

    /// Get the asset
    pub fn get_canonical_asset(&self) -> String {
        self.canonical_asset.clone()
    }

    /// Get the minimum gas price
    pub fn get_minimum_gas_price(&self) -> RawCosmosAmount {
        self.gas_price.clone()
    }

    /// Get the native token
    pub fn get_native_token(&self) -> &NativeToken {
        &self.native_token
    }

    /// Get the number of bytes used to represent a contract address
    pub fn get_contract_address_bytes(&self) -> usize {
        self.contract_address_bytes
    }

    /// Get the gas multiplier which might be different for each chain
    pub fn get_gas_multiplier(&self) -> f64 {
        self.gas_multiplier
    }

    /// The eth_secp256k1 public key type URL, when the chain requires
    /// cosmos/evm transaction signing
    pub fn get_eth_secp256k1_pub_key_type_url(&self) -> Option<&str> {
        self.eth_secp256k1_pub_key_type_url.as_deref()
    }

    /// Create a new connection configuration
    #[allow(clippy::too_many_arguments)]
    pub fn new(
        grpc_urls: Vec<Url>,
        rpc_urls: Vec<Url>,
        chain_id: String,
        bech32_prefix: String,
        canonical_asset: String,
        minimum_gas_price: RawCosmosAmount,
        contract_address_bytes: usize,
        op_submission_config: OpSubmissionConfig,
        native_token: NativeToken,
        gas_multiplier: f64,
        compat_mode: Option<&str>,
    ) -> Result<Self, String> {
        let compat_mode = compat_mode
            .map(|s| CompatMode::from_str(s).map_err(|e| e.to_string()))
            .transpose()?
            .unwrap_or_default();
        Ok(Self {
            grpc_urls: Secret::new(grpc_urls),
            rpc_urls: Secret::new(rpc_urls),
            chain_id,
            bech32_prefix,
            canonical_asset,
            gas_price: minimum_gas_price,
            contract_address_bytes,
            op_submission_config,
            native_token,
            gas_multiplier,
            compat_mode,
            eth_secp256k1_pub_key_type_url: None,
        })
    }

    /// Sign transactions the way cosmos/evm chains require; see
    /// `eth_secp256k1_pub_key_type_url`.
    pub fn with_eth_secp256k1_pub_key_type_url(mut self, type_url: Option<String>) -> Self {
        self.eth_secp256k1_pub_key_type_url = type_url;
        self
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn debug_omits_rpc_credentials() {
        let url = Url::parse(
            "http://private-user:private-password@localhost/private-path?key=private-query",
        )
        .expect("test URL");
        let conf = ConnectionConf::new(
            vec![url.clone()],
            vec![url],
            "test-chain".into(),
            "cosmos".into(),
            "utest".into(),
            RawCosmosAmount {
                denom: "utest".into(),
                amount: "0.1".into(),
            },
            32,
            Default::default(),
            Default::default(),
            1.0,
            None,
        )
        .expect("test connection");
        let debug = format!("{conf:?}");
        assert!(debug.contains("test-chain"));
        assert!(debug.contains("rpc_urls: [REDACTED"));
        assert!(debug.contains("grpc_urls: [REDACTED"));
        assert!(debug.contains("gas_price:"));
        assert!(debug.contains("gas_multiplier: 1.0"));
        assert!(debug.contains("bech32_prefix: \"cosmos\""));
        assert!(debug.contains("compat_mode:"));
        assert!(!debug.contains("private-"));
    }
}
