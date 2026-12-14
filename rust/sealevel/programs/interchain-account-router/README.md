# Sealevel interchain account router

Minimal bidirectional ICA router. Authenticated incoming messages execute ordered
CPIs under a deterministic ICA authority inside the standard Hyperlane `Handle`
interface. Basic calls interoperate with the EVM router registered as
`interchainAccountRouterV3`.

## Wire format

```text
0x00 | owner: bytes32 | ism: bytes32 | salt: bytes32 | abi.encode(Call[])
Call = (bytes32 to, uint256 value, bytes data)
```

For EVM targets, left-pad the 20-byte contract address to 32 bytes. `data` is
ordinary EVM calldata and `value` is preserved unchanged.
For Sealevel targets, `to` is the program ID, `value` must be zero, and `data` is
Borsh-encoded `SealevelCallData`:

```text
accounts: Vec<{ pubkey: Pubkey, is_signer: bool, is_writable: bool }>
data: Vec<u8>  // native instruction bytes
```

The ordered account metas are inside the authenticated message. The relayer supplies
the corresponding accounts; it cannot substitute addresses or expand CPI privileges.
Only the ICA authority may be requested as a signer. SOL transfers use explicit
system-program instructions signed by that authority.

## Incoming calls

Initialize the router with `init_instruction` before revoking its upgrade authority.
The authority signs against the canonical loader ProgramData account and becomes the
initial router owner. The configuration PDA uses the seed `"ica_router"` and stores
the immutable mailbox address.

The mailbox verifies each message with its current default ISM and signs for its
recipient-specific process authority. The router checks that signature and requires
a zero ISM in the body. An origin router can send without enrollment because it
has its own namespace. `interchain_account_address` derives the authority from

```text
["ica", origin.to_be_bytes(), owner, origin_router, [0; 32], salt]
```

This PDA can hold SOL, own accounts, and sign CPIs without account allocation.
`HandleAccountMetas` returns the config, ICA, and target programs and accounts in
first-use order. The mailbox prepends its process authority. Discovery merges
writable privileges across the batch. Each CPI uses the order and privileges
specified for that call. The 1,024-byte discovery response fits 29 distinct metas,
including config, ICA, and program IDs.

The mailbox records delivery atomically with the batch. A failed call rolls back
all previous calls and leaves the message available for retry. Solana rejects
indirect reentry into the active mailbox, including attempts to send a reply via
`callRemote` or `transferRemote`. Independent outbound dispatch is supported.

The relayer submits the message and ISM metadata inline. Both must fit alongside
account references in one transaction. On a v1-enabled destination the signed
transaction can occupy up to 4,096 bytes. In a local v1 delivery, eight SOL transfers
used a 2,209-byte ICA body and 458 bytes of multisig metadata in a 3,308-byte
transaction. Nine transfers (2,465-byte body) exhausted the mailbox heap in that
setup. Actual capacity depends on accounts, metadata, heap, and compute.

## Outgoing calls

| Builder | Destination router and ISM | Salt |
| --- | --- | --- |
| `call_remote_instruction` | Enrolled defaults | Zero |
| `call_remote_with_overrides_instruction` | Explicit arguments | Explicit argument |

Dispatch requires a nonzero destination router. A zero ISM selects
the destination mailbox default. The Hyperlane sender is the local router program
and the ICA owner is the signing wallet or calling program's PDA.

Supply the owner, payer, and a fresh unique-message signer. The payer covers the
mailbox fee and message-storage rent. The unique signer needs no funding or account
allocation. The mailbox assigns the nonce, rejects reuse of the unique signer,
and returns the message ID.

## Administration

Use `router_config_instruction` with the system program, writable config, and
signing writable owner. The owner funds additional rent as the config grows.

| Owner instruction | Effect |
| --- | --- |
| `EnrollRemoteRouter(s)` | Enroll a router with a zero ISM |
| `EnrollRemoteRouterAndIsm(s)` | Enroll a router and ISM together |
| `UnenrollRemoteRouter(s)` | Remove an existing router and retain its ISM |
| `TransferOwnership` | Transfer administration with `Some(pubkey)` or renounce with `None` |

Enrollment requires both existing defaults to be zero. A retained nonzero ISM
therefore blocks re-enrollment, matching EVM ICA. Batch updates are atomic.
These defaults apply only to outbound convenience calls.

`GetOwner`, `Routers(domain)`, `Isms(domain)`, and `Domains` take the read-only
config PDA. They return Borsh `SimulationReturnData` wrapping `Option<Pubkey>`,
`H256`, `H256`, and sorted `Vec<u32>`, respectively. Missing mappings return zero.
Up to 254 domains fit in the return data. Clients can read the config PDA directly
for the full list.

This program implements inline CALLS messages. Commitments, reveals, delegatecalls,
outbound buffers, gas payments, and custom hooks are outside its scope.

## Validation

From `rust/sealevel`:

```sh
cargo test -p hyperlane-sealevel-interchain-account-router
cargo clippy -p hyperlane-sealevel-interchain-account-router --all-targets --no-deps -- -D warnings
source programs/toolchain.env
cargo build-sbf --tools-version "$SBF_TOOLS_VERSION" --manifest-path programs/mailbox/Cargo.toml -- --locked
cargo build-sbf --tools-version "$SBF_TOOLS_VERSION" --manifest-path programs/interchain-account-router/Cargo.toml -- --locked
BPF_OUT_DIR="$PWD/target/deploy" cargo test -p hyperlane-sealevel-interchain-account-router --test functional
```

From `solidity`, run `forge test --match-test test_basicCallsWithSealevelV3`.
The Solidity and Rust tests share two mailbox message vectors. Each origin
dispatches a basic call and each destination checks its effect.

Tests cover warp ISM, router, gas, IGP, fee, and multi-route ownership changes
through mailbox delivery; rent funding and ownership revocation; atomic rollback and retry,
initialization authorization, account privileges, mailbox replay protection,
rejection of mailbox callbacks, independent outbound dispatch, and an
independently generated ethers ABI fixture.
