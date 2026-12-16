---
'@hyperlane-xyz/provider-sdk': major
'@hyperlane-xyz/deploy-sdk': major
'@hyperlane-xyz/sealevel-sdk': minor
'@hyperlane-xyz/cosmos-sdk': minor
'@hyperlane-xyz/radix-sdk': minor
'@hyperlane-xyz/aleo-sdk': minor
'@hyperlane-xyz/starknet-sdk': minor
'@hyperlane-xyz/tron-sdk': minor
---

Sealevel writer flows were changed to read through the signer's connection instead of one built from chain metadata:

- A required `getProvider()` method was added to `ISigner`. It returns a provider that reads through the same connection the signer submits transactions through. The Sealevel, Cosmos, Radix, Aleo, Starknet and Tron signers and `MockSigner` were made to implement it by returning themselves.
- The context of every `ProtocolProvider.create*ArtifactManager` method gained an optional `readProvider` (`ArtifactManagerReadContext`), which a protocol may use to read through the caller's connection. Only the Sealevel provider was made to use it; the other protocol providers were left ignoring it. `createMailboxArtifactManager` and `createValidatorAnnounceArtifactManager` gained an optional context, and `createFeeArtifactManager` was changed to take a `FeeArtifactManagerContext` (`FeeReadContext` plus `readProvider`).
- `SealevelProtocolProvider` artifact managers were made to read through `readProvider.getRpc()` when a Sealevel `readProvider` is given and to reject any other provider. Without a `readProvider` they still read through the multi-URL failover client.
- The deploy-sdk writer factories (`createWarpTokenWriter`, `createCoreWriter`, `createIsmWriter`, `createHookWriter`, `createFeeWriter`) and the `WarpTokenWriter` and `CoreWriter` constructors were made to pass `signer.getProvider()` as `readProvider`, including to the nested ISM, hook and fee readers. Reads on non-Sealevel chains were left unchanged.
- `createIsmReader`, `createHookReader` and `createFeeReader`, and the `WarpTokenReader` and `CoreArtifactReader` constructors, gained an optional `readProvider` in their context. Read-only flows that pass none still read through the failover client.
