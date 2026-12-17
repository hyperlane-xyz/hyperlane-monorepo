// SPDX-License-Identifier: MIT OR Apache-2.0
pragma solidity >=0.8.0;

/**
 * @title IScrollSystemConfig
 * @notice Minimal interface for Scroll's SystemConfig message queue parameters.
 */
interface IScrollSystemConfig {
    /// @notice Returns the L2 gas cap and base-fee parameters for `L1MessageQueueV2`.
    function messageQueueParameters()
        external
        view
        returns (
            uint32 maxGasLimit,
            uint112 baseFeeOverhead,
            uint112 baseFeeScalar
        );
}

/**
 * @title IL1MessageQueue
 * @notice Minimal interface for Scroll's L1MessageQueueV2 fee estimator and gas bounds.
 */
interface IL1MessageQueue {
    /// @notice Returns the SystemConfig contract governing queue gas limits.
    function systemConfig() external view returns (address);

    /// @notice Estimates the native ETH fee required on L1 for L2 message execution.
    function estimateCrossDomainMessageFee(
        uint256 gasLimit
    ) external view returns (uint256);

    /// @notice Returns the queue index assigned to the next L1 -> L2 message.
    function nextCrossDomainMessageIndex() external view returns (uint256);

    /// @notice Returns the minimum intrinsic L2 gas required for cross-domain calldata.
    function calculateIntrinsicGasFee(
        bytes calldata data
    ) external view returns (uint256);
}
