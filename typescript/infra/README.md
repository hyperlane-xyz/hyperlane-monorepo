# @hyperlane-xyz/infra

Various scripts and utilities for managing and deploying Hyperlane infrastructure.

## Tips

- To enable more verbose logging, see the log env vars mentioned in the [root readme](../../README.md)
- To configure the local registry path, set the `REGISTRY_URI` env var

## Core ISM governance

Work on one mainnet3 destination at a time. Keep a separate setup file for each destination and fork. Start with `{"chain":"base","recoveryKey":"<public EVM address>"}`. The key is the dedicated recovery validator's public address. The registry must have both v3 routers and the destination factories.

```sh
pnpm tsx scripts/keys/get-owner-ica.ts -e mainnet3 -c base --coreSetup base.json
pnpm tsx scripts/keys/get-timelocks.ts -e mainnet3 -c base --coreSetup base.json
```

These commands check the recorded deployments. To provision missing contracts, add `--deploy` to each in order. Keep the resulting file. The DAO ISM address is part of both account identities. Writers lock the file before reading it. If a deployment stops, verify the process has exited and reconcile receipts before removing a leftover `.lock`. Controllers are saved before role transactions. Repair incomplete grants separately. Verification reads grant history and requires an explorer or archive RPC.

Edit the origin configs in mainnet3 core. The deploy command below prompts before deploying missing children or a replacement wrapper. It records staged addresses without changing the Mailbox or transferring ownership.

```sh
pnpm tsx scripts/deploy.ts -e mainnet3 -m core -c base --coreSetup base.json
pnpm tsx scripts/check/check-deploy.ts -e mainnet3 -m core -c base --coreSetup base.json --transactionsFile calls.json
```

Review the Ethereum Safe, destination, inner call and value in the export. The value is twice the delivery quote to allow for price changes. The Safe is the refund address. New origins use the AW ICA. Existing route changes use the Regular ICA to schedule a two-day Mailbox swap. A swap requires the config controller to own the Mailbox. Submission and execution are separate. Recheck the full routing table before execution. Clear pending Safe proposals and in-flight ICA messages before staging a swap. Pause additions until it executes. Overlapping `setIsms` batches can revert together. Recheck and export only the remaining origins after delivery. To restage a cancelled swap, first confirm the old operation is cancelled and no messages or proposals are outstanding. Remove only `staged` from the record and rerun deploy. This path rejects dropped origins and does not manage mutable child edits.

After execution, repeat the check without `--transactionsFile`. A clean check means the ISM routes match. Run the ordinary core checker separately for other contracts.

### Local fork test

Run Ethereum and Base Anvil forks on ports 18545 and 18546 respectively, then run the following from this directory.

```sh
CORE_FORK_TEST=1 pnpm exec mocha --config ../sdk/.mocharc.json test/core-setup.fork-test.ts
```

The test impersonates the Safes on Ethereum and delivers emitted message bodies at the Base Mailbox boundary. It does not test relaying or recovery signatures.
