# Export retained EVM transaction locators

Use a retained RocksDB checkpoint or a copy taken while the agent was stopped. Run from `rust/main`, passing the destination chain and its Hyperlane domain ID. Transaction indexes start at 1. Supply an inclusive range of up to 1,000 indexes.

```sh
cargo run --locked -p lander --bin export-lander-attempts -- /path/to/snapshot ethereum 1 10001 11000 > locators.json
```

The exporter opens RocksDB in read-only mode and reads the Lander index and payload tables. Record the checkpoint identity outside the export. The snapshot sequence and highest index help detect a changed copy across pages. The output contains stored transaction hashes, a transaction and payload UUID, and the retained payload target and message ID candidate when available. The latest stored precursor can supply a signer and chain ID hint. Missing indexes, records, targets and hashes stay visible. A changed UUID or malformed EVM hash stops the export. Each row describes mutable database state at snapshot time. Canonical receipt verification establishes the execution outcome, payer, cost and exact message membership. An empty hash list can follow a crash or an unsent attempt. `accountingComplete` is always `false`.
