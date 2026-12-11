---
'@hyperlane-xyz/sdk': patch
---

Core updates read the on-chain config before deploying QuotedCalls, so a failed read no longer leaves a QuotedCalls deployment without update transactions.
