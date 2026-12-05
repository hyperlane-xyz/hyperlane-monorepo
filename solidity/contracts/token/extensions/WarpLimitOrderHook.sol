// SPDX-License-Identifier: MIT OR Apache-2.0
pragma solidity >=0.8.0;

/*@@@@@@@       @@@@@@@@@
 @@@@@@@@@       @@@@@@@@@
  @@@@@@@@@       @@@@@@@@@
   @@@@@@@@@       @@@@@@@@@
    @@@@@@@@@@@@@@@@@@@@@@@@@
     @@@@@  HYPERLANE  @@@@@@@
    @@@@@@@@@@@@@@@@@@@@@@@@@
   @@@@@@@@@       @@@@@@@@@
  @@@@@@@@@       @@@@@@@@@
 @@@@@@@@@       @@@@@@@@@
@@@@@@@@@       @@@@@@@@*/

// ============ External Imports ============
/* solhint-disable import-path-check */
import {Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
/* solhint-enable import-path-check */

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
 * @dev Token compatibility:
 *      - Standard nominal-accounting ERC-20 tokens are supported as pool input and output
 *        currencies, and native currency (`address(0)`) is supported as an output currency
 *        via `HypNative` Warp Routes.
 *      - Fee-on-transfer tokens, rebasing tokens (including rebasing Warp Routes such as
 *        `HypERC4626`), and ERC-777 tokens with transfer hooks/callbacks are NOT supported;
 *        placement settles nominal `PoolManager` input debt and epoch/bridge accounting
 *        records nominal amounts without balance-delta measurement or rebase share tracking.
 */
contract WarpLimitOrderHook is
    IHooks,
    IUnlockCallback,
    PackageVersioned,
    Ownable2Step
{
    using SafeERC20 for IERC20;
    using Quotes for Quote[];

    // ============ Constants ============

    /// @dev Canonical Uniswap v4 core StateLibrary POOLS_SLOT for reading Slot0 via extsload.
    bytes32 internal constant POOLS_SLOT = bytes32(uint256(6));
    uint256 internal constant SAFE_REFUND_GAS = 50_000;
    uint256 internal constant MAX_FEE_SEARCH_STEPS = 8;
    uint8 internal constant ACTION_PLACE = 1;
    uint8 internal constant ACTION_CANCEL = 2;
    uint8 private constant LOCK_ENTERED = 1;
    uint8 private constant LOCK_UNLOCK = 2;

    // ============ Immutables ============

    /// @notice The Uniswap v4 singleton PoolManager.
    // solhint-disable-next-line immutable-vars-naming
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

    struct EpochFeeState {
        uint256 accFee0PerLiqX128;
        uint256 accFee1PerLiqX128;
        uint256 fee0Remaining;
        uint256 fee1Remaining;
    }

    struct OrderFeeCheckpoint {
        uint256 fee0PerLiqX128;
        uint256 fee1PerLiqX128;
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

    /**
     * @notice Order placement parameters.
     * @dev `msg.sender` (stored as `order.maker`) receives all order proceeds, including
     *      cancelled principal, accrued LP swap fees, locally withdrawn output, and any
     *      unused native or ERC-20 output residual after Warp Route fee charges.
     *      `refundAddress` receives unused native `gasDeposit` refunds; if a native payout
     *      to `refundAddress` (or to `maker`) fails, the unpaid native balance is credited
     *      to `claimableNative[maker]` for pull withdrawal via `claimNativeRefund`.
     */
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
    uint8 private _lockFlags;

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

    /// @dev Cumulative LP fee growth and remaining unclaimed fee balances per epoch ID.
    mapping(uint256 epochId => EpochFeeState feeState) internal _epochFees;

    /// @dev Per-order LP fee growth checkpoint snapshotted upon order placement.
    mapping(uint256 orderId => OrderFeeCheckpoint checkpoint)
        internal _orderFeeCheckpoints;

    /// @notice Input-currency LP swap fees accrued by an epoch prior to completion.
    mapping(uint256 epochId => uint256 bonusInTotal) public epochBonusInTotal;

    /// @notice Input-currency LP swap fees claimed so far across an epoch's orders.
    mapping(uint256 epochId => uint256 bonusInClaimed)
        public epochBonusInClaimed;

    /// @notice Limit order records by order ID.
    mapping(uint256 orderId => LimitOrder order) public orders;

    /// @notice Unpaid native currency (e.g. failed gas refunds) claimable by an order maker.
    mapping(address maker => uint256 amount) public claimableNative;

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
    event NativeRefundEscrowed(
        address indexed maker,
        address indexed failedRecipient,
        uint256 amount
    );
    event NativeRefundClaimed(
        address indexed maker,
        address indexed recipient,
        uint256 amount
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
    error NoClaimableNative();
    error NativeTransferFailed();
    error ReentrantCall();
    error HookNotImplemented();

    // ============ Modifiers ============

    modifier onlyPoolManager() {
        _checkPoolManager();
        _;
    }

    modifier nonReentrant() {
        _enterNonReentrant();
        _;
        _lockFlags &= ~LOCK_ENTERED;
    }

    function _checkPoolManager() internal view {
        if (msg.sender != address(poolManager)) {
            revert UnauthorizedPoolManager();
        }
    }

    function _enterNonReentrant() internal {
        if ((_lockFlags & LOCK_ENTERED) != 0) revert ReentrantCall();
        _lockFlags |= LOCK_ENTERED;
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

        (amountIn, ) = _unlockPoolManager(
            ACTION_PLACE,
            msg.sender,
            epochId,
            _params.liquidity
        );

        Epoch storage epoch = epochs[epochId];
        epoch.totalLiquidity += _params.liquidity;
        epoch.remainingLiquidity += _params.liquidity;

        orderId = _storeOrder(epochId, amountIn, _params);
    }

    /**
     * @notice Cancels an open limit order before its tick epoch has been matched, returning
     *         principal, the order's share of accrued LP swap fees, and escrowed gas deposit.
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

        uint128 liq = order.liquidity;
        uint128 preCancelLiq = epoch.remainingLiquidity;
        uint256 gasRefund = order.gasDeposit;
        address refundTo = order.refundAddress;
        address maker = order.maker;

        // Effects before external calls
        order.status = OrderStatus.Cancelled;
        order.gasDeposit = 0;
        epoch.totalLiquidity = preCancelLiq - liq;
        epoch.remainingLiquidity = preCancelLiq - liq;
        if (preCancelLiq == liq) {
            _deactivateEpoch(
                epoch.poolId,
                epoch.tickLower,
                _epochPoolKeys[epochId].tickSpacing,
                epoch.zeroForOne
            );
        }

        (amount0Returned, amount1Returned) = _unlockPoolManager(
            ACTION_CANCEL,
            maker,
            _orderId,
            preCancelLiq
        );

        uint256 gasPaid = _refundOrEscrowNative(maker, refundTo, gasRefund);

        emit OrderCancelled(
            _orderId,
            epochId,
            maker,
            amount0Returned,
            amount1Returned,
            gasPaid
        );
    }

    /**
     * @notice Allows the maker of a matched order to withdraw the escrowed output tokens and
     *         unused gas deposit directly on the origin chain if not yet fulfilled cross-chain.
     * @param _orderId Identifier of the matched order.
     * @return amountOut Amount of output currency credited/transferred to `order.maker`.
     */
    function withdrawFilledOrder(
        uint256 _orderId
    ) external nonReentrant returns (uint256 amountOut) {
        LimitOrder storage order = orders[_orderId];
        _requireMakerOpenOrder(order, _orderId);

        uint256 epochId = order.epochId;
        Epoch storage epoch = epochs[epochId];
        if (!epoch.filled) revert EpochNotFilled(epochId);

        (uint256 outShare, uint256 bonusInShare) = _previewOrderShares(
            _orderId,
            order,
            epoch
        );
        _commitEpochClaim(_orderId, order, epoch, outShare);
        amountOut = outShare;

        uint256 gasRefund = order.gasDeposit;
        address refundTo = order.refundAddress;
        address maker = order.maker;
        address outToken = _resolveOutputToken(epochId, epoch.zeroForOne);

        order.status = OrderStatus.Cancelled;
        order.gasDeposit = 0;

        _deliverCurrencyToMaker(outToken, maker, amountOut);
        _payoutInputBonus(epochId, epoch.zeroForOne, maker, bonusInShare);
        uint256 gasPaid = _refundOrEscrowNative(maker, refundTo, gasRefund);

        emit FilledOrderWithdrawn(_orderId, epochId, maker, amountOut, gasPaid);
    }

    /**
     * @notice Claims unpaid native currency (e.g. failed gas refunds or native output payouts)
     *         owed to `msg.sender` and sends it to `_recipient`.
     * @param _recipient Payable destination address to receive the owed native balance.
     * @return amount Native currency amount transferred to `_recipient`.
     */
    function claimNativeRefund(
        address payable _recipient
    ) external nonReentrant returns (uint256 amount) {
        if (_recipient == address(0)) revert InvalidOrderParameters();
        amount = claimableNative[msg.sender];
        if (amount == 0) revert NoClaimableNative();

        claimableNative[msg.sender] = 0;
        _sendNative(_recipient, amount);

        emit NativeRefundClaimed(msg.sender, _recipient, amount);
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
            _sendNative(payable(msg.sender), callerLeftover);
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
            _sendNative(payable(msg.sender), remainingCallerValue);
        }
    }

    // ============ View Functions ============

    /**
     * @notice Returns the Uniswap v4 hook permission flags implemented by this hook.
     */
    function getHookPermissions()
        external
        pure
        returns (HookPermissions memory perms)
    {
        perms.afterInitialize = true;
        perms.afterSwap = true;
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

        (grossAmountOut, ) = _previewOrderShares(_orderId, order, epoch);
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
        ready = _isPlanOutputValid(
            plan,
            grossAmountOut,
            _minNonZeroBridgeAmount(order.warpRouter),
            order.minAmountOut
        );
    }

    // ============ Uniswap v4 Callbacks ============

    /// @inheritdoc IUnlockCallback
    function unlockCallback(
        bytes calldata _data
    ) external override onlyPoolManager returns (bytes memory) {
        if ((_lockFlags & LOCK_UNLOCK) == 0) revert UnauthorizedPoolManager();

        (uint256 header, uint256 id, uint256 rawLiq) = abi.decode(
            _data,
            (uint256, uint256, uint256)
        );
        uint8 action = uint8(header >> 160);
        address maker = address(uint160(header));
        uint128 liq = uint128(rawLiq);
        if (action == ACTION_PLACE) {
            return abi.encode(_handlePlaceCallback(maker, id, liq), uint256(0));
        }
        if (action == ACTION_CANCEL) {
            (uint256 amt0, uint256 amt1) = _handleCancelCallback(
                maker,
                id,
                liq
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
        bytes32 poolId = _computePoolId(_key);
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
        bytes32 poolId = _computePoolId(_key);
        int24 prevTick = poolStates[poolId].lastTick;
        int24 currentTick = _readPoolTick(poolId);
        poolStates[poolId].lastTick = currentTick;

        if (currentTick != prevTick) {
            _fillCrossedTicks(
                poolId,
                _key.tickSpacing,
                prevTick,
                currentTick,
                currentTick > prevTick
            );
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
        poolId = _computePoolId(_params.key);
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
        _validateTickAndCurrencies(_params);
    }

    function _validateTickAndCurrencies(
        PlaceOrderParams calldata _params
    ) internal view {
        if (
            _params.key.tickSpacing <= 0 ||
            _params.tickLower % _params.key.tickSpacing != 0
        ) {
            revert InvalidTickAlignment(
                _params.tickLower,
                _params.key.tickSpacing
            );
        }

        address inToken = Currency.unwrap(
            _params.zeroForOne ? _params.key.currency0 : _params.key.currency1
        );
        address outToken = Currency.unwrap(
            _params.zeroForOne ? _params.key.currency1 : _params.key.currency0
        );
        if (inToken == address(0)) revert UnsupportedNativeInput();
        if (!allowedWarpRouters[outToken][_params.warpRouter]) {
            revert DisallowedWarpRouter(outToken, _params.warpRouter);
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
        uint8 _action,
        address _maker,
        uint256 _id,
        uint128 _liq
    ) internal returns (uint256 res0, uint256 res1) {
        _lockFlags |= LOCK_UNLOCK;
        uint256 header = (uint256(_action) << 160) | uint256(uint160(_maker));
        bytes memory raw = poolManager.unlock(
            abi.encode(header, _id, uint256(_liq))
        );
        _lockFlags &= ~LOCK_UNLOCK;
        (res0, res1) = abi.decode(raw, (uint256, uint256));
    }

    function _modifyEpochLiquidity(
        PoolKey storage _key,
        int24 _tickLower,
        int256 _liquidityDelta,
        uint256 _epochId
    ) internal returns (BalanceDelta delta, BalanceDelta feesAccrued) {
        (delta, feesAccrued) = poolManager.modifyLiquidity(
            _key,
            ModifyLiquidityParams({
                tickLower: _tickLower,
                tickUpper: _tickLower + _key.tickSpacing,
                liquidityDelta: _liquidityDelta,
                salt: bytes32(_epochId)
            }),
            ""
        );
    }

    function _handlePlaceCallback(
        address _maker,
        uint256 _epochId,
        uint128 _liquidity
    ) internal returns (uint256 amountIn) {
        PoolKey storage key = _epochPoolKeys[_epochId];
        Epoch storage epoch = epochs[_epochId];
        (BalanceDelta delta, BalanceDelta feesAccrued) = _modifyEpochLiquidity(
            key,
            epoch.tickLower,
            int256(uint256(_liquidity)),
            _epochId
        );

        (int128 p0, int128 p1, uint256 f0, uint256 f1) = _splitPrincipalAndFees(
            delta,
            feesAccrued
        );
        amountIn = _extractPlaceInputAmount(p0, p1, epoch.zeroForOne);

        Currency inCurrency = epoch.zeroForOne ? key.currency0 : key.currency1;
        poolManager.sync(inCurrency);
        IERC20(Currency.unwrap(inCurrency)).safeTransferFrom(
            _maker,
            address(poolManager),
            amountIn
        );
        poolManager.settle();

        _takeAndAccrueFees(
            _epochId,
            key,
            epoch.remainingLiquidity,
            epoch.zeroForOne,
            f0,
            f1
        );
    }

    function _handleCancelCallback(
        address _maker,
        uint256 _orderId,
        uint128 _preCancelLiq
    ) internal returns (uint256 amt0, uint256 amt1) {
        LimitOrder storage order = orders[_orderId];
        uint256 epochId = order.epochId;
        Epoch storage epoch = epochs[epochId];
        PoolKey storage key = _epochPoolKeys[epochId];

        (uint256 prin0, uint256 prin1) = _removeAndAccrueCancelLiquidity(
            epochId,
            key,
            epoch,
            order.liquidity,
            _preCancelLiq
        );
        (uint256 feeShare0, uint256 feeShare1) = _claimOrderFees(
            _orderId,
            epochId,
            order.liquidity,
            _preCancelLiq,
            epoch.zeroForOne
        );

        _settleCancelCurrency(key.currency0, _maker, prin0, feeShare0);
        _settleCancelCurrency(key.currency1, _maker, prin1, feeShare1);

        amt0 = prin0 + feeShare0;
        amt1 = prin1 + feeShare1;
    }

    function _removeAndAccrueCancelLiquidity(
        uint256 _epochId,
        PoolKey storage _key,
        Epoch storage _epoch,
        uint128 _liquidity,
        uint128 _preCancelLiq
    ) internal returns (uint256 prin0, uint256 prin1) {
        (BalanceDelta delta, BalanceDelta feesAccrued) = _modifyEpochLiquidity(
            _key,
            _epoch.tickLower,
            -int256(uint256(_liquidity)),
            _epochId
        );
        (int128 p0, int128 p1, uint256 f0, uint256 f1) = _splitPrincipalAndFees(
            delta,
            feesAccrued
        );
        if (p0 < 0 || p1 < 0) revert UnexpectedOppositeCurrencyDelta();

        _takeAndAccrueFees(
            _epochId,
            _key,
            _preCancelLiq,
            _epoch.zeroForOne,
            f0,
            f1
        );
        prin0 = uint256(uint128(p0));
        prin1 = uint256(uint128(p1));
    }

    function _settleCancelCurrency(
        Currency _currency,
        address _maker,
        uint256 _principalAmount,
        uint256 _feeShare
    ) internal {
        address token = Currency.unwrap(_currency);
        if (token == address(0)) {
            _settleCancelNative(_currency, _maker, _principalAmount, _feeShare);
            return;
        }
        _settleCancelErc20(
            _currency,
            token,
            _maker,
            _principalAmount,
            _feeShare
        );
    }

    function _settleCancelNative(
        Currency _currency,
        address _maker,
        uint256 _principalAmount,
        uint256 _feeShare
    ) internal {
        if (_principalAmount > 0) {
            poolManager.take(_currency, address(this), _principalAmount);
        }
        _deliverCurrencyToMaker(
            address(0),
            _maker,
            _principalAmount + _feeShare
        );
    }

    function _settleCancelErc20(
        Currency _currency,
        address _token,
        address _maker,
        uint256 _principalAmount,
        uint256 _feeShare
    ) internal {
        if (_principalAmount > 0) {
            poolManager.take(_currency, _maker, _principalAmount);
        }
        if (_feeShare > 0) {
            IERC20(_token).safeTransfer(_maker, _feeShare);
        }
    }

    function _splitPrincipalAndFees(
        BalanceDelta _delta,
        BalanceDelta _fees
    )
        internal
        pure
        returns (
            int128 principal0,
            int128 principal1,
            uint256 fee0,
            uint256 fee1
        )
    {
        int128 rawFee0 = balanceDeltaAmount0(_fees);
        int128 rawFee1 = balanceDeltaAmount1(_fees);
        if (rawFee0 < 0 || rawFee1 < 0) {
            revert UnexpectedOppositeCurrencyDelta();
        }
        principal0 = balanceDeltaAmount0(_delta) - rawFee0;
        principal1 = balanceDeltaAmount1(_delta) - rawFee1;
        fee0 = uint256(uint128(rawFee0));
        fee1 = uint256(uint128(rawFee1));
    }

    function _extractPlaceInputAmount(
        int128 _p0,
        int128 _p1,
        bool _zeroForOne
    ) internal pure returns (uint256 amountIn) {
        int128 inDelta = _zeroForOne ? _p0 : _p1;
        int128 otherDelta = _zeroForOne ? _p1 : _p0;
        if (otherDelta != 0 || inDelta >= 0) {
            revert UnexpectedOppositeCurrencyDelta();
        }
        unchecked {
            amountIn = uint256(uint128(-inDelta));
        }
    }

    function _takeAndAccrueFees(
        uint256 _epochId,
        PoolKey storage _key,
        uint128 _activeLiquidity,
        bool _zeroForOne,
        uint256 _fee0,
        uint256 _fee1
    ) internal {
        if ((_fee0 | _fee1) == 0) return;
        if (_activeLiquidity == 0) revert UnexpectedOppositeCurrencyDelta();
        _creditEpochFeeCurrencies(
            _epochId,
            _key,
            _activeLiquidity,
            _fee0,
            _fee1
        );
        uint256 inFee = _zeroForOne ? _fee0 : _fee1;
        if (inFee > 0) {
            epochBonusInTotal[_epochId] += inFee;
        }
    }

    function _creditEpochFeeCurrencies(
        uint256 _epochId,
        PoolKey storage _key,
        uint128 _activeLiquidity,
        uint256 _fee0,
        uint256 _fee1
    ) internal {
        EpochFeeState storage fs = _epochFees[_epochId];
        if (_fee0 > 0) {
            poolManager.take(_key.currency0, address(this), _fee0);
            fs.accFee0PerLiqX128 += (_fee0 << 128) / _activeLiquidity;
            fs.fee0Remaining += _fee0;
        }
        if (_fee1 > 0) {
            poolManager.take(_key.currency1, address(this), _fee1);
            fs.accFee1PerLiqX128 += (_fee1 << 128) / _activeLiquidity;
            fs.fee1Remaining += _fee1;
        }
    }

    function _storeOrder(
        uint256 _epochId,
        uint256 _amountIn,
        PlaceOrderParams calldata _params
    ) internal returns (uint256 orderId) {
        orderId = ++nextOrderId;
        EpochFeeState storage fs = _epochFees[_epochId];
        OrderFeeCheckpoint storage cp = _orderFeeCheckpoints[orderId];
        cp.fee0PerLiqX128 = fs.accFee0PerLiqX128;
        cp.fee1PerLiqX128 = fs.accFee1PerLiqX128;

        LimitOrder storage o = orders[orderId];
        o.maker = msg.sender;
        o.epochId = _epochId;
        o.liquidity = _params.liquidity;
        o.amountIn = _amountIn;
        o.minAmountOut = _params.minAmountOut;
        o.gasDeposit = msg.value;
        o.destinationDomain = _params.destinationDomain;
        o.recipient = _params.recipient;
        o.warpRouter = _params.warpRouter;
        o.refundAddress = _params.refundAddress;
        o.status = OrderStatus.Open;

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
        Epoch storage ep = epochs[epochId];
        ep.poolId = _poolId;
        ep.tickLower = _tickLower;
        ep.zeroForOne = _zeroForOne;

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

    function _fillCrossedTicks(
        bytes32 _poolId,
        int24 _spacing,
        int24 _prevTick,
        int24 _currentTick,
        bool _upward
    ) internal {
        int24 comp = _floorCompressed(_prevTick, _spacing);
        int24 step = _upward ? int24(1) : int24(-1);
        int24 limitComp = _floorCompressed(_currentTick, _spacing) - step;
        bytes32 sideKey = _poolSideKey(_poolId, _upward);

        while (_withinCompressedBound(comp, limitComp, _upward)) {
            (int16 wordPos, uint8 bitPos) = _bitmapCoords(comp);
            uint256 word = epochTickBitmap[sideKey][wordPos];
            if (word == 0) {
                comp = _skipEmptyWord(wordPos, _upward);
            } else {
                if (LibBit.isBitSet(word, bitPos)) {
                    _fillEpochAtCompressed(_poolId, _spacing, comp, _upward);
                }
                comp += step;
            }
        }
    }

    function _withinCompressedBound(
        int24 _comp,
        int24 _limitComp,
        bool _upward
    ) internal pure returns (bool) {
        return _upward ? _comp <= _limitComp : _comp >= _limitComp;
    }

    function _skipEmptyWord(
        int16 _wordPos,
        bool _upward
    ) internal pure returns (int24) {
        return
            _upward ? (int24(_wordPos) + 1) * 256 : int24(_wordPos) * 256 - 1;
    }

    function _fillEpochAtCompressed(
        bytes32 _poolId,
        int24 _spacing,
        int24 _comp,
        bool _zeroForOne
    ) internal {
        int24 tickLower = _comp * _spacing;
        uint256 epochId = activeEpochs[
            _epochKey(_poolId, tickLower, _zeroForOne)
        ];
        if (epochId == 0) return;

        _deactivateEpoch(_poolId, tickLower, _spacing, _zeroForOne);

        Epoch storage epoch = epochs[epochId];
        PoolKey storage key = _epochPoolKeys[epochId];
        uint128 liq = epoch.remainingLiquidity;
        (BalanceDelta delta, BalanceDelta feesAccrued) = _modifyEpochLiquidity(
            key,
            tickLower,
            -int256(uint256(liq)),
            epochId
        );

        uint256 outTotal = _settleEpochFill(
            epochId,
            key,
            liq,
            _zeroForOne,
            delta,
            feesAccrued
        );
        epoch.amountOutTotal = outTotal;
        epoch.filled = true;

        emit EpochFilled(
            epochId,
            _poolId,
            tickLower,
            _zeroForOne,
            liq,
            outTotal
        );
    }

    function _settleEpochFill(
        uint256 _epochId,
        PoolKey storage _key,
        uint128 _liquidity,
        bool _zeroForOne,
        BalanceDelta _delta,
        BalanceDelta _feesAccrued
    ) internal returns (uint256 outTotal) {
        (
            uint256 principalOut,
            uint256 fee0Total,
            uint256 fee1Total
        ) = _extractFillAmounts(_delta, _feesAccrued, _zeroForOne);

        _takeAndAccrueFees(
            _epochId,
            _key,
            _liquidity,
            _zeroForOne,
            fee0Total,
            fee1Total
        );
        if (principalOut > 0) {
            Currency outCurr = _zeroForOne ? _key.currency1 : _key.currency0;
            poolManager.take(outCurr, address(this), principalOut);
        }

        EpochFeeState storage fs = _epochFees[_epochId];
        uint256 feeOutRem = _zeroForOne ? fs.fee1Remaining : fs.fee0Remaining;
        outTotal = principalOut + feeOutRem;
    }

    function _extractFillAmounts(
        BalanceDelta _delta,
        BalanceDelta _feesAccrued,
        bool _zeroForOne
    )
        internal
        pure
        returns (uint256 principalOut, uint256 fee0Total, uint256 fee1Total)
    {
        (int128 p0, int128 p1, uint256 f0, uint256 f1) = _splitPrincipalAndFees(
            _delta,
            _feesAccrued
        );
        if (p0 < 0 || p1 < 0) revert UnexpectedOppositeCurrencyDelta();
        uint256 prin0 = uint256(uint128(p0));
        uint256 prin1 = uint256(uint128(p1));
        principalOut = _zeroForOne ? prin1 : prin0;
        fee0Total = _zeroForOne ? f0 + prin0 : f0;
        fee1Total = _zeroForOne ? f1 : f1 + prin1;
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

        Epoch storage epoch = epochs[order.epochId];
        if (!epoch.filled) revert EpochNotFilled(order.epochId);

        address outToken = _resolveOutputToken(order.epochId, epoch.zeroForOne);
        if (!allowedWarpRouters[outToken][order.warpRouter]) {
            revert DisallowedWarpRouter(outToken, order.warpRouter);
        }

        (
            uint256 grossAmountOut,
            uint256 bonusInShare,
            BridgePlan memory plan
        ) = _prepareValidatedPlan(
                _orderId,
                order,
                epoch,
                outToken,
                _availableCallerValue
            );

        _commitEpochClaim(_orderId, order, epoch, grossAmountOut);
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
        _payoutInputBonus(
            order.epochId,
            epoch.zeroForOne,
            order.maker,
            bonusInShare
        );
        _refundOrEscrowNative(order.maker, order.refundAddress, makerGasRefund);

        _emitOrderFulfilled(_orderId, order, messageId, plan);
    }

    function _prepareValidatedPlan(
        uint256 _orderId,
        LimitOrder storage _order,
        Epoch storage _epoch,
        address _outToken,
        uint256 _availableCallerValue
    )
        internal
        view
        returns (
            uint256 grossAmountOut,
            uint256 bonusInShare,
            BridgePlan memory plan
        )
    {
        (grossAmountOut, bonusInShare) = _previewOrderShares(
            _orderId,
            _order,
            _epoch
        );
        plan = _planBridgeTransfer(
            ITokenBridge(_order.warpRouter),
            _outToken,
            _order.destinationDomain,
            _order.recipient,
            grossAmountOut
        );
        _validateBridgePlan(
            plan,
            grossAmountOut,
            _minNonZeroBridgeAmount(_order.warpRouter),
            _order.minAmountOut,
            _order.gasDeposit + _availableCallerValue
        );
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
            _refundOrEscrowNative(_order.maker, _order.maker, residualToken);
        } else {
            _setBridgeApproval(_outToken, _order.warpRouter, _plan.tokenCharge);
            messageId = bridge.transferRemote{value: _plan.nativeGasFee}(
                _order.destinationDomain,
                _order.recipient,
                _plan.bridgeAmount
            );
            _setBridgeApproval(_outToken, _order.warpRouter, 0);
            if (residualToken > 0) {
                IERC20(_outToken).safeTransfer(_order.maker, residualToken);
            }
        }
    }

    function _setBridgeApproval(
        address _token,
        address _spender,
        uint256 _amount
    ) internal {
        IERC20(_token).forceApprove(_spender, _amount);
    }

    function _planBridgeTransfer(
        ITokenBridge _bridge,
        address _outToken,
        uint32 _destination,
        bytes32 _recipient,
        uint256 _grossAmountOut
    ) internal view returns (BridgePlan memory plan) {
        if (_grossAmountOut == 0) return plan;

        (uint256 gasAtGross, uint256 tokenAtGross) = _quoteBridgeStep(
            _bridge,
            _outToken,
            _destination,
            _recipient,
            _grossAmountOut
        );
        if (tokenAtGross <= _grossAmountOut) {
            plan.bridgeAmount = _grossAmountOut;
            plan.tokenCharge = tokenAtGross;
            plan.nativeGasFee = gasAtGross;
            return plan;
        }

        _searchAffordableBridgePlan(
            plan,
            _bridge,
            _outToken,
            _destination,
            _recipient,
            _grossAmountOut,
            gasAtGross,
            tokenAtGross
        );
    }

    function _searchAffordableBridgePlan(
        BridgePlan memory _plan,
        ITokenBridge _bridge,
        address _outToken,
        uint32 _destination,
        bytes32 _recipient,
        uint256 _grossAmountOut,
        uint256 _gasAtGross,
        uint256 _tokenAtGross
    ) internal view {
        uint256 cand = _scaleDownProbe(
            _grossAmountOut,
            _grossAmountOut,
            _tokenAtGross
        );
        for (uint256 i = 0; i <= MAX_FEE_SEARCH_STEPS; ++i) {
            uint256 probe = _selectProbeCandidate(
                i,
                cand,
                _grossAmountOut,
                _tokenAtGross
            );
            (uint256 gasFee, uint256 charge) = _quoteBridgeStep(
                _bridge,
                _outToken,
                _destination,
                _recipient,
                probe
            );
            if (charge <= _grossAmountOut) {
                _plan.bridgeAmount = probe;
                _plan.tokenCharge = charge;
                _plan.nativeGasFee = gasFee;
                return;
            }
            if (probe == 1) break;
            cand = _scaleDownProbe(probe, _grossAmountOut, charge);
        }
        _plan.tokenCharge = _tokenAtGross;
        _plan.nativeGasFee = _gasAtGross;
    }

    function _scaleDownProbe(
        uint256 _probe,
        uint256 _grossAmountOut,
        uint256 _charge
    ) internal pure returns (uint256) {
        if (_grossAmountOut <= type(uint128).max) {
            return (_probe * _grossAmountOut) / _charge;
        }
        return ((_probe >> 64) * (_grossAmountOut >> 64)) / (_charge >> 128);
    }

    function _selectProbeCandidate(
        uint256 _step,
        uint256 _cand,
        uint256 _grossAmountOut,
        uint256 _tokenAtGross
    ) internal pure returns (uint256) {
        if (_step < MAX_FEE_SEARCH_STEPS && _cand > 0) {
            return _cand;
        }
        return
            _tokenAtGross < 2 * _grossAmountOut
                ? 2 * _grossAmountOut - _tokenAtGross
                : 1;
    }

    function _quoteBridgeStep(
        ITokenBridge _bridge,
        address _outToken,
        uint32 _destination,
        bytes32 _recipient,
        uint256 _amount
    ) internal view returns (uint256 nativeGasFee, uint256 tokenCharge) {
        Quote[] memory quotes = _bridge.quoteTransferRemote(
            _destination,
            _recipient,
            _amount
        );
        return _splitQuoteAmounts(quotes, _outToken);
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

    function _isPlanOutputValid(
        BridgePlan memory _plan,
        uint256 _grossAmountOut,
        uint256 _minNonZeroAmount,
        uint256 _minAmountOut
    ) internal pure returns (bool) {
        if (_plan.tokenCharge > _grossAmountOut) return false;
        if (_plan.bridgeAmount < _minNonZeroAmount) return false;
        return _plan.bridgeAmount >= _minAmountOut;
    }

    function _validateBridgePlan(
        BridgePlan memory _plan,
        uint256 _grossAmountOut,
        uint256 _minNonZeroAmount,
        uint256 _minAmountOut,
        uint256 _totalAvailableGas
    ) internal pure {
        _validatePlanOutput(
            _plan,
            _grossAmountOut,
            _minNonZeroAmount,
            _minAmountOut
        );
        if (_totalAvailableGas < _plan.nativeGasFee) {
            revert InsufficientGasPayment(
                _totalAvailableGas,
                _plan.nativeGasFee
            );
        }
    }

    function _validatePlanOutput(
        BridgePlan memory _plan,
        uint256 _grossAmountOut,
        uint256 _minNonZeroAmount,
        uint256 _minAmountOut
    ) internal pure {
        if (_plan.tokenCharge > _grossAmountOut) {
            revert InsufficientBridgeOutput(_grossAmountOut, _plan.tokenCharge);
        }
        if (_plan.bridgeAmount < _minNonZeroAmount) {
            revert InsufficientBridgeOutput(
                _plan.bridgeAmount,
                _minNonZeroAmount
            );
        }
        if (_plan.bridgeAmount < _minAmountOut) {
            revert SlippageExceeded(_plan.bridgeAmount, _minAmountOut);
        }
    }

    function _minNonZeroBridgeAmount(
        address _warpRouter
    ) internal view returns (uint256) {
        uint256 num = _readUintGetter(
            _warpRouter,
            bytes4(keccak256("scaleNumerator()"))
        );
        uint256 den = _readUintGetter(
            _warpRouter,
            bytes4(keccak256("scaleDenominator()"))
        );
        if (num == 0 || den == 0) return 1;
        return (den - 1) / num + 1;
    }

    function _computePoolId(
        PoolKey calldata _key
    ) internal pure returns (bytes32) {
        return keccak256(abi.encode(_key));
    }

    function _readUintGetter(
        address _target,
        bytes4 _selector
    ) internal view returns (uint256 value) {
        (bool ok, bytes memory data) = _target.staticcall(
            abi.encodeWithSelector(_selector)
        );
        if (ok && data.length >= 32) {
            value = abi.decode(data, (uint256));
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

    /**
     * @dev Commits `_orderId`'s claimed output share and accrued LP fee shares against `_epoch`
     *      and `_epochFees`, advancing `remainingLiquidity`, `amountOutClaimed`, `fee0Remaining`,
     *      `fee1Remaining`, and `epochBonusInClaimed`.
     *      Rounding behavior: floor division in `_previewOrderShares` and `_previewOrderFees`
     *      rounds down on each non-final claim so earlier claimants may receive up to 1 wei less,
     *      while any rounding remainder stays in the unclaimed pool and is captured by later
     *      claimants (with the final claimant receiving all remaining output and fee dust).
     */
    function _commitEpochClaim(
        uint256 _orderId,
        LimitOrder storage _order,
        Epoch storage _epoch,
        uint256 _outShare
    ) internal {
        uint128 liq = _order.liquidity;
        uint128 remLiq = _epoch.remainingLiquidity;
        _claimOrderFees(
            _orderId,
            _order.epochId,
            liq,
            remLiq,
            _epoch.zeroForOne
        );
        _epoch.remainingLiquidity = remLiq - liq;
        _epoch.amountOutClaimed += _outShare;
    }

    /**
     * @dev Previews `_orderId`'s output share (`principalShare + outFeeShare`) and input-currency
     *      LP fee bonus share (`bonusInShare`).
     *      Rounding behavior: `(unclaimedPrincipal * _order.liquidity) / _epoch.remainingLiquidity`
     *      (exact without overflow since both factors are bounded by `uint128`) rounds down per
     *      claim; sub-unit truncation remainders remain in `amountOutTotal - amountOutClaimed`
     *      for subsequent claimants and are fully swept when `_order.liquidity == _epoch.remainingLiquidity`.
     */
    function _previewOrderShares(
        uint256 _orderId,
        LimitOrder storage _order,
        Epoch storage _epoch
    ) internal view returns (uint256 outShare, uint256 bonusInShare) {
        uint256 epochId = _order.epochId;
        uint128 liq = _order.liquidity;
        uint128 remLiq = _epoch.remainingLiquidity;
        (uint256 fee0Share, uint256 fee1Share) = _previewOrderFees(
            _orderId,
            epochId,
            liq,
            remLiq
        );
        (
            uint256 outFeeShare,
            uint256 inFeeShare,
            uint256 feeOutRem
        ) = _orientEpochFees(epochId, fee0Share, fee1Share, _epoch.zeroForOne);
        bonusInShare = inFeeShare;
        uint256 unclaimedPrincipal = (_epoch.amountOutTotal -
            _epoch.amountOutClaimed) - feeOutRem;
        outShare = (unclaimedPrincipal * liq) / remLiq + outFeeShare;
    }

    function _orientEpochFees(
        uint256 _epochId,
        uint256 _fee0Share,
        uint256 _fee1Share,
        bool _zeroForOne
    )
        internal
        view
        returns (uint256 outFeeShare, uint256 inFeeShare, uint256 feeOutRem)
    {
        EpochFeeState storage fs = _epochFees[_epochId];
        if (_zeroForOne) {
            return (_fee1Share, _fee0Share, fs.fee1Remaining);
        }
        return (_fee0Share, _fee1Share, fs.fee0Remaining);
    }

    /**
     * @dev Previews `_orderId`'s accrued LP swap fee shares in `currency0` and `currency1`.
     *      Rounding behavior: `_mulDownX128(accFeePerLiqX128 - checkpoint, _liquidity)`
     *      (`floor((deltaAcc * _liquidity) / 2^128)`) rounds down on non-final claims, leaving
     *      any truncation remainder in `fee0Remaining` / `fee1Remaining` (and
     *      `epochBonusInTotal - epochBonusInClaimed`) for later claimants; when
     *      `_liquidity == _remainingLiquidity` (final order in the epoch), all remaining
     *      unclaimed fee credit is returned so zero dust remains stranded.
     */
    function _previewOrderFees(
        uint256 _orderId,
        uint256 _epochId,
        uint128 _liquidity,
        uint128 _remainingLiquidity
    ) internal view returns (uint256 fee0Share, uint256 fee1Share) {
        EpochFeeState storage fs = _epochFees[_epochId];
        if (_liquidity == _remainingLiquidity) {
            return (fs.fee0Remaining, fs.fee1Remaining);
        }
        OrderFeeCheckpoint storage cp = _orderFeeCheckpoints[_orderId];
        fee0Share = _mulDownX128(
            fs.accFee0PerLiqX128 - cp.fee0PerLiqX128,
            _liquidity
        );
        fee1Share = _mulDownX128(
            fs.accFee1PerLiqX128 - cp.fee1PerLiqX128,
            _liquidity
        );
    }

    function _mulDownX128(
        uint256 _accDeltaX128,
        uint128 _liquidity
    ) internal pure returns (uint256) {
        uint256 hi = _accDeltaX128 >> 128;
        uint256 lo = uint128(_accDeltaX128);
        return hi * _liquidity + ((lo * _liquidity) >> 128);
    }

    function _claimOrderFees(
        uint256 _orderId,
        uint256 _epochId,
        uint128 _liquidity,
        uint128 _remainingLiquidity,
        bool _zeroForOne
    ) internal returns (uint256 fee0Share, uint256 fee1Share) {
        (fee0Share, fee1Share) = _previewOrderFees(
            _orderId,
            _epochId,
            _liquidity,
            _remainingLiquidity
        );
        EpochFeeState storage fs = _epochFees[_epochId];
        fs.fee0Remaining -= fee0Share;
        fs.fee1Remaining -= fee1Share;
        uint256 inShare = _zeroForOne ? fee0Share : fee1Share;
        if (inShare > 0) {
            epochBonusInClaimed[_epochId] += inShare;
        }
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
        IERC20(inToken).safeTransfer(_maker, _bonusAmount);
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

    function _deliverCurrencyToMaker(
        address _token,
        address _maker,
        uint256 _amount
    ) internal {
        if (_amount == 0) return;
        if (_token == address(0)) {
            _refundOrEscrowNative(_maker, _maker, _amount);
        } else {
            IERC20(_token).safeTransfer(_maker, _amount);
        }
    }

    function _refundOrEscrowNative(
        address _maker,
        address _recipient,
        uint256 _amount
    ) internal returns (uint256 paidAmount) {
        if (_amount == 0) return 0;
        (bool ok, ) = _recipient.call{gas: SAFE_REFUND_GAS, value: _amount}("");
        if (ok) {
            return _amount;
        }
        claimableNative[_maker] += _amount;
        emit NativeRefundEscrowed(_maker, _recipient, _amount);
        return 0;
    }

    function _sendNative(address payable _to, uint256 _amount) internal {
        (bool ok, ) = _to.call{value: _amount}("");
        if (!ok) revert NativeTransferFailed();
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
        return keccak256(abi.encodePacked(_poolId, _tickLower, _zeroForOne));
    }

    function _poolSideKey(
        bytes32 _poolId,
        bool _zeroForOne
    ) internal pure returns (bytes32) {
        return keccak256(abi.encodePacked(_poolId, _zeroForOne));
    }

    receive() external payable {}
}
