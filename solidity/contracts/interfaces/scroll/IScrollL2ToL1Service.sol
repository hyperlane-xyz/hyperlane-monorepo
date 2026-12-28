// SPDX-License-Identifier: MIT OR Apache-2.0
pragma solidity >=0.8.0;

import {IL1ScrollMessenger} from "./IL1ScrollMessenger.sol";

/**
 * @title IScrollL2ToL1Service
 * @notice CCIP-Read offchain lookup interface serving finalized Scroll L2 -> L1 withdrawal proofs.
 */
interface IScrollL2ToL1Service {
    /// @notice Resolves the L1ScrollMessenger relay parameters and Merkle proof for a Hyperlane message.
    function getWithdrawalProof(
        bytes calldata message
    )
        external
        view
        returns (
            address from,
            address to,
            uint256 value,
            uint256 nonce,
            bytes memory data,
            IL1ScrollMessenger.L2MessageProof memory proof
        );
}
