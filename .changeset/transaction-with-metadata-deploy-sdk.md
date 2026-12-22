---
'@hyperlane-xyz/deploy-sdk': major
---

The writers returned `TransactionWithMetadata` entries instead of `AnnotatedTx`: `update()` on `HookWriter`, `IsmWriter`, `FeeWriter`, `WarpTokenWriter` and `CoreWriter`, and the `transactions` returned by `HookWriter.deployOrUpdate()`. `AltVMFileSubmitter.submit()` took `TransactionWithMetadata[]` and wrote each entry as `{ chain, sender, annotation, transaction }`, where `transaction` was the signer's printable form and `sender` and `annotation` were omitted when unset.
