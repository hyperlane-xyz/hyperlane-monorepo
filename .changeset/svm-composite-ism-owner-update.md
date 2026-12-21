---
'@hyperlane-xyz/sealevel-sdk': patch
---

Composite ISM update transactions were built for the current on-chain owner instead of the deploy signer. The owner account of every UpdateConfig, SetDomainIsm, RemoveDomainIsm and TransferOwnership instruction, the size-chunking fee payer and each transaction's fee payer were set to the owner read from chain, so an ISM owned by another key or a multisig could be updated by that owner.
