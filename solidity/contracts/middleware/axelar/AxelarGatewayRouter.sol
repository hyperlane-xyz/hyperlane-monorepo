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
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

/**
 * @title AxelarGatewayRouter
 * @author Abacus Works
 * @notice Hyperlane `Router` implementing `IAxelarGateway` so existing Axelar GMP applications
 *         (`IAxelarExecutable`) using prepaid, message-only `callContract` workflows can
 *         send and receive cross-chain contract calls over Hyperlane without modifying app code.
 * @dev Fee-denomination and inbound receiver policies:
 *      - Native gas dispatches forward `_requiredFee` in `msg.value` to `Mailbox.dispatch`.
 *      - ERC-20 gas dispatches send `0` `msg.value` and scope per-dispatch `forceApprove`
 *        allowances to every leaf `INTERCHAIN_GAS_PAYMASTER` collector across both
 *        `mailbox.requiredHook()` and the selected hook (unwrapping `StaticAggregationHook`,
 *        `DomainRoutingHook`, and `FallbackDomainRoutingHook`). Both router balance spend and
 *        per-collector receipt deltas are verified after dispatch; mixing native and ERC-20 fee
 *        denominations or taxed collector pulls revert with `UnsupportedFeeTokenHook`,
 *        `UncollectedFeeTokenBalance`, or `UnsupportedFeeOnTransferToken`.
 *      - Inbound calls confirm execution when the receiver consumes its approval via
 *        `validateContractCall`. Gateway-only receivers that omit `validateContractCall` must
 *        return empty data from `execute`, expose `gateway() == address(this)`, and either
 *        reject unknown selectors or be explicitly allowlisted by the owner via
 *        `setGatewayOnlyFallbackAllowed`.
 */
contract AxelarGatewayRouter is Router, IAxelarGatewayRouter {
    using EnumerableMapExtended for EnumerableMapExtended.UintToBytes32Map;
    using SafeERC20 for IERC20;

    uint256 public constant DEFAULT_DESTINATION_GAS_LIMIT = 200_000;

    bytes4 private constant PHANTOM_FUNCTION_PROBE =
        bytes4(keccak256("hyperlane.middleware.axelar.phantomProbe()"));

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
        mapping(address receiver => bool allowed) gatewayOnlyFallbackAllowed;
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
        for (uint256 i = 0; i < len; ) {
            _enrollAxelarDomain(_domains[i], _chainNames[i], _routers[i]);
            unchecked {
                ++i;
            }
        }
    }

    /// @inheritdoc IAxelarGatewayRouter
    function setChainName(
        uint32 _domain,
        string calldata _chainName
    ) external override onlyOwner {
        _requireEnrolledRouter(_domain);
        _bindChainName(_domain, _chainName);
    }

    /// @inheritdoc IAxelarGatewayRouter
    function setNonEvmDestination(
        uint32 _domain,
        bool _isNonEvm
    ) external override onlyOwner {
        _requireEnrolledRouter(_domain);
        _storage().nonEvmDestination[_domain] = _isNonEvm;
        emit NonEvmDestinationUpdated(_domain, _isNonEvm);
    }

    /// @inheritdoc IAxelarGatewayRouter
    function setGatewayOnlyFallbackAllowed(
        address _receiver,
        bool _allowed
    ) external override onlyOwner {
        if (_receiver == address(0)) {
            revert InvalidDestinationContract(address(0));
        }
        _storage().gatewayOnlyFallbackAllowed[_receiver] = _allowed;
        emit GatewayOnlyFallbackAllowedUpdated(_receiver, _allowed);
    }

    /// @inheritdoc IAxelarGatewayRouter
    function setDestinationGas(
        uint32 _domain,
        uint256 _gasLimit
    ) external override onlyOwner {
        _requireEnrolledRouter(_domain);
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
        bytes32 payloadHash = keccak256(_payload);
        bytes32 callKey = _validateAndComputeCallKey(
            destinationDomain,
            _contractAddress,
            payloadHash
        );
        _dispatchCallContract(
            destinationDomain,
            _contractAddress,
            _payload,
            callKey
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
        _validateAndComputeCallKey(domain, _contractAddress, bytes32(0));

        uint64 nextSeq;
        unchecked {
            nextSeq = _storage().outboundSequence + 1;
        }
        bytes memory body = AxelarMessage.encode(
            nextSeq,
            AxelarMessage.formatEvmAddress(msg.sender),
            _contractAddress,
            _payload
        );
        (uint256 fee, , , , , ) = _quoteAndResolve(
            domain,
            body,
            msg.sender,
            _feeToken
        );
        return fee;
    }

    /// @inheritdoc IAxelarGatewayRouter
    function quoteDispatchBody(
        uint32 _destinationDomain,
        bytes calldata _body,
        address _refundAddress,
        address _feeToken
    ) external view override returns (uint256) {
        (uint256 fee, , , , , ) = _quoteAndResolve(
            _destinationDomain,
            _body,
            _refundAddress,
            _feeToken
        );
        return fee;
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

    /// @inheritdoc IAxelarGatewayRouter
    function nonEvmDestination(
        uint32 _domain
    ) external view override returns (bool) {
        return _storage().nonEvmDestination[_domain];
    }

    /// @inheritdoc IAxelarGatewayRouter
    function gatewayOnlyFallbackAllowed(
        address _receiver
    ) external view override returns (bool) {
        return _storage().gatewayOnlyFallbackAllowed[_receiver];
    }

    function gasService() external view returns (address) {
        return address(_storage().gasService);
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
        _invokeAndConfirmDestination(
            destinationContract,
            commandId,
            sourceChain,
            sourceAddress,
            payload
        );
    }

    function _resolveDestinationContract(
        string memory _destinationAddress
    ) private view returns (address destinationContract) {
        destinationContract = AxelarMessage.parseNonZeroEvmAddress(
            _destinationAddress
        );
        if (destinationContract.code.length == 0) {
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
        emit HyperlaneCallApproved(
            commandId,
            _origin,
            _sender,
            _sequence,
            _destinationContract,
            _payloadHash
        );
        emit ContractCallApproved(
            commandId,
            _sourceChain,
            _sourceAddress,
            _destinationContract,
            _payloadHash,
            bytes32(0),
            0
        );
    }

    function _invokeAndConfirmDestination(
        address _destinationContract,
        bytes32 _commandId,
        string memory _sourceChain,
        string memory _sourceAddress,
        bytes memory _payload
    ) private {
        (bool ok, bytes memory ret) = _destinationContract.call(
            abi.encodeCall(
                IAxelarExecutable.execute,
                (_commandId, _sourceChain, _sourceAddress, _payload)
            )
        );
        if (!ok) {
            _revertWithData(ret, _destinationContract);
        }

        AxelarGatewayRouterStorage storage s = _storage();
        if (!s.commandExecuted[_commandId]) {
            delete s.approvedCalls[_commandId];
            _confirmGatewayOnlyReceiver(_destinationContract, ret.length);
            s.commandExecuted[_commandId] = true;
            emit ContractCallExecuted(_commandId);
        }
    }

    function _revertWithData(bytes memory _ret, address _target) private pure {
        if (_ret.length == 0) {
            revert InvalidDestinationContract(_target);
        }
        assembly {
            revert(add(_ret, 32), mload(_ret))
        }
    }

    function _confirmGatewayOnlyReceiver(
        address _target,
        uint256 _returnLength
    ) private {
        if (_returnLength != 0 || !_hasMatchingGateway(_target)) {
            revert InvalidDestinationContract(_target);
        }
        if (!_storage().gatewayOnlyFallbackAllowed[_target]) {
            _requireUnknownSelectorRejected(_target);
        }
    }

    function _requireUnknownSelectorRejected(address _target) private {
        (bool probeOk, ) = _target.call(
            abi.encodeWithSelector(PHANTOM_FUNCTION_PROBE)
        );
        if (probeOk) {
            revert InvalidDestinationContract(_target);
        }
    }

    function _hasMatchingGateway(address _target) private view returns (bool) {
        (bool ok, bytes memory ret) = _target.staticcall(
            abi.encodeCall(IAxelarExecutable.gateway, ())
        );
        if (!ok || ret.length != 32) {
            return false;
        }
        uint256 word;
        assembly {
            word := mload(add(ret, 32))
        }
        return address(uint160(word)) == address(this);
    }

    // ============ Outbound Dispatch & Gas Settlement ============

    function _dispatchCallContract(
        uint32 _destinationDomain,
        string calldata _contractAddress,
        bytes calldata _payload,
        bytes32 _callKey
    ) private {
        AxelarGatewayRouterStorage storage s = _storage();
        IHyperlaneAxelarGasService gs = _mustGetGasService();

        uint64 seq = s.outboundSequence + 1;
        s.outboundSequence = seq;

        bytes memory body = AxelarMessage.encode(
            seq,
            AxelarMessage.formatEvmAddress(msg.sender),
            _contractAddress,
            _payload
        );
        _settleAndDispatch(gs, _destinationDomain, _callKey, body);
    }

    function _settleAndDispatch(
        IHyperlaneAxelarGasService _gs,
        uint32 _destinationDomain,
        bytes32 _callKey,
        bytes memory _body
    ) private {
        (uint256 depositId, address gasToken, address refundAddress) = _gs
            .selectDeposit(_callKey, _destinationDomain, _body);

        (
            uint256 requiredFee,
            bytes32 remoteRouter,
            IPostDispatchHook targetHook,
            bytes memory metadata,
            address[] memory collectors,
            uint256[] memory amounts
        ) = _quoteAndResolve(
                _destinationDomain,
                _body,
                refundAddress,
                gasToken
            );

        _gs.settleDeposit(_callKey, depositId, requiredFee);
        _executeDispatch(
            _destinationDomain,
            remoteRouter,
            _body,
            metadata,
            targetHook,
            gasToken,
            requiredFee,
            collectors,
            amounts
        );
    }

    function _executeDispatch(
        uint32 _domain,
        bytes32 _remoteRouter,
        bytes memory _body,
        bytes memory _metadata,
        IPostDispatchHook _targetHook,
        address _gasToken,
        uint256 _requiredFee,
        address[] memory _collectors,
        uint256[] memory _amounts
    ) private {
        if (_gasToken != address(0)) {
            _executeTokenDispatch(
                _domain,
                _remoteRouter,
                _body,
                _metadata,
                _targetHook,
                _gasToken,
                _requiredFee,
                _collectors,
                _amounts
            );
            return;
        }
        mailbox.dispatch{value: _requiredFee}(
            _domain,
            _remoteRouter,
            _body,
            _metadata,
            _targetHook
        );
    }

    function _executeTokenDispatch(
        uint32 _domain,
        bytes32 _remoteRouter,
        bytes memory _body,
        bytes memory _metadata,
        IPostDispatchHook _targetHook,
        address _gasToken,
        uint256 _requiredFee,
        address[] memory _collectors,
        uint256[] memory _amounts
    ) private {
        uint256 balBefore = IERC20(_gasToken).balanceOf(address(this));
        uint256[] memory collectorBefore = new uint256[](_collectors.length);
        _syncCollectors(
            _gasToken,
            _collectors,
            _amounts,
            collectorBefore,
            true
        );
        mailbox.dispatch(_domain, _remoteRouter, _body, _metadata, _targetHook);
        _syncCollectors(
            _gasToken,
            _collectors,
            _amounts,
            collectorBefore,
            false
        );

        uint256 balAfter = IERC20(_gasToken).balanceOf(address(this));
        uint256 spent = balBefore > balAfter ? balBefore - balAfter : 0;
        if (spent != _requiredFee) {
            revert UncollectedFeeTokenBalance(_requiredFee, spent);
        }
    }

    function _syncCollectors(
        address _gasToken,
        address[] memory _collectors,
        uint256[] memory _amounts,
        uint256[] memory _beforeBals,
        bool _grant
    ) private {
        uint256 len = _collectors.length;
        for (uint256 i = 0; i < len; ) {
            _syncSingleCollector(
                _gasToken,
                _collectors[i],
                _amounts[i],
                _beforeBals,
                i,
                _grant
            );
            unchecked {
                ++i;
            }
        }
    }

    function _syncSingleCollector(
        address _gasToken,
        address _collector,
        uint256 _amount,
        uint256[] memory _beforeBals,
        uint256 _idx,
        bool _grant
    ) private {
        if (_grant) {
            _beforeBals[_idx] = IERC20(_gasToken).balanceOf(_collector);
        }
        IERC20(_gasToken).forceApprove(_collector, _grant ? _amount : 0);
        if (!_grant) {
            _requireCollectorReceipt(
                _gasToken,
                _collector,
                _beforeBals[_idx],
                _amount
            );
        }
    }

    function _requireCollectorReceipt(
        address _gasToken,
        address _collector,
        uint256 _beforeBal,
        uint256 _expectedAmount
    ) private view {
        uint256 afterBal = IERC20(_gasToken).balanceOf(_collector);
        uint256 received = afterBal > _beforeBal ? afterBal - _beforeBal : 0;
        if (received < _expectedAmount) {
            revert IHyperlaneAxelarGasService.UnsupportedFeeOnTransferToken(
                _gasToken,
                _expectedAmount,
                received
            );
        }
    }

    function _quoteAndResolve(
        uint32 _domain,
        bytes memory _body,
        address _refundAddress,
        address _feeToken
    )
        private
        view
        returns (
            uint256 fee,
            bytes32 remoteRouter,
            IPostDispatchHook targetHook,
            bytes memory metadata,
            address[] memory collectors,
            uint256[] memory amounts
        )
    {
        remoteRouter = _requireEnrolledRouter(_domain);
        targetHook = _effectiveHook();
        address hookAddr = address(targetHook);
        metadata = _formatMetadata(_domain, _refundAddress, _feeToken);
        uint256 collectorTotal;
        if (_feeToken != address(0)) {
            (collectors, amounts, collectorTotal) = _mustGetGasService()
                .resolveTokenCollectors(
                    _domain,
                    remoteRouter,
                    _body,
                    metadata,
                    hookAddr
                );
        }
        fee = _Router_quoteDispatch(
            _domain,
            remoteRouter,
            _body,
            metadata,
            hookAddr
        );
        if (_feeToken != address(0) && collectorTotal != fee) {
            revert UnsupportedFeeTokenHook(hookAddr);
        }
    }

    // ============ Internal Helpers ============

    function _requireEnrolledRouter(
        uint32 _domain
    ) private view returns (bytes32 remoteRouter) {
        bool contained;
        (contained, remoteRouter) = _routers.tryGet(_domain);
        if (!contained || remoteRouter == bytes32(0)) {
            revert ZeroRemoteRouter();
        }
    }

    function _mustGetGasService()
        private
        view
        returns (IHyperlaneAxelarGasService gs)
    {
        gs = _storage().gasService;
        if (address(gs) == address(0)) revert ZeroGasService();
    }

    function _setGasService(address _gasService) private {
        if (_gasService.code.length == 0) revert ZeroGasService();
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

    function _validateAndComputeCallKey(
        uint32 _domain,
        string calldata _destinationAddress,
        bytes32 _payloadHash
    ) private view returns (bytes32) {
        if (
            _storage().nonEvmDestination[_domain] &&
            bytes(_destinationAddress).length == 0
        ) {
            revert EmptyDestinationAddress();
        }
        return
            _mustGetGasService().computeCallKey(
                msg.sender,
                _domain,
                _destinationAddress,
                _payloadHash
            );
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
