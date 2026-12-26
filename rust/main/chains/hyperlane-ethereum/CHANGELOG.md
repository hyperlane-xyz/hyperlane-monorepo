## [4.1.0] - 2026-12-22

* chore(agents): reduce repetitive Rust agent logs (#10281)
* feat(agents): price ethereum relayer tips from the p50 fee history (#10217)
* fix(agents): hold or defer lander fees the signer balance cannot cover (#10224)
* fix(agents): share one fallback client across ISM handles per destination (#10249)
* refactor(agents): delete dead code and share relayer message filters (#10243)

## [4.0.0] - 2026-11-17

* fix: enforce priority fee caps across EVM chains (#9938)

## [3.0.0] - 2026-10-23

* chore: remove august 2026 deprecated chains (#9248)
* feat(validators)!: migrate signing and checkpoint storage to GCP (#9160)
* fix(core): avoid HyperlaneMessage::from panics in indexer paths (#9181)
* fix(ethereum): strip custom RPC header query parameters (#9599)
* fix(rust): centralize secret redaction and preserve RPC diagnostics (#9897)
* fix(rust): decode unsigned zkSync priority operations (#9224)
* fix(rust): pin dynamic block tags before quorum voting (#9217)
* fix(security): bound remote inputs and preserve chain-specific safety checks (#9767)
* fix: add timeout to FallbackProvider::call to unblock stalled providers (#9195)
* fix: stop idle validator checkpoint polling and back off RPC rate limits (#9682)
* perf(agents): coalesce dynamic block-tip reads (#9164)
* perf(ethereum): hedge pinned fallback reads (#9395)
* perf(metrics): avoid redundant block detail reads (#9442)

## [2.3.0] - 2026-07-20

* feat(tron): migrate Tron agents from gRPC to HTTP API (#8370)
* feat: index same chain ccr swaps (#8796)
* feat: moonpay extension (#8859)
* feat: relayer api (#8364)
* fix: aggregation ism run verify (#8417)
* fix: nested trusted relayer ism (#8721)
* fix: process gas estimation for trusted relayer isms (#8457)
* fix: rate limit ism inside aggregation ism (#8709)
* fix: support cctp general message passing (#8705)
* perf(ethereum): avoid chain ID fetch for ISM reads (#9031)
* refactor(evm): remove evm tron techstack (#8408)
* revert: aggregation ISM verify change (#8417) (#8451)

## [2.1.0] - 2026-03-04

* feat(tron): add ethereum compatibility & tron aws signer (#8222)
* fix(agents): skip block gas limit cap when RPC returns zero (#8152)
* fix: use Plume mainnet in test instead of removed PlumeTestnet

## [2.0.0] - 2026-01-06

* feat: always log metadata bytes as hex (#7566)
* feat: rotate provider if eth_getTransactionReceipt returns JSON null (#7489)

## [1.6.0] - 2025-11-06

* feat(lander): Builder stage popping several payloads at a time (#6557)
* feat(lander): more advanced nonce manager (#6504)
* feat: Cap gasPrice escalation (by Claude) (#6862)
* feat: Deprioritize failed providers (#6613)
* feat: add gas limit cap (#6879)
* feat: change span to debug (#6663)
* feat: fallback to single tx submission if batching fails (#7247)
* fix: Add log on value is null (#7325)
* fix: Add provider host to logging for EVM (#7068)
* fix: Lander nonce add logs (#7260)
* fix: Request more fee history percentiles if default one returned zeros (#7047)
* refactor: align radix custom rpc header with evm implementation (#7110)
