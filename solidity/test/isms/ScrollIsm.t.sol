// SPDX-License-Identifier: MIT OR Apache-2.0
pragma solidity ^0.8.13;

import {LibBit} from "../../contracts/libs/LibBit.sol";
import {TypeCasts} from "../../contracts/libs/TypeCasts.sol";
import {StandardHookMetadata} from "../../contracts/hooks/libs/StandardHookMetadata.sol";
import {AbstractMessageIdAuthorizedIsm} from "../../contracts/isms/hook/AbstractMessageIdAuthorizedIsm.sol";
import {IInterchainSecurityModule} from "../../contracts/interfaces/IInterchainSecurityModule.sol";
import {IPostDispatchHook} from "../../contracts/interfaces/hooks/IPostDispatchHook.sol";
import {IScrollMessenger} from "../../contracts/interfaces/scroll/IScrollMessenger.sol";
import {MockL1MessageQueue, MockL1ScrollMessenger, MockL2ScrollMessenger} from "../../contracts/mock/MockScroll.sol";
import {TestMailbox} from "../../contracts/test/TestMailbox.sol";
import {Message} from "../../contracts/libs/Message.sol";
import {MessageUtils} from "./IsmTestUtils.sol";
import {ScrollIsm} from "../../contracts/isms/hook/ScrollIsm.sol";
import {ScrollHook} from "../../contracts/hooks/ScrollHook.sol";
import {ExternalBridgeTest} from "./ExternalBridgeTest.sol";

contract ScrollIsmTest is ExternalBridgeTest {
    using LibBit for uint256;
    using TypeCasts for address;
    using MessageUtils for bytes;

    address internal constant L1_MESSENGER_ADDRESS =
        0x6774Bcbd5ceCeF1336b5300fb5186a12DDD8b367;
    address internal constant L2_MESSENGER_ADDRESS =
        0x781e90f1c8Fc4611c9b7497C3B47F99Ef6969CbC;

    uint256 internal constant L2_GAS_PRICE = 1 gwei;
    uint256 internal constant DEFAULT_GAS_LIMIT = 100_000;

    MockL1MessageQueue internal l1Queue;
    MockL1ScrollMessenger internal l1Messenger;
    MockL2ScrollMessenger internal l2Messenger;

    function setUp() public override {
        l1Queue = new MockL1MessageQueue(L2_GAS_PRICE);
        MockL1ScrollMessenger l1Impl = new MockL1ScrollMessenger(
            address(l1Queue)
        );
        MockL2ScrollMessenger l2Impl = new MockL2ScrollMessenger();

        vm.etch(L1_MESSENGER_ADDRESS, address(l1Impl).code);
        vm.etch(L2_MESSENGER_ADDRESS, address(l2Impl).code);

        l1Messenger = MockL1ScrollMessenger(payable(L1_MESSENGER_ADDRESS));
        l1Messenger.setMessageQueue(address(l1Queue));
        l2Messenger = MockL2ScrollMessenger(payable(L2_MESSENGER_ADDRESS));
        l2Messenger.resetXDomainMessageSender();
        l2Messenger.setRevertOnFailure(true);

        GAS_QUOTE = DEFAULT_GAS_LIMIT * L2_GAS_PRICE;

        deployAll();
        super.setUp();
    }

    ///////////////////////////////////////////////////////////////////
    ///                            SETUP                            ///
    ///////////////////////////////////////////////////////////////////

    function deployHook() public {
        originMailbox = new TestMailbox(ORIGIN_DOMAIN);
        hook = new ScrollHook(
            address(originMailbox),
            DESTINATION_DOMAIN,
            TypeCasts.addressToBytes32(address(ism)),
            L1_MESSENGER_ADDRESS
        );
    }

    function deployIsm() public {
        ism = new ScrollIsm(L2_MESSENGER_ADDRESS);
    }

    function deployAll() public {
        deployIsm();
        deployHook();

        ism.setAuthorizedHook(TypeCasts.addressToBytes32(address(hook)));
    }

    /* ============ Constructor & Metadata Validation ============ */

    function test_constructor_revertsWhen_invalidMessengerOrQueue() public {
        vm.expectRevert("ScrollHook: invalid messenger");
        new ScrollHook(
            address(originMailbox),
            DESTINATION_DOMAIN,
            TypeCasts.addressToBytes32(address(ism)),
            address(0x1234)
        );

        MockL1ScrollMessenger badMessenger = new MockL1ScrollMessenger(
            address(0x5678)
        );
        vm.expectRevert("ScrollHook: invalid message queue");
        new ScrollHook(
            address(originMailbox),
            DESTINATION_DOMAIN,
            TypeCasts.addressToBytes32(address(ism)),
            address(badMessenger)
        );

        vm.expectRevert("ScrollIsm: invalid L2Messenger");
        new ScrollIsm(address(0x9ABC));
    }

    function test_types_and_immutables() public view {
        ScrollHook scrollHook = ScrollHook(payable(address(hook)));
        ScrollIsm scrollIsm = ScrollIsm(address(ism));

        assertEq(
            scrollHook.hookType(),
            uint8(IPostDispatchHook.HookTypes.ID_AUTH_ISM)
        );
        assertEq(
            scrollIsm.moduleType(),
            uint8(IInterchainSecurityModule.Types.NULL)
        );
        assertEq(address(scrollHook.l1Messenger()), L1_MESSENGER_ADDRESS);
        assertEq(address(scrollHook.l1MessageQueue()), address(l1Queue));
        assertEq(address(scrollIsm.l2Messenger()), L2_MESSENGER_ADDRESS);
    }

    function test_quoteAndDispatch_customGasLimitAndMsgValue(
        uint64 customGasLimit,
        uint96 forwardedValue
    ) public {
        uint256 boundedGas = bound(uint256(customGasLimit), 1, 2_000_000);
        uint256 valueToForward = uint256(forwardedValue);
        bytes memory customMetadata = StandardHookMetadata.format(
            valueToForward,
            boundedGas,
            address(this)
        );

        uint256 expectedQuote = valueToForward + (boundedGas * L2_GAS_PRICE);
        assertEq(
            hook.quoteDispatch(customMetadata, encodedMessage),
            expectedQuote
        );

        originMailbox.updateLatestDispatchedId(messageId);
        bytes memory expectedPayload = _encodeHookData(
            messageId,
            valueToForward
        );
        vm.expectCall(
            L1_MESSENGER_ADDRESS,
            expectedQuote,
            abi.encodeWithSelector(
                bytes4(
                    keccak256(
                        "sendMessage(address,uint256,bytes,uint256,address)"
                    )
                ),
                address(ism),
                valueToForward,
                expectedPayload,
                boundedGas,
                address(this)
            )
        );

        vm.deal(address(this), expectedQuote);
        hook.postDispatch{value: expectedQuote}(customMetadata, encodedMessage);
    }

    function test_quoteDispatch_emptyMetadataUsesDefaultGasLimit() public {
        assertEq(
            hook.quoteDispatch("", encodedMessage),
            DEFAULT_GAS_LIMIT * L2_GAS_PRICE
        );

        originMailbox.updateLatestDispatchedId(messageId);
        uint256 quote = hook.quoteDispatch("", encodedMessage);
        vm.deal(address(this), quote);
        vm.expectRevert("ScrollHook: insufficient msg.value");
        hook.postDispatch{value: quote - 1}("", encodedMessage);
    }

    /* ============ ExternalBridgeTest Overrides ============ */

    function test_verify_revertWhen_invalidMetadata() public override {
        assertFalse(ism.verify(new bytes(0), encodedMessage));
    }

    function test_verify_revertsWhen_incorrectMessageId() public override {
        bytes32 incorrectMessageId = keccak256("incorrect message id");

        _externalBridgeDestinationCall(
            _encodeHookData(incorrectMessageId, 0),
            0
        );
        assertFalse(ism.isVerified(encodedMessage));
    }

    function test_preVerifyMessage_externalBridgeCall() public override {}

    function test_verify_msgValue_externalBridgeCall() public override {}

    function test_verify_revertsWhen_invalidIsm() public override {}

    function test_verify_false_arbitraryCall() public override {}

    function test_verify_revertsWhen_notAuthorizedHook() public override {
        // Direct call from non-messenger reverts
        vm.expectRevert(
            "AbstractMessageIdAuthorizedIsm: sender is not the hook"
        );
        ism.preVerifyMessage(messageId, 0);

        // Relayed call through L2ScrollMessenger from non-hook sender reverts
        l2Messenger.setRevertOnFailure(true);
        vm.expectRevert(
            "AbstractMessageIdAuthorizedIsm: sender is not the hook"
        );
        l2Messenger.relayMessage(
            address(this),
            address(ism),
            0,
            0,
            _encodeHookData(messageId, 0)
        );
        assertFalse(ism.isVerified(encodedMessage));
    }

    function test_verify_tooMuchValue() public {
        uint256 excessiveValue = (uint256(1) << 255) + 1;
        l2Messenger.setRevertOnFailure(true);
        vm.deal(L2_MESSENGER_ADDRESS, excessiveValue);

        vm.expectRevert("AbstractMessageIdAuthorizedIsm: invalid msg.value");
        l2Messenger.relayMessage(
            address(hook),
            address(ism),
            excessiveValue,
            0,
            _encodeHookData(messageId, excessiveValue)
        );

        assertFalse(ism.isVerified(encodedMessage));
        assertEq(address(ism).balance, 0);
        assertEq(address(testRecipient).balance, 0);
    }

    /* ============ Helper Functions ============ */

    function _expectOriginExternalBridgeCall(
        bytes memory _encodedHookData
    ) internal override {
        vm.expectCall(
            L1_MESSENGER_ADDRESS,
            GAS_QUOTE,
            abi.encodeWithSelector(
                bytes4(
                    keccak256(
                        "sendMessage(address,uint256,bytes,uint256,address)"
                    )
                ),
                address(ism),
                uint256(0),
                _encodedHookData,
                DEFAULT_GAS_LIMIT,
                address(this)
            )
        );
    }

    function _externalBridgeDestinationCall(
        bytes memory _encodedHookData,
        uint256 _msgValue
    ) internal override {
        vm.deal(L2_MESSENGER_ADDRESS, _msgValue);
        l2Messenger.relayMessage(
            address(hook),
            address(ism),
            _msgValue,
            0,
            _encodedHookData
        );
    }

    function _encodeExternalDestinationBridgeCall(
        address,
        address,
        uint256,
        bytes32
    ) internal pure override returns (bytes memory) {
        return new bytes(0);
    }

    function _setExternalOriginSender(
        address _sender
    ) internal override returns (bytes memory) {
        l2Messenger.setOverrideXDomainSender(_sender);
        return "AbstractMessageIdAuthorizedIsm: sender is not the hook";
    }
}
