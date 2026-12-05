// SPDX-License-Identifier: MIT OR Apache-2.0
pragma solidity >=0.8.0;

import {IScrollMessenger} from "./IScrollMessenger.sol";

/**
 * @title IScrollChain
 * @notice Minimal interface for Scroll's canonical L1 rollup contract.
 */
interface IScrollChain {
    /// @notice Returns true once a committed L2 batch has been finalized on L1.
    function isBatchFinalized(uint256 batchIndex) external view returns (bool);

    /// @notice Returns the withdraw trie Merkle root committed for a batch.
    function withdrawRoots(uint256 batchIndex) external view returns (bytes32);
}

/**
 * @title IL1ScrollMessenger
 * @notice Interface for Scroll's canonical L1ScrollMessenger contract.
 */
interface IL1ScrollMessenger is IScrollMessenger {
    /// @notice Inclusion proof against a finalized Scroll batch withdraw root.
    struct L2MessageProof {
        uint256 batchIndex;
        bytes merkleProof;
    }

    /// @notice Returns the canonical ScrollChain rollup contract on L1.
    function rollup() external view returns (address);

    /// @notice Returns the L1MessageQueueV2 contract used to price L1 -> L2 gas.
    function messageQueueV2() external view returns (address);

    /// @notice Returns true once an L2 -> L1 cross-domain message hash has executed.
    function isL2MessageExecuted(
        bytes32 messageHash
    ) external view returns (bool);

    /// @notice Verifies and relays an L2 -> L1 withdrawal message on L1.
    function relayMessageWithProof(
        address from,
        address to,
        uint256 value,
        uint256 nonce,
        bytes memory message,
        L2MessageProof memory proof
    ) external;
}
