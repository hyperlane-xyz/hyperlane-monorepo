// SPDX-License-Identifier: MIT OR Apache-2.0
pragma solidity ^0.8.24;

import "forge-std/Test.sol";

import {ITransparentUpgradeableProxy, TransparentUpgradeableProxy} from "@openzeppelin/contracts/proxy/transparent/TransparentUpgradeableProxy.sol";
import {ProxyAdmin} from "@openzeppelin/contracts/proxy/transparent/ProxyAdmin.sol";

import {Quote} from "../../contracts/interfaces/ITokenBridge.sol";
import {TypeCasts} from "../../contracts/libs/TypeCasts.sol";
import {ReentrancyGuardTransient} from "../../contracts/libs/ReentrancyGuardTransient.sol";
import {MockMailbox} from "../../contracts/mock/MockMailbox.sol";
import {TestInterchainGasPaymaster} from "../../contracts/test/TestInterchainGasPaymaster.sol";
import {HypNative} from "../../contracts/token/HypNative.sol";
import {HypNativeSelfBalancing} from "../../contracts/token/extensions/HypNativeSelfBalancing.sol";
import {LinearFee} from "../../contracts/token/fees/LinearFee.sol";
import {ISelfBalancingNativeRouter, SpreadConfig, TransferQuote} from "../../contracts/token/interfaces/ISelfBalancingNativeRouter.sol";

contract ReentrantNativeActor {
    HypNativeSelfBalancing public immutable router;
    uint32 public immutable targetDomain;
    uint8 public mode; // 0 = off, 1 = transferRemote, 2 = withdraw, 3 = deposit, 4 = fundReserve
    bool public bubbleRevert;
    bytes4 public lastRevertSelector;

    constructor(HypNativeSelfBalancing _router, uint32 _targetDomain) {
        router = _router;
        targetDomain = _targetDomain;
    }

    function setAttack(uint8 _mode, bool _bubbleRevert) external {
        mode = _mode;
        bubbleRevert = _bubbleRevert;
        lastRevertSelector = bytes4(0);
    }

    receive() external payable {
        if (mode == 0) return;
        bytes memory payload;
        uint256 val = 0;
        if (mode == 1) {
            val = 1 ether;
            payload = abi.encodeCall(
                router.transferRemote,
                (
                    targetDomain,
                    TypeCasts.addressToBytes32(address(this)),
                    1 ether
                )
            );
        } else if (mode == 2) {
            payload = abi.encodeCall(router.withdraw, (1, address(this)));
        } else if (mode == 3) {
            val = 1;
            payload = abi.encodeCall(router.deposit, (address(this)));
        } else if (mode == 4) {
            val = 1;
            payload = abi.encodeCall(router.fundIncentiveReserve, ());
        }
        (bool ok, bytes memory ret) = address(router).call{value: val}(payload);
        if (!ok && ret.length >= 4) {
            lastRevertSelector = bytes4(ret);
        }
        if (!ok && bubbleRevert) {
            revert("reentrant failed");
        }
    }
}

contract HypNativeSelfBalancingTest is Test {
    using TypeCasts for address;

    uint32 internal constant ORIGIN_DOMAIN = 1;
    uint32 internal constant DEST_DOMAIN = 2;
    uint256 internal constant TARGET_COLLATERAL = 100 ether;

    MockMailbox internal originMailbox;
    MockMailbox internal destMailbox;
    HypNativeSelfBalancing internal originRouter;
    HypNativeSelfBalancing internal destRouter;

    address internal alice = makeAddr("alice");
    address internal bob = makeAddr("bob");
    address internal arb = makeAddr("arbitrageur");
    address internal lp = makeAddr("lp");

    function _defaultFiveBpsConfig(
        bool destinationEnabled
    ) internal pure returns (SpreadConfig memory) {
        return
            SpreadConfig({
                basePenaltyBps: 5,
                maxPenaltyBps: 5,
                baseBonusBps: 5,
                maxBonusBps: 5,
                lpFeeShareBps: 0,
                destinationSpreadEnabled: destinationEnabled
            });
    }

    function setUp() public {
        originMailbox = new MockMailbox(ORIGIN_DOMAIN);
        destMailbox = new MockMailbox(DEST_DOMAIN);
        originMailbox.addRemoteMailbox(DEST_DOMAIN, destMailbox);
        destMailbox.addRemoteMailbox(ORIGIN_DOMAIN, originMailbox);

        originRouter = new HypNativeSelfBalancing(1, 1, address(originMailbox));
        destRouter = new HypNativeSelfBalancing(1, 1, address(destMailbox));

        SpreadConfig memory cfg = _defaultFiveBpsConfig(true);
        originRouter.initialize(
            address(0),
            address(0),
            address(this),
            TARGET_COLLATERAL,
            cfg
        );
        destRouter.initialize(
            address(0),
            address(0),
            address(this),
            TARGET_COLLATERAL,
            cfg
        );

        originRouter.enrollRemoteRouter(
            DEST_DOMAIN,
            address(destRouter).addressToBytes32()
        );
        destRouter.enrollRemoteRouter(
            ORIGIN_DOMAIN,
            address(originRouter).addressToBytes32()
        );

        vm.deal(alice, 10_000 ether);
        vm.deal(bob, 10_000 ether);
        vm.deal(arb, 10_000 ether);
        vm.deal(lp, 10_000 ether);
    }

    // ============ Initialization, Proxy Upgrade & Admin Validation ============

    function test_initializeThreeArgParityWithHypNative() public {
        HypNativeSelfBalancing plain = new HypNativeSelfBalancing(
            1,
            1,
            address(originMailbox)
        );
        plain.initialize(address(0), address(0), address(this));
        plain.enrollRemoteRouter(
            DEST_DOMAIN,
            address(destRouter).addressToBytes32()
        );
        destRouter.enrollRemoteRouter(
            ORIGIN_DOMAIN,
            address(plain).addressToBytes32()
        );

        assertEq(plain.token(), address(0));
        assertEq(plain.targetCollateral(), 0);
        assertEq(plain.effectiveTargetCollateral(), 0);
        assertEq(plain.activeCollateral(), 0);
        assertEq(plain.collateralImbalance(), 0);
        assertEq(plain.totalAssets(), 0);
        assertEq(plain.totalShares(), 0);

        // Cannot re-initialize either 3-arg or 5-arg initializer
        vm.expectRevert("Initializable: contract is already initialized");
        plain.initialize(address(0), address(0), address(this));

        vm.expectRevert("Initializable: contract is already initialized");
        plain.initialize(
            address(0),
            address(0),
            address(this),
            100 ether,
            _defaultFiveBpsConfig(true)
        );

        // With target == 0, transfers pass 1:1 with zero spread
        destRouter.setSpreadConfig(_defaultFiveBpsConfig(false));
        vm.deal(address(destRouter), 50 ether);

        vm.prank(alice);
        plain.transferRemote{value: 10 ether}(
            DEST_DOMAIN,
            bob.addressToBytes32(),
            10 ether
        );
        destMailbox.processNextInboundMessage();
        assertEq(bob.balance, 10_010 ether);
    }

    function test_inPlaceProxyUpgradeFromHypNativeAndMovableRebalance() public {
        ProxyAdmin admin = new ProxyAdmin();
        HypNative legacyImpl = new HypNative(1, 1, address(originMailbox));

        TransparentUpgradeableProxy proxy = new TransparentUpgradeableProxy(
            address(legacyImpl),
            address(admin),
            abi.encodeCall(
                HypNative.initialize,
                (address(0), address(0), address(this))
            )
        );

        HypNative asLegacy = HypNative(payable(address(proxy)));
        asLegacy.enrollRemoteRouter(
            DEST_DOMAIN,
            address(destRouter).addressToBytes32()
        );
        asLegacy.addRebalancer(address(this));
        vm.deal(address(proxy), 100 ether);

        HypNativeSelfBalancing newImpl = new HypNativeSelfBalancing(
            1,
            1,
            address(originMailbox)
        );
        admin.upgrade(
            ITransparentUpgradeableProxy(payable(address(proxy))),
            address(newImpl)
        );

        HypNativeSelfBalancing upgraded = HypNativeSelfBalancing(
            payable(address(proxy))
        );
        // Preserves owner, enrolled remote routers, MovableCollateralRouter rebalancers, and native balance
        assertEq(upgraded.owner(), address(this));
        assertEq(
            upgraded.routers(DEST_DOMAIN),
            address(destRouter).addressToBytes32()
        );
        assertTrue(upgraded.isAllowedRebalancer(address(this)));
        assertEq(upgraded.activeCollateral(), 100 ether);

        upgraded.setTargetCollateral(100 ether);
        upgraded.setSpreadConfig(_defaultFiveBpsConfig(false));
        assertEq(upgraded.targetCollateral(), 100 ether);

        // Keeper fallback rebalance via MovableCollateralRouter still works seamlessly
        HypNative externalBridge = new HypNative(1, 1, address(originMailbox));
        externalBridge.enrollRemoteRouter(
            DEST_DOMAIN,
            address(destRouter).addressToBytes32()
        );
        upgraded.addBridge(DEST_DOMAIN, externalBridge);
        upgraded.rebalance(DEST_DOMAIN, 10 ether, externalBridge);
        assertEq(upgraded.activeCollateral(), 90 ether);
        assertEq(address(externalBridge).balance, 10 ether);
    }

    function test_spreadConfigValidationAndAdminControls() public {
        // Max penalty above hard cap (5000 bps)
        SpreadConfig memory bad = _defaultFiveBpsConfig(true);
        bad.maxPenaltyBps = 5001;
        vm.expectRevert(
            ISelfBalancingNativeRouter.InvalidSpreadConfig.selector
        );
        originRouter.setSpreadConfig(bad);

        // basePenaltyBps > maxPenaltyBps
        bad = _defaultFiveBpsConfig(true);
        bad.basePenaltyBps = 20;
        bad.maxPenaltyBps = 10;
        vm.expectRevert(
            ISelfBalancingNativeRouter.InvalidSpreadConfig.selector
        );
        originRouter.setSpreadConfig(bad);

        // baseBonusBps > maxBonusBps
        bad = _defaultFiveBpsConfig(true);
        bad.maxPenaltyBps = 30;
        bad.baseBonusBps = 20;
        bad.maxBonusBps = 10;
        vm.expectRevert(
            ISelfBalancingNativeRouter.InvalidSpreadConfig.selector
        );
        originRouter.setSpreadConfig(bad);

        // baseBonusBps > basePenaltyBps
        bad = _defaultFiveBpsConfig(true);
        bad.basePenaltyBps = 5;
        bad.maxPenaltyBps = 20;
        bad.baseBonusBps = 6;
        bad.maxBonusBps = 20;
        vm.expectRevert(
            ISelfBalancingNativeRouter.BonusExceedsPenalty.selector
        );
        originRouter.setSpreadConfig(bad);

        // maxBonusBps > maxPenaltyBps
        bad = _defaultFiveBpsConfig(true);
        bad.basePenaltyBps = 5;
        bad.maxPenaltyBps = 20;
        bad.baseBonusBps = 5;
        bad.maxBonusBps = 21;
        vm.expectRevert(
            ISelfBalancingNativeRouter.BonusExceedsPenalty.selector
        );
        originRouter.setSpreadConfig(bad);

        // lpFeeShareBps > 10_000
        bad = _defaultFiveBpsConfig(true);
        bad.lpFeeShareBps = 10_001;
        vm.expectRevert(
            ISelfBalancingNativeRouter.InvalidSpreadConfig.selector
        );
        originRouter.setSpreadConfig(bad);

        // Non-owner reverts
        vm.prank(alice);
        vm.expectRevert("Ownable: caller is not the owner");
        originRouter.setTargetCollateral(50 ether);

        vm.prank(alice);
        vm.expectRevert("Ownable: caller is not the owner");
        originRouter.setUseLpAssetsAsTarget(true);

        vm.prank(alice);
        vm.expectRevert("Ownable: caller is not the owner");
        originRouter.setSpreadConfig(_defaultFiveBpsConfig(false));

        originRouter.setSpreadConfig(_defaultFiveBpsConfig(false));
        assertFalse(originRouter.spreadConfig().destinationSpreadEnabled);
        originRouter.setTargetCollateral(250 ether);
        assertEq(originRouter.targetCollateral(), 250 ether);
    }

    // ============ Issue #3661 Origin-Only 5 bps Penalty & Bonus ============

    function test_originOnlyFiveBpsOverAndUnderTarget() public {
        SpreadConfig memory originOnlyCfg = _defaultFiveBpsConfig(false);
        originRouter.setSpreadConfig(originOnlyCfg);
        destRouter.setSpreadConfig(originOnlyCfg);

        // Seed 100 ETH active collateral on both chains (exactly at target = 100 ETH)
        vm.prank(lp);
        originRouter.deposit{value: 100 ether}(lp);
        vm.prank(lp);
        destRouter.deposit{value: 100 ether}(lp);

        // 1. Over-collateralizing deposit on Origin (100 -> 120 ETH > 100 ETH target):
        //    5 bps penalty on 20 ETH = 0.01 ETH retained in incentiveReserve;
        //    Bob redeems 19.99 ETH on Destination (5 bps less than contributed).
        TransferQuote memory outQuote = originRouter.quoteOutboundTransfer(
            20 ether
        );
        assertEq(outQuote.penalty, 0.01 ether);
        assertEq(outQuote.bonus, 0);
        assertEq(outQuote.outputAmount, 19.99 ether);

        uint256 bobBefore = bob.balance;
        vm.prank(alice);
        originRouter.transferRemote{value: 20 ether}(
            DEST_DOMAIN,
            bob.addressToBytes32(),
            20 ether
        );
        destMailbox.processNextInboundMessage();

        assertEq(bob.balance - bobBefore, 19.99 ether);
        assertEq(originRouter.incentiveReserve(), 0.01 ether);
        assertEq(originRouter.activeCollateral(), 119.99 ether);
        assertEq(originRouter.collateralImbalance(), int256(19.99 ether));
        assertEq(destRouter.activeCollateral(), 80.01 ether);
        assertEq(destRouter.collateralImbalance(), -int256(19.99 ether));

        // 2. Under-collateralized Origin on Chain B (80.01 ETH < 100 ETH target):
        //    Seed 0.02 ETH incentiveReserve on Chain B; arbitrageur deposits 10 ETH on Chain B
        //    and redeems 10.005 ETH (+5 bps more!) on Chain A.
        destRouter.fundIncentiveReserve{value: 0.02 ether}();
        assertEq(destRouter.incentiveReserve(), 0.02 ether);

        TransferQuote memory arbQuote = destRouter.quoteOutboundTransfer(
            10 ether
        );
        assertEq(arbQuote.penalty, 0);
        assertEq(arbQuote.bonus, 0.005 ether);
        assertEq(arbQuote.outputAmount, 10.005 ether);

        uint256 arbBefore = arb.balance;
        vm.prank(arb);
        destRouter.transferRemote{value: 10 ether}(
            ORIGIN_DOMAIN,
            arb.addressToBytes32(),
            10 ether
        );
        originMailbox.processNextInboundMessage();

        // Paid 10 ETH on Chain B, received 10.005 ETH on Chain A (+5 bps net gain)
        assertEq(arb.balance - arbBefore, 0.005 ether);
        assertEq(destRouter.incentiveReserve(), 0.015 ether);
        assertEq(
            originRouter.activeCollateral() + destRouter.activeCollateral(),
            200 ether
        );
    }

    // ============ Autonomous Two-Sided Self-Funding Arbitrage Cycle ============

    function test_twoSidedAutonomousRebalanceCycleZeroInitialReserve() public {
        vm.prank(lp);
        originRouter.deposit{value: 100 ether}(lp);
        vm.prank(lp);
        destRouter.deposit{value: 100 ether}(lp);

        assertEq(originRouter.incentiveReserve(), 0);
        assertEq(destRouter.incentiveReserve(), 0);

        // Step 1: Alice bridges 20 ETH Origin -> Dest, imbalancing BOTH chains.
        // - Origin (100 -> 120 > 100): 5 bps penalty = 0.01 ETH -> message = 19.99 ETH
        // - Dest (100 -> 80.01 < 100): 5 bps penalty on 19.99 ETH = 0.009995 ETH -> Bob gets 19.980005 ETH
        uint256 bobBefore = bob.balance;
        vm.prank(alice);
        originRouter.transferRemote{value: 20 ether}(
            DEST_DOMAIN,
            bob.addressToBytes32(),
            20 ether
        );

        TransferQuote memory inQuote = destRouter.quoteInboundTransfer(
            19.99 ether
        );
        assertEq(inQuote.penalty, 0.009995 ether);
        assertEq(inQuote.bonus, 0);
        assertEq(inQuote.outputAmount, 19.980005 ether);

        destMailbox.processNextInboundMessage();

        assertEq(bob.balance - bobBefore, 19.980005 ether);
        assertEq(originRouter.incentiveReserve(), 0.01 ether);
        assertEq(destRouter.incentiveReserve(), 0.009995 ether);
        assertEq(
            originRouter.activeCollateral() + destRouter.activeCollateral(),
            200 ether
        );

        // Step 2: Arbitrageur bridges 19.980005 ETH back from Dest -> Origin with zero seeded funds!
        // Captures BOTH Dest's originBonus AND Origin's destBonus, profiting ~0.019985 ETH!
        uint256 arbSend = 19.980005 ether;
        uint256 arbBefore = arb.balance;

        vm.prank(arb);
        destRouter.transferRemote{value: arbSend}(
            ORIGIN_DOMAIN,
            arb.addressToBytes32(),
            arbSend
        );
        originMailbox.processNextInboundMessage();

        uint256 arbAfter = arb.balance;
        assertGt(arbAfter, arbBefore);
        assertApproxEqAbs(arbAfter - arbBefore, 0.019985 ether, 1e13);

        // Both chains restored to ~100 ETH target and active collateral strictly conserved at 200 ETH!
        assertEq(
            originRouter.activeCollateral() + destRouter.activeCollateral(),
            200 ether
        );
        assertApproxEqAbs(originRouter.activeCollateral(), 100 ether, 1e14);
        assertApproxEqAbs(destRouter.activeCollateral(), 100 ether, 1e14);
    }

    // ============ Dynamic CMM Curve Scaling & Target Crossing ============

    function test_dynamicImbalanceScalingLinearRampAndSaturation() public {
        SpreadConfig memory cmmCfg = SpreadConfig({
            basePenaltyBps: 0,
            maxPenaltyBps: 100,
            baseBonusBps: 0,
            maxBonusBps: 100,
            lpFeeShareBps: 0,
            destinationSpreadEnabled: false
        });
        originRouter.setSpreadConfig(cmmCfg);

        vm.prank(lp);
        originRouter.deposit{value: 100 ether}(lp);

        // Deposit 50 ETH from 100 -> 150 (d goes 0 -> 50 on target=100):
        // Average rate on [0, 50] is (0 + 50)/2 = 25 bps -> penalty = 50 * 0.0025 = 0.125 ETH
        TransferQuote memory q1 = originRouter.quoteOutboundTransfer(50 ether);
        assertEq(q1.penalty, 0.125 ether);
        assertEq(q1.outputAmount, 49.875 ether);

        // Deposit 150 ETH from 100 -> 250 (d goes 0 -> 150 on target=100):
        // - Linear [0, 100] (100 ETH): avg rate 50 bps -> 0.5 ETH
        // - Capped [100, 150] (50 ETH): capped at 100 bps -> 0.5 ETH
        // Total penalty = 1.0 ETH!
        TransferQuote memory q2 = originRouter.quoteOutboundTransfer(150 ether);
        assertEq(q2.penalty, 1 ether);
        assertEq(q2.outputAmount, 149 ether);
    }

    function test_singleTransferCrossingTargetBothDirections() public {
        vm.prank(lp);
        originRouter.deposit{value: 90 ether}(lp);
        originRouter.fundIncentiveReserve{value: 1 ether}();

        // Deposit 30 ETH (90 -> 120, crossing 100): 10 ETH bonus (0.005) vs 20 ETH penalty (0.01) -> 0.005 penalty
        TransferQuote memory crossOut = originRouter.quoteOutboundTransfer(
            30 ether
        );
        assertEq(crossOut.penalty, 0.005 ether);
        assertEq(crossOut.bonus, 0);
        assertEq(crossOut.outputAmount, 29.995 ether);

        // Symmetric cross (90 -> 110, 20 ETH): 10 ETH bonus == 10 ETH penalty -> 0 net!
        TransferQuote memory symOut = originRouter.quoteOutboundTransfer(
            20 ether
        );
        assertEq(symOut.penalty, 0);
        assertEq(symOut.bonus, 0);
        assertEq(symOut.outputAmount, 20 ether);

        // Inbound crossing target on Destination: set Dest at 110 ETH (> 100 ETH target) with 1 ETH reserve
        vm.prank(lp);
        destRouter.deposit{value: 110 ether}(lp);
        destRouter.fundIncentiveReserve{value: 1 ether}();

        TransferQuote memory crossIn = destRouter.quoteInboundTransfer(
            30 ether
        );
        assertEq(crossIn.penalty, 0.005 ether);
        assertEq(crossIn.bonus, 0);
        assertEq(crossIn.outputAmount, 29.995 ether);

        TransferQuote memory netBonusIn = destRouter.quoteInboundTransfer(
            15 ether
        );
        assertEq(netBonusIn.penalty, 0);
        assertEq(netBonusIn.bonus, 0.0025 ether);
        assertEq(netBonusIn.outputAmount, 15.0025 ether);
    }

    // ============ LP Fee Share, useLpAssetsAsTarget & Reserve Isolation ============

    function test_lpFeeShareDistributesToLpsAndGuardsZeroSupply() public {
        SpreadConfig memory lpShareCfg = SpreadConfig({
            basePenaltyBps: 100, // 1%
            maxPenaltyBps: 100,
            baseBonusBps: 50,
            maxBonusBps: 50,
            lpFeeShareBps: 4_000, // 40% to LPs, 60% to incentiveReserve
            destinationSpreadEnabled: false
        });
        originRouter.setSpreadConfig(lpShareCfg);

        // Case A: When totalShares() == 0 (raw native transfer, no LP shares), 100% goes to incentiveReserve
        vm.deal(address(originRouter), 100 ether);
        vm.deal(address(destRouter), 100 ether);

        vm.prank(alice);
        originRouter.transferRemote{value: 10 ether}(
            DEST_DOMAIN,
            bob.addressToBytes32(),
            10 ether
        );
        assertEq(originRouter.totalAssets(), 0);
        assertEq(originRouter.incentiveReserve(), 0.1 ether);

        // Deposit edge cases
        vm.expectRevert(ISelfBalancingNativeRouter.InvalidRecipient.selector);
        originRouter.deposit{value: 1 ether}(address(0));

        vm.expectRevert(ISelfBalancingNativeRouter.ZeroDepositAmount.selector);
        originRouter.deposit{value: 0}(lp);

        // Case B: LP deposits 100 ETH -> totalShares() > 0; next 10 ETH penalty splits 40% LP / 60% reserve
        vm.prank(lp);
        uint256 shares = originRouter.deposit{value: 100 ether}(lp);
        assertGt(shares, 0);
        assertEq(originRouter.sharesOf(lp), shares);
        assertEq(originRouter.totalShares(), shares);
        assertEq(originRouter.totalAssets(), 100 ether);

        vm.prank(alice);
        originRouter.transferRemote{value: 10 ether}(
            DEST_DOMAIN,
            bob.addressToBytes32(),
            10 ether
        );
        // 0.1 ETH penalty -> 0.04 ETH accrued to LPs, 0.06 ETH added to incentiveReserve
        assertEq(originRouter.totalAssets(), 100.04 ether);
        assertEq(originRouter.incentiveReserve(), 0.16 ether);

        uint256 lpMax = originRouter.maxWithdraw(lp);
        assertApproxEqAbs(lpMax, 100.04 ether, 2);

        uint256 lpBefore = lp.balance;
        vm.prank(lp);
        originRouter.withdraw(lpMax, lp);
        assertEq(lp.balance - lpBefore, lpMax);
    }

    function test_useLpAssetsAsTargetAndLpWithdrawalCannotDrainReserve()
        public
    {
        originRouter.setUseLpAssetsAsTarget(true);
        assertTrue(originRouter.useLpAssetsAsTarget());
        assertEq(originRouter.maxWithdraw(alice), 0);

        vm.prank(lp);
        originRouter.deposit{value: 80 ether}(lp);
        assertEq(originRouter.effectiveTargetCollateral(), 80 ether);

        // Seed 10 ETH into incentiveReserve
        originRouter.fundIncentiveReserve{value: 10 ether}();
        assertEq(originRouter.activeCollateral(), 80 ether);
        assertEq(address(originRouter).balance, 90 ether);

        // Simulate 50 ETH of active collateral bridged out via Destination handle
        SpreadConfig memory noDestCfg = _defaultFiveBpsConfig(false);
        destRouter.setSpreadConfig(noDestCfg);
        originRouter.setSpreadConfig(noDestCfg);

        vm.prank(alice);
        destRouter.transferRemote{value: 50 ether}(
            ORIGIN_DOMAIN,
            bob.addressToBytes32(),
            50 ether
        );
        originMailbox.processNextInboundMessage();

        // Origin now has lpAssets = 80 ETH, activeCollateral = 30 ETH, incentiveReserve = 10 ETH, balance = 40 ETH
        assertEq(originRouter.activeCollateral(), 30 ether);
        assertEq(originRouter.incentiveReserve(), 10 ether);
        assertEq(originRouter.maxWithdraw(lp), 30 ether);

        // Withdraw edge cases
        vm.prank(lp);
        vm.expectRevert(ISelfBalancingNativeRouter.InvalidRecipient.selector);
        originRouter.withdraw(1 ether, address(0));

        vm.prank(lp);
        vm.expectRevert(ISelfBalancingNativeRouter.ZeroDepositAmount.selector);
        originRouter.withdraw(0, lp);

        // LP trying to withdraw 35 ETH (which would eat into the 10 ETH incentiveReserve!) MUST revert
        vm.prank(lp);
        vm.expectRevert(
            abi.encodeWithSelector(
                ISelfBalancingNativeRouter.InsufficientLpWithdraw.selector,
                35 ether,
                30 ether
            )
        );
        originRouter.withdraw(35 ether, lp);

        // LP can safely withdraw up to 30 ETH activeCollateral, leaving all 10 ETH incentiveReserve intact!
        vm.prank(lp);
        originRouter.withdraw(30 ether, lp);
        assertEq(originRouter.incentiveReserve(), 10 ether);
        assertEq(address(originRouter).balance, 10 ether);
    }

    // ============ Slippage, Scaling, IGP + LinearFee & Reserve Admin ============

    function test_slippageProtectionExternalFeesIgpAndScaling() public {
        TestInterchainGasPaymaster igp = new TestInterchainGasPaymaster();
        originRouter.setHook(address(igp));
        originRouter.setDestinationGas(DEST_DOMAIN, 100_000);

        LinearFee extFee = new LinearFee(
            address(0),
            0.02 ether,
            10 ether,
            address(this)
        );
        originRouter.setFeeRecipient(address(extFee));

        vm.prank(lp);
        originRouter.deposit{value: 100 ether}(lp);
        vm.prank(lp);
        destRouter.deposit{value: 100 ether}(lp);

        Quote[] memory quotes = originRouter.quoteTransferRemote(
            DEST_DOMAIN,
            bob.addressToBytes32(),
            10 ether
        );
        uint256 totalRequired = quotes[0].amount +
            quotes[1].amount +
            quotes[2].amount;

        // 10 ETH above target -> netLocalAmount = 9.995 ETH; demanding 9.996 ETH reverts with SlippageExceeded
        vm.prank(alice);
        vm.expectRevert(
            abi.encodeWithSelector(
                ISelfBalancingNativeRouter.SlippageExceeded.selector,
                9.995 ether,
                9.996 ether
            )
        );
        originRouter.transferRemoteWithMinOut{value: totalRequired}(
            DEST_DOMAIN,
            bob.addressToBytes32(),
            10 ether,
            9.996 ether
        );

        // Succeeds when minOutboundAmount <= 9.995 ether
        vm.prank(alice);
        originRouter.transferRemoteWithMinOut{value: totalRequired}(
            DEST_DOMAIN,
            bob.addressToBytes32(),
            10 ether,
            9.995 ether
        );
        assertEq(originRouter.incentiveReserve(), 0.005 ether);
        assertEq(address(extFee).balance, 0.01 ether);

        // Scaling router test (18 decimals -> 6 decimals: scaleNumerator=1, scaleDenominator=1e12)
        HypNativeSelfBalancing scaledOrigin = new HypNativeSelfBalancing(
            1,
            1e12,
            address(originMailbox)
        );
        scaledOrigin.initialize(
            address(0),
            address(0),
            address(this),
            100 ether,
            _defaultFiveBpsConfig(false)
        );
        vm.deal(address(scaledOrigin), 100 ether);
        TransferQuote memory sq = scaledOrigin.quoteOutboundTransfer(10 ether);
        assertEq(sq.outputAmount, 9.995 ether);
        assertEq(sq.messageAmount, 9_995_000);
    }

    function test_dustZeroOutboundInsufficientCollateralAndReserveAdmin()
        public
    {
        vm.deal(address(originRouter), 100 ether);

        // 1 wei over-target transfer gets 1 wei ceiling penalty -> 0 net outbound -> reverts ZeroNetTransferAmount
        vm.prank(alice);
        vm.expectRevert(
            ISelfBalancingNativeRouter.ZeroNetTransferAmount.selector
        );
        originRouter.transferRemote{value: 1}(
            DEST_DOMAIN,
            bob.addressToBytes32(),
            1
        );

        // 0-value transfer passes cleanly like HypNative
        vm.prank(alice);
        originRouter.transferRemote(DEST_DOMAIN, bob.addressToBytes32(), 0);
        destMailbox.processNextInboundMessage();

        // Destination InsufficientActiveCollateral guard
        vm.prank(alice);
        originRouter.transferRemote{value: 10 ether}(
            DEST_DOMAIN,
            bob.addressToBytes32(),
            10 ether
        );
        vm.expectRevert(
            abi.encodeWithSelector(
                ISelfBalancingNativeRouter
                    .InsufficientActiveCollateral
                    .selector,
                9.995 ether,
                0
            )
        );
        destMailbox.processNextInboundMessage();

        // Reserve management edge cases
        vm.expectRevert(ISelfBalancingNativeRouter.ZeroDepositAmount.selector);
        originRouter.fundIncentiveReserve{value: 0}();

        originRouter.fundIncentiveReserve{value: 2 ether}();
        uint256 avail = originRouter.incentiveReserve();
        assertGe(avail, 2 ether);

        vm.prank(alice);
        vm.expectRevert("Ownable: caller is not the owner");
        originRouter.withdrawIncentiveReserve(alice, 1 ether);

        vm.expectRevert(ISelfBalancingNativeRouter.InvalidRecipient.selector);
        originRouter.withdrawIncentiveReserve(address(0), 1 ether);

        vm.expectRevert(
            abi.encodeWithSelector(
                ISelfBalancingNativeRouter
                    .InsufficientIncentiveReserve
                    .selector,
                avail + 1,
                avail
            )
        );
        originRouter.withdrawIncentiveReserve(alice, avail + 1);

        uint256 aliceBefore = alice.balance;
        originRouter.withdrawIncentiveReserve(alice, 1 ether);
        assertEq(alice.balance - aliceBefore, 1 ether);
    }

    // ============ Reentrancy Guards ============

    function test_reentrancyBlockedAcrossAllPayoutCallbacks() public {
        ReentrantNativeActor attacker = new ReentrantNativeActor(
            destRouter,
            ORIGIN_DOMAIN
        );
        vm.deal(address(attacker), 50 ether);

        vm.prank(lp);
        originRouter.deposit{value: 100 ether}(lp);
        vm.prank(lp);
        destRouter.deposit{value: 100 ether}(lp);

        vm.prank(address(attacker));
        destRouter.deposit{value: 10 ether}(address(attacker));

        // 1. Re-enter transferRemote during _handle payout
        vm.prank(alice);
        originRouter.transferRemote{value: 5 ether}(
            DEST_DOMAIN,
            address(attacker).addressToBytes32(),
            5 ether
        );

        attacker.setAttack(1, true);
        vm.expectRevert(
            "Address: unable to send value, recipient may have reverted"
        );
        destMailbox.processNextInboundMessage();

        attacker.setAttack(1, false);
        destMailbox.processNextInboundMessage();
        assertEq(
            attacker.lastRevertSelector(),
            ReentrancyGuardTransient.ReentrancyGuardReentrantCall.selector
        );

        // 2. Re-enter withdraw during _handle payout
        vm.prank(alice);
        originRouter.transferRemote{value: 5 ether}(
            DEST_DOMAIN,
            address(attacker).addressToBytes32(),
            5 ether
        );
        attacker.setAttack(2, false);
        destMailbox.processNextInboundMessage();
        assertEq(
            attacker.lastRevertSelector(),
            ReentrancyGuardTransient.ReentrancyGuardReentrantCall.selector
        );

        // 3. Re-enter deposit during LP withdraw
        attacker.setAttack(3, false);
        vm.prank(address(attacker));
        destRouter.withdraw(1 ether, address(attacker));
        assertEq(
            attacker.lastRevertSelector(),
            ReentrancyGuardTransient.ReentrancyGuardReentrantCall.selector
        );

        // 4. Re-enter fundIncentiveReserve during LP withdraw
        attacker.setAttack(4, false);
        vm.prank(address(attacker));
        destRouter.withdraw(1 ether, address(attacker));
        assertEq(
            attacker.lastRevertSelector(),
            ReentrancyGuardTransient.ReentrancyGuardReentrantCall.selector
        );

        // 5. Re-enter transferRemote during withdrawIncentiveReserve
        ReentrantNativeActor originAttacker = new ReentrantNativeActor(
            originRouter,
            DEST_DOMAIN
        );
        vm.deal(address(originAttacker), 10 ether);
        originRouter.fundIncentiveReserve{value: 1 ether}();
        originAttacker.setAttack(1, false);
        originRouter.withdrawIncentiveReserve(
            address(originAttacker),
            0.5 ether
        );
        assertEq(
            originAttacker.lastRevertSelector(),
            ReentrancyGuardTransient.ReentrancyGuardReentrantCall.selector
        );
    }

    // ============ Fuzz Suite: Splitting Invariance & Round-Trip Solvency ============

    struct SplitFuzzInput {
        uint64 targetRaw;
        uint64 collateralRaw;
        uint64 a1Raw;
        uint64 a2Raw;
        uint16 basePenalty;
        uint16 maxPenalty;
        uint16 baseBonus;
        uint16 maxBonus;
    }

    struct RoundTripFuzzInput {
        uint64 targetRaw;
        uint64 initialRatioBps;
        uint64 amountRaw;
        uint16 basePen;
        uint16 maxPen;
        uint16 baseBon;
        uint16 maxBon;
    }

    function testFuzz_splittingNeverReducesPenaltyOrInflatesBonus(
        SplitFuzzInput memory f
    ) public {
        uint256 target = bound(uint256(f.targetRaw), 1e12, 1_000_000 ether);
        uint256 a1 = bound(uint256(f.a1Raw), 1e9, 100_000 ether);
        uint256 a2 = bound(uint256(f.a2Raw), 1e9, 100_000 ether);

        f.maxPenalty = uint16(bound(uint256(f.maxPenalty), 1, 2_000));
        f.basePenalty = uint16(bound(uint256(f.basePenalty), 0, f.maxPenalty));
        f.maxBonus = uint16(bound(uint256(f.maxBonus), 0, f.maxPenalty));
        f.baseBonus = uint16(
            bound(
                uint256(f.baseBonus),
                0,
                f.basePenalty < f.maxBonus ? f.basePenalty : f.maxBonus
            )
        );

        originRouter.setSpreadConfig(
            SpreadConfig({
                basePenaltyBps: f.basePenalty,
                maxPenaltyBps: f.maxPenalty,
                baseBonusBps: f.baseBonus,
                maxBonusBps: f.maxBonus,
                lpFeeShareBps: 0,
                destinationSpreadEnabled: false
            })
        );
        originRouter.setTargetCollateral(target);

        // Case 1: Surplus region -> super-additive penalty under tx splitting
        uint256 surplusStart = target +
            bound(uint256(f.collateralRaw), 0, target);
        vm.deal(address(originRouter), surplusStart);
        TransferQuote memory singlePen = originRouter.quoteOutboundTransfer(
            a1 + a2
        );
        TransferQuote memory part1Pen = originRouter.quoteOutboundTransfer(a1);
        vm.deal(address(originRouter), surplusStart + a1);
        TransferQuote memory part2Pen = originRouter.quoteOutboundTransfer(a2);
        assertGe(part1Pen.penalty + part2Pen.penalty, singlePen.penalty);

        // Case 2: Deficit region -> sub-additive bonus under tx splitting
        uint256 totalIn = a1 + a2;
        if (totalIn * 2 < target) {
            vm.deal(address(originRouter), 0);
            originRouter.fundIncentiveReserve{value: totalIn}();
            uint256 deficitStart = bound(
                uint256(f.collateralRaw),
                0,
                target - totalIn * 2
            );
            vm.deal(address(originRouter), totalIn + deficitStart);

            TransferQuote memory singleBon = originRouter.quoteOutboundTransfer(
                totalIn
            );
            TransferQuote memory p1Bon = originRouter.quoteOutboundTransfer(a1);
            vm.deal(
                address(originRouter),
                totalIn + deficitStart + p1Bon.outputAmount
            );
            TransferQuote memory p2Bon = originRouter.quoteOutboundTransfer(a2);

            assertLe(p1Bon.bonus + p2Bon.bonus, singleBon.bonus);
        }
    }

    function testFuzz_roundTripCannotProfitAndConservesGlobalCollateral(
        RoundTripFuzzInput memory f
    ) public {
        uint256 target = bound(uint256(f.targetRaw), 10 ether, 1_000 ether);
        uint256 cA = (target *
            bound(uint256(f.initialRatioBps), 2_000, 18_000)) / 10_000;
        uint256 cB = 2 * target - cA;
        uint256 maxLegAmount = (cA < cB ? cA : cB) / 2;
        uint256 amount = bound(uint256(f.amountRaw), 0.01 ether, maxLegAmount);

        f.maxPen = uint16(bound(uint256(f.maxPen), 5, 1_000));
        f.basePen = uint16(bound(uint256(f.basePen), 1, f.maxPen));
        f.maxBon = uint16(bound(uint256(f.maxBon), 0, f.maxPen));
        f.baseBon = uint16(
            bound(
                uint256(f.baseBon),
                0,
                f.basePen < f.maxBon ? f.basePen : f.maxBon
            )
        );

        SpreadConfig memory cfg = SpreadConfig({
            basePenaltyBps: f.basePen,
            maxPenaltyBps: f.maxPen,
            baseBonusBps: f.baseBon,
            maxBonusBps: f.maxBon,
            lpFeeShareBps: 0,
            destinationSpreadEnabled: true
        });
        originRouter.setSpreadConfig(cfg);
        destRouter.setSpreadConfig(cfg);
        originRouter.setTargetCollateral(target);
        destRouter.setTargetCollateral(target);

        vm.deal(address(originRouter), 0);
        vm.deal(address(destRouter), 0);
        originRouter.fundIncentiveReserve{value: 2 ether}();
        destRouter.fundIncentiveReserve{value: 2 ether}();
        vm.deal(address(originRouter), 2 ether + cA);
        vm.deal(address(destRouter), 2 ether + cB);

        uint256 initialGlobalActive = originRouter.activeCollateral() +
            destRouter.activeCollateral();
        assertEq(initialGlobalActive, 2 * target);

        vm.deal(arb, amount + 100 ether);
        uint256 arbStart = arb.balance;

        // Leg 1: Origin -> Dest
        vm.prank(arb);
        originRouter.transferRemote{value: amount}(
            DEST_DOMAIN,
            arb.addressToBytes32(),
            amount
        );
        destMailbox.processNextInboundMessage();

        uint256 receivedOnDest = arb.balance - (arbStart - amount);

        // Leg 2: Immediate round-trip Dest -> Origin with exact receivedOnDest
        vm.prank(arb);
        destRouter.transferRemote{value: receivedOnDest}(
            ORIGIN_DOMAIN,
            arb.addressToBytes32(),
            receivedOnDest
        );
        originMailbox.processNextInboundMessage();

        // Invariant 1: Round-trip A -> B -> A NEVER extracts net profit!
        assertLe(arb.balance, arbStart);

        // Invariant 2: Global active collateral across both chains is strictly conserved!
        assertEq(
            originRouter.activeCollateral() + destRouter.activeCollateral(),
            initialGlobalActive
        );

        // Invariant 3: Physical balance always covers incentiveReserve on every chain!
        assertGe(
            address(originRouter).balance,
            originRouter.incentiveReserve()
        );
        assertGe(address(destRouter).balance, destRouter.incentiveReserve());
    }
}
