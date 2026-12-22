---
'@hyperlane-xyz/starknet-sdk': major
---

The Starknet artifact writers' `update()` returned `TransactionWithMetadata[]` instead of annotated transactions. Each entry carried the chain name, the account expected to sign it and the annotation, which no longer lived on the transaction itself. The annotation-free `StarknetTransaction` type and the `StarknetTransactionWithMetadata` alias for `TransactionWithMetadata<StarknetTransaction>` were exported from the package root.
