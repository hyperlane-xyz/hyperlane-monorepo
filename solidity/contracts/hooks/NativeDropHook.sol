// SPDX-License-Identifier: MIT OR Apache-2.0
pragma solidity >=0.8.0;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Address} from "@openzeppelin/contracts/utils/Address.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";

import {EnumerableDomainSet} from "../libs/EnumerableDomainSet.sol";
import {Message} from "../libs/Message.sol";
import {IPostDispatchHook} from "../interfaces/hooks/IPostDispatchHook.sol";
import {InterchainGasPaymaster} from "./igp/InterchainGasPaymaster.sol";
import {AbstractPostDispatchHook} from "./libs/AbstractPostDispatchHook.sol";
import {StandardHookMetadata} from "./libs/StandardHookMetadata.sol";

/// @notice Quotes and collects the fee for attaching metadata.msgValue to Mailbox.process.
/// @dev Compose with the delivery hook via StaticAggregationHook. This should be the
/// only hook on the dispatch path that charges for transferring msgValue.
contract NativeDropHook is
    AbstractPostDispatchHook,
    Ownable,
    EnumerableDomainSet
{
    using Message for bytes;
    using StandardHookMetadata for bytes;

    InterchainGasPaymaster public immutable igp;
    uint256 public constant NATIVE_DROP_GAS = 70_000;

    /// @notice Maximum destination native units per funded request. Zero disables drops.
    mapping(uint32 destination => uint128 cap) public nativeDropCap;

    event NativeDropCapSet(uint32 indexed destination, uint128 cap);
    /// @notice Payment in origin native units for attaching amount to process on the destination.
    /// @dev Anyone may sponsor a dispatched message, including in a later transaction.
    /// Relayers match the payment to the dispatched message ID and the amount the app accepts.
    /// @param cap Destination cap in native units when this request was funded.
    event NativeDropRequested(
        bytes32 indexed messageId,
        uint32 indexed destination,
        uint256 amount,
        uint128 cap,
        uint256 payment
    );

    constructor(InterchainGasPaymaster _igp) {
        require(address(_igp).code.length != 0, "NativeDropHook: invalid IGP");
        igp = _igp;
    }

    function hookType() external pure override returns (uint8) {
        return uint8(IPostDispatchHook.HookTypes.NATIVE_DROP);
    }

    /// @notice Enable only destinations whose IGP rate prices native value directly.
    function setNativeDropCap(
        uint32 destination,
        uint128 cap
    ) external onlyOwner {
        nativeDropCap[destination] = cap;
        if (cap == 0) {
            _removeDomain(destination);
        } else {
            _addDomain(destination);
        }
        emit NativeDropCapSet(destination, cap);
    }

    /// @notice Send collected drop fees to the IGP's beneficiary.
    function claim() external {
        Address.sendValue(payable(igp.beneficiary()), address(this).balance);
    }

    function supportsMetadata(
        bytes calldata metadata
    ) public view override returns (bool) {
        return
            super.supportsMetadata(metadata) &&
            (metadata.msgValue(0) == 0 ||
                metadata.feeToken(address(0)) == address(0));
    }

    function _quoteDispatch(
        bytes calldata metadata,
        bytes calldata message
    ) internal view override returns (uint256) {
        return _dropFee(message.destination(), metadata.msgValue(0));
    }

    function _postDispatch(
        bytes calldata metadata,
        bytes calldata message
    ) internal override {
        uint256 amount = metadata.msgValue(0);
        uint32 destination = message.destination();
        uint256 fee = _dropFee(destination, amount);
        require(msg.value >= fee, "NativeDropHook: insufficient payment");

        if (amount != 0) {
            emit NativeDropRequested(
                message.id(),
                destination,
                amount,
                nativeDropCap[destination],
                fee
            );
        }

        _refund(metadata, message, msg.value - fee);
    }

    function _dropFee(
        uint32 destination,
        uint256 amount
    ) internal view returns (uint256) {
        if (amount == 0) {
            return 0;
        }

        require(
            amount <= nativeDropCap[destination],
            "NativeDropHook: exceeds cap"
        );

        (uint128 rate, uint128 gasPrice) = igp.getExchangeRateAndGasPrice(
            destination
        );
        require(rate != 0 && gasPrice != 0, "NativeDropHook: missing price");

        // The IGP rate is scaled by 1e10. Round up to the next origin wei.
        return
            Math.mulDiv(
                amount + NATIVE_DROP_GAS * gasPrice,
                rate,
                1e10,
                Math.Rounding.Up
            );
    }
}
