// SPDX-License-Identifier: MIT OR Apache-2.0
pragma solidity >=0.8.24;

import {Test} from "forge-std/Test.sol";
import {Strings} from "@openzeppelin/contracts/utils/Strings.sol";

import {AxelarGasService} from "../../contracts/middleware/axelar/AxelarGasService.sol";
import {AxelarGatewayRouter} from "../../contracts/middleware/axelar/AxelarGatewayRouter.sol";
import {AxelarMessage} from "../../contracts/middleware/axelar/libs/AxelarMessage.sol";
import {GasDepositView, IAxelarExecutable, IAxelarGasService, IAxelarGateway, IAxelarGatewayRouter, IHyperlaneAxelarGasService} from "../../contracts/interfaces/middleware/axelar/IAxelarGatewayRouter.sol";
import {IPostDispatchHook} from "../../contracts/interfaces/hooks/IPostDispatchHook.sol";
import {StandardHookMetadata} from "../../contracts/hooks/libs/StandardHookMetadata.sol";
import {AbstractPostDispatchHook} from "../../contracts/hooks/libs/AbstractPostDispatchHook.sol";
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
 * @dev Recipient that rejects native ETH until unlocked, for testing pull-refund fallback.
 */
contract ToggleableReceiver {
    bool public acceptEth;

    function setAcceptEth(bool _accept) external {
        acceptEth = _accept;
    }

    function claimFrom(AxelarGasService _gasService) external {
        _gasService.claimNativeRefund();
    }

    receive() external payable {
        require(acceptEth, "ETH rejected");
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
    ) public pure override returns (bool) {
        return _metadata.variant() == StandardHookMetadata.VARIANT;
    }

    function _quoteDispatch(
        bytes calldata _metadata,
        bytes calldata
    ) internal view override returns (uint256) {
        address token = _metadata.feeToken(address(0));
        if (token != address(feeToken)) {
            return 0;
        }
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

contract AxelarGatewayRouterTest is Test {
    using TypeCasts for address;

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

        vm.prank(alice);
        originApp.sendCrossChain{value: quote + overpay}(
            "arbitrum", // case-insensitive lookup!
            dstAddr,
            payload,
            alice
        );

        assertEq(address(originIgp).balance - igpBefore, quote);
        assertEq(aliceBefore - alice.balance, quote);
        assertEq(originRouter.outboundSequence(), 1);

        bytes memory body = _buildOriginBody(
            1,
            address(originApp),
            dstAddr,
            payload
        );
        bytes32 expectedCmdId = remoteRouter.computeCommandId(
            ORIGIN_DOMAIN,
            address(originRouter).addressToBytes32(),
            1,
            keccak256(payload)
        );

        _deliverOriginToRemote(body);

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

        vm.prank(alice);
        originApp.sendExpressCrossChain{value: pingQuote}(
            REMOTE_CHAIN,
            remoteAddrStr,
            pingPayload,
            alice
        );

        bytes memory pingBody = _buildOriginBody(
            1,
            address(originApp),
            remoteAddrStr,
            pingPayload
        );
        _deliverOriginToRemote(pingBody);

        assertEq(remoteApp.executionCount(), 1);
        assertEq(remoteRouter.outboundSequence(), 1);

        bytes memory pongBody = _buildOriginBody(
            1,
            address(remoteApp),
            originAddrStr,
            pongPayload
        );
        vm.prank(address(originMailbox));
        originRouter.handle(
            REMOTE_DOMAIN,
            address(remoteRouter).addressToBytes32(),
            pongBody
        );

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

    function test_minimalRecipientWithoutValidateCall_cleansUpApproval()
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

        // Underbidding an active third-party deposit reverts InsufficientGasPayment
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

        // Claiming while still rejecting ETH reverts NativeTransferFailed
        vm.expectRevert(
            abi.encodeWithSelector(
                IHyperlaneAxelarGasService.NativeTransferFailed.selector,
                address(toggleRefund),
                overpay
            )
        );
        toggleRefund.claimFrom(originGasService);

        // Enable receiving ETH and claim refund
        toggleRefund.setAcceptEth(true);
        toggleRefund.claimFrom(originGasService);
        assertEq(address(toggleRefund).balance, overpay);
        assertEq(
            originGasService.claimableNativeRefunds(address(toggleRefund)),
            0
        );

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
        originGasService.claimNativeRefund();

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

        vm.prank(alice);
        originApp.sendCrossChain{value: quote + extraTip}(
            REMOTE_CHAIN,
            dstAddr,
            _payload,
            alice
        );

        assertEq(address(originIgp).balance - igpBefore, quote);
        assertEq(aliceBefore - alice.balance, quote);

        uint64 seq = originRouter.outboundSequence();
        bytes memory body = _buildOriginBody(
            seq,
            address(originApp),
            dstAddr,
            _payload
        );
        _deliverOriginToRemote(body);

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
            vm.prank(alice);
            originApp.sendCrossChain{value: quote}(
                REMOTE_CHAIN,
                dstAddr,
                _payload,
                alice
            );

            bytes memory body = _buildOriginBody(
                uint64(i),
                address(originApp),
                dstAddr,
                _payload
            );
            _deliverOriginToRemote(body);
        }

        assertEq(remoteApp.executionCount(), count);
    }
}
