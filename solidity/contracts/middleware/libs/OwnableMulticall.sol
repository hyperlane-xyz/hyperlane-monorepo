// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.13;

// ============ Internal Imports ============
import {CallLib} from "./Call.sol";
import {CommitmentDeadline} from "./CommitmentDeadline.sol";

/*
 * @title OwnableMulticall
 * @dev Permits immutable owner address to execute calls with value to other contracts.
 */
contract OwnableMulticall {
    using CommitmentDeadline for uint256;

    /// @dev The owner will be the ICA Router that deployed this contract (via CREATE2).
    address public immutable owner;

    constructor(address _owner) {
        require(_owner != address(0), "OwnableMulticall: invalid owner");
        owner = _owner;
    }

    modifier onlyOwner() {
        require(msg.sender == owner, "!owner");
        _;
    }

    function multicall(
        CallLib.Call[] calldata calls
    ) external payable onlyOwner {
        return CallLib.multicall(calls);
    }

    /// @notice Commitment record per commitment hash and commitment nonce.
    /// @dev The value is the record described by `CommitmentDeadline`: NONE,
    /// EXECUTED, or the deadline until which the calls may run.
    mapping(bytes32 commitmentHash => mapping(uint256 commitmentNonce => uint256 deadline))
        public commitments;

    event CommitmentSet(bytes32 indexed commitmentHash);

    event CommitmentExecuted(bytes32 indexed commitmentHash);

    /// @notice Records a commitment with its deadline
    /// @dev A deadline that has already passed is still recorded; its calls
    /// then never run.
    /// @param _commitment The commitment hash
    /// @param _commitmentNonce The nonce the origin router assigned to this commit-reveal
    /// @param _deadline Unix seconds until which the calls may run, see `CommitmentDeadline`
    function setCommitment(
        bytes32 _commitment,
        uint256 _commitmentNonce,
        uint256 _deadline
    ) external onlyOwner {
        require(
            !commitments[_commitment][_commitmentNonce].exists(),
            "ICA: Commitment already set"
        );
        require(_deadline.isValid(), "ICA: Invalid deadline");
        commitments[_commitment][_commitmentNonce] = _deadline;
        emit CommitmentSet(_commitment);
    }

    /// @notice Runs the calls of a commitment that is still executable.
    /// Anyone holding the preimage may call it.
    /// @dev
    /// - No record: reverts.
    /// - Executable: marks it executed, then runs the calls (a revert leaves the record as it was).
    /// - Executed or past its deadline: returns without running anything.
    /// @return executedCommitment The commitment hash of the revealed calls
    function revealAndExecute(
        CallLib.Call[] calldata calls,
        bytes32 salt,
        uint256 commitmentNonce
    ) external payable returns (bytes32 executedCommitment) {
        // Check if metadata matches a stored commitment (checks)
        bytes32 revealedHash = keccak256(
            abi.encodePacked(salt, abi.encode(calls))
        );
        uint256 _record = commitments[revealedHash][commitmentNonce];
        require(_record.exists(), "ICA: Invalid Reveal");

        executedCommitment = revealedHash;
        if (!_record.isExecutable()) {
            return executedCommitment;
        }

        // Mark the commitment executed (effects)
        commitments[revealedHash][commitmentNonce] = CommitmentDeadline
            .EXECUTED;

        emit CommitmentExecuted(executedCommitment);

        // Execute the calls (interactions)
        CallLib.multicall(calls);
        return executedCommitment;
    }

    // solhint-disable-next-line no-empty-blocks
    receive() external payable {}
}
