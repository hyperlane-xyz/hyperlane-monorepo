// SPDX-License-Identifier: MIT OR Apache-2.0
pragma solidity ^0.8.20;

import {Test, Vm} from "forge-std/Test.sol";
import {MessageLibBase} from "@layerzerolabs/lz-evm-messagelib-v2/contracts/MessageLibBase.sol";
import {EndpointV2} from "@layerzerolabs/lz-evm-protocol-v2/contracts/EndpointV2.sol";
import {MessagingFee} from "@layerzerolabs/lz-evm-protocol-v2/contracts/interfaces/ILayerZeroEndpointV2.sol";
import {ISendLib, Packet} from "@layerzerolabs/lz-evm-protocol-v2/contracts/interfaces/ISendLib.sol";
import {IMessageLib} from "@layerzerolabs/lz-evm-protocol-v2/contracts/interfaces/IMessageLib.sol";
import {SetConfigParam} from "@layerzerolabs/lz-evm-protocol-v2/contracts/interfaces/IMessageLibManager.sol";
import {Transfer} from "@layerzerolabs/lz-evm-protocol-v2/contracts/libs/Transfer.sol";
import {IERC165} from "@openzeppelin/contracts/utils/introspection/IERC165.sol";
import {PacketV1Codec} from "@layerzerolabs/lz-evm-protocol-v2/contracts/messagelib/libs/PacketV1Codec.sol";
import {Errors} from "@layerzerolabs/lz-evm-protocol-v2/contracts/libs/Errors.sol";
import {OFT} from "@layerzerolabs/oapp-evm/contracts/oft/OFT.sol";
import {SendParam} from "@layerzerolabs/oapp-evm/contracts/oft/interfaces/IOFT.sol";
import {OptionsBuilder} from "@layerzerolabs/oapp-evm/contracts/oapp/libs/OptionsBuilder.sol";

import {HyperlaneMessageLib} from "contracts/middleware/layerzero/HyperlaneMessageLib.sol";
import {TestMailbox} from "contracts/test/TestMailbox.sol";
import {TestIsm} from "contracts/test/TestIsm.sol";
import {TestPostDispatchHook} from "contracts/test/TestPostDispatchHook.sol";
import {MerkleTreeHook} from "contracts/hooks/MerkleTreeHook.sol";
import {InterchainGasPaymaster} from "contracts/hooks/igp/InterchainGasPaymaster.sol";
import {StorageGasOracle} from "contracts/hooks/igp/StorageGasOracle.sol";
import {StaticAggregationHookFactory} from "contracts/hooks/aggregation/StaticAggregationHookFactory.sol";
import {Message} from "contracts/libs/Message.sol";
import {TypeCasts} from "contracts/libs/TypeCasts.sol";

contract MessageLibTestOFT is OFT {
    bool public failReceive;

    constructor(address _endpoint) OFT("Test", "TEST", _endpoint, msg.sender) {}

    function mint(address _to, uint256 _amount) external {
        _mint(_to, _amount);
    }

    function setFailReceive(bool _fail) external {
        failReceive = _fail;
    }

    function _credit(
        address _to,
        uint256 _amount,
        uint32 _srcEid
    ) internal override returns (uint256) {
        require(!failReceive, "OFT receive failed");
        return super._credit(_to, _amount, _srcEid);
    }
}

contract HyperlaneMessageLibTest is Test {
    using OptionsBuilder for bytes;
    using Message for bytes;
    using TypeCasts for address;

    uint32 private constant ORIGIN = 1000;
    uint32 private constant DESTINATION = 2000;
    uint32 private constant ORIGIN_EID = 30101;
    uint32 private constant DESTINATION_EID = 30403;
    uint128 private constant RECEIVE_GAS = 200_000;
    uint256 private constant RECEIVE_OVERHEAD = 100_000;
    uint96 private constant IGP_OVERHEAD = 80_000;
    uint256 private constant REQUIRED_FEE = 123;

    TestMailbox private originMailbox;
    TestMailbox private destinationMailbox;
    EndpointV2 private originEndpoint;
    EndpointV2 private destinationEndpoint;
    HyperlaneMessageLib private originLib;
    HyperlaneMessageLib private destinationLib;
    MessageLibTestOFT private originOft;
    MessageLibTestOFT private destinationOft;
    TestIsm private ism;
    MerkleTreeHook private originMerkle;
    InterchainGasPaymaster private originIgp;

    receive() external payable {}

    function setUp() public {
        vm.deal(address(this), 100 ether);
        ism = new TestIsm();
        (originMailbox, originMerkle, originIgp) = _mailbox(
            ORIGIN,
            DESTINATION
        );
        (destinationMailbox, , ) = _mailbox(DESTINATION, ORIGIN);
        originEndpoint = new EndpointV2(ORIGIN_EID, address(this));
        destinationEndpoint = new EndpointV2(DESTINATION_EID, address(this));
        (originLib, destinationLib) = _libraryPair();
        (originOft, destinationOft) = _oftPair(originLib, destinationLib);
    }

    function _libraryPair()
        internal
        returns (HyperlaneMessageLib source, HyperlaneMessageLib destination)
    {
        source = new HyperlaneMessageLib(
            address(originMailbox),
            address(originEndpoint),
            address(this),
            RECEIVE_OVERHEAD
        );
        destination = new HyperlaneMessageLib(
            address(destinationMailbox),
            address(destinationEndpoint),
            address(this),
            RECEIVE_OVERHEAD
        );
        source.enrollRemoteRouter(
            DESTINATION,
            DESTINATION_EID,
            address(destination).addressToBytes32()
        );
        destination.enrollRemoteRouter(
            ORIGIN,
            ORIGIN_EID,
            address(source).addressToBytes32()
        );
        originEndpoint.registerLibrary(address(source));
        destinationEndpoint.registerLibrary(address(destination));
        vm.deal(address(source), 1 ether);
        vm.deal(address(destination), 1 ether);
    }

    function _mailbox(
        uint32 _domain,
        uint32 _remote
    )
        internal
        returns (
            TestMailbox mailbox,
            MerkleTreeHook merkle,
            InterchainGasPaymaster igp
        )
    {
        mailbox = new TestMailbox(_domain);
        mailbox.setDefaultIsm(address(ism));
        TestPostDispatchHook required = new TestPostDispatchHook();
        required.setFee(REQUIRED_FEE);
        mailbox.setRequiredHook(address(required));
        merkle = new MerkleTreeHook(address(mailbox));
        igp = new InterchainGasPaymaster();
        igp.initialize(address(this), address(this));
        StorageGasOracle oracle = new StorageGasOracle();
        oracle.setRemoteGasData(
            StorageGasOracle.RemoteGasDataConfig(_remote, 1e10, 1 gwei)
        );
        InterchainGasPaymaster.GasParam[]
            memory configs = new InterchainGasPaymaster.GasParam[](1);
        configs[0] = InterchainGasPaymaster.GasParam(
            _remote,
            InterchainGasPaymaster.DomainGasConfig(oracle, IGP_OVERHEAD)
        );
        igp.setDestinationGasConfigs(configs);
        address[] memory hooks = new address[](2);
        hooks[0] = address(merkle);
        hooks[1] = address(igp);
        mailbox.setDefaultHook(
            new StaticAggregationHookFactory().deploy(hooks)
        );
    }

    function _oftPair(
        HyperlaneMessageLib sourceLib,
        HyperlaneMessageLib destLib
    )
        internal
        returns (MessageLibTestOFT source, MessageLibTestOFT destination)
    {
        source = new MessageLibTestOFT(address(originEndpoint));
        destination = new MessageLibTestOFT(address(destinationEndpoint));
        source.setPeer(
            DESTINATION_EID,
            address(destination).addressToBytes32()
        );
        destination.setPeer(ORIGIN_EID, address(source).addressToBytes32());
        originEndpoint.setSendLibrary(
            address(source),
            DESTINATION_EID,
            address(sourceLib)
        );
        originEndpoint.setReceiveLibrary(
            address(source),
            DESTINATION_EID,
            address(sourceLib),
            0
        );
        destinationEndpoint.setSendLibrary(
            address(destination),
            ORIGIN_EID,
            address(destLib)
        );
        destinationEndpoint.setReceiveLibrary(
            address(destination),
            ORIGIN_EID,
            address(destLib),
            0
        );
        source.mint(address(this), 100 ether);
    }

    function _options() internal pure returns (bytes memory) {
        return
            OptionsBuilder.newOptions().addExecutorLzReceiveOption(
                RECEIVE_GAS,
                0
            );
    }

    function _params(
        uint32 _eid,
        uint256 _amount,
        bytes memory _optionsBytes
    ) internal view returns (SendParam memory) {
        return
            SendParam(
                _eid,
                address(this).addressToBytes32(),
                _amount,
                _amount,
                _optionsBytes,
                "",
                ""
            );
    }

    function _send(
        MessageLibTestOFT _oft,
        uint32 _eid,
        uint256 _amount
    ) internal returns (bytes memory) {
        SendParam memory params = _params(_eid, _amount, _options());
        MessagingFee memory fee = _oft.quoteSend(params, false);
        vm.recordLogs();
        _oft.send{value: fee.nativeFee}(params, fee, address(this));
        Vm.Log[] memory logs = vm.getRecordedLogs();
        for (uint256 i = 0; i < logs.length; ++i) {
            if (
                logs[i].topics[0] ==
                keccak256("Dispatch(address,uint32,bytes32,bytes)")
            ) {
                return abi.decode(logs[i].data, (bytes));
            }
        }
        revert("No Hyperlane dispatch");
    }

    function testRoundTripUsesDefaultHookAndIsm() public {
        uint256 expectedGasFee = (RECEIVE_GAS +
            RECEIVE_OVERHEAD +
            IGP_OVERHEAD) * 1 gwei;
        MessagingFee memory fee = originOft.quoteSend(
            _params(DESTINATION_EID, 10 ether, _options()),
            false
        );
        assertEq(fee.nativeFee, expectedGasFee + REQUIRED_FEE);
        bytes memory message = _send(originOft, DESTINATION_EID, 10 ether);
        assertEq(originMerkle.count(), 1);
        assertEq(address(originIgp).balance, expectedGasFee);
        assertEq(address(originMailbox.requiredHook()).balance, REQUIRED_FEE);
        assertEq(
            address(originLib).balance,
            1 ether,
            "Endpoint reimburses float"
        );
        assertEq(
            address(destinationMailbox.recipientIsm(address(destinationLib))),
            address(ism)
        );
        assertEq(originOft.balanceOf(address(this)), 90 ether);
        destinationMailbox.process("", message);
        assertEq(destinationOft.balanceOf(address(this)), 10 ether);
        assertTrue(destinationMailbox.delivered(message.id()));
        assertEq(
            destinationEndpoint.lazyInboundNonce(
                address(destinationOft),
                ORIGIN_EID,
                address(originOft).addressToBytes32()
            ),
            1
        );
        bytes memory reply = _send(destinationOft, ORIGIN_EID, 10 ether);
        originMailbox.process("", reply);
        assertEq(originOft.balanceOf(address(this)), 100 ether);
        assertEq(destinationOft.balanceOf(address(this)), 0);
    }

    function testAnotherCustomerNeedsOnlyEndpointConfiguration() public {
        (MessageLibTestOFT source, MessageLibTestOFT destination) = _oftPair(
            originLib,
            destinationLib
        );
        destinationMailbox.process("", _send(source, DESTINATION_EID, 7 ether));
        destinationMailbox.process(
            "",
            _send(originOft, DESTINATION_EID, 3 ether)
        );
        assertEq(destination.balanceOf(address(this)), 7 ether);
        assertEq(destinationOft.balanceOf(address(this)), 3 ether);
    }

    function testSharedLibraryRejectsAnotherOftsSender() public {
        (MessageLibTestOFT otherSource, ) = _oftPair(originLib, destinationLib);
        otherSource.setPeer(
            DESTINATION_EID,
            address(destinationOft).addressToBytes32()
        );
        bytes memory message = _send(otherSource, DESTINATION_EID, 1 ether);

        vm.expectRevert(Errors.LZ_PathNotInitializable.selector);
        destinationMailbox.process("", message);
        assertFalse(destinationMailbox.delivered(message.id()));
        assertEq(destinationOft.balanceOf(address(this)), 0);
    }

    function testDedicatedLibrariesRejectAnotherRoutesLibrary() public {
        (
            HyperlaneMessageLib otherOriginLib,
            HyperlaneMessageLib otherDestLib
        ) = _libraryPair();
        (
            MessageLibTestOFT otherSource,
            MessageLibTestOFT otherDestination
        ) = _oftPair(otherOriginLib, otherDestLib);
        destinationMailbox.process(
            "",
            _send(otherSource, DESTINATION_EID, 2 ether)
        );
        assertEq(otherDestination.balanceOf(address(this)), 2 ether);

        // Only the sending side changed its enrollment. The receiving side still trusts its own peer.
        otherOriginLib.enrollRemoteRouter(
            DESTINATION,
            address(destinationLib).addressToBytes32()
        );
        bytes memory message = _send(otherSource, DESTINATION_EID, 1 ether);
        vm.expectRevert("Enrolled router does not match sender");
        destinationMailbox.process("", message);
        assertFalse(destinationMailbox.delivered(message.id()));
        assertEq(destinationOft.balanceOf(address(this)), 0);
        assertEq(otherDestination.balanceOf(address(this)), 2 ether);
    }

    function testDefaultIsmFailureAndReplacement() public {
        bytes memory message = _send(originOft, DESTINATION_EID, 1 ether);
        ism.setVerify(false);
        vm.expectRevert("Mailbox: ISM verification failed");
        destinationMailbox.process("", message);
        assertFalse(destinationMailbox.delivered(message.id()));
        destinationMailbox.setDefaultIsm(address(new TestIsm()));
        destinationMailbox.process("", message);
        assertEq(destinationOft.balanceOf(address(this)), 1 ether);
    }

    function testReceiveFailureRollsBackVerificationAndCanRetry() public {
        bytes memory message = _send(originOft, DESTINATION_EID, 1 ether);
        destinationOft.setFailReceive(true);
        vm.expectRevert("OFT receive failed");
        destinationMailbox.process("", message);
        assertFalse(destinationMailbox.delivered(message.id()));
        assertEq(
            destinationEndpoint.inboundPayloadHash(
                address(destinationOft),
                ORIGIN_EID,
                address(originOft).addressToBytes32(),
                1
            ),
            bytes32(0)
        );
        destinationOft.setFailReceive(false);
        destinationMailbox.process("", message);
        assertEq(destinationOft.balanceOf(address(this)), 1 ether);
        vm.expectRevert("Mailbox: already delivered");
        destinationMailbox.process("", message);
    }

    function testNonceGapRetriesAfterEarlierMessage() public {
        bytes memory first = _send(originOft, DESTINATION_EID, 1 ether);
        bytes memory second = _send(originOft, DESTINATION_EID, 2 ether);
        vm.expectRevert();
        destinationMailbox.process("", second);
        assertFalse(destinationMailbox.delivered(second.id()));
        destinationMailbox.process("", first);
        destinationMailbox.process("", second);
        assertEq(destinationOft.balanceOf(address(this)), 3 ether);
    }

    function testOnlySelectedReceiveLibraryCanVerify() public {
        bytes memory message = _send(originOft, DESTINATION_EID, 1 ether);
        destinationEndpoint.setReceiveLibrary(
            address(destinationOft),
            ORIGIN_EID,
            destinationEndpoint.blockedLibrary(),
            0
        );
        vm.expectRevert(Errors.LZ_InvalidReceiveLibrary.selector);
        destinationMailbox.process("", message);
    }

    function testOftPeerChecksArePreserved() public {
        bytes memory message = _send(originOft, DESTINATION_EID, 1 ether);
        destinationOft.setPeer(ORIGIN_EID, address(0x1234).addressToBytes32());
        vm.expectRevert(Errors.LZ_PathNotInitializable.selector);
        destinationMailbox.process("", message);
    }

    function testCannotForgePacketThroughPublicMailbox() public {
        bytes memory legit = _send(originOft, DESTINATION_EID, 1 ether);
        bytes memory forged = destinationMailbox.buildInboundMessage(
            ORIGIN,
            address(destinationLib).addressToBytes32(),
            address(this).addressToBytes32(),
            this.messageBody(legit)
        );
        vm.expectRevert("Enrolled router does not match sender");
        destinationMailbox.process("", forged);
    }

    function testWrongHyperlaneOriginRejected() public {
        bytes memory legit = _send(originOft, DESTINATION_EID, 1 ether);
        bytes memory forged = destinationMailbox.buildInboundMessage(
            9999,
            address(destinationLib).addressToBytes32(),
            address(originLib).addressToBytes32(),
            this.messageBody(legit)
        );
        vm.expectRevert("No router enrolled for domain: 9999");
        destinationMailbox.process("", forged);
    }

    function testOnlyMailboxCanHandle() public {
        bytes memory message = _send(originOft, DESTINATION_EID, 1 ether);
        bytes memory body = this.messageBody(message);
        vm.expectRevert("MailboxClient: sender not mailbox");
        destinationLib.handle(
            ORIGIN,
            address(originLib).addressToBytes32(),
            body
        );
    }

    function testOnlyEndpointCanSend() public {
        Packet memory packet;
        vm.expectRevert(MessageLibBase.LZ_MessageLib_OnlyEndpoint.selector);
        originLib.send(packet, _options(), false);
    }

    function testPacketCannotBeReplayedWithAnotherHyperlaneId() public {
        bytes memory message = _send(originOft, DESTINATION_EID, 1 ether);
        destinationMailbox.process("", message);
        bytes memory replay = Message.formatMessageMemory(
            originMailbox.VERSION(),
            999,
            ORIGIN,
            address(originLib).addressToBytes32(),
            DESTINATION,
            address(destinationLib).addressToBytes32(),
            this.messageBody(message)
        );
        vm.expectRevert(Errors.LZ_PathNotVerifiable.selector);
        destinationMailbox.process("", replay);
        assertEq(destinationOft.balanceOf(address(this)), 1 ether);
    }

    function testPacketRouteAndEncodingValidation() public {
        Packet memory packet = Packet(
            1,
            ORIGIN_EID,
            address(originOft),
            DESTINATION_EID + 1,
            address(destinationOft).addressToBytes32(),
            bytes32(uint256(1)),
            ""
        );
        bytes memory encoded = PacketV1Codec.encode(packet);
        vm.prank(address(destinationMailbox));
        vm.expectRevert("Invalid destination EID");
        destinationLib.handle(
            ORIGIN,
            address(originLib).addressToBytes32(),
            encoded
        );

        packet.dstEid = DESTINATION_EID;
        packet.receiver = bytes32(
            (uint256(1) << 160) | uint160(address(destinationOft))
        );
        encoded = PacketV1Codec.encode(packet);
        vm.prank(address(destinationMailbox));
        vm.expectRevert("TypeCasts: bytes32ToAddress overflow");
        destinationLib.handle(
            ORIGIN,
            address(originLib).addressToBytes32(),
            encoded
        );

        encoded[0] = 0x02;
        vm.prank(address(destinationMailbox));
        vm.expectRevert("Invalid packet");
        destinationLib.handle(
            ORIGIN,
            address(originLib).addressToBytes32(),
            encoded
        );
        vm.prank(address(destinationMailbox));
        vm.expectRevert("Invalid packet");
        destinationLib.handle(
            ORIGIN,
            address(originLib).addressToBytes32(),
            hex"01"
        );
    }

    function testEndpointUnderpaymentRollsBackDispatchAndFloat() public {
        SendParam memory params = _params(DESTINATION_EID, 1 ether, _options());
        MessagingFee memory fee = originOft.quoteSend(params, false);
        // The OFT accepts the supplied fee, but the Endpoint checks the library's
        // actual fee only after dispatch. Every preceding effect must roll back.
        fee.nativeFee -= 1;
        vm.expectRevert();
        originOft.send{value: fee.nativeFee}(params, fee, address(this));
        assertEq(originMailbox.nonce(), 0);
        assertEq(originMerkle.count(), 0);
        assertEq(address(originIgp).balance, 0);
        assertEq(address(originLib).balance, 1 ether);
        assertEq(originOft.balanceOf(address(this)), 100 ether);
    }

    function testChangedDefaultHookIsUsedWithoutLibraryConfiguration() public {
        TestPostDispatchHook replacement = new TestPostDispatchHook();
        replacement.setFee(12345);
        originMailbox.setDefaultHook(address(replacement));
        MessagingFee memory fee = originOft.quoteSend(
            _params(DESTINATION_EID, 1 ether, _options()),
            false
        );
        assertEq(fee.nativeFee, 12345 + REQUIRED_FEE);
        bytes memory message = _send(originOft, DESTINATION_EID, 1 ether);
        assertTrue(replacement.messageDispatched(message.id()));
        assertEq(originMerkle.count(), 0);
    }

    function testFuzzRoundTrip(uint64 _amount) public {
        uint256 amount = bound(uint256(_amount), 1, 100_000_000) * 1e12;
        bytes memory message = _send(originOft, DESTINATION_EID, amount);
        destinationMailbox.process("", message);
        assertEq(
            originOft.balanceOf(address(this)) +
                destinationOft.balanceOf(address(this)),
            100 ether
        );
        assertEq(destinationOft.balanceOf(address(this)), amount);
    }

    function testMessageLibInterfaceDiscovery() public view {
        assertTrue(originLib.supportsInterface(type(ISendLib).interfaceId));
        assertTrue(originLib.supportsInterface(type(IMessageLib).interfaceId));
        assertTrue(originLib.supportsInterface(type(IERC165).interfaceId));
        assertFalse(originLib.supportsInterface(0xffffffff));
    }

    function testUnsupportedLayerZeroOperations() public {
        vm.expectRevert(Errors.LZ_NotImplemented.selector);
        originLib.getConfig(DESTINATION_EID, address(originOft), 1);
        vm.expectRevert(Errors.LZ_NotImplemented.selector);
        originLib.setConfig(address(originOft), new SetConfigParam[](0));
        vm.expectRevert(Errors.LZ_NotImplemented.selector);
        originLib.setTreasury(address(this));
        vm.expectRevert(Errors.LZ_NotImplemented.selector);
        originLib.withdrawLzTokenFee(address(0), address(this), 1);
    }

    function testWithdrawNativeFloat() public {
        address recipient = makeAddr("recipient");
        vm.expectRevert(Transfer.Transfer_ToAddressIsZero.selector);
        originLib.withdrawFee(address(0), 1 ether);
        originLib.withdrawFee(recipient, 1 ether);
        assertEq(recipient.balance, 1 ether);
        assertEq(address(originLib).balance, 0);
    }

    function testOnlyOwnerCanConfigureOrWithdraw() public {
        vm.startPrank(address(0xBAD));
        vm.expectRevert("Ownable: caller is not the owner");
        originLib.enrollRemoteRouter(
            DESTINATION,
            DESTINATION_EID,
            address(this).addressToBytes32()
        );
        vm.expectRevert("Ownable: caller is not the owner");
        originLib.withdrawFee(address(this), 1);
        vm.stopPrank();
    }

    function testMissingFloatRevertsEntireSend() public {
        SendParam memory params = _params(DESTINATION_EID, 1 ether, _options());
        MessagingFee memory fee = originOft.quoteSend(params, false);
        vm.deal(address(originLib), 0);
        vm.expectRevert("Insufficient fee float");
        originOft.send{value: fee.nativeFee}(params, fee, address(this));
        assertEq(originOft.balanceOf(address(this)), 100 ether);
        assertEq(originMailbox.nonce(), 0);
        assertEq(originMerkle.count(), 0);
    }

    function testDisabledRouteCannotSendOrReceive() public {
        bytes memory message = _send(originOft, DESTINATION_EID, 1 ether);
        originLib.unenrollRemoteRouter(DESTINATION);
        assertFalse(originLib.isSupportedEid(DESTINATION_EID));
        vm.expectRevert("Unknown destination EID");
        originOft.quoteSend(
            _params(DESTINATION_EID, 1 ether, _options()),
            false
        );
        destinationLib.unenrollRemoteRouter(ORIGIN);
        vm.expectRevert("No router enrolled for domain: 1000");
        destinationMailbox.process("", message);
    }

    function testEnrollmentPreservesFullPeerAndClearsReplacedEid() public {
        bytes32 peer = keccak256("32-byte library identifier");
        uint32 newEid = DESTINATION_EID + 1;
        originLib.enrollRemoteRouter(DESTINATION, newEid, peer);

        assertEq(originLib.routers(DESTINATION), peer);
        assertEq(originLib.domains().length, 1);
        assertEq(originLib.remoteEid(DESTINATION), newEid);
        assertFalse(originLib.isSupportedEid(DESTINATION_EID));

        uint32[] memory domains = originLib.domains();
        originLib.unenrollRemoteRouters(domains);
        assertEq(originLib.domains().length, 0);
        assertFalse(originLib.isSupportedEid(newEid));
        assertEq(originLib.remoteEid(DESTINATION), 0);
    }

    function testEnrollmentRequiresUniqueEidAndNonzeroPeer() public {
        bytes32 peer = address(destinationLib).addressToBytes32();
        vm.expectRevert("Enroll with EID first");
        originLib.enrollRemoteRouter(DESTINATION + 1, peer);

        vm.expectRevert(
            abi.encodeWithSignature(
                "ReverseKeyAssignedToAnotherKey(uint32,uint32)",
                DESTINATION_EID,
                DESTINATION
            )
        );
        originLib.enrollRemoteRouter(DESTINATION + 1, DESTINATION_EID, peer);
        vm.expectRevert("Invalid remote library");
        originLib.enrollRemoteRouter(
            DESTINATION,
            DESTINATION_EID + 1,
            bytes32(0)
        );
        assertEq(originLib.remoteEid(DESTINATION), DESTINATION_EID);
    }

    function testRouteToFullWidthRemoteLibraryAndOapp() public {
        bytes32 remoteLibrary = keccak256("remote library");
        bytes32 remoteOapp = keccak256("remote OApp");
        originLib.enrollRemoteRouter(DESTINATION, remoteLibrary);
        originOft.setPeer(DESTINATION_EID, remoteOapp);

        bytes memory message = _send(originOft, DESTINATION_EID, 1 ether);
        this.checkRemoteRecipients(message, remoteLibrary, remoteOapp);
    }

    function checkRemoteRecipients(
        bytes calldata message,
        bytes32 remoteLibrary,
        bytes32 remoteOapp
    ) external pure {
        assertEq(message.recipient(), remoteLibrary);
        assertEq(PacketV1Codec.receiver(message.body()), remoteOapp);
    }

    function testMailboxDefaultsCannotBeOverridden() public {
        vm.expectRevert("Mailbox defaults only");
        originLib.setHook(address(originMerkle));
        vm.expectRevert("Mailbox defaults only");
        destinationLib.setInterchainSecurityModule(address(ism));
    }

    function testDuplicateReceiveGasOptionsAreSummed() public {
        bytes memory options = _options().addExecutorLzReceiveOption(50_000, 0);
        MessagingFee memory fee = originOft.quoteSend(
            _params(DESTINATION_EID, 1 ether, options),
            false
        );
        assertEq(
            fee.nativeFee,
            (RECEIVE_GAS + 50_000 + RECEIVE_OVERHEAD + IGP_OVERHEAD) *
                1 gwei +
                REQUIRED_FEE
        );
    }

    function testUnsupportedOptionsRevert() public {
        bytes[] memory options = new bytes[](5);
        options[0] = _options().addExecutorNativeDropOption(
            1,
            address(this).addressToBytes32()
        );
        options[1] = _options().addExecutorLzComposeOption(0, 100_000, 0);
        options[2] = _options().addExecutorOrderedExecutionOption();
        options[3] = OptionsBuilder.newOptions().addExecutorLzReceiveOption(
            RECEIVE_GAS,
            1
        );
        options[4] = hex"0003";
        for (uint256 i = 0; i < options.length; ++i) {
            vm.expectRevert();
            originOft.quoteSend(
                _params(DESTINATION_EID, 1 ether, options[i]),
                false
            );
        }
    }

    function testMalformedOptionsRevert() public {
        bytes[] memory options = new bytes[](5);
        options[0] = hex"";
        options[1] = hex"000301000001";
        options[2] = hex"000301ffff01";
        options[3] = hex"000302000101";
        options[4] = hex"000301001101";
        for (uint256 i = 0; i < options.length; ++i) {
            vm.expectRevert();
            originOft.quoteSend(
                _params(DESTINATION_EID, 1 ether, options[i]),
                false
            );
        }
    }

    function messageBody(
        bytes calldata _message
    ) external pure returns (bytes memory) {
        return _message.body();
    }

    function testLzTokenFeesRejected() public {
        originEndpoint.setLzToken(address(0x1234));
        vm.expectRevert("Native fees only");
        originOft.quoteSend(
            _params(DESTINATION_EID, 1 ether, _options()),
            true
        );
    }
}
