---
'@hyperlane-xyz/utils': minor
'@hyperlane-xyz/sdk': patch
---

`warp apply` and `warp check` were fixed for aggregation ISMs and hooks with several members of the same type (e.g. two pausable members).

- `normalizeConfig` ordered same-type `modules`/`hooks` members by content, sorted `blacklistedIds` and ordered address members by value; the SDK `normalizeConfig` was made a re-export of it.
- `canonicalConfigKey` was added to `@hyperlane-xyz/utils`, and `sortArraysInObject` sorted nested arrays before the parent array without mutating its input.
- `EvmIsmModule` and `EvmHookModule` paired deployed and target aggregation members by equal config, then by type, so an owner change on one of two pausable members was applied in place.
- `EvmIsmModule` read the on-chain recipient of rate limited ISMs when the target states one, so two rate limited members paired by equal config.
- `warp check` ordered same-type aggregation members by content, so a different member order was no longer reported as drift.
