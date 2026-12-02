---
'@hyperlane-xyz/cosmos-sdk': major
---

Cosmos artifact managers and the writers that emit update transactions took a `chainConfig` object as their first constructor parameter, holding the chain name and the chain-scoped data that used to be loose parameters:

- `CosmosIsmArtifactManager` and `CosmosWarpArtifactManager` took `{ chainName, rpcUrls }` instead of `rpcUrls`.
- `CosmosHookArtifactManager` took `{ chainName, rpcUrls, nativeTokenDenom, addresses: { mailbox } }`. The mailbox address moved from `mailboxAddress` to `addresses.mailbox`.
- `CosmosMailboxArtifactManager` took `{ chainName, rpcUrls, domainId }`.
- `CosmosIgpHookWriter(chainConfig, query, signer)`: `chainConfig` held `chainName` and `nativeTokenDenom`, which replaced the trailing `denom` parameter.
- `CosmosMailboxWriter(chainConfig, query, signer)`: `chainConfig` held `chainName` and `domainId`, which replaced the trailing `domainId` parameter.
- `CosmosCollateralTokenWriter`, `CosmosSyntheticTokenWriter` and the routing ISM writer took `{ chainName }` before the query client and signer.
