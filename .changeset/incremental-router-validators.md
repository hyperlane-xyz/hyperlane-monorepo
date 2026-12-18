---
'@hyperlane-xyz/sdk': patch
---

Fixed core validator announcement checks for chains with incremental routing ISMs. The checker now collects validators from the configured origin instead of throwing an unsupported module error. Fixed incremental routing checks that accepted mutable routers with the same owner and routes.
