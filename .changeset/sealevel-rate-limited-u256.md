---
'@hyperlane-xyz/sealevel-sdk': minor
'@hyperlane-xyz/sdk': minor
---

The Sealevel composite ISM `rateLimited` node's `maxCapacity` and `filledLevel` were widened from u64 to U256, so transfers above u64::MAX message units (common on routes with 18-decimal remotes) were metered against `maxCapacity` instead of always being rejected. The sealevel-sdk composite ISM codec encoded and decoded both fields as 32-byte little-endian values, the embedded composite ISM program bytes were regenerated, and the artifact validation bound for `rateLimited.maxCapacity` was raised to u256::MAX. The SDK `CompositeIsmConfigSchema` bound for `rateLimited.maxCapacity` was raised from u64::MAX to u256::MAX. Composite ISMs already deployed with a `rateLimited` node must be redeployed, not upgraded, because the stored account layout changed.
