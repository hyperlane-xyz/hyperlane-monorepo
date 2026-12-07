// SPDX-License-Identifier: MIT OR Apache-2.0
pragma solidity >=0.8.0;

import {IFiatToken} from "../interfaces/IFiatToken.sol";
import {TokenMessage} from "../libs/TokenMessage.sol";
import {TokenRouter} from "../libs/TokenRouter.sol";
import {ERC20Collateral} from "../libs/TokenCollateral.sol";
import {LpCollateralRouterStorage} from "../libs/LpCollateralRouter.sol";

// see https://github.com/circlefin/stablecoin-evm/blob/master/doc/tokendesign.md#issuing-and-destroying-tokens
contract HypFiatToken is TokenRouter {
    using ERC20Collateral for IFiatToken;

    IFiatToken public immutable wrappedToken;

    /// @dev This is used to enable storage layout backwards compatibility. It should not be read or written to.
    LpCollateralRouterStorage private __LP_COLLATERAL_GAP;

    constructor(
        address _fiatToken,
        uint256 _scaleNumerator,
        uint256 _scaleDenominator,
        address _mailbox
    ) TokenRouter(_scaleNumerator, _scaleDenominator, _mailbox) {
        wrappedToken = IFiatToken(_fiatToken);
        _disableInitializers();
    }

    function initialize(
        address _hook,
        address _interchainSecurityModule,
        address _owner
    ) public initializer {
        _MailboxClient_initialize(_hook, _interchainSecurityModule, _owner);
    }

    // ============ TokenRouter overrides ============
    function token() public view override returns (address) {
        return address(wrappedToken);
    }

    /**
     * @inheritdoc TokenRouter
     * @dev Warp fees paid to a fee recipient are unsupported. IGP fees use the fee hook.
     */
    function feeRecipient() public view override returns (address) {
        require(
            super.feeRecipient() == address(0),
            "TokenRouter: token fees unsupported"
        );
        return address(0);
    }

    /**
     * @inheritdoc TokenRouter
     * @dev Collect the principal and fees together, but burn only the local principal.
     */
    function _transferRemote(
        uint32 _destination,
        bytes32 _recipient,
        uint256 _amount
    ) internal override returns (bytes32) {
        (, uint256 remainingNativeValue) = _calculateFeesAndCharge(
            _destination,
            _recipient,
            _amount,
            msg.value
        );
        wrappedToken.burn(_amount);

        uint256 scaledAmount = _outboundAmount(_amount);
        return
            _emitAndDispatch(
                _destination,
                _recipient,
                scaledAmount,
                remainingNativeValue,
                TokenMessage.format(_recipient, scaledAmount)
            );
    }

    /// @inheritdoc TokenRouter
    function _transferFromSender(uint256 _amount) internal override {
        wrappedToken._transferFromSender(_amount);
    }

    /**
     * @inheritdoc TokenRouter
     * @dev Overrides to mint tokens on inbound transfer.
     */
    function _transferTo(
        address _recipient,
        uint256 _amount
    ) internal override {
        require(
            wrappedToken.mint(_recipient, _amount),
            "FiatToken mint failed"
        );
    }
}
