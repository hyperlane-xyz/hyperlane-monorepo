// SPDX-License-Identifier: MIT OR Apache-2.0
pragma solidity >=0.8.0;

import {IMessageRecipient} from "../IMessageRecipient.sol";
import {IPostDispatchHook} from "../hooks/IPostDispatchHook.sol";
import {ISafe} from "../ISafe.sol";

/**
 * @title IZodiacHyperlaneModule
 * @notice Interface for the Gnosis Safe / Zodiac Hyperlane interchain module.
 */
interface IZodiacHyperlaneModule is IMessageRecipient {
    // ============ Structs ============

    /**
     * @notice Single Safe / Avatar transaction within an interchain batch.
     * @param to Destination contract or account called by the avatar.
     * @param value Native token value (wei) transferred from the avatar.
     * @param data Calldata executed against `to`.
     * @param operation Safe operation type (`Call` or `DelegateCall`).
     */
    struct Tx {
        address to;
        uint256 value;
        bytes data;
        ISafe.Operation operation;
    }

    /**
     * @notice Remote controller enrollment entry for batch configuration.
     * @param domain Hyperlane origin domain ID.
     * @param controller 32-byte remote controller address (`TypeCasts.addressToBytes32` for EVM).
     */
    struct ControllerConfig {
        uint32 domain;
        bytes32 controller;
    }

    /**
     * @notice Per-domain ISM override entry for batch configuration.
     * @param domain Hyperlane origin domain ID.
     * @param ism Local ISM contract address (`address(0)` clears the override).
     */
    struct DomainIsmConfig {
        uint32 domain;
        address ism;
    }

    /**
     * @notice Per-(domain, sender) ISM override entry for batch configuration.
     * @param domain Hyperlane origin domain ID.
     * @param sender 32-byte remote controller address.
     * @param ism Local ISM contract address (`address(0)` clears the override).
     */
    struct SenderIsmConfig {
        uint32 domain;
        bytes32 sender;
        address ism;
    }

    // ============ Errors ============

    error UnauthorizedInitializer(address caller);
    error InvalidOwner();
    error InvalidAvatar();
    error InvalidTarget();
    error AsyncModifierNotSupported(address modifierAddress);
    error TargetAvatarMismatch(
        address target,
        address expectedAvatar,
        address actualAvatar
    );
    error InvalidController();
    error InvalidIsm(address ism);
    error InvalidModuleGuard(address guard);
    error UnsupportedFeeTokenHook(address hook);
    error FeeTokenTransferFailed(address token);
    error ControllerAlreadyAuthorized(uint32 domain, bytes32 controller);
    error ControllerNotAuthorized(uint32 domain, bytes32 controller);
    error UnauthorizedController(uint32 origin, bytes32 sender);
    error UnauthorizedDispatcher(address caller);
    error NoRemoteModuleConfigured(uint32 destination);
    error ModulePaused();
    error DelegateCallNotAllowed(uint256 txIndex, address to);
    error UnexpectedAvatar(address expected, address actual);
    error ModuleTransactionFailed(
        uint256 txIndex,
        address to,
        uint256 value,
        ISafe.Operation operation
    );
    error InvalidMessageLength(uint256 length);
    error UnsupportedMessageVersion(uint8 version);
    error InvalidTargetAvatar(bytes32 targetAvatar);
    error EmptyTransactionBatch();
    error InvalidTransactionTarget(uint256 txIndex);

    // ============ Events ============

    event ZodiacHyperlaneModuleSetup(
        address indexed initiator,
        address indexed owner,
        address indexed avatar,
        address target
    );
    event AvatarSet(address indexed previousAvatar, address indexed newAvatar);
    event TargetSet(address indexed previousTarget, address indexed newTarget);
    event ChangedGuard(address indexed guard);
    event DelegateCallAllowedSet(bool allowed);
    event Paused(address indexed account);
    event Unpaused(address indexed account);
    event ControllerAuthorized(
        uint32 indexed domain,
        bytes32 indexed controller
    );
    event ControllerRevoked(uint32 indexed domain, bytes32 indexed controller);
    event DomainIsmSet(uint32 indexed domain, address indexed ism);
    event SenderIsmSet(
        uint32 indexed domain,
        bytes32 indexed sender,
        address indexed ism
    );
    event RemoteModuleSet(uint32 indexed destination, bytes32 remoteModule);
    event InterchainTransactionExecuted(
        uint256 indexed batchIndex,
        uint256 txIndex,
        uint32 indexed origin,
        bytes32 indexed sender,
        address to,
        uint256 value,
        ISafe.Operation operation
    );
    event InterchainBatchExecuted(
        uint256 indexed batchIndex,
        uint32 indexed origin,
        bytes32 indexed sender,
        address avatar,
        address target,
        uint256 txCount
    );
    event InterchainTransactionsDispatched(
        bytes32 indexed messageId,
        uint32 indexed destination,
        bytes32 indexed recipientModule,
        bytes32 targetAvatar,
        address dispatcher,
        uint256 txCount
    );

    // ============ Functions ============

    function avatar() external view returns (address);

    function target() external view returns (address);

    function setAvatarAndTarget(address _avatar, address _target) external;

    function guard() external view returns (address);

    function paused() external view returns (bool);

    function delegateCallAllowed() external view returns (bool);

    function executedBatchCount() external view returns (uint256);

    function controllers(
        uint32 _domain
    ) external view returns (bytes32[] memory);

    function isAuthorizedController(
        uint32 _domain,
        bytes32 _controller
    ) external view returns (bool);

    function isAuthorizedController(
        uint32 _domain,
        address _controller
    ) external view returns (bool);

    function dispatchTransaction(
        uint32 _destination,
        address _to,
        uint256 _value,
        bytes calldata _data,
        ISafe.Operation _operation
    ) external payable returns (bytes32 _messageId);

    function dispatchTransactions(
        uint32 _destination,
        Tx[] calldata _txs
    ) external payable returns (bytes32 _messageId);

    function dispatchTransactions(
        uint32 _destination,
        bytes32 _recipientModule,
        bytes32 _targetAvatar,
        Tx[] calldata _txs,
        bytes calldata _hookMetadata,
        IPostDispatchHook _hook
    ) external payable returns (bytes32 _messageId);

    function quoteDispatch(
        uint32 _destination,
        Tx[] calldata _txs
    ) external view returns (uint256 _fee);

    function quoteDispatch(
        uint32 _destination,
        bytes32 _recipientModule,
        bytes32 _targetAvatar,
        Tx[] calldata _txs,
        bytes calldata _hookMetadata,
        IPostDispatchHook _hook
    ) external view returns (uint256 _fee);
}
