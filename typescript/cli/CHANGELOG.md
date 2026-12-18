# @hyperlane-xyz/cli

## 46.1.0

### Patch Changes

- a4ca589: Loaded chain metadata once per command so both providers used the same registry snapshot.
- 9841950: Removed redundant registry lookups when loading a warp route by its full ID.
- 88daf77: Resolved a warp route once during `warp check` and reused its core and deployment configs for chain selection.

## 46.0.0

### Minor Changes

- ee9486d: Added the `accessManager` submitter to submission strategies:
  - Any submitter, including CLI-only ones such as `file`, can be its `proposerSubmitter`.
  - `--relay` supports interchain account submitters whose `internalSubmitter` is an `accessManager` with a `jsonRpc` proposer. Receipts that dispatch no message are not relayed.
  - `warp apply --relay` also relays messages dispatched by fee and ownership transactions.
  - `warp apply` adds Safe Transaction Builder payloads from `timelockController` and `accessManager` results to the combined Safe bundle and writes the deferred `execute` transactions to the receipts file.
  - Added example strategies.
- 1f31dfc: Routers over Aevo xERC20 tokens were given a `TokenStandard` of their own, `EvmHypAevoXERC20`, which broke an exhaustive `Record<TokenStandard, ...>` or `switch` over it, and an SDK without it did not parse a route config that carries it. `EvmHypAevoXERC20Adapter` reported the limits of such a router like those of any other xERC20 router, from its authority, its cap and the amount it had minted and not burned, which it read through the undocumented getter behind the exported `AEVO_OUTSTANDING_SELECTOR`. What the router had bridged was that amount, not the supply of the token. The authority, the cap and that amount were read at one block, the latest one as `getBlock('latest')` reported it, so that a block that changes them while they are read was not seen in part, and `getLimits()` returned the four limits of the router from them. The burn maximum of a router with a cap was its cap, or the amount minted and not burned where that was beyond the cap, as the token bounds a burn by that amount and not by the cap, so the burn limit never exceeded it. The amount minted and not burned was read only where a limit needed it: the mint maximum, which the authority and the cap alone decide, and the mint limit and the burn maximum of a router without a cap did not read it, so a failure to read it did not fail them. An Aevo router needed no approval of its token for itself from the sender, as the burn of the token took no allowance.

  `warp deploy` and a `warp apply` that adds a chain wrote the standard of each EVM xERC20 router from its token, as the exported `deriveEvmXERC20Standard` gave it: `EvmHypAevoXERC20` for an Aevo token, and `EvmHypVSXERC20` for a Velodrome token, which was written as `EvmHypXERC20` before. For a re-exported Velodrome route, `WarpCore` and the rebalancer then limited a transfer to half of the buffer cap of its router, and its balance and limits metrics were labelled `EvmHypVSXERC20` where they were labelled `xERC20` and `EvmHypXERC20`, with the router as the `wallet_address` of its balance metric in place of the xERC20 token. `warp deploy` resolved the standards of all its routers before it deployed any, and reused them for the registry config. A `warp apply` that adds a chain resolved the standards of the chains that already existed before it deployed any token router, and where the token of one could not be read it kept the standard of its registry token, with a warning, if that token was still the configured token and of its token type, and aborted if it was not. It resolved the standard of each new chain before deploying its router, so that a chain whose token could not be read, such as an Aevo token without the outstanding getter, failed alone: the other new chains were deployed and saved to the registry, and the command then reported the failed chain. A route that deployed all its new chains together, with a hybrid hook and ISM, resolved the standards of all of them before it deployed any.

  `warp read` logged the limits of an Aevo router in the same table as the other xERC20 routers, read through `getLimits()`. It warned of an xERC20 router whose limits it could not read and left it out of the table, instead of failing before it derived any config. `getXERC20Info` of `@hyperlane-xyz/metrics` read an Aevo token through `getLimits()`, so that its four limits came from one block.

  `deriveXERC20TokenType` and `deriveEvmXERC20Standard` threw an `Error`, not an `UnknownXERC20TypeError`, for a token behind an EIP-1967 proxy whose implementation had no bytecode, as they did for a token address without any, instead of reading it as a token of no known type. `warp read` and `warp check` failed for a route whose xERC20 proxy had an implementation without bytecode, where they had warned and skipped its xERC20 config. `deriveEvmXERC20Standard` threw an `Error` naming the token and the selector for an Aevo token without the getter behind `AEVO_OUTSTANDING_SELECTOR`, instead of answering `EvmHypAevoXERC20` for a router whose limits and bridged supply could not be read, so that `warp deploy` failed for such a token before deploying any router, and a `warp apply` that adds a chain failed the new chain of such a token alone.

  `contractDouble`, the typed partial test double of a contract, was exported from `@hyperlane-xyz/sdk` for the tests of other packages.

- 73bd6f2: `xerc20 apply` reported that no updates were needed, or that its changes were applied, and exited 0 when the update of a chain had failed. It then exited 1 instead, submitted no transaction and named the failed chains, and `xerc20 read` exited 1 without printing any limits when a chain could not be read.

### Patch Changes

- 94917ea: Migrated Safe-hosted governance proposals and pending transaction operations to the Safe Queue Service before the legacy endpoints retire. Preserved support for custom Safe Transaction Services.
- b60bcbb: Updated warp send to confirm delivery directly on each destination chain through the SDK. Added CosmWasm delivery polling and Starknet RPC failover for delivery reads, and fixed Aleo RPC encoding for structured delivery keys.
- e927ec6: The yaml dependency was updated from 2.4.5 to 2.9.1, which fixes a stack overflow when parsing deeply nested YAML collections (GHSA-48c2-rrv3-qjmp).

## 45.2.0

### Minor Changes

- d0ec60c: Support for the combined `LayerZeroV2HookIsm` hook/ISM router was added:

  - The SDK gained `EvmLayerZeroV2HookIsmModule` and `EvmLayerZeroV2HookIsmReader`, the `layerZeroV2Hook` and `layerZeroV2Ism` config types, and Warp helpers that paired the hook and ISM leaves of a route into one mesh. One router was deployed per chain with its offchain lookup URLs, and every other chain was enrolled with its LayerZero endpoint ID, send and receive libraries, Executor config and send and receive ULN configs.
  - Pathway configs were typed: each Executor and ULN config was either `default`, which inherited the library's mutable default, or `override`, whose fields replaced the default individually. Every enrollment wrote the complete policy, encoding defaults as all-zero configs, so a reset to `default` or a library change never left an old override active. Reads reported the app configs and, separately, the effective configs after LayerZero applied the defaults.
  - The `expandNonDeployableHookIsms` reader option covered LayerZero hooks and ISMs, so LayerZero ISMs nested in aggregation and routing ISMs were derived as typed configs for Warp reads and relayer metadata.
  - `warp deploy` deployed and enrolled the mesh before the Warp routers, and `warp apply` reused compatible routers and added the enrollment and URL updates for reused routers to the apply transactions. `warp check` compared the enrolled LayerZero peers and endpoint IDs with the deployed counterparts, in addition to the pathway libraries and policy.
  - The relayer built CCIP-read metadata, `(receiveLibrary, packet)`, for the LayerZero router.
  - The pairing and materialization of combined hook/ISM leaves were shared between Wormhole and LayerZero. `pairCombinedHookIsmConfigs` and `materializeCombinedHookIsmWarpConfig` took the protocol's leaf matcher, `WORMHOLE_LEAF_MATCHER` or `LAYER_ZERO_V2_LEAF_MATCHER`, and `collectHookAddresses` and `collectIsmAddresses` collected the addresses of derived hook and ISM trees.
  - `EvmLayerZeroV2HookIsmModule.reconcileMesh` logged a warning naming every replaced router. Packets of messages dispatched through a replaced router named it as their sender or receiver, so they could not be verified once its replacement was installed, and transfers had to be paused and pending messages delivered before the returned transactions were submitted.
  - `EvmLayerZeroV2HookIsmModule` unenrolled remote routers whose domain was not in the registry by their numeric domain ID.
  - `EvmLayerZeroV2HookIsmModule.deployMesh` and `reconcileMesh` checked, before deploying anything, that the LayerZero domain ID of every pathway matched the ID reported by the remote chain's Endpoint.
  - LayerZero ISMs read by `EvmIsmReader`, and so by `warp read`, included the effective send and receive configs of every pathway, showing the DVNs, confirmations and Executor that secured a `default` pathway. `warp check` ignored these read-only values and compared the configured pathway policy.
  - The CLI examples gained `examples/layerzero/layerzero-warp-route.yaml`, a two-chain Warp route secured by the LayerZero hook/ISM. Its comments described the pathway fields, the configured and effective configs reported by `warp read`, and that `confirmations: 0` in a ULN override required zero confirmations instead of inheriting the library default.

- 48cd574: Support for the combined `WormholeVaaHookIsm` hook/ISM router was added:

  - The SDK gained `EvmWormholeHookIsmModule` and `EvmWormholeHookIsmReader`, the `wormholeHook` and `wormholeIsm` config types, and Warp helpers that paired the hook and ISM leaves of a route into one mesh. One router was deployed per chain, every other chain was enrolled with its Wormhole chain ID and the consistency level, custom base level and additional blocks it published with, and both leaves were replaced with the same local address before generic Warp processing.
  - `EvmHookReader` and `EvmIsmReader` gained an `expandNonDeployableHookIsms` option. Warp route reads enabled it on both readers, so Wormhole hooks nested in aggregation, routing, fallback-routing and amount-routing hooks, and Wormhole ISMs nested in aggregation, routing and amount-routing ISMs, were derived as typed configs. The relayer enabled it on its ISM reader to build metadata for nested Wormhole ISMs; other readers kept them as addresses.
  - Custom consistency levels were required to use a standard base level and at least one additional block.
  - Wormhole consistency levels matched the values the router accepted. A router published at `zeroFinalized` (0), `instant` (200), `safe` (201), `finalized` (202) or `custom` (203). An enrolled remote router was expected at any of those levels or at the Solana VAA levels 1 (confirmed) and 32 (finalized), listed in `WormholeVaaConsistencyLevel` and validated by `WormholeVaaConsistencyLevelSchema`. Custom base levels stayed limited to `instant`, `safe` and `finalized`. Every level was read back and re-encoded to the same value.
  - `warp deploy` deployed and enrolled the mesh before the Warp routers. `warp apply` reused compatible routers, redeployed routers whose immutable settings changed, and added the enrollment and URL updates for reused routers to the apply transactions. `warp check` reported drift in the enrolled remote routers, and reported each chain whose Wormhole hook and ISM were missing, duplicated or not the same router while still checking the enrollments between the remaining chains.
  - The relayer built CCIP-read metadata for the Wormhole router and included `origin_tx_hash` in CCIP-read POST requests, so a lookup service could find the origin transaction without the Explorer.
  - The final ownership pass of `warp deploy` described only the Wormhole router nodes of a route's hook and ISM by address, so a flow-control hybrid sharing an aggregation with the Wormhole router was handed to the route owner while the Wormhole router kept its own owner.
  - `EvmWormholeHookIsmModule.reconcileMesh` logged a warning naming every replaced router, since messages dispatched through a replaced router could not be verified once its replacement was installed, so transfers had to be paused and pending messages delivered before the returned transactions were submitted.
  - `warp deploy` and `warp apply` passed a `ContractVerifier` to the Wormhole mesh deployment, so newly deployed Wormhole routers were verified on the block explorer like the rest of the route.
  - `EvmWormholeHookIsmModule` unenrolled remote routers whose domain was not in the registry by their numeric domain ID.
  - The CLI examples gained `examples/wormhole/wormhole-warp-route.yaml`, a two-chain Warp route secured by the Wormhole hook/ISM.

### Patch Changes

- 46555e4: Kept core-update chain discovery read-only until signers were initialized, fixing hook and ISM deployments during updates to cores with ICA routers and provisioning the required enrollment and submission-strategy chains.
- bddc9b7: Provisioned the origin signers required by nested submission strategies during hook updates, allowing ICA-owned hooks to be updated from their controlling chain.
- c520224: Invariant regular expressions were reused across calls, redundant URL parsing was removed from RPC-header and explorer helpers, and independent token reads were overlapped with bounded concurrency and failure draining. URL normalization, validation, and dependent read ordering were preserved.

## 45.1.0

### Minor Changes

- 341418a: Signed reads were added for shielded token state on Seismic chains. `SeismicSigner.signedCall` issues an encrypted, EIP-712-signed `eth_call`; `MultiProviderAdapter` can carry Seismic chains' signers (`fromMultiProvider`, `setSeismicSigners`, `tryGetSeismicSigner`); `EvmTokenAdapter` reads the sender's own `balanceOf`/`allowance` as signed reads on Seismic when that signer is available. The CLI attaches the Seismic signers in `signerMiddleware`, so `warp send` from a Seismic origin no longer fails on shielded balance checks.

### Patch Changes

- 78a31fa: Resolved token discovery with transitive ARC imports, added Aleo v3 warp route support for ARC-22 token metadata and supply queries and documented deployment with compiled program overrides.

  Fixed empty Aleo view inputs and preserved decimal scaling for newly deployed warp route legs.

- b6fdd2d: Router-map key resolution for warp deploy configs was moved into the SDK as `resolveWarpDeployConfigRouterKeys` and reused by the CLI and infra warp checker.
- 447569f: CCTP V2 domain mappings were reconciled during warp route deployment and apply.

## 45.0.1

## 45.0.0

### Minor Changes

- 43f89c6: Added the Sealevel-only `routingMessageIdMultisigIsm` ISM type, a single deployment holding an independent message-id multisig (validators and threshold) per origin domain, keyed by chain name in config.

  - `@hyperlane-xyz/sealevel-sdk`: the ISM artifact manager reads and writes the new type with `SealevelRoutingMessageIdMultisigIsmReader` and `SealevelRoutingMessageIdMultisigIsmWriter` from the known domain ids it is given, and reports a deployed multisig ISM program as the new type. The flat `messageIdMultisigIsm` type is rejected with an error pointing at the new one.
  - `@hyperlane-xyz/provider-sdk`: `IsmType.ROUTING_MESSAGE_ID_MULTISIG` and `RoutingMessageIdMultisigIsmConfig` were added to the ISM config union, and `createIsmArtifactManager` accepts an optional context carrying a non-empty `knownDomainIds` array. A new ISM is deployed when the expected config drops a domain that exists on chain, since the program cannot remove one. Only domains of chains known to the `ChainLookup` are detected, since the program's domain accounts cannot be enumerated. A new ISM is also deployed when the on-chain owner was renounced and the expected domains or owner differ, since the ISM can no longer be updated. `ChainLookup` gained a required `getKnownDomainIds` member returning the set of domain ids of all known chains. The shared `assertValidDomainRoutingMultisig` validator was added for a single domain's threshold and duplicate-validator invariants. Converting a config with a chain name unknown to the `ChainLookup` into an artifact now throws instead of skipping the domain.
  - `@hyperlane-xyz/deploy-sdk`: ISM validation accepts the new type on Sealevel only and rejects the flat `messageIdMultisigIsm` type there up front, and the known domain ids from `ChainLookup.getKnownDomainIds()` are passed to the ISM artifact manager.
  - `@hyperlane-xyz/sdk`: `IsmType.ROUTING_MESSAGE_ID_MULTISIG` was added with `RoutingMessageIdMultisigIsmConfig` and `RoutingMessageIdMultisigIsmConfigSchema` as new `IsmConfig` members. The EVM ISM factory rejects the type. `altVmChainLookup` and `ChainMetadataResolver` expose `getKnownDomainIds`.
  - `@hyperlane-xyz/cli`: `warp deploy`, `warp apply`, `warp read`, `warp check` and `core deploy` work with the new ISM from config files. Removing a domain from the config deploys a fresh ISM and repoints the router.

### Patch Changes

- d36e4eb: Enabled accurate local Arc forks in the CLI for testing Arc transactions before deployment.
- 9a59116: Updated Solana clients to versions with transaction v1 codecs while preserving existing transaction-version defaults.

## 44.0.2

## 44.0.1

### Patch Changes

- f269e03: Zod was updated to 4.5.4 to prevent function-valued default factories from running during schema cycle detection and compilation.

## 44.0.0

### Major Changes

- 6fbe5ad: The Starknet TypeScript stack was upgraded from starknet.js v7 to v8.9.2 to support the JSON-RPC v0.9 endpoints. Account and Contract call sites were migrated to the v8 options-object constructors, fee estimation was updated to the new resourceBounds shape, and dispatch-event parsing now passes the required ABI parser. Starknet wallet dependencies were upgraded for starknet.js v8 compatibility, and the minimum supported Node.js version is now 22 across published runtime dependents.

### Patch Changes

- 85c44af: The temporary Zod 3 registry compatibility layer was removed after adopting the registry's Zod 4 schemas. Repeated server and config validators are now compiled once, and boolean-only checks use Zod's allocation-free validation path.

## 43.0.0

### Major Changes

- 8bcc7ab: Zod was upgraded to 4.5.2 across the TypeScript workspace. Public schemas and validation types were migrated to Zod 4, recursive fee configuration types were made explicit, application entrypoints adopted compiled parsing, and validation errors were changed to use Zod 4's built-in formatting.

### Minor Changes

- 60fc463: Added authenticated HTTP registry signers for standard EVM, Safe EIP-712, and Sealevel transactions.

## 42.0.0

### Minor Changes

- 9003bab: External EVM signer configs were added to transaction-file submission, and JSON-RPC submitters were extended with explicit signer injection and partial submission results.
- 1b136e1: Extended DelayedFlowRouterHookIsm auto-enrollment from `warp deploy` to `warp apply`:

  - `warp apply` now resolves one shared hybrid leaf from the paired hook and ISM trees, enrolls delayed-flow counterparts, and uses the same ordinary per-chain submitter path as other non-fee warp updates.
  - Each chain receives one ordered batch: upgrades, delayed-flow enrollment, hook installation, ISM installation, then router updates. Removal reverses the shared-instance operations so the ISM is removed before the hook. Operators must quiesce and drain the route because batches cannot execute atomically across chains.
  - Adding, replacing, removing, extending, and resuming interrupted hybrid updates were covered. Safe, ICA, timelock, file, and distinct fee submitters keep their existing behavior.
  - Preflight validation rejects partial delayed-flow routes, foreign legs, nonce-zero mailboxes, conflicting hybrid declarations, predicate wrappers, unsupported token types, zero peers, and delayed-flow routes with a non-zero ERC20 fee hook before deploying contracts.
  - Route-derived peers override stale read-derived in-route `remoteIsms`; configured external peers are retained. Unknown on-chain domains are surfaced by `warp check` and removed by `warp apply`.
  - Route-scoped CLI relaying was extended to discover installed delayed-flow instances from each EVM router's active hook tree, so `--warp-route-id` admits both token transfers and DFR preverification messages.
  - EVM update planning is no longer automatically retried because planning can deploy contracts before later reads fail. AltVM planning retains its existing retry behavior.

## 41.3.1

## 41.3.0

### Minor Changes

- 4a21153: Added deploy, read, check, and artifact support for `AtomicLocalRebalancingBridge`. ALRB artifacts used a dedicated non-transferable token standard and were excluded from ordinary Warp connections.

## 41.2.0

### Minor Changes

- bd4e5f0: Added a VM-agnostic impersonated submitter so `warp apply` can apply owner-authorized governance transactions against a fork without holding the impersonated authority's key. As with the EVM impersonated submitter, `warp apply` still requires an operator signer key — impersonation only removes the need for the impersonated account's own key.

  - Added `SvmImpersonatingSigner` (exported as `SealevelImpersonatingSigner`) to `@hyperlane-xyz/sealevel-sdk`: it pays fees from a fixed public fork-only account and leaves the impersonated account's signature slot empty, which only a skip-signature-verification fork accepts. It is scoped to the configured `userAddress` — every unsigned required-signer slot must belong to that account, so it is not an unrestricted signature bypass. Sealevel signer internals moved to a shared `BaseSvmSigner`; `SvmSigner` behavior is unchanged.
  - Relocated `AltVMJsonRpcSubmitter` and `AltVMImpersonatedSubmitter` into `@hyperlane-xyz/provider-sdk` (browser-safe) as sibling subclasses of a shared base, and added an `impersonatedAccount` submitter config variant. `@hyperlane-xyz/deploy-sdk` re-exports `AltVMJsonRpcSubmitter` for backwards compatibility.
  - Implemented `createSubmitter` for Sealevel (`jsonRpc` and `impersonatedAccount`) and wired the `impersonatedAccount` submitter into the CLI AltVM submitter factories.

## 41.1.0

### Minor Changes

- 0adcbb2: Added local mainnet forking support for Solana (Sealevel) warp routes and made the `warp fork` engine VM-agnostic.

  - Introduced `@hyperlane-xyz/forking-sdk`, a VM-agnostic forking abstraction: the `IForkManager<TConfig>` interface, a `ForkManagerRegistry` keyed by `ProtocolType`, a `buildForkedChainMetadata` orchestration routine, and readiness/port helpers. Depends only on `@hyperlane-xyz/provider-sdk` and `@hyperlane-xyz/utils`.
  - Added a node-only `@hyperlane-xyz/sealevel-sdk/fork` subpath (isolated from the main entry so browser/edge consumers are unaffected): a mode-typed `SurfpoolNode` controller (fork/network/offline) that runs a locally-installed `surfpool` binary, an `SvmForkManager` that forks a Solana RPC via surfpool and replays `PrintableSvmTransaction[]` governance txs under skip-signature-verification, and an `SvmRawForkConfigSchema` fork-config parser.
  - Reworked the CLI `warp fork` command to dispatch per protocol through `forking-sdk`: EVM chains fork with anvil (extracted into an `EvmForkManager`, behavior unchanged) and Sealevel chains fork with surfpool, with per-protocol fork-config parsing. A Sealevel warp route can now be forked and its governance transactions replayed and validated with `warp check` before being submitted on-chain or through a Squads multisig.
  - Hardened the `HttpServer.start()` used to serve the forked registry: it now awaits the `listening` event and rejects on a bind failure (instead of only logging), so a caller can observe the failure and tear down. The CLI `warp fork` command uses this to kill every fork node if the registry server cannot start, and redacts the upstream RPC URL (which may carry credentials) from any surfaced anvil error.
  - Note: `warp fork` on a Sealevel route requires a locally-installed `surfpool` binary (`>= 1.5.0`) on `PATH` — there is no Docker fallback in the CLI. Install a pinned, checksum-verified `surfpool` release (`>= 1.5.0`) from https://github.com/txtx/surfpool/releases (verify the archive's SHA-256) rather than piping the mutable installer to a shell. The `surfpool/surfpool:1.5.0` Docker image is used only by the SDK's own test suite.

## 41.0.0

## 40.0.0

## 39.1.0

## 39.0.0

### Minor Changes

- 4ef1fde: - `getMinGasForWarpDeploy` now lives on `IProvider` (per-chain) instead of the stateless `ProtocolProvider`. It is `async` and returns a FINAL native-denom amount rather than a mix of gas units and native amounts. It composes the base router deploy cost with additive deltas for detected features (cross-collateral extras, fee program deploy, custom ISM / hook / IGP deploy) driven by the warp config shape, and for gas-metered protocols multiplies gas units by the chain gas price.
  - `ChainMetadataForAltVM` gained an optional `gasPrice` field.
  - `ProviderBuilderFn` now takes a full `ChainMetadata` instead of `(rpcUrls, network)`.
  - The AltVM `IProvider.connect` and `ISigner.connectWithSigner` static factories now take `ChainMetadataForAltVM` as their first argument, replacing the previous `(rpcUrls, chainId, extraParams)` shape and the metadata-through-`extraParams` indirection.
  - The CLI warp-deploy preflight now sizes AltVM native-balance requirements from the composed per-chain deploy cost, so feature-heavy deploys are no longer silently under-funded, and chains without a gas price are no longer skipped for the warp-deploy path.
  - The AltVM warp-deploy base gas costs were calibrated from measured deploys (Sealevel from mainnet; Starknet, Aleo, and Radix from devnet base-router floors with safety margin), replacing the previous catastrophically-low placeholder constants that let preflight pass under-funded accounts.
  - The Starknet test fixture native token was corrected from ETH to STRK to match the production registry and the token the devnet actually charges fees in.

### Patch Changes

- 0573f57: `hyperlane warp alt create` was hardened after review:
  - Frozen ALTs are now persisted under the resolved warp route ID, so symbol-shorthand inputs no longer write to an ID that later `read`/`check` cannot find.
  - Token selection was made consistent with `warp alt check` (first entry per chain), so multi-token chains no longer produce false drift.
  - Successfully-frozen ALTs are persisted even when a sibling chain fails.
  - Re-running a fully-registered route without flags now exits cleanly instead of erroring.
  - A `--chain` that is not part of the warp route is now rejected instead of silently exiting 0.

## 38.0.0

### Minor Changes

- 961a89d: Two new CLI commands for managing offchain-signed warp fee quotes were added: `hyperlane warp quote create` submits a standing signed quote (`--ttl` in seconds, must be > 0) against a deployed `OffchainQuotedLinearFee` leaf on EVM or SVM, and `hyperlane warp quote read` enumerates the standing quotes stored on every supported chain in a warp route (or a single `--chain`), with an optional `--recipients` array to additionally probe non-router recipient addresses on protocols with non-enumerable storage (EVM). Output renders bytes32 sentinels (`TARGET_ROUTER_NONE`, `DEFAULT_CROSS_COLLATERAL_ROUTER`, `WILDCARD_RECIPIENT`) as labels with ISO timestamps and an `expired` flag. The CLI bridges EVM and AltVM via a single `factories.ts` switch (EVM doesn't implement `ProtocolProvider`), shared by both commands. Underneath, `@hyperlane-xyz/sdk` adds `EvmQuoteArtifactManager` / `EvmQuoteWriter` / `EvmQuoteReader` / `EvmPrivateKeyQuoteSigner` against the EIP-712 typed-data layout plus a `buildFeeReadContextFromWarpDeployConfig` helper that bypasses AltVM token-type validation; `@hyperlane-xyz/sealevel-sdk` adds the equivalent `SvmQuote*` surface against the SVM fee-program's `SubmitQuote` instruction and exports `resolveFeeSalt`; `@hyperlane-xyz/provider-sdk` defines the cross-VM interfaces (`IRawWarpQuoteArtifactManager`, `RawQuoteSigner`, `enumerateWarpQuoteCandidates`, `ReadStandingQuotesOpts`). For cross-collateral routes, `warp quote create` resolves the target router leaf from the destination's `remoteRouters` then `crossCollateralRouters` then the DEFAULT fallback, and accepts a `--target-router` override (destination-native address) to target a specific router-keyed leaf. `--quote-signer-key` also reads from the `HYP_QUOTE_SIGNER_KEY` env var, and a standing-quote submission that is an on-chain no-op (an equal-or-newer quote already exists) now warns instead of reporting success.
- 2208b91: - `QuotedTransferProvider` gained a `getQuotedTransferFee` method so display and submit call sites use the same protocol-agnostic entry point for offchain-quoted transfers.
  - `SealevelQuotedTransferProvider.getQuotedTransferFee` decodes the warp signed-quote `data` as a Borsh `FeeDataStrategy` (17 bytes, Linear-only) and applies the on-chain Linear formula at the transfer amount; the IGP signed-quote `data` decodes as a 33-byte `IgpQuoteData` (`token_exchange_rate ‖ gas_price ‖ token_decimals`) and the result is computed via `compute_gas_fee` against `tokenData.destination_gas` plus the per-destination `OverheadIgp.gas_overhead` (matching the on-chain `OverheadIgp::quote_gas_payment`).
  - `SealevelHypTokenAdapter.innerIgpFeeState` now exposes the resolved `gasOverheads` map alongside the inner-IGP account.
  - `WarpCore.getQuotedTransferFee` now takes `quotedTransfer: QuotedTransferProvider` — callers construct the provider themselves, mirroring `getTransferRemoteTxs({ quotedTransfer })`.
  - The EVM provider is refactored around a shared private `runQuoteExecute` helper and the dead `QuotedCallsParams.feeQuotes` reuse field is removed; both display and submit now invoke the `quoteExecute` eth_call independently (deterministic for a given `(quotes, clientSalt, block)`, so display ↔ submit results match within a block).
  - The `hyperlane warp send` CLI now unifies the preflight estimate behind `WarpCore.getQuotedTransferFee` for both EVM and Sealevel origins, logging the quoted IGP + token fee before submit.
  - The SVM fee-quoting service's CC quote-walker docstring is corrected to reflect that the on-chain CC submit handler enforces route scope via `CcQuoteFeeValidation::{Specific, Default}`; the `DEFAULT_ROUTER` transient-fallback behavior it describes already ships on `main`, and this change adds test coverage for it.
  - The Sealevel IGP fee computation normalizes the Borsh-decoded `destination_gas` and `gasOverheads` values (bn.js `BN` at runtime despite their `bigint` types) before arithmetic, so a `warp send` preflight on a fee-enabled SVM origin no longer crashes on the `BN`-vs-`bigint` type mismatch.
  - Legacy (non-upgraded) SVM IGP routes with no offchain `fee_config` now display the on-chain `quoteGasPayment` fee via the shared `SealevelHypTokenAdapter.quoteLegacyIgpGasPayment` helper instead of reporting IGP = 0, matching what the submit path pays.
  - `SealevelQuotedTransferProvider.getQuotedTransferFee` now skips IGP for same-domain (local) transfers — mirroring the submit path's local gate — so a local cross-collateral transfer no longer asserts on an unset `destination_gas`.
  - The SVM IGP fee computation now rejects a quote whose priced fee exceeds `u64`, mirroring the on-chain `as_u64()` narrowing, so preflight fails fast instead of displaying a fee the transfer could never pay.
  - Tests added for warp Linear strategy decode + IGP gas-fee math (12 new cases) and a CC DEFAULT_ROUTER cascade case in the SVM transfer-remote E2E.

## 37.0.0

### Minor Changes

- 262073e: `hyperlane warp send`'s offchain-quoting block was reworked to dispatch by origin protocol through the `QuotedTransferProvider` interface — EVM origins produced the legacy v1 `EvmQuotedTransferProvider` (wrapper-contract path), Sealevel origins produced a `SealevelQuotedTransferProvider` against the v2 fee-quoting API. The CLI internally reads the SVM warp route's `fee_config` to discover the fee program / fee-account PDA and wires up a `Connection` from `multiProtocolProvider.getSolanaWeb3Provider`. The `--fee-quoting-url` / `--fee-quoting-api-key` flags were extended to cover both protocols; no new SVM-prefixed flags. Mode (standing vs transient) is server-controlled — the SDK provider always sends a random client salt and infers mode from the response's `expiry === issuedAt` discriminator (the standalone `SealevelQuoteMode` export was removed since callers no longer pick the mode). Existing `quotedCalls` callers stay working via WarpCore's backcompat shim; new code should pass `quotedTransfer` directly. Validated end-to-end: 8 EVM warp-send e2e tests pass, the cross-chain SVM→EVM warp-send e2e passes against a live Solana validator, and the cross-chain CC EVM+SVM deploy/enroll suite passes.
- 5122e71: Three new CLI commands for managing SVM warp-route Address Lookup Tables were added: `hyperlane warp alt read` prints the on-chain contents of the ALTs registered for a warp route; `hyperlane warp alt check` diffs them against what the SDK would regenerate from on-chain state (non-zero exit on any diff); `hyperlane warp alt create` creates the frozen ALTs on-chain and persists their addresses to the registry via `registry.addWarpRoute`. All three accept `--warp-route-id` and optionally `--chain` to scope to a single SVM chain. `warp alt create` also accepts `--force` / `-f` to regenerate only the warp-specific ALTs while reusing the registered core ALT, and `--full-force` / `-F` to regenerate everything; without either flag, chains that already have ALT entries in the registry are skipped (existing frozen ALTs cannot be reclaimed).
- cc4bdb6: `hyperlane core apply` was extended to upgrade the Sealevel mailbox program. A new optional `contractVersion` field was added to `MailboxArtifactConfig` (cross-VM) and `CoreConfigSchema` and threaded through the writer stack: `SvmMailboxReader.read` populated it from the on-chain `GetProgramVersion` instruction, `SvmMailboxWriter.update` ran `prepareProgramUpgrade` as the first step when an upgrade was needed, and the deploy-sdk `CoreWriter` / `CoreArtifactReader` forwarded the field through the `update` path. The `create` path deliberately did not forward it, so a fresh deploy installed whatever binary the SDK bundled rather than triggering a program upgrade mid-deploy. `EvmCoreReader.deriveCoreConfig` populated `contractVersion` from `Mailbox.PACKAGE_VERSION()` so the field round-tripped through `core read` for EVM as well as Sealevel. The EVM sentinel-version logic that was duplicated across `EvmCoreReader`, `EvmWarpRouteReader`, and `EvmTokenAdapter` was extracted into a shared `fetchPackageVersion` helper and `LEGACY_PACKAGE_VERSION` constant in the sdk's `utils/contract`. The svm-sdk's three per-program version fetchers (warp / IGP / mailbox) were unified behind a single shared internal `queryProgramVersionWithOwnerFallback` helper; the helper adopted warp's throw-on-fallback-failure semantic so real RPC errors were no longer masked as pre-versioned programs. Localnet test suites airdropped the (still-exported) `FALLBACK_SIMULATION_PAYER` in their `before()` to keep production-style reads (owners with no SOL) working in tests.
- 97e8ca1: SVM IGP fee config integration was added to the SVM SDK. SvmIgpHookReader was updated to surface the on-chain Igp.fee_config (signers + domainId + minIssuedAt) via the new feeConfig field on SvmDeployedIgpHook, and to expose the signer list through provider-sdk's IgpHookConfig.quoteSigners. SvmIgpHookWriter.create() and update() were updated to reconcile the multi-VM quoteSigners shape with on-chain state, mirroring EVM IGP semantics (undefined ⇒ leave on-chain state untouched, [] ⇒ keep fee_config Some without signers, [...] ⇒ initialize and/or Add/Remove diff). Clearing fee_config to None was intentionally left out of the declarative diff. The writer was wired to version-gate against the program's GetProgramVersion response (post-upgrade version when an upgrade fires in the same update) and to reject domain_id drift.

  Breaking change: SvmIgpHookWriterConfig was extended to require domainId, and SvmHookArtifactManager (exported as SealevelHookArtifactManager) was updated to take domainId as a required second constructor argument. SvmProtocolProvider was updated to thread chainMetadata.domainId through automatically, mirroring SvmMailboxConfig and SvmValidatorAnnounceConfig. The IGP program upgrade flow was wired through the writer using the existing prepareProgramUpgrade helper, hoisted out of warp/ into a shared deploy/program-upgrade.ts.

  Low-level codecs and instruction builders for the seven new IGP fee instructions were added: SetIgpQuoteConfig, SetIgpQuoteSigner, SetIgpMinIssuedAt, SubmitIgpQuote, CloseIgpTransientQuote, CloseIgpStandingQuote, and GetIgpQuoteAccountMetas. The IgpFeeConfig codec, IgpStandingQuote / IgpTransientQuote account decoders, the corresponding standing- and transient-quote PDA derivers, and WILDCARD_SENDER / WILDCARD_DOMAIN constants were promoted to public exports. SvmSignedQuote and GetIgpQuoteAccountMetasInput codecs were added with full encode/decode round-trip coverage.

  The provider-sdk IgpHookConfig was extended with optional contractVersion and quoteSigners fields, mirroring the EVM IgpSchema. Several previously private helpers were promoted to shared homes to support the new code without duplication: readAddress / readOptionAddress / ascii8 were moved into codecs/account-data.ts, and decodeBTreeSetH160 / decodeSetQuoteSignerOperation were colocated with the existing encoders in codecs/fee.ts. The svm-sdk unit-test runner glob was widened to src/\*_/_.unit-test.ts to pick up colocated codec / hook tests.

  The CLI gained `hyperlane hook deploy`, `hyperlane hook read`, and `hyperlane hook apply` commands, working across EVM and Alt-VM chains (including Sealevel IGP hooks with the fee config above). The shared read/parse/validate logic was extracted into a validateAndParseHookConfig helper so deploy and apply cannot drift, and the deploy path's config parse-error message was unified to lowercase "Invalid hook config".

### Patch Changes

- df34a68: TS SDK and CLI support was added for the Sealevel-only Composite ISM program (`hyperlane-sealevel-composite-ism`), a single program that stores an entire ISM tree — `TrustedRelayer`, `MultisigMessageId`, `Aggregation`, `Test`, `Pausable`, `AmountRouting`, `RateLimited`, `Routing`, and `FallbackRouting` nodes — in one PDA, in place of the many separately-deployed ISM contracts EVM uses. `hyperlane core`/`hyperlane warp` `deploy`/`apply`/`read`/`check` now work with a `compositeIsm` config the same as any other ISM type, config-file (YAML/JSON) input only.

  `@hyperlane-xyz/sdk` gained `IsmType.COMPOSITE` and a recursive `CompositeIsmNodeConfigSchema`/`CompositeIsmConfigSchema` mirroring the Rust CLI's config-file representation one-to-one; sub-nodes are inline Borsh data, not separate deployments, so only `routing`/`fallbackRouting.domains` (chain-name keyed, config-file-only) get diffed into per-domain instructions. The `ModuleType` enum was also fixed to use explicit values and gained `OP_L2_TO_L1`, `POLYMER`, and `COMPOSITE` members — it was previously auto-numbered and had silently drifted out of sync with `IInterchainSecurityModule.sol`'s enum, a pre-existing bug found while adding `COMPOSITE`.

  `@hyperlane-xyz/provider-sdk` gained the Artifact-API mirror of the composite ISM tree (domain-ID keyed), a `mergeIsmArtifacts` branch that treats `compositeIsm` as self-diffing (skips the generic Artifact recursion since sub-nodes aren't independently addressed), and recursive chain-name/domain-ID conversion in `ismConfigToArtifact`/`ismArtifactToDerivedConfig`.

  `@hyperlane-xyz/sealevel-sdk` gained the bulk of the new code: a hand-rolled Borsh codec for `IsmNode`/`CompositeIsmStorage`/`DomainIsmStorage` verified byte-for-byte against the Rust program's own serialization, PDA derivation for the shared VAM storage seed and per-domain seed, instruction builders for all seven mutating instructions, `SvmCompositeIsmReader`/`Writer`, a `detectIsmType()` probe, and the compiled program bytes embedded via the existing `program:build`/`program:generate` pipeline. `SvmCompositeIsmWriter.create()`'s `Initialize` call now passes `skipPreflight: true`, matching `SvmTestIsmWriter`'s existing workaround for a solana-test-validator race where preflight simulation can reject a just-deployed program with "Unsupported program id". A new `composite-ism.e2e-test.ts` exercises create/read, root updates, pause/unpause, ownership transfer, and routing-domain diffing end-to-end against a real local validator.

  `@hyperlane-xyz/deploy-sdk` registered `compositeIsm` as a supported, mutable ISM type and wired its writer's `update()` into the generic `IsmWriter`.

## 36.0.0

### Minor Changes

- 70586aa: Added aleo ARC20 token support
- 32b87ad: The XERC20 module was extended to read and reconcile ownership in addition to limits. `EvmXERC20Reader` gained `readOwner` and `readProxyAdmin`, `EvmXERC20Module.read()` was updated to surface the token owner and ProxyAdmin owner, and `update()` was changed to append ownership-transfer transactions (for the token's `Ownable` owner and its ProxyAdmin owner) after limit/bridge changes. Expected owners for both the token and its ProxyAdmin were derived from the warp deploy config's top-level `owner`. The `hyperlane xerc20 apply` command was updated to transfer ownership through the same submitter strategy, so XERC20 ownership handoffs no longer require an infra script, and `hyperlane xerc20 read` now reports current owners.

### Patch Changes

- cc722b8: Composite submitters can now resolve a nested submitter whose type is only registered via a custom factory (such as the CLI's `file` submitter), and ICA file output is self-describing:
  - Threaded custom submitter factories through nested submitter resolution. Previously `getSubmitter` passed the bare `getSubmitter` as the recursive `getSubmitterFn`, defaulting `additionalSubmitterFactories` to an empty map, so a wrapping submitter (`interchainAccount` or `timelockController`) could not resolve a nested submitter registered only via a custom factory. The recursive getter now merges the parent's `additionalSubmitterFactories` into any factories a nested caller passes, so custom factories survive recursion at depth >= 2.
  - Refactored the SDK's ICA and timelock submitter schemas into the `buildEvmIcaTxSubmitterPropsSchema` and `buildEvmTimelockControllerSubmitterPropsSchema` builders (parameterized by the nested submitter schema) and exported them alongside the `EvmTimelockControllerSubmitterProps` type, so the CLI derives its extended strategy schemas from them instead of re-declaring the wrapper fields.
  - Widened the CLI's `ExtendedChainSubmissionStrategySchema` to accept any extended submitter (including `file`) as both the ICA `internalSubmitter` and the timelock `proposerSubmitter`. Previously the `file` submitter was permitted only at the top level and as an ICA `internalSubmitter`, rejecting it as a timelock `proposerSubmitter`. This also widens the optional `feeSubmitter` to the same recursive shape.
  - Set the `from` field of the ICA `callRemote` transaction to the configured ICA `owner` rather than the signer that populated it, so file-submitter output is self-describing for downstream broadcasters. `callRemote` derives the interchain account from `msg.sender`, so broadcasting from the deployer key would have silently routed the dispatch to the wrong account. Live submitters are unaffected because `MultiProvider.prepareTx` resets `from` to the actual signer.

- aa41ce4: SVM fee program management was added to the SVM SDK with full create, read, and update support for all 6 fee types (linear, regressive, progressive, offchainQuotedLinear, routing, crossCollateralRouting). The provider-sdk fee types were refactored with a FeeParams discriminated union (bps vs raw), PascalCase FeeType/FeeStrategyType values, expanded DerivedFeeConfig with resolved bigint fields, and a required FeeReadContext parameter on createFeeArtifactManager. Shared BPS fee utilities (computeBps, bpsToRawFeeParams, constants) were consolidated into provider-sdk as the single source of truth — sdk and svm-sdk now import from provider-sdk. The EVM SDK TokenFeeType was converted from enum to const object for structural compatibility. Legacy pre-fee program bytes were preserved for upgrade testing. The repeated account-decoding boilerplate in the fee and token decoders was consolidated into a shared decodeDiscriminatedAccount helper.
- c486647: Warp apply merged fee-contract-owner transactions into the main submission when no dedicated `feeSubmitter` was configured and the main submitter materialized a payload/file artifact (e.g. Safe TX Builder, or an ICA wrapping one), so those collapsed into a single bundle / callRemote instead of being submitted separately. Live-broadcast submitters (e.g. JSON_RPC) kept fee transactions out of the retried main submission and submitted them in isolation, preserving fee-failure isolation. Fee transactions were also split into their own submission when a `feeSubmitter` was defined in the strategy.
- cf6857e: hyperlane xerc20 read now normalizes bridge addresses (via normalizeAddressEvm) before de-duplicating, so a bridge is no longer listed twice when on-chain and expected addresses differ only in EIP-55 casing (seen on Tron xERC20 routes).

## 35.2.0

### Minor Changes

- b531fcd: Delivery time logging was added to `hyperlane warp send` and `hyperlane send message`, displaying elapsed seconds between dispatch and delivery for EVM chains.
- 867ce3c: A fee submitter strategy was added to `warp apply` allowing a separate Safe or signer to submit fee-contract transactions. Same-chain Safe TX Builder payloads are now bundled into a single combined file per (chainId, safeAddress) pair. Transaction ordering was fixed so fee-recipient updates execute before ownership transfers. Router-owner `setFeeRecipient` calls were moved into the main submitter batch so a dedicated feeSubmitter only ever sees fee-contract-owner transactions. Safe TX Builder bundles from successful chains are now written before surfacing any partial-failure errors.

### Patch Changes

- 92ef474: resolveWarpConfigChains now includes chains referenced by the submission strategy (e.g. ICA origin chains) so signers are initialised for them before transaction submission.

## 35.1.0

### Minor Changes

- d1b6f0a: Added new hook deploy command

### Patch Changes

- 9cdf9eb: Warp core configs preserved warp route deploy token types, and destination collateral checks were skipped for CCTP and OFT collateral routes that settle through their protocol bridge rather than on-chain escrow.

  Existing CCTP and OFT registry routes require token type backfills in hyperlane-registry#1550 to use the exemption.

## 35.0.1

## 35.0.0

### Minor Changes

- 44aa432: Added a new `hyperlane warp balances` CLI command that displays token balances for each leg of a warp route. Fixed `EvmHypRebaseCollateralAdapter.getBridgedSupply` to return the underlying asset amount (previously returned raw vault shares). Added `EvmHypOwnerCollateralAdapter` that reads `assetDeposited` directly from `HypERC4626OwnerCollateral`, and routed `WarpCore.getTokenCollateral` through `getBridgedSupply` for ERC4626 collateral standards so destination-collateral checks and balance display no longer report zero for yield-bearing vault routes.
- 631d7e7: `ICoreAdapter.extractMessageIds` was made async (returns `Promise`). Callers must add `await` at call sites.

  `AleoCoreAdapter` extracted message IDs by querying on-chain mappings. Because Aleo's mailbox nonce counter is a single shared mapping entry, at most one dispatch is accepted per block; a confirmed transaction with type `"execute"` was the accepted dispatch, and the dispatched nonce is `mailbox.nonce - 1`. Unlike EVM/SVM adapters that parsed receipt logs, Aleo extraction required on-chain mapping queries. Callers constructing `MultiProtocolCore` for an Aleo origin chain had to supply a real mailbox address (not a stub); passing no address caused extraction to return an empty result rather than throw.

  Aleo warp token writers (native, collateral, synthetic) verified that the mailbox is initialized before deploying warp tokens. Previously, running `warp deploy` against an uninitialized mailbox produced a cryptic "transaction rejected" error from the on-chain finalize assertion; now a clear error is thrown immediately.

- a8c9430: Enabled warp send for Aleo. When Aleo is the origin chain, the CLI now skips delivery confirmation (message ID extraction from Aleo receipts is not yet supported) instead of throwing an error.

## 34.0.0

### Minor Changes

- f758a70: Added rate-limited ISM support.
- b8a600c: Added rate-limited hook support.

## 33.1.1

### Patch Changes

- c59b182: Added warp check support for cross-collateral routes
- 530f02e: The IGP fee assertion is relaxed for Sealevel cross-collateral transfers; OffchainQuotedLinearFee is supported as a sub-fee of routing fees; warp deployment errors now surface their cause chain and Solana preflight logs.

## 33.1.0

### Minor Changes

- 21dee68: feat: added cli helper for message decoding and encoding

### Patch Changes

- bfe4d2e: Import cycles flagged by oxlint were resolved by extracting shared code into dedicated leaf modules, performing a hard cutover (no backcompat re-exports), and using dependency injection for submitter factories and aggregation metadata decoding. The `import/no-cycle` lint rule is now enforced as an error.
- 6929388: Fixed cctp transfer validation

## 33.0.2

## 33.0.1

## 33.0.0

### Minor Changes

- dc8e560: Added CLI support for Predicate attestations in warp send command.

  CLI Changes:
  - Added `--predicate-api-key` option to `warp send` for automatic attestation fetching from Predicate API
  - Added `--attestation` option to `warp send` for using pre-obtained attestations (JSON string)
  - Detected PredicateRouterWrapper address and sent to Predicate API for correct attestation target
  - Added E2E tests for warp send with Predicate attestations
  - Added example YAML configs for Predicate warp routes

## 32.0.1

## 32.0.0

### Major Changes

- fa08f2a: IProvider and ISigner interfaces were slimmed to their minimal surface. IProvider was reduced from 53 to 22 query-only methods by removing all get\*Transaction methods. ISigner was reduced from 36 to 5 infrastructure methods by removing all action methods (createMailbox, setDefaultIsm, enrollRemoteRouter, etc.). Transaction building is now handled exclusively by artifact managers using concrete class methods or standalone helper functions.

  Throwing stubs were removed from SVM, Cosmos, Radix, and Starknet provider/signer implementations. Old action-method-based e2e tests were replaced with artifact API equivalents. Cosmos routing ISM writer was fixed to handle domain route updates correctly via remove + re-add.

### Patch Changes

- ab17263: Fixed Solana-origin `warp send` by adding a legacy @solana/web3.js to @solana/kit transaction conversion layer. SDK adapters return legacy Transaction objects, but the SvmSigner expects kit-format instructions. The conversion handles instruction format translation, compute budget preservation, and extra signer (Keypair→TransactionSigner) conversion. SvmReceipt was extended with transaction meta (logs) fetched after confirmation so extractMessageIds works for Solana transfers.
- ebde778: Fixed `deliver()` and `sendMessage()` in HyperlaneCore to connect the mailbox with the current signer at call time, preventing "sending a transaction requires a signer" errors when signers are added after construction. The `status --relay` command now exits non-zero when relay fails.

## 31.2.1

## 31.2.0

## 31.1.0

## 31.0.1

## 31.0.0

### Minor Changes

- 44626fb: Enabled SVM cross-collateral token deployments in the CLI. Added `crossCollateral` to supported Alt-VM token types, allowing `warp deploy`, `warp combine`, and `warp apply` to work with SVM CC routes. Extracted `computeCrossCollateralRouterUpdates` into provider-sdk for cross-protocol reuse. Fixed CC-only gas preservation for domains transitioning from remote routers.

### Patch Changes

- 69e6b3f: Warp route checks were unified onto the shared CLI comparison flow, including explicit proxyAdmin address checks and owner override ownership checks. The legacy `HypERC20App` and `HypERC20Checker` SDK exports were removed.
- d34af7c: The registry dependency was bumped to 24.3.0 so CLI consumers pick up tolerant merged-registry overlay reads.
- 44ea0ec: fix: warp send tx prepare

## 30.1.1

### Patch Changes

- 26d682b: Fee quoting client and shared types were moved from @hyperlane-xyz/fee-quoting into @hyperlane-xyz/sdk. The fee-quoting package was marked as private since it is a deployable service, not a published library.

## 30.1.0

### Patch Changes

- e1f35a7: The offchain fee quoting service and client were added, with CLI integration for quoted transfers and SDK export of DEFAULT_ROUTER_KEY.

## 30.0.0

### Patch Changes

- e1ed158: User-specified remoteRouters and destinationGas in warp deploy configs were ignored during router enrollment when the remote chains were not part of the deployment. enrollCrossChainRouters now merges user-specified entries with auto-discovered routers from deployed contracts.
- 37255ba: Starknet AltVM follow-up behavior was fixed across the CLI toolchain. Warp apply/update paths now preserve existing Starknet hook and ISM settings when config leaves them unset or uses empty addresses, zero-address hook and ISM references are normalized as unset during provider artifact conversion, and core mailbox bootstrap only passes through existing hook addresses for Starknet while other AltVMs keep zero-address placeholders.

## 29.1.0

### Minor Changes

- e4d56e9: Added tron support for hyperlane send message command

## 29.0.1

## 29.0.0

### Minor Changes

- 09d6760: Added Starknet artifact API support across the TypeScript AltVM toolchain. The new `@hyperlane-xyz/starknet-sdk` package provides Starknet protocol, signer, provider, ISM, hook, mailbox, validator announce, and end-to-end test coverage. Deploy SDK protocol loading and the CLI context/signer flows were updated so Starknet chains can be resolved and used through the shared AltVM paths.

### Patch Changes

- 084c6b6: The TypeScript packages were updated to support TypeScript 6.0 and to make ambient type loading explicit so the future TypeScript 7.0 upgrade is smoother.

## 28.1.0

### Minor Changes

- 63100a2: Added bytes32 address conversion utility commands to the CLI for converting between protocol-specific addresses and bytes32 format used in cross-chain messages.
- e93a4c8: Added multi-VM support to `hyperlane warp send` command. The command now supports transfers across all WarpCore-supported VMs including EVM, Sealevel (Solana), Cosmos, CosmosNative, Starknet, and Radix. Non-EVM destinations use Explorer GraphQL polling for delivery verification with automatic fallback to on-chain polling. Self-relay is only supported for EVM destinations and will warn/skip otherwise.

### Patch Changes

- ba9e35a: Only loaded relevant chains for warp send command, improving performance by avoiding loading all chain configurations.

## 28.0.0

### Major Changes

- 5a5d172: CLI warp route reference methods were consolidated into a single `--warp-route-id` flag with `-w` and `--id` aliases. The `--config/-wd` (deploy config path) and `--warp/-wc` (warp config path) flags were removed in favor of registry-based warp route IDs. Symbol-only references (for example, `-w ETH`) now auto-resolve when unique or prompt for selection when multiple matches exist.

  Migration examples:
  - Before: `hyperlane warp deploy --config ./config.yaml`
  - After: `hyperlane warp deploy -w ETH/ethereum-arbitrum`

### Minor Changes

- b9c6844: MultiCollateral contracts and SDK/CLI terminology were renamed to CrossCollateral.

  The Solidity ABI was updated with renamed contracts, interfaces, router enrollment methods, domain/route getters, fee-quote method, events, and revert prefixes.

  The SDK token type was migrated to `crossCollateral`.

  Reader compatibility for legacy deployed contracts was not retained; readers now require the renamed CrossCollateral ABI methods.

### Patch Changes

- 83767b9: Removed `AltVMCoreModule`, `AltVMCoreReader`, and `coreModuleProvider` from deploy-sdk in favor of the new core artifact API (`CoreWriter`, `createCoreReader`). Added `coreConfigToArtifact` and `coreResultToDeployedAddresses` helpers to provider-sdk. Updated CLI core deploy and read commands to use the new API.
- a4a74d8: TokenBridgeOft was refactored to remove TokenRouter inheritance, implementing ITokenBridge directly with OwnableUpgradeable. The contract no longer requires a mailbox, remote router enrollment, or destination gas configuration. Fee recipient support was removed and OFT fee quotes were consolidated into a single token quote entry. SDK deployer, warp route reader, and warp module were updated to handle OFT configs separately from Router-based configs.
- 5ebefdb: Added support for `hyperlane warp send` from EVM chains to non-EVM destinations (Eclipse, Solana, Cosmos). Transaction is submitted on EVM origin, Rust relayer handles delivery. Non-EVM destinations require explicit `--recipient`.

## 27.1.0

## 27.0.0

### Patch Changes

- 22cb5cb: The `@hyperlane-xyz/sealevel-sdk` package (renamed from `@hyperlane-xyz/svm-sdk`) was published as a Solana/SVM client for Hyperlane Sealevel programs. It provides `SealevelProtocolProvider`, `SealevelProvider`, and `SealevelSigner` implementing the AltVM provider-sdk interfaces, along with warp token readers/writers (native, synthetic, collateral), ISM readers/writers (multisig message-ID, test), hook readers/writers (IGP, merkle tree), BPF program deployment/upgrade plans, PDA derivation utilities, and account decoders. ISM and hook deployment are not yet functional.

  `SealevelProtocolProvider` was registered in the deploy-sdk for `ProtocolType.Sealevel`, and `ProtocolType.Sealevel` was added to the CLI's supported protocols list, enabling `hyperlane warp deploy` for Solana chains.

- 98ac676: The `status` command resolved all EVM chains instead of only the origin/destination chains, causing crashes when unrelated chains had bad RPCs. Chain resolution was narrowed to only explicitly provided chains, with destination chains from the dispatch tx getting signers lazily via `ensureEvmSignersForChains`.

## 26.0.0

### Major Changes

- 1d116d8: Added Tron ProtocolType & deprecated Tron TechnicalStack. Add support for TronLink wallet in the widgets.

### Minor Changes

- 43255a9: CrossCollateralRouter warp route support was added across the SDK, CLI, and warp monitor.

  SDK: WarpCore gained `transferRemoteTo` flows for crossCollateral tokens, including fee quoting, ERC-20 approval, and destination token resolution. EvmWarpModule now handles CrossCollateral router enrollment/unenrollment with canonical router ID normalization. EvmWarpRouteReader derives crossCollateral token config including on-chain scale. A new `EvmCrossCollateralAdapter` provides quote, approve, and transfer operations.

  CLI: `warp deploy` and `warp extend` support crossCollateral token types. A new `warp combine` command merges independent warp route configs into a single crossCollateral route. `warp send` and `warp check` work with crossCollateral routes.

  Warp monitor: Pending-transfer and inventory metrics were added for crossCollateral routes, with projected deficit scoped to collateralized routes only.

## 25.5.0

### Patch Changes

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

## 25.4.1

## 25.4.0

## 25.3.2

## 25.3.1

## 25.3.0

### Minor Changes

- 1970a32: Updated CLI warp rebalancer command to match new RebalancerService constructor signature.

## 25.2.0

### Minor Changes

- 9d38b07: Warp route extension deployments were changed to run per-chain in parallel. Successful deployments are now written to the registry before reporting failures, making `warp apply` resumable — re-running after a partial failure skips already-deployed chains.

### Patch Changes

- 176b684: Fixed `hl submit` with ICA/timelock strategies failing with missing chain signer errors by extracting all referenced chains from the strategy file in `resolveSubmitChains`.

## 25.1.0

### Minor Changes

- cae845c: Added top-level `xerc20 read` and `xerc20 apply` commands for viewing and managing XERC20 mint/burn limits.

### Patch Changes

- b930534: Added oxlint as a fast first-pass linter and converted imports to type-only where appropriate to resolve import cycle warnings.

## 25.0.0

### Patch Changes

- 04b877e: Fixed submit command failing with "warp id not provided" error by creating dedicated chain resolver that reads transaction file to determine required chains.

## 24.0.0

### Minor Changes

- 9c021b7: Added `ism deploy` command for standalone ISM deployment.

### Patch Changes

- 9dc71fe: Added forward-compatible enum validation to prevent SDK failures when the registry contains new enum values. Added `Unknown` variants to `ProtocolType`, `TokenType`, `IsmType`, `HookType`, `ExplorerFamily`, and `ChainTechnicalStack` enums. Exported `KnownProtocolType` and `DeployableTokenType` for type-safe mappings.

## 23.0.0

### Minor Changes

- c094f7f: Allowed `warp check --ica` to validate ICA ownership on chains before warp apply/extension by moving config filtering after the ICA check.
- 42b72c3: Extracted relayer into dedicated `@hyperlane-xyz/relayer` package
  - Moved `HyperlaneRelayer` class from SDK to new package
  - Moved ISM metadata builders from SDK to relayer package
  - New package supports both manual CLI execution and continuous daemon mode for K8s deployments
  - Added Prometheus metrics support with `/metrics` endpoint (enabled by default on port 9090)
  - CLI and infra now import from new package
  - **Breaking**: The following exports were removed from `@hyperlane-xyz/sdk` and are now available from `@hyperlane-xyz/relayer`:
    - `HyperlaneRelayer`, `RelayerCacheSchema`, `messageMatchesWhitelist`
    - `BaseMetadataBuilder`, `decodeIsmMetadata`
    - All metadata builder classes (`AggregationMetadataBuilder`, `MultisigMetadataBuilder`, etc.)
  - `offchainLookupRequestMessageHash` remains exported from SDK for ccip-server compatibility
  - Added `randomDeployableIsmConfig` test utility to SDK for generating deployable ISM configs with custom validators

- c0873f8: Added `warp get-fees` command to display fees for warp route connections with USD estimates.

### Patch Changes

- 0b8c4ea: Fixed hook update logic for warp routes. The warp route reader now properly reads hook addresses from deployed contracts instead of hardcoding zero address. Hook update idempotency check fixed to use deepEquals with config normalization instead of reference equality, preventing unnecessary redeployments when applying identical configs. Aleo provider updated to handle null/zero hook addresses correctly. Protocol capability check added to restrict hook updates to Aleo only. Comprehensive test suite added covering hook type transitions (none→MerkleTree, MerkleTree→IGP, MerkleTree→none), IGP config updates (gas configs, beneficiary), and idempotency validation.
- a10cfc8: ISM update test coverage was improved by creating a shared test factory that works across AltVM protocols (Cosmos, Aleo, Radix). The factory supports explicit test skipping configuration through a `skipTests` parameter, making protocol-specific limitations clear in test configuration rather than hidden in implementation.

  Aleo address handling was fixed to properly support ISM unsetting. The `isZeroishAddress` regex now matches Aleo null addresses both with and without program ID prefix. The `fromAleoAddress` helper was updated to handle addresses without the '/' separator. The `getSetTokenIsmTransaction` method now converts zero addresses to `ALEO_NULL_ADDRESS` before processing.

- 576cd95: Updated `proxyAdminUpdateTxs()` to respect `ownerOverrides.proxyAdmin` when determining the expected proxyAdmin owner. The priority is now: `ownerOverrides.proxyAdmin` > `proxyAdmin.owner` > `owner`.
- 22b9e14: Fixed warp fee command failing for Cosmos chains with non-standard bech32 prefixes (e.g., osmo1, inj1) by generating placeholder addresses dynamically using the chain's bech32Prefix from metadata.

## 22.0.0

### Major Changes

- 51a37ae: Renamed `--destinations` flag to `--chains` in `hyperlane ica deploy` and `hyperlane warp check --ica` commands for consistency with other CLI commands.
- 9116ab0: CLI array input handling changed from CSV parsing to native yargs array syntax. Commands now use `--chains a b c` or `--chains a --chains b` instead of `--chains a,b`. Affected options: `--chains`, `--validators`, `--destinations`. Fixed a bug in chain resolver where string spreading produced individual characters instead of chain names.

### Minor Changes

- 9e167b3: Added `--ica` flag to `hyperlane warp check` command for verifying ICA (Interchain Account) ownership across destination chains. When used with `--origin` and optionally `--destinations`, the command checks that destination chain owners match expected ICA addresses derived from the origin chain owner. Non-EVM chains are automatically skipped with a warning.
- 53c12b1: Metadata fields (logoURI, coinGeckoId, igpTokenAddressOrDenom, scale) and top-level options are now preserved when extending warp routes to new chains.
- 7f31d77: Migrated deploy-sdk to use Hook Artifact API, replacing AltVMHookReader and AltVMHookModule with unified reader/writer pattern. The migration adds deployment context support (mailbox address, nativeTokenDenom) for hook creation, following the same pattern as the ISM artifact migration. Key changes include new factory functions (createHookReader, createHookWriter), config conversion utilities (hookConfigToArtifact, shouldDeployNewHook), and removal of deprecated hook module classes.

### Patch Changes

- cc17360: Signer initialization is now deferred until after interactive chain selection for the `send message` command. This improves startup performance by only creating signers for the chains that will actually be used, rather than all EVM chains upfront.
- 347ca12: Disabled chains (including deprecated ones) are now filtered out from CLI interactive prompts and the `hyperlane registry list` command output. This prevents users from accidentally selecting unsupported chains when deploying warp routes, sending messages, or running relayers.
- 223fd7f: Fixed broken error handler in ncc.post-bundle.mjs that referenced undefined variables in the catch block.
- 66ef635: Added `mapAllSettled` helper to @hyperlane-xyz/utils for typed parallel operations with key-based error tracking. Migrated Promise.allSettled patterns across sdk, cli, infra, and rebalancer packages to use the new helper.
- 223fd7f: Suppressed harmless startup warnings via pnpm patches instead of runtime suppression. The bigint-buffer native bindings warning and node-fetch .data deprecation warning are now patched at the source, avoiding the need for --no-warnings flags or console.warn overrides.

## 21.1.0

## 21.0.0

### Major Changes

- 68310db: feat: aleo cli support
- 4f9bf92: Removed deprecated Kurtosis agent deployment functionality. The `hyperlane deploy kurtosis-agents` command was removed as it was no longer maintained.

### Minor Changes

- 239e1a1: Migrate AltVm JsonSubmittor and FileSubmittor to deploy-sdk (from provider-sdk and cli, respectively)
- bc8b22f: Moved rebalancer-specific type definitions from `@hyperlane-xyz/sdk` to `@hyperlane-xyz/rebalancer`. Updated CLI and infra imports to use the new location. The rebalancer package is now self-contained and doesn't pollute the SDK with rebalancer-specific types.
- 7032a7c: Added `hyperlane ica deploy` command to deploy Interchain Accounts (ICAs) on destination chains for a specified owner on an origin chain. The command accepts `--origin`, `--destinations`, `--owner`, and `--key` parameters, and outputs a table showing the deployment status for each destination chain.
- 9963e0e: feat: separate rebalancer package
  - Extract rebalancer logic from CLI into dedicated `@hyperlane-xyz/rebalancer` package
  - New package supports both manual CLI execution and continuous daemon mode for K8s deployments
  - CLI now imports from new package, maintaining backward compatibility for manual rebalancing

### Patch Changes

- e4fed47: Fixed CLI e2e tests failing locally by properly marking type imports with the `type` keyword. This ensures compatibility with tsx which reads JS files directly, while tests in CI continue to work with the bundled CLI.
- fb12649: `hyperlane status` no longer requires private keys when checking message status. Keys are now only required when using `--relay` flag, and only for the destination chain protocol you're relaying to.
- ed10fc1: Introduced the Artifact API for ISM operations on AltVMs. The new API provides a unified interface for reading and writing ISM configurations across different blockchain protocols. Radix ISM readers and writers fully implemented; Cosmos ISM readers implemented. The generic `IsmReader` in deploy-sdk replaces the legacy `AltVMIsmReader` and supports recursive expansion of routing ISM configurations.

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

### Minor Changes

- b12fe7e: Update `hyperlane submit` to use a sequential `for` loop instead of `promiseObjAll` to prevent API rate limiting, Output transaction receipts as unique JSON files per chain with timestamped filenames.
- aeac943: Refactor AltVMJsonRpcTxSubmitter to implement ITransactionSubmitter. Remove ALT_VM_SUPPORTED_PROTOCOLS, createAltVMSubmitterFactories in favor of simplified getSubmitterByStrategy

## 19.13.0

### Minor Changes

- ae8ef4389: Fixed bug in `core deploy` which allowed to deploy unverified and possibly invalid configs due to missing validation using zod

## 19.12.0

### Minor Changes

- 38a1165c8: - Update CLI context `altVmSigners` to be a `ChainMap` instead of `AltVMSignerFactory`,
  - Update CLI context `altVmProviders` to be a `ChainMap` instead of `AltVMSignerFactory`.
  - Update all existing getter methods to use `mustTry`, instead of `assert`.
  - Delete `AltVMSupportedProtocols` and `AltVMProviderFactory`.
  - Move functions from `AltVMSignerFactory` to top-level functions.
  - Add `getMinGas` to Aleo, Cosmos and Radix ProtocolProvider.

### Patch Changes

- 1133c7a3f: Migrate filesystem utilities to use `@hyperlane-xyz/utils/fs` submodule, reducing code duplication.

## 19.11.0

## 19.10.0

### Minor Changes

- b3d7e8373: Remove MultiChainResolver for simplified chainResolver module
- 66bed7126: migrated AltVm modules to provider-sdk and deploy-sdk
- f604423b9: - Remove AltVMProviderFactory to new API in deploy-sdk (loadlProtocolProviders) and Registry singleton.
  - Add `chainId` and `rpcUrls` to `ChainMetadataForAltVM`. Add `CosmosNativeProtocolProvider` and `RadixProtocolProvider` to both cosmos-sdk and radix-sdk, respectively.
  - Add `forWarpRead`, `forCoreRead`, and `forCoreCheck` to signerMiddleware to enable chain resolving for these CLI functions.
  - Add `assert` after some `altVmProvider.get` calls in SDK configUtils.

## 19.9.0

## 19.8.0

### Minor Changes

- 78ff6cd47: add new methods for altvm interface

## 19.7.0

### Minor Changes

- a03b02e47: Fix `hyperlane warp send` where an error is thrown if `--chains` or `--origin` and `--destination` are not provided

## 19.6.0

### Minor Changes

- b259966fe: Add the Fee deploy logic into token deployer to allow warp routes to deploy with a token fee. Update Fee schemas to separate between input and output
- ec406fcbe: Add TokenFee updates to the FeeModule and WarpModule. This enables updating immutable fees (re-deploy), routing sub-fees, and ownership
- 9185b9c5b: Update EvmTokenFeeModule to support native fee deployment by extracting config processing into a static method that handles native tokens, modularizing deployment logic, and adding automatic BPS calculation from fee parameters.

### Patch Changes

- 18c32ed2b: Decouple movable collateral and hyp collateral token adapters

## 19.6.0-beta.0

### Minor Changes

- b259966fe: Add the Fee deploy logic into token deployer to allow warp routes to deploy with a token fee. Update Fee schemas to separate between input and output
- ec406fcbe: Add TokenFee updates to the FeeModule and WarpModule. This enables updating immutable fees (re-deploy), routing sub-fees, and ownership
- 9185b9c5b: Update EvmTokenFeeModule to support native fee deployment by extracting config processing into a static method that handles native tokens, modularizing deployment logic, and adding automatic BPS calculation from fee parameters.

### Patch Changes

- 18c32ed2b: Decouple movable collateral and hyp collateral token adapters

## 19.5.0

## 19.4.0

### Minor Changes

- 4011a4561: Fix bug that prevented the warp route ism to be set to the 0 address and include logic to update a pausable ism as it was missing

## 19.3.0

## 19.2.0

### Minor Changes

- 3181c49c7: fix bug related to cli throwing error after trying to retrieve a submitter config for a chain where it wasn't defined if the chain was not an extension

## 19.1.1

## 19.1.0

## 19.0.0

### Major Changes

- e42a0e8e1: feat: radix support for the cli
- 8eab305bd: feat: add altvm file submitter
- 32479e139: feat: register AltVM signer & provider factories

### Minor Changes

- 9e5dbfdf1: Update `hyperlane warp send` to include `--chains` parameter to input which chains to send to
- 6c97a305d: Use only rebalancer config chains when resolving warp rebalance command
- b076393b5: Remove inflight guard from rebalancer

### Patch Changes

- 70354d6d9: Restore foreignDeployment field behaviour to allow enrollment of unsupported chains during deployment

## 18.3.0

### Minor Changes

- 2b16904f8: Dont check for token collateralAddressOrDenom to enable HypNative router collateral balance reads
- 571901a6d: Fix warp read crashing when providing the `--warpRouteId` flag

### Patch Changes

- a5728818f: Fixed pre deploy balance check logic that attempted to convert to bignumber decimal numbers

## 18.2.0

### Minor Changes

- dfa9d368c: updated command context initialization logic to simplify signer configuration and remove private usage assumption

## 18.1.0

## 18.0.0

### Major Changes

- 552b253b9: deprecated dry-run support in the cli in favour of `hyperlane warp fork` and `hyperlane fork` commands

## 17.0.0

### Minor Changes

- dfa883e24: Fixes chain resolver for `hyperlane submit` by adding the STRATEGY enum into the chain resolver switch.

## 16.2.0

### Patch Changes

- db55c3e00: fix: parse private keys as string instead of number

## 16.1.1

## 16.1.0

## 16.0.0

### Minor Changes

- 3fac22334: Fix FileSubmitterStrategy to correctly append a transaction file
- a2596f0d9: Add GET `warp-route/core` to HTTP Registry Server

## 15.0.0

### Minor Changes

- 2bc17e200: Update submit command to be able to handle transaction file of multiple chains
- 87213a66d: Update `warp fork` to start up an HttpRegistry
- e0ea8910c: Add FileSubmitter to CLI. Export ChainSubmissionStrategySchema preprocess and superRefine. Some additional updates to types related to these changes.

### Patch Changes

- e407e8bae: Gracefully continue checking delivery of all messages even if one delivery check fails.

## 14.4.0

## 14.3.0

### Patch Changes

- b5174ada7: Fix strategy flag propagation

## 14.2.0

## 14.1.0

## 14.0.0

### Major Changes

- 66c13b539: Updated ICA transaction support for allowing the CLI to send them when provided with the appropriate strategy config

## 13.4.0

### Minor Changes

- 5f60deed3: add cosmos warp read logic in sdk
- 83c628e2e: Update registry dependency.
- e48e5346f: add warp fork and fork commands
- 545324a57: updates the warp core output file logic to use the input file name as seed for the filename when a warp id is not provided

### Patch Changes

- f6256b351: fix: use consistent warp route selector for all warp commands

## 13.3.0

### Minor Changes

- 509a0dc: Add partial support for the ICA router ISM to derive its on chain config when deployed and included in the config
- 6fa767e: Added option to configure rebalancers and allowed bridges for movable collateral tokens using the cli and sdk

## 13.2.1

### Patch Changes

- 72887f7: Update to ethers v5.8.0.

## 13.2.0

### Minor Changes

- 4d66b73: Update warp deploy to output WarpCoreConfig to specified --warpRouteId. Bump Registry to v16.0.0
- 0ca8676: Update warp apply to specify a warp route Id to read/write to using --warpRouteId
- 4d66b73: Add support for zksync based networks

### Patch Changes

- 4d66b73: Reuse existing signer in CLI warp transfer instead of connecting a new signer from the multiprovider.
- 4d66b73: Only prompt for API key for etherscan explorer type.
- 4d66b73: Bump Registry to version 15.10.1 to patch addWarpRouteConfig to no longer throw when a warpRouteId exists

## 13.1.1

### Patch Changes

- ba4deea: Revert workspace dependency syntax.

## 13.1.0

### Minor Changes

- ac13dde: add cosmos native core cli commands

### Patch Changes

- 754f7ba: disable cosmos native signers and only allow evm signers for now again
- 86a8502: Change info logs to debug logs in MultiProtocolSignerManager.extractPrivateKey().

## 13.0.0

## 12.6.0

### Minor Changes

- 2ae0f72: Add contract verification to CLI Warp Checker
- 672d6d1: adds logic to expand an ism or hook config if it is partially defined in the input file for the warp checker
- aec8961: Updates the `warp check` command output to only show fields that have diffs with the expected config
- e25af4b: Fixed warp route ID lookup to use deployment configs instead of warp routes when prompting users for selection on warp deployment
- ce0b173: Refactored warp route configuration functions to use object parameters instead of positional parameters for improved clarity and flexibility.
- 1770318: Upgraded @hyperlane-xyz/registry to v14.0.0 and updated warp route config API usage.
- 6a70b8d: Move executeDeploy logic from CLI to SDK
- 248d2e1: Enables the CLI to warp check routes that include non EVM routes
- de7c6ae: Added registry based warp configs support
- e381a8d: Update Registry version to 15.0.0

### Patch Changes

- 166f849: Remove outputting isNft in warp init config
- f6ed6ad: Fixed proxy admin ownership transfer logic when the config is not specified in the input file

## 12.5.0

### Minor Changes

- 862f14f: feat(cli): Add registry-based warp route lookup and config validation

## 12.4.0

## 12.3.0

### Minor Changes

- 5db39f493: Fixes to support CosmosNative and warp apply with foreign deployments.

## 12.2.0

## 12.1.0

### Patch Changes

- Updated dependencies [acbf5936a]
- Updated dependencies [c757b6a18]
- Updated dependencies [a646f9ca1]
- Updated dependencies [3b615c892]
  - @hyperlane-xyz/sdk@12.1.0
  - @hyperlane-xyz/utils@12.1.0

## 12.0.0

### Minor Changes

- 82166916a: feat: support github auth token for authenticated registries

### Patch Changes

- Updated dependencies [f7ca32315]
- Updated dependencies [4d3738d14]
- Updated dependencies [07321f6f0]
- Updated dependencies [59a087ded]
- Updated dependencies [59a087ded]
- Updated dependencies [337193305]
  - @hyperlane-xyz/sdk@12.0.0
  - @hyperlane-xyz/utils@12.0.0

## 11.0.0

### Patch Changes

- Updated dependencies [888d180b6]
- Updated dependencies [3b060c3e1]
  - @hyperlane-xyz/sdk@11.0.0
  - @hyperlane-xyz/utils@11.0.0

## 10.0.0

### Patch Changes

- Updated dependencies [7dbf7e4fa]
- Updated dependencies [b8d95fc95]
- Updated dependencies [28ca87293]
- Updated dependencies [4fd5623b8]
  - @hyperlane-xyz/sdk@10.0.0
  - @hyperlane-xyz/utils@10.0.0

## 9.2.1

### Patch Changes

- Updated dependencies [e3d09168e]
  - @hyperlane-xyz/sdk@9.2.1
  - @hyperlane-xyz/utils@9.2.1

## 9.2.0

### Patch Changes

- 2955bd990: Catch and log error instead of hard exiting when unable to get the tx receipt of a delivered message.
- 53dd71a4b: Do not error in hyperlane status if chain does not contain block explorer URL.
- Updated dependencies [7fe739d52]
- Updated dependencies [3e66e8f12]
- Updated dependencies [3852a9015]
  - @hyperlane-xyz/sdk@9.2.0
  - @hyperlane-xyz/utils@9.2.0

## 9.1.0

### Minor Changes

- cad82683f: Extracted ISM and Hook factory addresses into a reusable utility function to reduce repetition and improve maintainability.
- cad82683f: Improved warp route extension and configuration handling

### Patch Changes

- 9f9e2c3b5: fix `warp check` command to correctly check the remote routers in the config
- Updated dependencies [67d91e489]
- Updated dependencies [cad82683f]
- Updated dependencies [97c773476]
- Updated dependencies [351bf0010]
- Updated dependencies [cad82683f]
  - @hyperlane-xyz/sdk@9.1.0
  - @hyperlane-xyz/utils@9.1.0

## 9.0.0

### Minor Changes

- 0d8624d99: Make mailbox optional on warp deploy config

### Patch Changes

- Updated dependencies [0d8624d99]
- Updated dependencies [b07e2f2ea]
- Updated dependencies [4df37393f]
- Updated dependencies [88970a78c]
  - @hyperlane-xyz/sdk@9.0.0
  - @hyperlane-xyz/utils@9.0.0

## 8.9.0

### Minor Changes

- 05f89650b: Added utils for fetching extra lockboxes data from a xERC20 warp route
- d121c1cb8: Add XERC20 derivation in SDK/CLI Warp Reading
- d6ddf5b9e: make warp:read and warp:check/warp:verify operations independent of signer requirements
- 766f50695: Change semantics of ism/hook config from undefined to 0x0 for reading/checking purposes
- 1955579cf: Expand warpDeployConfig for checking purposes
- 33178eaa8: Move getRegistry function from the CLI to `@hyperlane-xyz/registry` package.
- 4147f91cb: Added support for the new AmountRoutingIsm to be deployed and managed by the cli
- 500249649: Enable usage of CCIP Hooks and ISMs in warp routes.
- 03266e2c2: add amount routing hook support in the sdk and cli

### Patch Changes

- 9fd3aa4f3: Correctly await address in native balance check.
- a835d5c5c: Only relay specified message ID
- Updated dependencies [05f89650b]
- Updated dependencies [d121c1cb8]
- Updated dependencies [3518f8901]
- Updated dependencies [d6ddf5b9e]
- Updated dependencies [766f50695]
- Updated dependencies [e78060d73]
- Updated dependencies [cb7c157f0]
- Updated dependencies [ede0cbc15]
- Updated dependencies [1955579cf]
- Updated dependencies [57137dad4]
- Updated dependencies [3518f8901]
- Updated dependencies [500249649]
- Updated dependencies [03266e2c2]
- Updated dependencies [cb93c13a4]
- Updated dependencies [456407dc7]
- Updated dependencies [4147f91cb]
  - @hyperlane-xyz/utils@8.9.0
  - @hyperlane-xyz/sdk@8.9.0

## 8.8.1

### Patch Changes

- c68529807: Update registry dependency.
  - @hyperlane-xyz/sdk@8.8.1
  - @hyperlane-xyz/utils@8.8.1

## 8.8.0

### Minor Changes

- d82d24cc7: Update `hyperlane warp init` to be undefined for ISM by default.
- b054b0424: Update `hyperlane warp init` to not output proxyAdmin by default.

### Patch Changes

- Updated dependencies [719d022ec]
- Updated dependencies [c61546cb7]
  - @hyperlane-xyz/sdk@8.8.0
  - @hyperlane-xyz/utils@8.8.0

## 8.7.0

### Minor Changes

- db832b803: Added support for multiple registries in CLI with prioritization.
- 7dd1f64a6: Update submitWarpApplyTransactions() to try-catch and print safe errors

### Patch Changes

- Updated dependencies [bd0b8861f]
- Updated dependencies [55db270e3]
- Updated dependencies [b92eb1b57]
- Updated dependencies [ede0cbc15]
- Updated dependencies [12e3c4da0]
- Updated dependencies [d6724c4c3]
- Updated dependencies [d93a38cab]
  - @hyperlane-xyz/sdk@8.7.0
  - @hyperlane-xyz/utils@8.7.0

## 8.6.1

### Patch Changes

- 236f27b5f: Fix cli package dependencies.
  - @hyperlane-xyz/sdk@8.6.1
  - @hyperlane-xyz/utils@8.6.1

## 8.6.0

### Minor Changes

- d2bc2cfec: Update CLI package.json to be able to export functions

### Patch Changes

- 1e6ee0b9c: Fix default multichain strategy resolving.
- Updated dependencies [407d82004]
- Updated dependencies [ac984a17b]
- Updated dependencies [276d7ce4e]
- Updated dependencies [ba50e62fc]
- Updated dependencies [1e6ee0b9c]
- Updated dependencies [77946bb13]
  - @hyperlane-xyz/sdk@8.6.0
  - @hyperlane-xyz/utils@8.6.0

## 8.5.0

### Patch Changes

- Updated dependencies [55b8ccdff]
  - @hyperlane-xyz/sdk@8.5.0
  - @hyperlane-xyz/utils@8.5.0

## 8.4.0

### Patch Changes

- Updated dependencies [f6b682cdb]
  - @hyperlane-xyz/sdk@8.4.0
  - @hyperlane-xyz/utils@8.4.0

## 8.3.0

### Minor Changes

- 228f7c3d1: Fix issue where warp deploy artifacts did not include correct symbols.

### Patch Changes

- Updated dependencies [7546c0181]
- Updated dependencies [49856fbb9]
  - @hyperlane-xyz/sdk@8.3.0
  - @hyperlane-xyz/utils@8.3.0

## 8.2.0

### Minor Changes

- 9eb19cac7: Add explorer link to warp send and send message commands
- aad2c2d1e: Fixing the chain resolver checks and handling for argv.chain

### Patch Changes

- 1536ea570: Print displayName instead of chain name in signer validity logs.
- Updated dependencies [69a684869]
  - @hyperlane-xyz/sdk@8.2.0
  - @hyperlane-xyz/utils@8.2.0

## 8.1.0

### Minor Changes

- 2d018fa7a: Fix hyperlane warp send where --origin and --destination are out of order

### Patch Changes

- Updated dependencies [79c61c891]
- Updated dependencies [9518dbc84]
- Updated dependencies [9ab961a79]
  - @hyperlane-xyz/sdk@8.1.0
  - @hyperlane-xyz/utils@8.1.0

## 8.0.0

### Minor Changes

- fd20bb1e9: Add FeeHook and Swell to pz and ez eth config generator. Bump up Registry 6.6.0
- bb44f9b51: Add support for deploying Hooks using a HookConfig within a WarpConfig
- c2ca8490d: fix signer strategy init for broken cli commands
- 9f6b8c514: Allow self-relaying of all messages if there are multiple in a given dispatch transaction.
- 3c4bc1cca: Update hyperlane warp send to send a round trip transfer to all chains in WarpCoreConfig, if --origin and/or --destination is not provided.
- 79f8197f3: Added strategy management CLI commands and MultiProtocolSigner implementation for flexible cross-chain signer configuration and management
- a5ece3b30: Add chain technical stack selector with Arbitrum Nitro support to `hyperlane registry init` command
- d35502fa7: Update single chain selection to be searchable instead of a simple select

### Patch Changes

- 472b34670: Bump registry version to v6.3.0.
- 0c8372447: fix: balance check skip confirmation
- 657ac9255: Suppress help on CLI failures
- 9349ef73e: Fix strategy flag propagation
- cd7c41308: Fix yaml resource exhaustion
- 98ee79c17: Added ZKSync signer support using zksync-ethers package
- Updated dependencies [472b34670]
- Updated dependencies [79f8197f3]
- Updated dependencies [fd20bb1e9]
- Updated dependencies [26fbec8f6]
- Updated dependencies [71aefa03e]
- Updated dependencies [9f6b8c514]
- Updated dependencies [82cebabe4]
- Updated dependencies [95cc9571e]
- Updated dependencies [c690ca82f]
- Updated dependencies [5942e9cff]
- Updated dependencies [de1190656]
- Updated dependencies [e9911bb9d]
- Updated dependencies [8834a8c92]
  - @hyperlane-xyz/sdk@8.0.0
  - @hyperlane-xyz/utils@8.0.0

## 7.3.0

### Minor Changes

- aa1ea9a48: updates the warp deployment config schema to be closer to the ica routing schema
- 323f0f158: Add ICAs management in core apply command

### Patch Changes

- 455a897fb: Fix a bug where it would try to relay the incorrect message from a transaction that dispatches multiple messages.
- Updated dependencies [2054f4f5b]
- Updated dependencies [a96448fa6]
- Updated dependencies [170a0fc73]
- Updated dependencies [9a09afcc7]
- Updated dependencies [24784af95]
- Updated dependencies [3e8dd70ac]
- Updated dependencies [aa1ea9a48]
- Updated dependencies [665a7b8d8]
- Updated dependencies [f0b98fdef]
- Updated dependencies [ff9e8a72b]
- Updated dependencies [97c1f80b7]
- Updated dependencies [323f0f158]
- Updated dependencies [61157097b]
  - @hyperlane-xyz/sdk@7.3.0
  - @hyperlane-xyz/utils@7.3.0

## 7.2.0

### Minor Changes

- d51815760: Support using the CLI to deploy warp routes that involve foreign deployments
- 81ab4332f: Remove ismFactoryAddresses from warpConfig
- 4b3537470: Changed the type of defaultMultisigConfigs, to track validator aliases in addition to their addresses.

### Patch Changes

- Updated dependencies [81ab4332f]
- Updated dependencies [4b3537470]
- Updated dependencies [fa6d5f5c6]
- Updated dependencies [fa6d5f5c6]
  - @hyperlane-xyz/sdk@7.2.0
  - @hyperlane-xyz/utils@7.2.0

## 7.1.0

### Minor Changes

- 5db46bd31: Implements persistent relayer for use in CLI

### Patch Changes

- Updated dependencies [6f2d50fbd]
- Updated dependencies [1159e0f4b]
- Updated dependencies [0e285a443]
- Updated dependencies [ff2b4e2fb]
- Updated dependencies [0e285a443]
- Updated dependencies [5db46bd31]
- Updated dependencies [0cd65c571]
  - @hyperlane-xyz/sdk@7.1.0
  - @hyperlane-xyz/utils@7.1.0

## 7.0.0

### Minor Changes

- fa424826c: Add support for updating the mailbox proxy admin owner
- 836060240: Add storage based multisig ISM types

### Patch Changes

- Updated dependencies [bbb970a44]
- Updated dependencies [fa424826c]
- Updated dependencies [f48cf8766]
- Updated dependencies [40d59a2f4]
- Updated dependencies [0264f709e]
- Updated dependencies [836060240]
- Updated dependencies [ba0122279]
- Updated dependencies [e6f9d5c4f]
- Updated dependencies [f24835438]
- Updated dependencies [5f41b1134]
  - @hyperlane-xyz/sdk@7.0.0
  - @hyperlane-xyz/utils@7.0.0

## 6.0.0

### Major Changes

- e3b97c455: Detangle assumption that chainId == domainId for EVM chains. Domain IDs and Chain Names are still unique, but chainId is no longer guaranteed to be a unique identifier. Domain ID is no longer an optional field and is now required for all chain metadata.

### Patch Changes

- Updated dependencies [7b3b07900]
- Updated dependencies [30d92c319]
- Updated dependencies [e3b97c455]
  - @hyperlane-xyz/sdk@6.0.0
  - @hyperlane-xyz/utils@6.0.0

## 5.7.0

### Minor Changes

- db0e73502: re-enable space key for multiselect cli prompt
- 7e9e248be: Add feat to allow updates to destination gas using warp apply
- 4c0605dca: Add optional proxy admin reuse in warp route deployments and admin proxy ownership transfer in warp apply
- db5875cc2: Add `hyperlane warp verify` to allow post-deployment verification.
- 956ff752a: Enable configuration of IGP hooks in the CLI

### Patch Changes

- Updated dependencies [5dabdf388]
- Updated dependencies [469f2f340]
- Updated dependencies [e104cf6aa]
- Updated dependencies [d9505ab58]
- Updated dependencies [04108155d]
- Updated dependencies [7e9e248be]
- Updated dependencies [4c0605dca]
- Updated dependencies [db9196837]
- Updated dependencies [db5875cc2]
- Updated dependencies [56328e6e1]
- Updated dependencies [956ff752a]
- Updated dependencies [39a9b2038]
  - @hyperlane-xyz/sdk@5.7.0
  - @hyperlane-xyz/utils@5.7.0

## 5.6.2

### Patch Changes

- Updated dependencies [5fd4267e7]
- Updated dependencies [a36fc5fb2]
  - @hyperlane-xyz/utils@5.6.2
  - @hyperlane-xyz/sdk@5.6.2

## 5.6.1

### Patch Changes

- 3474a8450: Explicitly define inquirer/core and inquirier/figures dependencies
  - @hyperlane-xyz/sdk@5.6.1
  - @hyperlane-xyz/utils@5.6.1

## 5.6.0

### Minor Changes

- 41035aac8: Add strategyUrl detect and validation in the beginning of `warp apply`
  Remove yaml transactions print from `warp apply`
- 29341950e: Adds new `core check` command to compare local configuration and on chain deployments. Adds memoization to the EvmHookReader to avoid repeating configuration derivation
- 32d0a67c2: Adds the warp check command to compare warp routes config files with on chain warp route deployments
- 3662297fc: Add prompt in `warp init` command to choose if a trusted relayer should be used instead of making the choice by default for the user and enable the `--yes` flag to default to a trusted ISM
- b1ff48bd1: Add rebasing yield route support into CLI/SDK
- d41aa6928: Add `EthJsonRpcBlockParameterTag` enum for validating reorgPeriod
- c3e9268f1: Add support for an arbitrary string in `reorgPeriod`, which is used as a block tag to get the finalized block.
- a4d5d692f: Update `warp apply` such that it updates in place AND extends in a single call
- 01e7070eb: updates the multi chain selection prompt by adding search functionality and an optional confirmation prompt for the current selection

### Patch Changes

- e89f9e35d: Update registry to v4.7.0
- Updated dependencies [f1712deb7]
- Updated dependencies [46044a2e9]
- Updated dependencies [02a5b92ba]
- Updated dependencies [29341950e]
- Updated dependencies [8001bbbd6]
- Updated dependencies [32d0a67c2]
- Updated dependencies [b1ff48bd1]
- Updated dependencies [d41aa6928]
- Updated dependencies [c3e9268f1]
- Updated dependencies [7d7bcc1a3]
- Updated dependencies [7f3e0669d]
- Updated dependencies [2317eca3c]
  - @hyperlane-xyz/utils@5.6.0
  - @hyperlane-xyz/sdk@5.6.0

## 5.5.0

### Patch Changes

- fcfe91113: Reuse SDK transaction typings in tx submitters
- Updated dependencies [2afc484a2]
- Updated dependencies [2afc484a2]
- Updated dependencies [3254472e0]
- Updated dependencies [fcfe91113]
- Updated dependencies [6176c9861]
  - @hyperlane-xyz/sdk@5.5.0
  - @hyperlane-xyz/utils@5.5.0

## 5.4.0

### Minor Changes

- 4415ac224: Add Gnosis safe transaction builder to warp apply

### Patch Changes

- Updated dependencies [4415ac224]
  - @hyperlane-xyz/utils@5.4.0
  - @hyperlane-xyz/sdk@5.4.0

## 5.3.0

### Minor Changes

- 35d4503b9: Update to registry v4.3.6
- aef3dbf4d: Remove mailbox choice prompt if it can be automatically detected from the registry

### Patch Changes

- a513e1b51: Override default with merkle hook for self relay
- Updated dependencies [eb47aaee8]
- Updated dependencies [50319d8ba]
- Updated dependencies [8de531fa4]
- Updated dependencies [746eeb9d9]
- Updated dependencies [fd536a79a]
- Updated dependencies [50319d8ba]
  - @hyperlane-xyz/sdk@5.3.0
  - @hyperlane-xyz/utils@5.3.0

## 5.2.1

### Patch Changes

- @hyperlane-xyz/sdk@5.2.1
- @hyperlane-xyz/utils@5.2.1

## 5.2.0

### Minor Changes

- a5afd20f3: Add CLI e2e typescript tests
- 203084df2: Added sdk support for Stake weighted ISM
- a46fe434a: Add hyperlane registry rpc and addresses --contract utils
- f2783c03b: Add ChainSubmissionStrategySchema
- 3c07ded5b: Add Safe submit functionality to warp apply

### Patch Changes

- Updated dependencies [a19e882fd]
- Updated dependencies [d6de34ad5]
- Updated dependencies [518a1bef9]
- Updated dependencies [203084df2]
- Updated dependencies [74a592e58]
- Updated dependencies [739af9a34]
- Updated dependencies [44588c31d]
- Updated dependencies [2bd540e0f]
- Updated dependencies [291c5fe36]
- Updated dependencies [69f17d99a]
- Updated dependencies [3ad5918da]
- Updated dependencies [291c5fe36]
- Updated dependencies [9563a8beb]
- Updated dependencies [73c232b3a]
- Updated dependencies [445b6222c]
- Updated dependencies [d6de34ad5]
- Updated dependencies [2e6176f67]
- Updated dependencies [f2783c03b]
- Updated dependencies [2ffb78f5c]
- Updated dependencies [3c07ded5b]
- Updated dependencies [815542dd7]
  - @hyperlane-xyz/sdk@5.2.0
  - @hyperlane-xyz/utils@5.2.0

## 5.1.0

### Minor Changes

- 013f19c64: Update to registry v2.5.0
- 013f19c64: Added SDK support for ArbL2ToL1Hook/ISM for selfrelay
- 013f19c64: Add output of hyperlane warp read to ./configs/warp-route-deployment.yaml
- 013f19c64: Remove registry.getUri() from core read logging to prevent registry error
- 013f19c64: Fixes the new chain message to display the correct command
- 013f19c64: Add check & confirm for existing mailbox to core deploy to allow users to decide if they want to deploy a new mailbox

### Patch Changes

- 013f19c64: Require at least 1 chain selection in warp init
- 013f19c64: feat: Add long-running CLI relayer
- Updated dependencies [013f19c64]
- Updated dependencies [013f19c64]
- Updated dependencies [013f19c64]
- Updated dependencies [013f19c64]
- Updated dependencies [013f19c64]
- Updated dependencies [013f19c64]
- Updated dependencies [013f19c64]
- Updated dependencies [013f19c64]
- Updated dependencies [013f19c64]
- Updated dependencies [013f19c64]
- Updated dependencies [013f19c64]
- Updated dependencies [013f19c64]
- Updated dependencies [013f19c64]
- Updated dependencies [013f19c64]
- Updated dependencies [19f7d4fd9]
  - @hyperlane-xyz/sdk@5.1.0
  - @hyperlane-xyz/utils@5.1.0

## 5.0.0

### Major Changes

- f1d70a5e8: refactor: select chain now become 2 step, select mainnet/testnet type first, then select chain

### Minor Changes

- 388d25517: Added HyperlaneRelayer for relaying messages from the CLI
- d0f7f21fd: Fix logging for hyperlane core apply
- d00f2ffc0: Displays formatted deployment plan to confirm warp deploy.
- 40255575c: Adds blockExplorers option on registry init.
- 708999433: Adds hyperlane warp apply
- 0e1a80e6e: Improve chain metadata and address fetching from github registries
- 5529d98d0: Add hyperlane core apply with update ownership
- 62d71fad3: Add hyperlane warp update to extend a warp config
- 49986aa92: Add collateralAddressOrDenom for collateralVault
- ded5718a0: Update hyperlane core read to log the config terminal "preview", only if the number of lines is < 250
- 5125b798d: Prompt for chain testnet/mainnet during chain definition flow
- bb470aec2: Add 'submit' command to CLI.

### Patch Changes

- 80ac5d28e: Display token symbol when balance is insufficient for command
- 6341edf2a: fix: use merkle tree hook address from registry for self relay hook derivations
- c539775d7: Default to mailbox address in registry
- c2a2897d7: Update CLI verbiage to ask for vault and not token when initiating collateralVault warp route.
- Updated dependencies [2c0ae3cf3]
- Updated dependencies [0dedbf5a0]
- Updated dependencies [388d25517]
- Updated dependencies [69a39da1c]
- Updated dependencies [4907b510c]
- Updated dependencies [488f949ef]
- Updated dependencies [c7f5a35e8]
- Updated dependencies [7265a4087]
- Updated dependencies [0a40dcb8b]
- Updated dependencies [f83b492de]
- Updated dependencies [79740755b]
- Updated dependencies [8533f9e66]
- Updated dependencies [ed65556aa]
- Updated dependencies [ab827a3fa]
- Updated dependencies [dfa908796]
- Updated dependencies [ed63e04c4]
- Updated dependencies [dfa908796]
- Updated dependencies [5aa24611b]
- Updated dependencies [cfb890dc6]
- Updated dependencies [708999433]
- Updated dependencies [5529d98d0]
- Updated dependencies [62d71fad3]
- Updated dependencies [49986aa92]
- Updated dependencies [7fdd3958d]
- Updated dependencies [8e942d3c6]
- Updated dependencies [fef629673]
- Updated dependencies [be4617b18]
- Updated dependencies [1474865ae]
  - @hyperlane-xyz/sdk@5.0.0
  - @hyperlane-xyz/utils@5.0.0

## 4.1.0

### Minor Changes

- 4cc9327e5: Update warp deploy to handle xerc20, initializerArgs to be the signer, update deploy gas constants

### Patch Changes

- 46652c62a: Fix the missing sorting in the YAML file generated
- 56be527d6: Fix typo in core read command
- 378a5b79f: Remove extra fields from warp core config
- Updated dependencies [36e75af4e]
- Updated dependencies [d31677224]
- Updated dependencies [4cc9327e5]
- Updated dependencies [1687fca93]
  - @hyperlane-xyz/sdk@4.1.0
  - @hyperlane-xyz/utils@4.1.0

## 4.0.0

### Major Changes

- df6a18053: Release CLI v4.0.0.

### Minor Changes

- 44cc9bf6b: Add CLI command to support AVS validator status check
- b05ae38ac: Gracefully handle RPC failures during warp send & fix deriving hook error that prevents warp and core test messages on the cli.
- 9304fe241: Use metadata builders in message relaying
- 6398aab72: Upgrade registry to 2.1.1
- 5c8ba0b85: Rename hyperlane config create chain -> hyperlane registry init. Rename all `configure` to `init`
- cd419c98a: Add a validator preFlightCheck command verifying that the validator has been announced for a given chain
- 35f869950: Add command to support creating agent configs
- bf7ad09da: feat(cli): add `warp --symbol` flag
- b0828b3d0: Reintroduce `ism read` and `hook read` commands
- 129bd871d: Add chain displayName prompt with default
- 4040db723: Fix createDefaultWarpIsmConfig to default to trusted relayer and fallback routing without prompts
- 6db9fa9ad: Implement hyperlane warp deploy
- bd3ca9195: Updates ci-test.sh to ci-advanced-test.sh.
- b7003cf35: Add stdout.rows to pagesize calculation with DEFAULT_PAGE_SIZE

### Patch Changes

- 3283eefd6: Removes default pattern for chain name when creating a new chain.
- 4dd2651ee: Add xerc20 limit lookups to warp read
- 6b63c5d82: Adds deployment support for IsmConfig within a WarpRouteConfig
- Updated dependencies [b05ae38ac]
- Updated dependencies [9304fe241]
- Updated dependencies [bdcbe1d16]
- Updated dependencies [6b63c5d82]
- Updated dependencies [e38d31685]
- Updated dependencies [e0f226806]
- Updated dependencies [6db9fa9ad]
  - @hyperlane-xyz/sdk@4.0.0
  - @hyperlane-xyz/utils@4.0.0

## 3.16.0

### Patch Changes

- Updated dependencies [f9bbdde76]
- Updated dependencies [5cc64eb09]
  - @hyperlane-xyz/sdk@3.16.0
  - @hyperlane-xyz/utils@3.16.0

## 3.15.1

### Patch Changes

- 921e449b4: Support priorityFee fetching from RPC and some better logging
- Updated dependencies [acaa22cd9]
- Updated dependencies [921e449b4]
  - @hyperlane-xyz/sdk@3.15.1
  - @hyperlane-xyz/utils@3.15.1

## 3.15.0

### Minor Changes

- 51bfff683: Mint/burn limit checking for xERC20 bridging
  Corrects CLI output for HypXERC20 and HypXERC20Lockbox deployments

### Patch Changes

- Updated dependencies [51bfff683]
  - @hyperlane-xyz/sdk@3.15.0
  - @hyperlane-xyz/utils@3.15.0

## 3.14.0

### Minor Changes

- f4bbfcf08: AVS deployment on mainnet

### Patch Changes

- @hyperlane-xyz/sdk@3.14.0
- @hyperlane-xyz/utils@3.14.0

## 3.13.0

### Minor Changes

- b22a0f453: Add hyperlane validator address command to retrieve validator address from AWS
- 39ea7cdef: Implement multi collateral warp routes
- babe816f8: Support xERC20 and xERC20 Lockbox in SDK and CLI
- b440d98be: Added support for registering/deregistering from the Hyperlane AVS

### Patch Changes

- b6b26e2bb: fix: minor change was breaking in registry export
- Updated dependencies [39ea7cdef]
- Updated dependencies [babe816f8]
- Updated dependencies [0cf692e73]
  - @hyperlane-xyz/sdk@3.13.0
  - @hyperlane-xyz/utils@3.13.0

## 3.12.0

### Minor Changes

- cc8731985: Default to home directory for local registry
- ff221f66a: Allows a developer to pass a private key or address to dry-run, and ensures HYP_KEY is only used for private keys.
- eba393680: Add CLI-side submitter to use SDK submitter from CRUD and other command modules.

### Patch Changes

- 2b7dfe27e: Improve defaults in chain config command
- Updated dependencies [eba393680]
- Updated dependencies [69de68a66]
  - @hyperlane-xyz/sdk@3.12.0
  - @hyperlane-xyz/utils@3.12.0

## 3.11.1

### Patch Changes

- 78b77eecf: Fixes for CLI dry-runs
- Updated dependencies [c900da187]
  - @hyperlane-xyz/sdk@3.11.1
  - @hyperlane-xyz/utils@3.11.1

## 3.11.0

### Minor Changes

- f8b6ea467: Update the warp-route-deployment.yaml to a more sensible schema. This schema sets us up to allow multi-chain collateral deployments. Removes intermediary config objects by using zod instead.
- b6fdf2f7f: Implement XERC20 and FiatToken collateral warp routes
- aea79c686: Adds single-chain dry-run support for deploying warp routes & gas estimation for core and warp route dry-run deployments.
- 917266dce: Add --self-relay to CLI commands
- b63714ede: Convert all public hyperlane npm packages from CJS to pure ESM
- 450e8e0d5: Migrate fork util from CLI to SDK. Anvil IP & Port are now optionally passed into fork util by client.
- 3528b281e: Restructure CLI params around registries
- af2634207: Introduces `hyperlane hook read` and `hyperlane ism read` commands for deriving onchain Hook/ISM configs from an address on a given chain.

### Patch Changes

- 8246f14d6: Adds defaultDescription to yargs --key option.
- Updated dependencies [811ecfbba]
- Updated dependencies [f8b6ea467]
- Updated dependencies [d37cbab72]
- Updated dependencies [b6fdf2f7f]
- Updated dependencies [a86a8296b]
- Updated dependencies [2db77f177]
- Updated dependencies [3a08e31b6]
- Updated dependencies [917266dce]
- Updated dependencies [aab63d466]
- Updated dependencies [2e439423e]
- Updated dependencies [b63714ede]
- Updated dependencies [3528b281e]
- Updated dependencies [450e8e0d5]
- Updated dependencies [2b3f75836]
- Updated dependencies [af2634207]
  - @hyperlane-xyz/sdk@3.11.0
  - @hyperlane-xyz/utils@3.11.0

## 3.10.0

### Minor Changes

- 3ec81081c: Breaking: Update the `hyperlane chains list` command to accept an `env` (either 'mainnet' or 'testnet') to list chains for.

  Update `hyperlane chains list` command to pull the set of core chains from the contract addresses constant in the SDK.

- 96485144a: SDK support for ICA deployment and operation.
- 4e7a43be6: Replace Debug logger with Pino

### Patch Changes

- 5373d54ca: Add --log and --verbosity settings to CLI
- Updated dependencies [96485144a]
- Updated dependencies [38358ecec]
- Updated dependencies [ed0d4188c]
- Updated dependencies [4e7a43be6]
  - @hyperlane-xyz/utils@3.10.0
  - @hyperlane-xyz/sdk@3.10.0

## 3.9.0

### Minor Changes

- 11f257ebc: Add Yield Routes to CLI

### Patch Changes

- Updated dependencies [11f257ebc]
  - @hyperlane-xyz/sdk@3.9.0
  - @hyperlane-xyz/utils@3.9.0

## 3.8.2

### Patch Changes

- bfc2b792b: Fix bug with HypCollateral warp route deployments
  - @hyperlane-xyz/sdk@3.8.2
  - @hyperlane-xyz/utils@3.8.2

## 3.8.1

### Patch Changes

- Updated dependencies [5daaae274]
  - @hyperlane-xyz/utils@3.8.1
  - @hyperlane-xyz/sdk@3.8.1

## 3.8.0

### Patch Changes

- 9681df08d: TestRecipient as part of core deployer
- 9681df08d: Update CLI Warp route deployment output shape to new WarpCore config
- Updated dependencies [9681df08d]
- Updated dependencies [9681df08d]
- Updated dependencies [9681df08d]
- Updated dependencies [9681df08d]
- Updated dependencies [9681df08d]
- Updated dependencies [9681df08d]
- Updated dependencies [9681df08d]
- Updated dependencies [9681df08d]
- Updated dependencies [9681df08d]
- Updated dependencies [9681df08d]
- Updated dependencies [9681df08d]
- Updated dependencies [9681df08d]
  - @hyperlane-xyz/sdk@3.8.0
  - @hyperlane-xyz/utils@3.8.0

## 3.7.0

### Minor Changes

- 84e508039: Improve send transfer ergonomics by omitting token type flag
- 7ff826a8f: Merged agent addresses will now include igp as the zero address if not configured as the hook

### Patch Changes

- ab17af5f7: Updating HyperlaneIgpDeployer to configure storage gas oracles as part of deployment
- Updated dependencies [6f464eaed]
- Updated dependencies [87151c62b]
- Updated dependencies [ab17af5f7]
- Updated dependencies [7b40232af]
- Updated dependencies [54aeb6420]
  - @hyperlane-xyz/sdk@3.7.0
  - @hyperlane-xyz/utils@3.7.0

## 3.6.2

### Patch Changes

- 99fe93a5b: Removed IGP from preset hook config
  - @hyperlane-xyz/sdk@3.6.2
  - @hyperlane-xyz/utils@3.6.2

## 3.6.1

### Patch Changes

- Updated dependencies [3c298d064]
- Updated dependencies [ae4476ad0]
- Updated dependencies [f3b7ddb69]
- Updated dependencies [df24eec8b]
- Updated dependencies [78e50e7da]
- Updated dependencies [e4e4f93fc]
  - @hyperlane-xyz/utils@3.6.1
  - @hyperlane-xyz/sdk@3.6.1

## 3.6.0

### Patch Changes

- 67a6d971e: Added `shouldRecover` flag to deployContractFromFactory so that the `TestRecipientDeployer` can deploy new contracts if it's not the owner of the prior deployments (We were recovering the SDK artifacts which meant the deployer won't be able to set the ISM as they needed)
- Updated dependencies [67a6d971e]
- Updated dependencies [612d4163a]
- Updated dependencies [0488ef31d]
- Updated dependencies [8d8ba3f7a]
  - @hyperlane-xyz/sdk@3.6.0
  - @hyperlane-xyz/utils@3.6.0

## 3.5.1

### Patch Changes

- Updated dependencies [a04454d6d]
  - @hyperlane-xyz/sdk@3.5.1
  - @hyperlane-xyz/utils@3.5.1

## 3.5.0

### Patch Changes

- 05a943b4a: Skip mandatory balance check for remotes in send commands"
- Updated dependencies [655b6a0cd]
- Updated dependencies [08ba0d32b]
- Updated dependencies [f7d285e3a]
  - @hyperlane-xyz/sdk@3.5.0
  - @hyperlane-xyz/utils@3.5.0

## 3.4.0

### Patch Changes

- e06fe0b32: Supporting DefaultFallbackRoutingIsm through non-factory deployments
- dcf8b800a: Fixes for commands with --yes flag
- 9c7dbcb94: Remove domainId and protocolType setting when creating chain config
- Updated dependencies [7919417ec]
- Updated dependencies [fd4fc1898]
- Updated dependencies [e06fe0b32]
- Updated dependencies [b832e57ae]
- Updated dependencies [79c96d718]
  - @hyperlane-xyz/sdk@3.4.0
  - @hyperlane-xyz/utils@3.4.0

## 3.3.0

### Minor Changes

- 7e620c9df: Allow CLI to accept hook as a config

### Patch Changes

- f44589e45: Improve warp and kurtosis deploy command UX
- 2da6ccebe: Allow users to only configure validators for their chain
  - Don't restrict user to having two chains for ism config
  - If the user accidentally picks two chains, we prompt them again to confirm if they don't want to use the hyperlane validators for their multisigConfig

- 9f2c7ce7c: Removing agentStartBlocks and using mailbox.deployedBlock() instead
- 9705079f9: Improve UX of the send and status commands
- c606b6a48: Add figlet to CLI
- Updated dependencies [7e620c9df]
- Updated dependencies [350175581]
- Updated dependencies [9f2c7ce7c]
  - @hyperlane-xyz/sdk@3.3.0
  - @hyperlane-xyz/utils@3.3.0

## 3.2.0

### Minor Changes

- df693708b: Add support for all ISM types in CLI interactive config creation

### Patch Changes

- 433c5aadb: Fix error form version command
- Updated dependencies [df693708b]
  - @hyperlane-xyz/sdk@3.2.0
  - @hyperlane-xyz/utils@3.2.0

## 3.1.10

### Patch Changes

- 97f4c9421: Various user experience improvements
  - @hyperlane-xyz/sdk@3.1.10
  - @hyperlane-xyz/utils@3.1.10
