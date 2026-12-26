## [4.1.0] - 2026-12-22

* chore(agents): reduce repetitive Rust agent logs (#10281)
* feat(scraper): persist confirmed Merkle tree frontiers (#10151)
* feat(scraper): wake indexing on finalized Solana events (#10120)
* fix(agents): address validator and scraper post-merge findings (#10210)
* fix(agents): share one fallback client across ISM handles per destination (#10249)
* fix(scraper): bound reconciliation scans and database concurrency (#10084)
* fix(scraper): hold reconciliation permits through statement completion (#10091)
* fix(scraper): index on the first wake-up per block (#10122)
* fix(scraper): recover pruned checkpoints from finalized event history (#10208)
* fix(scraper): retain checkpoints for custom confirmation windows (#10070)
* fix(scraper): retry sequence gaps behind the indexed cursor (#10207)
* fix(scraper): tighten confirmed Merkle reads and pagination (#10156)
* fix: Coalesce removed log wakes by block hash (#10139)
* perf(scraper): consume dispatch reconciliation pages in place (#10306)
* perf(scraper): hash dispatches only to break event sort ties (#10303)
* perf(scraper): move owned rows into near-head inserts (#10304)
* refactor(agents): delete dead code and share relayer message filters (#10243)

## [4.0.0] - 2026-11-17

* feat(scraper): add WebSocket event and confirmation wake-ups (#9975)
* fix(scraper): enrich transactions before confirmation (#10027)
* fix(scraper): poll all chains every five seconds (#9907)
* fix(scraper): refresh tagged finality on websocket heads (#10041)
* fix(scraper): wake enrichment when events become confirmed (#9979)
* perf: narrow reads and overlap independent RPC calls (#9959)
* perf: remove hot-path serialization with bounded concurrency (#9958)

## [3.0.0] - 2026-10-23

* feat(agents): persist backward index progress (#9325)
* feat(ccs): standardize EVM authentication across read APIs (#9873)
* feat(scraper): index EVM events near head with deferred confirmation (#9676)
* feat(scraper): index all supported VMs near head (#9704)
* feat(scraper): index merkle tree insertions (#9276)
* feat(scraper-proxy): add durable gas payment cursors (#9393)
* feat: add scraper DB GraphQL proxy (#9238)
* fix(rust): centralize secret redaction and preserve RPC diagnostics (#9897)
* fix(rust): heartbeat idle contract sync tasks (#9222)
* fix(scraper)!: compact scraper cursor table (#9258)
* fix(scraper): address near-head review follow-ups (#9716)
* fix(scraper): back off incomplete sequence ranges (#9165)
* fix(scraper): bound and streamline event ingestion (#9476)
* fix(scraper): bound near-head header cleanup scans (#9703)
* fix(scraper): hold unproven near-head ranges and retry failed chain setup (#9810)
* fix(scraper): include transaction index in event positions (#9773)
* fix(scraper): inherit Ethereum reorg period (#9600)
* fix(scraper): persist events with unresolvable log meta (#9284)
* fix(scraper): persist independent event watermarks (#9677)
* fix(scraper): require the gas payment index cutover at startup (#9775)
* fix(scraper): resume near-head indexing without archive state (#9794)
* fix(scraper): retry incomplete near-head ranges (#9803)
* fix(scraper): retry ranges with incomplete event enrichment (#9673)
* fix(scraper): unstick near-head confirmation and reduce DB load (#9707)
* fix(scraper-proxy): limit gas payment replay rows before joining metadata (#9712)
* perf(scraper): add opt-in indexes for scoped event counts (#9491)
* perf(scraper): back off raw dispatch reconciliation scans (#9226)
* perf(scraper): drain near-head work with bounded event budgets (#9680)
* perf(scraper): isolate near-head checkpoints (#9710)
* perf(scraper): publish confirmation by frontier (#9713)
* perf(scraper): reduce enrichment and sequence lookup work (#9468)
* perf(scraper): reduce near-head RPC and CPU usage (#9796)
* perf(scraper): retry known raw dispatches directly (#9449)
* perf(scraper): short-circuit failed Sealevel IGP ranges (#9227)
* perf(scraper): skip unchanged delivery replay updates (#9689)
* perf(scraper): streamline CCR replay and cursor persistence (#9521)
* perf: speed up builds and e2e tests (#9529)
* refactor(scraper): simplify the live near-head indexing pipeline (#9899)

## [2.3.0] - 2026-07-20

* chore: jun 5 deprecations (21 chains) (#8860)
* feat(tron): migrate Tron agents from gRPC to HTTP API (#8370)
* feat: index same chain ccr swaps (#8796)
* feat: static interval override for idle indexing and validator checkpoint polling (#8989)
* fix(scraper): retry dispatches on partial enrichment (#8891)
* refactor(evm): remove evm tron techstack (#8408)
* test(tron): agent e2e tests (#8427)

## [2.1.0] - 2026-03-04

* feat(agents): add chain configuration metrics (#8185)
* feat(tron): add ethereum compatibility & tron aws signer (#8222)
* feat: Store Raw Message Dispatches (#7714)
* fix(scraper): Optimize message_view query performance
* fix(scraper): Reorder message unique index to support origin-only queries (#7945)
* fix(scraper): add retry logic to init-db database connection (#8068)

## [2.0.0] - 2026-01-06

* chore: deprecate form, inevm, injective, mint, neutron, osmosis, svmbnb (#7646)
* feat(rust): feature-gate Aleo chain support to reduce CI build times (#7569)
* feat: rotate provider if eth_getTransactionReceipt returns JSON null (#7489)

## [1.6.0] - 2025-11-06

* chore: deprecate cheesechain (#7307)
* feat: Override the lowest block height with value from settings (#6451)
* feat: radix e2e tests (#7060)
* feat: try to build cursor multiple times before giving up (#7225)
* fix: Add domain into spans in Scraper (#6846)
* fix: Improve logging for cursor creation (#6836)
* fix: Scraper: Do nothing when block with hash is already in database (#7289)
