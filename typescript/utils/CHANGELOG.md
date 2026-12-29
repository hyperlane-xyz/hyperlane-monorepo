# @hyperlane-xyz/utils

## 46.1.0

### Minor Changes

- 5ae28be: A `sleepWithSignal(ms, signal?)` helper was added alongside `sleep`: when the signal is already aborted or aborts during the wait, the timer is cleared and the returned promise rejects with the signal's reason unchanged. `sleep` itself is unchanged. The forking SDK's readiness polling now waits through `sleepWithSignal` instead of a private copy, and still rejects with an `Error` when aborted with a non-`Error` reason.

### Patch Changes

- d4c9095: Reduced the cost of comparing EVM and Sealevel addresses when resolving warp routes.
- 369b16b: Reduced the time spent preserving comments when transforming YAML with many comment blocks.

## 46.0.0

### Minor Changes

- 4ce76cb: `redactSecrets`, `redactErrorMessage`, `redactErrorStack`, `REDACTED_URL` and `REDACTED_HOST` were added to remove URLs and hostnames from error text before it is logged. `redactErrorStack` keeps the stack frames and redacts only the error message inside the stack.
- f32ac07: Added transaction submission observers and typed failures that retained known identities across delegated sends, ambiguous broadcast responses, and later failures.

  Solana sends were limited to one signed identity per invocation. Automatic blockhash resubmission was disabled by default, and the deprecated `enableBlockhashResubmit: true` setting was rejected before signing; callers using that setting must remove it or set it to `false`. Unresolved sends retained their original signature rather than risking duplicate execution with a fresh blockhash.

  Tron receipt waits gained per-call deadlines covering requests, retries, confirmation checks, and receipt construction. Timed-out HTTP requests were cancelled without changing other waits or shared transport settings.

### Patch Changes

- ce47020: Fixed the docs link in the logging comment, which pointed at a page that no longer exists.
- e927ec6: The yaml dependency was updated from 2.4.5 to 2.9.1, which fixes a stack overflow when parsing deeply nested YAML collections (GHSA-48c2-rrv3-qjmp).

## 45.2.0

### Patch Changes

- aa84958: Removed batch barriers from bounded async maps, parallelized independent gas simulation and fee reads, and bounded concurrent rebalancer monitor reads to reduce polling latency. Failed maps stopped scheduling new work and drained active calls before rejecting, preserving backpressure across retries.

  Failed inventory or confirmed-block supply reads prevented the monitor from emitting a partial polling cycle, avoiding fabricated zero balances or latest-state supplies in confirmed-block events.

  Failed numeric Tron block lookups also prevented latest-state supply from being emitted, while intentional optional named tags remained supported.

- c520224: Invariant regular expressions were reused across calls, redundant URL parsing was removed from RPC-header and explorer helpers, and independent token reads were overlapped with bounded concurrency and failure draining. URL normalization, validation, and dependent read ordering were preserved.

## 45.1.0

## 45.0.1

## 45.0.0

### Major Changes

- 28eda66: Removed `ValidatorMetadata.additional_quorum_rpcs`.

### Minor Changes

- 4e2ab65: Added `SealevelRoutingMessageIdMultisigIsmReader`, `SealevelRoutingMessageIdMultisigIsmWriter` and `SealevelRoutingMessageIdMultisigIsmWriterConfig` to the Sealevel SDK, which read and write a message-id multisig ISM holding an independent validator set and threshold per origin domain. The writer enforces per-domain caps of 24 validators and a threshold of 8 when writing a domain (on create, and for added or changed domains on update, not for unchanged on-chain domains), and the reader and writer take a non-empty list of candidate domain ids. They replace `SealevelMessageIdMultisigIsmReader`, `SealevelMessageIdMultisigIsmWriter` and `SealevelMultisigIsmConfig`, which were removed. The multisig ISM set-validators and transfer-ownership instruction builders now take `Address` owners.

  `NonEmptyArray`, `nonEmptyArray` and `isNonEmptyArray` were added to `@hyperlane-xyz/utils`. `@hyperlane-xyz/provider-sdk/ism` exports `DomainMultisigConfig` and `RoutingMessageIdMultisigIsmArtifactConfig`.

### Patch Changes

- 9a59116: Updated Solana clients to versions with transaction v1 codecs while preserving existing transaction-version defaults.

## 44.0.2

## 44.0.1

## 44.0.0

### Major Changes

- 6fbe5ad: The Starknet TypeScript stack was upgraded from starknet.js v7 to v8.9.2 to support the JSON-RPC v0.9 endpoints. Account and Contract call sites were migrated to the v8 options-object constructors, fee estimation was updated to the new resourceBounds shape, and dispatch-event parsing now passes the required ABI parser. Starknet wallet dependencies were upgraded for starknet.js v8 compatibility, and the minimum supported Node.js version is now 22 across published runtime dependents.

## 43.0.0

### Patch Changes

- 7cf9c01: Added cursor pagination to scraper message queries. Message cursors must contain exactly one non-null `id`; `order_by` may be omitted, in which case the cursor direction determines the ordering.

  Added lightweight error, set, and validation utility subpath exports.

## 42.0.0

## 41.3.1

## 41.3.0

## 41.2.0

## 41.1.0

## 41.0.0

### Patch Changes

- fa19409: Exported an EVM-specific zeroish address helper.

## 40.0.0

## 39.1.0

### Minor Changes

- 4976bb1: Renamed the validator quorum RPC verification config fields to make clear they only add to, rather than replace, a chain's `rpcUrls`. `AgentChainMetadataSchema`'s `quorumRpcUrls` and `customQuorumRpcUrls` are now `additionalQuorumRpcUrls` and `customAdditionalQuorumRpcUrls`. `ValidatorMetadata.quorum_rpcs` is now `additional_quorum_rpcs`. This is a breaking rename with no backwards-compatible alias, since these fields shipped very recently and have no known external consumers yet.

## 39.0.0

### Patch Changes

- 735793b: Added validator quorum RPC verification support. `AgentChainMetadataSchema` gained an optional `quorumRpcUrls` array (mirroring `rpcUrls`) alongside the existing `customQuorumRpcUrls` override, so a chain's statically configured quorum pool can be expressed in typed config rather than only via the comma-separated override string. `ValidatorMetadata.rpcs` was widened to `Array<string | ValidatorMetadataRpcEntry>` to cover both the historical (pre-agents-v1.6.0) flat hash-string wire shape and the current `{ url_hash, host_hash }` object shape, since metadata blobs are unversioned and a rolling validator fleet can publish either. A new `validatorMetadataRpcUrlHash` helper narrows an `rpcs` entry to its URL hash regardless of which shape it was serialized in. `ValidatorMetadata` also gained an optional `quorum_rpcs` field, reported separately from `rpcs`.

## 38.0.0

## 37.0.0

## 36.0.0

### Patch Changes

- 9cd7606: `normalizeAddressEvm` now lowercases its input before checksumming, canonicalizing a bad-EIP-55-casing EVM address instead of returning it unchanged. `EvmIcaTxSubmitter.fromConfig` normalizes its origin-side EVM addresses (`owner`, origin `interchainAccountRouter`) up front, so bad casing no longer throws deep inside ethers mid-submission after irreversible deploys have run. Destination router and ISM (remote chain, not assumed EVM) are untouched.

## 35.2.0

## 35.1.0

## 35.0.1

### Patch Changes

- da1cfb1: A `syntheticCcrSwapMessageId` helper was added to `@hyperlane-xyz/utils` for deterministically computing the synthetic message ID of a same-chain CCR swap given its transaction hash and log index. The scraper agent config schema in `@hyperlane-xyz/sdk` was extended with an optional `ccrRouters` field mapping domain IDs to their CCR router-to-collateral address pairs.

## 35.0.0

## 34.0.0

## 33.1.1

## 33.1.0

## 33.0.2

### Patch Changes

- 1f918d0: Added `@hyperlane-xyz/sdk` subpath exports for `core`, `hook`, and `ism` modules. Hardened `@hyperlane-xyz/utils` pretty-mode logging with a graceful fallback when `pino-pretty` is not installed.

## 33.0.1

## 33.0.0

## 32.0.1

## 32.0.0

## 31.2.1

## 31.2.0

## 31.1.0

## 31.0.1

### Patch Changes

- d5168fc: Fixed `parseMessage` crash in browser environments by using `readUInt8` instead of the Node.js 16+ `readUint8` alias, which is missing from common Buffer polyfills.

## 31.0.0

## 30.1.1

## 30.1.0

## 30.0.0

### Patch Changes

- 7646819: Yaml sorting helpers were exported from `@hyperlane-xyz/utils` so repo tooling can reuse a single implementation for YAML transforms and warp config ordering.

## 29.1.0

## 29.0.1

## 29.0.0

### Patch Changes

- 3c6b1ad: Fixed Tron gas estimation and transaction building for wallet integration.
- 084c6b6: The TypeScript packages were updated to support TypeScript 6.0 and to make ambient type loading explicit so the future TypeScript 7.0 upgrade is smoother.

## 28.1.0

## 28.0.0

## 27.1.0

### Patch Changes

- b892e61: Added `isEmptyAddress` utility function that returns true when an address is undefined, null, empty string, or matches a known zero address pattern.

## 27.0.0

## 26.0.0

### Major Changes

- 1d116d8: Added Tron ProtocolType & deprecated Tron TechnicalStack. Add support for TronLink wallet in the widgets.

### Patch Changes

- 06aacac: Fix aleo empty program prefix

## 25.5.0

## 25.4.1

## 25.4.0

### Patch Changes

- 1f021bf: Implemented warp token artifact API for Aleo. Added warp token readers and writers for native, collateral, and synthetic tokens, with AleoWarpArtifactManager providing factory methods for type-specific operations. Writers support creating new warp tokens with ISM and Hook configuration, enrolling remote routers, and transferring ownership. Update operations generate transaction arrays for ISM and Hook changes, router enrollment/unenrollment, and ownership transfers.

## 25.3.2

## 25.3.1

## 25.3.0

## 25.2.0

### Minor Changes

- ccd638d: Improved shared RPC override handling across TypeScript services.

### Patch Changes

- 360db52: Fixed `timeout()` to clear its internal `setTimeout` when the wrapped promise settles, preventing lingering timers from keeping the Node.js event loop alive.

## 25.1.0

### Patch Changes

- b930534: Added oxlint as a fast first-pass linter and converted imports to type-only where appropriate to resolve import cycle warnings.

## 25.0.0

### Minor Changes

- 52ce778: A `LazyAsync` helper was added to `@hyperlane-xyz/utils` for safe, deduplicated async initialization. It replaces the scattered pattern of `if (!cached) { cached = await init(); } return cached` with an approach that deduplicates concurrent callers, clears state on errors to allow retries, and supports reset capability. Consumer packages were migrated to use this utility.

## 24.0.0

### Minor Changes

- 9dc71fe: Added forward-compatible enum validation to prevent SDK failures when the registry contains new enum values. Added `Unknown` variants to `ProtocolType`, `TokenType`, `IsmType`, `HookType`, `ExplorerFamily`, and `ChainTechnicalStack` enums. Exported `KnownProtocolType` and `DeployableTokenType` for type-safe mappings.

### Patch Changes

- 57461b2: The arrow wrapper in fetchWithTimeout was replaced with a bound method to prevent closure from capturing surrounding scope and keeping large objects alive for the lifetime of the AbortSignal timeout. Removed duplicate dead code from SDK.
- d580bb6: fix: provide common bech32 method
- bde05e9: Fixed GCP logging configuration not being applied to SDK components like SmartProvider. When createServiceLogger initializes a GCP logger, it now also updates rootLogger so child loggers inherit the GCP config.

## 23.0.0

### Minor Changes

- 52fd0f8: Added StandardHookMetadata utilities: `formatStandardHookMetadata()` for building hook metadata, `parseStandardHookMetadata()` for parsing all fields, `extractRefundAddressFromMetadata()` and `hasValidRefundAddress()` for refund address helpers.

### Patch Changes

- a10cfc8: ISM update test coverage was improved by creating a shared test factory that works across AltVM protocols (Cosmos, Aleo, Radix). The factory supports explicit test skipping configuration through a `skipTests` parameter, making protocol-specific limitations clear in test configuration rather than hidden in implementation.

  Aleo address handling was fixed to properly support ISM unsetting. The `isZeroishAddress` regex now matches Aleo null addresses both with and without program ID prefix. The `fromAleoAddress` helper was updated to handle addresses without the '/' separator. The `getSetTokenIsmTransaction` method now converts zero addresses to `ALEO_NULL_ADDRESS` before processing.

## 22.0.0

### Minor Changes

- 66ef635: Added `mapAllSettled` helper to @hyperlane-xyz/utils for typed parallel operations with key-based error tracking. Migrated Promise.allSettled patterns across sdk, cli, infra, and rebalancer packages to use the new helper.
- 3aec1c4: Added `timedAsync` utility for trace-level timing instrumentation of async operations.

### Patch Changes

- b892d63: Created new `@hyperlane-xyz/metrics` package to consolidate Prometheus metric utilities across the monorepo. Includes shared gauge definitions, metric update functions, balance utilities, metrics server, pushgateway utilities, and types. Added `tryFn` utility to `@hyperlane-xyz/utils`.

## 21.1.0

## 21.0.0

### Patch Changes

- 0bce4e7: Fixed an issue with starknet addresses validation

## 20.1.0

### Minor Changes

- 11fa887: Upgrade TypeScript from 5.3.3 to 5.8.3 and compilation target to ES2023
  - Upgraded TypeScript from 5.3.3 to 5.8.3 across all packages
  - Updated compilation target from ES2022 to ES2023 (Node 16+ fully supported)
  - Converted internal const enums to 'as const' pattern for better compatibility
  - Updated @types/node from ^18.14.5 to ^20.17.0 for TypeScript 5.7+ compatibility
  - Fixed JSON imports to use required 'with { type: "json" }' attribute (TS 5.7+ requirement)
  - No breaking changes to public API - all changes are internal or non-breaking

## 20.0.0

### Patch Changes

- b3ebc08: Use stringifyObject in writeJson and writeYaml for proper ethers BigNumber serialization. Rename removeEndingSlash to removeTrailingSlash.

## 19.13.0

## 19.12.0

### Minor Changes

- af2cd1729: Support reading ReorgEvent object from validator buckets.
- e37100e2e: Add new `@hyperlane-xyz/utils/fs` submodule with filesystem utilities for Node.js. Includes functions for reading/writing JSON and YAML files, path resolution, directory management, and format-agnostic file operations. This submodule is not suitable for browser use.

### Patch Changes

- 08cf7eca9: Parse starknet addresses before validating with regex

## 19.11.0

## 19.10.0

### Minor Changes

- c2a64e8c5: feat: add setTokenHook to altvm interface

### Patch Changes

- aad2988c9: Export Logger type from utils for explicit typing in deploy-sdk

## 19.9.0

### Minor Changes

- 8c027d852: Let retryAsync() to break the retry loop for non-recoverable errors

## 19.8.0

### Minor Changes

- 2ed21c97d: Fix bug in the address detection logic that prevented radix localnet addresses to be recognized as valid radix addresses
- 78ff6cd47: add new methods for altvm interface
- 3f75ad86d: Add `inKubernetes` util fn.

## 19.7.0

## 19.6.0

### Minor Changes

- 419e16910: add the objDiff function to determine the field with primitive values that are different or not present when comparing 2 objects of the same type

## 19.6.0-beta.0

### Minor Changes

- 419e16910: add the objDiff function to determine the field with primitive values that are different or not present when comparing 2 objects of the same type

## 19.5.0

### Minor Changes

- 312826d10: Updated the AltVM provider connect interface so that it can optionally accept extra params needed for instantiating the provider

## 19.4.0

### Patch Changes

- 5a4e22d34: Bump @solana/web3.js dependency explicitly from ^1.95.4 to ^1.98.4.

## 19.3.0

## 19.2.0

## 19.1.1

## 19.1.0

## 19.0.0

### Major Changes

- 32479e139: feat: add AltVM interface

### Minor Changes

- 8eab305bd: chore: add transactionToPrintableJson to altvm interface
- e42a0e8e1: chore: updated AltVM interface

## 18.3.0

### Minor Changes

- 2c47e1143: Update `pick` method to correctly represent the type of the returned object
- 6b8419370: export radix ism module

### Patch Changes

- c41bc3b93: fix cosmos native bytes to address

## 18.2.0

## 18.1.0

## 18.0.0

### Minor Changes

- cfc0eb2a7: Add radix explorer type

## 17.0.0

### Major Changes

- 8c15edc67: Added Radix Protocol Type

### Patch Changes

- e0bda316a: Ignore dynamic import in webpack builds

## 16.2.0

## 16.1.1

## 16.1.0

## 16.0.0

## 15.0.0

### Minor Changes

- 451f3f6c3: Support pino-pretty in development
- a33c8abd4: Implement `convertToScaledAmount` for amounts that need scaling

## 14.4.0

## 14.3.0

## 14.2.0

## 14.1.0

## 14.0.0

### Patch Changes

- 7ad8e394c: fix starknet token adapter

## 13.4.0

### Minor Changes

- 0ec92f775: Update starknet dependency from v6 to v7.
- ec8d196d9: Fix CosmosNative address parsing
- bacf16a80: Export yaml eslint config

## 13.3.0

## 13.2.1

### Patch Changes

- 72887f7: Update to ethers v5.8.0.

## 13.2.0

## 13.1.1

### Patch Changes

- ba4deea: Revert workspace dependency syntax.

## 13.1.0

### Minor Changes

- f41f766: Add sort-yaml-arrays eslint rule

## 13.0.0

### Minor Changes

- 0de63e0: Add Starknet address and tx utils

## 12.6.0

### Minor Changes

- d182d7d: Adds the sortArraysInObject function to properly sort arrays in an object recursively given an optional sort function
- b360802: Add the isCosmosIbcDenomAddress function and improve the config expansion logic to correctly format the destination gas

## 12.5.0

## 12.4.0

## 12.3.0

### Minor Changes

- 7500bd6fe: implemented cosmos protocol type and cosmos token adapter

## 12.2.0

## 12.1.0

## 12.0.0

## 11.0.0

### Major Changes

- 3b060c3e1: Stub new CosmosModule ProtocolType.

## 10.0.0

### Minor Changes

- b8d95fc95: implement custom ESLint rule for restricted imports from exports

## 9.2.1

## 9.2.0

## 9.1.0

## 9.0.0

### Major Changes

- 4df37393f: Added minimal support for Starknet networks (for successful registry build)

## 8.9.0

### Minor Changes

- 05f89650b: Added utils for fetching extra lockboxes data from a xERC20 warp route
- 3518f8901: Add ZERO_ADDRESS_HEX_32 constant.

## 8.8.1

## 8.8.0

## 8.7.0

## 8.6.1

## 8.6.0

## 8.5.0

## 8.4.0

## 8.3.0

## 8.2.0

## 8.1.0

## 8.0.0

### Minor Changes

- 79f8197f3: Added `isPrivateKeyEvm` function for validating EVM private keys

### Patch Changes

- 8834a8c92: Require concurrency > 0 for concurrentMap

## 7.3.0

## 7.2.0

### Minor Changes

- fa6d5f5c6: Add toUpperCamelCase and deepFind functions

## 7.1.0

### Minor Changes

- 0e285a443: Add an isRelativeUrl function

## 7.0.0

### Major Changes

- f48cf8766: Upgrade Viem to 2.2 and Solana Web3 to 1.9
  Rename `chainMetadataToWagmiChain` to `chainMetadataToViemChain`

### Patch Changes

- e6f9d5c4f: Added a mustGet helper

## 6.0.0

### Major Changes

- e3b97c455: Detangle assumption that chainId == domainId for EVM chains. Domain IDs and Chain Names are still unique, but chainId is no longer guaranteed to be a unique identifier. Domain ID is no longer an optional field and is now required for all chain metadata.

## 5.7.0

### Patch Changes

- e104cf6aa: Dedupe internals of hook and ISM module deploy code
- 04108155d: fix median utils func + add test
- 39a9b2038: Filter undefined/null values in invertKeysAndValues function

## 5.6.2

### Patch Changes

- 5fd4267e7: Supported non-32 byte non-EVM recipients when sending warps from Sealevel
- a36fc5fb2: fix: isObject utils fn should return only boolean value

## 5.6.1

## 5.6.0

### Minor Changes

- 29341950e: Adds new `core check` command to compare local configuration and on chain deployments. Adds memoization to the EvmHookReader to avoid repeating configuration derivation

### Patch Changes

- f1712deb7: Fix objMerge implementation

## 5.5.0

### Minor Changes

- 2afc484a2: Migrate fetchWithTimeout from widgets to utils
  Add objSlice function and improve types for objMerge
  Add isUrl function

## 5.4.0

### Minor Changes

- 4415ac224: Add Gnosis safe transaction builder to warp apply

## 5.3.0

### Minor Changes

- 746eeb9d9: Add parseTokenMessage util for decoding warp route transfers

### Patch Changes

- 50319d8ba: Ensure runWithTimeout cleans up after itself properly

## 5.2.1

## 5.2.0

### Minor Changes

- d6de34ad5: Add sortArraysInConfig method, normalizeConfig implementation to call sortArraysInConfig after current behavior
- 291c5fe36: Add addBufferToGasLimit for gas limit buffer calculations

## 5.1.0

## 5.0.0

### Major Changes

- 488f949ef: Upgrade CosmJS libs to 0.32.4

### Minor Changes

- 388d25517: Added HyperlaneRelayer for relaying messages from the CLI
- dfa908796: set the errorMessage argument as required for assert util function

### Patch Changes

- 1474865ae: Replace `configDeepEquals` with improve `deepEquals`

## 4.1.0

## 4.0.0

## 3.16.0

## 3.15.1

## 3.15.0

## 3.14.0

## 3.13.0

### Minor Changes

- 0cf692e73: Implement metadata builder fetching from message

## 3.12.0

### Minor Changes

- 69de68a66: Implement aggregation and multisig ISM metadata encoding

## 3.11.1

## 3.11.0

### Minor Changes

- b63714ede: Convert all public hyperlane npm packages from CJS to pure ESM
- af2634207: Moved Hook/ISM config stringify into a general object stringify utility.

### Patch Changes

- 2b3f75836: Add objLength and isObjEmpty utils

## 3.10.0

### Minor Changes

- 96485144a: SDK support for ICA deployment and operation.
- 4e7a43be6: Replace Debug logger with Pino

## 3.9.0

## 3.8.2

## 3.8.1

### Patch Changes

- 5daaae274: Prevent warp transfers to zero-ish addresses

## 3.8.0

### Minor Changes

- 9681df08d: Add `WarpCore`, `Token`, and `TokenAmount` classes for interacting with Warp Route instances.

  _Breaking change_: The params to the `IHypTokenAdapter` `populateTransferRemoteTx` method have changed. `txValue` has been replaced with `interchainGas`.

## 3.7.0

## 3.6.2

## 3.6.1

### Patch Changes

- 3c298d064: Add isAddress function to check if string matches EVM, Cosmos, or Solana address formats
- df24eec8b: Fix for address utils falsy fallbacks
- 78e50e7da: addressToBytes32 changed to work for all protocol types

## 3.6.0

## 3.5.1

## 3.5.0

## 3.4.0

### Patch Changes

- fd4fc1898: - Upgrade Viem to 1.20.0
  - Add optional restUrls field to ChainMetadata
  - Add deepCopy util function
  - Add support for cosmos factory token addresses

## 3.3.0

## 3.2.0

## 3.1.10
