// SPDX-License-Identifier: MIT OR Apache-2.0
pragma solidity >=0.8.24;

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

/**
 * @notice Spread and incentive parameters for a self-balancing native Warp Route.
 * @param basePenaltyBps Minimum marginal penalty (in bps) charged when moving collateral away from target.
 * @param maxPenaltyBps Maximum marginal penalty (in bps) reached at >= 100% deviation from target.
 * @param baseBonusBps Minimum marginal bonus (in bps) paid when moving collateral toward target.
 * @param maxBonusBps Maximum marginal bonus (in bps) reached at >= 100% deviation from target.
 * @param lpFeeShareBps Share of net collected penalties (in bps, out of 10,000) credited to LPs.
 * @param destinationSpreadEnabled Whether inbound destination redemptions also apply imbalance spreads/rebates.
 */
struct SpreadConfig {
    uint16 basePenaltyBps;
    uint16 maxPenaltyBps;
    uint16 baseBonusBps;
    uint16 maxBonusBps;
    uint16 lpFeeShareBps;
    bool destinationSpreadEnabled;
}

/**
 * @notice Preview quote for an outbound or inbound self-balancing transfer.
 * @param inputAmount Local input amount before self-balancing adjustment.
 * @param outputAmount Net local amount after penalty deduction or funded bonus credit.
 * @param messageAmount Scaled Hyperlane `TokenMessage` amount.
 * @param penalty Net spread penalty charged on this leg (in local wei).
 * @param bonus Net funded rebate credited on this leg from `incentiveReserve` (in local wei).
 */
struct TransferQuote {
    uint256 inputAmount;
    uint256 outputAmount;
    uint256 messageAmount;
    uint256 penalty;
    uint256 bonus;
}

/**
 * @title ISelfBalancingNativeRouter
 * @notice Interface for a fee-charging, arbitrage-incentivized self-balancing native token Warp Route.
 */
interface ISelfBalancingNativeRouter {
    // ============ Events ============

    event TargetCollateralSet(uint256 targetCollateral);
    event UseLpAssetsAsTargetSet(bool enabled);
    event SpreadConfigSet(
        uint16 basePenaltyBps,
        uint16 maxPenaltyBps,
        uint16 baseBonusBps,
        uint16 maxBonusBps,
        uint16 lpFeeShareBps,
        bool destinationSpreadEnabled
    );
    event LpDeposited(
        address indexed sender,
        address indexed receiver,
        uint256 assets,
        uint256 shares
    );
    event LpWithdrawn(
        address indexed owner,
        address indexed receiver,
        uint256 assets,
        uint256 shares
    );
    event LpFeeAccrued(uint256 amount, uint256 newTotalAssets);
    event IncentiveReserveFunded(
        address indexed sender,
        uint256 amount,
        uint256 newReserve
    );
    event IncentiveReserveWithdrawn(
        address indexed recipient,
        uint256 amount,
        uint256 newReserve
    );
    event OutboundSelfBalanceSettled(
        uint32 indexed destination,
        bytes32 indexed recipient,
        uint256 amountIn,
        uint256 netLocalAmount,
        uint256 penalty,
        uint256 bonus
    );
    event InboundSelfBalanceSettled(
        uint32 indexed origin,
        bytes32 indexed recipient,
        uint256 grossLocalAmount,
        uint256 recipientAmount,
        uint256 penalty,
        uint256 bonus
    );

    // ============ Errors ============

    error InvalidSpreadConfig();
    error BonusExceedsPenalty();
    error SlippageExceeded(uint256 actualAmount, uint256 minExpectedAmount);
    error ZeroNetTransferAmount();
    error InsufficientActiveCollateral(uint256 required, uint256 available);
    error ZeroDepositAmount();
    error InsufficientLpWithdraw(uint256 requested, uint256 maxAvailable);
    error InvalidRecipient();
    error InsufficientIncentiveReserve(uint256 requested, uint256 available);

    // ============ Views ============

    function targetCollateral() external view returns (uint256);

    function useLpAssetsAsTarget() external view returns (bool);

    function effectiveTargetCollateral() external view returns (uint256);

    function activeCollateral() external view returns (uint256);

    function collateralImbalance() external view returns (int256);

    function incentiveReserve() external view returns (uint256);

    function totalAssets() external view returns (uint256);

    function totalShares() external view returns (uint256);

    function sharesOf(address _owner) external view returns (uint256);

    function maxWithdraw(address _owner) external view returns (uint256);

    function spreadConfig() external view returns (SpreadConfig memory);

    function quoteOutboundTransfer(
        uint256 _amount
    ) external view returns (TransferQuote memory);

    function quoteInboundTransfer(
        uint256 _messageAmount
    ) external view returns (TransferQuote memory);

    // ============ Mutative ============

    function deposit(
        address _receiver
    ) external payable returns (uint256 shares);

    function withdraw(
        uint256 _assets,
        address _receiver
    ) external returns (uint256 shares);

    function transferRemoteWithMinOut(
        uint32 _destination,
        bytes32 _recipient,
        uint256 _amount,
        uint256 _minOutboundAmount
    ) external payable returns (bytes32 messageId);

    function fundIncentiveReserve() external payable;

    function withdrawIncentiveReserve(
        address _recipient,
        uint256 _amount
    ) external;

    function setTargetCollateral(uint256 _targetCollateral) external;

    function setUseLpAssetsAsTarget(bool _enabled) external;

    function setSpreadConfig(SpreadConfig calldata _config) external;
}
