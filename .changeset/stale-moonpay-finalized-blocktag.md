---
'@hyperlane-xyz/rebalancer': patch
---

The rebalancer monitor no longer stalls every cycle when a chain's reorgPeriod is a named finality tag (e.g. `finalized`) that the active provider backend cannot serve. `getConfirmedBlockTag` now degrades to a numeric confirmation depth when `getBlock(<tag>)` returns null or throws, instead of asserting and aborting the whole poll cycle for all chains.
