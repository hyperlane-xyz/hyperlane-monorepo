---
'@hyperlane-xyz/aleo-sdk': major
---

The Aleo artifact writers' `update()` returned `TransactionWithMetadata<AleoTransaction>[]` instead of annotated transactions. Each entry carried the chain name, the account expected to sign it and the annotation, which no longer lived on the transaction itself. The `AleoTransactionWithMetadata` type alias for `TransactionWithMetadata<AleoTransaction>` was exported from the package root and `/runtime` entrypoints.
