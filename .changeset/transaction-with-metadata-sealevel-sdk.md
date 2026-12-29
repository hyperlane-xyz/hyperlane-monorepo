---
'@hyperlane-xyz/sealevel-sdk': major
---

The Sealevel artifact writers' `update()` returned `TransactionWithMetadata<SvmTransaction>[]` instead of annotated transactions. Each entry carried the chain name, the account expected to sign it (the owner, or the upgrade authority for program upgrades) and the annotation, which no longer lived on the transaction itself. `parseSvmForkConfig` accepted transaction files and inline transactions made of printable transactions, of transactions with metadata, or of both. The `SealevelTransactionWithMetadata` type alias for `TransactionWithMetadata<SvmTransaction>` was exported from the package root.
