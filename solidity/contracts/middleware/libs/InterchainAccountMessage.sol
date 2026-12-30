// SPDX-License-Identifier: MIT OR Apache-2.0
pragma solidity >=0.8.0;

import {CallLib} from "./Call.sol";
import {TypeCasts} from "../../libs/TypeCasts.sol";

/**
 * Format of CALLS message:
 * [   0:   1] MessageType.CALLS (uint8)
 * [   1:  33] ICA owner (bytes32)
 * [  33:  65] ICA ISM (bytes32)
 * [  65:  97] User Salt (bytes32)
 * [  97:????] Calls (CallLib.Call[]), abi encoded
 *
 * Format of COMMITMENT message:
 * [   0:   1] MessageType.COMMITMENT (uint8)
 * [   1:  33] ICA owner (bytes32)
 * [  33:  65] ICA ISM (bytes32)
 * [  65:  97] User Salt (bytes32)
 * [  97: 129] Commitment (bytes32)
 * [ 129: 161] Commitment nonce (uint256)
 * [ 161: 193] Deadline (uint256, unix seconds until which the calls may run,
 *             type(uint256).max = no expiry; see CommitmentDeadline)
 */
library InterchainAccountMessage {
    using TypeCasts for bytes32;
    using TypeCasts for address;

    enum MessageType {
        CALLS,
        COMMITMENT,
        REVEAL
    }

    bytes32 internal constant EMPTY_SALT = bytes32(0);

    /// @notice Exact body length of a REVEAL message
    uint256 internal constant REVEAL_MESSAGE_LENGTH = 129;

    /**
     * @notice Returns formatted (packed) InterchainAccountMessage
     * @dev This function should only be used in memory message construction.
     * @param _owner The owner of the interchain account
     * @param _ism The address of the remote ISM
     * @param _calls The sequence of calls to make
     * @return Formatted message body
     */
    function encode(
        address _owner,
        bytes32 _ism,
        CallLib.Call[] calldata _calls
    ) internal pure returns (bytes memory) {
        return encode(TypeCasts.addressToBytes32(_owner), _ism, _calls);
    }

    /**
     * @notice Returns formatted (packed) InterchainAccountMessage
     * @dev This function should only be used in memory message construction.
     * @param _owner The owner of the interchain account
     * @param _ism The address of the remote ISM
     * @param _calls The sequence of calls to make
     * @return Formatted message body
     */
    function encode(
        bytes32 _owner,
        bytes32 _ism,
        CallLib.Call[] calldata _calls
    ) internal pure returns (bytes memory) {
        return encode(_owner, _ism, _calls, EMPTY_SALT);
    }

    /**
     * @notice Returns formatted (packed) InterchainAccountMessage
     * @dev This function should only be used in memory message construction.
     * @param _owner The owner of the interchain account
     * @param _ism The address of the remote ISM
     * @param _calls The sequence of calls to make
     * @return Formatted message body
     */
    function encode(
        address _owner,
        bytes32 _ism,
        CallLib.Call[] calldata _calls,
        bytes32 _userSalt
    ) internal pure returns (bytes memory) {
        return
            encode(TypeCasts.addressToBytes32(_owner), _ism, _calls, _userSalt);
    }

    /**
     * @notice Returns formatted (packed) InterchainAccountMessage
     * @dev This function should only be used in memory message construction.
     * @param _owner The owner of the interchain account
     * @param _ism The address of the remote ISM
     * @param _calls The sequence of calls to make
     * @return Formatted message body
     */
    function encode(
        bytes32 _owner,
        bytes32 _ism,
        CallLib.Call[] calldata _calls,
        bytes32 _userSalt
    ) internal pure returns (bytes memory) {
        bytes memory prefix = abi.encodePacked(
            MessageType.CALLS,
            _owner,
            _ism,
            _userSalt
        );
        bytes memory suffix = abi.encode(_calls);
        return bytes.concat(prefix, suffix);
    }

    /**
     * @notice Returns a formatted InterchainAccountMessage from calls in memory.
     * @dev Mirrors encode while allowing decoded command inputs to reuse the
     * canonical ICA wire format.
     */
    function encodeMemory(
        address _owner,
        bytes32 _ism,
        CallLib.Call[] memory _calls,
        bytes32 _userSalt
    ) internal pure returns (bytes memory) {
        bytes memory prefix = abi.encodePacked(
            MessageType.CALLS,
            TypeCasts.addressToBytes32(_owner),
            _ism,
            _userSalt
        );
        return bytes.concat(prefix, abi.encode(_calls));
    }

    /**
     * @notice Returns formatted (packed) COMMITMENT body
     * @dev This function should only be used in memory message construction.
     * @param _owner The owner of the interchain account
     * @param _ism The address of the remote ISM
     * @param _commitment The commitment hash, keccak256(salt, abi.encode(calls))
     * @param _userSalt The user salt of the account
     * @param _commitmentNonce The nonce the origin router assigned to this commit-reveal
     * @param _deadline Unix seconds after which the calls no longer run,
     * `CommitmentDeadline.NO_EXPIRY` for none
     * @return Formatted message body
     */
    function encodeCommitment(
        bytes32 _owner,
        bytes32 _ism,
        bytes32 _commitment,
        bytes32 _userSalt,
        uint256 _commitmentNonce,
        uint256 _deadline
    ) internal pure returns (bytes memory) {
        return
            abi.encodePacked(
                MessageType.COMMITMENT,
                _owner,
                _ism,
                _userSalt,
                _commitment,
                _commitmentNonce,
                _deadline
            );
    }

    /**
     * @notice Returns formatted (packed) REVEAL body
     * @param _ism The reveal ISM, 0 for the router's lookup ISM
     * @param _commitment The commitment hash
     * @param _accountSalt The CREATE2 salt of the account the COMMITMENT targets
     * @param _commitmentNonce The nonce carried by the matching COMMITMENT
     * @return Formatted message body
     */
    function encodeReveal(
        bytes32 _ism,
        bytes32 _commitment,
        bytes32 _accountSalt,
        uint256 _commitmentNonce
    ) internal pure returns (bytes memory) {
        return
            abi.encodePacked(
                MessageType.REVEAL,
                _ism,
                _commitment,
                _accountSalt,
                _commitmentNonce
            );
    }

    function messageType(
        bytes calldata _message
    ) internal pure returns (MessageType) {
        return MessageType(uint8(_message[0]));
    }

    function owner(bytes calldata _message) internal pure returns (bytes32) {
        return bytes32(_message[1:33]);
    }

    /**
     * @notice Parses and returns the ISM address from the provided message
     * @param _message The interchain account message
     * @return The ISM encoded in the message
     */
    function ism(bytes calldata _message) internal pure returns (bytes32) {
        return bytes32(_message[33:65]);
    }

    function salt(bytes calldata _message) internal pure returns (bytes32) {
        return bytes32(_message[65:97]);
    }

    function calls(
        bytes calldata _message
    ) internal pure returns (CallLib.Call[] memory) {
        return abi.decode(_message[97:], (CallLib.Call[]));
    }

    function commitment(
        bytes calldata _message
    ) internal pure returns (bytes32) {
        return bytes32(_message[97:129]);
    }

    function commitmentNonce(
        bytes calldata _message
    ) internal pure returns (uint256) {
        return uint256(bytes32(_message[129:161]));
    }

    function deadline(bytes calldata _message) internal pure returns (uint256) {
        return uint256(bytes32(_message[161:193]));
    }
}

/**
 * Format of REVEAL message:
 * [   0:  1] MessageType.REVEAL (uint8)
 * [   1: 33] ICA ISM (bytes32)
 * [  33: 65] Commitment (bytes32)
 * [  65: 97] Account salt (bytes32), the CREATE2 salt of the account:
 *            keccak256(origin, owner, origin router, COMMITMENT ISM, user salt)
 * [  97:129] Commitment nonce (uint256)
 */
library InterchainAccountMessageReveal {
    function revealIsm(
        bytes calldata _message
    ) internal pure returns (bytes32) {
        return bytes32(_message[1:33]);
    }

    function revealCommitment(
        bytes calldata _message
    ) internal pure returns (bytes32) {
        return bytes32(_message[33:65]);
    }

    function revealAccountSalt(
        bytes calldata _message
    ) internal pure returns (bytes32) {
        return bytes32(_message[65:97]);
    }

    function revealCommitmentNonce(
        bytes calldata _message
    ) internal pure returns (uint256) {
        return uint256(bytes32(_message[97:129]));
    }
}
