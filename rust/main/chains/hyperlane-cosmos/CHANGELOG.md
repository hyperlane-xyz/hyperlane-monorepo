## [4.1.0] - 2026-12-11

* fix(cosmos): decode Injective EthAccount with prost and drop protobuf 2 (#10094)
* refactor(agents): delete dead code and share relayer message filters (#10243)

## [3.0.0] - 2026-10-23

* fix(agents): redact signer private keys from Debug output and errors (#9866)
* fix(core): avoid HyperlaneMessage::from panics in indexer paths (#9181)
* fix(rust): allow recipient-less native Cosmos transactions (#9220)
* fix(rust): centralize secret redaction and preserve RPC diagnostics (#9897)
* fix(security): bound remote inputs and preserve chain-specific safety checks (#9767)
* fix: add Cosmos gas floor for validator announcements (#9202)
* perf(metrics): avoid redundant block detail reads (#9442)

## [2.2.0] - 2026-03-09

* chore: migrate spellchecker from codespell to typos (#8214)

## [2.1.0] - 2026-03-04

* feat(agents): add chain configuration metrics (#8185)

## [2.0.0] - 2026-01-06

* chore: deprecate form, inevm, injective, mint, neutron, osmosis, svmbnb (#7646)
* chore: increase tonic message size (#7434)
* feat: always log metadata bytes as hex (#7566)
* fix(cosmos): add MessageIdMultisigIsm support in validators_and_threshold (#7541)

## [1.6.0] - 2025-11-06

* feat: migrate from tendermint to cometbft (#6834)
* fix: add message id multisig ism to relayer (#7061)
* refactor(agents): CosmWasm <> CosmosNative deduplication (#6012)
