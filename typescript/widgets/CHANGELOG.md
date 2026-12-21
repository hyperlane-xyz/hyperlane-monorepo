# @hyperlane-xyz/widgets

## 46.1.0

### Patch Changes

- Updated dependencies [5ae28be]
- Updated dependencies [384d90e]
- Updated dependencies [825ce9b]
- Updated dependencies [9dac66d]
- Updated dependencies [d4c9095]
- Updated dependencies [73d6d9b]
- Updated dependencies [b71af7e]
- Updated dependencies [c1c04ce]
- Updated dependencies [e3a8e29]
- Updated dependencies [4c5d2b2]
- Updated dependencies [4c5d2b2]
- Updated dependencies [a0c7cb8]
- Updated dependencies [c3235bc]
- Updated dependencies [369b16b]
  - @hyperlane-xyz/utils@46.1.0
  - @hyperlane-xyz/sdk@46.1.0
  - @hyperlane-xyz/aleo-sdk@46.1.0
  - @hyperlane-xyz/radix-sdk@46.1.0
  - @hyperlane-xyz/provider-sdk@12.0.0
  - @hyperlane-xyz/cosmos-sdk@46.1.0
  - @hyperlane-xyz/tron-sdk@26.2.0

## 46.0.0

### Patch Changes

- 09e9af3: The Storybook dev tooling was upgraded from 7.6 to 8.6 and vite from 5 to 6.4, which removes dev dependencies affected by the tar, vite and esbuild advisories.
- 88f7b32: Fixed the Storybook build, and listed the MessageTimeline, Tooltip and ChainSearchMenu control choices in their stories since react-docgen doesn't infer them.
- e927ec6: The yaml dependency was updated from 2.4.5 to 2.9.1, which fixes a stack overflow when parsing deeply nested YAML collections (GHSA-48c2-rrv3-qjmp).
- Updated dependencies [ee9486d]
- Updated dependencies [5ad5b80]
- Updated dependencies [bb87f05]
- Updated dependencies [9ca9eaa]
- Updated dependencies [1f31dfc]
- Updated dependencies [27a97af]
- Updated dependencies [e4d30ea]
- Updated dependencies [cdeacee]
- Updated dependencies [e40bf51]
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
- Updated dependencies [e40bf51]
- Updated dependencies [e40bf51]
- Updated dependencies [d5e4e91]
- Updated dependencies [78deaf4]
- Updated dependencies [b60bcbb]
- Updated dependencies [e927ec6]
- Updated dependencies [e927ec6]
  - @hyperlane-xyz/sdk@46.0.0
  - @hyperlane-xyz/tron-sdk@26.1.0
  - @hyperlane-xyz/utils@46.0.0
  - @hyperlane-xyz/aleo-sdk@46.0.0
  - @hyperlane-xyz/provider-sdk@11.0.4
  - @hyperlane-xyz/cosmos-sdk@46.0.0
  - @hyperlane-xyz/radix-sdk@46.0.0

## 45.2.0

### Patch Changes

- Updated dependencies [d2ea605]
- Updated dependencies [bdeb314]
- Updated dependencies [f265d2f]
- Updated dependencies [fe5dfda]
- Updated dependencies [8b65668]
- Updated dependencies [aa84958]
- Updated dependencies [d0ec60c]
- Updated dependencies [63fa540]
- Updated dependencies [c520224]
- Updated dependencies [d770c3b]
- Updated dependencies [1baa78e]
- Updated dependencies [6e5db5f]
- Updated dependencies [7be44b5]
- Updated dependencies [9ef15ff]
- Updated dependencies [48cd574]
  - @hyperlane-xyz/sdk@45.2.0
  - @hyperlane-xyz/utils@45.2.0
  - @hyperlane-xyz/aleo-sdk@45.2.0
  - @hyperlane-xyz/cosmos-sdk@45.2.0
  - @hyperlane-xyz/radix-sdk@45.2.0
  - @hyperlane-xyz/tron-sdk@26.0.3
  - @hyperlane-xyz/provider-sdk@11.0.3

## 45.1.0

### Patch Changes

- Updated dependencies [78a31fa]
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
  - @hyperlane-xyz/aleo-sdk@45.1.0
  - @hyperlane-xyz/sdk@45.1.0
  - @hyperlane-xyz/cosmos-sdk@45.1.0
  - @hyperlane-xyz/radix-sdk@45.1.0
  - @hyperlane-xyz/utils@45.1.0
  - @hyperlane-xyz/provider-sdk@11.0.2
  - @hyperlane-xyz/tron-sdk@26.0.2

## 45.0.1

### Patch Changes

- Updated dependencies [4efffd5]
- Updated dependencies [35d3002]
- Updated dependencies [fe26a26]
- Updated dependencies [19dbb59]
  - @hyperlane-xyz/sdk@45.0.1
  - @hyperlane-xyz/aleo-sdk@45.0.1
  - @hyperlane-xyz/cosmos-sdk@45.0.1
  - @hyperlane-xyz/radix-sdk@45.0.1
  - @hyperlane-xyz/utils@45.0.1
  - @hyperlane-xyz/provider-sdk@11.0.1
  - @hyperlane-xyz/tron-sdk@26.0.1

## 45.0.0

### Patch Changes

- 12678bc: Added opt-in Sealevel v1 sending and configurable receipt reads per chain. V1 transactions moved compute limits and priority fees into the header and enforced version-specific size limits, while other SVMs retained v0 defaults.

  Separated v1 sending activation from RPC read support, preserved v0 offline governance, and carried caller-configured heap and loaded-data budgets across transaction versions.

- 9a59116: Updated Solana clients to versions with transaction v1 codecs while preserving existing transaction-version defaults.
- 8a57f39: A Starknet paymaster provider factory was added for custom chains without paymaster metadata.
- Updated dependencies [c52b728]
- Updated dependencies [a90a845]
- Updated dependencies [e0d3394]
- Updated dependencies [4975a40]
- Updated dependencies [b83bac5]
- Updated dependencies [9b9de8d]
- Updated dependencies [4975a40]
- Updated dependencies [d02c93e]
- Updated dependencies [ee50f43]
- Updated dependencies [12678bc]
- Updated dependencies [1c1737e]
- Updated dependencies [9a59116]
- Updated dependencies [d26e4c4]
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
- Updated dependencies [4ad4577]
- Updated dependencies [1925ccb]
- Updated dependencies [8d0af67]
- Updated dependencies [f64f992]
- Updated dependencies [9488623]
- Updated dependencies [47d25a1]
- Updated dependencies [d26e4c4]
- Updated dependencies [692cdb4]
- Updated dependencies [ea5b010]
- Updated dependencies [b83bac5]
- Updated dependencies [67f3cd3]
  - @hyperlane-xyz/aleo-sdk@45.0.0
  - @hyperlane-xyz/sdk@45.0.0
  - @hyperlane-xyz/provider-sdk@11.0.0
  - @hyperlane-xyz/utils@45.0.0
  - @hyperlane-xyz/cosmos-sdk@45.0.0
  - @hyperlane-xyz/radix-sdk@45.0.0
  - @hyperlane-xyz/tron-sdk@26.0.0

## 44.0.2

### Patch Changes

- 16df6ee: Bumped the @hyperlane-xyz/registry catalog pin to 26.1.0 and released the exact-pin cascade through tron-sdk, deploy-sdk, sdk, and widgets.
- Updated dependencies [16df6ee]
  - @hyperlane-xyz/tron-sdk@25.0.2
  - @hyperlane-xyz/sdk@44.0.2
  - @hyperlane-xyz/aleo-sdk@44.0.2
  - @hyperlane-xyz/cosmos-sdk@44.0.2
  - @hyperlane-xyz/radix-sdk@44.0.2
  - @hyperlane-xyz/utils@44.0.2
  - @hyperlane-xyz/provider-sdk@10.0.2

## 44.0.1

### Patch Changes

- Updated dependencies [f269e03]
  - @hyperlane-xyz/provider-sdk@10.0.1
  - @hyperlane-xyz/sdk@44.0.1
  - @hyperlane-xyz/aleo-sdk@44.0.1
  - @hyperlane-xyz/cosmos-sdk@44.0.1
  - @hyperlane-xyz/radix-sdk@44.0.1
  - @hyperlane-xyz/tron-sdk@25.0.1
  - @hyperlane-xyz/utils@44.0.1

## 44.0.0

### Major Changes

- 6fbe5ad: The Starknet TypeScript stack was upgraded from starknet.js v7 to v8.9.2 to support the JSON-RPC v0.9 endpoints. Account and Contract call sites were migrated to the v8 options-object constructors, fee estimation was updated to the new resourceBounds shape, and dispatch-event parsing now passes the required ABI parser. Starknet wallet dependencies were upgraded for starknet.js v8 compatibility, and the minimum supported Node.js version is now 22 across published runtime dependents.

### Patch Changes

- Updated dependencies [85c44af]
- Updated dependencies [6fbe5ad]
  - @hyperlane-xyz/sdk@44.0.0
  - @hyperlane-xyz/utils@44.0.0
  - @hyperlane-xyz/provider-sdk@10.0.0
  - @hyperlane-xyz/tron-sdk@25.0.0
  - @hyperlane-xyz/aleo-sdk@44.0.0
  - @hyperlane-xyz/cosmos-sdk@44.0.0
  - @hyperlane-xyz/radix-sdk@44.0.0

## 43.0.0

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
  - @hyperlane-xyz/provider-sdk@9.0.0
  - @hyperlane-xyz/utils@43.0.0
  - @hyperlane-xyz/aleo-sdk@43.0.0
  - @hyperlane-xyz/cosmos-sdk@43.0.0
  - @hyperlane-xyz/radix-sdk@43.0.0
  - @hyperlane-xyz/tron-sdk@24.2.1

## 42.0.0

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
  - @hyperlane-xyz/tron-sdk@24.2.0
  - @hyperlane-xyz/aleo-sdk@42.0.0
  - @hyperlane-xyz/cosmos-sdk@42.0.0
  - @hyperlane-xyz/radix-sdk@42.0.0
  - @hyperlane-xyz/utils@42.0.0
  - @hyperlane-xyz/provider-sdk@8.1.3

## 41.3.1

### Patch Changes

- Updated dependencies [c201794]
  - @hyperlane-xyz/sdk@41.3.1
  - @hyperlane-xyz/aleo-sdk@41.3.1
  - @hyperlane-xyz/cosmos-sdk@41.3.1
  - @hyperlane-xyz/radix-sdk@41.3.1
  - @hyperlane-xyz/utils@41.3.1
  - @hyperlane-xyz/provider-sdk@8.1.2
  - @hyperlane-xyz/tron-sdk@24.1.5

## 41.3.0

### Patch Changes

- Updated dependencies [4a21153]
- Updated dependencies [c328efa]
- Updated dependencies [4a21153]
- Updated dependencies [4a21153]
- Updated dependencies [322a418]
- Updated dependencies [d5d7d1a]
  - @hyperlane-xyz/sdk@41.3.0
  - @hyperlane-xyz/aleo-sdk@41.3.0
  - @hyperlane-xyz/cosmos-sdk@41.3.0
  - @hyperlane-xyz/radix-sdk@41.3.0
  - @hyperlane-xyz/utils@41.3.0
  - @hyperlane-xyz/provider-sdk@8.1.1
  - @hyperlane-xyz/tron-sdk@24.1.4

## 41.2.0

### Patch Changes

- Updated dependencies [bd4e5f0]
- Updated dependencies [e7666ef]
- Updated dependencies [5fac94d]
- Updated dependencies [5899416]
- Updated dependencies [5fac94d]
  - @hyperlane-xyz/provider-sdk@8.1.0
  - @hyperlane-xyz/sdk@41.2.0
  - @hyperlane-xyz/aleo-sdk@41.2.0
  - @hyperlane-xyz/cosmos-sdk@41.2.0
  - @hyperlane-xyz/radix-sdk@41.2.0
  - @hyperlane-xyz/tron-sdk@24.1.3
  - @hyperlane-xyz/utils@41.2.0

## 41.1.0

### Patch Changes

- @hyperlane-xyz/sdk@41.1.0
- @hyperlane-xyz/aleo-sdk@41.1.0
- @hyperlane-xyz/cosmos-sdk@41.1.0
- @hyperlane-xyz/radix-sdk@41.1.0
- @hyperlane-xyz/utils@41.1.0
- @hyperlane-xyz/provider-sdk@8.0.4
- @hyperlane-xyz/tron-sdk@24.1.2

## 41.0.0

### Patch Changes

- Updated dependencies [178614d]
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
  - @hyperlane-xyz/aleo-sdk@41.0.0
  - @hyperlane-xyz/sdk@41.0.0
  - @hyperlane-xyz/utils@41.0.0
  - @hyperlane-xyz/cosmos-sdk@41.0.0
  - @hyperlane-xyz/provider-sdk@8.0.3
  - @hyperlane-xyz/radix-sdk@41.0.0
  - @hyperlane-xyz/tron-sdk@24.1.1

## 40.0.0

### Patch Changes

- Updated dependencies [745fb77]
- Updated dependencies [469da6d]
- Updated dependencies [745fb77]
- Updated dependencies [57b1e14]
- Updated dependencies [1cac66f]
- Updated dependencies [a7f757b]
- Updated dependencies [745fb77]
- Updated dependencies [4acd9a6]
- Updated dependencies [c6a2f61]
  - @hyperlane-xyz/sdk@40.0.0
  - @hyperlane-xyz/tron-sdk@24.1.0
  - @hyperlane-xyz/aleo-sdk@40.0.0
  - @hyperlane-xyz/cosmos-sdk@40.0.0
  - @hyperlane-xyz/radix-sdk@40.0.0
  - @hyperlane-xyz/utils@40.0.0
  - @hyperlane-xyz/provider-sdk@8.0.2

## 39.1.0

### Patch Changes

- Updated dependencies [4976bb1]
- Updated dependencies [6c9210b]
- Updated dependencies [086ec59]
  - @hyperlane-xyz/sdk@39.1.0
  - @hyperlane-xyz/utils@39.1.0
  - @hyperlane-xyz/radix-sdk@39.1.0
  - @hyperlane-xyz/aleo-sdk@39.1.0
  - @hyperlane-xyz/cosmos-sdk@39.1.0
  - @hyperlane-xyz/provider-sdk@8.0.1
  - @hyperlane-xyz/tron-sdk@24.0.1

## 39.0.0

### Patch Changes

- f41f9fd: Removed Aleo deployment artifacts, the Provable runtime, and the Shield wallet adapter from eager browser bundles. Lightweight constants and program metadata stayed synchronous, while browser providers and wallet integrations loaded their protocol runtimes on first use. Aleo mainnet and testnet runtimes were split so browser providers only downloaded the configured network.
- Updated dependencies [f41f9fd]
- Updated dependencies [ba0e9c1]
- Updated dependencies [4ef1fde]
- Updated dependencies [43eb24a]
- Updated dependencies [406b5c7]
- Updated dependencies [11e215e]
- Updated dependencies [bf7c658]
- Updated dependencies [4bebbbf]
- Updated dependencies [6f61265]
- Updated dependencies [1a31d04]
- Updated dependencies [735793b]
- Updated dependencies [2d398b9]
- Updated dependencies [15b249c]
- Updated dependencies [6967bef]
- Updated dependencies [213f626]
- Updated dependencies [3811ba9]
- Updated dependencies [6c2ca1d]
- Updated dependencies [1a31d04]
- Updated dependencies [9997aee]
  - @hyperlane-xyz/aleo-sdk@39.0.0
  - @hyperlane-xyz/sdk@39.0.0
  - @hyperlane-xyz/provider-sdk@8.0.0
  - @hyperlane-xyz/tron-sdk@24.0.0
  - @hyperlane-xyz/cosmos-sdk@39.0.0
  - @hyperlane-xyz/radix-sdk@39.0.0
  - @hyperlane-xyz/utils@39.0.0

## 38.0.0

### Patch Changes

- Updated dependencies [961a89d]
- Updated dependencies [2208b91]
- Updated dependencies [2208b91]
- Updated dependencies [2208b91]
- Updated dependencies [197b1e0]
- Updated dependencies [293abdc]
  - @hyperlane-xyz/sdk@38.0.0
  - @hyperlane-xyz/provider-sdk@7.2.0
  - @hyperlane-xyz/aleo-sdk@38.0.0
  - @hyperlane-xyz/cosmos-sdk@38.0.0
  - @hyperlane-xyz/radix-sdk@38.0.0
  - @hyperlane-xyz/tron-sdk@23.1.4
  - @hyperlane-xyz/utils@38.0.0

## 37.0.0

### Patch Changes

- Updated dependencies [92909f8]
- Updated dependencies [262073e]
- Updated dependencies [df34a68]
- Updated dependencies [262073e]
- Updated dependencies [af8e1f6]
- Updated dependencies [cc4bdb6]
- Updated dependencies [3771b2b]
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
- Updated dependencies [97e8ca1]
- Updated dependencies [955281d]
- Updated dependencies [9c8b435]
  - @hyperlane-xyz/sdk@37.0.0
  - @hyperlane-xyz/provider-sdk@7.1.0
  - @hyperlane-xyz/aleo-sdk@37.0.0
  - @hyperlane-xyz/cosmos-sdk@37.0.0
  - @hyperlane-xyz/radix-sdk@37.0.0
  - @hyperlane-xyz/tron-sdk@23.1.3
  - @hyperlane-xyz/utils@37.0.0

## 36.0.0

### Minor Changes

- 70586aa: Added aleo ARC20 token support

### Patch Changes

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
- Updated dependencies [823eca3]
- Updated dependencies [70586aa]
- Updated dependencies [32b87ad]
- Updated dependencies [cf6857e]
  - @hyperlane-xyz/sdk@36.0.0
  - @hyperlane-xyz/utils@36.0.0
  - @hyperlane-xyz/provider-sdk@7.0.0
  - @hyperlane-xyz/aleo-sdk@36.0.0
  - @hyperlane-xyz/cosmos-sdk@36.0.0
  - @hyperlane-xyz/radix-sdk@36.0.0
  - @hyperlane-xyz/tron-sdk@23.1.2

## 35.2.0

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
  - @hyperlane-xyz/aleo-sdk@35.2.0
  - @hyperlane-xyz/cosmos-sdk@35.2.0
  - @hyperlane-xyz/radix-sdk@35.2.0
  - @hyperlane-xyz/utils@35.2.0
  - @hyperlane-xyz/provider-sdk@6.1.1
  - @hyperlane-xyz/tron-sdk@23.1.1

## 35.1.0

### Patch Changes

- Updated dependencies [d1b6f0a]
- Updated dependencies [830ce1d]
- Updated dependencies [9cdf9eb]
  - @hyperlane-xyz/provider-sdk@6.1.0
  - @hyperlane-xyz/cosmos-sdk@35.1.0
  - @hyperlane-xyz/radix-sdk@35.1.0
  - @hyperlane-xyz/aleo-sdk@35.1.0
  - @hyperlane-xyz/tron-sdk@23.1.0
  - @hyperlane-xyz/sdk@35.1.0
  - @hyperlane-xyz/utils@35.1.0

## 35.0.1

### Patch Changes

- Updated dependencies [06a5b6b]
- Updated dependencies [da1cfb1]
- Updated dependencies [4bb1c3e]
- Updated dependencies [93c2290]
  - @hyperlane-xyz/sdk@35.0.1
  - @hyperlane-xyz/utils@35.0.1
  - @hyperlane-xyz/aleo-sdk@35.0.1
  - @hyperlane-xyz/cosmos-sdk@35.0.1
  - @hyperlane-xyz/provider-sdk@6.0.4
  - @hyperlane-xyz/radix-sdk@35.0.1
  - @hyperlane-xyz/tron-sdk@23.0.9

## 35.0.0

### Patch Changes

- Updated dependencies [38479d0]
- Updated dependencies [4adf279]
- Updated dependencies [7089676]
- Updated dependencies [44aa432]
- Updated dependencies [631d7e7]
- Updated dependencies [6c687ee]
- Updated dependencies [a8c9430]
- Updated dependencies [f3851a3]
  - @hyperlane-xyz/sdk@35.0.0
  - @hyperlane-xyz/aleo-sdk@35.0.0
  - @hyperlane-xyz/cosmos-sdk@35.0.0
  - @hyperlane-xyz/radix-sdk@35.0.0
  - @hyperlane-xyz/utils@35.0.0
  - @hyperlane-xyz/provider-sdk@6.0.3
  - @hyperlane-xyz/tron-sdk@23.0.8

## 34.0.0

### Patch Changes

- Updated dependencies [9a1ce26]
- Updated dependencies [f758a70]
- Updated dependencies [2151352]
- Updated dependencies [b8a600c]
  - @hyperlane-xyz/cosmos-sdk@34.0.0
  - @hyperlane-xyz/sdk@34.0.0
  - @hyperlane-xyz/aleo-sdk@34.0.0
  - @hyperlane-xyz/radix-sdk@34.0.0
  - @hyperlane-xyz/utils@34.0.0
  - @hyperlane-xyz/provider-sdk@6.0.2
  - @hyperlane-xyz/tron-sdk@23.0.7

## 33.1.1

### Patch Changes

- Updated dependencies [9ad1bd0]
- Updated dependencies [530f02e]
- Updated dependencies [9670e43]
- Updated dependencies [cc90a8f]
  - @hyperlane-xyz/sdk@33.1.1
  - @hyperlane-xyz/aleo-sdk@33.1.1
  - @hyperlane-xyz/cosmos-sdk@33.1.1
  - @hyperlane-xyz/radix-sdk@33.1.1
  - @hyperlane-xyz/utils@33.1.1
  - @hyperlane-xyz/provider-sdk@6.0.1
  - @hyperlane-xyz/tron-sdk@23.0.6

## 33.1.0

### Patch Changes

- Updated dependencies [6f4b790]
- Updated dependencies [bfe4d2e]
- Updated dependencies [6929388]
- Updated dependencies [47649b7]
- Updated dependencies [bfe4d2e]
- Updated dependencies [0b1c1d1]
- Updated dependencies [d9dec53]
  - @hyperlane-xyz/sdk@33.1.0
  - @hyperlane-xyz/provider-sdk@6.0.0
  - @hyperlane-xyz/aleo-sdk@33.1.0
  - @hyperlane-xyz/cosmos-sdk@33.1.0
  - @hyperlane-xyz/radix-sdk@33.1.0
  - @hyperlane-xyz/tron-sdk@23.0.5
  - @hyperlane-xyz/utils@33.1.0

## 33.0.2

### Patch Changes

- Updated dependencies [b864cca]
- Updated dependencies [1f918d0]
- Updated dependencies [78199f4]
  - @hyperlane-xyz/provider-sdk@5.1.0
  - @hyperlane-xyz/cosmos-sdk@33.0.2
  - @hyperlane-xyz/radix-sdk@33.0.2
  - @hyperlane-xyz/aleo-sdk@33.0.2
  - @hyperlane-xyz/tron-sdk@23.0.4
  - @hyperlane-xyz/sdk@33.0.2
  - @hyperlane-xyz/utils@33.0.2

## 33.0.1

### Patch Changes

- 4c91737: Made `ChainSearchMenu` fit metadata-first consumers better by lazy-loading the chain-details drilldown, and hardened `ChainAddMenu` validation against duplicate `chainId` and effective `domainId` conflicts across merged base and override metadata.
- Updated dependencies [a2081df]
- Updated dependencies [4c91737]
  - @hyperlane-xyz/sdk@33.0.1
  - @hyperlane-xyz/aleo-sdk@33.0.1
  - @hyperlane-xyz/cosmos-sdk@33.0.1
  - @hyperlane-xyz/radix-sdk@33.0.1
  - @hyperlane-xyz/utils@33.0.1
  - @hyperlane-xyz/provider-sdk@5.0.3
  - @hyperlane-xyz/tron-sdk@23.0.3

## 33.0.0

### Patch Changes

- Updated dependencies [dc8e560]
  - @hyperlane-xyz/sdk@33.0.0
  - @hyperlane-xyz/aleo-sdk@33.0.0
  - @hyperlane-xyz/cosmos-sdk@33.0.0
  - @hyperlane-xyz/radix-sdk@33.0.0
  - @hyperlane-xyz/utils@33.0.0
  - @hyperlane-xyz/provider-sdk@5.0.2
  - @hyperlane-xyz/tron-sdk@23.0.2

## 32.0.1

### Patch Changes

- Updated dependencies [611b911]
- Updated dependencies [c6de4c9]
  - @hyperlane-xyz/sdk@32.0.1
  - @hyperlane-xyz/aleo-sdk@32.0.1
  - @hyperlane-xyz/cosmos-sdk@32.0.1
  - @hyperlane-xyz/radix-sdk@32.0.1
  - @hyperlane-xyz/utils@32.0.1
  - @hyperlane-xyz/provider-sdk@5.0.1
  - @hyperlane-xyz/tron-sdk@23.0.1

## 32.0.0

### Patch Changes

- d9096f4: Fixed Cosmos transfers failing with "must be connected to origin chain" by reverting useCosmosActiveChain to return empty ActiveChainInfo, since CosmosKit doesn't have the concept of an active chain
- Updated dependencies [e4da110]
- Updated dependencies [d588eb5]
- Updated dependencies [3dc6367]
- Updated dependencies [ab17263]
- Updated dependencies [ebde778]
- Updated dependencies [fa08f2a]
  - @hyperlane-xyz/sdk@32.0.0
  - @hyperlane-xyz/provider-sdk@5.0.0
  - @hyperlane-xyz/aleo-sdk@32.0.0
  - @hyperlane-xyz/tron-sdk@23.0.0
  - @hyperlane-xyz/cosmos-sdk@32.0.0
  - @hyperlane-xyz/radix-sdk@32.0.0
  - @hyperlane-xyz/utils@32.0.0

## 31.2.1

### Patch Changes

- Updated dependencies [f9c8f83]
  - @hyperlane-xyz/sdk@31.2.1
  - @hyperlane-xyz/aleo-sdk@31.2.1
  - @hyperlane-xyz/cosmos-sdk@31.2.1
  - @hyperlane-xyz/radix-sdk@31.2.1
  - @hyperlane-xyz/utils@31.2.1
  - @hyperlane-xyz/provider-sdk@4.3.4
  - @hyperlane-xyz/tron-sdk@22.1.14

## 31.2.0

### Patch Changes

- fcb087d: Replaced WebSocket-based `confirmTransaction` with HTTP polling (`getSignatureStatuses`) for Solana transaction confirmation. Fixed hangs with RPC providers that don't support `signatureSubscribe`.
- f89d6bd: Added reusable wallet address helpers for protocol-scoped consumers.
- 3d52b1a: Added `@hyperlane-xyz/widgets/animations/*` subpath exports.
- Updated dependencies [35fb5c8]
  - @hyperlane-xyz/sdk@31.2.0
  - @hyperlane-xyz/aleo-sdk@31.2.0
  - @hyperlane-xyz/cosmos-sdk@31.2.0
  - @hyperlane-xyz/radix-sdk@31.2.0
  - @hyperlane-xyz/utils@31.2.0
  - @hyperlane-xyz/provider-sdk@4.3.3
  - @hyperlane-xyz/tron-sdk@22.1.13

## 31.1.0

### Patch Changes

- 8a082af: Added light subpath exports for SDK provider and warp modules, plus lean widget subpath exports.
- 8a082af: Added runtime entrypoints for non-EVM SDKs and avoided bundling heavy deploy-time modules in UI wallet integrations.
- Updated dependencies [8a082af]
- Updated dependencies [c8fe242]
- Updated dependencies [8a082af]
  - @hyperlane-xyz/sdk@31.1.0
  - @hyperlane-xyz/aleo-sdk@31.1.0
  - @hyperlane-xyz/cosmos-sdk@31.1.0
  - @hyperlane-xyz/radix-sdk@31.1.0
  - @hyperlane-xyz/tron-sdk@22.1.12
  - @hyperlane-xyz/utils@31.1.0
  - @hyperlane-xyz/provider-sdk@4.3.2

## 31.0.1

### Patch Changes

- Updated dependencies [d5168fc]
  - @hyperlane-xyz/utils@31.0.1
  - @hyperlane-xyz/aleo-sdk@31.0.1
  - @hyperlane-xyz/cosmos-sdk@31.0.1
  - @hyperlane-xyz/provider-sdk@4.3.1
  - @hyperlane-xyz/radix-sdk@31.0.1
  - @hyperlane-xyz/sdk@31.0.1
  - @hyperlane-xyz/tron-sdk@22.1.11

## 31.0.0

### Patch Changes

- Updated dependencies [44626fb]
- Updated dependencies [df33d41]
- Updated dependencies [4963b32]
- Updated dependencies [9003721]
- Updated dependencies [69e6b3f]
- Updated dependencies [fc0a1cf]
- Updated dependencies [1dac3b0]
  - @hyperlane-xyz/sdk@31.0.0
  - @hyperlane-xyz/provider-sdk@4.3.0
  - @hyperlane-xyz/tron-sdk@22.1.10
  - @hyperlane-xyz/aleo-sdk@31.0.0
  - @hyperlane-xyz/cosmos-sdk@31.0.0
  - @hyperlane-xyz/radix-sdk@31.0.0
  - @hyperlane-xyz/utils@31.0.0

## 30.1.1

### Patch Changes

- Updated dependencies [26d682b]
  - @hyperlane-xyz/sdk@30.1.1
  - @hyperlane-xyz/aleo-sdk@30.1.1
  - @hyperlane-xyz/cosmos-sdk@30.1.1
  - @hyperlane-xyz/radix-sdk@30.1.1
  - @hyperlane-xyz/utils@30.1.1
  - @hyperlane-xyz/provider-sdk@4.2.5
  - @hyperlane-xyz/tron-sdk@22.1.9

## 30.1.0

### Patch Changes

- Updated dependencies [4c4462f]
- Updated dependencies [71f0ca4]
- Updated dependencies [9061916]
- Updated dependencies [2057d1a]
- Updated dependencies [e1f35a7]
- Updated dependencies [b691b87]
- Updated dependencies [6f8c503]
- Updated dependencies [5eae48e]
- Updated dependencies [57e46b1]
  - @hyperlane-xyz/sdk@30.1.0
  - @hyperlane-xyz/tron-sdk@22.1.8
  - @hyperlane-xyz/aleo-sdk@30.1.0
  - @hyperlane-xyz/cosmos-sdk@30.1.0
  - @hyperlane-xyz/radix-sdk@30.1.0
  - @hyperlane-xyz/utils@30.1.0
  - @hyperlane-xyz/provider-sdk@4.2.4

## 30.0.0

### Patch Changes

- Updated dependencies [e1ed158]
- Updated dependencies [d0dbf1a]
- Updated dependencies [37255ba]
- Updated dependencies [95c2891]
- Updated dependencies [7646819]
  - @hyperlane-xyz/sdk@30.0.0
  - @hyperlane-xyz/provider-sdk@4.2.3
  - @hyperlane-xyz/utils@30.0.0
  - @hyperlane-xyz/tron-sdk@22.1.7
  - @hyperlane-xyz/aleo-sdk@30.0.0
  - @hyperlane-xyz/cosmos-sdk@30.0.0
  - @hyperlane-xyz/radix-sdk@30.0.0

## 29.1.0

### Patch Changes

- Updated dependencies [a8192d7]
- Updated dependencies [a891402]
  - @hyperlane-xyz/sdk@29.1.0
  - @hyperlane-xyz/aleo-sdk@29.1.0
  - @hyperlane-xyz/cosmos-sdk@29.1.0
  - @hyperlane-xyz/radix-sdk@29.1.0
  - @hyperlane-xyz/utils@29.1.0
  - @hyperlane-xyz/provider-sdk@4.2.2
  - @hyperlane-xyz/tron-sdk@22.1.6

## 29.0.1

### Patch Changes

- Updated dependencies [96508ed]
  - @hyperlane-xyz/sdk@29.0.1
  - @hyperlane-xyz/aleo-sdk@29.0.1
  - @hyperlane-xyz/cosmos-sdk@29.0.1
  - @hyperlane-xyz/radix-sdk@29.0.1
  - @hyperlane-xyz/utils@29.0.1
  - @hyperlane-xyz/provider-sdk@4.2.1
  - @hyperlane-xyz/tron-sdk@22.1.5

## 29.0.0

### Patch Changes

- 3c6b1ad: Fixed Tron gas estimation and transaction building for wallet integration.
- Updated dependencies [cc6d57b]
- Updated dependencies [3c6b1ad]
- Updated dependencies [084c6b6]
  - @hyperlane-xyz/sdk@29.0.0
  - @hyperlane-xyz/tron-sdk@22.1.4
  - @hyperlane-xyz/utils@29.0.0
  - @hyperlane-xyz/aleo-sdk@29.0.0
  - @hyperlane-xyz/cosmos-sdk@29.0.0
  - @hyperlane-xyz/provider-sdk@4.2.0
  - @hyperlane-xyz/radix-sdk@29.0.0

## 28.1.0

### Patch Changes

- 83cbe4d: Fixed `MessageTimeline` rendering invalid `width="auto"` on SVG chevrons, which could break consumers on newer React/browser combinations.
- Updated dependencies [5caac66]
- Updated dependencies [6c715a7]
- Updated dependencies [2e622e8]
- Updated dependencies [2e622e8]
- Updated dependencies [e93a4c8]
  - @hyperlane-xyz/provider-sdk@4.1.0
  - @hyperlane-xyz/radix-sdk@28.1.0
  - @hyperlane-xyz/cosmos-sdk@28.1.0
  - @hyperlane-xyz/aleo-sdk@28.1.0
  - @hyperlane-xyz/sdk@28.1.0
  - @hyperlane-xyz/tron-sdk@22.1.3
  - @hyperlane-xyz/utils@28.1.0

## 28.0.0

### Patch Changes

- Updated dependencies [26d08de]
- Updated dependencies [83767b9]
- Updated dependencies [228ed9f]
- Updated dependencies [b9c6844]
- Updated dependencies [a6b7bf3]
- Updated dependencies [5a5d172]
- Updated dependencies [a4a74d8]
  - @hyperlane-xyz/aleo-sdk@28.0.0
  - @hyperlane-xyz/provider-sdk@4.0.0
  - @hyperlane-xyz/cosmos-sdk@28.0.0
  - @hyperlane-xyz/sdk@28.0.0
  - @hyperlane-xyz/radix-sdk@28.0.0
  - @hyperlane-xyz/tron-sdk@22.1.2
  - @hyperlane-xyz/utils@28.0.0

## 27.1.0

### Patch Changes

- Updated dependencies [de5f6b5]
- Updated dependencies [a1f9e41]
- Updated dependencies [b892e61]
- Updated dependencies [b892e61]
- Updated dependencies [b892e61]
- Updated dependencies [b892e61]
- Updated dependencies [b892e61]
- Updated dependencies [7af7728]
  - @hyperlane-xyz/sdk@27.1.0
  - @hyperlane-xyz/provider-sdk@3.1.0
  - @hyperlane-xyz/radix-sdk@27.1.0
  - @hyperlane-xyz/utils@27.1.0
  - @hyperlane-xyz/aleo-sdk@27.1.0
  - @hyperlane-xyz/cosmos-sdk@27.1.0
  - @hyperlane-xyz/tron-sdk@22.1.1

## 27.0.0

### Minor Changes

- e7f9cc4: Added inline icon mode and customization props to MessageTimeline component. New props: `iconPosition` ('above' | 'inline'), `barClassName`, `chevronColor`, `iconColor`.

### Patch Changes

- Updated dependencies [f2620a1]
- Updated dependencies [4a816e3]
- Updated dependencies [f7ebf6c]
- Updated dependencies [8a6f742]
- Updated dependencies [b05e242]
- Updated dependencies [aee625c]
  - @hyperlane-xyz/sdk@27.0.0
  - @hyperlane-xyz/tron-sdk@22.1.0
  - @hyperlane-xyz/aleo-sdk@27.0.0
  - @hyperlane-xyz/cosmos-sdk@27.0.0
  - @hyperlane-xyz/radix-sdk@27.0.0
  - @hyperlane-xyz/utils@27.0.0
  - @hyperlane-xyz/provider-sdk@3.0.1

## 26.0.0

### Major Changes

- 1d116d8: Added Tron ProtocolType & deprecated Tron TechnicalStack. Add support for TronLink wallet in the widgets.

### Patch Changes

- Updated dependencies [43255a9]
- Updated dependencies [06aacac]
- Updated dependencies [763a264]
- Updated dependencies [1d116d8]
  - @hyperlane-xyz/sdk@26.0.0
  - @hyperlane-xyz/utils@26.0.0
  - @hyperlane-xyz/provider-sdk@3.0.0
  - @hyperlane-xyz/tron-sdk@22.0.0
  - @hyperlane-xyz/aleo-sdk@26.0.0
  - @hyperlane-xyz/cosmos-sdk@26.0.0
  - @hyperlane-xyz/radix-sdk@26.0.0

## 25.5.0

### Patch Changes

- Updated dependencies [e197331]
- Updated dependencies [c2304d3]
- Updated dependencies [cd1c28a]
- Updated dependencies [69b48fa]
- Updated dependencies [048df98]
- Updated dependencies [840fb33]
  - @hyperlane-xyz/provider-sdk@2.0.0
  - @hyperlane-xyz/aleo-sdk@25.5.0
  - @hyperlane-xyz/cosmos-sdk@25.5.0
  - @hyperlane-xyz/radix-sdk@25.5.0
  - @hyperlane-xyz/sdk@25.5.0
  - @hyperlane-xyz/utils@25.5.0

## 25.4.1

### Patch Changes

- Updated dependencies [5a7efbb]
  - @hyperlane-xyz/sdk@25.4.1
  - @hyperlane-xyz/aleo-sdk@25.4.1
  - @hyperlane-xyz/cosmos-sdk@25.4.1
  - @hyperlane-xyz/radix-sdk@25.4.1
  - @hyperlane-xyz/utils@25.4.1
  - @hyperlane-xyz/provider-sdk@1.4.1

## 25.4.0

### Patch Changes

- Updated dependencies [1f021bf]
- Updated dependencies [d4a5026]
- Updated dependencies [934d857]
- Updated dependencies [1f021bf]
- Updated dependencies [1f3a0e6]
- Updated dependencies [942bbfb]
- Updated dependencies [a3f7fd3]
- Updated dependencies [2a6bd61]
- Updated dependencies [1f021bf]
  - @hyperlane-xyz/aleo-sdk@25.4.0
  - @hyperlane-xyz/utils@25.4.0
  - @hyperlane-xyz/sdk@25.4.0
  - @hyperlane-xyz/cosmos-sdk@25.4.0
  - @hyperlane-xyz/provider-sdk@1.4.0
  - @hyperlane-xyz/radix-sdk@25.4.0

## 25.3.2

### Patch Changes

- @hyperlane-xyz/sdk@25.3.2
- @hyperlane-xyz/aleo-sdk@25.3.2
- @hyperlane-xyz/cosmos-sdk@25.3.2
- @hyperlane-xyz/radix-sdk@25.3.2
- @hyperlane-xyz/utils@25.3.2
- @hyperlane-xyz/provider-sdk@1.3.6

## 25.3.1

### Patch Changes

- @hyperlane-xyz/sdk@25.3.1
- @hyperlane-xyz/aleo-sdk@25.3.1
- @hyperlane-xyz/cosmos-sdk@25.3.1
- @hyperlane-xyz/radix-sdk@25.3.1
- @hyperlane-xyz/utils@25.3.1
- @hyperlane-xyz/provider-sdk@1.3.5

## 25.3.0

### Patch Changes

- Updated dependencies [aea767c]
  - @hyperlane-xyz/sdk@25.3.0
  - @hyperlane-xyz/aleo-sdk@25.3.0
  - @hyperlane-xyz/cosmos-sdk@25.3.0
  - @hyperlane-xyz/radix-sdk@25.3.0
  - @hyperlane-xyz/utils@25.3.0
  - @hyperlane-xyz/provider-sdk@1.3.4

## 25.2.0

### Patch Changes

- Updated dependencies [215dff0]
- Updated dependencies [d2f75a1]
- Updated dependencies [360db52]
- Updated dependencies [18ec479]
- Updated dependencies [6091a31]
- Updated dependencies [795d93e]
- Updated dependencies [e143956]
- Updated dependencies [ccd638d]
- Updated dependencies [c61d612]
- Updated dependencies [c2affe2]
  - @hyperlane-xyz/sdk@25.2.0
  - @hyperlane-xyz/utils@25.2.0
  - @hyperlane-xyz/aleo-sdk@25.2.0
  - @hyperlane-xyz/cosmos-sdk@25.2.0
  - @hyperlane-xyz/provider-sdk@1.3.3
  - @hyperlane-xyz/radix-sdk@25.2.0

## 25.1.0

### Patch Changes

- 9fb1e89: Added Aleo wallet popup that links to the Chrome extension store when Shield wallet is not installed.
- Updated dependencies [b930534]
- Updated dependencies [cbd400c]
- Updated dependencies [a18d0e6]
  - @hyperlane-xyz/sdk@25.1.0
  - @hyperlane-xyz/utils@25.1.0
  - @hyperlane-xyz/radix-sdk@25.1.0
  - @hyperlane-xyz/aleo-sdk@25.1.0
  - @hyperlane-xyz/cosmos-sdk@25.1.0
  - @hyperlane-xyz/provider-sdk@1.3.2

## 25.0.0

### Patch Changes

- Updated dependencies [52ce778]
- Updated dependencies [aaabbad]
  - @hyperlane-xyz/utils@25.0.0
  - @hyperlane-xyz/sdk@25.0.0
  - @hyperlane-xyz/cosmos-sdk@25.0.0
  - @hyperlane-xyz/aleo-sdk@25.0.0
  - @hyperlane-xyz/provider-sdk@1.3.1
  - @hyperlane-xyz/radix-sdk@25.0.0

## 24.0.0

### Patch Changes

- 9dc71fe: Added forward-compatible enum validation to prevent SDK failures when the registry contains new enum values. Added `Unknown` variants to `ProtocolType`, `TokenType`, `IsmType`, `HookType`, `ExplorerFamily`, and `ChainTechnicalStack` enums. Exported `KnownProtocolType` and `DeployableTokenType` for type-safe mappings.
- Updated dependencies [57461b2]
- Updated dependencies [d580bb6]
- Updated dependencies [b1b941e]
- Updated dependencies [50868ce]
- Updated dependencies [b05e9f8]
- Updated dependencies [f44c2b4]
- Updated dependencies [9dc71fe]
- Updated dependencies [bde05e9]
- Updated dependencies [d0b8c24]
- Updated dependencies [4de5071]
  - @hyperlane-xyz/utils@24.0.0
  - @hyperlane-xyz/sdk@24.0.0
  - @hyperlane-xyz/aleo-sdk@24.0.0
  - @hyperlane-xyz/provider-sdk@1.3.0
  - @hyperlane-xyz/cosmos-sdk@24.0.0
  - @hyperlane-xyz/radix-sdk@24.0.0

## 23.0.0

### Major Changes

- 80f3635: feat: aleo nexus ui support

### Patch Changes

- Updated dependencies [d1d90d2]
- Updated dependencies [52fd0f8]
- Updated dependencies [c8f6f6c]
- Updated dependencies [7c22cff]
- Updated dependencies [0b8c4ea]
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
  - @hyperlane-xyz/aleo-sdk@23.0.0
  - @hyperlane-xyz/provider-sdk@1.2.1
  - @hyperlane-xyz/utils@23.0.0
  - @hyperlane-xyz/cosmos-sdk@23.0.0
  - @hyperlane-xyz/radix-sdk@23.0.0

## 22.0.0

### Patch Changes

- Updated dependencies [c6a6d5f]
- Updated dependencies [7f31d77]
- Updated dependencies [b0e9d48]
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
  - @hyperlane-xyz/cosmos-sdk@22.0.0
  - @hyperlane-xyz/utils@22.0.0
  - @hyperlane-xyz/provider-sdk@1.2.0
  - @hyperlane-xyz/radix-sdk@22.0.0

## 21.1.0

### Patch Changes

- Updated dependencies [db857b5]
- Updated dependencies [57a2053]
- Updated dependencies [57a2053]
  - @hyperlane-xyz/cosmos-sdk@21.1.0
  - @hyperlane-xyz/provider-sdk@1.1.0
  - @hyperlane-xyz/sdk@21.1.0
  - @hyperlane-xyz/radix-sdk@21.1.0
  - @hyperlane-xyz/utils@21.1.0

## 21.0.0

### Patch Changes

- c3ab8b6: Updated 'Chain Id' and 'Domain Id' labels to use uppercase 'ID' in the chain details metadata modal for consistency.
- Updated dependencies [c08fa32]
- Updated dependencies [68310db]
- Updated dependencies [b6b206d]
- Updated dependencies [239e1a1]
- Updated dependencies [bc8b22f]
- Updated dependencies [ed10fc1]
- Updated dependencies [0bce4e7]
  - @hyperlane-xyz/sdk@21.0.0
  - @hyperlane-xyz/provider-sdk@1.0.0
  - @hyperlane-xyz/radix-sdk@21.0.0
  - @hyperlane-xyz/cosmos-sdk@21.0.0
  - @hyperlane-xyz/utils@21.0.0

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
  - @hyperlane-xyz/sdk@20.1.0
  - @hyperlane-xyz/utils@20.1.0
  - @hyperlane-xyz/cosmos-sdk@20.1.0
  - @hyperlane-xyz/radix-sdk@20.1.0
  - @hyperlane-xyz/provider-sdk@0.7.0

## 20.0.0

### Patch Changes

- Updated dependencies [b3ebc08]
- Updated dependencies [a7dc73d]
- Updated dependencies [aeac943]
  - @hyperlane-xyz/utils@20.0.0
  - @hyperlane-xyz/sdk@20.0.0
  - @hyperlane-xyz/provider-sdk@0.6.0
  - @hyperlane-xyz/cosmos-sdk@20.0.0
  - @hyperlane-xyz/radix-sdk@20.0.0

## 19.13.0

### Patch Changes

- Updated dependencies [ae8ef4389]
- Updated dependencies [3592f258a]
  - @hyperlane-xyz/radix-sdk@19.13.0
  - @hyperlane-xyz/sdk@19.13.0
  - @hyperlane-xyz/cosmos-sdk@19.13.0
  - @hyperlane-xyz/utils@19.13.0
  - @hyperlane-xyz/provider-sdk@0.5.0

## 19.12.0

### Patch Changes

- Updated dependencies [38a1165c8]
- Updated dependencies [08cf7eca9]
- Updated dependencies [af2cd1729]
- Updated dependencies [43b3756d9]
- Updated dependencies [618615dc4]
- Updated dependencies [e37100e2e]
- Updated dependencies [08cf7eca9]
  - @hyperlane-xyz/provider-sdk@0.4.0
  - @hyperlane-xyz/cosmos-sdk@19.12.0
  - @hyperlane-xyz/radix-sdk@19.12.0
  - @hyperlane-xyz/sdk@19.12.0
  - @hyperlane-xyz/utils@19.12.0

## 19.11.0

### Patch Changes

- Updated dependencies [dd6260eea]
- Updated dependencies [dd6260eea]
- Updated dependencies [156a37d6e]
- Updated dependencies [4c29cd341]
  - @hyperlane-xyz/provider-sdk@0.3.0
  - @hyperlane-xyz/radix-sdk@19.11.0
  - @hyperlane-xyz/sdk@19.11.0
  - @hyperlane-xyz/cosmos-sdk@19.11.0
  - @hyperlane-xyz/utils@19.11.0

## 19.10.0

### Patch Changes

- Updated dependencies [aad2988c9]
- Updated dependencies [b2a693ac6]
- Updated dependencies [c2a64e8c5]
- Updated dependencies [c0583af62]
- Updated dependencies [9770b732c]
- Updated dependencies [a97a9939c]
- Updated dependencies [a0ba5e2fb]
- Updated dependencies [66bed7126]
- Updated dependencies [43ecd628c]
- Updated dependencies [f604423b9]
  - @hyperlane-xyz/utils@19.10.0
  - @hyperlane-xyz/sdk@19.10.0
  - @hyperlane-xyz/cosmos-sdk@19.10.0
  - @hyperlane-xyz/radix-sdk@19.10.0
  - @hyperlane-xyz/provider-sdk@0.2.0

## 19.9.0

### Patch Changes

- Updated dependencies [8c027d852]
- Updated dependencies [8c027d852]
  - @hyperlane-xyz/utils@19.9.0
  - @hyperlane-xyz/sdk@19.9.0
  - @hyperlane-xyz/cosmos-sdk@19.9.0

## 19.8.0

### Patch Changes

- Updated dependencies [500d81246]
- Updated dependencies [4614a503e]
- Updated dependencies [2ed21c97d]
- Updated dependencies [78ff6cd47]
- Updated dependencies [00b014a3e]
- Updated dependencies [3f75ad86d]
  - @hyperlane-xyz/sdk@19.8.0
  - @hyperlane-xyz/utils@19.8.0
  - @hyperlane-xyz/cosmos-sdk@19.8.0

## 19.7.0

### Patch Changes

- Updated dependencies [bdfa2047e]
- Updated dependencies [69ad3473e]
- Updated dependencies [211e245cb]
- Updated dependencies [343737271]
- Updated dependencies [c68722d93]
- Updated dependencies [5c4cef1d4]
  - @hyperlane-xyz/sdk@19.7.0
  - @hyperlane-xyz/cosmos-sdk@19.7.0
  - @hyperlane-xyz/utils@19.7.0

## 19.6.0

### Patch Changes

- Updated dependencies [e67aca4a1]
- Updated dependencies [419e16910]
- Updated dependencies [b259966fe]
- Updated dependencies [e0c69e255]
- Updated dependencies [ec406fcbe]
- Updated dependencies [18c32ed2b]
- Updated dependencies [b259966fe]
- Updated dependencies [419e16910]
- Updated dependencies [9185b9c5b]
  - @hyperlane-xyz/sdk@19.6.0
  - @hyperlane-xyz/utils@19.6.0
  - @hyperlane-xyz/cosmos-sdk@19.6.0

## 19.6.0-beta.0

### Patch Changes

- Updated dependencies [e67aca4a1]
- Updated dependencies [419e16910]
- Updated dependencies [b259966fe]
- Updated dependencies [e0c69e255]
- Updated dependencies [ec406fcbe]
- Updated dependencies [18c32ed2b]
- Updated dependencies [b259966fe]
- Updated dependencies [419e16910]
- Updated dependencies [9185b9c5b]
  - @hyperlane-xyz/sdk@19.6.0-beta.0
  - @hyperlane-xyz/utils@19.6.0-beta.0
  - @hyperlane-xyz/cosmos-sdk@19.6.0-beta.0

## 19.5.0

### Patch Changes

- Updated dependencies [312826d10]
- Updated dependencies [bf2c2caa6]
- Updated dependencies [312826d10]
- Updated dependencies [79a51debe]
  - @hyperlane-xyz/sdk@19.5.0
  - @hyperlane-xyz/utils@19.5.0
  - @hyperlane-xyz/cosmos-sdk@19.5.0

## 19.4.0

### Minor Changes

- 79f55e09d: Add Skeleton and FuelPump component

### Patch Changes

- 5a4e22d34: Bump @solana/web3.js dependency explicitly from ^1.95.4 to ^1.98.4.
- Updated dependencies [4011a4561]
- Updated dependencies [8fd3bf78c]
- Updated dependencies [5a4e22d34]
- Updated dependencies [79f55e09d]
- Updated dependencies [5a4e22d34]
- Updated dependencies [517bbaa42]
  - @hyperlane-xyz/sdk@19.4.0
  - @hyperlane-xyz/utils@19.4.0
  - @hyperlane-xyz/cosmos-sdk@19.4.0

## 19.3.0

### Patch Changes

- Updated dependencies [fcdda58a8]
  - @hyperlane-xyz/sdk@19.3.0
  - @hyperlane-xyz/cosmos-sdk@19.3.0
  - @hyperlane-xyz/utils@19.3.0

## 19.2.0

### Minor Changes

- bfea74dac: Add optional callback for when protocol is selected in MultiProtocolWalletModal

### Patch Changes

- Updated dependencies [f68419605]
  - @hyperlane-xyz/sdk@19.2.0
  - @hyperlane-xyz/cosmos-sdk@19.2.0
  - @hyperlane-xyz/utils@19.2.0

## 19.1.1

### Patch Changes

- 0781b7947: chore: update naming in wallet modal from ethereum to evm
  - @hyperlane-xyz/cosmos-sdk@19.1.1
  - @hyperlane-xyz/sdk@19.1.1
  - @hyperlane-xyz/utils@19.1.1

## 19.1.0

### Patch Changes

- Updated dependencies [554ff1a66]
  - @hyperlane-xyz/sdk@19.1.0
  - @hyperlane-xyz/cosmos-sdk@19.1.0
  - @hyperlane-xyz/utils@19.1.0

## 19.0.0

### Major Changes

- 32479e139: feat: use new AltVM providers

### Minor Changes

- e42a0e8e1: chore: updated AltVM interface

### Patch Changes

- Updated dependencies [8eab305bd]
- Updated dependencies [e42a0e8e1]
- Updated dependencies [70354d6d9]
- Updated dependencies [e42a0e8e1]
- Updated dependencies [dd4928b1c]
- Updated dependencies [32479e139]
- Updated dependencies [32479e139]
- Updated dependencies [32479e139]
  - @hyperlane-xyz/cosmos-sdk@19.0.0
  - @hyperlane-xyz/utils@19.0.0
  - @hyperlane-xyz/sdk@19.0.0

## 18.3.0

### Patch Changes

- 57cf9e953: now token.isFungibleWith() will also check for isHypNative() tokens
- Updated dependencies [4974e66a0]
- Updated dependencies [30ec5ffbb]
- Updated dependencies [57cf9e953]
- Updated dependencies [c41bc3b93]
- Updated dependencies [2c47e1143]
- Updated dependencies [b66129ee2]
- Updated dependencies [2c47e1143]
- Updated dependencies [2b16904f8]
- Updated dependencies [096389aea]
- Updated dependencies [e4e6a75a8]
- Updated dependencies [ee7c7ade4]
- Updated dependencies [6b8419370]
- Updated dependencies [94e7116c2]
  - @hyperlane-xyz/sdk@18.3.0
  - @hyperlane-xyz/utils@18.3.0
  - @hyperlane-xyz/cosmos-sdk@18.3.0

## 18.2.0

### Patch Changes

- Updated dependencies [fed6906e4]
- Updated dependencies [dfa9d368c]
- Updated dependencies [ca64e73cd]
- Updated dependencies [dfa9d368c]
  - @hyperlane-xyz/sdk@18.2.0
  - @hyperlane-xyz/cosmos-sdk@18.2.0
  - @hyperlane-xyz/utils@18.2.0

## 18.1.0

### Patch Changes

- 73be9b8d2: Don't use radix-engine-toolkit for frontend application usage.
- Updated dependencies [73be9b8d2]
  - @hyperlane-xyz/sdk@18.1.0
  - @hyperlane-xyz/cosmos-sdk@18.1.0
  - @hyperlane-xyz/utils@18.1.0

## 18.0.0

### Patch Changes

- Updated dependencies [552b253b9]
- Updated dependencies [ba832828f]
- Updated dependencies [cfc0eb2a7]
  - @hyperlane-xyz/sdk@18.0.0
  - @hyperlane-xyz/utils@18.0.0
  - @hyperlane-xyz/cosmos-sdk@18.0.0

## 17.0.0

### Major Changes

- 8c15edc67: Added Radix Protocol Type

### Patch Changes

- Updated dependencies [400c02460]
- Updated dependencies [8c15edc67]
- Updated dependencies [76a5db49a]
- Updated dependencies [6583df016]
- Updated dependencies [e0bda316a]
- Updated dependencies [7f542b288]
  - @hyperlane-xyz/sdk@17.0.0
  - @hyperlane-xyz/utils@17.0.0
  - @hyperlane-xyz/cosmos-sdk@17.0.0

## 16.2.0

### Minor Changes

- a89018a3f: Include lockbox check for `useEthereumWatchAsset`

### Patch Changes

- Updated dependencies [22ceaa109]
- Updated dependencies [ce4974214]
- Updated dependencies [a89018a3f]
  - @hyperlane-xyz/sdk@16.2.0
  - @hyperlane-xyz/cosmos-sdk@16.2.0
  - @hyperlane-xyz/utils@16.2.0

## 16.1.1

### Patch Changes

- Updated dependencies [ea77b6ae4]
  - @hyperlane-xyz/sdk@16.1.1
  - @hyperlane-xyz/cosmos-sdk@16.1.1
  - @hyperlane-xyz/utils@16.1.1

## 16.1.0

### Minor Changes

- b9753277e: Add useWatchAsset fns and refactor switchNetwork

### Patch Changes

- Updated dependencies [2a2c29c39]
- Updated dependencies [e69ac9f62]
- Updated dependencies [d9b8a7551]
  - @hyperlane-xyz/sdk@16.1.0
  - @hyperlane-xyz/cosmos-sdk@16.1.0
  - @hyperlane-xyz/utils@16.1.0

## 16.0.0

### Patch Changes

- Updated dependencies [9f3222962]
- Updated dependencies [d200acfa8]
- Updated dependencies [966ad8440]
- Updated dependencies [fabb4a5af]
- Updated dependencies [a71193486]
- Updated dependencies [1f4412909]
- Updated dependencies [af783be54]
  - @hyperlane-xyz/sdk@16.0.0
  - @hyperlane-xyz/cosmos-sdk@16.0.0
  - @hyperlane-xyz/utils@16.0.0

## 15.0.0

### Patch Changes

- Updated dependencies [451f3f6c3]
- Updated dependencies [23861b70a]
- Updated dependencies [a33c8abd4]
- Updated dependencies [a33c8abd4]
- Updated dependencies [e0ea8910c]
- Updated dependencies [d16a853c0]
  - @hyperlane-xyz/utils@15.0.0
  - @hyperlane-xyz/sdk@15.0.0
  - @hyperlane-xyz/cosmos-sdk@15.0.0

## 14.4.0

### Patch Changes

- daea40b35: Change argentX wallet name to Ready Wallet for `useStarknetWalletDetails`
- Updated dependencies [dce47e7b6]
  - @hyperlane-xyz/sdk@14.4.0
  - @hyperlane-xyz/cosmos-sdk@14.4.0
  - @hyperlane-xyz/utils@14.4.0

## 14.3.0

### Minor Changes

- 112d99ff2: Catch onSwitchNetwork for starknet

### Patch Changes

- Updated dependencies [ae0771d9e]
- Updated dependencies [9cc7ef6fd]
- Updated dependencies [ae0771d9e]
  - @hyperlane-xyz/sdk@14.3.0
  - @hyperlane-xyz/cosmos-sdk@14.3.0
  - @hyperlane-xyz/utils@14.3.0

## 14.2.0

### Patch Changes

- Updated dependencies [3122bae93]
- Updated dependencies [a7d5941c1]
- Updated dependencies [3e50bd7f0]
- Updated dependencies [147dd360a]
- Updated dependencies [8bde1544e]
  - @hyperlane-xyz/sdk@14.2.0
  - @hyperlane-xyz/cosmos-sdk@14.2.0
  - @hyperlane-xyz/utils@14.2.0

## 14.1.0

### Patch Changes

- Updated dependencies [ecaa4ef90]
- Updated dependencies [bd91094c3]
  - @hyperlane-xyz/sdk@14.1.0
  - @hyperlane-xyz/cosmos-sdk@14.1.0
  - @hyperlane-xyz/utils@14.1.0

## 14.0.0

### Minor Changes

- fbca68f8a: add starknet multi tx signing support

### Patch Changes

- Updated dependencies [929708c1f]
- Updated dependencies [88134de1f]
- Updated dependencies [66c13b539]
- Updated dependencies [7ad8e394c]
  - @hyperlane-xyz/sdk@14.0.0
  - @hyperlane-xyz/utils@14.0.0
  - @hyperlane-xyz/cosmos-sdk@14.0.0

## 13.4.0

### Minor Changes

- 83c628e2e: Update registry dependency.

### Patch Changes

- Updated dependencies [5f60deed3]
- Updated dependencies [0ec92f775]
- Updated dependencies [e48e5346f]
- Updated dependencies [779df446d]
- Updated dependencies [fe1d8ab2d]
- Updated dependencies [19384e74b]
- Updated dependencies [ec8d196d9]
- Updated dependencies [bacf16a80]
- Updated dependencies [1efce4979]
- Updated dependencies [64092311c]
  - @hyperlane-xyz/sdk@13.4.0
  - @hyperlane-xyz/utils@13.4.0
  - @hyperlane-xyz/cosmos-sdk@13.4.0

## 13.3.0

### Patch Changes

- Updated dependencies [509a0dc]
- Updated dependencies [119a1a8]
- Updated dependencies [f8fd7b4]
- Updated dependencies [1e137df]
- Updated dependencies [6fa767e]
  - @hyperlane-xyz/sdk@13.3.0
  - @hyperlane-xyz/cosmos-sdk@13.3.0
  - @hyperlane-xyz/utils@13.3.0

## 13.2.1

### Patch Changes

- Updated dependencies [72887f7]
  - @hyperlane-xyz/utils@13.2.1
  - @hyperlane-xyz/sdk@13.2.1
  - @hyperlane-xyz/cosmos-sdk@13.2.1

## 13.2.0

### Minor Changes

- 4d66b73: Update warp deploy to output WarpCoreConfig to specified --warpRouteId. Bump Registry to v16.0.0

### Patch Changes

- 4d66b73: Bump Registry to version 15.10.1 to patch addWarpRouteConfig to no longer throw when a warpRouteId exists
- Updated dependencies [4d66b73]
- Updated dependencies [4d66b73]
- Updated dependencies [4d66b73]
- Updated dependencies [4d66b73]
- Updated dependencies [4d66b73]
- Updated dependencies [4d66b73]
- Updated dependencies [4d66b73]
  - @hyperlane-xyz/sdk@13.2.0
  - @hyperlane-xyz/cosmos-sdk@13.2.0
  - @hyperlane-xyz/utils@13.2.0

## 13.1.1

### Patch Changes

- ba4deea: Revert workspace dependency syntax.
- Updated dependencies [ba4deea]
  - @hyperlane-xyz/cosmos-sdk@13.1.1
  - @hyperlane-xyz/sdk@13.1.1
  - @hyperlane-xyz/utils@13.1.1

## 13.1.0

### Patch Changes

- Updated dependencies [6e86efa]
- Updated dependencies [c42ea09]
- Updated dependencies [f41f766]
  - @hyperlane-xyz/sdk@13.1.0
  - @hyperlane-xyz/utils@13.1.0
  - @hyperlane-xyz/cosmos-sdk@13.1.0

## 13.0.0

### Patch Changes

- 1a7222b: Compress Starknet logo
- Updated dependencies [72b90f8]
- Updated dependencies [bc58283]
- Updated dependencies [0de63e0]
- Updated dependencies [2724559]
  - @hyperlane-xyz/sdk@13.0.0
  - @hyperlane-xyz/utils@13.0.0
  - @hyperlane-xyz/cosmos-sdk@13.0.0

## 12.6.0

### Minor Changes

- 1770318: Upgraded @hyperlane-xyz/registry to v14.0.0 and updated warp route config API usage.
- e381a8d: Update Registry version to 15.0.0

### Patch Changes

- Updated dependencies [76f0eba]
- Updated dependencies [2ae0f72]
- Updated dependencies [672d6d1]
- Updated dependencies [1f370e6]
- Updated dependencies [7d56f2c]
- Updated dependencies [6a70b8d]
- Updated dependencies [d182d7d]
- Updated dependencies [248d2e1]
- Updated dependencies [e2a4727]
- Updated dependencies [b360802]
- Updated dependencies [f6ed6ad]
- Updated dependencies [31ee1c6]
- Updated dependencies [a36d5c1]
  - @hyperlane-xyz/cosmos-sdk@12.6.0
  - @hyperlane-xyz/sdk@12.6.0
  - @hyperlane-xyz/utils@12.6.0

## 12.5.0

### Patch Changes

- Updated dependencies [c8ace88]
  - @hyperlane-xyz/sdk@12.5.0
  - @hyperlane-xyz/cosmos-sdk@12.5.0
  - @hyperlane-xyz/utils@12.5.0

## 12.4.0

### Patch Changes

- Updated dependencies [d2babb7]
  - @hyperlane-xyz/sdk@12.4.0
  - @hyperlane-xyz/cosmos-sdk@12.4.0
  - @hyperlane-xyz/utils@12.4.0

## 12.3.0

### Minor Changes

- 2edb767f2: improve how cosmos addresses are displayed
- 7500bd6fe: implemented cosmos protocol type and cosmos token adapter

### Patch Changes

- Updated dependencies [6101959f7]
- Updated dependencies [5db39f493]
- Updated dependencies [7500bd6fe]
  - @hyperlane-xyz/sdk@12.3.0
  - @hyperlane-xyz/utils@12.3.0
  - @hyperlane-xyz/cosmos-sdk@12.3.0

## 12.2.0

### Patch Changes

- Updated dependencies [c7934f711]
- Updated dependencies [ecbacbdf2]
  - @hyperlane-xyz/sdk@12.2.0
  - @hyperlane-xyz/utils@12.2.0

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

- 7b0e2fed6: Add BinanceLogo to WalletLogo component

### Patch Changes

- 86685505f: Revert bundler module resolution and update starknetkit imports
- Updated dependencies [f7ca32315]
- Updated dependencies [4d3738d14]
- Updated dependencies [07321f6f0]
- Updated dependencies [59a087ded]
- Updated dependencies [59a087ded]
- Updated dependencies [337193305]
  - @hyperlane-xyz/sdk@12.0.0
  - @hyperlane-xyz/utils@12.0.0

## 11.0.0

### Major Changes

- 3b060c3e1: Stub new CosmosModule ProtocolType.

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

### Minor Changes

- 3e66e8f12: Utils for fetching Starknet chains

### Patch Changes

- Updated dependencies [7fe739d52]
- Updated dependencies [3e66e8f12]
- Updated dependencies [3852a9015]
  - @hyperlane-xyz/sdk@9.2.0
  - @hyperlane-xyz/utils@9.2.0

## 9.1.0

### Patch Changes

- Updated dependencies [67d91e489]
- Updated dependencies [cad82683f]
- Updated dependencies [97c773476]
- Updated dependencies [351bf0010]
- Updated dependencies [cad82683f]
  - @hyperlane-xyz/sdk@9.1.0
  - @hyperlane-xyz/utils@9.1.0

## 9.0.0

### Major Changes

- 4df37393f: Added minimal support for Starknet networks (for successful registry build)

### Patch Changes

- Updated dependencies [0d8624d99]
- Updated dependencies [b07e2f2ea]
- Updated dependencies [4df37393f]
- Updated dependencies [88970a78c]
  - @hyperlane-xyz/sdk@9.0.0
  - @hyperlane-xyz/utils@9.0.0

## 8.9.0

### Patch Changes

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

- ae8f7c642: Allow chains to be disabled in ChainSearchMenu

### Patch Changes

- Updated dependencies [719d022ec]
- Updated dependencies [c61546cb7]
  - @hyperlane-xyz/sdk@8.8.0
  - @hyperlane-xyz/utils@8.8.0

## 8.7.0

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

- @hyperlane-xyz/sdk@8.6.1
- @hyperlane-xyz/utils@8.6.1

## 8.6.0

### Patch Changes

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

- 25df8a35f: Refresh Icon and Tooltip class Name

### Patch Changes

- Updated dependencies [7546c0181]
- Updated dependencies [49856fbb9]
  - @hyperlane-xyz/sdk@8.3.0
  - @hyperlane-xyz/utils@8.3.0

## 8.2.0

### Patch Changes

- Updated dependencies [69a684869]
  - @hyperlane-xyz/sdk@8.2.0
  - @hyperlane-xyz/utils@8.2.0

## 8.1.0

### Patch Changes

- Updated dependencies [79c61c891]
- Updated dependencies [9518dbc84]
- Updated dependencies [9ab961a79]
  - @hyperlane-xyz/sdk@8.1.0
  - @hyperlane-xyz/utils@8.1.0

## 8.0.0

### Minor Changes

- fd20bb1e9: Add FeeHook and Swell to pz and ez eth config generator. Bump up Registry 6.6.0

### Patch Changes

- 472b34670: Bump registry version to v6.3.0.
- a2b5efbf9: Hide outline in button and text input components
- e3f5a0a37: Allow empty data field in ethers5TxToWagmiTx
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

### Patch Changes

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

### Patch Changes

- Updated dependencies [81ab4332f]
- Updated dependencies [4b3537470]
- Updated dependencies [fa6d5f5c6]
- Updated dependencies [fa6d5f5c6]
  - @hyperlane-xyz/sdk@7.2.0
  - @hyperlane-xyz/utils@7.2.0

## 7.1.0

### Minor Changes

- 0cd65c571: Add multi-protocol wallet integration hooks and types
- 186663505: New Icons
  Updated modal with new props
  Updated storybook for modal and icon list
- 0e285a443: Add various utility hooks: useIsSsr, useTimeout, useDebounce, useInterval
- 92b5fe777: Props and style update: IconButton and Tooltip
  New Icons: XCircleIcon and SwapIcon

### Patch Changes

- 794501ba6: Prevent propagation of form submissions from ChainSearchMenu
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

- f438d442a: Update widgets with components from explorer and warp ui
  - Add icons: Discord, Docs, Github, History, LinkedIn, Medium, Twitter, Wallet and Web
  - Add animation component: Fade component
  - Add components: DatetimeField and SelectField
  - New stories: IconList and Fade
  - Add "Icon" suffix for icons that did not have it

### Patch Changes

- 86a0bb919: - Update ChainSearchMenu with improvements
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

- @hyperlane-xyz/sdk@5.6.1
- @hyperlane-xyz/utils@5.6.1

## 5.6.0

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

### Minor Changes

- 2afc484a2: Create ChainSearchMenu and ChainDetailsMenu components
  Add required icon and button components
  Add persisted zustand store and hooks
  Add clipboard utility functions

### Patch Changes

- Updated dependencies [2afc484a2]
- Updated dependencies [2afc484a2]
- Updated dependencies [3254472e0]
- Updated dependencies [fcfe91113]
- Updated dependencies [6176c9861]
  - @hyperlane-xyz/sdk@5.5.0
  - @hyperlane-xyz/utils@5.5.0

## 5.4.0

### Patch Changes

- Updated dependencies [4415ac224]
  - @hyperlane-xyz/sdk@5.4.0

## 5.3.0

### Minor Changes

- 35d4503b9: Update to registry v4.3.6

### Patch Changes

- Updated dependencies [eb47aaee8]
- Updated dependencies [50319d8ba]
- Updated dependencies [8de531fa4]
- Updated dependencies [fd536a79a]
  - @hyperlane-xyz/sdk@5.3.0

## 5.2.1

### Patch Changes

- @hyperlane-xyz/sdk@5.2.1

## 5.2.0

### Patch Changes

- Updated dependencies [a19e882fd]
- Updated dependencies [518a1bef9]
- Updated dependencies [203084df2]
- Updated dependencies [74a592e58]
- Updated dependencies [739af9a34]
- Updated dependencies [44588c31d]
- Updated dependencies [2bd540e0f]
- Updated dependencies [291c5fe36]
- Updated dependencies [69f17d99a]
- Updated dependencies [3ad5918da]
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

## 5.1.0

### Minor Changes

- 013f19c64: Update to registry v2.5.0

### Patch Changes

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

## 5.0.0

### Minor Changes

- 98eb680ad: Migrate hyperlane widgets lib to monorepo

### Patch Changes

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
  - @hyperlane-xyz/sdk@5.0.0
