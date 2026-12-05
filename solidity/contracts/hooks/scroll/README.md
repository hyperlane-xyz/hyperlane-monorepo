# Scroll Hooks and ISMs

Scroll native rollup bridge hooks and Interchain Security Modules (ISMs) authenticate Hyperlane messages between Ethereum L1 and Scroll L2 using Scroll's canonical `L1ScrollMessenger` and `L2ScrollMessenger` contracts.

## Contracts

| Direction | Origin Hook        | Destination ISM   | Security Mechanism                                                                                          |
| --------- | ------------------ | ----------------- | ----------------------------------------------------------------------------------------------------------- |
| L1 -> L2  | `ScrollHook`       | `ScrollIsm`       | Canonical `L1ScrollMessenger.sendMessage` queued via `L1MessageQueueV2` and relayed on Scroll L2            |
| L2 -> L1  | `ScrollL2ToL1Hook` | `ScrollL2ToL1Ism` | CCIP-Read (`EIP-3668`) fetching finalized batch Merkle proofs for `L1ScrollMessenger.relayMessageWithProof` |

## L1 -> L2 Message Flow (`ScrollHook` -> `ScrollIsm`)

1. `Mailbox.dispatch` on Ethereum L1 invokes `ScrollHook.postDispatch(metadata, message)`.
2. `ScrollHook` resolves the L2 gas limit (defaulting to `100,000` when unspecified or zero in `StandardHookMetadata`), validates it against both the execution floor (`IL1MessageQueue.calculateIntrinsicGasFee(...) + PRE_VERIFY_EXECUTION_GAS` plus `CALL_VALUE_TRANSFER_GAS` when forwarding ETH) and the `IScrollSystemConfig(l1MessageQueue.systemConfig()).messageQueueParameters()` cap, prices the fee via `estimateCrossDomainMessageFee(gasLimit)`, and calls `L1ScrollMessenger.sendMessage` targeting `ScrollIsm.preVerifyMessage(messageId, msgValue)`.
3. Scroll's sequencer relays the queued L1 message through `L2ScrollMessenger.relayMessage`, setting `xDomainMessageSender` to `ScrollHook`.
4. `ScrollIsm.preVerifyMessage` verifies both `msg.sender == address(l2Messenger)` and `l2Messenger.xDomainMessageSender() == authorizedHook`, marking `messageId` verified and recording any forwarded native ETH.
5. `Mailbox.process` on Scroll L2 calls `ScrollIsm.verify("", message)`, releasing any forwarded ETH to the Hyperlane recipient.

## L2 -> L1 Message Flow (`ScrollL2ToL1Hook` -> `ScrollL2ToL1Ism`)

1. `Mailbox.dispatch` on Scroll L2 invokes `ScrollL2ToL1Hook.postDispatch(metadata, message)`.
2. If configured with a non-zero `childHook` (for example an `InterchainGasPaymaster` funding L1 execution), `ScrollL2ToL1Hook` forwards `childHook.quoteDispatch(metadata, message)` first, then calls `L2ScrollMessenger.sendMessage` with exact `msgValue` (`gasLimit = 0`).
3. Once Scroll finalizes the L2 batch on Ethereum L1, a CCIP-Read-capable Hyperlane relayer calls `ScrollL2ToL1Ism.getOffchainVerifyInfo(message)`.
4. `ScrollL2ToL1Ism` reverts with `OffchainLookup` pointing to the `scroll` module on `@hyperlane-xyz/ccip-server` (`IScrollL2ToL1Service.getWithdrawalProof(bytes)`).
5. `ScrollService` checks `ScrollL2ToL1Ism.isVerified(message)` on L1 first (returning a fast-path CCIP tuple if the withdrawal was already relayed out-of-band on `L1ScrollMessenger`); otherwise it verifies the `SentMessage` event in the origin L2 transaction receipt, queries the Scroll Bridge History API (`/txsbyhashes`, falling back to paginated `/l2/unclaimed/withdrawals`) for the finalized `L2MessageProof`, cross-checks all claim fields against the on-chain L2 log and finalized L1 `IScrollChain.withdrawRoots(batchIndex)`, and returns the ABI-encoded proof tuple.
6. `ScrollL2ToL1Ism.verify(metadata, message)` validates the envelope (`from == authorizedHook`, `to == address(this)`, `value < 2^255`, and exact `preVerifyMessage(messageId, value)` calldata), invokes `L1ScrollMessenger.relayMessageWithProof`, asserts `isVerified(message)` (guarding against `L1ScrollMessenger`'s non-reverting `FailedRelayedMessage` path), and releases any forwarded ETH to the recipient. If the withdrawal was already relayed out-of-band on `L1ScrollMessenger`, `verify` succeeds idempotently without re-invoking `relayMessageWithProof`.

## Canonical Scroll Messenger Addresses

| Network        | `L1ScrollMessenger`                          | `L2ScrollMessenger`                          | Scroll Bridge History API                     |
| -------------- | -------------------------------------------- | -------------------------------------------- | --------------------------------------------- |
| Scroll Mainnet | `0x6774Bcbd5ceCeF1336b5300fb5186a12DDD8b367` | `0x781e90f1c8Fc4611c9b7497C3B47F99Ef6969CbC` | `https://mainnet-api-bridge-v2.scroll.io/api` |
| Scroll Sepolia | `0x50c7d3e7f7c656493D1D76aaa1a836CedfCBB16A` | `0xBa50f5340FB9F3Bd074bD638c9BE13eCB36E603d` | `https://sepolia-api-bridge-v2.scroll.io/api` |
