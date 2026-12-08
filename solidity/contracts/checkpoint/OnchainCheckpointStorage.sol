// SPDX-License-Identifier: MIT
pragma solidity ^0.8.0;

import "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";

/**
 * @title OnchainCheckpointStorage
 * @dev Smart contract for storing checkpoints on-chain
 */
contract OnchainCheckpointStorage {
    using ECDSA for bytes32;

    // Mapping from publisher and checkpoint index to their data
    mapping(address => mapping(uint64 => bytes)) private checkpoints;

    // Event emitted when a checkpoint is submitted
    event CheckpointSubmitted(uint64 indexed index, address indexed submitter);

    /**
     * @dev Submits a new checkpoint
     * @param index The index of the checkpoint
     * @param data The checkpoint data
     * @param signature The ECDSA signature of the checkpoint data
     */
    function submitCheckpoint(
        uint64 index,
        bytes calldata data,
        bytes calldata signature
    ) external {
        // Verify the signature
        address signer = _getSigner(index, data, signature);
        require(signer != address(0), "Invalid signature");

        // Store the checkpoint keyed by publisher and index
        checkpoints[signer][index] = data;

        // Emit event
        emit CheckpointSubmitted(index, signer);
    }

    /**
     * @dev Retrieves a checkpoint by publisher and index
     * @param publisher The publisher address of the checkpoint
     * @param index The index of the checkpoint
     * @return data The checkpoint data
     */
    function getCheckpoint(address publisher, uint64 index) external view returns (bytes memory) {
        return checkpoints[publisher][index];
    }

    /**
     * @dev Gets the signer address from the signature
     */
    function _getSigner(
        uint64 index,
        bytes memory data,
        bytes memory signature
    ) private pure returns (address) {
        bytes32 digest = keccak256(abi.encodePacked(index, data));
        return digest.toEthSignedMessageHash().recover(signature);
    }
}