# Replay Hyperlane transactions with evm2

Replay captured Ethereum mainnet blocks offline to inspect a Mailbox delivery or Warp transfer. Each fixture includes the full block and the pre-state touched by its transactions. Replay checks block gas and the canonical receipt root. The fixture contains sparse state, so replay skips comparison against the canonical state root.

| Call                                 |                                  Ethereum block | Transaction index (zero-based) | Fixture                                              |
| ------------------------------------ | ----------------------------------------------: | -----------------------------: | ---------------------------------------------------- |
| `Mailbox.process`                    | [26552041](https://etherscan.io/block/26552041) |                            107 | [Mailbox fixture](fixtures/mailbox-26552041.bin.zst) |
| HYPER `transferRemote` via a wrapper | [25345867](https://etherscan.io/block/25345867) |                              2 | [Warp fixture](fixtures/warp-25345867.bin.zst)       |

## Install and replay

Build the standalone CLI with Rust 1.100.0, a C/C++ toolchain, CMake, `make`, and `m4`. Run the commands from the repository root.

```bash
rustup toolchain install 1.100.0 --profile minimal
cargo +1.100.0 install --locked --git https://github.com/alloy-rs/evm2 \
  --rev 3f3238d4ec87b5f10afd02b44fed8a3693c4b7ef evm2-cli

evm2 replay --json-output docs/evm-replay/fixtures/mailbox-26552041.bin.zst
evm2 replay --json-output docs/evm-replay/fixtures/warp-25345867.bin.zst
```

Each replay prints one JSON result with `"pass":true`, followed by a text summary.

To inspect opcode traces, write the JSON records to a temporary file. This traces the full block and can produce hundreds of megabytes of output.

```bash
trace_dir=$(mktemp -d "${TMPDIR:-/tmp}/evm2-trace.XXXXXX")
(
  set -o pipefail
  evm2 replay --json-traces docs/evm-replay/fixtures/mailbox-26552041.bin.zst \
    | sed -n '/^{/p' > "$trace_dir/mailbox-trace.jsonl"
)
```

The fixtures exercise the bytecode deployed at the captured block. Use Forge to test changes to contracts in this checkout and `hyperlane warp fork` to simulate pending governance transactions.

## Capture another block

Set `ETH_RPC_URL` to an Ethereum mainnet endpoint that serves historical state and supports `debug_traceBlockByNumber` with `prestateTracer` in both normal and diff mode. Replace the example block number with the mined transaction's block number. Capture also fetches up to 256 preceding headers for `BLOCKHASH`.

```bash
block=26552041
capture_dir=$(mktemp -d "${TMPDIR:-/tmp}/evm2-capture.XXXXXX")
fixture="$capture_dir/evm2-$block.bin.zst"
evm2 capture --rpc "$ETH_RPC_URL" --range "$block-$block" \
  --max-concurrent-requests 2 --output "$fixture" \
  && evm2 replay --json-output "$fixture"
```
