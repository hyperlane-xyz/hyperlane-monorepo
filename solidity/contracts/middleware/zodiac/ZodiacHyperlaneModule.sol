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
import {MailboxClient} from "../../client/MailboxClient.sol";
import {StandardHookMetadata} from "../../hooks/libs/StandardHookMetadata.sol";
import {IInterchainSecurityModule} from "../../interfaces/IInterchainSecurityModule.sol";
import {IMailbox} from "../../interfaces/IMailbox.sol";
import {ISafe} from "../../interfaces/ISafe.sol";
import {IPostDispatchHook} from "../../interfaces/hooks/IPostDispatchHook.sol";
import {IAvatar, IZodiacModifier, IModuleGuard} from "../../interfaces/zodiac/IAvatar.sol";
import {IZodiacHyperlaneModule} from "../../interfaces/zodiac/IZodiacHyperlaneModule.sol";
import {AbstractRoutingIsm} from "../../isms/routing/AbstractRoutingIsm.sol";
import {EnumerableDomainSet} from "../../libs/EnumerableDomainSet.sol";
import {Message} from "../../libs/Message.sol";
import {ReentrancyGuardTransient} from "../../libs/ReentrancyGuardTransient.sol";
import {TypeCasts} from "../../libs/TypeCasts.sol";
import {ZodiacHyperlaneMessage} from "./libs/ZodiacHyperlaneMessage.sol";

// ============ External Imports ============
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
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
 *      `target` must be `avatar` directly or an owner-trusted synchronous Zodiac `Modifier` (`Roles`,
 *      `Bouncer`) whose downstream `target` chain terminates at `avatar`. Standard Zodiac `Delay`
 *      modifiers are rejected heuristically, and the exact owner-configured modifier hop chain is
 *      pinned via `_bindingHash` and re-verified after `IModuleGuard` pre-checks before each call.
 *      Because `IAvatar.execTransactionFromModule` exposes no on-chain witness distinguishing
 *      synchronous execution from custom non-Delay queueing contracts that return `true`, `owner`
 *      must only configure synchronous targets so batch execution and guard checks stay atomic.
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
    using StandardHookMetadata for bytes;
    using TypeCasts for address;
    using TypeCasts for bytes32;

    // ============ Constants ============

    uint256 internal constant DEFAULT_DISPATCH_GAS_LIMIT = 50_000;
    uint256 internal constant MAX_MODIFIER_DEPTH = 8;
    uint256 internal constant MAX_FEE_SPENDERS = 16;

    bytes4 private constant _DELAY_TX_NONCE_SELECTOR =
        bytes4(keccak256("txNonce()"));
    bytes4 private constant _DELAY_QUEUE_NONCE_SELECTOR =
        bytes4(keccak256("queueNonce()"));
    bytes4 private constant _MAILBOX_VERSION_SELECTOR =
        bytes4(keccak256("VERSION()"));
    bytes4 private constant _AGGREGATION_HOOKS_SELECTOR =
        bytes4(keccak256("hooks(bytes)"));

    // ============ Internal Structs ============

    struct SpenderAccumulator {
        address[] spenders;
        uint256[] amounts;
        uint256 count;
        uint256 totalFee;
    }

    // ============ Public Storage ============

    /// @notice Safe (or ultimate Avatar) holding assets and governance authority.
    address public override avatar;

    /// @notice Emergency pause flag halting inbound interchain execution.
    bool public override paused;

    /// @notice Policy flag governing whether `ISafe.Operation.DelegateCall` is permitted.
    bool public override delegateCallAllowed;

    /// @notice Immediate synchronous `IAvatar` target (`avatar` directly, or an upstream synchronous Zodiac Modifier).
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

    bytes32 private _bindingHash;

    // ============ Upgrade Gap ============

    uint256[41] private __GAP;

    // ============ Modifiers ============

    modifier onlyAvatarOrOwner() {
        _checkAvatarOrOwner();
        _;
    }

    // ============ Constructor & Initializers ============

    constructor(address _mailbox) MailboxClient(_mailbox) {}

    /**
     * @notice Initializes the module for Hyperlane proxy or direct deployments.
     * @dev On direct deployments (`owner() != address(0)`), only the deployer may initialize.
     * @param _owner Address with administrative control (typically `_avatar` or a timelock).
     * @param _avatar Ultimate Safe / Avatar address.
     * @param _target Immediate synchronous `IAvatar` (`_avatar` or a synchronous Zodiac Modifier).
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
        _authorizeControllersCalldata(_initialControllers);
    }

    /**
     * @notice Zodiac `ModuleProxyFactory` (`FactoryFriendly`) ABI-encoded initialization entrypoint.
     * @dev On direct deployments (`owner() != address(0)`), only the deployer may initialize.
     * @param _initializeParams `abi.encode(owner, avatar, target, hook, ism, initialControllers)`.
     */
    function setUp(bytes calldata _initializeParams) external initializer {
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
     *      `targetAvatar` mismatches `avatar`, the modifier chain no longer matches `_bindingHash`
     *      after guard pre-checks, `DelegateCall` is disallowed, a guard check fails, or any
     *      transaction fails on `IAvatar(target)`.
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
            (bool _sent, ) = avatar.call{value: msg.value}("");
            if (!_sent) {
                revert ModuleTransactionFailed(
                    0,
                    avatar,
                    msg.value,
                    ISafe.Operation.Call
                );
            }
        }

        uint256 _len = _txs.length;
        for (uint256 i = 0; i < _len; ) {
            _executeModuleTx(
                _origin,
                _sender,
                _batchIndex,
                i,
                _targetAvatar,
                _txs[i]
            );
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
        return
            _dispatchPayload(
                _destination,
                remoteModules[_destination],
                bytes32(0),
                ZodiacHyperlaneMessage.encodeSingle(
                    bytes32(0),
                    _to,
                    _value,
                    _data,
                    _operation
                ),
                _defaultHookMetadata(),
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
        return
            _dispatchPayload(
                _destination,
                remoteModules[_destination],
                bytes32(0),
                _encodeCalldataBatch(bytes32(0), _txs),
                _defaultHookMetadata(),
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
        return
            _dispatchPayload(
                _destination,
                _recipientModule,
                _targetAvatar,
                _encodeCalldataBatch(_targetAvatar, _txs),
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
        return
            _quoteBody(
                _destination,
                remoteModules[_destination],
                _encodeCalldataBatch(bytes32(0), _txs),
                _defaultHookMetadata(),
                hook
            );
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
    ) external view override returns (uint256 _fee) {
        return
            _quoteBody(
                _destination,
                _recipientModule,
                _encodeCalldataBatch(_targetAvatar, _txs),
                _hookMetadata,
                _hook
            );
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
        return _encodeCalldataBatch(_targetAvatar, _txs);
    }

    // ============ Governance & Configuration (onlyOwner) ============

    /**
     * @notice Updates the Safe / Avatar address when the current `target` already resolves to `_avatar`.
     * @dev Use `setAvatarAndTarget` when migrating both `avatar` and `target` together.
     */
    function setAvatar(address _avatar) external {
        _updateBinding(_avatar, target, true, false);
    }

    /**
     * @notice Updates the immediate synchronous `IAvatar` target (`avatar` or an upstream synchronous Zodiac Modifier).
     */
    function setTarget(address _target) external {
        _updateBinding(avatar, _target, false, true);
    }

    /**
     * @notice Atomically updates both `avatar` and `target` after validating their binding.
     */
    function setAvatarAndTarget(
        address _avatar,
        address _target
    ) external override {
        _updateBinding(_avatar, _target, true, true);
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
        _authorizeControllersCalldata(_configs);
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
        return isAuthorizedController(_domain, _controller.addressToBytes32());
    }

    // ============ Internal Helpers ============

    function _encodeCalldataBatch(
        bytes32 _targetAvatar,
        Tx[] calldata _txs
    ) internal pure returns (bytes memory) {
        return ZodiacHyperlaneMessage.encode(_targetAvatar, _txs);
    }

    function _isContract(address _account) private view returns (bool) {
        return Address.isContract(_account);
    }

    function _setupModule(
        address _owner,
        address _avatar,
        address _target,
        address _hook,
        address _ism
    ) internal {
        _checkDirectInitializer();
        if (_owner == address(0)) revert InvalidOwner();
        if (_ism == address(this)) revert InvalidIsm(_ism);
        _bindingHash = _computeValidBindingHash(_avatar, _target);

        _MailboxClient_initialize(_hook, _ism, _owner);

        _writeAvatar(_avatar);
        _writeTarget(_target);
        emit ZodiacHyperlaneModuleSetup(msg.sender, _owner, _avatar, _target);
    }

    function _updateBinding(
        address _avatar,
        address _target,
        bool _emitAvatar,
        bool _emitTarget
    ) internal onlyOwner nonReentrant {
        _bindingHash = _computeValidBindingHash(_avatar, _target);
        if (_emitAvatar) _writeAvatar(_avatar);
        if (_emitTarget) _writeTarget(_target);
    }

    function _writeAvatar(address _avatar) internal {
        address _previous = avatar;
        avatar = _avatar;
        emit AvatarSet(_previous, _avatar);
    }

    function _writeTarget(address _target) internal {
        address _previous = target;
        target = _target;
        emit TargetSet(_previous, _target);
    }

    function _authorizeControllersCalldata(
        ControllerConfig[] calldata _configs
    ) internal {
        uint256 _len = _configs.length;
        for (uint256 i = 0; i < _len; ) {
            _authorizeController(_configs[i].domain, _configs[i].controller);
            unchecked {
                ++i;
            }
        }
    }

    function _checkDirectInitializer() internal view {
        address _deployer = owner();
        if (_deployer != address(0) && msg.sender != _deployer) {
            revert UnauthorizedInitializer(msg.sender);
        }
    }

    function _computeValidBindingHash(
        address _avatar,
        address _target
    ) internal view returns (bytes32) {
        _requireContractAvatar(_avatar);
        if (_target == address(0)) revert InvalidTarget();
        bytes32 _hash = _hashPair(bytes32(uint256(uint160(_avatar))), _target);
        if (_target == _avatar) return _hash;
        return _hashModifierChain(_avatar, _target, _hash);
    }

    function _requireContractAvatar(address _avatar) internal view {
        if (_avatar == address(0) || !_isContract(_avatar)) {
            revert InvalidAvatar();
        }
        _rejectAsyncDelayModifier(_avatar);
    }

    function _hashModifierChain(
        address _avatar,
        address _target,
        bytes32 _hash
    ) internal view returns (bytes32) {
        address _cursor = _target;
        for (uint256 i = 0; i < MAX_MODIFIER_DEPTH; ) {
            _cursor = _stepModifierNode(_avatar, _cursor);
            _hash = _hashPair(_hash, _cursor);
            if (_cursor == _avatar) return _hash;
            unchecked {
                ++i;
            }
        }
        revert InvalidTarget();
    }

    function _hashPair(
        bytes32 _a,
        address _b
    ) private pure returns (bytes32 _out) {
        assembly {
            mstore(0x00, _a)
            mstore(0x20, _b)
            _out := keccak256(0x00, 0x40)
        }
    }

    function _stepModifierNode(
        address _expectedAvatar,
        address _node
    ) internal view returns (address) {
        if (!_isContract(_node)) revert InvalidTarget();
        _rejectAsyncDelayModifier(_node);
        _verifyModifierAvatar(_expectedAvatar, _node);
        return _readNextModifierTarget(_node);
    }

    function _verifyModifierAvatar(
        address _expectedAvatar,
        address _node
    ) internal view {
        address _modAvatar = _staticcallAddress(
            _node,
            IZodiacModifier.avatar.selector
        );
        if (_modAvatar != _expectedAvatar) {
            revert TargetAvatarMismatch(_node, _expectedAvatar, _modAvatar);
        }
    }

    function _readNextModifierTarget(
        address _node
    ) internal view returns (address _nextTarget) {
        _nextTarget = _staticcallAddress(
            _node,
            IZodiacModifier.target.selector
        );
        if (_nextTarget == address(0) || _nextTarget == _node) {
            revert InvalidTarget();
        }
    }

    function _rejectAsyncDelayModifier(address _candidate) internal view {
        if (!_isContract(_candidate)) return;
        (bool _hasTxNonce, ) = _staticcallWord(
            _candidate,
            _DELAY_TX_NONCE_SELECTOR
        );
        (bool _hasQueueNonce, ) = _staticcallWord(
            _candidate,
            _DELAY_QUEUE_NONCE_SELECTOR
        );
        if (_hasTxNonce && _hasQueueNonce) {
            revert AsyncModifierNotSupported(_candidate);
        }
    }

    function _staticcallAddress(
        address _target,
        bytes4 _selector
    ) internal view returns (address) {
        (bool _ok, uint256 _word) = _staticcallWord(_target, _selector);
        if (!_ok || _word > type(uint160).max) return address(0);
        return address(uint160(_word));
    }

    function _staticcallWord(
        address _target,
        bytes4 _selector
    ) internal view returns (bool _ok, uint256 _word) {
        assembly {
            mstore(0x00, _selector)
            let success := staticcall(gas(), _target, 0x00, 0x04, 0x00, 0x20)
            if and(success, eq(returndatasize(), 0x20)) {
                _ok := 1
                _word := mload(0x00)
            }
        }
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
        if (!isAuthorizedController(_origin, _sender)) {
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
        bytes32 _targetAvatar,
        Tx memory _tx
    ) internal {
        (
            address _execTarget,
            address _guard,
            bytes32 _guardHash
        ) = _prepareModuleTx(_txIndex, _targetAvatar, _tx);

        bool _success = IAvatar(_execTarget).execTransactionFromModule(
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

    function _prepareModuleTx(
        uint256 _txIndex,
        bytes32 _targetAvatar,
        Tx memory _tx
    )
        internal
        returns (address _execTarget, address _guard, bytes32 _guardHash)
    {
        _validateTxPolicy(_txIndex, _tx);
        (_guard, _guardHash) = _preCheckGuard(_tx);
        if (_guard != address(0)) {
            _validateTxPolicy(_txIndex, _tx);
        }
        _validateTargetAvatar(_targetAvatar);
        _execTarget = target;
        if (_computeValidBindingHash(avatar, _execTarget) != _bindingHash) {
            revert InvalidTarget();
        }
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

    function _defaultHookMetadata() internal view returns (bytes memory _meta) {
        address _refund = avatar;
        _meta = new bytes(86);
        assembly {
            let p := add(_meta, 0x20)
            mstore(add(p, 54), _refund)
            mstore(add(p, 34), DEFAULT_DISPATCH_GAS_LIMIT)
            mstore(add(p, 2), 0)
            mstore8(p, 0)
            mstore8(add(p, 1), 1)
        }
    }

    function _quoteBody(
        uint32 _destination,
        bytes32 _recipientModule,
        bytes memory _body,
        bytes memory _hookMetadata,
        IPostDispatchHook _hook
    ) internal view returns (uint256) {
        if (_recipientModule == bytes32(0)) {
            revert NoRemoteModuleConfigured(_destination);
        }
        if (_hookMetadata.feeToken() != address(0)) {
            return
                _resolveFeeTokenSpenders(
                    _destination,
                    _recipientModule,
                    _body,
                    _hookMetadata,
                    _resolveHook(_hook)
                ).totalFee;
        }
        return
            mailbox.quoteDispatch(
                _destination,
                _recipientModule,
                _body,
                _hookMetadata,
                _hook
            );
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
        if (_recipientModule == bytes32(0)) {
            revert NoRemoteModuleConfigured(_destination);
        }
        IPostDispatchHook _effectiveHook = _resolveHook(_hook);
        address _feeToken = _hookMetadata.feeToken();
        uint256 _balanceBefore;
        SpenderAccumulator memory _acc;
        if (_feeToken != address(0)) {
            _balanceBefore = IERC20(_feeToken).balanceOf(address(this));
            _acc = _prepareFeeTokenAllowances(
                _feeToken,
                _destination,
                _recipientModule,
                _body,
                _hookMetadata,
                _effectiveHook
            );
        }

        _messageId = mailbox.dispatch{value: msg.value}(
            _destination,
            _recipientModule,
            _body,
            _hookMetadata,
            _effectiveHook
        );

        if (_feeToken != address(0)) {
            _clearAndAssertFeeToken(_feeToken, _balanceBefore, _acc);
        }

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

    function _prepareFeeTokenAllowances(
        address _feeToken,
        uint32 _destination,
        bytes32 _recipientModule,
        bytes memory _body,
        bytes memory _hookMetadata,
        IPostDispatchHook _effectiveHook
    ) internal returns (SpenderAccumulator memory _acc) {
        _acc = _resolveFeeTokenSpenders(
            _destination,
            _recipientModule,
            _body,
            _hookMetadata,
            _effectiveHook
        );
        if (_acc.totalFee > 0) {
            _safeTransferFrom(
                _feeToken,
                msg.sender,
                address(this),
                _acc.totalFee
            );
            for (uint256 i = 0; i < _acc.count; ) {
                _forceApprove(_feeToken, _acc.spenders[i], _acc.amounts[i]);
                unchecked {
                    ++i;
                }
            }
        }
    }

    function _clearAndAssertFeeToken(
        address _feeToken,
        uint256 _balanceBefore,
        SpenderAccumulator memory _acc
    ) internal {
        for (uint256 i = 0; i < _acc.count; ) {
            _forceApprove(_feeToken, _acc.spenders[i], 0);
            unchecked {
                ++i;
            }
        }
        assert(IERC20(_feeToken).balanceOf(address(this)) == _balanceBefore);
    }

    function _safeTransferFrom(
        address _token,
        address _from,
        address _to,
        uint256 _amount
    ) private {
        if (
            !_erc20Call(
                _token,
                IERC20.transferFrom.selector,
                _from,
                uint256(uint160(_to)),
                _amount,
                true
            )
        ) {
            revert FeeTokenTransferFailed(_token);
        }
    }

    function _forceApprove(
        address _token,
        address _spender,
        uint256 _amount
    ) private {
        bytes4 _sel = IERC20.approve.selector;
        if (!_erc20Call(_token, _sel, _spender, _amount, 0, false)) {
            if (
                !_erc20Call(_token, _sel, _spender, 0, 0, false) ||
                !_erc20Call(_token, _sel, _spender, _amount, 0, false)
            ) {
                revert FeeTokenTransferFailed(_token);
            }
        }
    }

    function _erc20Call(
        address _token,
        bytes4 _sel,
        address _arg0,
        uint256 _arg1,
        uint256 _arg2,
        bool _threeArgs
    ) private returns (bool _success) {
        if (!_isContract(_token)) return false;
        uint256 _inSize = _threeArgs ? 0x64 : 0x44;
        assembly {
            let p := mload(0x40)
            mstore(p, _sel)
            mstore(
                add(p, 0x04),
                and(_arg0, 0xffffffffffffffffffffffffffffffffffffffff)
            )
            mstore(add(p, 0x24), _arg1)
            mstore(add(p, 0x44), _arg2)
            mstore(0x00, 0)
            let ok := call(gas(), _token, 0, p, _inSize, 0x00, 0x20)
            let rds := returndatasize()
            _success := and(
                ok,
                or(iszero(rds), and(gt(rds, 0x1f), eq(mload(0x00), 1)))
            )
        }
    }

    function _resolveFeeTokenSpenders(
        uint32 _destination,
        bytes32 _recipientModule,
        bytes memory _body,
        bytes memory _hookMetadata,
        IPostDispatchHook _effectiveHook
    ) internal view returns (SpenderAccumulator memory _acc) {
        bytes memory _message = _buildPreviewMessage(
            _destination,
            _recipientModule,
            _body
        );
        _requireZeroFeeRequiredHook(_hookMetadata, _message);
        _acc.spenders = new address[](MAX_FEE_SPENDERS);
        _acc.amounts = new uint256[](MAX_FEE_SPENDERS);
        _collectHookSpenders(
            _effectiveHook,
            _hookMetadata,
            _message,
            true,
            _acc
        );
    }

    function _requireZeroFeeRequiredHook(
        bytes memory _hookMetadata,
        bytes memory _message
    ) internal view {
        address _reqHook = _staticcallAddress(
            address(mailbox),
            IMailbox.requiredHook.selector
        );
        if (
            _reqHook != address(0) &&
            IPostDispatchHook(_reqHook).quoteDispatch(_hookMetadata, _message) >
            0
        ) {
            revert UnsupportedFeeTokenHook(_reqHook);
        }
    }

    function _buildPreviewMessage(
        uint32 _destination,
        bytes32 _recipientModule,
        bytes memory _body
    ) internal view returns (bytes memory _msg) {
        (, uint256 _ver) = _staticcallWord(
            address(mailbox),
            _MAILBOX_VERSION_SELECTOR
        );
        (, uint256 _nonce) = _staticcallWord(
            address(mailbox),
            IMailbox.nonce.selector
        );
        uint32 _origin = localDomain;
        bytes32 _sender = address(this).addressToBytes32();
        uint256 _bodyLen = _body.length;
        _msg = new bytes(77 + _bodyLen);
        assembly {
            let p := add(_msg, 0x20)
            mstore8(p, _ver)
            mstore(add(p, 1), shl(224, _nonce))
            mstore(add(p, 5), shl(224, _origin))
            mstore(add(p, 9), _sender)
            mstore(add(p, 41), shl(224, _destination))
            mstore(add(p, 45), _recipientModule)
            mcopy(add(p, 77), add(_body, 0x20), _bodyLen)
        }
    }

    function _collectHookSpenders(
        IPostDispatchHook _hook,
        bytes memory _hookMetadata,
        bytes memory _message,
        bool _allowAggregation,
        SpenderAccumulator memory _acc
    ) internal view {
        if (address(_hook) == address(0)) return;
        (bool _ok, uint256 _typeWord) = _staticcallWord(
            address(_hook),
            IPostDispatchHook.hookType.selector
        );
        if (
            _ok && _typeWord == uint8(IPostDispatchHook.HookTypes.AGGREGATION)
        ) {
            _collectAggregationSpenders(
                _hook,
                _hookMetadata,
                _message,
                _allowAggregation,
                _acc
            );
            return;
        }
        _collectLeafSpender(
            _hook,
            _ok,
            _typeWord,
            _hookMetadata,
            _message,
            _acc
        );
    }

    function _collectLeafSpender(
        IPostDispatchHook _hook,
        bool _ok,
        uint256 _typeWord,
        bytes memory _hookMetadata,
        bytes memory _message,
        SpenderAccumulator memory _acc
    ) internal view {
        uint256 _quote = _hook.quoteDispatch(_hookMetadata, _message);
        if (_quote == 0) return;
        if (
            !_ok ||
            _typeWord !=
            uint8(IPostDispatchHook.HookTypes.INTERCHAIN_GAS_PAYMASTER)
        ) {
            revert UnsupportedFeeTokenHook(address(_hook));
        }
        _recordSpender(_acc, address(_hook), _quote);
    }

    function _collectAggregationSpenders(
        IPostDispatchHook _hook,
        bytes memory _hookMetadata,
        bytes memory _message,
        bool _allowAggregation,
        SpenderAccumulator memory _acc
    ) internal view {
        if (!_allowAggregation) {
            revert UnsupportedFeeTokenHook(address(_hook));
        }
        _requireStandardVariant(_hook, _hookMetadata);
        bytes memory _callData = _encodeHooksCall(_message);
        (bool _ok, bytes memory _ret) = address(_hook).staticcall(_callData);
        if (!_ok || _ret.length < 64) {
            revert UnsupportedFeeTokenHook(address(_hook));
        }
        _walkEncodedHookArray(
            address(_hook),
            _ret,
            _hookMetadata,
            _message,
            _acc
        );
    }

    function _encodeHooksCall(
        bytes memory _message
    ) internal pure returns (bytes memory _callData) {
        bytes4 _sel = _AGGREGATION_HOOKS_SELECTOR;
        uint256 _len = _message.length;
        uint256 _padded = (_len + 31) & ~uint256(31);
        _callData = new bytes(68 + _padded);
        assembly {
            let p := add(_callData, 0x20)
            mstore(p, _sel)
            mstore(add(p, 4), 0x20)
            mstore(add(p, 36), _len)
            mcopy(add(p, 68), add(_message, 0x20), _len)
        }
    }

    function _walkEncodedHookArray(
        address _hookAddr,
        bytes memory _ret,
        bytes memory _hookMetadata,
        bytes memory _message,
        SpenderAccumulator memory _acc
    ) internal view {
        uint256 _len;
        assembly {
            _len := mload(add(_ret, 0x40))
        }
        if (_len > MAX_FEE_SPENDERS || _ret.length < 64 + _len * 32) {
            revert UnsupportedFeeTokenHook(_hookAddr);
        }
        for (uint256 i = 0; i < _len; ) {
            address _child;
            assembly {
                _child := and(
                    mload(add(add(_ret, 0x60), mul(i, 0x20))),
                    0xffffffffffffffffffffffffffffffffffffffff
                )
            }
            _collectHookSpenders(
                IPostDispatchHook(_child),
                _hookMetadata,
                _message,
                false,
                _acc
            );
            unchecked {
                ++i;
            }
        }
    }

    function _requireStandardVariant(
        IPostDispatchHook _hook,
        bytes memory _hookMetadata
    ) internal pure {
        uint16 _variant;
        assembly {
            _variant := shr(240, mload(add(_hookMetadata, 0x20)))
        }
        if (_variant != StandardHookMetadata.VARIANT) {
            revert UnsupportedFeeTokenHook(address(_hook));
        }
    }

    function _recordSpender(
        SpenderAccumulator memory _acc,
        address _spender,
        uint256 _amount
    ) internal pure {
        _acc.totalFee += _amount;
        uint256 _count = _acc.count;
        for (uint256 i = 0; i < _count; ) {
            if (_acc.spenders[i] == _spender) {
                _acc.amounts[i] += _amount;
                return;
            }
            unchecked {
                ++i;
            }
        }
        if (_count >= MAX_FEE_SPENDERS) {
            revert UnsupportedFeeTokenHook(_spender);
        }
        _acc.spenders[_count] = _spender;
        _acc.amounts[_count] = _amount;
        _acc.count = _count + 1;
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
        if (_ism == address(this) || !_isContract(_ism)) {
            revert InvalidIsm(_ism);
        }
    }

    function _requireValidGuard(address _guard) internal view {
        if (!_isContract(_guard) || !_supportsGuardInterface(_guard)) {
            revert InvalidModuleGuard(_guard);
        }
    }

    function _supportsGuardInterface(
        address _guard
    ) private view returns (bool _supported) {
        bytes4 _erc165Sel = IERC165.supportsInterface.selector;
        bytes4 _guardId = type(IModuleGuard).interfaceId;
        assembly {
            let p := mload(0x40)
            mstore(p, _erc165Sel)
            mstore(add(p, 0x04), _guardId)
            mstore(0x00, 0)
            let ok := staticcall(gas(), _guard, p, 0x24, 0x00, 0x20)
            _supported := and(
                and(ok, gt(returndatasize(), 0x1f)),
                eq(mload(0x00), 1)
            )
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
        return remoteModules[_domain] != bytes32(0);
    }
}
