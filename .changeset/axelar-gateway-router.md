---
"@hyperlane-xyz/core": minor
---

Added `AxelarGatewayRouter`, `AxelarGasService`, `AxelarMessage`, and `IAxelarGatewayRouter` so existing Axelar GMP applications (`IAxelarExecutable`) using prepaid, message-only `callContract` workflows can dispatch, prepay gas for, and validate cross-chain contract calls over Hyperlane without modifying application code. Post-dispatch gas top-ups (such as `addNativeGas`) are not supported, token-bridge calls (`callContractWithToken` and `sendToken`) revert, and Express payment selectors (`payNativeGasForExpressCall` and `payGasForExpressCall`) accept prepaid funds for ABI compatibility without providing Axelar Express execution.
