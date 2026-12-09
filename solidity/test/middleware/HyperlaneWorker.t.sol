// SPDX-License-Identifier: MIT OR Apache-2.0
pragma solidity ^0.8.20;

import {Test, Vm} from "forge-std/Test.sol";
import {SendUln302} from "@layerzerolabs/lz-evm-messagelib-v2/contracts/uln/uln302/SendUln302.sol";
import {ReceiveUln302} from "@layerzerolabs/lz-evm-messagelib-v2/contracts/uln/uln302/ReceiveUln302.sol";
import {IReceiveUlnE2} from "@layerzerolabs/lz-evm-messagelib-v2/contracts/uln/interfaces/IReceiveUlnE2.sol";
import {SetDefaultUlnConfigParam, UlnConfig} from "@layerzerolabs/lz-evm-messagelib-v2/contracts/uln/UlnBase.sol";
import {ExecutorConfig} from "@layerzerolabs/lz-evm-messagelib-v2/contracts/SendLibBase.sol";
import {EndpointV2} from "@layerzerolabs/lz-evm-protocol-v2/contracts/EndpointV2.sol";
import {SetConfigParam} from "@layerzerolabs/lz-evm-protocol-v2/contracts/interfaces/IMessageLibManager.sol";
import {MessagingFee, Origin} from "@layerzerolabs/lz-evm-protocol-v2/contracts/interfaces/ILayerZeroEndpointV2.sol";
import {OFT} from "@layerzerolabs/oapp-evm/contracts/oft/OFT.sol";
import {SendParam} from "@layerzerolabs/oapp-evm/contracts/oft/interfaces/IOFT.sol";
import {OptionsBuilder} from "@layerzerolabs/oapp-evm/contracts/oapp/libs/OptionsBuilder.sol";
import {HyperlaneWorker} from "contracts/middleware/layerzero/HyperlaneWorker.sol";
import {DefaultIsm} from "contracts/isms/routing/DefaultIsm.sol";
import {TestMailbox} from "contracts/test/TestMailbox.sol";
import {TestPostDispatchHook} from "contracts/test/TestPostDispatchHook.sol";
import {StaticAggregationIsmFactory} from "contracts/isms/aggregation/StaticAggregationIsmFactory.sol";
import {IAggregationIsm} from "contracts/interfaces/isms/IAggregationIsm.sol";
import {Message} from "contracts/libs/Message.sol";
import {LayerZeroConfigTypeLib} from "contracts/hooks/layerzero/libs/LayerZeroConfigType.sol";
import {TypeCasts} from "contracts/libs/TypeCasts.sol";
import {ICcipReadIsm} from "contracts/interfaces/isms/ICcipReadIsm.sol";
import {StaticMessageIdMultisigIsmFactory} from "contracts/isms/multisig/StaticMultisigIsm.sol";
import {CheckpointLib} from "contracts/libs/CheckpointLib.sol";

contract WorkerTestOFT is OFT {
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

contract HyperlaneWorkerTest is Test {
    using TypeCasts for address;
    using OptionsBuilder for bytes;
    uint256 constant KEY = 0x1234;
    uint256 constant FEE = 42;
    struct TestChain {
        TestMailbox mailbox;
        EndpointV2 endpoint;
        HyperlaneWorker worker;
        SendUln302 sendUln;
        ReceiveUln302 receiveUln;
    }
    TestChain a;
    TestChain b;
    WorkerTestOFT alice;
    WorkerTestOFT bob;
    address ism;
    receive() external payable {}

    function setUp() external {
        ism = _validatorIsm(KEY);
        a = _chain(1, 101, 202);
        b = _chain(2, 202, 101);
        a.worker.enrollRemoteRouter(
            2,
            202,
            address(b.worker).addressToBytes32()
        );
        b.worker.enrollRemoteRouter(
            1,
            101,
            address(a.worker).addressToBytes32()
        );
        (alice, bob) = _pair();
    }

    function _validatorIsm(uint256 key) private returns (address) {
        address[] memory validators = new address[](1);
        validators[0] = vm.addr(key);
        return new StaticMessageIdMultisigIsmFactory().deploy(validators, 1);
    }

    function _chain(
        uint32 domain,
        uint32 eid,
        uint32 remote
    ) private returns (TestChain memory c) {
        c.mailbox = new TestMailbox(domain);
        c.mailbox.setDefaultIsm(ism);
        TestPostDispatchHook hook = new TestPostDispatchHook();
        hook.setFee(FEE);
        c.mailbox.setDefaultHook(address(hook));
        c.mailbox.setRequiredHook(address(new TestPostDispatchHook()));
        c.endpoint = new EndpointV2(eid, address(this));
        c.sendUln = new SendUln302(address(c.endpoint), 100000, 1 ether);
        c.receiveUln = new ReceiveUln302(address(c.endpoint));
        c.endpoint.registerLibrary(address(c.sendUln));
        c.endpoint.registerLibrary(address(c.receiveUln));
        SetDefaultUlnConfigParam[]
            memory configs = new SetDefaultUlnConfigParam[](1);
        configs[0] = SetDefaultUlnConfigParam(remote, _config(address(1), 15));
        c.sendUln.setDefaultUlnConfigs(configs);
        c.receiveUln.setDefaultUlnConfigs(configs);
        c.endpoint.setDefaultSendLibrary(remote, address(c.sendUln));
        c.endpoint.setDefaultReceiveLibrary(remote, address(c.receiveUln), 0);
        string[] memory urls = new string[](1);
        urls[0] = "https://gateway.example/{data}";
        c.worker = new HyperlaneWorker(
            address(c.mailbox),
            HyperlaneWorker.Libraries(
                c.endpoint,
                c.sendUln,
                IReceiveUlnE2(address(c.receiveUln)),
                new StaticAggregationIsmFactory()
            ),
            address(this),
            250000,
            urls
        );
        vm.deal(address(c.worker), FEE);
    }

    function _config(
        address dvn,
        uint64 confirmations
    ) private pure returns (UlnConfig memory cfg) {
        cfg.requiredDVNs = new address[](1);
        cfg.requiredDVNs[0] = dvn;
        cfg.requiredDVNCount = 1;
        cfg.confirmations = confirmations;
    }

    function _oft(
        TestChain storage c,
        uint32 remote
    ) private returns (WorkerTestOFT oft) {
        oft = new WorkerTestOFT(address(c.endpoint));
        SetConfigParam[] memory configs = new SetConfigParam[](1);
        configs[0] = SetConfigParam(
            remote,
            LayerZeroConfigTypeLib.ULN,
            abi.encode(_config(address(c.worker), type(uint64).max))
        );
        c.endpoint.setConfig(address(oft), address(c.receiveUln), configs);
        c.endpoint.setConfig(address(oft), address(c.sendUln), configs);
        configs[0] = SetConfigParam(
            remote,
            LayerZeroConfigTypeLib.EXECUTOR,
            abi.encode(ExecutorConfig(4096, address(c.worker)))
        );
        c.endpoint.setConfig(address(oft), address(c.sendUln), configs);
    }

    function _pair() private returns (WorkerTestOFT x, WorkerTestOFT y) {
        x = _oft(a, 202);
        y = _oft(b, 101);
        x.setPeer(202, address(y).addressToBytes32());
        y.setPeer(101, address(x).addressToBytes32());
        x.mint(address(this), 100 ether);
    }

    function _send(
        WorkerTestOFT from,
        uint32 eid
    ) private returns (bytes memory message, bytes memory payload) {
        SendParam memory param = SendParam(
            eid,
            address(this).addressToBytes32(),
            3 ether,
            3 ether,
            OptionsBuilder.newOptions().addExecutorLzReceiveOption(200000, 0),
            "",
            ""
        );
        MessagingFee memory fee = from.quoteSend(param, false);
        assertEq(fee.nativeFee, FEE);
        vm.recordLogs();
        from.send{value: fee.nativeFee}(param, fee, address(this));
        Vm.Log[] memory logs = vm.getRecordedLogs();
        for (uint256 i; i < logs.length; ++i) {
            if (
                logs[i].topics[0] ==
                keccak256("Dispatch(address,uint32,bytes32,bytes)")
            ) message = abi.decode(logs[i].data, (bytes));
            if (
                logs[i].topics[0] ==
                keccak256("PacketSent(bytes,bytes,address)")
            ) {
                (bytes memory packet, , ) = abi.decode(
                    logs[i].data,
                    (bytes, bytes, address)
                );
                payload = this.packetMessage(packet);
            }
        }
        assertGt(message.length, 0);
        assertGt(payload.length, 0);
    }
    function packetMessage(
        bytes calldata packet
    ) external pure returns (bytes memory) {
        return packet[81:];
    }

    function oftBytes(
        bytes calldata payload
    ) external pure returns (bytes memory) {
        return payload[32:];
    }

    function _proof(
        bytes memory message,
        uint32 domain,
        uint256 key
    ) private returns (bytes memory) {
        bytes32 tree = bytes32(uint256(1));
        bytes32 root = keccak256(message);
        bytes32 digest = CheckpointLib.digest(
            domain,
            tree,
            root,
            0,
            keccak256(message)
        );
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, digest);
        return abi.encodePacked(tree, root, uint32(0), r, s, v);
    }

    function _metadata(
        bytes memory proof,
        bytes memory payload
    ) private pure returns (bytes memory) {
        uint32 middle = uint32(16 + proof.length);
        return
            abi.encodePacked(
                uint32(16),
                middle,
                middle,
                middle + uint32(payload.length),
                proof,
                payload
            );
    }

    function _deliver(
        TestChain storage dest,
        uint32 domain,
        WorkerTestOFT from
    ) private {
        (bytes memory m, bytes memory p) = _send(from, dest.endpoint.eid());
        dest.mailbox.process(_metadata(_proof(m, domain, KEY), p), m);
    }

    function testRoundTripAndSecondCustomerWithSameWorkers() external {
        assertFalse(a.endpoint.isRegisteredLibrary(address(a.worker)));
        IAggregationIsm aggregation = IAggregationIsm(
            address(b.mailbox.recipientIsm(address(b.worker)))
        );
        assertEq(aggregation.moduleType(), 2);
        (address[] memory children, uint8 threshold) = aggregation
            .modulesAndThreshold("");
        assertEq(threshold, 2);
        assertEq(children.length, 2);
        DefaultIsm routingIsm = DefaultIsm(children[0]);
        assertEq(address(routingIsm.mailbox()), address(b.mailbox));
        assertEq(address(routingIsm.route("")), ism);
        assertEq(children[1], address(b.worker));
        assertEq(b.worker.moduleType(), 7);
        _deliver(b, 1, alice);
        assertEq(bob.balanceOf(address(this)), 3 ether);
        _deliver(a, 2, bob);
        assertEq(alice.balanceOf(address(this)), 100 ether);
        assertEq(bob.balanceOf(address(this)), 0);
        (WorkerTestOFT x, WorkerTestOFT y) = _pair();
        _deliver(b, 1, x);
        assertEq(y.balanceOf(address(this)), 3 ether);
    }

    function testInFlightMessageUsesRotatedMailboxDefault() external {
        (bytes memory message, bytes memory payload) = _send(alice, 202);
        bytes memory oldMetadata = _metadata(_proof(message, 1, KEY), payload);
        uint256 newKey = 0x5678;
        b.mailbox.setDefaultIsm(_validatorIsm(newKey));

        vm.expectRevert();
        b.mailbox.process(oldMetadata, message);
        assertFalse(b.mailbox.delivered(keccak256(message)));

        b.mailbox.process(
            _metadata(_proof(message, 1, newKey), payload),
            message
        );
        assertEq(bob.balanceOf(address(this)), 3 ether);
    }

    function testBothChecksRequiredAndDeliveryIsRetryable() external {
        (bytes memory m, bytes memory p) = _send(alice, 202);
        bytes memory proof = _proof(m, 1, KEY);
        bytes memory wrongProof = _proof(m, 9, KEY);
        vm.expectRevert();
        b.mailbox.process(_metadata(wrongProof, p), m);
        vm.expectRevert(bytes("Invalid payload"));
        b.mailbox.process(_metadata(proof, bytes("wrong")), m);
        assertFalse(b.mailbox.delivered(keccak256(m)));
        // Each child should dry-run independently; neither proof alone can deliver.
        assertTrue(b.worker.verify(p, m));
        vm.expectRevert(bytes("!threshold"));
        b.mailbox.process(
            abi.encodePacked(uint64(0), uint32(16), uint32(16 + p.length), p),
            m
        );
        vm.expectRevert(bytes("!threshold"));
        b.mailbox.process(
            abi.encodePacked(
                uint32(16),
                uint32(16 + proof.length),
                uint64(0),
                proof
            ),
            m
        );
        bytes memory metadata = _metadata(proof, p);
        bob.setFailReceive(true);
        b.mailbox.process(metadata, m);
        assertTrue(b.mailbox.delivered(keccak256(m)));
        assertEq(bob.balanceOf(address(this)), 0);
        bob.setFailReceive(false);
        _deliver(b, 1, alice);
        assertEq(bob.balanceOf(address(this)), 3 ether);
        bytes32 sender = address(alice).addressToBytes32();
        bytes32 guid = keccak256(
            abi.encodePacked(
                uint64(1),
                uint32(101),
                sender,
                uint32(202),
                address(bob).addressToBytes32()
            )
        );
        b.endpoint.lzReceive(
            Origin(101, sender, 1),
            address(bob),
            guid,
            this.oftBytes(p),
            ""
        );
        assertEq(bob.balanceOf(address(this)), 6 ether);
        vm.expectRevert(bytes("Mailbox: already delivered"));
        b.mailbox.process(metadata, m);
    }

    function testReceiveUlnStillRequiresAllConfiguredDvns() external {
        address secondDvn = address(1);
        UlnConfig memory cfg = _config(address(b.worker), type(uint64).max);
        cfg.requiredDVNs = new address[](2);
        cfg.requiredDVNs[0] = secondDvn;
        cfg.requiredDVNs[1] = address(b.worker);
        cfg.requiredDVNCount = 2;
        SetConfigParam[] memory configs = new SetConfigParam[](1);
        configs[0] = SetConfigParam(
            101,
            LayerZeroConfigTypeLib.ULN,
            abi.encode(cfg)
        );
        b.endpoint.setConfig(address(bob), address(b.receiveUln), configs);

        (bytes memory message, bytes memory payload) = _send(alice, 202);
        bytes memory metadata = _metadata(_proof(message, 1, KEY), payload);
        vm.expectRevert(bytes4(keccak256("LZ_ULN_Verifying()")));
        b.mailbox.process(metadata, message);
        assertFalse(b.mailbox.delivered(keccak256(message)));

        (bytes memory header, bytes32 hash) = this.workerAttestation(message);
        vm.prank(secondDvn);
        b.receiveUln.verify(header, hash, 0);
        b.mailbox.process(metadata, message);
        assertEq(bob.balanceOf(address(this)), 3 ether);
    }

    function workerAttestation(
        bytes calldata message
    ) external pure returns (bytes memory, bytes32) {
        bytes calldata body = Message.body(message);
        return (body[:81], bytes32(body[81:113]));
    }

    function testPendingMessageRequiresEnrolledPeer() external {
        (bytes memory message, bytes memory payload) = _send(alice, 202);
        bytes memory metadata = _metadata(_proof(message, 1, KEY), payload);
        b.worker.unenrollRemoteRouter(1);
        vm.expectRevert();
        b.mailbox.process(metadata, message);
        assertFalse(b.mailbox.delivered(keccak256(message)));
        b.worker.enrollRemoteRouter(
            1,
            101,
            address(a.worker).addressToBytes32()
        );
        b.mailbox.process(metadata, message);
        assertEq(bob.balanceOf(address(this)), 3 ether);
    }

    function testLookupRequestsFullHyperlaneMessage() external {
        (bytes memory m, ) = _send(alice, 202);
        vm.expectRevert(
            abi.encodeWithSelector(
                ICcipReadIsm.OffchainLookup.selector,
                address(b.worker),
                b.worker.urls(),
                m,
                b.worker.verify.selector,
                m
            )
        );
        b.worker.getOffchainVerifyInfo(m);
    }
}
