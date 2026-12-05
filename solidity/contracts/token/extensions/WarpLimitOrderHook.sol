// SPDX-License-Identifier: MIT OR Apache-2.0
pragma solidity >=0.8.0;

/*@@@@@@@       @@@@@@@@@
 @@@@@@@@@       @@@@@@@@@
  @@@@@@@@@       @@@@@@@@@
   @@@@@@@@@       @@@@@@@@@
    @@@@@@@@@@@@@@@@@@@@@@@@@
     @@@@@  HYPERLANE  @@@@@@@
    10|    @@@@@@@@@@@@@@@@@@@@@@@@@
   @@@@@@@@@       @@@@@@@@@
  @@@@@@@@@       @@@@@@@@@
 @@@@@@@@@       @@@@@@@@@
@@@@@@@@@       @@@@@@@@*/

// ============ External Imports ============
import {Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/security/ReentrancyGuard.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Address} from "@openzeppelin/contracts/utils/Address.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";

// ============ Internal Imports ============
import {PackageVersioned} from "../../PackageVersioned.sol";
import {ITokenBridge, Quote} from "../../interfaces/ITokenBridge.sol";
import {BalanceDelta, BeforeSwapDelta, Currency, HookPermissions, IHooks, IPoolManager, IUnlockCallback, ModifyLiquidityParams, PoolKey, SwapParams, balanceDeltaAmount0, balanceDeltaAmount1} from "../../interfaces/uniswap/IUniswapV4LimitOrder.sol";
import {LibBit} from "../../libs/LibBit.sol";
import {Quotes} from "../libs/Quotes.sol";

/**
 * @title WarpLimitOrderHook
 * @notice Uniswap v4 hook that escrows single-sided range limit orders in a singleton
 *         PoolManager, withdraws matched output liquidity into escrow during `afterSwap`
 *         once the limit tick range is crossed, and allows permissionless cross-chain
 *         fulfillment via Hyperlane Warp Routes (`ITokenBridge`).
 */
contract WarpLimitOrderHook is
    IHooks,
    IUnlockCallback,
    PackageVersioned,
    Ownable2Step,
    ReentrancyGuard
{
    using SafeERC20 for IERC20;
    using Address for address payable;
    using Quotes for Quote[];

    // ============ Constants ============

    /// @dev Canonical Uniswap v4 core StateLibrary POOLS_SLOT for reading Slot0 via extsload.
    bytes32 internal constant POOLS_SLOT = bytes32(uint256(6));
    uint8 internal constant ACTION_PLACE = 1;
    uint8 internal constant ACTION_CANCEL = 2;

    // ============ Immutables ============

    /// @notice The Uniswap v4 singleton PoolManager.
    IPoolManager public immutable poolManager;

    // ============ Types ============

    enum OrderStatus {
        None,
        Open,
        Fulfilled,
        Cancelled
    }

    struct PoolState {
        bool initialized;
        int24 lastTick;
    }

    struct Epoch {
        bytes32 poolId;
        int24 tickLower;
        bool zeroForOne;
        uint128 totalLiquidity;
        uint128 remainingLiquidity;
        uint256 amountOutTotal;
        uint256 amountOutClaimed;
        bool filled;
    }

    struct LimitOrder {
        address maker;
        uint256 epochId;
        uint128 liquidity;
        uint256 amountIn;
        uint256 minAmountOut;
        uint256 gasDeposit;
        uint32 destinationDomain;
        bytes32 recipient;
        address warpRouter;
        address refundAddress;
        OrderStatus status;
    }

    struct PlaceOrderParams {
        PoolKey key;
        int24 tickLower;
        bool zeroForOne;
        uint128 liquidity;
        uint256 minAmountOut;
        uint32 destinationDomain;
        bytes32 recipient;
        address warpRouter;
        address refundAddress;
    }

    struct BridgePlan {
        uint256 bridgeAmount;
        uint256 tokenCharge;
        uint256 nativeGasFee;
    }

    // ============ Storage ============

    uint256 public nextEpochId;
    uint256 public nextOrderId;
    bool private _unlockInProgress;

    /// @notice Owner-approved Hyperlane Warp Routers per output token (address(0) for native).
    mapping(address outputToken => mapping(address warpRouter => bool allowed))
        public allowedWarpRouters;

    /// @notice Tracked pool initialization and last observed tick.
    mapping(bytes32 poolId => PoolState state) public poolStates;

    /// @notice Active open epoch ID per (poolId, tickLower, zeroForOne) key (0 if none).
    mapping(bytes32 epochKey => uint256 epochId) public activeEpochs;

    /// @notice 256-tick bitmap of active open epochs per (poolId, zeroForOne) side.
    mapping(bytes32 poolSideKey => mapping(int16 wordPos => uint256 bitmap))
        public epochTickBitmap;

    /// @notice Epoch accounting by epoch ID.
    mapping(uint256 epochId => Epoch epoch) public epochs;

    /// @dev PoolKey associated with each epoch ID.
    mapping(uint256 epochId => PoolKey key) internal _epochPoolKeys;

    /// @notice Input-currency LP swap fees accrued by an epoch prior to completion.
    mapping(uint256 epochId => uint256 bonusInTotal) public epochBonusInTotal;

    /// @notice Input-currency LP swap fees claimed so far across an epoch's orders.
    mapping(uint256 epochId => uint256 bonusInClaimed)
        public epochBonusInClaimed;

    /// @notice Limit order records by order ID.
    mapping(uint256 orderId => LimitOrder order) public orders;

    // ============ Events ============

    event AllowedWarpRouterSet(
        address indexed outputToken,
        address indexed warpRouter,
        bool allowed
    );
    event PoolInitialized(bytes32 indexed poolId, int24 initialTick);
    event EpochCreated(
        uint256 indexed epochId,
        bytes32 indexed poolId,
        int24 tickLower,
        bool zeroForOne
    );
    event OrderPlaced(
        uint256 indexed orderId,
        uint256 indexed epochId,
        address indexed maker,
        uint128 liquidity,
        uint256 amountIn,
        uint32 destinationDomain,
        bytes32 recipient,
        address warpRouter,
        uint256 gasDeposit
    );
    event EpochFilled(
        uint256 indexed epochId,
        bytes32 indexed poolId,
        int24 tickLower,
        bool zeroForOne,
        uint128 totalLiquidity,
        uint256 amountOutTotal
    );
    event OrderCancelled(
        uint256 indexed orderId,
        uint256 indexed epochId,
        address indexed maker,
        uint256 amount0Returned,
        uint256 amount1Returned,
        uint256 gasRefunded
    );
    event FilledOrderWithdrawn(
        uint256 indexed orderId,
        uint256 indexed epochId,
        address indexed maker,
        uint256 amountOut,
        uint256 gasRefunded
    );
    event OrderFulfilled(
        uint256 indexed orderId,
        uint256 indexed epochId,
        bytes32 indexed messageId,
        uint32 destinationDomain,
        bytes32 recipient,
        uint256 bridgedAmount,
        uint256 nativeGasPaid,
        address relayer
    );

    // ============ Errors ============

    error UnauthorizedPoolManager();
    error InvalidConstructorAddress();
    error PoolNotInitialized(bytes32 poolId);
    error InvalidOrderParameters();
    error InvalidTickAlignment(int24 tickLower, int24 tickSpacing);
    error InvalidOrderSideForCurrentTick(
        int24 currentTick,
        int24 tickLower,
        bool zeroForOne
    );
    error UnsupportedNativeInput();
    error DisallowedWarpRouter(address outputToken, address warpRouter);
    error OrderNotOpen(uint256 orderId);
    error NotOrderMaker(address caller, address maker);
    error EpochAlreadyFilled(uint256 epochId);
    error EpochNotFilled(uint256 epochId);
    error SlippageExceeded(uint256 amountOut, uint256 minAmountOut);
    error InsufficientBridgeOutput(uint256 available, uint256 required);
    error InsufficientGasPayment(uint256 available, uint256 required);
    error UnexpectedOppositeCurrencyDelta();
    error HookNotImplemented();

    // ============ Modifiers ============

    modifier onlyPoolManager() {
        _checkPoolManager();
        _;
    }

    function _checkPoolManager() internal view {
        if (msg.sender != address(poolManager)) {
            revert UnauthorizedPoolManager();
        }
    }

    // ============ Constructor ============

    constructor(IPoolManager _poolManager, address _initialOwner) {
        if (
            address(_poolManager) == address(0) || _initialOwner == address(0)
        ) {
            revert InvalidConstructorAddress();
        }
        poolManager = _poolManager;
        _transferOwnership(_initialOwner);
    }

    // ============ Admin Functions ============

    /**
     * @notice Configures whether `warpRouter` is an approved Hyperlane `ITokenBridge` for `outputToken`.
     * @param _outputToken ERC20 output token address, or address(0) for native output (`HypNative`).
     * @param _warpRouter Hyperlane Warp Route contract address.
     * @param _allowed Whether orders may target this Warp Route.
     */
    function setAllowedWarpRouter(
        address _outputToken,
        address _warpRouter,
        bool _allowed
    ) external onlyOwner {
        if (_warpRouter == address(0)) revert InvalidOrderParameters();
        allowedWarpRouters[_outputToken][_warpRouter] = _allowed;
        emit AllowedWarpRouterSet(_outputToken, _warpRouter, _allowed);
    }

    // ============ Maker & Relayer Functions ============

    /**
     * @notice Escrows a single-sided limit order in the Uniswap v4 PoolManager for cross-chain
     *         fulfillment via a Hyperlane Warp Route once the limit tick range is crossed.
     * @dev `msg.value` is escrowed as `gasDeposit` to pay Hyperlane IGP dispatch fees upon fill.
     * @param _params Order placement and cross-chain Warp Route parameters.
     * @return orderId Newly created order identifier.
     * @return amountIn Exact input token amount pulled from `msg.sender` into `PoolManager`.
     */
    function placeOrder(
        PlaceOrderParams calldata _params
    )
        external
        payable
        nonReentrant
        returns (uint256 orderId, uint256 amountIn)
    {
        bytes32 poolId = _validatePlaceOrder(_params);
        uint256 epochId = _getOrCreateActiveEpoch(
            poolId,
            _params.key,
            _params.tickLower,
            _params.zeroForOne
        );

        bytes memory raw = _unlockPoolManager(
            abi.encode(ACTION_PLACE, msg.sender, epochId, _params.liquidity)
        );
        amountIn = abi.decode(raw, (uint256));

        Epoch storage epoch = epochs[epochId];
        epoch.totalLiquidity += _params.liquidity;
        epoch.remainingLiquidity += _params.liquidity;

        orderId = _storeOrder(epochId, amountIn, _params);
    }

    /**
     * @notice Cancels an open limit order before its tick epoch has been matched, returning
     *         principal, any accrued LP swap fees, and escrowed interchain gas deposit.
     * @param _orderId Identifier of the open order to cancel.
     * @return amount0Returned Amount of `currency0` returned to maker.
     * @return amount1Returned Amount of `currency1` returned to maker.
     */
    function cancelOrder(
        uint256 _orderId
    )
        external
        nonReentrant
        returns (uint256 amount0Returned, uint256 amount1Returned)
    {
        LimitOrder storage order = orders[_orderId];
        _requireMakerOpenOrder(order, _orderId);

        uint256 epochId = order.epochId;
        Epoch storage epoch = epochs[epochId];
        if (epoch.filled) revert EpochAlreadyFilled(epochId);

        int24 spacing = _epochPoolKeys[epochId].tickSpacing;
        uint128 liq = order.liquidity;
        uint256 gasRefund = order.gasDeposit;
        address refundTo = order.refundAddress;

        // Effects before external calls
        order.status = OrderStatus.Cancelled;
        order.gasDeposit = 0;
        epoch.totalLiquidity -= liq;
        epoch.remainingLiquidity -= liq;
        if (epoch.totalLiquidity == 0) {
            _deactivateEpoch(
                epoch.poolId,
                epoch.tickLower,
                spacing,
                epoch.zeroForOne
            );
        }

        bytes memory raw = _unlockPoolManager(
            abi.encode(ACTION_CANCEL, order.maker, epochId, liq)
        );
        (amount0Returned, amount1Returned) = abi.decode(
            raw,
            (uint256, uint256)
        );

        if (gasRefund > 0) {
            payable(refundTo).sendValue(gasRefund);
        }

        emit OrderCancelled(
            _orderId,
            epochId,
            order.maker,
            amount0Returned,
            amount1Returned,
            gasRefund
        );
    }

    /**
     * @notice Allows the maker of a matched order to withdraw the escrowed output tokens and
     *         unused gas deposit directly on the origin chain if not yet fulfilled cross-chain.
     * @param _orderId Identifier of the matched order.
     * @return amountOut Amount of output currency transferred to `order.maker`.
     */
    function withdrawFilledOrder(
        uint256 _orderId
    ) external nonReentrant returns (uint256 amountOut) {
        LimitOrder storage order = orders[_orderId];
        _requireMakerOpenOrder(order, _orderId);

        uint256 epochId = order.epochId;
        Epoch storage epoch = epochs[epochId];
        if (!epoch.filled) revert EpochNotFilled(epochId);

        (uint256 outShare, uint256 bonusInShare) = _claimEpochShares(
            epochId,
            epoch,
            order.liquidity
        );
        amountOut = outShare;
        uint256 gasRefund = order.gasDeposit;
        address refundTo = order.refundAddress;
        address maker = order.maker;
        address outToken = _resolveOutputToken(epochId, epoch.zeroForOne);

        order.status = OrderStatus.Cancelled;
        order.gasDeposit = 0;

        _transferCurrency(outToken, maker, amountOut);
        _payoutInputBonus(epochId, epoch.zeroForOne, maker, bonusInShare);
        if (gasRefund > 0) {
            payable(refundTo).sendValue(gasRefund);
        }

        emit FilledOrderWithdrawn(
            _orderId,
            epochId,
            maker,
            amountOut,
            gasRefund
        );
    }

    /**
     * @notice Permissionlessly fulfills a matched limit order cross-chain by dispatching its
     *         escrowed output tokens through the configured Hyperlane Warp Route.
     * @param _orderId Identifier of the matched order.
     * @return messageId Dispatched Hyperlane message ID.
     * @return bridgedAmount Token amount bridged to `order.recipient` on `order.destinationDomain`.
     */
    function fulfillOrder(
        uint256 _orderId
    )
        external
        payable
        nonReentrant
        returns (bytes32 messageId, uint256 bridgedAmount)
    {
        uint256 callerLeftover;
        (messageId, bridgedAmount, callerLeftover) = _fulfillSingle(
            _orderId,
            msg.value
        );
        if (callerLeftover > 0) {
            payable(msg.sender).sendValue(callerLeftover);
        }
    }

    /**
     * @notice Batch-fulfills multiple matched limit orders cross-chain in a single transaction.
     * @param _orderIds Array of matched order IDs to fulfill.
     * @return messageIds Dispatched Hyperlane message IDs for each order.
     */
    function fulfillOrders(
        uint256[] calldata _orderIds
    ) external payable nonReentrant returns (bytes32[] memory messageIds) {
        uint256 len = _orderIds.length;
        messageIds = new bytes32[](len);
        uint256 remainingCallerValue = msg.value;

        for (uint256 i = 0; i < len; ++i) {
            (messageIds[i], , remainingCallerValue) = _fulfillSingle(
                _orderIds[i],
                remainingCallerValue
            );
        }

        if (remainingCallerValue > 0) {
            payable(msg.sender).sendValue(remainingCallerValue);
        }
    }

    // ============ View Functions ============

    /**
     * @notice Returns the Uniswap v4 hook permission flags implemented by this hook.
     */
    function getHookPermissions()
        external
        pure
        returns (HookPermissions memory)
    {
        return
            HookPermissions({
                beforeInitialize: false,
                afterInitialize: true,
                beforeAddLiquidity: false,
                afterAddLiquidity: false,
                beforeRemoveLiquidity: false,
                afterRemoveLiquidity: false,
                beforeSwap: false,
                afterSwap: true,
                beforeDonate: false,
                afterDonate: false,
                beforeSwapReturnDelta: false,
                afterSwapReturnDelta: false,
                afterAddLiquidityReturnDelta: false,
                afterRemoveLiquidityReturnDelta: false
            });
    }

    /**
     * @notice Returns the `PoolKey` associated with an epoch.
     */
    function getEpochPoolKey(
        uint256 _epochId
    ) external view returns (PoolKey memory) {
        return _epochPoolKeys[_epochId];
    }

    /**
     * @notice Quotes readiness, output amounts, and Hyperlane IGP native gas requirements for
     *         fulfilling `_orderId` cross-chain.
     */
    function quoteFulfillOrder(
        uint256 _orderId
    )
        external
        view
        returns (
            bool ready,
            uint256 grossAmountOut,
            uint256 bridgeAmount,
            uint256 nativeGasRequired,
            uint256 nativeGasTopUpRequired
        )
    {
        LimitOrder storage order = orders[_orderId];
        Epoch storage epoch = epochs[order.epochId];
        if (order.status != OrderStatus.Open || !epoch.filled) {
            return (false, 0, 0, 0, 0);
        }

        grossAmountOut = _previewEpochShare(epoch, order.liquidity);
        address outToken = _resolveOutputToken(order.epochId, epoch.zeroForOne);
        if (!allowedWarpRouters[outToken][order.warpRouter]) {
            return (false, grossAmountOut, 0, 0, 0);
        }

        BridgePlan memory plan = _planBridgeTransfer(
            ITokenBridge(order.warpRouter),
            outToken,
            order.destinationDomain,
            order.recipient,
            grossAmountOut
        );
        bridgeAmount = plan.bridgeAmount;
        nativeGasRequired = plan.nativeGasFee;
        nativeGasTopUpRequired = nativeGasRequired > order.gasDeposit
            ? nativeGasRequired - order.gasDeposit
            : 0;
        ready =
            bridgeAmount >= order.minAmountOut &&
            plan.tokenCharge <= grossAmountOut;
    }

    // ============ Uniswap v4 Callbacks ============

    /// @inheritdoc IUnlockCallback
    function unlockCallback(
        bytes calldata _data
    ) external override onlyPoolManager returns (bytes memory) {
        if (!_unlockInProgress) revert UnauthorizedPoolManager();

        (uint8 action, address maker, uint256 epochId, uint128 liquidity) = abi
            .decode(_data, (uint8, address, uint256, uint128));
        if (action == ACTION_PLACE) {
            return abi.encode(_handlePlaceCallback(maker, epochId, liquidity));
        }
        if (action == ACTION_CANCEL) {
            (uint256 amt0, uint256 amt1) = _handleCancelCallback(
                maker,
                epochId,
                liquidity
            );
            return abi.encode(amt0, amt1);
        }
        revert InvalidOrderParameters();
    }

    /// @inheritdoc IHooks
    function afterInitialize(
        address,
        PoolKey calldata _key,
        uint160,
        int24 _tick
    ) external override onlyPoolManager returns (bytes4) {
        if (_key.tickSpacing <= 0) {
            revert InvalidTickAlignment(0, _key.tickSpacing);
        }
        bytes32 poolId = keccak256(abi.encode(_key));
        poolStates[poolId] = PoolState({initialized: true, lastTick: _tick});
        emit PoolInitialized(poolId, _tick);
        return IHooks.afterInitialize.selector;
    }

    /// @inheritdoc IHooks
    function afterSwap(
        address,
        PoolKey calldata _key,
        SwapParams calldata,
        BalanceDelta,
        bytes calldata
    ) external override onlyPoolManager returns (bytes4, int128) {
        bytes32 poolId = keccak256(abi.encode(_key));
        int24 prevTick = poolStates[poolId].lastTick;
        int24 currentTick = _readPoolTick(poolId);
        poolStates[poolId].lastTick = currentTick;

        if (currentTick > prevTick) {
            _fillCrossedUpward(poolId, _key, prevTick, currentTick);
        } else if (currentTick < prevTick) {
            _fillCrossedDownward(poolId, _key, prevTick, currentTick);
        }

        return (IHooks.afterSwap.selector, 0);
    }

    /// @inheritdoc IHooks
    function beforeInitialize(
        address,
        PoolKey calldata,
        uint160
    ) external view override onlyPoolManager returns (bytes4) {
        revert HookNotImplemented();
    }

    /// @inheritdoc IHooks
    function beforeAddLiquidity(
        address,
        PoolKey calldata,
        ModifyLiquidityParams calldata,
        bytes calldata
    ) external view override onlyPoolManager returns (bytes4) {
        revert HookNotImplemented();
    }

    /// @inheritdoc IHooks
    function afterAddLiquidity(
        address,
        PoolKey calldata,
        ModifyLiquidityParams calldata,
        BalanceDelta,
        BalanceDelta,
        bytes calldata
    ) external view override onlyPoolManager returns (bytes4, BalanceDelta) {
        revert HookNotImplemented();
    }

    /// @inheritdoc IHooks
    function beforeRemoveLiquidity(
        address,
        PoolKey calldata,
        ModifyLiquidityParams calldata,
        bytes calldata
    ) external view override onlyPoolManager returns (bytes4) {
        revert HookNotImplemented();
    }

    /// @inheritdoc IHooks
    function afterRemoveLiquidity(
        address,
        PoolKey calldata,
        ModifyLiquidityParams calldata,
        BalanceDelta,
        BalanceDelta,
        bytes calldata
    ) external view override onlyPoolManager returns (bytes4, BalanceDelta) {
        revert HookNotImplemented();
    }

    /// @inheritdoc IHooks
    function beforeSwap(
        address,
        PoolKey calldata,
        SwapParams calldata,
        bytes calldata
    )
        external
        view
        override
        onlyPoolManager
        returns (bytes4, BeforeSwapDelta, uint24)
    {
        revert HookNotImplemented();
    }

    /// @inheritdoc IHooks
    function beforeDonate(
        address,
        PoolKey calldata,
        uint256,
        uint256,
        bytes calldata
    ) external view override onlyPoolManager returns (bytes4) {
        revert HookNotImplemented();
    }

    /// @inheritdoc IHooks
    function afterDonate(
        address,
        PoolKey calldata,
        uint256,
        uint256,
        bytes calldata
    ) external view override onlyPoolManager returns (bytes4) {
        revert HookNotImplemented();
    }

    // ============ Internal: Order Placement & Cancellation ============

    function _validatePlaceOrder(
        PlaceOrderParams calldata _params
    ) internal view returns (bytes32 poolId) {
        _validateOrderConfig(_params);
        poolId = keccak256(abi.encode(_params.key));
        if (!poolStates[poolId].initialized) {
            revert PoolNotInitialized(poolId);
        }

        int24 tickUpper = _params.tickLower + _params.key.tickSpacing;
        int24 currentTick = _readPoolTick(poolId);
        bool validSide = _params.zeroForOne
            ? currentTick < _params.tickLower
            : currentTick >= tickUpper;
        if (!validSide) {
            revert InvalidOrderSideForCurrentTick(
                currentTick,
                _params.tickLower,
                _params.zeroForOne
            );
        }
    }

    function _validateOrderConfig(
        PlaceOrderParams calldata _params
    ) internal view {
        if (
            address(_params.key.hooks) != address(this) ||
            _params.liquidity == 0 ||
            _params.recipient == bytes32(0) ||
            _params.refundAddress == address(0)
        ) {
            revert InvalidOrderParameters();
        }
        if (
            _params.key.tickSpacing <= 0 ||
            _params.tickLower % _params.key.tickSpacing != 0
        ) {
            revert InvalidTickAlignment(
                _params.tickLower,
                _params.key.tickSpacing
            );
        }

        Currency inCurrency = _params.zeroForOne
            ? _params.key.currency0
            : _params.key.currency1;
        Currency outCurrency = _params.zeroForOne
            ? _params.key.currency1
            : _params.key.currency0;
        if (Currency.unwrap(inCurrency) == address(0)) {
            revert UnsupportedNativeInput();
        }
        if (
            !allowedWarpRouters[Currency.unwrap(outCurrency)][
                _params.warpRouter
            ]
        ) {
            revert DisallowedWarpRouter(
                Currency.unwrap(outCurrency),
                _params.warpRouter
            );
        }
    }

    function _requireMakerOpenOrder(
        LimitOrder storage _order,
        uint256 _orderId
    ) internal view {
        if (_order.status != OrderStatus.Open) revert OrderNotOpen(_orderId);
        if (msg.sender != _order.maker) {
            revert NotOrderMaker(msg.sender, _order.maker);
        }
    }

    function _unlockPoolManager(
        bytes memory _data
    ) internal returns (bytes memory result) {
        _unlockInProgress = true;
        result = poolManager.unlock(_data);
        _unlockInProgress = false;
    }

    function _handlePlaceCallback(
        address _maker,
        uint256 _epochId,
        uint128 _liquidity
    ) internal returns (uint256 amountIn) {
        PoolKey memory key = _epochPoolKeys[_epochId];
        Epoch storage epoch = epochs[_epochId];
        int24 tickLower = epoch.tickLower;
        bool zeroForOne = epoch.zeroForOne;

        (BalanceDelta delta, ) = poolManager.modifyLiquidity(
            key,
            ModifyLiquidityParams({
                tickLower: tickLower,
                tickUpper: tickLower + key.tickSpacing,
                liquidityDelta: int256(uint256(_liquidity)),
                salt: bytes32(_epochId)
            }),
            ""
        );

        int128 d0 = balanceDeltaAmount0(delta);
        int128 d1 = balanceDeltaAmount1(delta);
        int128 inDelta = zeroForOne ? d0 : d1;
        int128 otherDelta = zeroForOne ? d1 : d0;
        if (otherDelta != 0 || inDelta >= 0) {
            revert UnexpectedOppositeCurrencyDelta();
        }

        amountIn = uint256(uint128(-inDelta));
        Currency inCurrency = zeroForOne ? key.currency0 : key.currency1;
        poolManager.sync(inCurrency);
        IERC20(Currency.unwrap(inCurrency)).safeTransferFrom(
            _maker,
            address(poolManager),
            amountIn
        );
        poolManager.settle();
    }

    function _handleCancelCallback(
        address _maker,
        uint256 _epochId,
        uint128 _liquidity
    ) internal returns (uint256 amt0, uint256 amt1) {
        PoolKey memory key = _epochPoolKeys[_epochId];
        int24 tickLower = epochs[_epochId].tickLower;

        (BalanceDelta delta, ) = poolManager.modifyLiquidity(
            key,
            ModifyLiquidityParams({
                tickLower: tickLower,
                tickUpper: tickLower + key.tickSpacing,
                liquidityDelta: -int256(uint256(_liquidity)),
                salt: bytes32(_epochId)
            }),
            ""
        );

        int128 d0 = balanceDeltaAmount0(delta);
        int128 d1 = balanceDeltaAmount1(delta);
        if (d0 > 0) {
            amt0 = uint256(uint128(d0));
            poolManager.take(key.currency0, _maker, amt0);
        }
        if (d1 > 0) {
            amt1 = uint256(uint128(d1));
            poolManager.take(key.currency1, _maker, amt1);
        }
    }

    function _storeOrder(
        uint256 _epochId,
        uint256 _amountIn,
        PlaceOrderParams calldata _params
    ) internal returns (uint256 orderId) {
        orderId = ++nextOrderId;
        orders[orderId] = LimitOrder({
            maker: msg.sender,
            epochId: _epochId,
            liquidity: _params.liquidity,
            amountIn: _amountIn,
            minAmountOut: _params.minAmountOut,
            gasDeposit: msg.value,
            destinationDomain: _params.destinationDomain,
            recipient: _params.recipient,
            warpRouter: _params.warpRouter,
            refundAddress: _params.refundAddress,
            status: OrderStatus.Open
        });

        emit OrderPlaced(
            orderId,
            _epochId,
            msg.sender,
            _params.liquidity,
            _amountIn,
            _params.destinationDomain,
            _params.recipient,
            _params.warpRouter,
            msg.value
        );
    }

    // ============ Internal: Epoch Bitmap & Tick Crossing ============

    function _getOrCreateActiveEpoch(
        bytes32 _poolId,
        PoolKey calldata _key,
        int24 _tickLower,
        bool _zeroForOne
    ) internal returns (uint256 epochId) {
        bytes32 eKey = _epochKey(_poolId, _tickLower, _zeroForOne);
        epochId = activeEpochs[eKey];
        if (epochId != 0) return epochId;

        epochId = ++nextEpochId;
        activeEpochs[eKey] = epochId;
        _epochPoolKeys[epochId] = _key;
        epochs[epochId] = Epoch({
            poolId: _poolId,
            tickLower: _tickLower,
            zeroForOne: _zeroForOne,
            totalLiquidity: 0,
            remainingLiquidity: 0,
            amountOutTotal: 0,
            amountOutClaimed: 0,
            filled: false
        });

        int24 comp = _tickLower / _key.tickSpacing;
        (int16 wordPos, uint8 bitPos) = _bitmapCoords(comp);
        bytes32 sideKey = _poolSideKey(_poolId, _zeroForOne);
        epochTickBitmap[sideKey][wordPos] = LibBit.setBit(
            epochTickBitmap[sideKey][wordPos],
            bitPos
        );
        emit EpochCreated(epochId, _poolId, _tickLower, _zeroForOne);
    }

    function _deactivateEpoch(
        bytes32 _poolId,
        int24 _tickLower,
        int24 _tickSpacing,
        bool _zeroForOne
    ) internal {
        activeEpochs[_epochKey(_poolId, _tickLower, _zeroForOne)] = 0;
        int24 comp = _tickLower / _tickSpacing;
        (int16 wordPos, uint8 bitPos) = _bitmapCoords(comp);
        bytes32 sideKey = _poolSideKey(_poolId, _zeroForOne);
        epochTickBitmap[sideKey][wordPos] = LibBit.clearBit(
            epochTickBitmap[sideKey][wordPos],
            bitPos
        );
    }

    function _fillCrossedUpward(
        bytes32 _poolId,
        PoolKey calldata _key,
        int24 _prevTick,
        int24 _currentTick
    ) internal {
        int24 spacing = _key.tickSpacing;
        int24 comp = _floorCompressed(_prevTick, spacing);
        int24 endComp = _floorCompressed(_currentTick, spacing) - 1;
        bytes32 sideKey = _poolSideKey(_poolId, true);

        while (comp <= endComp) {
            (int16 wordPos, uint8 bitPos) = _bitmapCoords(comp);
            uint256 word = epochTickBitmap[sideKey][wordPos];
            if (word == 0) {
                comp = (int24(wordPos) + 1) * 256;
            } else {
                if (LibBit.isBitSet(word, bitPos)) {
                    _fillEpochAtCompressed(_poolId, _key, comp, true);
                }
                comp += 1;
            }
        }
    }

    function _fillCrossedDownward(
        bytes32 _poolId,
        PoolKey calldata _key,
        int24 _prevTick,
        int24 _currentTick
    ) internal {
        int24 spacing = _key.tickSpacing;
        int24 comp = _floorCompressed(_prevTick, spacing);
        int24 minComp = _floorCompressed(_currentTick, spacing) + 1;
        bytes32 sideKey = _poolSideKey(_poolId, false);

        while (comp >= minComp) {
            (int16 wordPos, uint8 bitPos) = _bitmapCoords(comp);
            uint256 word = epochTickBitmap[sideKey][wordPos];
            if (word == 0) {
                comp = int24(wordPos) * 256 - 1;
            } else {
                if (LibBit.isBitSet(word, bitPos)) {
                    _fillEpochAtCompressed(_poolId, _key, comp, false);
                }
                comp -= 1;
            }
        }
    }

    function _fillEpochAtCompressed(
        bytes32 _poolId,
        PoolKey calldata _key,
        int24 _comp,
        bool _zeroForOne
    ) internal {
        int24 tickLower = _comp * _key.tickSpacing;
        uint256 epochId = activeEpochs[
            _epochKey(_poolId, tickLower, _zeroForOne)
        ];
        if (epochId == 0) return;

        _deactivateEpoch(_poolId, tickLower, _key.tickSpacing, _zeroForOne);

        Epoch storage epoch = epochs[epochId];
        uint128 liq = epoch.totalLiquidity;
        (BalanceDelta delta, ) = poolManager.modifyLiquidity(
            _key,
            ModifyLiquidityParams({
                tickLower: tickLower,
                tickUpper: tickLower + _key.tickSpacing,
                liquidityDelta: -int256(uint256(liq)),
                salt: bytes32(epochId)
            }),
            ""
        );

        (uint256 outAmount, uint256 bonusIn) = _takeFilledDeltas(
            _key,
            delta,
            _zeroForOne
        );
        if (bonusIn > 0) {
            epochBonusInTotal[epochId] = bonusIn;
        }
        epoch.amountOutTotal = outAmount;
        epoch.filled = true;

        emit EpochFilled(
            epochId,
            _poolId,
            tickLower,
            _zeroForOne,
            liq,
            outAmount
        );
    }

    function _takeFilledDeltas(
        PoolKey calldata _key,
        BalanceDelta _delta,
        bool _zeroForOne
    ) internal returns (uint256 outAmount, uint256 bonusIn) {
        int128 d0 = balanceDeltaAmount0(_delta);
        int128 d1 = balanceDeltaAmount1(_delta);
        int128 outDelta = _zeroForOne ? d1 : d0;
        int128 residualInDelta = _zeroForOne ? d0 : d1;

        if (residualInDelta > 0) {
            bonusIn = uint256(uint128(residualInDelta));
            Currency inCurr = _zeroForOne ? _key.currency0 : _key.currency1;
            poolManager.take(inCurr, address(this), bonusIn);
        }
        if (outDelta > 0) {
            outAmount = uint256(uint128(outDelta));
            Currency outCurr = _zeroForOne ? _key.currency1 : _key.currency0;
            poolManager.take(outCurr, address(this), outAmount);
        }
    }

    // ============ Internal: Cross-Chain Warp Route Fulfillment ============

    function _fulfillSingle(
        uint256 _orderId,
        uint256 _availableCallerValue
    )
        internal
        returns (
            bytes32 messageId,
            uint256 bridgedAmount,
            uint256 remainingCallerValue
        )
    {
        LimitOrder storage order = orders[_orderId];
        if (order.status != OrderStatus.Open) revert OrderNotOpen(_orderId);

        uint256 epochId = order.epochId;
        Epoch storage epoch = epochs[epochId];
        if (!epoch.filled) revert EpochNotFilled(epochId);

        address outToken = _resolveOutputToken(epochId, epoch.zeroForOne);
        if (!allowedWarpRouters[outToken][order.warpRouter]) {
            revert DisallowedWarpRouter(outToken, order.warpRouter);
        }

        (uint256 grossAmountOut, uint256 bonusInShare) = _claimEpochShares(
            epochId,
            epoch,
            order.liquidity
        );
        BridgePlan memory plan = _planBridgeTransfer(
            ITokenBridge(order.warpRouter),
            outToken,
            order.destinationDomain,
            order.recipient,
            grossAmountOut
        );
        _validateBridgePlan(
            plan,
            grossAmountOut,
            order.minAmountOut,
            order.gasDeposit + _availableCallerValue
        );

        uint256 gasDeposit = order.gasDeposit;
        order.status = OrderStatus.Fulfilled;
        order.gasDeposit = 0;

        (uint256 makerGasRefund, uint256 nextCallerValue) = _splitGasPayment(
            gasDeposit,
            _availableCallerValue,
            plan.nativeGasFee
        );
        remainingCallerValue = nextCallerValue;
        bridgedAmount = plan.bridgeAmount;

        messageId = _executeBridgeTransfer(
            order,
            outToken,
            grossAmountOut,
            plan
        );
        _payoutInputBonus(epochId, epoch.zeroForOne, order.maker, bonusInShare);

        if (makerGasRefund > 0) {
            payable(order.refundAddress).sendValue(makerGasRefund);
        }

        _emitOrderFulfilled(_orderId, order, messageId, plan);
    }

    function _emitOrderFulfilled(
        uint256 _orderId,
        LimitOrder storage _order,
        bytes32 _messageId,
        BridgePlan memory _plan
    ) internal {
        emit OrderFulfilled(
            _orderId,
            _order.epochId,
            _messageId,
            _order.destinationDomain,
            _order.recipient,
            _plan.bridgeAmount,
            _plan.nativeGasFee,
            msg.sender
        );
    }

    function _executeBridgeTransfer(
        LimitOrder storage _order,
        address _outToken,
        uint256 _grossAmountOut,
        BridgePlan memory _plan
    ) internal returns (bytes32 messageId) {
        ITokenBridge bridge = ITokenBridge(_order.warpRouter);
        uint256 residualToken = _grossAmountOut - _plan.tokenCharge;

        if (_outToken == address(0)) {
            messageId = bridge.transferRemote{
                value: _plan.nativeGasFee + _plan.tokenCharge
            }(_order.destinationDomain, _order.recipient, _plan.bridgeAmount);
            if (residualToken > 0) {
                payable(_order.refundAddress).sendValue(residualToken);
            }
        } else {
            IERC20(_outToken).forceApprove(
                _order.warpRouter,
                _plan.tokenCharge
            );
            messageId = bridge.transferRemote{value: _plan.nativeGasFee}(
                _order.destinationDomain,
                _order.recipient,
                _plan.bridgeAmount
            );
            IERC20(_outToken).forceApprove(_order.warpRouter, 0);
            if (residualToken > 0) {
                IERC20(_outToken).safeTransfer(_order.maker, residualToken);
            }
        }
    }

    function _planBridgeTransfer(
        ITokenBridge _bridge,
        address _outToken,
        uint32 _destination,
        bytes32 _recipient,
        uint256 _grossAmountOut
    ) internal view returns (BridgePlan memory plan) {
        if (_grossAmountOut == 0) return plan;

        Quote[] memory initial = _bridge.quoteTransferRemote(
            _destination,
            _recipient,
            _grossAmountOut
        );
        (uint256 gasAtGross, uint256 tokenAtGross) = _splitQuoteAmounts(
            initial,
            _outToken
        );

        if (tokenAtGross <= _grossAmountOut) {
            return
                BridgePlan({
                    bridgeAmount: _grossAmountOut,
                    tokenCharge: tokenAtGross,
                    nativeGasFee: gasAtGross
                });
        }

        uint256 feeOverhead = tokenAtGross - _grossAmountOut;
        if (feeOverhead >= _grossAmountOut) {
            return
                BridgePlan({
                    bridgeAmount: 0,
                    tokenCharge: tokenAtGross,
                    nativeGasFee: gasAtGross
                });
        }

        uint256 adjustedAmount = _grossAmountOut - feeOverhead;
        Quote[] memory adjusted = _bridge.quoteTransferRemote(
            _destination,
            _recipient,
            adjustedAmount
        );
        (uint256 adjGas, uint256 adjToken) = _splitQuoteAmounts(
            adjusted,
            _outToken
        );
        return
            BridgePlan({
                bridgeAmount: adjustedAmount,
                tokenCharge: adjToken,
                nativeGasFee: adjGas
            });
    }

    function _splitQuoteAmounts(
        Quote[] memory _quotes,
        address _outToken
    ) internal pure returns (uint256 nativeGasFee, uint256 tokenCharge) {
        if (_outToken == address(0)) {
            uint256 totalNative = _quotes.extract(address(0));
            nativeGasFee = (_quotes.length > 0 &&
                _quotes[0].token == address(0))
                ? _quotes[0].amount
                : 0;
            tokenCharge = totalNative - nativeGasFee;
        } else {
            nativeGasFee = _quotes.extract(address(0));
            tokenCharge = _quotes.extract(_outToken);
        }
    }

    function _validateBridgePlan(
        BridgePlan memory _plan,
        uint256 _grossAmountOut,
        uint256 _minAmountOut,
        uint256 _totalAvailableGas
    ) internal pure {
        if (_plan.bridgeAmount == 0 || _plan.tokenCharge > _grossAmountOut) {
            revert InsufficientBridgeOutput(_grossAmountOut, _plan.tokenCharge);
        }
        if (_plan.bridgeAmount < _minAmountOut) {
            revert SlippageExceeded(_plan.bridgeAmount, _minAmountOut);
        }
        if (_totalAvailableGas < _plan.nativeGasFee) {
            revert InsufficientGasPayment(
                _totalAvailableGas,
                _plan.nativeGasFee
            );
        }
    }

    function _splitGasPayment(
        uint256 _gasDeposit,
        uint256 _callerValue,
        uint256 _nativeGasFee
    ) internal pure returns (uint256 makerRefund, uint256 callerLeftover) {
        uint256 fromDeposit = _nativeGasFee <= _gasDeposit
            ? _nativeGasFee
            : _gasDeposit;
        uint256 fromCaller = _nativeGasFee - fromDeposit;
        makerRefund = _gasDeposit - fromDeposit;
        callerLeftover = _callerValue - fromCaller;
    }

    function _claimEpochShares(
        uint256 _epochId,
        Epoch storage _epoch,
        uint128 _liquidity
    ) internal returns (uint256 outShare, uint256 bonusInShare) {
        uint128 remLiq = _epoch.remainingLiquidity;
        outShare = _previewEpochShare(_epoch, _liquidity);
        uint256 totalBonus = epochBonusInTotal[_epochId];
        if (totalBonus > 0) {
            uint256 unclaimedBonus = totalBonus - epochBonusInClaimed[_epochId];
            bonusInShare = Math.mulDiv(unclaimedBonus, _liquidity, remLiq);
            epochBonusInClaimed[_epochId] += bonusInShare;
        }
        _epoch.remainingLiquidity = remLiq - _liquidity;
        _epoch.amountOutClaimed += outShare;
    }

    function _payoutInputBonus(
        uint256 _epochId,
        bool _zeroForOne,
        address _maker,
        uint256 _bonusAmount
    ) internal {
        if (_bonusAmount == 0) return;
        PoolKey storage key = _epochPoolKeys[_epochId];
        address inToken = Currency.unwrap(
            _zeroForOne ? key.currency0 : key.currency1
        );
        _transferCurrency(inToken, _maker, _bonusAmount);
    }

    function _previewEpochShare(
        Epoch storage _epoch,
        uint128 _liquidity
    ) internal view returns (uint256) {
        uint256 unclaimed = _epoch.amountOutTotal - _epoch.amountOutClaimed;
        return Math.mulDiv(unclaimed, _liquidity, _epoch.remainingLiquidity);
    }

    // ============ Internal: Low-Level Helpers ============

    function _readPoolTick(bytes32 _poolId) internal view returns (int24) {
        bytes32 stateSlot = keccak256(abi.encodePacked(_poolId, POOLS_SLOT));
        uint256 packed = uint256(poolManager.extsload(stateSlot));
        return int24(uint24(packed >> 160));
    }

    function _resolveOutputToken(
        uint256 _epochId,
        bool _zeroForOne
    ) internal view returns (address) {
        PoolKey storage key = _epochPoolKeys[_epochId];
        return Currency.unwrap(_zeroForOne ? key.currency1 : key.currency0);
    }

    function _transferCurrency(
        address _token,
        address _to,
        uint256 _amount
    ) internal {
        if (_amount == 0) return;
        if (_token == address(0)) {
            payable(_to).sendValue(_amount);
        } else {
            IERC20(_token).safeTransfer(_to, _amount);
        }
    }

    function _floorCompressed(
        int24 _tick,
        int24 _spacing
    ) internal pure returns (int24 compressed) {
        compressed = _tick / _spacing;
        if (_tick < 0 && _tick % _spacing != 0) {
            compressed -= 1;
        }
    }

    function _bitmapCoords(
        int24 _compressed
    ) internal pure returns (int16 wordPos, uint8 bitPos) {
        wordPos = int16(_compressed >> 8);
        bitPos = uint8(uint24(_compressed));
    }

    function _epochKey(
        bytes32 _poolId,
        int24 _tickLower,
        bool _zeroForOne
    ) internal pure returns (bytes32) {
        return keccak256(abi.encode(_poolId, _tickLower, _zeroForOne));
    }

    function _poolSideKey(
        bytes32 _poolId,
        bool _zeroForOne
    ) internal pure returns (bytes32) {
        return keccak256(abi.encode(_poolId, _zeroForOne));
    }

    receive() external payable {}
}
