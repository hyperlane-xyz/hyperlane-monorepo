// SPDX-License-Identifier: MIT OR Apache-2.0
pragma solidity >=0.8.24;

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

// ============ Internal Imports ============
import {MailboxClient} from "../../client/MailboxClient.sol";
import {StandardHookMetadata} from "../../hooks/libs/StandardHookMetadata.sol";
import {IInterchainSecurityModule} from "../../interfaces/IInterchainSecurityModule.sol";
import {ISafe} from "../../interfaces/ISafe.sol";
import {IPostDispatchHook} from "../../interfaces/hooks/IPostDispatchHook.sol";
import {IAvatar, IModuleGuard} from "../../interfaces/zodiac/IAvatar.sol";
import {IZodiacHyperlaneModule} from "../../interfaces/zodiac/IZodiacHyperlaneModule.sol";
import {AbstractRoutingIsm} from "../../isms/routing/AbstractRoutingIsm.sol";
import {EnumerableDomainSet} from "../../libs/EnumerableDomainSet.sol";
import {Message} from "../../libs/Message.sol";
import {ReentrancyGuardTransient} from "../../libs/ReentrancyGuardTransient.sol";
import {TypeCasts} from "../../libs/TypeCasts.sol";
import {ZodiacHyperlaneMessage} from "./libs/ZodiacHyperlaneMessage.sol";

// ============ External Imports ============
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Address} from "@openzeppelin/contracts/utils/Address.sol";
import {IERC165} from "@openzeppelin/contracts/utils/introspection/IERC165.sol";
import {EnumerableSet} from "@openzeppelin/contracts/utils/structs/EnumerableSet.sol";

/**
 * @title ZodiacHyperlaneModule
 * @notice Gnosis Safe / Zodiac module enabling interchain Safe governance and execution via Hyperlane.
 * @dev Supports both direct origin `Mailbox.dispatch` (from EVM Safes/Governors or non-EVM `bytes32`
 *      multisigs) and bidirectional Safe-to-Safe dispatch (`dispatchTransaction` / `dispatchTransactions`).
 *      Inbound verification routes dynamically via `AbstractRoutingIsm` across 4 trust tiers configured
 *      exclusively by `owner`: `(origin, sender)` ISM -> `origin` domain ISM -> module ISM -> `mailbox.defaultIsm()`.
 *      `DelegateCall` execution is disabled by default (`delegateCallAllowed == false`) and optional
 *      Zodiac `IModuleGuard` hooks (`checkModuleTransaction` / `checkAfterModuleExecution`) are supported.
 */
contract ZodiacHyperlaneModule is
    MailboxClient,
    EnumerableDomainSet,
    AbstractRoutingIsm,
    ReentrancyGuardTransient,
    IZodiacHyperlaneModule
{
    using EnumerableSet for EnumerableSet.Bytes32Set;
    using Message for bytes;
    using SafeERC20 for IERC20;
    using StandardHookMetadata for bytes;
    using TypeCasts for address;
    using TypeCasts for bytes32;

    // ============ Public Storage ============

    /// @notice Safe (or ultimate Avatar) holding assets and governance authority.
    address public override avatar;

    /// @notice Emergency pause flag halting inbound interchain execution.
    bool public override paused;

    /// @notice Policy flag governing whether `ISafe.Operation.DelegateCall` is permitted.
    bool public override delegateCallAllowed;

    /// @notice Immediate `IAvatar` target (`avatar` directly, or an upstream Zodiac Modifier).
    address public override target;

    /// @notice Optional Zodiac `IModuleGuard` enforcing pre/post transaction checks.
    address public override guard;

    /// @notice Monotonically increasing count of executed inbound interchain batches.
    uint256 public override executedBatchCount;

    /// @notice Per-origin-domain custom ISM overrides.
    mapping(uint32 originDomain => address ism) public domainIsms;

    /// @notice Per-(origin-domain, sender) custom ISM overrides.
    mapping(uint32 originDomain => mapping(bytes32 sender => address ism))
        public senderIsms;

    /// @notice Default destination `ZodiacHyperlaneModule` recipients for outbound dispatches.
    mapping(uint32 destinationDomain => bytes32 remoteModule)
        public remoteModules;

    // ============ Private Storage ============

    mapping(uint32 originDomain => EnumerableSet.Bytes32Set controllersSet)
        private _authorizedControllers;

    // ============ Upgrade Gap ============

    uint256[42] private __GAP;

    // ============ Modifiers ============

    modifier onlyAvatarOrOwner() {
        _checkAvatarOrOwner();
        _;
    }

    // ============ Constructor & Initializers ============

    constructor(address _mailbox) MailboxClient(_mailbox) {}

    /**
     * @notice Initializes the module for Hyperlane proxy or direct deployments.
     * @param _owner Address with administrative control (typically `_avatar` or a timelock).
     * @param _avatar Ultimate Safe / Avatar address.
     * @param _target Immediate `IAvatar` called via `execTransactionFromModule` (`_avatar` or a Zodiac Modifier).
     * @param _hook Optional outbound post-dispatch hook (`address(0)` uses `mailbox.defaultHook()`).
     * @param _ism Optional module-wide ISM (`address(0)` falls back to `mailbox.defaultIsm()`).
     * @param _initialControllers Initial list of `(domain, controller)` pairs authorized to execute.
     */
    function initialize(
        address _owner,
        address _avatar,
        address _target,
        address _hook,
        address _ism,
        ControllerConfig[] calldata _initialControllers
    ) external initializer {
        _setupModule(_owner, _avatar, _target, _hook, _ism);
        uint256 _len = _initialControllers.length;
        for (uint256 i = 0; i < _len; ) {
            _authorizeController(
                _initialControllers[i].domain,
                _initialControllers[i].controller
            );
            unchecked {
                ++i;
            }
        }
    }

    /**
     * @notice Zodiac `ModuleProxyFactory` (`FactoryFriendly`) ABI-encoded initialization entrypoint.
     * @param _initializeParams `abi.encode(owner, avatar, target, hook, ism, initialControllers)`.
     */
    function setUp(bytes memory _initializeParams) external initializer {
        (
            address _owner,
            address _avatar,
            address _target,
            address _hook,
            address _ism,
            ControllerConfig[] memory _initialControllers
        ) = abi.decode(
                _initializeParams,
                (
                    address,
                    address,
                    address,
                    address,
                    address,
                    ControllerConfig[]
                )
            );
        _setupModule(_owner, _avatar, _target, _hook, _ism);
        uint256 _len = _initialControllers.length;
        for (uint256 i = 0; i < _len; ) {
            _authorizeController(
                _initialControllers[i].domain,
                _initialControllers[i].controller
            );
            unchecked {
                ++i;
            }
        }
    }

    // ============ ISM Routing Functions ============

    /**
     * @notice Directs `Mailbox.recipientIsm` to this module's `AbstractRoutingIsm` router.
     */
    function interchainSecurityModule()
        external
        view
        override
        returns (IInterchainSecurityModule)
    {
        return IInterchainSecurityModule(address(this));
    }

    /**
     * @notice Resolves the ISM verifying `_message` using the 4-tier owner-configured hierarchy.
     * @param _message Raw Hyperlane message envelope.
     * @return Resolved `IInterchainSecurityModule` contract.
     */
    function route(
        bytes calldata _message
    ) public view override returns (IInterchainSecurityModule) {
        address _scopedIsm = _resolveScopedIsm(
            _message.origin(),
            _message.sender()
        );
        if (_scopedIsm != address(0)) {
            return IInterchainSecurityModule(_scopedIsm);
        }
        return _resolveFallbackIsm();
    }

    // ============ Inbound Message Handling ============

    /**
     * @notice Processes an authenticated Hyperlane message and executes its `Tx[]` batch on `target`.
     * @dev Reverts atomically if the module is paused, `_sender` is unauthorized on `_origin`,
     *      `targetAvatar` mismatches `avatar`, `DelegateCall` is disallowed, a guard check fails,
     *      or any transaction in the batch fails on `IAvatar(target)`.
     */
    function handle(
        uint32 _origin,
        bytes32 _sender,
        bytes calldata _message
    ) external payable override onlyMailbox nonReentrant {
        _requireActiveAndAuthorized(_origin, _sender);

        (bytes32 _targetAvatar, Tx[] memory _txs) = ZodiacHyperlaneMessage
            .decode(_message);
        _validateTargetAvatar(_targetAvatar);

        uint256 _batchIndex = ++executedBatchCount;
        if (msg.value > 0) {
            Address.sendValue(payable(avatar), msg.value);
        }

        uint256 _len = _txs.length;
        for (uint256 i = 0; i < _len; ) {
            _executeModuleTx(_origin, _sender, _batchIndex, i, _txs[i]);
            unchecked {
                ++i;
            }
        }

        emit InterchainBatchExecuted(
            _batchIndex,
            _origin,
            _sender,
            avatar,
            target,
            _len
        );
    }

    // ============ Outbound Dispatch & Quoting ============

    /**
     * @inheritdoc IZodiacHyperlaneModule
     */
    function dispatchTransaction(
        uint32 _destination,
        address _to,
        uint256 _value,
        bytes calldata _data,
        ISafe.Operation _operation
    ) external payable override onlyAvatarOrOwner returns (bytes32 _messageId) {
        bytes32 _recipient = _mustHaveRemoteModule(_destination);
        bytes memory _body = ZodiacHyperlaneMessage.encodeSingle(
            bytes32(0),
            _to,
            _value,
            _data,
            _operation
        );
        return
            _dispatchPayload(
                _destination,
                _recipient,
                bytes32(0),
                _body,
                "",
                hook,
                1
            );
    }

    /**
     * @inheritdoc IZodiacHyperlaneModule
     */
    function dispatchTransactions(
        uint32 _destination,
        Tx[] calldata _txs
    ) external payable override onlyAvatarOrOwner returns (bytes32 _messageId) {
        bytes32 _recipient = _mustHaveRemoteModule(_destination);
        bytes memory _body = ZodiacHyperlaneMessage.encode(bytes32(0), _txs);
        return
            _dispatchPayload(
                _destination,
                _recipient,
                bytes32(0),
                _body,
                "",
                hook,
                _txs.length
            );
    }

    /**
     * @inheritdoc IZodiacHyperlaneModule
     */
    function dispatchTransactions(
        uint32 _destination,
        bytes32 _recipientModule,
        bytes32 _targetAvatar,
        Tx[] calldata _txs,
        bytes calldata _hookMetadata,
        IPostDispatchHook _hook
    ) external payable override onlyAvatarOrOwner returns (bytes32 _messageId) {
        if (_recipientModule == bytes32(0)) {
            revert NoRemoteModuleConfigured(_destination);
        }
        bytes memory _body = ZodiacHyperlaneMessage.encode(_targetAvatar, _txs);
        return
            _dispatchPayload(
                _destination,
                _recipientModule,
                _targetAvatar,
                _body,
                _hookMetadata,
                _hook,
                _txs.length
            );
    }

    /**
     * @inheritdoc IZodiacHyperlaneModule
     */
    function quoteDispatch(
        uint32 _destination,
        Tx[] calldata _txs
    ) external view override returns (uint256 _fee) {
        bytes32 _recipient = _mustHaveRemoteModule(_destination);
        bytes memory _body = ZodiacHyperlaneMessage.encode(bytes32(0), _txs);
        return mailbox.quoteDispatch(_destination, _recipient, _body, "", hook);
    }

    /**
     * @inheritdoc IZodiacHyperlaneModule
     */
    function quoteDispatch(
        uint32 _destination,
        bytes32 _recipientModule,
        bytes32 _targetAvatar,
        Tx[] calldata _txs,
        bytes calldata _hookMetadata,
        IPostDispatchHook _hook
    ) public view override returns (uint256 _fee) {
        if (_recipientModule == bytes32(0)) {
            revert NoRemoteModuleConfigured(_destination);
        }
        bytes memory _body = ZodiacHyperlaneMessage.encode(_targetAvatar, _txs);
        return
            mailbox.quoteDispatch(
                _destination,
                _recipientModule,
                _body,
                _hookMetadata,
                _hook
            );
    }

    /**
     * @notice Approves an ERC-20 fee token for a post-dispatch hook to pull during `dispatchTransactions`.
     * @param _feeToken ERC-20 token used by the fee hook.
     * @param _feeHook Hook contract spending the fee token.
     */
    function approveFeeTokenForHook(
        address _feeToken,
        address _feeHook
    ) external onlyAvatarOrOwner {
        IERC20(_feeToken).forceApprove(_feeHook, type(uint256).max);
    }

    /**
     * @notice Encodes a `ZodiacHyperlaneMessage` body for callers dispatching directly via `Mailbox.dispatch`.
     * @param _targetAvatar Optional pinned destination Safe (`bytes32(0)` accepts recipient default).
     * @param _txs Non-empty ordered list of transactions.
     * @return Formatted message body.
     */
    function encodeMessage(
        bytes32 _targetAvatar,
        Tx[] calldata _txs
    ) external pure returns (bytes memory) {
        return ZodiacHyperlaneMessage.encode(_targetAvatar, _txs);
    }

    // ============ Governance & Configuration (onlyOwner) ============

    /**
     * @notice Updates the Safe / Avatar address.
     */
    function setAvatar(address _avatar) external onlyOwner {
        if (_avatar == address(0)) revert InvalidAvatar();
        address _previous = avatar;
        avatar = _avatar;
        emit AvatarSet(_previous, _avatar);
    }

    /**
     * @notice Updates the immediate `IAvatar` target (`avatar` or an upstream Zodiac Modifier).
     */
    function setTarget(address _target) external onlyOwner {
        if (_target == address(0)) revert InvalidTarget();
        address _previous = target;
        target = _target;
        emit TargetSet(_previous, _target);
    }

    /**
     * @notice Sets or clears (`address(0)`) the Zodiac `IModuleGuard` contract.
     */
    function setGuard(address _guard) external onlyOwner {
        if (_guard != address(0)) {
            _requireValidGuard(_guard);
        }
        guard = _guard;
        emit ChangedGuard(_guard);
    }

    /**
     * @notice Enables or disables `ISafe.Operation.DelegateCall` execution.
     */
    function setDelegateCallAllowed(bool _allowed) external onlyOwner {
        delegateCallAllowed = _allowed;
        emit DelegateCallAllowedSet(_allowed);
    }

    /**
     * @notice Pauses inbound interchain execution.
     */
    function pause() external onlyOwner {
        paused = true;
        emit Paused(msg.sender);
    }

    /**
     * @notice Resumes inbound interchain execution.
     */
    function unpause() external onlyOwner {
        paused = false;
        emit Unpaused(msg.sender);
    }

    /**
     * @notice Authorizes a `bytes32` controller on `_domain` (supports EVM and non-EVM 32-byte addresses).
     */
    function authorizeController(
        uint32 _domain,
        bytes32 _controller
    ) external onlyOwner {
        _authorizeController(_domain, _controller);
    }

    /**
     * @notice Authorizes an EVM controller address on `_domain`.
     */
    function authorizeController(
        uint32 _domain,
        address _controller
    ) external onlyOwner {
        _authorizeController(_domain, _controller.addressToBytes32());
    }

    /**
     * @notice Authorizes multiple `(domain, controller)` pairs in a single transaction.
     */
    function authorizeControllers(
        ControllerConfig[] calldata _configs
    ) external onlyOwner {
        uint256 _len = _configs.length;
        for (uint256 i = 0; i < _len; ) {
            _authorizeController(_configs[i].domain, _configs[i].controller);
            unchecked {
                ++i;
            }
        }
    }

    /**
     * @notice Revokes an authorized `bytes32` controller on `_domain`.
     */
    function revokeController(
        uint32 _domain,
        bytes32 _controller
    ) external onlyOwner {
        _revokeController(_domain, _controller);
    }

    /**
     * @notice Revokes an authorized EVM controller address on `_domain`.
     */
    function revokeController(
        uint32 _domain,
        address _controller
    ) external onlyOwner {
        _revokeController(_domain, _controller.addressToBytes32());
    }

    /**
     * @notice Revokes multiple `(domain, controller)` pairs in a single transaction.
     */
    function revokeControllers(
        ControllerConfig[] calldata _configs
    ) external onlyOwner {
        uint256 _len = _configs.length;
        for (uint256 i = 0; i < _len; ) {
            _revokeController(_configs[i].domain, _configs[i].controller);
            unchecked {
                ++i;
            }
        }
    }

    /**
     * @notice Sets or clears (`address(0)`) the custom ISM for `_domain`.
     */
    function setDomainIsm(uint32 _domain, address _ism) external onlyOwner {
        _setDomainIsm(_domain, _ism);
    }

    /**
     * @notice Batch-configures per-domain custom ISMs.
     */
    function setDomainIsms(
        DomainIsmConfig[] calldata _configs
    ) external onlyOwner {
        uint256 _len = _configs.length;
        for (uint256 i = 0; i < _len; ) {
            _setDomainIsm(_configs[i].domain, _configs[i].ism);
            unchecked {
                ++i;
            }
        }
    }

    /**
     * @notice Sets or clears (`address(0)`) the custom ISM for `(_domain, _sender)`.
     */
    function setSenderIsm(
        uint32 _domain,
        bytes32 _sender,
        address _ism
    ) external onlyOwner {
        _setSenderIsm(_domain, _sender, _ism);
    }

    /**
     * @notice Batch-configures per-(domain, sender) custom ISMs.
     */
    function setSenderIsms(
        SenderIsmConfig[] calldata _configs
    ) external onlyOwner {
        uint256 _len = _configs.length;
        for (uint256 i = 0; i < _len; ) {
            _setSenderIsm(
                _configs[i].domain,
                _configs[i].sender,
                _configs[i].ism
            );
            unchecked {
                ++i;
            }
        }
    }

    /**
     * @notice Sets or clears (`bytes32(0)`) the default remote `ZodiacHyperlaneModule` on `_destination`.
     */
    function setRemoteModule(
        uint32 _destination,
        bytes32 _remoteModule
    ) external onlyOwner {
        remoteModules[_destination] = _remoteModule;
        _syncDomain(_destination);
        emit RemoteModuleSet(_destination, _remoteModule);
    }

    // ============ Views ============

    /**
     * @inheritdoc IZodiacHyperlaneModule
     */
    function controllers(
        uint32 _domain
    ) external view override returns (bytes32[] memory) {
        return _authorizedControllers[_domain].values();
    }

    /**
     * @inheritdoc IZodiacHyperlaneModule
     */
    function isAuthorizedController(
        uint32 _domain,
        bytes32 _controller
    ) public view override returns (bool) {
        return _authorizedControllers[_domain].contains(_controller);
    }

    /**
     * @inheritdoc IZodiacHyperlaneModule
     */
    function isAuthorizedController(
        uint32 _domain,
        address _controller
    ) external view override returns (bool) {
        return
            _authorizedControllers[_domain].contains(
                _controller.addressToBytes32()
            );
    }

    // ============ Internal Helpers ============

    function _setupModule(
        address _owner,
        address _avatar,
        address _target,
        address _hook,
        address _ism
    ) internal {
        _validateSetupAddresses(_owner, _avatar, _target);
        if (_ism == address(this)) revert InvalidIsm(_ism);

        _MailboxClient_initialize(_hook, _ism, _owner);

        avatar = _avatar;
        target = _target;

        emit AvatarSet(address(0), _avatar);
        emit TargetSet(address(0), _target);
        emit ZodiacHyperlaneModuleSetup(msg.sender, _owner, _avatar, _target);
    }

    function _validateSetupAddresses(
        address _owner,
        address _avatar,
        address _target
    ) internal pure {
        if (_owner == address(0)) revert InvalidOwner();
        if (_avatar == address(0)) revert InvalidAvatar();
        if (_target == address(0)) revert InvalidTarget();
    }

    function _checkAvatarOrOwner() internal view {
        if (msg.sender != avatar && msg.sender != owner()) {
            revert UnauthorizedDispatcher(msg.sender);
        }
    }

    function _requireActiveAndAuthorized(
        uint32 _origin,
        bytes32 _sender
    ) internal view {
        if (paused) revert ModulePaused();
        if (!_authorizedControllers[_origin].contains(_sender)) {
            revert UnauthorizedController(_origin, _sender);
        }
    }

    function _validateTargetAvatar(bytes32 _targetAvatar) internal view {
        if (_targetAvatar == bytes32(0)) return;
        address _expected = _targetAvatar.bytes32ToAddress();
        if (_expected != avatar) {
            revert UnexpectedAvatar(_expected, avatar);
        }
    }

    function _executeModuleTx(
        uint32 _origin,
        bytes32 _sender,
        uint256 _batchIndex,
        uint256 _txIndex,
        Tx memory _tx
    ) internal {
        _validateTxPolicy(_txIndex, _tx);

        (address _guard, bytes32 _guardHash) = _preCheckGuard(_tx);

        bool _success = IAvatar(target).execTransactionFromModule(
            _tx.to,
            _tx.value,
            _tx.data,
            _tx.operation
        );
        if (!_success) {
            revert ModuleTransactionFailed(
                _txIndex,
                _tx.to,
                _tx.value,
                _tx.operation
            );
        }

        if (_guard != address(0)) {
            IModuleGuard(_guard).checkAfterModuleExecution(_guardHash, true);
        }

        emit InterchainTransactionExecuted(
            _batchIndex,
            _txIndex,
            _origin,
            _sender,
            _tx.to,
            _tx.value,
            _tx.operation
        );
    }

    function _validateTxPolicy(uint256 _txIndex, Tx memory _tx) internal view {
        if (paused) revert ModulePaused();
        if (
            _tx.operation == ISafe.Operation.DelegateCall &&
            !delegateCallAllowed
        ) {
            revert DelegateCallNotAllowed(_txIndex, _tx.to);
        }
    }

    function _preCheckGuard(
        Tx memory _tx
    ) internal returns (address _guard, bytes32 _guardHash) {
        _guard = guard;
        if (_guard != address(0)) {
            _guardHash = IModuleGuard(_guard).checkModuleTransaction(
                _tx.to,
                _tx.value,
                _tx.data,
                _tx.operation,
                address(this)
            );
        }
    }

    function _dispatchPayload(
        uint32 _destination,
        bytes32 _recipientModule,
        bytes32 _targetAvatar,
        bytes memory _body,
        bytes memory _hookMetadata,
        IPostDispatchHook _hook,
        uint256 _txCount
    ) internal returns (bytes32 _messageId) {
        IPostDispatchHook _effectiveHook = _resolveHook(_hook);
        (
            address _feeToken,
            uint256 _balanceBefore
        ) = _collectAndApproveFeeToken(
                _destination,
                _recipientModule,
                _body,
                _hookMetadata,
                _effectiveHook
            );

        _messageId = mailbox.dispatch{value: msg.value}(
            _destination,
            _recipientModule,
            _body,
            _hookMetadata,
            _effectiveHook
        );

        _assertFeeTokenBalance(
            _feeToken,
            address(_effectiveHook),
            _balanceBefore
        );

        emit InterchainTransactionsDispatched(
            _messageId,
            _destination,
            _recipientModule,
            _targetAvatar,
            msg.sender,
            _txCount
        );
    }

    function _resolveHook(
        IPostDispatchHook _hook
    ) internal view returns (IPostDispatchHook) {
        return address(_hook) == address(0) ? mailbox.defaultHook() : _hook;
    }

    function _collectAndApproveFeeToken(
        uint32 _destination,
        bytes32 _recipientModule,
        bytes memory _body,
        bytes memory _hookMetadata,
        IPostDispatchHook _effectiveHook
    ) internal returns (address _feeToken, uint256 _balanceBefore) {
        _feeToken = _hookMetadata.feeToken();
        if (_feeToken == address(0)) {
            return (address(0), 0);
        }
        _balanceBefore = IERC20(_feeToken).balanceOf(address(this));
        uint256 _fee = mailbox.quoteDispatch(
            _destination,
            _recipientModule,
            _body,
            _hookMetadata,
            _effectiveHook
        );
        IERC20(_feeToken).safeTransferFrom(msg.sender, address(this), _fee);
        IERC20(_feeToken).forceApprove(address(_effectiveHook), _fee);
    }

    function _assertFeeTokenBalance(
        address _feeToken,
        address _effectiveHook,
        uint256 _balanceBefore
    ) internal {
        if (_feeToken != address(0)) {
            IERC20(_feeToken).forceApprove(_effectiveHook, 0);
            assert(
                IERC20(_feeToken).balanceOf(address(this)) == _balanceBefore
            );
        }
    }

    function _mustHaveRemoteModule(
        uint32 _destination
    ) internal view returns (bytes32 _recipient) {
        _recipient = remoteModules[_destination];
        if (_recipient == bytes32(0)) {
            revert NoRemoteModuleConfigured(_destination);
        }
    }

    function _resolveScopedIsm(
        uint32 _origin,
        bytes32 _sender
    ) internal view returns (address) {
        address _ism = senderIsms[_origin][_sender];
        if (_ism != address(0)) {
            return _ism;
        }
        return domainIsms[_origin];
    }

    function _resolveFallbackIsm()
        internal
        view
        returns (IInterchainSecurityModule)
    {
        address _moduleIsm = address(_interchainSecurityModule);
        if (_moduleIsm != address(0) && _moduleIsm != address(this)) {
            return _interchainSecurityModule;
        }
        return mailbox.defaultIsm();
    }

    function _authorizeController(
        uint32 _domain,
        bytes32 _controller
    ) internal {
        if (_controller == bytes32(0)) revert InvalidController();
        if (!_authorizedControllers[_domain].add(_controller)) {
            revert ControllerAlreadyAuthorized(_domain, _controller);
        }
        _syncDomain(_domain);
        emit ControllerAuthorized(_domain, _controller);
    }

    function _revokeController(uint32 _domain, bytes32 _controller) internal {
        if (!_authorizedControllers[_domain].remove(_controller)) {
            revert ControllerNotAuthorized(_domain, _controller);
        }
        _syncDomain(_domain);
        emit ControllerRevoked(_domain, _controller);
    }

    function _setDomainIsm(uint32 _domain, address _ism) internal {
        _validateIsmOrZero(_ism);
        domainIsms[_domain] = _ism;
        _syncDomain(_domain);
        emit DomainIsmSet(_domain, _ism);
    }

    function _setSenderIsm(
        uint32 _domain,
        bytes32 _sender,
        address _ism
    ) internal {
        if (_sender == bytes32(0)) revert InvalidController();
        _validateIsmOrZero(_ism);
        senderIsms[_domain][_sender] = _ism;
        emit SenderIsmSet(_domain, _sender, _ism);
    }

    function _validateIsmOrZero(address _ism) internal view {
        if (_ism == address(0)) return;
        if (_ism == address(this) || !Address.isContract(_ism)) {
            revert InvalidIsm(_ism);
        }
    }

    function _requireValidGuard(address _guard) internal view {
        if (!Address.isContract(_guard)) {
            revert InvalidModuleGuard(_guard);
        }
        try
            IERC165(_guard).supportsInterface(type(IModuleGuard).interfaceId)
        returns (bool _supported) {
            if (!_supported) revert InvalidModuleGuard(_guard);
        } catch {
            revert InvalidModuleGuard(_guard);
        }
    }

    function _syncDomain(uint32 _domain) internal {
        if (_isDomainActive(_domain)) {
            _addDomain(_domain);
        } else {
            _removeDomain(_domain);
        }
    }

    function _isDomainActive(uint32 _domain) internal view returns (bool) {
        if (_authorizedControllers[_domain].length() > 0) return true;
        if (domainIsms[_domain] != address(0)) return true;
        return remoteModules[_destinationDomainKey(_domain)] != bytes32(0);
    }

    function _destinationDomainKey(
        uint32 _domain
    ) private pure returns (uint32) {
        return _domain;
    }
}
