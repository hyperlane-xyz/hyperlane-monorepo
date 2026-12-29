---
'@hyperlane-xyz/cli': minor
---

The `routingSender` submitter was added to submission strategies:
- It could be used as a `submitter` or a `feeSubmitter`, on EVM and AltVM chains, but not nested in another submitter. Any other submitter, including `file`, could be one of its children or its fallback.
- `warp apply` submitted through it like through any other submitter. Without a `feeSubmitter`, fee transactions were submitted separately through the same `routingSender`, and their failures stayed soft. When the `submitter` or the `feeSubmitter` of a chain was a `routingSender`, the chain's submission was not retried as a whole, as a `routingSender` retried the transactions of each sender on their own.
- With `--relay`, `warp apply` relayed the message of every receipt of a `routingSender` submission that dispatched one, when any of its children or its fallback could self relay. Other submitters still relayed only their first receipt.
- Before planning anything, `warp apply` rejected `routingSender` strategies whose sender keys were not addresses of the chain's protocol or were duplicated, or whose `jsonRpc` and `impersonatedAccount` children had a `userAddress` other than their key.
- An example strategy was added.

The CLI submission strategy schema was built with the sdk `buildChainSubmissionStrategySchemas`, so a chain's strategy rejected unknown keys, which were previously dropped silently. Only `submitter` and `feeSubmitter` were accepted.

`warp apply` grouped Safe Transaction Builder payloads into combined bundles by the Safe recorded in each payload's `meta.createdFromSafeAddress`, which the combined bundles kept, so payloads for different Safes on the same chain were written to separate bundles whichever submitter produced them. As a result, `extractSafeAddressFromSubmitter` was removed from `deploy/warp`, and `splitSafeTxBuilderPayloads` no longer took a Safe address nor tagged payloads with a `_safeAddress` meta field. `splitSafeTxBuilderPayloads` and `writeCombinedBundles` were moved from `deploy/warp` to `submitters/results`.

`hyperlane submit` wrote its results through the same Safe bundle writer as `warp apply`:
- Safe Transaction Builder payloads were written as `combined-chainId<chainId>-safe<address>-<timestamp>-receipts.json` bundles, one per Safe, instead of `<chain>-<submitter>-<timestamp>-receipts.json`, with the same content. A `routingSender` submission with Safe Transaction Builder children wrote one importable bundle per Safe instead of an array of payloads.
- The other results, such as receipts and the deferred execute transactions of timelock and AccessManager submitters, were still written to `<chain>-<submitter>-<timestamp>-receipts.json`, so a timelock or AccessManager over a Safe Transaction Builder wrote its payload and its execute transactions to separate files.
