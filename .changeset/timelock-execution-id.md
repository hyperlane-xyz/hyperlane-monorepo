---
'@hyperlane-xyz/sdk': patch
---

Fixed timelock execution calldata for single calls. The reader now distinguishes single schedules from one-call batches by checking the operation ID and rejects inconsistent event data.
