// SPDX-License-Identifier: MIT OR Apache-2.0
pragma solidity ^0.8.20;

import {ILayerZeroDVN} from "@layerzerolabs/lz-evm-messagelib-v2/contracts/uln/interfaces/ILayerZeroDVN.sol";
import {ILayerZeroExecutor} from "@layerzerolabs/lz-evm-messagelib-v2/contracts/interfaces/ILayerZeroExecutor.sol";
import {SendUln302} from "@layerzerolabs/lz-evm-messagelib-v2/contracts/uln/uln302/SendUln302.sol";
import {IReceiveUlnE2} from "@layerzerolabs/lz-evm-messagelib-v2/contracts/uln/interfaces/IReceiveUlnE2.sol";
import {EndpointV2} from "@layerzerolabs/lz-evm-protocol-v2/contracts/EndpointV2.sol";
import {Origin} from "@layerzerolabs/lz-evm-protocol-v2/contracts/interfaces/ILayerZeroEndpointV2.sol";
import {PacketV1Codec} from "@layerzerolabs/lz-evm-protocol-v2/contracts/messagelib/libs/PacketV1Codec.sol";
import {ExecutorOptions} from "@layerzerolabs/lz-evm-protocol-v2/contracts/messagelib/libs/ExecutorOptions.sol";
import {CalldataBytesLib} from "@layerzerolabs/lz-evm-protocol-v2/contracts/libs/CalldataBytesLib.sol";
import {Transfer} from "@layerzerolabs/lz-evm-protocol-v2/contracts/libs/Transfer.sol";

import {Router} from "../../client/Router.sol";
import {AbstractCcipReadIsm} from "../../isms/ccip-read/AbstractCcipReadIsm.sol";
import {DefaultIsm} from "../../isms/routing/DefaultIsm.sol";
import {IThresholdAddressFactory} from "../../interfaces/IThresholdAddressFactory.sol";
import {StandardHookMetadata} from "../../hooks/libs/StandardHookMetadata.sol";
import {Message} from "../../libs/Message.sol";
import {TypeCasts} from "../../libs/TypeCasts.sol";
import {ReverseMappingLib} from "../../libs/ReverseMapping.sol";

/// @notice Shared required DVN and executor for applications using the local ULN302 pair.
/// @dev Use zero ULN confirmations. The worker's DefaultIsm follows the Mailbox default at verification time.
contract HyperlaneWorker is
    Router,
    AbstractCcipReadIsm,
    ILayerZeroDVN,
    ILayerZeroExecutor
{
    using PacketV1Codec for bytes;
    using ExecutorOptions for bytes;
    using CalldataBytesLib for bytes;
    using ReverseMappingLib for ReverseMappingLib.Uint32ReverseMappingStorage;

    // Chainway payload-server layout: header | payload hash | gas | drop receiver | drop amount | source block.
    uint256 private constant HASH_START = 81;
    uint256 private constant GAS_START = HASH_START + 32;
    uint256 private constant BODY_SIZE = GAS_START + 8 + 20 + 16 + 8;

    EndpointV2 public immutable endpoint;
    SendUln302 public immutable sendUln;
    IReceiveUlnE2 public immutable receiveUln;
    uint32 public immutable localEid;
    uint256 public immutable receiveGasOverhead;
    ReverseMappingLib.Uint32ReverseMappingStorage private endpointIds;

    // The pinned SendUln calls the executor before its required DVNs in the same Endpoint.send.
    struct ExecutionJob {
        uint64 receiveGas;
        uint32 messageSize;
    }
    ExecutionJob private pendingJob;
    // Mailbox.process calls verify and handle atomically.
    mapping(bytes32 payloadHash => bytes message) private verifiedMessages;

    event RemoteRouterEnrolled(
        uint32 indexed domain,
        uint32 indexed eid,
        bytes32 router
    );
    event RemoteRouterUnenrolled(uint32 indexed domain, uint32 indexed eid);
    event PacketDispatched(
        bytes32 indexed payloadHash,
        bytes32 indexed messageId
    );

    struct Libraries {
        EndpointV2 endpoint;
        SendUln302 sendUln;
        IReceiveUlnE2 receiveUln;
        IThresholdAddressFactory aggregationFactory;
    }

    constructor(
        address _mailbox,
        Libraries memory libs,
        address _owner,
        uint256 _receiveGasOverhead,
        string[] memory urls_
    ) Router(_mailbox) {
        sendUln = libs.sendUln;
        receiveUln = libs.receiveUln;
        endpoint = libs.endpoint;
        localEid = endpoint.eid();
        require(endpoint.nativeToken() == address(0), "Native fees only");
        require(
            endpoint.isRegisteredLibrary(address(sendUln)) &&
                endpoint.isRegisteredLibrary(address(receiveUln)),
            "Unregistered ULN"
        );
        receiveGasOverhead = _receiveGasOverhead;
        address[] memory modules = new address[](2);
        modules[0] = address(new DefaultIsm(_mailbox));
        modules[1] = address(this);
        super.setInterchainSecurityModule(
            libs.aggregationFactory.deploy(modules, 2)
        );
        setUrls(urls_);
        transferOwnership(_owner);
    }

    modifier onlySendUln() {
        require(msg.sender == address(sendUln), "Only send ULN");
        _;
    }

    // ============ Source: executor and DVN callbacks ============

    function _executionJob(
        uint32 eid,
        address sender,
        uint256 size,
        bytes calldata options
    ) private view returns (ExecutionJob memory) {
        uint128 gasLimit;
        while (options.length != 0) {
            (uint8 kind, bytes calldata option, uint256 next) = options
                .nextExecutorOption(0);
            require(
                uint8(options[0]) == ExecutorOptions.WORKER_ID &&
                    kind == ExecutorOptions.OPTION_TYPE_LZRECEIVE,
                "Unsupported executor option"
            );
            (uint128 gas, uint128 value) = option.decodeLzReceiveOption();
            require(value == 0, "Receive value unsupported");
            gasLimit += gas;
            options = options[next:];
        }
        require(
            gasLimit != 0 && gasLimit <= type(uint64).max,
            "Invalid receive gas"
        );
        // SendLibBase bounds size by its uint32 maxMessageSize.
        address[] memory dvns = sendUln.getUlnConfig(sender, eid).requiredDVNs;
        for (uint256 i; i < dvns.length; ++i) {
            if (dvns[i] == address(this)) {
                return ExecutionJob(uint64(gasLimit), uint32(size));
            }
        }
        revert("Worker must be a required DVN");
    }

    function _quote(
        uint32 eid,
        ExecutionJob memory job,
        bytes memory body
    ) private view returns (uint256 fee, uint32 domain, bytes memory metadata) {
        ReverseMappingLib.ReverseEntry memory route = endpointIds.keyOf(eid);
        require(route.assigned, "Unknown destination EID");
        domain = route.key;

        // verify stores the payload for handle, at most one new data slot per 32 bytes.
        uint256 words = (uint256(job.messageSize) + 31) / 32;
        uint256 gasLimit = receiveGasOverhead + job.receiveGas + words * 22_100;
        metadata = StandardHookMetadata.format(0, gasLimit, address(this));
        fee = _Router_quoteDispatch(domain, body, metadata, address(0));
    }

    function getFee(
        uint32 eid,
        address sender,
        uint256 size,
        bytes calldata options
    ) external view returns (uint256) {
        ExecutionJob memory job = _executionJob(eid, sender, size, options);
        (uint256 fee, , ) = _quote(eid, job, new bytes(BODY_SIZE));
        return fee;
    }

    function assignJob(
        uint32 eid,
        address sender,
        uint256 size,
        bytes calldata options
    ) external onlySendUln returns (uint256) {
        require(pendingJob.receiveGas == 0, "Pending executor job");
        pendingJob = _executionJob(eid, sender, size, options);
        // The DVN callback charges the exact dispatch fee once the header is available.
        return 0;
    }

    function getFee(
        uint32,
        uint64 confirmations,
        address,
        bytes calldata options
    ) external pure returns (uint256) {
        _checkDvnOptions(confirmations, options);
        return 0;
    }

    function _checkDvnOptions(
        uint64 confirmations,
        bytes calldata options
    ) private pure {
        require(
            confirmations == 0 && options.length == 0,
            "Use ISM finality and no DVN options"
        );
    }

    function assignJob(
        AssignJobParam calldata job,
        bytes calldata options
    ) external payable onlySendUln returns (uint256 fee) {
        _checkDvnOptions(job.confirmations, options);
        ExecutionJob memory execution = pendingJob;
        require(execution.receiveGas != 0, "Worker must be executor");
        delete pendingJob;
        bytes memory body = abi.encodePacked(
            job.packetHeader,
            job.payloadHash,
            execution.receiveGas,
            address(0),
            uint128(0),
            uint64(block.number)
        );
        uint32 domain;
        bytes memory metadata;
        (fee, domain, metadata) = _quote(job.dstEid, execution, body);
        if (address(this).balance < fee) {
            sendUln.withdrawFee(address(this), fee - address(this).balance);
        }
        bytes32 id = _Router_dispatch(domain, fee, body, metadata, address(0));
        emit PacketDispatched(job.payloadHash, id);
    }

    // ============ Destination: CCIP-read ISM and recipient ============

    /// @dev The gateway receives the Hyperlane message and returns the raw PacketSent payload (GUID || OFT bytes).
    function _offchainLookupCalldata(
        bytes calldata message
    ) internal pure override returns (bytes memory) {
        return message;
    }

    function verify(
        bytes calldata metadata,
        bytes calldata message
    ) external override returns (bool) {
        require(
            Message.recipientAddress(message) == address(this),
            "Wrong recipient"
        );
        bytes calldata body = Message.body(message);
        require(
            body.length == BODY_SIZE &&
                body.version() == PacketV1Codec.PACKET_VERSION,
            "Invalid job"
        );
        bytes32 hash = keccak256(metadata);
        require(
            metadata.length >= 32 &&
                metadata.toB32(0) == keccak256(body[1:HASH_START]) &&
                hash == body.toB32(HASH_START),
            "Invalid payload"
        );
        // The stock relayer dry-runs each child directly. Only the aggregation needs a handoff to handle.
        if (msg.sender == address(_interchainSecurityModule)) {
            verifiedMessages[hash] = metadata[32:];
        }
        return true;
    }

    function _handle(
        uint32 domain,
        bytes32,
        bytes calldata body
    ) internal override {
        require(msg.value == 0, "Unexpected value");
        uint32 srcEid = body.srcEid();
        Origin memory origin = Origin(srcEid, body.sender(), body.nonce());
        require(
            srcEid == remoteEid(domain) && body.dstEid() == localEid,
            "Invalid packet path"
        );
        bytes32 hash = body.toB32(HASH_START);
        bytes memory message = verifiedMessages[hash];
        delete verifiedMessages[hash];

        bytes calldata header = body.header();
        receiveUln.verify(header, hash, 0);
        receiveUln.commitVerification(header, hash);

        address to = TypeCasts.bytes32ToAddress(body.receiver());
        bytes32 guid = keccak256(header[1:]);
        uint256 gasLimit = body.toU64(GAS_START);
        // A nonce gap or an underfunded relay transaction should retry through the Mailbox.
        require(
            origin.nonce <=
                endpoint.inboundNonce(to, origin.srcEid, origin.sender),
            "Earlier packet pending"
        );
        require(
            gasleft() >= (gasLimit * 64) / 63 + 40_000,
            "Insufficient execution gas"
        );
        try
            endpoint.lzReceive{gas: gasLimit}(origin, to, guid, message, "")
        {} catch {
            // The hash stays verified at the Endpoint for a permissionless retry.
            endpoint.lzReceiveAlert(
                origin,
                to,
                guid,
                gasLimit,
                0,
                message,
                "",
                ""
            );
        }
    }

    // ============ Route enrollment ============

    /// @notice Bind a Hyperlane domain, LayerZero EID and remote worker together.
    function enrollRemoteRouter(
        uint32 domain,
        uint32 eid,
        bytes32 router
    ) external onlyOwner {
        require(
            domain != localDomain && eid != localEid,
            "Expected remote chain"
        );
        endpointIds.assign(domain, eid);
        _enrollRemoteRouter(domain, router);
    }

    /// @dev The standard Router enrollment functions can rotate an existing peer.
    function _enrollRemoteRouter(
        uint32 domain,
        bytes32 router
    ) internal override {
        uint32 eid = remoteEid(domain);
        require(eid != 0, "Enroll with EID first");
        require(router != bytes32(0), "Invalid remote worker");
        super._enrollRemoteRouter(domain, router);
        emit RemoteRouterEnrolled(domain, eid, router);
    }

    function _unenrollRemoteRouter(uint32 domain) internal override {
        uint32 eid = endpointIds.remove(domain);
        super._unenrollRemoteRouter(domain);
        emit RemoteRouterUnenrolled(domain, eid);
    }

    function remoteEid(uint32 domain) public view returns (uint32) {
        return endpointIds.reverseKeyOf(domain);
    }

    // Every customer uses the same Mailbox hooks and composite verification.
    function setHook(address) public pure override {
        revert("Worker configuration is fixed");
    }

    function setInterchainSecurityModule(address) public pure override {
        revert("Worker configuration is fixed");
    }

    /// @notice Recover credited fees or the initial native dispatch float.
    function withdraw(
        uint256 accruedFees,
        uint256 amount,
        address payable to
    ) external onlyOwner {
        if (accruedFees != 0) sendUln.withdrawFee(address(this), accruedFees);
        Transfer.native(to, amount);
    }

    receive() external payable {}
}
