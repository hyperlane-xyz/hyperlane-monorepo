// SPDX-License-Identifier: MIT OR Apache-2.0
pragma solidity >=0.8.24;

/*@@@@@@@       @@@@@@@@@
 @@@@@@@@@       @@@@@@@@@
  @@@@@@@@@       @@@@@@@@@
   @@@@@@@@@       @@@@@@@@@
    @@@@@@@@@@@@@@@@@@@@@@@@@
     @@@@@  HYPERLANE  @@@@@@@
    @@@@@@@@@@@@@@@@@@@@@@@@@
   @@@@@@@@@       @@@@@@@@@
  @@@@@@@@@       @@@@@@@@@
 @@@@@@@@@       @@@@@@@@@
@@@@@@@@@       @@@@@@@@*/

/**
 * @title AxelarMessage
 * @notice Wire codec, recipient normalization, and hex-address helpers for `AxelarGatewayRouter`
 *         and `AxelarGasService`.
 */
library AxelarMessage {
    error InvalidAddressLength(uint256 length);
    error InvalidHexPrefix();
    error InvalidHexCharacter(bytes1 character);
    error ZeroEvmAddress();
    error InvalidEncodedMessage();

    uint256 private constant EVM_HEX_STRING_LENGTH = 42;
    uint256 private constant MIN_ENCODED_MESSAGE_BYTES = 128;
    bytes16 private constant LOWER_HEX_DIGITS = "0123456789abcdef";

    /**
     * @notice ABI-encodes an outbound Axelar GMP call for transport over Hyperlane.
     */
    function encode(
        uint64 _sequence,
        string memory _sourceAddress,
        string memory _destinationAddress,
        bytes memory _payload
    ) internal pure returns (bytes memory) {
        return
            abi.encode(
                _sequence,
                _sourceAddress,
                _destinationAddress,
                _payload
            );
    }

    /**
     * @notice Decodes an inbound Axelar GMP message body delivered by Hyperlane.
     */
    function decode(
        bytes calldata _message
    )
        internal
        pure
        returns (
            uint64 sequence,
            string memory sourceAddress,
            string memory destinationAddress,
            bytes memory payload
        )
    {
        if (_message.length < MIN_ENCODED_MESSAGE_BYTES) {
            revert InvalidEncodedMessage();
        }
        return abi.decode(_message, (uint64, string, string, bytes));
    }

    /**
     * @notice Computes the shared gas-deposit lookup key for `(sender, domain, recipient, payload)`.
     *         EVM recipient strings are normalized to canonical 42-char lowercase hex before hashing;
     *         non-EVM recipient strings are hashed verbatim.
     */
    function computeCallKey(
        address _sender,
        uint32 _destinationDomain,
        string memory _destinationAddress,
        bytes32 _payloadHash,
        bool _isNonEvm
    ) internal pure returns (bytes32) {
        bytes32 recipientHash = _recipientIdentityHash(
            _destinationAddress,
            _isNonEvm
        );
        return
            keccak256(
                abi.encode(
                    _sender,
                    _destinationDomain,
                    recipientHash,
                    _payloadHash
                )
            );
    }

    /**
     * @notice Formats an EVM address as canonical 42-char lowercase `0x...` string,
     *         matching `axelar-gmp-sdk-solidity` `AddressString.toString`.
     */
    function formatEvmAddress(
        address _addr
    ) internal pure returns (string memory) {
        bytes memory out = new bytes(EVM_HEX_STRING_LENGTH);
        bytes16 digits = LOWER_HEX_DIGITS;
        assembly {
            mstore8(add(out, 32), 0x30)
            mstore8(add(out, 33), 0x78)
            let v := shr(96, shl(96, _addr))
            for {
                let p := add(out, 73)
            } gt(p, add(out, 33)) {
                p := sub(p, 1)
            } {
                mstore8(p, byte(and(v, 0xf), digits))
                v := shr(4, v)
            }
        }
        return string(out);
    }

    /**
     * @notice Parses a 42-char `0x`-prefixed EVM hex string and rejects `address(0)`.
     */
    function parseNonZeroEvmAddress(
        string memory _str
    ) internal pure returns (address) {
        address parsed = parseEvmAddress(_str);
        if (parsed == address(0)) {
            revert ZeroEvmAddress();
        }
        return parsed;
    }

    /**
     * @notice Parses a 42-char `0x` / `0X`-prefixed mixed- or lower-case hex address string.
     */
    function parseEvmAddress(
        string memory _str
    ) internal pure returns (address) {
        bytes memory raw = bytes(_str);
        if (raw.length != EVM_HEX_STRING_LENGTH) {
            revert InvalidAddressLength(raw.length);
        }
        _validateHexPrefix(raw[0], raw[1]);

        uint160 acc = 0;
        for (uint256 i = 2; i < EVM_HEX_STRING_LENGTH; ) {
            acc = (acc << 4) | uint160(_hexCharToNibble(raw[i]));
            unchecked {
                ++i;
            }
        }
        return address(acc);
    }

    /**
     * @notice Computes an ASCII case-insensitive hash for Axelar chain name lookups.
     */
    function lowerChainKey(
        string memory _chainName
    ) internal pure returns (bytes32 digest) {
        bytes memory raw = bytes(_chainName);
        uint256 len = raw.length;
        bytes memory lowered = new bytes(len);
        assembly {
            let src := add(raw, 32)
            let dst := add(lowered, 32)
            for {
                let i := 0
            } lt(i, len) {
                i := add(i, 1)
            } {
                let b := byte(0, mload(add(src, i)))
                if and(gt(b, 0x40), lt(b, 0x5b)) {
                    b := add(b, 32)
                }
                mstore8(add(dst, i), b)
            }
            digest := keccak256(dst, len)
        }
    }

    function _recipientIdentityHash(
        string memory _destinationAddress,
        bool _isNonEvm
    ) private pure returns (bytes32) {
        if (_isNonEvm) {
            return keccak256(bytes(_destinationAddress));
        }
        address parsed = parseNonZeroEvmAddress(_destinationAddress);
        return keccak256(bytes(formatEvmAddress(parsed)));
    }

    function _validateHexPrefix(bytes1 _first, bytes1 _second) private pure {
        bool validPrefix = _first == 0x30 && (uint8(_second) | 0x20) == 0x78;
        if (!validPrefix) {
            revert InvalidHexPrefix();
        }
    }

    function _hexCharToNibble(bytes1 _ch) private pure returns (uint8) {
        (bool isDigit, uint8 digitVal) = _tryDecimalNibble(uint8(_ch));
        if (isDigit) {
            return digitVal;
        }
        return _alphaHexNibble(_ch);
    }

    function _tryDecimalNibble(uint8 _code) private pure returns (bool, uint8) {
        if (_code < 0x30 || _code > 0x39) {
            return (false, 0);
        }
        return (true, _code - 0x30);
    }

    function _alphaHexNibble(bytes1 _ch) private pure returns (uint8) {
        uint8 lower = uint8(_ch) | 0x20;
        if (lower < 0x61 || lower > 0x66) {
            revert InvalidHexCharacter(_ch);
        }
        return lower - 0x61 + 10;
    }
}
