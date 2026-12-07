# Mailbox

The Mailbox program lives here.

To build:

```
cargo build-sbf --arch sbf
```

To run unit tests:

```
cargo test
```

To run functional/integration tests, see the crate `../mailbox-test`.

## Buffered delivery

`InboxProcessFromAccount` takes the buffer as its first account, read-only,
followed by the usual `InboxProcess` accounts in the same order. Its only
instruction data is the Borsh enum tag. The client uploads these bytes to the
buffer before delivery and can reclaim the account afterward.

```text
u32_le(metadata length) || ISM metadata || encoded Hyperlane message
```

The encoded message includes the 77-byte Hyperlane header. Metadata and message
together can occupy up to 10,224 bytes, or 10,228 bytes including the buffer’s
length prefix. At that size the ISM’s `Verify` instruction fills the 10,240-byte
Solana CPI data limit. The prefix belongs only to the buffer. Each program’s
heap and compute consumption can lower the executable size for a given call.

The stock relayer uses inline delivery. A buffered client must resolve the ISM
and recipient accounts for large payloads locally or through another mechanism
that fits the RPC simulation packet limit. Account references must still fit in
the delivery transaction. Both entry points use the same ISM verification,
recipient handler, and processed-message PDA for replay protection.
