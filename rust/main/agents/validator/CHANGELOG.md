## [4.1.0] - 2026-12-22

* chore(agents): reduce repetitive Rust agent logs (#10281)
* feat(validator): bootstrap from verified on-chain Merkle frontiers (#10158)
* fix(agents): address validator and scraper post-merge findings (#10210)
* fix(agents): share one fallback client across ISM handles per destination (#10249)
* refactor(agents): delete dead code and share relayer message filters (#10243)

## [4.0.0] - 2026-11-17

* feat(infra): deploy Tempo core, V3 routers, and agents (#9914)
* feat(validator)!: remove lightweight mode and WebSocket replay (#10038)
* feat(validator): use reorg periods for scraper confirmations (#9910)
* feat: add public Merkle-only validator WebSocket (#10061)
* feat: support fractional polling intervals (#9972)
* fix(validator): verify new WebSocket insertions immediately (#10007)
* refactor(validator): simplify websocket-driven checkpoint verification (#10018)

## [3.0.0] - 2026-10-23

* chore(infra): deploy relayer WebSocket indexing (#9580)
* chore(infra): roll out majority consensus for validators (#9667)
* chore: remove unused Fuel integration (#9723)
* feat(ccs): standardize EVM authentication across read APIs (#9873)
* feat(metrics): attribute RPC requests by operation (#9453)
* feat(validator): add lightweight WebSocket validation and backfill progress (#9661)
* feat(validator): quorum-verify safety-critical merkle tree reads (#9124)
* feat(validators)!: migrate signing and checkpoint storage to GCP (#9160)
* feat: support validator indexing over scraper WebSocket (#9324)
* fix(ci): remove recurring CI flakes and broken scheduled jobs (#9726)
* fix(rust): centralize secret redaction and preserve RPC diagnostics (#9897)
* fix(validator): back off failed announcement retries (#9225)
* fix(validator): expose checkpoint production readiness (#9416)
* fix(validator): halt before overwriting conflicting signed checkpoints (#9684)
* fix(validator): halt checkpoint writers and persist reorg guards (#9674)
* fix(validator): merge rpcUrls into additional quorum RPC vote (#9151)
* fix(validator): raise WebSocket progress grace to 5min (#9597)
* fix(validator): restrict quorum RPCs to merkle tree root reads only (#9177)
* fix: stop idle validator checkpoint polling and back off RPC rate limits (#9682)
* perf(rust): upgrade scraper websocket transport (#9613)
* perf(validator): bound persistent log growth (#9322)
* perf(validator): reduce checkpoint verification and backfill overhead (#9471)
* perf(validator): restore GCS Merkle snapshots (#9690)
* perf(validator): restore merkle tree from snapshot, replay only tail (#9448)
* perf(validator): wake checkpoint submitter on insertions (#9392)
* perf: checkpoint validator WebSocket cursor writes (#9352)
* refactor(agents): share scraper websocket protocol (#9391)
* refactor: share scraper WebSocket handling across agents (#9610)
* test: make scraper websocket tests independent of scheduler timing (#9733)

## [2.3.0] - 2026-07-20

* feat(tron): migrate Tron agents from gRPC to HTTP API (#8370)
* feat: faster polling for validator signatures (#8843)
* feat: static interval override for idle indexing and validator checkpoint polling (#8989)
* fix(validator): remove rusoto-based AWS region validation (#8669)
* fix(validator): reuse validator key as Tron origin chain signer (#8911)
* perf(validator): remove final checkpoint pacing delay (#9033)

## [2.1.0] - 2026-03-04

* feat(tron): protocol type (#7827)
* fix(validator): tighten timestamp tolerance in reorg test (#8020)

## [2.0.0] - 2026-01-06

* feat(rust): feature-gate Aleo chain support to reduce CI build times (#7569)
* feat: Aleo HyperlaneProvider (#7344)
* feat: aleo fallback provider (#7407)
* feat: aleo validator announce (#7445)
* feat: crash loop even in the event `reorg_flag.json` is unparsable (#7464)
* refactor: Remove duplication and move tests into separate files (#7357)

## [1.7.0] - 2025-11-10

* feat: make validator startup more resilient (#7342)

## [1.6.0] - 2025-11-06

* feat(validator): record reorg logs (#7238)
* feat: add metric for observed block height of checkpoints (#7146)
* feat: added fallback to starknet providers (#6537)
* feat: revert metric (#7196)
* feat: validator overwrite and log any checkpoints that don't match its current in-memory version (#6500)
* fix: validator count fetching upon startup is retried (#6470)
* refactor: Move tests into a separate file to simplify code navigation (#7126)
