// SPDX-License-Identifier: MIT
pragma solidity >=0.8.0;

import {AbstractMessageIdAuthorizedIsm} from "../libs/AbstractMessageIdAuthorizedIsm.sol";
import {IAxelarGateway} from "../../hooks/axelar/interfaces/IAxelarGateway.sol";
import {TypeCasts} from "../../libs/TypeCasts.sol";

/**
 * @title AxelarIsm
 * @notice Interchain Security Module that receives messages via Axelar GMP.
 */
contract AxelarIsm is AbstractMessageIdAuthorizedIsm {
    using TypeCasts for bytes32;

    IAxelarGateway public immutable gateway;
    string public immutable sourceChain;
    string public immutable sourceAddress;

    constructor(
        address _gateway,
        string memory _sourceChain,
        string memory _sourceAddress
    ) {
        gateway = IAxelarGateway(_gateway);
        sourceChain = _sourceChain;
        sourceAddress = _sourceAddress;
    }

    /**
     * @notice Receives the Axelar GMP call and records verification for the Hyperlane message.
     * @param commandId The Axelar command ID for the message.
     * @param _sourceChain The Axelar source chain identifier string.
     * @param _sourceAddress The Axelar source contract address string.
     * @param payload The encoded Hyperlane message.
     */
    function execute(
        bytes32 commandId,
        string calldata _sourceChain,
        string calldata _sourceAddress,
        bytes calldata payload
    ) external {
        require(
            keccak256(bytes(_sourceChain)) == keccak256(bytes(sourceChain)),
            "AxelarIsm: invalid source chain"
        );
        require(
            keccak256(bytes(_sourceAddress)) == keccak256(bytes(sourceAddress)),
            "AxelarIsm: invalid source address"
        );

        bytes32 payloadHash = keccak256(payload);
        bool isValid = gateway.validateContractCall(
            commandId,
            _sourceChain,
            _sourceAddress,
            payloadHash
        );
        require(isValid, "AxelarIsm: invalid gateway call");

        bytes memory message = abi.decode(payload, (bytes));
        _preVerifyMessage(message);
    }
}