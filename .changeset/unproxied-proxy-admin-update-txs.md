---
'@hyperlane-xyz/sdk': patch
---

`EvmWarpModule` and `EvmCoreModule` updates no longer build ProxyAdmin transactions for a contract whose on-chain config has no ProxyAdmin address. Previously, when the expected ProxyAdmin owner differed from the resolved current owner, a `transferOwnership` transaction with an undefined `to` address was built for an unproxied warp route.
