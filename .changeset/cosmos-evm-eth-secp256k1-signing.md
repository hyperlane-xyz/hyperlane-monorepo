---
'@hyperlane-xyz/sdk': minor
---

Added the optional `ethSecp256k1PubKeyTypeUrl` to the agent chain metadata for Cosmos chains. Chains built on cosmos/evm accept only eth_secp256k1 transaction signers; setting it makes the agents send that public key type and sign keccak256(SignDoc).
