// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.13;

import {Test} from "forge-std/Test.sol";

import {CommitmentDeadline} from "../../contracts/middleware/libs/CommitmentDeadline.sol";

contract CommitmentDeadlineTest is Test {
    using CommitmentDeadline for uint256;

    /// @dev Far below EXECUTED, so EXECUTED reads as a future timestamp
    uint256 internal constant NOW = 1_000_000;

    function setUp() public {
        vm.warp(NOW);
    }

    function test_executed_isAsciiOfExecuted() public pure {
        assertEq(
            CommitmentDeadline.EXECUTED,
            uint256(uint64(bytes8("EXECUTED")))
        );
    }

    function test_isValid_reservedValues_false() public pure {
        assertFalse(CommitmentDeadline.NONE.isValid(), "NONE");
        assertFalse(CommitmentDeadline.EXECUTED.isValid(), "EXECUTED");
    }

    function test_isValid_otherDeadlines_true() public view {
        assertTrue(uint256(1).isValid(), "one");
        assertTrue((block.timestamp - 1).isValid(), "past");
        assertTrue(block.timestamp.isValid(), "now");
        assertTrue(CommitmentDeadline.NO_EXPIRY.isValid(), "NO_EXPIRY");
    }

    function test_exists() public pure {
        assertFalse(CommitmentDeadline.NONE.exists(), "NONE");
        assertTrue(uint256(1).exists(), "deadline");
        assertTrue(CommitmentDeadline.EXECUTED.exists(), "EXECUTED");
        assertTrue(CommitmentDeadline.NO_EXPIRY.exists(), "NO_EXPIRY");
    }

    function test_isExecuted() public pure {
        assertTrue(CommitmentDeadline.EXECUTED.isExecuted(), "EXECUTED");
        assertFalse(CommitmentDeadline.NONE.isExecuted(), "NONE");
        assertFalse(uint256(1).isExecuted(), "deadline");
        assertFalse(CommitmentDeadline.NO_EXPIRY.isExecuted(), "NO_EXPIRY");
    }

    function test_isExecutable() public view {
        assertFalse(CommitmentDeadline.NONE.isExecutable(), "NONE");
        assertFalse(CommitmentDeadline.EXECUTED.isExecutable(), "EXECUTED");
        assertFalse((block.timestamp - 1).isExecutable(), "before now");
        assertTrue(block.timestamp.isExecutable(), "now");
        assertTrue((block.timestamp + 1).isExecutable(), "after now");
        assertTrue(CommitmentDeadline.NO_EXPIRY.isExecutable(), "NO_EXPIRY");
    }
}
