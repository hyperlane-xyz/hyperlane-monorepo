## [4.1.0] - 2026-12-22

* chore(agents): reduce repetitive Rust agent logs (#10281)

## [4.0.0] - 2026-11-17

* perf: narrow reads and overlap independent RPC calls (#9959)

## [3.0.0] - 2026-10-23

* ci: parallelize sealevel e2e and rust tests, cache Solana downloads (#9734)
* fix(ci): remove recurring CI flakes and broken scheduled jobs (#9726)
* fix(ci): stabilize Tron test runtime (#9105)
* fix(radix): widen e2e transaction epoch window (#9560)
* fix: stabilize Rust E2E image startup and completion checks (#9605)
* perf: speed up builds and e2e tests (#9529)

## [2.3.0] - 2026-07-20

* fix(test): retry cosmos native e2e transactions to prevent flaky failures (#8354)
* test(tron): agent e2e tests (#8427)

## [2.1.0] - 2026-03-04

* feat(agents): add chain configuration metrics (#8185)
* feat: Store Raw Message Dispatches (#7714)
* fix(starknet-e2e): replace hardcoded sleep with RPC readiness check (#8190)
* perf(ci): speed up non-EVM Rust E2E tests (#8211)

## [2.0.0] - 2026-01-06

* feat!: pnpm migration (#7410)
* feat: store newly assigned nonce to tx and db (#7317)
* fix: Reduce run time for e2e tests (#7380)

## [1.6.0] - 2025-11-06

* feat(submitter): Naive NonceManager implementation with passing E2E (#6378)
* feat: jun 9 multisig batch (#6482)
* fix: radix docker e2e command (#7118)
