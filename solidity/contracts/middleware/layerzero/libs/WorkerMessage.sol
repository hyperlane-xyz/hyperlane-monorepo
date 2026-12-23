// SPDX-License-Identifier: MIT
pragma solidity >=0.8.24;

library WorkerMessage {
    enum MessageType {
        VERIFY,
        EXECUTE
    }

    // Both messages start with a type byte and the 81-byte LayerZero PacketV1 header.
    uint256 internal constant HEADER_LENGTH = 81;
    uint256 internal constant VERIFY_LENGTH = 114; // type | header | payloadHash
    uint256 internal constant EXECUTE_LENGTH = 134; // type | header | receiveGas | sourceBlock | dropRecipient | dropAmount

    error InvalidBody();

    function messageType(
        bytes calldata body
    ) internal pure returns (MessageType) {
        if (
            body.length == VERIFY_LENGTH &&
            uint8(body[0]) == uint8(MessageType.VERIFY)
        ) {
            return MessageType.VERIFY;
        }

        if (
            body.length == EXECUTE_LENGTH &&
            uint8(body[0]) == uint8(MessageType.EXECUTE)
        ) {
            return MessageType.EXECUTE;
        }

        revert InvalidBody();
    }

    function formatVerify(
        bytes memory packetHeader,
        bytes32 hash
    ) internal pure returns (bytes memory) {
        return abi.encodePacked(MessageType.VERIFY, packetHeader, hash);
    }

    function formatExecute(
        bytes memory packetHeader,
        uint64 gasLimit,
        uint64 sourceBlock,
        address dropRecipient,
        uint128 dropAmount
    ) internal pure returns (bytes memory) {
        return
            abi.encodePacked(
                MessageType.EXECUTE,
                packetHeader,
                gasLimit,
                sourceBlock,
                dropRecipient,
                dropAmount
            );
    }

    function nativeDrop(
        bytes calldata body
    ) internal pure returns (address payable recipient, uint128 amount) {
        recipient = payable(address(bytes20(body[98:118])));
        amount = uint128(bytes16(body[118:134]));
    }

    function header(
        bytes calldata body
    ) internal pure returns (bytes calldata) {
        return body[1:1 + HEADER_LENGTH];
    }

    function payloadHash(bytes calldata body) internal pure returns (bytes32) {
        return bytes32(body[82:114]);
    }

    function receiveGas(bytes calldata body) internal pure returns (uint64) {
        return uint64(bytes8(body[82:90]));
    }
}
