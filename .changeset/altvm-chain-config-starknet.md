---
'@hyperlane-xyz/starknet-sdk': patch
---

The Starknet routing ISM writer and the warp token writers took a `{ chainName }` chain config as their first constructor parameter. The ISM and warp artifact managers passed it from the chain metadata they were constructed with.
