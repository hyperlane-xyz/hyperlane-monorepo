// SPDX-License-Identifier: MIT OR Apache-2.0
pragma solidity >=0.8.0;

import {IZodiacHyperlaneModule} from "../../../interfaces/zodiac/IZodiacHyperlaneModule.sol";
import {ISafe} from "../../../interfaces/ISafe.sol";

/**
 * @title ZodiacHyperlaneMessage
 * @notice Canonical wire codec for `ZodiacHyperlaneModule` interchain transaction batches.
 * @dev Wire format:
 *      `[  0:  1]` `uint8`   version (`VERSION = 1`)
 *      `[  1: 33]` `bytes32` `targetAvatar` (`bytes32(0)` for module default avatar, or canonical
 *                            left-zero-padded EVM Safe address to prevent cross-Safe mistargeting)
 *      `[ 33:???]` `bytes`   ABI-encoded `IZodiacHyperlaneModule.Tx[]`
 */
library ZodiacHyperlaneMessage {
    uint8 internal constant VERSION = 1;
    uint256 internal constant AVATAR_END_OFFSET = 33;

    /**
     * @notice Encodes a calldata batch of Safe transactions into a `ZodiacHyperlaneMessage` body.
     * @param _targetAvatar Optional pinned destination avatar (`bytes32(0)` accepts recipient default).
     * @param _txs Non-empty ordered list of transactions to execute atomically.
     * @return Formatted message body.
     */
    function encode(
        bytes32 _targetAvatar,
        IZodiacHyperlaneModule.Tx[] calldata _txs
    ) internal pure returns (bytes memory) {
        _validateAvatarBytes(_targetAvatar);
        _validateCalldataBatch(_txs);
        return _packBody(_targetAvatar, abi.encode(_txs));
    }

    /**
     * @notice Encodes an in-memory batch of Safe transactions into a `ZodiacHyperlaneMessage` body.
     * @param _targetAvatar Optional pinned destination avatar (`bytes32(0)` accepts recipient default).
     * @param _txs Non-empty ordered list of transactions to execute atomically.
     * @return Formatted message body.
     */
    function encodeMemory(
        bytes32 _targetAvatar,
        IZodiacHyperlaneModule.Tx[] memory _txs
    ) internal pure returns (bytes memory) {
        _validateAvatarBytes(_targetAvatar);
        _validateMemoryBatch(_txs);
        return _packBody(_targetAvatar, abi.encode(_txs));
    }

    /**
     * @notice Encodes a single Safe transaction into a 1-element `ZodiacHyperlaneMessage` body.
     * @param _targetAvatar Optional pinned destination avatar (`bytes32(0)` accepts recipient default).
     * @param _to Target contract or account for the call.
     * @param _value Native token value (in wei) sent from the avatar.
     * @param _data Calldata payload for the call.
     * @param _operation Safe operation kind (`Call` or `DelegateCall`).
     * @return Formatted message body.
     */
    function encodeSingle(
        bytes32 _targetAvatar,
        address _to,
        uint256 _value,
        bytes calldata _data,
        ISafe.Operation _operation
    ) internal pure returns (bytes memory) {
        _validateAvatarBytes(_targetAvatar);
        if (_to == address(0)) {
            revert IZodiacHyperlaneModule.InvalidTransactionTarget(0);
        }
        uint256 _dataLen = _data.length;
        uint256 _padded = (_dataLen + 31) & ~uint256(31);
        bytes memory _out = new bytes(33 + 0x100 + _padded);
        assembly {
            let p := add(_out, 0x20)
            mstore8(p, VERSION)
            mstore(add(p, 1), _targetAvatar)
            mstore(add(p, 33), 0x20)
            mstore(add(p, 65), 1)
            mstore(add(p, 97), 0x20)
            mstore(add(p, 129), _to)
            mstore(add(p, 161), _value)
            mstore(add(p, 193), 0x80)
            mstore(add(p, 225), _operation)
            mstore(add(p, 257), _dataLen)
            calldatacopy(add(p, 289), _data.offset, _dataLen)
        }
        return _out;
    }

    /**
     * @notice Decodes and validates a `ZodiacHyperlaneMessage` body.
     * @param _body Raw message body delivered by Hyperlane `Mailbox`.
     * @return _targetAvatar Pinned destination avatar (`bytes32(0)` if unconstrained).
     * @return _txs Validated non-empty transaction batch.
     */
    function decode(
        bytes calldata _body
    )
        internal
        pure
        returns (bytes32 _targetAvatar, IZodiacHyperlaneModule.Tx[] memory _txs)
    {
        if (_body.length < AVATAR_END_OFFSET) {
            revert IZodiacHyperlaneModule.InvalidMessageLength(_body.length);
        }

        uint8 _version = uint8(_body[0]);
        if (_version != VERSION) {
            revert IZodiacHyperlaneModule.UnsupportedMessageVersion(_version);
        }

        _targetAvatar = bytes32(_body[1:AVATAR_END_OFFSET]);
        _validateAvatarBytes(_targetAvatar);

        _txs = abi.decode(
            _body[AVATAR_END_OFFSET:],
            (IZodiacHyperlaneModule.Tx[])
        );
        _validateMemoryBatch(_txs);
    }

    function _validateAvatarBytes(bytes32 _targetAvatar) private pure {
        if (uint96(uint256(_targetAvatar) >> 160) != 0) {
            revert IZodiacHyperlaneModule.InvalidTargetAvatar(_targetAvatar);
        }
    }

    function _packBody(
        bytes32 _targetAvatar,
        bytes memory _encodedTxs
    ) private pure returns (bytes memory _out) {
        uint256 _len = _encodedTxs.length;
        _out = new bytes(AVATAR_END_OFFSET + _len);
        assembly {
            let p := add(_out, 0x20)
            mstore8(p, VERSION)
            mstore(add(p, 1), _targetAvatar)
            mcopy(add(p, 33), add(_encodedTxs, 0x20), _len)
        }
    }

    function _validateCalldataBatch(
        IZodiacHyperlaneModule.Tx[] calldata _txs
    ) private pure {
        uint256 _len = _txs.length;
        if (_len == 0) {
            revert IZodiacHyperlaneModule.EmptyTransactionBatch();
        }
        for (uint256 i = 0; i < _len; ) {
            if (_txs[i].to == address(0)) {
                revert IZodiacHyperlaneModule.InvalidTransactionTarget(i);
            }
            unchecked {
                ++i;
            }
        }
    }

    function _validateMemoryBatch(
        IZodiacHyperlaneModule.Tx[] memory _txs
    ) private pure {
        uint256 _len = _txs.length;
        if (_len == 0) {
            revert IZodiacHyperlaneModule.EmptyTransactionBatch();
        }
        for (uint256 i = 0; i < _len; ) {
            if (_txs[i].to == address(0)) {
                revert IZodiacHyperlaneModule.InvalidTransactionTarget(i);
            }
            unchecked {
                ++i;
            }
        }
    }
}
