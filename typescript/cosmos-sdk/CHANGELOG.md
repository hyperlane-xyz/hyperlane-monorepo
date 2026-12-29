# @hyperlane-xyz/cosmos-sdk

## 46.1.0

### Minor Changes

- c3235bc: Sealevel writer flows were changed to read through the signer's connection instead of one built from chain metadata:

  - A required `getProvider()` method was added to `ISigner`. It returns a provider that reads through the same connection the signer submits transactions through. The Sealevel, Cosmos, Radix, Aleo, Starknet and Tron signers and `MockSigner` were made to implement it by returning themselves.
  - The context of every `ProtocolProvider.create*ArtifactManager` method gained an optional `readProvider` (`ArtifactManagerReadContext`), which a protocol may use to read through the caller's connection. Only the Sealevel provider was made to use it; the other protocol providers were left ignoring it. `createMailboxArtifactManager` and `createValidatorAnnounceArtifactManager` gained an optional context, and `createFeeArtifactManager` was changed to take a `FeeArtifactManagerContext` (`FeeReadContext` plus `readProvider`).
  - `SealevelProtocolProvider` artifact managers were made to read through `readProvider.getRpc()` when a Sealevel `readProvider` is given and to reject any other provider. Without a `readProvider` they still read through the multi-URL failover client.
  - The deploy-sdk writer factories (`createWarpTokenWriter`, `createCoreWriter`, `createIsmWriter`, `createHookWriter`, `createFeeWriter`) and the `WarpTokenWriter` and `CoreWriter` constructors were made to pass `signer.getProvider()` as `readProvider`, including to the nested ISM, hook and fee readers. Reads on non-Sealevel chains were left unchanged.
  - `createIsmReader`, `createHookReader` and `createFeeReader`, and the `WarpTokenReader` and `CoreArtifactReader` constructors, gained an optional `readProvider` in their context. Read-only flows that pass none still read through the failover client.

### Patch Changes

- Updated dependencies [5ae28be]
- Updated dependencies [d4c9095]
- Updated dependencies [c3235bc]
- Updated dependencies [369b16b]
  - @hyperlane-xyz/utils@46.1.0
  - @hyperlane-xyz/provider-sdk@12.0.0
  - @hyperlane-xyz/cosmos-types@46.1.0

## 46.0.0

### Patch Changes

- Updated dependencies [ce47020]
- Updated dependencies [4ce76cb]
- Updated dependencies [f32ac07]
- Updated dependencies [e927ec6]
- Updated dependencies [e927ec6]
  - @hyperlane-xyz/utils@46.0.0
  - @hyperlane-xyz/provider-sdk@11.0.4
  - @hyperlane-xyz/cosmos-types@46.0.0

## 45.2.0

### Patch Changes

- c520224: Invariant regular expressions were reused across calls, redundant URL parsing was removed from RPC-header and explorer helpers, and independent token reads were overlapped with bounded concurrency and failure draining. URL normalization, validation, and dependent read ordering were preserved.
- Updated dependencies [aa84958]
- Updated dependencies [c520224]
  - @hyperlane-xyz/utils@45.2.0
  - @hyperlane-xyz/provider-sdk@11.0.3
  - @hyperlane-xyz/cosmos-types@45.2.0

## 45.1.0

### Patch Changes

- @hyperlane-xyz/cosmos-types@45.1.0
- @hyperlane-xyz/utils@45.1.0
- @hyperlane-xyz/provider-sdk@11.0.2

## 45.0.1

### Patch Changes

- @hyperlane-xyz/cosmos-types@45.0.1
- @hyperlane-xyz/utils@45.0.1
- @hyperlane-xyz/provider-sdk@11.0.1

## 45.0.0

### Major Changes

- 8d0af67: The Cosmos SDK was migrated to the stricter shared TypeScript configuration.

### Patch Changes

- Updated dependencies [ee50f43]
- Updated dependencies [12678bc]
- Updated dependencies [9a59116]
- Updated dependencies [28eda66]
- Updated dependencies [43f89c6]
- Updated dependencies [4e2ab65]
- Updated dependencies [4ad4577]
- Updated dependencies [f64f992]
  - @hyperlane-xyz/provider-sdk@11.0.0
  - @hyperlane-xyz/utils@45.0.0
  - @hyperlane-xyz/cosmos-types@45.0.0

## 44.0.2

### Patch Changes

- @hyperlane-xyz/cosmos-types@44.0.2
- @hyperlane-xyz/utils@44.0.2
- @hyperlane-xyz/provider-sdk@10.0.2

## 44.0.1

### Patch Changes

- Updated dependencies [f269e03]
  - @hyperlane-xyz/provider-sdk@10.0.1
  - @hyperlane-xyz/cosmos-types@44.0.1
  - @hyperlane-xyz/utils@44.0.1

## 44.0.0

### Patch Changes

- Updated dependencies [6fbe5ad]
  - @hyperlane-xyz/utils@44.0.0
  - @hyperlane-xyz/provider-sdk@10.0.0
  - @hyperlane-xyz/cosmos-types@44.0.0

## 43.0.0

### Patch Changes

- Updated dependencies [8bcc7ab]
- Updated dependencies [7cf9c01]
  - @hyperlane-xyz/provider-sdk@9.0.0
  - @hyperlane-xyz/utils@43.0.0
  - @hyperlane-xyz/cosmos-types@43.0.0

## 42.0.0

### Patch Changes

- @hyperlane-xyz/cosmos-types@42.0.0
- @hyperlane-xyz/utils@42.0.0
- @hyperlane-xyz/provider-sdk@8.1.3

## 41.3.1

### Patch Changes

- @hyperlane-xyz/cosmos-types@41.3.1
- @hyperlane-xyz/utils@41.3.1
- @hyperlane-xyz/provider-sdk@8.1.2

## 41.3.0

### Patch Changes

- @hyperlane-xyz/cosmos-types@41.3.0
- @hyperlane-xyz/utils@41.3.0
- @hyperlane-xyz/provider-sdk@8.1.1

## 41.2.0

### Patch Changes

- Updated dependencies [bd4e5f0]
  - @hyperlane-xyz/provider-sdk@8.1.0
  - @hyperlane-xyz/cosmos-types@41.2.0
  - @hyperlane-xyz/utils@41.2.0

## 41.1.0

### Patch Changes

- @hyperlane-xyz/cosmos-types@41.1.0
- @hyperlane-xyz/utils@41.1.0
- @hyperlane-xyz/provider-sdk@8.0.4

## 41.0.0

### Patch Changes

- Updated dependencies [fa19409]
  - @hyperlane-xyz/utils@41.0.0
  - @hyperlane-xyz/provider-sdk@8.0.3
  - @hyperlane-xyz/cosmos-types@41.0.0

## 40.0.0

### Patch Changes

- @hyperlane-xyz/cosmos-types@40.0.0
- @hyperlane-xyz/utils@40.0.0
- @hyperlane-xyz/provider-sdk@8.0.2

## 39.1.0

### Patch Changes

- Updated dependencies [4976bb1]
  - @hyperlane-xyz/utils@39.1.0
  - @hyperlane-xyz/provider-sdk@8.0.1
  - @hyperlane-xyz/cosmos-types@39.1.0

## 39.0.0

### Major Changes

- 4ef1fde: - `getMinGasForWarpDeploy` now lives on `IProvider` (per-chain) instead of the stateless `ProtocolProvider`. It is `async` and returns a FINAL native-denom amount rather than a mix of gas units and native amounts. It composes the base router deploy cost with additive deltas for detected features (cross-collateral extras, fee program deploy, custom ISM / hook / IGP deploy) driven by the warp config shape, and for gas-metered protocols multiplies gas units by the chain gas price.
  - `ChainMetadataForAltVM` gained an optional `gasPrice` field.
  - `ProviderBuilderFn` now takes a full `ChainMetadata` instead of `(rpcUrls, network)`.
  - The AltVM `IProvider.connect` and `ISigner.connectWithSigner` static factories now take `ChainMetadataForAltVM` as their first argument, replacing the previous `(rpcUrls, chainId, extraParams)` shape and the metadata-through-`extraParams` indirection.
  - The CLI warp-deploy preflight now sizes AltVM native-balance requirements from the composed per-chain deploy cost, so feature-heavy deploys are no longer silently under-funded, and chains without a gas price are no longer skipped for the warp-deploy path.
  - The AltVM warp-deploy base gas costs were calibrated from measured deploys (Sealevel from mainnet; Starknet, Aleo, and Radix from devnet base-router floors with safety margin), replacing the previous catastrophically-low placeholder constants that let preflight pass under-funded accounts.
  - The Starknet test fixture native token was corrected from ETH to STRK to match the production registry and the token the devnet actually charges fees in.

### Patch Changes

- Updated dependencies [4ef1fde]
- Updated dependencies [735793b]
  - @hyperlane-xyz/provider-sdk@8.0.0
  - @hyperlane-xyz/utils@39.0.0
  - @hyperlane-xyz/cosmos-types@39.0.0

## 38.0.0

### Patch Changes

- Updated dependencies [961a89d]
  - @hyperlane-xyz/provider-sdk@7.2.0
  - @hyperlane-xyz/cosmos-types@38.0.0
  - @hyperlane-xyz/utils@38.0.0

## 37.0.0

### Patch Changes

- Updated dependencies [df34a68]
- Updated dependencies [cc4bdb6]
- Updated dependencies [31f8b51]
- Updated dependencies [97e8ca1]
  - @hyperlane-xyz/provider-sdk@7.1.0
  - @hyperlane-xyz/cosmos-types@37.0.0
  - @hyperlane-xyz/utils@37.0.0

## 36.0.0

### Patch Changes

- aa41ce4: SVM fee program management was added to the SVM SDK with full create, read, and update support for all 6 fee types (linear, regressive, progressive, offchainQuotedLinear, routing, crossCollateralRouting). The provider-sdk fee types were refactored with a FeeParams discriminated union (bps vs raw), PascalCase FeeType/FeeStrategyType values, expanded DerivedFeeConfig with resolved bigint fields, and a required FeeReadContext parameter on createFeeArtifactManager. Shared BPS fee utilities (computeBps, bpsToRawFeeParams, constants) were consolidated into provider-sdk as the single source of truth — sdk and svm-sdk now import from provider-sdk. The EVM SDK TokenFeeType was converted from enum to const object for structural compatibility. Legacy pre-fee program bytes were preserved for upgrade testing. The repeated account-decoding boilerplate in the fee and token decoders was consolidated into a shared decodeDiscriminatedAccount helper.
- Updated dependencies [9cd7606]
- Updated dependencies [aa41ce4]
- Updated dependencies [2f9d783]
- Updated dependencies [9bdab1d]
  - @hyperlane-xyz/utils@36.0.0
  - @hyperlane-xyz/provider-sdk@7.0.0
  - @hyperlane-xyz/cosmos-types@36.0.0

## 35.2.0

### Patch Changes

- @hyperlane-xyz/cosmos-types@35.2.0
- @hyperlane-xyz/utils@35.2.0
- @hyperlane-xyz/provider-sdk@6.1.1

## 35.1.0

### Minor Changes

- d1b6f0a: Added new hook deploy command

### Patch Changes

- Updated dependencies [d1b6f0a]
  - @hyperlane-xyz/provider-sdk@6.1.0
  - @hyperlane-xyz/cosmos-types@35.1.0
  - @hyperlane-xyz/utils@35.1.0

## 35.0.1

### Patch Changes

- Updated dependencies [da1cfb1]
  - @hyperlane-xyz/utils@35.0.1
  - @hyperlane-xyz/provider-sdk@6.0.4
  - @hyperlane-xyz/cosmos-types@35.0.1

## 35.0.0

### Patch Changes

- @hyperlane-xyz/cosmos-types@35.0.0
- @hyperlane-xyz/utils@35.0.0
- @hyperlane-xyz/provider-sdk@6.0.3

## 34.0.0

### Patch Changes

- 9a1ce26: Cosmos fee estimation clients were cached by reusing Stargate client connections across repeated estimates, with cache eviction on failures.
  - @hyperlane-xyz/cosmos-types@34.0.0
  - @hyperlane-xyz/utils@34.0.0
  - @hyperlane-xyz/provider-sdk@6.0.2

## 33.1.1

### Patch Changes

- @hyperlane-xyz/cosmos-types@33.1.1
- @hyperlane-xyz/utils@33.1.1
- @hyperlane-xyz/provider-sdk@6.0.1

## 33.1.0

### Patch Changes

- Updated dependencies [bfe4d2e]
  - @hyperlane-xyz/provider-sdk@6.0.0
  - @hyperlane-xyz/cosmos-types@33.1.0
  - @hyperlane-xyz/utils@33.1.0

## 33.0.2

### Patch Changes

- b864cca: Multi-VM fee type support was added to provider-sdk and deploy-sdk. Fee types (linear, regressive, progressive, offchainQuotedLinear, routing, crossCollateralRouting) were defined with Config API and Artifact API variants. FeeReader and FeeWriter with required FeeReadContext were added to deploy-sdk. Fee was integrated into warp types and the warp writer update flow. All protocol providers received createFeeArtifactManager stubs.
- Updated dependencies [b864cca]
- Updated dependencies [1f918d0]
  - @hyperlane-xyz/provider-sdk@5.1.0
  - @hyperlane-xyz/utils@33.0.2
  - @hyperlane-xyz/cosmos-types@33.0.2

## 33.0.1

### Patch Changes

- @hyperlane-xyz/cosmos-types@33.0.1
- @hyperlane-xyz/utils@33.0.1
- @hyperlane-xyz/provider-sdk@5.0.3

## 33.0.0

### Patch Changes

- @hyperlane-xyz/cosmos-types@33.0.0
- @hyperlane-xyz/utils@33.0.0
- @hyperlane-xyz/provider-sdk@5.0.2

## 32.0.1

### Patch Changes

- @hyperlane-xyz/cosmos-types@32.0.1
- @hyperlane-xyz/utils@32.0.1
- @hyperlane-xyz/provider-sdk@5.0.1

## 32.0.0

### Major Changes

- fa08f2a: IProvider and ISigner interfaces were slimmed to their minimal surface. IProvider was reduced from 53 to 22 query-only methods by removing all get\*Transaction methods. ISigner was reduced from 36 to 5 infrastructure methods by removing all action methods (createMailbox, setDefaultIsm, enrollRemoteRouter, etc.). Transaction building is now handled exclusively by artifact managers using concrete class methods or standalone helper functions.

  Throwing stubs were removed from SVM, Cosmos, Radix, and Starknet provider/signer implementations. Old action-method-based e2e tests were replaced with artifact API equivalents. Cosmos routing ISM writer was fixed to handle domain route updates correctly via remove + re-add.

### Patch Changes

- Updated dependencies [3dc6367]
- Updated dependencies [fa08f2a]
  - @hyperlane-xyz/provider-sdk@5.0.0
  - @hyperlane-xyz/cosmos-types@32.0.0
  - @hyperlane-xyz/utils@32.0.0

## 31.2.1

### Patch Changes

- @hyperlane-xyz/cosmos-types@31.2.1
- @hyperlane-xyz/utils@31.2.1
- @hyperlane-xyz/provider-sdk@4.3.4

## 31.2.0

### Patch Changes

- @hyperlane-xyz/cosmos-types@31.2.0
- @hyperlane-xyz/utils@31.2.0
- @hyperlane-xyz/provider-sdk@4.3.3

## 31.1.0

### Patch Changes

- 8a082af: Added runtime entrypoints for non-EVM SDKs and avoided bundling heavy deploy-time modules in UI wallet integrations.
  - @hyperlane-xyz/cosmos-types@31.1.0
  - @hyperlane-xyz/utils@31.1.0
  - @hyperlane-xyz/provider-sdk@4.3.2

## 31.0.1

### Patch Changes

- Updated dependencies [d5168fc]
  - @hyperlane-xyz/utils@31.0.1
  - @hyperlane-xyz/provider-sdk@4.3.1
  - @hyperlane-xyz/cosmos-types@31.0.1

## 31.0.0

### Patch Changes

- Updated dependencies [44626fb]
  - @hyperlane-xyz/provider-sdk@4.3.0
  - @hyperlane-xyz/cosmos-types@31.0.0
  - @hyperlane-xyz/utils@31.0.0

## 30.1.1

### Patch Changes

- @hyperlane-xyz/cosmos-types@30.1.1
- @hyperlane-xyz/utils@30.1.1
- @hyperlane-xyz/provider-sdk@4.2.5

## 30.1.0

### Patch Changes

- @hyperlane-xyz/cosmos-types@30.1.0
- @hyperlane-xyz/utils@30.1.0
- @hyperlane-xyz/provider-sdk@4.2.4

## 30.0.0

### Patch Changes

- Updated dependencies [37255ba]
- Updated dependencies [7646819]
  - @hyperlane-xyz/provider-sdk@4.2.3
  - @hyperlane-xyz/utils@30.0.0
  - @hyperlane-xyz/cosmos-types@30.0.0

## 29.1.0

### Patch Changes

- @hyperlane-xyz/cosmos-types@29.1.0
- @hyperlane-xyz/utils@29.1.0
- @hyperlane-xyz/provider-sdk@4.2.2

## 29.0.1

### Patch Changes

- @hyperlane-xyz/cosmos-types@29.0.1
- @hyperlane-xyz/utils@29.0.1
- @hyperlane-xyz/provider-sdk@4.2.1

## 29.0.0

### Patch Changes

- 084c6b6: The TypeScript packages were updated to support TypeScript 6.0 and to make ambient type loading explicit so the future TypeScript 7.0 upgrade is smoother.
- Updated dependencies [3c6b1ad]
- Updated dependencies [084c6b6]
  - @hyperlane-xyz/utils@29.0.0
  - @hyperlane-xyz/provider-sdk@4.2.0
  - @hyperlane-xyz/cosmos-types@29.0.0

## 28.1.0

### Patch Changes

- 5caac66: Added `crossCollateral` warp token type to the provider-sdk type system. All protocol SDK artifact managers were updated to handle the new type in their exhaustive switches.
- Updated dependencies [5caac66]
  - @hyperlane-xyz/provider-sdk@4.1.0
  - @hyperlane-xyz/cosmos-types@28.1.0
  - @hyperlane-xyz/utils@28.1.0

## 28.0.0

### Patch Changes

- 228ed9f: Added the mailbox artifact API to cosmos-sdk, providing read and create/update capabilities for mailbox deployments.
- Updated dependencies [83767b9]
- Updated dependencies [a6b7bf3]
  - @hyperlane-xyz/provider-sdk@4.0.0
  - @hyperlane-xyz/cosmos-types@28.0.0
  - @hyperlane-xyz/utils@28.0.0

## 27.1.0

### Patch Changes

- Updated dependencies [b892e61]
- Updated dependencies [b892e61]
- Updated dependencies [b892e61]
  - @hyperlane-xyz/provider-sdk@3.1.0
  - @hyperlane-xyz/utils@27.1.0
  - @hyperlane-xyz/cosmos-types@27.1.0

## 27.0.0

### Patch Changes

- @hyperlane-xyz/cosmos-types@27.0.0
- @hyperlane-xyz/utils@27.0.0
- @hyperlane-xyz/provider-sdk@3.0.1

## 26.0.0

### Patch Changes

- Updated dependencies [06aacac]
- Updated dependencies [1d116d8]
  - @hyperlane-xyz/utils@26.0.0
  - @hyperlane-xyz/provider-sdk@3.0.0
  - @hyperlane-xyz/cosmos-types@26.0.0

## 25.5.0

### Patch Changes

- e197331: Added WarpTokenReader and WarpTokenWriter for artifact API-based warp token operations.

  New exports:
  - createWarpTokenReader: Factory for reading warp tokens
  - createWarpTokenWriter: Factory for creating/updating warp tokens
  - WarpTokenReader: Artifact for reading warp tokens with nested ISM/hook expansion
  - WarpTokenWriter: Artifact for deploying and updating warp tokens

  Protocol providers now support createWarpArtifactManager method.

- 840fb33: Deprecated AltVM warp module classes were removed from deploy-sdk and replaced with the artifact API.

  deploy-sdk removed public exports:
  - AltVMWarpModule (use createWarpTokenWriter instead)
  - AltVMWarpRouteReader (use createWarpTokenReader instead)
  - AltVMDeployer (use createWarpTokenWriter per-chain instead)
  - warpModuleProvider (no longer needed)
  - ismConfigToArtifact (moved to @hyperlane-xyz/provider-sdk/ism)
  - shouldDeployNewIsm (moved to @hyperlane-xyz/provider-sdk/ism)

  provider-sdk breaking change: warpConfigToArtifact no longer accepts pre-built ismArtifact/hookArtifact parameters; ISM and hook conversion is now handled internally from the config.

  cosmos-sdk: name and symbol for warp tokens without on-chain metadata were changed from empty strings to 'Unknown'.

  CLI and SDK were updated to use the new artifact API via createWarpTokenWriter and createWarpTokenReader.

- Updated dependencies [e197331]
- Updated dependencies [840fb33]
  - @hyperlane-xyz/provider-sdk@2.0.0
  - @hyperlane-xyz/cosmos-types@25.5.0
  - @hyperlane-xyz/utils@25.5.0

## 25.4.1

### Patch Changes

- @hyperlane-xyz/cosmos-types@25.4.1
- @hyperlane-xyz/utils@25.4.1
- @hyperlane-xyz/provider-sdk@1.4.1

## 25.4.0

### Minor Changes

- 1f021bf: Implemented warp artifact API for supported Cosmos warp tokens. A CosmosWarpArtifactManager class was added that provides factory methods for creating readers and writers for collateral and synthetic warp tokens. The implementation includes query helpers for reading token configuration, transaction builders for creating and updating tokens, and comprehensive e2e tests. The CosmosNativeProvider was refactored to use the extracted warp functions, reducing code duplication.

### Patch Changes

- Updated dependencies [1f021bf]
- Updated dependencies [1f021bf]
  - @hyperlane-xyz/utils@25.4.0
  - @hyperlane-xyz/provider-sdk@1.4.0
  - @hyperlane-xyz/cosmos-types@25.4.0

## 25.3.2

### Patch Changes

- @hyperlane-xyz/cosmos-types@25.3.2
- @hyperlane-xyz/utils@25.3.2
- @hyperlane-xyz/provider-sdk@1.3.6

## 25.3.1

### Patch Changes

- @hyperlane-xyz/cosmos-types@25.3.1
- @hyperlane-xyz/utils@25.3.1
- @hyperlane-xyz/provider-sdk@1.3.5

## 25.3.0

### Patch Changes

- @hyperlane-xyz/cosmos-types@25.3.0
- @hyperlane-xyz/utils@25.3.0
- @hyperlane-xyz/provider-sdk@1.3.4

## 25.2.0

### Patch Changes

- Updated dependencies [360db52]
- Updated dependencies [ccd638d]
  - @hyperlane-xyz/utils@25.2.0
  - @hyperlane-xyz/provider-sdk@1.3.3
  - @hyperlane-xyz/cosmos-types@25.2.0

## 25.1.0

### Patch Changes

- Updated dependencies [b930534]
  - @hyperlane-xyz/utils@25.1.0
  - @hyperlane-xyz/provider-sdk@1.3.2
  - @hyperlane-xyz/cosmos-types@25.1.0

## 25.0.0

### Patch Changes

- 52ce778: A `LazyAsync` helper was added to `@hyperlane-xyz/utils` for safe, deduplicated async initialization. It replaces the scattered pattern of `if (!cached) { cached = await init(); } return cached` with an approach that deduplicates concurrent callers, clears state on errors to allow retries, and supports reset capability. Consumer packages were migrated to use this utility.
- Updated dependencies [52ce778]
  - @hyperlane-xyz/utils@25.0.0
  - @hyperlane-xyz/provider-sdk@1.3.1
  - @hyperlane-xyz/cosmos-types@25.0.0

## 24.0.0

### Patch Changes

- Updated dependencies [57461b2]
- Updated dependencies [d580bb6]
- Updated dependencies [9dc71fe]
- Updated dependencies [bde05e9]
  - @hyperlane-xyz/utils@24.0.0
  - @hyperlane-xyz/provider-sdk@1.3.0
  - @hyperlane-xyz/cosmos-types@24.0.0

## 23.0.0

### Patch Changes

- Updated dependencies [0b8c4ea]
- Updated dependencies [52fd0f8]
- Updated dependencies [a10cfc8]
  - @hyperlane-xyz/provider-sdk@1.2.1
  - @hyperlane-xyz/utils@23.0.0
  - @hyperlane-xyz/cosmos-types@23.0.0

## 22.0.0

### Minor Changes

- 7f31d77: Implemented hook artifact API for Cosmos. Added hook query functions, transaction builders, and artifact readers/writers for IGP and MerkleTree hooks. The CosmosHookArtifactManager provides factory methods for creating type-specific hook readers and writers using lazy query client initialization. Hook writers support creating new hooks and updating mutable configurations (IGP owner and gas configs). Existing provider and signer implementations were refactored to use the new shared query and transaction functions, reducing code duplication. Comprehensive e2e tests verify all hook operations following the established artifact API patterns.
- b0e9d48: Implemented ISM writers using the new artifact API for Cosmos. Added CosmosTestIsmWriter, CosmosMessageIdMultisigIsmWriter, CosmosMerkleRootMultisigIsmWriter, and CosmosRoutingIsmRawWriter classes. These writers support creating and updating ISMs on Cosmos chains, with routing ISM supporting full domain route management and ownership transfers. The CosmosIsmArtifactManager now provides functional createWriter() factory methods for all supported ISM types.
- 7f31d77: Migrated deploy-sdk to use Hook Artifact API, replacing AltVMHookReader and AltVMHookModule with unified reader/writer pattern. The migration adds deployment context support (mailbox address, nativeTokenDenom) for hook creation, following the same pattern as the ISM artifact migration. Key changes include new factory functions (createHookReader, createHookWriter), config conversion utilities (hookConfigToArtifact, shouldDeployNewHook), and removal of deprecated hook module classes.

### Patch Changes

- Updated dependencies [66ef635]
- Updated dependencies [7f31d77]
- Updated dependencies [3aec1c4]
- Updated dependencies [b892d63]
  - @hyperlane-xyz/utils@22.0.0
  - @hyperlane-xyz/provider-sdk@1.2.0
  - @hyperlane-xyz/cosmos-types@22.0.0

## 21.1.0

### Minor Changes

- db857b5: Fixed cosmos sdk e2e tests failing locally by marking type imports with the `type` keyword to preserve type imports when reading js files directly for local test runs
- 57a2053: Added `/testing` sub import path to expose testing utils for cosmos environments

### Patch Changes

- Updated dependencies [57a2053]
  - @hyperlane-xyz/provider-sdk@1.1.0
  - @hyperlane-xyz/cosmos-types@21.1.0
  - @hyperlane-xyz/utils@21.1.0

## 21.0.0

### Minor Changes

- ed10fc1: Introduced the Artifact API for ISM operations on AltVMs. The new API provides a unified interface for reading and writing ISM configurations across different blockchain protocols. Radix ISM readers and writers fully implemented; Cosmos ISM readers implemented. The generic `IsmReader` in deploy-sdk replaces the legacy `AltVMIsmReader` and supports recursive expansion of routing ISM configurations.

### Patch Changes

- Updated dependencies [239e1a1]
- Updated dependencies [ed10fc1]
- Updated dependencies [0bce4e7]
  - @hyperlane-xyz/provider-sdk@1.0.0
  - @hyperlane-xyz/utils@21.0.0
  - @hyperlane-xyz/cosmos-types@21.0.0

## 20.1.0

### Minor Changes

- 11fa887: Upgrade TypeScript from 5.3.3 to 5.8.3 and compilation target to ES2023
  - Upgraded TypeScript from 5.3.3 to 5.8.3 across all packages
  - Updated compilation target from ES2022 to ES2023 (Node 16+ fully supported)
  - Converted internal const enums to 'as const' pattern for better compatibility
  - Updated @types/node from ^18.14.5 to ^20.17.0 for TypeScript 5.7+ compatibility
  - Fixed JSON imports to use required 'with { type: "json" }' attribute (TS 5.7+ requirement)
  - No breaking changes to public API - all changes are internal or non-breaking

### Patch Changes

- Updated dependencies [11fa887]
  - @hyperlane-xyz/utils@20.1.0
  - @hyperlane-xyz/provider-sdk@0.7.0
  - @hyperlane-xyz/cosmos-types@20.1.0

## 20.0.0

### Patch Changes

- Updated dependencies [b3ebc08]
- Updated dependencies [aeac943]
  - @hyperlane-xyz/utils@20.0.0
  - @hyperlane-xyz/provider-sdk@0.6.0
  - @hyperlane-xyz/cosmos-types@20.0.0

## 19.13.0

### Patch Changes

- @hyperlane-xyz/cosmos-types@19.13.0
- @hyperlane-xyz/utils@19.13.0
- @hyperlane-xyz/provider-sdk@0.5.0

## 19.12.0

### Minor Changes

- 38a1165c8: - Update CLI context `altVmSigners` to be a `ChainMap` instead of `AltVMSignerFactory`,
  - Update CLI context `altVmProviders` to be a `ChainMap` instead of `AltVMSignerFactory`.
  - Update all existing getter methods to use `mustTry`, instead of `assert`.
  - Delete `AltVMSupportedProtocols` and `AltVMProviderFactory`.
  - Move functions from `AltVMSignerFactory` to top-level functions.
  - Add `getMinGas` to Aleo, Cosmos and Radix ProtocolProvider.

### Patch Changes

- Updated dependencies [38a1165c8]
- Updated dependencies [08cf7eca9]
- Updated dependencies [af2cd1729]
- Updated dependencies [e37100e2e]
  - @hyperlane-xyz/provider-sdk@0.4.0
  - @hyperlane-xyz/utils@19.12.0
  - @hyperlane-xyz/cosmos-types@19.12.0

## 19.11.0

### Patch Changes

- Updated dependencies [dd6260eea]
  - @hyperlane-xyz/provider-sdk@0.3.0
  - @hyperlane-xyz/cosmos-types@19.11.0
  - @hyperlane-xyz/utils@19.11.0

## 19.10.0

### Minor Changes

- c2a64e8c5: feat: add setTokenHook to altvm interface
- a97a9939c: Fix core deployment on cosmos chains failing as the ism was not set properly on mailbox creation
- f604423b9: - Remove AltVMProviderFactory to new API in deploy-sdk (loadlProtocolProviders) and Registry singleton.
  - Add `chainId` and `rpcUrls` to `ChainMetadataForAltVM`. Add `CosmosNativeProtocolProvider` and `RadixProtocolProvider` to both cosmos-sdk and radix-sdk, respectively.
  - Add `forWarpRead`, `forCoreRead`, and `forCoreCheck` to signerMiddleware to enable chain resolving for these CLI functions.
  - Add `assert` after some `altVmProvider.get` calls in SDK configUtils.

### Patch Changes

- Updated dependencies [aad2988c9]
- Updated dependencies [c2a64e8c5]
- Updated dependencies [a0ba5e2fb]
- Updated dependencies [66bed7126]
- Updated dependencies [f604423b9]
  - @hyperlane-xyz/utils@19.10.0
  - @hyperlane-xyz/provider-sdk@0.2.0
  - @hyperlane-xyz/cosmos-types@19.10.0

## 19.9.0

### Patch Changes

- Updated dependencies [8c027d852]
  - @hyperlane-xyz/utils@19.9.0
  - @hyperlane-xyz/cosmos-types@19.9.0

## 19.8.0

### Minor Changes

- 78ff6cd47: add new methods for altvm interface

### Patch Changes

- Updated dependencies [2ed21c97d]
- Updated dependencies [78ff6cd47]
- Updated dependencies [3f75ad86d]
  - @hyperlane-xyz/utils@19.8.0
  - @hyperlane-xyz/cosmos-types@19.8.0

## 19.7.0

### Patch Changes

- @hyperlane-xyz/cosmos-types@19.7.0
- @hyperlane-xyz/utils@19.7.0

## 19.6.0

### Patch Changes

- Updated dependencies [419e16910]
  - @hyperlane-xyz/utils@19.6.0
  - @hyperlane-xyz/cosmos-types@19.6.0

## 19.6.0-beta.0

### Patch Changes

- Updated dependencies [419e16910]
  - @hyperlane-xyz/utils@19.6.0-beta.0
  - @hyperlane-xyz/cosmos-types@19.6.0-beta.0

## 19.5.0

### Patch Changes

- Updated dependencies [312826d10]
  - @hyperlane-xyz/utils@19.5.0
  - @hyperlane-xyz/cosmos-types@19.5.0

## 19.4.0

### Patch Changes

- Updated dependencies [5a4e22d34]
  - @hyperlane-xyz/utils@19.4.0
  - @hyperlane-xyz/cosmos-types@19.4.0

## 19.3.0

### Patch Changes

- @hyperlane-xyz/cosmos-types@19.3.0
- @hyperlane-xyz/utils@19.3.0

## 19.2.0

### Patch Changes

- @hyperlane-xyz/cosmos-types@19.2.0
- @hyperlane-xyz/utils@19.2.0

## 19.1.1

### Patch Changes

- @hyperlane-xyz/cosmos-types@19.1.1
- @hyperlane-xyz/utils@19.1.1

## 19.1.0

### Patch Changes

- @hyperlane-xyz/cosmos-types@19.1.0
- @hyperlane-xyz/utils@19.1.0

## 19.0.0

### Major Changes

- 32479e139: feat: implement cosmos-sdk for new AltVM interface

### Minor Changes

- 8eab305bd: chore: add transactionToPrintableJson to altvm interface
- e42a0e8e1: chore: updated AltVM interface

### Patch Changes

- Updated dependencies [8eab305bd]
- Updated dependencies [e42a0e8e1]
- Updated dependencies [32479e139]
  - @hyperlane-xyz/utils@19.0.0
  - @hyperlane-xyz/cosmos-types@19.0.0

## 18.3.0

### Patch Changes

- @hyperlane-xyz/cosmos-types@18.3.0

## 18.2.0

### Minor Changes

- dfa9d368c: Added a `getCometClientOrFail` to the `HyperlaneModuleClient` to expose the internal provider connection

### Patch Changes

- @hyperlane-xyz/cosmos-types@18.2.0

## 18.1.0

### Patch Changes

- @hyperlane-xyz/cosmos-types@18.1.0

## 18.0.0

### Patch Changes

- @hyperlane-xyz/cosmos-types@18.0.0

## 17.0.0

### Patch Changes

- @hyperlane-xyz/cosmos-types@17.0.0

## 16.2.0

### Patch Changes

- @hyperlane-xyz/cosmos-types@16.2.0

## 16.1.1

### Patch Changes

- @hyperlane-xyz/cosmos-types@16.1.1

## 16.1.0

### Patch Changes

- @hyperlane-xyz/cosmos-types@16.1.0

## 16.0.0

### Patch Changes

- @hyperlane-xyz/cosmos-types@16.0.0

## 15.0.0

### Patch Changes

- @hyperlane-xyz/cosmos-types@15.0.0

## 14.4.0

### Patch Changes

- @hyperlane-xyz/cosmos-types@14.4.0

## 14.3.0

### Patch Changes

- @hyperlane-xyz/cosmos-types@14.3.0

## 14.2.0

### Patch Changes

- @hyperlane-xyz/cosmos-types@14.2.0

## 14.1.0

### Patch Changes

- @hyperlane-xyz/cosmos-types@14.1.0

## 14.0.0

### Patch Changes

- @hyperlane-xyz/cosmos-types@14.0.0

## 13.4.0

### Minor Changes

- 19384e74b: sdk support for cosmos hyperlane module v1.0.1

### Patch Changes

- Updated dependencies [19384e74b]
  - @hyperlane-xyz/cosmos-types@13.4.0

## 13.3.0

### Patch Changes

- @hyperlane-xyz/cosmos-types@13.3.0

## 13.2.1

### Patch Changes

- @hyperlane-xyz/cosmos-types@13.2.1

## 13.2.0

### Patch Changes

- @hyperlane-xyz/cosmos-types@13.2.0

## 13.1.1

### Patch Changes

- ba4deea: Revert workspace dependency syntax.
- Updated dependencies [ba4deea]
  - @hyperlane-xyz/cosmos-types@13.1.1

## 13.1.0

### Patch Changes

- @hyperlane-xyz/cosmos-types@13.1.0

## 13.0.0

### Minor Changes

- 2724559: add cosmos native routing ism cosmos-sdk and types

### Patch Changes

- Updated dependencies [2724559]
  - @hyperlane-xyz/cosmos-types@13.0.0

## 12.6.0

### Minor Changes

- 76f0eba: Add Cosmos Native ISM Reader & Module

### Patch Changes

- @hyperlane-xyz/cosmos-types@12.6.0

## 12.5.0

### Patch Changes

- @hyperlane-xyz/cosmos-types@12.5.0

## 12.4.0

### Patch Changes

- @hyperlane-xyz/cosmos-types@12.4.0

## 12.3.0

### Patch Changes

- @hyperlane-xyz/cosmos-types@12.3.0

## 12.2.0

### Patch Changes

- @hyperlane-xyz/cosmos-types@12.2.0
