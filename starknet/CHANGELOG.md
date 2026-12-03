# @hyperlane-xyz/starknet-core

## 46.0.1

## 46.0.0

## 45.2.0

## 45.1.0

## 45.0.1

## 45.0.0

### Patch Changes

- 0aeb76a: Reduced contract build times by compiling Tron without shared source mutations, retaining its incremental compiler cache, and parallelizing Starknet artifact generation. Generated contract artifacts were preserved.

## 44.0.2

## 44.0.1

## 44.0.0

### Major Changes

- 6fbe5ad: The Starknet TypeScript stack was upgraded from starknet.js v7 to v8.9.2 to support the JSON-RPC v0.9 endpoints. Account and Contract call sites were migrated to the v8 options-object constructors, fee estimation was updated to the new resourceBounds shape, and dispatch-event parsing now passes the required ABI parser. Starknet wallet dependencies were upgraded for starknet.js v8 compatibility, and the minimum supported Node.js version is now 22 across published runtime dependents.

## 43.0.0

## 42.0.0

## 41.3.1

## 41.3.0

## 41.2.0

## 41.1.0

## 41.0.0

## 40.0.0

## 39.1.0

### Minor Changes

- 086ec59: Kept Starknet deployment artifacts out of browser runtime paths by publishing ABI and class-hash data through dedicated runtime exports.

## 39.0.0

## 38.0.0

## 37.0.0

## 36.0.0

## 35.2.0

## 35.1.0

## 35.0.1

## 35.0.0

## 34.0.0

## 33.1.1

## 33.1.0

## 33.0.2

## 33.0.1

## 33.0.0

## 32.0.1

## 32.0.0

## 31.2.1

## 31.2.0

## 31.1.0

## 31.0.1

## 31.0.0

## 30.1.1

## 30.1.0

## 30.0.0

## 29.1.0

## 29.0.1

## 29.0.0

## 28.1.0

## 28.0.0

## 27.1.0

## 27.0.0

## 26.0.0

## 25.5.0

## 25.4.1

## 25.4.0

## 25.3.2

## 25.3.1

## 25.3.0

## 25.2.0

## 25.1.0

## 25.0.0

## 24.0.0

## 23.0.0

## 22.0.0

## 21.1.0

## 21.0.0

## 20.1.0

### Patch Changes

- 11fa887: Upgrade TypeScript from 5.3.3 to 5.8.3 and compilation target to ES2023
  - Upgraded TypeScript from 5.3.3 to 5.8.3 across all packages
  - Updated compilation target from ES2022 to ES2023 (Node 16+ fully supported)
  - Converted internal const enums to 'as const' pattern for better compatibility
  - Updated @types/node from ^18.14.5 to ^20.17.0 for TypeScript 5.7+ compatibility
  - Fixed JSON imports to use required 'with { type: "json" }' attribute (TS 5.7+ requirement)
  - No breaking changes to public API - all changes are internal or non-breaking

## 20.0.0

## 19.13.0

## 19.12.0

## 19.11.0

## 19.10.0

## 19.9.0

## 19.8.0

## 19.7.0

## 19.6.0

## 19.6.0-beta.0

## 19.5.0

## 19.4.0

## 19.3.0

## 19.2.0

## 19.1.1

## 19.1.0

## 19.0.0

## 18.3.0

## 18.2.0

## 18.1.0

## 18.0.0

## 17.0.0

## 16.2.0

## 16.1.1

## 16.1.0

## 16.0.0

## 15.0.0

## 14.4.0

## 14.3.0

## 14.2.0

## 14.1.0

## 14.0.0

## 13.4.0

### Minor Changes

- 0ec92f775: Update starknet dependency from v6 to v7.

## 13.3.0

## 13.2.1

## 13.2.0

## 13.1.1

### Patch Changes

- ba4deea: Revert workspace dependency syntax.

## 13.1.0

## 13.0.0

### Major Changes

- f8696c7: feat: Add Starknet contract ABI fetching and contract artifact generation
