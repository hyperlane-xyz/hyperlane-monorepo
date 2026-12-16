// SPDX-License-Identifier: MIT OR Apache-2.0
pragma solidity >=0.8.0;

import "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Address} from "@openzeppelin/contracts/utils/Address.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {TransparentUpgradeableProxy} from "@openzeppelin/contracts/proxy/transparent/TransparentUpgradeableProxy.sol";

import {BalanceDelta, BeforeSwapDelta, Currency, HookPermissions, IHooks, IPoolManager, IUnlockCallback, ModifyLiquidityParams, PoolId, PoolKey, SwapParams, balanceDeltaAmount0, balanceDeltaAmount1, toBalanceDelta} from "../../contracts/interfaces/uniswap/IUniswapV4LimitOrder.sol";
import {ITokenBridge, ITokenFee, Quote} from "../../contracts/interfaces/ITokenBridge.sol";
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
import {RegressiveFee} from "../../contracts/token/fees/RegressiveFee.sol";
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
 *         sqrtPrice math, flash accounting (unlock / sync / settle / take) enforcing zero
 *         outstanding currency deltas on exit, checkpointed LP fee growth settled on every
 *         position update, and canonical POOLS_SLOT = 6 extsload layout.
 */
contract MockUniswapV4PoolManager is IPoolManager {
    using SafeERC20 for IERC20;
    using Address for address payable;

    bytes32 internal constant POOLS_SLOT = bytes32(uint256(6));
    uint256 internal constant Q128 = 1 << 128;
    uint160 internal constant AFTER_INITIALIZE_FLAG = 1 << 12;
    uint160 internal constant AFTER_SWAP_FLAG = 1 << 6;

    struct PositionState {
        uint128 liquidity;
        uint256 fee0GrowthLastX128;
        uint256 fee1GrowthLastX128;
    }

    mapping(bytes32 slot => bytes32 value) internal _rawSlots;
    mapping(bytes32 posKey => PositionState pos) public positions;
    mapping(bytes32 posKey => uint256 growth0X128) public fee0GrowthGlobalX128;
    mapping(bytes32 posKey => uint256 growth1X128) public fee1GrowthGlobalX128;

    bool public isUnlocked;
    address public unlockCaller;
    Currency public syncedCurrency;
    uint256 public syncedReserves;
    bool public hasSynced;

    mapping(address caller => mapping(address currency => int256 delta))
        public currencyDelta;

    address[] internal _sessionCallers;
    address[] internal _sessionTokens;
    mapping(address caller => mapping(address currency => bool tracked))
        internal _sessionTracked;

    function extsload(bytes32 slot) external view override returns (bytes32) {
        return _rawSlots[slot];
    }

    function initializePool(PoolKey calldata key, int24 initialTick) external {
        bytes32 poolId = keccak256(abi.encode(key));
        uint160 sqrtPriceX96 = TestTickMath.getSqrtRatioAtTick(initialTick);
        _writeSlot0(poolId, sqrtPriceX96, initialTick, key.fee);

        if ((uint160(address(key.hooks)) & AFTER_INITIALIZE_FLAG) != 0) {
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
            fee0GrowthGlobalX128[posKey] += Math.mulDiv(
                fee0Amount,
                Q128,
                pos.liquidity
            );
        }
        if (fee1Amount > 0) {
            fee1GrowthGlobalX128[posKey] += Math.mulDiv(
                fee1Amount,
                Q128,
                pos.liquidity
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

        if ((uint160(address(key.hooks)) & AFTER_SWAP_FLAG) != 0) {
            (bytes4 sel, ) = key.hooks.afterSwap(
                msg.sender,
                key,
                params,
                toBalanceDelta(0, 0),
                ""
            );
            require(sel == IHooks.afterSwap.selector, "invalid afterSwap");
        }

        _assertAndClearSessionDeltas();
        isUnlocked = false;
        unlockCaller = address(0);
    }

    function swapInSession(
        PoolKey calldata key,
        int24 newTick,
        int128 swapperDelta0,
        int128 swapperDelta1
    ) external {
        require(isUnlocked, "not unlocked");
        bytes32 poolId = keccak256(abi.encode(key));
        (, int24 oldTick) = _readSlot0(poolId);
        uint160 newSqrtPriceX96 = TestTickMath.getSqrtRatioAtTick(newTick);
        _writeSlot0(poolId, newSqrtPriceX96, newTick, key.fee);

        _recordDelta(msg.sender, Currency.unwrap(key.currency0), swapperDelta0);
        _recordDelta(msg.sender, Currency.unwrap(key.currency1), swapperDelta1);

        SwapParams memory params = SwapParams({
            zeroForOne: newTick < oldTick,
            amountSpecified: -1e18,
            sqrtPriceLimitX96: newSqrtPriceX96
        });
        if ((uint160(address(key.hooks)) & AFTER_SWAP_FLAG) != 0) {
            (bytes4 sel, ) = key.hooks.afterSwap(
                msg.sender,
                key,
                params,
                toBalanceDelta(swapperDelta0, swapperDelta1),
                ""
            );
            require(sel == IHooks.afterSwap.selector, "invalid afterSwap");
        }
    }

    function unlock(
        bytes calldata data
    ) external virtual override returns (bytes memory result) {
        require(!isUnlocked, "already unlocked");
        isUnlocked = true;
        unlockCaller = msg.sender;

        result = IUnlockCallback(msg.sender).unlockCallback(data);

        _assertAndClearSessionDeltas();
        isUnlocked = false;
        unlockCaller = address(0);
    }

    function modifyLiquidity(
        PoolKey calldata key,
        ModifyLiquidityParams calldata params,
        bytes calldata
    )
        external
        virtual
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

        _recordDelta(
            msg.sender,
            Currency.unwrap(key.currency0),
            balanceDeltaAmount0(callerDelta)
        );
        _recordDelta(
            msg.sender,
            Currency.unwrap(key.currency1),
            balanceDeltaAmount1(callerDelta)
        );
    }

    function _applyPositionChange(
        bytes32 posKey,
        int256 liquidityDelta,
        uint256 amt0,
        uint256 amt1
    ) internal returns (BalanceDelta callerDelta, BalanceDelta feesAccrued) {
        PositionState storage pos = positions[posKey];
        uint128 preLiq = pos.liquidity;
        uint256 growth0 = fee0GrowthGlobalX128[posKey];
        uint256 growth1 = fee1GrowthGlobalX128[posKey];

        uint256 accrued0 = preLiq == 0
            ? 0
            : Math.mulDiv(growth0 - pos.fee0GrowthLastX128, preLiq, Q128);
        uint256 accrued1 = preLiq == 0
            ? 0
            : Math.mulDiv(growth1 - pos.fee1GrowthLastX128, preLiq, Q128);

        pos.fee0GrowthLastX128 = growth0;
        pos.fee1GrowthLastX128 = growth1;

        int128 principal0;
        int128 principal1;
        if (liquidityDelta > 0) {
            pos.liquidity = preLiq + uint128(uint256(liquidityDelta));
            principal0 = -int128(uint128(amt0));
            principal1 = -int128(uint128(amt1));
        } else {
            pos.liquidity = preLiq - uint128(uint256(-liquidityDelta));
            principal0 = int128(uint128(amt0));
            principal1 = int128(uint128(amt1));
        }

        int128 fee0 = int128(uint128(accrued0));
        int128 fee1 = int128(uint128(accrued1));
        feesAccrued = toBalanceDelta(fee0, fee1);
        callerDelta = toBalanceDelta(principal0 + fee0, principal1 + fee1);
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
            _recordDelta(msg.sender, address(0), int256(paid));
            hasSynced = false;
            return paid;
        }
        require(hasSynced, "not synced");
        address token = Currency.unwrap(syncedCurrency);
        uint256 currentBalance = IERC20(token).balanceOf(address(this));
        paid = currentBalance - syncedReserves;
        _recordDelta(msg.sender, token, int256(paid));
        hasSynced = false;
    }

    mapping(address owner => mapping(uint256 id => uint256 balance))
        public claimBalances;

    function take(
        Currency currency,
        address to,
        uint256 amount
    ) external override {
        require(isUnlocked, "not unlocked");
        address token = Currency.unwrap(currency);
        _recordDelta(msg.sender, token, -int256(amount));
        if (token == address(0)) {
            payable(to).sendValue(amount);
        } else {
            IERC20(token).safeTransfer(to, amount);
        }
    }

    function mint(address to, uint256 id, uint256 amount) external override {
        require(isUnlocked, "not unlocked");
        address token = address(uint160(id));
        _recordDelta(msg.sender, token, -int256(amount));
        claimBalances[to][id] += amount;
    }

    function burn(address from, uint256 id, uint256 amount) external override {
        require(isUnlocked, "not unlocked");
        require(msg.sender == from, "unauthorized burn");
        address token = address(uint160(id));
        claimBalances[from][id] -= amount;
        _recordDelta(msg.sender, token, int256(amount));
    }

    function _recordDelta(address caller, address token, int256 diff) internal {
        if (diff == 0) return;
        if (!_sessionTracked[caller][token]) {
            _sessionTracked[caller][token] = true;
            _sessionCallers.push(caller);
            _sessionTokens.push(token);
        }
        currencyDelta[caller][token] += diff;
    }

    function _assertAndClearSessionDeltas() internal {
        uint256 len = _sessionCallers.length;
        for (uint256 i = 0; i < len; ++i) {
            address caller = _sessionCallers[i];
            address token = _sessionTokens[i];
            require(currencyDelta[caller][token] == 0, "CurrencyNotSettled");
            _sessionTracked[caller][token] = false;
        }
        delete _sessionCallers;
        delete _sessionTokens;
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
    bool public revertAfterBlocked;
    bool public reentrancyBlocked;

    constructor(WarpLimitOrderHook _hook) {
        hook = _hook;
    }

    function configure(uint256 _orderId, bool _revertAfterBlocked) external {
        targetOrderId = _orderId;
        revertAfterBlocked = _revertAfterBlocked;
        reentrancyBlocked = false;
    }

    receive() external payable {
        try hook.fulfillOrder(targetOrderId) {} catch (bytes memory err) {
            if (bytes4(err) == WarpLimitOrderHook.ReentrantCall.selector) {
                reentrancyBlocked = true;
            }
            if (revertAfterBlocked) {
                revert("reentry blocked");
            }
        }
    }
}

contract RejectingRefundReceiver {
    error EthRejected();

    receive() external payable {
        revert EthRejected();
    }
}

contract FixedTokenFee is ITokenFee {
    address public immutable feeToken;
    uint256 public feeAmount;

    constructor(address _feeToken, uint256 _feeAmount) {
        feeToken = _feeToken;
        feeAmount = _feeAmount;
    }

    function setFeeAmount(uint256 _feeAmount) external {
        feeAmount = _feeAmount;
    }

    function quoteTransferRemote(
        uint32,
        bytes32,
        uint256
    ) external view override returns (Quote[] memory quotes) {
        quotes = new Quote[](1);
        quotes[0] = Quote({token: feeToken, amount: feeAmount});
    }
}

contract UnsettledUnlockHarness is IUnlockCallback {
    using SafeERC20 for IERC20;

    IPoolManager public immutable manager;
    ERC20Test public immutable token0;

    constructor(IPoolManager _manager, ERC20Test _token0) {
        manager = _manager;
        token0 = _token0;
    }

    function runUnlock(PoolKey calldata key, bool underpay) external {
        manager.unlock(abi.encode(key, underpay));
    }

    function unlockCallback(
        bytes calldata data
    ) external override returns (bytes memory) {
        (PoolKey memory key, bool underpay) = abi.decode(data, (PoolKey, bool));
        (BalanceDelta delta, ) = manager.modifyLiquidity(
            key,
            ModifyLiquidityParams({
                tickLower: 10,
                tickUpper: 20,
                liquidityDelta: 1e18,
                salt: bytes32(uint256(999))
            }),
            ""
        );
        uint256 owed = uint256(uint128(-balanceDeltaAmount0(delta)));
        uint256 payAmount = underpay ? owed - 1 : owed;
        manager.sync(key.currency0);
        IERC20(address(token0)).safeTransfer(address(manager), payAmount);
        manager.settle();
        return "";
    }
}

contract MinimalUnscaledNativeBridge is ITokenBridge {
    uint256 public lastAmount;

    function quoteTransferRemote(
        uint32,
        bytes32,
        uint256 _amount
    ) external pure override returns (Quote[] memory quotes) {
        quotes = new Quote[](2);
        quotes[0] = Quote({token: address(1), amount: 0}); // non-native first entry
        quotes[1] = Quote({token: address(0), amount: _amount});
    }

    function transferRemote(
        uint32,
        bytes32,
        uint256 _amount
    ) external payable override returns (bytes32) {
        require(msg.value == _amount, "bad native charge");
        lastAmount = _amount;
        return keccak256(abi.encode(_amount));
    }
}

contract FlashSwapperHarness is IUnlockCallback {
    using SafeERC20 for IERC20;

    MockUniswapV4PoolManager public immutable manager;

    constructor(MockUniswapV4PoolManager _manager) {
        manager = _manager;
    }

    function swapAndSettleAfterHook(
        PoolKey calldata key,
        int24 newTick,
        uint256 payInAmount,
        uint256 takeOutAmount
    ) external {
        manager.unlock(abi.encode(key, newTick, payInAmount, takeOutAmount));
    }

    function unlockCallback(
        bytes calldata data
    ) external override returns (bytes memory) {
        (
            PoolKey memory key,
            int24 newTick,
            uint256 payInAmount,
            uint256 takeOutAmount
        ) = abi.decode(data, (PoolKey, int24, uint256, uint256));
        (, int24 oldTick) = _currentSlot0(key);
        bool zeroForOne = newTick < oldTick;
        int128 d0 = zeroForOne
            ? -int128(uint128(payInAmount))
            : int128(uint128(takeOutAmount));
        int128 d1 = zeroForOne
            ? int128(uint128(takeOutAmount))
            : -int128(uint128(payInAmount));

        // 1. Trigger swap + hook.afterSwap BEFORE paying input currency into PoolManager!
        manager.swapInSession(key, newTick, d0, d1);

        // 2. Take output currency and settle input currency AFTER afterSwap has completed
        Currency inCurr = zeroForOne ? key.currency0 : key.currency1;
        Currency outCurr = zeroForOne ? key.currency1 : key.currency0;
        if (takeOutAmount > 0) {
            manager.take(outCurr, address(this), takeOutAmount);
        }
        if (payInAmount > 0) {
            manager.sync(inCurr);
            IERC20(Currency.unwrap(inCurr)).safeTransfer(
                address(manager),
                payInAmount
            );
            manager.settle();
        }
        return "";
    }

    function _currentSlot0(
        PoolKey memory key
    ) internal view returns (uint160 sqrtPriceX96, int24 tick) {
        bytes32 poolId = keccak256(abi.encode(key));
        bytes32 stateSlot = keccak256(
            abi.encodePacked(poolId, bytes32(uint256(6)))
        );
        uint256 packed = uint256(manager.extsload(stateSlot));
        sqrtPriceX96 = uint160(packed);
        tick = int24(uint24(packed >> 160));
    }
}

contract SingleEntryNativeBridge is ITokenBridge {
    uint256 public extraNativeAmount;
    address public extraToken;
    uint256 public extraTokenAmount;
    bool public underQuote;
    uint256 public lastAmount;
    uint256 public lastValue;

    function configure(
        uint256 _extraNative,
        address _extraToken,
        uint256 _extraTokenAmt,
        bool _underQuote
    ) external {
        extraNativeAmount = _extraNative;
        extraToken = _extraToken;
        extraTokenAmount = _extraTokenAmt;
        underQuote = _underQuote;
    }

    function quoteTransferRemote(
        uint32,
        bytes32,
        uint256 _amount
    ) external view override returns (Quote[] memory quotes) {
        uint256 nativeAmt = underQuote
            ? (_amount > 0 ? _amount - 1 : 0)
            : _amount + extraNativeAmount;
        if (extraTokenAmount > 0) {
            quotes = new Quote[](2);
            quotes[0] = Quote({token: extraToken, amount: extraTokenAmount});
            quotes[1] = Quote({token: address(0), amount: nativeAmt});
            return quotes;
        }
        quotes = new Quote[](1);
        quotes[0] = Quote({token: address(0), amount: nativeAmt});
    }

    function transferRemote(
        uint32,
        bytes32,
        uint256 _amount
    ) external payable override returns (bytes32) {
        require(msg.value >= _amount, "insufficient principal");
        lastAmount = _amount;
        lastValue = msg.value;
        return keccak256(abi.encode(_amount, msg.value));
    }
}

contract ReorderedNativeGasRouterBridge is ITokenBridge {
    uint256 public immutable fixedGas;
    uint256 public immutable routeFee;
    uint256 public lastAmount;
    uint256 public lastValue;

    constructor(uint256 _fixedGas, uint256 _routeFee) {
        fixedGas = _fixedGas;
        routeFee = _routeFee;
    }

    function quoteGasPayment(uint32) external view returns (uint256) {
        return fixedGas;
    }

    function quoteTransferRemote(
        uint32,
        bytes32,
        uint256 _amount
    ) external view override returns (Quote[] memory quotes) {
        // Reordered: principal+fee FIRST, gas SECOND (opposite of first-entry convention)
        quotes = new Quote[](2);
        quotes[0] = Quote({token: address(0), amount: _amount + routeFee});
        quotes[1] = Quote({token: address(0), amount: fixedGas});
    }

    function transferRemote(
        uint32,
        bytes32,
        uint256 _amount
    ) external payable override returns (bytes32) {
        require(
            msg.value == _amount + routeFee + fixedGas,
            "unexpected native value"
        );
        lastAmount = _amount;
        lastValue = msg.value;
        return keccak256(abi.encode(_amount, msg.value));
    }
}

contract MalformedDeltaPoolManager is MockUniswapV4PoolManager {
    bool public injectOverride;
    BalanceDelta public overrideCallerDelta;
    BalanceDelta public overrideFeesAccrued;
    bool public useCustomCallbackPayload;
    bytes public customCallbackPayload;

    function setCustomCallbackPayload(
        bool _enable,
        bytes calldata _payload
    ) external {
        useCustomCallbackPayload = _enable;
        customCallbackPayload = _payload;
    }

    function unlock(
        bytes calldata data
    ) external override returns (bytes memory result) {
        require(!isUnlocked, "already unlocked");
        isUnlocked = true;
        unlockCaller = msg.sender;

        if (useCustomCallbackPayload) {
            result = IUnlockCallback(msg.sender).unlockCallback(
                customCallbackPayload
            );
        } else {
            result = IUnlockCallback(msg.sender).unlockCallback(data);
        }

        _assertAndClearSessionDeltas();
        isUnlocked = false;
        unlockCaller = address(0);
    }

    function setDeltaOverride(
        bool _enable,
        BalanceDelta _callerDelta,
        BalanceDelta _feesAccrued
    ) external {
        injectOverride = _enable;
        overrideCallerDelta = _callerDelta;
        overrideFeesAccrued = _feesAccrued;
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
        if (injectOverride) {
            callerDelta = overrideCallerDelta;
            feesAccrued = overrideFeesAccrued;
            _recordDelta(
                msg.sender,
                Currency.unwrap(key.currency0),
                balanceDeltaAmount0(callerDelta)
            );
            _recordDelta(
                msg.sender,
                Currency.unwrap(key.currency1),
                balanceDeltaAmount1(callerDelta)
            );
            return (callerDelta, feesAccrued);
        }
        bytes32 poolId = keccak256(abi.encode(key));
        return _modifyLiquidityInternal(poolId, key, params);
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
    uint160 internal constant ALL_HOOK_MASK = uint160((1 << 14) - 1);
    uint160 internal constant AFTER_INITIALIZE_FLAG = 1 << 12;
    uint160 internal constant BEFORE_SWAP_FLAG = 1 << 7;
    uint160 internal constant AFTER_SWAP_FLAG = 1 << 6;
    uint160 internal constant REQUIRED_HOOK_FLAGS =
        AFTER_INITIALIZE_FLAG | AFTER_SWAP_FLAG;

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
        hook = _deployHook(poolManager, address(this));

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

    function _deployHook(
        IPoolManager pm,
        address initialOwner
    ) internal returns (WarpLimitOrderHook) {
        return _deployFlaggedHook(pm, initialOwner, REQUIRED_HOOK_FLAGS);
    }

    function _deployFlaggedHook(
        IPoolManager pm,
        address initialOwner,
        uint160 targetFlags
    ) internal returns (WarpLimitOrderHook) {
        (bytes32 salt, ) = _mineCreate2Salt(pm, initialOwner, targetFlags);
        return new WarpLimitOrderHook{salt: salt}(pm, initialOwner);
    }

    function _mineCreate2Salt(
        IPoolManager pm,
        address initialOwner,
        uint160 targetFlags
    ) internal view returns (bytes32 salt, address predicted) {
        bytes32 initCodeHash = keccak256(
            abi.encodePacked(
                type(WarpLimitOrderHook).creationCode,
                abi.encode(pm, initialOwner)
            )
        );
        for (uint256 s = 0; ; ++s) {
            salt = bytes32(s);
            predicted = address(
                uint160(
                    uint256(
                        keccak256(
                            abi.encodePacked(
                                bytes1(0xff),
                                address(this),
                                salt,
                                initCodeHash
                            )
                        )
                    )
                )
            );
            if (
                (uint160(predicted) & ALL_HOOK_MASK) == targetFlags &&
                predicted.code.length == 0
            ) {
                return (salt, predicted);
            }
        }
    }

    function _deployWarpRoutePair(
        ERC20Test underlying,
        string memory synthName,
        string memory synthSymbol
    ) internal returns (HypERC20Collateral originRouter, HypERC20 destRouter) {
        return
            _deployScaledWarpRoutePair(
                underlying,
                SCALE,
                SCALE,
                synthName,
                synthSymbol
            );
    }

    function _deployScaledWarpRoutePair(
        ERC20Test underlying,
        uint256 scaleNum,
        uint256 scaleDen,
        string memory synthName,
        string memory synthSymbol
    ) internal returns (HypERC20Collateral originRouter, HypERC20 destRouter) {
        originRouter = new HypERC20Collateral(
            address(underlying),
            scaleNum,
            scaleDen,
            address(originMailbox)
        );
        originRouter.initialize(address(igp), address(ism), address(this));

        HypERC20 impl = new HypERC20(
            DECIMALS,
            scaleNum,
            scaleDen,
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
        (
            HypNative originNativeRouter,
            HypERC20 destNativeSynth,
            PoolKey memory ethPoolKey
        ) = _deployNativeOutputFixture();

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

    function test_nativeOutputResidualGoesToMakerWhileGasRefundGoesToRefundAddress()
        public
    {
        (
            HypNative originNativeRouter,
            HypERC20 destNativeSynth,
            PoolKey memory ethPoolKey
        ) = _deployNativeOutputFixture();

        // Configure a RegressiveFee in native ETH so probe leaves positive native residual
        RegressiveFee nativeFee = new RegressiveFee(
            address(0),
            0.005 ether,
            0.002 ether,
            address(this)
        );
        originNativeRouter.setFeeRecipient(address(nativeFee));

        uint256 extraGas = 0.04 ether;
        vm.startPrank(ALICE);
        token1.approve(address(hook), type(uint256).max);
        (uint256 orderId, ) = hook.placeOrder{
            value: _expectedGasPayment() + extraGas
        }(
            WarpLimitOrderHook.PlaceOrderParams({
                key: ethPoolKey,
                tickLower: 20,
                zeroForOne: false,
                liquidity: 5e18,
                minAmountOut: 1,
                destinationDomain: DEST_DOMAIN,
                recipient: BOB.addressToBytes32(),
                warpRouter: address(originNativeRouter),
                refundAddress: CAROL // Distinct from maker ALICE
            })
        );
        vm.stopPrank();

        poolManager.executeSwapToTick(ethPoolKey, 15);

        (bool ready, uint256 grossOut, uint256 bridgeOut, , ) = hook
            .quoteFulfillOrder(orderId);
        assertTrue(ready);
        Quote[] memory quotes = originNativeRouter.quoteTransferRemote(
            DEST_DOMAIN,
            BOB.addressToBytes32(),
            bridgeOut
        );
        uint256 expectedTokenCharge = quotes[1].amount + quotes[2].amount;
        uint256 expectedResidual = grossOut - expectedTokenCharge;

        uint256 aliceEthBefore = ALICE.balance;
        uint256 carolEthBefore = CAROL.balance;

        vm.prank(RELAYER);
        hook.fulfillOrder(orderId);
        destMailbox.processNextInboundMessage();

        // CAROL (refundAddress) receives ONLY unused gasDeposit; ALICE (maker) receives native output residual
        assertEq(CAROL.balance - carolEthBefore, extraGas);
        assertEq(ALICE.balance - aliceEthBefore, expectedResidual);
        assertEq(destNativeSynth.balanceOf(BOB), bridgeOut);
        assertEq(address(hook).balance, 0);
    }

    function _deployNativeOutputFixture()
        internal
        returns (
            HypNative originNativeRouter,
            HypERC20 destNativeSynth,
            PoolKey memory ethPoolKey
        )
    {
        originNativeRouter = new HypNative(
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
        destNativeSynth = HypERC20(address(proxy));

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

        ethPoolKey = PoolKey({
            currency0: Currency.wrap(address(0)),
            currency1: Currency.wrap(address(token1)),
            fee: 3000,
            tickSpacing: TICK_SPACING,
            hooks: IHooks(address(hook))
        });
        poolManager.initializePool(ethPoolKey, 50);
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

        (, uint256 grossOut, , , ) = hook.quoteFulfillOrder(orderId);

        // Relayer cannot fulfill because minAmountOut is not met
        vm.prank(RELAYER);
        vm.expectRevert(
            abi.encodeWithSelector(
                WarpLimitOrderHook.SlippageExceeded.selector,
                grossOut,
                uint256(type(uint128).max)
            )
        );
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
        // Direct call to afterInitialize / unlockCallback by non-poolManager reverts
        vm.expectRevert(WarpLimitOrderHook.UnauthorizedPoolManager.selector);
        hook.afterInitialize(address(this), poolKey, 1, 0);

        vm.expectRevert(WarpLimitOrderHook.UnauthorizedPoolManager.selector);
        hook.unlockCallback("");

        vm.prank(address(poolManager));
        vm.expectRevert(WarpLimitOrderHook.UnauthorizedPoolManager.selector);
        hook.unlockCallback("");

        // Unapproved warpRouter reverts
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
        vm.expectRevert(
            abi.encodeWithSelector(
                WarpLimitOrderHook.InvalidOrderSideForCurrentTick.selector,
                int24(0),
                int24(0),
                true
            )
        );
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

        // Malicious refundAddress attempting reentrancy has its reentrant call blocked by nonReentrant
        // WITHOUT blocking fulfillment; unpaid gas refund is escrowed for maker pull-claim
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

        // Case A: reentrant call inside receive() is blocked by ReentrantCall without reverting refund
        attacker.configure(orderId, false);
        poolManager.executeSwapToTick(poolKey, 20);

        vm.prank(RELAYER);
        hook.fulfillOrder(orderId);
        assertTrue(attacker.reentrancyBlocked());

        // Case B: reentrant call inside receive() that also reverts escrows unpaid refund for maker
        poolManager.executeSwapToTick(poolKey, 0);
        uint256 depositWithExtra = _expectedGasPayment() + 0.01 ether;
        vm.prank(ALICE);
        (uint256 orderId2, ) = hook.placeOrder{value: depositWithExtra}(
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
        attacker.configure(orderId2, true);
        poolManager.executeSwapToTick(poolKey, 20);

        vm.prank(RELAYER);
        hook.fulfillOrder(orderId2);
        assertEq(hook.claimableNative(ALICE), 0.01 ether);

        uint256 aliceEthBefore = ALICE.balance;
        vm.prank(ALICE);
        uint256 claimed = hook.claimNativeRefund(payable(ALICE));
        assertEq(claimed, 0.01 ether);
        assertEq(ALICE.balance - aliceEthBefore, 0.01 ether);
        assertEq(hook.claimableNative(ALICE), 0);
    }

    function test_rejectingRefundAddress_doesNotBlockCancelWithdrawOrBatchFulfill()
        public
    {
        RejectingRefundReceiver rejector = new RejectingRefundReceiver();
        uint256 gasReq = _expectedGasPayment();

        vm.startPrank(ALICE);
        token0.approve(address(hook), type(uint256).max);

        // 1. cancelOrder succeeds even when refundAddress rejects ETH
        (uint256 cancelId, ) = hook.placeOrder{value: 0.02 ether}(
            WarpLimitOrderHook.PlaceOrderParams({
                key: poolKey,
                tickLower: 10,
                zeroForOne: true,
                liquidity: 2e18,
                minAmountOut: 1,
                destinationDomain: DEST_DOMAIN,
                recipient: BOB.addressToBytes32(),
                warpRouter: address(originRouter1),
                refundAddress: address(rejector)
            })
        );
        (, , uint256 escrowedAfterCancel) = _cancelAndReadClaimable(
            ALICE,
            cancelId
        );
        assertEq(escrowedAfterCancel, 0.02 ether);

        // 2. withdrawFilledOrder and batch fulfillOrders succeed even when refundAddress rejects ETH
        (uint256 withdrawId, ) = hook.placeOrder{value: 0.03 ether}(
            WarpLimitOrderHook.PlaceOrderParams({
                key: poolKey,
                tickLower: 10,
                zeroForOne: true,
                liquidity: 2e18,
                minAmountOut: 1,
                destinationDomain: DEST_DOMAIN,
                recipient: BOB.addressToBytes32(),
                warpRouter: address(originRouter1),
                refundAddress: address(rejector)
            })
        );
        (uint256 batchRejectId, ) = hook.placeOrder{value: gasReq + 0.04 ether}(
            WarpLimitOrderHook.PlaceOrderParams({
                key: poolKey,
                tickLower: 10,
                zeroForOne: true,
                liquidity: 2e18,
                minAmountOut: 1,
                destinationDomain: DEST_DOMAIN,
                recipient: BOB.addressToBytes32(),
                warpRouter: address(originRouter1),
                refundAddress: address(rejector)
            })
        );
        vm.stopPrank();

        vm.startPrank(CAROL);
        token0.approve(address(hook), type(uint256).max);
        (uint256 batchNormalId, ) = hook.placeOrder{value: gasReq}(
            WarpLimitOrderHook.PlaceOrderParams({
                key: poolKey,
                tickLower: 10,
                zeroForOne: true,
                liquidity: 2e18,
                minAmountOut: 1,
                destinationDomain: DEST_DOMAIN,
                recipient: CAROL.addressToBytes32(),
                warpRouter: address(originRouter1),
                refundAddress: CAROL
            })
        );
        vm.stopPrank();

        poolManager.executeSwapToTick(poolKey, 20);

        vm.prank(ALICE);
        uint256 localOut = hook.withdrawFilledOrder(withdrawId);
        assertGt(localOut, 0);
        assertEq(hook.claimableNative(ALICE), 0.05 ether);

        uint256[] memory batchIds = new uint256[](2);
        batchIds[0] = batchRejectId;
        batchIds[1] = batchNormalId;

        vm.prank(RELAYER);
        bytes32[] memory msgIds = hook.fulfillOrders(batchIds);
        assertEq(msgIds.length, 2);
        assertEq(hook.claimableNative(ALICE), 0.09 ether);

        // Validate claimNativeRefund guards and payout to an arbitrary payable address
        vm.prank(ALICE);
        vm.expectRevert(WarpLimitOrderHook.InvalidOrderParameters.selector);
        hook.claimNativeRefund(payable(address(0)));

        vm.prank(BOB);
        vm.expectRevert(WarpLimitOrderHook.NoClaimableNative.selector);
        hook.claimNativeRefund(payable(BOB));

        vm.prank(ALICE);
        vm.expectRevert(WarpLimitOrderHook.NativeTransferFailed.selector);
        hook.claimNativeRefund(payable(address(rejector)));

        uint256 bobEthBefore = BOB.balance;
        vm.prank(ALICE);
        uint256 totalClaimed = hook.claimNativeRefund(payable(BOB));
        assertEq(totalClaimed, 0.09 ether);
        assertEq(BOB.balance - bobEthBefore, 0.09 ether);
        assertEq(hook.claimableNative(ALICE), 0);
    }

    function _cancelAndReadClaimable(
        address maker,
        uint256 orderId
    ) internal returns (uint256 a0, uint256 a1, uint256 claimable) {
        vm.stopPrank();
        vm.prank(maker);
        (a0, a1) = hook.cancelOrder(orderId);
        claimable = hook.claimableNative(maker);
        vm.startPrank(maker);
    }

    function test_joinEpochAfterFeesAccrued_chargesFullPrincipalAndPreservesPriorFees()
        public
    {
        uint128 liq = 10e18;

        // Fee-free control on [40, 50] to measure exact principal required at tick = 0
        vm.startPrank(ALICE);
        token0.approve(address(hook), type(uint256).max);
        (, uint256 controlPrincipalIn) = hook.placeOrder(
            WarpLimitOrderHook.PlaceOrderParams({
                key: poolKey,
                tickLower: 20,
                zeroForOne: true,
                liquidity: liq,
                minAmountOut: 1,
                destinationDomain: DEST_DOMAIN,
                recipient: ALICE.addressToBytes32(),
                warpRouter: address(originRouter1),
                refundAddress: ALICE
            })
        );
        vm.stopPrank();

        (, uint256 epochId, , , , , , , , , ) = hook.orders(1);

        // Simulate price entering [20, 30] and returning to 0, accruing BOTH currency0 and currency1 fees
        poolManager.executeSwapToTick(poolKey, 25);
        poolManager.accruePositionFees(
            poolKey,
            address(hook),
            20,
            30,
            bytes32(epochId),
            1e18, // input-side token0 fee
            0.8e18 // opposite-side token1 fee
        );
        poolManager.executeSwapToTick(poolKey, 0);

        // CAROL joins the same epoch [20, 30] with equal liquidity:
        // must NOT revert on opposite-currency fee delta and must pay FULL controlPrincipalIn
        uint256 carolToken0Before = token0.balanceOf(CAROL);
        vm.startPrank(CAROL);
        token0.approve(address(hook), type(uint256).max);
        (uint256 carolOrder, uint256 carolAmountIn) = hook.placeOrder(
            WarpLimitOrderHook.PlaceOrderParams({
                key: poolKey,
                tickLower: 20,
                zeroForOne: true,
                liquidity: liq,
                minAmountOut: 1,
                destinationDomain: DEST_DOMAIN,
                recipient: CAROL.addressToBytes32(),
                warpRouter: address(originRouter1),
                refundAddress: CAROL
            })
        );
        vm.stopPrank();

        assertEq(carolAmountIn, controlPrincipalIn);
        assertEq(
            carolToken0Before - token0.balanceOf(CAROL),
            controlPrincipalIn
        );

        // Accrue post-join fees (0.6e18 token0, 0.4e18 token1) shared 50/50 across 20e18 total liquidity
        poolManager.accruePositionFees(
            poolKey,
            address(hook),
            20,
            30,
            bytes32(epochId),
            0.6e18,
            0.4e18
        );

        // Cross [20, 30] completely to fill the epoch
        poolManager.executeSwapToTick(poolKey, 30);

        uint256 aliceT0Before = token0.balanceOf(ALICE);
        uint256 aliceT1Before = token1.balanceOf(ALICE);
        uint256 carolT0Before = token0.balanceOf(CAROL);
        uint256 carolT1Before = token1.balanceOf(CAROL);

        vm.prank(ALICE);
        uint256 aliceOut = hook.withdrawFilledOrder(1);
        vm.prank(CAROL);
        uint256 carolOut = hook.withdrawFilledOrder(carolOrder);

        uint256 singlePrincipalOut = TestTickMath.getAmount1Delta(
            TestTickMath.getSqrtRatioAtTick(20),
            TestTickMath.getSqrtRatioAtTick(30),
            liq,
            false
        );

        // Alice earned 1.0e18 pre-join + 0.3e18 post-join = 1.3e18 token0, and 0.8e18 + 0.2e18 = 1.0e18 token1
        assertApproxEqAbs(token0.balanceOf(ALICE) - aliceT0Before, 1.3e18, 2);
        assertApproxEqAbs(aliceOut, singlePrincipalOut + 1.0e18, 2);
        assertEq(token1.balanceOf(ALICE) - aliceT1Before, aliceOut);

        // Carol earned ONLY her 0.3e18 post-join token0 and 0.2e18 post-join token1
        assertApproxEqAbs(token0.balanceOf(CAROL) - carolT0Before, 0.3e18, 2);
        assertApproxEqAbs(carolOut, singlePrincipalOut + 0.2e18, 2);
        assertEq(token1.balanceOf(CAROL) - carolT1Before, carolOut);

        assertEq(token0.balanceOf(address(hook)), 0);
        assertEq(token1.balanceOf(address(hook)), 0);
    }

    function test_partialCancelAfterFeesAccrued_paysOnlyCancellingShareAndRetainsRest()
        public
    {
        uint128 liq = uint128(1 << 64);

        vm.startPrank(ALICE);
        token0.approve(address(hook), type(uint256).max);
        (uint256 aliceOrder, ) = hook.placeOrder(
            WarpLimitOrderHook.PlaceOrderParams({
                key: poolKey,
                tickLower: 20,
                zeroForOne: true,
                liquidity: liq,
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
        (uint256 carolOrder, ) = hook.placeOrder(
            WarpLimitOrderHook.PlaceOrderParams({
                key: poolKey,
                tickLower: 20,
                zeroForOne: true,
                liquidity: liq,
                minAmountOut: 1,
                destinationDomain: DEST_DOMAIN,
                recipient: CAROL.addressToBytes32(),
                warpRouter: address(originRouter1),
                refundAddress: CAROL
            })
        );
        vm.stopPrank();

        (, uint256 epochId, , , , , , , , , ) = hook.orders(aliceOrder);

        // Accrue 1e18 + 3 wei of token0 and 0.6e18 + 3 wei of token1 across both equal orders
        poolManager.accruePositionFees(
            poolKey,
            address(hook),
            20,
            30,
            bytes32(epochId),
            1e18 + 3,
            0.6e18 + 3
        );

        uint256 expectedPrincipal0 = TestTickMath.getAmount0Delta(
            TestTickMath.getSqrtRatioAtTick(20),
            TestTickMath.getSqrtRatioAtTick(30),
            liq,
            false
        );

        // First cancellation realizes full position fees in PoolManager, pays Alice ONLY her half (rounded down),
        // and retains Carol's half + rounding remainder in hook custody
        uint256 aliceT0Before = token0.balanceOf(ALICE);
        uint256 aliceT1Before = token1.balanceOf(ALICE);
        vm.prank(ALICE);
        (uint256 a0, uint256 a1) = hook.cancelOrder(aliceOrder);

        assertApproxEqAbs(a0, expectedPrincipal0 + 0.5e18 + 1, 2);
        assertApproxEqAbs(a1, 0.3e18 + 1, 2);
        assertEq(token0.balanceOf(ALICE) - aliceT0Before, a0);
        assertEq(token1.balanceOf(ALICE) - aliceT1Before, a1);

        // Last cancellation pays Carol all remaining fee credit (including odd-wei remainder)
        uint256 carolT0Before = token0.balanceOf(CAROL);
        uint256 carolT1Before = token1.balanceOf(CAROL);
        vm.prank(CAROL);
        (uint256 c0, uint256 c1) = hook.cancelOrder(carolOrder);

        assertEq(
            (a0 - expectedPrincipal0) + (c0 - expectedPrincipal0),
            1e18 + 3
        );
        assertEq(a1 + c1, 0.6e18 + 3);
        assertEq(token0.balanceOf(CAROL) - carolT0Before, c0);
        assertEq(token1.balanceOf(CAROL) - carolT1Before, c1);
        assertEq(token0.balanceOf(address(hook)), 0);
        assertEq(token1.balanceOf(address(hook)), 0);
    }

    function test_zeroOutputOrder_reportedNotReadyAndRejectedOnFulfill()
        public
    {
        // 1-wei liquidity in [10, 20] pays 1 wei rounded up on placement and rounds down to 0 output on fill
        vm.startPrank(ALICE);
        token0.approve(address(hook), type(uint256).max);
        (uint256 orderId, uint256 amountIn) = hook.placeOrder{
            value: _expectedGasPayment()
        }(
            WarpLimitOrderHook.PlaceOrderParams({
                key: poolKey,
                tickLower: 10,
                zeroForOne: true,
                liquidity: 1,
                minAmountOut: 0,
                destinationDomain: DEST_DOMAIN,
                recipient: BOB.addressToBytes32(),
                warpRouter: address(originRouter1),
                refundAddress: ALICE
            })
        );
        vm.stopPrank();
        assertEq(amountIn, 1);

        poolManager.executeSwapToTick(poolKey, 20);

        (bool ready, uint256 grossOut, uint256 bridgeOut, , ) = hook
            .quoteFulfillOrder(orderId);
        assertEq(grossOut, 0);
        assertEq(bridgeOut, 0);
        assertFalse(ready);

        vm.prank(RELAYER);
        vm.expectRevert(
            abi.encodeWithSelector(
                WarpLimitOrderHook.InsufficientBridgeOutput.selector,
                0,
                1
            )
        );
        hook.fulfillOrder(orderId);
    }

    function test_bridgePlanner_highLinearFee_fulfillsSmallerAffordableCandidate()
        public
    {
        uint128 liq = 2_000_000;
        uint256 grossExpected = TestTickMath.getAmount1Delta(
            TestTickMath.getSqrtRatioAtTick(10),
            TestTickMath.getSqrtRatioAtTick(20),
            liq,
            false
        );
        assertGt(grossExpected, 100);

        // Exact CodeRabbit LinearFee case: fee(grossOut) == grossOut (tokenAtGross = 2 * grossOut),
        // so a transfer of grossOut / 2 costs grossOut / 2 in fees and fits within grossOut!
        LinearFee highLinear = new LinearFee(
            address(token1),
            2 * grossExpected,
            grossExpected,
            address(this)
        );
        originRouter1.setFeeRecipient(address(highLinear));

        uint256 halfOut = grossExpected / 2;
        vm.startPrank(ALICE);
        token0.approve(address(hook), type(uint256).max);
        (uint256 linearOrderId, ) = hook.placeOrder{
            value: _expectedGasPayment()
        }(
            WarpLimitOrderHook.PlaceOrderParams({
                key: poolKey,
                tickLower: 10,
                zeroForOne: true,
                liquidity: liq,
                minAmountOut: halfOut,
                destinationDomain: DEST_DOMAIN,
                recipient: BOB.addressToBytes32(),
                warpRouter: address(originRouter1),
                refundAddress: ALICE
            })
        );
        vm.stopPrank();

        poolManager.executeSwapToTick(poolKey, 20);

        (bool readyLin, uint256 grossLin, uint256 bridgeLin, , ) = hook
            .quoteFulfillOrder(linearOrderId);
        assertEq(grossLin, grossExpected);
        assertTrue(readyLin);
        assertEq(bridgeLin, halfOut);

        vm.prank(RELAYER);
        hook.fulfillOrder(linearOrderId);
        destMailbox.processNextInboundMessage();
        assertEq(destRouter1.balanceOf(BOB), halfOut);
    }

    function test_bridgePlanner_extremeFlatFeeFallbackAndUnaffordableRejection()
        public
    {
        uint128 liq = 2_000_000;
        uint256 grossExpected = TestTickMath.getAmount1Delta(
            TestTickMath.getSqrtRatioAtTick(10),
            TestTickMath.getSqrtRatioAtTick(20),
            liq,
            false
        );

        FixedTokenFee fixedFee = new FixedTokenFee(
            address(token1),
            grossExpected - 1
        );
        originRouter1.setFeeRecipient(address(fixedFee));

        vm.startPrank(ALICE);
        token0.approve(address(hook), type(uint256).max);
        (uint256 flatOrderId, ) = hook.placeOrder{value: _expectedGasPayment()}(
            WarpLimitOrderHook.PlaceOrderParams({
                key: poolKey,
                tickLower: 10,
                zeroForOne: true,
                liquidity: liq,
                minAmountOut: 1,
                destinationDomain: DEST_DOMAIN,
                recipient: CAROL.addressToBytes32(),
                warpRouter: address(originRouter1),
                refundAddress: ALICE
            })
        );
        vm.stopPrank();

        poolManager.executeSwapToTick(poolKey, 20);

        (bool readyFlat, , uint256 bridgeFlat, , ) = hook.quoteFulfillOrder(
            flatOrderId
        );
        assertTrue(readyFlat);
        assertEq(bridgeFlat, 1);

        // Increase flat fee to grossExpected so NO positive transfer is affordable
        fixedFee.setFeeAmount(grossExpected);
        (bool readyUnaffordable, , uint256 bridgeUnaffordable, , ) = hook
            .quoteFulfillOrder(flatOrderId);
        assertFalse(readyUnaffordable);
        assertEq(bridgeUnaffordable, 0);

        vm.prank(RELAYER);
        vm.expectRevert(
            abi.encodeWithSelector(
                WarpLimitOrderHook.InsufficientBridgeOutput.selector,
                grossExpected,
                2 * grossExpected
            )
        );
        hook.fulfillOrder(flatOrderId);

        // Lower fee back to grossExpected - 1 and fulfill the 1-unit transfer cleanly
        fixedFee.setFeeAmount(grossExpected - 1);
        vm.prank(RELAYER);
        hook.fulfillOrder(flatOrderId);
        destMailbox.processNextInboundMessage();
        assertEq(destRouter1.balanceOf(CAROL), 1);
    }

    function test_downscalingWarpRoute_rejectsZeroOutboundAndPreservesOneToOneUnitTransfer()
        public
    {
        // Deploy 1:2 downscaling Warp Route (scaleNumerator = 1, scaleDenominator = 2)
        (
            HypERC20Collateral scaledOrigin,
            HypERC20 scaledDest
        ) = _deployScaledWarpRoutePair(token1, 1, 2, "Scaled Token1", "sTKN1");
        hook.setAllowedWarpRouter(address(token1), address(scaledOrigin), true);

        // Liquidity = 2_002 in [10, 20] yields grossOut = 1 wei (`1 * (sqrt(20) - sqrt(10)) / Q96`)
        uint128 oneWeiOutLiq = 2_002;
        uint256 oneWeiOut = TestTickMath.getAmount1Delta(
            TestTickMath.getSqrtRatioAtTick(10),
            TestTickMath.getSqrtRatioAtTick(20),
            oneWeiOutLiq,
            false
        );
        assertEq(oneWeiOut, 1);

        vm.startPrank(ALICE);
        token0.approve(address(hook), type(uint256).max);

        // Order A on 1:2 downscaling route with grossOut = 1, minAmountOut = 1 -> outbound rounds to 0, MUST be rejected!
        (uint256 scaledOrderId, ) = hook.placeOrder{
            value: _expectedGasPayment()
        }(
            WarpLimitOrderHook.PlaceOrderParams({
                key: poolKey,
                tickLower: 10,
                zeroForOne: true,
                liquidity: oneWeiOutLiq,
                minAmountOut: 1,
                destinationDomain: DEST_DOMAIN,
                recipient: BOB.addressToBytes32(),
                warpRouter: address(scaledOrigin),
                refundAddress: ALICE
            })
        );

        // Order B on 1:1 route at [20, 30] with 1-unit output -> MUST keep working!
        uint128 oneWeiLiq20 = 2_005;
        assertEq(
            TestTickMath.getAmount1Delta(
                TestTickMath.getSqrtRatioAtTick(20),
                TestTickMath.getSqrtRatioAtTick(30),
                oneWeiLiq20,
                false
            ),
            1
        );
        (uint256 oneToOneOrderId, ) = hook.placeOrder{
            value: _expectedGasPayment()
        }(
            WarpLimitOrderHook.PlaceOrderParams({
                key: poolKey,
                tickLower: 20,
                zeroForOne: true,
                liquidity: oneWeiLiq20,
                minAmountOut: 1,
                destinationDomain: DEST_DOMAIN,
                recipient: BOB.addressToBytes32(),
                warpRouter: address(originRouter1),
                refundAddress: ALICE
            })
        );
        vm.stopPrank();

        poolManager.executeSwapToTick(poolKey, 30);

        // 1:2 route order with 1-wei output is marked NOT ready and rejected before claiming shares or marking Fulfilled
        (bool scaledReady, uint256 scaledGross, , , ) = hook.quoteFulfillOrder(
            scaledOrderId
        );
        assertEq(scaledGross, 1);
        assertFalse(scaledReady);

        vm.prank(RELAYER);
        vm.expectRevert(
            abi.encodeWithSelector(
                WarpLimitOrderHook.InsufficientBridgeOutput.selector,
                1,
                2
            )
        );
        hook.fulfillOrder(scaledOrderId);

        // Maker retains full Open status and withdraws the 1-wei output locally without loss
        uint256 aliceT1Before = token1.balanceOf(ALICE);
        vm.prank(ALICE);
        uint256 withdrawn = hook.withdrawFilledOrder(scaledOrderId);
        assertEq(withdrawn, 1);
        assertEq(token1.balanceOf(ALICE) - aliceT1Before, 1);
        assertEq(scaledDest.balanceOf(BOB), 0);

        // Meanwhile, 1-unit transfer on 1:1 route succeeds end-to-end
        (bool oneToOneReady, , , , ) = hook.quoteFulfillOrder(oneToOneOrderId);
        assertTrue(oneToOneReady);
        vm.prank(RELAYER);
        (, uint256 bridgedOne) = hook.fulfillOrder(oneToOneOrderId);
        assertEq(bridgedOne, 1);
        destMailbox.processNextInboundMessage();
        assertEq(destRouter1.balanceOf(BOB), 1);
    }

    function test_mockPoolManager_revertsOnUnsettledUnlockDelta() public {
        UnsettledUnlockHarness harness = new UnsettledUnlockHarness(
            poolManager,
            token0
        );
        token0.transfer(address(harness), 10e18);

        vm.expectRevert(bytes("CurrencyNotSettled"));
        harness.runUnlock(poolKey, true);

        // Exact settlement succeeds cleanly
        harness.runUnlock(poolKey, false);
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

    struct MultiMakerClaimCheck {
        uint256 epochId;
        uint256 orderA;
        uint256 orderB;
        uint128 liqA;
        uint128 liqB;
        uint256 amountInA;
        uint256 amountInB;
        uint256 realizedPreFee0;
        uint256 realizedPostFee1;
        bool doCancel;
        bool claimBFirst;
    }

    function testFuzz_multiMakerPreAndPostJoinFeeConservation(
        uint64 rawLiqA,
        uint64 rawLiqB,
        uint64 rawPreFee0,
        uint64 rawPostFee1,
        bool doCancel,
        bool claimBFirst
    ) public {
        MultiMakerClaimCheck memory ctx;
        ctx.liqA = uint128(bound(rawLiqA, 1e6, 1_000e18));
        ctx.liqB = uint128(bound(rawLiqB, 1e6, 1_000e18));
        ctx.doCancel = doCancel;
        ctx.claimBFirst = claimBFirst;
        uint128 preFee0 = uint128(bound(rawPreFee0, 0, 10e18));
        uint128 postFee1 = uint128(bound(rawPostFee1, 0, 10e18));

        vm.startPrank(ALICE);
        token0.approve(address(hook), type(uint256).max);
        (ctx.orderA, ctx.amountInA) = hook.placeOrder(
            WarpLimitOrderHook.PlaceOrderParams({
                key: poolKey,
                tickLower: 20,
                zeroForOne: true,
                liquidity: ctx.liqA,
                minAmountOut: 1,
                destinationDomain: DEST_DOMAIN,
                recipient: ALICE.addressToBytes32(),
                warpRouter: address(originRouter1),
                refundAddress: ALICE
            })
        );
        vm.stopPrank();

        (, ctx.epochId, , , , , , , , , ) = hook.orders(ctx.orderA);

        if (preFee0 > 0) {
            poolManager.accruePositionFees(
                poolKey,
                address(hook),
                20,
                30,
                bytes32(ctx.epochId),
                preFee0,
                0
            );
            uint256 growth0 = Math.mulDiv(preFee0, 1 << 128, ctx.liqA);
            ctx.realizedPreFee0 = Math.mulDiv(growth0, ctx.liqA, 1 << 128);
        }

        vm.startPrank(CAROL);
        token0.approve(address(hook), type(uint256).max);
        (ctx.orderB, ctx.amountInB) = hook.placeOrder(
            WarpLimitOrderHook.PlaceOrderParams({
                key: poolKey,
                tickLower: 20,
                zeroForOne: true,
                liquidity: ctx.liqB,
                minAmountOut: 1,
                destinationDomain: DEST_DOMAIN,
                recipient: CAROL.addressToBytes32(),
                warpRouter: address(originRouter1),
                refundAddress: CAROL
            })
        );
        vm.stopPrank();

        // Verify hook's counter against the independently calculated pre-join fee
        assertEq(hook.epochBonusInTotal(ctx.epochId), ctx.realizedPreFee0);

        if (postFee1 > 0) {
            poolManager.accruePositionFees(
                poolKey,
                address(hook),
                20,
                30,
                bytes32(ctx.epochId),
                0,
                postFee1
            );
            uint256 totalLiq = ctx.liqA + ctx.liqB;
            uint256 growth1 = Math.mulDiv(postFee1, 1 << 128, totalLiq);
            ctx.realizedPostFee1 = Math.mulDiv(growth1, totalLiq, 1 << 128);
        }

        _exerciseAndVerifyMultiMakerClaims(ctx);
    }

    function _exerciseAndVerifyMultiMakerClaims(
        MultiMakerClaimCheck memory ctx
    ) internal {
        uint256 aliceT0Before = token0.balanceOf(ALICE);
        uint256 aliceT1Before = token1.balanceOf(ALICE);
        uint256 carolT0Before = token0.balanceOf(CAROL);
        uint256 carolT1Before = token1.balanceOf(CAROL);

        uint256 principalOutTotal = _runMultiMakerExit(ctx);

        {
            uint256 aliceGain0 = token0.balanceOf(ALICE) - aliceT0Before;
            uint256 carolGain0 = token0.balanceOf(CAROL) - carolT0Before;
            uint256 alicePrin0 = ctx.doCancel
                ? _expectedCancelPrin0(ctx.liqA)
                : 0;
            uint256 carolPrin0 = ctx.doCancel
                ? _expectedCancelPrin0(ctx.liqB)
                : 0;

            if (ctx.claimBFirst) {
                assertEq(carolGain0, carolPrin0);
                assertEq(aliceGain0, alicePrin0 + ctx.realizedPreFee0);
            } else {
                assertApproxEqAbs(
                    aliceGain0,
                    alicePrin0 + ctx.realizedPreFee0,
                    1
                );
                assertLe(carolGain0 - carolPrin0, 1);
            }
            assertEq(
                aliceGain0 + carolGain0,
                alicePrin0 + carolPrin0 + ctx.realizedPreFee0
            );
        }

        {
            uint256 aliceGain1 = token1.balanceOf(ALICE) - aliceT1Before;
            uint256 carolGain1 = token1.balanceOf(CAROL) - carolT1Before;
            uint256 totalLiq = ctx.liqA + ctx.liqB;
            uint256 expectedOutA = (principalOutTotal * ctx.liqA) /
                totalLiq +
                (ctx.realizedPostFee1 * ctx.liqA) /
                totalLiq;
            uint256 expectedOutB = (principalOutTotal * ctx.liqB) /
                totalLiq +
                (ctx.realizedPostFee1 * ctx.liqB) /
                totalLiq;
            if (ctx.claimBFirst) {
                assertApproxEqAbs(carolGain1, expectedOutB, 1);
                assertApproxEqAbs(aliceGain1, expectedOutA, 3);
            } else {
                assertApproxEqAbs(aliceGain1, expectedOutA, 1);
                assertApproxEqAbs(carolGain1, expectedOutB, 3);
            }
            assertEq(
                aliceGain1 + carolGain1,
                principalOutTotal + ctx.realizedPostFee1
            );
        }

        assertEq(token0.balanceOf(address(hook)), 0);
        assertEq(token1.balanceOf(address(hook)), 0);
    }

    function _expectedCancelPrin0(uint128 liq) internal pure returns (uint256) {
        return
            TestTickMath.getAmount0Delta(
                TestTickMath.getSqrtRatioAtTick(20),
                TestTickMath.getSqrtRatioAtTick(30),
                liq,
                false
            );
    }

    function _runMultiMakerExit(
        MultiMakerClaimCheck memory ctx
    ) internal returns (uint256 principalOutTotal) {
        if (ctx.doCancel) {
            if (ctx.claimBFirst) {
                vm.prank(CAROL);
                hook.cancelOrder(ctx.orderB);
                vm.prank(ALICE);
                hook.cancelOrder(ctx.orderA);
            } else {
                vm.prank(ALICE);
                hook.cancelOrder(ctx.orderA);
                vm.prank(CAROL);
                hook.cancelOrder(ctx.orderB);
            }
            return 0;
        }
        poolManager.executeSwapToTick(poolKey, 30);
        (, , , , , uint256 amountOutTotal, , ) = hook.epochs(ctx.epochId);
        principalOutTotal = amountOutTotal - ctx.realizedPostFee1;
        if (ctx.claimBFirst) {
            vm.prank(CAROL);
            hook.withdrawFilledOrder(ctx.orderB);
            vm.prank(ALICE);
            hook.withdrawFilledOrder(ctx.orderA);
        } else {
            vm.prank(ALICE);
            hook.withdrawFilledOrder(ctx.orderA);
            vm.prank(CAROL);
            hook.withdrawFilledOrder(ctx.orderB);
        }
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
        assertEq(
            hook.epochBonusInClaimed(epochId),
            hook.epochBonusInTotal(epochId)
        );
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

    function _configureErc20FeeHookIgp(
        address feeTokenAddr
    ) internal returns (InterchainGasPaymaster tokenIgp) {
        tokenIgp = new InterchainGasPaymaster();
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
            feeToken: feeTokenAddr,
            remoteDomain: DEST_DOMAIN,
            gasOracle: oracle
        });
        tokenIgp.setTokenGasOracles(tokenOracles);
    }

    function test_collateralHypERC20WithErc20FeeHook_gaslessFulfill() public {
        InterchainGasPaymaster tokenIgp = _configureErc20FeeHookIgp(
            address(token1)
        );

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

    function _deploySyntheticOriginPair()
        internal
        returns (
            HypERC20 originSynth,
            HypERC20 destSynth,
            InterchainGasPaymaster synthIgp
        )
    {
        HypERC20 originImpl = new HypERC20(
            DECIMALS,
            SCALE,
            SCALE,
            address(originMailbox)
        );
        TransparentUpgradeableProxy originProxy = new TransparentUpgradeableProxy(
                address(originImpl),
                PROXY_ADMIN,
                abi.encodeWithSelector(
                    HypERC20.initialize.selector,
                    INITIAL_SUPPLY,
                    "Origin Synth",
                    "oSYN",
                    address(noopHook),
                    address(ism),
                    address(this)
                )
            );
        originSynth = HypERC20(address(originProxy));

        HypERC20 destImpl = new HypERC20(
            DECIMALS,
            SCALE,
            SCALE,
            address(destMailbox)
        );
        TransparentUpgradeableProxy destProxy = new TransparentUpgradeableProxy(
            address(destImpl),
            PROXY_ADMIN,
            abi.encodeWithSelector(
                HypERC20.initialize.selector,
                0,
                "Dest Synth",
                "dSYN",
                address(noopHook),
                address(ism),
                address(this)
            )
        );
        destSynth = HypERC20(address(destProxy));

        originSynth.enrollRemoteRouter(
            DEST_DOMAIN,
            address(destSynth).addressToBytes32()
        );
        destSynth.enrollRemoteRouter(
            ORIGIN_DOMAIN,
            address(originSynth).addressToBytes32()
        );

        GasRouter.GasRouterConfig[]
            memory gasConfigs = new GasRouter.GasRouterConfig[](1);
        gasConfigs[0] = GasRouter.GasRouterConfig({
            domain: DEST_DOMAIN,
            gas: DEST_GAS_LIMIT
        });
        originSynth.setDestinationGas(gasConfigs);

        synthIgp = _configureErc20FeeHookIgp(address(originSynth));
        originSynth.setHook(address(synthIgp));
        originSynth.setFeeHook(address(synthIgp));

        hook.setAllowedWarpRouter(
            address(originSynth),
            address(originSynth),
            true
        );
    }

    function test_syntheticHypERC20OriginWithErc20FeeHook_gaslessFulfill()
        public
    {
        (
            HypERC20 originSynth,
            HypERC20 destSynth,
            InterchainGasPaymaster synthIgp
        ) = _deploySyntheticOriginPair();

        // Seed poolManager with originSynth reserves and build ordered PoolKey
        originSynth.transfer(address(poolManager), INITIAL_SUPPLY / 2);
        bool zeroForOne = address(token0) < address(originSynth);
        PoolKey memory synthKey = PoolKey({
            currency0: Currency.wrap(
                zeroForOne ? address(token0) : address(originSynth)
            ),
            currency1: Currency.wrap(
                zeroForOne ? address(originSynth) : address(token0)
            ),
            fee: 3000,
            tickSpacing: TICK_SPACING,
            hooks: IHooks(address(hook))
        });
        poolManager.initializePool(synthKey, 0);

        vm.startPrank(ALICE);
        token0.approve(address(hook), type(uint256).max);
        (uint256 orderId, ) = hook.placeOrder{value: 0}(
            WarpLimitOrderHook.PlaceOrderParams({
                key: synthKey,
                tickLower: zeroForOne ? int24(10) : int24(-20),
                zeroForOne: zeroForOne,
                liquidity: 20e18,
                minAmountOut: 1,
                destinationDomain: DEST_DOMAIN,
                recipient: BOB.addressToBytes32(),
                warpRouter: address(originSynth),
                refundAddress: ALICE
            })
        );
        vm.stopPrank();

        poolManager.executeSwapToTick(
            synthKey,
            zeroForOne ? int24(20) : int24(-25)
        );

        (bool ready, uint256 grossOut, uint256 bridgeOut, , ) = hook
            .quoteFulfillOrder(orderId);
        assertTrue(ready);
        assertLt(bridgeOut, grossOut);

        uint256 supplyBefore = originSynth.totalSupply();
        uint256 igpBalBefore = originSynth.balanceOf(address(synthIgp));

        vm.prank(RELAYER);
        hook.fulfillOrder(orderId);
        destMailbox.processNextInboundMessage();

        // Synthetic origin router pulls hookFee separately to synthIgp and burns ONLY bridgeOut principal!
        assertGt(originSynth.balanceOf(address(synthIgp)) - igpBalBefore, 0);
        assertEq(supplyBefore - originSynth.totalSupply(), bridgeOut);
        assertEq(originSynth.allowance(address(hook), address(originSynth)), 0);
        assertEq(destSynth.balanceOf(BOB), bridgeOut);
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
        vm.expectRevert(
            abi.encodeWithSelector(
                WarpLimitOrderHook.PoolNotInitialized.selector,
                keccak256(abi.encode(uninitKey))
            )
        );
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

        uint256 expectedGas = _expectedGasPayment();
        vm.expectRevert(
            abi.encodeWithSelector(
                WarpLimitOrderHook.InsufficientGasPayment.selector,
                0,
                expectedGas
            )
        );
        hook.fulfillOrder{value: 0}(orderId);
        vm.stopPrank();
    }

    function test_edgeCases_revokedRouterNativeWithdrawCancelAndLeftoverRefund()
        public
    {
        // 1. tickSpacing <= 0 on afterInitialize reverts
        PoolKey memory zeroSpacingKey = PoolKey({
            currency0: Currency.wrap(address(token0)),
            currency1: Currency.wrap(address(token1)),
            fee: 3000,
            tickSpacing: 0,
            hooks: IHooks(address(hook))
        });
        vm.expectRevert(
            abi.encodeWithSelector(
                WarpLimitOrderHook.InvalidTickAlignment.selector,
                0,
                0
            )
        );
        poolManager.initializePool(zeroSpacingKey, 0);

        // 2. InvalidOrderParameters (liquidity == 0) & OrderNotOpen on cancel/withdraw
        vm.startPrank(ALICE);
        vm.expectRevert(WarpLimitOrderHook.InvalidOrderParameters.selector);
        hook.placeOrder(
            WarpLimitOrderHook.PlaceOrderParams({
                key: poolKey,
                tickLower: 10,
                zeroForOne: true,
                liquidity: 0,
                minAmountOut: 1,
                destinationDomain: DEST_DOMAIN,
                recipient: BOB.addressToBytes32(),
                warpRouter: address(originRouter1),
                refundAddress: ALICE
            })
        );
        vm.expectRevert(
            abi.encodeWithSelector(
                WarpLimitOrderHook.OrderNotOpen.selector,
                9999
            )
        );
        hook.cancelOrder(9999);
        vm.stopPrank();

        // 3. Native-output pool: test mid-range cancel (native principal > 0), out-of-range cancel,
        //    withdrawFilledOrder (native output), unscaled custom ITokenBridge, revoked router, and single fulfillOrder caller leftover refund
        (, , PoolKey memory ethPoolKey) = _deployNativeOutputFixture();
        MinimalUnscaledNativeBridge customBridge = new MinimalUnscaledNativeBridge();
        hook.setAllowedWarpRouter(address(0), address(customBridge), true);

        vm.startPrank(ALICE);
        token1.approve(address(hook), type(uint256).max);
        (uint256 cancelOutId, ) = hook.placeOrder(
            WarpLimitOrderHook.PlaceOrderParams({
                key: ethPoolKey,
                tickLower: 20,
                zeroForOne: false,
                liquidity: 2e18,
                minAmountOut: 1,
                destinationDomain: DEST_DOMAIN,
                recipient: BOB.addressToBytes32(),
                warpRouter: address(customBridge),
                refundAddress: ALICE
            })
        );
        // Out-of-range native cancel (_principalAmount == 0 for currency0)
        hook.cancelOrder(cancelOutId);

        (uint256 cancelMidId, ) = hook.placeOrder(
            WarpLimitOrderHook.PlaceOrderParams({
                key: ethPoolKey,
                tickLower: 20,
                zeroForOne: false,
                liquidity: 2e18,
                minAmountOut: 1,
                destinationDomain: DEST_DOMAIN,
                recipient: BOB.addressToBytes32(),
                warpRouter: address(customBridge),
                refundAddress: ALICE
            })
        );
        vm.stopPrank();

        // Swap into middle of [20, 30] at tick 25 so cancelling yields BOTH native currency0 principal > 0 and token1 principal > 0
        poolManager.executeSwapToTick(ethPoolKey, 25);
        vm.prank(ALICE);
        (uint256 natPrin0, uint256 ercPrin1) = hook.cancelOrder(cancelMidId);
        assertGt(natPrin0, 0);
        assertGt(ercPrin1, 0);

        // Place two native orders at [0, 10] (current tick 25 >= 10), cross down to -5, withdraw one & fulfill one via custom unscaled bridge
        vm.startPrank(ALICE);
        (uint256 natWithdrawId, ) = hook.placeOrder(
            WarpLimitOrderHook.PlaceOrderParams({
                key: ethPoolKey,
                tickLower: 0,
                zeroForOne: false,
                liquidity: 2e18,
                minAmountOut: 1,
                destinationDomain: DEST_DOMAIN,
                recipient: BOB.addressToBytes32(),
                warpRouter: address(customBridge),
                refundAddress: ALICE
            })
        );
        (uint256 natFulfillId, ) = hook.placeOrder(
            WarpLimitOrderHook.PlaceOrderParams({
                key: ethPoolKey,
                tickLower: 0,
                zeroForOne: false,
                liquidity: 2e18,
                minAmountOut: 1,
                destinationDomain: DEST_DOMAIN,
                recipient: BOB.addressToBytes32(),
                warpRouter: address(customBridge),
                refundAddress: ALICE
            })
        );
        vm.stopPrank();

        poolManager.executeSwapToTick(ethPoolKey, -5);

        // Native withdrawFilledOrder
        uint256 aliceEthBefore = ALICE.balance;
        vm.prank(ALICE);
        uint256 natWithdrawn = hook.withdrawFilledOrder(natWithdrawId);
        assertEq(ALICE.balance - aliceEthBefore, natWithdrawn);

        // Revoke customBridge -> quoteFulfillOrder returns ready=false & fulfillOrder reverts DisallowedWarpRouter
        hook.setAllowedWarpRouter(address(0), address(customBridge), false);
        (bool revokedReady, , , , ) = hook.quoteFulfillOrder(natFulfillId);
        assertFalse(revokedReady);
        vm.prank(RELAYER);
        vm.expectRevert(
            abi.encodeWithSelector(
                WarpLimitOrderHook.DisallowedWarpRouter.selector,
                address(0),
                address(customBridge)
            )
        );
        hook.fulfillOrder(natFulfillId);

        // Re-allow customBridge and fulfill with excess caller msg.value to cover single fulfillOrder callerLeftover > 0 refund
        hook.setAllowedWarpRouter(address(0), address(customBridge), true);
        uint256 relayerBefore = RELAYER.balance;
        vm.prank(RELAYER);
        (, uint256 bridgedNat) = hook.fulfillOrder{value: 0.05 ether}(
            natFulfillId
        );
        assertEq(customBridge.lastAmount(), bridgedNat);
        assertEq(RELAYER.balance, relayerBefore);
    }

    function test_defensiveDeltaGuards_revertOnMalformedPoolManagerDeltas()
        public
    {
        MalformedDeltaPoolManager badPm = new MalformedDeltaPoolManager();
        WarpLimitOrderHook guardedHook = _deployHook(badPm, address(this));
        guardedHook.setAllowedWarpRouter(
            address(token1),
            address(originRouter1),
            true
        );
        token0.mintTo(address(badPm), INITIAL_SUPPLY);
        token1.mintTo(address(badPm), INITIAL_SUPPLY);

        PoolKey memory badKey = PoolKey({
            currency0: Currency.wrap(address(token0)),
            currency1: Currency.wrap(address(token1)),
            fee: 3000,
            tickSpacing: TICK_SPACING,
            hooks: IHooks(address(guardedHook))
        });
        badPm.initializePool(badKey, 0);

        vm.startPrank(ALICE);
        token0.approve(address(guardedHook), type(uint256).max);

        // 1. Negative fee delta on placeOrder
        badPm.setDeltaOverride(
            true,
            toBalanceDelta(-100, 0),
            toBalanceDelta(-1, 0)
        );
        vm.expectRevert(
            WarpLimitOrderHook.UnexpectedOppositeCurrencyDelta.selector
        );
        guardedHook.placeOrder(
            WarpLimitOrderHook.PlaceOrderParams({
                key: badKey,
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

        // 2. Non-zero opposite principal delta on placeOrder
        badPm.setDeltaOverride(
            true,
            toBalanceDelta(-100, 5),
            toBalanceDelta(0, 0)
        );
        vm.expectRevert(
            WarpLimitOrderHook.UnexpectedOppositeCurrencyDelta.selector
        );
        guardedHook.placeOrder(
            WarpLimitOrderHook.PlaceOrderParams({
                key: badKey,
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

        // 3. Positive fee accrued when activeLiquidity == 0 on brand-new epoch
        badPm.setDeltaOverride(
            true,
            toBalanceDelta(-90, 0),
            toBalanceDelta(10, 0)
        );
        vm.expectRevert(
            WarpLimitOrderHook.UnexpectedOppositeCurrencyDelta.selector
        );
        guardedHook.placeOrder(
            WarpLimitOrderHook.PlaceOrderParams({
                key: badKey,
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

        // Place a valid order, then test negative principal delta on cancel and on fill
        badPm.setDeltaOverride(
            false,
            toBalanceDelta(0, 0),
            toBalanceDelta(0, 0)
        );
        (uint256 validOrder, ) = guardedHook.placeOrder(
            WarpLimitOrderHook.PlaceOrderParams({
                key: badKey,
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

        badPm.setDeltaOverride(
            true,
            toBalanceDelta(-1, 0),
            toBalanceDelta(0, 0)
        );
        vm.expectRevert(
            WarpLimitOrderHook.UnexpectedOppositeCurrencyDelta.selector
        );
        guardedHook.cancelOrder(validOrder);
        vm.stopPrank();

        vm.expectRevert(
            WarpLimitOrderHook.UnexpectedOppositeCurrencyDelta.selector
        );
        badPm.executeSwapToTick(badKey, 20);

        // 4a. Inactive-unlock control: direct callback without LOCK_UNLOCK reverts UnauthorizedPoolManager
        vm.prank(address(badPm));
        vm.expectRevert(WarpLimitOrderHook.UnauthorizedPoolManager.selector);
        guardedHook.unlockCallback(hex"1234");

        // 4b. Active-unlock length check: short callback payload during an actual unlock reverts InvalidOrderParameters
        badPm.setDeltaOverride(
            false,
            toBalanceDelta(0, 0),
            toBalanceDelta(0, 0)
        );
        badPm.setCustomCallbackPayload(true, hex"1234");
        vm.prank(ALICE);
        vm.expectRevert(WarpLimitOrderHook.InvalidOrderParameters.selector);
        guardedHook.placeOrder(
            WarpLimitOrderHook.PlaceOrderParams({
                key: badKey,
                tickLower: 20,
                zeroForOne: true,
                liquidity: 1e18,
                minAmountOut: 1,
                destinationDomain: DEST_DOMAIN,
                recipient: BOB.addressToBytes32(),
                warpRouter: address(originRouter1),
                refundAddress: ALICE
            })
        );

        // 4c. Active-unlock unknown action byte (128-byte payload with action = 99) reverts InvalidOrderParameters
        badPm.setCustomCallbackPayload(
            true,
            abi.encode(
                (uint256(99) << 160) | uint256(uint160(ALICE)),
                uint256(1),
                uint256(1),
                uint256(0)
            )
        );
        vm.prank(ALICE);
        vm.expectRevert(WarpLimitOrderHook.InvalidOrderParameters.selector);
        guardedHook.placeOrder(
            WarpLimitOrderHook.PlaceOrderParams({
                key: badKey,
                tickLower: 20,
                zeroForOne: true,
                liquidity: 1e18,
                minAmountOut: 1,
                destinationDomain: DEST_DOMAIN,
                recipient: BOB.addressToBytes32(),
                warpRouter: address(originRouter1),
                refundAddress: ALICE
            })
        );
    }

    function test_hookAddressFlags_validFlaggedHookFillsAndMissingAfterSwapReverts()
        public
    {
        // 1. Hook lacking afterSwap (only afterInitialize set) reverts during deployment
        (
            bytes32 noAfterSwapSalt,
            address predictedNoAfterSwap
        ) = _mineCreate2Salt(poolManager, address(this), AFTER_INITIALIZE_FLAG);
        vm.expectRevert(
            abi.encodeWithSelector(
                WarpLimitOrderHook.InvalidHookAddress.selector,
                predictedNoAfterSwap
            )
        );
        new WarpLimitOrderHook{salt: noAfterSwapSalt}(
            poolManager,
            address(this)
        );
        assertEq(predictedNoAfterSwap.code.length, 0);

        // Extra unimplemented flag (beforeSwap) also reverts during deployment
        (bytes32 extraFlagSalt, address predictedExtraFlag) = _mineCreate2Salt(
            poolManager,
            address(this),
            REQUIRED_HOOK_FLAGS | BEFORE_SWAP_FLAG
        );
        vm.expectRevert(
            abi.encodeWithSelector(
                WarpLimitOrderHook.InvalidHookAddress.selector,
                predictedExtraFlag
            )
        );
        new WarpLimitOrderHook{salt: extraFlagSalt}(poolManager, address(this));
        assertEq(predictedExtraFlag.code.length, 0);

        // 2. Correctly flagged hook deploys, initializes a pool, and fills orders after crossing
        WarpLimitOrderHook flaggedHook = _deployFlaggedHook(
            poolManager,
            address(this),
            REQUIRED_HOOK_FLAGS
        );
        assertEq(
            uint160(address(flaggedHook)) & ALL_HOOK_MASK,
            REQUIRED_HOOK_FLAGS
        );
        flaggedHook.setAllowedWarpRouter(
            address(token1),
            address(originRouter1),
            true
        );

        PoolKey memory flaggedKey = PoolKey({
            currency0: Currency.wrap(address(token0)),
            currency1: Currency.wrap(address(token1)),
            fee: 500,
            tickSpacing: TICK_SPACING,
            hooks: IHooks(address(flaggedHook))
        });
        poolManager.initializePool(flaggedKey, 0);

        vm.startPrank(ALICE);
        token0.approve(address(flaggedHook), type(uint256).max);
        (uint256 orderId, ) = flaggedHook.placeOrder{
            value: _expectedGasPayment()
        }(
            WarpLimitOrderHook.PlaceOrderParams({
                key: flaggedKey,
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
        vm.stopPrank();

        poolManager.executeSwapToTick(flaggedKey, 20);

        (bool ready, , uint256 bridgeOut, , ) = flaggedHook.quoteFulfillOrder(
            orderId
        );
        assertTrue(ready);
        assertGt(bridgeOut, 0);

        vm.prank(RELAYER);
        (, uint256 bridged) = flaggedHook.fulfillOrder(orderId);
        destMailbox.processNextInboundMessage();
        assertEq(destRouter1.balanceOf(BOB), bridged);
    }

    function test_bridgePlanner_regressiveAndLinearMinimumBoundaries_quoteAndFulfill()
        public
    {
        uint128 liq100At10 = _liqForExactOut1(10, 20, 100);
        assertEq(
            TestTickMath.getAmount1Delta(
                TestTickMath.getSqrtRatioAtTick(10),
                TestTickMath.getSqrtRatioAtTick(20),
                liq100At10,
                false
            ),
            100
        );

        // 1. Exact RegressiveFee case: gross = 100, maxFee = 100, halfAmount = 1, minAmountOut = 10
        //    fee(10) = (100 * 10) / (1 + 10) = 90 -> charge(10) = 100 <= 100!
        RegressiveFee regFee = new RegressiveFee(
            address(token1),
            100,
            1,
            address(this)
        );
        originRouter1.setFeeRecipient(address(regFee));

        vm.startPrank(ALICE);
        token0.approve(address(hook), type(uint256).max);
        (uint256 regOrderId, ) = hook.placeOrder{value: _expectedGasPayment()}(
            WarpLimitOrderHook.PlaceOrderParams({
                key: poolKey,
                tickLower: 10,
                zeroForOne: true,
                liquidity: liq100At10,
                minAmountOut: 10,
                destinationDomain: DEST_DOMAIN,
                recipient: BOB.addressToBytes32(),
                warpRouter: address(originRouter1),
                refundAddress: ALICE
            })
        );
        vm.stopPrank();

        poolManager.executeSwapToTick(poolKey, 20);

        {
            (bool regReady, uint256 regGross, uint256 regBridge, , ) = hook
                .quoteFulfillOrder(regOrderId);
            assertEq(regGross, 100);
            assertTrue(regReady);
            assertEq(regBridge, 10);

            vm.prank(RELAYER);
            hook.fulfillOrder(regOrderId);
            destMailbox.processNextInboundMessage();
            assertEq(destRouter1.balanceOf(BOB), 10);
        }

        // 2. Exact LinearFee rounding case: gross = 100, maxFee = 100, halfAmount = 100, minAmountOut = 67
        //    100 * 100 / 150 = 66 (< 67), yet 67 + (67 * 100) / 200 = 67 + 33 = 100 <= 100!
        poolManager.executeSwapToTick(poolKey, 0);
        LinearFee linFee = new LinearFee(
            address(token1),
            100,
            100,
            address(this)
        );
        originRouter1.setFeeRecipient(address(linFee));

        vm.startPrank(ALICE);
        (uint256 linOrderId, ) = hook.placeOrder{value: _expectedGasPayment()}(
            WarpLimitOrderHook.PlaceOrderParams({
                key: poolKey,
                tickLower: 10,
                zeroForOne: true,
                liquidity: liq100At10,
                minAmountOut: 67,
                destinationDomain: DEST_DOMAIN,
                recipient: CAROL.addressToBytes32(),
                warpRouter: address(originRouter1),
                refundAddress: ALICE
            })
        );
        (uint256 linTooHighId, ) = hook.placeOrder{
            value: _expectedGasPayment()
        }(
            WarpLimitOrderHook.PlaceOrderParams({
                key: poolKey,
                tickLower: 20,
                zeroForOne: true,
                liquidity: _liqForExactOut1(20, 30, 100),
                minAmountOut: 68,
                destinationDomain: DEST_DOMAIN,
                recipient: CAROL.addressToBytes32(),
                warpRouter: address(originRouter1),
                refundAddress: ALICE
            })
        );
        vm.stopPrank();

        poolManager.executeSwapToTick(poolKey, 30);

        {
            (bool linReady, uint256 linGross, uint256 linBridge, , ) = hook
                .quoteFulfillOrder(linOrderId);
            assertEq(linGross, 100);
            assertTrue(linReady);
            assertEq(linBridge, 67);

            vm.prank(RELAYER);
            hook.fulfillOrder(linOrderId);
            destMailbox.processNextInboundMessage();
            assertEq(destRouter1.balanceOf(CAROL), 67);
        }

        // minAmountOut = 68 requires 68 + 34 = 102 > 100 -> reported not ready and rejected
        {
            (bool highReady, uint256 highGross, , , ) = hook.quoteFulfillOrder(
                linTooHighId
            );
            assertEq(highGross, 100);
            assertFalse(highReady);
            vm.prank(RELAYER);
            vm.expectRevert(
                abi.encodeWithSelector(
                    WarpLimitOrderHook.InsufficientBridgeOutput.selector,
                    100,
                    150
                )
            );
            hook.fulfillOrder(linTooHighId);
        }
    }

    function _liqForExactOut1(
        int24 tickLower,
        int24 tickUpper,
        uint256 targetOut
    ) internal pure returns (uint128) {
        uint160 sa = TestTickMath.getSqrtRatioAtTick(tickLower);
        uint160 sb = TestTickMath.getSqrtRatioAtTick(tickUpper);
        return
            uint128(Math.mulDiv(targetOut, 1 << 96, sb - sa, Math.Rounding.Up));
    }

    function test_matchingThreeToTwoScaleRoute_minBridgeAmountPreventsZeroRemoteDelivery()
        public
    {
        // Matching 3:2 Warp Route: local 1 -> message (1 * 3 / 2 = 1) -> remote (1 * 2 / 3 = 0)!
        // Whereas local 2 -> message (2 * 3 / 2 = 3) -> remote (3 * 2 / 3 = 2 > 0).
        (
            HypERC20Collateral origin32,
            HypERC20 dest32
        ) = _deployScaledWarpRoutePair(token1, 3, 2, "Scaled 3-2", "s32");
        hook.setAllowedWarpRouter(address(token1), address(origin32), true);

        vm.expectRevert(WarpLimitOrderHook.InvalidOrderParameters.selector);
        hook.setMinBridgeAmount(address(0), DEST_DOMAIN, 2);

        hook.setMinBridgeAmount(address(origin32), DEST_DOMAIN, 2);
        assertEq(hook.minBridgeAmount(address(origin32), DEST_DOMAIN), 2);
        assertEq(hook.minBridgeAmount(address(originRouter1), DEST_DOMAIN), 1);

        vm.startPrank(ALICE);
        token0.approve(address(hook), type(uint256).max);
        (uint256 oneUnit32Id, ) = hook.placeOrder{value: _expectedGasPayment()}(
            WarpLimitOrderHook.PlaceOrderParams({
                key: poolKey,
                tickLower: 10,
                zeroForOne: true,
                liquidity: _liqForExactOut1(10, 20, 1),
                minAmountOut: 0,
                destinationDomain: DEST_DOMAIN,
                recipient: BOB.addressToBytes32(),
                warpRouter: address(origin32),
                refundAddress: ALICE
            })
        );
        (uint256 twoUnit32Id, ) = hook.placeOrder{value: _expectedGasPayment()}(
            WarpLimitOrderHook.PlaceOrderParams({
                key: poolKey,
                tickLower: 20,
                zeroForOne: true,
                liquidity: _liqForExactOut1(20, 30, 2),
                minAmountOut: 0,
                destinationDomain: DEST_DOMAIN,
                recipient: BOB.addressToBytes32(),
                warpRouter: address(origin32),
                refundAddress: ALICE
            })
        );
        (uint256 oneUnit11Id, ) = hook.placeOrder{value: _expectedGasPayment()}(
            WarpLimitOrderHook.PlaceOrderParams({
                key: poolKey,
                tickLower: 30,
                zeroForOne: true,
                liquidity: _liqForExactOut1(30, 40, 1),
                minAmountOut: 0,
                destinationDomain: DEST_DOMAIN,
                recipient: CAROL.addressToBytes32(),
                warpRouter: address(originRouter1),
                refundAddress: ALICE
            })
        );
        vm.stopPrank();

        poolManager.executeSwapToTick(poolKey, 40);

        // 1-unit transfer on 3:2 route is marked not ready and rejected before spending local output
        {
            (bool ready1, uint256 gross1, , , ) = hook.quoteFulfillOrder(
                oneUnit32Id
            );
            assertEq(gross1, 1);
            assertFalse(ready1);
            vm.prank(RELAYER);
            vm.expectRevert(
                abi.encodeWithSelector(
                    WarpLimitOrderHook.InsufficientBridgeOutput.selector,
                    1,
                    2
                )
            );
            hook.fulfillOrder(oneUnit32Id);

            // Maker recovers the 1-unit output locally
            uint256 aliceBefore = token1.balanceOf(ALICE);
            vm.prank(ALICE);
            assertEq(hook.withdrawFilledOrder(oneUnit32Id), 1);
            assertEq(token1.balanceOf(ALICE) - aliceBefore, 1);
            assertEq(dest32.balanceOf(BOB), 0);
        }

        // 2-unit transfer on 3:2 route succeeds and mints 2 remotely
        {
            (bool ready2, , uint256 bridge2, , ) = hook.quoteFulfillOrder(
                twoUnit32Id
            );
            assertTrue(ready2);
            assertEq(bridge2, 2);
            vm.prank(RELAYER);
            hook.fulfillOrder(twoUnit32Id);
            destMailbox.processNextInboundMessage();
            assertEq(dest32.balanceOf(BOB), 2);
        }

        // 1-unit transfer on 1:1 route still succeeds
        {
            (bool ready11, , uint256 bridge11, , ) = hook.quoteFulfillOrder(
                oneUnit11Id
            );
            assertTrue(ready11);
            assertEq(bridge11, 1);
            vm.prank(RELAYER);
            hook.fulfillOrder(oneUnit11Id);
            destMailbox.processNextInboundMessage();
            assertEq(destRouter1.balanceOf(CAROL), 1);
        }
    }

    function test_emptySideSkipAndRejectingRelayerLeftoverEscrow() public {
        // 1. Spacing-1 pool: 100,000-tick move with 0 active epochs skips all 391 bitmap SLOADs
        PoolKey memory spacing1Key = PoolKey({
            currency0: Currency.wrap(address(token0)),
            currency1: Currency.wrap(address(token1)),
            fee: 100,
            tickSpacing: 1,
            hooks: IHooks(address(hook))
        });
        poolManager.initializePool(spacing1Key, 0);

        uint256 g0 = gasleft();
        poolManager.executeSwapToTick(spacing1Key, 100_000);
        uint256 emptySideGas = g0 - gasleft();
        // 391 cold SLOADs alone would cost > 820,000 gas; skipping empty side keeps it < 150,000 (even under coverage)
        assertLt(emptySideGas, 150_000);

        // Place and cancel an order on the downward side so side count increments then returns to 0
        vm.startPrank(ALICE);
        token0.approve(address(hook), type(uint256).max);
        token1.approve(address(hook), type(uint256).max);
        (uint256 tempDownId, ) = hook.placeOrder(
            WarpLimitOrderHook.PlaceOrderParams({
                key: spacing1Key,
                tickLower: 50_000,
                zeroForOne: false,
                liquidity: 1e15,
                minAmountOut: 1,
                destinationDomain: DEST_DOMAIN,
                recipient: BOB.addressToBytes32(),
                warpRouter: address(originRouter0),
                refundAddress: ALICE
            })
        );
        hook.cancelOrder(tempDownId);
        vm.stopPrank();

        uint256 g1 = gasleft();
        poolManager.executeSwapToTick(spacing1Key, 0);
        uint256 afterCancelGas = g1 - gasleft();
        assertLt(afterCancelGas, 150_000);

        // 2. Contract relayer that rejects plain ETH receives pull-claimable leftover on fulfillOrder & fulfillOrders
        RejectingRefundReceiver rejectingRelayer = new RejectingRefundReceiver();
        vm.deal(address(rejectingRelayer), 1 ether);

        vm.startPrank(ALICE);
        (uint256 singleId, ) = hook.placeOrder(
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
        (uint256 batchId, ) = hook.placeOrder(
            WarpLimitOrderHook.PlaceOrderParams({
                key: poolKey,
                tickLower: 20,
                zeroForOne: true,
                liquidity: 5e18,
                minAmountOut: 1,
                destinationDomain: DEST_DOMAIN,
                recipient: CAROL.addressToBytes32(),
                warpRouter: address(originRouter1),
                refundAddress: ALICE
            })
        );
        vm.stopPrank();

        poolManager.executeSwapToTick(poolKey, 30);

        uint256 gasReq = _expectedGasPayment();
        vm.prank(address(rejectingRelayer));
        hook.fulfillOrder{value: gasReq + 0.03 ether}(singleId);
        assertEq(hook.claimableNative(address(rejectingRelayer)), 0.03 ether);

        uint256[] memory ids = new uint256[](1);
        ids[0] = batchId;
        vm.prank(address(rejectingRelayer));
        hook.fulfillOrders{value: gasReq + 0.04 ether}(ids);
        assertEq(hook.claimableNative(address(rejectingRelayer)), 0.07 ether);

        uint256 bobBefore = BOB.balance;
        vm.prank(address(rejectingRelayer));
        uint256 relayerClaimed = hook.claimNativeRefund(payable(BOB));
        assertEq(relayerClaimed, 0.07 ether);
        assertEq(BOB.balance - bobBefore, 0.07 ether);
        assertEq(hook.claimableNative(address(rejectingRelayer)), 0);
    }

    function test_unseededPoolManager_crossingBeforeSwapperSettlesInputSucceeds()
        public
    {
        // Fresh PoolManager with ZERO initial token0 and ZERO initial token1 reserves!
        MockUniswapV4PoolManager freshPm = new MockUniswapV4PoolManager();
        WarpLimitOrderHook freshHook = _deployHook(freshPm, address(this));
        freshHook.setAllowedWarpRouter(
            address(token0),
            address(originRouter0),
            true
        );
        freshHook.setAllowedWarpRouter(
            address(token1),
            address(originRouter1),
            true
        );

        assertEq(token0.balanceOf(address(freshPm)), 0);
        assertEq(token1.balanceOf(address(freshPm)), 0);

        PoolKey memory freshKey = PoolKey({
            currency0: Currency.wrap(address(token0)),
            currency1: Currency.wrap(address(token1)),
            fee: 3000,
            tickSpacing: TICK_SPACING,
            hooks: IHooks(address(freshHook))
        });
        freshPm.initializePool(freshKey, 0);

        // ALICE places a single-sided token1 order (zeroForOne = false) at [-20, -10].
        // freshPm still holds ZERO token0 when the crossing swap begins!
        vm.startPrank(ALICE);
        token1.approve(address(freshHook), type(uint256).max);
        (uint256 orderId, uint256 token1In) = freshHook.placeOrder{
            value: _expectedGasPayment()
        }(
            WarpLimitOrderHook.PlaceOrderParams({
                key: freshKey,
                tickLower: -20,
                zeroForOne: false,
                liquidity: 10e18,
                minAmountOut: 1,
                destinationDomain: DEST_DOMAIN,
                recipient: BOB.addressToBytes32(),
                warpRouter: address(originRouter0),
                refundAddress: ALICE
            })
        );
        vm.stopPrank();

        assertEq(token0.balanceOf(address(freshPm)), 0);
        assertEq(token1.balanceOf(address(freshPm)), token1In);

        uint256 matchedToken0 = TestTickMath.getAmount0Delta(
            TestTickMath.getSqrtRatioAtTick(-20),
            TestTickMath.getSqrtRatioAtTick(-10),
            10e18,
            false
        );

        // Swapper triggers afterSwap BEFORE transferring token0 into freshPm, then settles token0!
        FlashSwapperHarness swapper = new FlashSwapperHarness(freshPm);
        token0.mintTo(address(swapper), matchedToken0);
        swapper.swapAndSettleAfterHook(freshKey, -25, matchedToken0, token1In);

        // Hook holds ERC-6909 claims in freshPm, NOT immediate ERC-20 balance
        assertEq(
            freshPm.claimBalances(
                address(freshHook),
                uint256(uint160(address(token0)))
            ),
            matchedToken0
        );

        // Relayer fulfills cross-chain: hook burns ERC-6909 claim, takes settled token0, and dispatches!
        vm.prank(RELAYER);
        (, uint256 bridged0) = freshHook.fulfillOrder(orderId);
        destMailbox.processNextInboundMessage();

        assertEq(bridged0, matchedToken0);
        assertEq(destRouter0.balanceOf(BOB), matchedToken0);
        assertEq(
            freshPm.claimBalances(
                address(freshHook),
                uint256(uint160(address(token0)))
            ),
            0
        );
    }

    function test_nativeQuoteClassification_singlePrincipalReorderedAndAmbiguousRejection()
        public
    {
        SingleEntryNativeBridge singleBridge = new SingleEntryNativeBridge();
        ReorderedNativeGasRouterBridge reorderedBridge = new ReorderedNativeGasRouterBridge(
                0.01 ether,
                0.0002 ether
            );
        hook.setAllowedWarpRouter(address(0), address(singleBridge), true);
        hook.setAllowedWarpRouter(address(0), address(reorderedBridge), true);
        vm.deal(address(poolManager), 100 ether);

        PoolKey memory ethKey = PoolKey({
            currency0: Currency.wrap(address(0)),
            currency1: Currency.wrap(address(token1)),
            fee: 3000,
            tickSpacing: TICK_SPACING,
            hooks: IHooks(address(hook))
        });
        poolManager.initializePool(ethKey, 10);

        vm.startPrank(ALICE);
        token1.approve(address(hook), type(uint256).max);
        (uint256 singleOrderId, ) = hook.placeOrder(
            WarpLimitOrderHook.PlaceOrderParams({
                key: ethKey,
                tickLower: 0,
                zeroForOne: false,
                liquidity: 2e18,
                minAmountOut: 1,
                destinationDomain: DEST_DOMAIN,
                recipient: BOB.addressToBytes32(),
                warpRouter: address(singleBridge),
                refundAddress: ALICE
            })
        );
        (uint256 reorderedOrderId, ) = hook.placeOrder{value: 0.01 ether}(
            WarpLimitOrderHook.PlaceOrderParams({
                key: ethKey,
                tickLower: -10,
                zeroForOne: false,
                liquidity: 2e18,
                minAmountOut: 1,
                destinationDomain: DEST_DOMAIN,
                recipient: CAROL.addressToBytes32(),
                warpRouter: address(reorderedBridge),
                refundAddress: ALICE
            })
        );
        vm.stopPrank();

        poolManager.executeSwapToTick(ethKey, -15);

        // 1. Ambiguous single-entry native quote (extra > 0 without quoteGasPayment) -> rejected
        singleBridge.configure(10, address(0), 0, false);
        {
            (bool ambReady, , , , ) = hook.quoteFulfillOrder(singleOrderId);
            assertFalse(ambReady);
            vm.prank(RELAYER);
            vm.expectRevert(WarpLimitOrderHook.InvalidBridgeQuote.selector);
            hook.fulfillOrder{value: 1 ether}(singleOrderId);
        }

        // Nonzero ERC-20 fee entry on native output -> rejected
        singleBridge.configure(0, address(token0), 5, false);
        {
            (bool ercReady, , , , ) = hook.quoteFulfillOrder(singleOrderId);
            assertFalse(ercReady);
            vm.prank(RELAYER);
            vm.expectRevert(WarpLimitOrderHook.InvalidBridgeQuote.selector);
            hook.fulfillOrder(singleOrderId);
        }

        // Under-quoting native bridge (totalNative < amount) -> rejected
        singleBridge.configure(0, address(0), 0, true);
        {
            (bool underReady, , , , ) = hook.quoteFulfillOrder(singleOrderId);
            assertFalse(underReady);
            vm.prank(RELAYER);
            vm.expectRevert(WarpLimitOrderHook.InvalidBridgeQuote.selector);
            hook.fulfillOrder(singleOrderId);
        }

        // 2. Clean single-entry principal-only quote [Quote(address(0), amount)]:
        //    nativeGasRequired == 0, relayer does NOT fund principal, maker does NOT keep grossOut!
        singleBridge.configure(0, address(0), 0, false);
        {
            (
                bool ready,
                uint256 grossOut,
                uint256 bridgeAmt,
                uint256 gasReq,
                uint256 topUp
            ) = hook.quoteFulfillOrder(singleOrderId);
            assertTrue(ready);
            assertEq(bridgeAmt, grossOut);
            assertEq(gasReq, 0);
            assertEq(topUp, 0);

            uint256 relayerBefore = RELAYER.balance;
            uint256 aliceBefore = ALICE.balance;
            vm.prank(RELAYER);
            hook.fulfillOrder{value: 0.05 ether}(singleOrderId);

            // Relayer receives 100% of 0.05 ether back; maker receives 0 extra residual!
            assertEq(RELAYER.balance, relayerBefore);
            assertEq(ALICE.balance, aliceBefore);
            assertEq(singleBridge.lastAmount(), grossOut);
            assertEq(singleBridge.lastValue(), grossOut);
        }

        // 3. Reordered GasRouter native bridge [Quote(0, amount + fee), Quote(0, gas)]:
        //    identifies gas via quoteGasPayment(destination) without relying on _quotes[0]!
        {
            (
                bool rReady,
                uint256 rGross,
                uint256 rBridge,
                uint256 rGas,

            ) = hook.quoteFulfillOrder(reorderedOrderId);
            assertTrue(rReady);
            assertEq(rGas, 0.01 ether);
            assertEq(rBridge, rGross - 0.0002 ether);

            vm.prank(RELAYER);
            hook.fulfillOrder(reorderedOrderId);
            assertEq(reorderedBridge.lastAmount(), rBridge);
            assertEq(reorderedBridge.lastValue(), rGross + 0.01 ether);
        }
    }
}
