// SPDX-License-Identifier: MIT OR Apache-2.0
pragma solidity >=0.8.0;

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

// ============ Internal Imports ============
import {Message} from "../libs/Message.sol";
import {AbstractPostDispatchHook, AbstractMessageIdAuthHook} from "./libs/AbstractMessageIdAuthHook.sol";
import {AbstractMessageIdAuthorizedIsm} from "../isms/hook/AbstractMessageIdAuthorizedIsm.sol";
import {StandardHookMetadata} from "./libs/StandardHookMetadata.sol";
import {TypeCasts} from "../libs/TypeCasts.sol";
import {IPostDispatchHook} from "../interfaces/hooks/IPostDispatchHook.sol";
import {IScrollMessenger} from "../interfaces/scroll/IScrollMessenger.sol";

// ============ External Imports ============
import {Address} from "@openzeppelin/contracts/utils/Address.sol";

/**
 * @title ScrollL2ToL1Hook
 * @notice Message hook to inform `ScrollL2ToL1Ism` of messages published through
 * Scroll's canonical `L2ScrollMessenger` (L2 -> L1).
 */
contract ScrollL2ToL1Hook is AbstractMessageIdAuthHook {
    using StandardHookMetadata for bytes;
    using Message for bytes;

    // ============ Constants ============

    /// @notice Canonical L2ScrollMessenger contract on Scroll L2.
    // solhint-disable-next-line immutable-vars-naming
    IScrollMessenger public immutable l2Messenger;

    /// @notice Optional child hook invoked before publishing to L2ScrollMessenger.
    // solhint-disable-next-line immutable-vars-naming
    IPostDispatchHook public immutable childHook;

    // ============ Constructor ============

    constructor(
        address _mailbox,
        uint32 _destinationDomain,
        bytes32 _ism,
        address _l2Messenger,
        address _childHook
    ) AbstractMessageIdAuthHook(_mailbox, _destinationDomain, _ism) {
        require(
            Address.isContract(_l2Messenger),
            "ScrollL2ToL1Hook: invalid messenger"
        );
        if (_childHook != address(0)) {
            require(
                Address.isContract(_childHook),
                "ScrollL2ToL1Hook: invalid child hook"
            );
        }
        l2Messenger = IScrollMessenger(_l2Messenger);
        childHook = IPostDispatchHook(_childHook);
    }

    // ============ Internal Functions ============

    /// @inheritdoc AbstractPostDispatchHook
    function _quoteDispatch(
        bytes calldata metadata,
        bytes calldata message
    ) internal view override returns (uint256) {
        return metadata.msgValue(0) + _quoteChildHook(metadata, message);
    }

    /// @inheritdoc AbstractMessageIdAuthHook
    function _sendMessageId(
        bytes calldata metadata,
        bytes calldata message
    ) internal override {
        uint256 forwardedValue = metadata.msgValue(0);
        uint256 childQuote = _quoteChildHook(metadata, message);
        require(
            msg.value >= forwardedValue + childQuote,
            "ScrollL2ToL1Hook: insufficient msg.value"
        );

        if (address(childHook) != address(0)) {
            childHook.postDispatch{value: childQuote}(metadata, message);
        }

        address refundRecipient = metadata.refundAddress(
            message.senderAddress()
        );
        bytes memory payload = abi.encodeCall(
            AbstractMessageIdAuthorizedIsm.preVerifyMessage,
            (message.id(), forwardedValue)
        );

        l2Messenger.sendMessage{value: forwardedValue}(
            TypeCasts.bytes32ToAddress(ism),
            forwardedValue,
            payload,
            0,
            refundRecipient
        );
    }

    function _quoteChildHook(
        bytes calldata metadata,
        bytes calldata message
    ) internal view returns (uint256) {
        if (address(childHook) == address(0)) {
            return 0;
        }
        return childHook.quoteDispatch(metadata, message);
    }
}
