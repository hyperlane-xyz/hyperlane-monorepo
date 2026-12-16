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

// ============ Internal Imports ============
import {ISelfBalancingNativeRouter, SpreadConfig, TransferQuote} from "../interfaces/ISelfBalancingNativeRouter.sol";
import {MovableCollateralRouter} from "../libs/MovableCollateralRouter.sol";
import {NativeCollateral} from "../libs/TokenCollateral.sol";
import {TokenMessage} from "../libs/TokenMessage.sol";
import {TokenRouter} from "../libs/TokenRouter.sol";
import {ReentrancyGuardTransient} from "../../libs/ReentrancyGuardTransient.sol";
import {TransientStorage} from "../../libs/TransientStorage.sol";
import {TypeCasts} from "../../libs/TypeCasts.sol";

// ============ External Imports ============
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";

/**
 * @title HypNativeSelfBalancing
 * @author Abacus Works
 * @notice Self-balancing native token Warp Route that charges configurable (flat or
 *         imbalance-scaled) spreads when transfers push collateral away from `targetCollateral`
 *         and pays reserve-backed rebates to arbitrageurs whose transfers restore balance.
 * @dev Extends `MovableCollateralRouter` so keeper rebalancing remains supported alongside
 *      permissionless arbitrageur self-balancing, LP collateral liquidity shares, and
 *      isolated incentive reserves.
 */
contract HypNativeSelfBalancing is
    MovableCollateralRouter,
    ReentrancyGuardTransient,
    ISelfBalancingNativeRouter
{
    using TypeCasts for bytes32;
    using TokenMessage for bytes;
    using TransientStorage for bytes32;

    // ============ Constants ============

    uint256 internal constant BPS_DENOMINATOR = 10_000;
    uint16 internal constant MAX_SPREAD_BPS = 5_000;

    /// @dev Dedicated unstructured storage slot for upgrade-safe state isolation.
    bytes32 private constant SELF_BALANCING_STORAGE_SLOT =
        keccak256("hyperlane.token.HypNativeSelfBalancing.storage");

    /// @dev Transient slot holding `netLocalAmount + 1` during `_transferRemote`.
    bytes32 private constant TRANSIENT_NET_OUTBOUND_SLOT =
        keccak256("hyperlane.token.HypNativeSelfBalancing.netOutbound");

    struct SelfBalancingStorage {
        uint256 targetCollateral;
        uint256 incentiveReserve;
        uint256 lpAssets;
        uint256 totalLpShares;
        mapping(address owner => uint256 shares) lpShares;
        SpreadConfig spreadConfig;
        bool useLpAssetsAsTarget;
    }

    // ============ Constructor & Initializers ============

    constructor(
        uint256 _scaleNumerator,
        uint256 _scaleDenominator,
        address _mailbox
    ) TokenRouter(_scaleNumerator, _scaleDenominator, _mailbox) {}

    /**
     * @notice Standard 3-argument initializer for parity with `HypNative`.
     */
    function initialize(
        address _hook,
        address _interchainSecurityModule,
        address _owner
    ) public initializer {
        _MailboxClient_initialize(_hook, _interchainSecurityModule, _owner);
    }

    /**
     * @notice Initializes the router alongside self-balancing target and spread parameters.
     */
    function initialize(
        address _hook,
        address _interchainSecurityModule,
        address _owner,
        uint256 _targetCollateral,
        SpreadConfig calldata _spreadConfig
    ) external {
        this.initialize(_hook, _interchainSecurityModule, _owner);
        _setTargetCollateral(_targetCollateral);
        _setSpreadConfig(_spreadConfig);
    }

    // ============ Native Collateral & LP Liquidity ============

    /// @inheritdoc TokenRouter
    function token() public pure override returns (address) {
        return address(0);
    }

    /// @inheritdoc TokenRouter
    function _transferFromSender(uint256 _amount) internal override {
        NativeCollateral._transferFromSender(_amount);
    }

    /// @inheritdoc TokenRouter
    function _transferTo(
        address _recipient,
        uint256 _amount
    ) internal override {
        NativeCollateral._transferTo(_recipient, _amount);
    }

    receive() external payable {}

    /// @inheritdoc ISelfBalancingNativeRouter
    function deposit(
        address _receiver
    ) external payable override nonReentrant returns (uint256 shares) {
        if (_receiver == address(0)) revert InvalidRecipient();
        if (msg.value == 0) revert ZeroDepositAmount();

        SelfBalancingStorage storage $ = _storage();
        shares = _convertToShares(
            msg.value,
            $.totalLpShares,
            $.lpAssets,
            false
        );
        $.lpAssets += msg.value;
        $.totalLpShares += shares;
        $.lpShares[_receiver] += shares;

        emit LpDeposited(msg.sender, _receiver, msg.value, shares);
    }

    /// @inheritdoc ISelfBalancingNativeRouter
    function withdraw(
        uint256 _assets,
        address _receiver
    ) external override nonReentrant returns (uint256 shares) {
        _validateLpWithdraw(_receiver, _assets);

        SelfBalancingStorage storage $ = _storage();
        shares = Math.min(
            _convertToShares(_assets, $.totalLpShares, $.lpAssets, true),
            $.lpShares[msg.sender]
        );

        $.lpShares[msg.sender] -= shares;
        $.totalLpShares -= shares;
        $.lpAssets -= _assets;

        emit LpWithdrawn(msg.sender, _receiver, _assets, shares);
        _transferTo(_receiver, _assets);
    }

    function _validateLpWithdraw(
        address _receiver,
        uint256 _assets
    ) internal view {
        if (_receiver == address(0)) revert InvalidRecipient();
        if (_assets == 0) revert ZeroDepositAmount();
        uint256 maxAvail = maxWithdraw(msg.sender);
        if (_assets > maxAvail) {
            revert InsufficientLpWithdraw(_assets, maxAvail);
        }
    }

    // ============ External Admin ============

    /// @inheritdoc ISelfBalancingNativeRouter
    function setTargetCollateral(
        uint256 _targetCollateral
    ) external override onlyOwner {
        _setTargetCollateral(_targetCollateral);
    }

    /// @inheritdoc ISelfBalancingNativeRouter
    function setUseLpAssetsAsTarget(bool _enabled) external override onlyOwner {
        _storage().useLpAssetsAsTarget = _enabled;
        emit UseLpAssetsAsTargetSet(_enabled);
    }

    /// @inheritdoc ISelfBalancingNativeRouter
    function setSpreadConfig(
        SpreadConfig calldata _config
    ) external override onlyOwner {
        _setSpreadConfig(_config);
    }

    // ============ Incentive Reserve Management ============

    /// @inheritdoc ISelfBalancingNativeRouter
    function fundIncentiveReserve() external payable override nonReentrant {
        if (msg.value == 0) revert ZeroDepositAmount();
        SelfBalancingStorage storage $ = _storage();
        $.incentiveReserve += msg.value;
        emit IncentiveReserveFunded(msg.sender, msg.value, $.incentiveReserve);
    }

    /// @inheritdoc ISelfBalancingNativeRouter
    function withdrawIncentiveReserve(
        address _recipient,
        uint256 _amount
    ) external override onlyOwner nonReentrant {
        if (_recipient == address(0)) revert InvalidRecipient();
        uint256 available = _availableReserve(address(this).balance);
        if (_amount > available) {
            revert InsufficientIncentiveReserve(_amount, available);
        }
        SelfBalancingStorage storage $ = _storage();
        $.incentiveReserve -= _amount;
        emit IncentiveReserveWithdrawn(_recipient, _amount, $.incentiveReserve);
        _transferTo(_recipient, _amount);
    }

    // ============ Views ============

    /// @inheritdoc ISelfBalancingNativeRouter
    function targetCollateral() external view override returns (uint256) {
        return _storage().targetCollateral;
    }

    /// @inheritdoc ISelfBalancingNativeRouter
    function useLpAssetsAsTarget() external view override returns (bool) {
        return _storage().useLpAssetsAsTarget;
    }

    /// @inheritdoc ISelfBalancingNativeRouter
    function effectiveTargetCollateral()
        public
        view
        override
        returns (uint256)
    {
        SelfBalancingStorage storage $ = _storage();
        return $.useLpAssetsAsTarget ? $.lpAssets : $.targetCollateral;
    }

    /// @inheritdoc ISelfBalancingNativeRouter
    function incentiveReserve() external view override returns (uint256) {
        return _availableReserve(address(this).balance);
    }

    /// @inheritdoc ISelfBalancingNativeRouter
    function activeCollateral() public view override returns (uint256) {
        return _activeCollateralFromBalance(address(this).balance);
    }

    /// @inheritdoc ISelfBalancingNativeRouter
    function collateralImbalance() external view override returns (int256) {
        return int256(activeCollateral()) - int256(effectiveTargetCollateral());
    }

    /// @inheritdoc ISelfBalancingNativeRouter
    function totalAssets() external view override returns (uint256) {
        return _storage().lpAssets;
    }

    /// @inheritdoc ISelfBalancingNativeRouter
    function totalShares() external view override returns (uint256) {
        return _storage().totalLpShares;
    }

    /// @inheritdoc ISelfBalancingNativeRouter
    function sharesOf(address _owner) external view override returns (uint256) {
        return _storage().lpShares[_owner];
    }

    /// @inheritdoc ISelfBalancingNativeRouter
    function maxWithdraw(
        address _owner
    ) public view override returns (uint256) {
        SelfBalancingStorage storage $ = _storage();
        uint256 ownerAssets = _convertToAssets(
            $.lpShares[_owner],
            $.totalLpShares,
            $.lpAssets
        );
        return Math.min(ownerAssets, activeCollateral());
    }

    /// @inheritdoc ISelfBalancingNativeRouter
    function spreadConfig()
        external
        view
        override
        returns (SpreadConfig memory)
    {
        return _storage().spreadConfig;
    }

    /// @inheritdoc ISelfBalancingNativeRouter
    function quoteOutboundTransfer(
        uint256 _amount
    ) external view override returns (TransferQuote memory) {
        return _buildQuote(_amount, _amount, true);
    }

    /// @inheritdoc ISelfBalancingNativeRouter
    function quoteInboundTransfer(
        uint256 _messageAmount
    ) external view override returns (TransferQuote memory) {
        return
            _buildQuote(_inboundAmount(_messageAmount), _messageAmount, false);
    }

    // ============ Self-Balancing Transfer & Handle ============

    /// @inheritdoc ISelfBalancingNativeRouter
    function transferRemoteWithMinOut(
        uint32 _destination,
        bytes32 _recipient,
        uint256 _amount,
        uint256 _minOutboundAmount
    ) external payable override returns (bytes32 messageId) {
        return
            _transferRemoteWithMinOutbound(
                _destination,
                _recipient,
                _amount,
                _minOutboundAmount
            );
    }

    /// @inheritdoc TokenRouter
    function _transferRemote(
        uint32 _destination,
        bytes32 _recipient,
        uint256 _amount
    ) internal override returns (bytes32 messageId) {
        return
            _transferRemoteWithMinOutbound(
                _destination,
                _recipient,
                _amount,
                0
            );
    }

    /// @inheritdoc TokenRouter
    function _outboundAmount(
        uint256 _localAmount
    ) internal view override returns (uint256) {
        uint256 cached = TRANSIENT_NET_OUTBOUND_SLOT.loadUint256();
        if (cached != 0) {
            return TokenRouter._outboundAmount(cached - 1);
        }
        (uint256 netLocal, , ) = _adjustFromBalance(
            address(this).balance,
            _localAmount,
            true
        );
        return TokenRouter._outboundAmount(netLocal);
    }

    /// @inheritdoc TokenRouter
    function _handle(
        uint32 _origin,
        bytes32,
        bytes calldata _message
    ) internal override nonReentrant {
        bytes32 recipient = _message.recipient();
        uint256 messageAmount = _message.amount();
        uint256 grossLocalAmount = _inboundAmount(messageAmount);

        uint256 preCallBalance = address(this).balance - msg.value;
        uint256 collateralBefore = _activeCollateralFromBalance(preCallBalance);
        if (grossLocalAmount > collateralBefore) {
            revert InsufficientActiveCollateral(
                grossLocalAmount,
                collateralBefore
            );
        }

        (
            uint256 recipientAmount,
            uint256 penalty,
            uint256 bonus
        ) = _adjustFromBalance(preCallBalance, grossLocalAmount, false);

        _settleAdjustment(penalty, bonus);

        emit ReceivedTransferRemote(_origin, recipient, messageAmount);
        emit InboundSelfBalanceSettled(
            _origin,
            recipient,
            grossLocalAmount,
            recipientAmount,
            penalty,
            bonus
        );

        if (recipientAmount > 0) {
            _transferTo(recipient.bytes32ToAddress(), recipientAmount);
        }
    }

    // ============ Internal Settlement & Share Conversion ============

    function _transferRemoteWithMinOutbound(
        uint32 _destination,
        bytes32 _recipient,
        uint256 _amount,
        uint256 _minOutboundAmount
    ) internal nonReentrant returns (bytes32 messageId) {
        NativeCollateral._transferFromSender(_amount);

        (
            uint256 netLocalAmount,
            uint256 penalty,
            uint256 bonus
        ) = _adjustFromBalance(
                address(this).balance - msg.value,
                _amount,
                true
            );

        _validateOutboundAmount(_amount, netLocalAmount, _minOutboundAmount);
        _settleAdjustment(penalty, bonus);

        emit OutboundSelfBalanceSettled(
            _destination,
            _recipient,
            _amount,
            netLocalAmount,
            penalty,
            bonus
        );

        TRANSIENT_NET_OUTBOUND_SLOT.store(netLocalAmount + 1);
        messageId = super._transferRemote(_destination, _recipient, _amount);
        TRANSIENT_NET_OUTBOUND_SLOT.clear();
    }

    function _buildQuote(
        uint256 _localInput,
        uint256 _rawMessageAmount,
        bool _isOutbound
    ) internal view returns (TransferQuote memory) {
        (uint256 outLocal, uint256 penalty, uint256 bonus) = _adjustFromBalance(
            address(this).balance,
            _localInput,
            _isOutbound
        );
        uint256 msgAmt = _isOutbound
            ? TokenRouter._outboundAmount(outLocal)
            : _rawMessageAmount;
        return
            TransferQuote({
                inputAmount: _localInput,
                outputAmount: outLocal,
                messageAmount: msgAmt,
                penalty: penalty,
                bonus: bonus
            });
    }

    function _validateOutboundAmount(
        uint256 _amount,
        uint256 _netLocalAmount,
        uint256 _minOutboundAmount
    ) internal pure {
        if (_amount > 0 && _netLocalAmount == 0) {
            revert ZeroNetTransferAmount();
        }
        if (_netLocalAmount < _minOutboundAmount) {
            revert SlippageExceeded(_netLocalAmount, _minOutboundAmount);
        }
    }

    function _settleAdjustment(uint256 _penalty, uint256 _bonus) internal {
        if (_bonus > 0) {
            _storage().incentiveReserve -= _bonus;
        } else if (_penalty > 0) {
            _creditPenalty(_penalty);
        }
    }

    function _creditPenalty(uint256 _penalty) internal {
        SelfBalancingStorage storage $ = _storage();
        uint16 lpBps = $.spreadConfig.lpFeeShareBps;
        uint256 lpShare = (lpBps > 0 && $.totalLpShares > 0)
            ? (_penalty * uint256(lpBps)) / BPS_DENOMINATOR
            : 0;
        $.incentiveReserve += (_penalty - lpShare);
        if (lpShare > 0) {
            $.lpAssets += lpShare;
            emit LpFeeAccrued(lpShare, $.lpAssets);
        }
    }

    function _convertToShares(
        uint256 _assets,
        uint256 _totalShares,
        uint256 _totalAssets,
        bool _roundUp
    ) internal pure returns (uint256) {
        return
            _divRound(_assets * (_totalShares + 1), _totalAssets + 1, _roundUp);
    }

    function _convertToAssets(
        uint256 _shares,
        uint256 _totalShares,
        uint256 _totalAssets
    ) internal pure returns (uint256) {
        if (_shares == 0) return 0;
        return (_shares * (_totalAssets + 1)) / (_totalShares + 1);
    }

    // ============ Internal Piecewise CMM Math ============

    function _adjustFromBalance(
        uint256 _referenceBalance,
        uint256 _amount,
        bool _isOutbound
    )
        internal
        view
        returns (uint256 adjustedAmount, uint256 penalty, uint256 bonus)
    {
        SpreadConfig memory cfg = _storage().spreadConfig;
        uint256 target = effectiveTargetCollateral();
        if (
            _amount == 0 ||
            target == 0 ||
            (!_isOutbound && !cfg.destinationSpreadEnabled)
        ) {
            return (_amount, 0, 0);
        }

        (uint256 rawBonus, uint256 rawPenalty) = _computeSlicesForBalance(
            _referenceBalance,
            _amount,
            target,
            cfg,
            _isOutbound
        );

        return
            _netAndApplyAdjustment(
                _amount,
                Math.min(rawBonus, _availableReserve(_referenceBalance)),
                rawPenalty
            );
    }

    function _computeSlicesForBalance(
        uint256 _referenceBalance,
        uint256 _amount,
        uint256 _target,
        SpreadConfig memory _cfg,
        bool _isOutbound
    ) internal view returns (uint256 rawBonus, uint256 rawPenalty) {
        uint256 c0 = _activeCollateralFromBalance(_referenceBalance);
        (uint256 low, uint256 high) = _intervalBounds(c0, _amount, _isOutbound);
        return _computeSlices(low, high, _target, _cfg, _isOutbound);
    }

    function _intervalBounds(
        uint256 _c0,
        uint256 _amount,
        bool _isOutbound
    ) internal pure returns (uint256 low, uint256 high) {
        if (_isOutbound) {
            return (_c0, _c0 + _amount);
        }
        return (_c0 > _amount ? _c0 - _amount : 0, _c0);
    }

    function _computeSlices(
        uint256 _low,
        uint256 _high,
        uint256 _target,
        SpreadConfig memory _cfg,
        bool _isOutbound
    ) internal pure returns (uint256 rawBonus, uint256 rawPenalty) {
        uint256 belowAmt = _belowTargetSlice(
            _low,
            _high,
            _target,
            _cfg,
            _isOutbound
        );
        uint256 aboveAmt = _aboveTargetSlice(
            _low,
            _high,
            _target,
            _cfg,
            !_isOutbound
        );
        return _isOutbound ? (belowAmt, aboveAmt) : (aboveAmt, belowAmt);
    }

    function _belowTargetSlice(
        uint256 _low,
        uint256 _high,
        uint256 _target,
        SpreadConfig memory _cfg,
        bool _isBonus
    ) internal pure returns (uint256) {
        if (_low >= _target) return 0;
        return
            _integrateRole(
                _target - Math.min(_high, _target),
                _target - _low,
                _target,
                _cfg,
                _isBonus
            );
    }

    function _aboveTargetSlice(
        uint256 _low,
        uint256 _high,
        uint256 _target,
        SpreadConfig memory _cfg,
        bool _isBonus
    ) internal pure returns (uint256) {
        if (_high <= _target) return 0;
        return
            _integrateRole(
                Math.max(_low, _target) - _target,
                _high - _target,
                _target,
                _cfg,
                _isBonus
            );
    }

    function _integrateRole(
        uint256 _d0,
        uint256 _d1,
        uint256 _target,
        SpreadConfig memory _cfg,
        bool _isBonus
    ) internal pure returns (uint256) {
        if (_isBonus) {
            return
                _integrateSpread(
                    _d0,
                    _d1,
                    _target,
                    _cfg.baseBonusBps,
                    _cfg.maxBonusBps,
                    false
                );
        }
        return
            _integrateSpread(
                _d0,
                _d1,
                _target,
                _cfg.basePenaltyBps,
                _cfg.maxPenaltyBps,
                true
            );
    }

    function _netAndApplyAdjustment(
        uint256 _baseAmount,
        uint256 _fundedBonus,
        uint256 _rawPenalty
    )
        internal
        pure
        returns (uint256 adjustedAmount, uint256 penalty, uint256 bonus)
    {
        if (_fundedBonus >= _rawPenalty) {
            bonus = _fundedBonus - _rawPenalty;
            return (_baseAmount + bonus, 0, bonus);
        }
        penalty = _rawPenalty - _fundedBonus;
        return (_baseAmount - penalty, penalty, 0);
    }

    function _integrateSpread(
        uint256 _d0,
        uint256 _d1,
        uint256 _target,
        uint16 _baseBps,
        uint16 _maxBps,
        bool _roundUp
    ) internal pure returns (uint256) {
        if (_d1 <= _d0 || _maxBps == 0) return 0;
        if (_baseBps == _maxBps) {
            return
                _divRound(
                    (_d1 - _d0) * uint256(_baseBps),
                    BPS_DENOMINATOR,
                    _roundUp
                );
        }
        uint256 totalWeiBps = _linearWeiBps(
            _d0,
            _d1,
            _target,
            _baseBps,
            _maxBps - _baseBps,
            _roundUp
        ) + _cappedWeiBps(_d0, _d1, _target, _maxBps);
        return _divRound(totalWeiBps, BPS_DENOMINATOR, _roundUp);
    }

    function _linearWeiBps(
        uint256 _d0,
        uint256 _d1,
        uint256 _target,
        uint16 _baseBps,
        uint256 _slopeBps,
        bool _roundUp
    ) internal pure returns (uint256) {
        if (_d0 >= _target) return 0;
        uint256 dLin = Math.min(_d1, _target);
        uint256 deltaLin = dLin - _d0;
        uint256 rampWeiBps = _divRound(
            deltaLin * _slopeBps * (_d0 + dLin),
            2 * _target,
            _roundUp
        );
        return deltaLin * uint256(_baseBps) + rampWeiBps;
    }

    function _cappedWeiBps(
        uint256 _d0,
        uint256 _d1,
        uint256 _target,
        uint16 _maxBps
    ) internal pure returns (uint256) {
        if (_d1 <= _target) return 0;
        return (_d1 - Math.max(_d0, _target)) * uint256(_maxBps);
    }

    function _divRound(
        uint256 _num,
        uint256 _den,
        bool _roundUp
    ) internal pure returns (uint256) {
        if (_num == 0) return 0;
        return _roundUp ? (_num - 1) / _den + 1 : _num / _den;
    }

    // ============ Internal Storage & Validation Helpers ============

    function _setTargetCollateral(uint256 _targetCollateral) internal {
        _storage().targetCollateral = _targetCollateral;
        emit TargetCollateralSet(_targetCollateral);
    }

    function _setSpreadConfig(SpreadConfig calldata _config) internal {
        _validateSpreadBounds(_config);
        _validateNoArbitrageAndLpShare(_config);
        _storage().spreadConfig = _config;
        emit SpreadConfigSet(
            _config.basePenaltyBps,
            _config.maxPenaltyBps,
            _config.baseBonusBps,
            _config.maxBonusBps,
            _config.lpFeeShareBps,
            _config.destinationSpreadEnabled
        );
    }

    function _validateSpreadBounds(
        SpreadConfig calldata _config
    ) internal pure {
        if (_config.maxPenaltyBps > MAX_SPREAD_BPS) {
            revert InvalidSpreadConfig();
        }
        if (
            _config.basePenaltyBps > _config.maxPenaltyBps ||
            _config.baseBonusBps > _config.maxBonusBps
        ) {
            revert InvalidSpreadConfig();
        }
    }

    function _validateNoArbitrageAndLpShare(
        SpreadConfig calldata _config
    ) internal pure {
        if (
            _config.baseBonusBps > _config.basePenaltyBps ||
            _config.maxBonusBps > _config.maxPenaltyBps
        ) {
            revert BonusExceedsPenalty();
        }
        if (_config.lpFeeShareBps > BPS_DENOMINATOR) {
            revert InvalidSpreadConfig();
        }
    }

    function _availableReserve(
        uint256 _balance
    ) internal view returns (uint256) {
        return Math.min(_storage().incentiveReserve, _balance);
    }

    function _activeCollateralFromBalance(
        uint256 _balance
    ) internal view returns (uint256) {
        uint256 reserve = _storage().incentiveReserve;
        return _balance > reserve ? _balance - reserve : 0;
    }

    function _storage() private pure returns (SelfBalancingStorage storage $) {
        bytes32 slot = SELF_BALANCING_STORAGE_SLOT;
        assembly ("memory-safe") {
            $.slot := slot
        }
    }
}
