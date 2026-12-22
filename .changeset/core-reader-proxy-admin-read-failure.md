---
'@hyperlane-xyz/sdk': patch
---

`EvmCoreReader` now fails when a proxied Mailbox's ProxyAdmin cannot be read, instead of treating the Mailbox as unproxied.
