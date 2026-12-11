// SPDX-License-Identifier: MIT OR Apache-2.0
pragma solidity >=0.8.0;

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
import {IInterchainSecurityModule} from "../../interfaces/IInterchainSecurityModule.sol";
import {IScrollMessenger} from "../../interfaces/scroll/IScrollMessenger.sol";
import {AbstractMessageIdAuthorizedIsm} from "./AbstractMessageIdAuthorizedIsm.sol";
import {TypeCasts} from "../../libs/TypeCasts.sol";

// ============ External Imports ============
import {Address} from "@openzeppelin/contracts/utils/Address.sol";

/**
 * @title ScrollIsm
 * @notice Uses Scroll's canonical `L2ScrollMessenger` to verify L1 -> L2 Hyperlane messages.
 */
contract ScrollIsm is AbstractMessageIdAuthorizedIsm {
    // ============ Constants ============

    // solhint-disable-next-line const-name-snakecase
    uint8 public constant moduleType =
        uint8(IInterchainSecurityModule.Types.NULL);

    /// @notice Canonical L2ScrollMessenger contract on Scroll L2.
    // solhint-disable-next-line immutable-vars-naming
    IScrollMessenger public immutable l2Messenger;

    // ============ Constructor ============

    constructor(address _l2Messenger) {
        require(
            Address.isContract(_l2Messenger),
            "ScrollIsm: invalid L2Messenger"
        );
        l2Messenger = IScrollMessenger(_l2Messenger);
    }

    // ============ Internal Functions ============

    /// @inheritdoc AbstractMessageIdAuthorizedIsm
    function _isAuthorized() internal view override returns (bool) {
        return
            msg.sender == address(l2Messenger) &&
            l2Messenger.xDomainMessageSender() ==
            TypeCasts.bytes32ToAddress(authorizedHook);
    }
}
