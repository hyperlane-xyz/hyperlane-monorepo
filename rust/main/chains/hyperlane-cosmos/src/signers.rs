use cosmrs::crypto::{secp256k1::SigningKey, PublicKey};
use hyperlane_core::{AccountAddressType, ChainResult, H256};
use redact::Secret;

use crate::{CosmosAddress, HyperlaneCosmosError};

/// The eth_secp256k1 public key type URLs the provider can both sign with
/// (`ethSecp256k1PubKeyTypeUrl`) and read back from indexed transactions. All
/// share the cosmos secp256k1 `PubKey` layout (`bytes key = 1`).
pub const ETH_SECP256K1_PUB_KEY_TYPE_URLS: [&str; 3] = [
    // cosmos/evm
    "/cosmos.evm.crypto.v1.ethsecp256k1.PubKey",
    // ethermint and its descendants
    "/ethermint.crypto.v1.ethsecp256k1.PubKey",
    "/injective.crypto.v1beta1.ethsecp256k1.PubKey",
];

/// Whether `type_url` is one of [`ETH_SECP256K1_PUB_KEY_TYPE_URLS`].
pub fn is_eth_secp256k1_type_url(type_url: &str) -> bool {
    ETH_SECP256K1_PUB_KEY_TYPE_URLS.contains(&type_url)
}

#[derive(Clone, Debug)]
/// Signer for cosmos chain
pub struct Signer {
    /// public key
    pub public_key: PublicKey,
    /// cosmos address
    pub address: CosmosAddress,
    /// precomputed address, because computing it is a fallible operation
    /// and we want to avoid returning `Result`
    pub address_string: String,
    /// address prefix
    pub prefix: String,
    /// private key
    private_key: Secret<Vec<u8>>,
}

impl Signer {
    /// create new signer
    ///
    /// # Arguments
    /// * `private_key` - private key for signer
    /// * `prefix` - prefix for signer address
    /// * `account_address_type` - the type of account address used for signer
    pub fn new(
        private_key: Vec<u8>,
        prefix: String,
        account_address_type: &AccountAddressType,
    ) -> ChainResult<Self> {
        let address = CosmosAddress::from_privkey(&private_key, &prefix, account_address_type)?;
        let address_string = address.address();
        let signing_key = Self::build_signing_key(&private_key)?;
        let public_key = signing_key.public_key();
        Ok(Self {
            public_key,
            private_key: Secret::new(private_key),
            address,
            address_string,
            prefix,
        })
    }

    /// Build a SigningKey from a private key. This cannot be
    /// precompiled and stored in `Signer`, because `SigningKey` is not `Sync`.
    pub fn signing_key(&self) -> ChainResult<SigningKey> {
        Self::build_signing_key(self.private_key.expose_secret())
    }

    fn build_signing_key(private_key: &Vec<u8>) -> ChainResult<SigningKey> {
        Ok(SigningKey::from_slice(private_key.as_slice())
            .map_err(Box::new)
            .map_err(Into::<HyperlaneCosmosError>::into)?)
    }

    /// gets digest of the cosmos account
    pub fn address_h256(&self) -> H256 {
        self.address.digest()
    }

    /// Sign a 32-byte prehash the way eth_secp256k1 verifiers (cosmos/evm,
    /// go-ethereum) expect: a 64-byte R||S with S in the lower half of the
    /// curve order. No recovery id: those verifiers reject 65 bytes or
    /// ignore the 65th.
    pub fn sign_eth_prehash(&self, digest: &[u8; 32]) -> ChainResult<[u8; 64]> {
        use k256::ecdsa::signature::hazmat::PrehashSigner;

        let key = k256::ecdsa::SigningKey::from_slice(self.private_key.expose_secret())
            .map_err(|e| HyperlaneCosmosError::SignerInfoError(e.to_string()))?;
        let signature: k256::ecdsa::Signature = key
            .sign_prehash(digest)
            .map_err(|e| HyperlaneCosmosError::SignerInfoError(e.to_string()))?;
        let signature = signature.normalize_s().unwrap_or(signature);
        Ok(signature.to_bytes().into())
    }
}

#[cfg(test)]
mod tests {
    use hyperlane_core::AccountAddressType;

    use super::Signer;

    #[test]
    fn debug_redacts_private_key() {
        let private_key = vec![0xde, 0xad, 0xbe, 0xef].repeat(8);
        let signer = Signer::new(
            private_key,
            "neutron".to_owned(),
            &AccountAddressType::Bitcoin,
        )
        .unwrap();
        let debug = format!("{signer:?}");
        assert!(!debug.contains("222, 173, 190, 239"), "key leaked: {debug}");
        assert!(debug.contains("[REDACTED"));
    }
}
