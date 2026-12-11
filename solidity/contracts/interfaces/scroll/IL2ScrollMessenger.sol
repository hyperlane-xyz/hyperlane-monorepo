// SPDX-License-Identifier: MIT OR Apache-2.0
pragma solidity >=0.8.0;

import {IScrollMessenger} from "./IScrollMessenger.sol";

/**
 * @title IL2ScrollMessenger
 * @notice Interface for Scroll's canonical L2ScrollMessenger contract.
 */
interface IL2ScrollMessenger is IScrollMessenger {
    /// @notice Executes an L1 -> L2 message relayed from L1ScrollMessenger.
    function relayMessage(
        address from,
        address to,
        uint256 value,
        uint256 nonce,
        bytes calldata message
    ) external;
}
