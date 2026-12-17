// SPDX-License-Identifier: MIT OR Apache-2.0
pragma solidity >=0.8.0;

import {IL1MessageQueue, IScrollSystemConfig} from "../interfaces/scroll/IL1MessageQueue.sol";
import {IL1ScrollMessenger, IScrollChain} from "../interfaces/scroll/IL1ScrollMessenger.sol";
import {IL2ScrollMessenger} from "../interfaces/scroll/IL2ScrollMessenger.sol";

/**
 * @title MockL1MessageQueue
 * @notice Test double for Scroll's `L1MessageQueueV2` fee estimator, gas bounds, and queue index counter.
 */
contract MockL1MessageQueue is IL1MessageQueue, IScrollSystemConfig {
    uint256 public constant INTRINSIC_GAS_TX = 21_000;
    uint256 public constant INTRINSIC_GAS_PER_BYTE = 40;
    uint32 public constant DEFAULT_MAX_GAS_LIMIT = 10_000_000;

    uint256 public l2BaseFee;
    uint256 public nextCrossDomainMessageIndex;
    uint32 public maxGasLimit = DEFAULT_MAX_GAS_LIMIT;
    address internal systemConfigOverride;

    constructor(uint256 _l2BaseFee) {
        l2BaseFee = _l2BaseFee;
    }

    function systemConfig() external view override returns (address) {
        return
            systemConfigOverride == address(0)
                ? address(this)
                : systemConfigOverride;
    }

    function setSystemConfig(address _systemConfig) external {
        systemConfigOverride = _systemConfig;
    }

    function setMaxGasLimit(uint32 _maxGasLimit) external {
        maxGasLimit = _maxGasLimit;
    }

    function messageQueueParameters()
        external
        view
        override
        returns (
            uint32 _maxGasLimit,
            uint112 baseFeeOverhead,
            uint112 baseFeeScalar
        )
    {
        return (maxGasLimit, 0, 0);
    }

    function setL2BaseFee(uint256 _l2BaseFee) external {
        l2BaseFee = _l2BaseFee;
    }

    function incrementIndex() external returns (uint256 index) {
        index = nextCrossDomainMessageIndex;
        nextCrossDomainMessageIndex = index + 1;
    }

    function estimateCrossDomainMessageFee(
        uint256 gasLimit
    ) external view override returns (uint256) {
        return gasLimit * l2BaseFee;
    }

    function calculateIntrinsicGasFee(
        bytes calldata data
    ) public pure override returns (uint256) {
        return INTRINSIC_GAS_TX + data.length * INTRINSIC_GAS_PER_BYTE;
    }
}

/**
 * @title MockL1ScrollMessenger
 * @notice Test double faithfully mirroring `L1ScrollMessenger` fee accounting, withdraw trie Merkle
 * verification, `xDomainMessageSender` lifecycle, and non-reverting `FailedRelayedMessage` semantics.
 */
contract MockL1ScrollMessenger is IL1ScrollMessenger, IScrollChain {
    address internal constant DEFAULT_XDOMAIN_MESSAGE_SENDER = address(1);

    address internal rollupOverride;
    address public override messageQueueV2;
    address public override xDomainMessageSender =
        DEFAULT_XDOMAIN_MESSAGE_SENDER;

    mapping(bytes32 messageHash => bool executed)
        public
        override isL2MessageExecuted;
    mapping(uint256 batchIndex => bytes32 root) public override withdrawRoots;
    mapping(uint256 batchIndex => bool finalized) public finalizedBatches;

    bool public forceFailRelay;
    bool public revertOnRelayFailure = true;
    bool public enforceMerkleProof;

    constructor(address _messageQueueV2) {
        messageQueueV2 = _messageQueueV2;
        rollupOverride = address(this);
    }

    function rollup() public view override returns (address) {
        return rollupOverride == address(0) ? address(this) : rollupOverride;
    }

    function setRollup(address _rollup) external {
        rollupOverride = _rollup;
    }

    function isBatchFinalized(
        uint256 batchIndex
    ) external view override returns (bool) {
        return finalizedBatches[batchIndex];
    }

    function setMessageQueue(address _messageQueueV2) external {
        messageQueueV2 = _messageQueueV2;
        xDomainMessageSender = DEFAULT_XDOMAIN_MESSAGE_SENDER;
    }

    function setBatchWithdrawRoot(
        uint256 batchIndex,
        bytes32 root,
        bool finalized
    ) external {
        withdrawRoots[batchIndex] = root;
        finalizedBatches[batchIndex] = finalized;
        enforceMerkleProof = true;
    }

    function setEnforceMerkleProof(bool _enforce) external {
        enforceMerkleProof = _enforce;
    }

    function setForceFailRelay(bool _forceFail) external {
        forceFailRelay = _forceFail;
    }

    function setRevertOnRelayFailure(bool _revertOnFailure) external {
        revertOnRelayFailure = _revertOnFailure;
    }

    function sendMessage(
        address target,
        uint256 value,
        bytes calldata message,
        uint256 gasLimit
    ) external payable override {
        _sendMessage(target, value, message, gasLimit, msg.sender);
    }

    function sendMessage(
        address target,
        uint256 value,
        bytes calldata message,
        uint256 gasLimit,
        address refundAddress
    ) external payable override {
        _sendMessage(target, value, message, gasLimit, refundAddress);
    }

    function relayMessageWithProof(
        address from,
        address to,
        uint256 value,
        uint256 nonce,
        bytes memory message,
        L2MessageProof memory proof
    ) external override {
        bytes32 xDomainCalldataHash = computeXDomainCalldataHash(
            from,
            to,
            value,
            nonce,
            message
        );
        require(
            !isL2MessageExecuted[xDomainCalldataHash],
            "Message was already successfully executed"
        );
        if (enforceMerkleProof) {
            IScrollChain rollupContract = IScrollChain(rollup());
            require(
                rollupContract.isBatchFinalized(proof.batchIndex),
                "Batch is not finalized"
            );
            require(
                _verifyMerkleProof(
                    rollupContract.withdrawRoots(proof.batchIndex),
                    xDomainCalldataHash,
                    nonce,
                    proof.merkleProof
                ),
                "Invalid proof"
            );
        }

        _executeL2ToL1Call(from, to, value, message, xDomainCalldataHash);
    }

    function computeXDomainCalldataHash(
        address from,
        address to,
        uint256 value,
        uint256 nonce,
        bytes memory message
    ) public pure returns (bytes32) {
        return
            keccak256(
                abi.encodeWithSignature(
                    "relayMessage(address,address,uint256,uint256,bytes)",
                    from,
                    to,
                    value,
                    nonce,
                    message
                )
            );
    }

    function _sendMessage(
        address target,
        uint256 value,
        bytes calldata message,
        uint256 gasLimit,
        address refundAddress
    ) internal {
        uint256 messageNonce = MockL1MessageQueue(messageQueueV2)
            .nextCrossDomainMessageIndex();
        bytes memory xDomainCalldata = abi.encodeWithSignature(
            "relayMessage(address,address,uint256,uint256,bytes)",
            msg.sender,
            target,
            value,
            messageNonce,
            message
        );
        (uint32 maxGas, , ) = IScrollSystemConfig(
            IL1MessageQueue(messageQueueV2).systemConfig()
        ).messageQueueParameters();
        require(gasLimit <= uint256(maxGas), "Gas limit exceeded");

        uint256 intrinsicGas = MockL1MessageQueue(messageQueueV2)
            .calculateIntrinsicGasFee(xDomainCalldata);
        require(gasLimit >= intrinsicGas, "Gas limit below intrinsic gas");

        uint256 fee = MockL1MessageQueue(messageQueueV2)
            .estimateCrossDomainMessageFee(gasLimit);
        require(msg.value >= fee + value, "Insufficient msg.value");

        MockL1MessageQueue(messageQueueV2).incrementIndex();
        emit SentMessage(
            msg.sender,
            target,
            value,
            messageNonce,
            gasLimit,
            message
        );

        uint256 refund = msg.value - fee - value;
        if (refund > 0) {
            (bool ok, ) = refundAddress.call{value: refund}("");
            require(ok, "Failed to refund the fee");
        }
    }

    function _executeL2ToL1Call(
        address from,
        address to,
        uint256 value,
        bytes memory message,
        bytes32 xDomainCalldataHash
    ) internal {
        if (forceFailRelay) {
            emit FailedRelayedMessage(xDomainCalldataHash);
            return;
        }

        xDomainMessageSender = from;
        (bool success, bytes memory ret) = to.call{value: value}(message);
        xDomainMessageSender = DEFAULT_XDOMAIN_MESSAGE_SENDER;

        if (success) {
            isL2MessageExecuted[xDomainCalldataHash] = true;
            emit RelayedMessage(xDomainCalldataHash);
        } else if (revertOnRelayFailure) {
            assembly {
                revert(add(ret, 0x20), mload(ret))
            }
        } else {
            emit FailedRelayedMessage(xDomainCalldataHash);
        }
    }

    function _verifyMerkleProof(
        bytes32 root,
        bytes32 leafHash,
        uint256 nonce,
        bytes memory proof
    ) internal pure returns (bool) {
        if (proof.length % 32 != 0) {
            return false;
        }
        uint256 depth = proof.length / 32;
        bytes32 computed = leafHash;
        uint256 idx = nonce;
        for (uint256 i = 0; i < depth; ++i) {
            bytes32 sibling;
            assembly {
                sibling := mload(add(add(proof, 0x20), mul(i, 0x20)))
            }
            computed = (idx % 2 == 0)
                ? keccak256(abi.encodePacked(computed, sibling))
                : keccak256(abi.encodePacked(sibling, computed));
            idx /= 2;
        }
        return computed == root;
    }

    receive() external payable {}
}

/**
 * @title MockL2ScrollMessenger
 * @notice Test double mirroring `L2ScrollMessenger` (`msg.value == value` enforcement on outbound
 * L2 -> L1 messages and `xDomainMessageSender` scoping on inbound L1 -> L2 relays).
 */
contract MockL2ScrollMessenger is IL2ScrollMessenger {
    address internal constant DEFAULT_XDOMAIN_MESSAGE_SENDER = address(1);

    address public override xDomainMessageSender =
        DEFAULT_XDOMAIN_MESSAGE_SENDER;
    uint256 public nextNonce;
    bool public revertOnFailure = true;
    address public overrideSender;

    function resetXDomainMessageSender() external {
        xDomainMessageSender = DEFAULT_XDOMAIN_MESSAGE_SENDER;
    }

    function setRevertOnFailure(bool _revert) external {
        revertOnFailure = _revert;
    }

    function setOverrideXDomainSender(address _sender) external {
        overrideSender = _sender;
    }

    function sendMessage(
        address target,
        uint256 value,
        bytes calldata message,
        uint256 gasLimit
    ) external payable override {
        _sendL2Message(target, value, message, gasLimit);
    }

    function sendMessage(
        address target,
        uint256 value,
        bytes calldata message,
        uint256 gasLimit,
        address
    ) external payable override {
        _sendL2Message(target, value, message, gasLimit);
    }

    function relayMessage(
        address from,
        address to,
        uint256 value,
        uint256 nonce,
        bytes calldata message
    ) external override {
        address effectiveFrom = overrideSender == address(0)
            ? from
            : overrideSender;
        bytes32 msgHash = keccak256(
            abi.encodeWithSignature(
                "relayMessage(address,address,uint256,uint256,bytes)",
                effectiveFrom,
                to,
                value,
                nonce,
                message
            )
        );

        xDomainMessageSender = effectiveFrom;
        (bool success, bytes memory ret) = to.call{value: value}(message);
        xDomainMessageSender = DEFAULT_XDOMAIN_MESSAGE_SENDER;

        if (success) {
            emit RelayedMessage(msgHash);
        } else if (revertOnFailure) {
            assembly {
                revert(add(ret, 0x20), mload(ret))
            }
        } else {
            emit FailedRelayedMessage(msgHash);
        }
    }

    function _sendL2Message(
        address target,
        uint256 value,
        bytes calldata message,
        uint256 gasLimit
    ) internal {
        require(msg.value == value, "msg.value mismatch");
        uint256 nonce = nextNonce++;
        emit SentMessage(msg.sender, target, value, nonce, gasLimit, message);
    }

    receive() external payable {}
}
