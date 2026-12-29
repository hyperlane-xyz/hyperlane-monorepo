---
'@hyperlane-xyz/radix-sdk': major
---

The Radix artifact writers' `update()` returned `TransactionWithMetadata<RadixSDKTransaction>[]` instead of annotated transactions. Each entry carried the chain name, the account expected to sign it and the annotation, which no longer lived on the transaction itself. The `RadixTransactionWithMetadata` type alias for `TransactionWithMetadata<RadixSDKTransaction>` was exported from the package root and `/runtime` entrypoints.
