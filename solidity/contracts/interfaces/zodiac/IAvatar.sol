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
 *      `ZodiacHyperlaneModule` requires `owner` to configure only synchronous `IAvatar` /
 *      `IZodiacModifier` targets (`Safe`, Zodiac `Roles`, `Bouncer`): standard Zodiac `Delay`
 *      modifiers are rejected heuristically, and the owner-approved modifier hop chain is pinned
 *      on-chain, because asynchronous queue acceptance returns `true` before Safe execution.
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
     * @dev Cursor semantics differ across Safe releases when additional pages remain
     *      (`_next != address(0x1) && _next != address(0)`):
     *      - Safe v1.1.1–v1.3.0 (and Zodiac `Modifier`) returns the first module excluded from
     *        `_array` as `_next`. Because `getModulesPaginated` starts at `modules[_start]`,
     *        passing `_next` directly as `_start` skips that module; clients should either record
     *        `_next` before continuing from `_next`, or pass `_array[_array.length - 1]` as the
     *        subsequent `_start` cursor.
     *      - Safe v1.4.0+ (`v1.4.1`) returns the last module included in `_array` as `_next`, so
     *        passing `_next` directly back as `_start` enumerates all enabled modules without skips.
     *      Clients supporting both versions can inspect whether `_array.length > 0` and
     *      `_next == _array[_array.length - 1]` (v1.4.0+) vs `_next != _array[_array.length - 1]`
     *      (v1.3.0) and always pass `_array[_array.length - 1]` as the next `_start`.
     * @param _start Linked-list cursor (`address(0x1)` sentinel for head).
     * @param _pageSize Maximum number of module addresses to return.
     * @return _array Enabled module addresses in this page.
     * @return _next Version-dependent pagination cursor (`address(0x1)` sentinel when exhausted).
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
 * @notice Safe v1.4.1+ `IModuleGuard` (`BaseModuleGuard`) interface verified via ERC-165
 *         (`0x58401ed8`), exposing `checkModuleTransaction` and `checkAfterModuleExecution`.
 * @dev Distinct from and NOT interchangeable with Zodiac's `IGuard` (`BaseGuard` in
 *      `gnosis/zodiac` v3.x, which only exposes `checkTransaction` and `checkAfterExecution`).
 *      `ZodiacHyperlaneModule.setGuard` requires ERC-165 support for `type(IModuleGuard).interfaceId`,
 *      so Zodiac-only `IGuard` contracts are rejected unless they also implement `IModuleGuard`.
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
