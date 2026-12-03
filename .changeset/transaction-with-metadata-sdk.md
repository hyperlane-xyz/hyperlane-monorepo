---
'@hyperlane-xyz/sdk': major
---

EVM modules and submitters exchanged update transactions as `EV5TransactionWithMetadata` entries, which carried the chain name, the account expected to send the transaction and the annotation, instead of `AnnotatedEV5Transaction`. The `EV5TransactionWithMetadata` and `ProtocolTransactionWithMetadata` types were added.

- `update()` on `HyperlaneModule` and its EVM implementations (`EvmCoreModule`, `EvmIcaModule`, `EvmHookModule`, `EvmIsmModule`, `EvmTokenFeeModule`, `EvmWarpModule`, `EvmXERC20Module`, `EvmWormholeHookIsmModule`, `EvmLayerZeroV2HookIsmModule`) returned `EV5TransactionWithMetadata[]`. `EvmIcaModule` remote enrollments targeted the remote chain.
- `EvmWarpModule.updatePhases()`, `EvmWarpModule.updateSplit()` and the `EvmWarpModule` `create*Txs` methods returned the new type, as did every field of `WarpUpdatePhases` and `WarpUpdateResult`. `EvmWormholeHookIsmModule.reconcileMesh()` and `EvmLayerZeroV2HookIsmModule.reconcileMesh()` returned transactions of the new type, and `enrollCrossChainRouters` returned `ChainMap<ProtocolTransactionWithMetadata<ProtocolType>[]>`.
- `getEvmHookUpdateTransactions` (`@hyperlane-xyz/sdk/hook/updates`) required a `clientContractOwner` parameter.
- `TxSubmitterInterface.submit()` and `TxSubmitterBuilder.submit()` took `ProtocolTransactionWithMetadata[]`. The EVM submitters sent each entry's `transaction` and logged its `annotation`. `EvmIcaTxSubmitter` wrapped calls into a transaction whose sender was the ICA owner, the timelock submitter left the sender unset, and `EV5AccessManagerSubmitter` used the configured caller.
