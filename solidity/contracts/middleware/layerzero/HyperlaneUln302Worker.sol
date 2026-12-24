// SPDX-License-Identifier: MIT
pragma solidity >=0.8.24;

// ============ Internal Imports ============
import {LayerZeroPayloadIsm, IPayloadRecipient} from "./LayerZeroPayloadIsm.sol";
import {LayerZeroWorkerMessage} from "./libs/LayerZeroWorkerMessage.sol";
import {TypeCasts} from "../../libs/TypeCasts.sol";
import {ReentrancyGuardTransient} from "../../libs/ReentrancyGuardTransient.sol";
import {IRoutingIsm} from "../../interfaces/isms/IRoutingIsm.sol";
import {IInterchainSecurityModule} from "../../interfaces/IInterchainSecurityModule.sol";
import {Router} from "../../client/Router.sol";
import {StandardHookMetadata} from "../../hooks/libs/StandardHookMetadata.sol";
import {Message} from "../../libs/Message.sol";
import {ReverseMappingLib} from "../../libs/ReverseMapping.sol";

// ============ External Imports ============
import {IOAppCore} from "@layerzerolabs/oapp-evm/contracts/oapp/interfaces/IOAppCore.sol";
import {ILayerZeroDVN} from "@layerzerolabs/lz-evm-messagelib-v2/contracts/uln/interfaces/ILayerZeroDVN.sol";
import {ILayerZeroExecutor} from "@layerzerolabs/lz-evm-messagelib-v2/contracts/interfaces/ILayerZeroExecutor.sol";
import {IReceiveUlnE2} from "@layerzerolabs/lz-evm-messagelib-v2/contracts/uln/interfaces/IReceiveUlnE2.sol";
import {ExecutorOptions} from "@layerzerolabs/lz-evm-messagelib-v2/contracts/libs/ExecutorOptions.sol";
import {ISendLib, Packet} from "@layerzerolabs/lz-evm-protocol-v2/contracts/interfaces/ISendLib.sol";
import {PacketV1Codec} from "@layerzerolabs/lz-evm-protocol-v2/contracts/messagelib/libs/PacketV1Codec.sol";
import {ILayerZeroEndpointV2, Origin} from "@layerzerolabs/lz-evm-protocol-v2/contracts/interfaces/ILayerZeroEndpointV2.sol";

import {Ownable2StepUpgradeable} from "@openzeppelin/contracts-upgradeable/access/Ownable2StepUpgradeable.sol";
import {Address} from "@openzeppelin/contracts/utils/Address.sol";
import {IERC165} from "@openzeppelin/contracts/utils/introspection/IERC165.sol";
import {OwnableUpgradeable} from "@openzeppelin/contracts-upgradeable/access/OwnableUpgradeable.sol";

/// @title HyperlaneUln302Worker
/// @notice LayerZero V2 executor and DVN for one local OApp.
/// @dev Enroll each remote worker and EID by domain. Prefund sending workers.
/// In DVN mode, VERIFY votes and commits atomically. In the OApp config on
/// both ULN302 libraries, set Hyperlane as the sole required DVN, optionalDVNCount to
/// 255 (NIL_DVN_COUNT), optionalDVNThreshold to 0 and optionalDVNs to [].
/// A count of 0 inherits the library's default optional DVNs.
/// The verification ISM determines finality. LayerZero confirmations are ignored.
/// EXECUTE has no Hyperlane origin proof; the relayer must check its origin
/// dispatch. Pausing the verification ISM does not stop committed packets.
/// A nilified packet cannot receive another vote from this one-shot VERIFY.
/// Execution requires a working payload URL, positive lzReceive gas and zero
/// call value. Block SEND_AND_CALL at the OApp; compose and ordered execution
/// are unsupported. IGP overhead must cover processing beyond lzReceive gas.
/// Native drops require an enabled IGP cap. The relayer must match the
/// trusted IGP's NativeDropRequested event to the dispatch ID and amount,
/// then fund Mailbox.process even if the packet was delivered or skipped.
contract HyperlaneUln302Worker is
    ILayerZeroDVN,
    ILayerZeroExecutor,
    IRoutingIsm,
    IPayloadRecipient,
    Router,
    Ownable2StepUpgradeable,
    ReentrancyGuardTransient
{
    using Message for bytes;
    using LayerZeroWorkerMessage for bytes;
    using ReverseMappingLib for ReverseMappingLib.Uint32ReverseMappingStorage;

    // ============ Constants ============

    // solhint-disable-next-line const-name-snakecase
    uint8 public constant moduleType = uint8(Types.ROUTING);
    uint64 internal constant MAX_CONFIRMATIONS = type(uint64).max;

    // Destination gas for the LayerZero DVN vote and commit.
    uint256 internal constant VERIFY_GAS = 145_000;

    // ============ Storage ============

    uint32 public localEid;
    ILayerZeroEndpointV2 public endpoint;

    ReverseMappingLib.Uint32ReverseMappingStorage private remoteEids;

    LayerZeroPayloadIsm public payloadIsm;
    IOAppCore public oapp;

    // ============ Events ============

    event DestinationConfigured(uint32 indexed domain, uint32 indexed eid);
    event DestinationRemoved(uint32 indexed domain, uint32 indexed eid);
    event Swept(address indexed to, uint256 amount);

    // ============ Errors ============

    error ZeroAddress();
    error ZeroEid();
    error InvalidRemoteRouter(bytes32 router);
    error ConflictingEid(uint32 domain, uint32 eid);
    error OnlySendLib();
    error WrongOApp(address oapp);
    error UnsupportedLibrary(address lib);
    error UnsupportedNativeTokenEndpoint(address nativeToken);
    error UnknownEid(uint32 eid);
    error WrongSrcEid(uint32 domain, uint32 srcEid);
    error WrongDstEid(uint32 dstEid);
    error OptionsNotSupported();
    error InvalidHeader();
    error InvalidOptions();
    error UnsupportedOption(uint8 optionType);
    error NativeValueNotSupported();
    error InvalidReceiveGas(uint256 gas);

    // ============ Modifiers ============

    modifier onlySendLib(address _sender, uint32 _dstEid) {
        if (msg.sender != _sendUln(_sender, _dstEid)) {
            revert OnlySendLib();
        }

        _;
    }

    // ============ Initialization ============

    constructor(address _mailbox) Router(_mailbox) {
        _disableInitializers();
    }

    /// @notice Prefund the worker before its first send. LayerZero credits fees
    /// only after assignJob returns.
    receive() external payable {}

    function initialize(
        address owner_,
        IOAppCore oapp_,
        LayerZeroPayloadIsm payloadIsm_,
        address hook_,
        address ism_
    ) external initializer {
        if (
            owner_ == address(0) ||
            address(oapp_) == address(0) ||
            address(payloadIsm_).code.length == 0
        ) {
            revert ZeroAddress();
        }

        oapp = oapp_;
        endpoint = oapp_.endpoint();
        // Send library withdrawals must replenish the native balance used for dispatch.
        address nativeToken = endpoint.nativeToken();
        if (nativeToken != address(0)) {
            revert UnsupportedNativeTokenEndpoint(nativeToken);
        }
        localEid = endpoint.eid();

        if (localEid == 0) {
            revert ZeroEid();
        }

        payloadIsm = payloadIsm_;
        _MailboxClient_initialize(hook_, ism_, owner_);
    }

    // ============ LayerZero executor ============

    /// @inheritdoc ILayerZeroExecutor
    /// @dev SendUln302.quote calls this via _quote to price EXECUTE.
    function getFee(
        uint32 dstEid,
        address sender,
        uint256,
        bytes calldata options
    ) external view returns (uint256) {
        _sendUln(sender, dstEid);

        return _executorDispatch(dstEid, options, true).fee;
    }

    /// @inheritdoc ILayerZeroExecutor
    /// @dev SendUln302.send calls this via _payExecutor to dispatch EXECUTE.
    function assignJob(
        uint32 dstEid,
        address sender,
        uint256,
        bytes calldata options
    ) external onlySendLib(sender, dstEid) returns (uint256) {
        return _dispatchJob(_executorDispatch(dstEid, options, false));
    }

    // ============ LayerZero DVN ============

    /// @inheritdoc ILayerZeroDVN
    /// @dev SendUln302.quote calls this via _getFees to price VERIFY.
    function getFee(
        uint32 dstEid,
        uint64,
        address sender,
        bytes calldata options
    ) external view returns (uint256) {
        _sendUln(sender, dstEid);

        // ULN omits the header and hash from fee queries. VERIFY has a fixed wire length.
        return
            _dvnDispatch(
                dstEid,
                options,
                new bytes(LayerZeroWorkerMessage.VERIFY_LENGTH)
            ).fee;
    }

    /// @inheritdoc ILayerZeroDVN
    /// @dev SendUln302.send calls this via _assignJobs to dispatch VERIFY.
    function assignJob(
        AssignJobParam calldata param,
        bytes calldata options
    )
        external
        payable
        onlySendLib(param.sender, param.dstEid)
        returns (uint256)
    {
        bytes calldata header = param.packetHeader;
        (uint32 src, uint32 dst) = _checkHeader(header);

        // Hyperlane's verification ISM determines source finality. The
        // LayerZero confirmations parameter is intentionally ignored.
        if (
            src != localEid ||
            dst != param.dstEid ||
            PacketV1Codec.sender(header) !=
            TypeCasts.addressToBytes32(param.sender)
        ) {
            revert InvalidHeader();
        }

        bytes memory body = LayerZeroWorkerMessage.formatVerify(
            header,
            param.payloadHash
        );
        return _dispatchJob(_dvnDispatch(param.dstEid, options, body));
    }

    // ============ Dispatch ============

    struct Dispatch {
        uint32 domain;
        bytes body;
        bytes metadata;
        uint256 fee;
    }

    function _dvnDispatch(
        uint32 dstEid,
        bytes calldata options,
        bytes memory body
    ) internal view returns (Dispatch memory) {
        if (options.length != 0) {
            revert OptionsNotSupported();
        }

        return _quoteDelivery(_domainForEid(dstEid), body, VERIFY_GAS, 0);
    }

    function _executorDispatch(
        uint32 dstEid,
        bytes calldata options,
        bool quoting
    ) internal view returns (Dispatch memory job) {
        uint32 domain = _domainForEid(dstEid);
        (uint256 gas, Drop memory drop) = _parseExecutorOptions(options);

        if (gas == 0 || gas > type(uint64).max) {
            revert InvalidReceiveGas(gas);
        }

        bytes memory body = LayerZeroWorkerMessage.formatExecute(
            _packetHeader(dstEid, quoting),
            uint64(gas),
            drop.recipient,
            drop.amount
        );

        job = _quoteDelivery(domain, body, gas, drop.amount);

        // A disabled IGP lane ignores msgValue. A higher quote does not prove
        // the hook funds the drop, so only use compatible hook configurations.
        if (drop.amount != 0) {
            uint256 deliveryOnly = _quoteDelivery(domain, body, gas, 0).fee;
            require(job.fee > deliveryOnly, "Native drops unsupported");
        }
    }

    struct Drop {
        uint128 amount;
        address recipient;
    }

    /// @dev Sum receive gas and allow native drops to a single EVM recipient.
    function _parseExecutorOptions(
        bytes calldata options
    ) internal pure returns (uint256 gas, Drop memory drop) {
        uint256 cursor;
        while (cursor < options.length) {
            // nextExecutorOption skips the worker ID.
            if (uint8(options[cursor]) != ExecutorOptions.WORKER_ID) {
                revert InvalidOptions();
            }
            (
                uint8 optionType,
                bytes calldata data,
                uint256 next
            ) = ExecutorOptions.nextExecutorOption(options, cursor);
            cursor = next;

            if (optionType == ExecutorOptions.OPTION_TYPE_LZRECEIVE) {
                (uint128 receiveGas, uint128 value) = ExecutorOptions
                    .decodeLzReceiveOption(data);

                if (value != 0) revert NativeValueNotSupported();
                gas += receiveGas;
            } else if (optionType == ExecutorOptions.OPTION_TYPE_NATIVE_DROP) {
                (uint128 amount, bytes32 recipient) = ExecutorOptions
                    .decodeNativeDropOption(data);

                if (amount == 0) continue;
                address to = TypeCasts.bytes32ToAddress(recipient);

                if (
                    to == address(0) ||
                    (drop.amount != 0 && drop.recipient != to)
                ) {
                    revert InvalidOptions();
                }

                drop.recipient = to;
                drop.amount += amount;
            } else {
                revert UnsupportedOption(optionType);
            }
        }
    }

    function _checkHeader(
        bytes calldata header
    ) internal pure returns (uint32 src, uint32 dst) {
        if (
            header.length != LayerZeroWorkerMessage.HEADER_LENGTH ||
            PacketV1Codec.version(header) != PacketV1Codec.PACKET_VERSION
        ) {
            revert InvalidHeader();
        }
        return (PacketV1Codec.srcEid(header), PacketV1Codec.dstEid(header));
    }

    function _packetHeader(
        uint32 dstEid,
        bool quoting
    ) internal view returns (bytes memory) {
        bytes32 peer = oapp.peers(dstEid);
        require(peer != bytes32(0), "OApp peer missing");

        uint64 nonce = endpoint.outboundNonce(address(oapp), dstEid, peer);
        // EndpointV2 increments the path nonce before the executor assignment.
        if (quoting) {
            nonce++;
        }

        Packet memory packet;
        packet.nonce = nonce;
        packet.srcEid = localEid;
        packet.sender = address(oapp);
        packet.dstEid = dstEid;
        packet.receiver = peer;
        return PacketV1Codec.encodePacketHeader(packet);
    }

    function _quoteDelivery(
        uint32 domain,
        bytes memory body,
        uint256 destinationGas,
        uint256 destinationValue
    ) internal view returns (Dispatch memory job) {
        job.domain = domain;
        job.body = body;
        job.metadata = StandardHookMetadata.formatMetadata(
            destinationValue,
            destinationGas,
            address(this),
            ""
        );
        job.fee = _Router_quoteDispatch(
            domain,
            body,
            job.metadata,
            address(hook)
        );
    }

    function _dispatchJob(Dispatch memory job) internal returns (uint256) {
        uint256 balance = address(this).balance;

        if (balance < job.fee) {
            ISendLib(msg.sender).withdrawFee(address(this), job.fee - balance);
        }

        _Router_dispatch(
            job.domain,
            job.fee,
            job.body,
            job.metadata,
            address(hook)
        );
        return job.fee;
    }

    // ============ Destination verification and execution ============

    function interchainSecurityModule()
        external
        view
        override
        returns (IInterchainSecurityModule)
    {
        return this;
    }

    /// @notice Configured VERIFY module. Zero follows the current Mailbox default.
    function verificationIsm()
        external
        view
        returns (IInterchainSecurityModule)
    {
        return _interchainSecurityModule;
    }

    function route(
        bytes calldata message
    ) public view returns (IInterchainSecurityModule) {
        if (
            message.body().messageType() ==
            LayerZeroWorkerMessage.MessageType.VERIFY
        ) {
            return
                address(_interchainSecurityModule) == address(0)
                    ? mailbox.defaultIsm()
                    : _interchainSecurityModule;
        }

        return payloadIsm;
    }

    // EXECUTE verification performs delivery. Only the Mailbox may start it for this recipient.
    function verify(
        bytes calldata metadata,
        bytes calldata message
    ) external onlyMailbox returns (bool) {
        require(
            message.recipientAddress() == address(this),
            "Wrong worker recipient"
        );

        return route(message).verify(metadata, message);
    }

    function _handle(
        uint32 origin,
        bytes32,
        bytes calldata body
    ) internal override {
        if (body.messageType() == LayerZeroWorkerMessage.MessageType.EXECUTE) {
            // The body specifies the minimum. Only Mailbox.process supplies funds.
            (address payable recipient, uint128 minimum) = body.nativeDrop();
            require(msg.value >= minimum, "Insufficient native drop");

            if (msg.value != 0) {
                require(recipient != address(0), "No native drop recipient");
                Address.sendValue(recipient, msg.value);
            }
            return;
        }

        bytes calldata header = body.header();
        (Origin memory source, bytes32 committed, bool cleared) = _packet(
            origin,
            header
        );
        bytes32 hash = body.payloadHash();

        if (cleared || committed == hash) {
            return;
        }

        IReceiveUlnE2 lib = _receiveUln(source.srcEid);
        lib.verify(header, hash, MAX_CONFIRMATIONS);
        lib.commitVerification(header, hash);
    }

    function execute(
        bytes calldata metadata,
        bytes calldata message
    ) external nonReentrant {
        require(msg.sender == address(payloadIsm), "Only payload ISM");
        require(metadata.length >= 32, "Payload missing GUID");

        bytes calldata body = message.body();
        (Origin memory origin, bytes32 committed, bool cleared) = _packet(
            message.origin(),
            body.header()
        );

        // Skip repeat delivery. The Mailbox still calls _handle for the native drop.
        if (cleared) return;

        if (
            committed == bytes32(0) || committed == bytes32(type(uint256).max)
        ) {
            // If delivery reverts, this commit rolls back too. Anyone can
            // commit separately after quorum to unblock later nonces.
            _receiveUln(origin.srcEid).commitVerification(
                body.header(),
                keccak256(metadata)
            );
        }

        endpoint.lzReceive{gas: body.receiveGas()}(
            origin,
            address(oapp),
            bytes32(metadata[:32]),
            metadata[32:],
            ""
        );
    }

    function _packet(
        uint32 domain,
        bytes calldata header
    )
        internal
        view
        returns (Origin memory origin, bytes32 committed, bool cleared)
    {
        (uint32 src, uint32 dst) = _checkHeader(header);

        if (dst != localEid) {
            revert WrongDstEid(dst);
        }
        if (src == 0 || domainToEid(domain) != src) {
            revert WrongSrcEid(domain, src);
        }

        origin = Origin(
            src,
            PacketV1Codec.sender(header),
            PacketV1Codec.nonce(header)
        );

        address receiver = PacketV1Codec.receiverB20(header);

        if (receiver != address(oapp)) {
            revert WrongOApp(receiver);
        }

        committed = endpoint.inboundPayloadHash(
            receiver,
            src,
            origin.sender,
            origin.nonce
        );

        // A cleared or skipped packet cannot be verified again.
        cleared =
            committed == bytes32(0) &&
            !endpoint.verifiable(origin, receiver);
    }

    function _receiveUln(uint32 srcEid) internal view returns (IReceiveUlnE2) {
        (address lib, ) = endpoint.getReceiveLibrary(address(oapp), srcEid);
        if (!IERC165(lib).supportsInterface(type(IReceiveUlnE2).interfaceId)) {
            revert UnsupportedLibrary(lib);
        }
        return IReceiveUlnE2(lib);
    }

    // ============ Configuration ============

    function _enrollRemoteRouter(
        uint32 _domain,
        bytes32 _router
    ) internal override {
        if (_router == bytes32(0) || uint256(_router) > type(uint160).max) {
            revert InvalidRemoteRouter(_router);
        }
        super._enrollRemoteRouter(_domain, _router);
    }

    function _unenrollRemoteRouter(uint32 domain) internal override {
        super._unenrollRemoteRouter(domain);
        _unenrollRemoteEid(domain);
    }

    function domainToEid(uint32 domain) public view returns (uint32) {
        return remoteEids.reverseKeyOf(domain);
    }

    function eidToDomain(uint32 eid) external view returns (uint32) {
        return remoteEids.keyOf(eid).key;
    }

    /// @notice Bind enrolled Hyperlane domains to their LayerZero EIDs, paired by index.
    function enrollRemoteEids(
        uint32[] calldata _domains,
        uint32[] calldata _eids
    ) external onlyOwner {
        require(_domains.length == _eids.length, "!length");

        for (uint256 i; i < _domains.length; ++i) {
            uint32 domain = _domains[i];
            uint32 eid = _eids[i];

            if (eid == 0) {
                revert ZeroEid();
            }

            _mustHaveRemoteRouter(domain);

            uint32 oldEid = domainToEid(domain);
            if (oldEid == eid) {
                continue;
            }
            if (oldEid != 0) {
                revert ConflictingEid(domain, eid);
            }

            remoteEids.assign(domain, eid);
            emit DestinationConfigured(domain, eid);
        }
    }

    /// @notice Clear EID bindings without removing the remote routers.
    function unenrollRemoteEids(uint32[] calldata _domains) external onlyOwner {
        for (uint256 i; i < _domains.length; ++i) {
            _unenrollRemoteEid(_domains[i]);
        }
    }

    function _unenrollRemoteEid(uint32 domain) internal {
        if (domainToEid(domain) == 0) return;
        uint32 eid = remoteEids.remove(domain);
        emit DestinationRemoved(domain, eid);
    }

    function transferOwnership(
        address _newOwner
    ) public override(OwnableUpgradeable, Ownable2StepUpgradeable) {
        super.transferOwnership(_newOwner);
    }

    function _transferOwnership(
        address _newOwner
    ) internal override(OwnableUpgradeable, Ownable2StepUpgradeable) {
        super._transferOwnership(_newOwner);
    }

    /// @notice Replenish the worker's native balance from credit in a current or retired send library.
    function withdrawFeeCredit(
        ISendLib _lib,
        uint256 _amount
    ) external onlyOwner {
        _lib.withdrawFee(address(this), _amount);
    }

    function sweep(address payable _to, uint256 _amount) external onlyOwner {
        if (_to == address(0)) {
            revert ZeroAddress();
        }

        Address.sendValue(_to, _amount);
        emit Swept(_to, _amount);
    }

    function _sendUln(
        address _sender,
        uint32 _dstEid
    ) internal view returns (address lib) {
        if (_sender != address(oapp)) {
            revert WrongOApp(_sender);
        }

        lib = endpoint.getSendLibrary(_sender, _dstEid);

        if (!IERC165(lib).supportsInterface(type(ISendLib).interfaceId)) {
            revert UnsupportedLibrary(lib);
        }

        // SendUln302 advertises ISendLib; the ULN release is identified separately by version().
        (uint64 major, uint8 minor, uint8 endpointVersion) = ISendLib(lib)
            .version();
        if (major != 3 || minor != 0 || endpointVersion != 2) {
            revert UnsupportedLibrary(lib);
        }
    }

    function _domainForEid(uint32 _eid) internal view returns (uint32) {
        ReverseMappingLib.ReverseEntry memory entry = remoteEids.keyOf(_eid);
        if (!entry.assigned) revert UnknownEid(_eid);
        return entry.key;
    }
}
