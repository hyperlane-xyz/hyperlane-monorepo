// SPDX-License-Identifier: MIT OR Apache-2.0
pragma solidity ^0.8.20;

import {ProxyAdmin} from "@openzeppelin/contracts/proxy/transparent/ProxyAdmin.sol";
import {ITransparentUpgradeableProxy} from "@openzeppelin/contracts/proxy/transparent/TransparentUpgradeableProxy.sol";
import {Test, Vm} from "forge-std/Test.sol";
import {StandardHookMetadata as Metadata} from "../../contracts/hooks/libs/StandardHookMetadata.sol";
import {InterchainGasPaymaster} from "../../contracts/hooks/igp/InterchainGasPaymaster.sol";
import {StorageGasOracle} from "../../contracts/hooks/igp/StorageGasOracle.sol";
import {IInterchainGasPaymaster as IGP} from "../../contracts/interfaces/IInterchainGasPaymaster.sol";
import {IMailbox} from "../../contracts/interfaces/IMailbox.sol";
import {TestIsm} from "../../contracts/test/TestIsm.sol";
import {TestMailbox} from "../../contracts/test/TestMailbox.sol";

contract NativeDropTest is Test {
    uint32 constant domain = 2;
    uint256 constant handleGas = 100_000;
    address constant wallet = address(0xBEEF);

    InterchainGasPaymaster igp;
    StorageGasOracle oracle;
    bytes message;
    bytes drop;

    function setUp() public {
        igp = new InterchainGasPaymaster();
        igp.initialize(address(this), address(this));

        oracle = new StorageGasOracle();
        _setPrice(2_500_000_000, 1); // One origin wei buys four destination wei.
        InterchainGasPaymaster.GasParam[]
            memory configs = new InterchainGasPaymaster.GasParam[](1);
        configs[0] = InterchainGasPaymaster.GasParam(
            domain,
            InterchainGasPaymaster.DomainGasConfig(oracle, 0)
        );
        igp.setDestinationGasConfigs(configs);

        message = new TestMailbox(1).buildOutboundMessage(
            domain,
            bytes32(uint256(uint160(address(this)))),
            abi.encode(wallet, uint256(1))
        );
        drop = Metadata.format(1, handleGas, wallet);
    }

    function _setPrice(uint128 rate, uint128 gasPrice) internal {
        oracle.setRemoteGasData(
            StorageGasOracle.RemoteGasDataConfig(domain, rate, gasPrice)
        );
    }

    function test_nativeDropCap() public {
        vm.prank(wallet);
        vm.expectRevert("Ownable: caller is not the owner");
        igp.setNativeDropCap(domain, 1);

        igp.setNativeDropCap(domain + 1, type(uint128).max);
        _assertDeliveryOnly(drop);

        igp.setNativeDropCap(domain, 1);
        assertGt(igp.quoteDispatch(drop, message), handleGas / 4);

        _assertRejected(
            Metadata.overrideMsgValue(2),
            message,
            "IGP: native drop exceeds cap"
        );

        igp.setNativeDropCap(domain, 0);
        _assertDeliveryOnly(drop);
    }

    function test_fundedDropsForSameMessage() public {
        igp.setNativeDropCap(domain, 10);
        uint256 deliveryFee = handleGas / 4;
        uint256 dropFee = igp.NATIVE_DROP_GAS() / 4 + 1; // One destination wei rounds up to one origin wei.
        uint256 fee = deliveryFee + dropFee;
        bytes32 id = keccak256(message);
        assertEq(igp.quoteDispatch(drop, message), fee);

        for (uint256 i = 1; i <= 2; ++i) {
            address sponsor = address(uint160(100 + i));
            vm.deal(sponsor, fee + 10);
            vm.expectEmit(address(igp));
            emit IGP.GasPayment(id, domain, handleGas, deliveryFee);
            vm.expectEmit(address(igp));
            emit IGP.NativeDropRequested(id, domain, 1, 10, dropFee);
            vm.prank(sponsor);
            igp.postDispatch{value: fee + 10}(drop, message);
        }
        assertEq(address(igp).balance, 2 * fee);
        assertEq(wallet.balance, 20);
    }

    function test_zeroMsgValueIgnoresCustomMetadata() public {
        igp.setNativeDropCap(domain, 1);
        bytes memory metadata = abi.encodePacked(
            Metadata.formatWithFeeToken(0, handleGas, wallet, address(0)),
            wallet,
            uint128(1)
        );
        _assertDeliveryOnly(metadata);
    }

    function _assertDeliveryOnly(bytes memory metadata) internal {
        uint256 fee = igp.quoteDispatch(metadata, message);
        assertEq(fee, handleGas / 4);

        vm.recordLogs();
        igp.postDispatch{value: fee}(metadata, message);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        assertEq(logs.length, 1);
        assertEq(logs[0].topics[0], IGP.GasPayment.selector);
    }

    function test_deliveryPaymentAloneCannotFundDrop() public {
        igp.setNativeDropCap(domain, 1);
        vm.expectRevert("IGP: insufficient interchain gas payment");
        igp.postDispatch{value: handleGas / 4}(drop, message);
    }

    function _assertRejected(
        bytes memory metadata,
        bytes memory outbound,
        bytes memory reason
    ) internal {
        vm.expectRevert(reason);
        igp.quoteDispatch(metadata, outbound);
        vm.expectRevert(reason);
        igp.postDispatch(metadata, outbound);
    }

    function test_dropRequiresCompleteMessageHeader() public {
        igp.setNativeDropCap(domain, 1);
        _assertRejected(
            drop,
            abi.encodePacked(new bytes(41), domain),
            "IGP: truncated message"
        );
    }

    function test_dropRequiresNativePayment() public {
        igp.setNativeDropCap(domain, 1);
        _assertRejected(
            Metadata.formatWithFeeToken(1, handleGas, wallet, address(1)),
            message,
            "IGP: native drop requires native payment"
        );
    }

    function test_dropRejectsMsgValueAboveUint128() public {
        igp.setNativeDropCap(domain, type(uint128).max);
        _assertRejected(
            Metadata.overrideMsgValue(1 << 128),
            message,
            "IGP: native drop exceeds cap"
        );
    }

    function test_dropRequiresNonzeroOraclePrice() public {
        igp.setNativeDropCap(domain, 1);
        _setPrice(0, 1);
        _assertRejected(drop, message, "IGP: missing native drop price");
        _setPrice(1, 0);
        _assertRejected(drop, message, "IGP: missing native drop price");
    }

    function test_processForwardsFundedValueToApplication() public {
        TestMailbox destination = new TestMailbox(domain);
        destination.setDefaultIsm(address(new TestIsm()));
        igp.setNativeDropCap(domain, 10);
        uint256 fee = igp.quoteDispatch(drop, message);
        vm.recordLogs();
        igp.postDispatch{value: fee}(drop, message);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        assertEq(logs[1].topics[0], IGP.NativeDropRequested.selector);
        assertEq(logs[1].topics[1], keccak256(message));
        (uint256 amount, , ) = abi.decode(
            logs[1].data,
            (uint256, uint128, uint256)
        );

        vm.expectRevert("Insufficient drop");
        destination.process("", message);
        destination.process{value: amount}("", message);
        assertEq(wallet.balance, 1);
    }

    // Example application. The authenticated message specifies the recipient and minimum.
    function handle(uint32, bytes32, bytes calldata body) external payable {
        (address recipient, uint256 minimum) = abi.decode(
            body,
            (address, uint256)
        );
        require(msg.value >= minimum, "Insufficient drop");
        (bool success, ) = payable(recipient).call{value: msg.value}("");
        require(success);
    }
}

contract NativeDropForkTest is Test {
    IMailbox constant mailbox =
        IMailbox(0x3a464f746D23Ab22155710f44dB16dcA53e0775E);
    InterchainGasPaymaster constant igp =
        InterchainGasPaymaster(0xe93f2f409ad8B5000431D234472973fe848dcBEC);
    bytes32 constant app = bytes32(uint256(1));
    uint128 constant amount = 0.0001 ether;
    uint256 constant gasLimit = 100_000;

    function testFork_citreaDefaultHookFundsEthDrop() public {
        string memory rpc = vm.envOr("CITREA_RPC_URL", string(""));
        if (bytes(rpc).length == 0) {
            vm.skip(true);
        }
        vm.createSelectFork(rpc, 16_409_198);

        uint256 beforeQuote = mailbox.quoteDispatch(1, app, "hello", "");
        _upgradeIgp();
        assertEq(mailbox.quoteDispatch(1, app, "hello", ""), beforeQuote);

        vm.prank(igp.owner());
        igp.setNativeDropCap(1, amount);
        bytes memory plain = Metadata.format(0, gasLimit, address(this));
        uint256 plainQuote = mailbox.quoteDispatch(1, app, "hello", plain);
        bytes memory metadata = Metadata.format(
            amount,
            gasLimit,
            address(this)
        );
        uint256 fee = mailbox.quoteDispatch(1, app, "hello", metadata);
        (uint128 rate, uint128 gasPrice) = igp.getExchangeRateAndGasPrice(1);
        uint256 destinationCost = amount + igp.NATIVE_DROP_GAS() * gasPrice;
        uint256 dropPayment = (destinationCost * rate + 1e10 - 1) / 1e10;
        assertEq(fee, plainQuote + dropPayment);

        uint256 balance = address(igp).balance;
        vm.recordLogs();
        bytes32 id = mailbox.dispatch{value: fee}(1, app, "hello", metadata);
        _assertNativeDrop(id, dropPayment);
        assertEq(mailbox.latestDispatchedId(), id);
        uint256 deliveryPayment = igp.quoteGasPayment(
            1,
            igp.destinationGasLimit(1, gasLimit)
        );
        assertEq(address(igp).balance - balance, deliveryPayment + dropPayment);
    }

    function _upgradeIgp() private {
        address owner = igp.owner();
        address beneficiary = igp.beneficiary();
        ProxyAdmin admin = ProxyAdmin(
            0x2f2aFaE1139Ce54feFC03593FeE8AB2aDF4a85A7
        );
        InterchainGasPaymaster implementation = new InterchainGasPaymaster();
        vm.prank(admin.owner());
        admin.upgrade(
            ITransparentUpgradeableProxy(address(igp)),
            address(implementation)
        );
        assertEq(igp.owner(), owner);
        assertEq(igp.beneficiary(), beneficiary);
    }

    function _assertNativeDrop(bytes32 id, uint256 payment) private {
        Vm.Log[] memory logs = vm.getRecordedLogs();
        uint256 count;
        for (uint256 i = 0; i < logs.length; ++i) {
            Vm.Log memory entry = logs[i];
            if (
                entry.emitter == address(igp) &&
                entry.topics.length > 0 &&
                entry.topics[0] == IGP.NativeDropRequested.selector
            ) {
                ++count;
                assertEq(entry.topics.length, 3);
                assertEq(entry.topics[1], id);
                assertEq(entry.topics[2], bytes32(uint256(1)));
                assertEq(
                    entry.data,
                    abi.encode(uint256(amount), amount, payment)
                );
            }
        }
        assertEq(count, 1, "expected one native drop request");
    }
}
