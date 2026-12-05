// SPDX-License-Identifier: MIT OR Apache-2.0
pragma solidity >=0.8.0;

import {IERC165} from "@openzeppelin/contracts/utils/introspection/IERC165.sol";
import {ISafe} from "../ISafe.sol";

/**
 * @title IAvatar
 * @notice Minimal Gnosis Safe / Zodiac Avatar interface for module-driven execution.
 * @dev Compatible with Safe `ModuleManager` (v1.1.1+) and Zodiac `Modifier` pipelines
 *      (`Delay`, `Roles`, `Bouncer`) where `target` may sit upstream of `avatar`.
 */
interface IAvatar {
    event EnabledModule(address module);
    event DisabledModule(address module);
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
