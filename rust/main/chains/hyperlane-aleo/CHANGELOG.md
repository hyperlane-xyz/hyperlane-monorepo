## [4.1.0] - 2026-12-11

* refactor(agents): delete dead code and share relayer message filters (#10243)

## [4.0.0] - 2026-11-17

* perf: narrow reads and overlap independent RPC calls (#9959)

## [3.0.0] - 2026-10-23

* feat(aleo): expose delegated prover phase metrics (#9541)
* feat(metrics): attribute RPC requests by operation (#9453)
* fix(agents): redact signer private keys from Debug output and errors (#9866)
* fix(aleo): avoid local proving fallback memory spike (#9422)
* fix(aleo): avoid retaining VMs for read-only providers (#9671)
* fix(aleo): avoid retrying terminal prover auth errors (#9459)
* fix(aleo): coalesce concurrent JWT refreshes (#9458)
* fix(aleo): contain delegated prover outages (#9456)
* fix(aleo): encode mapping keys in RPC URLs (#9293)
* fix(aleo): release initialized VM workers after final owner drop (#9672)
* fix(aleo): run circuit authorization on a dedicated thread and release its peak (#9745)
* fix(aleo): send content length when requesting proving JWT (#9540)
* fix(rust): centralize secret redaction and preserve RPC diagnostics (#9897)
* perf(aleo): avoid consensus decoding for finalized block metadata (#9799)
* perf(aleo): reduce delegated proving latency (#9818)
* perf(metrics): avoid redundant block detail reads (#9442)

## [2.3.0] - 2026-07-20

* feat: aleo ARC-20 v2 tokens + mainnet USDC/USDT/ETH/WBTC/SOL rollout (#8969)

## [2.2.0] - 2026-03-09

* chore: migrate spellchecker from codespell to typos (#8214)

## [2.1.0] - 2026-03-04

* chore: update chunk size again (#7825)
* feat(aleo): local proving fallback (#8072)
* feat(aleo): move to encrypted proving requests (#8071)
* feat: clear auth token when request is unauthorzied (#7929)
* fix: only use the first slug for provider methods (#7869)

## [2.0.0] - 2026-01-06

* chore: aleo testnet deployment (#7589)
* feat: Aleo HyperlaneProvider (#7344)
* feat: Implement building transactions for Aleo in Lander (#7506)
* feat: Lander Aleo transaction submission (#7533)
* feat: Lander for Aleo: Add check of transaction status (#7586)
* feat: Lander for Aleo: Implement payload reverted method (#7591)
* feat: aleo application verifier (#7400)
* feat: aleo detect signer transfers (#7557)
* feat: aleo explicit optional mapping values (#7488)
* feat: aleo fallback provider (#7407)
* feat: aleo indexer (#7369)
* feat: aleo ism (#7392)
* feat: aleo mailbox (#7444)
* feat: aleo metric provider (#7469)
* feat: aleo optimizations (#7606)
* feat: aleo proving service (#7656)
* feat: aleo signer (#7408)
* feat: aleo tx submission (#7414)
* feat: aleo validator announce (#7445)
* feat: always log metadata bytes as hex (#7566)
* fix: aleo decimal places (#7654)
* fix: aleo recipient ism (#7584)
