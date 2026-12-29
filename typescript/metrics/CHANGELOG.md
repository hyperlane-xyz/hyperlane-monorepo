# @hyperlane-xyz/metrics

## 1.0.8

### Patch Changes

- Updated dependencies [5ae28be]
- Updated dependencies [384d90e]
- Updated dependencies [9dac66d]
- Updated dependencies [d4c9095]
- Updated dependencies [b71af7e]
- Updated dependencies [c1c04ce]
- Updated dependencies [e3a8e29]
- Updated dependencies [4c5d2b2]
- Updated dependencies [4c5d2b2]
- Updated dependencies [a0c7cb8]
- Updated dependencies [369b16b]
  - @hyperlane-xyz/utils@46.1.0
  - @hyperlane-xyz/sdk@46.1.0
  - @hyperlane-xyz/core@12.4.0

## 1.0.7

### Patch Changes

- 1f31dfc: Routers over Aevo xERC20 tokens were given a `TokenStandard` of their own, `EvmHypAevoXERC20`, which broke an exhaustive `Record<TokenStandard, ...>` or `switch` over it, and an SDK without it did not parse a route config that carries it. `EvmHypAevoXERC20Adapter` reported the limits of such a router like those of any other xERC20 router, from its authority, its cap and the amount it had minted and not burned, which it read through the undocumented getter behind the exported `AEVO_OUTSTANDING_SELECTOR`. What the router had bridged was that amount, not the supply of the token. The authority, the cap and that amount were read at one block, the latest one as `getBlock('latest')` reported it, so that a block that changes them while they are read was not seen in part, and `getLimits()` returned the four limits of the router from them. The burn maximum of a router with a cap was its cap, or the amount minted and not burned where that was beyond the cap, as the token bounds a burn by that amount and not by the cap, so the burn limit never exceeded it. The amount minted and not burned was read only where a limit needed it: the mint maximum, which the authority and the cap alone decide, and the mint limit and the burn maximum of a router without a cap did not read it, so a failure to read it did not fail them. An Aevo router needed no approval of its token for itself from the sender, as the burn of the token took no allowance.

  `warp deploy` and a `warp apply` that adds a chain wrote the standard of each EVM xERC20 router from its token, as the exported `deriveEvmXERC20Standard` gave it: `EvmHypAevoXERC20` for an Aevo token, and `EvmHypVSXERC20` for a Velodrome token, which was written as `EvmHypXERC20` before. For a re-exported Velodrome route, `WarpCore` and the rebalancer then limited a transfer to half of the buffer cap of its router, and its balance and limits metrics were labelled `EvmHypVSXERC20` where they were labelled `xERC20` and `EvmHypXERC20`, with the router as the `wallet_address` of its balance metric in place of the xERC20 token. `warp deploy` resolved the standards of all its routers before it deployed any, and reused them for the registry config. A `warp apply` that adds a chain resolved the standards of the chains that already existed before it deployed any token router, and where the token of one could not be read it kept the standard of its registry token, with a warning, if that token was still the configured token and of its token type, and aborted if it was not. It resolved the standard of each new chain before deploying its router, so that a chain whose token could not be read, such as an Aevo token without the outstanding getter, failed alone: the other new chains were deployed and saved to the registry, and the command then reported the failed chain. A route that deployed all its new chains together, with a hybrid hook and ISM, resolved the standards of all of them before it deployed any.

  `warp read` logged the limits of an Aevo router in the same table as the other xERC20 routers, read through `getLimits()`. It warned of an xERC20 router whose limits it could not read and left it out of the table, instead of failing before it derived any config. `getXERC20Info` of `@hyperlane-xyz/metrics` read an Aevo token through `getLimits()`, so that its four limits came from one block.

  `deriveXERC20TokenType` and `deriveEvmXERC20Standard` threw an `Error`, not an `UnknownXERC20TypeError`, for a token behind an EIP-1967 proxy whose implementation had no bytecode, as they did for a token address without any, instead of reading it as a token of no known type. `warp read` and `warp check` failed for a route whose xERC20 proxy had an implementation without bytecode, where they had warned and skipped its xERC20 config. `deriveEvmXERC20Standard` threw an `Error` naming the token and the selector for an Aevo token without the getter behind `AEVO_OUTSTANDING_SELECTOR`, instead of answering `EvmHypAevoXERC20` for a router whose limits and bridged supply could not be read, so that `warp deploy` failed for such a token before deploying any router, and a `warp apply` that adds a chain failed the new chain of such a token alone.

  `contractDouble`, the typed partial test double of a contract, was exported from `@hyperlane-xyz/sdk` for the tests of other packages.

- Updated dependencies [ee9486d]
- Updated dependencies [ee9486d]
- Updated dependencies [5ad5b80]
- Updated dependencies [bb87f05]
- Updated dependencies [9ca9eaa]
- Updated dependencies [1f31dfc]
- Updated dependencies [27a97af]
- Updated dependencies [e4d30ea]
- Updated dependencies [cdeacee]
- Updated dependencies [d61a29e]
- Updated dependencies [ce47020]
- Updated dependencies [ce47020]
- Updated dependencies [45001f9]
- Updated dependencies [5e9627d]
- Updated dependencies [4ce76cb]
- Updated dependencies [f32ac07]
- Updated dependencies [9808703]
- Updated dependencies [8509874]
- Updated dependencies [c640d1f]
- Updated dependencies [a300484]
- Updated dependencies [e3b9c16]
- Updated dependencies [94917ea]
- Updated dependencies [b88e58c]
- Updated dependencies [d5e4e91]
- Updated dependencies [78deaf4]
- Updated dependencies [b60bcbb]
- Updated dependencies [e927ec6]
- Updated dependencies [e927ec6]
  - @hyperlane-xyz/core@12.4.0
  - @hyperlane-xyz/sdk@46.0.0
  - @hyperlane-xyz/utils@46.0.0

## 1.0.6

### Patch Changes

- c520224: Invariant regular expressions were reused across calls, redundant URL parsing was removed from RPC-header and explorer helpers, and independent token reads were overlapped with bounded concurrency and failure draining. URL normalization, validation, and dependent read ordering were preserved.
- Updated dependencies [d2ea605]
- Updated dependencies [bdeb314]
- Updated dependencies [048d1f3]
- Updated dependencies [f265d2f]
- Updated dependencies [fe5dfda]
- Updated dependencies [8b65668]
- Updated dependencies [aa84958]
- Updated dependencies [e48ffe7]
- Updated dependencies [4623acb]
- Updated dependencies [d0ec60c]
- Updated dependencies [63fa540]
- Updated dependencies [c520224]
- Updated dependencies [d770c3b]
- Updated dependencies [1baa78e]
- Updated dependencies [6e5db5f]
- Updated dependencies [7be44b5]
- Updated dependencies [9ef15ff]
- Updated dependencies [8868234]
- Updated dependencies [02c6ef4]
- Updated dependencies [2bc0b3e]
- Updated dependencies [48cd574]
  - @hyperlane-xyz/sdk@45.2.0
  - @hyperlane-xyz/core@12.3.0
  - @hyperlane-xyz/utils@45.2.0

## 1.0.5

### Patch Changes

- Updated dependencies [b6fdd2d]
- Updated dependencies [a7b65cb]
- Updated dependencies [1467e4c]
- Updated dependencies [a27ce72]
- Updated dependencies [4b0f32c]
- Updated dependencies [447569f]
- Updated dependencies [b43bc9f]
- Updated dependencies [0ceb556]
- Updated dependencies [7203aec]
- Updated dependencies [341418a]
- Updated dependencies [5c6593b]
- Updated dependencies [62225a3]
- Updated dependencies [0063de6]
- Updated dependencies [77dbf5d]
- Updated dependencies [5a8eed5]
- Updated dependencies [670000c]
- Updated dependencies [bfbb755]
  - @hyperlane-xyz/sdk@45.1.0
  - @hyperlane-xyz/utils@45.1.0
  - @hyperlane-xyz/core@12.2.0

## 1.0.4

### Patch Changes

- Updated dependencies [4efffd5]
- Updated dependencies [35d3002]
- Updated dependencies [fe26a26]
- Updated dependencies [19dbb59]
  - @hyperlane-xyz/sdk@45.0.1
  - @hyperlane-xyz/utils@45.0.1
  - @hyperlane-xyz/core@12.2.0

## 1.0.3

### Patch Changes

- a8d6bf0: Consolidated token balance and USD value into one INFO observation while retaining the separate value event at DEBUG, reducing repeated metric labels in monitor and rebalancer logs.
- a8d6bf0: Reused the collateral address from the current managed-lockbox balance observation when reading token metadata, avoiding a duplicate contract lookup while retaining fresh metadata and standalone lookup behavior.
- a8d6bf0: Resolved the xERC20 address once per limit observation instead of repeating the same read for each limit and label. Preserved fresh address and limit reads on every monitoring cycle.
- a8d6bf0: Moved per-chain value-at-risk success logs to debug level to reduce repeated log serialization and ingestion in warp monitors and rebalancers. Retained per-token balance/value observations at info level and preserved all metric series.
- Updated dependencies [e0d3394]
- Updated dependencies [b83bac5]
- Updated dependencies [9b9de8d]
- Updated dependencies [4975a40]
- Updated dependencies [d02c93e]
- Updated dependencies [ee50f43]
- Updated dependencies [12678bc]
- Updated dependencies [0aeb76a]
- Updated dependencies [9a59116]
- Updated dependencies [d26e4c4]
- Updated dependencies [ebf3922]
- Updated dependencies [87b2c63]
- Updated dependencies [28eda66]
- Updated dependencies [f05bb6d]
- Updated dependencies [8373a74]
- Updated dependencies [0015102]
- Updated dependencies [6f7b511]
- Updated dependencies [249517a]
- Updated dependencies [2762075]
- Updated dependencies [f9cf910]
- Updated dependencies [323faae]
- Updated dependencies [55e6699]
- Updated dependencies [e994943]
- Updated dependencies [28eda66]
- Updated dependencies [6eaa8c6]
- Updated dependencies [11d5de3]
- Updated dependencies [98ec7d5]
- Updated dependencies [2a938f3]
- Updated dependencies [43f89c6]
- Updated dependencies [4e2ab65]
- Updated dependencies [4c644c0]
- Updated dependencies [d26e4c4]
- Updated dependencies [692cdb4]
- Updated dependencies [ea5b010]
- Updated dependencies [b83bac5]
- Updated dependencies [67f3cd3]
  - @hyperlane-xyz/sdk@45.0.0
  - @hyperlane-xyz/core@12.2.0
  - @hyperlane-xyz/utils@45.0.0

## 1.0.2

### Patch Changes

- Updated dependencies [16df6ee]
  - @hyperlane-xyz/sdk@44.0.2
  - @hyperlane-xyz/utils@44.0.2
  - @hyperlane-xyz/core@12.1.0

## 1.0.1

### Patch Changes

- Updated dependencies [f269e03]
  - @hyperlane-xyz/sdk@44.0.1
  - @hyperlane-xyz/utils@44.0.1
  - @hyperlane-xyz/core@12.1.0

## 1.0.0

### Major Changes

- 6fbe5ad: The Starknet TypeScript stack was upgraded from starknet.js v7 to v8.9.2 to support the JSON-RPC v0.9 endpoints. Account and Contract call sites were migrated to the v8 options-object constructors, fee estimation was updated to the new resourceBounds shape, and dispatch-event parsing now passes the required ABI parser. Starknet wallet dependencies were upgraded for starknet.js v8 compatibility, and the minimum supported Node.js version is now 22 across published runtime dependents.

### Patch Changes

- Updated dependencies [85c44af]
- Updated dependencies [6fbe5ad]
  - @hyperlane-xyz/sdk@44.0.0
  - @hyperlane-xyz/utils@44.0.0
  - @hyperlane-xyz/core@12.1.0

## 0.2.40

### Patch Changes

- Updated dependencies [0848474]
- Updated dependencies [e76189e]
- Updated dependencies [3ced099]
- Updated dependencies [a00b342]
- Updated dependencies [b58c7eb]
- Updated dependencies [60fc463]
- Updated dependencies [8bcc7ab]
- Updated dependencies [7cf9c01]
- Updated dependencies [8d91ef8]
- Updated dependencies [11f2dee]
  - @hyperlane-xyz/sdk@43.0.0
  - @hyperlane-xyz/utils@43.0.0
  - @hyperlane-xyz/core@12.1.0

## 0.2.39

### Patch Changes

- Updated dependencies [1713edd]
- Updated dependencies [9003bab]
- Updated dependencies [aa29187]
- Updated dependencies [f0f8a56]
- Updated dependencies [1b136e1]
- Updated dependencies [1b136e1]
- Updated dependencies [1b136e1]
- Updated dependencies [9a8bb17]
  - @hyperlane-xyz/sdk@42.0.0
  - @hyperlane-xyz/utils@42.0.0
  - @hyperlane-xyz/core@12.1.0

## 0.2.38

### Patch Changes

- Updated dependencies [c201794]
  - @hyperlane-xyz/sdk@41.3.1
  - @hyperlane-xyz/utils@41.3.1
  - @hyperlane-xyz/core@12.1.0

## 0.2.37

### Patch Changes

- Updated dependencies [4a21153]
- Updated dependencies [c328efa]
- Updated dependencies [4a21153]
- Updated dependencies [4a21153]
- Updated dependencies [322a418]
- Updated dependencies [d5d7d1a]
  - @hyperlane-xyz/sdk@41.3.0
  - @hyperlane-xyz/utils@41.3.0
  - @hyperlane-xyz/core@12.1.0

## 0.2.36

### Patch Changes

- Updated dependencies [e7666ef]
- Updated dependencies [5fac94d]
- Updated dependencies [5899416]
- Updated dependencies [5fac94d]
  - @hyperlane-xyz/sdk@41.2.0
  - @hyperlane-xyz/core@12.1.0
  - @hyperlane-xyz/utils@41.2.0

## 0.2.35

### Patch Changes

- @hyperlane-xyz/sdk@41.1.0
- @hyperlane-xyz/utils@41.1.0
- @hyperlane-xyz/core@12.0.0

## 0.2.34

### Patch Changes

- Updated dependencies [0057c5d]
- Updated dependencies [fa19409]
- Updated dependencies [1a32515]
- Updated dependencies [1ba623d]
- Updated dependencies [fcb4331]
- Updated dependencies [eb24243]
- Updated dependencies [72738e2]
- Updated dependencies [fa19409]
- Updated dependencies [7846658]
- Updated dependencies [0765fe0]
- Updated dependencies [b1c6b7e]
- Updated dependencies [a09ba71]
- Updated dependencies [d9426bc]
  - @hyperlane-xyz/sdk@41.0.0
  - @hyperlane-xyz/utils@41.0.0
  - @hyperlane-xyz/core@12.0.0

## 0.2.33

### Patch Changes

- Updated dependencies [745fb77]
- Updated dependencies [745fb77]
- Updated dependencies [469da6d]
- Updated dependencies [745fb77]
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
- Updated dependencies [1cac66f]
- Updated dependencies [c0ca851]
- Updated dependencies [a7f757b]
- Updated dependencies [4acd9a6]
- Updated dependencies [c6a2f61]
  - @hyperlane-xyz/core@12.0.0
  - @hyperlane-xyz/sdk@40.0.0
  - @hyperlane-xyz/utils@40.0.0

## 0.2.32

### Patch Changes

- Updated dependencies [4976bb1]
- Updated dependencies [6c9210b]
- Updated dependencies [086ec59]
  - @hyperlane-xyz/sdk@39.1.0
  - @hyperlane-xyz/utils@39.1.0
  - @hyperlane-xyz/core@11.3.1

## 0.2.31

### Patch Changes

- 7e40466: PushGateway error propagation was fixed to reject every non-2xx or malformed response, including redirects, so batch monitoring jobs no longer report successful stale metric pushes.
- 496198d: An opt-in `throwOnError` option was added to `submitMetrics` so batch/CronJob callers can fail loudly when a PushGateway push errors or returns a non-2xx status instead of silently recording a successful run.
- Updated dependencies [f41f9fd]
- Updated dependencies [ba0e9c1]
- Updated dependencies [4ef1fde]
- Updated dependencies [43eb24a]
- Updated dependencies [406b5c7]
- Updated dependencies [11e215e]
- Updated dependencies [bf7c658]
- Updated dependencies [4bebbbf]
- Updated dependencies [735793b]
- Updated dependencies [2d398b9]
- Updated dependencies [15b249c]
- Updated dependencies [6967bef]
- Updated dependencies [213f626]
- Updated dependencies [3811ba9]
- Updated dependencies [6c2ca1d]
- Updated dependencies [1a31d04]
- Updated dependencies [9997aee]
  - @hyperlane-xyz/sdk@39.0.0
  - @hyperlane-xyz/utils@39.0.0
  - @hyperlane-xyz/core@11.3.1

## 0.2.30

### Patch Changes

- Updated dependencies [961a89d]
- Updated dependencies [2208b91]
- Updated dependencies [2208b91]
- Updated dependencies [2208b91]
- Updated dependencies [197b1e0]
- Updated dependencies [293abdc]
  - @hyperlane-xyz/sdk@38.0.0
  - @hyperlane-xyz/utils@38.0.0
  - @hyperlane-xyz/core@11.3.1

## 0.2.29

### Patch Changes

- Updated dependencies [92909f8]
- Updated dependencies [262073e]
- Updated dependencies [df34a68]
- Updated dependencies [262073e]
- Updated dependencies [af8e1f6]
- Updated dependencies [cc4bdb6]
- Updated dependencies [c7895b6]
- Updated dependencies [262073e]
- Updated dependencies [6e803be]
- Updated dependencies [cb0c7c9]
- Updated dependencies [a82c918]
- Updated dependencies [262073e]
- Updated dependencies [351cf01]
- Updated dependencies [5122e71]
- Updated dependencies [262073e]
- Updated dependencies [262073e]
- Updated dependencies [262073e]
- Updated dependencies [31f8b51]
- Updated dependencies [955281d]
- Updated dependencies [9c8b435]
  - @hyperlane-xyz/sdk@37.0.0
  - @hyperlane-xyz/utils@37.0.0
  - @hyperlane-xyz/core@11.3.1

## 0.2.28

### Patch Changes

- 5527cd0: Push gateway submission gained an optional `groupings` parameter and a new `deleteMetrics` helper, letting each metric be pushed under its own group and cleared independently via DELETE.
- Updated dependencies [d288e7b]
- Updated dependencies [d288e7b]
- Updated dependencies [d288e7b]
- Updated dependencies [019201a]
- Updated dependencies [cc722b8]
- Updated dependencies [9cd7606]
- Updated dependencies [2821252]
- Updated dependencies [a6a3a33]
- Updated dependencies [2821252]
- Updated dependencies [d288e7b]
- Updated dependencies [d288e7b]
- Updated dependencies [aa41ce4]
- Updated dependencies [2f9d783]
- Updated dependencies [9bdab1d]
- Updated dependencies [d288e7b]
- Updated dependencies [cf6857e]
- Updated dependencies [32b87ad]
- Updated dependencies [cf6857e]
  - @hyperlane-xyz/sdk@36.0.0
  - @hyperlane-xyz/utils@36.0.0
  - @hyperlane-xyz/core@11.3.1

## 0.2.27

### Patch Changes

- Updated dependencies [88e51ed]
- Updated dependencies [fb63f5f]
- Updated dependencies [889c68a]
- Updated dependencies [fb63f5f]
- Updated dependencies [92ef474]
- Updated dependencies [f0b325a]
- Updated dependencies [6db4aee]
- Updated dependencies [babb3d0]
- Updated dependencies [867ce3c]
- Updated dependencies [b77faf4]
- Updated dependencies [fb63f5f]
- Updated dependencies [fb63f5f]
  - @hyperlane-xyz/sdk@35.2.0
  - @hyperlane-xyz/utils@35.2.0
  - @hyperlane-xyz/core@11.3.1

## 0.2.26

### Patch Changes

- Updated dependencies [830ce1d]
- Updated dependencies [9cdf9eb]
  - @hyperlane-xyz/sdk@35.1.0
  - @hyperlane-xyz/utils@35.1.0
  - @hyperlane-xyz/core@11.3.1

## 0.2.25

### Patch Changes

- Updated dependencies [06a5b6b]
- Updated dependencies [da1cfb1]
- Updated dependencies [4bb1c3e]
- Updated dependencies [93c2290]
  - @hyperlane-xyz/sdk@35.0.1
  - @hyperlane-xyz/utils@35.0.1
  - @hyperlane-xyz/core@11.3.1

## 0.2.24

### Patch Changes

- Updated dependencies [38479d0]
- Updated dependencies [4adf279]
- Updated dependencies [7089676]
- Updated dependencies [44aa432]
- Updated dependencies [631d7e7]
- Updated dependencies [6c687ee]
- Updated dependencies [a8c9430]
  - @hyperlane-xyz/sdk@35.0.0
  - @hyperlane-xyz/utils@35.0.0
  - @hyperlane-xyz/core@11.3.1

## 0.2.23

### Patch Changes

- Updated dependencies [9a1ce26]
- Updated dependencies [f758a70]
- Updated dependencies [2151352]
- Updated dependencies [b8a600c]
  - @hyperlane-xyz/sdk@34.0.0
  - @hyperlane-xyz/utils@34.0.0
  - @hyperlane-xyz/core@11.3.1

## 0.2.22

### Patch Changes

- Updated dependencies [9ad1bd0]
- Updated dependencies [530f02e]
- Updated dependencies [9670e43]
- Updated dependencies [cc90a8f]
  - @hyperlane-xyz/sdk@33.1.1
  - @hyperlane-xyz/utils@33.1.1
  - @hyperlane-xyz/core@11.3.1

## 0.2.21

### Patch Changes

- Updated dependencies [6f4b790]
- Updated dependencies [bfe4d2e]
- Updated dependencies [6929388]
- Updated dependencies [47649b7]
- Updated dependencies [0b1c1d1]
- Updated dependencies [d9dec53]
  - @hyperlane-xyz/sdk@33.1.0
  - @hyperlane-xyz/utils@33.1.0
  - @hyperlane-xyz/core@11.3.1

## 0.2.20

### Patch Changes

- Updated dependencies [1f918d0]
- Updated dependencies [78199f4]
  - @hyperlane-xyz/sdk@33.0.2
  - @hyperlane-xyz/utils@33.0.2
  - @hyperlane-xyz/core@11.3.1

## 0.2.19

### Patch Changes

- Updated dependencies [a2081df]
- Updated dependencies [4c91737]
  - @hyperlane-xyz/sdk@33.0.1
  - @hyperlane-xyz/utils@33.0.1
  - @hyperlane-xyz/core@11.3.1

## 0.2.18

### Patch Changes

- Updated dependencies [dc8e560]
  - @hyperlane-xyz/sdk@33.0.0
  - @hyperlane-xyz/utils@33.0.0
  - @hyperlane-xyz/core@11.3.1

## 0.2.17

### Patch Changes

- Updated dependencies [611b911]
- Updated dependencies [c6de4c9]
  - @hyperlane-xyz/sdk@32.0.1
  - @hyperlane-xyz/utils@32.0.1
  - @hyperlane-xyz/core@11.3.1

## 0.2.16

### Patch Changes

- Updated dependencies [e4da110]
- Updated dependencies [d588eb5]
- Updated dependencies [ab17263]
- Updated dependencies [ebde778]
  - @hyperlane-xyz/sdk@32.0.0
  - @hyperlane-xyz/utils@32.0.0
  - @hyperlane-xyz/core@11.3.1

## 0.2.15

### Patch Changes

- Updated dependencies [f9c8f83]
  - @hyperlane-xyz/sdk@31.2.1
  - @hyperlane-xyz/utils@31.2.1
  - @hyperlane-xyz/core@11.3.1

## 0.2.14

### Patch Changes

- Updated dependencies [35fb5c8]
  - @hyperlane-xyz/sdk@31.2.0
  - @hyperlane-xyz/utils@31.2.0
  - @hyperlane-xyz/core@11.3.1

## 0.2.13

### Patch Changes

- Updated dependencies [8a082af]
- Updated dependencies [c8fe242]
- Updated dependencies [8a082af]
  - @hyperlane-xyz/sdk@31.1.0
  - @hyperlane-xyz/utils@31.1.0
  - @hyperlane-xyz/core@11.3.1

## 0.2.12

### Patch Changes

- Updated dependencies [d5168fc]
  - @hyperlane-xyz/utils@31.0.1
  - @hyperlane-xyz/core@11.3.1
  - @hyperlane-xyz/sdk@31.0.1

## 0.2.11

### Patch Changes

- Updated dependencies [44626fb]
- Updated dependencies [df33d41]
- Updated dependencies [4963b32]
- Updated dependencies [9003721]
- Updated dependencies [7ad1f9e]
- Updated dependencies [69e6b3f]
- Updated dependencies [fc0a1cf]
  - @hyperlane-xyz/sdk@31.0.0
  - @hyperlane-xyz/core@11.3.1
  - @hyperlane-xyz/utils@31.0.0

## 0.2.10

### Patch Changes

- Updated dependencies [26d682b]
  - @hyperlane-xyz/sdk@30.1.1
  - @hyperlane-xyz/utils@30.1.1
  - @hyperlane-xyz/core@11.3.0

## 0.2.9

### Patch Changes

- Updated dependencies [9ac480a]
- Updated dependencies [9eefa2d]
- Updated dependencies [4c4462f]
- Updated dependencies [696da11]
- Updated dependencies [71f0ca4]
- Updated dependencies [46dda6c]
- Updated dependencies [ac1acbb]
- Updated dependencies [d38fad1]
- Updated dependencies [cfed1d2]
- Updated dependencies [9061916]
- Updated dependencies [2057d1a]
- Updated dependencies [d41d088]
- Updated dependencies [e1f35a7]
- Updated dependencies [b691b87]
- Updated dependencies [7018cc6]
- Updated dependencies [ef4399b]
- Updated dependencies [3fef31c]
- Updated dependencies [d98726f]
- Updated dependencies [40356c6]
- Updated dependencies [6f8c503]
- Updated dependencies [f2749a6]
- Updated dependencies [5eae48e]
- Updated dependencies [6bd4fd1]
- Updated dependencies [57e46b1]
- Updated dependencies [993de2b]
- Updated dependencies [b5f897c]
- Updated dependencies [9515191]
  - @hyperlane-xyz/core@11.3.0
  - @hyperlane-xyz/sdk@30.1.0
  - @hyperlane-xyz/utils@30.1.0

## 0.2.8

### Patch Changes

- 7646819: Fixed metrics server startup to validate `PROMETHEUS_PORT` before listening and throw a clear error for empty, non-numeric, or out-of-range values.
- Updated dependencies [ac297da]
- Updated dependencies [77db719]
- Updated dependencies [e1ed158]
- Updated dependencies [d0dbf1a]
- Updated dependencies [95c2891]
- Updated dependencies [7646819]
  - @hyperlane-xyz/core@11.2.0
  - @hyperlane-xyz/sdk@30.0.0
  - @hyperlane-xyz/utils@30.0.0

## 0.2.7

### Patch Changes

- Updated dependencies [a8192d7]
- Updated dependencies [a891402]
  - @hyperlane-xyz/sdk@29.1.0
  - @hyperlane-xyz/utils@29.1.0
  - @hyperlane-xyz/core@11.1.0

## 0.2.6

### Patch Changes

- Updated dependencies [96508ed]
  - @hyperlane-xyz/sdk@29.0.1
  - @hyperlane-xyz/utils@29.0.1
  - @hyperlane-xyz/core@11.1.0

## 0.2.5

### Patch Changes

- 084c6b6: The TypeScript packages were updated to support TypeScript 6.0 and to make ambient type loading explicit so the future TypeScript 7.0 upgrade is smoother.
- Updated dependencies [cc6d57b]
- Updated dependencies [3c6b1ad]
- Updated dependencies [084c6b6]
  - @hyperlane-xyz/sdk@29.0.0
  - @hyperlane-xyz/utils@29.0.0
  - @hyperlane-xyz/core@11.1.0

## 0.2.4

### Patch Changes

- Updated dependencies [6c715a7]
- Updated dependencies [6c715a7]
- Updated dependencies [2e622e8]
- Updated dependencies [e93a4c8]
  - @hyperlane-xyz/core@11.1.0
  - @hyperlane-xyz/sdk@28.1.0
  - @hyperlane-xyz/utils@28.1.0

## 0.2.3

### Patch Changes

- Updated dependencies [b9c6844]
- Updated dependencies [5a5d172]
- Updated dependencies [a4a74d8]
  - @hyperlane-xyz/sdk@28.0.0
  - @hyperlane-xyz/core@11.0.3
  - @hyperlane-xyz/utils@28.0.0

## 0.2.2

### Patch Changes

- Updated dependencies [de5f6b5]
- Updated dependencies [a1f9e41]
- Updated dependencies [b892e61]
- Updated dependencies [7af7728]
  - @hyperlane-xyz/sdk@27.1.0
  - @hyperlane-xyz/utils@27.1.0
  - @hyperlane-xyz/core@11.0.2

## 0.2.1

### Patch Changes

- Updated dependencies [f2620a1]
- Updated dependencies [f7ebf6c]
- Updated dependencies [8a6f742]
- Updated dependencies [b05e242]
- Updated dependencies [aee625c]
  - @hyperlane-xyz/sdk@27.0.0
  - @hyperlane-xyz/core@11.0.2
  - @hyperlane-xyz/utils@27.0.0

## 0.2.0

### Minor Changes

- 1d116d8: Added Tron ProtocolType & deprecated Tron TechnicalStack. Add support for TronLink wallet in the widgets.

### Patch Changes

- Updated dependencies [43255a9]
- Updated dependencies [06aacac]
- Updated dependencies [763a264]
- Updated dependencies [1d116d8]
  - @hyperlane-xyz/sdk@26.0.0
  - @hyperlane-xyz/utils@26.0.0
  - @hyperlane-xyz/core@11.0.1

## 0.1.11

### Patch Changes

- Updated dependencies [c2304d3]
- Updated dependencies [cd1c28a]
- Updated dependencies [69b48fa]
- Updated dependencies [048df98]
- Updated dependencies [840fb33]
  - @hyperlane-xyz/sdk@25.5.0
  - @hyperlane-xyz/utils@25.5.0
  - @hyperlane-xyz/core@11.0.1

## 0.1.10

### Patch Changes

- Updated dependencies [5a7efbb]
  - @hyperlane-xyz/sdk@25.4.1
  - @hyperlane-xyz/utils@25.4.1
  - @hyperlane-xyz/core@11.0.1

## 0.1.9

### Patch Changes

- Updated dependencies [1f021bf]
- Updated dependencies [d4a5026]
- Updated dependencies [934d857]
- Updated dependencies [1f3a0e6]
- Updated dependencies [027eeac]
- Updated dependencies [942bbfb]
- Updated dependencies [a3f7fd3]
- Updated dependencies [2a6bd61]
  - @hyperlane-xyz/utils@25.4.0
  - @hyperlane-xyz/sdk@25.4.0
  - @hyperlane-xyz/core@11.0.1

## 0.1.8

### Patch Changes

- Updated dependencies [521d42b]
  - @hyperlane-xyz/core@10.2.0
  - @hyperlane-xyz/sdk@25.3.2
  - @hyperlane-xyz/utils@25.3.2

## 0.1.7

### Patch Changes

- @hyperlane-xyz/sdk@25.3.1
- @hyperlane-xyz/utils@25.3.1
- @hyperlane-xyz/core@10.1.5

## 0.1.6

### Patch Changes

- Updated dependencies [aea767c]
  - @hyperlane-xyz/sdk@25.3.0
  - @hyperlane-xyz/utils@25.3.0
  - @hyperlane-xyz/core@10.1.5

## 0.1.5

### Patch Changes

- Updated dependencies [215dff0]
- Updated dependencies [d2f75a1]
- Updated dependencies [360db52]
- Updated dependencies [18ec479]
- Updated dependencies [795d93e]
- Updated dependencies [e143956]
- Updated dependencies [ccd638d]
- Updated dependencies [c61d612]
- Updated dependencies [c2affe2]
  - @hyperlane-xyz/sdk@25.2.0
  - @hyperlane-xyz/utils@25.2.0
  - @hyperlane-xyz/core@10.1.5

## 0.1.4

### Patch Changes

- Updated dependencies [b930534]
- Updated dependencies [a18d0e6]
  - @hyperlane-xyz/sdk@25.1.0
  - @hyperlane-xyz/utils@25.1.0
  - @hyperlane-xyz/core@10.1.5

## 0.1.3

### Patch Changes

- Updated dependencies [52ce778]
- Updated dependencies [aaabbad]
  - @hyperlane-xyz/utils@25.0.0
  - @hyperlane-xyz/sdk@25.0.0
  - @hyperlane-xyz/core@10.1.5

## 0.1.2

### Patch Changes

- Updated dependencies [57461b2]
- Updated dependencies [d580bb6]
- Updated dependencies [50868ce]
- Updated dependencies [b05e9f8]
- Updated dependencies [f44c2b4]
- Updated dependencies [9dc71fe]
- Updated dependencies [bde05e9]
- Updated dependencies [d0b8c24]
- Updated dependencies [4de5071]
  - @hyperlane-xyz/utils@24.0.0
  - @hyperlane-xyz/sdk@24.0.0
  - @hyperlane-xyz/core@10.1.5

## 0.1.1

### Patch Changes

- Updated dependencies [d1d90d2]
- Updated dependencies [52fd0f8]
- Updated dependencies [7c22cff]
- Updated dependencies [52fd0f8]
- Updated dependencies [52fd0f8]
- Updated dependencies [a10cfc8]
- Updated dependencies [6ddef74]
- Updated dependencies [80f3635]
- Updated dependencies [576cd95]
- Updated dependencies [9aa93f4]
- Updated dependencies [42b72c3]
- Updated dependencies [a5d6cae]
  - @hyperlane-xyz/sdk@23.0.0
  - @hyperlane-xyz/utils@23.0.0
  - @hyperlane-xyz/core@10.1.5

## 0.1.0

### Minor Changes

- b892d63: Created new `@hyperlane-xyz/metrics` package to consolidate Prometheus metric utilities across the monorepo. Includes shared gauge definitions, metric update functions, balance utilities, metrics server, pushgateway utilities, and types. Added `tryFn` utility to `@hyperlane-xyz/utils`.

### Patch Changes

- Updated dependencies [c6a6d5f]
- Updated dependencies [4c58992]
- Updated dependencies [99948bc]
- Updated dependencies [99948bc]
- Updated dependencies [b0e9d48]
- Updated dependencies [66ef635]
- Updated dependencies [7f31d77]
- Updated dependencies [7a0a9e4]
- Updated dependencies [3aec1c4]
- Updated dependencies [b892d63]
  - @hyperlane-xyz/sdk@22.0.0
  - @hyperlane-xyz/utils@22.0.0
  - @hyperlane-xyz/core@10.1.5
