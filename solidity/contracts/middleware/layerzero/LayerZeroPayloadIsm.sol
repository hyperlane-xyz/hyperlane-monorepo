// SPDX-License-Identifier: MIT
pragma solidity >=0.8.24;

import {AbstractCcipReadIsm} from "../../isms/ccip-read/AbstractCcipReadIsm.sol";
import {Message} from "../../libs/Message.sol";

interface IPayloadRecipient {
    /// @param metadata The LayerZero PacketV1 payload (32-byte GUID followed by the OApp message).
    /// @param message The Hyperlane EXECUTE message.
    function execute(bytes calldata metadata, bytes calldata message) external;
}

/// @notice Supplies PacketSent's GUID and message bytes to the worker during Mailbox.process.
contract LayerZeroPayloadIsm is AbstractCcipReadIsm {
    using Message for bytes;

    /// @dev All OApp legs on this chain share the URLs fixed at deployment.
    constructor(string[] memory urls_) {
        for (uint256 i; i < urls_.length; ++i) {
            bytes memory url = bytes(urls_[i]);
            require(
                url.length != 0 && url[0] > 0x20,
                "LayerZeroPayloadIsm: invalid URL"
            );
        }

        _transferOwnership(msg.sender);
        setUrls(urls_);
        renounceOwnership();
    }

    function _offchainLookupCalldata(
        bytes calldata message
    ) internal pure override returns (bytes memory) {
        return message;
    }

    function verify(
        bytes calldata metadata,
        bytes calldata message
    ) external returns (bool) {
        require(
            msg.sender == message.recipientAddress(),
            "LayerZeroPayloadIsm: only recipient"
        );

        IPayloadRecipient(msg.sender).execute(metadata, message);

        return true;
    }
}
