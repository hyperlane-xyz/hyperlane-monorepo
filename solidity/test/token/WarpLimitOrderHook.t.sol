// SPDX-License-Identifier: MIT OR Apache-2.0
pragma solidity >=0.8.0;

import "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Address} from "@openzeppelin/contracts/utils/Address.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {TransparentUpgradeableProxy} from "@openzeppelin/contracts/proxy/transparent/TransparentUpgradeableProxy.sol";

import {BalanceDelta, BeforeSwapDelta, Currency, HookPermissions, IHooks, IPoolManager, IUnlockCallback, ModifyLiquidityParams, PoolId, PoolKey, SwapParams, balanceDeltaAmount0, balanceDeltaAmount1, toBalanceDelta} from "../../contracts/interfaces/uniswap/IUniswapV4LimitOrder.sol";
import {WarpLimitOrderHook} from "../../contracts/token/extensions/WarpLimitOrderHook.sol";

import {MockMailbox} from "../../contracts/mock/MockMailbox.sol";
import {ERC20Test} from "../../contracts/test/ERC20Test.sol";
import {TestPostDispatchHook} from "../../contracts/test/TestPostDispatchHook.sol";
import {TestInterchainGasPaymaster} from "../../contracts/test/TestInterchainGasPaymaster.sol";
import {InterchainGasPaymaster} from "../../contracts/hooks/igp/InterchainGasPaymaster.sol";
import {StorageGasOracle} from "../../contracts/hooks/igp/StorageGasOracle.sol";
import {TestIsm} from "../../contracts/test/TestIsm.sol";
import {GasRouter} from "../../contracts/client/GasRouter.sol";
import {HypERC20} from "../../contracts/token/HypERC20.sol";
import {HypERC20Collateral} from "../../contracts/token/HypERC20Collateral.sol";
import {HypNative} from "../../contracts/token/HypNative.sol";
import {LinearFee} from "../../contracts/token/fees/LinearFee.sol";
import {TypeCasts} from "../../contracts/libs/TypeCasts.sol";

library TestTickMath {
    int24 internal constant MIN_TICK = -887272;
    int24 internal constant MAX_TICK = -MIN_TICK;
    uint256 internal constant Q96 = 0x1000000000000000000000000;

    function getSqrtRatioAtTick(
        int24 tick
    ) internal pure returns (uint160 sqrtPriceX96) {
        unchecked {
            uint256 absTick = tick < 0
                ? uint256(uint24(-tick))
                : uint256(uint24(tick));
            require(absTick <= uint256(int256(MAX_TICK)), "T");

            uint256 ratio = absTick & 0x1 != 0
                ? 0xfffcb933bd6fad37aa2d162d1a594001
                : 0x100000000000000000000000000000000;
            if (absTick & 0x2 != 0)
                ratio = (ratio * 0xfff97272373d413259a46990580e213a) >> 128;
            if (absTick & 0x4 != 0)
                ratio = (ratio * 0xfff2e50f5f656932ef12357cf3c7fdcc) >> 128;
            if (absTick & 0x8 != 0)
                ratio = (ratio * 0xffe5caca7e10e4e61c3624eaa0941cd0) >> 128;
            if (absTick & 0x10 != 0)
                ratio = (ratio * 0xffcb9843d60f6159c9db58835c926644) >> 128;
            if (absTick & 0x20 != 0)
                ratio = (ratio * 0xff973b41fa98c081472e6896dfb254c0) >> 128;
            if (absTick & 0x40 != 0)
                ratio = (ratio * 0xff2ea16466c96a3843ec78b326b52861) >> 128;
            if (absTick & 0x80 != 0)
                ratio = (ratio * 0xfe5dee046a99a2a811c461f1969c3053) >> 128;
            if (absTick & 0x100 != 0)
                ratio = (ratio * 0xfcbe86c7900a88aedcffc83b479aa3a4) >> 128;
            if (absTick & 0x200 != 0)
                ratio = (ratio * 0xf987a7253ac413176f2b074cf7815e54) >> 128;
            if (absTick & 0x400 != 0)
                ratio = (ratio * 0xf3392b0822b70005940c7a398e4b70f3) >> 128;
            if (absTick & 0x800 != 0)
                ratio = (ratio * 0xe7159475a2c29b7443b29c7fa6e889d9) >> 128;
            if (absTick & 0x1000 != 0)
                ratio = (ratio * 0xd097f3bdfd2022b8845ad8f792aa5825) >> 128;
            if (absTick & 0x2000 != 0)
                ratio = (ratio * 0xa9f746462d870fdf8a65dc1f90e061e5) >> 128;
            if (absTick & 0x4000 != 0)
                ratio = (ratio * 0x70d869a156d2a1b890bb3df62baf32f7) >> 128;
            if (absTick & 0x8000 != 0)
                ratio = (ratio * 0x31be135f97d08fd981231505542fcfa6) >> 128;
            if (absTick & 0x10000 != 0)
                ratio = (ratio * 0x9aa508b5b7a84e1c677de54f3e99bc9) >> 128;
            if (absTick & 0x20000 != 0)
                ratio = (ratio * 0x5d6af8dedb81196699c329225ee604) >> 128;
            if (absTick & 0x40000 != 0)
                ratio = (ratio * 0x2216e584f5fa1ea926041bedfe98) >> 128;
            if (absTick & 0x80000 != 0)
                ratio = (ratio * 0x48a170391f7dc42444e8fa2) >> 128;

            if (tick > 0) ratio = type(uint256).max / ratio;

            sqrtPriceX96 = uint160(
                (ratio >> 32) + (ratio % (1 << 32) == 0 ? 0 : 1)
            );
        }
    }

    function getAmount0Delta(
        uint160 sqrtPriceAX96,
        uint160 sqrtPriceBX96,
        uint128 liquidity,
        bool roundUp
    ) internal pure returns (uint256) {
        if (sqrtPriceAX96 > sqrtPriceBX96) {
            (sqrtPriceAX96, sqrtPriceBX96) = (sqrtPriceBX96, sqrtPriceAX96);
        }
        uint256 numerator1 = uint256(liquidity) << 96;
        uint256 numerator2 = sqrtPriceBX96 - sqrtPriceAX96;
        if (roundUp) {
            return
                Math.mulDiv(
                    Math.mulDiv(
                        numerator1,
                        numerator2,
                        sqrtPriceBX96,
                        Math.Rounding.Up
                    ),
                    1,
                    sqrtPriceAX96,
                    Math.Rounding.Up
                );
        }
        return
            Math.mulDiv(numerator1, numerator2, sqrtPriceBX96) / sqrtPriceAX96;
    }

    function getAmount1Delta(
        uint160 sqrtPriceAX96,
        uint160 sqrtPriceBX96,
        uint128 liquidity,
        bool roundUp
    ) internal pure returns (uint256) {
        if (sqrtPriceAX96 > sqrtPriceBX96) {
            (sqrtPriceAX96, sqrtPriceBX96) = (sqrtPriceBX96, sqrtPriceAX96);
        }
        return
            Math.mulDiv(
                liquidity,
                sqrtPriceBX96 - sqrtPriceAX96,
                Q96,
                roundUp ? Math.Rounding.Up : Math.Rounding.Down
            );
    }
}

/**
 * @notice Stateful Uniswap v4 singleton PoolManager harness with real concentrated-liquidity
 *         sqrtPrice math, flash accounting (unlock / sync / settle / take), LP fee simulation,
 *         and canonical POOLS_SLOT = 6 extsload layout matching Uniswap v4 core StateLibrary.
 */
contract MockUniswapV4PoolManager is IPoolManager {
    using SafeERC20 for IERC20;
    using Address for address payable;

    bytes32 internal constant POOLS_SLOT = bytes32(uint256(6));

    struct PositionState {
        uint128 liquidity;
        uint128 fee0PerLiquidityX64;
        uint128 fee1PerLiquidityX64;
    }

    mapping(bytes32 slot => bytes32 value) internal _rawSlots;
    mapping(bytes32 posKey => PositionState pos) public positions;

    bool public isUnlocked;
    address public unlockCaller;
    Currency public syncedCurrency;
    uint256 public syncedReserves;
    bool public hasSynced;

    mapping(address caller => mapping(address currency => int256 delta))
        public currencyDelta;

    function extsload(bytes32 slot) external view override returns (bytes32) {
        return _rawSlots[slot];
    }

    function initializePool(PoolKey calldata key, int24 initialTick) external {
        bytes32 poolId = keccak256(abi.encode(key));
        uint160 sqrtPriceX96 = TestTickMath.getSqrtRatioAtTick(initialTick);
        _writeSlot0(poolId, sqrtPriceX96, initialTick, key.fee);

        if (address(key.hooks) != address(0)) {
            bytes4 sel = key.hooks.afterInitialize(
                msg.sender,
                key,
                sqrtPriceX96,
                initialTick
            );
            require(
                sel == IHooks.afterInitialize.selector,
                "invalid afterInitialize selector"
            );
        }
    }

    function accruePositionFees(
        PoolKey calldata key,
        address owner,
        int24 tickLower,
        int24 tickUpper,
        bytes32 salt,
        uint128 fee0Amount,
        uint128 fee1Amount
    ) external {
        bytes32 poolId = keccak256(abi.encode(key));
        bytes32 posKey = keccak256(
            abi.encodePacked(poolId, owner, tickLower, tickUpper, salt)
        );
        PositionState storage pos = positions[posKey];
        require(pos.liquidity > 0, "empty position");
        if (fee0Amount > 0) {
            pos.fee0PerLiquidityX64 += uint128(
                (uint256(fee0Amount) << 64) / pos.liquidity
            );
        }
        if (fee1Amount > 0) {
            pos.fee1PerLiquidityX64 += uint128(
                (uint256(fee1Amount) << 64) / pos.liquidity
            );
        }
    }

    function executeSwapToTick(PoolKey calldata key, int24 newTick) external {
        require(!isUnlocked, "already unlocked");
        isUnlocked = true;
        unlockCaller = msg.sender;

        bytes32 poolId = keccak256(abi.encode(key));
        (, int24 oldTick) = _readSlot0(poolId);
        uint160 newSqrtPriceX96 = TestTickMath.getSqrtRatioAtTick(newTick);
        _writeSlot0(poolId, newSqrtPriceX96, newTick, key.fee);

        SwapParams memory params = SwapParams({
            zeroForOne: newTick < oldTick,
            amountSpecified: -1e18,
            sqrtPriceLimitX96: newSqrtPriceX96
        });

        if (address(key.hooks) != address(0)) {
            (bytes4 sel, ) = key.hooks.afterSwap(
                msg.sender,
                key,
                params,
                toBalanceDelta(0, 0),
                ""
            );
            require(sel == IHooks.afterSwap.selector, "invalid afterSwap");
        }

        require(
            currencyDelta[address(key.hooks)][Currency.unwrap(key.currency0)] ==
                0 &&
                currencyDelta[address(key.hooks)][
                    Currency.unwrap(key.currency1)
                ] ==
                0,
            "hook delta not settled"
        );

        isUnlocked = false;
        unlockCaller = address(0);
    }

    function unlock(
        bytes calldata data
    ) external override returns (bytes memory result) {
        require(!isUnlocked, "already unlocked");
        isUnlocked = true;
        unlockCaller = msg.sender;

        result = IUnlockCallback(msg.sender).unlockCallback(data);

        isUnlocked = false;
        unlockCaller = address(0);
    }

    function modifyLiquidity(
        PoolKey calldata key,
        ModifyLiquidityParams calldata params,
        bytes calldata
    )
        external
        override
        returns (BalanceDelta callerDelta, BalanceDelta feesAccrued)
    {
        require(isUnlocked, "not unlocked");
        bytes32 poolId = keccak256(abi.encode(key));
        return _modifyLiquidityInternal(poolId, key, params);
    }

    function _modifyLiquidityInternal(
        bytes32 poolId,
        PoolKey calldata key,
        ModifyLiquidityParams calldata params
    ) internal returns (BalanceDelta callerDelta, BalanceDelta feesAccrued) {
        (uint160 sqrtPriceX96, int24 currentTick) = _readSlot0(poolId);
        require(sqrtPriceX96 != 0, "pool not initialized");

        (uint256 amt0, uint256 amt1) = _computeAmountsForTick(
            currentTick,
            sqrtPriceX96,
            params
        );

        (callerDelta, feesAccrued) = _applyPositionChange(
            _posKey(poolId, msg.sender, params),
            params.liquidityDelta,
            amt0,
            amt1
        );

        currencyDelta[msg.sender][
            Currency.unwrap(key.currency0)
        ] += balanceDeltaAmount0(callerDelta);
        currencyDelta[msg.sender][
            Currency.unwrap(key.currency1)
        ] += balanceDeltaAmount1(callerDelta);
    }

    function _applyPositionChange(
        bytes32 posKey,
        int256 liquidityDelta,
        uint256 amt0,
        uint256 amt1
    ) internal returns (BalanceDelta callerDelta, BalanceDelta feesAccrued) {
        PositionState storage pos = positions[posKey];
        if (liquidityDelta > 0) {
            pos.liquidity += uint128(uint256(liquidityDelta));
            callerDelta = toBalanceDelta(
                -int128(uint128(amt0)),
                -int128(uint128(amt1))
            );
        } else {
            uint128 absLiq = uint128(uint256(-liquidityDelta));
            uint256 accrued0 = (uint256(pos.fee0PerLiquidityX64) * absLiq) >>
                64;
            uint256 accrued1 = (uint256(pos.fee1PerLiquidityX64) * absLiq) >>
                64;
            pos.liquidity -= absLiq;
            if (pos.liquidity == 0) {
                pos.fee0PerLiquidityX64 = 0;
                pos.fee1PerLiquidityX64 = 0;
            }
            feesAccrued = toBalanceDelta(
                int128(uint128(accrued0)),
                int128(uint128(accrued1))
            );
            callerDelta = toBalanceDelta(
                int128(uint128(amt0 + accrued0)),
                int128(uint128(amt1 + accrued1))
            );
        }
    }

    function sync(Currency currency) external override {
        require(isUnlocked, "not unlocked");
        syncedCurrency = currency;
        address token = Currency.unwrap(currency);
        syncedReserves = token == address(0)
            ? address(this).balance
            : IERC20(token).balanceOf(address(this));
        hasSynced = true;
    }

    function settle() external payable override returns (uint256 paid) {
        require(isUnlocked, "not unlocked");
        if (msg.value > 0) {
            paid = msg.value;
            currencyDelta[msg.sender][address(0)] += int256(paid);
            hasSynced = false;
            return paid;
        }
        require(hasSynced, "not synced");
        address token = Currency.unwrap(syncedCurrency);
        uint256 currentBalance = IERC20(token).balanceOf(address(this));
        paid = currentBalance - syncedReserves;
        currencyDelta[msg.sender][token] += int256(paid);
        hasSynced = false;
    }

    function take(
        Currency currency,
        address to,
        uint256 amount
    ) external override {
        require(isUnlocked, "not unlocked");
        address token = Currency.unwrap(currency);
        currencyDelta[msg.sender][token] -= int256(amount);
        if (token == address(0)) {
            payable(to).sendValue(amount);
        } else {
            IERC20(token).safeTransfer(to, amount);
        }
    }

    function _computeAmountsForTick(
        int24 currentTick,
        uint160 sqrtPriceX96,
        ModifyLiquidityParams calldata params
    ) internal pure returns (uint256 amt0, uint256 amt1) {
        bool roundUp = params.liquidityDelta > 0;
        uint128 liquidity = roundUp
            ? uint128(uint256(params.liquidityDelta))
            : uint128(uint256(-params.liquidityDelta));
        uint160 sqrtLower = TestTickMath.getSqrtRatioAtTick(params.tickLower);
        uint160 sqrtUpper = TestTickMath.getSqrtRatioAtTick(params.tickUpper);
        if (currentTick < params.tickLower) {
            amt0 = TestTickMath.getAmount0Delta(
                sqrtLower,
                sqrtUpper,
                liquidity,
                roundUp
            );
        } else if (currentTick < params.tickUpper) {
            amt0 = TestTickMath.getAmount0Delta(
                sqrtPriceX96,
                sqrtUpper,
                liquidity,
                roundUp
            );
            amt1 = TestTickMath.getAmount1Delta(
                sqrtLower,
                sqrtPriceX96,
                liquidity,
                roundUp
            );
        } else {
            amt1 = TestTickMath.getAmount1Delta(
                sqrtLower,
                sqrtUpper,
                liquidity,
                roundUp
            );
        }
    }

    function _posKey(
        bytes32 poolId,
        address owner,
        ModifyLiquidityParams calldata params
    ) internal pure returns (bytes32) {
        return
            keccak256(
                abi.encodePacked(
                    poolId,
                    owner,
                    params.tickLower,
                    params.tickUpper,
                    params.salt
                )
            );
    }

    function _poolStateSlot(bytes32 poolId) internal pure returns (bytes32) {
        return keccak256(abi.encodePacked(poolId, POOLS_SLOT));
    }

    function _writeSlot0(
        bytes32 poolId,
        uint160 sqrtPriceX96,
        int24 tick,
        uint24 lpFee
    ) internal {
        uint256 packed = uint256(sqrtPriceX96) |
            (uint256(uint24(tick)) << 160) |
            (uint256(lpFee) << 208);
        _rawSlots[_poolStateSlot(poolId)] = bytes32(packed);
    }

    function _readSlot0(
        bytes32 poolId
    ) internal view returns (uint160 sqrtPriceX96, int24 tick) {
        uint256 packed = uint256(_rawSlots[_poolStateSlot(poolId)]);
        sqrtPriceX96 = uint160(packed);
        tick = int24(uint24(packed >> 160));
    }

    receive() external payable {}
}

contract ReentrantRefundReceiver {
    WarpLimitOrderHook public immutable hook;
    uint256 public targetOrderId;
    bool public attackCancel;

    constructor(WarpLimitOrderHook _hook) {
        hook = _hook;
    }

    function configure(uint256 _orderId, bool _attackCancel) external {
        targetOrderId = _orderId;
        attackCancel = _attackCancel;
    }

    receive() external payable {
        if (attackCancel) {
            hook.cancelOrder(targetOrderId);
        } else {
            hook.fulfillOrder(targetOrderId);
        }
    }
}

contract WarpLimitOrderHookTest is Test {
    using TypeCasts for address;

    uint32 internal constant ORIGIN_DOMAIN = 11;
    uint32 internal constant DEST_DOMAIN = 22;
    uint8 internal constant DECIMALS = 18;
    uint256 internal constant SCALE = 1;
    uint256 internal constant INITIAL_SUPPLY = 10_000_000e18;
    uint256 internal constant DEST_GAS_LIMIT = 100_000;
    int24 internal constant TICK_SPACING = 10;

    address internal constant ALICE = address(0x10000001);
    address internal constant BOB = address(0x10000002);
    address internal constant CAROL = address(0x10000003);
    address internal constant RELAYER = address(0x10000004);
    address internal constant PROXY_ADMIN = address(0x10000005);

    MockUniswapV4PoolManager internal poolManager;
    WarpLimitOrderHook internal hook;

    MockMailbox internal originMailbox;
    MockMailbox internal destMailbox;
    TestPostDispatchHook internal noopHook;
    TestInterchainGasPaymaster internal igp;
    TestIsm internal ism;

    ERC20Test internal token0;
    ERC20Test internal token1;

    HypERC20Collateral internal originRouter0;
    HypERC20 internal destRouter0;

    HypERC20Collateral internal originRouter1;
    HypERC20 internal destRouter1;

    PoolKey internal poolKey;

    function setUp() public {
        originMailbox = new MockMailbox(ORIGIN_DOMAIN);
        destMailbox = new MockMailbox(DEST_DOMAIN);
        originMailbox.addRemoteMailbox(DEST_DOMAIN, destMailbox);
        destMailbox.addRemoteMailbox(ORIGIN_DOMAIN, originMailbox);

        noopHook = new TestPostDispatchHook();
        igp = new TestInterchainGasPaymaster();
        ism = new TestIsm();

        originMailbox.setDefaultHook(address(igp));
        originMailbox.setRequiredHook(address(noopHook));
        originMailbox.setDefaultIsm(address(ism));

        destMailbox.setDefaultHook(address(noopHook));
        destMailbox.setRequiredHook(address(noopHook));
        destMailbox.setDefaultIsm(address(ism));

        ERC20Test rawA = new ERC20Test(
            "Token A",
            "TKNA",
            INITIAL_SUPPLY,
            DECIMALS
        );
        ERC20Test rawB = new ERC20Test(
            "Token B",
            "TKNB",
            INITIAL_SUPPLY,
            DECIMALS
        );
        if (address(rawA) < address(rawB)) {
            token0 = rawA;
            token1 = rawB;
        } else {
            token0 = rawB;
            token1 = rawA;
        }

        (originRouter0, destRouter0) = _deployWarpRoutePair(
            token0,
            "Wrapped Token0",
            "wTKN0"
        );
        (originRouter1, destRouter1) = _deployWarpRoutePair(
            token1,
            "Wrapped Token1",
            "wTKN1"
        );

        poolManager = new MockUniswapV4PoolManager();
        hook = new WarpLimitOrderHook(poolManager, address(this));

        hook.setAllowedWarpRouter(
            address(token0),
            address(originRouter0),
            true
        );
        hook.setAllowedWarpRouter(
            address(token1),
            address(originRouter1),
            true
        );

        // Seed poolManager with liquidity reserves so swaps can pay out matched limit orders
        token0.mintTo(address(poolManager), INITIAL_SUPPLY);
        token1.mintTo(address(poolManager), INITIAL_SUPPLY);

        token0.transfer(ALICE, 100_000e18);
        token1.transfer(ALICE, 100_000e18);
        token0.transfer(CAROL, 100_000e18);
        token1.transfer(CAROL, 100_000e18);

        vm.deal(ALICE, 100 ether);
        vm.deal(CAROL, 100 ether);
        vm.deal(RELAYER, 100 ether);

        poolKey = PoolKey({
            currency0: Currency.wrap(address(token0)),
            currency1: Currency.wrap(address(token1)),
            fee: 3000,
            tickSpacing: TICK_SPACING,
            hooks: IHooks(address(hook))
        });

        poolManager.initializePool(poolKey, 0);
    }

    function _deployWarpRoutePair(
        ERC20Test underlying,
        string memory synthName,
        string memory synthSymbol
    ) internal returns (HypERC20Collateral originRouter, HypERC20 destRouter) {
        originRouter = new HypERC20Collateral(
            address(underlying),
            SCALE,
            SCALE,
            address(originMailbox)
        );
        originRouter.initialize(address(igp), address(ism), address(this));

        HypERC20 impl = new HypERC20(
            DECIMALS,
            SCALE,
            SCALE,
            address(destMailbox)
        );
        TransparentUpgradeableProxy proxy = new TransparentUpgradeableProxy(
            address(impl),
            PROXY_ADMIN,
            abi.encodeWithSelector(
                HypERC20.initialize.selector,
                0,
                synthName,
                synthSymbol,
                address(noopHook),
                address(ism),
                address(this)
            )
        );
        destRouter = HypERC20(address(proxy));

        originRouter.enrollRemoteRouter(
            DEST_DOMAIN,
            address(destRouter).addressToBytes32()
        );
        destRouter.enrollRemoteRouter(
            ORIGIN_DOMAIN,
            address(originRouter).addressToBytes32()
        );

        GasRouter.GasRouterConfig[]
            memory gasConfigs = new GasRouter.GasRouterConfig[](1);
        gasConfigs[0] = GasRouter.GasRouterConfig({
            domain: DEST_DOMAIN,
            gas: DEST_GAS_LIMIT
        });
        originRouter.setDestinationGas(gasConfigs);
    }

    function _expectedGasPayment() internal view returns (uint256) {
        return igp.quoteGasPayment(DEST_DOMAIN, DEST_GAS_LIMIT);
    }

    function test_zeroForOne_escrowMatchAndCrossChainFulfill() public {
        uint128 liquidity = 10e18;
        int24 targetTick = 20; // [20, 30], current tick is 0 (< 20)
        uint256 gasDeposit = _expectedGasPayment() + 0.05 ether;

        vm.startPrank(ALICE);
        token0.approve(address(hook), type(uint256).max);
        (uint256 orderId, uint256 amountIn) = hook.placeOrder{
            value: gasDeposit
        }(
            WarpLimitOrderHook.PlaceOrderParams({
                key: poolKey,
                tickLower: targetTick,
                zeroForOne: true,
                liquidity: liquidity,
                minAmountOut: 1,
                destinationDomain: DEST_DOMAIN,
                recipient: BOB.addressToBytes32(),
                warpRouter: address(originRouter1),
                refundAddress: ALICE
            })
        );
        vm.stopPrank();

        assertGt(amountIn, 0);
        assertEq(token0.balanceOf(ALICE), 100_000e18 - amountIn);

        // Partial swap into [20, 30] at tick = 25 must NOT fill the order yet
        poolManager.executeSwapToTick(poolKey, 25);
        (bool readyMidSwap, , , , ) = hook.quoteFulfillOrder(orderId);
        assertFalse(readyMidSwap);

        // Swap crosses completely to tick = 30 (>= tickUpper = 30): afterSwap withdraws token1 into escrow
        poolManager.executeSwapToTick(poolKey, 30);

        // Even if price later reverses back down to 0, order remains matched and locked in escrow!
        poolManager.executeSwapToTick(poolKey, 0);

        (
            bool ready,
            uint256 grossOut,
            uint256 bridgeOut,
            uint256 gasReq,
            uint256 topUpReq
        ) = hook.quoteFulfillOrder(orderId);
        assertTrue(ready);
        assertGt(grossOut, 0);
        assertEq(bridgeOut, grossOut);
        assertEq(gasReq, _expectedGasPayment());
        assertEq(topUpReq, 0);

        uint256 aliceEthBefore = ALICE.balance;
        uint256 relayerEthBefore = RELAYER.balance;

        // Relayer fulfills the matched order cross-chain and delivers the Hyperlane message
        vm.prank(RELAYER);
        (, uint256 bridgedAmount) = hook.fulfillOrder(orderId);
        assertEq(bridgedAmount, grossOut);

        // Excess gasDeposit refunded to ALICE; RELAYER spent 0 ETH
        assertEq(ALICE.balance - aliceEthBefore, 0.05 ether);
        assertEq(RELAYER.balance, relayerEthBefore);

        // Hyperlane relayer processes message on destination chain
        destMailbox.processNextInboundMessage();
        assertEq(destRouter1.balanceOf(BOB), grossOut);
    }

    function test_oneForZero_negativeTicksAndLpFeeAccrual() public {
        // Re-initialize a second pool at tick = -50 and place a oneForZero order at [-80, -70]
        PoolKey memory negPoolKey = PoolKey({
            currency0: Currency.wrap(address(token0)),
            currency1: Currency.wrap(address(token1)),
            fee: 500,
            tickSpacing: TICK_SPACING,
            hooks: IHooks(address(hook))
        });
        poolManager.initializePool(negPoolKey, -50);

        uint128 liquidity = 25e18;
        int24 targetTick = -80; // [-80, -70], current tick -50 >= -70

        vm.startPrank(ALICE);
        token1.approve(address(hook), type(uint256).max);
        (uint256 orderId, uint256 amountIn) = hook.placeOrder{
            value: _expectedGasPayment()
        }(
            WarpLimitOrderHook.PlaceOrderParams({
                key: negPoolKey,
                tickLower: targetTick,
                zeroForOne: false,
                liquidity: liquidity,
                minAmountOut: 1,
                destinationDomain: DEST_DOMAIN,
                recipient: BOB.addressToBytes32(),
                warpRouter: address(originRouter0),
                refundAddress: ALICE
            })
        );
        vm.stopPrank();
        assertGt(amountIn, 0);

        (, uint256 epochId, , , , , , , , , ) = hook.orders(orderId);

        // Simulate LP swap fees earned in token0 while crossing [-80, -70]
        uint128 lpFeeBonus = 0.25e18;
        poolManager.accruePositionFees(
            negPoolKey,
            address(hook),
            -80,
            -70,
            bytes32(epochId),
            lpFeeBonus,
            0
        );

        // Swap to exact tickLower (-80) must NOT fill oneForZero (needs strictly < -80)
        poolManager.executeSwapToTick(negPoolKey, -80);
        (bool readyAtBoundary, , , , ) = hook.quoteFulfillOrder(orderId);
        assertFalse(readyAtBoundary);

        // Swap to -81 (< -80) completes crossing
        poolManager.executeSwapToTick(negPoolKey, -81);
        (bool readyAfterCross, uint256 grossOut, , , ) = hook.quoteFulfillOrder(
            orderId
        );
        assertTrue(readyAfterCross);

        uint256 principalOut = TestTickMath.getAmount0Delta(
            TestTickMath.getSqrtRatioAtTick(-80),
            TestTickMath.getSqrtRatioAtTick(-70),
            liquidity,
            false
        );
        assertApproxEqAbs(grossOut, principalOut + lpFeeBonus, 2);

        vm.prank(RELAYER);
        hook.fulfillOrder(orderId);
        destMailbox.processNextInboundMessage();

        assertEq(destRouter0.balanceOf(BOB), grossOut);
    }

    function test_multiMakerEpochBatchingAndDustFreeProRataFulfill() public {
        int24 targetTick = 40;
        uint128 aliceLiq = 10e18;
        uint128 carolLiq = 20e18;
        uint256 gasReq = _expectedGasPayment();

        vm.startPrank(ALICE);
        token0.approve(address(hook), type(uint256).max);
        (uint256 aliceOrderId, ) = hook.placeOrder{value: 0}(
            WarpLimitOrderHook.PlaceOrderParams({
                key: poolKey,
                tickLower: targetTick,
                zeroForOne: true,
                liquidity: aliceLiq,
                minAmountOut: 1,
                destinationDomain: DEST_DOMAIN,
                recipient: ALICE.addressToBytes32(),
                warpRouter: address(originRouter1),
                refundAddress: ALICE
            })
        );
        vm.stopPrank();

        vm.startPrank(CAROL);
        token0.approve(address(hook), type(uint256).max);
        (uint256 carolOrderId, ) = hook.placeOrder{value: gasReq}(
            WarpLimitOrderHook.PlaceOrderParams({
                key: poolKey,
                tickLower: targetTick,
                zeroForOne: true,
                liquidity: carolLiq,
                minAmountOut: 1,
                destinationDomain: DEST_DOMAIN,
                recipient: CAROL.addressToBytes32(),
                warpRouter: address(originRouter1),
                refundAddress: CAROL
            })
        );
        vm.stopPrank();

        (, uint256 aliceEpochId, , , , , , , , , ) = hook.orders(aliceOrderId);
        (, uint256 carolEpochId, , , , , , , , , ) = hook.orders(carolOrderId);
        assertEq(aliceEpochId, carolEpochId);

        // Large jump across multiple words (from 0 to +6000) fills [40, 50] cleanly via tick bitmap
        poolManager.executeSwapToTick(poolKey, 6000);

        (, , , , , uint256 epochTotalOut, , ) = hook.epochs(aliceEpochId);
        assertGt(epochTotalOut, 0);

        // Relayer batch-fulfills both orders, supplying top-up ETH for Alice's 0-deposit order + extra ETH refunded to relayer
        uint256[] memory ids = new uint256[](2);
        ids[0] = aliceOrderId;
        ids[1] = carolOrderId;

        uint256 relayerBefore = RELAYER.balance;
        vm.prank(RELAYER);
        hook.fulfillOrders{value: gasReq + 0.1 ether}(ids);

        // Relayer paid only Alice's missing gasReq; extra 0.1 ether was refunded
        assertEq(relayerBefore - RELAYER.balance, gasReq);

        destMailbox.processNextInboundMessage();
        destMailbox.processNextInboundMessage();

        uint256 aliceReceived = destRouter1.balanceOf(ALICE);
        uint256 carolReceived = destRouter1.balanceOf(CAROL);
        assertEq(
            aliceReceived + carolReceived,
            epochTotalOut,
            "zero dust left behind"
        );
        assertApproxEqAbs(carolReceived, aliceReceived * 2, 2);
        assertEq(token1.balanceOf(address(hook)), 0);
    }

    function test_cancelOrder_beforeFill_returnsPrincipalFeesAndGasDeposit()
        public
    {
        uint128 liquidity = 15e18;
        uint256 gasDeposit = 0.03 ether;

        vm.startPrank(ALICE);
        token0.approve(address(hook), type(uint256).max);
        uint256 token0Before = token0.balanceOf(ALICE);
        uint256 ethBefore = ALICE.balance;

        (uint256 orderId, uint256 amountIn) = hook.placeOrder{
            value: gasDeposit
        }(
            WarpLimitOrderHook.PlaceOrderParams({
                key: poolKey,
                tickLower: 10,
                zeroForOne: true,
                liquidity: liquidity,
                minAmountOut: 1,
                destinationDomain: DEST_DOMAIN,
                recipient: BOB.addressToBytes32(),
                warpRouter: address(originRouter1),
                refundAddress: ALICE
            })
        );

        // Non-maker cannot cancel
        vm.stopPrank();
        vm.prank(BOB);
        vm.expectRevert(
            abi.encodeWithSelector(
                WarpLimitOrderHook.NotOrderMaker.selector,
                BOB,
                ALICE
            )
        );
        hook.cancelOrder(orderId);

        // Maker cancels and recovers principal + gasDeposit
        vm.prank(ALICE);
        hook.cancelOrder(orderId);

        assertApproxEqAbs(token0.balanceOf(ALICE), token0Before, 2);
        assertEq(ALICE.balance, ethBefore);
        assertTrue(amountIn > 0);

        // Subsequent swap across [10, 20] is a clean no-op on the emptied epoch
        poolManager.executeSwapToTick(poolKey, 30);

        vm.prank(RELAYER);
        vm.expectRevert(
            abi.encodeWithSelector(
                WarpLimitOrderHook.OrderNotOpen.selector,
                orderId
            )
        );
        hook.fulfillOrder(orderId);
    }

    function test_warpRouteWithLinearTokenFee_deductsFeeAndDeliversNetAmount()
        public
    {
        // Configure a LinearFee on originRouter1 (1% max fee)
        LinearFee linearFee = new LinearFee(
            address(token1),
            1e16,
            100e18,
            address(this)
        );
        originRouter1.setFeeRecipient(address(linearFee));

        vm.startPrank(ALICE);
        token0.approve(address(hook), type(uint256).max);
        (uint256 orderId, ) = hook.placeOrder{value: _expectedGasPayment()}(
            WarpLimitOrderHook.PlaceOrderParams({
                key: poolKey,
                tickLower: 10,
                zeroForOne: true,
                liquidity: 20e18,
                minAmountOut: 1,
                destinationDomain: DEST_DOMAIN,
                recipient: BOB.addressToBytes32(),
                warpRouter: address(originRouter1),
                refundAddress: ALICE
            })
        );
        vm.stopPrank();

        poolManager.executeSwapToTick(poolKey, 20);

        (bool ready, uint256 grossOut, uint256 bridgeOut, , ) = hook
            .quoteFulfillOrder(orderId);
        assertTrue(ready);
        assertLt(bridgeOut, grossOut);

        vm.prank(RELAYER);
        hook.fulfillOrder(orderId);
        destMailbox.processNextInboundMessage();

        assertEq(destRouter1.balanceOf(BOB), bridgeOut);
        assertEq(token1.balanceOf(address(hook)), 0);
    }

    function test_nativeOutputCurrency_viaHypNativeWarpRoute() public {
        // Deploy HypNative -> HypERC20 Warp Route for native ETH output (currency0 = address(0))
        HypNative originNativeRouter = new HypNative(
            SCALE,
            SCALE,
            address(originMailbox)
        );
        originNativeRouter.initialize(
            address(igp),
            address(ism),
            address(this)
        );
        HypERC20 impl = new HypERC20(
            DECIMALS,
            SCALE,
            SCALE,
            address(destMailbox)
        );
        TransparentUpgradeableProxy proxy = new TransparentUpgradeableProxy(
            address(impl),
            PROXY_ADMIN,
            abi.encodeWithSelector(
                HypERC20.initialize.selector,
                0,
                "Wrapped ETH",
                "wETH",
                address(noopHook),
                address(ism),
                address(this)
            )
        );
        HypERC20 destNativeSynth = HypERC20(address(proxy));

        originNativeRouter.enrollRemoteRouter(
            DEST_DOMAIN,
            address(destNativeSynth).addressToBytes32()
        );
        destNativeSynth.enrollRemoteRouter(
            ORIGIN_DOMAIN,
            address(originNativeRouter).addressToBytes32()
        );

        GasRouter.GasRouterConfig[]
            memory gasConfigs = new GasRouter.GasRouterConfig[](1);
        gasConfigs[0] = GasRouter.GasRouterConfig({
            domain: DEST_DOMAIN,
            gas: DEST_GAS_LIMIT
        });
        originNativeRouter.setDestinationGas(gasConfigs);

        hook.setAllowedWarpRouter(
            address(0),
            address(originNativeRouter),
            true
        );
        vm.deal(address(poolManager), 500 ether);

        PoolKey memory ethPoolKey = PoolKey({
            currency0: Currency.wrap(address(0)),
            currency1: Currency.wrap(address(token1)),
            fee: 3000,
            tickSpacing: TICK_SPACING,
            hooks: IHooks(address(hook))
        });
        poolManager.initializePool(ethPoolKey, 50);

        // Place oneForZero order (selling token1 to buy native ETH currency0 at [20, 30])
        vm.startPrank(ALICE);
        token1.approve(address(hook), type(uint256).max);
        (uint256 orderId, ) = hook.placeOrder{value: _expectedGasPayment()}(
            WarpLimitOrderHook.PlaceOrderParams({
                key: ethPoolKey,
                tickLower: 20,
                zeroForOne: false,
                liquidity: 5e18,
                minAmountOut: 1,
                destinationDomain: DEST_DOMAIN,
                recipient: BOB.addressToBytes32(),
                warpRouter: address(originNativeRouter),
                refundAddress: ALICE
            })
        );
        vm.stopPrank();

        poolManager.executeSwapToTick(ethPoolKey, 15);

        vm.prank(RELAYER);
        (, uint256 bridgedEth) = hook.fulfillOrder(orderId);
        destMailbox.processNextInboundMessage();

        assertGt(bridgedEth, 0);
        assertEq(destNativeSynth.balanceOf(BOB), bridgedEth);
        assertEq(address(hook).balance, 0);
    }

    function test_withdrawFilledOrder_escapeHatchWhenSlippageOrPaused() public {
        vm.startPrank(ALICE);
        token0.approve(address(hook), type(uint256).max);
        (uint256 orderId, ) = hook.placeOrder{value: 0.02 ether}(
            WarpLimitOrderHook.PlaceOrderParams({
                key: poolKey,
                tickLower: 10,
                zeroForOne: true,
                liquidity: 5e18,
                minAmountOut: type(uint128).max, // Unreachable minAmountOut
                destinationDomain: DEST_DOMAIN,
                recipient: BOB.addressToBytes32(),
                warpRouter: address(originRouter1),
                refundAddress: ALICE
            })
        );
        vm.stopPrank();

        poolManager.executeSwapToTick(poolKey, 20);

        // Relayer cannot fulfill because minAmountOut is not met
        vm.prank(RELAYER);
        vm.expectRevert();
        hook.fulfillOrder(orderId);

        // Maker can safely withdraw matched output + gasDeposit locally
        uint256 token1Before = token1.balanceOf(ALICE);
        uint256 ethBefore = ALICE.balance;
        vm.prank(ALICE);
        uint256 withdrawn = hook.withdrawFilledOrder(orderId);

        assertGt(withdrawn, 0);
        assertEq(token1.balanceOf(ALICE), token1Before + withdrawn);
        assertEq(ALICE.balance, ethBefore + 0.02 ether);
    }

    function test_securityGuards_onlyPoolManagerDisallowedRouterAndReentrancy()
        public
    {
        // Direct call to afterSwap / unlockCallback by non-poolManager reverts
        vm.expectRevert(WarpLimitOrderHook.UnauthorizedPoolManager.selector);
        hook.afterInitialize(address(this), poolKey, 1, 0);

        vm.expectRevert(WarpLimitOrderHook.UnauthorizedPoolManager.selector);
        hook.unlockCallback("");

        // Unapproved warpRouter reverts (prevents arbitrary approval target attack)
        vm.startPrank(ALICE);
        token0.approve(address(hook), type(uint256).max);
        vm.expectRevert(
            abi.encodeWithSelector(
                WarpLimitOrderHook.DisallowedWarpRouter.selector,
                address(token1),
                address(0x10000006)
            )
        );
        hook.placeOrder(
            WarpLimitOrderHook.PlaceOrderParams({
                key: poolKey,
                tickLower: 10,
                zeroForOne: true,
                liquidity: 1e18,
                minAmountOut: 1,
                destinationDomain: DEST_DOMAIN,
                recipient: BOB.addressToBytes32(),
                warpRouter: address(0x10000006),
                refundAddress: ALICE
            })
        );

        // Wrong side for current tick (zeroForOne at tickLower <= currentTick = 0) reverts
        vm.expectRevert();
        hook.placeOrder(
            WarpLimitOrderHook.PlaceOrderParams({
                key: poolKey,
                tickLower: 0,
                zeroForOne: true,
                liquidity: 1e18,
                minAmountOut: 1,
                destinationDomain: DEST_DOMAIN,
                recipient: BOB.addressToBytes32(),
                warpRouter: address(originRouter1),
                refundAddress: ALICE
            })
        );
        vm.stopPrank();

        // Reentrancy via malicious refundAddress on fulfillOrder reverts cleanly
        ReentrantRefundReceiver attacker = new ReentrantRefundReceiver(hook);
        vm.startPrank(ALICE);
        (uint256 orderId, ) = hook.placeOrder{
            value: _expectedGasPayment() + 0.01 ether
        }(
            WarpLimitOrderHook.PlaceOrderParams({
                key: poolKey,
                tickLower: 10,
                zeroForOne: true,
                liquidity: 2e18,
                minAmountOut: 1,
                destinationDomain: DEST_DOMAIN,
                recipient: BOB.addressToBytes32(),
                warpRouter: address(originRouter1),
                refundAddress: address(attacker)
            })
        );
        vm.stopPrank();

        attacker.configure(orderId, false);
        poolManager.executeSwapToTick(poolKey, 20);

        vm.prank(RELAYER);
        vm.expectRevert();
        hook.fulfillOrder(orderId);
    }

    function testFuzz_crossChainLimitOrderRoundTrip(
        uint96 rawLiquidity,
        int16 rawTickSteps,
        uint64 extraGasWei
    ) public {
        uint128 liquidity = uint128(bound(rawLiquidity, 1e12, 5_000e18));
        int24 steps = int24(bound(rawTickSteps, 1, 200));
        int24 targetTick = steps * TICK_SPACING;
        uint256 gasReq = _expectedGasPayment();
        uint256 gasDeposit = gasReq + extraGasWei;

        vm.startPrank(ALICE);
        token0.approve(address(hook), type(uint256).max);
        (uint256 orderId, uint256 amountIn) = hook.placeOrder{
            value: gasDeposit
        }(
            WarpLimitOrderHook.PlaceOrderParams({
                key: poolKey,
                tickLower: targetTick,
                zeroForOne: true,
                liquidity: liquidity,
                minAmountOut: 1,
                destinationDomain: DEST_DOMAIN,
                recipient: BOB.addressToBytes32(),
                warpRouter: address(originRouter1),
                refundAddress: ALICE
            })
        );
        vm.stopPrank();
        assertGt(amountIn, 0);

        poolManager.executeSwapToTick(poolKey, targetTick + TICK_SPACING);

        uint256 aliceEthBefore = ALICE.balance;
        vm.prank(RELAYER);
        (, uint256 bridged) = hook.fulfillOrder(orderId);

        destMailbox.processNextInboundMessage();

        assertEq(destRouter1.balanceOf(BOB), bridged);
        assertEq(ALICE.balance - aliceEthBefore, extraGasWei);
        assertEq(token1.balanceOf(address(hook)), 0);
    }

    function test_inputSideLpFeeBonus_distributedDustFree() public {
        vm.startPrank(ALICE);
        token0.approve(address(hook), type(uint256).max);
        (uint256 aliceOrder, ) = hook.placeOrder{value: _expectedGasPayment()}(
            WarpLimitOrderHook.PlaceOrderParams({
                key: poolKey,
                tickLower: 20,
                zeroForOne: true,
                liquidity: 10e18,
                minAmountOut: 1,
                destinationDomain: DEST_DOMAIN,
                recipient: BOB.addressToBytes32(),
                warpRouter: address(originRouter1),
                refundAddress: ALICE
            })
        );
        vm.stopPrank();

        vm.startPrank(CAROL);
        token0.approve(address(hook), type(uint256).max);
        (uint256 carolOrder, ) = hook.placeOrder{value: _expectedGasPayment()}(
            WarpLimitOrderHook.PlaceOrderParams({
                key: poolKey,
                tickLower: 20,
                zeroForOne: true,
                liquidity: 10e18,
                minAmountOut: 1,
                destinationDomain: DEST_DOMAIN,
                recipient: CAROL.addressToBytes32(),
                warpRouter: address(originRouter1),
                refundAddress: CAROL
            })
        );
        vm.stopPrank();

        (, uint256 epochId, , , , , , , , , ) = hook.orders(aliceOrder);

        // Simulate oscillating swaps inside [20, 30] accruing 1e18 input-side (token0) LP fees
        poolManager.accruePositionFees(
            poolKey,
            address(hook),
            20,
            30,
            bytes32(epochId),
            1e18,
            0.5e18
        );

        poolManager.executeSwapToTick(poolKey, 30);

        uint256 aliceToken0Before = token0.balanceOf(ALICE);
        uint256 carolToken0Before = token0.balanceOf(CAROL);

        vm.prank(RELAYER);
        hook.fulfillOrder(aliceOrder);

        vm.prank(CAROL);
        hook.withdrawFilledOrder(carolOrder);

        uint256 aliceBonus = token0.balanceOf(ALICE) - aliceToken0Before;
        uint256 carolBonus = token0.balanceOf(CAROL) - carolToken0Before;
        assertApproxEqAbs(aliceBonus, 0.5e18, 2);
        assertApproxEqAbs(carolBonus, 0.5e18, 2);
        assertEq(token0.balanceOf(address(hook)), 0);
        assertEq(token1.balanceOf(address(hook)), 0);
    }

    function test_multiWaveEpochReuse_afterPriceOscillation() public {
        vm.startPrank(ALICE);
        token0.approve(address(hook), type(uint256).max);
        (uint256 wave1Order, ) = hook.placeOrder{value: _expectedGasPayment()}(
            WarpLimitOrderHook.PlaceOrderParams({
                key: poolKey,
                tickLower: 20,
                zeroForOne: true,
                liquidity: 8e18,
                minAmountOut: 1,
                destinationDomain: DEST_DOMAIN,
                recipient: ALICE.addressToBytes32(),
                warpRouter: address(originRouter1),
                refundAddress: ALICE
            })
        );
        vm.stopPrank();

        // Cross up -> fills Wave 1 epoch, then oscillate back down to 0
        poolManager.executeSwapToTick(poolKey, 35);
        poolManager.executeSwapToTick(poolKey, 0);

        // Wave 2 at the exact same tickLower = 20 creates a fresh isolated epoch
        vm.startPrank(CAROL);
        token0.approve(address(hook), type(uint256).max);
        (uint256 wave2Order, ) = hook.placeOrder{value: _expectedGasPayment()}(
            WarpLimitOrderHook.PlaceOrderParams({
                key: poolKey,
                tickLower: 20,
                zeroForOne: true,
                liquidity: 12e18,
                minAmountOut: 1,
                destinationDomain: DEST_DOMAIN,
                recipient: CAROL.addressToBytes32(),
                warpRouter: address(originRouter1),
                refundAddress: CAROL
            })
        );
        vm.stopPrank();

        (, uint256 epoch1, , , , , , , , , ) = hook.orders(wave1Order);
        (, uint256 epoch2, , , , , , , , , ) = hook.orders(wave2Order);
        assertTrue(epoch2 > epoch1);

        // Wave 1 is already fulfillable while Wave 2 is still open at tick 0
        (bool wave1Ready, , , , ) = hook.quoteFulfillOrder(wave1Order);
        (bool wave2Ready, , , , ) = hook.quoteFulfillOrder(wave2Order);
        assertTrue(wave1Ready);
        assertFalse(wave2Ready);

        vm.prank(RELAYER);
        (, uint256 wave1Out) = hook.fulfillOrder(wave1Order);

        // Second upward crossing fills Wave 2 independently
        poolManager.executeSwapToTick(poolKey, 30);
        vm.prank(RELAYER);
        (, uint256 wave2Out) = hook.fulfillOrder(wave2Order);

        destMailbox.processNextInboundMessage();
        destMailbox.processNextInboundMessage();

        assertEq(destRouter1.balanceOf(ALICE), wave1Out);
        assertEq(destRouter1.balanceOf(CAROL), wave2Out);
    }

    function test_syntheticHypERC20WithErc20FeeHook_gaslessFulfill() public {
        // Deploy an ERC20-denominated IGP + StorageGasOracle so gas is paid out of filled output tokens
        InterchainGasPaymaster tokenIgp = new InterchainGasPaymaster();
        tokenIgp.initialize(address(this), address(this));
        StorageGasOracle oracle = new StorageGasOracle();

        StorageGasOracle.RemoteGasDataConfig[]
            memory remoteData = new StorageGasOracle.RemoteGasDataConfig[](1);
        remoteData[0] = StorageGasOracle.RemoteGasDataConfig({
            remoteDomain: DEST_DOMAIN,
            tokenExchangeRate: 1e10,
            gasPrice: 100
        });
        oracle.setRemoteGasDataConfigs(remoteData);

        InterchainGasPaymaster.GasParam[]
            memory gasParams = new InterchainGasPaymaster.GasParam[](1);
        gasParams[0] = InterchainGasPaymaster.GasParam({
            remoteDomain: DEST_DOMAIN,
            config: InterchainGasPaymaster.DomainGasConfig({
                gasOracle: oracle,
                gasOverhead: 10_000
            })
        });
        tokenIgp.setDestinationGasConfigs(gasParams);

        InterchainGasPaymaster.TokenGasOracleConfig[]
            memory tokenOracles = new InterchainGasPaymaster.TokenGasOracleConfig[](
                1
            );
        tokenOracles[0] = InterchainGasPaymaster.TokenGasOracleConfig({
            feeToken: address(token1),
            remoteDomain: DEST_DOMAIN,
            gasOracle: oracle
        });
        tokenIgp.setTokenGasOracles(tokenOracles);

        // Configure originRouter1 to use tokenIgp as its ERC20 feeHook (and noopHook as native hook)
        originRouter1.setHook(address(tokenIgp));
        originRouter1.setFeeHook(address(tokenIgp));

        // Maker places order with ZERO native ETH gasDeposit!
        vm.startPrank(ALICE);
        token0.approve(address(hook), type(uint256).max);
        (uint256 orderId, ) = hook.placeOrder{value: 0}(
            WarpLimitOrderHook.PlaceOrderParams({
                key: poolKey,
                tickLower: 10,
                zeroForOne: true,
                liquidity: 20e18,
                minAmountOut: 1,
                destinationDomain: DEST_DOMAIN,
                recipient: BOB.addressToBytes32(),
                warpRouter: address(originRouter1),
                refundAddress: ALICE
            })
        );
        vm.stopPrank();

        poolManager.executeSwapToTick(poolKey, 20);

        (
            bool ready,
            uint256 grossOut,
            uint256 bridgeOut,
            uint256 nativeReq,
            uint256 topUp
        ) = hook.quoteFulfillOrder(orderId);
        assertTrue(ready);
        assertEq(nativeReq, 0);
        assertEq(topUp, 0);
        assertLt(bridgeOut, grossOut);

        // Relayer fulfills with ZERO msg.value!
        vm.prank(RELAYER);
        hook.fulfillOrder(orderId);
        destMailbox.processNextInboundMessage();

        assertEq(destRouter1.balanceOf(BOB), bridgeOut);
        assertGt(token1.balanceOf(address(tokenIgp)), 0);
    }

    function test_hookPermissionsViewsAndAllValidationErrors() public {
        // Constructor guards
        vm.expectRevert(WarpLimitOrderHook.InvalidConstructorAddress.selector);
        new WarpLimitOrderHook(IPoolManager(address(0)), address(this));

        vm.expectRevert(WarpLimitOrderHook.InvalidConstructorAddress.selector);
        new WarpLimitOrderHook(poolManager, address(0));

        // HookPermissions & PACKAGE_VERSION
        HookPermissions memory perms = hook.getHookPermissions();
        assertTrue(perms.afterInitialize);
        assertTrue(perms.afterSwap);
        assertFalse(perms.beforeSwap);
        assertGt(bytes(hook.PACKAGE_VERSION()).length, 0);

        // Ownable2Step two-step ownership transfer
        hook.transferOwnership(ALICE);
        vm.prank(ALICE);
        hook.acceptOwnership();
        assertEq(hook.owner(), ALICE);
        vm.prank(ALICE);
        hook.transferOwnership(address(this));
        hook.acceptOwnership();

        vm.expectRevert(WarpLimitOrderHook.InvalidOrderParameters.selector);
        hook.setAllowedWarpRouter(address(token1), address(0), true);

        // Unimplemented IHooks callbacks revert with HookNotImplemented when called by poolManager
        ModifyLiquidityParams memory emptyMod;
        SwapParams memory emptySwap;
        vm.startPrank(address(poolManager));
        vm.expectRevert(WarpLimitOrderHook.HookNotImplemented.selector);
        hook.beforeInitialize(address(this), poolKey, 1);
        vm.expectRevert(WarpLimitOrderHook.HookNotImplemented.selector);
        hook.beforeAddLiquidity(address(this), poolKey, emptyMod, "");
        vm.expectRevert(WarpLimitOrderHook.HookNotImplemented.selector);
        hook.afterAddLiquidity(
            address(this),
            poolKey,
            emptyMod,
            toBalanceDelta(0, 0),
            toBalanceDelta(0, 0),
            ""
        );
        vm.expectRevert(WarpLimitOrderHook.HookNotImplemented.selector);
        hook.beforeRemoveLiquidity(address(this), poolKey, emptyMod, "");
        vm.expectRevert(WarpLimitOrderHook.HookNotImplemented.selector);
        hook.afterRemoveLiquidity(
            address(this),
            poolKey,
            emptyMod,
            toBalanceDelta(0, 0),
            toBalanceDelta(0, 0),
            ""
        );
        vm.expectRevert(WarpLimitOrderHook.HookNotImplemented.selector);
        hook.beforeSwap(address(this), poolKey, emptySwap, "");
        vm.expectRevert(WarpLimitOrderHook.HookNotImplemented.selector);
        hook.beforeDonate(address(this), poolKey, 0, 0, "");
        vm.expectRevert(WarpLimitOrderHook.HookNotImplemented.selector);
        hook.afterDonate(address(this), poolKey, 0, 0, "");
        vm.stopPrank();

        // Validation error paths on placeOrder / cancelOrder / fulfillOrder / withdrawFilledOrder
        vm.startPrank(ALICE);
        token0.approve(address(hook), type(uint256).max);

        // Unaligned tick
        vm.expectRevert(
            abi.encodeWithSelector(
                WarpLimitOrderHook.InvalidTickAlignment.selector,
                13,
                TICK_SPACING
            )
        );
        hook.placeOrder(
            WarpLimitOrderHook.PlaceOrderParams({
                key: poolKey,
                tickLower: 13,
                zeroForOne: true,
                liquidity: 1e18,
                minAmountOut: 1,
                destinationDomain: DEST_DOMAIN,
                recipient: BOB.addressToBytes32(),
                warpRouter: address(originRouter1),
                refundAddress: ALICE
            })
        );

        // Uninitialized pool
        PoolKey memory uninitKey = PoolKey({
            currency0: Currency.wrap(address(token0)),
            currency1: Currency.wrap(address(token1)),
            fee: 100,
            tickSpacing: TICK_SPACING,
            hooks: IHooks(address(hook))
        });
        vm.expectRevert();
        hook.placeOrder(
            WarpLimitOrderHook.PlaceOrderParams({
                key: uninitKey,
                tickLower: 10,
                zeroForOne: true,
                liquidity: 1e18,
                minAmountOut: 1,
                destinationDomain: DEST_DOMAIN,
                recipient: BOB.addressToBytes32(),
                warpRouter: address(originRouter1),
                refundAddress: ALICE
            })
        );

        // Native input currency unsupported
        PoolKey memory nativeInKey = PoolKey({
            currency0: Currency.wrap(address(0)),
            currency1: Currency.wrap(address(token1)),
            fee: 100,
            tickSpacing: TICK_SPACING,
            hooks: IHooks(address(hook))
        });
        vm.expectRevert(WarpLimitOrderHook.UnsupportedNativeInput.selector);
        hook.placeOrder(
            WarpLimitOrderHook.PlaceOrderParams({
                key: nativeInKey,
                tickLower: 10,
                zeroForOne: true,
                liquidity: 1e18,
                minAmountOut: 1,
                destinationDomain: DEST_DOMAIN,
                recipient: BOB.addressToBytes32(),
                warpRouter: address(originRouter1),
                refundAddress: ALICE
            })
        );

        // Valid order with 0 gasDeposit to test EpochNotFilled, EpochAlreadyFilled, InsufficientGasPayment
        (uint256 orderId, ) = hook.placeOrder{value: 0}(
            WarpLimitOrderHook.PlaceOrderParams({
                key: poolKey,
                tickLower: 10,
                zeroForOne: true,
                liquidity: 5e18,
                minAmountOut: 1,
                destinationDomain: DEST_DOMAIN,
                recipient: BOB.addressToBytes32(),
                warpRouter: address(originRouter1),
                refundAddress: ALICE
            })
        );
        (, uint256 epochId, , , , , , , , , ) = hook.orders(orderId);
        PoolKey memory storedKey = hook.getEpochPoolKey(epochId);
        assertEq(
            Currency.unwrap(storedKey.currency0),
            Currency.unwrap(poolKey.currency0)
        );

        vm.expectRevert(
            abi.encodeWithSelector(
                WarpLimitOrderHook.EpochNotFilled.selector,
                epochId
            )
        );
        hook.withdrawFilledOrder(orderId);

        vm.expectRevert(
            abi.encodeWithSelector(
                WarpLimitOrderHook.EpochNotFilled.selector,
                epochId
            )
        );
        hook.fulfillOrder(orderId);

        poolManager.executeSwapToTick(poolKey, 20);

        vm.expectRevert(
            abi.encodeWithSelector(
                WarpLimitOrderHook.EpochAlreadyFilled.selector,
                epochId
            )
        );
        hook.cancelOrder(orderId);

        vm.expectRevert();
        hook.fulfillOrder{value: 0}(orderId);
        vm.stopPrank();
    }
}
