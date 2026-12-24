// SPDX-License-Identifier: MIT OR Apache-2.0
pragma solidity ^0.8.24;

import {Test, Vm} from "forge-std/Test.sol";
import {ERC1967Proxy} from "@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol";
import {EndpointV2} from "@layerzerolabs/lz-evm-protocol-v2/contracts/EndpointV2.sol";
import {EndpointV2Alt} from "@layerzerolabs/lz-evm-protocol-v2/contracts/EndpointV2Alt.sol";
import {ILayerZeroEndpointV2, Origin} from "@layerzerolabs/lz-evm-protocol-v2/contracts/interfaces/ILayerZeroEndpointV2.sol";
import {Errors} from "@layerzerolabs/lz-evm-protocol-v2/contracts/libs/Errors.sol";
import {PacketV1Codec} from "@layerzerolabs/lz-evm-protocol-v2/contracts/messagelib/libs/PacketV1Codec.sol";
import {SendLibBase, ExecutorConfig, SetDefaultExecutorConfigParam} from "@layerzerolabs/lz-evm-messagelib-v2/contracts/SendLibBase.sol";
import {UlnConfig, SetDefaultUlnConfigParam} from "@layerzerolabs/lz-evm-messagelib-v2/contracts/uln/UlnBase.sol";
import {ReceiveUlnBase} from "@layerzerolabs/lz-evm-messagelib-v2/contracts/uln/ReceiveUlnBase.sol";
import {SendUln302} from "@layerzerolabs/lz-evm-messagelib-v2/contracts/uln/uln302/SendUln302.sol";
import {ReceiveUln302} from "@layerzerolabs/lz-evm-messagelib-v2/contracts/uln/uln302/ReceiveUln302.sol";
import {OptionsBuilder} from "@layerzerolabs/oapp-evm/contracts/oapp/libs/OptionsBuilder.sol";
import {OFT} from "@layerzerolabs/oapp-evm/contracts/oft/OFT.sol";
import {MessagingFee, SendParam} from "@layerzerolabs/oapp-evm/contracts/oft/interfaces/IOFT.sol";

import {Mailbox} from "contracts/Mailbox.sol";
import {IMailbox} from "contracts/interfaces/IMailbox.sol";
import {ReverseMappingLib} from "contracts/libs/ReverseMapping.sol";
import {TypeCasts} from "contracts/libs/TypeCasts.sol";
import {HyperlaneUln302Worker} from "contracts/middleware/layerzero/HyperlaneUln302Worker.sol";
import {LayerZeroPayloadIsm} from "contracts/middleware/layerzero/LayerZeroPayloadIsm.sol";
import {TestInterchainGasPaymaster} from "contracts/test/TestInterchainGasPaymaster.sol";
import {TestIsm} from "contracts/test/TestIsm.sol";
import {TestPostDispatchHook} from "contracts/test/TestPostDispatchHook.sol";
import {MetadataValueHook} from "../hooks/LayerZeroV2HookIsm.t.sol";

contract WorkerOFT is OFT {
    constructor(address endpoint) OFT("Token", "T", endpoint, msg.sender) {
        _mint(msg.sender, 1 ether);
    }
}

contract HyperlaneUln302WorkerTest is Test {
    using OptionsBuilder for bytes;
    using TypeCasts for address;

    uint32 constant SRC_EID = 30101;
    uint32 constant DST_EID = 30184;
    address constant RECIPIENT = address(0xBEEF);
    address constant DROP_RECIPIENT = address(0xCAFE);
    uint128 constant DROP = 0.001 ether;

    struct Side {
        EndpointV2 endpoint;
        WorkerOFT oft;
        Mailbox mailbox;
        HyperlaneUln302Worker worker;
    }

    struct Jobs {
        bytes verify;
        bytes execute;
        bytes header;
        bytes payload;
    }

    Side src;
    Side dst;
    SendUln302 sendLib;
    ReceiveUln302 receiveLib;
    TestIsm ism = new TestIsm();
    TestInterchainGasPaymaster igp = new TestInterchainGasPaymaster();

    function setUp() public {
        src = _deploy(1, SRC_EID);
        dst = _deploy(8453, DST_EID);
        _enroll(src, dst);
        _enroll(dst, src);
        vm.deal(address(src.worker), 1 ether);

        sendLib = new SendUln302(address(src.endpoint), 100_000, 0);
        receiveLib = new ReceiveUln302(address(dst.endpoint));
        _setDvns(address(src.worker), address(dst.worker));
        _setExecutor(address(src.worker));
        src.endpoint.registerLibrary(address(sendLib));
        src.endpoint.setDefaultSendLibrary(DST_EID, address(sendLib));
        dst.endpoint.registerLibrary(address(receiveLib));
        dst.endpoint.setDefaultReceiveLibrary(SRC_EID, address(receiveLib), 0);
    }

    function _deploy(
        uint32 domain,
        uint32 eid
    ) internal returns (Side memory side) {
        side.endpoint = new EndpointV2(eid, address(this));
        side.oft = new WorkerOFT(address(side.endpoint));
        side.mailbox = new Mailbox(domain);
        side.mailbox.initialize(
            address(this),
            address(ism),
            address(igp),
            address(new TestPostDispatchHook())
        );

        string[] memory urls = new string[](1);
        urls[0] = "https://example.test";
        HyperlaneUln302Worker implementation = new HyperlaneUln302Worker(
            address(side.mailbox)
        );
        bytes memory init = abi.encodeCall(
            HyperlaneUln302Worker.initialize,
            (
                address(this),
                side.oft,
                new LayerZeroPayloadIsm(urls),
                address(0),
                address(0)
            )
        );
        side.worker = HyperlaneUln302Worker(
            payable(address(new ERC1967Proxy(address(implementation), init)))
        );
    }

    function _enroll(Side memory local, Side memory remote) internal {
        uint32[] memory domains = new uint32[](1);
        uint32[] memory eids = new uint32[](1);
        domains[0] = remote.mailbox.localDomain();
        eids[0] = remote.endpoint.eid();
        local.oft.setPeer(eids[0], address(remote.oft).addressToBytes32());
        local.worker.enrollRemoteRouter(
            domains[0],
            address(remote.worker).addressToBytes32()
        );
        local.worker.enrollRemoteEids(domains, eids);
    }

    function _setDvns(address sender, address receiver) internal {
        address[] memory dvns = new address[](1);
        dvns[0] = sender;
        SetDefaultUlnConfigParam[]
            memory configs = new SetDefaultUlnConfigParam[](1);
        configs[0] = SetDefaultUlnConfigParam(
            DST_EID,
            UlnConfig(1, 1, 0, 0, dvns, new address[](0))
        );
        sendLib.setDefaultUlnConfigs(configs);
        configs[0].eid = SRC_EID;
        configs[0].config.requiredDVNs[0] = receiver;
        receiveLib.setDefaultUlnConfigs(configs);
    }

    function _setExecutor(address executor) internal {
        SetDefaultExecutorConfigParam[]
            memory configs = new SetDefaultExecutorConfigParam[](1);
        configs[0] = SetDefaultExecutorConfigParam(
            DST_EID,
            ExecutorConfig(10_000, executor)
        );
        sendLib.setDefaultExecutorConfigs(configs);
    }

    function _params(uint128 drop) internal pure returns (SendParam memory) {
        bytes memory options = OptionsBuilder
            .newOptions()
            .addExecutorLzReceiveOption(300_000, 0);
        if (drop != 0) {
            options = options.addExecutorNativeDropOption(
                drop,
                DROP_RECIPIENT.addressToBytes32()
            );
        }
        return
            SendParam(
                DST_EID,
                RECIPIENT.addressToBytes32(),
                1 ether,
                1 ether,
                options,
                "",
                ""
            );
    }

    // Read the same dispatches and PacketSent payload that the relayer and lookup service see.
    function _send(uint128 drop) internal returns (Jobs memory jobs) {
        SendParam memory params = _params(drop);
        MessagingFee memory fee = src.oft.quoteSend(params, false);
        vm.recordLogs();
        src.oft.send{value: fee.nativeFee}(params, fee, payable(address(this)));
        Vm.Log[] memory logs = vm.getRecordedLogs();
        for (uint256 i; i < logs.length; ++i) {
            Vm.Log memory entry = logs[i];
            if (entry.topics[0] == IMailbox.Dispatch.selector) {
                bytes memory message = abi.decode(entry.data, (bytes));
                address module = address(dst.worker.route(message));
                if (module == address(ism)) {
                    jobs.verify = message;
                } else {
                    assertEq(module, address(dst.worker.payloadIsm()));
                    jobs.execute = message;
                }
            } else if (
                entry.topics[0] == ILayerZeroEndpointV2.PacketSent.selector
            ) {
                (bytes memory packet, , ) = abi.decode(
                    entry.data,
                    (bytes, bytes, address)
                );
                (jobs.header, jobs.payload) = this.splitPacket(packet);
            }
        }
        assertEq(src.oft.balanceOf(address(this)), 0);
        assertGt(address(igp).balance, 0);
        assertEq(address(igp).balance + drop, fee.nativeFee);
    }

    function splitPacket(
        bytes calldata packet
    ) external pure returns (bytes memory, bytes memory) {
        return (PacketV1Codec.header(packet), PacketV1Codec.payload(packet));
    }

    function test_rejectsErc20FeeEndpoint() public {
        address token = address(src.oft);
        EndpointV2Alt endpoint = new EndpointV2Alt(
            SRC_EID,
            address(this),
            token
        );
        WorkerOFT oft = new WorkerOFT(address(endpoint));
        HyperlaneUln302Worker implementation = new HyperlaneUln302Worker(
            address(src.mailbox)
        );
        bytes memory init = abi.encodeCall(
            HyperlaneUln302Worker.initialize,
            (
                address(this),
                oft,
                src.worker.payloadIsm(),
                address(0),
                address(0)
            )
        );
        vm.expectRevert(
            abi.encodeWithSelector(
                HyperlaneUln302Worker.UnsupportedNativeTokenEndpoint.selector,
                token
            )
        );
        new ERC1967Proxy(address(implementation), init);
    }

    function test_unenrollRouterReleasesEid() public {
        uint32 domain = dst.mailbox.localDomain();
        uint32[] memory domains = new uint32[](1);
        uint32[] memory eids = new uint32[](1);
        domains[0] = 10;
        eids[0] = DST_EID;
        bytes32 router = address(dst.worker).addressToBytes32();
        src.worker.enrollRemoteRouter(domains[0], router);
        vm.expectRevert(
            abi.encodeWithSelector(
                ReverseMappingLib.ReverseKeyAssignedToAnotherKey.selector,
                DST_EID,
                domain
            )
        );
        src.worker.enrollRemoteEids(domains, eids);

        vm.expectEmit(address(src.worker));
        emit HyperlaneUln302Worker.DestinationRemoved(domain, DST_EID);
        src.worker.unenrollRemoteRouter(domain);
        assertEq(src.worker.domainToEid(domain), 0);
        assertEq(src.worker.eidToDomain(DST_EID), 0);

        src.worker.enrollRemoteRouter(domain, router);
        vm.expectRevert(
            abi.encodeWithSelector(
                HyperlaneUln302Worker.UnknownEid.selector,
                DST_EID
            )
        );
        src.oft.quoteSend(_params(0), false);
        src.worker.enrollRemoteEids(domains, eids);
        assertEq(src.worker.eidToDomain(DST_EID), domains[0]);
    }

    function test_eidReplacementRequiresExplicitRemoval() public {
        uint32[] memory domains = src.worker.domains();
        uint32[] memory eids = new uint32[](1);
        eids[0] = DST_EID + 1;
        vm.expectRevert(
            abi.encodeWithSelector(
                HyperlaneUln302Worker.ConflictingEid.selector,
                domains[0],
                eids[0]
            )
        );
        src.worker.enrollRemoteEids(domains, eids);
        src.worker.unenrollRemoteEids(domains);
        src.worker.enrollRemoteEids(domains, eids);
        assertEq(src.worker.domainToEid(domains[0]), eids[0]);
        assertEq(src.worker.eidToDomain(DST_EID), 0);
    }

    function test_plainTransfer() public {
        Jobs memory jobs = _send(0);
        assertEq(jobs.execute.length, 77 + 126); // Hyperlane header + EXECUTE body
        assertEq(src.mailbox.nonce(), 2);
        dst.mailbox.process("", jobs.verify);
        dst.mailbox.process(jobs.payload, jobs.execute);
        assertEq(dst.oft.balanceOf(RECIPIENT), 1 ether);
    }

    function test_firstJobRequiresPrefunding() public {
        address executor = makeAddr("executor");
        vm.mockCall(executor, "", abi.encode(0));
        _setExecutor(executor);
        vm.deal(address(src.worker), 0);
        SendParam memory params = _params(0);
        MessagingFee memory fee = src.oft.quoteSend(params, false);
        vm.expectRevert(
            abi.encodeWithSelector(
                SendLibBase.LZ_MessageLib_InvalidAmount.selector,
                fee.nativeFee,
                0
            )
        );
        src.oft.send{value: fee.nativeFee}(params, fee, payable(address(this)));
        assertEq(src.mailbox.nonce(), 0);
        vm.deal(address(src.worker), fee.nativeFee);
        _send(0);
        assertEq(sendLib.fees(address(src.worker)), fee.nativeFee);
    }

    function test_dvnOnlyCommitsWithoutExecuting() public {
        address executor = makeAddr("executor");
        vm.mockCall(executor, "", abi.encode(0));
        _setExecutor(executor);
        Jobs memory jobs = _send(0);
        assertEq(src.mailbox.nonce(), 1);
        dst.mailbox.process("", jobs.verify);
        assertEq(
            dst.endpoint.inboundPayloadHash(
                address(dst.oft),
                SRC_EID,
                address(src.oft).addressToBytes32(),
                1
            ),
            keccak256(jobs.payload)
        );
        assertEq(dst.oft.balanceOf(RECIPIENT), 0);
    }

    function test_executorOnlyRetriesAfterExternalDvnVote() public {
        address dvn = makeAddr("dvn");
        vm.mockCall(dvn, "", abi.encode(0));
        _setDvns(dvn, address(this));
        Jobs memory jobs = _send(0);
        assertEq(src.mailbox.nonce(), 1);
        vm.expectRevert(ReceiveUlnBase.LZ_ULN_Verifying.selector);
        dst.mailbox.process(jobs.payload, jobs.execute);

        receiveLib.verify(jobs.header, keccak256(jobs.payload), 1);
        dst.mailbox.process(jobs.payload, jobs.execute);
        assertEq(dst.oft.balanceOf(RECIPIENT), 1 ether);
    }

    function test_wrongPayloadCanBeRetried() public {
        Jobs memory jobs = _send(0);
        dst.mailbox.process("", jobs.verify);
        bytes memory wrong = bytes.concat(jobs.payload, hex"01");
        vm.expectRevert(
            abi.encodeWithSelector(
                Errors.LZ_PayloadHashNotFound.selector,
                keccak256(jobs.payload),
                keccak256(wrong)
            )
        );
        dst.mailbox.process(wrong, jobs.execute);
        dst.mailbox.process(jobs.payload, jobs.execute);
        assertEq(dst.oft.balanceOf(RECIPIENT), 1 ether);
    }

    function test_disabledDropRejectsQuoteAndSend() public {
        SendParam memory params = _params(DROP);
        vm.expectRevert("Native drops unsupported");
        src.oft.quoteSend(params, false);
        vm.expectRevert("Native drops unsupported");
        src.oft.send{value: 1 ether}(
            params,
            MessagingFee(1 ether, 0),
            payable(address(this))
        );
        assertEq(src.oft.balanceOf(address(this)), 1 ether);
        assertEq(src.mailbox.nonce(), 0);
    }

    function test_underfundedDropRollsBackAndCanBeRetried() public {
        // Stand in for a hook that prices metadata.msgValue.
        MetadataValueHook hook = new MetadataValueHook();
        src.mailbox.setRequiredHook(address(hook));
        Jobs memory jobs = _send(DROP);
        assertEq(hook.receivedValue(), DROP);
        dst.mailbox.process("", jobs.verify);
        vm.expectRevert("Insufficient native drop");
        dst.mailbox.process{value: DROP - 1}(jobs.payload, jobs.execute);
        assertEq(dst.oft.balanceOf(RECIPIENT), 0);
        assertEq(DROP_RECIPIENT.balance, 0);

        dst.mailbox.process{value: DROP}(jobs.payload, jobs.execute);
        assertEq(dst.oft.balanceOf(RECIPIENT), 1 ether);
        assertEq(DROP_RECIPIENT.balance, DROP);
    }

    function deliverPacket(bytes calldata payload) external {
        dst.endpoint.lzReceive(
            Origin(SRC_EID, address(src.oft).addressToBytes32(), 1),
            address(dst.oft),
            bytes32(payload[:32]),
            payload[32:],
            ""
        );
    }

    function test_deliveredPacketPaysDropOnce() public {
        src.mailbox.setRequiredHook(address(new MetadataValueHook()));
        Jobs memory jobs = _send(DROP);
        dst.mailbox.process("", jobs.verify);
        this.deliverPacket(jobs.payload);
        assertEq(dst.oft.balanceOf(RECIPIENT), 1 ether);

        vm.expectRevert("Insufficient native drop");
        dst.mailbox.process(jobs.payload, jobs.execute);
        assertFalse(dst.mailbox.delivered(keccak256(jobs.execute)));

        dst.mailbox.process{value: DROP}(jobs.payload, jobs.execute);
        assertEq(dst.oft.balanceOf(RECIPIENT), 1 ether);
        assertEq(DROP_RECIPIENT.balance, DROP);

        vm.expectRevert("Mailbox: already delivered");
        dst.mailbox.process{value: DROP}(jobs.payload, jobs.execute);
    }

    function test_skippedPacketPaysDrop() public {
        src.mailbox.setRequiredHook(address(new MetadataValueHook()));
        Jobs memory jobs = _send(DROP);
        dst.endpoint.skip(
            address(dst.oft),
            SRC_EID,
            address(src.oft).addressToBytes32(),
            1
        );

        dst.mailbox.process{value: DROP}(jobs.payload, jobs.execute);
        assertEq(dst.oft.balanceOf(RECIPIENT), 0);
        assertEq(DROP_RECIPIENT.balance, DROP);
        assertTrue(dst.mailbox.delivered(keccak256(jobs.execute)));
    }

    function test_skippedPacketWithoutDropCanBeMarkedDelivered() public {
        Jobs memory jobs = _send(0);
        dst.endpoint.skip(
            address(dst.oft),
            SRC_EID,
            address(src.oft).addressToBytes32(),
            1
        );
        dst.mailbox.process(jobs.payload, jobs.execute);
        assertTrue(dst.mailbox.delivered(keccak256(jobs.execute)));
        assertEq(dst.oft.balanceOf(RECIPIENT), 0);
    }

    function test_onlySendLibraryCanAssign() public {
        vm.expectRevert(HyperlaneUln302Worker.OnlySendLib.selector);
        src.worker.assignJob(DST_EID, address(src.oft), 0, "");
    }

    function test_executionRequiresMailboxAndPayloadIsm() public {
        Jobs memory jobs = _send(0);
        dst.mailbox.process("", jobs.verify);
        LayerZeroPayloadIsm payloadIsm = dst.worker.payloadIsm();
        vm.expectRevert("MailboxClient: sender not mailbox");
        dst.worker.verify(jobs.payload, jobs.execute);
        vm.expectRevert("LayerZeroPayloadIsm: only recipient");
        payloadIsm.verify(jobs.payload, jobs.execute);
        vm.expectRevert("Only payload ISM");
        dst.worker.execute(jobs.payload, jobs.execute);
    }

    function test_verificationIsmOverride() public {
        Jobs memory jobs = _send(0);
        ism.setVerify(false);
        vm.expectRevert("Mailbox: ISM verification failed");
        dst.mailbox.process("", jobs.verify);

        dst.worker.setInterchainSecurityModule(address(new TestIsm()));
        dst.mailbox.process("", jobs.verify);
        dst.mailbox.process(jobs.payload, jobs.execute);
        assertEq(dst.oft.balanceOf(RECIPIENT), 1 ether);
    }

    function test_onlyEnrolledWorkerCanDeliver() public {
        Jobs memory jobs = _send(0);
        dst.worker.enrollRemoteRouter(
            src.mailbox.localDomain(),
            address(this).addressToBytes32()
        );
        vm.expectRevert("Enrolled router does not match sender");
        dst.mailbox.process("", jobs.verify);
    }
}
