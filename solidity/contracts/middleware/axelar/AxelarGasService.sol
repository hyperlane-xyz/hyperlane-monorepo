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
import {GasDepositView, IAxelarGatewayRouter, IAxelarGasService, IHyperlaneAxelarGasService} from "../../interfaces/middleware/axelar/IAxelarGatewayRouter.sol";
import {PackageVersioned} from "../../PackageVersioned.sol";
import {ReentrancyGuardTransient} from "../../libs/ReentrancyGuardTransient.sol";

// ============ External Imports ============
import {Address} from "@openzeppelin/contracts/utils/Address.sol";
import {OwnableUpgradeable} from "@openzeppelin/contracts-upgradeable/access/OwnableUpgradeable.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

/**
 * @title AxelarGasService
 * @author Abacus Works
 * @notice Hyperlane-compatible `IAxelarGasService` companion to `AxelarGatewayRouter` that escrows
 *         native or ERC-20 gas payments, refunds excess over Hyperlane hook quotes, supports
 *         optional sponsored gas pools, and isolates unconsumed ERC-20 deposits from hook allowances.
 */
contract AxelarGasService is
    OwnableUpgradeable,
    PackageVersioned,
    ReentrancyGuardTransient,
    IHyperlaneAxelarGasService
{
    using SafeERC20 for IERC20;

    bytes32 private constant AXELAR_GAS_SERVICE_STORAGE_SLOT =
        keccak256("hyperlane.middleware.AxelarGasService.storage");

    struct DepositQueue {
        uint256 head;
        uint256[] ids;
    }

    struct DepositInput {
        address sender;
        address gasToken;
        uint256 gasFeeAmount;
        address refundAddress;
        bool isExpress;
    }

    struct AxelarGasServiceStorage {
        address gatewayRouter;
        bool gasSponsoringEnabled;
        uint256 sponsoredNativeBalance;
        uint256 nextDepositId;
        mapping(uint256 depositId => GasDepositView deposit) deposits;
        mapping(bytes32 callKey => DepositQueue queue) selfDeposits;
        mapping(bytes32 callKey => uint256 depositId) thirdPartyDeposit;
        mapping(address recipient => uint256 amount) claimableNativeRefunds;
    }

    modifier onlyGateway() {
        if (msg.sender != _storage().gatewayRouter) revert OnlyGatewayRouter();
        _;
    }

    function initialize(
        address _gatewayRouter,
        address _owner
    ) external initializer {
        __Ownable_init();
        _setGatewayRouter(_gatewayRouter);
        _transferOwnership(_owner);
    }

    receive() external payable {}

    // ============ Admin & Sponsor Pool ============

    /// @inheritdoc IHyperlaneAxelarGasService
    function setGatewayRouter(
        address _gatewayRouter
    ) external override onlyOwner {
        _setGatewayRouter(_gatewayRouter);
    }

    /// @inheritdoc IHyperlaneAxelarGasService
    function setGasSponsoringEnabled(
        bool _enabled
    ) external override onlyOwner {
        _storage().gasSponsoringEnabled = _enabled;
        emit GasSponsoringUpdated(_enabled);
    }

    /// @inheritdoc IHyperlaneAxelarGasService
    function depositSponsorGas() external payable override {
        if (msg.value == 0) revert ZeroGasPayment();
        _storage().sponsoredNativeBalance += msg.value;
        emit SponsorGasDeposited(msg.sender, msg.value);
    }

    /// @inheritdoc IHyperlaneAxelarGasService
    function withdrawSponsorGas(
        address _recipient,
        uint256 _amount
    ) external override onlyOwner nonReentrant {
        if (_recipient == address(0)) revert ZeroRecipient();
        AxelarGasServiceStorage storage s = _storage();
        if (_amount > s.sponsoredNativeBalance) {
            revert InsufficientSponsorBalance(
                _amount,
                s.sponsoredNativeBalance
            );
        }
        s.sponsoredNativeBalance -= _amount;
        emit SponsorGasWithdrawn(_recipient, _amount);
        _requireNativeTransfer(_recipient, _amount);
    }

    // ============ IAxelarGasService Implementation ============

    /// @inheritdoc IAxelarGasService
    function payNativeGasForContractCall(
        address _sender,
        string calldata _destinationChain,
        string calldata _destinationAddress,
        bytes calldata _payload,
        address _refundAddress
    ) external payable override {
        DepositInput memory input;
        input.sender = _sender;
        input.gasFeeAmount = msg.value;
        input.refundAddress = _refundAddress;
        _handleNativeDeposit(
            _destinationChain,
            _destinationAddress,
            _payload,
            input
        );
    }

    /// @inheritdoc IAxelarGasService
    function payNativeGasForExpressCall(
        address _sender,
        string calldata _destinationChain,
        string calldata _destinationAddress,
        bytes calldata _payload,
        address _refundAddress
    ) external payable override {
        DepositInput memory input;
        input.sender = _sender;
        input.gasFeeAmount = msg.value;
        input.refundAddress = _refundAddress;
        input.isExpress = true;
        _handleNativeDeposit(
            _destinationChain,
            _destinationAddress,
            _payload,
            input
        );
    }

    /// @inheritdoc IAxelarGasService
    function payGasForContractCall(
        address _sender,
        string calldata _destinationChain,
        string calldata _destinationAddress,
        bytes calldata _payload,
        address _gasToken,
        uint256 _gasFeeAmount,
        address _refundAddress
    ) external override {
        DepositInput memory input;
        input.sender = _sender;
        input.gasToken = _gasToken;
        input.gasFeeAmount = _gasFeeAmount;
        input.refundAddress = _refundAddress;
        _handleTokenDeposit(
            _destinationChain,
            _destinationAddress,
            _payload,
            input
        );
    }

    /// @inheritdoc IAxelarGasService
    function payGasForExpressCall(
        address _sender,
        string calldata _destinationChain,
        string calldata _destinationAddress,
        bytes calldata _payload,
        address _gasToken,
        uint256 _gasFeeAmount,
        address _refundAddress
    ) external override {
        DepositInput memory input;
        input.sender = _sender;
        input.gasToken = _gasToken;
        input.gasFeeAmount = _gasFeeAmount;
        input.refundAddress = _refundAddress;
        input.isExpress = true;
        _handleTokenDeposit(
            _destinationChain,
            _destinationAddress,
            _payload,
            input
        );
    }

    // ============ Reclaim, Refund & Gateway Settlement ============

    /// @inheritdoc IHyperlaneAxelarGasService
    function reclaimGasDeposit(
        uint256 _depositId
    ) external override nonReentrant {
        GasDepositView storage dep = _storage().deposits[_depositId];
        _validateDepositReclaim(dep, _depositId);

        dep.consumed = true;
        uint256 amount = dep.amount;
        address token = dep.gasToken;
        emit GasDepositReclaimed(_depositId, msg.sender, token, amount);

        if (token == address(0)) {
            _requireNativeTransfer(msg.sender, amount);
        } else {
            IERC20(token).safeTransfer(msg.sender, amount);
        }
    }

    /// @inheritdoc IHyperlaneAxelarGasService
    function claimNativeRefund() external override nonReentrant {
        AxelarGasServiceStorage storage s = _storage();
        uint256 amount = s.claimableNativeRefunds[msg.sender];
        if (amount == 0) revert NoClaimableRefund();
        s.claimableNativeRefunds[msg.sender] = 0;
        emit NativeRefundClaimed(msg.sender, amount);
        _requireNativeTransfer(msg.sender, amount);
    }

    /// @inheritdoc IHyperlaneAxelarGasService
    function peekDeposit(
        bytes32 _callKey
    )
        external
        view
        override
        returns (
            uint256 depositId,
            address gasToken,
            address refundAddress,
            bool isSelfPaid
        )
    {
        AxelarGasServiceStorage storage s = _storage();
        depositId = _peekQueue(s.selfDeposits[_callKey]);
        if (depositId != 0) {
            GasDepositView storage selfDep = s.deposits[depositId];
            return (depositId, selfDep.gasToken, selfDep.refundAddress, true);
        }

        uint256 thirdId = s.thirdPartyDeposit[_callKey];
        if (thirdId != 0 && !s.deposits[thirdId].consumed) {
            GasDepositView storage thirdDep = s.deposits[thirdId];
            return (thirdId, thirdDep.gasToken, thirdDep.refundAddress, false);
        }
        return (0, address(0), address(0), false);
    }

    /// @inheritdoc IHyperlaneAxelarGasService
    function settleDeposit(
        bytes32 _callKey,
        uint256 _expectedDepositId,
        uint256 _requiredFee
    ) external override onlyGateway nonReentrant {
        uint256 depositId = _popDepositId(_callKey);
        if (depositId != _expectedDepositId) {
            revert DepositNotFound(_expectedDepositId);
        }
        if (depositId != 0) {
            GasDepositView storage dep = _storage().deposits[depositId];
            if (dep.gasToken != address(0)) {
                _settleTokenDeposit(depositId, dep, _requiredFee);
                return;
            }
        }
        _settleNativeDeposit(depositId, _requiredFee);
    }

    // ============ View Helpers ============

    function gatewayRouter() external view returns (address) {
        return _storage().gatewayRouter;
    }

    function gasSponsoringEnabled() external view returns (bool) {
        return _storage().gasSponsoringEnabled;
    }

    function sponsoredNativeBalance() external view returns (uint256) {
        return _storage().sponsoredNativeBalance;
    }

    function nextDepositId() external view returns (uint256) {
        return _storage().nextDepositId;
    }

    function getDeposit(
        uint256 _depositId
    ) external view returns (GasDepositView memory) {
        return _storage().deposits[_depositId];
    }

    function claimableNativeRefunds(
        address _recipient
    ) external view returns (uint256) {
        return _storage().claimableNativeRefunds[_recipient];
    }

    function computeCallKey(
        address _sender,
        uint32 _destinationDomain,
        string calldata _destinationAddress,
        bytes32 _payloadHash
    ) public pure returns (bytes32) {
        return
            keccak256(
                abi.encode(
                    _sender,
                    _destinationDomain,
                    keccak256(bytes(_destinationAddress)),
                    _payloadHash
                )
            );
    }

    // ============ Internal Helpers ============

    function _setGatewayRouter(address _gatewayRouter) private {
        if (!Address.isContract(_gatewayRouter)) {
            revert InvalidContractAddress();
        }
        _storage().gatewayRouter = _gatewayRouter;
        emit GatewayRouterSet(_gatewayRouter);
    }

    function _mustResolveDomain(
        string calldata _destinationChain
    ) private view returns (uint32 domain) {
        domain = IAxelarGatewayRouter(_storage().gatewayRouter)
            .chainNameToDomain(_destinationChain);
        if (domain == 0) {
            revert IAxelarGatewayRouter.UnknownDestinationChain();
        }
    }

    function _handleNativeDeposit(
        string calldata _destinationChain,
        string calldata _destinationAddress,
        bytes calldata _payload,
        DepositInput memory _in
    ) private {
        _validateActors(_in.sender, _in.refundAddress);
        if (_in.gasFeeAmount == 0) revert ZeroGasPayment();

        uint32 domain = _mustResolveDomain(_destinationChain);
        bytes32 payloadHash = keccak256(_payload);
        bytes32 callKey = computeCallKey(
            _in.sender,
            domain,
            _destinationAddress,
            payloadHash
        );
        _storeDeposit(
            _in.sender,
            address(0),
            _in.refundAddress,
            _in.gasFeeAmount,
            callKey
        );
        _emitNativePaid(
            _destinationChain,
            _destinationAddress,
            payloadHash,
            _in
        );
    }

    function _handleTokenDeposit(
        string calldata _destinationChain,
        string calldata _destinationAddress,
        bytes calldata _payload,
        DepositInput memory _in
    ) private {
        _validateActors(_in.sender, _in.refundAddress);
        if (_in.gasToken == address(0)) revert ZeroGasToken();
        if (_in.gasFeeAmount == 0) revert ZeroGasPayment();

        uint32 domain = _mustResolveDomain(_destinationChain);
        uint256 received = _pullTokens(_in.gasToken, _in.gasFeeAmount);
        bytes32 payloadHash = keccak256(_payload);
        bytes32 callKey = computeCallKey(
            _in.sender,
            domain,
            _destinationAddress,
            payloadHash
        );
        _storeDeposit(
            _in.sender,
            _in.gasToken,
            _in.refundAddress,
            received,
            callKey
        );
        _emitTokenPaid(
            _destinationChain,
            _destinationAddress,
            payloadHash,
            received,
            _in
        );
    }

    function _pullTokens(
        address _token,
        uint256 _amount
    ) private returns (uint256 received) {
        uint256 beforeBal = IERC20(_token).balanceOf(address(this));
        IERC20(_token).safeTransferFrom(msg.sender, address(this), _amount);
        received = IERC20(_token).balanceOf(address(this)) - beforeBal;
        if (received == 0) revert ZeroGasPayment();
    }

    function _emitNativePaid(
        string calldata _chain,
        string calldata _addr,
        bytes32 _payloadHash,
        DepositInput memory _in
    ) private {
        if (_in.isExpress) {
            emit NativeGasPaidForExpressCall(
                _in.sender,
                _chain,
                _addr,
                _payloadHash,
                _in.gasFeeAmount,
                _in.refundAddress
            );
        } else {
            emit NativeGasPaidForContractCall(
                _in.sender,
                _chain,
                _addr,
                _payloadHash,
                _in.gasFeeAmount,
                _in.refundAddress
            );
        }
    }

    function _emitTokenPaid(
        string calldata _chain,
        string calldata _addr,
        bytes32 _payloadHash,
        uint256 _received,
        DepositInput memory _in
    ) private {
        if (_in.isExpress) {
            emit GasPaidForExpressCall(
                _in.sender,
                _chain,
                _addr,
                _payloadHash,
                _in.gasToken,
                _received,
                _in.refundAddress
            );
        } else {
            emit GasPaidForContractCall(
                _in.sender,
                _chain,
                _addr,
                _payloadHash,
                _in.gasToken,
                _received,
                _in.refundAddress
            );
        }
    }

    function _validateActors(address _sender, address _refund) private pure {
        if (_sender == address(0)) revert ZeroSender();
        if (_refund == address(0)) revert ZeroRefundAddress();
    }

    function _validateDepositReclaim(
        GasDepositView storage _dep,
        uint256 _depositId
    ) private view {
        if (_dep.payer == address(0)) revert DepositNotFound(_depositId);
        if (_dep.consumed) revert DepositAlreadyConsumed(_depositId);
        if (_dep.payer != msg.sender) {
            revert UnauthorizedDepositReclaim(msg.sender, _dep.payer);
        }
    }

    function _storeDeposit(
        address _sender,
        address _gasToken,
        address _refundAddress,
        uint256 _amount,
        bytes32 _callKey
    ) private {
        AxelarGasServiceStorage storage s = _storage();
        if (msg.sender != _sender) {
            _checkThirdPartySlot(s, _callKey, _amount);
        }

        uint256 id = s.nextDepositId + 1;
        s.nextDepositId = id;
        s.deposits[id] = GasDepositView({
            payer: msg.sender,
            consumed: false,
            gasToken: _gasToken,
            refundAddress: _refundAddress,
            amount: _amount
        });

        if (msg.sender == _sender) {
            s.selfDeposits[_callKey].ids.push(id);
        } else {
            s.thirdPartyDeposit[_callKey] = id;
        }
        emit GasDepositRecorded(id, msg.sender, _gasToken, _amount);
    }

    function _checkThirdPartySlot(
        AxelarGasServiceStorage storage _s,
        bytes32 _callKey,
        uint256 _amount
    ) private view {
        uint256 existingId = _s.thirdPartyDeposit[_callKey];
        if (existingId == 0) {
            return;
        }
        GasDepositView storage prev = _s.deposits[existingId];
        if (!prev.consumed && _amount < prev.amount) {
            revert InsufficientGasPayment(prev.amount, _amount);
        }
    }

    function _peekQueue(
        DepositQueue storage _queue
    ) private view returns (uint256) {
        AxelarGasServiceStorage storage s = _storage();
        uint256 len = _queue.ids.length;
        for (uint256 idx = _queue.head; idx < len; idx += 1) {
            uint256 candidate = _queue.ids[idx];
            if (!s.deposits[candidate].consumed) {
                return candidate;
            }
        }
        return 0;
    }

    function _popDepositId(bytes32 _callKey) private returns (uint256) {
        AxelarGasServiceStorage storage s = _storage();
        uint256 selfId = _popFromQueue(s.selfDeposits[_callKey]);
        if (selfId != 0) {
            return selfId;
        }
        uint256 thirdId = s.thirdPartyDeposit[_callKey];
        if (thirdId != 0 && !s.deposits[thirdId].consumed) {
            delete s.thirdPartyDeposit[_callKey];
            return thirdId;
        }
        return 0;
    }

    function _popFromQueue(
        DepositQueue storage _queue
    ) private returns (uint256) {
        AxelarGasServiceStorage storage s = _storage();
        uint256 len = _queue.ids.length;
        uint256 idx = _queue.head;
        while (idx < len) {
            uint256 candidate = _queue.ids[idx];
            idx += 1;
            if (!s.deposits[candidate].consumed) {
                _queue.head = idx;
                return candidate;
            }
        }
        _queue.head = idx;
        return 0;
    }

    function _settleTokenDeposit(
        uint256 _depositId,
        GasDepositView storage _dep,
        uint256 _requiredFee
    ) private {
        uint256 deposited = _dep.amount;
        if (deposited < _requiredFee) {
            revert InsufficientGasPayment(_requiredFee, deposited);
        }
        _dep.consumed = true;
        address token = _dep.gasToken;
        address refundTarget = _dep.refundAddress;

        if (_requiredFee > 0) {
            IERC20(token).safeTransfer(msg.sender, _requiredFee);
        }
        uint256 excess = deposited - _requiredFee;
        if (excess > 0) {
            IERC20(token).safeTransfer(refundTarget, excess);
        }
        emit GasDepositConsumed(_depositId, _requiredFee, excess);
    }

    function _settleNativeDeposit(
        uint256 _depositId,
        uint256 _requiredFee
    ) private {
        (uint256 deposited, address refundTarget) = _consumeNativeDepositRecord(
            _depositId
        );

        (uint256 usedFromDeposit, uint256 excess) = _computeNativeSplit(
            deposited,
            _requiredFee
        );

        if (_requiredFee > 0) {
            _requireNativeTransfer(msg.sender, _requiredFee);
        }
        if (_depositId != 0) {
            emit GasDepositConsumed(_depositId, usedFromDeposit, excess);
            _deliverNativeRefund(refundTarget, excess);
        }
    }

    function _consumeNativeDepositRecord(
        uint256 _depositId
    ) private returns (uint256 deposited, address refundTarget) {
        if (_depositId == 0) {
            return (0, address(0));
        }
        GasDepositView storage dep = _storage().deposits[_depositId];
        dep.consumed = true;
        return (dep.amount, dep.refundAddress);
    }

    function _computeNativeSplit(
        uint256 _deposited,
        uint256 _requiredFee
    ) private returns (uint256 usedFromDeposit, uint256 excess) {
        if (_deposited >= _requiredFee) {
            return (_requiredFee, _deposited - _requiredFee);
        }
        _consumeSponsorShortfall(
            _requiredFee - _deposited,
            _requiredFee,
            _deposited
        );
        return (_deposited, 0);
    }

    function _consumeSponsorShortfall(
        uint256 _shortfall,
        uint256 _requiredFee,
        uint256 _deposited
    ) private {
        AxelarGasServiceStorage storage s = _storage();
        bool covered = s.gasSponsoringEnabled &&
            s.sponsoredNativeBalance >= _shortfall;
        if (!covered) {
            uint256 available = s.gasSponsoringEnabled
                ? _deposited + s.sponsoredNativeBalance
                : _deposited;
            revert InsufficientGasPayment(_requiredFee, available);
        }
        s.sponsoredNativeBalance -= _shortfall;
    }

    function _deliverNativeRefund(address _recipient, uint256 _amount) private {
        if (_amount == 0) {
            return;
        }
        (bool ok, ) = _recipient.call{value: _amount}("");
        if (!ok) {
            _storage().claimableNativeRefunds[_recipient] += _amount;
            emit NativeRefundCredited(_recipient, _amount);
        }
    }

    function _requireNativeTransfer(
        address _recipient,
        uint256 _amount
    ) private {
        (bool ok, ) = _recipient.call{value: _amount}("");
        if (!ok) {
            revert NativeTransferFailed(_recipient, _amount);
        }
    }

    function _storage()
        private
        pure
        returns (AxelarGasServiceStorage storage s)
    {
        bytes32 slot = AXELAR_GAS_SERVICE_STORAGE_SLOT;
        assembly {
            s.slot := slot
        }
    }
}
