---
'@hyperlane-xyz/sealevel-sdk': minor
---

The sealevel-sdk `testing` subpath gained `buildMailboxProcessInstruction`, which built a mailbox `InboxProcess` instruction for an inbound message by resolving the recipient's ISM, ISM verify accounts and handle accounts through simulation as a payer-only relayer does (ISMs that require a separate relayer identity signer were not supported), and `simulateInstructionsWithLogs`, which simulated instructions without signature verification and returned the transaction error, with its integers normalized to numbers, and the program logs. `deriveSyntheticMintPda`, `fetchCompositeIsmStorageAccount` and `getUpdateCompositeIsmConfigInstruction` were added to the sealevel-sdk root exports. A failed `simulateInstructionForReturnData` simulation previously threw a BigInt serialization `TypeError` and now reports the program error as JSON.
