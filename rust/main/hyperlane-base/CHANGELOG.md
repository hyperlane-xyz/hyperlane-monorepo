## [4.1.0] - 2026-12-22

* chore(agents): reduce repetitive Rust agent logs (#10281)
* feat(agents): price ethereum relayer tips from the p50 fee history (#10217)
* fix(agents): recover and back off backward block gaps (#10117)
* fix(agents): share one fallback client across ISM handles per destination (#10249)
* fix: point dead docs links at current pages (#10105)
* perf(agents): check sorted sync sequences without rebuilding sets (#10307)
* refactor(agents): delete dead code and share relayer message filters (#10243)

## [4.0.0] - 2026-11-17

* feat(validator)!: remove lightweight mode and WebSocket replay (#10038)
* feat: add public Merkle-only validator WebSocket (#10061)
* feat: support fractional polling intervals (#9972)
* fix(diagnostics): preserve snapshot progress and retry recovery (#9984)
* fix: enforce priority fee caps across EVM chains (#9938)
* perf: remove hot-path serialization with bounded concurrency (#9958)

## [3.0.0] - 2026-10-23

* chore: remove unused Fuel integration (#9723)
* feat(agents): expose Tokio blocking pool metrics (#9390)
* feat(agents): persist backward index progress (#9325)
* feat(ccs): standardize EVM authentication across read APIs (#9873)
* feat(metrics): attribute RPC requests by operation (#9453)
* feat(validators)!: migrate signing and checkpoint storage to GCP (#9160)
* feat: support validator indexing over scraper WebSocket (#9324)
* fix(agent): default Solana reads to transaction v1 (#9641)
* fix(agents): bound authenticated GCS storage responses (#9688)
* fix(agents): contain Lander recovery side effects (#9451)
* fix(agents): redact signer private keys from Debug output and errors (#9866)
* fix(agents): suppress OAuth token debug logs (#9567)
* fix(rust): centralize secret redaction and preserve RPC diagnostics (#9897)
* fix(rust): heartbeat idle contract sync tasks (#9222)
* perf(agents): coalesce dynamic block-tip reads (#9164)
* perf(core): reduce encoding and typed storage allocations (#9489)
* perf(metrics): avoid redundant block detail reads (#9442)
* perf(rust): back off repeated contract sync fetch errors (#9216)
* perf(rust): upgrade scraper websocket transport (#9613)
* perf(storage): reduce S3 checkpoint copies and initialization contention (#9472)
* refactor(agents): share scraper websocket protocol (#9391)
* refactor: share scraper WebSocket handling across agents (#9610)
* test: make scraper websocket tests independent of scheduler timing (#9733)

## [2.3.0] - 2026-07-20

* feat(tron): migrate Tron agents from gRPC to HTTP API (#8370)
* feat: cache AWS KMS signer construction (#9030)
* feat: enforce S3 checkpoint object size cap during download, not before (#9029)
* feat: index same chain ccr swaps (#8796)
* feat: relayer api (#8364)
* feat: sealevel metaswaps reveals (#8930)
* feat: static interval override for idle indexing and validator checkpoint polling (#8989)
* feat: tron ccip support (#8849)
* fix(agents): remove rusoto-based AWS region validation for signer config (#8670)
* fix(agents): scale wallet balance metric by configured native token decimals (#9017)
* fix: install explicit rustls CryptoProvider to fix TLS backend regression (#9001)
* fix: process gas estimation for trusted relayer isms (#8457)
* fix: skip scraper lookup for txHash (#8517)
* refactor(evm): remove evm tron techstack (#8408)

## [2.2.0] - 2026-03-09

* chore: migrate spellchecker from codespell to typos (#8214)

## [2.1.0] - 2026-03-04

* feat(agents): add chain configuration metrics (#8185)
* feat(tron): add ethereum compatibility & tron aws signer (#8222)
* feat(tron): contract indexer (#7829)
* feat(tron): isms (#7830)
* feat(tron): lander (#7846)
* feat(tron): mailbox (#7831)
* feat(tron): merkle tree hook (#7833)
* feat(tron): protocol type (#7827)
* feat(tron): tron provider (#7828)
* feat(tron): validator announce (#7832)
* feat: Allow fetching aws signer keys with container provider (#7695)
* feat: Set Lander as the default submitter for Aleo (#7741)
* fix: Backward cursor handling single message (#7826)
* fix: aleo metadata builder (#7954)
* refactor(metrics): remove remote label from hyperlane_last_known_message_nonce (#7992)

## [2.0.0] - 2026-01-06

* feat(rust): feature-gate Aleo chain support to reduce CI build times (#7569)
* feat: Aleo HyperlaneProvider (#7344)
* feat: add relayer API endpoint to reset upper nonce for a given evm chain (#7372)
* feat: aleo application verifier (#7400)
* feat: aleo indexer (#7369)
* feat: aleo ism (#7392)
* feat: aleo mailbox (#7444)
* feat: aleo metric provider (#7469)
* feat: aleo signer (#7408)
* feat: aleo tx submission (#7414)
* feat: aleo validator announce (#7445)
* feat: allow rpc header for starknet chains (#7605)
* feat: crash loop even in the event `reorg_flag.json` is unparsable (#7464)
* feat: rotate provider if eth_getTransactionReceipt returns JSON null (#7489)
* refactor: Remove duplication and move tests into separate files (#7357)

## [1.6.0] - 2025-11-06

* chore: use lander for radix (#7144)
* feat(relayer): default to Lander for evm tx submission (#6695)
* feat(scraper): Add span to cursor indexer task (#7232)
* feat: Add configurable lowest block height to sequence-aware backward cursor (#6436)
* feat: Make Lander the default transaction submitter for Sealevel (#7171)
* feat: add tests to check relative block or seq works (#7029)
* feat: add timeout to AwsSigner (#6414)
* feat: aleo protocol type (#7323)
* feat: allow for relative configurable lowest block height (#6674)
* feat: report chain metrics for unknown domains as well (#6801)
* fix: Add domain into span on creating signer (#6831)
* fix: Bring back domain span so that we can filter by it in agents (#6740)
