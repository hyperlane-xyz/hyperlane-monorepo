// SPDX-License-Identifier: MIT OR Apache-2.0
pragma solidity ^0.8.20;

import {Test, Vm} from "forge-std/Test.sol";
import {DefaultHook} from "../../contracts/hooks/DefaultHook.sol";
import {IPostDispatchHook} from "../../contracts/interfaces/hooks/IPostDispatchHook.sol";
import {StaticAggregationHookFactory} from "../../contracts/hooks/aggregation/StaticAggregationHookFactory.sol";
import {IMailbox} from "../../contracts/interfaces/IMailbox.sol";
import {NativeDropHook} from "../../contracts/hooks/NativeDropHook.sol";
import {StandardHookMetadata as Metadata} from "../../contracts/hooks/libs/StandardHookMetadata.sol";
import {InterchainGasPaymaster} from "../../contracts/hooks/igp/InterchainGasPaymaster.sol";
import {TestMailbox} from "../../contracts/test/TestMailbox.sol";
import {TestPostDispatchHook} from "../../contracts/test/TestPostDispatchHook.sol";

abstract contract NativeDropHookTestBase is Test {
    function _aggregate(
        address mailbox,
        NativeDropHook drop
    ) internal returns (IPostDispatchHook) {
        address[] memory hooks = new address[](2);
        hooks[0] = address(new DefaultHook(mailbox));
        hooks[1] = address(drop);
        return
            IPostDispatchHook(new StaticAggregationHookFactory().deploy(hooks));
    }

    function _assertSingleDrop(
        NativeDropHook hook,
        bytes32 id,
        uint32 destination,
        uint256 amount,
        uint128 cap,
        uint256 fee
    ) internal {
        Vm.Log[] memory logs = vm.getRecordedLogs();
        uint256 drops;
        for (uint256 i; i < logs.length; ++i) {
            if (
                logs[i].emitter == address(hook) &&
                logs[i].topics[0] == NativeDropHook.NativeDropRequested.selector
            ) {
                ++drops;
                assertEq(logs[i].topics[1], id);
                assertEq(logs[i].topics[2], bytes32(uint256(destination)));
                assertEq(logs[i].data, abi.encode(amount, cap, fee));
            }
        }
        assertEq(drops, 1);
    }
}

contract NativeDropHookTest is NativeDropHookTestBase {
    uint32 constant DESTINATION = 2;
    bytes32 constant APP = bytes32(uint256(0xbeef));
    TestMailbox mailbox;
    NativeDropHook hook;
    IPostDispatchHook aggregation;
    InterchainGasPaymaster igp;
    TestPostDispatchHook delivery;
    TestPostDispatchHook required;
    address beneficiary = makeAddr("beneficiary");

    function setUp() public {
        mailbox = new TestMailbox(1);
        delivery = new TestPostDispatchHook();
        delivery.setFee(20);
        required = new TestPostDispatchHook();
        required.setFee(3);
        mailbox.setDefaultHook(address(delivery));
        mailbox.setRequiredHook(address(required));
        igp = new InterchainGasPaymaster();
        igp.initialize(address(this), beneficiary);
        vm.mockCall(
            address(igp),
            abi.encodeCall(igp.getExchangeRateAndGasPrice, (DESTINATION)),
            abi.encode(uint128(2_500_000_000), uint128(1))
        );
        hook = new NativeDropHook(igp);
        aggregation = _aggregate(address(mailbox), hook);
        hook.setNativeDropCap(DESTINATION, 10);
    }

    function test_domainsReflectEnabledCaps() public {
        hook.setNativeDropCap(DESTINATION, 20);
        uint32[] memory domains = hook.domains();
        assertEq(domains.length, 1);
        assertEq(domains[0], DESTINATION);
        assertEq(hook.nativeDropCap(DESTINATION), 20);

        hook.setNativeDropCap(DESTINATION, 0);
        assertEq(hook.domains().length, 0);
        assertEq(hook.nativeDropCap(DESTINATION), 0);
    }

    function test_aggregationQuotesAndPaysEachHook() public {
        bytes memory metadata = Metadata.formatWithFeeToken(
            1,
            150_000,
            address(this),
            address(0)
        );
        metadata = bytes.concat(metadata, hex"abcd");
        bytes memory message = mailbox.buildOutboundMessage(
            DESTINATION,
            APP,
            "hello"
        );
        uint256 dropFee = 17_501; // ceil((70_000 gas * 1 wei + 1 wei) / 4)
        uint256 total = mailbox.quoteDispatch(
            DESTINATION,
            APP,
            "hello",
            metadata,
            aggregation
        );
        assertEq(total, dropFee + 20 + 3);

        vm.expectCall(
            address(delivery),
            20,
            abi.encodeCall(delivery.postDispatch, (metadata, message))
        );
        vm.recordLogs();
        bytes32 id = mailbox.dispatch{value: total}(
            DESTINATION,
            APP,
            "hello",
            metadata,
            aggregation
        );
        _assertSingleDrop(hook, id, DESTINATION, 1, 10, dropFee);
        assertTrue(delivery.messageDispatched(id));
        assertEq(address(required).balance, 3);
        assertEq(address(hook).balance, dropFee);
        hook.claim();
        assertEq(beneficiary.balance, dropFee);

        hook.setNativeDropCap(DESTINATION, 20);
        vm.recordLogs();
        hook.postDispatch{value: dropFee}(metadata, message);
        _assertSingleDrop(hook, id, DESTINATION, 1, 20, dropFee);
    }

    function test_zeroDropTracksMailboxDefaultWithoutAConfiguredPrice() public {
        TestPostDispatchHook replacement = new TestPostDispatchHook();
        mailbox.setDefaultHook(address(replacement));
        uint256 fee = mailbox.quoteDispatch(99, APP, "", "", aggregation);
        assertEq(fee, 3);
        bytes32 id = mailbox.dispatch{value: fee}(99, APP, "", "", aggregation);
        assertTrue(replacement.messageDispatched(id));
        assertEq(address(hook).balance, 0);
        assertTrue(
            hook.supportsMetadata(
                Metadata.formatWithFeeToken(0, 50_000, beneficiary, address(1))
            )
        );
    }

    function test_standaloneHookRefundsOverpaymentAndRetainsOnlyDropFee()
        public
    {
        bytes memory metadata = Metadata.format(1, 100_000, beneficiary);
        bytes memory message = mailbox.buildOutboundMessage(
            DESTINATION,
            APP,
            ""
        );
        uint256 fee = hook.quoteDispatch(metadata, message);
        assertEq(fee, 17_501);
        hook.postDispatch{value: fee + 10}(metadata, message);
        assertEq(address(hook).balance, fee);
        assertEq(beneficiary.balance, 10);
    }

    function test_rejectsUnderpaymentCapAndTokenFees() public {
        bytes memory metadata = Metadata.overrideMsgValue(1);
        bytes memory message = mailbox.buildOutboundMessage(
            DESTINATION,
            APP,
            ""
        );
        vm.expectRevert("NativeDropHook: insufficient payment");
        hook.postDispatch{value: 3}(metadata, message);
        hook.setNativeDropCap(DESTINATION, 0);
        vm.expectRevert("NativeDropHook: exceeds cap");
        mailbox.quoteDispatch(DESTINATION, APP, "", metadata, aggregation);
        assertFalse(
            hook.supportsMetadata(
                Metadata.formatWithFeeToken(1, 50_000, beneficiary, address(1))
            )
        );
    }
}

contract NativeDropHookForkTest is NativeDropHookTestBase {
    function test_dispatchThroughDeployedMailboxAndIgp() public {
        string memory rpc = vm.envOr("CITREA_RPC_URL", string(""));
        if (bytes(rpc).length == 0) {
            vm.skip(true);
            return;
        }
        vm.createSelectFork(rpc);
        IMailbox mailbox = IMailbox(0x3a464f746D23Ab22155710f44dB16dcA53e0775E);
        InterchainGasPaymaster igp = InterchainGasPaymaster(
            0xe93f2f409ad8B5000431D234472973fe848dcBEC
        );
        NativeDropHook hook = new NativeDropHook(igp);
        IPostDispatchHook aggregation = _aggregate(address(mailbox), hook);
        uint128 amount = 0.0001 ether;
        hook.setNativeDropCap(1, amount);
        bytes32 app = bytes32(uint256(0xbeef));
        bytes memory deliveryMetadata = Metadata.format(
            0,
            100_000,
            address(this)
        );
        bytes memory dropMetadata = Metadata.format(
            amount,
            100_000,
            address(this)
        );
        uint256 deliveryFee = mailbox.quoteDispatch(
            1,
            app,
            "hello",
            deliveryMetadata
        );
        uint256 total = mailbox.quoteDispatch(
            1,
            app,
            "hello",
            dropMetadata,
            aggregation
        );
        assertGt(total, deliveryFee);
        uint256 beforeIgp = address(igp).balance;
        vm.recordLogs();
        bytes32 id = mailbox.dispatch{value: total}(
            1,
            app,
            "hello",
            dropMetadata,
            aggregation
        );
        _assertSingleDrop(hook, id, 1, amount, amount, total - deliveryFee);
        assertEq(id, mailbox.latestDispatchedId());
        assertEq(address(hook).balance, total - deliveryFee);
        assertGt(address(igp).balance, beforeIgp);
    }
}
