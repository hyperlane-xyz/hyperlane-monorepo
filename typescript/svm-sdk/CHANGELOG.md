# @hyperlane-xyz/sealevel-sdk

## 46.1.0

### Minor Changes

- c3235bc: Sealevel writer flows were changed to read through the signer's connection instead of one built from chain metadata:

  - A required `getProvider()` method was added to `ISigner`. It returns a provider that reads through the same connection the signer submits transactions through. The Sealevel, Cosmos, Radix, Aleo, Starknet and Tron signers and `MockSigner` were made to implement it by returning themselves.
  - The context of every `ProtocolProvider.create*ArtifactManager` method gained an optional `readProvider` (`ArtifactManagerReadContext`), which a protocol may use to read through the caller's connection. Only the Sealevel provider was made to use it; the other protocol providers were left ignoring it. `createMailboxArtifactManager` and `createValidatorAnnounceArtifactManager` gained an optional context, and `createFeeArtifactManager` was changed to take a `FeeArtifactManagerContext` (`FeeReadContext` plus `readProvider`).
  - `SealevelProtocolProvider` artifact managers were made to read through `readProvider.getRpc()` when a Sealevel `readProvider` is given and to reject any other provider. Without a `readProvider` they still read through the multi-URL failover client.
  - The deploy-sdk writer factories (`createWarpTokenWriter`, `createCoreWriter`, `createIsmWriter`, `createHookWriter`, `createFeeWriter`) and the `WarpTokenWriter` and `CoreWriter` constructors were made to pass `signer.getProvider()` as `readProvider`, including to the nested ISM, hook and fee readers. Reads on non-Sealevel chains were left unchanged.
  - `createIsmReader`, `createHookReader` and `createFeeReader`, and the `WarpTokenReader` and `CoreArtifactReader` constructors, gained an optional `readProvider` in their context. Read-only flows that pass none still read through the failover client.

### Patch Changes

- 73d6d9b: Composite ISM update transactions were built for the current on-chain owner instead of the deploy signer. The owner account of every UpdateConfig, SetDomainIsm, RemoveDomainIsm and TransferOwnership instruction, the size-chunking fee payer and each transaction's fee payer were set to the owner read from chain, so an ISM owned by another key or a multisig could be updated by that owner.
- 73d6d9b: Composite ISM pause and unpause transactions were built for the current on-chain owner instead of the deploy signer. The owner account of the Pause and Unpause instructions and the transaction fee payer were set to the owner read from chain, so an ISM owned by another key or a multisig could be paused and unpaused by that owner.
- 5ae28be: Sealevel reads were made resilient to RPC throttling and outages:

  - Artifact managers created by `SvmProtocolProvider` were switched to a read client that fails over across every configured RPC URL instead of using only the first.
  - HTTP 429/502/503/504 responses, network failures and 20s attempt timeouts were made retryable, up to 4 attempts within a 60s per-request deadline.
  - A failed URL was put on cooldown for the wait the server asks for (`Retry-After`, else `RateLimit-Reset` / `X-RateLimit-Reset`, else 15s, capped at 1 minute), shared by the clients of one provider instance.
  - A URL answering 401/403 was made to be skipped for the rest of the request; other errors and caller aborts propagate unchanged.
  - Retry logs were made to identify a URL only by its index and host, never its path, query or credentials.
  - The first RPC URL was required to be a valid http(s) URL without embedded credentials; invalid backup URLs are skipped with a warning and duplicate URLs are kept once.
  - Low-level writers were changed to read through the signer's RPC. deploy-sdk writer orchestration still reads through the failover client; that was deferred to a separate change.
  - Program version queries were changed to use the fallback simulation payer only when the owner-paid simulation itself fails, not on RPC errors.
  - Warp token type detection was changed to fetch its four type-specific PDAs with one `getMultipleAccounts` call.

- Updated dependencies [5ae28be]
- Updated dependencies [d4c9095]
- Updated dependencies [c3235bc]
- Updated dependencies [369b16b]
  - @hyperlane-xyz/utils@46.1.0
  - @hyperlane-xyz/forking-sdk@10.0.5
  - @hyperlane-xyz/provider-sdk@12.0.0

## 46.0.0

### Patch Changes

- e927ec6: The minimum zod version was raised to 4.6.7, which bounds memory use when validating oversized constrained collections (GHSA-mrhx-c7xc-m3w5).
- Updated dependencies [ce47020]
- Updated dependencies [4ce76cb]
- Updated dependencies [f32ac07]
- Updated dependencies [e927ec6]
- Updated dependencies [e927ec6]
  - @hyperlane-xyz/utils@46.0.0
  - @hyperlane-xyz/provider-sdk@11.0.4
  - @hyperlane-xyz/forking-sdk@10.0.4

## 45.2.0

### Patch Changes

- c520224: Invariant regular expressions were reused across calls, redundant URL parsing was removed from RPC-header and explorer helpers, and independent token reads were overlapped with bounded concurrency and failure draining. URL normalization, validation, and dependent read ordering were preserved.
- a72f027: Exported lightweight SHA-256 hashes and byte lengths for every embedded SVM program so consumers can verify program artifacts without bundling their bytes.
- Updated dependencies [aa84958]
- Updated dependencies [c520224]
  - @hyperlane-xyz/utils@45.2.0
  - @hyperlane-xyz/forking-sdk@10.0.3
  - @hyperlane-xyz/provider-sdk@11.0.3

## 45.1.0

### Patch Changes

- d3b865d: The embedded Sealevel source hash was refreshed after the program-linked Rust crates were pinned to their current version; program bytes are unchanged.
  - @hyperlane-xyz/utils@45.1.0
  - @hyperlane-xyz/forking-sdk@10.0.2
  - @hyperlane-xyz/provider-sdk@11.0.2

## 45.0.1

### Patch Changes

- 35d3002: Prevented atomic local rebalancing bridges from replacing trusted remote token routers during enrollment. Preserved standing-quote reads when an uninitialized SVM quote PDA was prefunded with an empty system account.
  - @hyperlane-xyz/utils@45.0.1
  - @hyperlane-xyz/forking-sdk@10.0.1
  - @hyperlane-xyz/provider-sdk@11.0.1

## 45.0.0

### Major Changes

- 4e2ab65: Added `SealevelRoutingMessageIdMultisigIsmReader`, `SealevelRoutingMessageIdMultisigIsmWriter` and `SealevelRoutingMessageIdMultisigIsmWriterConfig` to the Sealevel SDK, which read and write a message-id multisig ISM holding an independent validator set and threshold per origin domain. The writer enforces per-domain caps of 24 validators and a threshold of 8 when writing a domain (on create, and for added or changed domains on update, not for unchanged on-chain domains), and the reader and writer take a non-empty list of candidate domain ids. They replace `SealevelMessageIdMultisigIsmReader`, `SealevelMessageIdMultisigIsmWriter` and `SealevelMultisigIsmConfig`, which were removed. The multisig ISM set-validators and transfer-ownership instruction builders now take `Address` owners.

  `NonEmptyArray`, `nonEmptyArray` and `isNonEmptyArray` were added to `@hyperlane-xyz/utils`. `@hyperlane-xyz/provider-sdk/ism` exports `DomainMultisigConfig` and `RoutingMessageIdMultisigIsmArtifactConfig`.

- 74001ec: The Sealevel SDK was migrated to the stricter shared TypeScript configuration.

### Minor Changes

- 43f89c6: Added the Sealevel-only `routingMessageIdMultisigIsm` ISM type, a single deployment holding an independent message-id multisig (validators and threshold) per origin domain, keyed by chain name in config.

  - `@hyperlane-xyz/sealevel-sdk`: the ISM artifact manager reads and writes the new type with `SealevelRoutingMessageIdMultisigIsmReader` and `SealevelRoutingMessageIdMultisigIsmWriter` from the known domain ids it is given, and reports a deployed multisig ISM program as the new type. The flat `messageIdMultisigIsm` type is rejected with an error pointing at the new one.
  - `@hyperlane-xyz/provider-sdk`: `IsmType.ROUTING_MESSAGE_ID_MULTISIG` and `RoutingMessageIdMultisigIsmConfig` were added to the ISM config union, and `createIsmArtifactManager` accepts an optional context carrying a non-empty `knownDomainIds` array. A new ISM is deployed when the expected config drops a domain that exists on chain, since the program cannot remove one. Only domains of chains known to the `ChainLookup` are detected, since the program's domain accounts cannot be enumerated. A new ISM is also deployed when the on-chain owner was renounced and the expected domains or owner differ, since the ISM can no longer be updated. `ChainLookup` gained a required `getKnownDomainIds` member returning the set of domain ids of all known chains. The shared `assertValidDomainRoutingMultisig` validator was added for a single domain's threshold and duplicate-validator invariants. Converting a config with a chain name unknown to the `ChainLookup` into an artifact now throws instead of skipping the domain.
  - `@hyperlane-xyz/deploy-sdk`: ISM validation accepts the new type on Sealevel only and rejects the flat `messageIdMultisigIsm` type there up front, and the known domain ids from `ChainLookup.getKnownDomainIds()` are passed to the ISM artifact manager.
  - `@hyperlane-xyz/sdk`: `IsmType.ROUTING_MESSAGE_ID_MULTISIG` was added with `RoutingMessageIdMultisigIsmConfig` and `RoutingMessageIdMultisigIsmConfigSchema` as new `IsmConfig` members. The EVM ISM factory rejects the type. `altVmChainLookup` and `ChainMetadataResolver` expose `getKnownDomainIds`.
  - `@hyperlane-xyz/cli`: `warp deploy`, `warp apply`, `warp read`, `warp check` and `core deploy` work with the new ISM from config files. Removing a domain from the config deploys a fresh ISM and repoints the router.

- 4c644c0: Sealevel process configuration was extended to support multiple address lookup tables, and warp ALT generation was updated to include custom ISM accounts.

### Patch Changes

- b83bac5: Added a Kit-native mailbox claim builder that composes with v0 and v1 signers. Used the legacy adapter's configured mailbox and documented replenishing rent backing after a rent increase.
- ee50f43: A composite ISM's `rateLimited.recipient` was resolved from its warp router instead of being hand-written. Tooling derived the value on both deploy and apply because a wrong recipient failed at delivery time indistinguishably from a rate-limit trip. Resolution covered expanded compound artifacts such as `domainRoutingIsm.domains` and composite nodes nested under `aggregation`, `amountRouting`, and `routing`/`fallbackRouting` domain overrides. Exhaustive artifact traversal was added so future compound artifact types must declare their nested ISMs before compiling.

  `CompositeIsmConfigSchema` was changed to accept a `rateLimited` node without a `recipient` while continuing to reject an explicitly zero value. `WarpTokenWriter.create` was changed to reject any written-out recipient on a new composite ISM, since the router address only became available during deployment. `WarpTokenWriter.update` was changed to reject a recipient that differed from the router while accepting a matching value, preserving `warp read` → apply idempotency.

  AltVM warp routes were created without an ISM, then the configured ISM was resolved and attached through the regular update path, matching the existing fee flow. The high-level SDK preserved declarative AltVM ISM configs for this artifact path instead of pre-deploying them. NEW ISMs were deployed after the router address became available; DEPLOYED and UNDERIVED roots were reused without deployment.

  The generic warp writer retained signer ownership through deferred ISM and fee attachment, then transferred ownership to the configured owner as the final protocol-writer update. This kept direct Artifact API creation working when the configured owner differed from the signer.

  Nested artifact states within a NEW parent were preserved independently: NEW descendants were resolved and deployed, DEPLOYED descendants were validated and retained as references, and UNDERIVED descendants remained opaque. DEPLOYED roots were reused unchanged during warp creation and rejected if their declarative config contained a NEW descendant that would otherwise be silently ignored.

  A `rateLimited` node was rejected outright in a mailbox default ISM at two layers: `CoreConfigSchema` failed parsing, and `CoreWriter.create`/`CoreWriter.update` asserted before emitting a transaction. The SDK schema guard used one typed, exhaustive visitor across SDK ISM containers and composite-node containers, while retaining distinct predicates for EVM `rateLimitedIsm` and composite `rateLimited` nodes.

  `assertValidCompositeIsmArtifact` in sealevel-sdk continued requiring a non-zero recipient as the last line of defence, and its message was updated to explain automatic warp-route resolution.

  provider-sdk gained canonical `IsmType` discriminants plus contextual `resolveIsmArtifact`, `resolveRateLimitedIsmRecipients`, `assertRateLimitedIsmRecipientsUnset`, and `assertIsmSupportedAsMailboxDefault` from `@hyperlane-xyz/provider-sdk/ism`. Contextual address conversion used the shared protocol-detecting `addressToBytes32` utility, keeping provider-sdk free of Sealevel address assumptions.

- 12678bc: Added opt-in Sealevel v1 sending and configurable receipt reads per chain. V1 transactions moved compute limits and priority fees into the header and enforced version-specific size limits, while other SVMs retained v0 defaults.

  Separated v1 sending activation from RPC read support, preserved v0 offline governance, and carried caller-configured heap and loaded-data budgets across transaction versions.

- 9a59116: Updated Solana clients to versions with transaction v1 codecs while preserving existing transaction-version defaults.
- 7e357be: Reduced RPC requests when deriving warp-route process ALTs by deriving composite ISM domain addresses without reading domain state. Preserved recursive fallback ISM coverage and per-origin accounts.
- 5e7cc26: Regenerated the embedded Sealevel programs after the shared Rust dependency lockfile was updated.
- 5a3ec14: The embedded Sealevel source hash was refreshed after workspace-only Rust changes; program bytes are unchanged.
- b83bac5: Regenerated embedded programs from their production dependencies using a canonical build path and pinned compiler. Excluded host-test crates from source fingerprints and checked rebuilt ELF hashes in CI to detect stale binaries.
- Updated dependencies [ee50f43]
- Updated dependencies [12678bc]
- Updated dependencies [9a59116]
- Updated dependencies [28eda66]
- Updated dependencies [43f89c6]
- Updated dependencies [4e2ab65]
- Updated dependencies [4ad4577]
- Updated dependencies [e3844b0]
- Updated dependencies [f64f992]
  - @hyperlane-xyz/provider-sdk@11.0.0
  - @hyperlane-xyz/utils@45.0.0
  - @hyperlane-xyz/forking-sdk@10.0.0

## 44.0.2

### Patch Changes

- @hyperlane-xyz/utils@44.0.2
- @hyperlane-xyz/forking-sdk@9.0.2
- @hyperlane-xyz/provider-sdk@10.0.2

## 44.0.1

### Patch Changes

- f269e03: Zod was updated to 4.5.4 to prevent function-valued default factories from running during schema cycle detection and compilation.
- Updated dependencies [f269e03]
  - @hyperlane-xyz/provider-sdk@10.0.1
  - @hyperlane-xyz/forking-sdk@9.0.1
  - @hyperlane-xyz/utils@44.0.1

## 44.0.0

### Patch Changes

- Updated dependencies [6fbe5ad]
  - @hyperlane-xyz/utils@44.0.0
  - @hyperlane-xyz/forking-sdk@9.0.0
  - @hyperlane-xyz/provider-sdk@10.0.0

## 43.0.0

### Major Changes

- 8bcc7ab: Zod was upgraded to 4.5.2 across the TypeScript workspace. Public schemas and validation types were migrated to Zod 4, recursive fee configuration types were made explicit, application entrypoints adopted compiled parsing, and validation errors were changed to use Zod 4's built-in formatting.

### Minor Changes

- 60fc463: Added authenticated HTTP registry signers for standard EVM, Safe EIP-712, and Sealevel transactions.

### Patch Changes

- Updated dependencies [8bcc7ab]
- Updated dependencies [7cf9c01]
  - @hyperlane-xyz/provider-sdk@9.0.0
  - @hyperlane-xyz/utils@43.0.0
  - @hyperlane-xyz/forking-sdk@8.1.5

## 42.0.0

### Patch Changes

- @hyperlane-xyz/utils@42.0.0
- @hyperlane-xyz/forking-sdk@8.1.4
- @hyperlane-xyz/provider-sdk@8.1.3

## 41.3.1

### Patch Changes

- @hyperlane-xyz/utils@41.3.1
- @hyperlane-xyz/forking-sdk@8.1.3
- @hyperlane-xyz/provider-sdk@8.1.2

## 41.3.0

### Patch Changes

- @hyperlane-xyz/utils@41.3.0
- @hyperlane-xyz/forking-sdk@8.1.2
- @hyperlane-xyz/provider-sdk@8.1.1

## 41.2.0

### Minor Changes

- bd4e5f0: Added a VM-agnostic impersonated submitter so `warp apply` can apply owner-authorized governance transactions against a fork without holding the impersonated authority's key. As with the EVM impersonated submitter, `warp apply` still requires an operator signer key — impersonation only removes the need for the impersonated account's own key.

  - Added `SvmImpersonatingSigner` (exported as `SealevelImpersonatingSigner`) to `@hyperlane-xyz/sealevel-sdk`: it pays fees from a fixed public fork-only account and leaves the impersonated account's signature slot empty, which only a skip-signature-verification fork accepts. It is scoped to the configured `userAddress` — every unsigned required-signer slot must belong to that account, so it is not an unrestricted signature bypass. Sealevel signer internals moved to a shared `BaseSvmSigner`; `SvmSigner` behavior is unchanged.
  - Relocated `AltVMJsonRpcSubmitter` and `AltVMImpersonatedSubmitter` into `@hyperlane-xyz/provider-sdk` (browser-safe) as sibling subclasses of a shared base, and added an `impersonatedAccount` submitter config variant. `@hyperlane-xyz/deploy-sdk` re-exports `AltVMJsonRpcSubmitter` for backwards compatibility.
  - Implemented `createSubmitter` for Sealevel (`jsonRpc` and `impersonatedAccount`) and wired the `impersonatedAccount` submitter into the CLI AltVM submitter factories.

### Patch Changes

- Updated dependencies [bd4e5f0]
  - @hyperlane-xyz/provider-sdk@8.1.0
  - @hyperlane-xyz/forking-sdk@8.1.1
  - @hyperlane-xyz/utils@41.2.0

## 41.1.0

### Minor Changes

- 0adcbb2: Added local mainnet forking support for Solana (Sealevel) warp routes and made the `warp fork` engine VM-agnostic.

  - Introduced `@hyperlane-xyz/forking-sdk`, a VM-agnostic forking abstraction: the `IForkManager<TConfig>` interface, a `ForkManagerRegistry` keyed by `ProtocolType`, a `buildForkedChainMetadata` orchestration routine, and readiness/port helpers. Depends only on `@hyperlane-xyz/provider-sdk` and `@hyperlane-xyz/utils`.
  - Added a node-only `@hyperlane-xyz/sealevel-sdk/fork` subpath (isolated from the main entry so browser/edge consumers are unaffected): a mode-typed `SurfpoolNode` controller (fork/network/offline) that runs a locally-installed `surfpool` binary, an `SvmForkManager` that forks a Solana RPC via surfpool and replays `PrintableSvmTransaction[]` governance txs under skip-signature-verification, and an `SvmRawForkConfigSchema` fork-config parser.
  - Reworked the CLI `warp fork` command to dispatch per protocol through `forking-sdk`: EVM chains fork with anvil (extracted into an `EvmForkManager`, behavior unchanged) and Sealevel chains fork with surfpool, with per-protocol fork-config parsing. A Sealevel warp route can now be forked and its governance transactions replayed and validated with `warp check` before being submitted on-chain or through a Squads multisig.
  - Hardened the `HttpServer.start()` used to serve the forked registry: it now awaits the `listening` event and rejects on a bind failure (instead of only logging), so a caller can observe the failure and tear down. The CLI `warp fork` command uses this to kill every fork node if the registry server cannot start, and redacts the upstream RPC URL (which may carry credentials) from any surfaced anvil error.
  - Note: `warp fork` on a Sealevel route requires a locally-installed `surfpool` binary (`>= 1.5.0`) on `PATH` — there is no Docker fallback in the CLI. Install a pinned, checksum-verified `surfpool` release (`>= 1.5.0`) from https://github.com/txtx/surfpool/releases (verify the archive's SHA-256) rather than piping the mutable installer to a shell. The `surfpool/surfpool:1.5.0` Docker image is used only by the SDK's own test suite.

### Patch Changes

- Updated dependencies [0adcbb2]
  - @hyperlane-xyz/forking-sdk@8.1.0
  - @hyperlane-xyz/utils@41.1.0
  - @hyperlane-xyz/provider-sdk@8.0.4

## 41.0.0

### Patch Changes

- Updated dependencies [fa19409]
  - @hyperlane-xyz/utils@41.0.0
  - @hyperlane-xyz/provider-sdk@8.0.3

## 40.0.0

### Patch Changes

- @hyperlane-xyz/utils@40.0.0
- @hyperlane-xyz/provider-sdk@8.0.2

## 39.1.0

### Patch Changes

- Updated dependencies [4976bb1]
  - @hyperlane-xyz/utils@39.1.0
  - @hyperlane-xyz/provider-sdk@8.0.1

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

- 6793396: Fixed SVM warp-route program upgrades failing transaction simulation on clusters where the `enable_extend_program_checked` feature gate is inactive (e.g. Solana mainnet-beta). `prepareProgramUpgrade` queried the feature gate and emitted the legacy `ExtendProgram` (variant 6) instruction when the checked variant was unavailable, and clamped the program-data extend up to the loader's 10240-byte minimum instead of requesting the exact deficit (which the loader rejects). Added a generic `isFeatureActive` gate checker and a `program-extend-upgrade` e2e that exercised the unchecked extend path end-to-end against a feature-deactivated validator.

  Fixed the extend and upgrade racing the same slot when a `warp apply` both bumped `contractVersion` and set a fee: the loader rejects an Upgrade in the slot its program-data was extended ("Program was deployed in this block already"), and a program is not invocable in the slot it is upgraded. A generic `waitForSlotAdvance` hint was added to `SvmTransaction` and honored in `SvmSigner.send` — it polls until the cluster slot advances past the confirmed transaction's slot before reporting the send done, so the next transaction executes in a strictly later slot. `prepareProgramUpgrade` set the hint on the extend and upgrade transactions, guaranteeing extend → upgrade → config each land in separate slots. The signer stayed protocol-generic (no upgrade-specific logic) and the transactions remained emitted for export/multisig flows.

  `SvmSigner.signAndSend` surfaced the on-chain program logs from a failed preflight simulation (logged at `error` before rethrowing) so a failed apply shows why the transaction reverted (e.g. insufficient lamports, custom program errors) instead of a bare "Transaction simulation failed". `AltVMJsonRpcSubmitter` logged each transaction's annotation at `info` while submitting, matching the EVM `MultiProvider.sendTransaction` output.

  `prepareProgramUpgrade` clamped the program-data extend down to the remaining account headroom when growing to the loader's 10240-byte minimum would exceed Solana's 10 MiB account-data limit — the loader permits a sub-minimum extend that consumes exactly the remaining space — and failed fast with a clear message only when the new binary cannot fit the account at all, instead of letting an over-cap request produce an opaque on-chain loader error. `transactionToPrintableJson` carried the `waitForSlotAdvance` sequencing hint into its exported JSON, so file/Squads flows — where an external executor signs and submits the extend, upgrade, and config transactions — retained the directive to wait for the cluster slot to advance past each hinted transaction's confirmation slot before submitting the next one.

- Updated dependencies [4ef1fde]
- Updated dependencies [735793b]
  - @hyperlane-xyz/provider-sdk@8.0.0
  - @hyperlane-xyz/utils@39.0.0

## 38.0.0

### Minor Changes

- 961a89d: Two new CLI commands for managing offchain-signed warp fee quotes were added: `hyperlane warp quote create` submits a standing signed quote (`--ttl` in seconds, must be > 0) against a deployed `OffchainQuotedLinearFee` leaf on EVM or SVM, and `hyperlane warp quote read` enumerates the standing quotes stored on every supported chain in a warp route (or a single `--chain`), with an optional `--recipients` array to additionally probe non-router recipient addresses on protocols with non-enumerable storage (EVM). Output renders bytes32 sentinels (`TARGET_ROUTER_NONE`, `DEFAULT_CROSS_COLLATERAL_ROUTER`, `WILDCARD_RECIPIENT`) as labels with ISO timestamps and an `expired` flag. The CLI bridges EVM and AltVM via a single `factories.ts` switch (EVM doesn't implement `ProtocolProvider`), shared by both commands. Underneath, `@hyperlane-xyz/sdk` adds `EvmQuoteArtifactManager` / `EvmQuoteWriter` / `EvmQuoteReader` / `EvmPrivateKeyQuoteSigner` against the EIP-712 typed-data layout plus a `buildFeeReadContextFromWarpDeployConfig` helper that bypasses AltVM token-type validation; `@hyperlane-xyz/sealevel-sdk` adds the equivalent `SvmQuote*` surface against the SVM fee-program's `SubmitQuote` instruction and exports `resolveFeeSalt`; `@hyperlane-xyz/provider-sdk` defines the cross-VM interfaces (`IRawWarpQuoteArtifactManager`, `RawQuoteSigner`, `enumerateWarpQuoteCandidates`, `ReadStandingQuotesOpts`). For cross-collateral routes, `warp quote create` resolves the target router leaf from the destination's `remoteRouters` then `crossCollateralRouters` then the DEFAULT fallback, and accepts a `--target-router` override (destination-native address) to target a specific router-keyed leaf. `--quote-signer-key` also reads from the `HYP_QUOTE_SIGNER_KEY` env var, and a standing-quote submission that is an on-chain no-op (an equal-or-newer quote already exists) now warns instead of reporting success.

### Patch Changes

- Updated dependencies [961a89d]
  - @hyperlane-xyz/provider-sdk@7.2.0
  - @hyperlane-xyz/utils@38.0.0

## 37.0.0

### Major Changes

- 97e8ca1: SVM IGP fee config integration was added to the SVM SDK. SvmIgpHookReader was updated to surface the on-chain Igp.fee_config (signers + domainId + minIssuedAt) via the new feeConfig field on SvmDeployedIgpHook, and to expose the signer list through provider-sdk's IgpHookConfig.quoteSigners. SvmIgpHookWriter.create() and update() were updated to reconcile the multi-VM quoteSigners shape with on-chain state, mirroring EVM IGP semantics (undefined ⇒ leave on-chain state untouched, [] ⇒ keep fee_config Some without signers, [...] ⇒ initialize and/or Add/Remove diff). Clearing fee_config to None was intentionally left out of the declarative diff. The writer was wired to version-gate against the program's GetProgramVersion response (post-upgrade version when an upgrade fires in the same update) and to reject domain_id drift.

  Breaking change: SvmIgpHookWriterConfig was extended to require domainId, and SvmHookArtifactManager (exported as SealevelHookArtifactManager) was updated to take domainId as a required second constructor argument. SvmProtocolProvider was updated to thread chainMetadata.domainId through automatically, mirroring SvmMailboxConfig and SvmValidatorAnnounceConfig. The IGP program upgrade flow was wired through the writer using the existing prepareProgramUpgrade helper, hoisted out of warp/ into a shared deploy/program-upgrade.ts.

  Low-level codecs and instruction builders for the seven new IGP fee instructions were added: SetIgpQuoteConfig, SetIgpQuoteSigner, SetIgpMinIssuedAt, SubmitIgpQuote, CloseIgpTransientQuote, CloseIgpStandingQuote, and GetIgpQuoteAccountMetas. The IgpFeeConfig codec, IgpStandingQuote / IgpTransientQuote account decoders, the corresponding standing- and transient-quote PDA derivers, and WILDCARD_SENDER / WILDCARD_DOMAIN constants were promoted to public exports. SvmSignedQuote and GetIgpQuoteAccountMetasInput codecs were added with full encode/decode round-trip coverage.

  The provider-sdk IgpHookConfig was extended with optional contractVersion and quoteSigners fields, mirroring the EVM IgpSchema. Several previously private helpers were promoted to shared homes to support the new code without duplication: readAddress / readOptionAddress / ascii8 were moved into codecs/account-data.ts, and decodeBTreeSetH160 / decodeSetQuoteSignerOperation were colocated with the existing encoders in codecs/fee.ts. The svm-sdk unit-test runner glob was widened to src/\*_/_.unit-test.ts to pick up colocated codec / hook tests.

  The CLI gained `hyperlane hook deploy`, `hyperlane hook read`, and `hyperlane hook apply` commands, working across EVM and Alt-VM chains (including Sealevel IGP hooks with the fee config above). The shared read/parse/validate logic was extracted into a validateAndParseHookConfig helper so deploy and apply cannot drift, and the deploy path's config parse-error message was unified to lowercase "Invalid hook config".

### Minor Changes

- df34a68: TS SDK and CLI support was added for the Sealevel-only Composite ISM program (`hyperlane-sealevel-composite-ism`), a single program that stores an entire ISM tree — `TrustedRelayer`, `MultisigMessageId`, `Aggregation`, `Test`, `Pausable`, `AmountRouting`, `RateLimited`, `Routing`, and `FallbackRouting` nodes — in one PDA, in place of the many separately-deployed ISM contracts EVM uses. `hyperlane core`/`hyperlane warp` `deploy`/`apply`/`read`/`check` now work with a `compositeIsm` config the same as any other ISM type, config-file (YAML/JSON) input only.

  `@hyperlane-xyz/sdk` gained `IsmType.COMPOSITE` and a recursive `CompositeIsmNodeConfigSchema`/`CompositeIsmConfigSchema` mirroring the Rust CLI's config-file representation one-to-one; sub-nodes are inline Borsh data, not separate deployments, so only `routing`/`fallbackRouting.domains` (chain-name keyed, config-file-only) get diffed into per-domain instructions. The `ModuleType` enum was also fixed to use explicit values and gained `OP_L2_TO_L1`, `POLYMER`, and `COMPOSITE` members — it was previously auto-numbered and had silently drifted out of sync with `IInterchainSecurityModule.sol`'s enum, a pre-existing bug found while adding `COMPOSITE`.

  `@hyperlane-xyz/provider-sdk` gained the Artifact-API mirror of the composite ISM tree (domain-ID keyed), a `mergeIsmArtifacts` branch that treats `compositeIsm` as self-diffing (skips the generic Artifact recursion since sub-nodes aren't independently addressed), and recursive chain-name/domain-ID conversion in `ismConfigToArtifact`/`ismArtifactToDerivedConfig`.

  `@hyperlane-xyz/sealevel-sdk` gained the bulk of the new code: a hand-rolled Borsh codec for `IsmNode`/`CompositeIsmStorage`/`DomainIsmStorage` verified byte-for-byte against the Rust program's own serialization, PDA derivation for the shared VAM storage seed and per-domain seed, instruction builders for all seven mutating instructions, `SvmCompositeIsmReader`/`Writer`, a `detectIsmType()` probe, and the compiled program bytes embedded via the existing `program:build`/`program:generate` pipeline. `SvmCompositeIsmWriter.create()`'s `Initialize` call now passes `skipPreflight: true`, matching `SvmTestIsmWriter`'s existing workaround for a solana-test-validator race where preflight simulation can reject a just-deployed program with "Unsupported program id". A new `composite-ism.e2e-test.ts` exercises create/read, root updates, pause/unpause, ownership transfer, and routing-domain diffing end-to-end against a real local validator.

  `@hyperlane-xyz/deploy-sdk` registered `compositeIsm` as a supported, mutable ISM type and wired its writer's `update()` into the generic `IsmWriter`.

- cc4bdb6: `hyperlane core apply` was extended to upgrade the Sealevel mailbox program. A new optional `contractVersion` field was added to `MailboxArtifactConfig` (cross-VM) and `CoreConfigSchema` and threaded through the writer stack: `SvmMailboxReader.read` populated it from the on-chain `GetProgramVersion` instruction, `SvmMailboxWriter.update` ran `prepareProgramUpgrade` as the first step when an upgrade was needed, and the deploy-sdk `CoreWriter` / `CoreArtifactReader` forwarded the field through the `update` path. The `create` path deliberately did not forward it, so a fresh deploy installed whatever binary the SDK bundled rather than triggering a program upgrade mid-deploy. `EvmCoreReader.deriveCoreConfig` populated `contractVersion` from `Mailbox.PACKAGE_VERSION()` so the field round-tripped through `core read` for EVM as well as Sealevel. The EVM sentinel-version logic that was duplicated across `EvmCoreReader`, `EvmWarpRouteReader`, and `EvmTokenAdapter` was extracted into a shared `fetchPackageVersion` helper and `LEGACY_PACKAGE_VERSION` constant in the sdk's `utils/contract`. The svm-sdk's three per-program version fetchers (warp / IGP / mailbox) were unified behind a single shared internal `queryProgramVersionWithOwnerFallback` helper; the helper adopted warp's throw-on-fallback-failure semantic so real RPC errors were no longer masked as pre-versioned programs. Localnet test suites airdropped the (still-exported) `FALLBACK_SIMULATION_PAYER` in their `before()` to keep production-style reads (owners with no SOL) working in tests.
- 262073e: The Sealevel SDK gained first-class encoders for the bytes the offchain quote signer hashes into a `SvmSignedQuote`: `encodeSvmFeeQuoteContext` (44-byte Leaf/Routing or 76-byte Cross-Collateral context, discriminated by `targetRouter`), `encodeSvmIgpQuoteContext` (68-byte IGP context), and `encodeSvmIgpQuoteData` (33-byte IGP pricing data). `encodeFeeDataStrategy` plus the `FeeStrategyKind` / `SvmFeeDataStrategy` / `SvmFeeParams` types were also surfaced so consumers can produce the warp `data` slot without reaching past the SDK. The fee-program wildcard sentinels `WILDCARD_AMOUNT` (`u64::MAX`) and `wildcardRecipient()` (a factory returning a fresh `[0xFF; 32]`) were exported so offchain signers can mirror the on-chain `_matchesTransient` wildcard pattern when a field isn't fixed at sign time.

  `signSvmQuote` was changed to take `issuedAt` and `expiry` as `bigint` unix seconds instead of pre-encoded 6-byte `Uint8Array`s — the encoding moved inside the helper so the on-chain u48 BE wire format stays an implementation detail. The returned `SvmSignedQuote.issuedAt` / `.expiry` keep the existing `Uint8Array` shape consumed by `encodeSvmSignedQuote`. `signSvmQuote` and `encodeSvmIgpQuoteContext` were also updated to accept plain base58 strings for pubkey inputs (`feeAccount`, `payer`, `feeTokenMint`, `sender`); parsing happens internally so consumers don't import `address` from `@solana/kit` directly.

- c4b3ff5: SVM Address Lookup Table (ALT) support and the public transfer-remote instruction builders needed to drive offchain-quoted fees + quoted IGP gas payments were added.

  `SealevelAddressLookupTableReader` / `SealevelAddressLookupTableWriter` were introduced as an `ArtifactReader`/`Writer` pair over the on-chain ALT program. The writer's `create()` chunks extends, optionally freezes, and polls for activation (`tx_slot > last_extended_slot`) before returning so callers can use the new ALT in the very next tx. `update()` is idempotent — it computes the address diff (set-based, append-only), returns `[]` when the on-chain state already matches expected, and throws only when the requested mutation is unsatisfiable. The config shape is `{ frozen: boolean, addresses: Address[] }`; the on-chain authority is surfaced read-only via `SealevelDeployedAlt.authority`. `SealevelTransaction.addressLookupTables` accepts a plain `Address[]` of ALT pubkeys — the signer fetches each table's entries (`concurrentMap`) and assembles kit's `AddressesByLookupTableAddress` internally, then threads it through both `buildTransactionMessage` and `transactionToPrintableJson` (the Squads / offline-signing path previously inlined ALT-resolvable accounts and could exceed the 1232-byte packet limit).

  `getTokenTransferRemoteInstruction` (collateral / native / synthetic) and `getCrossCollateralTransferRemoteToInstruction` were added as public builders. Both accept optional `fee` and `igp.quoted` sections; the IGP section supports Legacy and Quoted modes against both `Igp` and `OverheadIgp` types, with the warp's sender program id captured in `IgpQuotedExtension.senderProgramId`. The CC remote path now correctly uses the mailbox dispatch authority (the CC-specific dispatch authority is for the local `HandleLocal` CPI path only), and the CC state PDA is marked readonly.

  `@solana-program/address-lookup-table` was added as a runtime dependency.

- 31f8b51: Added cross-VM plumbing for the warp orchestrator to thread a warp route's settlement asset into its paired fee config at deploy and update time:
  - `BaseFeeConfig` and `SyntheticWarpArtifactConfig` gained an optional `token` field, populated by the SVM synthetic warp reader/writer with the adapter-deployed mint PDA.
  - The deploy-sdk warp orchestrator deployed the warp first and then the fee with the resolved settlement asset, attaching it via the existing update path so per-asset setup (notably SVM beneficiary ATA creation via the new `buildBeneficiaryAtaIx`) ran against the now-known mint.
  - SVM leaf-fee readers returned params in bps shape with raw values carried alongside, and `shouldDeployNewFee` was rewritten around a semantic params comparison so apply/enroll round-trips no longer spuriously redeployed the fee.
  - The SVM fee writers only emitted a standalone beneficiary-ATA-create transaction when the ATA did not already exist on-chain (via the new `beneficiaryAtaExists` helper), so a no-op update converged to zero transactions and a fee-bearing deploy no longer force-sent an owner-signed ATA transaction through the deployer signer.
  - `computeRemoteRoutersUpdates` kept the current on-chain destination gas for an existing router when the expected config omitted it (and defaulted to `'0'` for new routers), instead of zeroing it.
  - The altVM branch of `executeWarpDeploy` deployed each warp as the deployer signer (intermediate owner), mirroring the EVM deployer, so post-deploy cross-chain router enrollment stayed authorized by the deployer key and ownership was handed to the configured owner during enrollment.

- 5122e71: A per-token-type ALT management surface for SVM warp routes was added. Each token type (native, collateral, synthetic, cross-collateral) gets a reader + writer pair (e.g. `SvmNativeTokenAltReader` / `SvmNativeTokenAltWriter`); the reader owns `deriveWarpRouteAddresses`, `read`, and `check` and only needs a `SealevelAddressLookupTableReader`, while the writer adds `create` and requires the signer-backed `SealevelAddressLookupTableWriter`. Dispatch-by-type is exposed through `SvmWarpAltManager.createWriter(type, options?)` and `SvmWarpAltReader.createReader(type)`, built via the public `createWarpAltManager` / `createWarpAltReader` factories that accept `ChainMetadataForAltVM`. Each writer's `create` emits frozen ALTs — a chain-shared `core` bucket (mailbox + IGP) and one-or-more `warpSpecific` buckets (warp PDAs + plugin static + fee/IGP cascades) split into chunks of `ALT_MAX_ADDRESSES` so cross-collateral routes with large domain × router fan-out stay under the on-chain 256-address cap. `createWriter` accepts an optional `existingCoreAlt: string` that, when supplied, is stored on the writer ctor and reuses that address as the core slot instead of creating a new one — letting callers regenerate only the warp-specific ALTs while a still-valid core survives.

### Patch Changes

- Updated dependencies [df34a68]
- Updated dependencies [cc4bdb6]
- Updated dependencies [31f8b51]
- Updated dependencies [97e8ca1]
  - @hyperlane-xyz/provider-sdk@7.1.0
  - @hyperlane-xyz/utils@37.0.0

## 36.0.0

### Major Changes

- 9bdab1d: SVM warp route fee integration was added. Warp token writers wired SetFeeConfig into the create and update flows with fee PDA validation, and readers were updated to surface the on-chain fee config. The token account decoder was extended to read the trailing Option<FeeConfig> field. Program version detection was added via GetProgramVersion simulation, gating explicit program upgrades that emit ExtendProgramChecked and Upgrade against the deployed BPF Loader v3 program. A contractVersion field was added to the provider-sdk warp config types, and compare-versions was promoted to the workspace catalog.

### Minor Changes

- aa41ce4: SVM fee program management was added to the SVM SDK with full create, read, and update support for all 6 fee types (linear, regressive, progressive, offchainQuotedLinear, routing, crossCollateralRouting). The provider-sdk fee types were refactored with a FeeParams discriminated union (bps vs raw), PascalCase FeeType/FeeStrategyType values, expanded DerivedFeeConfig with resolved bigint fields, and a required FeeReadContext parameter on createFeeArtifactManager. Shared BPS fee utilities (computeBps, bpsToRawFeeParams, constants) were consolidated into provider-sdk as the single source of truth — sdk and svm-sdk now import from provider-sdk. The EVM SDK TokenFeeType was converted from enum to const object for structural compatibility. Legacy pre-fee program bytes were preserved for upgrade testing. The repeated account-decoding boilerplate in the fee and token decoders was consolidated into a shared decodeDiscriminatedAccount helper.
- 2f9d783: CLI warp deploy and warp apply commands were wired to drive SVM fee program lifecycles. A new tokenFeeInputToFeeConfig mapping was added to bridge EVM SDK fee config inputs to provider-sdk fee types, and tokenFee was plumbed through validateWarpConfigForAltVM so YAML configs flow into the multi-VM deploy/update path. The fee config input schema gained an optional beneficiary field so operators can set a beneficiary distinct from the owner; tokenFeeInputToFeeConfig now respects it (defaulting to owner when omitted) instead of forcing beneficiary = owner. tokenFeeInputToFeeConfig also now prefers raw maxFee/halfAmount over the schema's derived bps when both are present, so YAML configs authored as raw round-trip without silent bps conversion. The four SVM fee writers were switched to deploy programs with exact-byte-length data accounts (matching the warp token writer convention), halving the rent paid for each fee program. SvmWarpArtifactManager is now publicly exported from sealevel-sdk. provider-sdk now exports `DEFAULT_CROSS_COLLATERAL_FEE_ROUTER_KEY` from `@hyperlane-xyz/provider-sdk/warp` for downstream CLI/test code that needs to reference the wildcard cross-collateral target-router slot without depending on the main SDK.
- 5a5968f: A new Sealevel on-chain program (`composite-ism`) is added that supports a tree-structured ISM config with multisig, aggregation, routing, fallback routing, amount routing, pausable, trusted relayer, and rate-limited node types. Relayer support for building Sealevel composite ISM metadata is also added.

### Patch Changes

- Updated dependencies [9cd7606]
- Updated dependencies [aa41ce4]
- Updated dependencies [2f9d783]
- Updated dependencies [9bdab1d]
  - @hyperlane-xyz/utils@36.0.0
  - @hyperlane-xyz/provider-sdk@7.0.0

## 35.2.0

### Patch Changes

- @hyperlane-xyz/utils@35.2.0
- @hyperlane-xyz/provider-sdk@6.1.1

## 35.1.0

### Minor Changes

- d1b6f0a: Added new hook deploy command

### Patch Changes

- Updated dependencies [d1b6f0a]
  - @hyperlane-xyz/provider-sdk@6.1.0
  - @hyperlane-xyz/utils@35.1.0

## 35.0.1

### Patch Changes

- Updated dependencies [da1cfb1]
  - @hyperlane-xyz/utils@35.0.1
  - @hyperlane-xyz/provider-sdk@6.0.4

## 35.0.0

### Patch Changes

- @hyperlane-xyz/utils@35.0.0
- @hyperlane-xyz/provider-sdk@6.0.3

## 34.0.0

### Patch Changes

- @hyperlane-xyz/utils@34.0.0
- @hyperlane-xyz/provider-sdk@6.0.2

## 33.1.1

### Patch Changes

- @hyperlane-xyz/utils@33.1.1
- @hyperlane-xyz/provider-sdk@6.0.1

## 33.1.0

### Patch Changes

- Updated dependencies [bfe4d2e]
  - @hyperlane-xyz/provider-sdk@6.0.0
  - @hyperlane-xyz/utils@33.1.0

## 33.0.2

### Patch Changes

- b864cca: Multi-VM fee type support was added to provider-sdk and deploy-sdk. Fee types (linear, regressive, progressive, offchainQuotedLinear, routing, crossCollateralRouting) were defined with Config API and Artifact API variants. FeeReader and FeeWriter with required FeeReadContext were added to deploy-sdk. Fee was integrated into warp types and the warp writer update flow. All protocol providers received createFeeArtifactManager stubs.
- Updated dependencies [b864cca]
- Updated dependencies [1f918d0]
  - @hyperlane-xyz/provider-sdk@5.1.0
  - @hyperlane-xyz/utils@33.0.2

## 33.0.1

### Patch Changes

- @hyperlane-xyz/utils@33.0.1
- @hyperlane-xyz/provider-sdk@5.0.3

## 33.0.0

### Patch Changes

- @hyperlane-xyz/utils@33.0.0
- @hyperlane-xyz/provider-sdk@5.0.2

## 32.0.1

### Patch Changes

- @hyperlane-xyz/utils@32.0.1
- @hyperlane-xyz/provider-sdk@5.0.1

## 32.0.0

### Major Changes

- 3dc6367: Core query methods (getIsmType, getRoutingIsm, getHookType, etc.) were removed from the IProvider interface and extracted into standalone query functions in each SDK. isMessageDelivered was kept on the interface to enforce all providers implement it.

  Starknet get\*Transaction methods were extracted into standalone tx builder functions (mailbox-tx.ts, ism-tx.ts, hook-tx.ts, warp-tx.ts) with their own parameter types, removing the dependency on provider-sdk Req/Res types.

  Tron and Aleo providers and signers had all get\*Transaction and action methods removed. Old e2e tests replaced with artifact API equivalents.

  76 Req/Res types were removed from provider-sdk altvm.ts, reducing it from 587 to 243 lines.

- fa08f2a: IProvider and ISigner interfaces were slimmed to their minimal surface. IProvider was reduced from 53 to 22 query-only methods by removing all get\*Transaction methods. ISigner was reduced from 36 to 5 infrastructure methods by removing all action methods (createMailbox, setDefaultIsm, enrollRemoteRouter, etc.). Transaction building is now handled exclusively by artifact managers using concrete class methods or standalone helper functions.

  Throwing stubs were removed from SVM, Cosmos, Radix, and Starknet provider/signer implementations. Old action-method-based e2e tests were replaced with artifact API equivalents. Cosmos routing ISM writer was fixed to handle domain route updates correctly via remove + re-add.

### Patch Changes

- ab17263: Fixed Solana-origin `warp send` by adding a legacy @solana/web3.js to @solana/kit transaction conversion layer. SDK adapters return legacy Transaction objects, but the SvmSigner expects kit-format instructions. The conversion handles instruction format translation, compute budget preservation, and extra signer (Keypair→TransactionSigner) conversion. SvmReceipt was extended with transaction meta (logs) fetched after confirmation so extractMessageIds works for Solana transfers.
- Updated dependencies [3dc6367]
- Updated dependencies [fa08f2a]
  - @hyperlane-xyz/provider-sdk@5.0.0
  - @hyperlane-xyz/utils@32.0.0

## 31.2.1

### Patch Changes

- @hyperlane-xyz/utils@31.2.1
- @hyperlane-xyz/provider-sdk@4.3.4

## 31.2.0

### Patch Changes

- @hyperlane-xyz/utils@31.2.0
- @hyperlane-xyz/provider-sdk@4.3.3

## 31.1.0

### Patch Changes

- @hyperlane-xyz/utils@31.1.0
- @hyperlane-xyz/provider-sdk@4.3.2

## 31.0.1

### Patch Changes

- Updated dependencies [d5168fc]
  - @hyperlane-xyz/utils@31.0.1
  - @hyperlane-xyz/provider-sdk@4.3.1

## 31.0.0

### Patch Changes

- 44626fb: Enabled SVM cross-collateral token deployments in the CLI. Added `crossCollateral` to supported Alt-VM token types, allowing `warp deploy`, `warp combine`, and `warp apply` to work with SVM CC routes. Extracted `computeCrossCollateralRouterUpdates` into provider-sdk for cross-protocol reuse. Fixed CC-only gas preservation for domains transitioning from remote routers.
- eaac4ab: The sealevel ISM deploy flow was hardened by waiting for deployed programs to become visible and retrying initialization on chains that acknowledge deploys before the program is invokable.
- Updated dependencies [44626fb]
  - @hyperlane-xyz/provider-sdk@4.3.0
  - @hyperlane-xyz/utils@31.0.0

## 30.1.1

### Patch Changes

- @hyperlane-xyz/utils@30.1.1
- @hyperlane-xyz/provider-sdk@4.2.5

## 30.1.0

### Minor Changes

- 95c331e: Added cross-collateral token support to the SVM SDK, including create, read, and update operations for cross-collateral warp routes.

### Patch Changes

- b643062: Fixed serialized transaction output using the local keypair as fee payer instead of the actual authority (e.g. Squads vault). Added explicit feePayer field to SvmTransaction and set it on all update paths. Refactored IGP instruction builders to accept Address instead of TransactionSigner so the on-chain owner is used in serialized transactions.
  - @hyperlane-xyz/utils@30.1.0
  - @hyperlane-xyz/provider-sdk@4.2.4

## 30.0.0

### Major Changes

- 2a9b135: SvmSigner send/confirm flow was refactored with block-height-based polling, client-side rebroadcast, structured blockhash error detection via @solana/errors, and double-execution prevention for processed transactions. Program deployment write stages are now sent in parallel batches with retry on failure. Breaking: DeployStage requires a new `kind` field (DeployStageKind discriminant).

### Patch Changes

- Updated dependencies [37255ba]
- Updated dependencies [7646819]
  - @hyperlane-xyz/provider-sdk@4.2.3
  - @hyperlane-xyz/utils@30.0.0

## 29.1.0

### Patch Changes

- @hyperlane-xyz/utils@29.1.0
- @hyperlane-xyz/provider-sdk@4.2.2

## 29.0.1

### Patch Changes

- @hyperlane-xyz/utils@29.0.1
- @hyperlane-xyz/provider-sdk@4.2.1

## 29.0.0

### Minor Changes

- f0a33c6: Added `serializeUnsignedTransaction` to produce base58-encoded unsigned v0 transactions and messages compatible with the Rust Sealevel CLI output. `transactionToPrintableJson` now includes `transactionBase58`, `messageBase58`, and `annotation` fields alongside the existing human-readable format.

### Patch Changes

- 084c6b6: The TypeScript packages were updated to support TypeScript 6.0 and to make ambient type loading explicit so the future TypeScript 7.0 upgrade is smoother.
- Updated dependencies [3c6b1ad]
- Updated dependencies [084c6b6]
  - @hyperlane-xyz/utils@29.0.0
  - @hyperlane-xyz/provider-sdk@4.2.0

## 28.1.0

### Patch Changes

- 5caac66: Added `crossCollateral` warp token type to the provider-sdk type system. All protocol SDK artifact managers were updated to handle the new type in their exhaustive switches.
- Updated dependencies [5caac66]
  - @hyperlane-xyz/provider-sdk@4.1.0
  - @hyperlane-xyz/utils@28.1.0

## 28.0.0

### Patch Changes

- Updated dependencies [83767b9]
- Updated dependencies [a6b7bf3]
  - @hyperlane-xyz/provider-sdk@4.0.0
  - @hyperlane-xyz/utils@28.0.0

## 27.1.0

### Patch Changes

- Updated dependencies [b892e61]
- Updated dependencies [b892e61]
- Updated dependencies [b892e61]
  - @hyperlane-xyz/provider-sdk@3.1.0
  - @hyperlane-xyz/utils@27.1.0

## 27.0.0

### Minor Changes

- 22cb5cb: The `@hyperlane-xyz/sealevel-sdk` package (renamed from `@hyperlane-xyz/svm-sdk`) was published as a Solana/SVM client for Hyperlane Sealevel programs. It provides `SealevelProtocolProvider`, `SealevelProvider`, and `SealevelSigner` implementing the AltVM provider-sdk interfaces, along with warp token readers/writers (native, synthetic, collateral), ISM readers/writers (multisig message-ID, test), hook readers/writers (IGP, merkle tree), BPF program deployment/upgrade plans, PDA derivation utilities, and account decoders. ISM and hook deployment are not yet functional.

  `SealevelProtocolProvider` was registered in the deploy-sdk for `ProtocolType.Sealevel`, and `ProtocolType.Sealevel` was added to the CLI's supported protocols list, enabling `hyperlane warp deploy` for Solana chains.

### Patch Changes

- @hyperlane-xyz/utils@27.0.0
- @hyperlane-xyz/provider-sdk@3.0.1
