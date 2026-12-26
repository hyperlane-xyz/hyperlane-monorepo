// SPDX-License-Identifier: MIT OR Apache-2.0
pragma solidity >=0.8.24;

import {Test} from "forge-std/Test.sol";
import {Vm} from "forge-std/Vm.sol";
import {Strings} from "@openzeppelin/contracts/utils/Strings.sol";

import {AxelarGasService} from "../../contracts/middleware/axelar/AxelarGasService.sol";
import {AxelarGatewayRouter} from "../../contracts/middleware/axelar/AxelarGatewayRouter.sol";
import {AxelarMessage} from "../../contracts/middleware/axelar/libs/AxelarMessage.sol";
import {GasDepositView, IAxelarExecutable, IAxelarGasService, IAxelarGateway, IAxelarGatewayRouter, IHyperlaneAxelarGasService} from "../../contracts/interfaces/middleware/axelar/IAxelarGatewayRouter.sol";
import {IMailbox} from "../../contracts/interfaces/IMailbox.sol";
import {IPostDispatchHook} from "../../contracts/interfaces/hooks/IPostDispatchHook.sol";
import {StandardHookMetadata} from "../../contracts/hooks/libs/StandardHookMetadata.sol";
import {AbstractPostDispatchHook} from "../../contracts/hooks/libs/AbstractPostDispatchHook.sol";
import {StaticAggregationHookFactory} from "../../contracts/hooks/aggregation/StaticAggregationHookFactory.sol";
import {DomainRoutingHook} from "../../contracts/hooks/routing/DomainRoutingHook.sol";
import {FallbackDomainRoutingHook} from "../../contracts/hooks/routing/FallbackDomainRoutingHook.sol";
import {InterchainGasPaymaster} from "../../contracts/hooks/igp/InterchainGasPaymaster.sol";
import {StorageGasOracle} from "../../contracts/hooks/igp/StorageGasOracle.sol";
import {SignedQuote} from "../../contracts/interfaces/IOffchainQuoter.sol";
import {ProtocolFee} from "../../contracts/hooks/ProtocolFee.sol";
import {ReentrancyGuardTransient} from "../../contracts/libs/ReentrancyGuardTransient.sol";
import {Message} from "../../contracts/libs/Message.sol";
import {TypeCasts} from "../../contracts/libs/TypeCasts.sol";
import {ERC20Test} from "../../contracts/test/ERC20Test.sol";
import {TestInterchainGasPaymaster} from "../../contracts/test/TestInterchainGasPaymaster.sol";
import {TestIsm} from "../../contracts/test/TestIsm.sol";
import {TestMailbox} from "../../contracts/test/TestMailbox.sol";
import {TestMerkleTreeHook} from "../../contracts/test/TestMerkleTreeHook.sol";

/**
 * @dev Canonical unmodified Axelar GMP application following axelar-gmp-sdk-solidity.
 *      Contains zero Hyperlane imports or changes.
 */
contract SampleAxelarApp is IAxelarExecutable {
    error NotApprovedByGateway();

    IAxelarGateway public immutable override gateway;
    IAxelarGasService public immutable gasService;

    string public lastSourceChain;
    string public lastSourceAddress;
    bytes public lastPayload;
    bytes32 public lastCommandId;
    uint256 public executionCount;

    bool public attemptDoubleValidate;
    bool public secondValidationResult;
    bool public preValidateApproved;

    bool public sendReplyOnExecute;
    string public replyChain;
    string public replyTarget;
    bytes public replyPayload;

    constructor(address _gateway, address _gasService) {
        gateway = IAxelarGateway(_gateway);
        gasService = IAxelarGasService(_gasService);
    }

    receive() external payable {}

    function configureDoubleValidate(bool _enabled) external {
        attemptDoubleValidate = _enabled;
    }

    function configureAutoReply(
        bool _enabled,
        string calldata _replyChain,
        string calldata _replyTarget,
        bytes calldata _replyPayload
    ) external {
        sendReplyOnExecute = _enabled;
        replyChain = _replyChain;
        replyTarget = _replyTarget;
        replyPayload = _replyPayload;
    }

    function sendCrossChain(
        string calldata _destinationChain,
        string calldata _destinationAddress,
        bytes calldata _payload,
        address _refundAddress
    ) external payable {
        if (msg.value > 0) {
            gasService.payNativeGasForContractCall{value: msg.value}(
                address(this),
                _destinationChain,
                _destinationAddress,
                _payload,
                _refundAddress
            );
        }
        gateway.callContract(_destinationChain, _destinationAddress, _payload);
    }

    function sendExpressCrossChain(
        string calldata _destinationChain,
        string calldata _destinationAddress,
        bytes calldata _payload,
        address _refundAddress
    ) external payable {
        if (msg.value > 0) {
            gasService.payNativeGasForExpressCall{value: msg.value}(
                address(this),
                _destinationChain,
                _destinationAddress,
                _payload,
                _refundAddress
            );
        }
        gateway.callContract(_destinationChain, _destinationAddress, _payload);
    }

    function sendWithTokenGas(
        string calldata _destinationChain,
        string calldata _destinationAddress,
        bytes calldata _payload,
        address _gasToken,
        uint256 _gasFeeAmount,
        address _refundAddress
    ) external {
        ERC20Test(_gasToken).transferFrom(
            msg.sender,
            address(this),
            _gasFeeAmount
        );
        ERC20Test(_gasToken).approve(address(gasService), _gasFeeAmount);
        gasService.payGasForContractCall(
            address(this),
            _destinationChain,
            _destinationAddress,
            _payload,
            _gasToken,
            _gasFeeAmount,
            _refundAddress
        );
        gateway.callContract(_destinationChain, _destinationAddress, _payload);
    }

    function sendExpressWithTokenGas(
        string calldata _destinationChain,
        string calldata _destinationAddress,
        bytes calldata _payload,
        address _gasToken,
        uint256 _gasFeeAmount,
        address _refundAddress
    ) external {
        ERC20Test(_gasToken).transferFrom(
            msg.sender,
            address(this),
            _gasFeeAmount
        );
        ERC20Test(_gasToken).approve(address(gasService), _gasFeeAmount);
        gasService.payGasForExpressCall(
            address(this),
            _destinationChain,
            _destinationAddress,
            _payload,
            _gasToken,
            _gasFeeAmount,
            _refundAddress
        );
        gateway.callContract(_destinationChain, _destinationAddress, _payload);
    }

    function execute(
        bytes32 _commandId,
        string calldata _sourceChain,
        string calldata _sourceAddress,
        bytes calldata _payload
    ) external override {
        bytes32 payloadHash = keccak256(_payload);
        preValidateApproved = gateway.isContractCallApproved(
            _commandId,
            _sourceChain,
            _sourceAddress,
            address(this),
            payloadHash
        );
        if (
            !gateway.validateContractCall(
                _commandId,
                _sourceChain,
                _sourceAddress,
                payloadHash
            )
        ) {
            revert NotApprovedByGateway();
        }

        if (attemptDoubleValidate) {
            secondValidationResult = gateway.validateContractCall(
                _commandId,
                _sourceChain,
                _sourceAddress,
                payloadHash
            );
        }

        lastCommandId = _commandId;
        lastSourceChain = _sourceChain;
        lastSourceAddress = _sourceAddress;
        lastPayload = _payload;
        executionCount += 1;

        if (sendReplyOnExecute) {
            uint256 bal = address(this).balance;
            if (bal > 0) {
                gasService.payNativeGasForContractCall{value: bal}(
                    address(this),
                    replyChain,
                    replyTarget,
                    replyPayload,
                    address(this)
                );
            }
            gateway.callContract(replyChain, replyTarget, replyPayload);
        }
    }
}

/**
 * @dev Minimal recipient that trusts gateway msg.sender without calling validateContractCall.
 */
contract MinimalGatewayOnlyRecipient is IAxelarExecutable {
    IAxelarGateway public immutable override gateway;
    bytes32 public recordedCommandId;
    bytes public recordedPayload;

    constructor(address _gateway) {
        gateway = IAxelarGateway(_gateway);
    }

    receive() external payable {}

    function execute(
        bytes32 _commandId,
        string calldata,
        string calldata,
        bytes calldata _payload
    ) external override {
        require(msg.sender == address(gateway), "!gateway");
        recordedCommandId = _commandId;
        recordedPayload = _payload;
    }
}

/**
 * @dev Bare fallback-only contract that does NOT implement `IAxelarExecutable.execute`.
 */
contract FallbackOnlyTarget {
    fallback() external payable {}
}

/**
 * @dev Contract exposing `gateway()` plus a stateful fallback without `execute(...)`.
 */
contract StatefulGatewayFallbackTarget {
    address public immutable gateway;
    uint256 public fallbackHits;

    constructor(address _gateway) {
        gateway = _gateway;
    }

    fallback() external payable {
        fallbackHits += 1;
    }
}

/**
 * @dev Recipient that rejects native ETH until unlocked, for testing pull-refund fallback.
 */
contract ToggleableReceiver {
    bool public acceptEth;

    function setAcceptEth(bool _accept) external {
        acceptEth = _accept;
    }

    function claimTo(
        AxelarGasService _gasService,
        address payable _recipient
    ) external {
        _gasService.claimNativeRefund(_recipient);
    }

    receive() external payable {
        require(acceptEth, "ETH rejected");
    }
}

/**
 * @dev Contract with no receive/fallback that permanently rejects ETH yet can sweep pull refunds.
 */
contract PermanentEthRejecter {
    function sweepRefund(
        AxelarGasService _gasService,
        address payable _recipient
    ) external {
        _gasService.claimNativeRefund(_recipient);
    }
}

/**
 * @dev Mock ERC20 fee-token post-dispatch hook matching Hyperlane's StandardHookMetadata feeToken flow.
 */
contract MockERC20FeeHook is AbstractPostDispatchHook {
    using StandardHookMetadata for bytes;
    using Message for bytes;

    ERC20Test public immutable feeToken;
    uint256 public immutable pricePerGas;

    constructor(ERC20Test _feeToken, uint256 _pricePerGas) {
        feeToken = _feeToken;
        pricePerGas = _pricePerGas;
    }

    function hookType() external pure override returns (uint8) {
        return uint8(IPostDispatchHook.HookTypes.INTERCHAIN_GAS_PAYMASTER);
    }

    function supportsMetadata(
        bytes calldata _metadata
    ) public view override returns (bool) {
        address token = _metadata.feeToken(address(0));
        return
            _metadata.variant() == StandardHookMetadata.VARIANT &&
            token == address(feeToken);
    }

    function _quoteDispatch(
        bytes calldata _metadata,
        bytes calldata
    ) internal view override returns (uint256) {
        uint256 gasLimit = _metadata.gasLimit(50_000);
        return gasLimit * pricePerGas;
    }

    function _postDispatch(
        bytes calldata _metadata,
        bytes calldata _message
    ) internal override {
        uint256 fee = _quoteDispatch(_metadata, _message);
        if (fee > 0) {
            feeToken.transferFrom(_message.senderAddress(), address(this), fee);
        }
    }
}

/**
 * @dev Native-charging required hook that ignores `feeToken` in `supportsMetadata`.
 */
contract NativeChargingRequiredHook is AbstractPostDispatchHook {
    uint256 public immutable fixedNativeFee;

    constructor(uint256 _fixedNativeFee) {
        fixedNativeFee = _fixedNativeFee;
    }

    function hookType() external pure override returns (uint8) {
        return uint8(IPostDispatchHook.HookTypes.UNUSED);
    }

    function _quoteDispatch(
        bytes calldata,
        bytes calldata
    ) internal view override returns (uint256) {
        return fixedNativeFee;
    }

    function _postDispatch(bytes calldata, bytes calldata) internal override {
        require(msg.value >= fixedNativeFee, "native fee missing");
    }
}

/**
 * @dev Fee-on-transfer ERC20 token returning 0 net tokens to test zero-received guard.
 */
contract ZeroNetTransferToken {
    function balanceOf(address) external pure returns (uint256) {
        return 0;
    }

    function transferFrom(
        address,
        address,
        uint256
    ) external pure returns (bool) {
        return true;
    }
}

/**
 * @dev Fee-on-transfer ERC20 charging a 10% cut on every transfer / transferFrom.
 */
contract TenPercentFeeToken is ERC20Test {
    constructor() ERC20Test("TenPct", "CUT", 0, 18) {}

    function transfer(
        address _to,
        uint256 _amount
    ) public override returns (bool) {
        uint256 fee = _amount / 10;
        _burn(msg.sender, fee);
        return super.transfer(_to, _amount - fee);
    }

    function transferFrom(
        address _from,
        address _to,
        uint256 _amount
    ) public override returns (bool) {
        uint256 currentAllowance = allowance(_from, msg.sender);
        require(currentAllowance >= _amount, "insufficient allowance");
        _approve(_from, msg.sender, currentAllowance - _amount);
        uint256 fee = _amount / 10;
        _burn(_from, fee);
        _transfer(_from, _to, _amount - fee);
        return true;
    }
}

/**
 * @dev Callback ERC20 that attempts reentrant deposit into `AxelarGasService` during `transferFrom`.
 */
contract ReentrantDepositToken is ERC20Test {
    AxelarGasService public immutable gasService;
    string public callbackChain;
    string public callbackTarget;
    bool public armCallback;
    bool public useExpress;

    constructor(
        AxelarGasService _gasService
    ) ERC20Test("Reentrant", "CBK", 0, 18) {
        gasService = _gasService;
    }

    function arm(
        string calldata _chain,
        string calldata _target,
        bool _express
    ) external {
        callbackChain = _chain;
        callbackTarget = _target;
        useExpress = _express;
        armCallback = true;
    }

    function disarm() external {
        armCallback = false;
    }

    function transferFrom(
        address _from,
        address _to,
        uint256 _amount
    ) public override returns (bool) {
        if (armCallback && _to == address(gasService)) {
            armCallback = false;
            _approve(address(this), address(gasService), _amount);
            if (useExpress) {
                gasService.payGasForExpressCall(
                    address(this),
                    callbackChain,
                    callbackTarget,
                    "nested",
                    address(this),
                    _amount,
                    address(this)
                );
            } else {
                gasService.payGasForContractCall(
                    address(this),
                    callbackChain,
                    callbackTarget,
                    "nested",
                    address(this),
                    _amount,
                    address(this)
                );
            }
        }
        return super.transferFrom(_from, _to, _amount);
    }
}

/**
 * @dev USDT-style ERC20 requiring allowance reset to 0 before setting a new non-zero allowance.
 */
contract ZeroResetRequiredERC20 is ERC20Test {
    constructor() ERC20Test("ZeroReset", "ZRT", 0, 6) {}

    function approve(
        address _spender,
        uint256 _amount
    ) public override returns (bool) {
        if (_amount != 0 && allowance(msg.sender, _spender) != 0) {
            revert("must reset allowance to zero");
        }
        return super.approve(_spender, _amount);
    }
}

/**
 * @dev Gateway-only recipient implementing `execute(...)` AND a permissive `fallback()`.
 */
contract PermissiveFallbackGatewayOnlyRecipient is IAxelarExecutable {
    IAxelarGateway public immutable override gateway;
    bytes32 public recordedCommandId;
    bytes public recordedPayload;

    constructor(address _gateway) {
        gateway = IAxelarGateway(_gateway);
    }

    receive() external payable {}

    fallback() external payable {}

    function execute(
        bytes32 _commandId,
        string calldata,
        string calldata,
        bytes calldata _payload
    ) external override {
        require(msg.sender == address(gateway), "!gateway");
        recordedCommandId = _commandId;
        recordedPayload = _payload;
    }
}

/**
 * @dev ERC20 that credits `_to` in full while burning an extra surcharge from `msg.sender`.
 */
contract SenderSurchargeToken is ERC20Test {
    uint256 public surchargeBps;

    constructor() ERC20Test("SenderSurcharge", "SUR", 0, 18) {}

    function setSurchargeBps(uint256 _bps) external {
        surchargeBps = _bps;
    }

    function transfer(
        address _to,
        uint256 _amount
    ) public override returns (bool) {
        bool ok = super.transfer(_to, _amount);
        if (surchargeBps > 0) {
            uint256 extra = (_amount * surchargeBps) / 10_000;
            if (extra > 0) {
                _burn(msg.sender, extra);
            }
        }
        return ok;
    }
}

/**
 * @dev ERC20 that transfers cleanly into router but taxes `transferFrom` pulls by `taxedCollector`.
 */
contract SelectiveCollectorTaxToken is ERC20Test {
    address public immutable taxedCollector;

    constructor(address _collector) ERC20Test("CollectorTax", "CTX", 0, 18) {
        taxedCollector = _collector;
    }

    function transferFrom(
        address _from,
        address _to,
        uint256 _amount
    ) public override returns (bool) {
        if (_to != taxedCollector) {
            return super.transferFrom(_from, _to, _amount);
        }
        uint256 currentAllowance = allowance(_from, msg.sender);
        require(currentAllowance >= _amount, "insufficient allowance");
        _approve(_from, msg.sender, currentAllowance - _amount);
        uint256 fee = _amount / 10;
        _burn(_from, fee);
        _transfer(_from, _to, _amount - fee);
        return true;
    }
}

/**
 * @dev Fixed-amount ERC20 fee hook for exact low-unit tax rounding tests.
 */
contract FixedUnitERC20FeeHook is AbstractPostDispatchHook {
    using StandardHookMetadata for bytes;
    using Message for bytes;

    ERC20Test public immutable feeToken;
    uint256 public immutable fixedFee;

    constructor(ERC20Test _feeToken, uint256 _fixedFee) {
        feeToken = _feeToken;
        fixedFee = _fixedFee;
    }

    function hookType() external pure override returns (uint8) {
        return uint8(IPostDispatchHook.HookTypes.INTERCHAIN_GAS_PAYMASTER);
    }

    function supportsMetadata(
        bytes calldata _metadata
    ) public view override returns (bool) {
        return
            _metadata.variant() == StandardHookMetadata.VARIANT &&
            _metadata.feeToken(address(0)) == address(feeToken);
    }

    function _quoteDispatch(
        bytes calldata,
        bytes calldata
    ) internal view override returns (uint256) {
        return fixedFee;
    }

    function _postDispatch(
        bytes calldata,
        bytes calldata _message
    ) internal override {
        if (fixedFee > 0) {
            feeToken.transferFrom(
                _message.senderAddress(),
                address(this),
                fixedFee
            );
        }
    }
}

/**
 * @dev Aggregation hook stub returning arbitrary raw bytes from `hooks(bytes)` while supporting native quotes.
 */
contract MalformedAggregationHook {
    using StandardHookMetadata for bytes;

    bytes public rawHooksResponse;

    function setRawHooksResponse(bytes calldata _raw) external {
        rawHooksResponse = _raw;
    }

    function hookType() external pure returns (uint8) {
        return uint8(IPostDispatchHook.HookTypes.AGGREGATION);
    }

    function supportsMetadata(bytes calldata) external pure returns (bool) {
        return true;
    }

    function quoteDispatch(
        bytes calldata,
        bytes calldata
    ) external pure returns (uint256) {
        return 0;
    }

    function postDispatch(bytes calldata, bytes calldata) external payable {}

    fallback(bytes calldata) external returns (bytes memory) {
        return rawHooksResponse;
    }
}

contract AxelarGatewayRouterTest is Test {
    using TypeCasts for address;

    bytes32 internal constant DISPATCH_TOPIC =
        keccak256("Dispatch(address,uint32,bytes32,bytes)");

    uint32 internal constant ORIGIN_DOMAIN = 1;
    uint32 internal constant REMOTE_DOMAIN = 42161;
    uint32 internal constant COSMOS_DOMAIN = 7777;

    string internal constant ORIGIN_CHAIN = "Ethereum";
    string internal constant REMOTE_CHAIN = "Arbitrum";
    string internal constant COSMOS_CHAIN = "neutron";

    TestMailbox internal originMailbox;
    TestMailbox internal remoteMailbox;
    TestIsm internal ism;
    TestInterchainGasPaymaster internal originIgp;
    TestInterchainGasPaymaster internal remoteIgp;
    TestMerkleTreeHook internal originRequiredHook;
    TestMerkleTreeHook internal remoteRequiredHook;

    AxelarGatewayRouter internal originRouter;
    AxelarGatewayRouter internal remoteRouter;
    AxelarGasService internal originGasService;
    AxelarGasService internal remoteGasService;

    SampleAxelarApp internal originApp;
    SampleAxelarApp internal remoteApp;
    ERC20Test internal feeToken;

    address internal owner = makeAddr("owner");
    address internal alice = makeAddr("alice");
    address internal bob = makeAddr("bob");

    function setUp() public {
        ism = new TestIsm();
        originIgp = new TestInterchainGasPaymaster();
        remoteIgp = new TestInterchainGasPaymaster();

        originMailbox = new TestMailbox(ORIGIN_DOMAIN);
        originRequiredHook = new TestMerkleTreeHook(address(originMailbox));
        originMailbox.initialize(
            address(this),
            address(ism),
            address(originIgp),
            address(originRequiredHook)
        );

        remoteMailbox = new TestMailbox(REMOTE_DOMAIN);
        remoteRequiredHook = new TestMerkleTreeHook(address(remoteMailbox));
        remoteMailbox.initialize(
            address(this),
            address(ism),
            address(remoteIgp),
            address(remoteRequiredHook)
        );

        originRouter = new AxelarGatewayRouter(address(originMailbox));
        originGasService = new AxelarGasService();
        originGasService.initialize(address(originRouter), owner);
        originRouter.initialize(
            address(originIgp),
            address(ism),
            owner,
            address(originGasService)
        );

        remoteRouter = new AxelarGatewayRouter(address(remoteMailbox));
        remoteGasService = new AxelarGasService();
        remoteGasService.initialize(address(remoteRouter), owner);
        remoteRouter.initialize(
            address(remoteIgp),
            address(ism),
            owner,
            address(remoteGasService)
        );

        vm.startPrank(owner);
        remoteRouter.setDefaultGasLimit(250_000);
        originRouter.enrollRemoteAxelarRouter(
            REMOTE_DOMAIN,
            REMOTE_CHAIN,
            address(remoteRouter).addressToBytes32()
        );
        remoteRouter.enrollRemoteAxelarRouter(
            ORIGIN_DOMAIN,
            ORIGIN_CHAIN,
            address(originRouter).addressToBytes32()
        );
        vm.stopPrank();

        originApp = new SampleAxelarApp(
            address(originRouter),
            address(originGasService)
        );
        remoteApp = new SampleAxelarApp(
            address(remoteRouter),
            address(remoteGasService)
        );

        feeToken = new ERC20Test("Fee Token", "FEE", 0, 18);
        vm.deal(alice, 100 ether);
        vm.deal(bob, 100 ether);
    }

    function _extractDispatchedMessage(
        Vm.Log[] memory _logs,
        address _mailbox
    ) internal pure returns (bytes memory) {
        for (uint256 i = 0; i < _logs.length; i += 1) {
            if (
                _logs[i].emitter == _mailbox &&
                _logs[i].topics.length > 0 &&
                _logs[i].topics[0] == DISPATCH_TOPIC
            ) {
                return abi.decode(_logs[i].data, (bytes));
            }
        }
        revert("Dispatch log not found");
    }

    function _deliverOriginToRemote(bytes memory _dispatchedBody) internal {
        vm.prank(address(remoteMailbox));
        remoteRouter.handle(
            ORIGIN_DOMAIN,
            address(originRouter).addressToBytes32(),
            _dispatchedBody
        );
    }

    function _buildOriginBody(
        uint64 _seq,
        address _src,
        string memory _dst,
        bytes memory _payload
    ) internal pure returns (bytes memory) {
        return
            AxelarMessage.encode(
                _seq,
                AxelarMessage.formatEvmAddress(_src),
                _dst,
                _payload
            );
    }

    function _upperHexAddress(
        address _addr
    ) internal pure returns (string memory) {
        bytes memory raw = bytes(AxelarMessage.formatEvmAddress(_addr));
        raw[1] = "X";
        for (uint256 i = 2; i < raw.length; i += 1) {
            uint8 ch = uint8(raw[i]);
            if (ch >= 0x61 && ch <= 0x66) {
                raw[i] = bytes1(ch - 32);
            }
        }
        return string(raw);
    }

    function test_endToEnd_unmodifiedAxelarApp_nativeGasAndOverpaymentRefund()
        public
    {
        assertEq(originRouter.gasService(), address(originGasService));
        assertEq(originGasService.gatewayRouter(), address(originRouter));

        string memory dstAddr = Strings.toHexString(address(remoteApp));
        bytes memory payload = abi.encode("hello hyperlane", uint256(42));

        uint256 quote = originRouter.quoteCallContract(
            REMOTE_CHAIN,
            dstAddr,
            payload,
            address(0)
        );
        assertGt(quote, 0);

        uint256 overpay = 0.25 ether;
        uint256 aliceBefore = alice.balance;
        uint256 igpBefore = address(originIgp).balance;

        vm.recordLogs();
        vm.prank(alice);
        originApp.sendCrossChain{value: quote + overpay}(
            "arbitrum", // case-insensitive lookup!
            dstAddr,
            payload,
            alice
        );
        bytes memory dispatchedMessage = _extractDispatchedMessage(
            vm.getRecordedLogs(),
            address(originMailbox)
        );

        assertEq(address(originIgp).balance - igpBefore, quote);
        assertEq(aliceBefore - alice.balance, quote);
        assertEq(originRouter.outboundSequence(), 1);

        bytes32 expectedCmdId = remoteRouter.computeCommandId(
            ORIGIN_DOMAIN,
            address(originRouter).addressToBytes32(),
            1,
            keccak256(payload)
        );

        vm.expectEmit(true, true, true, true, address(remoteRouter));
        emit IAxelarGatewayRouter.HyperlaneCallApproved(
            expectedCmdId,
            ORIGIN_DOMAIN,
            address(originRouter).addressToBytes32(),
            1,
            address(remoteApp),
            keccak256(payload)
        );
        vm.expectEmit(true, true, true, true, address(remoteRouter));
        emit IAxelarGateway.ContractCallApproved(
            expectedCmdId,
            ORIGIN_CHAIN,
            Strings.toHexString(address(originApp)),
            address(remoteApp),
            keccak256(payload),
            bytes32(0),
            0
        );

        remoteMailbox.process("", dispatchedMessage);

        assertEq(remoteApp.executionCount(), 1);
        assertTrue(remoteApp.preValidateApproved());
        assertEq(remoteApp.lastCommandId(), expectedCmdId);
        assertEq(remoteApp.lastSourceChain(), ORIGIN_CHAIN);
        assertEq(
            remoteApp.lastSourceAddress(),
            Strings.toHexString(address(originApp))
        );
        assertEq(remoteApp.lastPayload(), payload);
        assertTrue(remoteRouter.isCommandExecuted(expectedCmdId));
        assertFalse(
            remoteRouter.isContractCallApproved(
                expectedCmdId,
                ORIGIN_CHAIN,
                Strings.toHexString(address(originApp)),
                address(remoteApp),
                keccak256(payload)
            )
        );
    }

    function test_expressNativeGasAndTwoWayPingPongReply() public {
        string memory remoteAddrStr = Strings.toHexString(address(remoteApp));
        string memory originAddrStr = Strings.toHexString(address(originApp));
        bytes memory pingPayload = abi.encode("ping");
        bytes memory pongPayload = abi.encode("pong");

        uint256 replyQuote = remoteRouter.quoteCallContract(
            ORIGIN_CHAIN,
            originAddrStr,
            pongPayload,
            address(0)
        );
        vm.deal(address(remoteApp), replyQuote + 0.01 ether);
        remoteApp.configureAutoReply(
            true,
            "ETHEREUM",
            originAddrStr,
            pongPayload
        );

        uint256 pingQuote = originRouter.quoteCallContract(
            REMOTE_CHAIN,
            remoteAddrStr,
            pingPayload,
            address(0)
        );

        vm.recordLogs();
        vm.prank(alice);
        originApp.sendExpressCrossChain{value: pingQuote}(
            REMOTE_CHAIN,
            remoteAddrStr,
            pingPayload,
            alice
        );
        bytes memory pingMessage = _extractDispatchedMessage(
            vm.getRecordedLogs(),
            address(originMailbox)
        );

        vm.recordLogs();
        remoteMailbox.process("", pingMessage);
        bytes memory pongMessage = _extractDispatchedMessage(
            vm.getRecordedLogs(),
            address(remoteMailbox)
        );

        assertEq(remoteApp.executionCount(), 1);
        assertEq(remoteRouter.outboundSequence(), 1);

        originMailbox.process("", pongMessage);

        assertEq(originApp.executionCount(), 1);
        assertEq(originApp.lastSourceChain(), REMOTE_CHAIN);
        assertEq(originApp.lastPayload(), pongPayload);
    }

    function test_erc20FeeToken_contractCallAndExpressCall_withDefaultAndExplicitHook()
        public
    {
        MockERC20FeeHook tokenHook = new MockERC20FeeHook(feeToken, 100);
        originMailbox.setDefaultHook(address(tokenHook));

        // Router hook = address(0) -> resolves mailbox.defaultHook()
        vm.prank(owner);
        originRouter.setHook(address(0));

        string memory dstAddr = Strings.toHexString(address(remoteApp));
        bytes memory payload = abi.encode("token-gas-call");

        uint256 tokenQuote = originRouter.quoteCallContract(
            REMOTE_CHAIN,
            dstAddr,
            payload,
            address(feeToken)
        );
        assertEq(tokenQuote, 200_000 * 100);

        uint256 extraTokens = 5_000;
        feeToken.mintTo(alice, tokenQuote + extraTokens);

        vm.startPrank(alice);
        feeToken.approve(address(originApp), tokenQuote + extraTokens);
        originApp.sendWithTokenGas(
            REMOTE_CHAIN,
            dstAddr,
            payload,
            address(feeToken),
            tokenQuote + extraTokens,
            alice
        );
        vm.stopPrank();

        assertEq(feeToken.balanceOf(address(tokenHook)), tokenQuote);
        assertEq(feeToken.balanceOf(alice), extraTokens);
        assertEq(feeToken.balanceOf(address(originRouter)), 0);
        assertEq(feeToken.balanceOf(address(originGasService)), 0);
        assertEq(
            feeToken.allowance(address(originRouter), address(tokenHook)),
            0
        );

        // Also verify explicit hook + express token gas
        vm.prank(owner);
        originRouter.setHook(address(tokenHook));

        feeToken.mintTo(bob, tokenQuote);
        vm.startPrank(bob);
        feeToken.approve(address(originApp), tokenQuote);
        originApp.sendExpressWithTokenGas(
            REMOTE_CHAIN,
            dstAddr,
            payload,
            address(feeToken),
            tokenQuote,
            bob
        );
        vm.stopPrank();

        assertEq(feeToken.balanceOf(address(tokenHook)), tokenQuote * 2);
        assertEq(feeToken.balanceOf(bob), 0);
    }

    function test_erc20FeeToken_approvesDistinctRequiredIgpAggregationAndRoutingChildren()
        public
    {
        ZeroResetRequiredERC20 usdtLikeToken = new ZeroResetRequiredERC20();
        MockERC20FeeHook reqFeeHook = new MockERC20FeeHook(usdtLikeToken, 10);
        MockERC20FeeHook aggChild1 = new MockERC20FeeHook(usdtLikeToken, 25);
        MockERC20FeeHook aggChild2 = new MockERC20FeeHook(usdtLikeToken, 40);

        {
            StaticAggregationHookFactory aggFactory = new StaticAggregationHookFactory();
            address[] memory children = new address[](3);
            children[0] = address(originRequiredHook); // zero-fee MerkleTreeHook
            children[1] = address(aggChild1);
            children[2] = address(aggChild2);
            address aggHook = aggFactory.deploy(children);

            DomainRoutingHook routingHook = new DomainRoutingHook(
                address(originMailbox),
                owner
            );
            vm.prank(owner);
            routingHook.setHook(REMOTE_DOMAIN, aggHook);

            FallbackDomainRoutingHook fallbackRouting = new FallbackDomainRoutingHook(
                    address(originMailbox),
                    owner,
                    address(routingHook)
                );

            originMailbox.setRequiredHook(address(reqFeeHook));
            vm.prank(owner);
            originRouter.setHook(address(fallbackRouting));
        }

        // Pre-seed stale allowance to verify forceApprove handles zero-reset tokens
        vm.prank(address(originRouter));
        usdtLikeToken.approve(address(aggChild1), 7);

        string memory dstAddr = Strings.toHexString(address(remoteApp));
        bytes memory payload = abi.encode("multi-collector");
        uint256 expectedTotal = 200_000 * (10 + 25 + 40);

        assertEq(
            originRouter.quoteCallContract(
                REMOTE_CHAIN,
                dstAddr,
                payload,
                address(usdtLikeToken)
            ),
            expectedTotal
        );

        usdtLikeToken.mintTo(alice, expectedTotal);
        vm.startPrank(alice);
        usdtLikeToken.approve(address(originGasService), expectedTotal);
        originGasService.payGasForContractCall(
            alice,
            REMOTE_CHAIN,
            dstAddr,
            payload,
            address(usdtLikeToken),
            expectedTotal,
            alice
        );
        originRouter.callContract(REMOTE_CHAIN, dstAddr, payload);
        vm.stopPrank();

        assertEq(usdtLikeToken.balanceOf(address(reqFeeHook)), 200_000 * 10);
        assertEq(usdtLikeToken.balanceOf(address(aggChild1)), 200_000 * 25);
        assertEq(usdtLikeToken.balanceOf(address(aggChild2)), 200_000 * 40);
        assertEq(usdtLikeToken.balanceOf(address(originRouter)), 0);
        assertEq(
            usdtLikeToken.allowance(address(originRouter), address(reqFeeHook)),
            0
        );
        assertEq(
            usdtLikeToken.allowance(address(originRouter), address(aggChild1)),
            0
        );
        assertEq(
            usdtLikeToken.allowance(address(originRouter), address(aggChild2)),
            0
        );
    }

    function test_erc20FeeToken_revertsWhenRequiredHookChargesNativeFee()
        public
    {
        MockERC20FeeHook tokenHook = new MockERC20FeeHook(feeToken, 100);
        vm.prank(owner);
        originRouter.setHook(address(tokenHook));

        string memory dstAddr = Strings.toHexString(address(remoteApp));
        bytes memory payload = abi.encode("mixed-denomination");

        // 1. ProtocolFee with non-zero native protocolFee rejects ERC-20 feeToken
        ProtocolFee protocolFeeHook = new ProtocolFee(
            1 ether,
            0.001 ether,
            owner,
            owner
        );
        originMailbox.setRequiredHook(address(protocolFeeHook));

        vm.expectRevert(
            abi.encodeWithSelector(
                IAxelarGatewayRouter.UnsupportedFeeTokenHook.selector,
                address(protocolFeeHook)
            )
        );
        originRouter.quoteCallContract(
            REMOTE_CHAIN,
            dstAddr,
            payload,
            address(feeToken)
        );

        feeToken.mintTo(alice, 50_000_000);
        vm.startPrank(alice);
        feeToken.approve(address(originGasService), 50_000_000);
        originGasService.payGasForContractCall(
            alice,
            REMOTE_CHAIN,
            dstAddr,
            payload,
            address(feeToken),
            50_000_000,
            alice
        );
        vm.expectRevert(
            abi.encodeWithSelector(
                IAxelarGatewayRouter.UnsupportedFeeTokenHook.selector,
                address(protocolFeeHook)
            )
        );
        originRouter.callContract(REMOTE_CHAIN, dstAddr, payload);
        vm.stopPrank();

        // 2. Custom native-charging required hook with supportsMetadata == true is also rejected
        NativeChargingRequiredHook customNativeReq = new NativeChargingRequiredHook(
                500
            );
        originMailbox.setRequiredHook(address(customNativeReq));

        vm.expectRevert(
            abi.encodeWithSelector(
                IAxelarGatewayRouter.UnsupportedFeeTokenHook.selector,
                address(customNativeReq)
            )
        );
        originRouter.quoteCallContract(
            REMOTE_CHAIN,
            dstAddr,
            payload,
            address(feeToken)
        );

        vm.prank(alice);
        vm.expectRevert(
            abi.encodeWithSelector(
                IAxelarGatewayRouter.UnsupportedFeeTokenHook.selector,
                address(customNativeReq)
            )
        );
        originRouter.callContract(REMOTE_CHAIN, dstAddr, payload);
    }

    function test_validateContractCall_singleUseAndSpoofingProtection() public {
        remoteApp.configureDoubleValidate(true);

        string memory dstAddr = Strings.toHexString(address(remoteApp));
        bytes memory payload = abi.encode("once-only");
        bytes memory body = _buildOriginBody(
            1,
            address(originApp),
            dstAddr,
            payload
        );

        bytes32 fakeCmd = keccak256("unapproved");
        vm.prank(address(remoteApp));
        assertFalse(
            remoteRouter.validateContractCall(
                fakeCmd,
                ORIGIN_CHAIN,
                Strings.toHexString(address(originApp)),
                keccak256(payload)
            )
        );

        _deliverOriginToRemote(body);

        assertEq(remoteApp.executionCount(), 1);
        assertFalse(remoteApp.secondValidationResult());

        bytes32 cmdId = remoteApp.lastCommandId();
        vm.prank(address(remoteMailbox));
        vm.expectRevert(
            abi.encodeWithSelector(
                IAxelarGatewayRouter.CommandAlreadyExecuted.selector,
                cmdId
            )
        );
        remoteRouter.handle(
            ORIGIN_DOMAIN,
            address(originRouter).addressToBytes32(),
            body
        );
    }

    function test_minimalRecipientWithoutValidateCall_and_fallbackTargetsRejected()
        public
    {
        MinimalGatewayOnlyRecipient minimalApp = new MinimalGatewayOnlyRecipient(
                address(remoteRouter)
            );
        string memory dstAddr = Strings.toHexString(address(minimalApp));
        bytes memory payload = abi.encode("minimal");
        bytes memory body = _buildOriginBody(
            1,
            address(originApp),
            dstAddr,
            payload
        );
        bytes32 cmdId = remoteRouter.computeCommandId(
            ORIGIN_DOMAIN,
            address(originRouter).addressToBytes32(),
            1,
            keccak256(payload)
        );

        _deliverOriginToRemote(body);

        assertEq(minimalApp.recordedCommandId(), cmdId);
        assertEq(minimalApp.recordedPayload(), payload);
        assertTrue(remoteRouter.isCommandExecuted(cmdId));
        assertFalse(
            remoteRouter.isContractCallApproved(
                cmdId,
                ORIGIN_CHAIN,
                Strings.toHexString(address(originApp)),
                address(minimalApp),
                keccak256(payload)
            )
        );

        // Bare fallback-only target must revert and NOT mark command executed
        FallbackOnlyTarget fallbackOnly = new FallbackOnlyTarget();
        bytes memory fallbackBody = _buildOriginBody(
            2,
            address(originApp),
            Strings.toHexString(address(fallbackOnly)),
            payload
        );
        bytes32 fallbackCmdId = remoteRouter.computeCommandId(
            ORIGIN_DOMAIN,
            address(originRouter).addressToBytes32(),
            2,
            keccak256(payload)
        );

        vm.prank(address(remoteMailbox));
        vm.expectRevert(
            abi.encodeWithSelector(
                IAxelarGatewayRouter.InvalidDestinationContract.selector,
                address(fallbackOnly)
            )
        );
        remoteRouter.handle(
            ORIGIN_DOMAIN,
            address(originRouter).addressToBytes32(),
            fallbackBody
        );
        assertFalse(remoteRouter.isCommandExecuted(fallbackCmdId));

        // Contract with matching gateway() PLUS stateful fallback (no execute) must also revert
        StatefulGatewayFallbackTarget gatewayFallback = new StatefulGatewayFallbackTarget(
                address(remoteRouter)
            );
        bytes memory gatewayFallbackBody = _buildOriginBody(
            3,
            address(originApp),
            Strings.toHexString(address(gatewayFallback)),
            payload
        );
        bytes32 gatewayFallbackCmdId = remoteRouter.computeCommandId(
            ORIGIN_DOMAIN,
            address(originRouter).addressToBytes32(),
            3,
            keccak256(payload)
        );

        vm.prank(address(remoteMailbox));
        vm.expectRevert(
            abi.encodeWithSelector(
                IAxelarGatewayRouter.InvalidDestinationContract.selector,
                address(gatewayFallback)
            )
        );
        remoteRouter.handle(
            ORIGIN_DOMAIN,
            address(originRouter).addressToBytes32(),
            gatewayFallbackBody
        );
        assertFalse(remoteRouter.isCommandExecuted(gatewayFallbackCmdId));
        assertEq(gatewayFallback.fallbackHits(), 0);
    }

    function test_gasSponsoring_thirdPartyDeposits_reclaims_and_pullRefund()
        public
    {
        string memory dstAddr = Strings.toHexString(address(remoteApp));
        bytes memory payload = abi.encode("sponsored");
        uint256 quote = originRouter.quoteCallContract(
            REMOTE_CHAIN,
            dstAddr,
            payload,
            address(0)
        );

        // Without deposit or sponsor -> reverts InsufficientGasPayment
        vm.expectRevert(
            abi.encodeWithSelector(
                IHyperlaneAxelarGasService.InsufficientGasPayment.selector,
                quote,
                0
            )
        );
        originApp.sendCrossChain(REMOTE_CHAIN, dstAddr, payload, alice);

        // Fund sponsor pool and enable sponsoring
        originGasService.depositSponsorGas{value: quote * 2}();
        assertEq(originGasService.sponsoredNativeBalance(), quote * 2);

        vm.prank(owner);
        originGasService.setGasSponsoringEnabled(true);
        assertTrue(originGasService.gasSponsoringEnabled());

        // Zero-value call succeeds using sponsor balance
        originApp.sendCrossChain(REMOTE_CHAIN, dstAddr, payload, alice);
        assertEq(originGasService.sponsoredNativeBalance(), quote);

        // Partial self-deposit + sponsor top-up succeeds
        uint256 half = quote / 2;
        vm.prank(alice);
        originApp.sendCrossChain{value: half}(
            REMOTE_CHAIN,
            dstAddr,
            payload,
            alice
        );
        assertEq(originGasService.sponsoredNativeBalance(), half);

        // Owner withdraws remaining sponsor balance
        uint256 ownerBefore = owner.balance;
        vm.prank(owner);
        originGasService.withdrawSponsorGas(owner, half);
        assertEq(owner.balance - ownerBefore, half);
        assertEq(originGasService.sponsoredNativeBalance(), 0);

        vm.prank(owner);
        originGasService.setGasSponsoringEnabled(false);

        // Third-party deposit with reverting refundAddress does NOT DoS callContract
        ToggleableReceiver toggleRefund = new ToggleableReceiver();
        uint256 overpay = 0.05 ether;
        vm.prank(bob);
        originGasService.payNativeGasForContractCall{value: quote + overpay}(
            address(originApp),
            REMOTE_CHAIN,
            dstAddr,
            payload,
            address(toggleRefund)
        );

        // Underbidding an active third-party deposit in the SAME asset reverts InsufficientGasPayment
        vm.prank(alice);
        vm.expectRevert(
            abi.encodeWithSelector(
                IHyperlaneAxelarGasService.InsufficientGasPayment.selector,
                quote + overpay,
                1
            )
        );
        originGasService.payNativeGasForContractCall{value: 1}(
            address(originApp),
            REMOTE_CHAIN,
            dstAddr,
            payload,
            alice
        );

        originApp.sendCrossChain(
            REMOTE_CHAIN,
            dstAddr,
            payload,
            address(toggleRefund)
        );
        assertEq(
            originGasService.claimableNativeRefunds(address(toggleRefund)),
            overpay
        );

        // Zero recipient is rejected on claimNativeRefund
        vm.expectRevert(IHyperlaneAxelarGasService.ZeroRecipient.selector);
        toggleRefund.claimTo(originGasService, payable(address(0)));

        // Claiming to itself while still rejecting ETH reverts NativeTransferFailed
        vm.expectRevert(
            abi.encodeWithSelector(
                IHyperlaneAxelarGasService.NativeTransferFailed.selector,
                address(toggleRefund),
                overpay
            )
        );
        toggleRefund.claimTo(originGasService, payable(address(toggleRefund)));

        // Even while rejecting ETH itself, claimant can sweep pull refund to a payable recipient!
        address payable treasury = payable(makeAddr("treasury"));
        vm.expectEmit(true, true, false, true, address(originGasService));
        emit IHyperlaneAxelarGasService.NativeRefundClaimed(
            address(toggleRefund),
            treasury,
            overpay
        );
        toggleRefund.claimTo(originGasService, treasury);
        assertEq(treasury.balance, overpay);
        assertEq(
            originGasService.claimableNativeRefunds(address(toggleRefund)),
            0
        );

        // Permanently ETH-rejecting contract (no receive/fallback) can also sweep pull refunds
        PermanentEthRejecter permRejecter = new PermanentEthRejecter();
        vm.prank(bob);
        originGasService.payNativeGasForContractCall{value: quote + overpay}(
            address(originApp),
            REMOTE_CHAIN,
            dstAddr,
            payload,
            address(permRejecter)
        );
        originApp.sendCrossChain(
            REMOTE_CHAIN,
            dstAddr,
            payload,
            address(permRejecter)
        );
        permRejecter.sweepRefund(originGasService, treasury);
        assertEq(treasury.balance, overpay * 2);

        // Deposit reclaim for unconsumed native & ERC20 deposits
        vm.prank(alice);
        originGasService.payNativeGasForContractCall{value: quote}(
            address(originApp),
            REMOTE_CHAIN,
            dstAddr,
            payload,
            alice
        );
        uint256 nativeDepId = originGasService.nextDepositId();
        GasDepositView memory viewDep = originGasService.getDeposit(
            nativeDepId
        );
        assertEq(viewDep.payer, alice);
        assertFalse(viewDep.consumed);

        vm.prank(bob);
        vm.expectRevert(
            abi.encodeWithSelector(
                IHyperlaneAxelarGasService.UnauthorizedDepositReclaim.selector,
                bob,
                alice
            )
        );
        originGasService.reclaimGasDeposit(nativeDepId);

        uint256 aliceBalBefore = alice.balance;
        vm.prank(alice);
        originGasService.reclaimGasDeposit(nativeDepId);
        assertEq(alice.balance - aliceBalBefore, quote);

        vm.prank(alice);
        vm.expectRevert(
            abi.encodeWithSelector(
                IHyperlaneAxelarGasService.DepositAlreadyConsumed.selector,
                nativeDepId
            )
        );
        originGasService.reclaimGasDeposit(nativeDepId);

        // ERC20 deposit reclaim + queue skip of reclaimed self-deposit
        feeToken.mintTo(alice, 777);
        vm.startPrank(alice);
        feeToken.approve(address(originGasService), 777);
        originGasService.payGasForContractCall(
            alice,
            REMOTE_CHAIN,
            dstAddr,
            payload,
            address(feeToken),
            777,
            alice
        );
        uint256 erc20DepId = originGasService.nextDepositId();
        originGasService.reclaimGasDeposit(erc20DepId);
        vm.stopPrank();
        assertEq(feeToken.balanceOf(alice), 777);
    }

    function test_thirdPartyDeposits_isolatedByAsset_noCrossAssetBlockOrSponsorGrief()
        public
    {
        // Configure a real InterchainGasPaymaster that supports ONLY native ETH (not arbitrary ERC-20s)
        {
            InterchainGasPaymaster realIgp = new InterchainGasPaymaster();
            realIgp.initialize(owner, owner);
            StorageGasOracle gasOracle = new StorageGasOracle();
            gasOracle.setRemoteGasData(
                StorageGasOracle.RemoteGasDataConfig({
                    remoteDomain: REMOTE_DOMAIN,
                    tokenExchangeRate: 1e10,
                    gasPrice: 10
                })
            );
            InterchainGasPaymaster.TokenGasOracleConfig[]
                memory oracleCfgs = new InterchainGasPaymaster.TokenGasOracleConfig[](
                    1
                );
            oracleCfgs[0] = InterchainGasPaymaster.TokenGasOracleConfig({
                feeToken: address(0),
                remoteDomain: REMOTE_DOMAIN,
                gasOracle: gasOracle
            });
            vm.startPrank(owner);
            realIgp.setTokenGasOracles(oracleCfgs);
            originRouter.setHook(address(realIgp));
            vm.stopPrank();
        }

        string memory dstAddr = Strings.toHexString(address(remoteApp));
        bytes memory payload = abi.encode("cross-asset-third-party");
        uint256 nativeQuote = originRouter.quoteCallContract(
            REMOTE_CHAIN,
            dstAddr,
            payload,
            address(0)
        );

        ERC20Test otherToken = new ERC20Test("Other", "ALT", 0, 18);
        uint256 hugeTokenUnits = 1_000_000 ether;
        assertGt(hugeTokenUnits, nativeQuote);

        // 1. Third party deposits huge ERC-20 base units; later third party funds smaller wei quote
        otherToken.mintTo(bob, hugeTokenUnits * 2);
        vm.startPrank(bob);
        otherToken.approve(address(originGasService), hugeTokenUnits * 2);
        originGasService.payGasForContractCall(
            address(originApp),
            REMOTE_CHAIN,
            dstAddr,
            payload,
            address(otherToken),
            hugeTokenUnits,
            bob
        );
        uint256 bobTokenDepId = originGasService.nextDepositId();
        vm.stopPrank();

        vm.prank(alice);
        originGasService.payNativeGasForContractCall{value: nativeQuote}(
            address(originApp),
            REMOTE_CHAIN,
            dstAddr,
            payload,
            alice
        );

        // Even if another unsupported ERC-20 deposit arrives AFTER alice's native deposit, native still settles!
        {
            ERC20Test secondJunk = new ERC20Test("Junk2", "JUNK", 0, 18);
            secondJunk.mintTo(bob, hugeTokenUnits);
            vm.startPrank(bob);
            secondJunk.approve(address(originGasService), hugeTokenUnits);
            originGasService.payGasForContractCall(
                address(originApp),
                REMOTE_CHAIN,
                dstAddr,
                payload,
                address(secondJunk),
                hugeTokenUnits,
                bob
            );
            uint256 bobSecondJunkId = originGasService.nextDepositId();
            vm.stopPrank();

            originApp.sendCrossChain(REMOTE_CHAIN, dstAddr, payload, alice);

            // Bob can still reclaim both unconsumed ERC-20 deposits
            vm.startPrank(bob);
            originGasService.reclaimGasDeposit(bobTokenDepId);
            originGasService.reclaimGasDeposit(bobSecondJunkId);
            vm.stopPrank();
            assertEq(otherToken.balanceOf(bob), hugeTokenUnits * 2);
            assertEq(secondJunk.balanceOf(bob), hugeTokenUnits);
        }

        // 2. Unquotable third-party ERC-20 deposit cannot grief active native gas sponsoring
        bytes memory sponsoredPayload = abi.encode("sponsored-despite-junk");
        originGasService.depositSponsorGas{value: nativeQuote}();
        vm.prank(owner);
        originGasService.setGasSponsoringEnabled(true);

        vm.startPrank(bob);
        otherToken.approve(address(originGasService), hugeTokenUnits);
        originGasService.payGasForContractCall(
            address(originApp),
            REMOTE_CHAIN,
            dstAddr,
            sponsoredPayload,
            address(otherToken),
            hugeTokenUnits,
            bob
        );
        uint256 junkDepId = originGasService.nextDepositId();
        vm.stopPrank();

        originApp.sendCrossChain(
            REMOTE_CHAIN,
            dstAddr,
            sponsoredPayload,
            alice
        );
        assertEq(originGasService.sponsoredNativeBalance(), 0);

        vm.prank(bob);
        originGasService.reclaimGasDeposit(junkDepId);

        // 3. Reverse direction: underfunded native third-party deposit followed by funded ERC-20 deposit
        vm.prank(owner);
        originGasService.setGasSponsoringEnabled(false);
        MockERC20FeeHook tokenHook = new MockERC20FeeHook(feeToken, 100);
        vm.prank(owner);
        originRouter.setHook(address(tokenHook));

        bytes memory tokenPayload = abi.encode("erc20-third-party");
        uint256 tokenQuote = originRouter.quoteCallContract(
            REMOTE_CHAIN,
            dstAddr,
            tokenPayload,
            address(feeToken)
        );

        vm.prank(bob);
        originGasService.payNativeGasForContractCall{value: 1 wei}(
            address(originApp),
            REMOTE_CHAIN,
            dstAddr,
            tokenPayload,
            bob
        );

        feeToken.mintTo(alice, tokenQuote);
        vm.startPrank(alice);
        feeToken.approve(address(originGasService), tokenQuote);
        originGasService.payGasForContractCall(
            address(originApp),
            REMOTE_CHAIN,
            dstAddr,
            tokenPayload,
            address(feeToken),
            tokenQuote,
            alice
        );
        vm.stopPrank();

        originApp.sendCrossChain(REMOTE_CHAIN, dstAddr, tokenPayload, alice);
        assertEq(feeToken.balanceOf(address(tokenHook)), tokenQuote);
    }

    function test_computeCallKey_normalizesEvmRecipientCaseAndPreservesNonEvm()
        public
    {
        address target = address(remoteApp);
        string memory lowerAddr = AxelarMessage.formatEvmAddress(target);
        string memory upperAddr = _upperHexAddress(target);
        bytes memory payload = abi.encode("case-mismatch");

        assertEq(
            originGasService.computeCallKey(
                address(originApp),
                REMOTE_DOMAIN,
                lowerAddr,
                keccak256(payload)
            ),
            originGasService.computeCallKey(
                address(originApp),
                REMOTE_DOMAIN,
                upperAddr,
                keccak256(payload)
            )
        );

        uint256 quote = originRouter.quoteCallContract(
            REMOTE_CHAIN,
            upperAddr,
            payload,
            address(0)
        );

        // Pay gas using uppercase/mixed-case EVM recipient, dispatch using lowercase EVM recipient
        vm.prank(alice);
        originGasService.payNativeGasForContractCall{value: quote}(
            address(originApp),
            REMOTE_CHAIN,
            upperAddr,
            payload,
            alice
        );

        originApp.sendCrossChain(REMOTE_CHAIN, lowerAddr, payload, alice);
        assertEq(originRouter.outboundSequence(), 1);

        // Non-EVM destination strings remain case-sensitive
        vm.startPrank(owner);
        originRouter.enrollRemoteAxelarRouter(
            COSMOS_DOMAIN,
            COSMOS_CHAIN,
            bytes32(uint256(77))
        );
        originRouter.setNonEvmDestination(COSMOS_DOMAIN, true);
        vm.stopPrank();

        bytes32 nonEvmLower = originGasService.computeCallKey(
            alice,
            COSMOS_DOMAIN,
            "SolanaAddrabc",
            keccak256(payload)
        );
        bytes32 nonEvmUpper = originGasService.computeCallKey(
            alice,
            COSMOS_DOMAIN,
            "SolanaAddrABC",
            keccak256(payload)
        );
        assertTrue(nonEvmLower != nonEvmUpper);
    }

    function test_reentrancyGuard_blocksNestedCallbackTokenDeposits() public {
        ReentrantDepositToken callbackToken = new ReentrantDepositToken(
            originGasService
        );
        string memory dstAddr = Strings.toHexString(address(remoteApp));

        callbackToken.mintTo(alice, 1_000);
        callbackToken.mintTo(address(callbackToken), 1_000);

        // Nested payGasForContractCall during transferFrom reverts
        callbackToken.arm(REMOTE_CHAIN, dstAddr, false);
        vm.startPrank(alice);
        callbackToken.approve(address(originGasService), 1_000);
        vm.expectRevert(
            ReentrancyGuardTransient.ReentrancyGuardReentrantCall.selector
        );
        originGasService.payGasForContractCall(
            alice,
            REMOTE_CHAIN,
            dstAddr,
            "outer",
            address(callbackToken),
            500,
            alice
        );

        // Nested payGasForExpressCall during transferFrom also reverts
        callbackToken.arm(REMOTE_CHAIN, dstAddr, true);
        vm.expectRevert(
            ReentrancyGuardTransient.ReentrancyGuardReentrantCall.selector
        );
        originGasService.payGasForExpressCall(
            alice,
            REMOTE_CHAIN,
            dstAddr,
            "outer-express",
            address(callbackToken),
            500,
            alice
        );

        // Normal non-reentrant transfer succeeds with exact balance-delta measurement
        callbackToken.disarm();
        originGasService.payGasForContractCall(
            alice,
            REMOTE_CHAIN,
            dstAddr,
            "clean",
            address(callbackToken),
            500,
            alice
        );
        vm.stopPrank();

        GasDepositView memory dep = originGasService.getDeposit(1);
        assertEq(dep.amount, 500);
        assertEq(callbackToken.balanceOf(address(originGasService)), 500);
    }

    function test_feeOnTransferToken_revertsOnShortSettlementReceiptAndAllowsReclaim()
        public
    {
        TenPercentFeeToken feeCutToken = new TenPercentFeeToken();
        MockERC20FeeHook feeCutHook = new MockERC20FeeHook(feeCutToken, 10);
        vm.prank(owner);
        originRouter.setHook(address(feeCutHook));

        string memory dstAddr = Strings.toHexString(address(remoteApp));
        bytes memory payload = abi.encode("fee-cut-settlement");
        uint256 quote = originRouter.quoteCallContract(
            REMOTE_CHAIN,
            dstAddr,
            payload,
            address(feeCutToken)
        );
        assertEq(quote, 2_000_000);

        // Pre-fund router with stray tokens to prove settlement explicitly checks receipt delta
        feeCutToken.mintTo(address(originRouter), quote);

        // Deposit gross amount so net escrowed receipt >= quote
        uint256 grossDeposit = 3_000_000; // net received = 2_700_000 >= 2_000_000
        feeCutToken.mintTo(alice, grossDeposit);
        vm.startPrank(alice);
        feeCutToken.approve(address(originGasService), grossDeposit);
        originGasService.payGasForContractCall(
            alice,
            REMOTE_CHAIN,
            dstAddr,
            payload,
            address(feeCutToken),
            grossDeposit,
            alice
        );
        uint256 depId = originGasService.nextDepositId();

        // Settlement sends 2_000_000 -> router receives 1_800_000 -> reverts UnsupportedFeeOnTransferToken
        vm.expectRevert(
            abi.encodeWithSelector(
                IHyperlaneAxelarGasService
                    .UnsupportedFeeOnTransferToken
                    .selector,
                address(feeCutToken),
                quote,
                (quote * 9) / 10
            )
        );
        originRouter.callContract(REMOTE_CHAIN, dstAddr, payload);

        // Depositor can still reclaim unconsumed net deposit (2_700_000 minus 10% transfer cut = 2_430_000)
        uint256 aliceBeforeReclaim = feeCutToken.balanceOf(alice);
        originGasService.reclaimGasDeposit(depId);
        vm.stopPrank();
        assertEq(feeCutToken.balanceOf(alice) - aliceBeforeReclaim, 2_430_000);
        assertEq(feeCutToken.balanceOf(address(originGasService)), 0);
    }

    function test_domainManagement_nonEvmDestinations_and_errorGuards() public {
        uint32[] memory domains = new uint32[](1);
        domains[0] = COSMOS_DOMAIN;
        string[] memory chainNames = new string[](1);
        chainNames[0] = COSMOS_CHAIN;
        bytes32[] memory routers = new bytes32[](1);
        routers[0] = bytes32(uint256(999));

        vm.startPrank(owner);
        uint32[] memory badDomains = new uint32[](2);
        vm.expectRevert(IAxelarGatewayRouter.ArrayLengthMismatch.selector);
        originRouter.enrollRemoteAxelarRouters(badDomains, chainNames, routers);

        originRouter.enrollRemoteAxelarRouters(domains, chainNames, routers);
        assertEq(originRouter.chainNameToDomain("NEUTRON"), COSMOS_DOMAIN);
        assertEq(originRouter.domainToChainName(COSMOS_DOMAIN), COSMOS_CHAIN);

        // Duplicate chain name on another domain reverts
        vm.expectRevert(
            abi.encodeWithSelector(
                IAxelarGatewayRouter.ChainNameAlreadyBound.selector,
                REMOTE_DOMAIN
            )
        );
        originRouter.setChainName(COSMOS_DOMAIN, REMOTE_CHAIN);

        // Rebinding chain name on same domain updates cleanly and frees old name
        originRouter.setChainName(COSMOS_DOMAIN, "NeutronMainnet");
        assertEq(originRouter.chainNameToDomain("neutron"), 0);
        assertEq(
            originRouter.chainNameToDomain("neutronmainnet"),
            COSMOS_DOMAIN
        );

        // Non-EVM destination flag permits Bech32 destination string
        originRouter.setNonEvmDestination(COSMOS_DOMAIN, true);
        assertTrue(originRouter.nonEvmDestination(COSMOS_DOMAIN));

        // Update default gas limit, gas service, and per-domain gas
        originRouter.setDefaultGasLimit(300_000);
        assertEq(originRouter.defaultGasLimit(), 300_000);
        assertEq(originRouter.effectiveGasLimit(COSMOS_DOMAIN), 300_000);
        originRouter.setDestinationGas(COSMOS_DOMAIN, 450_000);
        assertEq(originRouter.destinationGas(COSMOS_DOMAIN), 450_000);
        assertEq(originRouter.effectiveGasLimit(COSMOS_DOMAIN), 450_000);
        originRouter.setGasService(address(originGasService));
        originGasService.setGatewayRouter(address(originRouter));
        vm.stopPrank();

        bytes memory payload = abi.encode("cosmos-msg");
        uint256 cosmosQuote = originRouter.quoteCallContract(
            "NeutronMainnet",
            "neutron1recipientxyz",
            payload,
            address(0)
        );
        vm.prank(alice);
        originApp.sendCrossChain{value: cosmosQuote}(
            "NeutronMainnet",
            "neutron1recipientxyz",
            payload,
            alice
        );

        // Unenroll cleans up bidirectional chain mappings
        vm.prank(owner);
        originRouter.unenrollRemoteRouter(COSMOS_DOMAIN);
        assertEq(originRouter.chainNameToDomain("NeutronMainnet"), 0);
        assertEq(
            bytes(originRouter.domainToChainName(COSMOS_DOMAIN)).length,
            0
        );

        // Unsupported token bridge calls revert explicitly, mint approvals return false
        vm.expectRevert(
            IAxelarGatewayRouter.UnsupportedAxelarTokenCall.selector
        );
        originRouter.callContractWithToken(
            REMOTE_CHAIN,
            Strings.toHexString(address(remoteApp)),
            payload,
            "USDC",
            100
        );

        vm.expectRevert(
            IAxelarGatewayRouter.UnsupportedAxelarTokenCall.selector
        );
        originRouter.sendToken(
            REMOTE_CHAIN,
            Strings.toHexString(address(remoteApp)),
            "USDC",
            100
        );

        assertFalse(
            originRouter.validateContractCallAndMint(
                keccak256("cmd"),
                ORIGIN_CHAIN,
                "0x00",
                keccak256(payload),
                "USDC",
                100
            )
        );
        assertFalse(
            originRouter.isContractCallAndMintApproved(
                keccak256("cmd"),
                ORIGIN_CHAIN,
                "0x00",
                address(this),
                keccak256(payload),
                "USDC",
                100
            )
        );
    }

    function test_validationRevertsAndEdgeBranches() public {
        string memory validAddr = Strings.toHexString(address(remoteApp));

        vm.startPrank(owner);
        vm.expectRevert(IAxelarGatewayRouter.EmptyChainName.selector);
        originRouter.enrollRemoteAxelarRouter(99, "", bytes32(uint256(1)));

        vm.expectRevert(IAxelarGatewayRouter.ZeroRemoteRouter.selector);
        originRouter.enrollRemoteAxelarRouter(99, "Optimism", bytes32(0));

        vm.expectRevert(IAxelarGatewayRouter.ZeroDefaultGasLimit.selector);
        originRouter.setDefaultGasLimit(0);

        vm.expectRevert(IAxelarGatewayRouter.ZeroGasService.selector);
        originRouter.setGasService(address(0));

        vm.expectRevert(
            IHyperlaneAxelarGasService.InvalidContractAddress.selector
        );
        originGasService.setGatewayRouter(address(0));

        vm.expectRevert(IHyperlaneAxelarGasService.ZeroRecipient.selector);
        originGasService.withdrawSponsorGas(address(0), 1);

        vm.expectRevert(
            abi.encodeWithSelector(
                IHyperlaneAxelarGasService.InsufficientSponsorBalance.selector,
                1,
                0
            )
        );
        originGasService.withdrawSponsorGas(owner, 1);
        vm.stopPrank();

        // Only gateway router can call settleDeposit
        vm.prank(alice);
        vm.expectRevert(IHyperlaneAxelarGasService.OnlyGatewayRouter.selector);
        originGasService.settleDeposit(keccak256("k"), 0, 0);

        // Mismatched expected deposit ID reverts DepositNotFound
        vm.prank(address(originRouter));
        vm.expectRevert(
            abi.encodeWithSelector(
                IHyperlaneAxelarGasService.DepositNotFound.selector,
                42
            )
        );
        originGasService.settleDeposit(keccak256("k"), 42, 0);

        // Direct ETH transfer to gasService receive()
        (bool sent, ) = payable(address(originGasService)).call{value: 1 wei}(
            ""
        );
        assertTrue(sent);
        (bool sentRouter, ) = payable(address(originRouter)).call{value: 1 wei}(
            ""
        );
        assertTrue(sentRouter);

        // Gas service parameter guards
        vm.expectRevert(IHyperlaneAxelarGasService.ZeroSender.selector);
        originGasService.payNativeGasForContractCall{value: 1}(
            address(0),
            REMOTE_CHAIN,
            validAddr,
            "",
            alice
        );

        vm.expectRevert(IHyperlaneAxelarGasService.ZeroRefundAddress.selector);
        originGasService.payNativeGasForContractCall{value: 1}(
            alice,
            REMOTE_CHAIN,
            validAddr,
            "",
            address(0)
        );

        vm.expectRevert(IHyperlaneAxelarGasService.ZeroGasPayment.selector);
        originGasService.payNativeGasForContractCall(
            alice,
            REMOTE_CHAIN,
            validAddr,
            "",
            alice
        );

        vm.expectRevert(IHyperlaneAxelarGasService.ZeroGasToken.selector);
        originGasService.payGasForContractCall(
            alice,
            REMOTE_CHAIN,
            validAddr,
            "",
            address(0),
            10,
            alice
        );

        vm.expectRevert(IHyperlaneAxelarGasService.ZeroGasPayment.selector);
        originGasService.payGasForContractCall(
            alice,
            REMOTE_CHAIN,
            validAddr,
            "",
            address(feeToken),
            0,
            alice
        );

        vm.expectRevert(IAxelarGatewayRouter.UnknownDestinationChain.selector);
        originGasService.payNativeGasForContractCall{value: 1}(
            alice,
            "MissingChain",
            validAddr,
            "",
            alice
        );

        vm.expectRevert(IAxelarGatewayRouter.UnknownDestinationChain.selector);
        originRouter.callContract("MissingChain", validAddr, "");

        // Address parsing guards
        vm.expectRevert(
            abi.encodeWithSelector(
                AxelarMessage.InvalidAddressLength.selector,
                4
            )
        );
        originRouter.callContract(REMOTE_CHAIN, "0x12", "");

        vm.expectRevert(AxelarMessage.InvalidHexPrefix.selector);
        originRouter.callContract(
            REMOTE_CHAIN,
            "111111111111111111111111111111111111111111",
            ""
        );

        vm.expectRevert(
            abi.encodeWithSelector(
                AxelarMessage.InvalidHexCharacter.selector,
                bytes1("g")
            )
        );
        originRouter.callContract(
            REMOTE_CHAIN,
            "0xgggg111111111111111111111111111111111111",
            ""
        );

        vm.expectRevert(AxelarMessage.ZeroEvmAddress.selector);
        originRouter.callContract(
            REMOTE_CHAIN,
            Strings.toHexString(address(0)),
            ""
        );

        // Destination contract must have code
        address eoaTarget = makeAddr("eoaTarget");
        bytes memory eoaBody = _buildOriginBody(
            1,
            address(originApp),
            Strings.toHexString(eoaTarget),
            "hi"
        );
        vm.prank(address(remoteMailbox));
        vm.expectRevert(
            abi.encodeWithSelector(
                IAxelarGatewayRouter.InvalidDestinationContract.selector,
                eoaTarget
            )
        );
        remoteRouter.handle(
            ORIGIN_DOMAIN,
            address(originRouter).addressToBytes32(),
            eoaBody
        );

        // Claiming with zero refund balance reverts
        vm.prank(alice);
        vm.expectRevert(IHyperlaneAxelarGasService.NoClaimableRefund.selector);
        originGasService.claimNativeRefund(payable(alice));

        // Unknown deposit ID reverts
        vm.expectRevert(
            abi.encodeWithSelector(
                IHyperlaneAxelarGasService.DepositNotFound.selector,
                999
            )
        );
        originGasService.reclaimGasDeposit(999);

        // External computeCallKey & uninitialized router ZeroGasService guard
        bytes32 ck = originGasService.computeCallKey(
            alice,
            REMOTE_DOMAIN,
            validAddr,
            keccak256("x")
        );
        assertTrue(ck != bytes32(0));

        AxelarGatewayRouter uninitRouter = new AxelarGatewayRouter(
            address(originMailbox)
        );
        uninitRouter.enrollRemoteAxelarRouter(
            REMOTE_DOMAIN,
            REMOTE_CHAIN,
            address(remoteRouter).addressToBytes32()
        );
        vm.expectRevert(IAxelarGatewayRouter.ZeroGasService.selector);
        uninitRouter.callContract(REMOTE_CHAIN, validAddr, "hi");

        // Zero sponsor deposit reverts
        vm.expectRevert(IHyperlaneAxelarGasService.ZeroGasPayment.selector);
        originGasService.depositSponsorGas();
    }

    function test_messageAndTokenEdgeBranches() public {
        string memory validAddr = Strings.toHexString(address(remoteApp));

        // Short message (< 128 bytes) reverts InvalidEncodedMessage
        vm.prank(address(remoteMailbox));
        vm.expectRevert(AxelarMessage.InvalidEncodedMessage.selector);
        remoteRouter.handle(
            ORIGIN_DOMAIN,
            address(originRouter).addressToBytes32(),
            hex"1234"
        );

        // Origin domain enrolled via raw Router without chain name reverts UnknownOriginDomain
        uint32 unmappedDomain = 8888;
        vm.prank(owner);
        remoteRouter.enrollRemoteRouter(unmappedDomain, bytes32(uint256(7)));
        vm.prank(address(remoteMailbox));
        vm.expectRevert(
            abi.encodeWithSelector(
                IAxelarGatewayRouter.UnknownOriginDomain.selector,
                unmappedDomain
            )
        );
        remoteRouter.handle(
            unmappedDomain,
            bytes32(uint256(7)),
            _buildOriginBody(1, alice, validAddr, "hi")
        );

        // Non-EVM empty destination address reverts EmptyDestinationAddress
        vm.startPrank(owner);
        originRouter.enrollRemoteAxelarRouter(
            COSMOS_DOMAIN,
            COSMOS_CHAIN,
            bytes32(uint256(55))
        );
        originRouter.setNonEvmDestination(COSMOS_DOMAIN, true);
        vm.stopPrank();

        vm.expectRevert(IAxelarGatewayRouter.EmptyDestinationAddress.selector);
        originRouter.callContract(COSMOS_CHAIN, "", "hi");

        // Zero net received fee-on-transfer token reverts ZeroGasPayment
        ZeroNetTransferToken zeroToken = new ZeroNetTransferToken();
        vm.expectRevert(IHyperlaneAxelarGasService.ZeroGasPayment.selector);
        originGasService.payGasForContractCall(
            alice,
            REMOTE_CHAIN,
            validAddr,
            "hi",
            address(zeroToken),
            100,
            alice
        );

        // Reclaimed self-deposit in FIFO queue is skipped seamlessly when followed by valid deposit
        uint256 validQuote = originRouter.quoteCallContract(
            REMOTE_CHAIN,
            validAddr,
            "skip-reclaimed",
            address(0)
        );
        vm.startPrank(alice);
        originGasService.payNativeGasForContractCall{value: validQuote}(
            alice,
            REMOTE_CHAIN,
            validAddr,
            "skip-reclaimed",
            alice
        );
        uint256 skippedId = originGasService.nextDepositId();
        originGasService.reclaimGasDeposit(skippedId);
        originGasService.payNativeGasForContractCall{value: validQuote}(
            alice,
            REMOTE_CHAIN,
            validAddr,
            "skip-reclaimed",
            alice
        );
        originRouter.callContract(REMOTE_CHAIN, validAddr, "skip-reclaimed");
        vm.stopPrank();

        // Underfunded self ERC20 token deposit reverts InsufficientGasPayment during callContract
        MockERC20FeeHook tokenHook = new MockERC20FeeHook(feeToken, 100);
        vm.prank(owner);
        originRouter.setHook(address(tokenHook));
        uint256 requiredTokens = originRouter.quoteCallContract(
            REMOTE_CHAIN,
            validAddr,
            "short",
            address(feeToken)
        );
        feeToken.mintTo(alice, 10);
        vm.startPrank(alice);
        feeToken.approve(address(originGasService), 10);
        originGasService.payGasForContractCall(
            alice,
            REMOTE_CHAIN,
            validAddr,
            "short",
            address(feeToken),
            10,
            alice
        );
        vm.expectRevert(
            abi.encodeWithSelector(
                IHyperlaneAxelarGasService.InsufficientGasPayment.selector,
                requiredTokens,
                10
            )
        );
        originRouter.callContract(REMOTE_CHAIN, validAddr, "short");
        vm.stopPrank();
    }

    function testFuzz_nativeCallContractAndRefund(
        uint32 _gasLimit,
        uint64 _extraTip,
        bytes calldata _payload
    ) public {
        uint256 gasLimit = bound(uint256(_gasLimit), 50_000, 2_000_000);
        uint256 extraTip = bound(uint256(_extraTip), 0, 1 ether);

        vm.prank(owner);
        originRouter.setDestinationGas(REMOTE_DOMAIN, gasLimit);

        string memory dstAddr = Strings.toHexString(address(remoteApp));
        uint256 quote = originRouter.quoteCallContract(
            REMOTE_CHAIN,
            dstAddr,
            _payload,
            address(0)
        );
        vm.deal(alice, quote + extraTip + 1 ether);

        uint256 aliceBefore = alice.balance;
        uint256 igpBefore = address(originIgp).balance;

        vm.recordLogs();
        vm.prank(alice);
        originApp.sendCrossChain{value: quote + extraTip}(
            REMOTE_CHAIN,
            dstAddr,
            _payload,
            alice
        );
        bytes memory dispatchedMsg = _extractDispatchedMessage(
            vm.getRecordedLogs(),
            address(originMailbox)
        );

        assertEq(address(originIgp).balance - igpBefore, quote);
        assertEq(aliceBefore - alice.balance, quote);

        remoteMailbox.process("", dispatchedMsg);

        assertEq(remoteApp.lastPayload(), _payload);
    }

    function testFuzz_mixedCaseAddressParsing(
        uint160 _rawAddr,
        uint256 _caseMask
    ) public pure {
        vm.assume(_rawAddr != 0);
        address target = address(_rawAddr);
        bytes memory canonical = bytes(AxelarMessage.formatEvmAddress(target));
        if ((_caseMask & 1) != 0) {
            canonical[1] = "X";
        }
        for (uint256 i = 2; i < 42; i += 1) {
            uint8 ch = uint8(canonical[i]);
            if (ch >= 0x61 && ch <= 0x66 && ((_caseMask >> i) & 1) != 0) {
                canonical[i] = bytes1(ch - 32);
            }
        }
        address parsed = AxelarMessage.parseNonZeroEvmAddress(
            string(canonical)
        );
        assertEq(parsed, target);
    }

    function testFuzz_repeatedIdenticalPayloadsProduceDistinctCommandIds(
        bytes calldata _payload,
        uint8 _rawCount
    ) public {
        uint256 count = bound(uint256(_rawCount), 1, 10);
        string memory dstAddr = Strings.toHexString(address(remoteApp));
        uint256 quote = originRouter.quoteCallContract(
            REMOTE_CHAIN,
            dstAddr,
            _payload,
            address(0)
        );

        for (uint256 i = 1; i <= count; i += 1) {
            vm.recordLogs();
            vm.prank(alice);
            originApp.sendCrossChain{value: quote}(
                REMOTE_CHAIN,
                dstAddr,
                _payload,
                alice
            );
            bytes memory dispatchedMsg = _extractDispatchedMessage(
                vm.getRecordedLogs(),
                address(originMailbox)
            );
            remoteMailbox.process("", dispatchedMsg);
        }

        assertEq(remoteApp.executionCount(), count);
    }

    function test_permissiveFallbackGatewayOnlyRecipient_optInAndGuards()
        public
    {
        PermissiveFallbackGatewayOnlyRecipient permissiveApp = new PermissiveFallbackGatewayOnlyRecipient(
                address(remoteRouter)
            );
        string memory dstAddr = Strings.toHexString(address(permissiveApp));
        bytes memory payload = abi.encode("permissive-fallback");
        bytes memory body = _buildOriginBody(
            1,
            address(originApp),
            dstAddr,
            payload
        );
        bytes32 cmdId = remoteRouter.computeCommandId(
            ORIGIN_DOMAIN,
            address(originRouter).addressToBytes32(),
            1,
            keccak256(payload)
        );

        // Default: permissive fallback is rejected and execute state is rolled back
        assertFalse(
            remoteRouter.gatewayOnlyFallbackAllowed(address(permissiveApp))
        );
        vm.prank(address(remoteMailbox));
        vm.expectRevert(
            abi.encodeWithSelector(
                IAxelarGatewayRouter.InvalidDestinationContract.selector,
                address(permissiveApp)
            )
        );
        remoteRouter.handle(
            ORIGIN_DOMAIN,
            address(originRouter).addressToBytes32(),
            body
        );
        assertFalse(remoteRouter.isCommandExecuted(cmdId));
        assertEq(permissiveApp.recordedCommandId(), bytes32(0));

        // Zero address cannot be allowlisted
        vm.prank(owner);
        vm.expectRevert(
            abi.encodeWithSelector(
                IAxelarGatewayRouter.InvalidDestinationContract.selector,
                address(0)
            )
        );
        remoteRouter.setGatewayOnlyFallbackAllowed(address(0), true);

        // Explicit owner opt-in permits delivery for matching gateway() receiver
        vm.expectEmit(true, false, false, true, address(remoteRouter));
        emit IAxelarGatewayRouter.GatewayOnlyFallbackAllowedUpdated(
            address(permissiveApp),
            true
        );
        vm.prank(owner);
        remoteRouter.setGatewayOnlyFallbackAllowed(
            address(permissiveApp),
            true
        );
        assertTrue(
            remoteRouter.gatewayOnlyFallbackAllowed(address(permissiveApp))
        );

        _deliverOriginToRemote(body);
        assertTrue(remoteRouter.isCommandExecuted(cmdId));
        assertEq(permissiveApp.recordedCommandId(), cmdId);
        assertEq(permissiveApp.recordedPayload(), payload);

        // Fallback-only target without matching gateway() still reverts even if opted in
        FallbackOnlyTarget bareFallback = new FallbackOnlyTarget();
        vm.prank(owner);
        remoteRouter.setGatewayOnlyFallbackAllowed(address(bareFallback), true);

        bytes memory bareBody = _buildOriginBody(
            2,
            address(originApp),
            Strings.toHexString(address(bareFallback)),
            payload
        );
        vm.prank(address(remoteMailbox));
        vm.expectRevert(
            abi.encodeWithSelector(
                IAxelarGatewayRouter.InvalidDestinationContract.selector,
                address(bareFallback)
            )
        );
        remoteRouter.handle(
            ORIGIN_DOMAIN,
            address(originRouter).addressToBytes32(),
            bareBody
        );
    }

    function test_tokenAccounting_excessRefundTax_senderSurcharge_and_collectorTax()
        public
    {
        string memory dstAddr = Strings.toHexString(address(remoteApp));

        // 1. Excess refund short receipt reverts so deposit remains reclaimable
        {
            TenPercentFeeToken feeCutToken = new TenPercentFeeToken();
            FixedUnitERC20FeeHook nineUnitHook = new FixedUnitERC20FeeHook(
                feeCutToken,
                9
            );
            vm.prank(owner);
            originRouter.setHook(address(nineUnitHook));

            bytes memory payload = abi.encode("excess-refund-tax");
            feeCutToken.mintTo(alice, 100);
            vm.startPrank(alice);
            feeCutToken.approve(address(originGasService), 100);
            originGasService.payGasForContractCall(
                alice,
                REMOTE_CHAIN,
                dstAddr,
                payload,
                address(feeCutToken),
                100, // net escrowed = 90; fee = 9 (0 tax); excess = 81 (8 tax -> 73 received)
                alice
            );
            uint256 depId = originGasService.nextDepositId();

            vm.expectRevert(
                abi.encodeWithSelector(
                    IHyperlaneAxelarGasService
                        .UnsupportedFeeOnTransferToken
                        .selector,
                    address(feeCutToken),
                    81,
                    73
                )
            );
            originRouter.callContract(REMOTE_CHAIN, dstAddr, payload);
            assertFalse(originGasService.getDeposit(depId).consumed);

            uint256 beforeReclaim = feeCutToken.balanceOf(alice);
            originGasService.reclaimGasDeposit(depId);
            vm.stopPrank();
            assertEq(feeCutToken.balanceOf(alice) - beforeReclaim, 81);
        }

        // 2. Sender-surcharge token rejected on settlement, excess refund, and reclaim
        {
            SenderSurchargeToken surchargeToken = new SenderSurchargeToken();
            FixedUnitERC20FeeHook hundredHook = new FixedUnitERC20FeeHook(
                surchargeToken,
                100
            );
            vm.prank(owner);
            originRouter.setHook(address(hundredHook));

            bytes memory p1 = abi.encode("surcharge-p1");
            bytes memory p2 = abi.encode("surcharge-p2");
            surchargeToken.mintTo(alice, 150);
            surchargeToken.mintTo(bob, 100);

            vm.startPrank(alice);
            surchargeToken.approve(address(originGasService), 150);
            originGasService.payGasForContractCall(
                alice,
                REMOTE_CHAIN,
                dstAddr,
                p1,
                address(surchargeToken),
                150,
                alice
            );
            uint256 aliceDep = originGasService.nextDepositId();
            vm.stopPrank();

            vm.startPrank(bob);
            surchargeToken.approve(address(originGasService), 100);
            originGasService.payGasForContractCall(
                bob,
                REMOTE_CHAIN,
                dstAddr,
                p2,
                address(surchargeToken),
                100,
                bob
            );
            uint256 bobDep = originGasService.nextDepositId();
            vm.stopPrank();

            // Enable 10% sender surcharge: sending 100 debits 110 from escrow
            surchargeToken.setSurchargeBps(1_000);

            vm.prank(alice);
            vm.expectRevert(
                abi.encodeWithSelector(
                    IHyperlaneAxelarGasService.ExcessiveTokenDebit.selector,
                    address(surchargeToken),
                    100,
                    110
                )
            );
            originRouter.callContract(REMOTE_CHAIN, dstAddr, p1);

            // Reclaiming 150 while surcharge is active would debit 165 -> rejected
            vm.prank(alice);
            vm.expectRevert(
                abi.encodeWithSelector(
                    IHyperlaneAxelarGasService.ExcessiveTokenDebit.selector,
                    address(surchargeToken),
                    150,
                    165
                )
            );
            originGasService.reclaimGasDeposit(aliceDep);

            // Fee = 5 rounds surcharge to 0, but excess = 145 burns 14 extra (debits 159) -> rejected
            FixedUnitERC20FeeHook fiveHook = new FixedUnitERC20FeeHook(
                surchargeToken,
                5
            );
            vm.prank(owner);
            originRouter.setHook(address(fiveHook));

            vm.prank(alice);
            vm.expectRevert(
                abi.encodeWithSelector(
                    IHyperlaneAxelarGasService.ExcessiveTokenDebit.selector,
                    address(surchargeToken),
                    145,
                    159
                )
            );
            originRouter.callContract(REMOTE_CHAIN, dstAddr, p1);

            // Once surcharge is disabled, both depositors reclaim their exact balances intact
            surchargeToken.setSurchargeBps(0);
            vm.prank(alice);
            originGasService.reclaimGasDeposit(aliceDep);
            vm.prank(bob);
            originGasService.reclaimGasDeposit(bobDep);
            assertEq(surchargeToken.balanceOf(alice), 150);
            assertEq(surchargeToken.balanceOf(bob), 100);
        }

        // 3. Collector short receipt (router debited in full, collector taxed) reverts
        {
            address predictedHook = vm.computeCreateAddress(
                address(this),
                vm.getNonce(address(this)) + 1
            );
            SelectiveCollectorTaxToken collectorTaxToken = new SelectiveCollectorTaxToken(
                    predictedHook
                );
            FixedUnitERC20FeeHook taxedHook = new FixedUnitERC20FeeHook(
                collectorTaxToken,
                100
            );
            assertEq(address(taxedHook), predictedHook);

            vm.prank(owner);
            originRouter.setHook(address(taxedHook));

            bytes memory p3 = abi.encode("collector-tax");
            collectorTaxToken.mintTo(alice, 100);
            vm.startPrank(alice);
            collectorTaxToken.approve(address(originGasService), 100);
            originGasService.payGasForContractCall(
                alice,
                REMOTE_CHAIN,
                dstAddr,
                p3,
                address(collectorTaxToken),
                100,
                alice
            );
            vm.expectRevert(
                abi.encodeWithSelector(
                    IHyperlaneAxelarGasService
                        .UnsupportedFeeOnTransferToken
                        .selector,
                    address(collectorTaxToken),
                    100,
                    90
                )
            );
            originRouter.callContract(REMOTE_CHAIN, dstAddr, p3);
            vm.stopPrank();
        }
    }

    function test_thirdPartyTokenLiveSet_reclaimFreesSlots_and_fullSetRevertsBeforePull()
        public
    {
        MockERC20FeeHook tokenHook = new MockERC20FeeHook(feeToken, 100);
        vm.prank(owner);
        originRouter.setHook(address(tokenHook));

        string memory dstAddr = Strings.toHexString(address(remoteApp));
        bytes memory payload = abi.encode("live-token-set");
        uint256 quote = originRouter.quoteCallContract(
            REMOTE_CHAIN,
            dstAddr,
            payload,
            address(feeToken)
        );
        address charlie = makeAddr("charlie");

        // Initial third-party deposit in feeToken by alice, superseded by charlie; alice reclaims old deposit
        feeToken.mintTo(alice, quote);
        vm.startPrank(alice);
        feeToken.approve(address(originGasService), quote);
        originGasService.payGasForContractCall(
            address(originApp),
            REMOTE_CHAIN,
            dstAddr,
            payload,
            address(feeToken),
            quote,
            alice
        );
        uint256 supersededId = originGasService.nextDepositId();
        vm.stopPrank();

        feeToken.mintTo(charlie, quote + 500);
        vm.startPrank(charlie);
        feeToken.approve(address(originGasService), quote + 500);
        originGasService.payGasForContractCall(
            address(originApp),
            REMOTE_CHAIN,
            dstAddr,
            payload,
            address(feeToken),
            quote + 500,
            charlie
        );
        uint256 liveFeeDepId = originGasService.nextDepositId();
        vm.stopPrank();

        // Reclaiming superseded deposit must NOT evict Charlie's live slot for feeToken
        vm.prank(alice);
        originGasService.reclaimGasDeposit(supersededId);
        bytes32 callKey = originGasService.computeCallKey(
            address(originApp),
            REMOTE_DOMAIN,
            dstAddr,
            keccak256(payload)
        );
        (uint256 peekedId, , , ) = originGasService.peekDeposit(callKey);
        assertEq(peekedId, liveFeeDepId);

        // Fill remaining 15 live slots (total = 16 live distinct tokens)
        uint256[] memory junkIds = new uint256[](15);
        for (uint256 i = 0; i < 15; i += 1) {
            ERC20Test junk = new ERC20Test("Junk", "JNK", 0, 18);
            junk.mintTo(bob, 1_000);
            vm.startPrank(bob);
            junk.approve(address(originGasService), 1_000);
            originGasService.payGasForContractCall(
                address(originApp),
                REMOTE_CHAIN,
                dstAddr,
                payload,
                address(junk),
                1_000,
                bob
            );
            junkIds[i] = originGasService.nextDepositId();
            vm.stopPrank();
        }

        // 17th distinct live token slot reverts BEFORE pulling payment (leave unapproved so premature transferFrom would fail differently)
        {
            ERC20Test overflowToken = new ERC20Test("Overflow", "OVF", 0, 18);
            overflowToken.mintTo(bob, 1_000);
            vm.startPrank(bob);
            assertEq(
                overflowToken.allowance(bob, address(originGasService)),
                0
            );
            vm.expectRevert(
                abi.encodeWithSelector(
                    IHyperlaneAxelarGasService
                        .MaxThirdPartyTokensReached
                        .selector,
                    16
                )
            );
            originGasService.payGasForContractCall(
                address(originApp),
                REMOTE_CHAIN,
                dstAddr,
                payload,
                address(overflowToken),
                1_000,
                bob
            );
            assertEq(overflowToken.balanceOf(bob), 1_000);

            // Free one slot, approve the same overflowToken, and confirm deposit now succeeds
            originGasService.reclaimGasDeposit(junkIds[0]);
            overflowToken.approve(address(originGasService), 1_000);
            originGasService.payGasForContractCall(
                address(originApp),
                REMOTE_CHAIN,
                dstAddr,
                payload,
                address(overflowToken),
                1_000,
                bob
            );
            uint256 overflowDepId = originGasService.nextDepositId();
            assertEq(overflowToken.balanceOf(bob), 0);

            // Reclaim overflowToken + remaining 14 junk tokens
            originGasService.reclaimGasDeposit(overflowDepId);
            assertEq(overflowToken.balanceOf(bob), 1_000);
        }
        vm.startPrank(bob);
        for (uint256 i = 1; i < 15; i += 1) {
            originGasService.reclaimGasDeposit(junkIds[i]);
        }
        for (uint256 i = 0; i < 10; i += 1) {
            ERC20Test churn = new ERC20Test("Churn", "CHR", 0, 18);
            churn.mintTo(bob, 1_000);
            churn.approve(address(originGasService), 1_000);
            originGasService.payGasForContractCall(
                address(originApp),
                REMOTE_CHAIN,
                dstAddr,
                payload,
                address(churn),
                1_000,
                bob
            );
            originGasService.reclaimGasDeposit(
                originGasService.nextDepositId()
            );
        }
        vm.stopPrank();

        // Charlie's initial live feeToken deposit remains visible and funds dispatch cleanly
        originApp.sendCrossChain(REMOTE_CHAIN, dstAddr, payload, charlie);
        assertEq(feeToken.balanceOf(address(tokenHook)), quote);
        assertEq(feeToken.balanceOf(charlie), 500);
    }

    function test_zeroFeeNative_signedRouterQuote_and_malformedAggregationHook()
        public
    {
        string memory dstAddr = Strings.toHexString(address(remoteApp));

        // 1 & 2. Configure real InterchainGasPaymaster for zero-fee native + signed router quote tests
        InterchainGasPaymaster realIgp = new InterchainGasPaymaster();
        realIgp.initialize(owner, owner);
        StorageGasOracle gasOracle = new StorageGasOracle();
        InterchainGasPaymaster.TokenGasOracleConfig[]
            memory oracleCfgs = new InterchainGasPaymaster.TokenGasOracleConfig[](
                1
            );
        oracleCfgs[0] = InterchainGasPaymaster.TokenGasOracleConfig({
            feeToken: address(0),
            remoteDomain: REMOTE_DOMAIN,
            gasOracle: gasOracle
        });
        vm.startPrank(owner);
        realIgp.setTokenGasOracles(oracleCfgs);
        originRouter.setHook(address(realIgp));
        vm.stopPrank();

        // 1. Zero-fee native call succeeds with 0 sponsor balance even if unsupported token deposit exists
        {
            gasOracle.setRemoteGasData(
                StorageGasOracle.RemoteGasDataConfig({
                    remoteDomain: REMOTE_DOMAIN,
                    tokenExchangeRate: 1e10,
                    gasPrice: 0
                })
            );
            bytes memory zeroPayload = abi.encode("zero-fee-native");
            assertEq(
                originRouter.quoteCallContract(
                    REMOTE_CHAIN,
                    dstAddr,
                    zeroPayload,
                    address(0)
                ),
                0
            );

            feeToken.mintTo(bob, 1_000);
            vm.startPrank(bob);
            feeToken.approve(address(originGasService), 1_000);
            originGasService.payGasForContractCall(
                address(originApp),
                REMOTE_CHAIN,
                dstAddr,
                zeroPayload,
                address(feeToken),
                1_000,
                bob
            );
            uint256 junkId = originGasService.nextDepositId();
            vm.stopPrank();

            vm.recordLogs();
            originApp.sendCrossChain(REMOTE_CHAIN, dstAddr, zeroPayload, alice);
            bytes memory zeroDispatched = _extractDispatchedMessage(
                vm.getRecordedLogs(),
                address(originMailbox)
            );
            assertGt(zeroDispatched.length, 0);

            vm.prank(bob);
            originGasService.reclaimGasDeposit(junkId);
            assertEq(feeToken.balanceOf(bob), 1_000);
        }

        // 1b. Router-only signed zero-fee quote (with positive fallback oracle price) dispatches with 0 sponsor/native funds
        {
            gasOracle.setRemoteGasData(
                StorageGasOracle.RemoteGasDataConfig({
                    remoteDomain: REMOTE_DOMAIN,
                    tokenExchangeRate: 1e10,
                    gasPrice: 20
                })
            );
            _submitRouterSignedQuoteAt(realIgp, 0, 500, 900);

            bytes memory routerZeroPayload = abi.encode(
                "router-only-zero-quote"
            );
            assertEq(
                originRouter.quoteCallContract(
                    REMOTE_CHAIN,
                    dstAddr,
                    routerZeroPayload,
                    address(0)
                ),
                0
            );
            // Non-router callers (such as originGasService) still see positive oracle price 4_000_000
            assertEq(
                realIgp.quoteGasPayment(REMOTE_DOMAIN, 200_000),
                4_000_000
            );

            feeToken.mintTo(bob, 1_000);
            vm.startPrank(bob);
            feeToken.approve(address(originGasService), 1_000);
            originGasService.payGasForContractCall(
                address(originApp),
                REMOTE_CHAIN,
                dstAddr,
                routerZeroPayload,
                address(feeToken),
                1_000,
                bob
            );
            uint256 routerZeroJunkId = originGasService.nextDepositId();
            vm.stopPrank();

            vm.recordLogs();
            originApp.sendCrossChain(
                REMOTE_CHAIN,
                dstAddr,
                routerZeroPayload,
                alice
            );
            bytes memory routerZeroDispatched = _extractDispatchedMessage(
                vm.getRecordedLogs(),
                address(originMailbox)
            );
            assertGt(routerZeroDispatched.length, 0);

            vm.prank(bob);
            originGasService.reclaimGasDeposit(routerZeroJunkId);
            assertEq(feeToken.balanceOf(bob), 2_000);
        }

        // 2. Signed EIP-712 quote scoped to originRouter is honored during third-party selection
        {
            // Fallback on-chain oracle charges gasPrice = 20 -> 4_000_000 wei for non-router senders
            gasOracle.setRemoteGasData(
                StorageGasOracle.RemoteGasDataConfig({
                    remoteDomain: REMOTE_DOMAIN,
                    tokenExchangeRate: 1e10,
                    gasPrice: 20
                })
            );

            _submitRouterSignedQuoteAt(realIgp, 10, 1_000, 2_000);

            bytes memory signedPayload = abi.encode("router-signed-quote");
            uint256 routerQuote = originRouter.quoteCallContract(
                REMOTE_CHAIN,
                dstAddr,
                signedPayload,
                address(0)
            );
            assertEq(routerQuote, 2_000_000);
            // Non-router callers still see the fallback oracle price of 4_000_000
            assertEq(
                realIgp.quoteGasPayment(REMOTE_DOMAIN, 200_000),
                4_000_000
            );

            vm.prank(alice);
            originGasService.payNativeGasForContractCall{value: routerQuote}(
                address(originApp),
                REMOTE_CHAIN,
                dstAddr,
                signedPayload,
                alice
            );
            uint256 aliceSignedDepId = originGasService.nextDepositId();

            // Newer unsupported token deposit must NOT override Alice's router-funded native deposit
            feeToken.mintTo(bob, 10_000_000);
            vm.startPrank(bob);
            feeToken.approve(address(originGasService), 10_000_000);
            originGasService.payGasForContractCall(
                address(originApp),
                REMOTE_CHAIN,
                dstAddr,
                signedPayload,
                address(feeToken),
                10_000_000,
                bob
            );
            uint256 bobJunkId = originGasService.nextDepositId();
            vm.stopPrank();

            uint256 igpBalBefore = address(realIgp).balance;
            uint256 aliceBalBefore = alice.balance;
            vm.recordLogs();
            originApp.sendCrossChain(
                REMOTE_CHAIN,
                dstAddr,
                signedPayload,
                alice
            );
            bytes memory signedDispatched = _extractDispatchedMessage(
                vm.getRecordedLogs(),
                address(originMailbox)
            );
            assertGt(signedDispatched.length, 0);
            assertEq(address(realIgp).balance - igpBalBefore, routerQuote);
            assertTrue(originGasService.getDeposit(aliceSignedDepId).consumed);
            assertEq(alice.balance, aliceBalBefore);

            vm.prank(bob);
            originGasService.reclaimGasDeposit(bobJunkId);
        }

        // 3. Malformed aggregation hook responses fail collector resolution gracefully without reverting selection
        {
            MalformedAggregationHook badAgg = new MalformedAggregationHook();
            vm.prank(owner);
            originRouter.setHook(address(badAgg));

            bytes[3] memory malformedResponses = [
                bytes(hex"1234"),
                abi.encode(uint256(32), uint256(4)),
                abi.encodePacked(uint256(32), uint256(1), type(uint256).max)
            ];

            for (uint256 i = 0; i < malformedResponses.length; i += 1) {
                badAgg.setRawHooksResponse(malformedResponses[i]);
                bytes memory malPayload = abi.encode("malformed-agg", i);

                vm.expectRevert(
                    abi.encodeWithSelector(
                        IAxelarGatewayRouter.UnsupportedFeeTokenHook.selector,
                        address(badAgg)
                    )
                );
                originRouter.quoteCallContract(
                    REMOTE_CHAIN,
                    dstAddr,
                    malPayload,
                    address(feeToken)
                );

                feeToken.mintTo(bob, 1_000);
                vm.startPrank(bob);
                feeToken.approve(address(originGasService), 1_000);
                originGasService.payGasForContractCall(
                    address(originApp),
                    REMOTE_CHAIN,
                    dstAddr,
                    malPayload,
                    address(feeToken),
                    1_000,
                    bob
                );
                uint256 depId = originGasService.nextDepositId();
                vm.stopPrank();

                // Selection safely ignores malformed token-collector tree and dispatches natively
                vm.recordLogs();
                originApp.sendCrossChain(
                    REMOTE_CHAIN,
                    dstAddr,
                    malPayload,
                    alice
                );
                bytes memory malDispatched = _extractDispatchedMessage(
                    vm.getRecordedLogs(),
                    address(originMailbox)
                );
                assertGt(malDispatched.length, 0);

                vm.prank(bob);
                originGasService.reclaimGasDeposit(depId);
            }
        }
    }

    function _submitRouterSignedQuoteAt(
        InterchainGasPaymaster _igp,
        uint128 _gasPrice,
        uint48 _issuedAt,
        uint48 _expiry
    ) internal {
        uint256 signerKey = 0xA11CE;
        vm.prank(owner);
        _igp.addQuoteSigner(vm.addr(signerKey));

        vm.warp(_issuedAt);
        SignedQuote memory sq = SignedQuote({
            context: abi.encodePacked(
                address(0),
                REMOTE_DOMAIN,
                address(originRouter)
            ),
            data: abi.encodePacked(uint128(1e10), _gasPrice),
            issuedAt: _issuedAt,
            expiry: _expiry,
            salt: keccak256(abi.encode("router-quote-salt", _issuedAt)),
            submitter: address(0)
        });
        bytes32 domainSep = keccak256(
            abi.encode(
                keccak256(
                    "EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"
                ),
                keccak256("OffchainQuoter"),
                keccak256("1"),
                block.chainid,
                address(_igp)
            )
        );
        bytes32 structHash = keccak256(
            abi.encode(
                _igp.SIGNED_QUOTE_TYPEHASH(),
                keccak256(sq.context),
                keccak256(sq.data),
                sq.issuedAt,
                sq.expiry,
                sq.salt,
                sq.submitter
            )
        );
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(
            signerKey,
            keccak256(abi.encodePacked("\x19\x01", domainSep, structHash))
        );
        _igp.submitQuote(sq, abi.encodePacked(r, s, v));
    }
}
