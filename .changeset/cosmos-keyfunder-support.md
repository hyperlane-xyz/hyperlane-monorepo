---
'@hyperlane-xyz/cosmos-sdk': patch
'@hyperlane-xyz/keyfunder': minor
'@hyperlane-xyz/sdk': minor
---

Added `Cosmos` and `CosmosNative` chain support to `@hyperlane-xyz/keyfunder` and `KeyFunderHelmManager`, including Bech32 and per-chain role address validation, native token balance funding and excess sweeping via CosmJS, CosmosNative (`MsgClaim`) and CosmWasm IGP fee claiming, `getClaimIgpTx` in `@hyperlane-xyz/cosmos-sdk`, and per-chain `HYP_KEY_<CHAIN>` ExternalSecret support in the `key-funder` Helm chart.
