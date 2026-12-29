---
'@hyperlane-xyz/radix-sdk': major
---

Radix artifact managers took a `chainConfig` object as their first constructor parameter, holding the chain name and the chain-scoped data that used to be loose parameters. The gateway and base clients followed it:

- `RadixIsmArtifactManager` and `RadixWarpArtifactManager` took `({ chainName }, gateway, base)`.
- `RadixHookArtifactManager` took `({ chainName, nativeTokenDenom, addresses: { mailbox } }, gateway, base)`. The trailing `mailboxAddress` and `nativeTokenDenom` parameters were removed.
- `RadixMailboxArtifactManager` took `({ chainName, domainId }, gateway, base)`. The trailing `domainId` parameter was removed.
