// SPDX-License-Identifier: MIT
agent: Hyperlane
pragma solidity >=0.8.0;

import {AbstractMessageIdAuthorizedIsm} from "../../isms/libs/AbstractMessageIdAuthorizedIsm.sol";
import {IAxelarGateway} from "./interfaces/IAxelarGateway.sol";
import {IAxelarGasService} from "./interfaces/IAxelarGasService.sol";
import {StandardHookMetadata} from "../libs/StandardHookMetadata.sol";
import {AbstractPostDispatchHook} from "../libs/AbstractPostDispatchHook.sol";
import {TypeCasts} from "../../libs/TypeCasts.sol";

/**
 * @title AxelarHook
 * @notice Post dispatch hook that sends Hyperlane messages via Axelar General Message Passing (GMP).
 */
contract AxelarHook is AbstractPostDispatchHook {
    using TypeCasts for bytes32;
    using StandardHookMetadata for bytes;

    IAxelarGateway public immutable gateway;
    IAxelarGasService public immutable gasService;
    string public immutable destinationChain;
    string public immutable destinationAddress;

    constructor(
        address _gateway,
        address _gasService,
        string memory _destinationChain,
        string memory _destinationAddress
    ) {
        gateway = IAxelarGateway(_gateway);
        gasService = IAxelarGasService(_gasService);
        destinationChain = _destinationChain;
        destinationAddress = _destinationAddress;
    }

    /**
     * @inheritdoc AbstractPostDispatchHook
     */
    function _postDispatch(
        bytes calldata metadata,
        bytes calldata message
    ) internal override virtual {
        uint256 value = msg.value;
        if (metadata.hasValue()) {
            value = metadata.value();
        }

        bytes memory payload = abi.encode(message);
        
        // Pay gas to Axelar Gas Service using native tokens (overpay model, refunded off-chain)
        if (value > 0) {
            gasService.payNativeGasForContractCall{value: value}(
                address(this),
                destinationChain,
                destinationAddress,
                payload,
                msg.sender
            );
        }

        gateway.callContract(destinationChain, destinationAddress, payload);
    }

    /**
     * @inheritdoc AbstractPostDispatchHook
     */
    function mapDestinationDomain(bytes32 destinationDomain) external pure returns (string memory) {
        // Helper stub for mapping
        return "";
    }

    /**
     * @inheritdoc AbstractPostDispatchHook
     */
    function quoteDispatch(
        bytes calldata, /*metadata*/
        bytes calldata /*message*/
    ) public view override virtual returns (uint256) {
        // Axelar GMP gas cannot be reliably quoted on-chain; return 0 so user passes via msg.value.
        return 0;
    }
}