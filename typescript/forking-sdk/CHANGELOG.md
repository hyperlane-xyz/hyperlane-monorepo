# @hyperlane-xyz/forking-sdk

## 10.0.5

### Patch Changes

- 5ae28be: A `sleepWithSignal(ms, signal?)` helper was added alongside `sleep`: when the signal is already aborted or aborts during the wait, the timer is cleared and the returned promise rejects with the signal's reason unchanged. `sleep` itself is unchanged. The forking SDK's readiness polling now waits through `sleepWithSignal` instead of a private copy, and still rejects with an `Error` when aborted with a non-`Error` reason.
- Updated dependencies [5ae28be]
- Updated dependencies [d4c9095]
- Updated dependencies [c3235bc]
- Updated dependencies [369b16b]
  - @hyperlane-xyz/utils@46.1.0
  - @hyperlane-xyz/provider-sdk@12.0.0

## 10.0.4

### Patch Changes

- Updated dependencies [ce47020]
- Updated dependencies [4ce76cb]
- Updated dependencies [f32ac07]
- Updated dependencies [e927ec6]
- Updated dependencies [e927ec6]
  - @hyperlane-xyz/utils@46.0.0
  - @hyperlane-xyz/provider-sdk@11.0.4

## 10.0.3

### Patch Changes

- Updated dependencies [aa84958]
- Updated dependencies [c520224]
  - @hyperlane-xyz/utils@45.2.0
  - @hyperlane-xyz/provider-sdk@11.0.3

## 10.0.2

### Patch Changes

- @hyperlane-xyz/utils@45.1.0
- @hyperlane-xyz/provider-sdk@11.0.2

## 10.0.1

### Patch Changes

- @hyperlane-xyz/utils@45.0.1
- @hyperlane-xyz/provider-sdk@11.0.1

## 10.0.0

### Major Changes

- e3844b0: The forking SDK was migrated to the stricter shared TypeScript configuration.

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

## 9.0.2

### Patch Changes

- @hyperlane-xyz/utils@44.0.2
- @hyperlane-xyz/provider-sdk@10.0.2

## 9.0.1

### Patch Changes

- Updated dependencies [f269e03]
  - @hyperlane-xyz/provider-sdk@10.0.1
  - @hyperlane-xyz/utils@44.0.1

## 9.0.0

### Major Changes

- 6fbe5ad: The Starknet TypeScript stack was upgraded from starknet.js v7 to v8.9.2 to support the JSON-RPC v0.9 endpoints. Account and Contract call sites were migrated to the v8 options-object constructors, fee estimation was updated to the new resourceBounds shape, and dispatch-event parsing now passes the required ABI parser. Starknet wallet dependencies were upgraded for starknet.js v8 compatibility, and the minimum supported Node.js version is now 22 across published runtime dependents.

### Patch Changes

- Updated dependencies [6fbe5ad]
  - @hyperlane-xyz/utils@44.0.0
  - @hyperlane-xyz/provider-sdk@10.0.0

## 8.1.5

### Patch Changes

- Updated dependencies [8bcc7ab]
- Updated dependencies [7cf9c01]
  - @hyperlane-xyz/provider-sdk@9.0.0
  - @hyperlane-xyz/utils@43.0.0

## 8.1.4

### Patch Changes

- @hyperlane-xyz/utils@42.0.0
- @hyperlane-xyz/provider-sdk@8.1.3

## 8.1.3

### Patch Changes

- @hyperlane-xyz/utils@41.3.1
- @hyperlane-xyz/provider-sdk@8.1.2

## 8.1.2

### Patch Changes

- @hyperlane-xyz/utils@41.3.0
- @hyperlane-xyz/provider-sdk@8.1.1

## 8.1.1

### Patch Changes

- Updated dependencies [bd4e5f0]
  - @hyperlane-xyz/provider-sdk@8.1.0
  - @hyperlane-xyz/utils@41.2.0

## 8.1.0

### Minor Changes

- 0adcbb2: Added local mainnet forking support for Solana (Sealevel) warp routes and made the `warp fork` engine VM-agnostic.

  - Introduced `@hyperlane-xyz/forking-sdk`, a VM-agnostic forking abstraction: the `IForkManager<TConfig>` interface, a `ForkManagerRegistry` keyed by `ProtocolType`, a `buildForkedChainMetadata` orchestration routine, and readiness/port helpers. Depends only on `@hyperlane-xyz/provider-sdk` and `@hyperlane-xyz/utils`.
  - Added a node-only `@hyperlane-xyz/sealevel-sdk/fork` subpath (isolated from the main entry so browser/edge consumers are unaffected): a mode-typed `SurfpoolNode` controller (fork/network/offline) that runs a locally-installed `surfpool` binary, an `SvmForkManager` that forks a Solana RPC via surfpool and replays `PrintableSvmTransaction[]` governance txs under skip-signature-verification, and an `SvmRawForkConfigSchema` fork-config parser.
  - Reworked the CLI `warp fork` command to dispatch per protocol through `forking-sdk`: EVM chains fork with anvil (extracted into an `EvmForkManager`, behavior unchanged) and Sealevel chains fork with surfpool, with per-protocol fork-config parsing. A Sealevel warp route can now be forked and its governance transactions replayed and validated with `warp check` before being submitted on-chain or through a Squads multisig.
  - Hardened the `HttpServer.start()` used to serve the forked registry: it now awaits the `listening` event and rejects on a bind failure (instead of only logging), so a caller can observe the failure and tear down. The CLI `warp fork` command uses this to kill every fork node if the registry server cannot start, and redacts the upstream RPC URL (which may carry credentials) from any surfaced anvil error.
  - Note: `warp fork` on a Sealevel route requires a locally-installed `surfpool` binary (`>= 1.5.0`) on `PATH` — there is no Docker fallback in the CLI. Install a pinned, checksum-verified `surfpool` release (`>= 1.5.0`) from https://github.com/txtx/surfpool/releases (verify the archive's SHA-256) rather than piping the mutable installer to a shell. The `surfpool/surfpool:1.5.0` Docker image is used only by the SDK's own test suite.

### Patch Changes

- @hyperlane-xyz/utils@41.1.0
- @hyperlane-xyz/provider-sdk@8.0.4
