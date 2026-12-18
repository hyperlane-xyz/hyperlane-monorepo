---
'@hyperlane-xyz/sealevel-sdk': minor
---

The sealevel-sdk `testing` subpath gained `buildMailboxProcessInstruction`, which built a mailbox `InboxProcess` instruction for an inbound message by resolving the recipient's ISM, ISM verify accounts and handle accounts through simulation as the relayer does, and `simulateInstructionsWithLogs`, which simulated instructions without signature verification and returned the raw error and program logs. `deriveSyntheticMintPda`, `fetchCompositeIsmStorageAccount` and `getUpdateCompositeIsmConfigInstruction` were added to the sealevel-sdk root exports.
