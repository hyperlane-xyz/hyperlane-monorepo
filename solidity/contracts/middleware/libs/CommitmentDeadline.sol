// SPDX-License-Identifier: MIT OR Apache-2.0
pragma solidity >=0.8.0;

/**
 * @notice The record an interchain account keeps for each commitment.
 * @dev A record is a single uint256: the "executable until" timestamp of the
 * commitment, in absolute unix seconds. The calls may run while the block
 * timestamp is at most that value, so a deadline equal to the current block
 * time is still executable. Two values are reserved: NONE (no commitment was
 * set) and EXECUTED (the calls ran). NO_EXPIRY is a deadline no block
 * timestamp passes.
 */
library CommitmentDeadline {
    /// @dev Mapping default: no commitment was set for this (hash, nonce).
    uint256 internal constant NONE = 0;
    /// @dev Written when the calls ran: the ASCII bytes of "EXECUTED".
    uint256 internal constant EXECUTED = 0x4558454355544544;
    /// @dev Deadline of a commitment that never expires.
    uint256 internal constant NO_EXPIRY = type(uint256).max;

    /// @notice Whether a caller may use `deadline` for a new commitment.
    /// @dev NONE and EXECUTED are reserved. A deadline already in the past
    /// is valid: the commitment is recorded and can no longer run.
    function isValid(uint256 deadline) internal pure returns (bool) {
        return deadline != NONE && deadline != EXECUTED;
    }

    /// @notice Whether a commitment was set.
    function exists(uint256 record) internal pure returns (bool) {
        return record != NONE;
    }

    /// @notice Whether the calls of a commitment ran.
    function isExecuted(uint256 record) internal pure returns (bool) {
        return record == EXECUTED;
    }

    /// @notice Whether the calls of a commitment may still run.
    /// @dev True up to and including the block whose timestamp equals the
    /// deadline.
    function isExecutable(uint256 record) internal view returns (bool) {
        return
            record != NONE && record != EXECUTED && block.timestamp <= record;
    }
}
