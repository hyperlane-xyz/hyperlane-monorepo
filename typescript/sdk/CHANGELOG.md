# @hyperlane-xyz/sdk

## 46.1.0

### Minor Changes

- 9dac66d: Added `offchainLookupRequestHash` and its `OffchainLookupRequest` type, which hash the framed (v2) offchain lookup authentication payload. The payload binds the URL template, sender, call data, message id, origin transaction hash and signing time. `offchainLookupRequestMessageHash` was left unchanged.

  The CCS reveal lookup (POST) required framed (v2) relayer signatures instead of the packed (v1) format; a POST body without v2 credentials, including one signed with v1, was answered with 401. A v2 body was required to carry a non-empty hex `origin_tx_hash`, and the reveal handler used only that signed value; a missing, null or empty one was answered with 401. A v2 request was accepted only when its `issued_at` was at most `CCS_AUTH_MAX_AGE_SECONDS` old and at most 5 seconds ahead of the server clock, and only when its signed `message_id` was the id of the reveal message being looked up. `CCS_AUTH_MAX_AGE_SECONDS` defaulted to 30 when unset and otherwise had to be decimal seconds from 10 to 120, or startup failed. The calldata lookup (GET) kept the v1 format. Each 401 kept the same response body and was logged with its `reason`, and a reveal whose signed `message_id` did not match was logged with both ids before the 403.

  The TypeScript relayer signed only CCS reveal lookups, those whose call data starts with the `getCallsFromRevealMessage(bytes)` selector, using the framed (v2) payload instead of the packed (v1) one. Their POST body carried the delivered message's `message_id` and the signing time as `issued_at`. Other offchain lookup POST requests were sent without a signature, `message_id` or `issued_at`. A reveal lookup was signed and sent only when its `getCallsFromRevealMessage` argument was the message being delivered; other reveal POSTs were skipped. The signed reveal POST refused redirects, so its body was not forwarded to another host.

### Patch Changes

- 384d90e: Fixed Aevo xERC20 test deployments that rejected JSON-RPC providers from another copy of ethers.
- b71af7e: Removed the default multisig configurations for Abstract, LazAI, Metis, Mocachain and Sonic so new core deployments exclude these origins.
- c1c04ce: Removed repeated metadata validation when extending providers or selecting a subset of chains.
- e3a8e29: Added validator configuration for an Explorer insertion endpoint, optional RPC indexing fallback, and local smoke tests that skip pre-start signatures when the on-chain frontier is verified.
- 4c5d2b2: Validator config validation rejected `allowRpcIndexingFallback: false` with a custom `websocketUrl` and no `explorerApiUrl`, matching the validator's startup check.
- 4c5d2b2: Updated the migration guidance for the removed validator `lightweight` settings to explain how to use Explorer for routine insertion indexing.
- a0c7cb8: Sped up `WarpCore.FromConfig` for combined warp routes by skipping address comparisons across unrelated routes and building each token's connections in one pass.
- Updated dependencies [5ae28be]
- Updated dependencies [825ce9b]
- Updated dependencies [d4c9095]
- Updated dependencies [73d6d9b]
- Updated dependencies [c3235bc]
- Updated dependencies [369b16b]
  - @hyperlane-xyz/utils@46.1.0
  - @hyperlane-xyz/aleo-sdk@46.1.0
  - @hyperlane-xyz/radix-sdk@46.1.0
  - @hyperlane-xyz/provider-sdk@12.0.0
  - @hyperlane-xyz/deploy-sdk@12.0.0
  - @hyperlane-xyz/cosmos-sdk@46.1.0
  - @hyperlane-xyz/tron-sdk@26.2.0
  - @hyperlane-xyz/core@12.4.0
  - @hyperlane-xyz/starknet-core@46.1.0

## 46.0.0

### Major Changes

- ee9486d: Added the `accessManager` transaction submitter for contracts governed by an OpenZeppelin v5 AccessManager:
  - Each transaction is wrapped in an AccessManager `schedule` or `execute` call and sent through the configured `proposerSubmitter`.
  - With the optional `caller` set, immediate calls are executed and delayed ones are scheduled; without it, every call is scheduled.
  - Once a call is scheduled, later immediate calls are also returned as `execute` transactions, including in later `submit()` calls, so the original order is kept.
  - The `execute` transactions are returned after the proposer output and must be submitted in that order once the delay has passed.
  - Calls whose operation is already scheduled are not scheduled again or executed right away, even when the caller no longer needs a delay; only their `execute` is returned.
  - Strategy validation checks `caller` against the proposer's Safe, timelock, jsonRpc `userAddress` or nested AccessManager address when the config has one.

  Added an optional `refundAddress` to the interchain account submitter, required when the ICA is owned by an AccessManager.

- 9ca9eaa: Aevo xERC20 tokens, which hold a mint authority and a cap for each minter instead of the Standard or Velodrome limits, were supported as `XERC20Type.Aevo`. `deriveXERC20TokenType` returned it for a token, or the EIP-1967 implementation behind it, that carries `updateAuthority`, `setCap`, `authorities` and `caps` and neither the Standard nor the Velodrome setters, and `UnknownXERC20TypeError` still reported any other token.

  `xERC20.warpRouteLimits` accepted `{ type: 'aevo', authorized: false }`, for a minter that has no authority, and `{ type: 'aevo', authorized: true, cap }`, where `cap` is `{ type: 'unlimited' }`, for the cap of zero on which the token mints without bound, or `{ type: 'raw', value }`, where `value` is a positive integer that fits a uint256, accepted as a bigint, a safe integer or a decimal string and parsed as a decimal string. A `value` of zero was rejected as not positive, as `{ type: 'unlimited' }` is how a config leaves a minter without a bound, and `warp apply` set a cap of zero for it. The cap the token keeps for a minter whose authority is revoked is not reported, and revoking a minter left it alone, so `warp apply` set the cap along with the authority whenever it authorized a minter, the cap first. A cap bounded what the minter had outstanding, what it had minted and not burned, which the token counted for each minter and lowered with a burn. A raw cap was written to registry files as a quoted string, so a cap above 2^53 read back exactly. `EvmXERC20Module.fromWarpRouteConfig` wrote a raw cap as the decimal string of its value where the config entered the module, so a config the schema did not parse, with a cap spelled with leading zeros, was compared to what the token held as the cap it declared and not as another one. `EvmXERC20Module.update` also compared raw caps by value, so a config handed to it directly did not plan a `setCap` on every apply for a cap the token already held.

  `EvmXERC20AevoAdapter.getMintAuthority` took an optional `blockTag` and read the authority and the cap of a minter at that block or, without one, at the latest block as `getBlock('latest')` reported it, instead of each at the latest state of its own. Two such reads could straddle the block that sets the cap of a minter and authorizes it, and pair the cap before it with the authority after it. A read at that block that failed was not made again at the latest state.

  The `limits` of `xERC20.extraBridges` rejected Aevo limits, as which other contracts may mint an Aevo token is not modelled, and a non-empty `xERC20.extraBridges` was rejected as a whole when `warpRouteLimits` was Aevo, as nothing was derived for it and Standard or Velodrome limits could not be applied to a token without their setters. The schema rejected Aevo `xERC20.warpRouteLimits` on an `xERC20Lockbox` config as well, as the limits of an Aevo token applied to the router of an `xERC20` route, and the router of a lockbox reads limits through getters an Aevo token does not have. The readers derived what the token holds for a router, `warp check` compared it to the deploy config, and `warp apply` set it with `setCap` and `updateAuthority` on the token. The other minters of an Aevo token, such as the L2 bridge the token authorizes when it is initialized, were neither derived nor managed: `warp check` reported no drift for them and `warp apply` left them alone. A deploy config that omitted `xERC20.warpRouteLimits` for an Aevo route reported the derived limits of its router as drift, as it does for a Standard route.

  The owner of an Aevo token was read through its `owner()` and, when `xerc20 apply` expected another owner, handed over with the token's own `setOwner`, in a transaction that follows the limit transactions, as the ownership transfer does for the other token types. `warp deploy` and `warp apply` left the owner of the token alone, as they do for every type. `setOwner` takes effect at once and the new owner accepts nothing, so a transfer to an address that cannot act as owner cannot be undone. The token reverts `setOwner` for the zero address, so an expected owner of the zero address was refused instead of emitting a transaction that fails. `EvmXERC20Reader.readOwner` read no owner only for a token without an `owner()`, such as one that uses AccessControl, and rethrew any other error, for every token type, where it read no owner for any failure, so an owner that could not be read dropped an ownership change without a trace. `EvmXERC20Module.update` with `includeOwnership` refused to hand over an Aevo token whose owner it could not read, and left another type without an `owner()` alone, as before.

  `EvmXERC20Module` no longer emitted a transaction for a limit the token already held, a zero limit included. `EvmWarpRouteReader.deriveTokenType` read a HypXERC20 router as `xERC20`, instead of `collateral` or `collateralFiat`, when its token exposed no `mintingCurrentLimitOf`; it recognized the router by the `burn(address,uint256)` call in its code.

  `EvmXERC20AevoAdapter`, `AevoXERC20Limits`, `AevoMintAuthority`, `XERC20AevoCapType`, `XERC20AevoCapConfig` and `XERC20_AEVO_ABI` were exported.

  `deployAevoXERC20Token` and its result type `DeployedAevoXERC20Token` were exported. They put the recorded Aevo token, its code etched at the addresses it has on the aevo chain, on a Hardhat or Anvil node, the one the provider of the `deployer` is connected to, so that tests of other packages ran against the real token code. They also put a stand-in for the contract the token deposits to when it mints, which accepts the deposit and credits nothing, on the node where its address held no code. A node that kept its state could run them again, and a token another account owned was taken back for the `deployer`, funding that account only when it held too little to pay for it, and setting its balance back only then.

  `XERC20Type`, `XERC20Limits` and the `xERC20.warpRouteLimits` union gained a member, `aevo`, which broke consumers that assumed two. A config literal that declares `type: XERC20Type.Standard` or `type: XERC20Type.Velo` outside a position that fixes its type was widened to the enum and needed a type annotation, such as `XERC20VSLimitConfig`. An exhaustive `switch` over `XERC20Type` or `XERC20Limits` needed an `Aevo` case, and an `else` branch that assumed Velodrome also received Aevo.

- 1f31dfc: Routers over Aevo xERC20 tokens were given a `TokenStandard` of their own, `EvmHypAevoXERC20`, which broke an exhaustive `Record<TokenStandard, ...>` or `switch` over it, and an SDK without it did not parse a route config that carries it. `EvmHypAevoXERC20Adapter` reported the limits of such a router like those of any other xERC20 router, from its authority, its cap and the amount it had minted and not burned, which it read through the undocumented getter behind the exported `AEVO_OUTSTANDING_SELECTOR`. What the router had bridged was that amount, not the supply of the token. The authority, the cap and that amount were read at one block, the latest one as `getBlock('latest')` reported it, so that a block that changes them while they are read was not seen in part, and `getLimits()` returned the four limits of the router from them. The burn maximum of a router with a cap was its cap, or the amount minted and not burned where that was beyond the cap, as the token bounds a burn by that amount and not by the cap, so the burn limit never exceeded it. The amount minted and not burned was read only where a limit needed it: the mint maximum, which the authority and the cap alone decide, and the mint limit and the burn maximum of a router without a cap did not read it, so a failure to read it did not fail them. An Aevo router needed no approval of its token for itself from the sender, as the burn of the token took no allowance.

  `warp deploy` and a `warp apply` that adds a chain wrote the standard of each EVM xERC20 router from its token, as the exported `deriveEvmXERC20Standard` gave it: `EvmHypAevoXERC20` for an Aevo token, and `EvmHypVSXERC20` for a Velodrome token, which was written as `EvmHypXERC20` before. For a re-exported Velodrome route, `WarpCore` and the rebalancer then limited a transfer to half of the buffer cap of its router, and its balance and limits metrics were labelled `EvmHypVSXERC20` where they were labelled `xERC20` and `EvmHypXERC20`, with the router as the `wallet_address` of its balance metric in place of the xERC20 token. `warp deploy` resolved the standards of all its routers before it deployed any, and reused them for the registry config. A `warp apply` that adds a chain resolved the standards of the chains that already existed before it deployed any token router, and where the token of one could not be read it kept the standard of its registry token, with a warning, if that token was still the configured token and of its token type, and aborted if it was not. It resolved the standard of each new chain before deploying its router, so that a chain whose token could not be read, such as an Aevo token without the outstanding getter, failed alone: the other new chains were deployed and saved to the registry, and the command then reported the failed chain. A route that deployed all its new chains together, with a hybrid hook and ISM, resolved the standards of all of them before it deployed any.

  `warp read` logged the limits of an Aevo router in the same table as the other xERC20 routers, read through `getLimits()`. It warned of an xERC20 router whose limits it could not read and left it out of the table, instead of failing before it derived any config. `getXERC20Info` of `@hyperlane-xyz/metrics` read an Aevo token through `getLimits()`, so that its four limits came from one block.

  `deriveXERC20TokenType` and `deriveEvmXERC20Standard` threw an `Error`, not an `UnknownXERC20TypeError`, for a token behind an EIP-1967 proxy whose implementation had no bytecode, as they did for a token address without any, instead of reading it as a token of no known type. `warp read` and `warp check` failed for a route whose xERC20 proxy had an implementation without bytecode, where they had warned and skipped its xERC20 config. `deriveEvmXERC20Standard` threw an `Error` naming the token and the selector for an Aevo token without the getter behind `AEVO_OUTSTANDING_SELECTOR`, instead of answering `EvmHypAevoXERC20` for a router whose limits and bridged supply could not be read, so that `warp deploy` failed for such a token before deploying any router, and a `warp apply` that adds a chain failed the new chain of such a token alone.

  `contractDouble`, the typed partial test double of a contract, was exported from `@hyperlane-xyz/sdk` for the tests of other packages.

- 8509874: Removed `websocketAuthorityEnabled` from relayer configuration and made `websocketUrl` enable canonical live websocket indexing, with RPC responsible for history recovery and fallback. For RPC-only indexing, omit `websocketUrl`.
- d5e4e91: Removed lightweight validator mode and its `lightweight` and `leightweigt` configuration fields. Validators now require RPC indexing for historical recovery before handing off to optional live WebSocket insertions. Existing configurations must remove either field, including when set to `false`.

  Deferred RPC-free indexing until a supported bootstrap and recovery solution is available, potentially through a future snapshot service.

### Minor Changes

- 5ad5b80: Added the initial Abacus Works validator configuration for Aevo mainnet.
- 27a97af: Aggregation hook updates were changed to update the members in place and keep the aggregation address when every member keeps its address, instead of redeploying every member and the aggregation. Changing only a member's owner, paused state, capacity or other mutable field no longer replaces the aggregation, so `warp apply` and `core apply` do not set a new hook, and members that did not change are not orphaned. The aggregation is still redeployed when a member cannot be updated in place, for example when the duration of a rate limited member, the max fee of a protocol fee member, the fallback of a fallback routing member or the oracle key of an IGP member changes, when an IGP member loses a remote from its overhead or oracle config, when a routing member loses a destination, when the members or their types do not match, when a member that is given as an address is not a member of the aggregation, when a default or merkle tree member that is kept is bound to another mailbox than the one of the module, when the fallback of a fallback routing member that is not given as an address is bound to another mailbox than the one of the module, when the fallback of a fallback routing member is given as an address other than the deployed one, or when the token has a hybrid hook and ISM. The transactions of an update are now signed by the owners of the members that change.
- e4d30ea: The legacy BlacklistIsm reader now falls back to scanning MessageBlacklisted logs from genesis when the block explorer cannot supply the contract deployment block, so blacklist ISMs stay readable on chains without a getcontractcreation-capable explorer. The scan itself still runs through the existing EvmEventLogsReader strategies (explorer log queries first, RPC range pagination as the fallback); only the start block changes to genesis. The explorer-derived deployment block remains the authoritative lower bound when available; the reader no longer bisects historical eth_getCode to derive one, which could converge above the true deployment block on pruned nodes and silently drop earlier blacklisted IDs. A genesis start only adds empty ranges, never omits an entry. The replay still depends on the provider retaining the historical logs it is asked for, and a wide pagination range plus fail-closed behaviour on any range it cannot complete keep it from returning a partial set.
- cdeacee: Added the initial Abacus Works validator configuration for Collect mainnet.
- d61a29e: The xERC20 extra-bridge type was made explicit, and legacy entries were identified on-chain, so CCIP token pools were excluded from managed-lockbox metrics without hiding RPC failures.
- f32ac07: Added transaction submission observers and typed failures that retained known identities across delegated sends, ambiguous broadcast responses, and later failures.

  Solana sends were limited to one signed identity per invocation. Automatic blockhash resubmission was disabled by default, and the deprecated `enableBlockhashResubmit: true` setting was rejected before signing; callers using that setting must remove it or set it to `false`. Unresolved sends retained their original signature rather than risking duplicate execution with a fresh blockhash.

  Tron receipt waits gained per-call deadlines covering requests, retries, confirmation checks, and receipt construction. Timed-out HTTP requests were cancelled without changing other waits or shared transport settings.

### Patch Changes

- bb87f05: Expanded Aevo's default validator set to 3-of-4 Abacus Works, Enigma, Luganodes, and Mitosis, and Elysium's to 2-of-3 Abacus Works, Luganodes, and Mitosis.
- ce47020: Fixed the docs link in the SmartProvider RPC error message, which pointed at a page that no longer exists.
- 45001f9: ICA message bodies for routers predating `@hyperlane-xyz/core@8.0.0` are now encoded as `abi.encode(owner, ism, calls)` in `InterchainAccount.estimateIcaHandleGas` and in the `getCallRemote` mailbox quote fallback, so handle gas estimation no longer reverts on those routers. The `handle()` simulation in `estimateIcaHandleGas` was moved onto a provider-connected router, because a signer-connected router rejected the `from: mailbox` override and silently dropped every estimate without a `routerOverride` to the per-call fallback. The router format is determined by probing the `bytecodeHash()` getter, which first shipped alongside the packed body in 8.0.0, rather than from quote failures, which downstream hooks can also cause. The configured `userSalt` is now encoded into the estimated and quoted message bodies, and `getCallRemote` now dispatches a non-empty `userSalt` through the salted `callRemoteWithOverrides` overload; an empty or unset salt still uses the 5-argument overload, and a user salt on a pre-8.0.0 origin router is rejected. When the destination interchain account is not yet deployed, the per-call gas fallback now adds the simulated `getDeployedInterchainAccount` cost; when that simulation fails, or the deployment status cannot be read, a conservative 150,000 deployment gas allowance is added instead.

  `TestLegacyInterchainAccountRouter` and `TestLegacyInterchainAccountMessage` were added as test fixtures reproducing the core 7.1.10 router and message library; only the names and relative import paths differ from the released source.

- 5e9627d: Added Luganodes and Enigma to the default validator sets for Robinhood, Arc, and Collect. Robinhood and Arc moved to 3-of-4, and Collect moved to 2-of-3.
- 9808703: Added `ccipReadAllowedDomains` to relayer configuration. CCIP reads now require an explicitly allowed HTTPS hostname. The relayer drops a message when the allowlist blocks every way to satisfy its ISM.
- c640d1f: Removed default multisig configurations for nine retired mainnet chains so new core deployments exclude these origins. Kept the active Nesachain deployment supported.
- a300484: Restored Mantra's default multisig configuration so core deployments support Mantra as an origin again.
- e3b9c16: RoutingFee warp-apply updates now clear destinations removed from the target config instead of leaving them wired. The plain RoutingFee branch of `EvmTokenFeeModule.update` prunes orphan sub-fee entries and emits `setFeeContract(domain, 0)` for on-chain destinations absent from the target, mirroring the existing CrossCollateralRoutingFee removal logic. `EvmTokenFeeReader` now enumerates the RoutingFee contract's own `domains()` set so every configured destination is discovered independently of router enrollment, which also keeps existing sub-fee pointers from being needlessly redeployed when a destination is omitted from the caller's read hints. Removal and pointer transactions now carry the chain's EVM chain ID rather than its Hyperlane domain ID so the JSON-RPC submitter accepts them on chains where the two differ. For legacy pre-11.0.0 RoutingFee contracts that lack the `domains()` selector, `createTokenFeeUpdateTxs` forwards the already-observed on-chain destinations as read hints (unioned with the target and caller destinations) so the fallback reread still discovers and clears orphan destinations rather than returning early.
- 94917ea: Migrated Safe-hosted governance proposals and pending transaction operations to the Safe Queue Service before the legacy endpoints retire. Preserved support for custom Safe Transaction Services.
- b88e58c: Updated the scraper configuration schema description to document WebSocket endpoints for finalized Solana events.
- 78deaf4: Aligned validator WebSocket configuration validation with the Rust agent: URLs must use `/validators` without query parameters. Updated the schema description to reflect RPC-verified live-start handoff and checkpoint verification, so invalid configurations are rejected before startup.
- b60bcbb: Updated warp send to confirm delivery directly on each destination chain through the SDK. Added CosmWasm delivery polling and Starknet RPC failover for delivery reads, and fixed Aleo RPC encoding for structured delivery keys.
- e927ec6: The minimum zod version was raised to 4.6.7, which bounds memory use when validating oversized constrained collections (GHSA-mrhx-c7xc-m3w5).
- Updated dependencies [ee9486d]
- Updated dependencies [e40bf51]
- Updated dependencies [ce47020]
- Updated dependencies [45001f9]
- Updated dependencies [4ce76cb]
- Updated dependencies [f32ac07]
- Updated dependencies [e40bf51]
- Updated dependencies [e40bf51]
- Updated dependencies [b60bcbb]
- Updated dependencies [e927ec6]
- Updated dependencies [e927ec6]
  - @hyperlane-xyz/core@12.4.0
  - @hyperlane-xyz/tron-sdk@26.1.0
  - @hyperlane-xyz/utils@46.0.0
  - @hyperlane-xyz/aleo-sdk@46.0.0
  - @hyperlane-xyz/deploy-sdk@11.0.4
  - @hyperlane-xyz/provider-sdk@11.0.4
  - @hyperlane-xyz/cosmos-sdk@46.0.0
  - @hyperlane-xyz/radix-sdk@46.0.0
  - @hyperlane-xyz/starknet-core@46.0.0

## 45.2.0

### Minor Changes

- bdeb314: An optional `blockTag` parameter was added to `readBlacklistedIds` to read a Blacklist ISM's blacklisted IDs as of that block rather than the latest one. It was passed to `values()`, and the log replay for deployments that predate on-chain enumeration stopped at that block, with a named tag such as `finalized` resolved to its block number first. A deployment the explorer reported as made after that block read as an empty set.
- fe5dfda: Added the initial 1-of-1 Abacus Works Elysium validator set for deployment testing.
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

- d2ea605: Included custom hooks in automatic Aleo remote-transfer quotes so transactions used the correct hook fee instead of failing with an insufficient maximum fee.
- f265d2f: Token fee support was disabled for ERC4626, fiat token, xERC20, and xERC20 lockbox routers. Configured token fees caused quotes and outbound transfers to revert until the fee recipient was removed. The SDK rejected unsupported token fee deployments and fee hooks on incompatible router types, including when fee hook update transactions were built directly, rejected adding token fees to xERC20 and xERC20 lockbox routers without an existing fee regardless of the requested contract version, allowed existing fees on those routers to be updated or removed, and required fee removal before upgrading them.
- 8b65668: Updated the default Elysium validator set to require signatures from both Abacus Works and Luganodes.
- aa84958: Removed batch barriers from bounded async maps, parallelized independent gas simulation and fee reads, and bounded concurrent rebalancer monitor reads to reduce polling latency. Failed maps stopped scheduling new work and drained active calls before rejecting, preserving backpressure across retries.

  Failed inventory or confirmed-block supply reads prevented the monitor from emitting a partial polling cycle, avoiding fabricated zero balances or latest-state supplies in confirmed-block events.

  Failed numeric Tron block lookups also prevented latest-state supply from being emitted, while intentional optional named tags remained supported.

- 63fa540: Added support for fractional-second polling intervals in chain indexing and validator checkpoint configuration, allowing operators to poll fast chains more frequently. Intervals must be at least 0.01 seconds (10 ms). Existing whole-second settings and defaults were preserved.
- c520224: Invariant regular expressions were reused across calls, redundant URL parsing was removed from RPC-header and explorer helpers, and independent token reads were overlapped with bounded concurrency and failure draining. URL normalization, validation, and dependent read ordering were preserved.
- d770c3b: Preserved exact Radix local-transfer amounts when converting atomic units to decimal strings, preventing rounding and scientific notation in transaction requests.
- 1baa78e: Added an optional PostgreSQL URL to enable shared relayer diagnostics storage.
- 6e5db5f: Normalized Cairo token metadata and domains to the SDK's numeric types and remote router identifiers to 32-byte buffers, fixing Starknet route enumeration and metadata validation.

  Added a reusable `ZUint32` schema for converting uint32 numbers, bigints, and decimal strings to validated numbers.

- 7be44b5: Restored automatic interchain gas quotes for Starknet native and fee-token transfers, preventing omitted quotes from silently producing unfunded transactions while preserving explicitly supplied fees.
- 9ef15ff: Added scraper WebSocket wake-ups configured through a single Secret Manager JSON map, retaining five-second HTTP polling for recovery, batching proxy head updates, and keeping endpoint credentials out of Helm values.
- Updated dependencies [048d1f3]
- Updated dependencies [f265d2f]
- Updated dependencies [aa84958]
- Updated dependencies [e48ffe7]
- Updated dependencies [4623acb]
- Updated dependencies [c520224]
- Updated dependencies [8868234]
- Updated dependencies [02c6ef4]
- Updated dependencies [2bc0b3e]
  - @hyperlane-xyz/core@12.3.0
  - @hyperlane-xyz/utils@45.2.0
  - @hyperlane-xyz/aleo-sdk@45.2.0
  - @hyperlane-xyz/cosmos-sdk@45.2.0
  - @hyperlane-xyz/radix-sdk@45.2.0
  - @hyperlane-xyz/tron-sdk@26.0.3
  - @hyperlane-xyz/deploy-sdk@11.0.3
  - @hyperlane-xyz/provider-sdk@11.0.3
  - @hyperlane-xyz/starknet-core@45.2.0

## 45.1.0

### Minor Changes

- 1467e4c: Added additional ICA router addresses to protected submission configuration so concurrently deployed router versions received the same private RPC protection.
- a27ce72: Standardized EVM signature authentication across CCS read APIs with shared verification and a service signer whitelist. Preserved the existing EVM reveal signing format and added EVM signer configuration for Solana calldata retrieval.
- 4b0f32c: The `ERC20_FEE_AGGREGATION_HOOK_VERSION` constant, naming 11.0.1 as the first `@hyperlane-xyz/core` version that unambiguously identifies a `StaticAggregationHook` accepting ERC20 fee metadata (11.0.0 shipped the fix, but hooks built without it already reported 11.0.0), was exported together with the `getTxConfigBatchSize` helper and the `submitRoutingHookConfigs` helper, which sends routing hook `setHooks` configs in transactions sized per chain. `HyperlaneHookDeployer` was changed to send its routing hook configs through `submitRoutingHookConfigs`.
- 7203aec: The relayer agent config schema gained `runtimeDenylistUrl` and `runtimeDenylistPollIntervalSecs` for a denylist the relayer polls at runtime. Non-local file URLs were rejected during configuration validation.
- 341418a: Signed reads were added for shielded token state on Seismic chains. `SeismicSigner.signedCall` issues an encrypted, EIP-712-signed `eth_call`; `MultiProviderAdapter` can carry Seismic chains' signers (`fromMultiProvider`, `setSeismicSigners`, `tryGetSeismicSigner`); `EvmTokenAdapter` reads the sender's own `balanceOf`/`allowance` as signed reads on Seismic when that signer is available. The CLI attaches the Seismic signers in `signerMiddleware`, so `warp send` from a Seismic origin no longer fails on shielded balance checks.
- 5a8eed5: Added optional EVM ICA reveal protection to keep delivery estimates and submissions on protected RPC endpoints.
- 670000c: Added explicit ICA router overrides to commitment registration and honored destination router overrides during account derivation and deployment, allowing V2 and V3 routers to operate in parallel. Preserved account lookup and deployment for pre-salt routers when no custom salt was requested.

### Patch Changes

- b6fdd2d: Router-map key resolution for warp deploy configs was moved into the SDK as `resolveWarpDeployConfigRouterKeys` and reused by the CLI and infra warp checker.
- a7b65cb: The ICA tx submitter doubled the IGP quote sent with callRemote, so ICA batches proposed via warp apply no longer reverted when IGP gas prices rose before execution. Overpayment was refunded to the owner.
- 447569f: CCTP V2 domain mappings were reconciled during warp route deployment and apply.
- b43bc9f: The Blast default multisig validator configuration was restored so the mainnet3 relayer can deliver Blast-origin messages until Blast shuts down.
- 0ceb556: Routing ISMs were initialized with their final owner when all routes fit in the deployment batch, avoiding a separate ownership transfer that lagging RPCs could underestimate before observing the deployed contract.
- 5c6593b: Seismic signed reads and gas estimates retained connected-provider RPC fallback, custom connections, and the explicit RPC URL for offline or non-RPC signers. Client initialization was reused while replay protection remained fresh, and decrypted reverts were exposed as ethers-compatible errors. Authenticated reads retained explicit failures for unsupported signers.

  Added `HyperlaneSmartProvider.sendReadRpc`, `ProviderMethod.ReadRpc`, and `ReadRpcMethods` for bounded raw reads without advertising a general JSON-RPC `send` method.

- 62225a3: `SeismicSigner.sendTransaction` was updated to fill a missing `gasLimit` from the signed-read gas estimate instead of letting the inner signer run an unsigned `eth_estimateGas`, which Seismic executes with `msg.sender = 0x0` and which therefore failed for every owner-gated write during `core deploy` and `warp deploy`.

  `seismic-viem` was updated to `4.0.0` to support the signed-read gas-payment format.

- 0063de6: Synthetic warp adapters were updated to check router allowances when a token-paid fee hook was configured. Direct synthetic approvals no longer required resetting nonzero allowances. Burn-only transfers, legacy routers, and Predicate wrapper approvals retained their existing behavior.
- 77dbf5d: Added Tempo's 2-of-2 Abacus Works and Mitosis validator configuration and ERC20 gas-token funding, balance metrics, IGP claims, and sweeping for pathUSD. Configured gas-token decimals were checked against the token before claims, funding, or sweeping.
- bfbb755: `WarpCore.getLocalTransferFee` was updated to simulate the transfer with the actual recipient instead of the sender's address. Origin-side policies that inspect the recipient (for example an allowlist post-dispatch hook or a Sealevel fee program) rejected the placeholder, so a valid transfer failed pre-flight validation. `validateTransfer`, `estimateTransferRemoteFees`, `estimateCrossCollateralFees` and `getMaxTransferAmount` now pass the recipient through; the sender fallback is kept when none is given.
- Updated dependencies [78a31fa]
  - @hyperlane-xyz/aleo-sdk@45.1.0
  - @hyperlane-xyz/deploy-sdk@11.0.2
  - @hyperlane-xyz/starknet-core@45.1.0
  - @hyperlane-xyz/cosmos-sdk@45.1.0
  - @hyperlane-xyz/radix-sdk@45.1.0
  - @hyperlane-xyz/utils@45.1.0
  - @hyperlane-xyz/core@12.2.0
  - @hyperlane-xyz/provider-sdk@11.0.2
  - @hyperlane-xyz/tron-sdk@26.0.2

## 45.0.1

### Patch Changes

- 4efffd5: Removed the deprecated zkSync, ADI Chain, TAC, Carrchain, Blast, Sei, Taiko, MegaETH, and Berachain domains and their default multisig validator configurations so new core configurations exclude unsupported origins. Added Carrchain to the deprecated core handoff script.
- 35d3002: Prevented atomic local rebalancing bridges from replacing trusted remote token routers during enrollment. Preserved standing-quote reads when an uninitialized SVM quote PDA was prefunded with an empty system account.
- fe26a26: SmartProvider warnings were suppressed when every provider returned an empty response during optional contract interface probes.
- 19dbb59: The warp route reader failed `warp read` and `warp check` for routers whose implementation contains a DELEGATECALL byte but no `scale()` or `feeHook()` getter, because the optional calls that the reader then makes against such forwarding code reverted in ways it did not tolerate. The legacy `scale()` read was changed to tolerate a revert without data as the identity scale, and to tolerate an empty provider response only for a forwarding implementation, while a getter the bytecode proves present, or an empty response from an unresolvable proxy, still surfaces. The LSP17 `NoExtensionFoundForFunctionSelector` revert was recognized as a missing selector, provided the embedded selector matches the call when the call data is known, so optional reads such as `feeHook()`, `feeRecipient()` and the xERC20 probe treat it as an absent getter.
  - @hyperlane-xyz/deploy-sdk@11.0.1
  - @hyperlane-xyz/aleo-sdk@45.0.1
  - @hyperlane-xyz/starknet-core@45.0.1
  - @hyperlane-xyz/cosmos-sdk@45.0.1
  - @hyperlane-xyz/radix-sdk@45.0.1
  - @hyperlane-xyz/utils@45.0.1
  - @hyperlane-xyz/core@12.2.0
  - @hyperlane-xyz/provider-sdk@11.0.1
  - @hyperlane-xyz/tron-sdk@26.0.1

## 45.0.0

### Major Changes

- 28eda66: Added lightweight validator configuration and the validator `majority` RPC consensus option. Removed `additionalQuorumRpcUrls` and `customAdditionalQuorumRpcUrls`. Existing configs must move those endpoints into the protocol's primary RPC pool (`rpcUrls`/`customRpcUrls` for EVM).
- 43f89c6: Added the Sealevel-only `routingMessageIdMultisigIsm` ISM type, a single deployment holding an independent message-id multisig (validators and threshold) per origin domain, keyed by chain name in config.

  - `@hyperlane-xyz/sealevel-sdk`: the ISM artifact manager reads and writes the new type with `SealevelRoutingMessageIdMultisigIsmReader` and `SealevelRoutingMessageIdMultisigIsmWriter` from the known domain ids it is given, and reports a deployed multisig ISM program as the new type. The flat `messageIdMultisigIsm` type is rejected with an error pointing at the new one.
  - `@hyperlane-xyz/provider-sdk`: `IsmType.ROUTING_MESSAGE_ID_MULTISIG` and `RoutingMessageIdMultisigIsmConfig` were added to the ISM config union, and `createIsmArtifactManager` accepts an optional context carrying a non-empty `knownDomainIds` array. A new ISM is deployed when the expected config drops a domain that exists on chain, since the program cannot remove one. Only domains of chains known to the `ChainLookup` are detected, since the program's domain accounts cannot be enumerated. A new ISM is also deployed when the on-chain owner was renounced and the expected domains or owner differ, since the ISM can no longer be updated. `ChainLookup` gained a required `getKnownDomainIds` member returning the set of domain ids of all known chains. The shared `assertValidDomainRoutingMultisig` validator was added for a single domain's threshold and duplicate-validator invariants. Converting a config with a chain name unknown to the `ChainLookup` into an artifact now throws instead of skipping the domain.
  - `@hyperlane-xyz/deploy-sdk`: ISM validation accepts the new type on Sealevel only and rejects the flat `messageIdMultisigIsm` type there up front, and the known domain ids from `ChainLookup.getKnownDomainIds()` are passed to the ISM artifact manager.
  - `@hyperlane-xyz/sdk`: `IsmType.ROUTING_MESSAGE_ID_MULTISIG` was added with `RoutingMessageIdMultisigIsmConfig` and `RoutingMessageIdMultisigIsmConfigSchema` as new `IsmConfig` members. The EVM ISM factory rejects the type. `altVmChainLookup` and `ChainMetadataResolver` expose `getKnownDomainIds`.
  - `@hyperlane-xyz/cli`: `warp deploy`, `warp apply`, `warp read`, `warp check` and `core deploy` work with the new ISM from config files. Removing a domain from the config deploys a fresh ISM and repoints the router.

### Minor Changes

- e0d3394: Added an opt-in relayer cutover from direct RPC indexing to scraper-proxy streams with automatic RPC fallback.
- 9b9de8d: Added relayer scraper WebSocket shadow-stream configuration.
- d02c93e: Added validator WebSocket indexing configuration with automatic RPC fallback.
- ee50f43: A composite ISM's `rateLimited.recipient` was resolved from its warp router instead of being hand-written. Tooling derived the value on both deploy and apply because a wrong recipient failed at delivery time indistinguishably from a rate-limit trip. Resolution covered expanded compound artifacts such as `domainRoutingIsm.domains` and composite nodes nested under `aggregation`, `amountRouting`, and `routing`/`fallbackRouting` domain overrides. Exhaustive artifact traversal was added so future compound artifact types must declare their nested ISMs before compiling.

  `CompositeIsmConfigSchema` was changed to accept a `rateLimited` node without a `recipient` while continuing to reject an explicitly zero value. `WarpTokenWriter.create` was changed to reject any written-out recipient on a new composite ISM, since the router address only became available during deployment. `WarpTokenWriter.update` was changed to reject a recipient that differed from the router while accepting a matching value, preserving `warp read` → apply idempotency.

  AltVM warp routes were created without an ISM, then the configured ISM was resolved and attached through the regular update path, matching the existing fee flow. The high-level SDK preserved declarative AltVM ISM configs for this artifact path instead of pre-deploying them. NEW ISMs were deployed after the router address became available; DEPLOYED and UNDERIVED roots were reused without deployment.

  The generic warp writer retained signer ownership through deferred ISM and fee attachment, then transferred ownership to the configured owner as the final protocol-writer update. This kept direct Artifact API creation working when the configured owner differed from the signer.

  Nested artifact states within a NEW parent were preserved independently: NEW descendants were resolved and deployed, DEPLOYED descendants were validated and retained as references, and UNDERIVED descendants remained opaque. DEPLOYED roots were reused unchanged during warp creation and rejected if their declarative config contained a NEW descendant that would otherwise be silently ignored.

  A `rateLimited` node was rejected outright in a mailbox default ISM at two layers: `CoreConfigSchema` failed parsing, and `CoreWriter.create`/`CoreWriter.update` asserted before emitting a transaction. The SDK schema guard used one typed, exhaustive visitor across SDK ISM containers and composite-node containers, while retaining distinct predicates for EVM `rateLimitedIsm` and composite `rateLimited` nodes.

  `assertValidCompositeIsmArtifact` in sealevel-sdk continued requiring a non-zero recipient as the last line of defence, and its message was updated to explain automatic warp-route resolution.

  provider-sdk gained canonical `IsmType` discriminants plus contextual `resolveIsmArtifact`, `resolveRateLimitedIsmRecipients`, `assertRateLimitedIsmRecipientsUnset`, and `assertIsmSupportedAsMailboxDefault` from `@hyperlane-xyz/provider-sdk/ism`. Contextual address conversion used the shared protocol-detecting `addressToBytes32` utility, keeping provider-sdk free of Sealevel address assumptions.

- f05bb6d: Added opt-in EVM near-head scraper configuration and retained the configured confirmation delay for existing readers while storing provisional events in place.
- 11d5de3: The unimplemented `defaultFuelProviderBuilder` export was removed along with the rest of the unused Fuel integration.
- 2a938f3: Wired `HyperlaneIsmFactory` to use chunked routing ISM `setIsms` and `removeIsms` transactions for contracts at version 12.0.0 or newer, while preserving per-domain calls for older deployments. Atomic fallback routing ISM deployments were initialized with one chunk before enrolling the remainder and transferring ownership, limiting constructor gas without reopening the initialization race.
- 4c644c0: Sealevel process configuration was extended to support multiple address lookup tables, and warp ALT generation was updated to include custom ISM accounts.

### Patch Changes

- b83bac5: Added a Kit-native mailbox claim builder that composes with v0 and v1 signers. Used the legacy adapter's configured mailbox and documented replenishing rent backing after a rent increase.
- 4975a40: The EVM warp route reader now skips xERC20 probing when the wrapped token bytecode does not contain the required selector.
- 12678bc: Added opt-in Sealevel v1 sending and configurable receipt reads per chain. V1 transactions moved compute limits and priority fees into the header and enforced version-specific size limits, while other SVMs retained v0 defaults.

  Separated v1 sending activation from RPC read support, preserved v0 offline governance, and carried caller-configured heap and loaded-data budgets across transaction versions.

- 9a59116: Updated Solana clients to versions with transaction v1 codecs while preserving existing transaction-version defaults.
- d26e4c4: Added optional agent chain metadata settings for hedging immutable fallback RPC reads.
- 87b2c63: Rotated the default AW signing keys and removed Luganodes, Stakecito, Everclear, and Imperator from affected default ISMs.
- 8373a74: Adjusted ethers v5 polling to the chain's estimated block time, capped at four seconds, reducing confirmation detection latency on fast chains including those with sub-second blocks. Providers using only loopback RPC URLs used 100ms polling for local deployments and CLI E2E tests. Chains without a block-time estimate retained the four-second default.
- 0015102: The altVM warp check was changed to ignore on-chain destination gas for domains without an enrolled router, matching the expected-config expansion.
- 6f7b511: The EVM warp route reader was made reliable for non-standard routers:

  - The xERC20 probe treats a `Panic(uint256)` revert (e.g. Fluent) as "not xERC20"; other data-carrying reverts still propagate.
  - Implementation bytecode is resolved for EIP-1967 proxies and EIP-1167 clones before selector checks; beacon proxies and failed reads yield unknown and are not cached.
  - `feeRecipient()` is only read for routers with the token fee interface, and `feeHook()` and the legacy `scale()` are skipped when the router bytecode lacks the selector.
  - SmartProvider keeps an empty-response error as the cause when another provider times out or returns a server error, and combines every late provider error instead of only the first to arrive, so missing-selector handling no longer depends on provider latency.
  - Missing-selector detection no longer classifies RPC transport failures (HTTP errors, dropped connections, `header not found`) as an absent selector, while Nethermind `-32015` reverts count as one.

- 249517a: Removed the scraper near-head opt-in configuration as EVM scraping was made automatic, with cutovers selected from existing database history and reused on restart.
- 2762075: Added per-chain transaction-version configuration for Sealevel agent JSON reads so Solana v1 activation can be enabled independently of other SVM chains.
- f9cf910: Validator signing concurrency configuration was added and constrained to a safe positive range.
- 323faae: Added public subpath exports for EVM and Sealevel quoted-transfer providers and their shared interface so consumers could import them without loading the SDK root entry point.
- 55e6699: Fixed Radix provider builders to use configured gateway URLs for both Node and browser consumers.
- e994943: Diamond `FacetNotFound` reverts were recognized as missing function selectors, allowing optional interface probes on diamond tokens.
- 6eaa8c6: Removed the deprecated appchain, immutablezkevmmainnet, flowmainnet, soon, and superseed domains and their default multisig validator configurations.
- 98ec7d5: Removed default multisig ISM configs for deprecated testnets.
- d26e4c4: The Ethereum test chain configuration now lists Routescan as a fallback block explorer so full-history log reads stay on indexed explorer APIs, and keeps the archive-capable Tenderly public RPC as a last-resort endpoint.
- 692cdb4: Rotated Abacus Works testnets to new shared GCP-signer validators.
- ea5b010: The default multisig validator sets for Celestia, Eden, and Forma were rotated.
- b83bac5: Added a Sealevel mailbox protocol-fee claim instruction builder to recover accrued fees and excess rent deposits to the configured beneficiary using each chain's current rent minimum. Clarified that IGP claims also recover all excess lamports.
- 67f3cd3: Agent chain metadata indexing configuration was updated to accept negative relative starting block offsets.
- Updated dependencies [c52b728]
- Updated dependencies [a90a845]
- Updated dependencies [4975a40]
- Updated dependencies [ee50f43]
- Updated dependencies [12678bc]
- Updated dependencies [0aeb76a]
- Updated dependencies [1c1737e]
- Updated dependencies [9a59116]
- Updated dependencies [ebf3922]
- Updated dependencies [28eda66]
- Updated dependencies [43f89c6]
- Updated dependencies [4e2ab65]
- Updated dependencies [4ad4577]
- Updated dependencies [1925ccb]
- Updated dependencies [8d0af67]
- Updated dependencies [fc8ee9a]
- Updated dependencies [f64f992]
- Updated dependencies [9488623]
- Updated dependencies [47d25a1]
  - @hyperlane-xyz/aleo-sdk@45.0.0
  - @hyperlane-xyz/provider-sdk@11.0.0
  - @hyperlane-xyz/deploy-sdk@11.0.0
  - @hyperlane-xyz/core@12.2.0
  - @hyperlane-xyz/starknet-core@45.0.0
  - @hyperlane-xyz/utils@45.0.0
  - @hyperlane-xyz/cosmos-sdk@45.0.0
  - @hyperlane-xyz/radix-sdk@45.0.0
  - @hyperlane-xyz/tron-sdk@26.0.0

## 44.0.2

### Patch Changes

- 16df6ee: Bumped the @hyperlane-xyz/registry catalog pin to 26.1.0 and released the exact-pin cascade through tron-sdk, deploy-sdk, sdk, and widgets.
- Updated dependencies [16df6ee]
  - @hyperlane-xyz/tron-sdk@25.0.2
  - @hyperlane-xyz/deploy-sdk@10.0.2
  - @hyperlane-xyz/aleo-sdk@44.0.2
  - @hyperlane-xyz/starknet-core@44.0.2
  - @hyperlane-xyz/cosmos-sdk@44.0.2
  - @hyperlane-xyz/radix-sdk@44.0.2
  - @hyperlane-xyz/utils@44.0.2
  - @hyperlane-xyz/core@12.1.0
  - @hyperlane-xyz/provider-sdk@10.0.2

## 44.0.1

### Patch Changes

- f269e03: Zod was updated to 4.5.4 to prevent function-valued default factories from running during schema cycle detection and compilation.
- Updated dependencies [f269e03]
  - @hyperlane-xyz/deploy-sdk@10.0.1
  - @hyperlane-xyz/provider-sdk@10.0.1
  - @hyperlane-xyz/aleo-sdk@44.0.1
  - @hyperlane-xyz/cosmos-sdk@44.0.1
  - @hyperlane-xyz/radix-sdk@44.0.1
  - @hyperlane-xyz/tron-sdk@25.0.1
  - @hyperlane-xyz/starknet-core@44.0.1
  - @hyperlane-xyz/utils@44.0.1
  - @hyperlane-xyz/core@12.1.0

## 44.0.0

### Major Changes

- 6fbe5ad: The Starknet TypeScript stack was upgraded from starknet.js v7 to v8.9.2 to support the JSON-RPC v0.9 endpoints. Account and Contract call sites were migrated to the v8 options-object constructors, fee estimation was updated to the new resourceBounds shape, and dispatch-event parsing now passes the required ABI parser. Starknet wallet dependencies were upgraded for starknet.js v8 compatibility, and the minimum supported Node.js version is now 22 across published runtime dependents.

### Patch Changes

- 85c44af: The temporary Zod 3 registry compatibility layer was removed after adopting the registry's Zod 4 schemas. Repeated server and config validators are now compiled once, and boolean-only checks use Zod's allocation-free validation path.
- Updated dependencies [6fbe5ad]
  - @hyperlane-xyz/starknet-core@44.0.0
  - @hyperlane-xyz/utils@44.0.0
  - @hyperlane-xyz/deploy-sdk@10.0.0
  - @hyperlane-xyz/provider-sdk@10.0.0
  - @hyperlane-xyz/tron-sdk@25.0.0
  - @hyperlane-xyz/core@12.1.0
  - @hyperlane-xyz/aleo-sdk@44.0.0
  - @hyperlane-xyz/cosmos-sdk@44.0.0
  - @hyperlane-xyz/radix-sdk@44.0.0

## 43.0.0

### Major Changes

- 8bcc7ab: Zod was upgraded to 4.5.2 across the TypeScript workspace. Public schemas and validation types were migrated to Zod 4, recursive fee configuration types were made explicit, application entrypoints adopted compiled parsing, and validation errors were changed to use Zod 4's built-in formatting.

### Minor Changes

- 0848474: Added safe recovery for address-bearing hook trees. Recovered pausable hooks and ISMs can transfer ownership without redeployment, while recovery validates the complete tree before mutation, preserves live pause state, and rejects incorrect contract types or conflicting aliases.
- 60fc463: Added authenticated HTTP registry signers for standard EVM, Safe EIP-712, and Sealevel transactions.
- 11f2dee: xERC20 bridge discovery reports the bridges a token actually holds limits for. Addresses are still collected from the token's events, but the limits are read from the token, and a bridge is no longer required to answer the lockbox `XERC20()` getter, which had dropped every configured bridge that is not a lockbox. Standard xERC20 tokens are discovered through `BridgeLimitsSet` and read through `mintingMaxLimitOf`/`burningMaxLimitOf`, where before only the Velodrome event and getters were consulted. A failed read is no longer classified as a missing selector, so a transient RPC failure surfaces instead of reporting a token with bridges as having none.

  `GetExtraLockboxesOptions` gained the optional `warpRouteAddress` and `type`, `EvmEventLogsReader` gained the read-only `getContractDeploymentBlock`, and `deriveXERC20TokenType` throws the new exported `UnknownXERC20TypeError`.

  Operators of Standard (non-Velodrome) xERC20 routes must add the token's current `mint` and `burn` to any deploy config that omits `xERC20.warpRouteLimits`, which are now derived and otherwise report a `warp check` violation. Extra bridges are compared as a set, so listing them in a different order to the token's no longer reports a violation.

### Patch Changes

- e76189e: The default per-chain deploy timeout in `HyperlaneDeployer` was raised from 15 to 45 minutes. `HyperlaneDeployer.deploy` wraps each chain's deployment in a single `runWithTimeout`, so deployments that fan out into many sequential transactions could exceed the old ceiling and abort partway through. `EvmTokenFeeDeployer.deployRoutingFee` is one such case: it deploys one sub-fee contract per destination and sends a `setFeeContract` transaction for each, so a route with many destinations on a chain with multi-block confirmations (oUSDT on ethereum, 16 destinations at 2-block confirmations) took roughly 30 minutes and timed out on every attempt. Because `runWithTimeout` rejects without aborting the underlying callback, the abandoned deploy kept submitting transactions, leaving already-deployed sub-fee contracts stranded on chain and unreferenced. Deployers that pass an explicit `chainTimeoutMs` are unaffected, including `HyperlaneCoreDeployer`, which keeps its own 10 minute default.
- 3ced099: Pausable hooks were deployed in their configured paused state before ownership was transferred.
- a00b342: Pausable ISMs now respect the configured `paused` state. Signer-owned changes are applied directly; all others are returned as transactions.
- b58c7eb: Tron ICA address derivation was moved back to the destination router so its `0x41` CREATE2 prefix is handled correctly, while Ethereum destinations continue to use local derivation.
- 8d91ef8: Increased multi provider timeout to 5min
- Updated dependencies [8bcc7ab]
- Updated dependencies [7cf9c01]
  - @hyperlane-xyz/deploy-sdk@9.0.0
  - @hyperlane-xyz/provider-sdk@9.0.0
  - @hyperlane-xyz/utils@43.0.0
  - @hyperlane-xyz/aleo-sdk@43.0.0
  - @hyperlane-xyz/cosmos-sdk@43.0.0
  - @hyperlane-xyz/radix-sdk@43.0.0
  - @hyperlane-xyz/tron-sdk@24.2.1
  - @hyperlane-xyz/core@12.1.0
  - @hyperlane-xyz/starknet-core@43.0.0

## 42.0.0

### Major Changes

- 1b136e1: Added SDK support for the new EVM warp-route flow-limiting ISM contracts:

  - `DefaultIsm` was modeled as `IsmType.MAILBOX_DEFAULT`, deployed with its mailbox, derived through a contract-specific probe, and matched against that mailbox.
  - `NetFlowRateLimitedHookIsm` and `DelayedFlowRouterHookIsm` were modeled as shared hook/ISM instances with typed config, deployment, derivation, matching, mutable ownership, and delayed-flow counterpart enrollment support. The hook side remains read-only so only the ISM deployment path creates the shared instance.
  - Hybrid configs were required to sit in an exhaustive aggregation with a supported authenticating sibling. Core default-ISM configs and random mutable-ISM tests reject the warp-route-only hybrids.
  - Hook and ISM readers use contract-specific probes so NULL-module hybrids are not mistaken for test ISMs and the net-flow hybrid is not mistaken for a plain rate-limited hook.
  - Delayed-flow `maxDelay` values were bounded to a conservative operational maximum so adding the delay to the on-chain `uint48` timestamp cannot overflow in practical use.
  - The relayer gained metadata building and decoding for all three types. `RoutingMetadata['type']` now includes `MAILBOX_DEFAULT`; because that exported union widening is breaking, the relayer package receives a major bump.
  - `HookConfig` was expressed as an explicit union to avoid downstream TypeScript union-complexity failures.

### Minor Changes

- 1713edd: Added an optional `ignoreSenderBalance` mode to multi-protocol transaction fee estimation, allowing callers to price native max-amount transactions without changing the existing balance-aware default behavior.
- 9003bab: External EVM signer configs were added to transaction-file submission, and JSON-RPC submitters were extended with explicit signer injection and partial submission results.
- 1b136e1: Extended DelayedFlowRouterHookIsm auto-enrollment from `warp deploy` to `warp apply`:

  - `warp apply` now resolves one shared hybrid leaf from the paired hook and ISM trees, enrolls delayed-flow counterparts, and uses the same ordinary per-chain submitter path as other non-fee warp updates.
  - Each chain receives one ordered batch: upgrades, delayed-flow enrollment, hook installation, ISM installation, then router updates. Removal reverses the shared-instance operations so the ISM is removed before the hook. Operators must quiesce and drain the route because batches cannot execute atomically across chains.
  - Adding, replacing, removing, extending, and resuming interrupted hybrid updates were covered. Safe, ICA, timelock, file, and distinct fee submitters keep their existing behavior.
  - Preflight validation rejects partial delayed-flow routes, foreign legs, nonce-zero mailboxes, conflicting hybrid declarations, predicate wrappers, unsupported token types, zero peers, and delayed-flow routes with a non-zero ERC20 fee hook before deploying contracts.
  - Route-derived peers override stale read-derived in-route `remoteIsms`; configured external peers are retained. Unknown on-chain domains are surfaced by `warp check` and removed by `warp apply`.
  - Route-scoped CLI relaying was extended to discover installed delayed-flow instances from each EVM router's active hook tree, so `--warp-route-id` admits both token transfers and DFR preverification messages.
  - EVM update planning is no longer automatically retried because planning can deploy contracts before later reads fail. AltVM planning retains its existing retry behavior.

- 1b136e1: Added end-to-end warp deploy support for the warp-route hybrid hook/ISMs:

  - Hook and ISM trees were validated together, token routers were deployed first, and each shared hybrid leaf was then deployed once and installed on both surfaces. Hook installation and readback complete route-wide before ISM installation.
  - Delayed-flow counterparts were enrolled before router enrollment and final ownership transfer. In-route peers are derived automatically; configured external `remoteIsms` are retained.
  - `warpRouter` became optional in warp-route configs and is injected after the containing router exists. Explicit mismatches are rejected.
  - `remoteIsms` keys are canonicalized across deploy, update, read, and check. Route-derived peers override stale configured values for chains in the route, while external configured peers remain authoritative.
  - Expanded configs include the deployed shared address, router, and delayed-flow peers so `warp check` converges with the installed route.

### Patch Changes

- aa29187: Restored Sonic CCIP constants and default multisig ISM validator configuration.
- f0f8a56: Tron externally-owned accounts are no longer reported as inactive owners. `TronJsonRpcProvider` gained `isAccountActive`, which reads on-chain activation from the native `wallet/getaccount` endpoint instead of leaving liveness to be inferred from `getTransactionCount` (Tron has no nonces, so that method is hardcoded to 0 and made every Tron EOA look dead). `isAddressActive` now consults that method when the provider offers it and otherwise keeps its existing code-or-nonce behaviour, so `warp check` stops emitting a permanent `ownerStatus` violation for live Tron EOA owners. A failure reaching the Tron node is thrown rather than reported as inactive.
- 9a8bb17: Updated `expandWarpDeployConfig` to canonicalize `rebalanceTargets` and `rebalanceRecipients` keys to domain IDs on cross-collateral token configs, mirroring the treatment of `allowedRebalancingBridges`, `remoteRouters`, and `destinationGas`. Previously a config keyed by chain name compared unequal to the domain-ID-keyed on-chain state read by `EvmWarpRouteReader`, so the warp config checker reported a permanent false-positive `ConfigMismatch`; now name-keyed and domain-ID-keyed configs compare equal. Keys resolving to the same canonical domain ID have their rebalance targets unioned.
- Updated dependencies [f0f8a56]
  - @hyperlane-xyz/tron-sdk@24.2.0
  - @hyperlane-xyz/deploy-sdk@8.1.3
  - @hyperlane-xyz/aleo-sdk@42.0.0
  - @hyperlane-xyz/starknet-core@42.0.0
  - @hyperlane-xyz/cosmos-sdk@42.0.0
  - @hyperlane-xyz/radix-sdk@42.0.0
  - @hyperlane-xyz/utils@42.0.0
  - @hyperlane-xyz/core@12.1.0
  - @hyperlane-xyz/provider-sdk@8.1.3

## 41.3.1

### Patch Changes

- c201794: Used the EIP-1559 maximum fee directly as the total gas price cap in transaction fee estimates.
  - @hyperlane-xyz/aleo-sdk@41.3.1
  - @hyperlane-xyz/starknet-core@41.3.1
  - @hyperlane-xyz/cosmos-sdk@41.3.1
  - @hyperlane-xyz/radix-sdk@41.3.1
  - @hyperlane-xyz/utils@41.3.1
  - @hyperlane-xyz/deploy-sdk@8.1.2
  - @hyperlane-xyz/core@12.1.0
  - @hyperlane-xyz/provider-sdk@8.1.2
  - @hyperlane-xyz/tron-sdk@24.1.5

## 41.3.0

### Minor Changes

- 4a21153: Added deploy, read, check, and artifact support for `AtomicLocalRebalancingBridge`. ALRB artifacts used a dedicated non-transferable token standard and were excluded from ordinary Warp connections.
- 4a21153: Added `rebalanceRecipients` deployment, read, validation, and update support for `CrossCollateralRouter` warp configs.
- 4a21153: Added first-class `rebalanceTargets` deployment, read, validation, and update support for `CrossCollateralRouter` warp configs.

### Patch Changes

- c328efa: Removed deprecated mainnet chains (arcadia, bitlayer, hashkey, lumiaprism, matchain, oortmainnet, ronin, sonic) from the default multisig ISM validator sets and CCIP chain constants.
- 322a418: Interchain account address derivation was moved into the shared SDK path, with router metadata reads parallelized and modern addresses derived locally. This reduced the valid modern path from three sequential RPC rounds to one.
- d5d7d1a: Used authoritative Solana message fees, including signature and priority fees, in transaction fee estimates.
  - @hyperlane-xyz/aleo-sdk@41.3.0
  - @hyperlane-xyz/starknet-core@41.3.0
  - @hyperlane-xyz/cosmos-sdk@41.3.0
  - @hyperlane-xyz/radix-sdk@41.3.0
  - @hyperlane-xyz/utils@41.3.0
  - @hyperlane-xyz/deploy-sdk@8.1.1
  - @hyperlane-xyz/core@12.1.0
  - @hyperlane-xyz/provider-sdk@8.1.1
  - @hyperlane-xyz/tron-sdk@24.1.4

## 41.2.0

### Minor Changes

- e7666ef: EVM event reads were made resilient by trying each compatible configured block explorer before falling back to RPC.
- 5899416: Support was added for Blacklist ISM deployments that predate on-chain enumeration.

  - `EvmIsmReader` now probes `blacklistedIds(bytes32)` and `values()` separately, so a deployment without `values()` is derived as a `blacklistIsm` rather than falling through to `testIsm`.
  - Enumeration was shared by the reader and `moduleMatchesConfig` through `readBlacklistedIds`, so both reached the same verdict for the same deployment. When `values()` was unavailable, the set was replayed from `MessageBlacklisted` logs, de-duplicated and sorted; entries are append-only, so a complete log sequence defined the current set.
  - Reading was made to fail on detectable incompleteness rather than yielding a known partial set, since a Blacklist ISM config without its entries did not describe the deployment it named. Legacy replay required an explorer- or receipt-derived deployment block instead of relying on RPC bisection over historical state. Successful log responses continued to be trusted to describe the exact ranges requested. A deployment that had never blacklisted anything was read as an empty set, which remained a result and not a failure.
  - Explorer-backed `getLogs` calls were made to page to completion or fail over without returning a prefix, and RPC deployment-block discovery was made to fail rather than start an infeasible scan from genesis when historical state was unavailable.
  - `EvmIsmModule` redeploys a fresh Blacklist ISM instead of appending in place when the deployed one predates on-chain enumeration, so entries are never appended to a contract that is being phased out.
  - Blacklist ISM and Test ISM config checks no longer accept a deployment purely on its module type. A Blacklist ISM config is checked against `blacklistedIds(bytes32)` before its entries are read, and a Test ISM config is confirmed by deriving the deployed module rather than matching any address whose module type is NULL. A deployment that cannot be shown to be one of those two configured types is now reported as a mismatch instead of passing. Checks for other ISM types are unchanged.
  - `TestLegacyBlacklistIsm` was added as a test fixture reproducing the pre-audit contract, renamed from `BlacklistIsm` and compiled with a raised `>=0.8.18` pragma for its named mapping parameters; it is otherwise unchanged.

- 5fac94d: Warp apply support was added for warp route timelock deploy config.

### Patch Changes

- 5fac94d: Warp timelock validation and controller RPC handling were hardened to prevent ignored ownership overrides, invalid ABI probes, and duplicate deployments.
- Updated dependencies [bd4e5f0]
- Updated dependencies [5899416]
  - @hyperlane-xyz/provider-sdk@8.1.0
  - @hyperlane-xyz/deploy-sdk@8.1.0
  - @hyperlane-xyz/core@12.1.0
  - @hyperlane-xyz/aleo-sdk@41.2.0
  - @hyperlane-xyz/cosmos-sdk@41.2.0
  - @hyperlane-xyz/radix-sdk@41.2.0
  - @hyperlane-xyz/tron-sdk@24.1.3
  - @hyperlane-xyz/starknet-core@41.2.0
  - @hyperlane-xyz/utils@41.2.0

## 41.1.0

### Patch Changes

- @hyperlane-xyz/deploy-sdk@8.0.4
- @hyperlane-xyz/aleo-sdk@41.1.0
- @hyperlane-xyz/starknet-core@41.1.0
- @hyperlane-xyz/cosmos-sdk@41.1.0
- @hyperlane-xyz/radix-sdk@41.1.0
- @hyperlane-xyz/utils@41.1.0
- @hyperlane-xyz/core@12.0.0
- @hyperlane-xyz/provider-sdk@8.0.4
- @hyperlane-xyz/tron-sdk@24.1.2

## 41.0.0

### Major Changes

- 1a32515: The agent config schema is updated as part of migrating validators from AWS to GCP:

  - Added a GCP Cloud KMS signer config surface (`AgentSignerKeyType.Gcp`, `{ type: 'gcp', keyVersionName }`), alongside the existing AWS KMS signer, for validators and other agents that sign with a GCP-managed key.
  - Renamed the GCS checkpoint syncer's `service_account_key` and `user_secrets` fields to `serviceAccountKey` and `userSecrets`, matching the camelCase convention used by the syncer's other fields, and added `useApplicationDefault` to support ambient GKE Workload Identity credentials. Hand-written agent configs using the old snake_case field names must be updated.
  - Fixed the Ethereum/Tron protocol-signer refinement, which compared `signerType` against boolean expressions instead of the `AgentSignerKeyType` enum values and therefore never actually validated the AWS or Node signer types.
  - Reduced the default multisig ISM validator sets for `bsctestnet`, `fuji`, and `sepolia` from 3 validators (threshold 2) to a single GCP-based validator (threshold 1), matching the new default validator agent config for these testnets during the migration rollout.

- eb24243: The SDK fee-token resolution now supports xERC20 and xERC20Lockbox warp routes. Previously `getFeeTokenAddress` threw `Unsupported token type for fee resolution` for these types, which blocked applying a `tokenFee` (including OQLF) to xERC20 routes via `warp deploy`/`warp apply`. Fee-token resolution now reads the router's immutable `wrappedToken()` on-chain for both xERC20 variants so the deployed fee contract's token matches the router's runtime `fee must match token` check (for xERC20Lockbox this is the underlying wrapped ERC20, not the stored lockbox address). `wrappedToken()` is used rather than `token()` because it is an immutable getter present across router versions: on legacy routers (e.g. 6.1.0) `token()` reverts, and fee resolution runs at plan time before the router is upgraded, so a single `warp apply` that both upgrades the contract and adds a fee would otherwise fail. As part of this the exported `resolveTokenFeeAddress` (subpath `@hyperlane-xyz/sdk/token`) is now async and takes an additional `provider` argument, which is a breaking change for downstream callers. Added SDK unit and hardhat tests (including an xERC20Lockbox deploy regression and a legacy-router `token()`-reverts regression) plus CLI e2e tests asserting xERC20 and xERC20Lockbox routes can be deployed with fees and updated.
- d9426bc: Three things break. The explorerUrl and apiKey fields are dropped from the GetExtraLockboxesOptions type. HyperlaneJsonRpcProvider refuses an eth_getLogs request it cannot serve in full rather than answering it over a narrower window: LogBlockRangeTooLargeError above the sub-queries it issues for one request, and LogBlockHistoryUnavailableError below the pagination.minBlockNumber or pagination.maxBlockAge history floors, where the start block used to be raised, so SmartProvider fails the request on that RPC instead of returning a truncated log set.

  getExtraLockBoxConfigs and EvmXERC20Reader.readOnChainBridges are routed through EvmEventLogsReader, so a chain without a usable explorer scans ConfigurationChanged logs over the RPC instead of reporting no extra bridges, and starts at the xERC20's deployment block, or at genesis where the RPC cannot serve the state of a past block. Both share latestConfigurationPerBridge, which breaks a tie within a block by log index; getExtraLockBoxConfigs kept the first configuration of a bridge instead of the last. The RPC read halves its block range when a provider rejects a chunk and retries one whose failure names no span, and HyperlaneSmartProvider stops retrying a request every provider reported as unrecoverable, taking a block range rejection among those refusals as the combined error's cause so that the read halves its chunk rather than being decided by which provider was tried first.

  The explorer log read pages through a block range instead of stopping at the first 1000 records, retries a page rather than the whole read, and falls back to the RPC for a range it cannot page through in full. Its log fields are parsed rather than read through Number, which reported the bare "0x" of a zero valued field as NaN. The deployment block comes from the explorer's getcontractcreation response where it reports one, rather than from the deployment receipt.

### Minor Changes

- 72738e2: Added SDK support for the Blacklist ISM:

  - Blacklist ISM configs can now be deployed, derived from on-chain state (including the full list of blacklisted message IDs) and matched against existing deployments using exact set equality.
  - Updates that only add message IDs are applied in-place by submitting a single `blacklist` transaction with the missing IDs.
  - Updates that drop a currently blacklisted message ID redeploy a fresh ISM, since on-chain entries are append-only and cannot be removed.
  - Blacklisted message IDs are validated as 32-byte hex strings and normalized to lowercase at config parse time.
  - The relayer now treats the blacklist ISM as a null-metadata ISM when building message metadata.
  - `moduleCanCertainlyVerify` reports that a Blacklist ISM cannot certainly verify a message whose ID is in the blacklisted set.
  - Blacklist ISM configs are validated at parse time to require a mandatory composition: they must be a member of an aggregation whose threshold equals its module count, and are rejected when used standalone, as a routing target, or under a non-exhaustive aggregation.

- b1c6b7e: Added a Turnkey signer (EVM signer + Turnkey client) to the SDK for warp-route propose automation, exported from the package entrypoint. The EVM signer's EIP-712 typed-data signing submitted the full typed-data payload to Turnkey (PAYLOAD_ENCODING_EIP712) so Turnkey policies could inspect the domain and message fields rather than an opaque digest, and resolved ENS names in address-typed fields via the configured provider before encoding, mirroring ethers v5's own signer. The signer assembled Turnkey's raw signature response by accepting r/s as bare 32-byte hex (re-prefixed with 0x) and lifting the recovery-id v ("00"/"01") into the 27/28 space before joining, and rejected an unsupported or malformed recovery id instead of silently producing an unrecoverable signature.

### Patch Changes

- 0057c5d: Removed deprecated mainnet chains (boba, botanix, bsquared, hemi, morph, nibiru, noble, peaq, plume, prom, reactive, vana) from the default multisig ISM validator sets, CCIP chain constants, and the domain routing gas special-cases.
- 1ba623d: Moved the zkSync contract deployer behind the existing zkSync deployment path. This prevented browser consumers from loading deployment artifacts during startup.
- fcb4331: `MultiProvider.handleTx` was updated to return an included receipt for successful transactions when zero confirmations are configured, without waiting for ethers' default confirmation polling interval.
- fa19409: Renounced ownership when a zero address was provided
- 7846658: The `collateralDex` registry token-type annotation (used by paradex collateral warp routes such as ETH/paradex and DIME/paradex) is now normalized to `TokenType.collateral` in the `HypTokenConfigSchema` preprocessor. Previously it fell through to `TokenType.unknown`, which false-flagged a `type` ConfigMismatch in check-warp-deploy against the on-chain-derived `collateral` type. The now-redundant `normalizeAltVmExpectedTokenType` helper was removed since the schema normalizes the annotation before the altVM diff runs.
- 0765fe0: The EVM warp route check was updated to ignore nested immutable `LinearFee` sub-fee (per-destination) owners when comparing `tokenFee` configs. `normalizeTokenFeeForCheck` collapses nested `LinearFee` owners to a fixed sentinel on both sides of the diff — their only authority is `setFee`, and `bps` is already compared — so that owner drift no longer produces a `check-warp-deploy` violation. `OffchainQuotedLinearFee` sub-fee owners are still compared, since that owner additionally controls quote-signer management. The top-level RoutingFee owner (which controls `setFeeContract` routing and fee claiming), fee parameters, and `quoteSigners` are still compared normally.
- a09ba71: CoinGeckoTokenPriceGetter now sends the API key as an `x-cg-pro-api-key` header against the pro host (`pro-api.coingecko.com`) instead of an `x-cg-pro-api-key` query parameter against the public host. The query-parameter form returned 401, and the public host rejects the pro key with HTTP 400; the header-against-pro-host form authenticates correctly and also keeps the secret out of logged URLs. The inter-request delay is now only applied when a request actually hits the network rather than on cache hits. A batched, fault-tolerant prefetchTokenPrices method and a cache-only getCachedTokenPrice reader were added so callers can warm many token prices in one chunked pass and then read individual prices without issuing a request per token.
- Updated dependencies [178614d]
- Updated dependencies [fa19409]
  - @hyperlane-xyz/aleo-sdk@41.0.0
  - @hyperlane-xyz/utils@41.0.0
  - @hyperlane-xyz/deploy-sdk@8.0.3
  - @hyperlane-xyz/core@12.0.0
  - @hyperlane-xyz/cosmos-sdk@41.0.0
  - @hyperlane-xyz/provider-sdk@8.0.3
  - @hyperlane-xyz/radix-sdk@41.0.0
  - @hyperlane-xyz/tron-sdk@24.1.1
  - @hyperlane-xyz/starknet-core@41.0.0

## 40.0.0

### Major Changes

- 57b1e14: The `RateLimited` refill window is made configurable per instance. `RateLimited` now takes a `_duration` constructor argument (previously a hardcoded `1 days` constant), and `RateLimitedHook`, `RateLimitedIsm`, and `DelayedFlowRouterHookIsm` thread it through. The `DURATION` getter is preserved as a `public immutable` so existing on-chain reads still work. `RateLimitedHookConfig` and `RateLimitedIsmConfig` gain a `duration` field: parsing a config that omits it applies a default of 1 day (86400s), matching the previous on-chain window, but the field is present on the exported (inferred) config types, so TypeScript callers constructing these configs must supply it. The deploy/read paths surface it. Duration is immutable on-chain, so `EvmHookModule` and `EvmIsmModule` redeploy a fresh `RateLimited` hook/ISM when the desired duration changes.

### Minor Changes

- 469da6d: The core Solidity package adds `AtomicLocalRebalancingBridge` for same-chain local rebalances. The bridge binds its source router at construction so the caller cannot supply an arbitrary router, guards the entire local-rebalance flow (including the user-supplied calls) against reentrancy, funds the destination router only from output produced by those calls, and refunds the token balances accrued during the call to the rebalancer while leaving any pre-existing token balance untouched (unspent native is refunded in full). Its entry point `rebalance(uint32,uint256,ITokenBridge,bytes32,bytes)`, defined by the new `IRebalancingBridge` interface, mirrors the canonical rebalance signature: the source argument is a checked echo of the bound router, the destination recipient is supplied per call and validated against the source's rebalance targets, and the trailing bytes carry the ABI-encoded calls. The bridge is `Ownable`; tokens or native accidentally sent to it are recoverable via `recoverToken`/`recoverNativeBalance`, callable only by its owner.

  `CrossCollateralRouter` implements the new `IRebalanceTargets` interface, allowing multiple local rebalance recipients per domain beyond the enrolled remote router. Owners manage the additional targets with `addRebalanceTarget`/`removeRebalanceTarget`, and `isRebalanceTarget` authorizes a recipient (the zero address is never authorized, even on a domain with no enrolled router). The source of an `AtomicLocalRebalancingBridge` must implement `IRebalanceTargets`; the constructor verifies the source is a contract.

  `MovableCollateralRouter` no longer creates standing bridge token approvals. `addBridge` only allowlists a bridge, `HypERC20Collateral` no longer approves bridges during bridge enrollment, and `rebalance` grants an exact temporary collateral-token approval based on the bridge quote and revokes any unconsumed allowance after `transferRemote`.

  The `approveTokenForBridge(address,address)` helper is deprecated and clears legacy standing approval instead of setting max approval. The selector is retained for upgrade and governance-tooling compatibility.

  The SDK only emits bridge-approval transactions from `allowedRebalancingBridges[].approvedTokens` for routers on a legacy (pre-atomic-rebalancing) contract version, where `approveTokenForBridge` still grants a standing max approval. On newer routers the field is ignored because allowances are granted per rebalance and the same selector revokes. During `warp apply`, the SDK also revokes legacy standing rebalancing-bridge allowances when a route is being upgraded to, or is already on, the revoke-semantics implementation (so a partially-applied upgrade whose revokes did not execute can be retried), covering both the collateral token and any configured `approvedTokens` for every bridge that remains allowlisted, matched by bridge address across all domains (so a bridge moved between domains is still cleaned up), so an upgraded route does not retain the old max approvals. The SDK exports `MAX_LEGACY_BRIDGE_APPROVAL_VERSION` and `bridgeApprovalGrantsMaxAllowance(version)` so callers can determine whether `approveTokenForBridge` grants or revokes for a given contract version; the governance transaction reader uses this to read the target router's version and describe the call as a grant or a revoke accordingly.

- a7f757b: Added provider-safe multi-address log filters with validation, pagination, RPC fallback, and deterministic explorer exclusion.
- 4acd9a6: Extended `WarpCore` rate-limit validation to cover Tron xERC20 warp-route standards (`TronHypVSXERC20`, `TronHypVSXERC20Lockbox` and `TronHypCollateralFiat`) by matching against the shared `XERC20_STANDARDS` set instead of enumerating EVM standards inline. The destination mint-limit check now compares capacity in message space using each router's `scale` (mirroring `isDestinationCollateralSufficient`) rather than converting decimals only, and the origin burn-limit check now accounts for the origin-token-denominated fees included in the on-chain burn debit.

  Hardened the Tron SDK ethers adapters. Native contract reads and the ethers-to-Tron transaction conversion now share a single `buildTronTriggerRequest` helper for request construction, fixing calldata serialization so `BytesLike` inputs are hex-encoded rather than stringified. Contract reads are now `eth_call`-first (keeping JSON-RPC-only endpoints working and surfacing reverts as `CALL_EXCEPTION` for missing-selector detection), falling back to the raw `wallet/triggerconstantcontract` full-node endpoint only when `eth_call` is unanswered; that raw path returns data only for a successful execution, and for an executed revert throws a `CALL_EXCEPTION` carrying the revert data (`0x` for a reasonless revert) so missing-selector detection still recognizes empty reverts while reverts with data propagate as genuine reverts, mirroring `eth_call`. Provider reads that omit `from` now execute with the Tron zero address as caller instead of the contract itself. Receipt confirmation now follows ethers semantics: `wait(0)` performs a single non-blocking probe (returning the receipt if the tx is already mined, otherwise `null` for a still-pending tx) so `MultiProvider.handleTx` can gate on inclusion, and `wait(n)` polls until the requested confirmation depth is reached before finalizing success or failure, so a reorgable on-chain failure is not rejected prematurely at a single confirmation. The confirmation poll is unbounded by default, leaving preemption to the caller, with an optional injectable timeout retained for bounding. The synthesized ethers `TransactionReceipt` now carries the deployed contract address (for deployments) and the real block hash fetched from the mined block.

### Patch Changes

- 745fb77: Constructor-configured variants were added for directly deployed domain, incremental domain, and default fallback routing ISMs.
- 745fb77: Mailbox proxy ownership was established atomically during construction before its default ISM and hooks were configured.
- 1cac66f: Rotated the stalled Merkly validator out of the hyperevm `default_ism` set and reconfigured it to 2-of-3 (AW / Mitosis / Luganodes).
- c6a2f61: Updated `expandWarpDeployConfig` to canonicalize `allowedRebalancingBridges` keys to domain IDs, mirroring the treatment of `remoteRouters` and `destinationGas`. Previously a config keyed by chain name compared unequal to the domain-ID-keyed on-chain state and read as drift; now name-keyed and domain-ID-keyed configs compared equal. Keys resolving to the same canonical domain ID had their bridges merged by bridge identity — unioning `approvedTokens` — so a bridge listed under both a chain-name key and its domain-ID key no longer expanded to a duplicate that read as permanent drift against the deduplicated on-chain state.
- Updated dependencies [745fb77]
- Updated dependencies [745fb77]
- Updated dependencies [469da6d]
- Updated dependencies [74f3760]
- Updated dependencies [abeeb52]
- Updated dependencies [8944dd2]
- Updated dependencies [eb9c37c]
- Updated dependencies [3a74600]
- Updated dependencies [57b1e14]
- Updated dependencies [f3a6a4e]
- Updated dependencies [d6e923f]
- Updated dependencies [4c4f3f9]
- Updated dependencies [4c4f3f9]
- Updated dependencies [5830b8e]
- Updated dependencies [d3bbedf]
- Updated dependencies [e5908e9]
- Updated dependencies [8944dd2]
- Updated dependencies [89e6a8e]
- Updated dependencies [c2301b2]
- Updated dependencies [de37b68]
- Updated dependencies [c0ca851]
- Updated dependencies [745fb77]
- Updated dependencies [4acd9a6]
  - @hyperlane-xyz/core@12.0.0
  - @hyperlane-xyz/tron-sdk@24.1.0
  - @hyperlane-xyz/deploy-sdk@8.0.2
  - @hyperlane-xyz/aleo-sdk@40.0.0
  - @hyperlane-xyz/starknet-core@40.0.0
  - @hyperlane-xyz/cosmos-sdk@40.0.0
  - @hyperlane-xyz/radix-sdk@40.0.0
  - @hyperlane-xyz/utils@40.0.0
  - @hyperlane-xyz/provider-sdk@8.0.2

## 39.1.0

### Minor Changes

- 4976bb1: Renamed the validator quorum RPC verification config fields to make clear they only add to, rather than replace, a chain's `rpcUrls`. `AgentChainMetadataSchema`'s `quorumRpcUrls` and `customQuorumRpcUrls` are now `additionalQuorumRpcUrls` and `customAdditionalQuorumRpcUrls`. `ValidatorMetadata.quorum_rpcs` is now `additional_quorum_rpcs`. This is a breaking rename with no backwards-compatible alias, since these fields shipped very recently and have no known external consumers yet.

### Patch Changes

- 6c9210b: Lazy-loaded the Radix browser provider and exposed token metadata through its public async API so applications without active Radix usage no longer include the Radix Engine Toolkit in their initial bundle.
- 086ec59: Kept Starknet deployment artifacts out of browser runtime paths by publishing ABI and class-hash data through dedicated runtime exports.
- Updated dependencies [4976bb1]
- Updated dependencies [6c9210b]
- Updated dependencies [086ec59]
  - @hyperlane-xyz/utils@39.1.0
  - @hyperlane-xyz/radix-sdk@39.1.0
  - @hyperlane-xyz/deploy-sdk@8.0.1
  - @hyperlane-xyz/starknet-core@39.1.0
  - @hyperlane-xyz/core@11.3.1
  - @hyperlane-xyz/aleo-sdk@39.1.0
  - @hyperlane-xyz/cosmos-sdk@39.1.0
  - @hyperlane-xyz/provider-sdk@8.0.1
  - @hyperlane-xyz/tron-sdk@24.0.1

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

- f41f9fd: Removed Aleo deployment artifacts, the Provable runtime, and the Shield wallet adapter from eager browser bundles. Lightweight constants and program metadata stayed synchronous, while browser providers and wallet integrations loaded their protocol runtimes on first use. Aleo mainnet and testnet runtimes were split so browser providers only downloaded the configured network.
- ba0e9c1: B² Network SDK constants were restored.
- 43eb24a: Removed the long-inactive Polkachu validator from the forma default multisig ISM config. Polkachu's forma validator has not signed a checkpoint since Feb 2026 (~5 months) as the chain winds down; this drops it from the source-of-truth validator set. The threshold is left unchanged pending a separate on-chain ISM update.
- 406b5c7: Legacy IGP upgrades were fixed to recognize missing `PACKAGE_VERSION` selectors after aggregate providers wrap empty responses.
- 11e215e: The warp-route `ownerStatus` check no longer baked governance-ICA knowledge into the SDK. `expandWarpDeployConfig` became deterministic (an Inactive owner is normalized to Active), and `checkWarpRouteDeployConfig` gained an optional `acceptedInactiveOwners` list of `{ chain, owner }` verdicts. An observed Inactive owner was treated as acceptable only when the exact `{ chain, owner }` pair was present in that list, letting the caller (infra) own the governance decision of deriving and verifying the ICA while the SDK stayed governance-agnostic.
- bf7c658: `HyperlaneIsmFactory` now asserts the expected owner when a routing ISM deploy finds its target contract already initialized, instead of silently treating any existing initialization as success. This surfaces contention on a routing ISM's one-time `initialize()` call as a loud failure rather than a silent no-op.
- 4bebbbf: Removed the acquired Imperator validator from the ink default multisig ISM config, where it has been frozen (checkpoint stuck at index 129000), and lowered the ink threshold from 4 to 3 to preserve the minimum majority (`floor(n/2) + 1`). Imperator remains in the other default ISMs pending a planned batch rotation.
- 735793b: Added validator quorum RPC verification support. `AgentChainMetadataSchema` gained an optional `quorumRpcUrls` array (mirroring `rpcUrls`) alongside the existing `customQuorumRpcUrls` override, so a chain's statically configured quorum pool can be expressed in typed config rather than only via the comma-separated override string. `ValidatorMetadata.rpcs` was widened to `Array<string | ValidatorMetadataRpcEntry>` to cover both the historical (pre-agents-v1.6.0) flat hash-string wire shape and the current `{ url_hash, host_hash }` object shape, since metadata blobs are unversioned and a rolling validator fleet can publish either. A new `validatorMetadataRpcUrlHash` helper narrows an `rpcs` entry to its URL hash regardless of which shape it was serialized in. `ValidatorMetadata` also gained an optional `quorum_rpcs` field, reported separately from `rpcs`.
- 2d398b9: The warp check no longer emits a spurious `decimals` ConfigMismatch for AltVM native tokens (e.g. Aleo `AleoHypNative`). The derived actual side has no decimals field for native tokens (`DerivedNativeWarpConfig` omits it), while the deploy-config-derived expected side carries decimals from the warp core config, so the field is now excluded from the diff on the expected side for AltVM native token types to keep both sides symmetric.
- 15b249c: The altVM warp check no longer reports a false-positive `decimals` ConfigMismatch on native legs whose on-chain reader resolves a concrete decimals value (e.g. Sealevel/Solana native = 9). The expected side omits decimals for altVM native tokens, so `buildAltVmWarpRouteDiff` now skips the decimals comparison whenever the deploy config omits it, mirroring the existing ISM/hook/contractVersion handling.
- 6967bef: Updated the AltVM warp route check to treat a per-destination gas that reads back as 0 from the on-chain `destination_gas` entrypoint as equivalent to an omitted value in the deploy config, but ONLY for no-IGP origins (Starknet/paradex). Those synthetic routers were deployed without per-domain gas so they read 0 on-chain, while the expected side derives a non-zero EVM `gasOverhead` default for every remote, producing perpetual false-positive `destinationGas` violations in `check-warp-deploy` on chains that have no IGP to consume the value. IGP-capable altVM protocols (Sealevel, CosmosNative, ...) still diff destinationGas normally, so a zero-vs-nonzero drift there is preserved. A genuinely configured (non-zero) on-chain destinationGas always surfaces as a violation.
- 213f626: Updated the altVM warp route check to treat the paradex-only `collateralDex` registry annotation as equivalent to `collateral`. `collateralDex` has no matching SDK `TokenType`, and on-chain the leg is a standard collateral router, so the deriver reported `collateral` and the generic altVM diff produced a perpetual false-positive `type` ConfigMismatch in `check-warp-deploy` for the ETH/paradex and DIME/paradex routes.
- 3811ba9: The warp check no longer emits a spurious `token` ConfigMismatch for synthetic tokens. The SVM/cosmos synthetic reader populates `token` with the on-chain mint/denom (a deterministic deployment artifact derived from the router), while the deploy-config-derived expected side has no counterpart, so the field is now excluded from the diff on both sides for synthetic token types.
- 6c2ca1d: Updated the EVM warp route check to treat an unset (zero-address) on-chain post-dispatch hook as equivalent to an omitted hook in the deploy config. Previously, `expandVirtualWarpDeployConfig` resolved an unset on-chain hook to the zero address while the expected config left it undefined, producing a perpetual false-positive `hook` violation in `check-warp-deploy`. A genuinely configured (non-zero) on-chain hook still surfaces as a violation.
- 1a31d04: Fixed a bug where deploying a warp route whose EVM owner differed from the deployer failed during cross-chain router enrollment with `Ownable: caller is not the owner`. The EVM token deployer transferred router ownership to the configured owner at the end of its per-protocol phase, before the global cross-chain enrollment (submitted by the deployer key) ran. `executeWarpDeploy` now deploys EVM routers under the deployer as an intermediate owner — mirroring the AltVM branch — so enrollment runs while the deployer still owns the router, and `enrollCrossChainRouters` hands ownership to the configured owner afterward. The deferred update also carries the configured ProxyAdmin owner through, so upgrade authority is transferred to the configured owner instead of being left with the deployer.
- 9997aee: The warp route `ownerStatus` virtual check no longer recurses into the implementation contract's owner. Under the transparent-proxy pattern the implementation is inert (upgrade authority lives in the ProxyAdmin, not the implementation) and its owner is never a configured value, so a stale deployer EOA there produced false-positive owner-inactive drift. The check still recurses into the ProxyAdmin owner, which holds upgrade authority and is a managed owner.
- Updated dependencies [f41f9fd]
- Updated dependencies [4ef1fde]
- Updated dependencies [6f61265]
- Updated dependencies [6793396]
- Updated dependencies [1a31d04]
- Updated dependencies [735793b]
  - @hyperlane-xyz/aleo-sdk@39.0.0
  - @hyperlane-xyz/provider-sdk@8.0.0
  - @hyperlane-xyz/tron-sdk@24.0.0
  - @hyperlane-xyz/cosmos-sdk@39.0.0
  - @hyperlane-xyz/radix-sdk@39.0.0
  - @hyperlane-xyz/deploy-sdk@8.0.0
  - @hyperlane-xyz/utils@39.0.0
  - @hyperlane-xyz/core@11.3.1
  - @hyperlane-xyz/starknet-core@39.0.0

## 38.0.0

### Major Changes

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

### Minor Changes

- 961a89d: Two new CLI commands for managing offchain-signed warp fee quotes were added: `hyperlane warp quote create` submits a standing signed quote (`--ttl` in seconds, must be > 0) against a deployed `OffchainQuotedLinearFee` leaf on EVM or SVM, and `hyperlane warp quote read` enumerates the standing quotes stored on every supported chain in a warp route (or a single `--chain`), with an optional `--recipients` array to additionally probe non-router recipient addresses on protocols with non-enumerable storage (EVM). Output renders bytes32 sentinels (`TARGET_ROUTER_NONE`, `DEFAULT_CROSS_COLLATERAL_ROUTER`, `WILDCARD_RECIPIENT`) as labels with ISO timestamps and an `expired` flag. The CLI bridges EVM and AltVM via a single `factories.ts` switch (EVM doesn't implement `ProtocolProvider`), shared by both commands. Underneath, `@hyperlane-xyz/sdk` adds `EvmQuoteArtifactManager` / `EvmQuoteWriter` / `EvmQuoteReader` / `EvmPrivateKeyQuoteSigner` against the EIP-712 typed-data layout plus a `buildFeeReadContextFromWarpDeployConfig` helper that bypasses AltVM token-type validation; `@hyperlane-xyz/sealevel-sdk` adds the equivalent `SvmQuote*` surface against the SVM fee-program's `SubmitQuote` instruction and exports `resolveFeeSalt`; `@hyperlane-xyz/provider-sdk` defines the cross-VM interfaces (`IRawWarpQuoteArtifactManager`, `RawQuoteSigner`, `enumerateWarpQuoteCandidates`, `ReadStandingQuotesOpts`). For cross-collateral routes, `warp quote create` resolves the target router leaf from the destination's `remoteRouters` then `crossCollateralRouters` then the DEFAULT fallback, and accepts a `--target-router` override (destination-native address) to target a specific router-keyed leaf. `--quote-signer-key` also reads from the `HYP_QUOTE_SIGNER_KEY` env var, and a standing-quote submission that is an on-chain no-op (an equal-or-newer quote already exists) now warns instead of reporting success.

### Patch Changes

- 2208b91: EvmHookReader now determines whether an IGP is legacy from its on-chain `PACKAGE_VERSION` (via the shared `fetchPackageVersion` helper) instead of probing `quoteSigners()` and classifying the revert. A legacy IGP whose empty-data revert is wrapped by the `HyperlaneSmartProvider` ("All providers failed" / "Invalid response from provider", never a `CALL_EXCEPTION`) is now correctly classified as legacy rather than causing a fatal hook-derivation error. `quoteSigners()` is only called once the version gate confirms a v2+ IGP.
- 2208b91: The base Sealevel token adapter now skips the interchain gas (IGP) quote for same-domain (local) transfers, mirroring the cross-collateral adapter. Previously `quoteTransferGas` computed a non-zero IGP fee from `destination_gas` for a local destination, which surfaced as a spurious interchain gas fee in fee estimates (e.g. solana↔solana transfers) even though a local transfer sends no interchain message.
- 197b1e0: The default multisig ISM config for `solanadevnet` was added to `defaultMultisigConfigs`, matching the single-validator (threshold 1) convention used by `solanatestnet` and other low-priority testnets, so that any core deployment or ISM update connecting to solanadevnet as an origin picks up the correct validator set.
- 293abdc: The EVM warp route check now derives cross-collateral-routing (CCR) fee entries for every enrolled router key, not just the multi-collateral-enrolled subset. Previously `EvmWarpRouteReader` only seeded fee-mapping keys from on-chain `crossCollateralRouters` plus the default router key, so any `feeContracts` entry keyed under a normal `remoteRouters` address — including the local domain's own router for same-chain swaps — was never read, producing perpetual false-positive `tokenFee` violations in `check-warp-deploy`. The reader now unions `crossCollateralRouters`, `remoteRouters`, and the local router's own address when probing fee contracts.
- Updated dependencies [961a89d]
  - @hyperlane-xyz/provider-sdk@7.2.0
  - @hyperlane-xyz/deploy-sdk@7.2.0
  - @hyperlane-xyz/aleo-sdk@38.0.0
  - @hyperlane-xyz/cosmos-sdk@38.0.0
  - @hyperlane-xyz/radix-sdk@38.0.0
  - @hyperlane-xyz/tron-sdk@23.1.4
  - @hyperlane-xyz/starknet-core@38.0.0
  - @hyperlane-xyz/utils@38.0.0
  - @hyperlane-xyz/core@11.3.1

## 37.0.0

### Major Changes

- 262073e: The EVM-specific offchain-quoting logic in `WarpCore` was extracted behind a protocol-agnostic `QuotedTransferProvider` interface. `EvmQuotedTransferProvider` took over what was previously inlined in `WarpCore.getQuotedCallsTransferTxs` + `resolveQuotedCallsParams` + `getQuotedTransferFee`, and `WarpCore.getTransferRemoteTxs` gained an optional `quotedTransfer?: QuotedTransferProvider` that supersedes the legacy `quotedCalls?: QuotedCallsParams` field (kept as backwards-compatible sugar that wraps into an `EvmQuotedTransferProvider`). Existing callers passing `quotedCalls` keep producing byte-identical txs, and the public `getQuotedTransferFee` still returns the same shape. The new interface is the dispatch hook that future protocol implementations (Sealevel offchain quoting) plug into.

  **Breaking:** the `protected` methods `WarpCore.resolveQuotedCallsParams` and `WarpCore.getQuotedCallsTransferTxs` were removed — their logic now lives on `EvmQuotedTransferProvider`. There are no in-repo callers, but downstream `WarpCore` subclasses that referenced either method should instead pass a `quotedTransfer`/`quotedCalls` argument to `getTransferRemoteTxs` (or call the public `getQuotedTransferFee`), which route through the provider.

- 955281d: SVM token adapters were updated to support the on-chain fee flow: `quoteTransferRemoteGas` returns both warp-fee and IGP quotes when the route opts in, `populateTransferRemote(To)Tx` splices the fee + new-flow IGP sections into the account list, and transactions are compiled as `VersionedTransaction` with the registered Address Lookup Tables when `WarpCoreConfig.options.sealevel.altAddresses` is set. The exported `SolanaWeb3Transaction.transaction` field and the `SvmTransactionSigner.signTransaction` signature were widened from `Transaction` to `Transaction | VersionedTransaction`, a breaking change for consumers that call legacy-`Transaction`-only members without first narrowing the union.

### Minor Changes

- 262073e: `hyperlane warp send`'s offchain-quoting block was reworked to dispatch by origin protocol through the `QuotedTransferProvider` interface — EVM origins produced the legacy v1 `EvmQuotedTransferProvider` (wrapper-contract path), Sealevel origins produced a `SealevelQuotedTransferProvider` against the v2 fee-quoting API. The CLI internally reads the SVM warp route's `fee_config` to discover the fee program / fee-account PDA and wires up a `Connection` from `multiProtocolProvider.getSolanaWeb3Provider`. The `--fee-quoting-url` / `--fee-quoting-api-key` flags were extended to cover both protocols; no new SVM-prefixed flags. Mode (standing vs transient) is server-controlled — the SDK provider always sends a random client salt and infers mode from the response's `expiry === issuedAt` discriminator (the standalone `SealevelQuoteMode` export was removed since callers no longer pick the mode). Existing `quotedCalls` callers stay working via WarpCore's backcompat shim; new code should pass `quotedTransfer` directly. Validated end-to-end: 8 EVM warp-send e2e tests pass, the cross-chain SVM→EVM warp-send e2e passes against a live Solana validator, and the cross-chain CC EVM+SVM deploy/enroll suite passes.
- df34a68: TS SDK and CLI support was added for the Sealevel-only Composite ISM program (`hyperlane-sealevel-composite-ism`), a single program that stores an entire ISM tree — `TrustedRelayer`, `MultisigMessageId`, `Aggregation`, `Test`, `Pausable`, `AmountRouting`, `RateLimited`, `Routing`, and `FallbackRouting` nodes — in one PDA, in place of the many separately-deployed ISM contracts EVM uses. `hyperlane core`/`hyperlane warp` `deploy`/`apply`/`read`/`check` now work with a `compositeIsm` config the same as any other ISM type, config-file (YAML/JSON) input only.

  `@hyperlane-xyz/sdk` gained `IsmType.COMPOSITE` and a recursive `CompositeIsmNodeConfigSchema`/`CompositeIsmConfigSchema` mirroring the Rust CLI's config-file representation one-to-one; sub-nodes are inline Borsh data, not separate deployments, so only `routing`/`fallbackRouting.domains` (chain-name keyed, config-file-only) get diffed into per-domain instructions. The `ModuleType` enum was also fixed to use explicit values and gained `OP_L2_TO_L1`, `POLYMER`, and `COMPOSITE` members — it was previously auto-numbered and had silently drifted out of sync with `IInterchainSecurityModule.sol`'s enum, a pre-existing bug found while adding `COMPOSITE`.

  `@hyperlane-xyz/provider-sdk` gained the Artifact-API mirror of the composite ISM tree (domain-ID keyed), a `mergeIsmArtifacts` branch that treats `compositeIsm` as self-diffing (skips the generic Artifact recursion since sub-nodes aren't independently addressed), and recursive chain-name/domain-ID conversion in `ismConfigToArtifact`/`ismArtifactToDerivedConfig`.

  `@hyperlane-xyz/sealevel-sdk` gained the bulk of the new code: a hand-rolled Borsh codec for `IsmNode`/`CompositeIsmStorage`/`DomainIsmStorage` verified byte-for-byte against the Rust program's own serialization, PDA derivation for the shared VAM storage seed and per-domain seed, instruction builders for all seven mutating instructions, `SvmCompositeIsmReader`/`Writer`, a `detectIsmType()` probe, and the compiled program bytes embedded via the existing `program:build`/`program:generate` pipeline. `SvmCompositeIsmWriter.create()`'s `Initialize` call now passes `skipPreflight: true`, matching `SvmTestIsmWriter`'s existing workaround for a solana-test-validator race where preflight simulation can reject a just-deployed program with "Unsupported program id". A new `composite-ism.e2e-test.ts` exercises create/read, root updates, pause/unpause, ownership transfer, and routing-domain diffing end-to-end against a real local validator.

  `@hyperlane-xyz/deploy-sdk` registered `compositeIsm` as a supported, mutable ISM type and wired its writer's `update()` into the generic `IsmWriter`.

- 262073e: A `FeeQuotingV2Client` was added alongside the existing `FeeQuotingClient`, targeting the v2 fee-quoting API's `GET /v2/quote/warp` and `GET /v2/quote/igp` endpoints. Successful responses were decoded into an `AnyQuoteV2Entry`; 404 responses carrying the `no_quote_available` body were surfaced as a typed `FeeQuotingNoQuoteAvailableError` (with `reason` + `detail` fields) so consumers can branch on the cause without re-parsing the response. The SDK also gained `decodeSealevelQuoteEntry`, which converts the hex byte fields on a `SealevelQuoteV2Entry` into a `DecodedSealevelQuoteEntry` whose `signedQuote.*` fields are `Uint8Array` — structurally identical to what svm-sdk's submit-quote helpers consume, so the boundary can be duck-typed without the main SDK depending on `@hyperlane-xyz/sealevel-sdk`. Two new shared constants (`QUOTE_V2_BASE_PATH`, `QuoteV2Endpoint`) document the v2 URL contract. Successful responses were validated at the fetch boundary: the client now rejects a 2xx body whose per-protocol `details` payload fails hex-encoding or byte-length checks (EVM signed-quote fields and SVM `SvmSignedQuote` wire widths), so a shaped-but-garbage response fails loudly instead of surfacing later during transaction construction.
- cc4bdb6: `hyperlane core apply` was extended to upgrade the Sealevel mailbox program. A new optional `contractVersion` field was added to `MailboxArtifactConfig` (cross-VM) and `CoreConfigSchema` and threaded through the writer stack: `SvmMailboxReader.read` populated it from the on-chain `GetProgramVersion` instruction, `SvmMailboxWriter.update` ran `prepareProgramUpgrade` as the first step when an upgrade was needed, and the deploy-sdk `CoreWriter` / `CoreArtifactReader` forwarded the field through the `update` path. The `create` path deliberately did not forward it, so a fresh deploy installed whatever binary the SDK bundled rather than triggering a program upgrade mid-deploy. `EvmCoreReader.deriveCoreConfig` populated `contractVersion` from `Mailbox.PACKAGE_VERSION()` so the field round-tripped through `core read` for EVM as well as Sealevel. The EVM sentinel-version logic that was duplicated across `EvmCoreReader`, `EvmWarpRouteReader`, and `EvmTokenAdapter` was extracted into a shared `fetchPackageVersion` helper and `LEGACY_PACKAGE_VERSION` constant in the sdk's `utils/contract`. The svm-sdk's three per-program version fetchers (warp / IGP / mailbox) were unified behind a single shared internal `queryProgramVersionWithOwnerFallback` helper; the helper adopted warp's throw-on-fallback-failure semantic so real RPC errors were no longer masked as pre-versioned programs. Localnet test suites airdropped the (still-exported) `FALLBACK_SIMULATION_PAYER` in their `before()` to keep production-style reads (owners with no SOL) working in tests.
- 262073e: Added v2 fee-quoting API types alongside the legacy v1 (`/quote/*`) types. The v2 shape split a request into quoter-specific endpoints (`/v2/quote/warp` and `/v2/quote/igp`), returned at most one quote per response, and is protocol-agnostic via a generic envelope:
  - `QuoteV2Response` — `{ quote: AnyQuoteV2Entry }`
  - `QuoteV2Entry<P extends ProtocolType, D>` — protocol-discriminated envelope generic over `(protocol, details)` so new VMs are added by introducing a `*QuoteV2Entry` alias.
  - `EthereumQuoteV2Entry` — wraps `EthereumQuoteDetails` (existing EIP-712 `SignedQuoteData` + signature).
  - `SealevelQuoteV2Entry` — wraps `SealevelQuoteDetails` (`domainId` + hex-encoded `SvmSignedQuote` fields).
  - `AnyQuoteV2Entry` — discriminated union of the protocol variants.
  - `NoQuoteAvailableReason` const + type — `not_authorized | not_upgraded | not_configured`, the 404 reasons the v2 endpoints return when a quoter can't be resolved.
  - `NO_QUOTE_AVAILABLE_ERROR` constant for matching the 404 error code.

  v1 types (`SubmitQuoteCommand`, `FeeQuotingQuoteResponse`, `SignedQuoteData`) are unchanged — v2 is purely additive.

- 5122e71: `WarpCoreConfigSchema.options.sealevel.altAddresses` was added: an optional `Record<ChainName, { core: string; warpSpecific: string[] }>` map for tracking the Sealevel Address Lookup Tables associated with a warp route. `core` is the chain-shared ALT; `warpSpecific` lists the warp-route-specific ALTs. The field is scoped under `options.sealevel` to leave room for future Sealevel-only options without polluting the protocol-agnostic top level.
- 262073e: `SealevelQuotedTransferProvider` was added as the Sealevel implementation of `QuotedTransferProvider`. It composed a single atomic tx that prepended `SubmitFeeQuote` (and, for remote destinations whose origin token has IGP configured, `SubmitIgpQuote`) instructions onto the Sealevel adapter's `transfer_remote` / `transfer_remote_to` ix bundle — `[...computeBudgetIxs, submitFeeQuote, submitIgpQuote?, transferRemote]`. Atomicity is required for transient mode (one-shot PDA) and uniform for standing mode. Its constructor took only the v2 fee-quoting client, an SVM `Connection`, and an optional salt source (overridable for deterministic tests). The provider did not request a mode from the server: it always sent a fresh random client salt and inferred the server-selected mode from the response — transient quotes derived `scopedSalt = keccak256(payer || echoedClientSalt)` for both the on-chain PDA cascade and the IGP transient-quote PDA, while standing quotes used no scoped salt. A companion `composeSealevelTx` helper took a flat ix list + ALTs + fee payer and emitted either a legacy `Transaction` or a v0 `VersionedTransaction`, depending on whether ALTs were configured.
- 262073e: Web3.js-based instruction builders for the on-chain `SubmitQuote` (warp fee program) and `SubmitIgpQuote` (IGP program) handlers were added to `sealevelFee.ts`, mirroring `@hyperlane-xyz/sealevel-sdk`'s `@solana/kit` versions. `buildSubmitFeeQuoteIx` simulates `GetSubmitQuoteAccountMetas` to discover the variable cascade-PDA account list and substitutes the placeholder at slot 1 with the real payer; `buildSubmitIgpQuoteIx` composed the IGP's fixed 4-account layout (`[system, payer, igp, quotePda]`) and accepted a caller-derived quote PDA. The supporting Borsh schemas (`SealevelSvmSignedQuote`, `SealevelSubmitQuoteSchema`, `SealevelGetSubmitQuoteAccountMetasSchema`), an extended `simulateSubmitFeeQuoteAccountMetas` helper, and the `deriveIgpTransientQuotePda` PDA deriver shipped alongside. The IGP path is live: the on-chain SVM IGP handler accepts `SubmitIgpQuote`, and `SealevelQuotedTransferProvider` prepends it for remote transfers whose origin token has IGP configured.
- 262073e: The Sealevel warp adapters gained a Sealevel-only `getTransferRemoteIxBundle({ ..., scopedSalt? })` (and `getTransferRemoteToIxBundle` on the cross-collateral adapter) returning the building blocks of a `transfer_remote` tx — compute-budget ixs separated from the warp ixs, ALTs, fee payer, and signers — without compiling them into a `Transaction` / `VersionedTransaction`. Composing callers (e.g. the upcoming offchain-quoted-transfer provider) can prepend `SubmitFeeQuote` / `SubmitIgpQuote` ixs between the compute-budget head and the transfer ix to produce a single atomic tx. `scopedSalt` (optional, Sealevel-only) is the pre-scoped 32-byte salt — `keccak256(payer || clientSalt)`, not the raw client salt — for a same-tx offchain transient quote, threaded through to the fee + IGP cascade simulations so their PDA enumeration includes the transient quote PDA. `populateTransferRemoteTx` / `populateTransferRemoteToTx` were updated to wrap the bundle helper with a blockhash fetch + tx compilation — same external behavior, all 590 unit tests pass unchanged. The cross-VM `ITokenAdapter` interface is unchanged.
- 9c8b435: Added altvm support in warp check

### Patch Changes

- 92909f8: The warp route contract verification check now skips chains that have no Etherscan-API-compatible block explorer configured. Previously these chains (e.g. tronscan, zksync, keyless etherscan) produced an `Error` verification status that surfaced as a false-positive `ContractVerificationStatus` violation in `check-warp-deploy`; they are now reported as `Skipped`.
- af8e1f6: `EvmTokenAdapter.isApproveRequired`/`isRevokeApprovalRequired` were hardened to normalize the `allowance()` result through `BigNumber.from()` before comparing it, avoiding a `TypeError` when a substituted provider returned a non-`BigNumber` value. `WarpCore.getLocalTransferFee` was updated to return a conservative hard-coded gas estimate for Seismic-technicalStack origin chains instead of throwing, since unsigned `eth_call`/`eth_estimateGas` zeroes `msg.sender` on Seismic and breaks any handler logic keyed on it (e.g. `HypERC20`'s burn-on-transfer).
- c7895b6: The agent config schema gained an optional `index.interval` (seconds), letting the idle indexing poll interval (default 5s) and the validator checkpoint poll interval (default 2s) be statically overridden.
- 6e803be: Removed Cosmostation validators from the default multisig ISM configs for celestia, eden, forma, mantapacific, neutron, and stride, and set each chain's threshold to the minimum majority value (`floor(n/2) + 1`) enforced by `multisigIsm.test.ts`.
- cb0c7c9: Removed the stalled Luganodes validator from the default multisig ISM configs for unichain and fraxtal, lowering each chain's threshold from 4 to 3 to preserve the minimum majority (`floor(n/2) + 1`) over the remaining 5 validators.
- a82c918: Rotated the DSRV validator back into the solanamainnet default multisig ISM in place of the Zee Prime validator, which is shutting down. The threshold remains 3 of 5.
- 351cf01: Added narrow SDK subpath exports for quoted calls and the Predicate API client.
- 31f8b51: Added cross-VM plumbing for the warp orchestrator to thread a warp route's settlement asset into its paired fee config at deploy and update time:
  - `BaseFeeConfig` and `SyntheticWarpArtifactConfig` gained an optional `token` field, populated by the SVM synthetic warp reader/writer with the adapter-deployed mint PDA.
  - The deploy-sdk warp orchestrator deployed the warp first and then the fee with the resolved settlement asset, attaching it via the existing update path so per-asset setup (notably SVM beneficiary ATA creation via the new `buildBeneficiaryAtaIx`) ran against the now-known mint.
  - SVM leaf-fee readers returned params in bps shape with raw values carried alongside, and `shouldDeployNewFee` was rewritten around a semantic params comparison so apply/enroll round-trips no longer spuriously redeployed the fee.
  - The SVM fee writers only emitted a standalone beneficiary-ATA-create transaction when the ATA did not already exist on-chain (via the new `beneficiaryAtaExists` helper), so a no-op update converged to zero transactions and a fee-bearing deploy no longer force-sent an owner-signed ATA transaction through the deployer signer.
  - `computeRemoteRoutersUpdates` kept the current on-chain destination gas for an existing router when the expected config omitted it (and defaulted to `'0'` for new routers), instead of zeroing it.
  - The altVM branch of `executeWarpDeploy` deployed each warp as the deployer signer (intermediate owner), mirroring the EVM deployer, so post-deploy cross-chain router enrollment stayed authorized by the deployer key and ownership was handed to the configured owner during enrollment.

- Updated dependencies [df34a68]
- Updated dependencies [cc4bdb6]
- Updated dependencies [3771b2b]
- Updated dependencies [31f8b51]
- Updated dependencies [97e8ca1]
- Updated dependencies [9c8b435]
  - @hyperlane-xyz/provider-sdk@7.1.0
  - @hyperlane-xyz/deploy-sdk@7.1.0
  - @hyperlane-xyz/aleo-sdk@37.0.0
  - @hyperlane-xyz/cosmos-sdk@37.0.0
  - @hyperlane-xyz/radix-sdk@37.0.0
  - @hyperlane-xyz/tron-sdk@23.1.3
  - @hyperlane-xyz/starknet-core@37.0.0
  - @hyperlane-xyz/utils@37.0.0
  - @hyperlane-xyz/core@11.3.1

## 36.0.0

### Major Changes

- d288e7b: Refactor testIgpConfig function for clarity and maintainability
- d288e7b: fix(sdk): refactor `addVerificationArtifacts` for enhanced Artifact Deduplication in HyperlaneDeployer

### Minor Changes

- 2821252: Added SDK support for IGP fee token oracle configuration and warp route feeHook. The IGP schema now accepts `tokenOracleConfig` for per-ERC20 gas oracle configs, and warp route configs accept `feeHook` for setting the IGP address as a fee hook on TokenRouter. Full pipeline support across deploy, read, update, and check flows.
- aa41ce4: SVM fee program management was added to the SVM SDK with full create, read, and update support for all 6 fee types (linear, regressive, progressive, offchainQuotedLinear, routing, crossCollateralRouting). The provider-sdk fee types were refactored with a FeeParams discriminated union (bps vs raw), PascalCase FeeType/FeeStrategyType values, expanded DerivedFeeConfig with resolved bigint fields, and a required FeeReadContext parameter on createFeeArtifactManager. Shared BPS fee utilities (computeBps, bpsToRawFeeParams, constants) were consolidated into provider-sdk as the single source of truth — sdk and svm-sdk now import from provider-sdk. The EVM SDK TokenFeeType was converted from enum to const object for structural compatibility. Legacy pre-fee program bytes were preserved for upgrade testing. The repeated account-decoding boilerplate in the fee and token decoders was consolidated into a shared decodeDiscriminatedAccount helper.
- 2f9d783: CLI warp deploy and warp apply commands were wired to drive SVM fee program lifecycles. A new tokenFeeInputToFeeConfig mapping was added to bridge EVM SDK fee config inputs to provider-sdk fee types, and tokenFee was plumbed through validateWarpConfigForAltVM so YAML configs flow into the multi-VM deploy/update path. The fee config input schema gained an optional beneficiary field so operators can set a beneficiary distinct from the owner; tokenFeeInputToFeeConfig now respects it (defaulting to owner when omitted) instead of forcing beneficiary = owner. tokenFeeInputToFeeConfig also now prefers raw maxFee/halfAmount over the schema's derived bps when both are present, so YAML configs authored as raw round-trip without silent bps conversion. The four SVM fee writers were switched to deploy programs with exact-byte-length data accounts (matching the warp token writer convention), halving the rent paid for each fee program. SvmWarpArtifactManager is now publicly exported from sealevel-sdk. provider-sdk now exports `DEFAULT_CROSS_COLLATERAL_FEE_ROUTER_KEY` from `@hyperlane-xyz/provider-sdk/warp` for downstream CLI/test code that needs to reference the wildcard cross-collateral target-router slot without depending on the main SDK.
- 32b87ad: The XERC20 module was extended to read and reconcile ownership in addition to limits. `EvmXERC20Reader` gained `readOwner` and `readProxyAdmin`, `EvmXERC20Module.read()` was updated to surface the token owner and ProxyAdmin owner, and `update()` was changed to append ownership-transfer transactions (for the token's `Ownable` owner and its ProxyAdmin owner) after limit/bridge changes. Expected owners for both the token and its ProxyAdmin were derived from the warp deploy config's top-level `owner`. The `hyperlane xerc20 apply` command was updated to transfer ownership through the same submitter strategy, so XERC20 ownership handoffs no longer require an infra script, and `hyperlane xerc20 read` now reports current owners.

### Patch Changes

- d288e7b: SmartProvider error handling was hardened for malformed provider errors, and MegaETH routing ISM enrollments were given a larger gas buffer.
- d288e7b: ICA fallback gas estimation was updated to use the derived interchain account as the sender, preventing owner-gated fallback estimates from inflating Tron gas quotes.
- d288e7b: Core deployments finalized core ownership before deploying TestRecipient, retried post-transaction ISM and hook reads to tolerate RPC read-after-write lag, and preserved nested RPC error messages when CALL_EXCEPTION wraps provider failures.
- 019201a: Fixed ISM initialization guard on retry, added in-place ISM sub-module updates for AGGREGATION and AMOUNT_ROUTING containers (with side-effect-free preflight, duplicate-key checks, CCIP cache propagation, and nested RATE_LIMITED support), and made Safe nonce fetching queue-aware with a manual override escape hatch.
- cc722b8: Composite submitters can now resolve a nested submitter whose type is only registered via a custom factory (such as the CLI's `file` submitter), and ICA file output is self-describing:
  - Threaded custom submitter factories through nested submitter resolution. Previously `getSubmitter` passed the bare `getSubmitter` as the recursive `getSubmitterFn`, defaulting `additionalSubmitterFactories` to an empty map, so a wrapping submitter (`interchainAccount` or `timelockController`) could not resolve a nested submitter registered only via a custom factory. The recursive getter now merges the parent's `additionalSubmitterFactories` into any factories a nested caller passes, so custom factories survive recursion at depth >= 2.
  - Refactored the SDK's ICA and timelock submitter schemas into the `buildEvmIcaTxSubmitterPropsSchema` and `buildEvmTimelockControllerSubmitterPropsSchema` builders (parameterized by the nested submitter schema) and exported them alongside the `EvmTimelockControllerSubmitterProps` type, so the CLI derives its extended strategy schemas from them instead of re-declaring the wrapper fields.
  - Widened the CLI's `ExtendedChainSubmissionStrategySchema` to accept any extended submitter (including `file`) as both the ICA `internalSubmitter` and the timelock `proposerSubmitter`. Previously the `file` submitter was permitted only at the top level and as an ICA `internalSubmitter`, rejecting it as a timelock `proposerSubmitter`. This also widens the optional `feeSubmitter` to the same recursive shape.
  - Set the `from` field of the ICA `callRemote` transaction to the configured ICA `owner` rather than the signer that populated it, so file-submitter output is self-describing for downstream broadcasters. `callRemote` derives the interchain account from `msg.sender`, so broadcasting from the deployer key would have silently routed the dispatch to the wrong account. Live submitters are unaffected because `MultiProvider.prepareTx` resets `from` to the actual signer.

- 9cd7606: `normalizeAddressEvm` now lowercases its input before checksumming, canonicalizing a bad-EIP-55-casing EVM address instead of returning it unchanged. `EvmIcaTxSubmitter.fromConfig` normalizes its origin-side EVM addresses (`owner`, origin `interchainAccountRouter`) up front, so bad casing no longer throws deep inside ethers mid-submission after irreversible deploys have run. Destination router and ISM (remote chain, not assumed EVM) are untouched.
- a6a3a33: Fixed EvmHypSyntheticAdapter.quoteTransferRemoteGas miscounting the bridged amount as a native fee for native warp routes (token() == address(0)), which inflated the IGP quote and caused downstream consumers (e.g. the rebalancer) to over-reserve costs. The transfer amount is now subtracted from the internal-fee quote before quotes are classified as native or ERC20.
- 2821252: The compare-versions dependency was moved to the workspace catalog.
- d288e7b: Optional core deployer contracts were omitted from returned contract maps when disabled instead of being returned as undefined values.
- 9bdab1d: SVM warp route fee integration was added. Warp token writers wired SetFeeConfig into the create and update flows with fee PDA validation, and readers were updated to surface the on-chain fee config. The token account decoder was extended to read the trailing Option<FeeConfig> field. Program version detection was added via GetProgramVersion simulation, gating explicit program upgrades that emit ExtendProgramChecked and Upgrade against the deployed BPF Loader v3 program. A contractVersion field was added to the provider-sdk warp config types, and compare-versions was promoted to the workspace catalog.
- cf6857e: `tryGetEvmExplorerMetadata` now restricts explorer-API usage to Etherscan-compatible families (Etherscan/Blockscout/Routescan/ZkSync) instead of only excluding `Other`, so non-Etherscan explorers such as TronScan are skipped cleanly instead of returning HTML that breaks JSON parsing during xERC20 bridge derivation (warp read / enrollment on Tron).
- cf6857e: Fixed XERC20 type detection (deriveXERC20TokenType) for xERC20 tokens deployed behind a proxy: it now resolves the implementation address and inspects its bytecode for the Velodrome/Standard selectors, instead of only checking the (delegatecall-stub) proxy bytecode. This fixes "Unable to detect XERC20 type … does not implement Standard or Velodrome XERC20 interface" for proxied xERC20 warp routes.
- Updated dependencies [9cd7606]
- Updated dependencies [aa41ce4]
- Updated dependencies [2f9d783]
- Updated dependencies [9bdab1d]
- Updated dependencies [823eca3]
- Updated dependencies [70586aa]
  - @hyperlane-xyz/utils@36.0.0
  - @hyperlane-xyz/provider-sdk@7.0.0
  - @hyperlane-xyz/deploy-sdk@7.0.0
  - @hyperlane-xyz/aleo-sdk@36.0.0
  - @hyperlane-xyz/cosmos-sdk@36.0.0
  - @hyperlane-xyz/radix-sdk@36.0.0
  - @hyperlane-xyz/tron-sdk@23.1.2
  - @hyperlane-xyz/core@11.3.1
  - @hyperlane-xyz/starknet-core@36.0.0

## 35.2.0

### Minor Changes

- 88e51ed: Removed the deprecated chains (milkyway, fluence, everclear, polynomialfi, story, merlin, degenchain, dogechain, tangle, b3, harmony, superpositionmainnet, arbitrumnova, fantom, moonbeam, aurora, polygonzkevm, zoramainnet, scroll, torus, redstone) from the default multisig ISM validator configs, the CCIP ISM chain consts, and the ISM gas-override destination list.
- f0b325a: Upgraded Safe SDK packages (api-kit 4.2.0, protocol-kit 7.2.0, safe-deployments 1.37.56), replaced the deprecated safe-core-sdk-types with types-kit, and added an explicit `getSafe` option for offline/read-only Safe construction when a chain's Safe transaction service is unavailable.
- 6db4aee: Added Seismic signed-read support for gas estimation. A new `ChainTechnicalStack.Seismic` value and a `SeismicSigner` were introduced so that, on Seismic chains, gas estimation for owner-gated functions is performed via a signed `eth_estimateGas` (a signed raw transaction from which the node recovers `msg.sender`) rather than an unsigned request where the `from` field is zeroed. Signers for chains with the Seismic technical stack are automatically wrapped by the MultiProvider.
- 867ce3c: A fee submitter strategy was added to `warp apply` allowing a separate Safe or signer to submit fee-contract transactions. Same-chain Safe TX Builder payloads are now bundled into a single combined file per (chainId, safeAddress) pair. Transaction ordering was fixed so fee-recipient updates execute before ownership transfers. Router-owner `setFeeRecipient` calls were moved into the main submitter batch so a dedicated feeSubmitter only ever sees fee-contract-owner transactions. Safe TX Builder bundles from successful chains are now written before surfacing any partial-failure errors.

### Patch Changes

- fb63f5f: The relayer agent config schema was updated to recognize `feeToken` gas payment enforcement config and reject non-native exact-token enforcement until token-aware IGP indexing is available. ERC20 IGP payments can still satisfy token-agnostic `onChainFeeQuoting` checks through the indexed destination gas amount.
- 889c68a: The precision-rebalance warning in `getLocalStorageGasOracleConfig` now names the local -> remote chain pair it applies to, so it is possible to tell which gas oracle config underflowed without correlating raw gas price / exchange rate values. An optional `onPrecisionFallback` callback was also added: when supplied it is invoked instead of logging per pair, letting callers aggregate the fallbacks into a single summary line across many chain pairs.
- fb63f5f: The SDK core and IGP deployers were updated to support recover-only legacy IGP configurations and opt out of QuotedCalls deployments. An `igpVersion` switch (`legacy`/`latest`) was added to the IGP hook config and a `deployQuotedCalls` switch to the core config; legacy IGP deploy paths are kept recover-only by requiring cached `proxyAdmin`, `storageGasOracle`, and `interchainGasPaymaster` addresses. `CoreConfigSchema` now rejects configs that pair a legacy IGP (`igpVersion: legacy`) with `deployQuotedCalls` left enabled, since QuotedCalls and the offchain-quoting IGP both require EIP-1153 transient storage and must ship together on the same chains.

  Legacy IGP configs that include `quoteSigners` now fail fast instead of silently skipping signer updates, because legacy IGP contracts do not expose the offchain-quoting signer interface.

- 92ef474: EvmTokenFeeDeployer caching is disabled so each sub-fee contract (e.g. every OffchainQuotedLinearFee inside a RoutingFee) receives its own deployment instead of sharing an address.

  HyperlaneJsonRpcProvider normalizes an empty-string `to` field to null on GetTransaction/GetTransactionReceipt responses, fixing an "invalid address" error thrown by ethers.js for contract-creation transactions on RPCs that return `""` instead of `null`.

  deriveTokenMetadata now propagates the `scale` field from the warp route config.

  sortArraysInConfig is fixed to handle non-object array elements (e.g. plain strings) without throwing when accessing `.type`.

- babb3d0: Fixed rate limit return values to not include recipient anymore
- b77faf4: The default Starknet provider builder now reads at the `latest` block instead of starknet.js's `pending` default, so balance and view calls no longer fail on RPC providers that reject `block_id: "pending"`.
- fb63f5f: The gas oracle exchange-rate computation in `getLocalStorageGasOracleConfig` was generalized to handle low-decimal fee tokens. When the fee token has fewer decimals than the remote native token (e.g. a 6-decimal ERC20 fee token paying for an 18-decimal native chain), the scaled exchange rate could fall below 1 and floor to a coarse integer, badly mispricing the quote. The existing precision-loss adjustment now also rebalances in this direction, shifting magnitude from the gas price into the exchange rate (their product, and thus the quote, is preserved) so the on-chain exchange rate keeps its precision. Same-decimal native pairs are unaffected.
- fb63f5f: The IGP hook config gained an optional `tokenOracleConfig` (keyed by fee token then remote chain) that wires per-fee-token gas oracles via `setTokenGasOracles` for ERC20-denominated interchain gas payments. Each fee token is backed by its own `StorageGasOracle`, oracle addresses are resolved from the on-chain `tokenGasOracles` mapping (no off-chain bookkeeping), and the path is gated behind non-legacy IGPs at contract version >= 11.3.0. The wiring was added to both the module path (`EvmHookModule`) and the deployer path (`HyperlaneIgpDeployer`, also used by `HyperlaneHookDeployer`) so infra deployments pick it up.
  - @hyperlane-xyz/aleo-sdk@35.2.0
  - @hyperlane-xyz/starknet-core@35.2.0
  - @hyperlane-xyz/cosmos-sdk@35.2.0
  - @hyperlane-xyz/radix-sdk@35.2.0
  - @hyperlane-xyz/utils@35.2.0
  - @hyperlane-xyz/deploy-sdk@6.1.1
  - @hyperlane-xyz/core@11.3.1
  - @hyperlane-xyz/provider-sdk@6.1.1
  - @hyperlane-xyz/tron-sdk@23.1.1

## 35.1.0

### Minor Changes

- 830ce1d: Added a new `Seismic` value to the `ChainTechnicalStack` enum.

### Patch Changes

- 9cdf9eb: Warp core configs preserved warp route deploy token types, and destination collateral checks were skipped for CCTP and OFT collateral routes that settle through their protocol bridge rather than on-chain escrow.

  Existing CCTP and OFT registry routes require token type backfills in hyperlane-registry#1550 to use the exemption.

- Updated dependencies [d1b6f0a]
  - @hyperlane-xyz/provider-sdk@6.1.0
  - @hyperlane-xyz/cosmos-sdk@35.1.0
  - @hyperlane-xyz/radix-sdk@35.1.0
  - @hyperlane-xyz/aleo-sdk@35.1.0
  - @hyperlane-xyz/tron-sdk@23.1.0
  - @hyperlane-xyz/deploy-sdk@6.1.0
  - @hyperlane-xyz/starknet-core@35.1.0
  - @hyperlane-xyz/utils@35.1.0
  - @hyperlane-xyz/core@11.3.1

## 35.0.1

### Patch Changes

- 06a5b6b: Fixed EVM ISM, hook, ICA, and warp-route derivation to rethrow transient RPC failures during interface probes instead of silently returning incorrect derived configs. Configured routing hook children now fail fast when child hook derivation fails instead of being silently omitted.
- da1cfb1: A `syntheticCcrSwapMessageId` helper was added to `@hyperlane-xyz/utils` for deterministically computing the synthetic message ID of a same-chain CCR swap given its transaction hash and log index. The scraper agent config schema in `@hyperlane-xyz/sdk` was extended with an optional `ccrRouters` field mapping domain IDs to their CCR router-to-collateral address pairs.
- 4bb1c3e: Fixed solana fee estimation
- 93c2290: Fixed max transfer simulation and fee display for native-token warp routes by reverting to the minimal-amount fallback in getLocalTransferFee for non-predicate flows.
- Updated dependencies [da1cfb1]
  - @hyperlane-xyz/utils@35.0.1
  - @hyperlane-xyz/core@11.3.1
  - @hyperlane-xyz/aleo-sdk@35.0.1
  - @hyperlane-xyz/cosmos-sdk@35.0.1
  - @hyperlane-xyz/deploy-sdk@6.0.4
  - @hyperlane-xyz/provider-sdk@6.0.4
  - @hyperlane-xyz/radix-sdk@35.0.1
  - @hyperlane-xyz/tron-sdk@23.0.9
  - @hyperlane-xyz/starknet-core@35.0.1

## 35.0.0

### Major Changes

- 631d7e7: `ICoreAdapter.extractMessageIds` was made async (returns `Promise`). Callers must add `await` at call sites.

  `AleoCoreAdapter` extracted message IDs by querying on-chain mappings. Because Aleo's mailbox nonce counter is a single shared mapping entry, at most one dispatch is accepted per block; a confirmed transaction with type `"execute"` was the accepted dispatch, and the dispatched nonce is `mailbox.nonce - 1`. Unlike EVM/SVM adapters that parsed receipt logs, Aleo extraction required on-chain mapping queries. Callers constructing `MultiProtocolCore` for an Aleo origin chain had to supply a real mailbox address (not a stub); passing no address caused extraction to return an empty result rather than throw.

  Aleo warp token writers (native, collateral, synthetic) verified that the mailbox is initialized before deploying warp tokens. Previously, running `warp deploy` against an uninitialized mailbox produced a cryptic "transaction rejected" error from the on-chain finalize assertion; now a clear error is thrown immediately.

### Minor Changes

- 44aa432: Added a new `hyperlane warp balances` CLI command that displays token balances for each leg of a warp route. Fixed `EvmHypRebaseCollateralAdapter.getBridgedSupply` to return the underlying asset amount (previously returned raw vault shares). Added `EvmHypOwnerCollateralAdapter` that reads `assetDeposited` directly from `HypERC4626OwnerCollateral`, and routed `WarpCore.getTokenCollateral` through `getBridgedSupply` for ERC4626 collateral standards so destination-collateral checks and balance display no longer report zero for yield-bearing vault routes.
- a8c9430: Enabled warp send for Aleo. When Aleo is the origin chain, the CLI now skips delivery confirmation (message ID extraction from Aleo receipts is not yet supported) instead of throwing an error.

### Patch Changes

- 38479d0: The EvmIcaTxSubmitter now dynamically estimates destination-chain handle() gas via estimateIcaHandleGas instead of relying on the 50k default, so the encoded gasLimit matches the IGP payment and is sufficient for multi-call ICA transactions.
- 4adf279: Fixed warp apply when trying to remove warp fees from a warp route
- 7089676: Fixed offchain lookup ISM updates, cross-collateral fee updates, and CCTP/PREDICATE hook address preservation during on-chain config derivation.
- 6c687ee: Safe API Kit requests to Safe's hosted gateway were updated to use the SDK's authenticated default service resolution instead of forcing an explicit transaction service URL.
- Updated dependencies [631d7e7]
- Updated dependencies [f3851a3]
  - @hyperlane-xyz/aleo-sdk@35.0.0
  - @hyperlane-xyz/deploy-sdk@6.0.3
  - @hyperlane-xyz/starknet-core@35.0.0
  - @hyperlane-xyz/cosmos-sdk@35.0.0
  - @hyperlane-xyz/radix-sdk@35.0.0
  - @hyperlane-xyz/utils@35.0.0
  - @hyperlane-xyz/core@11.3.1
  - @hyperlane-xyz/provider-sdk@6.0.3
  - @hyperlane-xyz/tron-sdk@23.0.8

## 34.0.0

### Major Changes

- 2151352: Move ICA call helper exports from the SDK root and `middleware/account/InterchainAccount` to `middleware/account/icaCalls`, and expose fee, middleware account, and utility modules through package subpath exports.

### Minor Changes

- f758a70: Added rate-limited ISM support.
- b8a600c: Added rate-limited hook support.

### Patch Changes

- 9a1ce26: Cosmos fee estimation clients were cached by reusing Stargate client connections across repeated estimates, with cache eviction on failures.
- Updated dependencies [9a1ce26]
  - @hyperlane-xyz/cosmos-sdk@34.0.0
  - @hyperlane-xyz/deploy-sdk@6.0.2
  - @hyperlane-xyz/aleo-sdk@34.0.0
  - @hyperlane-xyz/starknet-core@34.0.0
  - @hyperlane-xyz/radix-sdk@34.0.0
  - @hyperlane-xyz/utils@34.0.0
  - @hyperlane-xyz/core@11.3.1
  - @hyperlane-xyz/provider-sdk@6.0.2
  - @hyperlane-xyz/tron-sdk@23.0.7

## 33.1.1

### Patch Changes

- 9ad1bd0: The `parseCustomRpcHeaders` utility is now exported from the SDK barrel so consumers outside `SmartProvider` can apply the `custom_rpc_header` URL convention to their own RPC clients.
- 530f02e: The IGP fee assertion is relaxed for Sealevel cross-collateral transfers; OffchainQuotedLinearFee is supported as a sub-fee of routing fees; warp deployment errors now surface their cause chain and Solana preflight logs.
- 9670e43: Fixed warp check for collateralDepositAddress routes
- cc90a8f: Improved derive token type by only fetching code once
  - @hyperlane-xyz/aleo-sdk@33.1.1
  - @hyperlane-xyz/starknet-core@33.1.1
  - @hyperlane-xyz/cosmos-sdk@33.1.1
  - @hyperlane-xyz/radix-sdk@33.1.1
  - @hyperlane-xyz/utils@33.1.1
  - @hyperlane-xyz/deploy-sdk@6.0.1
  - @hyperlane-xyz/core@11.3.1
  - @hyperlane-xyz/provider-sdk@6.0.1
  - @hyperlane-xyz/tron-sdk@23.0.6

## 33.1.0

### Minor Changes

- 47649b7: Added CCTP hook type
- d9dec53: Relay API configuration fields were added to RelayerAgentConfigSchema (relayApiEnabled, relayApiPort, relayApiRateLimitMaxRequests, relayApiRateLimitWindowSecs, relayApiCorsOrigins). All fields are optional for backward compatibility.

### Patch Changes

- 6f4b790: Added batched transaction submission for hook, IGP, and routing ISM deployments to avoid hitting gas limits on chains with lower block gas caps. Chain-specific batch size overrides were added (e.g. citrea). Routing ISM deployment was refactored to deploy with an initial batch of domains and enroll the remainder individually, with per-chain initialization sizes; the final `transferOwnership` call is skipped when the deployer is already the configured owner. The gas buffer multiplier was increased for ISM factory deployments. A configurable `minConfirmationTimeoutMs` option was added to `MultiProvider`. The `defaultEthersV5ProviderBuilder` `retryOverride` parameter was widened from `ProviderRetryOptions` to `SmartProviderOptions` so callers can pass `fallbackStaggerMs`.
- bfe4d2e: Import cycles flagged by oxlint were resolved by extracting shared code into dedicated leaf modules, performing a hard cutover (no backcompat re-exports), and using dependency injection for submitter factories and aggregation metadata decoding. The `import/no-cycle` lint rule is now enforced as an error.
- 6929388: Fixed cctp transfer validation
- 0b1c1d1: Fixed two `WarpCore` issues for `QuotedCalls` flows:
  - Updated `resolveQuotedCallsParams` to treat `EvmHypNative` routes as native (zero-address token) by also checking `isHypNative()`. Previously, native warp routers were misidentified — `getQuotedTransferFee` returned `msg.value` (transfer amount + fee) as the IGP quote, so UIs displayed the bridged amount itself as "Interchain Gas".
  - Added an optional `quotedCalls` param to `getLocalTransferFee` and `getLocalTransferFeeAmount`, forwarded to `getTransferRemoteTxs`. Internal gas estimation now builds the actual `QuotedCalls.execute(...)` multicall instead of plain `transferRemote`, giving accurate pre-sign gas estimates for the QuotedCalls path. Callers were previously hardcoding `localQuote = 0`.

- Updated dependencies [bfe4d2e]
  - @hyperlane-xyz/provider-sdk@6.0.0
  - @hyperlane-xyz/aleo-sdk@33.1.0
  - @hyperlane-xyz/cosmos-sdk@33.1.0
  - @hyperlane-xyz/deploy-sdk@6.0.0
  - @hyperlane-xyz/radix-sdk@33.1.0
  - @hyperlane-xyz/tron-sdk@23.0.5
  - @hyperlane-xyz/starknet-core@33.1.0
  - @hyperlane-xyz/utils@33.1.0
  - @hyperlane-xyz/core@11.3.1

## 33.0.2

### Patch Changes

- 1f918d0: Added `@hyperlane-xyz/sdk` subpath exports for `core`, `hook`, and `ism` modules. Hardened `@hyperlane-xyz/utils` pretty-mode logging with a graceful fallback when `pino-pretty` is not installed.
- 78199f4: Added narrow runtime provider-builder exports for Tron and EVM-like consumers.
- Updated dependencies [b864cca]
- Updated dependencies [1f918d0]
  - @hyperlane-xyz/provider-sdk@5.1.0
  - @hyperlane-xyz/deploy-sdk@5.1.0
  - @hyperlane-xyz/cosmos-sdk@33.0.2
  - @hyperlane-xyz/radix-sdk@33.0.2
  - @hyperlane-xyz/aleo-sdk@33.0.2
  - @hyperlane-xyz/tron-sdk@23.0.4
  - @hyperlane-xyz/utils@33.0.2
  - @hyperlane-xyz/core@11.3.1
  - @hyperlane-xyz/starknet-core@33.0.2

## 33.0.1

### Patch Changes

- a2081df: Sealevel cross-collateral tokens were classified as cross-collateral again when building WarpCore routes.
- 4c91737: Added shared chain ID normalization helpers under the existing `metadata/*` subpath so metadata-first consumers can reuse the same chain ID and effective domain ID validation logic as the SDK resolver.
  - @hyperlane-xyz/aleo-sdk@33.0.1
  - @hyperlane-xyz/starknet-core@33.0.1
  - @hyperlane-xyz/cosmos-sdk@33.0.1
  - @hyperlane-xyz/radix-sdk@33.0.1
  - @hyperlane-xyz/utils@33.0.1
  - @hyperlane-xyz/deploy-sdk@5.0.3
  - @hyperlane-xyz/core@11.3.1
  - @hyperlane-xyz/provider-sdk@5.0.3
  - @hyperlane-xyz/tron-sdk@23.0.3

## 33.0.0

### Major Changes

- dc8e560: Added Predicate integration for compliance-gated warp route transfers
  - Added `PredicateWrapperConfigSchema` for configuring predicate wrapper deployment
  - Added `PredicateApiClient` for fetching attestations from Predicate API
  - Added `PredicateWrapperDeployer` for deploying and configuring PredicateRouterWrapper contracts
  - Integrated predicate wrapper deployment into warp route deployment flow
  - Supported aggregation hooks with predicate wrapper (wrapper executes first)
  - Always aggregated predicate wrapper with mailbox default hook to ensure gas quoting works correctly
  - Detected PredicateRouterWrapper recursively inside nested aggregation hooks

  Example configuration:

  ```yaml
  ethereum:
    type: collateral
    token: '0x...'
    predicateWrapper:
      predicateRegistry: '0xe15a8Ca5BD8464283818088c1760d8f23B6a216E'
      policyId: 'x-your-policy-id'
  ```

### Patch Changes

- @hyperlane-xyz/aleo-sdk@33.0.0
- @hyperlane-xyz/starknet-core@33.0.0
- @hyperlane-xyz/cosmos-sdk@33.0.0
- @hyperlane-xyz/radix-sdk@33.0.0
- @hyperlane-xyz/utils@33.0.0
- @hyperlane-xyz/deploy-sdk@5.0.2
- @hyperlane-xyz/core@11.3.1
- @hyperlane-xyz/provider-sdk@5.0.2
- @hyperlane-xyz/tron-sdk@23.0.2

## 32.0.1

### Patch Changes

- 611b911: Normalized scale values in warp route check so plain numbers from config and {numerator, denominator} objects from on-chain reader compare equal during diff.
- c6de4c9: Updated warp check to validate OFT routes using OFT-specific sentinel router state and normalized empty extraOptions/domainMappings values.
  - @hyperlane-xyz/aleo-sdk@32.0.1
  - @hyperlane-xyz/starknet-core@32.0.1
  - @hyperlane-xyz/cosmos-sdk@32.0.1
  - @hyperlane-xyz/radix-sdk@32.0.1
  - @hyperlane-xyz/utils@32.0.1
  - @hyperlane-xyz/deploy-sdk@5.0.1
  - @hyperlane-xyz/core@11.3.1
  - @hyperlane-xyz/provider-sdk@5.0.1
  - @hyperlane-xyz/tron-sdk@23.0.1

## 32.0.0

### Patch Changes

- e4da110: Fixed routing fee for non-evm legs
- d588eb5: Replaced z.coerce.bigint().positive() with ZBigNumberish.refine() in TokenMetadataSchema scale field for zod-to-json-schema compatibility. Fixed validateZodResult generic to correctly return output type for schemas with transforms.
- ab17263: Fixed Solana-origin `warp send` by adding a legacy @solana/web3.js to @solana/kit transaction conversion layer. SDK adapters return legacy Transaction objects, but the SvmSigner expects kit-format instructions. The conversion handles instruction format translation, compute budget preservation, and extra signer (Keypair→TransactionSigner) conversion. SvmReceipt was extended with transaction meta (logs) fetched after confirmation so extractMessageIds works for Solana transfers.
- ebde778: Fixed `deliver()` and `sendMessage()` in HyperlaneCore to connect the mailbox with the current signer at call time, preventing "sending a transaction requires a signer" errors when signers are added after construction. The `status --relay` command now exits non-zero when relay fails.
- Updated dependencies [3dc6367]
- Updated dependencies [fa08f2a]
  - @hyperlane-xyz/provider-sdk@5.0.0
  - @hyperlane-xyz/aleo-sdk@32.0.0
  - @hyperlane-xyz/tron-sdk@23.0.0
  - @hyperlane-xyz/cosmos-sdk@32.0.0
  - @hyperlane-xyz/radix-sdk@32.0.0
  - @hyperlane-xyz/deploy-sdk@5.0.0
  - @hyperlane-xyz/starknet-core@32.0.0
  - @hyperlane-xyz/utils@32.0.0
  - @hyperlane-xyz/core@11.3.1

## 31.2.1

### Patch Changes

- f9c8f83: Replaced z.coerce.bigint().positive() with pipe-based coercion in TokenMetadataSchema scale field to fix zod-to-json-schema compatibility in the registry build.
  - @hyperlane-xyz/aleo-sdk@31.2.1
  - @hyperlane-xyz/starknet-core@31.2.1
  - @hyperlane-xyz/cosmos-sdk@31.2.1
  - @hyperlane-xyz/radix-sdk@31.2.1
  - @hyperlane-xyz/utils@31.2.1
  - @hyperlane-xyz/deploy-sdk@4.3.4
  - @hyperlane-xyz/core@11.3.1
  - @hyperlane-xyz/provider-sdk@4.3.4
  - @hyperlane-xyz/tron-sdk@22.1.14

## 31.2.0

### Minor Changes

- 35fb5c8: Shared scale conversion helpers were exported, and WarpCore preserved legacy collateral checks for mixed-decimal routes when scale metadata is missing.

### Patch Changes

- @hyperlane-xyz/aleo-sdk@31.2.0
- @hyperlane-xyz/starknet-core@31.2.0
- @hyperlane-xyz/cosmos-sdk@31.2.0
- @hyperlane-xyz/radix-sdk@31.2.0
- @hyperlane-xyz/utils@31.2.0
- @hyperlane-xyz/deploy-sdk@4.3.3
- @hyperlane-xyz/core@11.3.1
- @hyperlane-xyz/provider-sdk@4.3.3
- @hyperlane-xyz/tron-sdk@22.1.13

## 31.1.0

### Minor Changes

- c8fe242: Added request retries when fetching contract verification status from etherscan like apis to avoid having an incorrect status due to rate limits

### Patch Changes

- 8a082af: Added light subpath exports for SDK provider and warp modules, plus lean widget subpath exports.
- 8a082af: Added runtime entrypoints for non-EVM SDKs and avoided bundling heavy deploy-time modules in UI wallet integrations.
- Updated dependencies [8a082af]
  - @hyperlane-xyz/aleo-sdk@31.1.0
  - @hyperlane-xyz/cosmos-sdk@31.1.0
  - @hyperlane-xyz/radix-sdk@31.1.0
  - @hyperlane-xyz/tron-sdk@22.1.12
  - @hyperlane-xyz/deploy-sdk@4.3.2
  - @hyperlane-xyz/starknet-core@31.1.0
  - @hyperlane-xyz/utils@31.1.0
  - @hyperlane-xyz/core@11.3.1
  - @hyperlane-xyz/provider-sdk@4.3.2

## 31.0.1

### Patch Changes

- Updated dependencies [d5168fc]
  - @hyperlane-xyz/utils@31.0.1
  - @hyperlane-xyz/core@11.3.1
  - @hyperlane-xyz/aleo-sdk@31.0.1
  - @hyperlane-xyz/cosmos-sdk@31.0.1
  - @hyperlane-xyz/deploy-sdk@4.3.1
  - @hyperlane-xyz/provider-sdk@4.3.1
  - @hyperlane-xyz/radix-sdk@31.0.1
  - @hyperlane-xyz/tron-sdk@22.1.11
  - @hyperlane-xyz/starknet-core@31.0.1

## 31.0.0

### Major Changes

- 69e6b3f: Warp route checks were unified onto the shared CLI comparison flow, including explicit proxyAdmin address checks and owner override ownership checks. The legacy `HypERC20App` and `HypERC20Checker` SDK exports were removed.

### Minor Changes

- 44626fb: Enabled SVM cross-collateral token deployments in the CLI. Added `crossCollateral` to supported Alt-VM token types, allowing `warp deploy`, `warp combine`, and `warp apply` to work with SVM CC routes. Extracted `computeCrossCollateralRouterUpdates` into provider-sdk for cross-protocol reuse. Fixed CC-only gas preservation for domains transitioning from remote routers.

### Patch Changes

- df33d41: Fixed sealevel fee payer
- 4963b32: Fix HypERC20Checker validation for EVM cross-collateral routes.
- 9003721: Warp check validated scale against configured crossCollateralRouters.
- fc0a1cf: Fixed tx overrides in token deploys
- Updated dependencies [44626fb]
- Updated dependencies [7ad1f9e]
- Updated dependencies [1dac3b0]
  - @hyperlane-xyz/provider-sdk@4.3.0
  - @hyperlane-xyz/core@11.3.1
  - @hyperlane-xyz/tron-sdk@22.1.10
  - @hyperlane-xyz/deploy-sdk@4.3.0
  - @hyperlane-xyz/aleo-sdk@31.0.0
  - @hyperlane-xyz/cosmos-sdk@31.0.0
  - @hyperlane-xyz/radix-sdk@31.0.0
  - @hyperlane-xyz/starknet-core@31.0.0
  - @hyperlane-xyz/utils@31.0.0

## 30.1.1

### Patch Changes

- 26d682b: Fee quoting client and shared types were moved from @hyperlane-xyz/fee-quoting into @hyperlane-xyz/sdk. The fee-quoting package was marked as private since it is a deployable service, not a published library.
  - @hyperlane-xyz/aleo-sdk@30.1.1
  - @hyperlane-xyz/starknet-core@30.1.1
  - @hyperlane-xyz/cosmos-sdk@30.1.1
  - @hyperlane-xyz/radix-sdk@30.1.1
  - @hyperlane-xyz/utils@30.1.1
  - @hyperlane-xyz/deploy-sdk@4.2.5
  - @hyperlane-xyz/core@11.3.0
  - @hyperlane-xyz/provider-sdk@4.2.5
  - @hyperlane-xyz/tron-sdk@22.1.9

## 30.1.0

### Minor Changes

- 71f0ca4: Added standalone `setMaxFeePpm` update path for CCTP V2 warp routes in `EvmWarpModule.update()`, so fee changes are applied even without a contract version upgrade.
- 6f8c503: QuotedCalls.quoteExecute was added for fee discovery via eth_call, returning per-command Quote[][] arrays. The SDK gained a QuotedCalls client with codec, builder, and WarpCore integration for atomic quoted transfers.
- 5eae48e: Added `SealevelHypCrossCollateralAdapter` for Sealevel cross-collateral warp token transfers. The adapter supports both same-chain (local CPI) and cross-chain (mailbox dispatch) paths, with account discovery via `HandleLocalAccountMetas` simulation. WarpCore CC transfer flow was made protocol-agnostic by replacing EVM-specific casts with an `isHypCrossCollateralAdapter` type guard. Added `SealevelHypCrossCollateral` token standard and wired it into the Token factory.

### Patch Changes

- 4c4462f: CrossCollateral contracts and tests were moved into the core Solidity package under `contracts/token` and `test/token`, and SDK imports were updated to use `@hyperlane-xyz/core` factories instead of `@hyperlane-xyz/multicollateral`.
- 9061916: CrossCollateralRoutingFee exposed an explicit feeType in the core contract interface.
- 2057d1a: CrossCollateralRoutingFee reader and update flows were fixed to preserve token context, support direct SDK updates, and encode CCRF fee-contract mutations correctly.
- e1f35a7: The offchain fee quoting service and client were added, with CLI integration for quoted transfers and SDK export of DEFAULT_ROUTER_KEY.
- b691b87: A deposit-address token bridge adapter was added in core, and the SDK deployer, reader, and config types were updated to support `collateralDepositAddress` routes.
- 57e46b1: The TokenBridgeOft contract, LayerZero IOFT interface, and Forge tests were moved into the core Solidity package. The SDK was updated to resolve TokenBridgeOft factories from `@hyperlane-xyz/core`, and the deprecated `@hyperlane-xyz/multicollateral` package was removed.
- Updated dependencies [9ac480a]
- Updated dependencies [9eefa2d]
- Updated dependencies [4c4462f]
- Updated dependencies [696da11]
- Updated dependencies [46dda6c]
- Updated dependencies [ac1acbb]
- Updated dependencies [d38fad1]
- Updated dependencies [cfed1d2]
- Updated dependencies [9061916]
- Updated dependencies [d41d088]
- Updated dependencies [b691b87]
- Updated dependencies [7018cc6]
- Updated dependencies [ef4399b]
- Updated dependencies [3fef31c]
- Updated dependencies [d98726f]
- Updated dependencies [40356c6]
- Updated dependencies [6f8c503]
- Updated dependencies [f2749a6]
- Updated dependencies [6bd4fd1]
- Updated dependencies [57e46b1]
- Updated dependencies [993de2b]
- Updated dependencies [b5f897c]
- Updated dependencies [9515191]
  - @hyperlane-xyz/core@11.3.0
  - @hyperlane-xyz/tron-sdk@22.1.8
  - @hyperlane-xyz/deploy-sdk@4.2.4
  - @hyperlane-xyz/aleo-sdk@30.1.0
  - @hyperlane-xyz/starknet-core@30.1.0
  - @hyperlane-xyz/cosmos-sdk@30.1.0
  - @hyperlane-xyz/radix-sdk@30.1.0
  - @hyperlane-xyz/utils@30.1.0
  - @hyperlane-xyz/provider-sdk@4.2.4

## 30.0.0

### Minor Changes

- d0dbf1a: PostCallsSchema is now a backwards-compatible union accepting either `destinationDomain` + `owner` (new ICA derivation path) or `commitmentDispatchTx` (legacy dispatch tx path). Added `isPostCallsIca()` type guard, `PostCallsIcaType`, `PostCallsLegacyType` exports, and `commitmentFromRevealMessage()` helper. Tightened schema validation to use ZHash for `owner`, `salt`, `ismOverride`, and `commitmentDispatchTx` fields.

### Patch Changes

- e1ed158: User-specified remoteRouters and destinationGas in warp deploy configs were ignored during router enrollment when the remote chains were not part of the deployment. enrollCrossChainRouters now merges user-specified entries with auto-discovered routers from deployed contracts.
- 95c2891: Routing fee config derivation skips non-EVM domains unknown to MultiProvider instead of throwing.
- Updated dependencies [ac297da]
- Updated dependencies [77db719]
- Updated dependencies [37255ba]
- Updated dependencies [7646819]
  - @hyperlane-xyz/core@11.2.0
  - @hyperlane-xyz/deploy-sdk@4.2.3
  - @hyperlane-xyz/provider-sdk@4.2.3
  - @hyperlane-xyz/utils@30.0.0
  - @hyperlane-xyz/multicollateral@1.0.2
  - @hyperlane-xyz/tron-sdk@22.1.7
  - @hyperlane-xyz/aleo-sdk@30.0.0
  - @hyperlane-xyz/cosmos-sdk@30.0.0
  - @hyperlane-xyz/radix-sdk@30.0.0
  - @hyperlane-xyz/starknet-core@30.0.0

## 29.1.0

### Minor Changes

- a8192d7: Added TronScan ExplorerFamily
- a891402: Added M0PortalAdapter for M0 Portal token transfers

### Patch Changes

- @hyperlane-xyz/aleo-sdk@29.1.0
- @hyperlane-xyz/starknet-core@29.1.0
- @hyperlane-xyz/cosmos-sdk@29.1.0
- @hyperlane-xyz/radix-sdk@29.1.0
- @hyperlane-xyz/utils@29.1.0
- @hyperlane-xyz/deploy-sdk@4.2.2
- @hyperlane-xyz/core@11.1.0
- @hyperlane-xyz/provider-sdk@4.2.2
- @hyperlane-xyz/tron-sdk@22.1.6

## 29.0.1

### Patch Changes

- 96508ed: Added support for scale-down convention in verifyScale, accepting both scale-up and scale-down routes for cross-decimal configurations. Fixed verifyScale to reject mismatched scales when decimals are uniform across chains. Added positivity constraint to bigint scale schema fields. Improved decimals assertion to use nullish check instead of truthiness.
  - @hyperlane-xyz/aleo-sdk@29.0.1
  - @hyperlane-xyz/starknet-core@29.0.1
  - @hyperlane-xyz/cosmos-sdk@29.0.1
  - @hyperlane-xyz/radix-sdk@29.0.1
  - @hyperlane-xyz/utils@29.0.1
  - @hyperlane-xyz/deploy-sdk@4.2.1
  - @hyperlane-xyz/core@11.1.0
  - @hyperlane-xyz/provider-sdk@4.2.1
  - @hyperlane-xyz/tron-sdk@22.1.5

## 29.0.0

### Major Changes

- cc6d57b: The bps type was changed from bigint to number throughout the LinearFee fee system to support fractional basis points (e.g., 1.5 bps).

  Breaking changes:
  - `convertToBps()` return type changed from `bigint` to `number`
  - `convertFromBps()` parameter type changed from `bigint` to `number`
  - `LinearFeeConfig.bps` and `LinearFeeInputConfig.bps` types changed from `bigint` to `number`
  - `ZBps` schema no longer accepts `bigint` input — callers using `bps: 5n` must change to `bps: 5`
  - `TokenFeeConfigSchema` and `LinearFeeConfigSchema` bps field type changed from `bigint` to `number`

### Patch Changes

- 084c6b6: The TypeScript packages were updated to support TypeScript 6.0 and to make ambient type loading explicit so the future TypeScript 7.0 upgrade is smoother.
- Updated dependencies [3c6b1ad]
- Updated dependencies [09d6760]
- Updated dependencies [084c6b6]
  - @hyperlane-xyz/tron-sdk@22.1.4
  - @hyperlane-xyz/utils@29.0.0
  - @hyperlane-xyz/deploy-sdk@4.2.0
  - @hyperlane-xyz/aleo-sdk@29.0.0
  - @hyperlane-xyz/cosmos-sdk@29.0.0
  - @hyperlane-xyz/provider-sdk@4.2.0
  - @hyperlane-xyz/radix-sdk@29.0.0
  - @hyperlane-xyz/core@11.1.0
  - @hyperlane-xyz/starknet-core@29.0.0

## 28.1.0

### Minor Changes

- 6c715a7: Added support for MinimalInterchainAccountRouter deployment and detection.

### Patch Changes

- 2e622e8: `isEVMLike()` replaced direct `ProtocolType.Ethereum` comparisons in `HyperlaneCore`, `RouterApps`, and `HyperlaneAppChecker` so Tron chains are correctly included in router configs, address lookups, and deploy checks.
- e93a4c8: Fixed Tron EthersV5 provider to use TronJsonRpcProvider (which appends `/jsonrpc` to the RPC URL) instead of HyperlaneSmartProvider, preventing 302 redirect failures on Tron nodes.
- Updated dependencies [5caac66]
- Updated dependencies [6c715a7]
- Updated dependencies [2e622e8]
  - @hyperlane-xyz/provider-sdk@4.1.0
  - @hyperlane-xyz/radix-sdk@28.1.0
  - @hyperlane-xyz/cosmos-sdk@28.1.0
  - @hyperlane-xyz/aleo-sdk@28.1.0
  - @hyperlane-xyz/core@11.1.0
  - @hyperlane-xyz/tron-sdk@22.1.3
  - @hyperlane-xyz/deploy-sdk@4.1.0
  - @hyperlane-xyz/multicollateral@1.0.1
  - @hyperlane-xyz/starknet-core@28.1.0
  - @hyperlane-xyz/utils@28.1.0

## 28.0.0

### Major Changes

- b9c6844: MultiCollateral contracts and SDK/CLI terminology were renamed to CrossCollateral.

  The Solidity ABI was updated with renamed contracts, interfaces, router enrollment methods, domain/route getters, fee-quote method, events, and revert prefixes.

  The SDK token type was migrated to `crossCollateral`.

  Reader compatibility for legacy deployed contracts was not retained; readers now require the renamed CrossCollateral ABI methods.

### Patch Changes

- 5a5d172: Added utilities for filtering warp routes by chains: `getChainsFromWarpCoreConfig`, `warpCoreConfigMatchesChains`, and `filterWarpCoreConfigMapByChains`. These enabled CLI commands with origin/destination to auto-resolve warp routes when chains uniquely identify a route.
- a4a74d8: TokenBridgeOft was refactored to remove TokenRouter inheritance, implementing ITokenBridge directly with OwnableUpgradeable. The contract no longer requires a mailbox, remote router enrollment, or destination gas configuration. Fee recipient support was removed and OFT fee quotes were consolidated into a single token quote entry. SDK deployer, warp route reader, and warp module were updated to handle OFT configs separately from Router-based configs.
- Updated dependencies [26d08de]
- Updated dependencies [83767b9]
- Updated dependencies [228ed9f]
- Updated dependencies [b9c6844]
- Updated dependencies [a6b7bf3]
- Updated dependencies [a6b7bf3]
- Updated dependencies [a4a74d8]
  - @hyperlane-xyz/aleo-sdk@28.0.0
  - @hyperlane-xyz/deploy-sdk@4.0.0
  - @hyperlane-xyz/provider-sdk@4.0.0
  - @hyperlane-xyz/cosmos-sdk@28.0.0
  - @hyperlane-xyz/multicollateral@1.0.0
  - @hyperlane-xyz/core@11.0.3
  - @hyperlane-xyz/radix-sdk@28.0.0
  - @hyperlane-xyz/tron-sdk@22.1.2
  - @hyperlane-xyz/starknet-core@28.0.0
  - @hyperlane-xyz/utils@28.0.0

## 27.1.0

### Minor Changes

- a1f9e41: Added Safe contract overrides for igra chain (chain ID 38833).
- 7af7728: Added optional `warpRouteId` field to TokenConfigSchema for disambiguating tokens that share the same addressOrDenom on the same chain (e.g. M0 Portal tokens). When present, WarpCore.FromConfig uses it during connection resolution to ensure tokens connect only within their own warp route.

### Patch Changes

- de5f6b5: Fixed fetchScale version gate to compare against the contract version where scaling was first introduced (6.0.0) instead of the fraction scaling version (11.0.0), preventing failed scale() reads on pre-scaling contracts.
- Updated dependencies [b892e61]
- Updated dependencies [b892e61]
- Updated dependencies [b892e61]
- Updated dependencies [b892e61]
- Updated dependencies [abdbbf5]
- Updated dependencies [b892e61]
  - @hyperlane-xyz/provider-sdk@3.1.0
  - @hyperlane-xyz/deploy-sdk@3.1.0
  - @hyperlane-xyz/radix-sdk@27.1.0
  - @hyperlane-xyz/utils@27.1.0
  - @hyperlane-xyz/aleo-sdk@27.1.0
  - @hyperlane-xyz/cosmos-sdk@27.1.0
  - @hyperlane-xyz/tron-sdk@22.1.1
  - @hyperlane-xyz/core@11.0.2
  - @hyperlane-xyz/starknet-core@27.1.0

## 27.0.0

### Minor Changes

- b05e242: An `extraSigners` field was added to `SolanaWeb3Transaction` and `TransferRemoteParams` to properly thread Sealevel keypairs through the typed transaction pipeline. WarpCore now generates and passes a `Keypair` for SolanaWeb3 transfers, and `SealevelHypTokenAdapter` consumes it instead of generating its own. `KeypairSvmTransactionSigner.signTransaction` was changed to use `partialSign` to preserve extra signer signatures across blockhash resubmits.

### Patch Changes

- f2620a1: Defensive null guards were added to RPC log field parsing, EvmEventLogsReader, and xerc20 receipt handling. fork.sh was hardened with variable quoting, stale anvil cleanup, and IGP-only --asDeployer. CLI e2e setup was updated with metadata-driven Tron config and private key normalization. Pre-existing lint warnings were fixed.
- f7ebf6c: `quoteTransferRemoteTo` was fixed to work without a default `Router._routers` enrollment by adding a target-router-aware gas quote helper. `GasRouter._setDestinationGas` was made virtual and overridden in CrossCollateralRouter to accept MC-enrolled-only domains, keeping the existing `setDestinationGas` function selector working for all domain types. Authorization checks were deduplicated into `_requireAuthorizedRouter`. SDK EvmWarpRouteReader was updated to include MC-enrolled domains when reading destination gas.
- 8a6f742: MultiProvider was updated to cache connected signers for stable instance identity and route setProviders() through setProvider() for consistent signer reconnection. ISM factory now simulates deploy address via eth_call when getAddress() returns incorrect results. Defensive null assertions were added across MultiProvider methods. HyperlaneCore onDispatch errors are now caught and logged separately.
- aee625c: SmartProvider was updated to skip retry and stagger fanout for SendTransaction to prevent nonce errors from duplicate submissions. SendTransaction now breaks out of the provider fallback loop on any error. GetGasPrice and GetTransactionCount were excluded from etherscan routing.
- f38db60: Public MultiCollateral SDK APIs were renamed to CrossCollateral equivalents (for example `EvmMultiCollateralAdapter` → `EvmCrossCollateralAdapter` and related module/reader exports). Consumers should update import names accordingly.
- Updated dependencies [4a816e3]
- Updated dependencies [f7ebf6c]
- Updated dependencies [22cb5cb]
  - @hyperlane-xyz/tron-sdk@22.1.0
  - @hyperlane-xyz/multicollateral@0.2.0
  - @hyperlane-xyz/core@11.0.2
  - @hyperlane-xyz/deploy-sdk@3.0.1
  - @hyperlane-xyz/aleo-sdk@27.0.0
  - @hyperlane-xyz/starknet-core@27.0.0
  - @hyperlane-xyz/cosmos-sdk@27.0.0
  - @hyperlane-xyz/radix-sdk@27.0.0
  - @hyperlane-xyz/utils@27.0.0
  - @hyperlane-xyz/provider-sdk@3.0.1

## 26.0.0

### Major Changes

- 1d116d8: Added Tron ProtocolType & deprecated Tron TechnicalStack. Add support for TronLink wallet in the widgets.

### Minor Changes

- 43255a9: CrossCollateralRouter warp route support was added across the SDK, CLI, and warp monitor.

  SDK: WarpCore gained `transferRemoteTo` flows for crossCollateral tokens, including fee quoting, ERC-20 approval, and destination token resolution. EvmWarpModule now handles CrossCollateral router enrollment/unenrollment with canonical router ID normalization. EvmWarpRouteReader derives crossCollateral token config including on-chain scale. A new `EvmCrossCollateralAdapter` provides quote, approve, and transfer operations.

  CLI: `warp deploy` and `warp extend` support crossCollateral token types. A new `warp combine` command merges independent warp route configs into a single crossCollateral route. `warp send` and `warp check` work with crossCollateral routes.

  Warp monitor: Pending-transfer and inventory metrics were added for crossCollateral routes, with projected deficit scoped to collateralized routes only.

- 763a264: An optional `options` parameter was added to `sendAndConfirmTransaction()` on `IMultiProtocolSigner`, reusing `SendTransactionOptions` from `MultiProvider`. The EVM adapter passes options (including `waitConfirmations`) directly through to `MultiProvider.sendTransaction()`. Other protocol adapters accept but ignore the parameter. This is a non-breaking change.

### Patch Changes

- Updated dependencies [06aacac]
- Updated dependencies [1d116d8]
  - @hyperlane-xyz/utils@26.0.0
  - @hyperlane-xyz/provider-sdk@3.0.0
  - @hyperlane-xyz/tron-sdk@22.0.0
  - @hyperlane-xyz/core@11.0.1
  - @hyperlane-xyz/aleo-sdk@26.0.0
  - @hyperlane-xyz/cosmos-sdk@26.0.0
  - @hyperlane-xyz/deploy-sdk@3.0.0
  - @hyperlane-xyz/radix-sdk@26.0.0
  - @hyperlane-xyz/starknet-core@26.0.0

## 25.5.0

### Minor Changes

- c2304d3: Add EvmHypOwnerCollateral yield route standard to TOKEN_COLLATERALIZED_STANDARDS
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

### Patch Changes

- cd1c28a: The xERC20 lockbox adapter was updated to resolve the wrapped token address directly from the lockbox contract instead of the inherited collateral adapter, fixing `getBridgedSupply()` failures on older lockbox deployments.
- 69b48fa: The PostCallsSchema was tightened to validate `to` and `relayers` fields with ZHash regex, rejecting malicious input (empty strings, URLs, injection payloads) at parse time. A try/catch was added around `normalizeCalls` in `CallCommitmentsService` as defense-in-depth to return 400 instead of crashing the pod.
- 048df98: Corrected validator alias from O-OPS to P-OPS Team in multisig ISM constants.
- Updated dependencies [e197331]
- Updated dependencies [840fb33]
  - @hyperlane-xyz/deploy-sdk@2.0.0
  - @hyperlane-xyz/provider-sdk@2.0.0
  - @hyperlane-xyz/aleo-sdk@25.5.0
  - @hyperlane-xyz/cosmos-sdk@25.5.0
  - @hyperlane-xyz/radix-sdk@25.5.0
  - @hyperlane-xyz/tron-sdk@21.1.5
  - @hyperlane-xyz/starknet-core@25.5.0
  - @hyperlane-xyz/utils@25.5.0
  - @hyperlane-xyz/core@11.0.1

## 25.4.1

### Patch Changes

- 5a7efbb: Fixed `getHypAdapter` to handle `EvmNative` tokens with warp connections by returning `EvmHypNativeAdapter`, enabling cross-chain transfers for mint/burn native gas tokens. Also fixed gas estimation in `WarpCore.getLocalTransferFee` to use a decimal-aware amount that survives on-chain truncation between chains with different decimals.
  - @hyperlane-xyz/aleo-sdk@25.4.1
  - @hyperlane-xyz/starknet-core@25.4.1
  - @hyperlane-xyz/cosmos-sdk@25.4.1
  - @hyperlane-xyz/radix-sdk@25.4.1
  - @hyperlane-xyz/utils@25.4.1
  - @hyperlane-xyz/deploy-sdk@1.4.1
  - @hyperlane-xyz/provider-sdk@1.4.1
  - @hyperlane-xyz/tron-sdk@21.1.4
  - @hyperlane-xyz/core@11.0.1

## 25.4.0

### Minor Changes

- d4a5026: SDK handles both old (`maxFeeBps()`) and new (`maxFeePpm()`) contract interfaces via version-gated calls.
- 934d857: SDK converts bps config to ppm for deployment and ppm back to bps when reading.
- 942bbfb: SDK support for `approveFeeTokenForHook`:
  - Added `feeTokenApprovals` config field to `IcaRouterConfigSchema` for specifying fee token approvals at deploy time
  - `InterchainAccountDeployer` now calls `approveFeeTokenForHook` for each configured approval after deployment
  - `EvmIcaModule.update()` generates approval transactions for any missing fee token approvals

- a3f7fd3: SDK integration for IncrementalDomainRoutingIsm: factory support, reader implementation, and proper delta handling in routingModuleDelta.

### Patch Changes

- 1f3a0e6: Added retry with exponential backoff in EvmEventLogsReader before falling back to paginated RPC, and cached deployment block lookups to avoid redundant explorer/RPC calls.
- 2a6bd61: Added RadixHypCollateral, StarknetHypCollateral, and StarknetHypNative to TOKEN_COLLATERALIZED_STANDARDS, fixing missing collateral value metrics for Radix and Starknet warp routes.
- Updated dependencies [1f021bf]
- Updated dependencies [1f021bf]
- Updated dependencies [027eeac]
- Updated dependencies [1f021bf]
  - @hyperlane-xyz/aleo-sdk@25.4.0
  - @hyperlane-xyz/utils@25.4.0
  - @hyperlane-xyz/cosmos-sdk@25.4.0
  - @hyperlane-xyz/core@11.0.1
  - @hyperlane-xyz/provider-sdk@1.4.0
  - @hyperlane-xyz/radix-sdk@25.4.0
  - @hyperlane-xyz/deploy-sdk@1.4.0
  - @hyperlane-xyz/tron-sdk@21.1.3
  - @hyperlane-xyz/starknet-core@25.4.0

## 25.3.2

### Patch Changes

- Updated dependencies [521d42b]
  - @hyperlane-xyz/core@10.2.0
  - @hyperlane-xyz/tron-sdk@21.1.2
  - @hyperlane-xyz/deploy-sdk@1.3.6
  - @hyperlane-xyz/aleo-sdk@25.3.2
  - @hyperlane-xyz/starknet-core@25.3.2
  - @hyperlane-xyz/cosmos-sdk@25.3.2
  - @hyperlane-xyz/radix-sdk@25.3.2
  - @hyperlane-xyz/utils@25.3.2
  - @hyperlane-xyz/provider-sdk@1.3.6

## 25.3.1

### Patch Changes

- Updated dependencies [7636bb4]
  - @hyperlane-xyz/tron-sdk@21.1.1
  - @hyperlane-xyz/deploy-sdk@1.3.5
  - @hyperlane-xyz/aleo-sdk@25.3.1
  - @hyperlane-xyz/starknet-core@25.3.1
  - @hyperlane-xyz/cosmos-sdk@25.3.1
  - @hyperlane-xyz/radix-sdk@25.3.1
  - @hyperlane-xyz/utils@25.3.1
  - @hyperlane-xyz/provider-sdk@1.3.5
  - @hyperlane-xyz/core@10.1.5

## 25.3.0

### Minor Changes

- aea767c: Tron Virtual Machine (TVM) support added to the Hyperlane SDK. The new `@hyperlane-xyz/tron-sdk` package provides `TronJsonRpcProvider`, `TronWallet`, and `TronContractFactory` for interacting with Tron chains. The SDK deployers now automatically use Tron-compiled factories for Create2-affected contracts (ISM/hook factories, ICA router) when deploying to Tron chains.

### Patch Changes

- Updated dependencies [aea767c]
  - @hyperlane-xyz/tron-sdk@21.1.0
  - @hyperlane-xyz/deploy-sdk@1.3.4
  - @hyperlane-xyz/aleo-sdk@25.3.0
  - @hyperlane-xyz/starknet-core@25.3.0
  - @hyperlane-xyz/cosmos-sdk@25.3.0
  - @hyperlane-xyz/radix-sdk@25.3.0
  - @hyperlane-xyz/utils@25.3.0
  - @hyperlane-xyz/provider-sdk@1.3.4
  - @hyperlane-xyz/core@10.1.5

## 25.2.0

### Minor Changes

- 18ec479: Allow custom_rpc_header to be set for starknet chains
- 795d93e: Include gasCurrencyCoinGeckoId to coinGeckoId field created by Token.FromChainMetadataNativeToken

### Patch Changes

- 215dff0: Exported `onChainTypeToTokenFeeTypeMap` and `OnchainTokenFeeType` from SDK to support fee contract transaction reading in GovernTransactionReader.
- d2f75a1: Added retry logic for Safe Transaction Service API calls to handle 429 rate limits during multi-chain operations. Fixed signer passthrough in EV5GnosisSafeTxSubmitter.create(). Extracted shared Safe init logic to reduce duplication between EV5GnosisSafeTxSubmitter and EV5GnosisSafeTxBuilder.
- e143956: Added a 30-second minimum floor to the dynamic confirmation timeout in `MultiProvider.handleTx`, preventing unreasonably short timeouts on fast L2 chains with very small `estimateBlockTime` values.
- c61d612: Added anvil RPC helper functions (setBalance, setStorageAt, mine, increaseTime, snapshot, revertToSnapshot, impersonateAccounts) for use in E2E test harnesses.
- c2affe2: Added timeout protection to MultiProvider.handleTx() for numeric block confirmation waits. The existing timeoutMs option now applies to both numeric and block-tag confirmation paths, with a default of 5 minutes. This prevents indefinite hangs when ethers.js response.wait() fails to resolve.
- Updated dependencies [360db52]
- Updated dependencies [6091a31]
- Updated dependencies [ccd638d]
  - @hyperlane-xyz/utils@25.2.0
  - @hyperlane-xyz/aleo-sdk@25.2.0
  - @hyperlane-xyz/core@10.1.5
  - @hyperlane-xyz/cosmos-sdk@25.2.0
  - @hyperlane-xyz/deploy-sdk@1.3.3
  - @hyperlane-xyz/provider-sdk@1.3.3
  - @hyperlane-xyz/radix-sdk@25.2.0
  - @hyperlane-xyz/starknet-core@25.2.0

## 25.1.0

### Patch Changes

- b930534: Added oxlint as a fast first-pass linter and converted imports to type-only where appropriate to resolve import cycle warnings.
- a18d0e6: Fixed nonce collision in EvmTokenFeeModule by deploying sub-fee contracts sequentially instead of in parallel.
- Updated dependencies [b930534]
- Updated dependencies [cbd400c]
  - @hyperlane-xyz/utils@25.1.0
  - @hyperlane-xyz/radix-sdk@25.1.0
  - @hyperlane-xyz/core@10.1.5
  - @hyperlane-xyz/aleo-sdk@25.1.0
  - @hyperlane-xyz/cosmos-sdk@25.1.0
  - @hyperlane-xyz/deploy-sdk@1.3.2
  - @hyperlane-xyz/provider-sdk@1.3.2
  - @hyperlane-xyz/starknet-core@25.1.0

## 25.0.0

### Major Changes

- aaabbad: Added EvmXERC20Reader and EvmXERC20Module for XERC20 limit and bridge management following HyperlaneModule pattern. Supported both Standard and Velodrome XERC20 types with on-chain bridge enumeration and drift detection.

  BREAKING CHANGE: `deriveXERC20TokenType` signature changed from `(provider, address)` to `(multiProvider, chain, address)` to use SDK's `isContractAddress` utility.

### Patch Changes

- 52ce778: A `LazyAsync` helper was added to `@hyperlane-xyz/utils` for safe, deduplicated async initialization. It replaces the scattered pattern of `if (!cached) { cached = await init(); } return cached` with an approach that deduplicates concurrent callers, clears state on errors to allow retries, and supports reset capability. Consumer packages were migrated to use this utility.
- Updated dependencies [52ce778]
  - @hyperlane-xyz/utils@25.0.0
  - @hyperlane-xyz/cosmos-sdk@25.0.0
  - @hyperlane-xyz/core@10.1.5
  - @hyperlane-xyz/aleo-sdk@25.0.0
  - @hyperlane-xyz/deploy-sdk@1.3.1
  - @hyperlane-xyz/provider-sdk@1.3.1
  - @hyperlane-xyz/radix-sdk@25.0.0
  - @hyperlane-xyz/starknet-core@25.0.0

## 24.0.0

### Major Changes

- d0b8c24: Renamed EvmERC20WarpModule to EvmWarpModule.
  Renamed EvmERC20WarpRouteReader to EvmWarpRouteReader.
- 4de5071: **BREAKING**: `MetadataBuilder.build()` now returns `MetadataBuildResult` instead of `string`. Access `.metadata` on the result to get the encoded bytes.

  Added real-time validator signature status to MetadataBuilder. The builder now returns detailed information about which validators have signed a message, their checkpoint indices, and actual signatures. New exports: `ValidatorInfo`, `MetadataBuildResult`, `DerivedHookConfig`, and helper functions `isMetadataBuildable()`, `getSignedValidatorCount()`, `isQuorumMet()`.

  Performance optimizations:
  - EvmIsmReader routing ISM derivation reduced from ~5.7s to ~724ms via messageContext short-circuit
  - EvmHookReader RPC calls parallelized across all derivation methods
  - SmartProvider retry logic fixed to correctly identify permanent errors

### Minor Changes

- 9dc71fe: Added forward-compatible enum validation to prevent SDK failures when the registry contains new enum values. Added `Unknown` variants to `ProtocolType`, `TokenType`, `IsmType`, `HookType`, `ExplorerFamily`, and `ChainTechnicalStack` enums. Exported `KnownProtocolType` and `DeployableTokenType` for type-safe mappings.

### Patch Changes

- 57461b2: The arrow wrapper in fetchWithTimeout was replaced with a bound method to prevent closure from capturing surrounding scope and keeping large objects alive for the lifetime of the AbortSignal timeout. Removed duplicate dead code from SDK.
- 50868ce: Fixed HypNative token checker failing in CI environments by passing `from` address as the third parameter to `estimateGas` instead of inside the transaction object.
- b05e9f8: Fixed Mailbox instruction Borsh schema to use u8 discriminator (matching Rust's Borsh enum serialization) instead of u32.
- f44c2b4: Fixed warp check false positives for allowedRebalancingBridges when addresses are the same but in different order.
- Updated dependencies [9c52a94]
- Updated dependencies [57461b2]
- Updated dependencies [d580bb6]
- Updated dependencies [b1b941e]
- Updated dependencies [9dc71fe]
- Updated dependencies [bde05e9]
  - @hyperlane-xyz/deploy-sdk@1.3.0
  - @hyperlane-xyz/utils@24.0.0
  - @hyperlane-xyz/aleo-sdk@24.0.0
  - @hyperlane-xyz/provider-sdk@1.3.0
  - @hyperlane-xyz/core@10.1.5
  - @hyperlane-xyz/cosmos-sdk@24.0.0
  - @hyperlane-xyz/radix-sdk@24.0.0
  - @hyperlane-xyz/starknet-core@24.0.0

## 23.0.0

### Major Changes

- 80f3635: feat: aleo nexus ui support

### Minor Changes

- d1d90d2: Extracted shared gas estimation utilities: `estimateHandleGasForRecipient()` for `handle()` calls and `estimateCallGas()` for individual contract calls. Added `HyperlaneCore.estimateHandleGas()` accepting minimal params. Refactored `InterchainAccount.estimateIcaHandleGas()` to use shared utilities.
- 7c22cff: Added optional `blockTag` parameter to `getBridgedSupply()` method in `IHypTokenAdapter` interface and all EVM adapter implementations. This allows querying bridged supply at a specific block height or using block parameter tags (finalized, safe, latest, etc.).
- 52fd0f8: Added `estimateIcaHandleGas()` public method to estimate destination gas for ICA calls. `getCallRemote()` now extracts gasLimit from hookMetadata for accurate IGP quoting with the `quoteGasPayment(uint32,uint256)` overload. Fixed `hookMetadata` type from `BigNumber` to `string` in `GetCallRemoteSettings`.
- 6ddef74: Fix warp check for Aleo.
- 9aa93f4: Added optional `waitConfirmations` parameter to `sendTransaction()` and `handleTx()` methods in MultiProvider, which allowed callers to specify a custom number of confirmations or a block tag like "finalized" or "safe" to wait for before returning. Added `waitForBlockTag()` helper method that polled until the tagged block number reached the transaction's block number. Exported new `SendTransactionOptions` interface from SDK.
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

### Patch Changes

- 52fd0f8: Fixed `getCallRemote` in InterchainAccount to query ISM using origin domain instead of destination domain. The `isms` mapping is indexed by origin (where messages come FROM), not destination.
- 576cd95: Updated `proxyAdminUpdateTxs()` to respect `ownerOverrides.proxyAdmin` when determining the expected proxyAdmin owner. The priority is now: `ownerOverrides.proxyAdmin` > `proxyAdmin.owner` > `owner`.
- a5d6cae: Fixed legacy ICA router support in InterchainAccount: use routerOverride for gas estimation and ISM lookup, and query mailbox directly for accurate quotes on legacy routers that don't support hookMetadata.
- Updated dependencies [c8f6f6c]
- Updated dependencies [0b8c4ea]
- Updated dependencies [52fd0f8]
- Updated dependencies [a10cfc8]
- Updated dependencies [80f3635]
  - @hyperlane-xyz/aleo-sdk@23.0.0
  - @hyperlane-xyz/provider-sdk@1.2.1
  - @hyperlane-xyz/deploy-sdk@1.2.1
  - @hyperlane-xyz/utils@23.0.0
  - @hyperlane-xyz/cosmos-sdk@23.0.0
  - @hyperlane-xyz/radix-sdk@23.0.0
  - @hyperlane-xyz/core@10.1.5
  - @hyperlane-xyz/starknet-core@23.0.0

## 22.0.0

### Minor Changes

- 4c58992: Added `custom_rpc_header` query parameter support to SmartProvider, matching Rust agent behavior from PR #5379. This enables reusing the same authenticated RPC URLs across both TypeScript and Rust tooling. Header values are redacted in stored config for logging safety while real values are passed to ethers for authentication.
- b0e9d48: Introduced artifact-based IsmWriter and migrated existing code to use it instead of AltVMIsmModule.
- 7f31d77: Migrated deploy-sdk to use Hook Artifact API, replacing AltVMHookReader and AltVMHookModule with unified reader/writer pattern. The migration adds deployment context support (mailbox address, nativeTokenDenom) for hook creation, following the same pattern as the ISM artifact migration. Key changes include new factory functions (createHookReader, createHookWriter), config conversion utilities (hookConfigToArtifact, shouldDeployNewHook), and removal of deprecated hook module classes.

### Patch Changes

- c6a6d5f: Fix CCTP warp route ISM derivation
- 99948bc: Fixed EvmTokenFeeModule to derive routingDestinations from target config when not explicitly provided. This ensures sub-fee contracts are properly read from on-chain when updating RoutingFee configurations. Also added support for deploying new sub-fee contracts when adding destinations to an existing RoutingFee.
- 99948bc: Fixed warp apply idempotency issue where re-running after partial failure would fail with UNPREDICTABLE_GAS_LIMIT error when ownership had already been transferred. The setFeeRecipient transaction is now only generated when the fee recipient actually needs to change.
- 66ef635: Added `mapAllSettled` helper to @hyperlane-xyz/utils for typed parallel operations with key-based error tracking. Migrated Promise.allSettled patterns across sdk, cli, infra, and rebalancer packages to use the new helper.
- 7a0a9e4: Fix `RoutingFee` deployment when the configured owner differs from the deployer signer, and avoid requiring routing destinations when deriving `RoutingFee` configs during warp deploy.
- Updated dependencies [ade2653]
- Updated dependencies [8b3f8da]
- Updated dependencies [0acaa0e]
- Updated dependencies [7f31d77]
- Updated dependencies [b0e9d48]
- Updated dependencies [b0e9d48]
- Updated dependencies [66ef635]
- Updated dependencies [7f31d77]
- Updated dependencies [3aec1c4]
- Updated dependencies [b892d63]
- Updated dependencies [44fbfd6]
  - @hyperlane-xyz/aleo-sdk@22.0.0
  - @hyperlane-xyz/cosmos-sdk@22.0.0
  - @hyperlane-xyz/deploy-sdk@1.2.0
  - @hyperlane-xyz/utils@22.0.0
  - @hyperlane-xyz/provider-sdk@1.2.0
  - @hyperlane-xyz/radix-sdk@22.0.0
  - @hyperlane-xyz/core@10.1.5
  - @hyperlane-xyz/starknet-core@22.0.0

## 21.1.0

### Patch Changes

- Updated dependencies [db857b5]
- Updated dependencies [57a2053]
- Updated dependencies [57a2053]
- Updated dependencies [9c48ac8]
  - @hyperlane-xyz/cosmos-sdk@21.1.0
  - @hyperlane-xyz/provider-sdk@1.1.0
  - @hyperlane-xyz/aleo-sdk@21.1.0
  - @hyperlane-xyz/deploy-sdk@1.1.0
  - @hyperlane-xyz/radix-sdk@21.1.0
  - @hyperlane-xyz/starknet-core@21.1.0
  - @hyperlane-xyz/utils@21.1.0
  - @hyperlane-xyz/core@10.1.5

## 21.0.0

### Major Changes

- 68310db: feat: aleo cli support

### Minor Changes

- bc8b22f: Moved rebalancer-specific type definitions from `@hyperlane-xyz/sdk` to `@hyperlane-xyz/rebalancer`. Updated CLI and infra imports to use the new location. The rebalancer package is now self-contained and doesn't pollute the SDK with rebalancer-specific types.

### Patch Changes

- c08fa32: Added default multisig ISM validator configs for eni and krown chains. Improved deployer contract verification to gracefully skip when no explorer API is configured instead of failing.
- b6b206d: Fixed CCTP V2 deployer to allow maxFeeBps and minFinalityThreshold to be 0 by using explicit undefined checks instead of falsy checks.
- ed10fc1: Introduced the Artifact API for ISM operations on AltVMs. The new API provides a unified interface for reading and writing ISM configurations across different blockchain protocols. Radix ISM readers and writers fully implemented; Cosmos ISM readers implemented. The generic `IsmReader` in deploy-sdk replaces the legacy `AltVMIsmReader` and supports recursive expansion of routing ISM configurations.
- Updated dependencies [8006faf]
- Updated dependencies [68310db]
- Updated dependencies [239e1a1]
- Updated dependencies [ed10fc1]
- Updated dependencies [0bce4e7]
  - @hyperlane-xyz/aleo-sdk@21.0.0
  - @hyperlane-xyz/deploy-sdk@1.0.0
  - @hyperlane-xyz/provider-sdk@1.0.0
  - @hyperlane-xyz/radix-sdk@21.0.0
  - @hyperlane-xyz/cosmos-sdk@21.0.0
  - @hyperlane-xyz/utils@21.0.0
  - @hyperlane-xyz/core@10.1.4
  - @hyperlane-xyz/starknet-core@21.0.0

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
  - @hyperlane-xyz/cosmos-sdk@20.1.0
  - @hyperlane-xyz/radix-sdk@20.1.0
  - @hyperlane-xyz/provider-sdk@0.7.0
  - @hyperlane-xyz/deploy-sdk@0.7.0
  - @hyperlane-xyz/core@10.1.3
  - @hyperlane-xyz/starknet-core@20.1.0

## 20.0.0

### Major Changes

- a7dc73d: Allow for the 0 chain id

### Patch Changes

- Updated dependencies [b3ebc08]
- Updated dependencies [aeac943]
  - @hyperlane-xyz/utils@20.0.0
  - @hyperlane-xyz/provider-sdk@0.6.0
  - @hyperlane-xyz/core@10.1.2
  - @hyperlane-xyz/cosmos-sdk@20.0.0
  - @hyperlane-xyz/deploy-sdk@0.6.0
  - @hyperlane-xyz/radix-sdk@20.0.0
  - @hyperlane-xyz/starknet-core@20.0.0

## 19.13.0

### Patch Changes

- 3592f258a: Fix StarknetHypCollateralAdapter to use StarknetTokenAdapter for wrappedTokenAdapter instead of synthetic adapter
- Updated dependencies [ae8ef4389]
- Updated dependencies [ae8ef4389]
  - @hyperlane-xyz/radix-sdk@19.13.0
  - @hyperlane-xyz/deploy-sdk@0.5.0
  - @hyperlane-xyz/starknet-core@19.13.0
  - @hyperlane-xyz/cosmos-sdk@19.13.0
  - @hyperlane-xyz/utils@19.13.0
  - @hyperlane-xyz/provider-sdk@0.5.0
  - @hyperlane-xyz/core@10.1.1

## 19.12.0

### Minor Changes

- 38a1165c8: - Update CLI context `altVmSigners` to be a `ChainMap` instead of `AltVMSignerFactory`,
  - Update CLI context `altVmProviders` to be a `ChainMap` instead of `AltVMSignerFactory`.
  - Update all existing getter methods to use `mustTry`, instead of `assert`.
  - Delete `AltVMSupportedProtocols` and `AltVMProviderFactory`.
  - Move functions from `AltVMSignerFactory` to top-level functions.
  - Add `getMinGas` to Aleo, Cosmos and Radix ProtocolProvider.
- af2cd1729: Support reading ReorgEvent object from validator buckets.
- 08cf7eca9: Check for implementation contract for `contractInstance` and fallback to `balanceOf` if `balance_of` does not exist

### Patch Changes

- 618615dc4: Fix SmartProvider to retry on CALL_EXCEPTION errors without revert data. Previously, CALL_EXCEPTION errors would immediately stop provider fallback even when caused by RPC issues rather than actual on-chain reverts. Now, CALL_EXCEPTION errors without revert data (or with empty "0x" data) are treated as transient RPC errors and will trigger fallback to the next provider.
- Updated dependencies [38a1165c8]
- Updated dependencies [08cf7eca9]
- Updated dependencies [77524f734]
- Updated dependencies [af2cd1729]
- Updated dependencies [43b3756d9]
- Updated dependencies [e37100e2e]
  - @hyperlane-xyz/provider-sdk@0.4.0
  - @hyperlane-xyz/cosmos-sdk@19.12.0
  - @hyperlane-xyz/radix-sdk@19.12.0
  - @hyperlane-xyz/utils@19.12.0
  - @hyperlane-xyz/core@10.1.0
  - @hyperlane-xyz/deploy-sdk@0.4.0
  - @hyperlane-xyz/starknet-core@19.12.0

## 19.11.0

### Minor Changes

- 156a37d6e: Fixed the `EV5GnosisSafeTxSubmitter` which failed to create the SAFE transactions due to incorrect typing of the SAFE sdk classes not surfacing incorrect function params when calling `Safe.createTransaction`

### Patch Changes

- 4c29cd341: Fix zkSync ICA compatibility and add storage ISM support in metadata builder
- Updated dependencies [dd6260eea]
- Updated dependencies [dd6260eea]
  - @hyperlane-xyz/provider-sdk@0.3.0
  - @hyperlane-xyz/radix-sdk@19.11.0
  - @hyperlane-xyz/cosmos-sdk@19.11.0
  - @hyperlane-xyz/deploy-sdk@0.3.0
  - @hyperlane-xyz/starknet-core@19.11.0
  - @hyperlane-xyz/utils@19.11.0
  - @hyperlane-xyz/core@10.0.5

## 19.10.0

### Minor Changes

- c2a64e8c5: feat: add setTokenHook to altvm interface
- a97a9939c: Fix core deployment on cosmos chains failing as the ism was not set properly on mailbox creation
- 66bed7126: migrated AltVm modules to provider-sdk and deploy-sdk
- f604423b9: - Remove AltVMProviderFactory to new API in deploy-sdk (loadlProtocolProviders) and Registry singleton.
  - Add `chainId` and `rpcUrls` to `ChainMetadataForAltVM`. Add `CosmosNativeProtocolProvider` and `RadixProtocolProvider` to both cosmos-sdk and radix-sdk, respectively.
  - Add `forWarpRead`, `forCoreRead`, and `forCoreCheck` to signerMiddleware to enable chain resolving for these CLI functions.
  - Add `assert` after some `altVmProvider.get` calls in SDK configUtils.

### Patch Changes

- b2a693ac6: corrected gas overhead values for nativeScaled token type
- c0583af62: Improve CCTP offchain lookup server error handling
- 9770b732c: Fix handling of malformed getStorageAt responses from RPC providers (e.g., Somnia) that return empty hex strings.
- 43ecd628c: updated the ISM schema to allow STORAGE_AGGREGATION type that was already supported
- Updated dependencies [aad2988c9]
- Updated dependencies [c2a64e8c5]
- Updated dependencies [6cfde25d8]
- Updated dependencies [a97a9939c]
- Updated dependencies [a0ba5e2fb]
- Updated dependencies [66bed7126]
- Updated dependencies [29ad1d225]
- Updated dependencies [f604423b9]
  - @hyperlane-xyz/utils@19.10.0
  - @hyperlane-xyz/deploy-sdk@0.2.0
  - @hyperlane-xyz/cosmos-sdk@19.10.0
  - @hyperlane-xyz/radix-sdk@19.10.0
  - @hyperlane-xyz/core@10.0.4
  - @hyperlane-xyz/provider-sdk@0.2.0
  - @hyperlane-xyz/starknet-core@19.10.0

## 19.9.0

### Patch Changes

- 8c027d852: Fixed SmartProvider fallback logic to stop retrying on blockchain errors
- Updated dependencies [8c027d852]
  - @hyperlane-xyz/utils@19.9.0
  - @hyperlane-xyz/core@10.0.3
  - @hyperlane-xyz/cosmos-sdk@19.9.0
  - @hyperlane-xyz/radix-sdk@19.9.0
  - @hyperlane-xyz/starknet-core@19.9.0

## 19.8.0

### Minor Changes

- 500d81246: Add turnkey dependencies and create signers for EVM, SVM.
- 78ff6cd47: add new methods for altvm interface

### Patch Changes

- 4614a503e: Allow both xerc20 and collateral types in xerc20 config validation.
- 00b014a3e: fix sdk regression that prevented warp tokens pre-fee support to be derived when deriving on chain config
- Updated dependencies [2ed21c97d]
- Updated dependencies [78ff6cd47]
- Updated dependencies [3f75ad86d]
  - @hyperlane-xyz/utils@19.8.0
  - @hyperlane-xyz/cosmos-sdk@19.8.0
  - @hyperlane-xyz/radix-sdk@19.8.0
  - @hyperlane-xyz/core@10.0.2
  - @hyperlane-xyz/starknet-core@19.8.0

## 19.7.0

### Minor Changes

- 69ad3473e: Implemented the getMetadata method on native token adapters and fixed the populateTransferTx method for SVM token adapters when the receiver does not have a created associated token account
- 211e245cb: Create EvmHypBaseCollateralAdapter, now EvmHypCollateralAdapter and EvmHypRebaseCollateralAdapter extends from it
- c68722d93: Update fetchPackageVersion() to return 0.0.0 when unknown error is thrown. This error is logged out and is no longer rethrown.

### Patch Changes

- bdfa2047e: Fix CCTP v2 deployer constructor argument encoding
- 343737271: Assert code exists on eth_storageAt requests
- 5c4cef1d4: Fixed a bug where EvmHypCollateralAdapter:getWrappedTokenAddress() would not return the correct address if the route had the old versions. Add fallback for contract.getPackageVersion()
  - @hyperlane-xyz/starknet-core@19.7.0
  - @hyperlane-xyz/cosmos-sdk@19.7.0
  - @hyperlane-xyz/radix-sdk@19.7.0
  - @hyperlane-xyz/utils@19.7.0
  - @hyperlane-xyz/core@10.0.1

## 19.6.0

### Minor Changes

- e67aca4a1: Update type to enforce consistency between fee token addresses and warp route token addresses through schema validation. The main change adds validation logic to ensure tokenFee.token matches config.token for collateral token configurations.
- 419e16910: Add support for deploying and updating the EverclearEthBridge and EverclearTokenBridge contracts
- b259966fe: Add the Fee deploy logic into token deployer to allow warp routes to deploy with a token fee. Update Fee schemas to separate between input and output
- ec406fcbe: Add TokenFee updates to the FeeModule and WarpModule. This enables updating immutable fees (re-deploy), routing sub-fees, and ownership
- 18c32ed2b: Decouple movable collateral and hyp collateral token adapters
- b259966fe: Implement EvmTokenFeeModule and Reader for Linear and Routing Fees. Update Fee Schemas to include both input and output configs.
- 9185b9c5b: Update EvmTokenFeeModule to support native fee deployment by extracting config processing into a static method that handles native tokens, modularizing deployment logic, and adding automatic BPS calculation from fee parameters.

### Patch Changes

- e0c69e255: Implement token fees on FungibleTokenRouter

  Removes `metadata` from return type of internal `TokenRouter._transferFromSender` hook

  To append `metadata` to `TokenMessage`, override the `TokenRouter._beforeDispatch` hook

- Updated dependencies [7a41068f7]
- Updated dependencies [18c32ed2b]
- Updated dependencies [205bcae75]
- Updated dependencies [f8da8cd40]
- Updated dependencies [5b17b0f37]
- Updated dependencies [2c6506735]
- Updated dependencies [1d46a826d]
- Updated dependencies [799751606]
- Updated dependencies [826e83741]
- Updated dependencies [e0c69e255]
- Updated dependencies [737ea2b35]
- Updated dependencies [e0c69e255]
- Updated dependencies [dd16e3df4]
- Updated dependencies [f930794d7]
- Updated dependencies [419e16910]
- Updated dependencies [9a43cdca9]
  - @hyperlane-xyz/core@10.0.0
  - @hyperlane-xyz/utils@19.6.0
  - @hyperlane-xyz/cosmos-sdk@19.6.0
  - @hyperlane-xyz/radix-sdk@19.6.0
  - @hyperlane-xyz/starknet-core@19.6.0

## 19.5.0

### Minor Changes

- 312826d10: - Updated DerivedCoreConfig type to properly type the defaultIsm field with the DerivedIsmConfig type
  - Fixed AltVMIsmModule not transferring ownership to the expected owner in the deploy config after deployment
- bf2c2caa6: Updated the EvmHypCollateralFiatAdapter to not break if the underlying mintable contract does not define a minterAllowance method
- 79a51debe: Update all @safe-global dependencies to latest, to support usage of Safe API Keys. Add gnosisSafeApiKey to chain metadata schema.

### Patch Changes

- Updated dependencies [312826d10]
- Updated dependencies [312826d10]
  - @hyperlane-xyz/utils@19.5.0
  - @hyperlane-xyz/radix-sdk@19.5.0
  - @hyperlane-xyz/core@9.0.17
  - @hyperlane-xyz/cosmos-sdk@19.5.0
  - @hyperlane-xyz/starknet-core@19.5.0

## 19.4.0

### Minor Changes

- 4011a4561: Fix bug that prevented the warp route ism to be set to the 0 address and include logic to update a pausable ism as it was missing
- 8fd3bf78c: Fixed critical schema bug where SealevelIgpData.gas_oracles was incorrectly typed as Map<number, bigint> instead of Map<number, SealevelGasOracle>, preventing proper deserialization of on-chain gas oracle state. Added SealevelRemoteGasData, SealevelGasOracle, and related Borsh schemas to match the Rust implementation. Implemented createSetGasOracleConfigsInstruction() and createSetDestinationGasOverheadsInstruction() methods on the IGP adapters, along with gasOracleMatches() helper with BigInt-safe comparison for detecting configuration drift between expected and actual on-chain values.
- 79f55e09d: Export WarpCoreFeeEstimate
- 5a4e22d34: Introduced new SvmTransactionSigner interface, rewrite SvmMultiprotocolSignerAdapter to leverage this interface. Add more robust tx sending and handling to SvmMultiprotocolSignerAdapter. Implement KeypairSvmTransactionSigner to handle the general PK/keypair-based tx signing.

### Patch Changes

- 5a4e22d34: Bump @solana/web3.js dependency explicitly from ^1.95.4 to ^1.98.4.
- 517bbaa42: Update NON_ZERO_SENDER_ADDRESS to 0xa7ECcdb9Be08178f896c26b7BbD8C3D4E844d9Ba.
- Updated dependencies [5a4e22d34]
  - @hyperlane-xyz/utils@19.4.0
  - @hyperlane-xyz/core@9.0.16
  - @hyperlane-xyz/starknet-core@19.4.0
  - @hyperlane-xyz/cosmos-sdk@19.4.0
  - @hyperlane-xyz/radix-sdk@19.4.0

## 19.3.0

### Minor Changes

- fcdda58a8: Update hardcoded `originTokenAmount` of getLocalTransferFee from 1 to 2 wei.

### Patch Changes

- @hyperlane-xyz/starknet-core@19.3.0
- @hyperlane-xyz/cosmos-sdk@19.3.0
- @hyperlane-xyz/radix-sdk@19.3.0
- @hyperlane-xyz/utils@19.3.0
- @hyperlane-xyz/core@9.0.15

## 19.2.0

### Minor Changes

- f68419605: Update Warp Reader to set `token` to underlying `vault` instead of `wrappedToken` for yield routes. Update Checker to return the vault's `asset` as the collateral token.

### Patch Changes

- @hyperlane-xyz/starknet-core@19.2.0
- @hyperlane-xyz/cosmos-sdk@19.2.0
- @hyperlane-xyz/radix-sdk@19.2.0
- @hyperlane-xyz/utils@19.2.0
- @hyperlane-xyz/core@9.0.14

## 19.1.1

### Patch Changes

- @hyperlane-xyz/starknet-core@19.1.1
- @hyperlane-xyz/cosmos-sdk@19.1.1
- @hyperlane-xyz/radix-sdk@19.1.1
- @hyperlane-xyz/utils@19.1.1
- @hyperlane-xyz/core@9.0.13

## 19.1.0

### Minor Changes

- 554ff1a66: Add M0 PortalLite token adapter support for bridging M tokens
  - Add new TokenStandard.EvmM0PortalLite for M0 Portal integration
  - Implement M0PortalLiteTokenAdapter for handling M0 token transfers
  - Support for M0's transferMLikeToken function to bridge wrapped M tokens (e.g., mUSD)
  - Built-in gas estimation via Portal's quoteTransfer function

### Patch Changes

- @hyperlane-xyz/starknet-core@19.1.0
- @hyperlane-xyz/cosmos-sdk@19.1.0
- @hyperlane-xyz/radix-sdk@19.1.0
- @hyperlane-xyz/utils@19.1.0
- @hyperlane-xyz/core@9.0.12

## 19.0.0

### Major Changes

- e42a0e8e1: feat: radix support for the cli
- 32479e139: feat: implement new AltVM modules and readers

### Minor Changes

- 8eab305bd: chore: add transactionToPrintableJson to altvm interface

### Patch Changes

- 70354d6d9: Restore foreignDeployment field behaviour to allow enrollment of unsupported chains during deployment
- dd4928b1c: chore: refactor altvm warp module and add tests
- Updated dependencies [8eab305bd]
- Updated dependencies [e42a0e8e1]
- Updated dependencies [e42a0e8e1]
- Updated dependencies [32479e139]
- Updated dependencies [32479e139]
  - @hyperlane-xyz/cosmos-sdk@19.0.0
  - @hyperlane-xyz/radix-sdk@19.0.0
  - @hyperlane-xyz/utils@19.0.0
  - @hyperlane-xyz/core@9.0.11
  - @hyperlane-xyz/starknet-core@19.0.0

## 18.3.0

### Minor Changes

- 4974e66a0: export radix core reader
- 30ec5ffbb: Add signer abstraction for different protocol types by defining the IMultiProtocolSigner interface
- b66129ee2: export radix hook reader
- 2c47e1143: Update the `ContractVerifier` class to avoid verification of already verified contracts and to show verification errors in debug logs
- 2b16904f8: Add getBridgedSupply to EvmHypNativeAdapter to return the native token balance as collateral
- 096389aea: Fix a bug in the `EvmIcaTxSubmitter.submit` method which failed when the evm chain id and the hyperlane domain id are different
- e4e6a75a8: export radix hook module
- 6b8419370: export radix ism module
- 94e7116c2: export RadixIsmTypes enum to consumers

### Patch Changes

- 57cf9e953: now token.isFungibleWith() will also check for isHypNative() tokens
- ee7c7ade4: Avoid extra Safe API call when only creating local JSON files for manual upload. When proposing, the Safe UI will automatically update the tx nonce. So we can return 0 and save ourselves from Safe API unreliability.
- Updated dependencies [e5a530e43]
- Updated dependencies [a5728818f]
- Updated dependencies [c41bc3b93]
- Updated dependencies [2c47e1143]
- Updated dependencies [b66129ee2]
- Updated dependencies [6b8419370]
  - @hyperlane-xyz/radix-sdk@18.3.0
  - @hyperlane-xyz/core@9.0.10
  - @hyperlane-xyz/utils@18.3.0
  - @hyperlane-xyz/starknet-core@18.3.0
  - @hyperlane-xyz/cosmos-sdk@18.3.0

## 18.2.0

### Minor Changes

- fed6906e4: Include isHypNative() check to Token and add PROTOCOL_TO_HYP_NATIVE_STANDARD
- ca64e73cd: Update the oXAUT bridge limits for avax, celo, ethereum, worldchain and base config. Export XERC20LimitsTokenConfig.
- dfa9d368c: exposed a `isJsonRpcSubmitterConfig` function to validate submitter configurations and assert the type

### Patch Changes

- Updated dependencies [dfa9d368c]
  - @hyperlane-xyz/cosmos-sdk@18.2.0
  - @hyperlane-xyz/starknet-core@18.2.0
  - @hyperlane-xyz/radix-sdk@18.2.0
  - @hyperlane-xyz/utils@18.2.0
  - @hyperlane-xyz/core@9.0.9

## 18.1.0

### Patch Changes

- 73be9b8d2: Don't use radix-engine-toolkit for frontend application usage.
- Updated dependencies [73be9b8d2]
  - @hyperlane-xyz/radix-sdk@18.1.0
  - @hyperlane-xyz/starknet-core@18.1.0
  - @hyperlane-xyz/cosmos-sdk@18.1.0
  - @hyperlane-xyz/utils@18.1.0
  - @hyperlane-xyz/core@9.0.8

## 18.0.0

### Major Changes

- 552b253b9: deprecated dry-run support in the cli in favour of `hyperlane warp fork` and `hyperlane fork` commands

### Patch Changes

- ba832828f: Made decimals consistency check scale-aware and disallowed partial decimals across chains
- Updated dependencies [cfc0eb2a7]
  - @hyperlane-xyz/utils@18.0.0
  - @hyperlane-xyz/core@9.0.7
  - @hyperlane-xyz/radix-sdk@18.0.0
  - @hyperlane-xyz/starknet-core@18.0.0
  - @hyperlane-xyz/cosmos-sdk@18.0.0

## 17.0.0

### Major Changes

- 8c15edc67: Added Radix Protocol Type

### Minor Changes

- 400c02460: Add fallback logic to the `EvmEventLogsReader` to use the rpc when the block explorer api request fails
- 6583df016: Add the getPendingScheduledOperations and getPendingOperationIds methods on the EvmTimelockReader class and export getTimelockExecutableTransactionFromBatch from sdk

### Patch Changes

- 76a5db49a: Fixed a bug when deriving token metadata from chain was erasing existing fields from deployment config
- 7f542b288: Fix `CosmosModuleTokenAdapter` recipient conversion for populateTransferRemoteTx
- Updated dependencies [8c15edc67]
- Updated dependencies [e0bda316a]
  - @hyperlane-xyz/utils@17.0.0
  - @hyperlane-xyz/core@9.0.6
  - @hyperlane-xyz/starknet-core@17.0.0
  - @hyperlane-xyz/cosmos-sdk@17.0.0

## 16.2.0

### Minor Changes

- 22ceaa109: Add xERC20 adapter with getLimits()
- a89018a3f: Make `getWrappedTokenAddress` public, add LOCKBOX_STANDARDS

### Patch Changes

- ce4974214: Add cctp to getActualDecimals.
  - @hyperlane-xyz/starknet-core@16.2.0
  - @hyperlane-xyz/cosmos-sdk@16.2.0
  - @hyperlane-xyz/utils@16.2.0
  - @hyperlane-xyz/core@9.0.5

## 16.1.1

### Patch Changes

- ea77b6ae4: Add Starknet protocol type.
  - @hyperlane-xyz/starknet-core@16.1.1
  - @hyperlane-xyz/cosmos-sdk@16.1.1
  - @hyperlane-xyz/utils@16.1.1
  - @hyperlane-xyz/core@9.0.4

## 16.1.0

### Minor Changes

- 2a2c29c39: Add the `EvmTimelockReader` class to get pending/scheduled transaction from a timelock contract. Add the `EvmEventLogsReader` to read logs on a given chain reliably either using the rpc or the block explorer api depending on what is available in the registry

### Patch Changes

- e69ac9f62: Updated the HypERC20Checker to use a default anvil address instead of the signer address when asserting if a token is a hyp native
- d9b8a7551: Handle etherscan v2 api migration
  - @hyperlane-xyz/starknet-core@16.1.0
  - @hyperlane-xyz/cosmos-sdk@16.1.0
  - @hyperlane-xyz/utils@16.1.0
  - @hyperlane-xyz/core@9.0.3

## 16.0.0

### Major Changes

- d200acfa8: Add support for submitting transactions using Timelock contracts
- 1f4412909: Remove a circular import dependency between the sdk and registry package by not importing the IRegistry interface in the sdk

### Minor Changes

- 9f3222962: Add limit check for EvmCollateralFiat tokens
- a71193486: Implemented class for deploying timelocks
- af783be54: Updated the timelock deployer class to allow configuration of cancellers on contract deployment

### Patch Changes

- 966ad8440: Fix Starknet Adapter: balance_of
- fabb4a5af: Introduced a shared eslint configuration that is applied to the SDK
  - @hyperlane-xyz/starknet-core@16.0.0
  - @hyperlane-xyz/cosmos-sdk@16.0.0
  - @hyperlane-xyz/utils@16.0.0
  - @hyperlane-xyz/core@9.0.2

## 15.0.0

### Minor Changes

- e0ea8910c: Add FileSubmitter to CLI. Export ChainSubmissionStrategySchema preprocess and superRefine. Some additional updates to types related to these changes.

### Patch Changes

- 23861b70a: Don't `handleTx` for zksync, since the zksync deployer itself will handle it.
- a33c8abd4: Use `convertToScaledAmount` in WarpCore
- d16a853c0: Update paradex AW validator address.
- Updated dependencies [451f3f6c3]
- Updated dependencies [a33c8abd4]
  - @hyperlane-xyz/utils@15.0.0
  - @hyperlane-xyz/core@9.0.1
  - @hyperlane-xyz/starknet-core@15.0.0
  - @hyperlane-xyz/cosmos-sdk@15.0.0

## 14.4.0

### Minor Changes

- dce47e7b6: Update getSubmitter() to be return the default set of submitters, and also allow an extension to it.

### Patch Changes

- Updated dependencies [155f5a5e8]
  - @hyperlane-xyz/core@9.0.0
  - @hyperlane-xyz/starknet-core@14.4.0
  - @hyperlane-xyz/cosmos-sdk@14.4.0
  - @hyperlane-xyz/utils@14.4.0

## 14.3.0

### Minor Changes

- 9cc7ef6fd: Add `scale` to Token Schema and account for scaling in `WarpCore.isDestinationCollateralSufficient`
- ae0771d9e: Minor refactoring to deduplicate ism/router overrides passed into the InterchainAccount app.

### Patch Changes

- ae0771d9e: InterchainAccount.getCallRemote now respects the localRouter override if passed in.
  - @hyperlane-xyz/starknet-core@14.3.0
  - @hyperlane-xyz/cosmos-sdk@14.3.0
  - @hyperlane-xyz/utils@14.3.0
  - @hyperlane-xyz/core@8.1.2

## 14.2.0

### Minor Changes

- 3122bae93: Add support for updating the required and default hooks in core deployments
- 3e50bd7f0: Modify IGP schema to include the optional typical cost in the schema
- 147dd360a: add cosmosnative warp deploy sdk logic
- 8bde1544e: Add helper function for determining if a given address is a ProxyAdmin.

### Patch Changes

- a7d5941c1: Fix Starknet total_supply.
- Updated dependencies [c177c4733]
  - @hyperlane-xyz/core@8.1.1
  - @hyperlane-xyz/starknet-core@14.2.0
  - @hyperlane-xyz/cosmos-sdk@14.2.0
  - @hyperlane-xyz/utils@14.2.0

## 14.1.0

### Minor Changes

- ecaa4ef90: Add ownerStatus virtual config to `warp check`, which checks the proxy, implementation, and proxy admin owners. Add ISafe and IOwnerManager. Also, refactor contractVerificationStatus slightly

### Patch Changes

- bd91094c3: Remove package.json imports and use CONTRACTS_PACKAGE_VERSION directly where necessary.
- Updated dependencies [bd91094c3]
- Updated dependencies [04fc563f4]
- Updated dependencies [ecaa4ef90]
  - @hyperlane-xyz/core@8.1.0
  - @hyperlane-xyz/starknet-core@14.1.0
  - @hyperlane-xyz/cosmos-sdk@14.1.0
  - @hyperlane-xyz/utils@14.1.0

## 14.0.0

### Major Changes

- 66c13b539: Updated ICA transaction support for allowing the CLI to send them when provided with the appropriate strategy config

### Patch Changes

- 929708c1f: Respect the expectedRemoteChains arg when checking enrolled routers in HyperlaneRouterChecker.
- 88134de1f: Enable backwards-compatible ISM derivation with legacy ICAs.
- 7ad8e394c: fix starknet token adapter
- Updated dependencies [7ad8e394c]
  - @hyperlane-xyz/utils@14.0.0
  - @hyperlane-xyz/core@8.0.2
  - @hyperlane-xyz/starknet-core@14.0.0
  - @hyperlane-xyz/cosmos-sdk@14.0.0

## 13.4.0

### Minor Changes

- 5f60deed3: add cosmos warp read logic in sdk
- 0ec92f775: Update starknet dependency from v6 to v7.
- e48e5346f: add warp fork and fork commands
- fe1d8ab2d: Remove SG-1 from manta, neutron validators. Add botanix, katana, paradex, starknet validators. Remove arthera, corn, glue, trumpchain.
- 19384e74b: sdk support for cosmos hyperlane module v1.0.1
- 1efce4979: Add rebalancer config schemas

### Patch Changes

- 779df446d: Fix typo DomaingRoutingIsm -> DomainRoutingIsm.
- 64092311c: Update SmartProvider to throw with `cause` and update Warp Reader to use the thrown `cause`
- Updated dependencies [0ec92f775]
- Updated dependencies [19384e74b]
- Updated dependencies [ec8d196d9]
- Updated dependencies [bacf16a80]
  - @hyperlane-xyz/utils@13.4.0
  - @hyperlane-xyz/starknet-core@13.4.0
  - @hyperlane-xyz/cosmos-sdk@13.4.0
  - @hyperlane-xyz/core@8.0.1

## 13.3.0

### Minor Changes

- 509a0dc: Add partial support for the ICA router ISM to derive its on chain config when deployed and included in the config
- f8fd7b4: Support using MultiSend when proposing txs via the EV5GnosisSafeTxSubmitter.
- 6fa767e: Added option to configure rebalancers and allowed bridges for movable collateral tokens using the cli and sdk

### Patch Changes

- 119a1a8: Remove `accountOwners` from `InterchainAccountRouter`

  This reverse mapping was intended to index from a given proxy account what the corresponding derivation inputs were.

  However, this implied 2 cold SSTORE instructions per account creation.

  Instead, the `InterchainAccountCreated` event can be used which now has an `indexed` account key to filter by.

- 1e137df: Improved logging around fetching prices from CoinGecko
- Updated dependencies [e61bd2f]
- Updated dependencies [db19435]
- Updated dependencies [b977a28]
- Updated dependencies [fd3bb39]
- Updated dependencies [4544120]
- Updated dependencies [7a3165f]
- Updated dependencies [119a1a8]
- Updated dependencies [b977a28]
- Updated dependencies [88fe35f]
- Updated dependencies [3327a6e]
  - @hyperlane-xyz/core@8.0.0
  - @hyperlane-xyz/starknet-core@13.3.0
  - @hyperlane-xyz/cosmos-sdk@13.3.0
  - @hyperlane-xyz/utils@13.3.0

## 13.2.1

### Patch Changes

- 72887f7: Update to ethers v5.8.0.
- Updated dependencies [72887f7]
  - @hyperlane-xyz/utils@13.2.1
  - @hyperlane-xyz/core@7.1.10
  - @hyperlane-xyz/starknet-core@13.2.1
  - @hyperlane-xyz/cosmos-sdk@13.2.1

## 13.2.0

### Minor Changes

- 4d66b73: Add support for address in voyager block explorers
- 4d66b73: Support for zksync on deployments and verifications
- 4d66b73: Check for ZKSync contracts and functionalities support
- 4d66b73: Add ZKSync contract verification with custom compiler options and refactor verification classes
- 4d66b73: Add getTokenCollateral to WarpCore and reuse in isDestinationCollateralSufficient
- 4d66b73: Update concurrentDeploy default to true for token deployments.

### Patch Changes

- 4d66b73: Account for zksync in legacy deployer logic.
  - @hyperlane-xyz/starknet-core@13.2.0
  - @hyperlane-xyz/cosmos-sdk@13.2.0
  - @hyperlane-xyz/utils@13.2.0
  - @hyperlane-xyz/core@7.1.9

## 13.1.1

### Patch Changes

- ba4deea: Revert workspace dependency syntax.
- Updated dependencies [ba4deea]
  - @hyperlane-xyz/cosmos-sdk@13.1.1
  - @hyperlane-xyz/core@7.1.8
  - @hyperlane-xyz/starknet-core@13.1.1
  - @hyperlane-xyz/utils@13.1.1

## 13.1.0

### Minor Changes

- 6e86efa: Remove `defaultRpcConsensusType` from the agent config schema
- c42ea09: Deploy to new chains: neuratestnet, rometestnet.

### Patch Changes

- Updated dependencies [f41f766]
  - @hyperlane-xyz/utils@13.1.0
  - @hyperlane-xyz/core@7.1.7
  - @hyperlane-xyz/starknet-core@13.1.0
  - @hyperlane-xyz/cosmos-sdk@13.1.0

## 13.0.0

### Minor Changes

- 72b90f8: add cosmos native core module & reader
- bc58283: feat: Starknet SDK logic integration
- 2724559: add cosmos native routing ism cosmos-sdk and types

### Patch Changes

- Updated dependencies [0de63e0]
- Updated dependencies [f8696c7]
- Updated dependencies [2724559]
  - @hyperlane-xyz/utils@13.0.0
  - @hyperlane-xyz/starknet-core@13.0.0
  - @hyperlane-xyz/cosmos-sdk@13.0.0
  - @hyperlane-xyz/core@7.1.6

## 12.6.0

### Minor Changes

- 76f0eba: Add Cosmos Native ISM Reader & Module
- 2ae0f72: Add contract verification to CLI Warp Checker
- 672d6d1: adds logic to expand an ism or hook config if it is partially defined in the input file for the warp checker
- 1f370e6: Add HookModule.resolveHookAddresses() to resolve all HookConfig addresses
- 6a70b8d: Move executeDeploy logic from CLI to SDK
- d182d7d: Adds the sortArraysInObject function to properly sort arrays in an object recursively given an optional sort function
- 248d2e1: Enables the CLI to warp check routes that include non EVM routes
- e2a4727: Deploy to new chains: ontology, miraclechain, kyve.
- b360802: Add the isCosmosIbcDenomAddress function and improve the config expansion logic to correctly format the destination gas
- 31ee1c6: Adds fiatCollateral token on chain config derivation logic as it was incorrectly inferred as collateral
- a36d5c1: add cosmos native hook module & reader

### Patch Changes

- 7d56f2c: Pass remote chain to adjustForPrecisionLoss for better error logging
- f6ed6ad: Fixed proxy admin ownership transfer logic when the config is not specified in the input file
- Updated dependencies [76f0eba]
- Updated dependencies [d182d7d]
- Updated dependencies [b360802]
  - @hyperlane-xyz/cosmos-sdk@12.6.0
  - @hyperlane-xyz/utils@12.6.0
  - @hyperlane-xyz/core@7.1.5

## 12.5.0

### Patch Changes

- c8ace88: Export HypTokenRouterConfigMailboxOptionalSchema and HypTokenRouterConfigMailboxOptional
  - @hyperlane-xyz/cosmos-sdk@12.5.0
  - @hyperlane-xyz/utils@12.5.0
  - @hyperlane-xyz/core@7.1.4

## 12.4.0

### Minor Changes

- d2babb7: Remove fallback logic to derive extra lockboxes from rpc

### Patch Changes

- @hyperlane-xyz/cosmos-sdk@12.4.0
- @hyperlane-xyz/utils@12.4.0
- @hyperlane-xyz/core@7.1.3

## 12.3.0

### Minor Changes

- 6101959f7: Enhanced the router enrollment check to support non-fully connected warp routes using the `remoteRouters` property from the deployment config.
- 5db39f493: Fixes to support CosmosNative and warp apply with foreign deployments.
- 7500bd6fe: implemented cosmos protocol type and cosmos token adapter

### Patch Changes

- Updated dependencies [7500bd6fe]
  - @hyperlane-xyz/utils@12.3.0
  - @hyperlane-xyz/core@7.1.2
  - @hyperlane-xyz/cosmos-sdk@12.3.0

## 12.2.0

### Minor Changes

- c7934f711: Adds the isRevokeApprovalRequired method on the token adapters to check if the user should revoke any previously set allowances on the token to transfer to avoid approvals failing like in the case of USDT
- ecbacbdf2: Add EvmHypRebaseCollateralAdapter and EvmHypSyntheticRebaseAdapter

### Patch Changes

- @hyperlane-xyz/utils@12.2.0
- @hyperlane-xyz/core@7.1.1

## 12.1.0

### Minor Changes

- acbf5936a: New check: HyperlaneRouterChecker now compares the list of domains
  the Router is enrolled with against the warp route expectations.
  It will raise a violation for missing remote domains.
  `check-deploy` and `check-warp-deploy` scripts use this new check.
- c757b6a18: Include entire RPC array for chainMetadataToViemChain
- a646f9ca1: Added ZKSync specific deployment logic and artifact related utils
- 3b615c892: Adds the proxyAdmin.owner to the Checker ownerOverrides such that it checks proxyAdmin.owner instead of always using the top-level owner

### Patch Changes

- Updated dependencies [e6f6d61a0]
  - @hyperlane-xyz/core@7.1.0
  - @hyperlane-xyz/utils@12.1.0

## 12.0.0

### Major Changes

- 59a087ded: Remove unused FastTokenRouter

### Minor Changes

- 4d3738d14: Update Checker to only check collateralToken and collateralProxyAdmin if provided in ownerOverrides
- 07321f6f0: ZKSync Provider types with builders
- 337193305: Add new `public` field to RpcUrlSchema

### Patch Changes

- f7ca32315: fix: correct exported TypeScript types for synthetic tokens
- 59a087ded: Deploy new scaled warp route bytecode
- Updated dependencies [07321f6f0]
- Updated dependencies [59a087ded]
- Updated dependencies [59a087ded]
- Updated dependencies [59a087ded]
- Updated dependencies [59a087ded]
- Updated dependencies [59a087ded]
  - @hyperlane-xyz/core@7.0.0
  - @hyperlane-xyz/utils@12.0.0

## 11.0.0

### Major Changes

- 3b060c3e1: Stub new CosmosModule ProtocolType.

### Minor Changes

- 888d180b6: Fixes a small bug when initializing a token adapter that caused the wrong adapter to be chosen when interacting with svm chains + add new warp ids for new soon wr deployments

### Patch Changes

- Updated dependencies [cd0424595]
- Updated dependencies [3b060c3e1]
  - @hyperlane-xyz/core@6.1.0
  - @hyperlane-xyz/utils@11.0.0

## 10.0.0

### Major Changes

- 4fd5623b8: Fixes a bug where `SealevelHypCollateralAdapter` initialization logic erroneously set the `isSpl2022` property to false.

  It updates the `Token.getHypAdapter` and `Token.getAdapter` methods to be async so that before creating an instance of the `SealevelHypCollateralAdapter` class, the collateral account info can be retrieved on chain to set the correct spl standard.

### Minor Changes

- 7dbf7e4fa: Deploy to cotitestnet, plumetestnet2, modetestnet.
- 28ca87293: Deploy to coti, deepbrainchain, nibiru, opbnb, reactive.

### Patch Changes

- Updated dependencies [b8d95fc95]
- Updated dependencies [fff9cbf57]
  - @hyperlane-xyz/utils@10.0.0
  - @hyperlane-xyz/core@6.0.4

## 9.2.1

### Patch Changes

- e3d09168e: Updated NON_ZERO_SENDER_ADDRESS to 0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266 to fix reading on zksync chains
  - @hyperlane-xyz/utils@9.2.1
  - @hyperlane-xyz/core@6.0.3

## 9.2.0

### Minor Changes

- 7fe739d52: Update default ISMs with new validators for infinityvm, plume, fuse. Add gas buffer when deploying Interchain Accounts. Add gas buffer when transferring ownership of contracts in HyperlaneDeployer. Migrate safe signing from signTransactionHash -> signTypedData.
- 3e66e8f12: Utils for fetching Starknet chains
- 4f08670d8: Remove totalSupply from TokenMetadata and introduce initialSupply for synthetic warp routes

### Patch Changes

- 3852a9015: Fix WarpCore collateral check for lockboxes
  - @hyperlane-xyz/utils@9.2.0
  - @hyperlane-xyz/core@6.0.2

## 9.1.0

### Minor Changes

- 67d91e489: Constraint Max Mint Limit limit for super XERC20, separate check for limit and destination collateral and new lockbox token in TOKEN_COLLATERALIZED_STANDARDS
- cad82683f: Extracted ISM and Hook factory addresses into a reusable utility function to reduce repetition and improve maintainability.
- 351bf0010: Support populateClaimTx on SealevelIgpAdapter
- cad82683f: Improved warp route extension and configuration handling

### Patch Changes

- 97c773476: Skip non-Ethereum chains when deriving token metadata
  - @hyperlane-xyz/utils@9.1.0
  - @hyperlane-xyz/core@6.0.1

## 9.0.0

### Major Changes

- 4df37393f: Added minimal support for Starknet networks (for successful registry build)

### Minor Changes

- 0d8624d99: Make mailbox optional on warp deploy config
- b07e2f2ea: Estimate gas + add buffer on mailbox initialization, setting ISMs, setting IGP configs, setting routing hooks.

### Patch Changes

- 88970a78c: Deploy new scaled warp route bytecode
- Updated dependencies [88970a78c]
- Updated dependencies [88970a78c]
- Updated dependencies [4df37393f]
- Updated dependencies [88970a78c]
  - @hyperlane-xyz/core@6.0.0
  - @hyperlane-xyz/utils@9.0.0

## 8.9.0

### Minor Changes

- 05f89650b: Added utils for fetching extra lockboxes data from a xERC20 warp route
- d121c1cb8: Add XERC20 derivation in SDK/CLI Warp Reading
- 3518f8901: Implement HyperlaneCCIPDeployer and CCIPContractCache, for deploying and initializing CCIP ISMs/Hooks for supported pairs of CCIP chains.
- d6ddf5b9e: make warp:read and warp:check/warp:verify operations independent of signer requirements
- 766f50695: Change semantics of ism/hook config from undefined to 0x0 for reading/checking purposes
- e78060d73: Add CCIP boiler plate for existing ISM and Hook deployers.
- cb7c157f0: Support DefaultHook in the SDK.
- ede0cbc15: Don't derive testnet domains in IGP config derivation on mainnet
- 1955579cf: Expand warpDeployConfig for checking purposes
- 57137dad4: Add consts and utils for integrating with CCIP.
- 500249649: Enable usage of CCIP Hooks and ISMs in warp routes.
- 03266e2c2: add amount routing hook support in the sdk and cli
- cb93c13a4: Add EvmHypVSXERC20LockboxAdapter and EvmHypVSXERC20Adapter adapters
- 4147f91cb: Added AmountRoutingIsm support to the IsmReader and Factory

### Patch Changes

- 456407dc7: Adds checking to warp route collateral contracts
- Updated dependencies [1a0eba65b]
- Updated dependencies [05f89650b]
- Updated dependencies [9a010dfc1]
- Updated dependencies [1a0eba65b]
- Updated dependencies [f3c67a214]
- Updated dependencies [3518f8901]
- Updated dependencies [03266e2c2]
- Updated dependencies [27eadbfc3]
- Updated dependencies [4147f91cb]
  - @hyperlane-xyz/core@5.12.0
  - @hyperlane-xyz/utils@8.9.0

## 8.8.1

### Patch Changes

- @hyperlane-xyz/utils@8.8.1
- @hyperlane-xyz/core@5.11.6

## 8.8.0

### Minor Changes

- 719d022ec: Add availability field to Chain Metadata
- c61546cb7: Remove priority fee for sealevel non-solana chains

### Patch Changes

- @hyperlane-xyz/utils@8.8.0
- @hyperlane-xyz/core@5.11.5

## 8.7.0

### Minor Changes

- bd0b8861f: Deploy to hyperevm.
- 55db270e3: Deploy to chains bouncebit, arcadia, ronin, sophon, story, subtensor.
- b92eb1b57: Deploy to subtensortestnet.
- ede0cbc15: Don't derive testnet domains in IGP config derivation on mainnet
- 12e3c4da0: Enroll new validators for unichain, celo, base, mantle, worldchain, bouncebit, arcadia, ronin, sophon, story, subtensor, hyperevm.
- d6724c4c3: Fix an issue with HookModule that causes HookModule trigger triggering a new deployment due to unnormalized config despite configs being the same
- d93a38cab: Add MissingRouterViolation when config misses enrolled routers

### Patch Changes

- @hyperlane-xyz/utils@8.7.0
- @hyperlane-xyz/core@5.11.4

## 8.6.1

### Patch Changes

- @hyperlane-xyz/utils@8.6.1
- @hyperlane-xyz/core@5.11.3

## 8.6.0

### Minor Changes

- 407d82004: Enroll new validators for glue, matchain, unitzero, abstract, sonicsvm, injective, swell.
- 276d7ce4e: Deploy to berachain.
- 1e6ee0b9c: Add new validators for unichain and berachain.
- 77946bb13: Deploy to chronicleyellowstone testnet.

### Patch Changes

- ac984a17b: Fix contract address filtering to remove undefined factory addresses from the addresses map
- ba50e62fc: Added ESLint configuration and dependency to enforce Node.js module restrictions
- Updated dependencies [ba50e62fc]
  - @hyperlane-xyz/core@5.11.2
  - @hyperlane-xyz/utils@8.6.0

## 8.5.0

### Minor Changes

- 55b8ccdff: Improve usability of Token.FromChainMetadataNativeToken

### Patch Changes

- Updated dependencies [044665692]
  - @hyperlane-xyz/core@5.11.1
  - @hyperlane-xyz/utils@8.5.0

## 8.4.0

### Minor Changes

- f6b682cdb: Deploy to abstract, glue, matchain, unitzero.

### Patch Changes

- Updated dependencies [47ae33c6a]
  - @hyperlane-xyz/core@5.11.0
  - @hyperlane-xyz/utils@8.4.0

## 8.3.0

### Minor Changes

- 7546c0181: Deploy to trumpchain.
- 49856fbb9: Deploy to flametestnet, sonicblaze. Remove support for sonictestnet.

### Patch Changes

- Updated dependencies [db8c09011]
- Updated dependencies [11cf66c5e]
  - @hyperlane-xyz/core@5.10.0
  - @hyperlane-xyz/utils@8.3.0

## 8.2.0

### Minor Changes

- 69a684869: Don't try to build signers for non-EVM chains in MultiProtocolSignerManager

### Patch Changes

- @hyperlane-xyz/utils@8.2.0
- @hyperlane-xyz/core@5.9.2

## 8.1.0

### Minor Changes

- 9ab961a79: Deploy to new chains: artela, guru, hemi, nero, xpla.

### Patch Changes

- 79c61c891: Fix the return type of multisig and aggregation ISMs for zksync-stack chains.
- 9518dbc84: Enroll new validators for artela, guru, hemi, nero, soneium, torus, xpla.
  - @hyperlane-xyz/utils@8.1.0
  - @hyperlane-xyz/core@5.9.1

## 8.0.0

### Major Changes

- 26fbec8f6: Rename TokenConfig related types and utilities for clarity. E.g. `CollateralConfig` to `CollateralTokenConfig`.
  Export more config types and zod schemas

### Minor Changes

- fd20bb1e9: Add FeeHook and Swell to pz and ez eth config generator. Bump up Registry 6.6.0
- 9f6b8c514: Allow self-relaying of all messages if there are multiple in a given dispatch transaction.
- 82cebabe4: Call google storage API directly and remove @google-cloud/storage dependency from the SDK.
- 95cc9571e: Deploy to new chains: arthera, aurora, conflux, conwai, corn, evmos, form, ink, rivalz, soneium, sonic, telos.
- c690ca82f: Deploy to torus.
- e9911bb9d: Added new Sealevel tx submission and priority fee oracle params to agent config types

### Patch Changes

- 472b34670: Bump registry version to v6.3.0.
- 71aefa03e: export BaseMetadataBuilder
- 5942e9cff: Update default validator sets for alephzeroevmmainnet, appchain, lisk, lumiaprism, swell, treasure, vana, zklink.
- de1190656: Export TOKEN_STANDARD_TO_PROVIDER_TYPE, XERC20_STANDARDS, and MINT_LIMITED_STANDARDS maps
- Updated dependencies [79f8197f3]
- Updated dependencies [0eb8d52a4]
- Updated dependencies [8834a8c92]
  - @hyperlane-xyz/utils@8.0.0
  - @hyperlane-xyz/core@5.9.0

## 7.3.0

### Minor Changes

- 2054f4f5b: Require Sealevel native transfers to cover the rent of the recipient
- a96448fa6: Add logic into SDK to enable warp route unenrollment
- 170a0fc73: Add `createHookUpdateTxs()` to `WarpModule.update()` such that it 1) deploys a hook for a warp route _without_ an existing hook, or 2) update an existing hook.
- 9a09afcc7: Deploy to appchain, treasure, zklink.
- 24784af95: Introduce GcpValidator for retrieving announcements, checkpoints and metadata for a Validator posting to a GCP bucket. Uses GcpStorageWrapper for bucket operations.
- 3e8dd70ac: Update validators for boba, duckchain, unichain, vana, bsquared, superseed. Update oort's own validator. Update blockpi's viction validator. Adad luganodes/dsrv to flame validator set.
- aa1ea9a48: updates the warp deployment config schema to be closer to the ica routing schema
- f0b98fdef: Updated the derivation logic to enable ICA ISM metadata building from on chain data to enable self relaying of ICA messages
- ff9e8a72b: Added a getter to derive ATA payer accounts on Sealevel warp routes
- 97c1f80b7: Implement Sealevel IGP quoting
- 323f0f158: Add ICAs management in core apply command
- 61157097b: Deploy to swell & lumiaprism. Parallelise router enrollment in HyperlaneRouterDeployer.

### Patch Changes

- 665a7b8d8: Added decimal consistency checks to the Token checker
  - @hyperlane-xyz/utils@7.3.0
  - @hyperlane-xyz/core@5.8.3

## 7.2.0

### Minor Changes

- 81ab4332f: Remove ismFactoryAddresses from warpConfig
- 4b3537470: Changed the type of defaultMultisigConfigs, to track validator aliases in addition to their addresses.
- fa6d5f5c6: Add decodeIsmMetadata function

### Patch Changes

- Updated dependencies [fa6d5f5c6]
  - @hyperlane-xyz/utils@7.2.0
  - @hyperlane-xyz/core@5.8.2

## 7.1.0

### Minor Changes

- 6f2d50fbd: Updated Fraxtal set to include Superlane validators, updated Flow set
- 1159e0f4b: Enroll new validators for alephzeroevmmainnet, chilizmainnet, flowmainnet, immutablezkevmmainnet, metal, polynomialfi, rarichain, rootstockmainnet, superpositionmainnet, flame, prom, inevm.
- ff2b4e2fb: Added helpers to Token and token adapters to get bridged supply of tokens"
- 0e285a443: Add a validateZodResult util function
- 5db46bd31: Implements persistent relayer for use in CLI
- 0cd65c571: Add chainMetadataToCosmosChain function

### Patch Changes

- Updated dependencies [0e285a443]
  - @hyperlane-xyz/utils@7.1.0
  - @hyperlane-xyz/core@5.8.1

## 7.0.0

### Major Changes

- f48cf8766: Upgrade Viem to 2.2 and Solana Web3 to 1.9
  Rename `chainMetadataToWagmiChain` to `chainMetadataToViemChain`
- 5f41b1134: Remove getCoingeckoTokenPrices (use CoinGeckoTokenPriceGetter instead)

### Minor Changes

- bbb970a44: Redeploy to alephzeroevmmainnet, chilizmainnet, flowmainnet, immutablezkevmmainnet, metal, polynomialfi, rarichain, rootstockmainnet, superpositionmainnet. Deploy to flame, prom.
- fa424826c: Add support for updating the mailbox proxy admin owner
- 40d59a2f4: Deploy to abstracttestnet and treasuretopaz
- 0264f709e: Deploy to alephzeroevmtestnet, update deployment for arcadiatestnet2.
- 836060240: Add storage based multisig ISM types
- f24835438: Added coinGeckoId as an optional property of the TokenConfigSchema

### Patch Changes

- ba0122279: feat: use message context in hook reader IGP derivation
- Updated dependencies [f48cf8766]
- Updated dependencies [836060240]
- Updated dependencies [e6f9d5c4f]
  - @hyperlane-xyz/utils@7.0.0
  - @hyperlane-xyz/core@5.8.0

## 6.0.0

### Major Changes

- e3b97c455: Detangle assumption that chainId == domainId for EVM chains. Domain IDs and Chain Names are still unique, but chainId is no longer guaranteed to be a unique identifier. Domain ID is no longer an optional field and is now required for all chain metadata.

### Minor Changes

- 7b3b07900: Support using apiKey for CoinGeckoTokenPriceGetter
- 30d92c319: Add `collateralChainName` to Warp Reader. Partial refactor of fetchTokenConfig().

### Patch Changes

- Updated dependencies [e3b97c455]
  - @hyperlane-xyz/utils@6.0.0
  - @hyperlane-xyz/core@5.7.1

## 5.7.0

### Minor Changes

- 469f2f340: Checking for sufficient fees in `AbstractMessageIdAuthHook` and refund surplus
- d9505ab58: Deploy to apechain, arbitrumnova, b3, fantom, gravity, harmony, kaia, morph, orderly, snaxchain, zeronetwork, zksync. Update default metadata in `HyperlaneCore` to `0x00001` to ensure empty metadata does not break on zksync.
- 7e9e248be: Add feat to allow updates to destination gas using warp apply
- 4c0605dca: Add optional proxy admin reuse in warp route deployments and admin proxy ownership transfer in warp apply
- db9196837: Update default validator sets. Throw in `InterchainAccount.getOrDeployAccount` if the origin router is the zero address.
- db5875cc2: Add `hyperlane warp verify` to allow post-deployment verification.
- 956ff752a: Introduce utils that can be reused by the CLI and Infra for fetching token prices from Coingecko and gas prices from EVM/Cosmos chains.

### Patch Changes

- 5dabdf388: Optimize HyperlaneRelayer routing config derivation
- e104cf6aa: Dedupe internals of hook and ISM module deploy code
- 56328e6e1: Fix ICA ISM self relay
- Updated dependencies [469f2f340]
- Updated dependencies [e104cf6aa]
- Updated dependencies [04108155d]
- Updated dependencies [f26453ee5]
- Updated dependencies [0640f837c]
- Updated dependencies [a82b4b4cb]
- Updated dependencies [39a9b2038]
  - @hyperlane-xyz/core@5.7.0
  - @hyperlane-xyz/utils@5.7.0

## 5.6.2

### Patch Changes

- 5fd4267e7: Supported non-32 byte non-EVM recipients when sending warps from Sealevel
- Updated dependencies [5fd4267e7]
- Updated dependencies [a36fc5fb2]
- Updated dependencies [a42616ff3]
  - @hyperlane-xyz/utils@5.6.2
  - @hyperlane-xyz/core@5.6.1

## 5.6.1

### Patch Changes

- Updated dependencies [8cc0d9a4a]
- Updated dependencies [c55257cf5]
- Updated dependencies [8cc0d9a4a]
  - @hyperlane-xyz/core@5.6.0
  - @hyperlane-xyz/utils@5.6.1

## 5.6.0

### Minor Changes

- 46044a2e9: Deploy to odysseytestnet
- 02a5b92ba: Enroll new validators. Add tx overrides when deploying ICA accounts. Core checker now surfaces owner violations for defaultHook and requiredHook. App checker temporarily ignores bytecode mismatch violations.
- 29341950e: Adds new `core check` command to compare local configuration and on chain deployments. Adds memoization to the EvmHookReader to avoid repeating configuration derivation
- 8001bbbd6: Add override to some transactions to fix warp apply
- 32d0a67c2: Adds the warp check command to compare warp routes config files with on chain warp route deployments
- b1ff48bd1: Add rebasing yield route support into CLI/SDK
- d41aa6928: Add `EthJsonRpcBlockParameterTag` enum for validating reorgPeriod
- c3e9268f1: Add support for an arbitrary string in `reorgPeriod`, which is used as a block tag to get the finalized block.
- 7d7bcc1a3: Add deployments for mainnets: flow, metall2, polynomial

### Patch Changes

- 7f3e0669d: Fix filtering non-evm addresses in appFromAddressesMapHelper
- 2317eca3c: Set transaction overrides and add 10% gas limit buffer when sending message through HyperlaneCore.
- Updated dependencies [f1712deb7]
- Updated dependencies [29341950e]
- Updated dependencies [c9085afd9]
- Updated dependencies [ec6b874b1]
- Updated dependencies [72c23c0d6]
  - @hyperlane-xyz/utils@5.6.0
  - @hyperlane-xyz/core@5.5.0

## 5.5.0

### Minor Changes

- 2afc484a2: Break out BlockExplorerSchema and export separately
  Migrate RPC + Explorer health tests back to SDK from registry
- 3254472e0: Add deployments for chains: immutablezkevm, rari, rootstock, alephzeroevm, chiliz, lumia, and superposition
- 6176c9861: Add opstack, polygoncdk, polkadotsubstrate and zksync to ChainTechnicalStack enum

### Patch Changes

- fcfe91113: Reuse SDK transaction typings in tx submitters
- Updated dependencies [92c86cca6]
- Updated dependencies [2afc484a2]
  - @hyperlane-xyz/core@5.4.1
  - @hyperlane-xyz/utils@5.5.0

## 5.4.0

### Minor Changes

- 4415ac224: Add Gnosis safe transaction builder to warp apply

### Patch Changes

- Updated dependencies [bb75eba74]
- Updated dependencies [4415ac224]
- Updated dependencies [c5c217f8e]
  - @hyperlane-xyz/core@5.4.0
  - @hyperlane-xyz/utils@5.4.0

## 5.3.0

### Patch Changes

- eb47aaee8: Use collateral account for sealevel native warp route balance
- 50319d8ba: Make HyperlaneDeployer.chainTimeoutMs public.
  Remove HyperlaneDeployer.startingBlockNumbers as it's not used by any deployer.
  Update HyperlaneDeployer.deploy for better logging and error handling.
- 8de531fa4: fix: warn on submodule metadata builder failures
- fd536a79a: Include priority fee instruction with SVM warp transfers
- Updated dependencies [746eeb9d9]
- Updated dependencies [50319d8ba]
  - @hyperlane-xyz/utils@5.3.0
  - @hyperlane-xyz/core@5.3.0

## 5.2.1

### Patch Changes

- Updated dependencies [eb5afcf3e]
  - @hyperlane-xyz/core@5.2.1
  - @hyperlane-xyz/utils@5.2.1

## 5.2.0

### Minor Changes

- a19e882fd: Improve Router Checker/Governor tooling to support enrolling multiple routers for missing domains
- 203084df2: Added sdk support for Stake weighted ISM
- 74a592e58: Adds OwnerCollateral to token mapping which will output the correct standard to the warp deploy artifact.
- 739af9a34: Support providing multiple chains for checking in HyperlaneAppChecker
- 44588c31d: Enroll new validators for cyber degenchain kroma lisk lukso merlin metis mint proofofplay real sanko tangle xai taiko
- 291c5fe36: Use addBufferToGasLimit from @hyperlane-xyz/utils
- 69f17d99a: Fix to correctly infer the default set of multisend addresses for a given chain, and update to latest safe-deployments patch release
- 9563a8beb: Sorted cwNative funds by denom in transfer tx
- 73c232b3a: Deploy to oortmainnet
- 445b6222c: ArbL2ToL1Ism handles value via the executeTransaction branch
- d6de34ad5: Sort values in EvmModuleDeployer.deployStaticAddressSet
- 2e6176f67: Deploy to everclear mainnet
- f2783c03b: Add ChainSubmissionStrategySchema
- 3c07ded5b: Add Safe submit functionality to warp apply

### Patch Changes

- 518a1bef9: add 10% gas bump to initialize call in EvmModuleDeployer
- 2bd540e0f: Estimate and add 10% gas bump for ICA initialization and enrollment
- 3ad5918da: Support DefaultFallbackRoutingIsm in metadata builder
- 2ffb78f5c: Improved check for mailbox initialization
- 815542dd7: Fix arg validation for Sealevel HypNative adapters
  Allow extra properties in ChainMetadata objects
- Updated dependencies [d6de34ad5]
- Updated dependencies [203084df2]
- Updated dependencies [291c5fe36]
- Updated dependencies [445b6222c]
  - @hyperlane-xyz/utils@5.2.0
  - @hyperlane-xyz/core@5.2.0

## 5.1.0

### Minor Changes

- 013f19c64: Add ether's error reasoning handling to SmartProvider to show clearer error messages
- 013f19c64: Support proxiedFactories in HypERC20App and extend HypERC20Checker with ProxiedRouterChecker
- 013f19c64: Deploy to arbitrumsepolia, basesepolia, ecotestnet, optimismsepolia, polygonamoy
- 013f19c64: Deploy to zircuit
- 013f19c64: Update cosmos zod schema and enroll new validators for cheesechain, xlayer, zircuit, worldchain.
- 013f19c64: Added SDK support for ArbL2ToL1Hook/ISM for selfrelay
- 013f19c64: Support proxyAdmin checks for non AW owned warp router contracts
- 013f19c64: Add stride validators to default multisig ism
- 013f19c64: Adds CollateralFiat to token mapping which will output the correct standard to the warp deploy artifact.
- 013f19c64: Deploy to solana + eclipse
- 013f19c64: Added yield route with yield going to message recipient.
- 19f7d4fd9: Support passing foreignDeployments to HypERC20App constructor

### Patch Changes

- 013f19c64: feat: Add long-running CLI relayer
- 013f19c64: Support xERC20Lockbox in checkToken
- 013f19c64: Update ProxyAdminViolation interface to include proxyAdmin and proxy contract fields
- Updated dependencies [013f19c64]
- Updated dependencies [013f19c64]
- Updated dependencies [013f19c64]
- Updated dependencies [013f19c64]
- Updated dependencies [013f19c64]
- Updated dependencies [013f19c64]
  - @hyperlane-xyz/core@5.1.0
  - @hyperlane-xyz/utils@5.1.0

## 5.0.0

### Major Changes

- 488f949ef: Upgrade CosmJS libs to 0.32.4

### Minor Changes

- 2c0ae3cf3: Deploy to connextsepolia + superpositiontestnet
- 0dedbf5a0: Deploy to endurance, fusemainnet, zoramainnet
- 388d25517: Added HyperlaneRelayer for relaying messages from the CLI
- 4907b510c: Add logic to parse SmartProvider errors to handle ethers and smart provider errors
- c7f5a35e8: Add hyperlane core apply with update default Ism
- f83b492de: - Enable updating of hooks through the `EvmHookModule`, including IGP and gas oracles.
  - Drive-by fixes to ISM module and tests.
- 79740755b: Add enroll remote router to WarpModule
- 8533f9e66: Adds transferOwnership to warp update to allow ownership to be transferred if the onchain owner differ
- ed65556aa: Improve WarpCore validation error message for IGP fee checks
- cfb890dc6: Remove outdated logos in SDK (now in registry)
- 708999433: Adds hyperlane warp apply
- 5529d98d0: Add hyperlane core apply with update ownership
- 62d71fad3: Add hyperlane warp update to extend a warp config
- 49986aa92: Add collateralAddressOrDenom for collateralVault
- 8e942d3c6: Deploy to cheesechain, worldchain, xlayer

### Patch Changes

- 69a39da1c: Fix issue with cosmos tx estimation
- 7265a4087: Add rpcUrl, chainId, and method(params) to smart provider logging.
- 0a40dcb8b: Update cosmos chain schema
- ab827a3fa: Removes inaccurate contract verification check, resulting in proxy contracts not being marked as proxies during contract verification.
- dfa908796: add error message for all calls to assert util
- ed63e04c4: Creates HyperlaneReader to re-use dyn provider log level & silences provider logs in deriveIsmConfig like deriveHookConfig.
- 5aa24611b: Add 'isInitialized' check before initializing implementation contract (for contracts that disableInitializers in constructors).
- 7fdd3958d: Adds logic to prune and minify build artifacts to address 'entity size too large' error thrown from explorers. Note that the only identified instance of this issue is on BSC mainnet.
- fef629673: ContractVerifier now adjusts timeouts based on explorer family, which helps with many rate-limiting related contract verification issues. In addition, the ContractVerifier verify logic has been greatly simplified to allowing for a predictable callstack + easy debugging.
- be4617b18: Handle subdirectories for the folder in S3Validator class
- Updated dependencies [388d25517]
- Updated dependencies [488f949ef]
- Updated dependencies [dfa908796]
- Updated dependencies [90598ad44]
- Updated dependencies [1474865ae]
  - @hyperlane-xyz/utils@5.0.0
  - @hyperlane-xyz/core@5.0.0

## 4.1.0

### Minor Changes

- 36e75af4e: Add optional deployer field to ChainMetadata schema
- d31677224: Deploy to bob, mantle, taiko
- 4cc9327e5: Update warp deploy to handle xerc20, initializerArgs to be the signer, update deploy gas constants
- 1687fca93: Add EvmWarpModule with update() for ISM

### Patch Changes

- @hyperlane-xyz/core@4.1.0
- @hyperlane-xyz/utils@4.1.0

## 4.0.0

### Minor Changes

- b05ae38ac: Gracefully handle RPC failures during warp send & fix deriving hook error that prevents warp and core test messages on the cli.
- 9304fe241: Use metadata builders in message relaying
- bdcbe1d16: Add EvmWarpModule with create()
- e38d31685: Add logic to set smart provider log level to disable provider logs during Warp TokenType derive
- e0f226806: - Enables creation of new Hooks through the `EvmHookModule`.
  - Introduces an `EvmModuleDeployer` to perform the barebones tasks of deploying contracts/proxies.
- 6db9fa9ad: Implement hyperlane warp deploy

### Patch Changes

- 6b63c5d82: Adds deployment support for IsmConfig within a WarpRouteConfig
- Updated dependencies [44cc9bf6b]
  - @hyperlane-xyz/core@4.0.0
  - @hyperlane-xyz/utils@4.0.0

## 3.16.0

### Minor Changes

- 5cc64eb09: Add validator addresses for linea, fraxtal, sei.
  Estimate gas and add 10% buffer inside HyperlaneIsmFactory as well.

### Patch Changes

- f9bbdde76: Fix initial total supply of synthetic token deployments to 0
  - @hyperlane-xyz/core@3.16.0
  - @hyperlane-xyz/utils@3.16.0

## 3.15.1

### Patch Changes

- acaa22cd9: Do not consider xERC20 a collateral standard to fix fungibility checking logic while maintaining mint limit checking
- 921e449b4: Support priorityFee fetching from RPC and some better logging
- Updated dependencies [6620fe636]
  - @hyperlane-xyz/core@3.15.1
  - @hyperlane-xyz/utils@3.15.1

## 3.15.0

### Minor Changes

- 51bfff683: Mint/burn limit checking for xERC20 bridging
  Corrects CLI output for HypXERC20 and HypXERC20Lockbox deployments

### Patch Changes

- Updated dependencies [51bfff683]
  - @hyperlane-xyz/core@3.15.0
  - @hyperlane-xyz/utils@3.15.0

## 3.14.0

### Patch Changes

- Updated dependencies [a8a68f6f6]
  - @hyperlane-xyz/core@3.14.0
  - @hyperlane-xyz/utils@3.14.0

## 3.13.0

### Minor Changes

- 39ea7cdef: Implement multi collateral warp routes
- babe816f8: Support xERC20 and xERC20 Lockbox in SDK and CLI
- 0cf692e73: Implement metadata builder fetching from message

### Patch Changes

- Updated dependencies [babe816f8]
- Updated dependencies [b440d98be]
- Updated dependencies [0cf692e73]
  - @hyperlane-xyz/core@3.13.0
  - @hyperlane-xyz/utils@3.13.0

## 3.12.0

### Minor Changes

- 69de68a66: Implement aggregation and multisig ISM metadata encoding

### Patch Changes

- eba393680: Exports submitter and transformer props types.
- Updated dependencies [69de68a66]
  - @hyperlane-xyz/utils@3.12.0
  - @hyperlane-xyz/core@3.12.0

## 3.11.1

### Patch Changes

- c900da187: Workaround TS bug in Safe protocol-lib
  - @hyperlane-xyz/core@3.11.1
  - @hyperlane-xyz/utils@3.11.1

## 3.11.0

### Minor Changes

- 811ecfbba: Add EvmCoreReader, minor updates.
- f8b6ea467: Update the warp-route-deployment.yaml to a more sensible schema. This schema sets us up to allow multi-chain collateral deployments. Removes intermediary config objects by using zod instead.
- d37cbab72: Adds modular transaction submission support for SDK clients, e.g. CLI.
- b6fdf2f7f: Implement XERC20 and FiatToken collateral warp routes
- 2db77f177: Added RPC `concurrency` property to `ChainMetadata`.
  Added `CrudModule` abstraction and related types.
  Removed `Fuel` ProtocolType.
- 3a08e31b6: Add EvmERC20WarpRouterReader to derive WarpConfig from TokenRouter address
- 917266dce: Add --self-relay to CLI commands
- aab63d466: Adding ICA for governance
- b63714ede: Convert all public hyperlane npm packages from CJS to pure ESM
- 3528b281e: Remove consts such as chainMetadata from SDK
- 450e8e0d5: Migrate fork util from CLI to SDK. Anvil IP & Port are now optionally passed into fork util by client.
- af2634207: Moved Hook/ISM config stringify into a general object stringify utility.

### Patch Changes

- a86a8296b: Removes Gnosis safe util from infra in favor of SDK
- 2e439423e: Allow gasLimit overrides in the SDK/CLI for deploy txs
- Updated dependencies [b6fdf2f7f]
- Updated dependencies [b63714ede]
- Updated dependencies [2b3f75836]
- Updated dependencies [af2634207]
  - @hyperlane-xyz/core@3.11.0
  - @hyperlane-xyz/utils@3.11.0

## 3.10.0

### Minor Changes

- 96485144a: SDK support for ICA deployment and operation.
- 38358ecec: Deprecate Polygon Mumbai testnet (soon to be replaced by Polygon Amoy testnet)
- ed0d4188c: Fixed an issue where warp route verification would fail at deploy time due to a mismatch between the SDK's intermediary contract representation and actual contract name.
  Enabled the ContractVerifier to pick up explorer API keys from the configured chain metadata. This allows users to provide their own explorer API keys in custom `chains.yaml` files.
- 4e7a43be6: Replace Debug logger with Pino

### Patch Changes

- Updated dependencies [96485144a]
- Updated dependencies [38358ecec]
- Updated dependencies [4e7a43be6]
  - @hyperlane-xyz/utils@3.10.0
  - @hyperlane-xyz/core@3.10.0

## 3.9.0

### Minor Changes

- 11f257ebc: Add Yield Routes to CLI

### Patch Changes

- @hyperlane-xyz/core@3.9.0
- @hyperlane-xyz/utils@3.9.0

## 3.8.2

### Patch Changes

- @hyperlane-xyz/core@3.8.2
- @hyperlane-xyz/utils@3.8.2

## 3.8.1

### Patch Changes

- 5daaae274: Prevent warp transfers to zero-ish addresses
- Updated dependencies [5daaae274]
  - @hyperlane-xyz/utils@3.8.1
  - @hyperlane-xyz/core@3.8.1

## 3.8.0

### Minor Changes

- 9681df08d: **New Feature**: Add transaction fee estimators to the SDK
  **Breaking change**: Token Adapter `quoteGasPayment` method renamed to `quoteTransferRemoteGas` for clarity.
- 9681df08d: Remove support for goerli networks (including optimismgoerli, arbitrumgoerli, lineagoerli and polygonzkevmtestnet)
- 9681df08d: Enabled verification of contracts as part of the deployment flow.
  - Solidity build artifact is now included as part of the `@hyperlane-xyz/core` package.
  - Updated the `HyperlaneDeployer` to perform contract verification immediately after deploying a contract. A default verifier is instantiated using the core build artifact.
  - Updated the `HyperlaneIsmFactory` to re-use the `HyperlaneDeployer` for deployment where possible.
  - Minor logging improvements throughout deployers.

- 9681df08d: Add `WarpCore`, `Token`, and `TokenAmount` classes for interacting with Warp Route instances.

  _Breaking change_: The params to the `IHypTokenAdapter` `populateTransferRemoteTx` method have changed. `txValue` has been replaced with `interchainGas`.

### Patch Changes

- 9681df08d: Support configuring non-EVM IGP destinations
- 9681df08d: Removed basegoerli and moonbasealpha testnets
- 9681df08d: Add logos for plume to SDK
- 9681df08d: TestRecipient as part of core deployer
- 9681df08d: Update viction validator set
- 9681df08d: Minor fixes for SDK cosmos logos
- 9681df08d: Implement message id extraction for CosmWasmCoreAdapter
- 9681df08d: Patch transfer ownership in hook deployer
- Updated dependencies [9681df08d]
- Updated dependencies [9681df08d]
- Updated dependencies [9681df08d]
  - @hyperlane-xyz/core@3.8.0
  - @hyperlane-xyz/utils@3.8.0

## 3.7.0

### Minor Changes

- 54aeb6420: Added warp route artifacts type adopting registry schema

### Patch Changes

- 6f464eaed: Add logos for injective and nautilus
- 87151c62b: Bumped injective reorg period
- ab17af5f7: Updating HyperlaneIgpDeployer to configure storage gas oracles as part of deployment
- 7b40232af: Remove unhealthy zkevm rpc
  - @hyperlane-xyz/core@3.7.0
  - @hyperlane-xyz/utils@3.7.0

## 3.6.2

### Patch Changes

- @hyperlane-xyz/core@3.6.2
- @hyperlane-xyz/utils@3.6.2

## 3.6.1

### Patch Changes

- ae4476ad0: Bumped mantapacific reorgPeriod to 1, a reorg period in chain metadata is now required by infra.
- f3b7ddb69: Add optional grpcUrl field to ChainMetadata
- e4e4f93fc: Support pausable ISM in deployer and checker
- Updated dependencies [3c298d064]
- Updated dependencies [df24eec8b]
- Updated dependencies [78e50e7da]
- Updated dependencies [e4e4f93fc]
  - @hyperlane-xyz/utils@3.6.1
  - @hyperlane-xyz/core@3.6.1

## 3.6.0

### Minor Changes

- 0488ef31d: Add dsrv, staked and zeeprime as validators
- 8d8ba3f7a: HyperlaneIsmFactory is now wary of (try)getDomainId or (try)getChainName calls which may fail and handles them appropriately.

### Patch Changes

- 67a6d971e: Added `shouldRecover` flag to deployContractFromFactory so that the `TestRecipientDeployer` can deploy new contracts if it's not the owner of the prior deployments (We were recovering the SDK artifacts which meant the deployer won't be able to set the ISM as they needed)
- 612d4163a: Add mailbox version const to SDK
  - @hyperlane-xyz/core@3.6.0
  - @hyperlane-xyz/utils@3.6.0

## 3.5.1

### Patch Changes

- a04454d6d: Use getBalance instead of queryContractSmart for CwTokenAdapter
  - @hyperlane-xyz/core@3.5.1
  - @hyperlane-xyz/utils@3.5.1

## 3.5.0

### Minor Changes

- 655b6a0cd: Redeploy Routing ISM Factories

### Patch Changes

- 08ba0d32b: Remove dead arbitrum goerli explorer link"
- f7d285e3a: Adds Test Recipient addresses to the SDK artifacts
  - @hyperlane-xyz/core@3.5.0
  - @hyperlane-xyz/utils@3.5.0

## 3.4.0

### Minor Changes

- b832e57ae: Replace Fallback and Retry Providers with new SmartProvider with more effective fallback/retry logic

### Patch Changes

- 7919417ec: Granular control of updating predeployed routingIsms based on routing config mismatch
  - Add support for routingIsmDelta which filters out the incompatibility between the onchain deployed config and the desired config.
  - Based on the above, you either update the deployed Ism with new routes, delete old routes, change owners, etc.
  - `moduleMatchesConfig` uses the same
- fd4fc1898: - Upgrade Viem to 1.20.0
  - Add optional restUrls field to ChainMetadata
  - Add deepCopy util function
  - Add support for cosmos factory token addresses
- e06fe0b32: Supporting DefaultFallbackRoutingIsm through non-factory deployments
- 79c96d718: Remove healthy RPC URLs and remove NeutronTestnet
- Updated dependencies [fd4fc1898]
- Updated dependencies [e06fe0b32]
  - @hyperlane-xyz/utils@3.4.0
  - @hyperlane-xyz/core@3.4.0

## 3.3.0

### Patch Changes

- 7e620c9df: Allow CLI to accept hook as a config
- 350175581: Rename StaticProtocolFee hook to ProtocolFee for clarity
- 9f2c7ce7c: Removing agentStartBlocks and using mailbox.deployedBlock() instead
- Updated dependencies [350175581]
  - @hyperlane-xyz/core@3.3.0
  - @hyperlane-xyz/utils@3.3.0

## 3.2.0

### Minor Changes

- df693708b: Add support for all ISM types in CLI interactive config creation

### Patch Changes

- Updated dependencies [df34198d4]
  - @hyperlane-xyz/core@3.2.0
  - @hyperlane-xyz/utils@3.2.0

## 3.1.10

### Patch Changes

- Updated dependencies [c9e0aedae]
  - @hyperlane-xyz/core@3.1.10
  - @hyperlane-xyz/utils@3.1.10
