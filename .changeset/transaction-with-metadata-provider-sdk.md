---
'@hyperlane-xyz/provider-sdk': major
---

Update transactions were returned and submitted as `TransactionWithMetadata` entries instead of `AnnotatedTx`. `ArtifactWriter.update()` and `HypModule.update()` returned `Promise<TransactionWithMetadata[]>`, and `ITransactionSubmitter.submit()` took `TransactionWithMetadata[]`. `AltVMJsonRpcSubmitter` and `AltVMImpersonatedSubmitter` sent each entry's `transaction` and logged its `annotation`.

The `assertTransactionMetadata` test helper was added next to `MockProvider` and `MockSigner` to check an entry's `chain` and `sender` and that its `transaction` carries no `annotation`.
