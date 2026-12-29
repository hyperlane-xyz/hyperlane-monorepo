---
'@hyperlane-xyz/cli': minor
---

The `file` submitter wrote each transaction as `{ chain, sender, annotation, transaction }`, omitting `sender` and `annotation` when unset. `hyperlane submit`, including `--signer-config`, accepted transaction files made of raw transactions, of transactions with metadata, or of both, and grouped them by chain name. The Sealevel fork config used by the fork command accepted the new format too, both for inline transactions and for `path` files.
