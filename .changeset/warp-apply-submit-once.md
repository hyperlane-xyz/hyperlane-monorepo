---
'@hyperlane-xyz/cli': patch
---

The `warp apply` chain-level retry, which re-ran a chain's whole submission after any failure and could resend transactions that had already been broadcast, was removed. Each chain's main, fee and ownership batches were submitted once; only building the main and fee submitters was retried (up to 5 attempts), and a fee submitter that still failed to build was reported as a fee warning; transactions already broadcast by a failed JSON-RPC batch were written to a partial receipts file.
