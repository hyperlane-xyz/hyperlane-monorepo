// SPDX-License-Identifier: MIT OR Apache-2.0
pragma solidity ^0.8.20;

import {ReceiveLibBaseE2} from "@layerzerolabs/lz-evm-messagelib-v2/contracts/ReceiveLibBaseE2.sol";
import {ISendLib, Packet} from "@layerzerolabs/lz-evm-protocol-v2/contracts/interfaces/ISendLib.sol";
import {IMessageLib, MessageLibType} from "@layerzerolabs/lz-evm-protocol-v2/contracts/interfaces/IMessageLib.sol";
import {SetConfigParam} from "@layerzerolabs/lz-evm-protocol-v2/contracts/interfaces/IMessageLibManager.sol";
import {ILayerZeroEndpointV2, MessagingFee} from "@layerzerolabs/lz-evm-protocol-v2/contracts/interfaces/ILayerZeroEndpointV2.sol";
import {PacketV1Codec} from "@layerzerolabs/lz-evm-protocol-v2/contracts/messagelib/libs/PacketV1Codec.sol";
import {ExecutorOptions} from "@layerzerolabs/lz-evm-protocol-v2/contracts/messagelib/libs/ExecutorOptions.sol";
import {Errors} from "@layerzerolabs/lz-evm-protocol-v2/contracts/libs/Errors.sol";
import {Transfer} from "@layerzerolabs/lz-evm-protocol-v2/contracts/libs/Transfer.sol";
import {UlnOptions} from "@layerzerolabs/lz-evm-messagelib-v2/contracts/uln/libs/UlnOptions.sol";
import {InboundPacket, PacketDecoder} from "@layerzerolabs/oapp-evm/contracts/precrime/libs/Packet.sol";
import {IERC165} from "@openzeppelin/contracts/utils/introspection/IERC165.sol";

import {Router} from "../../client/Router.sol";
import {ReverseMappingLib} from "../../libs/ReverseMapping.sol";
import {LayerZeroPacketV1} from "../../hooks/layerzero/libs/LayerZeroPacketV1.sol";
import {StandardHookMetadata} from "../../hooks/libs/StandardHookMetadata.sol";
import {TypeCasts} from "../../libs/TypeCasts.sol";

/// @notice LayerZero V2 MessageLib using the Hyperlane Mailbox's default hooks and ISM.
contract HyperlaneMessageLib is Router, ISendLib, ReceiveLibBaseE2 {
    using PacketV1Codec for bytes;
    using TypeCasts for bytes32;
    using ExecutorOptions for bytes;
    using ReverseMappingLib for ReverseMappingLib.Uint32ReverseMappingStorage;

    struct Dispatch {
        uint32 domain;
        bytes32 peer;
        bytes packet;
        bytes metadata;
        MessagingFee fee;
    }

    /// @notice Gas for the library and Endpoint in addition to the OApp's requested gas.
    uint256 public immutable receiveGasOverhead;

    ReverseMappingLib.Uint32ReverseMappingStorage private endpointIds;

    MessageLibType
        public constant
        override(IMessageLib, ReceiveLibBaseE2) messageLibType =
        MessageLibType.SendAndReceive;

    event RemoteRouterEnrolled(
        uint32 indexed domain,
        uint32 indexed eid,
        bytes32 router
    );
    event RemoteRouterUnenrolled(uint32 indexed domain, uint32 indexed eid);
    event PacketDispatched(bytes32 indexed guid, bytes32 indexed messageId);
    event FeeWithdrawn(address indexed recipient, uint256 amount);

    constructor(
        address _mailbox,
        address _endpoint,
        address _owner,
        uint256 _receiveGasOverhead
    ) Router(_mailbox) ReceiveLibBaseE2(_endpoint) {
        require(
            ILayerZeroEndpointV2(_endpoint).nativeToken() == address(0),
            "Native fees only"
        );
        receiveGasOverhead = _receiveGasOverhead;
        transferOwnership(_owner);
    }

    // ============ Sending ============

    function quote(
        Packet calldata packet,
        bytes calldata options,
        bool payInLzToken
    ) external view override returns (MessagingFee memory) {
        return _quote(packet, options, payInLzToken).fee;
    }

    function send(
        Packet calldata packet,
        bytes calldata options,
        bool payInLzToken
    )
        external
        override
        onlyEndpoint
        returns (MessagingFee memory, bytes memory)
    {
        Dispatch memory dispatch = _quote(packet, options, payInLzToken);

        // The Endpoint reimburses the native fee after send() returns.
        require(
            address(this).balance >= dispatch.fee.nativeFee,
            "Insufficient fee float"
        );
        bytes32 messageId = mailbox.dispatch{value: dispatch.fee.nativeFee}(
            dispatch.domain,
            dispatch.peer,
            dispatch.packet,
            dispatch.metadata
        );
        emit PacketDispatched(packet.guid, messageId);

        return (dispatch.fee, dispatch.packet);
    }

    function _quote(
        Packet calldata packet,
        bytes calldata options,
        bool payInLzToken
    ) internal view returns (Dispatch memory dispatch) {
        require(!payInLzToken, "Native fees only");
        require(packet.srcEid == localEid, "Invalid source EID");

        ReverseMappingLib.ReverseEntry memory entry = endpointIds.keyOf(
            packet.dstEid
        );
        require(entry.assigned, "Unknown destination EID");
        require(packet.receiver != bytes32(0), "Invalid receiver");

        dispatch.domain = entry.key;
        dispatch.peer = _mustHaveRemoteRouter(entry.key);
        dispatch.packet = PacketV1Codec.encode(packet);
        dispatch.metadata = StandardHookMetadata.format(
            0,
            _receiveGas(options) + receiveGasOverhead,
            address(this)
        );
        dispatch.fee.nativeFee = mailbox.quoteDispatch(
            dispatch.domain,
            dispatch.peer,
            dispatch.packet,
            dispatch.metadata
        );
    }

    /// @dev Sum duplicate lzReceive options, as LayerZero's options format allows.
    function _receiveGas(
        bytes calldata options
    ) internal pure returns (uint256 gasLimit) {
        require(
            uint16(bytes2(options)) == UlnOptions.TYPE_3,
            "Type-3 options required"
        );
        uint256 cursor = 2;
        while (cursor < options.length) {
            (uint8 optionType, bytes calldata option, uint256 next) = options
                .nextExecutorOption(cursor);
            require(
                uint8(options[cursor]) == ExecutorOptions.WORKER_ID &&
                    optionType == ExecutorOptions.OPTION_TYPE_LZRECEIVE,
                "Expected lzReceive option"
            );
            (uint128 gas, uint128 value) = option.decodeLzReceiveOption();
            require(value == 0, "Receive value unsupported");
            gasLimit += gas;
            cursor = next;
        }
        require(gasLimit != 0, "Receive gas required");
    }

    // ============ Receiving ============

    /// @dev Router.handle has already authenticated the Mailbox and the bytes32 remote peer.
    function _handle(
        uint32 originDomain,
        bytes32,
        bytes calldata encoded
    ) internal override {
        require(msg.value == 0, "Receive value unsupported");
        require(
            encoded.length >= LayerZeroPacketV1.MESSAGE_OFFSET &&
                encoded.version() == PacketV1Codec.PACKET_VERSION,
            "Invalid packet"
        );

        InboundPacket memory packet = PacketDecoder.decode(encoded);
        require(
            packet.origin.srcEid == remoteEid(originDomain),
            "Invalid source EID"
        );
        require(packet.dstEid == localEid, "Invalid destination EID");
        // PacketDecoder narrows to 20 bytes. Check the original identifier before delivery.
        address receiver = encoded.receiver().bytes32ToAddress();
        require(receiver != address(0), "Invalid EVM receiver");

        ILayerZeroEndpointV2 localEndpoint = ILayerZeroEndpointV2(endpoint);
        localEndpoint.verify(packet.origin, receiver, encoded.payloadHash());
        localEndpoint.lzReceive(
            packet.origin,
            receiver,
            packet.guid,
            packet.message,
            ""
        );
    }

    // ============ Route enrollment ============

    /// @notice Bind a Hyperlane domain, LayerZero EID and remote library together.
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
        require(router != bytes32(0), "Invalid remote library");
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

    // Every OApp opts into the Mailbox defaults when selecting this library.
    function setHook(address) public pure override {
        revert("Mailbox defaults only");
    }

    function setInterchainSecurityModule(address) public pure override {
        revert("Mailbox defaults only");
    }

    // ============ LayerZero library interface ============

    function supportsInterface(
        bytes4 id
    ) public view override(IERC165, ReceiveLibBaseE2) returns (bool) {
        return id == type(ISendLib).interfaceId || super.supportsInterface(id);
    }

    function isSupportedEid(uint32 eid) external view override returns (bool) {
        return endpointIds.keyOf(eid).assigned;
    }

    function version() external pure override returns (uint64, uint8, uint8) {
        return (1, 0, 2);
    }

    /// @dev No per-OApp settings, treasury, or LZ-token fee support in this version.
    function setConfig(
        address,
        SetConfigParam[] calldata
    ) external pure override {
        revert Errors.LZ_NotImplemented();
    }

    function getConfig(
        uint32,
        address,
        uint32
    ) external pure override returns (bytes memory) {
        revert Errors.LZ_NotImplemented();
    }

    function setTreasury(address) external pure override {
        revert Errors.LZ_NotImplemented();
    }

    function withdrawLzTokenFee(
        address,
        address,
        uint256
    ) external pure override {
        revert Errors.LZ_NotImplemented();
    }

    function withdrawFee(
        address _to,
        uint256 _amount
    ) external override onlyOwner {
        emit FeeWithdrawn(_to, _amount);
        Transfer.native(_to, _amount);
    }

    /// @dev Accept prefunding, Endpoint fee payments, and Hyperlane hook refunds.
    receive() external payable {}
}
