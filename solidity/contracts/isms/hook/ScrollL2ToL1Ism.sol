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
import {IInterchainSecurityModule} from "../../interfaces/IInterchainSecurityModule.sol";
import {IL1ScrollMessenger} from "../../interfaces/scroll/IL1ScrollMessenger.sol";
import {IScrollL2ToL1Service} from "../../interfaces/scroll/IScrollL2ToL1Service.sol";
import {AbstractCcipReadIsm} from "../ccip-read/AbstractCcipReadIsm.sol";
import {AbstractMessageIdAuthorizedIsm} from "./AbstractMessageIdAuthorizedIsm.sol";
import {Message} from "../../libs/Message.sol";
import {TypeCasts} from "../../libs/TypeCasts.sol";

// ============ External Imports ============
import {Address} from "@openzeppelin/contracts/utils/Address.sol";

/**
 * @title ScrollL2ToL1Ism
 * @notice CCIP-Read ISM verifying Scroll L2 -> L1 messages through `L1ScrollMessenger.relayMessageWithProof`.
 */
contract ScrollL2ToL1Ism is
    AbstractCcipReadIsm,
    AbstractMessageIdAuthorizedIsm
{
    using Message for bytes;

    // ============ Constants ============

    /// @notice Canonical L1ScrollMessenger contract on Ethereum L1.
    // solhint-disable-next-line immutable-vars-naming
    IL1ScrollMessenger public immutable l1Messenger;

    uint256 private constant PRE_VERIFY_DATA_LENGTH = 68;
    uint256 private constant MESSAGE_ID_OFFSET = 36;
    uint256 private constant MSG_VALUE_OFFSET = 68;

    // ============ Constructor ============

    constructor(address _l1Messenger, address _owner, string[] memory _urls) {
        require(
            Address.isContract(_l1Messenger),
            "ScrollL2ToL1Ism: invalid L1Messenger"
        );
        require(_owner != address(0), "ScrollL2ToL1Ism: invalid owner");

        l1Messenger = IL1ScrollMessenger(_l1Messenger);
        _transferOwnership(msg.sender);
        setUrls(_urls);
        _transferOwnership(_owner);
    }

    // ============ External Functions ============

    /// @inheritdoc IInterchainSecurityModule
    function verify(
        bytes calldata metadata,
        bytes calldata message
    )
        external
        override(AbstractMessageIdAuthorizedIsm, IInterchainSecurityModule)
        returns (bool)
    {
        if (!isVerified(message)) {
            _verifyWithRelayProof(metadata, message);
            require(
                isVerified(message),
                "ScrollL2ToL1Ism: message not verified"
            );
        }
        _releaseValueToRecipient(message);
        return true;
    }

    // ============ Internal Functions ============

    /// @inheritdoc AbstractCcipReadIsm
    /// @dev `ScrollService.getWithdrawalProof` returns a fast-path response tuple when
    /// `isVerified(message)` is already true on L1, keeping out-of-band relayed
    /// withdrawals deliverable via `verify` even after the Scroll API drops claimed proofs.
    function _offchainLookupCalldata(
        bytes calldata message
    ) internal pure override returns (bytes memory) {
        return
            abi.encodeCall(IScrollL2ToL1Service.getWithdrawalProof, (message));
    }

    /// @inheritdoc AbstractMessageIdAuthorizedIsm
    function _isAuthorized() internal view override returns (bool) {
        return
            msg.sender == address(l1Messenger) &&
            l1Messenger.xDomainMessageSender() ==
            TypeCasts.bytes32ToAddress(authorizedHook);
    }

    function _verifyWithRelayProof(
        bytes calldata metadata,
        bytes calldata message
    ) internal {
        (
            address from,
            address to,
            uint256 value,
            uint256 nonce,
            bytes memory data,
            IL1ScrollMessenger.L2MessageProof memory proof
        ) = abi.decode(
                metadata,
                (
                    address,
                    address,
                    uint256,
                    uint256,
                    bytes,
                    IL1ScrollMessenger.L2MessageProof
                )
            );

        _validateRelayEnvelope(from, to, value);
        _validatePreVerifyCalldata(data, message.id(), value);

        l1Messenger.relayMessageWithProof(from, to, value, nonce, data, proof);
    }

    function _validateRelayEnvelope(
        address from,
        address to,
        uint256 value
    ) internal view {
        require(
            from == TypeCasts.bytes32ToAddress(authorizedHook),
            "ScrollL2ToL1Ism: from != authorizedHook"
        );
        require(to == address(this), "ScrollL2ToL1Ism: invalid target");
        require(
            value < 2 ** VERIFIED_MASK_INDEX,
            "ScrollL2ToL1Ism: invalid value"
        );
    }

    function _validatePreVerifyCalldata(
        bytes memory data,
        bytes32 expectedMessageId,
        uint256 expectedValue
    ) internal pure {
        require(
            data.length == PRE_VERIFY_DATA_LENGTH,
            "ScrollL2ToL1Ism: invalid data length"
        );

        bytes4 selector;
        bytes32 decodedMessageId;
        uint256 decodedValue;
        assembly {
            selector := mload(add(data, 0x20))
            decodedMessageId := mload(add(data, MESSAGE_ID_OFFSET))
            decodedValue := mload(add(data, MSG_VALUE_OFFSET))
        }

        require(
            selector ==
                AbstractMessageIdAuthorizedIsm.preVerifyMessage.selector,
            "ScrollL2ToL1Ism: invalid selector"
        );
        require(
            decodedMessageId == expectedMessageId,
            "ScrollL2ToL1Ism: invalid message id"
        );
        require(
            decodedValue == expectedValue,
            "ScrollL2ToL1Ism: value mismatch"
        );
    }
}
