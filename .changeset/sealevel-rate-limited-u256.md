---
'@hyperlane-xyz/sealevel-sdk': minor
'@hyperlane-xyz/sdk': minor
---

The Sealevel composite ISM `rateLimited` node was widened to U256 so transfers above u64::MAX message units were metered against `maxCapacity` instead of always being rejected.

- `maxCapacity` and `filledLevel` were encoded as 32-byte little-endian values, and the embedded composite ISM program bytes were regenerated.
- The sealevel-sdk and SDK `rateLimited.maxCapacity` bounds were raised to u256::MAX.
- Composite ISMs already deployed with a `rateLimited` node must be redeployed, not upgraded, because the stored account layout changed.
- `update()` checked the root `UpdateConfig` transaction size before returning any transactions.
- `multisigMessageId` nodes were capped at 24 validators and a threshold of 8.
