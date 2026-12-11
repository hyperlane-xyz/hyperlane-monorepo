## [4.1.0] - 2026-12-11

* feat: sign reveal lookups over the delivered message (#10152)
* fix(agents): share one fallback client across ISM handles per destination (#10249)
* refactor(agents): delete dead code and share relayer message filters (#10243)

## [4.0.0] - 2026-11-17

* perf: narrow reads and overlap independent RPC calls (#9959)

## [3.0.0] - 2026-10-23

* chore: deprecate 8 mainnet chains (aug 18 batch) (#9273)
* chore: remove august 2026 deprecated chains (#9248)
* chore: remove unused Fuel integration (#9723)
* feat(agents): persist backward index progress (#9325)
* feat(ccs): standardize EVM authentication across read APIs (#9873)
* feat(infra): restore Sonic agent support (#9288)
* feat: sep 4 deprecations (#9455)
* fix(core): avoid HyperlaneMessage::from panics in indexer paths (#9181)
* fix(infra): restore Nibiru and B² agent operations (#9140)
* fix(rust): centralize secret redaction and preserve RPC diagnostics (#9897)
* fix: add timeout to FallbackProvider::call to unblock stalled providers (#9195)
* fix: stop idle validator checkpoint polling and back off RPC rate limits (#9682)
* perf(core): reduce encoding and typed storage allocations (#9489)
* perf(metrics): avoid redundant block detail reads (#9442)
* perf(rust): coalesce fallback provider health probes (#9215)

## [2.3.0] - 2026-07-20

* chore: jun 5 deprecations (21 chains) (#8860)
* chore: remove july 2026 deprecated chains (#9043)
* feat: apr 6 deprecations (#8518)
* feat: deploy to seismictestnet (#8852)
* feat: faster polling for validator signatures (#8843)
* feat: index same chain ccr swaps (#8796)
* feat: relayer api (#8364)
* feat: sealevel metaswaps reveals (#8930)
* fix(agents): scale wallet balance metric by configured native token decimals (#9017)
* fix: relay api gas payments (#8690)
* fix: retry ICA reveal messages when commit is not yet confirmed (#8836)
* refactor(evm): remove evm tron techstack (#8408)

## [2.1.0] - 2026-03-04

* chore: enable modetestnet again (#8057)
* feat(agents): add chain configuration metrics (#8185)
* feat(tron): add ethereum compatibility & tron aws signer (#8222)
* feat(tron): protocol type (#7827)
* fix: aleo metadata builder (#7954)
* fix: use correct decimals for Aleo wallet balance metric (#8097)
* tidying up

## [2.0.0] - 2026-01-06

* chore: aleo testnet deployment (#7589)
* chore: deprecate form, inevm, injective, mint, neutron, osmosis, svmbnb (#7646)
* feat: aleo deployment (#7627)
* feat: always log metadata bytes as hex (#7566)
* feat: crash loop even in the event `reorg_flag.json` is unparsable (#7464)
* feat: dedupe sealevel transaction hashes (#7555)
* feat: rotate provider if eth_getTransactionReceipt returns JSON null (#7489)

## [1.6.0] - 2025-11-06

* chore: deprecate chains from infra (#6850)
* chore: deprecate legacy lumia mailbox (#6985)
* chore: deprecate sovachain, holesky (#7279)
* chore: deprecate trumpchain, real, treasure (#6598)
* chore: sept 2025 testnet pruning (#7011)
* feat: add celestia testnet (#6696)
* feat: add galactica, remove kroma (#6622)
* feat: deploy to giwasepolia (#7081)
* feat: deploy to sovachain, deprecate proofofplay (#7166)
* feat: deprecate infinityvm, game7, alephzero (#7099)
* feat: ensure parity between KnownHyperlaneDomain and json config file (#6793)
* feat: sep 29 chain deploys (#7122)
* fix: Log failed requests (#6462)
