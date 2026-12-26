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

struct GasDepositView {
    address payer;
    bool consumed;
    address gasToken;
    address refundAddress;
    uint256 amount;
}

/**
 * @title IAxelarGateway
 * @notice Canonical Axelar GMP gateway interface invoked by `AxelarExecutable` applications.
 * @dev `AxelarGatewayRouter` supports prepaid, message-only `callContract` workflows. Sufficient
 *      gas funding (or enabled native gas sponsoring) must be provided prior to `callContract`.
 *      Token-bridge calls (`callContractWithToken` and `sendToken`) revert, and Hyperlane-delivered
 *      approvals emit `bytes32(0)` and `0` for `ContractCallApproved.sourceTxHash` and
 *      `sourceEventIndex` because origin receipt metadata is unavailable on the destination chain
 *      (see `IAxelarGatewayRouter.HyperlaneCallApproved` for origin router and sequence correlation).
 */
interface IAxelarGateway {
    event ContractCall(
        address indexed sender,
        string destinationChain,
        string destinationContractAddress,
        bytes32 indexed payloadHash,
        bytes payload
    );

    event ContractCallApproved(
        bytes32 indexed commandId,
        string sourceChain,
        string sourceAddress,
        address indexed contractAddress,
        bytes32 indexed payloadHash,
        bytes32 sourceTxHash,
        uint256 sourceEventIndex
    );

    event ContractCallExecuted(bytes32 indexed commandId);

    function callContract(
        string calldata destinationChain,
        string calldata contractAddress,
        bytes calldata payload
    ) external;

    function callContractWithToken(
        string calldata destinationChain,
        string calldata contractAddress,
        bytes calldata payload,
        string calldata symbol,
        uint256 amount
    ) external;

    function sendToken(
        string calldata destinationChain,
        string calldata destinationAddress,
        string calldata symbol,
        uint256 amount
    ) external;

    function validateContractCall(
        bytes32 commandId,
        string calldata sourceChain,
        string calldata sourceAddress,
        bytes32 payloadHash
    ) external returns (bool);

    function validateContractCallAndMint(
        bytes32 commandId,
        string calldata sourceChain,
        string calldata sourceAddress,
        bytes32 payloadHash,
        string calldata symbol,
        uint256 amount
    ) external returns (bool);

    function isContractCallApproved(
        bytes32 commandId,
        string calldata sourceChain,
        string calldata sourceAddress,
        address contractAddress,
        bytes32 payloadHash
    ) external view returns (bool);

    function isContractCallAndMintApproved(
        bytes32 commandId,
        string calldata sourceChain,
        string calldata sourceAddress,
        address contractAddress,
        bytes32 payloadHash,
        string calldata symbol,
        uint256 amount
    ) external view returns (bool);

    function isCommandExecuted(bytes32 commandId) external view returns (bool);
}

/**
 * @title IAxelarExecutable
 * @notice Canonical destination receiver interface implemented by Axelar GMP applications.
 */
interface IAxelarExecutable {
    function gateway() external view returns (IAxelarGateway);

    function execute(
        bytes32 commandId,
        string calldata sourceChain,
        string calldata sourceAddress,
        bytes calldata payload
    ) external;
}

/**
 * @title IAxelarGasService
 * @notice Supported prepayment subset of the canonical Axelar gas-service interface invoked by
 *         Axelar GMP applications prior to `IAxelarGateway.callContract`.
 * @dev Supported selectors are `payNativeGasForContractCall`, `payNativeGasForExpressCall`,
 *      `payGasForContractCall`, and `payGasForExpressCall`. Sufficient funding must be deposited
 *      before `IAxelarGateway.callContract` is called; post-dispatch top-up selectors such as
 *      `addNativeGas` and `addGas` are not supported. Express payment selectors accept prepaid
 *      funds for ABI compatibility and route messages over standard Hyperlane delivery without
 *      providing Axelar Express execution guarantees.
 */
interface IAxelarGasService {
    event NativeGasPaidForContractCall(
        address indexed sourceAddress,
        string destinationChain,
        string destinationAddress,
        bytes32 indexed payloadHash,
        uint256 gasFeeAmount,
        address refundAddress
    );

    event NativeGasPaidForExpressCall(
        address indexed sourceAddress,
        string destinationChain,
        string destinationAddress,
        bytes32 indexed payloadHash,
        uint256 gasFeeAmount,
        address refundAddress
    );

    event GasPaidForContractCall(
        address indexed sourceAddress,
        string destinationChain,
        string destinationAddress,
        bytes32 indexed payloadHash,
        address gasToken,
        uint256 gasFeeAmount,
        address refundAddress
    );

    event GasPaidForExpressCall(
        address indexed sourceAddress,
        string destinationChain,
        string destinationAddress,
        bytes32 indexed payloadHash,
        address gasToken,
        uint256 gasFeeAmount,
        address refundAddress
    );

    function payNativeGasForContractCall(
        address sender,
        string calldata destinationChain,
        string calldata destinationAddress,
        bytes calldata payload,
        address refundAddress
    ) external payable;

    function payNativeGasForExpressCall(
        address sender,
        string calldata destinationChain,
        string calldata destinationAddress,
        bytes calldata payload,
        address refundAddress
    ) external payable;

    function payGasForContractCall(
        address sender,
        string calldata destinationChain,
        string calldata destinationAddress,
        bytes calldata payload,
        address gasToken,
        uint256 gasFeeAmount,
        address refundAddress
    ) external;

    function payGasForExpressCall(
        address sender,
        string calldata destinationChain,
        string calldata destinationAddress,
        bytes calldata payload,
        address gasToken,
        uint256 gasFeeAmount,
        address refundAddress
    ) external;
}

/**
 * @title IHyperlaneAxelarGasService
 * @notice Settlement and escrow management interface for `AxelarGasService`.
 * @dev Third-party ERC-20 deposits (`msg.sender != sender` with `gasToken != address(0)`) are
 *      bounded to `16` live distinct token addresses per `callKey` (`MaxThirdPartyTokensReached`),
 *      including unquotable or dust token slots, until an existing live slot is consumed or
 *      reclaimed by its payer. Self-paid deposits (`msg.sender == sender`), third-party native
 *      deposits, and sponsored native gas remain unaffected by this cap.
 */
interface IHyperlaneAxelarGasService is IAxelarGasService {
    error OnlyGatewayRouter();
    error InvalidContractAddress();
    error ZeroSender();
    error ZeroRefundAddress();
    error ZeroGasToken();
    error ZeroGasPayment();
    error ZeroRecipient();
    error InsufficientGasPayment(uint256 requiredFee, uint256 availableFee);
    error DepositNotFound(uint256 depositId);
    error DepositAlreadyConsumed(uint256 depositId);
    error UnauthorizedDepositReclaim(address caller, address payer);
    error InsufficientSponsorBalance(uint256 requested, uint256 available);
    error NoClaimableRefund();
    error NativeTransferFailed(address recipient, uint256 amount);
    error UnsupportedFeeOnTransferToken(
        address token,
        uint256 expectedAmount,
        uint256 receivedAmount
    );
    error ExcessiveTokenDebit(
        address token,
        uint256 maxDebit,
        uint256 actualDebit
    );
    error MaxThirdPartyTokensReached(uint256 maxTokens);

    event GatewayRouterSet(address indexed gatewayRouter);
    event GasSponsoringUpdated(bool enabled);
    event SponsorGasDeposited(address indexed funder, uint256 amount);
    event SponsorGasWithdrawn(address indexed recipient, uint256 amount);
    event GasDepositRecorded(
        uint256 indexed depositId,
        address indexed payer,
        address gasToken,
        uint256 amount
    );
    event GasDepositConsumed(
        uint256 indexed depositId,
        uint256 feeUsed,
        uint256 refundedExcess
    );
    event GasDepositReclaimed(
        uint256 indexed depositId,
        address indexed payer,
        address gasToken,
        uint256 amount
    );
    event NativeRefundCredited(address indexed recipient, uint256 amount);
    event NativeRefundClaimed(
        address indexed claimant,
        address indexed recipient,
        uint256 amount
    );

    function setGatewayRouter(address gatewayRouter) external;

    function setGasSponsoringEnabled(bool enabled) external;

    function depositSponsorGas() external payable;

    function withdrawSponsorGas(address recipient, uint256 amount) external;

    function reclaimGasDeposit(uint256 depositId) external;

    function claimNativeRefund(address payable recipient) external;

    function computeCallKey(
        address sender,
        uint32 destinationDomain,
        string calldata destinationAddress,
        bytes32 payloadHash
    ) external view returns (bytes32);

    function peekDeposit(
        bytes32 callKey
    )
        external
        view
        returns (
            uint256 depositId,
            address gasToken,
            address refundAddress,
            bool isSelfPaid
        );

    function selectDeposit(
        bytes32 callKey,
        uint32 destinationDomain,
        bytes calldata body
    )
        external
        view
        returns (uint256 depositId, address gasToken, address refundAddress);

    function resolveTokenCollectors(
        uint32 destinationDomain,
        bytes32 remoteRouter,
        bytes calldata body,
        bytes calldata metadata,
        address effectiveHook
    )
        external
        view
        returns (
            address[] memory collectors,
            uint256[] memory amounts,
            uint256 totalFee
        );

    function settleDeposit(
        bytes32 callKey,
        uint256 expectedDepositId,
        uint256 requiredFee
    ) external;
}

/**
 * @title IAxelarGatewayRouter
 * @notice Hyperlane router adapter implementing `IAxelarGateway` for transparent Axelar GMP migration.
 */
interface IAxelarGatewayRouter is IAxelarGateway {
    error ArrayLengthMismatch();
    error EmptyChainName();
    error ZeroRemoteRouter();
    error UnknownDestinationChain();
    error UnknownOriginDomain(uint32 domain);
    error ChainNameAlreadyBound(uint32 existingDomain);
    error ZeroGasService();
    error ZeroDefaultGasLimit();
    error EmptyDestinationAddress();
    error InvalidDestinationContract(address target);
    error CommandAlreadyExecuted(bytes32 commandId);
    error UnsupportedAxelarTokenCall();
    error UnsupportedFeeTokenHook(address hook);
    error UncollectedFeeTokenBalance(
        uint256 expectedSpent,
        uint256 actualSpent
    );

    event GasServiceUpdated(address indexed gasService);
    event ChainNameBound(uint32 indexed domain, string chainName);
    event ChainNameUnbound(uint32 indexed domain);
    event NonEvmDestinationUpdated(uint32 indexed domain, bool isNonEvm);
    event GatewayOnlyFallbackAllowedUpdated(
        address indexed receiver,
        bool allowed
    );
    event DestinationGasUpdated(uint32 indexed domain, uint256 gasLimit);
    event DefaultGasLimitUpdated(uint256 defaultGasLimit);
    event HyperlaneCallApproved(
        bytes32 indexed commandId,
        uint32 indexed originDomain,
        bytes32 indexed originRouter,
        uint64 sequence,
        address contractAddress,
        bytes32 payloadHash
    );

    function setGasService(address gasService) external;

    function enrollRemoteAxelarRouter(
        uint32 domain,
        string calldata chainName,
        bytes32 router
    ) external;

    function enrollRemoteAxelarRouters(
        uint32[] calldata domains,
        string[] calldata chainNames,
        bytes32[] calldata routers
    ) external;

    function setChainName(uint32 domain, string calldata chainName) external;

    function setNonEvmDestination(uint32 domain, bool isNonEvm) external;

    function setGatewayOnlyFallbackAllowed(
        address receiver,
        bool allowed
    ) external;

    function setDestinationGas(uint32 domain, uint256 gasLimit) external;

    function setDefaultGasLimit(uint256 gasLimit) external;

    function quoteCallContract(
        string calldata destinationChain,
        string calldata contractAddress,
        bytes calldata payload,
        address feeToken
    ) external view returns (uint256);

    function quoteDispatchBody(
        uint32 destinationDomain,
        bytes calldata body,
        address refundAddress,
        address feeToken
    ) external view returns (uint256);

    function chainNameToDomain(
        string calldata chainName
    ) external view returns (uint32);

    function domainToChainName(
        uint32 domain
    ) external view returns (string memory);

    function nonEvmDestination(uint32 domain) external view returns (bool);

    function gatewayOnlyFallbackAllowed(
        address receiver
    ) external view returns (bool);
}
