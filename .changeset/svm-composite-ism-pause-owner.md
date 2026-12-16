---
'@hyperlane-xyz/sealevel-sdk': patch
---

Composite ISM pause and unpause transactions were built for the current on-chain owner instead of the deploy signer. The owner account of the Pause and Unpause instructions and the transaction fee payer were set to the owner read from chain, so an ISM owned by another key or a multisig could be paused and unpaused by that owner.
