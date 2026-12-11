## [4.1.0] - 2026-12-11

* refactor(agents): delete dead code and share relayer message filters (#10243)

## [4.0.0] - 2026-11-17

* perf: remove hot-path serialization with bounded concurrency (#9958)

## [3.0.0] - 2026-10-23

* feat(validators)!: migrate signing and checkpoint storage to GCP (#9160)
* fix(core): avoid HyperlaneMessage::from panics in indexer paths (#9181)
* fix(rust): centralize secret redaction and preserve RPC diagnostics (#9897)
* fix(security): bound remote inputs and preserve chain-specific safety checks (#9767)
* fix(tron): mirror EVM Null/aggregation/routing ISM dry-run handling (#9756)
* perf(metrics): avoid redundant block detail reads (#9442)

## [2.3.0] - 2026-07-20

* feat(infra): add Tron mainnet deployment (#8356)
* feat(tron): migrate Tron agents from gRPC to HTTP API (#8370)
* feat: tron ccip support (#8849)
* fix: process gas estimation for trusted relayer isms (#8457)

## [2.1.0] - 2026-03-04

* feat(tron): add ethereum compatibility & tron aws signer (#8222)
* feat(tron): contract indexer (#7829)
* feat(tron): isms (#7830)
* feat(tron): lander (#7846)
* feat(tron): mailbox (#7831)
* feat(tron): merkle tree hook (#7833)
* feat(tron): protocol type (#7827)
* feat(tron): tron provider (#7828)
* feat(tron): validator announce (#7832)
