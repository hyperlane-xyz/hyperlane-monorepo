// SPDX-License-Identifier: MIT OR Apache-2.0
pragma solidity >=0.8.0;

import {IERC165} from "@openzeppelin/contracts/utils/introspection/IERC165.sol";
import {ISafe} from "../ISafe.sol";

/**
 * @title IAvatar
 * @notice Minimal Gnosis Safe / Zodiac Avatar execution interface for module-driven calls.
 * @dev Function selectors and `ExecutionFromModule*` events are identical across Safe
 *      `ModuleManager` v1.1.1–v1.4.x and synchronous Zodiac `Modifier` pipelines
 *      (`Roles`, `Bouncer`) where `target` sits upstream of `avatar`.
 *      Because Safe v1.4.0+ changed `EnabledModule` and `DisabledModule` to index `module`,
 *      version-specific log layouts are declared separately in `IAvatarV130` and `IAvatarV141`.
 *      Asynchronous queueing modifiers (such as Zodiac `Delay`) are not supported by
 *      `ZodiacHyperlaneModule` because queue acceptance returns `true` before Safe execution.
 */
interface IAvatar {
    event ExecutionFromModuleSuccess(address indexed module);
    event ExecutionFromModuleFailure(address indexed module);

    /**
     * @notice Enables a module on the avatar.
     * @param _module Module address to enable.
     */
    function enableModule(address _module) external;

    /**
     * @notice Disables an enabled module on the avatar.
     * @param _prevModule Previous module in the avatar's linked list.
     * @param _module Module address to disable.
     */
    function disableModule(address _prevModule, address _module) external;

    /**
     * @notice Executes a transaction authorized by an enabled module.
     * @param _to Target contract or account for the call.
     * @param _value Native value (in wei) sent from the avatar.
     * @param _data Calldata payload for the call.
     * @param _operation Safe operation kind (`Call` or `DelegateCall`).
     * @return _success True if the avatar's sub-call succeeded.
     */
    function execTransactionFromModule(
        address _to,
        uint256 _value,
        bytes memory _data,
        ISafe.Operation _operation
    ) external returns (bool _success);

    /**
     * @notice Executes a transaction authorized by an enabled module and returns call data.
     * @param _to Target contract or account for the call.
     * @param _value Native value (in wei) sent from the avatar.
     * @param _data Calldata payload for the call.
     * @param _operation Safe operation kind (`Call` or `DelegateCall`).
     * @return _success True if the avatar's sub-call succeeded.
     * @return _returnData Raw return data from the avatar's sub-call.
     */
    function execTransactionFromModuleReturnData(
        address _to,
        uint256 _value,
        bytes memory _data,
        ISafe.Operation _operation
    ) external returns (bool _success, bytes memory _returnData);

    /**
     * @notice Returns whether `_module` is currently enabled on the avatar.
     * @param _module Candidate module address.
     * @return True if `_module` is enabled.
     */
    function isModuleEnabled(address _module) external view returns (bool);

    /**
     * @notice Returns a paginated slice of enabled modules.
     * @param _start Linked-list cursor (`address(0x1)` sentinel for head).
     * @param _pageSize Maximum number of module addresses to return.
     * @return _array Enabled module addresses in this page.
     * @return _next Cursor for the subsequent page.
     */
    function getModulesPaginated(
        address _start,
        uint256 _pageSize
    ) external view returns (address[] memory _array, address _next);
}

/**
 * @title IAvatarV130
 * @notice Safe v1.1.1–v1.3.0 and Zodiac `Modifier` module event layout (`module` unindexed).
 */
interface IAvatarV130 is IAvatar {
    event EnabledModule(address module);
    event DisabledModule(address module);
}

/**
 * @title IAvatarV141
 * @notice Safe v1.4.0+ `ModuleManager` module event layout (`module` indexed).
 */
interface IAvatarV141 is IAvatar {
    event EnabledModule(address indexed module);
    event DisabledModule(address indexed module);
}

/**
 * @title IZodiacModifier
 * @notice Read-only view interface for synchronous Zodiac `Modifier` contracts (`Roles`, `Bouncer`).
 */
interface IZodiacModifier is IAvatar {
    /**
     * @notice Ultimate Safe / Avatar address guarded by this modifier.
     */
    function avatar() external view returns (address);

    /**
     * @notice Immediate downstream `IAvatar` invoked by this modifier.
     */
    function target() external view returns (address);
}

/**
 * @title IModuleGuard
 * @notice Zodiac / Safe module transaction guard interface verified via ERC-165.
 */
interface IModuleGuard is IERC165 {
    /**
     * @notice Validates a module transaction prior to avatar execution.
     * @param _to Target address of the module transaction.
     * @param _value Native value of the module transaction.
     * @param _data Calldata payload of the module transaction.
     * @param _operation Safe operation kind (`Call` or `DelegateCall`).
     * @param _module Address of the executing module.
     * @return _moduleTxHash Guard-computed context hash passed to `checkAfterModuleExecution`.
     */
    function checkModuleTransaction(
        address _to,
        uint256 _value,
        bytes memory _data,
        ISafe.Operation _operation,
        address _module
    ) external returns (bytes32 _moduleTxHash);

    /**
     * @notice Validates post-execution invariants after avatar execution.
     * @param _txHash Context hash returned by `checkModuleTransaction`.
     * @param _success Execution status returned by `execTransactionFromModule`.
     */
    function checkAfterModuleExecution(bytes32 _txHash, bool _success) external;
}
