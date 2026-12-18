---
'@hyperlane-xyz/sdk': patch
---

Sped up `WarpCore.FromConfig` for combined warp routes by skipping address comparisons across unrelated routes and building each token's connections in one pass.
