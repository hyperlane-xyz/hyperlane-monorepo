---
'@hyperlane-xyz/aleo-sdk': major
---

Aleo artifact managers and the writers that emit update transactions took a `chainConfig` object as their first constructor parameter, holding the chain name and the chain-scoped data that used to be loose parameters. The Aleo network client and signer followed it:

- `AleoIsmArtifactManager` took `({ chainName }, aleoClient)`.
- `AleoHookArtifactManager` took `({ chainName, addresses: { mailbox } }, aleoClient)`. The trailing optional mailbox address parameter was removed.
- `AleoWarpArtifactManager` took `({ chainName, onChainArtifactManagers }, aleoClient)`. The on-chain ISM and hook manager addresses moved into `chainConfig.onChainArtifactManagers`.
- `AleoMailboxArtifactManager` took `({ chainName, domainId, aleoNetworkId }, aleoClient)`.
- `AleoIgpHookWriter(chainConfig, aleoClient, signer)`: `chainConfig` held `chainName` and `addresses.mailbox`, which replaced the trailing mailbox address parameter.
- `AleoMailboxWriter(chainConfig, aleoClient, signer)`: `chainConfig` gained `chainName`.
