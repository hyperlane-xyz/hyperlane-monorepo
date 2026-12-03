---
'@hyperlane-xyz/cosmos-sdk': major
---

The Cosmos artifact writers' `update()` returned `TransactionWithMetadata<EncodeObject>[]` instead of annotated transactions. Each entry carried the chain name, the account expected to sign it and the annotation, which no longer lived on the transaction itself. The `CosmosTransactionWithMetadata` type alias for `TransactionWithMetadata<EncodeObject>` was exported from the package root.
