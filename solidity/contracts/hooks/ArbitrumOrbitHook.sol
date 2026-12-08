// SPDX-License-Identifier: MIT
pragma solidity >=0.8.0;

import { IInbox } from "@arbitrum/nitro-contracts/src/bridge/IInbox.sol";
import { AbstractMessageIdAuthorizedIsm } from "../isms/hook/AbstractMessageIdAuthorizedIsm.sol";
import { AbstractMailbox } from "../AbstractMailbox.sol";
import { StandardHookMetadata } from "./libs/StandardHookMetadata.sol";
import { TypeCasts } from "../libs/TypeCasts.sol";
import { MailboxClient } from "../MailboxClient.sol";

/**
 * @title ArbitrumOrbitHook
 * @notice Notice to send messages from L1 to L2 on an Arbitrum Orbit chain via the Inbox's `createRetryableTicket`.
 */
contract ArbitrumOrbitHook is MailboxClient {
    using StandardHookMetadata for bytes;
    using TypeCasts for address;

    // ============ Properties ============

    /// @notice Arbitrum Inbox contract on L1.
    IInbox public immutable inbox;
    /// @notice Destination L2 chain ID where messages are delivered.
    uint32 public immutable destinationDomain;
    /// @notice Destination L2 target contract (Hyperlane Mailbox on L2).
    address public immutable l2Mailbox;
    /// @notice ISM deployed corresponding to this hook.
    address public immutable ism;

    // ============ Constructor ============

    constructor(
        address _mailbox,
        address _inbox,
        uint32 _destinationDomain,
        address _l2Mailbox,
        address _ism
    ) MailboxClient(_mailbox) {
        inbox = IInbox(_inbox);
        destinationDomain = _destinationDomain;
        l2Mailbox = _l2Mailbox;
        ism = _ism;
    }

    // ============ External Functions ============

    /**
     * @notice Dispatches a message to L2 via Arbitrum's `createRetryableTicket`.
     * @param _message The Hyperlane message.
     * @param _metadata Metadata containing gas limit, max fee per gas, etc.
     */
    function postDispatch(
        bytes calldata _message,
        bytes calldata _metadata
    ) external payable virtual override {
        require(msg.sender == address(mailbox), "!mailbox");

        uint256 gasLimit = _metadata.gasLimit();
        if (gasLimit == 0) {
            gasLimit = 200000;
        }

        uint256 maxFeePerGas = tx.gasprice;
        uint256 maxSubmissionCost = inbox.calculateRetryableSubmissionFee(
            _message.length
        );
        uint256 value = msg.value;

        address excessFeeRefundAddress = msg.sender;
        address callValueRefundAddress = msg.sender;

        bytes memory data = abi.encodeWithSelector(
            AbstractMailbox.process.selector,
            _metadata,
            _message
        );

        inbox.createRetryableTicket{value: value}(
            l2Mailbox,
            0,
            maxSubmissionCost,
            excessFeeRefundAddress,
            callValueRefundAddress,
            gasLimit,
            maxFeePerGas,
            data
        );
    }

    /**
     * @notice Returns the required quote for dispatching a message.
     */
    function quoteDispatch(
        bytes calldata _message,
        bytes calldata _metadata
    ) public view virtual returns (uint256) {
        uint256 gasLimit = _metadata.gasLimit();
        if (gasLimit == 0) {
            gasLimit = 200000;
        }
        uint256 maxFeePerGas = tx.gasprice;
        uint256 maxSubmissionCost = inbox.calculateRetryableSubmissionFee(
            _message.length
        );
        return maxSubmissionCost + (gasLimit * maxFeePerGas);
    }
}