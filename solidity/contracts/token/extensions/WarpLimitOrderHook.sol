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
 *      - Remote scale safety: `TokenRouter` exposes only the local `scaleNumerator` and
 *        `scaleDenominator`. Approved Warp Routes MUST NOT round a 1-unit outbound message
 *        down to `0` on the remote router unless the owner first configures a matching
 *        floor via `setMinBridgeAmount(warpRouter, destinationDomain, minBridgeAmount)`.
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
    uint160 internal constant ALL_HOOK_MASK = uint160((1 << 14) - 1);
    uint256 internal constant SAFE_REFUND_GAS = 50_000;
    uint256 internal constant MAX_FEE_SEARCH_STEPS = 8;
    uint8 internal constant ACTION_PLACE = 1;
    uint8 internal constant ACTION_CANCEL = 2;
    uint8 internal constant ACTION_REDEEM = 3;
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

    struct EpochMeta {
        PoolKey key;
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

    /// @dev Domain-tagged uint256 state (0x01: active side epoch count, 0x02: minBridgeAmount).
    mapping(bytes32 taggedKey => uint256 value) internal _configWords;

    /// @notice Epoch accounting by epoch ID.
    mapping(uint256 epochId => Epoch epoch) public epochs;

    /// @dev PoolKey and cumulative LP fee accounting per epoch ID.
    mapping(uint256 epochId => EpochMeta meta) internal _epochMeta;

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
    event MinBridgeAmountSet(
        address indexed warpRouter,
        uint32 indexed destinationDomain,
        uint256 minBridgeAmount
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
    error InvalidHookAddress(address hook);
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
    error InvalidBridgeQuote();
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
        _validateHookAddress();
        poolManager = _poolManager;
        _transferOwnership(_initialOwner);
    }

    // ============ Admin Functions ============

    /**
     * @notice Configures whether `warpRouter` is an approved Hyperlane `ITokenBridge` for `outputToken`.
     * @dev If a remote `TokenRouter` on any destination domain downscales inbound message units
     *      such that a 1-unit outbound message would round to `0` remotely, the owner MUST also
     *      configure `setMinBridgeAmount(_warpRouter, destinationDomain, minBridgeAmount)` before
     *      enabling the router. Likewise, before replacing an enrolled remote router on an active
     *      route with one requiring a higher minimum, the owner MUST either disable fulfillment via
     *      `setAllowedWarpRouter(_outputToken, _warpRouter, false)` or raise `setMinBridgeAmount`
     *      first, and re-enable fulfillment only after the new minimum is active.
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

    /**
     * @notice Configures an explicit minimum local bridge amount for `(_warpRouter, _destinationDomain)`
     *         so fulfillment never dispatches a transfer that rounds down to zero on the remote router.
     * @dev When replacing a remote router with one requiring a higher local minimum, raise this floor
     *      (or temporarily disable `_warpRouter`) before updating the remote router enrollment, and
     *      re-enable `_warpRouter` only after the raised minimum is in place.
     * @param _warpRouter Hyperlane Warp Route contract address.
     * @param _destinationDomain Hyperlane destination domain ID.
     * @param _minBridgeAmount Minimum local token amount required (`0` defers to local scale floor).
     */
    function setMinBridgeAmount(
        address _warpRouter,
        uint32 _destinationDomain,
        uint256 _minBridgeAmount
    ) external onlyOwner {
        if (_warpRouter == address(0)) revert InvalidOrderParameters();
        _configWords[
            _routeKey(_warpRouter, _destinationDomain)
        ] = _minBridgeAmount;
        emit MinBridgeAmountSet(
            _warpRouter,
            _destinationDomain,
            _minBridgeAmount
        );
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
            _params.liquidity,
            0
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
                _epochMeta[epochId].key.tickSpacing,
                epoch.zeroForOne
            );
        }

        (amount0Returned, amount1Returned) = _unlockPoolManager(
            ACTION_CANCEL,
            maker,
            _orderId,
            preCancelLiq,
            0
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

        address outRecipient = outToken == address(0) ? address(this) : maker;
        _redeemOrderClaims(_orderId, outRecipient, amountOut, bonusInShare);
        if (outToken == address(0)) {
            _refundOrEscrowNative(maker, maker, amountOut);
        }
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
        _refundOrEscrowNative(msg.sender, msg.sender, callerLeftover);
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

        _refundOrEscrowNative(msg.sender, msg.sender, remainingCallerValue);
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
        assembly ("memory-safe") {
            let ptr := mload(0x40)
            calldatacopy(ptr, calldatasize(), 0x1c0)
            mstore(add(ptr, 0x20), 1)
            mstore(add(ptr, 0xe0), 1)
            return(ptr, 0x1c0)
        }
    }

    /**
     * @notice Returns the effective minimum non-zero local bridge amount required for
     *         `(_warpRouter, _destinationDomain)`.
     */
    function minBridgeAmount(
        address _warpRouter,
        uint32 _destinationDomain
    ) external view returns (uint256) {
        return _minNonZeroBridgeAmount(_warpRouter, _destinationDomain);
    }

    /**
     * @notice Returns the `PoolKey` associated with an epoch.
     */
    function getEpochPoolKey(
        uint256 _epochId
    ) external view returns (PoolKey memory) {
        return _epochMeta[_epochId].key;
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

        uint256 minNonZero = _minNonZeroBridgeAmount(
            order.warpRouter,
            order.destinationDomain
        );
        BridgePlan memory plan = _planBridgeTransfer(
            ITokenBridge(order.warpRouter),
            outToken,
            order.destinationDomain,
            order.recipient,
            grossAmountOut,
            _maxUint(minNonZero, order.minAmountOut)
        );
        bridgeAmount = plan.bridgeAmount;
        nativeGasRequired = plan.nativeGasFee;
        nativeGasTopUpRequired = nativeGasRequired > order.gasDeposit
            ? nativeGasRequired - order.gasDeposit
            : 0;
        ready = _isPlanOutputValid(
            plan,
            grossAmountOut,
            minNonZero,
            order.minAmountOut
        );
    }

    // ============ Uniswap v4 Callbacks ============

    /// @inheritdoc IUnlockCallback
    function unlockCallback(
        bytes calldata _data
    ) external override onlyPoolManager returns (bytes memory) {
        if ((_lockFlags & LOCK_UNLOCK) == 0) revert UnauthorizedPoolManager();
        if (_data.length != 128) revert InvalidOrderParameters();

        uint256 header;
        uint256 id;
        uint256 a0;
        uint256 a1;
        assembly ("memory-safe") {
            header := calldataload(_data.offset)
            id := calldataload(add(_data.offset, 0x20))
            a0 := calldataload(add(_data.offset, 0x40))
            a1 := calldataload(add(_data.offset, 0x60))
        }
        (uint256 r0, uint256 r1) = _dispatchUnlockAction(
            uint8(header >> 160),
            address(uint160(header)),
            id,
            a0,
            a1
        );
        return abi.encode(r0, r1);
    }

    function _dispatchUnlockAction(
        uint8 _action,
        address _actor,
        uint256 _id,
        uint256 _a0,
        uint256 _a1
    ) internal returns (uint256 r0, uint256 r1) {
        if (_action == ACTION_PLACE) {
            return (_handlePlaceCallback(_actor, _id, uint128(_a0)), 0);
        }
        if (_action == ACTION_CANCEL) {
            return _handleCancelCallback(_actor, _id, uint128(_a0));
        }
        if (_action == ACTION_REDEEM) {
            _handleRedeemCallback(_actor, _id, _a0, _a1);
            return (0, 0);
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
        address _actor,
        uint256 _id,
        uint256 _a0,
        uint256 _a1
    ) internal returns (uint256 res0, uint256 res1) {
        _lockFlags |= LOCK_UNLOCK;
        address pm = address(poolManager);
        bytes4 sel = IPoolManager.unlock.selector;
        uint256 header = (uint256(_action) << 160) | uint256(uint160(_actor));
        assembly ("memory-safe") {
            let ptr := mload(0x40)
            mstore(ptr, sel)
            mstore(add(ptr, 0x04), 0x20)
            mstore(add(ptr, 0x24), 0x80)
            mstore(add(ptr, 0x44), header)
            mstore(add(ptr, 0x64), _id)
            mstore(add(ptr, 0x84), _a0)
            mstore(add(ptr, 0xa4), _a1)
            if iszero(call(gas(), pm, 0, ptr, 0xc4, 0x00, 0x00)) {
                returndatacopy(ptr, 0x00, returndatasize())
                revert(ptr, returndatasize())
            }
            if gt(returndatasize(), 0x7f) {
                returndatacopy(0x00, 0x40, 0x40)
                res0 := mload(0x00)
                res1 := mload(0x20)
            }
        }
        _lockFlags &= ~LOCK_UNLOCK;
    }

    function _redeemOrderClaims(
        uint256 _orderId,
        address _outRecipient,
        uint256 _outAmount,
        uint256 _inAmount
    ) internal {
        if ((_outAmount | _inAmount) == 0) return;
        _unlockPoolManager(
            ACTION_REDEEM,
            _outRecipient,
            _orderId,
            _outAmount,
            _inAmount
        );
    }

    function _handleRedeemCallback(
        address _outRecipient,
        uint256 _orderId,
        uint256 _outAmount,
        uint256 _inAmount
    ) internal {
        LimitOrder storage order = orders[_orderId];
        uint256 epochId = order.epochId;
        bool zeroForOne = epochs[epochId].zeroForOne;
        PoolKey storage key = _epochMeta[epochId].key;
        _burnAndTake(
            zeroForOne ? key.currency1 : key.currency0,
            _outRecipient,
            _outAmount
        );
        _burnAndTake(
            zeroForOne ? key.currency0 : key.currency1,
            order.maker,
            _inAmount
        );
    }

    function _burnAndTake(
        Currency _currency,
        address _recipient,
        uint256 _amount
    ) internal {
        if (_amount == 0) return;
        _burnPoolClaim(_currency, _amount);
        _takePoolCurrency(_currency, _recipient, _amount);
    }

    function _modifyEpochLiquidity(
        PoolKey storage _key,
        int24 _tickLower,
        int256 _liquidityDelta,
        uint256 _epochId
    ) internal returns (BalanceDelta delta, BalanceDelta feesAccrued) {
        PoolKey memory mKey = _key;
        int24 tickUpper = _tickLower + mKey.tickSpacing;
        address pm = address(poolManager);
        bytes4 sel = IPoolManager.modifyLiquidity.selector;
        assembly ("memory-safe") {
            let ptr := mload(0x40)
            mstore(ptr, sel)
            mstore(add(ptr, 0x04), mload(mKey))
            mstore(add(ptr, 0x24), mload(add(mKey, 0x20)))
            mstore(add(ptr, 0x44), mload(add(mKey, 0x40)))
            mstore(add(ptr, 0x64), mload(add(mKey, 0x60)))
            mstore(add(ptr, 0x84), mload(add(mKey, 0x80)))
            mstore(add(ptr, 0xa4), signextend(2, _tickLower))
            mstore(add(ptr, 0xc4), signextend(2, tickUpper))
            mstore(add(ptr, 0xe4), _liquidityDelta)
            mstore(add(ptr, 0x104), _epochId)
            mstore(add(ptr, 0x124), 0x140)
            mstore(add(ptr, 0x144), 0)
            if iszero(call(gas(), pm, 0, ptr, 0x164, 0x00, 0x40)) {
                returndatacopy(ptr, 0x00, returndatasize())
                revert(ptr, returndatasize())
            }
            delta := mload(0x00)
            feesAccrued := mload(0x20)
        }
    }

    function _handlePlaceCallback(
        address _maker,
        uint256 _epochId,
        uint128 _liquidity
    ) internal returns (uint256 amountIn) {
        PoolKey storage key = _epochMeta[_epochId].key;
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
        _callPoolManager(
            IPoolManager.sync.selector,
            uint256(uint160(Currency.unwrap(inCurrency))),
            0,
            0,
            0x24
        );
        IERC20(Currency.unwrap(inCurrency)).safeTransferFrom(
            _maker,
            address(poolManager),
            amountIn
        );
        _callPoolManager(IPoolManager.settle.selector, 0, 0, 0, 0x04);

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
        PoolKey storage key = _epochMeta[epochId].key;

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
        if (_feeShare > 0) {
            _burnPoolClaim(_currency, _feeShare);
        }
        uint256 total = _principalAmount + _feeShare;
        if (total == 0) return;

        address token = Currency.unwrap(_currency);
        if (token == address(0)) {
            _takePoolCurrency(_currency, address(this), total);
            _refundOrEscrowNative(_maker, _maker, total);
        } else {
            _takePoolCurrency(_currency, _maker, total);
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
        EpochMeta storage fs = _epochMeta[_epochId];
        if (_fee0 > 0) {
            _mintPoolClaim(_key.currency0, _fee0);
            fs.accFee0PerLiqX128 += (_fee0 << 128) / _activeLiquidity;
            fs.fee0Remaining += _fee0;
        }
        if (_fee1 > 0) {
            _mintPoolClaim(_key.currency1, _fee1);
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
        EpochMeta storage fs = _epochMeta[_epochId];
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
        _epochMeta[epochId].key = _key;
        Epoch storage ep = epochs[epochId];
        ep.poolId = _poolId;
        ep.tickLower = _tickLower;
        ep.zeroForOne = _zeroForOne;

        int24 comp;
        unchecked {
            comp = _tickLower / _key.tickSpacing;
        }
        (int16 wordPos, uint8 bitPos) = _bitmapCoords(comp);
        bytes32 sideKey = _poolSideKey(_poolId, _zeroForOne);
        ++_configWords[sideKey];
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
        int24 comp;
        unchecked {
            comp = _tickLower / _tickSpacing;
        }
        (int16 wordPos, uint8 bitPos) = _bitmapCoords(comp);
        bytes32 sideKey = _poolSideKey(_poolId, _zeroForOne);
        --_configWords[sideKey];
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
        bytes32 sideKey = _poolSideKey(_poolId, _upward);
        if (_configWords[sideKey] == 0) return;

        int24 step = _upward ? int24(1) : int24(-1);
        int24 comp = _floorCompressed(_prevTick, _spacing);
        int24 limitComp = _floorCompressed(_currentTick, _spacing) - step;
        _scanSideBitmap(
            _poolId,
            sideKey,
            _spacing,
            comp,
            limitComp,
            step,
            _upward
        );
    }

    function _scanSideBitmap(
        bytes32 _poolId,
        bytes32 _sideKey,
        int24 _spacing,
        int24 _comp,
        int24 _limitComp,
        int24 _step,
        bool _upward
    ) internal {
        while (_withinCompressedBound(_comp, _limitComp, _upward)) {
            (int16 wordPos, uint8 bitPos) = _bitmapCoords(_comp);
            uint256 word = epochTickBitmap[_sideKey][wordPos];
            if (word == 0) {
                _comp = _skipEmptyWord(wordPos, _upward);
            } else {
                if (LibBit.isBitSet(word, bitPos)) {
                    _fillEpochAtCompressed(_poolId, _spacing, _comp, _upward);
                }
                _comp += _step;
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
        PoolKey storage key = _epochMeta[epochId].key;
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
            _mintPoolClaim(
                _zeroForOne ? _key.currency1 : _key.currency0,
                principalOut
            );
        }

        EpochMeta storage fs = _epochMeta[_epochId];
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

        _redeemOrderClaims(
            _orderId,
            address(this),
            grossAmountOut,
            bonusInShare
        );
        messageId = _executeBridgeTransfer(
            order,
            outToken,
            grossAmountOut,
            plan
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
        uint256 minNonZero = _minNonZeroBridgeAmount(
            _order.warpRouter,
            _order.destinationDomain
        );
        plan = _planBridgeTransfer(
            ITokenBridge(_order.warpRouter),
            _outToken,
            _order.destinationDomain,
            _order.recipient,
            grossAmountOut,
            _maxUint(minNonZero, _order.minAmountOut)
        );
        _validateBridgePlan(
            plan,
            grossAmountOut,
            minNonZero,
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
        uint256 msgVal = _plan.nativeGasFee;

        if (_outToken == address(0)) {
            msgVal += _plan.tokenCharge;
        } else {
            _setBridgeApproval(_outToken, _order.warpRouter, _plan.tokenCharge);
        }
        messageId = bridge.transferRemote{value: msgVal}(
            _order.destinationDomain,
            _order.recipient,
            _plan.bridgeAmount
        );
        if (_outToken != address(0)) {
            _setBridgeApproval(_outToken, _order.warpRouter, 0);
        }
        _deliverCurrencyToMaker(_outToken, _order.maker, residualToken);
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
        uint256 _grossAmountOut,
        uint256 _minRequiredOut
    ) internal view returns (BridgePlan memory plan) {
        uint256 probe = _grossAmountOut;
        uint256 step;
        while (probe != 0) {
            (bool valid, uint256 gasFee, uint256 charge) = _quoteBridgeStep(
                _bridge,
                _outToken,
                _destination,
                _recipient,
                probe
            );
            if (!valid) {
                plan.tokenCharge = type(uint256).max;
                return plan;
            }
            if (charge <= _grossAmountOut) {
                return BridgePlan(probe, charge, gasFee);
            }
            probe = _stepUnmetProbe(
                plan,
                step++,
                probe,
                _grossAmountOut,
                _minRequiredOut,
                gasFee,
                charge
            );
        }
    }

    function _stepUnmetProbe(
        BridgePlan memory _plan,
        uint256 _step,
        uint256 _probe,
        uint256 _grossAmountOut,
        uint256 _minRequiredOut,
        uint256 _gasFee,
        uint256 _charge
    ) internal pure returns (uint256) {
        if (_step == 0) {
            _plan.tokenCharge = _charge;
            _plan.nativeGasFee = _gasFee;
            if (_grossAmountOut <= _minRequiredOut) return 0;
        } else if (_probe == _minRequiredOut) {
            return 0;
        }
        return
            _selectProbeCandidate(
                _step,
                _nextScaledCandidate(_probe, _grossAmountOut, _charge),
                _grossAmountOut,
                _minRequiredOut,
                _plan.tokenCharge
            );
    }

    function _nextScaledCandidate(
        uint256 _probe,
        uint256 _grossAmountOut,
        uint256 _charge
    ) internal pure returns (uint256) {
        uint256 scaled = _scaleDownProbe(_probe, _grossAmountOut, _charge);
        return scaled < _probe ? scaled : _probe - 1;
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
        uint256 _minRequiredOut,
        uint256 _tokenAtGross
    ) internal pure returns (uint256) {
        if (_step < MAX_FEE_SEARCH_STEPS) {
            return _maxUint(_cand, _minRequiredOut);
        }
        if (_step == MAX_FEE_SEARCH_STEPS) {
            return
                _maxUint(
                    _flatExcessProbe(_grossAmountOut, _tokenAtGross),
                    _minRequiredOut
                );
        }
        return _minRequiredOut;
    }

    function _flatExcessProbe(
        uint256 _grossAmountOut,
        uint256 _tokenAtGross
    ) internal pure returns (uint256) {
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
    )
        internal
        view
        returns (bool valid, uint256 nativeGasFee, uint256 tokenCharge)
    {
        Quote[] memory quotes = _bridge.quoteTransferRemote(
            _destination,
            _recipient,
            _amount
        );
        if (_outToken != address(0)) {
            return (
                true,
                quotes.extract(address(0)),
                quotes.extract(_outToken)
            );
        }
        return
            _classifyNativeQuotes(
                address(_bridge),
                _destination,
                _amount,
                quotes
            );
    }

    function _classifyNativeQuotes(
        address _bridge,
        uint32 _destination,
        uint256 _amount,
        Quote[] memory _quotes
    )
        internal
        view
        returns (bool valid, uint256 nativeGasFee, uint256 tokenCharge)
    {
        uint256 totalNative = _quotes.extract(address(0));
        if (_hasNonNativeQuote(_quotes) || totalNative < _amount) {
            return (false, 0, 0);
        }
        return
            _resolveNativeGasSplit(_bridge, _destination, _amount, totalNative);
    }

    function _hasNonNativeQuote(
        Quote[] memory _quotes
    ) internal pure returns (bool) {
        uint256 len = _quotes.length;
        for (uint256 i = 0; i < len; ++i) {
            if (_quotes[i].token != address(0) && _quotes[i].amount != 0) {
                return true;
            }
        }
        return false;
    }

    function _resolveNativeGasSplit(
        address _bridge,
        uint32 _destination,
        uint256 _amount,
        uint256 _totalNative
    )
        internal
        view
        returns (bool valid, uint256 nativeGasFee, uint256 tokenCharge)
    {
        (bool hasGas, uint256 routerGas) = _tryReadGasQuote(
            _bridge,
            _destination
        );
        if (!hasGas) {
            return (_totalNative == _amount, 0, _amount);
        }
        if (_totalNative < _amount + routerGas) {
            return (false, 0, 0);
        }
        return (true, routerGas, _totalNative - routerGas);
    }

    function _tryReadGasQuote(
        address _bridge,
        uint32 _destination
    ) internal view returns (bool ok, uint256 gasPayment) {
        return
            _staticcallUint(
                _bridge,
                bytes4(keccak256("quoteGasPayment(uint32)")),
                _destination,
                0x24
            );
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
        if (_plan.tokenCharge == type(uint256).max) revert InvalidBridgeQuote();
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
        address _warpRouter,
        uint32 _destinationDomain
    ) internal view returns (uint256) {
        return
            _maxUint(
                _minLocalBridgeAmount(_warpRouter),
                _configWords[_routeKey(_warpRouter, _destinationDomain)]
            );
    }

    function _minLocalBridgeAmount(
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
    ) internal pure returns (bytes32 poolId) {
        assembly ("memory-safe") {
            let ptr := mload(0x40)
            calldatacopy(ptr, _key, 0xa0)
            poolId := keccak256(ptr, 0xa0)
        }
    }

    function _takePoolCurrency(
        Currency _currency,
        address _to,
        uint256 _amount
    ) internal {
        _callPoolManager(
            IPoolManager.take.selector,
            uint256(uint160(Currency.unwrap(_currency))),
            uint256(uint160(_to)),
            _amount,
            0x64
        );
    }

    function _mintPoolClaim(Currency _currency, uint256 _amount) internal {
        _callPoolManager(
            IPoolManager.mint.selector,
            uint256(uint160(address(this))),
            uint256(uint160(Currency.unwrap(_currency))),
            _amount,
            0x64
        );
    }

    function _burnPoolClaim(Currency _currency, uint256 _amount) internal {
        _callPoolManager(
            IPoolManager.burn.selector,
            uint256(uint160(address(this))),
            uint256(uint160(Currency.unwrap(_currency))),
            _amount,
            0x64
        );
    }

    function _callPoolManager(
        bytes4 _sel,
        uint256 _w0,
        uint256 _w1,
        uint256 _w2,
        uint256 _len
    ) internal {
        address pm = address(poolManager);
        assembly ("memory-safe") {
            let ptr := mload(0x40)
            mstore(ptr, _sel)
            mstore(add(ptr, 0x04), _w0)
            mstore(add(ptr, 0x24), _w1)
            mstore(add(ptr, 0x44), _w2)
            if iszero(call(gas(), pm, 0, ptr, _len, 0x00, 0x00)) {
                returndatacopy(ptr, 0x00, returndatasize())
                revert(ptr, returndatasize())
            }
        }
    }

    function _readUintGetter(
        address _target,
        bytes4 _selector
    ) internal view returns (uint256 value) {
        (, value) = _staticcallUint(_target, _selector, 0, 0x04);
    }

    function _staticcallUint(
        address _target,
        bytes4 _selector,
        uint256 _arg,
        uint256 _inSize
    ) internal view returns (bool ok, uint256 value) {
        assembly ("memory-safe") {
            mstore(0x00, _selector)
            mstore(0x04, _arg)
            let callOk := staticcall(gas(), _target, 0x00, _inSize, 0x00, 0x20)
            if and(callOk, gt(returndatasize(), 0x1f)) {
                ok := 1
                value := mload(0x00)
            }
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
        EpochMeta storage fs = _epochMeta[_epochId];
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
        EpochMeta storage fs = _epochMeta[_epochId];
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
        EpochMeta storage fs = _epochMeta[_epochId];
        fs.fee0Remaining -= fee0Share;
        fs.fee1Remaining -= fee1Share;
        uint256 inShare = _zeroForOne ? fee0Share : fee1Share;
        if (inShare > 0) {
            epochBonusInClaimed[_epochId] += inShare;
        }
    }

    // ============ Internal: Low-Level Helpers ============

    function _readPoolTick(bytes32 _poolId) internal view returns (int24) {
        bytes32 slotConst = POOLS_SLOT;
        bytes32 stateSlot;
        assembly ("memory-safe") {
            mstore(0x00, _poolId)
            mstore(0x20, slotConst)
            stateSlot := keccak256(0x00, 0x40)
        }
        (, uint256 packed) = _staticcallUint(
            address(poolManager),
            IPoolManager.extsload.selector,
            uint256(stateSlot),
            0x24
        );
        return int24(uint24(packed >> 160));
    }

    function _resolveOutputToken(
        uint256 _epochId,
        bool _zeroForOne
    ) internal view returns (address) {
        PoolKey storage key = _epochMeta[_epochId].key;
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
        unchecked {
            compressed = _tick / _spacing;
            if (_tick < 0 && _tick % _spacing != 0) {
                compressed -= 1;
            }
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

    function _routeKey(
        address _warpRouter,
        uint32 _destinationDomain
    ) internal pure returns (bytes32) {
        return
            keccak256(
                abi.encodePacked(uint8(2), _warpRouter, _destinationDomain)
            );
    }

    function _maxUint(uint256 _a, uint256 _b) internal pure returns (uint256) {
        return _a > _b ? _a : _b;
    }

    function _hookPermissions()
        internal
        pure
        returns (HookPermissions memory perms)
    {
        perms.afterInitialize = true;
        perms.afterSwap = true;
    }

    function _validateHookAddress() private view {
        uint160 actual = uint160(address(this)) & ALL_HOOK_MASK;
        if (actual != _permissionsMask(_hookPermissions())) {
            revert InvalidHookAddress(address(this));
        }
    }

    function _permissionsMask(
        HookPermissions memory _p
    ) private pure returns (uint160) {
        return
            _bit(_p.beforeInitialize, 13) |
            _bit(_p.afterInitialize, 12) |
            _bit(_p.beforeAddLiquidity, 11) |
            _bit(_p.afterAddLiquidity, 10) |
            _bit(_p.beforeRemoveLiquidity, 9) |
            _bit(_p.afterRemoveLiquidity, 8) |
            _bit(_p.beforeSwap, 7) |
            _bit(_p.afterSwap, 6) |
            _bit(_p.beforeDonate, 5) |
            _bit(_p.afterDonate, 4) |
            _bit(_p.beforeSwapReturnDelta, 3) |
            _bit(_p.afterSwapReturnDelta, 2) |
            _bit(_p.afterAddLiquidityReturnDelta, 1) |
            _bit(_p.afterRemoveLiquidityReturnDelta, 0);
    }

    function _bit(bool _enabled, uint8 _shift) private pure returns (uint160) {
        return _enabled ? (uint160(1) << _shift) : 0;
    }

    receive() external payable {}
}
