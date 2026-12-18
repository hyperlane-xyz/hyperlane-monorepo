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
import {AxelarMessage} from "./libs/AxelarMessage.sol";
import {IMailbox} from "../../interfaces/IMailbox.sol";
import {IPostDispatchHook} from "../../interfaces/hooks/IPostDispatchHook.sol";
import {Message} from "../../libs/Message.sol";
import {TypeCasts} from "../../libs/TypeCasts.sol";
import {PackageVersioned} from "../../PackageVersioned.sol";
import {ReentrancyGuardTransient} from "../../libs/ReentrancyGuardTransient.sol";

// ============ External Imports ============
import {Address} from "@openzeppelin/contracts/utils/Address.sol";
import {OwnableUpgradeable} from "@openzeppelin/contracts-upgradeable/access/OwnableUpgradeable.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

interface IMailboxView {
    function mailbox() external view returns (IMailbox);
}

/**
 * @title AxelarGasService
 * @author Abacus Works
 * @notice Hyperlane-compatible `IAxelarGasService` companion to `AxelarGatewayRouter` that escrows
 *         prepaid native or ERC-20 gas payments, refunds excess over Hyperlane hook quotes, supports
 *         optional sponsored native gas pools, resolves ERC-20 hook fee collectors, and isolates
 *         unconsumed ERC-20 deposits from hook allowances.
 * @dev Token support and third-party capacity policies:
 *      - **Recipient-taxed / deflationary fee-on-transfer tokens**: Unsupported for settlement.
 *        Deposits record actual net tokens received, and `settleDeposit` reverts with
 *        `UnsupportedFeeOnTransferToken` on short router or excess-refund receipts, leaving the
 *        recorded net deposit unconsumed and reclaimable via `reclaimGasDeposit` (whose outbound
 *        escrow debit matches the recorded deposit amount, as with standard ERC-20 tokens).
 *      - **Sender-surcharge tokens** (tokens that debit the sender by more than the transferred
 *        amount): Unsupported, and deposits may be **unrecoverable** while the surcharge applies
 *        because both `settleDeposit` and `reclaimGasDeposit` enforce `escrowLoss <= depositAmount`
 *        (`ExcessiveTokenDebit`) so an outbound transfer can never spend another depositor's
 *        escrowed balance.
 *      - **Rebasing tokens**: Unsupported. Negative rebases can reduce escrowed balances below
 *        recorded deposit liabilities, and positive rebases are not distributed to depositors.
 *      - **ERC-777 / callback tokens**: Reentrant callbacks into `AxelarGasService` during deposit,
 *        reclaim, withdrawal, or settlement are rejected by `ReentrancyGuardTransient`; non-reentrant
 *        transfers remain subject to the exact receipt and outbound debit bounds above.
 *      - **Third-party ERC-20 slot limit**: Third-party ERC-20 deposits (`msg.sender != _sender`)
 *        are capped at `MAX_THIRD_PARTY_TOKENS` (`16`) live distinct token slots per `callKey`
 *        (including unquotable or dust token deposits) and revert with `MaxThirdPartyTokensReached`
 *        when full until a live slot is consumed or reclaimed by its payer. Self-paid deposits
 *        (`msg.sender == _sender`), third-party native deposits, and sponsored native gas are
 *        unaffected by this limit.
 */
contract AxelarGasService is
    OwnableUpgradeable,
    PackageVersioned,
    ReentrancyGuardTransient,
    IHyperlaneAxelarGasService
{
    using SafeERC20 for IERC20;
    using TypeCasts for address;

    uint8 private constant MAILBOX_VERSION = 3;
    uint256 private constant MAX_HOOK_DEPTH = 4;
    uint256 private constant MAX_COLLECTORS = 16;
    uint256 private constant MAX_THIRD_PARTY_TOKENS = 16;

    bytes4 private constant AGG_HOOKS_SELECTOR =
        bytes4(keccak256("hooks(bytes)"));
    bytes4 private constant ROUTING_HOOKS_SELECTOR =
        bytes4(keccak256("hooks(uint32)"));
    bytes4 private constant FALLBACK_HOOK_SELECTOR =
        bytes4(keccak256("fallbackHook()"));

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

    struct DispatchQuery {
        uint32 domain;
        bytes body;
    }

    struct CollectorSet {
        address[] hooks;
        uint256[] amounts;
        uint256 count;
        uint256 total;
        bool ok;
        address failedHook;
    }

    struct AxelarGasServiceStorage {
        address gatewayRouter;
        bool gasSponsoringEnabled;
        uint256 sponsoredNativeBalance;
        uint256 nextDepositId;
        mapping(uint256 depositId => GasDepositView deposit) deposits;
        mapping(uint256 depositId => bytes32 callKey) depositCallKeys;
        mapping(bytes32 callKey => DepositQueue queue) selfDeposits;
        mapping(bytes32 callKey => uint256 depositId) nativeThirdPartyDeposit;
        mapping(bytes32 callKey => mapping(address gasToken => uint256 depositId) tokenSlots) tokenThirdPartyDeposits;
        mapping(bytes32 callKey => address[] gasTokens) thirdPartyTokens;
        mapping(bytes32 callKey => mapping(address gasToken => uint256 indexPlusOne) indices) thirdPartyTokenIndex;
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
    function depositSponsorGas() external payable override nonReentrant {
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
    ) external payable override nonReentrant {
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
    ) external payable override nonReentrant {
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
    ) external override nonReentrant {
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
    ) external override nonReentrant {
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
        AxelarGasServiceStorage storage s = _storage();
        GasDepositView storage dep = s.deposits[_depositId];
        _validateDepositReclaim(dep, _depositId);

        dep.consumed = true;
        uint256 amount = dep.amount;
        address token = dep.gasToken;
        _releaseReclaimedSlot(s, _depositId, token);
        emit GasDepositReclaimed(_depositId, msg.sender, token, amount);

        if (token == address(0)) {
            _requireNativeTransfer(msg.sender, amount);
        } else {
            _transferBoundedOut(token, msg.sender, amount, false);
        }
    }

    /// @inheritdoc IHyperlaneAxelarGasService
    function claimNativeRefund(
        address payable _recipient
    ) external override nonReentrant {
        if (_recipient == address(0)) revert ZeroRecipient();
        AxelarGasServiceStorage storage s = _storage();
        uint256 amount = s.claimableNativeRefunds[msg.sender];
        if (amount == 0) revert NoClaimableRefund();
        s.claimableNativeRefunds[msg.sender] = 0;
        emit NativeRefundClaimed(msg.sender, _recipient, amount);
        _requireNativeTransfer(_recipient, amount);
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

        uint256 thirdId = _newestThirdPartyId(s, _callKey);
        if (thirdId != 0) {
            GasDepositView storage thirdDep = s.deposits[thirdId];
            return (thirdId, thirdDep.gasToken, thirdDep.refundAddress, false);
        }
        return (0, address(0), address(0), false);
    }

    /// @inheritdoc IHyperlaneAxelarGasService
    function selectDeposit(
        bytes32 _callKey,
        uint32 _destinationDomain,
        bytes calldata _body
    )
        external
        view
        override
        returns (uint256 depositId, address gasToken, address refundAddress)
    {
        AxelarGasServiceStorage storage s = _storage();
        depositId = _peekQueue(s.selfDeposits[_callKey]);
        if (depositId != 0) {
            GasDepositView storage selfDep = s.deposits[depositId];
            return (depositId, selfDep.gasToken, selfDep.refundAddress);
        }
        DispatchQuery memory q = DispatchQuery({
            domain: _destinationDomain,
            body: _body
        });
        return _selectThirdPartyOrSponsor(s, _callKey, q);
    }

    /// @inheritdoc IHyperlaneAxelarGasService
    function resolveTokenCollectors(
        uint32 _destinationDomain,
        bytes32 _remoteRouter,
        bytes calldata _body,
        bytes calldata _metadata,
        address _effectiveHook
    )
        external
        view
        override
        returns (
            address[] memory collectors,
            uint256[] memory amounts,
            uint256 totalFee
        )
    {
        CollectorSet memory set = _tryBuildTokenCollectorSet(
            _storage().gatewayRouter,
            _destinationDomain,
            _remoteRouter,
            _body,
            _metadata,
            _effectiveHook
        );
        if (!set.ok) {
            revert IAxelarGatewayRouter.UnsupportedFeeTokenHook(set.failedHook);
        }
        return _trimCollectorSet(set);
    }

    /// @inheritdoc IHyperlaneAxelarGasService
    function settleDeposit(
        bytes32 _callKey,
        uint256 _expectedDepositId,
        uint256 _requiredFee
    ) external override onlyGateway nonReentrant {
        _popExpectedDeposit(_callKey, _expectedDepositId);
        if (_expectedDepositId != 0) {
            GasDepositView storage dep = _storage().deposits[
                _expectedDepositId
            ];
            if (dep.gasToken != address(0)) {
                _settleTokenDeposit(_expectedDepositId, dep, _requiredFee);
                return;
            }
        }
        _settleNativeDeposit(_expectedDepositId, _requiredFee);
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
    ) public view override returns (bytes32) {
        bool isNonEvm = IAxelarGatewayRouter(_storage().gatewayRouter)
            .nonEvmDestination(_destinationDomain);
        return
            AxelarMessage.computeCallKey(
                _sender,
                _destinationDomain,
                _destinationAddress,
                _payloadHash,
                isNonEvm
            );
    }

    // ============ Internal Deposit & Selection Helpers ============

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
        bytes32 payloadHash = keccak256(_payload);
        bytes32 callKey = computeCallKey(
            _in.sender,
            domain,
            _destinationAddress,
            payloadHash
        );
        if (msg.sender != _in.sender) {
            _ensureThirdPartyTokenCapacity(_storage(), callKey, _in.gasToken);
        }
        uint256 received = _pullTokens(_in.gasToken, _in.gasFeeAmount);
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
            _checkThirdPartySlot(s, _callKey, _gasToken, _amount);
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
            s.depositCallKeys[id] = _callKey;
            _recordThirdPartySlot(s, _callKey, _gasToken, id);
        }
        emit GasDepositRecorded(id, msg.sender, _gasToken, _amount);
    }

    function _ensureThirdPartyTokenCapacity(
        AxelarGasServiceStorage storage _s,
        bytes32 _callKey,
        address _gasToken
    ) private view {
        if (
            _s.thirdPartyTokenIndex[_callKey][_gasToken] == 0 &&
            _s.thirdPartyTokens[_callKey].length >= MAX_THIRD_PARTY_TOKENS
        ) {
            revert MaxThirdPartyTokensReached(MAX_THIRD_PARTY_TOKENS);
        }
    }

    function _checkThirdPartySlot(
        AxelarGasServiceStorage storage _s,
        bytes32 _callKey,
        address _gasToken,
        uint256 _amount
    ) private view {
        uint256 existingId = _getThirdPartySlot(_s, _callKey, _gasToken);
        if (existingId == 0) {
            return;
        }
        GasDepositView storage prev = _s.deposits[existingId];
        if (!prev.consumed && _amount < prev.amount) {
            revert InsufficientGasPayment(prev.amount, _amount);
        }
    }

    function _recordThirdPartySlot(
        AxelarGasServiceStorage storage _s,
        bytes32 _callKey,
        address _gasToken,
        uint256 _depositId
    ) private {
        if (_gasToken == address(0)) {
            _s.nativeThirdPartyDeposit[_callKey] = _depositId;
            return;
        }
        _ensureThirdPartyTokenCapacity(_s, _callKey, _gasToken);
        _s.tokenThirdPartyDeposits[_callKey][_gasToken] = _depositId;
        if (_s.thirdPartyTokenIndex[_callKey][_gasToken] == 0) {
            _s.thirdPartyTokens[_callKey].push(_gasToken);
            _s.thirdPartyTokenIndex[_callKey][_gasToken] = _s
                .thirdPartyTokens[_callKey]
                .length;
        }
    }

    function _removeLiveThirdPartyToken(
        AxelarGasServiceStorage storage _s,
        bytes32 _callKey,
        address _gasToken
    ) private {
        uint256 idxPlusOne = _s.thirdPartyTokenIndex[_callKey][_gasToken];
        if (idxPlusOne == 0) {
            return;
        }
        address[] storage tokens = _s.thirdPartyTokens[_callKey];
        uint256 lastIdx = tokens.length - 1;
        uint256 targetIdx = idxPlusOne - 1;
        if (targetIdx != lastIdx) {
            address moved = tokens[lastIdx];
            tokens[targetIdx] = moved;
            _s.thirdPartyTokenIndex[_callKey][moved] = idxPlusOne;
        }
        tokens.pop();
        delete _s.thirdPartyTokenIndex[_callKey][_gasToken];
    }

    function _releaseReclaimedSlot(
        AxelarGasServiceStorage storage _s,
        uint256 _depositId,
        address _token
    ) private {
        bytes32 callKey = _s.depositCallKeys[_depositId];
        if (callKey == bytes32(0)) {
            return;
        }
        delete _s.depositCallKeys[_depositId];
        if (_getThirdPartySlot(_s, callKey, _token) == _depositId) {
            _clearThirdPartySlot(_s, callKey, _token);
        }
    }

    function _getThirdPartySlot(
        AxelarGasServiceStorage storage _s,
        bytes32 _callKey,
        address _gasToken
    ) private view returns (uint256) {
        if (_gasToken == address(0)) {
            return _s.nativeThirdPartyDeposit[_callKey];
        }
        return _s.tokenThirdPartyDeposits[_callKey][_gasToken];
    }

    function _unconsumedOrZero(
        AxelarGasServiceStorage storage _s,
        uint256 _depositId
    ) private view returns (uint256) {
        if (_depositId == 0 || _s.deposits[_depositId].consumed) {
            return 0;
        }
        return _depositId;
    }

    function _newestThirdPartyId(
        AxelarGasServiceStorage storage _s,
        bytes32 _callKey
    ) private view returns (uint256) {
        uint256 bestId = _unconsumedOrZero(
            _s,
            _s.nativeThirdPartyDeposit[_callKey]
        );
        uint256 newestTokenId = _newestTokenThirdPartyId(_s, _callKey);
        return newestTokenId > bestId ? newestTokenId : bestId;
    }

    function _newestTokenThirdPartyId(
        AxelarGasServiceStorage storage _s,
        bytes32 _callKey
    ) private view returns (uint256 bestId) {
        address[] storage tokens = _s.thirdPartyTokens[_callKey];
        uint256 len = tokens.length;
        for (uint256 i = 0; i < len; i += 1) {
            uint256 candidate = _unconsumedOrZero(
                _s,
                _s.tokenThirdPartyDeposits[_callKey][tokens[i]]
            );
            if (candidate > bestId) {
                bestId = candidate;
            }
        }
    }

    function _selectThirdPartyOrSponsor(
        AxelarGasServiceStorage storage _s,
        bytes32 _callKey,
        DispatchQuery memory _q
    ) private view returns (uint256, address, address) {
        address router = _s.gatewayRouter;
        uint256 fundedId = _findFundedThirdParty(_s, _callKey, _q);
        if (fundedId != 0) {
            return (fundedId, _s.deposits[fundedId].gasToken, router);
        }
        if (_canSponsorCoverAll(_s, _q)) {
            return (0, address(0), router);
        }
        uint256 fallbackId = _newestThirdPartyId(_s, _callKey);
        if (fallbackId != 0) {
            return (fallbackId, _s.deposits[fallbackId].gasToken, router);
        }
        return (0, address(0), router);
    }

    function _findFundedThirdParty(
        AxelarGasServiceStorage storage _s,
        bytes32 _callKey,
        DispatchQuery memory _q
    ) private view returns (uint256) {
        uint256 nativeId = _unconsumedOrZero(
            _s,
            _s.nativeThirdPartyDeposit[_callKey]
        );
        uint256 tokenMatch = _findFundedTokenThirdParty(_s, _callKey, _q);
        bool nativeFunded = nativeId != 0 &&
            _depositCoversQuote(_s, nativeId, _q);
        return _preferNewerFunded(nativeFunded ? nativeId : 0, tokenMatch);
    }

    function _preferNewerFunded(
        uint256 _firstId,
        uint256 _secondId
    ) private pure returns (uint256) {
        return _secondId > _firstId ? _secondId : _firstId;
    }

    function _findFundedTokenThirdParty(
        AxelarGasServiceStorage storage _s,
        bytes32 _callKey,
        DispatchQuery memory _q
    ) private view returns (uint256 bestId) {
        address[] storage tokens = _s.thirdPartyTokens[_callKey];
        uint256 len = tokens.length;
        for (uint256 i = 0; i < len; i += 1) {
            uint256 candidate = _unconsumedOrZero(
                _s,
                _s.tokenThirdPartyDeposits[_callKey][tokens[i]]
            );
            if (candidate > bestId && _depositCoversQuote(_s, candidate, _q)) {
                bestId = candidate;
            }
        }
    }

    function _depositCoversQuote(
        AxelarGasServiceStorage storage _s,
        uint256 _depositId,
        DispatchQuery memory _q
    ) private view returns (bool) {
        GasDepositView storage dep = _s.deposits[_depositId];
        (bool ok, uint256 fee) = _tryQuoteRouter(
            _s.gatewayRouter,
            _q,
            dep.gasToken
        );
        if (!ok) {
            return false;
        }
        uint256 available = dep.gasToken == address(0)
            ? dep.amount + _sponsorAvailable(_s)
            : dep.amount;
        return available >= fee;
    }

    function _canSponsorCoverAll(
        AxelarGasServiceStorage storage _s,
        DispatchQuery memory _q
    ) private view returns (bool) {
        uint256 sponsor = _sponsorAvailable(_s);
        (bool ok, uint256 fee) = _tryQuoteRouter(
            _s.gatewayRouter,
            _q,
            address(0)
        );
        return ok && sponsor >= fee;
    }

    function _sponsorAvailable(
        AxelarGasServiceStorage storage _s
    ) private view returns (uint256) {
        return _s.gasSponsoringEnabled ? _s.sponsoredNativeBalance : 0;
    }

    function _tryQuoteRouter(
        address _router,
        DispatchQuery memory _q,
        address _feeToken
    ) private view returns (bool ok, uint256 fee) {
        try
            IAxelarGatewayRouter(_router).quoteDispatchBody(
                _q.domain,
                _q.body,
                _router,
                _feeToken
            )
        returns (uint256 quoted) {
            return (true, quoted);
        } catch {
            return (false, 0);
        }
    }

    // ============ Hook Tree Fee-Token Resolution ============

    function _trimCollectorSet(
        CollectorSet memory _set
    )
        private
        pure
        returns (
            address[] memory collectors,
            uint256[] memory amounts,
            uint256 totalFee
        )
    {
        uint256 len = _set.count;
        collectors = new address[](len);
        amounts = new uint256[](len);
        for (uint256 i = 0; i < len; i += 1) {
            collectors[i] = _set.hooks[i];
            amounts[i] = _set.amounts[i];
        }
        return (collectors, amounts, _set.total);
    }

    function _tryBuildTokenCollectorSet(
        address _router,
        uint32 _domain,
        bytes32 _remoteRouter,
        bytes memory _body,
        bytes memory _metadata,
        address _effectiveHook
    ) private view returns (CollectorSet memory set) {
        IMailbox mbox = IMailboxView(_router).mailbox();
        bytes memory message = Message.formatMessageMemory(
            MAILBOX_VERSION,
            mbox.nonce(),
            mbox.localDomain(),
            _router.addressToBytes32(),
            _domain,
            _remoteRouter,
            _body
        );
        set.hooks = new address[](MAX_COLLECTORS);
        set.amounts = new uint256[](MAX_COLLECTORS);
        set.ok = true;

        address hookAddr = _effectiveHook == address(0)
            ? address(mbox.defaultHook())
            : _effectiveHook;

        _walkHook(
            address(mbox.requiredHook()),
            _domain,
            _metadata,
            message,
            0,
            set
        );
        _walkHook(hookAddr, _domain, _metadata, message, 0, set);
    }

    function _walkHook(
        address _hook,
        uint32 _domain,
        bytes memory _metadata,
        bytes memory _message,
        uint256 _depth,
        CollectorSet memory _set
    ) private view {
        if (!_set.ok) {
            return;
        }
        (bool supported, uint8 hType) = _inspectHook(_hook, _metadata, _depth);
        if (!supported) {
            _markCollectorFailure(_set, _hook);
            return;
        }
        _dispatchHookWalk(
            _hook,
            hType,
            _domain,
            _metadata,
            _message,
            _depth,
            _set
        );
    }

    function _dispatchHookWalk(
        address _hook,
        uint8 _hType,
        uint32 _domain,
        bytes memory _metadata,
        bytes memory _message,
        uint256 _depth,
        CollectorSet memory _set
    ) private view {
        if (_hType == uint8(IPostDispatchHook.HookTypes.AGGREGATION)) {
            _walkAggregationHook(
                _hook,
                _domain,
                _metadata,
                _message,
                _depth + 1,
                _set
            );
            return;
        }
        if (_isRoutingHookType(_hType)) {
            _walkRoutingHook(
                _hook,
                _hType,
                _domain,
                _metadata,
                _message,
                _depth + 1,
                _set
            );
            return;
        }
        _walkLeafHook(_hook, _hType, _metadata, _message, _set);
    }

    function _inspectHook(
        address _hook,
        bytes memory _metadata,
        uint256 _depth
    ) private view returns (bool ok, uint8 hType) {
        if (_hook == address(0) || _depth > MAX_HOOK_DEPTH) {
            return (false, 0);
        }
        (bool metaOk, uint256 metaWord) = _staticCallWord(
            _hook,
            abi.encodeCall(IPostDispatchHook.supportsMetadata, (_metadata))
        );
        if (!metaOk || metaWord == 0) {
            return (false, 0);
        }
        (bool typeOk, uint256 typeWord) = _staticCallWord(
            _hook,
            abi.encodeCall(IPostDispatchHook.hookType, ())
        );
        return (typeOk, uint8(typeWord));
    }

    function _walkAggregationHook(
        address _hook,
        uint32 _domain,
        bytes memory _metadata,
        bytes memory _message,
        uint256 _nextDepth,
        CollectorSet memory _set
    ) private view {
        (bool ok, bytes memory ret) = _hook.staticcall(
            abi.encodeWithSelector(AGG_HOOKS_SELECTOR, _message)
        );
        (bool decoded, address[] memory children) = _decodeAggregationChildren(
            ok,
            ret
        );
        if (!decoded) {
            _markCollectorFailure(_set, _hook);
            return;
        }
        for (uint256 i = 0; i < children.length; i += 1) {
            _walkHook(
                children[i],
                _domain,
                _metadata,
                _message,
                _nextDepth,
                _set
            );
        }
    }

    function _decodeAggregationChildren(
        bool _callOk,
        bytes memory _ret
    ) private pure returns (bool ok, address[] memory arr) {
        if (!_callOk) {
            return (false, arr);
        }
        (bool headerOk, uint256 dataPtr, uint256 len) = _parseArrayHeader(_ret);
        if (!headerOk) {
            return (false, arr);
        }
        return _readAddressWords(dataPtr, len);
    }

    function _parseArrayHeader(
        bytes memory _ret
    ) private pure returns (bool ok, uint256 dataPtr, uint256 len) {
        if (_ret.length < 64) {
            return (false, 0, 0);
        }
        uint256 offset;
        assembly {
            offset := mload(add(_ret, 32))
        }
        if (offset > _ret.length - 32) {
            return (false, 0, 0);
        }
        assembly {
            dataPtr := add(add(_ret, 64), offset)
            len := mload(sub(dataPtr, 32))
        }
        ok = len <= (_ret.length - offset - 32) / 32;
    }

    function _readAddressWords(
        uint256 _dataPtr,
        uint256 _len
    ) private pure returns (bool ok, address[] memory arr) {
        arr = new address[](_len);
        for (uint256 i = 0; i < _len; i += 1) {
            uint256 word;
            assembly {
                word := mload(add(_dataPtr, mul(i, 32)))
            }
            if (word > type(uint160).max) {
                return (false, arr);
            }
            arr[i] = address(uint160(word));
        }
        return (true, arr);
    }

    function _walkRoutingHook(
        address _hook,
        uint8 _hType,
        uint32 _domain,
        bytes memory _metadata,
        bytes memory _message,
        uint256 _nextDepth,
        CollectorSet memory _set
    ) private view {
        address child = _resolveRoutedChild(_hook, _hType, _domain);
        if (child == address(0)) {
            _markCollectorFailure(_set, _hook);
            return;
        }
        _walkHook(child, _domain, _metadata, _message, _nextDepth, _set);
    }

    function _resolveRoutedChild(
        address _hook,
        uint8 _hType,
        uint32 _domain
    ) private view returns (address child) {
        (, uint256 word) = _staticCallWord(
            _hook,
            abi.encodeWithSelector(ROUTING_HOOKS_SELECTOR, _domain)
        );
        child = address(uint160(word));
        if (
            child == address(0) &&
            _hType == uint8(IPostDispatchHook.HookTypes.FALLBACK_ROUTING)
        ) {
            (, uint256 fbWord) = _staticCallWord(
                _hook,
                abi.encodeWithSelector(FALLBACK_HOOK_SELECTOR)
            );
            child = address(uint160(fbWord));
        }
    }

    function _walkLeafHook(
        address _hook,
        uint8 _hType,
        bytes memory _metadata,
        bytes memory _message,
        CollectorSet memory _set
    ) private view {
        (bool ok, uint256 fee) = _staticCallWord(
            _hook,
            abi.encodeCall(
                IPostDispatchHook.quoteDispatch,
                (_metadata, _message)
            )
        );
        if (!ok) {
            _markCollectorFailure(_set, _hook);
            return;
        }
        if (fee == 0) {
            return;
        }
        _recordPositiveLeaf(_hook, _hType, fee, _set);
    }

    function _recordPositiveLeaf(
        address _hook,
        uint8 _hType,
        uint256 _fee,
        CollectorSet memory _set
    ) private pure {
        if (
            _hType !=
            uint8(IPostDispatchHook.HookTypes.INTERCHAIN_GAS_PAYMASTER)
        ) {
            _markCollectorFailure(_set, _hook);
            return;
        }
        _addCollectorAmount(_set, _hook, _fee);
    }

    function _addCollectorAmount(
        CollectorSet memory _set,
        address _hook,
        uint256 _fee
    ) private pure {
        _set.total += _fee;
        for (uint256 i = 0; i < _set.count; i += 1) {
            if (_set.hooks[i] == _hook) {
                _set.amounts[i] += _fee;
                return;
            }
        }
        if (_set.count == _set.hooks.length) {
            _markCollectorFailure(_set, _hook);
            return;
        }
        _set.hooks[_set.count] = _hook;
        _set.amounts[_set.count] = _fee;
        _set.count += 1;
    }

    function _markCollectorFailure(
        CollectorSet memory _set,
        address _hook
    ) private pure {
        _set.ok = false;
        _set.failedHook = _hook;
    }

    function _isRoutingHookType(uint8 _hType) private pure returns (bool) {
        return
            _hType == uint8(IPostDispatchHook.HookTypes.ROUTING) ||
            _hType == uint8(IPostDispatchHook.HookTypes.FALLBACK_ROUTING);
    }

    function _staticCallWord(
        address _target,
        bytes memory _calldata
    ) private view returns (bool ok, uint256 word) {
        bytes memory ret;
        (ok, ret) = _target.staticcall(_calldata);
        if (!ok || ret.length != 32) {
            return (false, 0);
        }
        assembly {
            word := mload(add(ret, 32))
        }
    }

    // ============ Queue & Settlement Helpers ============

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

    function _popExpectedDeposit(
        bytes32 _callKey,
        uint256 _expectedDepositId
    ) private {
        AxelarGasServiceStorage storage s = _storage();
        if (_expectedDepositId == 0) {
            _requireNoSelfDeposit(s, _callKey);
            return;
        }
        bool popped = _tryPopExpectedSelf(s, _callKey, _expectedDepositId) ||
            _tryPopExpectedThirdParty(s, _callKey, _expectedDepositId);
        if (!popped) {
            revert DepositNotFound(_expectedDepositId);
        }
    }

    function _requireNoSelfDeposit(
        AxelarGasServiceStorage storage _s,
        bytes32 _callKey
    ) private view {
        if (_peekQueue(_s.selfDeposits[_callKey]) != 0) {
            revert DepositNotFound(0);
        }
    }

    function _tryPopExpectedSelf(
        AxelarGasServiceStorage storage _s,
        bytes32 _callKey,
        uint256 _expectedId
    ) private returns (bool) {
        if (_peekQueue(_s.selfDeposits[_callKey]) != _expectedId) {
            return false;
        }
        _popFromQueue(_s.selfDeposits[_callKey]);
        return true;
    }

    function _tryPopExpectedThirdParty(
        AxelarGasServiceStorage storage _s,
        bytes32 _callKey,
        uint256 _expectedId
    ) private returns (bool) {
        GasDepositView storage dep = _s.deposits[_expectedId];
        if (dep.payer == address(0) || dep.consumed) {
            return false;
        }
        if (_getThirdPartySlot(_s, _callKey, dep.gasToken) != _expectedId) {
            return false;
        }
        delete _s.depositCallKeys[_expectedId];
        _clearThirdPartySlot(_s, _callKey, dep.gasToken);
        return true;
    }

    function _clearThirdPartySlot(
        AxelarGasServiceStorage storage _s,
        bytes32 _callKey,
        address _gasToken
    ) private {
        if (_gasToken == address(0)) {
            delete _s.nativeThirdPartyDeposit[_callKey];
            return;
        }
        delete _s.tokenThirdPartyDeposits[_callKey][_gasToken];
        _removeLiveThirdPartyToken(_s, _callKey, _gasToken);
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
            _transferBoundedOut(token, msg.sender, _requiredFee, true);
        }
        uint256 excess = deposited - _requiredFee;
        if (excess > 0) {
            _transferBoundedOut(token, refundTarget, excess, true);
        }
        emit GasDepositConsumed(_depositId, _requiredFee, excess);
    }

    function _transferBoundedOut(
        address _token,
        address _to,
        uint256 _amount,
        bool _requireFullReceipt
    ) private {
        uint256 selfBefore = IERC20(_token).balanceOf(address(this));
        uint256 toBefore = _snapshotRecipient(_token, _to, _requireFullReceipt);
        IERC20(_token).safeTransfer(_to, _amount);

        uint256 selfLoss = _balanceDrop(
            selfBefore,
            IERC20(_token).balanceOf(address(this))
        );
        if (_requireFullReceipt) {
            _verifyFullReceipt(_token, _to, toBefore, _amount, selfLoss);
        }
        _verifyMaxDebit(_token, _to, _amount, selfLoss);
    }

    function _snapshotRecipient(
        address _token,
        address _to,
        bool _requireFullReceipt
    ) private view returns (uint256) {
        if (!_requireFullReceipt || _to == address(this)) {
            return 0;
        }
        return IERC20(_token).balanceOf(_to);
    }

    function _verifyFullReceipt(
        address _token,
        address _to,
        uint256 _toBefore,
        uint256 _expected,
        uint256 _selfLoss
    ) private view {
        uint256 received = _computeReceived(
            _token,
            _to,
            _toBefore,
            _expected,
            _selfLoss
        );
        if (received < _expected) {
            revert UnsupportedFeeOnTransferToken(_token, _expected, received);
        }
    }

    function _computeReceived(
        address _token,
        address _to,
        uint256 _toBefore,
        uint256 _expected,
        uint256 _selfLoss
    ) private view returns (uint256) {
        if (_to == address(this)) {
            return _balanceDrop(_expected, _selfLoss);
        }
        return _balanceDrop(IERC20(_token).balanceOf(_to), _toBefore);
    }

    function _verifyMaxDebit(
        address _token,
        address _to,
        uint256 _amount,
        uint256 _selfLoss
    ) private view {
        uint256 maxLoss = _to == address(this) ? 0 : _amount;
        if (_selfLoss > maxLoss) {
            revert ExcessiveTokenDebit(_token, maxLoss, _selfLoss);
        }
    }

    function _balanceDrop(
        uint256 _high,
        uint256 _low
    ) private pure returns (uint256) {
        return _high > _low ? _high - _low : 0;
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
