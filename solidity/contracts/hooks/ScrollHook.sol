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
import {AbstractPostDispatchHook, AbstractMessageIdAuthHook} from "./libs/AbstractMessageIdAuthHook.sol";
import {StandardHookMetadata} from "./libs/StandardHookMetadata.sol";
import {TypeCasts} from "../libs/TypeCasts.sol";
import {Message} from "../libs/Message.sol";
import {AbstractMessageIdAuthorizedIsm} from "../isms/hook/AbstractMessageIdAuthorizedIsm.sol";
import {IL1MessageQueue} from "../interfaces/scroll/IL1MessageQueue.sol";
import {IL1ScrollMessenger} from "../interfaces/scroll/IL1ScrollMessenger.sol";

// ============ External Imports ============
import {Address} from "@openzeppelin/contracts/utils/Address.sol";

/**
 * @title ScrollHook
 * @notice Message hook to inform `ScrollIsm` of messages published through
 * Scroll's canonical `L1ScrollMessenger` (L1 -> L2).
 */
contract ScrollHook is AbstractMessageIdAuthHook {
    using StandardHookMetadata for bytes;
    using Message for bytes;

    // ============ Constants ============

    /// @notice Canonical L1ScrollMessenger contract on Ethereum L1.
    // solhint-disable-next-line immutable-vars-naming
    IL1ScrollMessenger public immutable l1Messenger;

    /// @notice Canonical L1MessageQueueV2 contract pricing L2 execution gas.
    // solhint-disable-next-line immutable-vars-naming
    IL1MessageQueue public immutable l1MessageQueue;

    /// @notice Default L2 gas limit for `ScrollIsm.preVerifyMessage`.
    uint256 public constant DEFAULT_GAS_LIMIT = 100_000;

    // ============ Constructor ============

    constructor(
        address _mailbox,
        uint32 _destinationDomain,
        bytes32 _ism,
        address _l1Messenger
    ) AbstractMessageIdAuthHook(_mailbox, _destinationDomain, _ism) {
        require(
            Address.isContract(_l1Messenger),
            "ScrollHook: invalid messenger"
        );
        l1Messenger = IL1ScrollMessenger(_l1Messenger);

        address queue = l1Messenger.messageQueueV2();
        require(Address.isContract(queue), "ScrollHook: invalid message queue");
        l1MessageQueue = IL1MessageQueue(queue);
    }

    // ============ Internal Functions ============

    /// @inheritdoc AbstractPostDispatchHook
    function _quoteDispatch(
        bytes calldata metadata,
        bytes calldata message
    ) internal view override returns (uint256) {
        uint256 forwardedValue = metadata.msgValue(0);
        bytes memory payload = _encodePreVerifyPayload(
            message.id(),
            forwardedValue
        );
        uint256 gasLimit = _resolveGasLimit(metadata, forwardedValue, payload);
        return
            forwardedValue +
            l1MessageQueue.estimateCrossDomainMessageFee(gasLimit);
    }

    /// @inheritdoc AbstractMessageIdAuthHook
    function _sendMessageId(
        bytes calldata metadata,
        bytes calldata message
    ) internal override {
        uint256 forwardedValue = metadata.msgValue(0);
        bytes memory payload = _encodePreVerifyPayload(
            message.id(),
            forwardedValue
        );
        uint256 gasLimit = _resolveGasLimit(metadata, forwardedValue, payload);
        uint256 requiredValue = forwardedValue +
            l1MessageQueue.estimateCrossDomainMessageFee(gasLimit);
        require(
            msg.value >= requiredValue,
            "ScrollHook: insufficient msg.value"
        );

        address refundRecipient = metadata.refundAddress(
            message.senderAddress()
        );

        l1Messenger.sendMessage{value: requiredValue}(
            TypeCasts.bytes32ToAddress(ism),
            forwardedValue,
            payload,
            gasLimit,
            refundRecipient
        );
    }

    function _resolveGasLimit(
        bytes calldata metadata,
        uint256 forwardedValue,
        bytes memory payload
    ) internal view returns (uint256) {
        uint256 gasLimit = metadata.gasLimit(DEFAULT_GAS_LIMIT);
        uint256 resolved = gasLimit == 0 ? DEFAULT_GAS_LIMIT : gasLimit;
        bytes memory xDomainCalldata = abi.encodeWithSignature(
            "relayMessage(address,address,uint256,uint256,bytes)",
            address(this),
            TypeCasts.bytes32ToAddress(ism),
            forwardedValue,
            l1MessageQueue.nextCrossDomainMessageIndex(),
            payload
        );
        require(
            resolved >=
                l1MessageQueue.calculateIntrinsicGasFee(xDomainCalldata),
            "ScrollHook: gas limit below intrinsic"
        );
        return resolved;
    }

    function _encodePreVerifyPayload(
        bytes32 messageId,
        uint256 forwardedValue
    ) internal pure returns (bytes memory) {
        return
            abi.encodeCall(
                AbstractMessageIdAuthorizedIsm.preVerifyMessage,
                (messageId, forwardedValue)
            );
    }
}
