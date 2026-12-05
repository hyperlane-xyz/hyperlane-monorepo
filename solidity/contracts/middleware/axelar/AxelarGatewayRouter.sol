// SPDX-License-Identifier: MIT OR Apache-2.0
pragma solidity >=0.8.24;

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
import {IAxelarExecutable, IAxelarGateway, IAxelarGatewayRouter, IHyperlaneAxelarGasService} from "../../interfaces/middleware/axelar/IAxelarGatewayRouter.sol";
import {AxelarMessage} from "./libs/AxelarMessage.sol";
import {Router} from "../../client/Router.sol";
import {IPostDispatchHook} from "../../interfaces/hooks/IPostDispatchHook.sol";
import {StandardHookMetadata} from "../../hooks/libs/StandardHookMetadata.sol";
import {EnumerableMapExtended} from "../../libs/EnumerableMapExtended.sol";

// ============ External Imports ============
import {Address} from "@openzeppelin/contracts/utils/Address.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

/**
 * @title AxelarGatewayRouter
 * @author Abacus Works
 * @notice Hyperlane `Router` implementing `IAxelarGateway` so existing Axelar GMP applications
 *         (`IAxelarExecutable`) can transparently send and receive cross-chain contract calls
 *         over Hyperlane without modifying application code.
 */
contract AxelarGatewayRouter is Router, IAxelarGatewayRouter {
    using EnumerableMapExtended for EnumerableMapExtended.UintToBytes32Map;
    using SafeERC20 for IERC20;

    uint256 public constant DEFAULT_DESTINATION_GAS_LIMIT = 200_000;

    bytes32 private constant AXELAR_ROUTER_STORAGE_SLOT =
        keccak256("hyperlane.middleware.AxelarGatewayRouter.storage");

    struct BoundDomain {
        uint32 domain;
        bool exists;
    }

    struct AxelarGatewayRouterStorage {
        IHyperlaneAxelarGasService gasService;
        uint64 outboundSequence;
        uint256 defaultGasLimit;
        mapping(uint32 domain => string chainName) domainToChainName;
        mapping(bytes32 lowerNameHash => BoundDomain binding) lowerNameToDomain;
        mapping(uint32 domain => uint256 gasLimit) destinationGas;
        mapping(uint32 domain => bool isNonEvm) nonEvmDestination;
        mapping(bytes32 commandId => bytes32 approvalHash) approvedCalls;
        mapping(bytes32 commandId => bool executed) commandExecuted;
    }

    constructor(address _mailbox) Router(_mailbox) {}

    /**
     * @notice Initializes the Axelar Gateway Router and binds its companion `AxelarGasService`.
     */
    function initialize(
        address _hook,
        address _interchainSecurityModule,
        address _owner,
        address _gasService
    ) external initializer {
        _MailboxClient_initialize(_hook, _interchainSecurityModule, _owner);
        _setDefaultGasLimit(DEFAULT_DESTINATION_GAS_LIMIT);
        _setGasService(_gasService);
    }

    receive() external payable {}

    // ============ Router & Domain Configuration ============

    /// @inheritdoc IAxelarGatewayRouter
    function setGasService(address _gasService) external override onlyOwner {
        _setGasService(_gasService);
    }

    /// @inheritdoc IAxelarGatewayRouter
    function enrollRemoteAxelarRouter(
        uint32 _domain,
        string calldata _chainName,
        bytes32 _router
    ) external override onlyOwner {
        _enrollAxelarDomain(_domain, _chainName, _router);
    }

    /// @inheritdoc IAxelarGatewayRouter
    function enrollRemoteAxelarRouters(
        uint32[] calldata _domains,
        string[] calldata _chainNames,
        bytes32[] calldata _routers
    ) external override onlyOwner {
        uint256 len = _domains.length;
        if (len != _chainNames.length || len != _routers.length) {
            revert ArrayLengthMismatch();
        }
        for (uint256 i = 0; i < len; i += 1) {
            _enrollAxelarDomain(_domains[i], _chainNames[i], _routers[i]);
        }
    }

    /// @inheritdoc IAxelarGatewayRouter
    function setChainName(
        uint32 _domain,
        string calldata _chainName
    ) external override onlyOwner {
        _mustHaveRemoteRouter(_domain);
        _bindChainName(_domain, _chainName);
    }

    /// @inheritdoc IAxelarGatewayRouter
    function setNonEvmDestination(
        uint32 _domain,
        bool _isNonEvm
    ) external override onlyOwner {
        _mustHaveRemoteRouter(_domain);
        _storage().nonEvmDestination[_domain] = _isNonEvm;
        emit NonEvmDestinationUpdated(_domain, _isNonEvm);
    }

    /// @inheritdoc IAxelarGatewayRouter
    function setDestinationGas(
        uint32 _domain,
        uint256 _gasLimit
    ) external override onlyOwner {
        _mustHaveRemoteRouter(_domain);
        _storage().destinationGas[_domain] = _gasLimit;
        emit DestinationGasUpdated(_domain, _gasLimit);
    }

    /// @inheritdoc IAxelarGatewayRouter
    function setDefaultGasLimit(uint256 _gasLimit) external override onlyOwner {
        _setDefaultGasLimit(_gasLimit);
    }

    // ============ IAxelarGateway Implementation ============

    /// @inheritdoc IAxelarGateway
    function callContract(
        string calldata _destinationChain,
        string calldata _contractAddress,
        bytes calldata _payload
    ) external override {
        uint32 destinationDomain = _mustGetDomain(_destinationChain);
        _validateDestinationAddress(destinationDomain, _contractAddress);

        bytes32 payloadHash = keccak256(_payload);
        _dispatchCallContract(
            destinationDomain,
            _contractAddress,
            _payload,
            payloadHash
        );
        emit ContractCall(
            msg.sender,
            _destinationChain,
            _contractAddress,
            payloadHash,
            _payload
        );
    }

    /// @inheritdoc IAxelarGateway
    function callContractWithToken(
        string calldata,
        string calldata,
        bytes calldata,
        string calldata,
        uint256
    ) external pure override {
        revert UnsupportedAxelarTokenCall();
    }

    /// @inheritdoc IAxelarGateway
    function sendToken(
        string calldata,
        string calldata,
        string calldata,
        uint256
    ) external pure override {
        revert UnsupportedAxelarTokenCall();
    }

    /// @inheritdoc IAxelarGateway
    function validateContractCall(
        bytes32 _commandId,
        string calldata _sourceChain,
        string calldata _sourceAddress,
        bytes32 _payloadHash
    ) external override returns (bool) {
        AxelarGatewayRouterStorage storage s = _storage();
        bytes32 expected = _computeApprovalHash(
            _sourceChain,
            _sourceAddress,
            msg.sender,
            _payloadHash
        );
        if (s.approvedCalls[_commandId] != expected) {
            return false;
        }
        delete s.approvedCalls[_commandId];
        s.commandExecuted[_commandId] = true;
        emit ContractCallExecuted(_commandId);
        return true;
    }

    /// @inheritdoc IAxelarGateway
    function validateContractCallAndMint(
        bytes32,
        string calldata,
        string calldata,
        bytes32,
        string calldata,
        uint256
    ) external pure override returns (bool) {
        return false;
    }

    /// @inheritdoc IAxelarGateway
    function isContractCallApproved(
        bytes32 _commandId,
        string calldata _sourceChain,
        string calldata _sourceAddress,
        address _contractAddress,
        bytes32 _payloadHash
    ) external view override returns (bool) {
        bytes32 stored = _storage().approvedCalls[_commandId];
        if (stored == bytes32(0)) {
            return false;
        }
        return
            stored ==
            _computeApprovalHash(
                _sourceChain,
                _sourceAddress,
                _contractAddress,
                _payloadHash
            );
    }

    /// @inheritdoc IAxelarGateway
    function isContractCallAndMintApproved(
        bytes32,
        string calldata,
        string calldata,
        address,
        bytes32,
        string calldata,
        uint256
    ) external pure override returns (bool) {
        return false;
    }

    /// @inheritdoc IAxelarGateway
    function isCommandExecuted(
        bytes32 _commandId
    ) external view override returns (bool) {
        return _storage().commandExecuted[_commandId];
    }

    // ============ Quoting & View Functions ============

    /// @inheritdoc IAxelarGatewayRouter
    function quoteCallContract(
        string calldata _destinationChain,
        string calldata _contractAddress,
        bytes calldata _payload,
        address _feeToken
    ) external view override returns (uint256) {
        uint32 domain = _mustGetDomain(_destinationChain);
        _validateDestinationAddress(domain, _contractAddress);

        uint64 nextSeq = _storage().outboundSequence + 1;
        bytes memory body = AxelarMessage.encode(
            nextSeq,
            AxelarMessage.formatEvmAddress(msg.sender),
            _contractAddress,
            _payload
        );
        bytes memory metadata = _formatMetadata(domain, msg.sender, _feeToken);
        return _rawQuote(domain, body, metadata);
    }

    /// @inheritdoc IAxelarGatewayRouter
    function chainNameToDomain(
        string calldata _chainName
    ) external view override returns (uint32) {
        BoundDomain storage bound = _storage().lowerNameToDomain[
            AxelarMessage.lowerChainKey(_chainName)
        ];
        return bound.exists ? bound.domain : 0;
    }

    /// @inheritdoc IAxelarGatewayRouter
    function domainToChainName(
        uint32 _domain
    ) external view override returns (string memory) {
        return _storage().domainToChainName[_domain];
    }

    function gasService() external view returns (address) {
        return address(_storage().gasService);
    }

    function nonEvmDestination(uint32 _domain) external view returns (bool) {
        return _storage().nonEvmDestination[_domain];
    }

    function destinationGas(uint32 _domain) external view returns (uint256) {
        return _storage().destinationGas[_domain];
    }

    function defaultGasLimit() external view returns (uint256) {
        return _defaultGasLimit();
    }

    function effectiveGasLimit(uint32 _domain) external view returns (uint256) {
        return _effectiveGasLimit(_domain);
    }

    function outboundSequence() external view returns (uint64) {
        return _storage().outboundSequence;
    }

    function computeCommandId(
        uint32 _originDomain,
        bytes32 _originRouter,
        uint64 _sequence,
        bytes32 _payloadHash
    ) public view returns (bytes32) {
        return
            keccak256(
                abi.encode(
                    localDomain,
                    _originDomain,
                    _originRouter,
                    _sequence,
                    _payloadHash
                )
            );
    }

    // ============ Inbound Message Handling ============

    function _handle(
        uint32 _origin,
        bytes32 _sender,
        bytes calldata _message
    ) internal override {
        string memory sourceChain = _mustGetChainName(_origin);
        (
            uint64 sequence,
            string memory sourceAddress,
            string memory destinationAddress,
            bytes memory payload
        ) = AxelarMessage.decode(_message);

        address destinationContract = _resolveDestinationContract(
            destinationAddress
        );
        bytes32 commandId = _approveInboundCall(
            _origin,
            _sender,
            sequence,
            sourceChain,
            sourceAddress,
            destinationContract,
            keccak256(payload)
        );

        IAxelarExecutable(destinationContract).execute(
            commandId,
            sourceChain,
            sourceAddress,
            payload
        );

        _finalizeExecution(commandId);
    }

    function _resolveDestinationContract(
        string memory _destinationAddress
    ) private view returns (address destinationContract) {
        destinationContract = AxelarMessage.parseNonZeroEvmAddress(
            _destinationAddress
        );
        if (!Address.isContract(destinationContract)) {
            revert InvalidDestinationContract(destinationContract);
        }
    }

    function _approveInboundCall(
        uint32 _origin,
        bytes32 _sender,
        uint64 _sequence,
        string memory _sourceChain,
        string memory _sourceAddress,
        address _destinationContract,
        bytes32 _payloadHash
    ) private returns (bytes32 commandId) {
        commandId = computeCommandId(_origin, _sender, _sequence, _payloadHash);
        AxelarGatewayRouterStorage storage s = _storage();
        if (s.commandExecuted[commandId]) {
            revert CommandAlreadyExecuted(commandId);
        }
        s.approvedCalls[commandId] = _computeApprovalHash(
            _sourceChain,
            _sourceAddress,
            _destinationContract,
            _payloadHash
        );
        emit ContractCallApproved(
            commandId,
            _sourceChain,
            _sourceAddress,
            _destinationContract,
            _payloadHash,
            _sender,
            uint256(_sequence)
        );
    }

    function _finalizeExecution(bytes32 _commandId) private {
        AxelarGatewayRouterStorage storage s = _storage();
        if (!s.commandExecuted[_commandId]) {
            delete s.approvedCalls[_commandId];
            s.commandExecuted[_commandId] = true;
            emit ContractCallExecuted(_commandId);
        }
    }

    // ============ Outbound Dispatch & Gas Settlement ============

    function _dispatchCallContract(
        uint32 _destinationDomain,
        string calldata _contractAddress,
        bytes calldata _payload,
        bytes32 _payloadHash
    ) private {
        AxelarGatewayRouterStorage storage s = _storage();
        IHyperlaneAxelarGasService gs = s.gasService;
        if (address(gs) == address(0)) revert ZeroGasService();

        bytes32 callKey = keccak256(
            abi.encode(
                msg.sender,
                _destinationDomain,
                keccak256(bytes(_contractAddress)),
                _payloadHash
            )
        );

        uint64 seq = s.outboundSequence + 1;
        s.outboundSequence = seq;

        bytes memory body = AxelarMessage.encode(
            seq,
            AxelarMessage.formatEvmAddress(msg.sender),
            _contractAddress,
            _payload
        );
        _settleAndDispatch(gs, _destinationDomain, callKey, body);
    }

    function _settleAndDispatch(
        IHyperlaneAxelarGasService _gs,
        uint32 _destinationDomain,
        bytes32 _callKey,
        bytes memory _body
    ) private {
        (
            uint256 depositId,
            address gasToken,
            address refundAddress,
            bool isSelfPaid
        ) = _gs.peekDeposit(_callKey);

        bytes memory metadata = _formatMetadata(
            _destinationDomain,
            isSelfPaid ? refundAddress : address(this),
            gasToken
        );
        uint256 requiredFee = _rawQuote(_destinationDomain, _body, metadata);

        _gs.settleDeposit(_callKey, depositId, requiredFee);
        _executeDispatch(
            _destinationDomain,
            _body,
            metadata,
            gasToken,
            requiredFee
        );
    }

    function _executeDispatch(
        uint32 _domain,
        bytes memory _body,
        bytes memory _metadata,
        address _gasToken,
        uint256 _requiredFee
    ) private {
        IPostDispatchHook targetHook = _effectiveHook();
        if (_gasToken != address(0)) {
            IERC20(_gasToken).forceApprove(address(targetHook), _requiredFee);
            mailbox.dispatch(
                _domain,
                _mustHaveRemoteRouter(_domain),
                _body,
                _metadata,
                targetHook
            );
            IERC20(_gasToken).forceApprove(address(targetHook), 0);
            return;
        }
        mailbox.dispatch{value: _requiredFee}(
            _domain,
            _mustHaveRemoteRouter(_domain),
            _body,
            _metadata,
            targetHook
        );
    }

    // ============ Internal Helpers ============

    function _setGasService(address _gasService) private {
        if (!Address.isContract(_gasService)) revert ZeroGasService();
        _storage().gasService = IHyperlaneAxelarGasService(_gasService);
        emit GasServiceUpdated(_gasService);
    }

    function _enrollAxelarDomain(
        uint32 _domain,
        string calldata _chainName,
        bytes32 _router
    ) private {
        if (_router == bytes32(0)) revert ZeroRemoteRouter();
        _bindChainName(_domain, _chainName);
        _enrollRemoteRouter(_domain, _router);
    }

    function _bindChainName(
        uint32 _domain,
        string calldata _chainName
    ) private {
        if (bytes(_chainName).length == 0) revert EmptyChainName();

        AxelarGatewayRouterStorage storage s = _storage();
        bytes32 newKey = AxelarMessage.lowerChainKey(_chainName);
        BoundDomain storage existing = s.lowerNameToDomain[newKey];
        if (existing.exists && existing.domain != _domain) {
            revert ChainNameAlreadyBound(existing.domain);
        }

        _clearDomainChainName(_domain);
        s.domainToChainName[_domain] = _chainName;
        s.lowerNameToDomain[newKey] = BoundDomain({
            domain: _domain,
            exists: true
        });
        emit ChainNameBound(_domain, _chainName);
    }

    function _unenrollRemoteRouter(uint32 _domain) internal override {
        _clearDomainChainName(_domain);
        AxelarGatewayRouterStorage storage s = _storage();
        delete s.destinationGas[_domain];
        delete s.nonEvmDestination[_domain];
        super._unenrollRemoteRouter(_domain);
    }

    function _clearDomainChainName(uint32 _domain) private {
        AxelarGatewayRouterStorage storage s = _storage();
        string memory prev = s.domainToChainName[_domain];
        if (bytes(prev).length > 0) {
            delete s.lowerNameToDomain[AxelarMessage.lowerChainKey(prev)];
            delete s.domainToChainName[_domain];
            emit ChainNameUnbound(_domain);
        }
    }

    function _setDefaultGasLimit(uint256 _gasLimit) private {
        if (_gasLimit == 0) revert ZeroDefaultGasLimit();
        _storage().defaultGasLimit = _gasLimit;
        emit DefaultGasLimitUpdated(_gasLimit);
    }

    function _defaultGasLimit() private view returns (uint256) {
        uint256 configured = _storage().defaultGasLimit;
        return configured == 0 ? DEFAULT_DESTINATION_GAS_LIMIT : configured;
    }

    function _effectiveGasLimit(uint32 _domain) private view returns (uint256) {
        uint256 perDomain = _storage().destinationGas[_domain];
        return perDomain > 0 ? perDomain : _defaultGasLimit();
    }

    function _mustGetDomain(
        string calldata _chainName
    ) private view returns (uint32) {
        BoundDomain storage bound = _storage().lowerNameToDomain[
            AxelarMessage.lowerChainKey(_chainName)
        ];
        if (!bound.exists) {
            revert UnknownDestinationChain();
        }
        return bound.domain;
    }

    function _mustGetChainName(
        uint32 _domain
    ) private view returns (string memory) {
        string memory name = _storage().domainToChainName[_domain];
        if (bytes(name).length == 0) {
            revert UnknownOriginDomain(_domain);
        }
        return name;
    }

    function _validateDestinationAddress(
        uint32 _domain,
        string calldata _destinationAddress
    ) private view {
        if (_storage().nonEvmDestination[_domain]) {
            if (bytes(_destinationAddress).length == 0) {
                revert EmptyDestinationAddress();
            }
            return;
        }
        AxelarMessage.parseNonZeroEvmAddress(_destinationAddress);
    }

    function _formatMetadata(
        uint32 _domain,
        address _refundAddress,
        address _feeToken
    ) private view returns (bytes memory) {
        uint256 gasLimit = _effectiveGasLimit(_domain);
        if (_feeToken == address(0)) {
            return
                StandardHookMetadata.formatMetadata(
                    0,
                    gasLimit,
                    _refundAddress,
                    ""
                );
        }
        return
            StandardHookMetadata.formatWithFeeToken(
                0,
                gasLimit,
                _refundAddress,
                _feeToken
            );
    }

    function _rawQuote(
        uint32 _domain,
        bytes memory _body,
        bytes memory _metadata
    ) private view returns (uint256) {
        return
            _Router_quoteDispatch(
                _domain,
                _mustHaveRemoteRouter(_domain),
                _body,
                _metadata,
                address(_effectiveHook())
            );
    }

    function _effectiveHook() private view returns (IPostDispatchHook) {
        return address(hook) == address(0) ? mailbox.defaultHook() : hook;
    }

    function _computeApprovalHash(
        string memory _sourceChain,
        string memory _sourceAddress,
        address _contractAddress,
        bytes32 _payloadHash
    ) private pure returns (bytes32) {
        return
            keccak256(
                abi.encode(
                    keccak256(bytes(_sourceChain)),
                    keccak256(bytes(_sourceAddress)),
                    _contractAddress,
                    _payloadHash
                )
            );
    }

    function _storage()
        private
        pure
        returns (AxelarGatewayRouterStorage storage s)
    {
        bytes32 slot = AXELAR_ROUTER_STORAGE_SLOT;
        assembly {
            s.slot := slot
        }
    }
}
