// SPDX-License-Identifier: MIT OR Apache-2.0
pragma solidity >=0.8.0;

/**
 * @title IScrollMessenger
 * @notice Shared interface for Scroll's canonical L1 and L2 messenger contracts.
 */
interface IScrollMessenger {
    /// @notice Emitted when a cross-domain message is sent.
    event SentMessage(
        address indexed sender,
        address indexed target,
        uint256 value,
        uint256 messageNonce,
        uint256 gasLimit,
        bytes message
    );

    /// @notice Emitted when a cross-domain message is relayed successfully.
    event RelayedMessage(bytes32 indexed messageHash);

    /// @notice Emitted when a cross-domain message fails during relay execution.
    event FailedRelayedMessage(bytes32 indexed messageHash);

    /// @notice Returns the sender of the cross-domain message currently executing.
    function xDomainMessageSender() external view returns (address);

    /// @notice Sends a cross-chain message between L1 and Scroll L2.
    function sendMessage(
        address target,
        uint256 value,
        bytes calldata message,
        uint256 gasLimit
    ) external payable;

    /// @notice Sends a cross-chain message between L1 and Scroll L2 with an explicit fee refund recipient.
    function sendMessage(
        address target,
        uint256 value,
        bytes calldata message,
        uint256 gasLimit,
        address refundAddress
    ) external payable;
}
