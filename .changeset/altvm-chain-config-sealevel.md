---
'@hyperlane-xyz/sealevel-sdk': major
---

Sealevel artifact managers and the writers that emit update transactions took a `chainConfig` object as their first constructor parameter. It carried the chain name and the chain-scoped data that used to be loose parameters, and the RPC client and signer followed it:

- `SealevelIsmArtifactManager(chainConfig, rpc)`: `chainConfig` held `chainName` and the optional `knownDomainIds`.
- `SealevelHookArtifactManager(chainConfig, rpc)`: `chainConfig` held `chainName`, `domainId`, the optional `salt` and `addresses.mailbox`.
- `SealevelMailboxArtifactManager(chainConfig, rpc)`: `chainConfig` held `chainName` and `domainId`.
- `SvmWarpArtifactManager(chainConfig, rpc)`: `chainConfig` held `chainName` and the optional `ataPayerFundingAmount` and `feeSalt`.
- `SvmFeeArtifactManager(chainConfig, rpc, context)`: `chainConfig` held `chainName`, `domainId` and `salt`.
- `SealevelRoutingMessageIdMultisigIsmWriter(chainConfig, rpc, signer)`: `chainConfig` held `chainName`, `program` and `knownDomainIds`, typed by the new `SealevelIsmWriterChainConfig` export. The `SealevelRoutingMessageIdMultisigIsmWriterConfig` export was removed. `SealevelRoutingMessageIdMultisigIsmReader` accepted any `readonly number[]` of known domain ids instead of a non-empty array.
- `SealevelIgpHookWriter(chainConfig, rpc, signer)`: the IGP writer config gained `chainName` and `salt`.
- `SealevelMailboxWriter(chainConfig, rpc, signer)` and `SvmCrossCollateralTokenWriter(chainConfig, rpc, signer)`: the mailbox and warp token writer configs gained `chainName`. The `SealevelMailboxConfig` type was renamed to `SealevelMailboxWriterChainConfig`.
- `SealevelAddressLookupTableWriter(chainConfig, rpc, signer)`: `chainConfig` held `chainName`.
