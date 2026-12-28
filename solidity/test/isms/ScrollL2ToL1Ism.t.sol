// SPDX-License-Identifier: MIT OR Apache-2.0
pragma solidity ^0.8.13;

import {TypeCasts} from "../../contracts/libs/TypeCasts.sol";
import {StandardHookMetadata} from "../../contracts/hooks/libs/StandardHookMetadata.sol";
import {Message} from "../../contracts/libs/Message.sol";
import {AbstractMessageIdAuthorizedIsm} from "../../contracts/isms/hook/AbstractMessageIdAuthorizedIsm.sol";
import {ICcipReadIsm} from "../../contracts/interfaces/isms/ICcipReadIsm.sol";
import {IInterchainGasPaymaster} from "../../contracts/interfaces/IInterchainGasPaymaster.sol";
import {IInterchainSecurityModule} from "../../contracts/interfaces/IInterchainSecurityModule.sol";
import {IPostDispatchHook} from "../../contracts/interfaces/hooks/IPostDispatchHook.sol";
import {IL1ScrollMessenger} from "../../contracts/interfaces/scroll/IL1ScrollMessenger.sol";
import {IScrollL2ToL1Service} from "../../contracts/interfaces/scroll/IScrollL2ToL1Service.sol";
import {IScrollMessenger} from "../../contracts/interfaces/scroll/IScrollMessenger.sol";
import {ScrollL2ToL1Hook} from "../../contracts/hooks/ScrollL2ToL1Hook.sol";
import {ScrollL2ToL1Ism} from "../../contracts/isms/hook/ScrollL2ToL1Ism.sol";
import {MockL1MessageQueue, MockL1ScrollMessenger, MockL2ScrollMessenger} from "../../contracts/mock/MockScroll.sol";
import {TestMailbox} from "../../contracts/test/TestMailbox.sol";
import {TestInterchainGasPaymaster} from "../../contracts/test/TestInterchainGasPaymaster.sol";
import {TestRecipient} from "../../contracts/test/TestRecipient.sol";
import {ExternalBridgeTest} from "./ExternalBridgeTest.sol";

contract ScrollL2ToL1IsmTest is ExternalBridgeTest {
    using TypeCasts for address;

    uint256 internal constant MOCK_BATCH_INDEX = 42;
    uint256 internal constant MOCK_NONCE = 7;

    MockL1MessageQueue internal l1Queue;
    MockL1ScrollMessenger internal l1Messenger;
    MockL2ScrollMessenger internal l2Messenger;
    TestInterchainGasPaymaster internal mockChildIgp;

    string[] internal ccipUrls;
    address internal senderOverride;

    function setUp() public override {
        ccipUrls = new string[](1);
        ccipUrls[0] = "https://ccip-read.scroll.example/{sender}/{data}.json";

        l1Queue = new MockL1MessageQueue(0);
        l1Messenger = new MockL1ScrollMessenger(address(l1Queue));
        l2Messenger = new MockL2ScrollMessenger();

        GAS_QUOTE = 0;

        deployAll();
        super.setUp();
    }

    ///////////////////////////////////////////////////////////////////
    ///                            SETUP                            ///
    ///////////////////////////////////////////////////////////////////

    function deployIsm() public {
        ism = new ScrollL2ToL1Ism(
            address(l1Messenger),
            address(this),
            ccipUrls
        );
    }

    function deployHook() public {
        originMailbox = new TestMailbox(ORIGIN_DOMAIN);
        mockChildIgp = new TestInterchainGasPaymaster();
        hook = new ScrollL2ToL1Hook(
            address(originMailbox),
            DESTINATION_DOMAIN,
            TypeCasts.addressToBytes32(address(ism)),
            address(l2Messenger),
            address(mockChildIgp)
        );
    }

    function deployAll() public {
        deployIsm();
        deployHook();

        ism.setAuthorizedHook(TypeCasts.addressToBytes32(address(hook)));
    }

    /* ============ Constructor, Ownership & CCIP-Read ============ */

    function test_constructor_revertsWhen_invalidParameters() public {
        vm.expectRevert("ScrollL2ToL1Ism: invalid L1Messenger");
        new ScrollL2ToL1Ism(address(0x1234), address(this), ccipUrls);

        vm.expectRevert("ScrollL2ToL1Ism: invalid owner");
        new ScrollL2ToL1Ism(address(l1Messenger), address(0), ccipUrls);

        string[] memory emptyUrls = new string[](0);
        vm.expectRevert("AbstractCcipReadIsm: urls cannot be empty");
        new ScrollL2ToL1Ism(address(l1Messenger), address(this), emptyUrls);

        vm.expectRevert("ScrollL2ToL1Hook: invalid messenger");
        new ScrollL2ToL1Hook(
            address(originMailbox),
            DESTINATION_DOMAIN,
            TypeCasts.addressToBytes32(address(ism)),
            address(0x1234),
            address(0)
        );

        vm.expectRevert("ScrollL2ToL1Hook: invalid child hook");
        new ScrollL2ToL1Hook(
            address(originMailbox),
            DESTINATION_DOMAIN,
            TypeCasts.addressToBytes32(address(ism)),
            address(l2Messenger),
            address(0x5678)
        );
    }

    function test_ccipRead_getOffchainVerifyInfoAndUrlRotation() public {
        ScrollL2ToL1Ism scrollIsm = ScrollL2ToL1Ism(address(ism));
        assertEq(
            scrollIsm.moduleType(),
            uint8(IInterchainSecurityModule.Types.CCIP_READ)
        );
        assertEq(scrollIsm.owner(), address(this));

        string[] memory storedUrls = scrollIsm.urls();
        assertEq(storedUrls.length, 1);
        assertEq(storedUrls[0], ccipUrls[0]);

        bytes memory expectedCalldata = abi.encodeCall(
            IScrollL2ToL1Service.getWithdrawalProof,
            (encodedMessage)
        );
        vm.expectRevert(
            abi.encodeWithSelector(
                ICcipReadIsm.OffchainLookup.selector,
                address(scrollIsm),
                ccipUrls,
                expectedCalldata,
                scrollIsm.verify.selector,
                encodedMessage
            )
        );
        scrollIsm.getOffchainVerifyInfo(encodedMessage);

        // Non-owner cannot rotate URLs
        string[] memory newUrls = new string[](2);
        newUrls[0] = "https://primary.scroll.example";
        newUrls[1] = "https://backup.scroll.example";
        vm.prank(address(0xCAFE));
        vm.expectRevert("Ownable: caller is not the owner");
        scrollIsm.setUrls(newUrls);

        // Owner rotates URLs
        scrollIsm.setUrls(newUrls);
        assertEq(scrollIsm.urls().length, 2);
        assertEq(scrollIsm.urls()[1], newUrls[1]);
    }

    /* ============ Hook ChildHook, Zero-ChildHook & Security ============ */

    function test_postDispatch_withChildHookAndZeroChildHook() public {
        bytes memory igpMetadata = StandardHookMetadata.format(
            0,
            80_000,
            address(this)
        );
        uint256 expectedIgpFee = mockChildIgp.quoteGasPayment(
            DESTINATION_DOMAIN,
            80_000
        );
        assertEq(
            hook.quoteDispatch(igpMetadata, encodedMessage),
            expectedIgpFee
        );

        originMailbox.updateLatestDispatchedId(messageId);
        uint256 igpBalanceBefore = address(mockChildIgp).balance;
        vm.expectEmit(true, true, false, true, address(mockChildIgp));
        emit IInterchainGasPaymaster.GasPayment(
            messageId,
            DESTINATION_DOMAIN,
            80_000,
            expectedIgpFee
        );
        _expectOriginExternalBridgeCall(_encodeHookData(messageId, 0));
        vm.deal(address(this), expectedIgpFee);
        hook.postDispatch{value: expectedIgpFee}(igpMetadata, encodedMessage);

        assertEq(
            address(mockChildIgp).balance,
            igpBalanceBefore + expectedIgpFee
        );
        assertEq(address(this).balance, 0);

        // Also test ScrollL2ToL1Hook deployed without a childHook (address(0))
        ScrollL2ToL1Hook standaloneHook = new ScrollL2ToL1Hook(
            address(originMailbox),
            DESTINATION_DOMAIN,
            TypeCasts.addressToBytes32(address(ism)),
            address(l2Messenger),
            address(0)
        );
        assertEq(
            standaloneHook.hookType(),
            uint8(IPostDispatchHook.HookTypes.ID_AUTH_ISM)
        );
        assertEq(address(standaloneHook.childHook()), address(0));
        assertEq(standaloneHook.quoteDispatch(igpMetadata, encodedMessage), 0);

        bytes memory nextMessage = originMailbox.buildOutboundMessage(
            DESTINATION_DOMAIN,
            TypeCasts.addressToBytes32(address(testRecipient)),
            "standalone"
        );
        bytes32 nextId = Message.id(nextMessage);
        originMailbox.updateLatestDispatchedId(nextId);
        standaloneHook.postDispatch("", nextMessage);
    }

    function test_postDispatch_revertWhen_insufficientValueWithMsgValue()
        public
    {
        bytes memory valMetadata = StandardHookMetadata.overrideMsgValue(
            MSG_VALUE
        );
        originMailbox.updateLatestDispatchedId(messageId);
        vm.deal(address(this), MSG_VALUE - 1);
        vm.expectRevert("ScrollL2ToL1Hook: insufficient msg.value");
        hook.postDispatch{value: MSG_VALUE - 1}(valMetadata, encodedMessage);
    }

    function test_postDispatch_blocksReentrantReplayFromRefund() public {
        ReentrantRefundReceiver receiver = new ReentrantRefundReceiver(
            hook,
            encodedMessage
        );
        bytes memory metadata = StandardHookMetadata.format(
            MSG_VALUE,
            0,
            address(receiver)
        );
        originMailbox.updateLatestDispatchedId(messageId);
        vm.deal(address(this), MSG_VALUE + 1);

        hook.postDispatch{value: MSG_VALUE + 1}(metadata, encodedMessage);

        assertTrue(receiver.replayBlocked());
        assertEq(address(receiver).balance, 1);
        assertEq(address(l2Messenger).balance, MSG_VALUE);
    }

    function test_postDispatch_allowsRetryAfterBridgeRevert() public {
        originMailbox.updateLatestDispatchedId(messageId);
        uint256 quote = hook.quoteDispatch(testMetadata, encodedMessage);
        vm.deal(address(this), quote * 2);
        bytes memory selectorData = abi.encodeWithSelector(
            bytes4(
                keccak256("sendMessage(address,uint256,bytes,uint256,address)")
            )
        );
        vm.mockCallRevert(
            address(l2Messenger),
            selectorData,
            "l2 queue paused"
        );

        vm.expectRevert("l2 queue paused");
        hook.postDispatch{value: quote}(testMetadata, encodedMessage);

        vm.clearMockedCalls();
        hook.postDispatch{value: quote}(testMetadata, encodedMessage);
    }

    /* ============ ScrollL2ToL1Ism Verification & Edge Cases ============ */

    function test_verify_merkleProofWithNonZeroDepth() public {
        bytes memory hookCalldata = _encodeHookData(messageId, MSG_VALUE);
        bytes32 leaf = l1Messenger.computeXDomainCalldataHash(
            address(hook),
            address(ism),
            MSG_VALUE,
            1,
            hookCalldata
        );
        bytes32 sibling0 = keccak256("sibling-0");
        bytes32 sibling1 = keccak256("sibling-1");
        // nonce = 1 (odd at level 0 -> hash(sibling0, leaf), then index 0 even at level 1 -> hash(h0, sibling1))
        bytes32 h0 = keccak256(abi.encodePacked(sibling0, leaf));
        bytes32 withdrawRoot = keccak256(abi.encodePacked(h0, sibling1));

        l1Messenger.setBatchWithdrawRoot(MOCK_BATCH_INDEX, withdrawRoot, true);
        vm.deal(address(l1Messenger), MSG_VALUE);

        IL1ScrollMessenger.L2MessageProof memory proof = IL1ScrollMessenger
            .L2MessageProof({
                batchIndex: MOCK_BATCH_INDEX,
                merkleProof: abi.encodePacked(sibling0, sibling1)
            });

        bytes memory metadata = abi.encode(
            address(hook),
            address(ism),
            MSG_VALUE,
            uint256(1),
            hookCalldata,
            proof
        );

        assertTrue(ism.verify(metadata, encodedMessage));
        assertTrue(ism.isVerified(encodedMessage));
        assertEq(address(testRecipient).balance, MSG_VALUE);
    }

    function test_verify_revertsOnUnfinalizedBatchOrBadMerkleProof() public {
        bytes memory hookCalldata = _encodeHookData(messageId, 0);
        bytes32 leaf = l1Messenger.computeXDomainCalldataHash(
            address(hook),
            address(ism),
            0,
            MOCK_NONCE,
            hookCalldata
        );
        IL1ScrollMessenger.L2MessageProof memory proof = IL1ScrollMessenger
            .L2MessageProof({batchIndex: 99, merkleProof: ""});
        bytes memory metadata = abi.encode(
            address(hook),
            address(ism),
            uint256(0),
            MOCK_NONCE,
            hookCalldata,
            proof
        );

        // Unfinalized batch reverts
        l1Messenger.setBatchWithdrawRoot(99, leaf, false);
        vm.expectRevert("Batch is not finalized");
        ism.verify(metadata, encodedMessage);

        // Finalized batch with wrong root reverts
        l1Messenger.setBatchWithdrawRoot(99, keccak256("wrong-root"), true);
        vm.expectRevert("Invalid proof");
        ism.verify(metadata, encodedMessage);

        // Configured external rollup is consulted for finality and withdrawRoots
        MockL1ScrollMessenger externalRollup = new MockL1ScrollMessenger(
            address(l1Queue)
        );
        l1Messenger.setRollup(address(externalRollup));
        l1Messenger.setEnforceMerkleProof(true);
        vm.expectRevert("Batch is not finalized");
        ism.verify(metadata, encodedMessage);

        externalRollup.setBatchWithdrawRoot(99, leaf, true);
        assertTrue(ism.verify(metadata, encodedMessage));
        assertTrue(ism.isVerified(encodedMessage));
    }

    function test_verify_revertsOnMalformedData() public {
        IL1ScrollMessenger.L2MessageProof memory emptyProof = IL1ScrollMessenger
            .L2MessageProof({batchIndex: MOCK_BATCH_INDEX, merkleProof: ""});

        // 1. Invalid data length
        {
            bytes memory shortDataMeta = abi.encode(
                address(hook),
                address(ism),
                uint256(0),
                MOCK_NONCE,
                bytes("short"),
                emptyProof
            );
            vm.expectRevert("ScrollL2ToL1Ism: invalid data length");
            ism.verify(shortDataMeta, encodedMessage);
        }

        // 2. Invalid selector with 68-byte payload
        {
            bytes memory badSelectorData = abi.encodeWithSelector(
                bytes4(keccak256("wrong(bytes32,uint256)")),
                messageId,
                uint256(0)
            );
            bytes memory badSelectorMeta = abi.encode(
                address(hook),
                address(ism),
                uint256(0),
                MOCK_NONCE,
                badSelectorData,
                emptyProof
            );
            vm.expectRevert("ScrollL2ToL1Ism: invalid selector");
            ism.verify(badSelectorMeta, encodedMessage);
        }

        // 3. Value mismatch between outer relay value and inner preVerifyMessage value
        {
            bytes memory mismatchData = _encodeHookData(messageId, 100);
            bytes memory mismatchMeta = abi.encode(
                address(hook),
                address(ism),
                uint256(200),
                MOCK_NONCE,
                mismatchData,
                emptyProof
            );
            vm.expectRevert("ScrollL2ToL1Ism: value mismatch");
            ism.verify(mismatchMeta, encodedMessage);
        }

        // 4. Value >= 2^255 rejected before calling messenger
        {
            uint256 hugeVal = uint256(1) << 255;
            bytes memory hugeData = _encodeHookData(messageId, hugeVal);
            bytes memory hugeMeta = abi.encode(
                address(hook),
                address(ism),
                hugeVal,
                MOCK_NONCE,
                hugeData,
                emptyProof
            );
            vm.expectRevert("ScrollL2ToL1Ism: invalid value");
            ism.verify(hugeMeta, encodedMessage);
        }
    }

    function test_verify_revertsOnFailedInnerRelay() public {
        IL1ScrollMessenger.L2MessageProof memory emptyProof = IL1ScrollMessenger
            .L2MessageProof({batchIndex: MOCK_BATCH_INDEX, merkleProof: ""});
        bytes memory validData = _encodeHookData(messageId, 0);
        bytes32 leaf = l1Messenger.computeXDomainCalldataHash(
            address(hook),
            address(ism),
            0,
            MOCK_NONCE,
            validData
        );
        l1Messenger.setBatchWithdrawRoot(MOCK_BATCH_INDEX, leaf, true);
        l1Messenger.setForceFailRelay(true);
        l1Messenger.setRevertOnRelayFailure(false);

        bytes memory validMeta = abi.encode(
            address(hook),
            address(ism),
            uint256(0),
            MOCK_NONCE,
            validData,
            emptyProof
        );
        vm.expectRevert("ScrollL2ToL1Ism: message not verified");
        ism.verify(validMeta, encodedMessage);

        l1Messenger.setForceFailRelay(false);
        l1Messenger.setRevertOnRelayFailure(true);

        // Direct call to preVerifyMessage from non-messenger reverts
        vm.expectRevert(
            "AbstractMessageIdAuthorizedIsm: sender is not the hook"
        );
        ism.preVerifyMessage(messageId, 0);
    }

    function testFuzz_verify_idempotentAfterOutOfBandRelay(
        uint96 forwardedValue,
        uint64 nonce
    ) public {
        uint256 val = uint256(forwardedValue);
        bytes memory hookData = _encodeHookData(messageId, val);
        bytes32 leaf = l1Messenger.computeXDomainCalldataHash(
            address(hook),
            address(ism),
            val,
            uint256(nonce),
            hookData
        );
        l1Messenger.setBatchWithdrawRoot(MOCK_BATCH_INDEX, leaf, true);
        vm.deal(address(l1Messenger), val);

        IL1ScrollMessenger.L2MessageProof memory proof = IL1ScrollMessenger
            .L2MessageProof({batchIndex: MOCK_BATCH_INDEX, merkleProof: ""});

        // Out-of-band relay on L1ScrollMessenger before Hyperlane relayer calls verify()
        l1Messenger.relayMessageWithProof(
            address(hook),
            address(ism),
            val,
            uint256(nonce),
            hookData,
            proof
        );
        assertTrue(ism.isVerified(encodedMessage));

        // Subsequent verify() succeeds with fast-path CCIP tuple (or empty metadata) and releases ETH once
        IL1ScrollMessenger.L2MessageProof memory emptyProof = IL1ScrollMessenger
            .L2MessageProof({batchIndex: 0, merkleProof: ""});
        bytes memory fastPathCcipMetadata = abi.encode(
            address(hook),
            address(ism),
            uint256(0),
            uint256(0),
            _encodeHookData(messageId, 0),
            emptyProof
        );
        assertTrue(ism.verify(fastPathCcipMetadata, encodedMessage));
        assertEq(address(testRecipient).balance, val);

        // Repeated verify() with empty metadata also remains idempotent without re-calling relayMessageWithProof
        assertTrue(ism.verify("", encodedMessage));
        assertEq(address(testRecipient).balance, val);
    }

    function test_verify_revertsWhen_notAuthorizedHook() public override {
        bytes memory unauthorizedHookErrorMsg = _setExternalOriginSender(
            address(this)
        );
        bytes memory externalCalldata = _encodeExternalDestinationBridgeCall(
            address(this),
            address(ism),
            0,
            messageId
        );

        // Direct verify() checks relay envelope sender before invoking L1ScrollMessenger
        vm.expectRevert(unauthorizedHookErrorMsg);
        assertFalse(ism.verify(externalCalldata, encodedMessage));

        // Async L1ScrollMessenger relay with valid Merkle proof for unauthorized sender reaches ISM _isAuthorized()
        bytes memory rawPreVerifyCalldata = _encodeHookData(messageId, 0);
        bytes32 unauthorizedLeaf = l1Messenger.computeXDomainCalldataHash(
            address(this),
            address(ism),
            0,
            nextAsyncNonce,
            rawPreVerifyCalldata
        );
        l1Messenger.setBatchWithdrawRoot(
            MOCK_BATCH_INDEX,
            unauthorizedLeaf,
            true
        );
        vm.expectRevert(
            "AbstractMessageIdAuthorizedIsm: sender is not the hook"
        );
        _externalBridgeDestinationCall(rawPreVerifyCalldata, 0);
        assertFalse(ism.isVerified(encodedMessage));
    }

    /* ============ ExternalBridgeTest Overrides ============ */

    function _expectOriginExternalBridgeCall(
        bytes memory _encodedHookData
    ) internal override {
        vm.expectCall(
            address(l2Messenger),
            0,
            abi.encodeWithSelector(
                bytes4(
                    keccak256(
                        "sendMessage(address,uint256,bytes,uint256,address)"
                    )
                ),
                address(ism),
                uint256(0),
                _encodedHookData,
                uint256(0),
                address(this)
            )
        );
    }

    function _encodeExternalDestinationBridgeCall(
        address _from,
        address _to,
        uint256 _msgValue,
        bytes32 _messageId
    ) internal override returns (bytes memory) {
        bytes memory hookCalldata = _encodeHookData(_messageId, _msgValue);
        bytes32 leaf = l1Messenger.computeXDomainCalldataHash(
            _from,
            _to,
            _msgValue,
            MOCK_NONCE,
            hookCalldata
        );
        l1Messenger.setBatchWithdrawRoot(MOCK_BATCH_INDEX, leaf, true);
        vm.deal(address(l1Messenger), _msgValue);

        IL1ScrollMessenger.L2MessageProof memory proof = IL1ScrollMessenger
            .L2MessageProof({batchIndex: MOCK_BATCH_INDEX, merkleProof: ""});
        return
            abi.encode(_from, _to, _msgValue, MOCK_NONCE, hookCalldata, proof);
    }

    uint256 internal nextAsyncNonce = MOCK_NONCE;

    function _externalBridgeDestinationCall(
        bytes memory _encodedHookData,
        uint256 _msgValue
    ) internal override {
        address from = senderOverride == address(0)
            ? address(hook)
            : senderOverride;
        uint256 nonce = nextAsyncNonce++;
        vm.deal(address(l1Messenger), _msgValue);

        IL1ScrollMessenger.L2MessageProof memory proof = IL1ScrollMessenger
            .L2MessageProof({batchIndex: MOCK_BATCH_INDEX, merkleProof: ""});
        l1Messenger.relayMessageWithProof(
            from,
            address(ism),
            _msgValue,
            nonce,
            _encodedHookData,
            proof
        );
    }

    function _setExternalOriginSender(
        address _sender
    ) internal override returns (bytes memory) {
        senderOverride = _sender;
        return "ScrollL2ToL1Ism: from != authorizedHook";
    }
}

contract ReentrantRefundReceiver {
    IPostDispatchHook internal immutable hook;
    bytes internal message;
    bool public attempted;
    bool public replayBlocked;

    constructor(IPostDispatchHook _hook, bytes memory _message) {
        hook = _hook;
        message = _message;
    }

    receive() external payable {
        if (attempted) return;
        attempted = true;

        try hook.postDispatch("", message) {
            revert("replay succeeded");
        } catch Error(string memory reason) {
            require(
                keccak256(bytes(reason)) ==
                    keccak256(
                        bytes(
                            "AbstractMessageIdAuthHook: message already processed"
                        )
                    ),
                "unexpected revert reason"
            );
            replayBlocked = true;
        }
    }
}
