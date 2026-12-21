---
'@hyperlane-xyz/relayer': patch
---

Offchain lookups whose sender was not the queried ISM were rejected by the CCIP-read metadata builder before any request was signed or sent.
