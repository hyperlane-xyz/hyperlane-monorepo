// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.13;

import {Test, stdError} from "forge-std/Test.sol";
import {Create2} from "@openzeppelin/contracts/utils/Create2.sol";
import {Address} from "@openzeppelin/contracts/utils/Address.sol";

import {MockMailbox} from "../contracts/mock/MockMailbox.sol";
import {MockHyperlaneEnvironment} from "../contracts/mock/MockHyperlaneEnvironment.sol";
import {TypeCasts} from "../contracts/libs/TypeCasts.sol";
import {Message} from "../contracts/libs/Message.sol";
import {MinimalProxy} from "../contracts/libs/MinimalProxy.sol";
import {TestIsm} from "../contracts/test/TestIsm.sol";
import {TestRecipient} from "../contracts/test/TestRecipient.sol";
import {IPostDispatchHook} from "../contracts/interfaces/hooks/IPostDispatchHook.sol";
import {StandardHookMetadata} from "../contracts/hooks/libs/StandardHookMetadata.sol";
import {StaticAggregationIsmFactory} from "../contracts/isms/aggregation/StaticAggregationIsmFactory.sol";
import {CallLib} from "../contracts/middleware/libs/Call.sol";
import {OwnableMulticall} from "../contracts/middleware/libs/OwnableMulticall.sol";
import {CommitmentDeadline} from "../contracts/middleware/libs/CommitmentDeadline.sol";
import {InterchainAccountMessage} from "../contracts/middleware/libs/InterchainAccountMessage.sol";
import {InterchainAccountRouter} from "../contracts/middleware/InterchainAccountRouter.sol";
import {MinimalInterchainAccountRouter} from "../contracts/middleware/MinimalInterchainAccountRouter.sol";
import {CommitmentReadIsm} from "../contracts/isms/ccip-read/CommitmentReadIsm.sol";

/// @dev Counts calls per caller, so tests can check how often a plan ran.
contract CallCounter {
    mapping(address caller => uint256 count) public count;

    function hit() external payable {
        count[msg.sender] += 1;
    }
}

/// @dev Reports the given owner and accepts revealAndExecute without running
/// anything. Counts the calls it gets.
contract NoopAccount {
    address public immutable owner;
    uint256 public received;

    constructor(address _owner) {
        owner = _owner;
    }

    function revealAndExecute(
        CallLib.Call[] calldata,
        bytes32,
        uint256
    ) external payable returns (bytes32) {
        received += 1;
        return bytes32(0);
    }
}

/// @dev A second contract that deploys an account-shaped contract with the
/// same salt: derives and deploys accounts the way InterchainAccountRouter
/// does, with a NoopAccount implementation, so its accounts report it as
/// owner(). Exposes the router's account getters.
contract SameSaltRouter {
    address public immutable implementation;
    bytes32 public immutable bytecodeHash;

    constructor() {
        address _implementation = address(new NoopAccount(address(this)));
        implementation = _implementation;
        bytecodeHash = keccak256(MinimalProxy.bytecode(_implementation));
    }

    function deployAccount(bytes32 _accountSalt) external returns (address) {
        return
            Create2.deploy(
                0,
                _accountSalt,
                MinimalProxy.bytecode(implementation)
            );
    }

    function getLocalInterchainAccountFromSalt(
        bytes32 _accountSalt
    ) external view returns (address) {
        return Create2.computeAddress(_accountSalt, bytecodeHash);
    }
}

/// @dev Post-dispatch hook that refunds half of what it gets to the refund
/// address of the metadata. During the `reenterAt`-th dispatch it sees, it
/// starts one more commit-reveal on the router, with itself as owner.
contract ReenteringCommitRevealHook is IPostDispatchHook {
    using StandardHookMetadata for bytes;

    bytes32 public constant INNER_USER_SALT = bytes32(uint256(7));
    bytes32 public constant INNER_COMMITMENT = keccak256("inner");

    InterchainAccountRouter internal router;
    uint32 internal destination;
    bytes32 internal destinationRouter;
    uint256 internal reenterAt;
    uint256 internal innerValue;
    uint256 internal seen;
    bool internal inside;

    function arm(
        InterchainAccountRouter _router,
        uint32 _destination,
        bytes32 _destinationRouter,
        uint256 _reenterAt,
        uint256 _innerValue
    ) external {
        router = _router;
        destination = _destination;
        destinationRouter = _destinationRouter;
        reenterAt = _reenterAt;
        innerValue = _innerValue;
    }

    function hookType() external pure returns (uint8) {
        return uint8(IPostDispatchHook.HookTypes.UNUSED);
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

    function postDispatch(
        bytes calldata _metadata,
        bytes calldata
    ) external payable {
        if (!inside) {
            seen += 1;
            if (seen == reenterAt) {
                inside = true;
                router.callRemoteCommitRevealWithDeadline{value: innerValue}(
                    destination,
                    destinationRouter,
                    bytes32(0),
                    bytes32(0),
                    bytes(""),
                    IPostDispatchHook(address(this)),
                    INNER_USER_SALT,
                    INNER_COMMITMENT,
                    CommitmentDeadline.NO_EXPIRY
                );
                inside = false;
            }
        }
        uint256 refund = msg.value / 2;
        if (refund != 0) {
            Address.sendValue(
                payable(_metadata.refundAddress(address(router))),
                refund
            );
        }
    }

    receive() external payable {}
}

/// @dev Called from inside a plan; calls back into the account or the mailbox.
contract ReentryProbe {
    OwnableMulticall public account;
    CallLib.Call[] internal storedCalls;
    bytes32 public salt;
    uint256 public commitmentNonce;

    MockMailbox public mailbox;
    bytes public metadata;
    bytes public message;
    bytes public mailboxRevertData;

    function arm(
        OwnableMulticall _account,
        CallLib.Call[] memory _calls,
        bytes32 _salt,
        uint256 _commitmentNonce
    ) external {
        account = _account;
        delete storedCalls;
        for (uint256 i = 0; i < _calls.length; i++) {
            storedCalls.push(_calls[i]);
        }
        salt = _salt;
        commitmentNonce = _commitmentNonce;
    }

    function armMailbox(
        MockMailbox _mailbox,
        bytes memory _metadata,
        bytes memory _message
    ) external {
        mailbox = _mailbox;
        metadata = _metadata;
        message = _message;
    }

    function reenterAccount() external {
        account.revealAndExecute(storedCalls, salt, commitmentNonce);
    }

    function reenterMailbox() external {
        try mailbox.process(metadata, message) {} catch (bytes memory err) {
            mailboxRevertData = err;
        }
    }
}

contract IcaCommitRevealBase is Test {
    using TypeCasts for address;
    using TypeCasts for bytes32;
    using CommitmentDeadline for uint256;

    uint32 internal constant ORIGIN = 1;
    uint32 internal constant DESTINATION = 2;
    uint256 internal constant COMMIT_GAS = 50_000;

    bytes internal constant ERR_INVALID_REVEAL = "ICA: Invalid Reveal";
    bytes internal constant ERR_NOT_EXECUTED = "ICA: Commitment not executed";
    bytes internal constant ERR_INVALID_ACCOUNT =
        "Commitment ISM: Invalid account";

    MockHyperlaneEnvironment internal environment;
    MockMailbox internal originMailbox;
    MockMailbox internal destinationMailbox;
    InterchainAccountRouter internal originRouter;
    InterchainAccountRouter internal destinationRouter;
    CallCounter internal counter;
    string[] internal urls;

    function setUp() public virtual {
        environment = new MockHyperlaneEnvironment(ORIGIN, DESTINATION);
        originMailbox = environment.mailboxes(ORIGIN);
        destinationMailbox = environment.mailboxes(DESTINATION);
        urls = new string[](1);
        urls[0] = "https://commitments.example";

        originRouter = new InterchainAccountRouter(
            address(originMailbox),
            address(0),
            address(this),
            COMMIT_GAS,
            urls
        );
        destinationRouter = new InterchainAccountRouter(
            address(destinationMailbox),
            address(0),
            address(this),
            COMMIT_GAS,
            urls
        );
        originRouter.enrollRemoteRouterAndIsm(
            DESTINATION,
            address(destinationRouter).addressToBytes32(),
            bytes32(0)
        );
        destinationRouter.enrollRemoteRouterAndIsm(
            ORIGIN,
            address(originRouter).addressToBytes32(),
            bytes32(0)
        );
        counter = new CallCounter();
    }

    // ============ Helpers ============

    function _hitCalls() internal view returns (CallLib.Call[] memory calls) {
        calls = new CallLib.Call[](1);
        calls[0] = CallLib.build(
            address(counter),
            0,
            abi.encodeCall(CallCounter.hit, ())
        );
    }

    function _hash(
        bytes32 _salt,
        CallLib.Call[] memory _calls
    ) internal pure returns (bytes32) {
        return keccak256(abi.encodePacked(_salt, abi.encode(_calls)));
    }

    function _metadata(
        address _namedAccount,
        bytes32 _salt,
        CallLib.Call[] memory _calls
    ) internal pure returns (bytes memory) {
        return abi.encodePacked(_namedAccount, _salt, abi.encode(_calls));
    }

    /// @dev Account of this test contract (owner) with commit ISM 0 and user salt 0
    function _account() internal view returns (OwnableMulticall) {
        return
            destinationRouter.getLocalInterchainAccount(
                ORIGIN,
                address(this).addressToBytes32(),
                address(originRouter).addressToBytes32(),
                address(0),
                bytes32(0)
            );
    }

    /// @dev CREATE2 salt of an account, computed here independently of the
    /// routers: keccak256(origin, owner, origin router, commit ISM, user salt)
    function _accountSalt(
        uint32 _origin,
        bytes32 _owner,
        bytes32 _originRouter,
        address _commitIsm,
        bytes32 _userSalt
    ) internal pure returns (bytes32) {
        return
            keccak256(
                abi.encodePacked(
                    _origin,
                    _owner,
                    _originRouter,
                    _commitIsm.addressToBytes32(),
                    _userSalt
                )
            );
    }

    /// @dev Account salt for a COMMITMENT from ORIGIN
    function _accountSalt(
        bytes32 _owner,
        bytes32 _originRouter,
        address _commitIsm,
        bytes32 _userSalt
    ) internal pure returns (bytes32) {
        return
            _accountSalt(ORIGIN, _owner, _originRouter, _commitIsm, _userSalt);
    }

    /// @dev Account salt of `_account()`
    function _accountSalt() internal view returns (bytes32) {
        return
            _accountSalt(
                address(this).addressToBytes32(),
                address(originRouter).addressToBytes32(),
                address(0),
                bytes32(0)
            );
    }

    /// @dev Dispatches a commit-reveal with the given reveal ISM and deadline.
    /// Returns the inbound mailbox nonces of COMMITMENT and REVEAL and the
    /// commitment nonce.
    function _dispatch(
        bytes32 _commitment,
        address _revealIsm,
        uint256 _deadline
    )
        internal
        returns (
            uint32 commitMsgNonce,
            uint32 revealMsgNonce,
            uint256 commitmentNonce
        )
    {
        commitMsgNonce = destinationMailbox.inboundUnprocessedNonce();
        revealMsgNonce = commitMsgNonce + 1;
        commitmentNonce = originRouter.commitmentNonce();
        originRouter.callRemoteCommitRevealWithDeadline(
            DESTINATION,
            address(destinationRouter).addressToBytes32(),
            bytes32(0),
            _revealIsm.addressToBytes32(),
            bytes(""),
            IPostDispatchHook(address(0)),
            bytes32(0),
            _commitment,
            _deadline
        );
    }

    function _dispatch(
        bytes32 _commitment
    )
        internal
        returns (
            uint32 commitMsgNonce,
            uint32 revealMsgNonce,
            uint256 commitmentNonce
        )
    {
        commitMsgNonce = destinationMailbox.inboundUnprocessedNonce();
        revealMsgNonce = commitMsgNonce + 1;
        commitmentNonce = originRouter.commitmentNonce();
        // Existing 8-argument overload, no expiry
        originRouter.callRemoteCommitReveal(
            DESTINATION,
            address(destinationRouter).addressToBytes32(),
            bytes32(0),
            bytes32(0),
            bytes(""),
            IPostDispatchHook(address(0)),
            bytes32(0),
            _commitment
        );
    }

    function _deliver(uint32 _msgNonce, bytes memory _md) internal {
        destinationMailbox.process(
            _md,
            destinationMailbox.inboundMessages(_msgNonce)
        );
    }

    function _deliverExpectRevert(
        bytes memory _reason,
        uint32 _msgNonce,
        bytes memory _md
    ) internal {
        bytes memory message = destinationMailbox.inboundMessages(_msgNonce);
        vm.expectRevert(_reason);
        destinationMailbox.process(_md, message);
    }

    function _delivered(uint32 _msgNonce) internal view returns (bool) {
        return
            destinationMailbox.delivered(
                keccak256(destinationMailbox.inboundMessages(_msgNonce))
            );
    }

    /// @dev The record exists and its calls may still run
    function _isPending(
        OwnableMulticall _ica,
        bytes32 _commitment,
        uint256 _commitmentNonce
    ) internal view returns (bool) {
        return _ica.commitments(_commitment, _commitmentNonce).isExecutable();
    }

    /// @dev The calls of the record ran
    function _isExecuted(
        OwnableMulticall _ica,
        bytes32 _commitment,
        uint256 _commitmentNonce
    ) internal view returns (bool) {
        return _ica.commitments(_commitment, _commitmentNonce).isExecuted();
    }

    /// @dev The record exists, its calls did not run and can no longer run
    function _isExpired(
        OwnableMulticall _ica,
        bytes32 _commitment,
        uint256 _commitmentNonce
    ) internal view returns (bool) {
        uint256 record = _ica.commitments(_commitment, _commitmentNonce);
        return
            record.exists() && !record.isExecuted() && !record.isExecutable();
    }

    /// @dev No commitment was set for (hash, nonce)
    function _hasNoRecord(
        OwnableMulticall _ica,
        bytes32 _commitment,
        uint256 _commitmentNonce
    ) internal view returns (bool) {
        return !_ica.commitments(_commitment, _commitmentNonce).exists();
    }

    /// @dev A message with the given fields that no router dispatched.
    function _handMadeMessage(
        uint32 _origin,
        uint32 _msgNonce,
        bytes32 _sender,
        address _recipient,
        bytes memory _body
    ) internal view returns (bytes memory) {
        return
            Message.formatMessageMemory(
                destinationMailbox.VERSION(),
                _msgNonce,
                _origin,
                _sender,
                DESTINATION,
                _recipient.addressToBytes32(),
                _body
            );
    }

    /// @dev A message to the destination router that no router dispatched.
    function _handMadeMessage(
        uint32 _origin,
        uint32 _msgNonce,
        bytes32 _sender,
        bytes memory _body
    ) internal view returns (bytes memory) {
        return
            _handMadeMessage(
                _origin,
                _msgNonce,
                _sender,
                address(destinationRouter),
                _body
            );
    }

    /// @dev A message from ORIGIN that no router dispatched.
    function _handMadeMessage(
        uint32 _msgNonce,
        bytes32 _sender,
        bytes memory _body
    ) internal view returns (bytes memory) {
        return _handMadeMessage(ORIGIN, _msgNonce, _sender, _body);
    }
}

contract IcaCommitRevealTest is IcaCommitRevealBase {
    using TypeCasts for address;

    function test_commitReveal_endToEnd() public {
        CallLib.Call[] memory calls = _hitCalls();
        bytes32 salt = keccak256("salt");
        bytes32 commitment = _hash(salt, calls);

        (uint32 c, uint32 r, uint256 nonce) = _dispatch(commitment);
        assertEq(nonce, 0);

        _deliver(c, bytes(""));
        OwnableMulticall ica = _account();
        assertTrue(_isPending(ica, commitment, nonce), "pending");

        _deliver(r, _metadata(address(ica), salt, calls));
        assertTrue(_delivered(r));
        assertEq(counter.count(address(ica)), 1);
        assertTrue(_isExecuted(ica, commitment, nonce), "executed");
    }

    function test_commitReveal_bodyLengths() public {
        (uint32 c, uint32 r, ) = _dispatch(keccak256("x"));
        // 77 bytes of message header precede the body
        assertEq(destinationMailbox.inboundMessages(c).length, 77 + 193);
        assertEq(destinationMailbox.inboundMessages(r).length, 77 + 129);
    }

    /// @dev Returns `_data[_start:_end]`; external so the test can slice
    /// memory bytes through calldata
    function sliceBytes(
        bytes calldata _data,
        uint256 _start,
        uint256 _end
    ) external pure returns (bytes memory) {
        return _data[_start:_end];
    }

    /// @dev Body of the inbound message at `_msgNonce`, after the 77-byte
    /// message header
    function _inboundBody(
        uint32 _msgNonce
    ) internal view returns (bytes memory) {
        bytes memory message = destinationMailbox.inboundMessages(_msgNonce);
        return this.sliceBytes(message, 77, message.length);
    }

    /// @dev Field offsets of both bodies, asserted with literal offsets and
    /// independently of the library encoders and accessors
    function test_commitReveal_bodyFieldOffsets() public {
        // A first commit-reveal, so the next one carries nonce 1
        _dispatch(keccak256("first"));
        assertEq(originRouter.commitmentNonce(), 1);

        bytes32 commitment = keccak256("commitment");
        bytes32 userSalt = keccak256("user salt");
        address commitIsm = address(new TestIsm());
        address revealIsm = address(new TestIsm());
        uint256 deadline = block.timestamp + 1000;

        uint32 c = destinationMailbox.inboundUnprocessedNonce();
        originRouter.callRemoteCommitRevealWithDeadline(
            DESTINATION,
            address(destinationRouter).addressToBytes32(),
            commitIsm.addressToBytes32(),
            revealIsm.addressToBytes32(),
            bytes(""),
            IPostDispatchHook(address(0)),
            userSalt,
            commitment,
            deadline
        );

        _assertCommitmentFields(
            _inboundBody(c),
            commitIsm,
            userSalt,
            commitment,
            1,
            deadline
        );
        _assertRevealFields(
            _inboundBody(c + 1),
            revealIsm,
            commitment,
            _accountSalt(
                address(this).addressToBytes32(),
                address(originRouter).addressToBytes32(),
                commitIsm,
                userSalt
            ),
            1
        );
    }

    function _assertCommitmentFields(
        bytes memory _body,
        address _commitIsm,
        bytes32 _userSalt,
        bytes32 _commitment,
        uint256 _commitmentNonce,
        uint256 _deadline
    ) internal view {
        assertEq(_body.length, 193, "COMMITMENT length");
        assertEq(
            this.sliceBytes(_body, 0, 1),
            abi.encodePacked(uint8(1)),
            "COMMITMENT type"
        );
        assertEq(
            this.sliceBytes(_body, 1, 33),
            abi.encodePacked(address(this).addressToBytes32()),
            "COMMITMENT owner"
        );
        assertEq(
            this.sliceBytes(_body, 33, 65),
            abi.encodePacked(_commitIsm.addressToBytes32()),
            "COMMITMENT ISM"
        );
        assertEq(
            this.sliceBytes(_body, 65, 97),
            abi.encodePacked(_userSalt),
            "COMMITMENT user salt"
        );
        assertEq(
            this.sliceBytes(_body, 97, 129),
            abi.encodePacked(_commitment),
            "COMMITMENT commitment"
        );
        assertEq(
            this.sliceBytes(_body, 129, 161),
            abi.encodePacked(_commitmentNonce),
            "COMMITMENT nonce"
        );
        assertEq(
            this.sliceBytes(_body, 161, 193),
            abi.encodePacked(_deadline),
            "COMMITMENT deadline"
        );
    }

    function _assertRevealFields(
        bytes memory _body,
        address _revealIsm,
        bytes32 _commitment,
        bytes32 _expectedAccountSalt,
        uint256 _commitmentNonce
    ) internal view {
        assertEq(_body.length, 129, "REVEAL length");
        assertEq(
            this.sliceBytes(_body, 0, 1),
            abi.encodePacked(uint8(2)),
            "REVEAL type"
        );
        assertEq(
            this.sliceBytes(_body, 1, 33),
            abi.encodePacked(_revealIsm.addressToBytes32()),
            "REVEAL ISM"
        );
        assertEq(
            this.sliceBytes(_body, 33, 65),
            abi.encodePacked(_commitment),
            "REVEAL commitment"
        );
        assertEq(
            this.sliceBytes(_body, 65, 97),
            abi.encodePacked(_expectedAccountSalt),
            "REVEAL account salt"
        );
        assertEq(
            this.sliceBytes(_body, 97, 129),
            abi.encodePacked(_commitmentNonce),
            "REVEAL nonce"
        );
    }

    function test_commitReveal_nonZeroUserSaltAndCommitIsm_runsOnDerivedAccount()
        public
    {
        CallLib.Call[] memory calls = _hitCalls();
        bytes32 salt = keccak256("salt");
        bytes32 commitment = _hash(salt, calls);
        bytes32 userSalt = keccak256("user salt");
        TestIsm commitIsm = new TestIsm();

        uint32 c = destinationMailbox.inboundUnprocessedNonce();
        uint32 r = c + 1;
        uint256 nonce = originRouter.commitmentNonce();
        originRouter.callRemoteCommitReveal(
            DESTINATION,
            address(destinationRouter).addressToBytes32(),
            address(commitIsm).addressToBytes32(),
            bytes32(0),
            bytes(""),
            IPostDispatchHook(address(0)),
            userSalt,
            commitment
        );
        _assertRevealBody(
            r,
            address(originRouter),
            address(0),
            commitment,
            _accountSalt(
                address(this).addressToBytes32(),
                address(originRouter).addressToBytes32(),
                address(commitIsm),
                userSalt
            )
        );
        _deliver(c, bytes(""));

        OwnableMulticall ica = destinationRouter.getLocalInterchainAccount(
            ORIGIN,
            address(this).addressToBytes32(),
            address(originRouter).addressToBytes32(),
            address(commitIsm),
            userSalt
        );
        assertTrue(_isPending(ica, commitment, nonce), "pending");

        _deliver(r, _metadata(address(ica), salt, calls));
        assertTrue(_delivered(r));
        assertEq(counter.count(address(ica)), 1);
        assertTrue(_isExecuted(ica, commitment, nonce), "executed");
        assertEq(address(_account()).code.length, 0, "default account unused");
    }

    function test_getRemoteInterchainAccountSalt_matchesIndependentSalt()
        public
    {
        address commitIsm = address(new TestIsm());
        bytes32 userSalt = keccak256("user salt");
        address contractOwner = address(counter);
        bytes32 router = address(originRouter).addressToBytes32();

        assertEq(
            originRouter.getRemoteInterchainAccountSalt(
                address(this),
                bytes32(0),
                bytes32(0)
            ),
            _accountSalt(
                address(this).addressToBytes32(),
                router,
                address(0),
                bytes32(0)
            ),
            "zero ISM and user salt"
        );
        assertEq(
            originRouter.getRemoteInterchainAccountSalt(
                address(this),
                commitIsm.addressToBytes32(),
                userSalt
            ),
            _accountSalt(
                address(this).addressToBytes32(),
                router,
                commitIsm,
                userSalt
            ),
            "non-zero ISM and user salt"
        );
        assertEq(
            originRouter.getRemoteInterchainAccountSalt(
                contractOwner,
                commitIsm.addressToBytes32(),
                userSalt
            ),
            _accountSalt(
                contractOwner.addressToBytes32(),
                router,
                commitIsm,
                userSalt
            ),
            "other contract owner"
        );
    }

    function test_getRemoteInterchainAccountSalt_commitmentDeploysAccountAtSaltAddress()
        public
    {
        TestIsm commitIsm = new TestIsm();
        bytes32 userSalt = keccak256("user salt");
        bytes32 accountSalt = originRouter.getRemoteInterchainAccountSalt(
            address(this),
            address(commitIsm).addressToBytes32(),
            userSalt
        );
        address expectedAccount = Create2.computeAddress(
            accountSalt,
            destinationRouter.bytecodeHash(),
            address(destinationRouter)
        );
        assertEq(expectedAccount.code.length, 0, "account not deployed yet");

        uint32 c = destinationMailbox.inboundUnprocessedNonce();
        originRouter.callRemoteCommitReveal(
            DESTINATION,
            address(destinationRouter).addressToBytes32(),
            address(commitIsm).addressToBytes32(),
            bytes32(0),
            bytes(""),
            IPostDispatchHook(address(0)),
            userSalt,
            _hash(keccak256("salt"), _hitCalls())
        );
        _deliver(c, bytes(""));

        assertGt(expectedAccount.code.length, 0, "account deployed");
        assertEq(
            address(
                destinationRouter.getLocalInterchainAccount(
                    ORIGIN,
                    address(this).addressToBytes32(),
                    address(originRouter).addressToBytes32(),
                    address(commitIsm),
                    userSalt
                )
            ),
            expectedAccount
        );
    }

    function test_sameSaltAndCalls_committedTwice_twoNonces_bothExecute()
        public
    {
        CallLib.Call[] memory calls = _hitCalls();
        bytes32 salt = keccak256("salt");
        bytes32 commitment = _hash(salt, calls);

        (uint32 c1, uint32 r1, uint256 nonce1) = _dispatch(commitment);
        (uint32 c2, uint32 r2, uint256 nonce2) = _dispatch(commitment);
        assertEq(nonce1, 0);
        assertEq(nonce2, 1);

        _deliver(c1, bytes(""));
        _deliver(c2, bytes(""));
        OwnableMulticall ica = _account();
        bytes memory md = _metadata(address(ica), salt, calls);

        _deliver(r1, md);
        assertEq(counter.count(address(ica)), 1);
        assertTrue(_isExecuted(ica, commitment, nonce1), "executed");
        assertTrue(_isPending(ica, commitment, nonce2), "pending");

        _deliver(r2, md);
        assertEq(counter.count(address(ica)), 2);
        assertTrue(_isExecuted(ica, commitment, nonce2), "executed");
    }

    // The lookup ISM only executes on the account the recipient router
    // derives from the REVEAL. Metadata naming any other address is rejected
    // in verify, whatever the state of the derived account and its record.

    /// @dev The named contract reports the destination router as owner()
    /// and accepts revealAndExecute without executing.
    function test_metadataNamesContractReportingRouterAsOwner_revertsInvalidAccount()
        public
    {
        CallLib.Call[] memory calls = _hitCalls();
        bytes32 salt = keccak256("salt");
        bytes32 commitment = _hash(salt, calls);
        NoopAccount noopAccount = new NoopAccount(address(destinationRouter));

        (uint32 c, uint32 r, uint256 nonce) = _dispatch(commitment);
        _deliver(c, bytes(""));
        OwnableMulticall ica = _account();
        assertEq(noopAccount.owner(), address(destinationRouter));

        // verify rejects the REVEAL before calling the named contract
        vm.expectCall(
            address(noopAccount),
            abi.encodeCall(NoopAccount.revealAndExecute, (calls, salt, nonce)),
            0
        );
        _deliverExpectRevert(
            ERR_INVALID_ACCOUNT,
            r,
            _metadata(address(noopAccount), salt, calls)
        );

        assertFalse(_delivered(r));
        assertTrue(_isPending(ica, commitment, nonce), "pending");
        assertEq(counter.count(address(ica)), 0);
    }

    /// @dev The named account is deployed by a contract that derives
    /// accounts like the router, with the same account salt, and it reports
    /// that contract as owner(). The check does not use what the named
    /// account or its deployer report.
    function test_metadataNamesAccountOfOtherDeployerWithSameSalt_revertsInvalidAccount()
        public
    {
        CallLib.Call[] memory calls = _hitCalls();
        bytes32 salt = keccak256("salt");
        bytes32 commitment = _hash(salt, calls);

        (uint32 c, uint32 r, uint256 nonce) = _dispatch(commitment);
        _deliver(c, bytes(""));
        OwnableMulticall ica = _account();

        SameSaltRouter sameSaltRouter = new SameSaltRouter();
        address sameSaltAccount = sameSaltRouter.deployAccount(_accountSalt());
        assertEq(
            sameSaltRouter.getLocalInterchainAccountFromSalt(_accountSalt()),
            sameSaltAccount
        );
        assertEq(NoopAccount(sameSaltAccount).owner(), address(sameSaltRouter));
        assertTrue(sameSaltAccount != address(ica));

        _deliverExpectRevert(
            ERR_INVALID_ACCOUNT,
            r,
            _metadata(sameSaltAccount, salt, calls)
        );

        assertFalse(_delivered(r));
        assertTrue(_isPending(ica, commitment, nonce), "pending");
        assertEq(counter.count(address(ica)), 0);
    }

    /// @dev The named account is deployed and has no record for
    /// (hash, nonce); the derived account's record is pending.
    function test_metadataNamesOtherAccountWithoutRecord_revertsInvalidAccount()
        public
    {
        CallLib.Call[] memory calls = _hitCalls();
        bytes32 salt = keccak256("salt");
        bytes32 commitment = _hash(salt, calls);
        OwnableMulticall otherAccount = destinationRouter
            .getDeployedInterchainAccount(
                ORIGIN,
                address(this).addressToBytes32(),
                address(originRouter).addressToBytes32(),
                address(0),
                keccak256("other user salt")
            );

        (uint32 c, uint32 r, uint256 nonce) = _dispatch(commitment);
        _deliver(c, bytes(""));
        OwnableMulticall ica = _account();
        assertTrue(address(otherAccount) != address(ica));

        _deliverExpectRevert(
            ERR_INVALID_ACCOUNT,
            r,
            _metadata(address(otherAccount), salt, calls)
        );

        assertFalse(_delivered(r));
        assertTrue(_isPending(ica, commitment, nonce), "pending");
        assertTrue(_hasNoRecord(otherAccount, commitment, nonce), "no record");
        assertEq(counter.count(address(ica)), 0);
        assertEq(counter.count(address(otherAccount)), 0);
    }

    /// @dev The named account holds a pending record with the same hash
    /// and nonce; the derived account's record is pending too.
    function test_metadataNamesOtherAccountWithPendingRecord_revertsInvalidAccount_recordsStayPending()
        public
    {
        CallLib.Call[] memory calls = _hitCalls();
        bytes32 salt = keccak256("salt");
        bytes32 commitment = _hash(salt, calls);
        bytes32 otherSender = address(0xCAFE).addressToBytes32();

        (uint32 c, uint32 r, uint256 nonce) = _dispatch(commitment);
        _deliver(c, bytes(""));
        OwnableMulticall ica = _account();

        // A COMMITMENT from another origin sender opens (hash, nonce) on
        // another account.
        destinationMailbox.process(
            bytes(""),
            _handMadeMessage(
                500,
                otherSender,
                InterchainAccountMessage.encodeCommitment({
                    _owner: address(this).addressToBytes32(),
                    _ism: bytes32(0),
                    _commitment: commitment,
                    _userSalt: bytes32(0),
                    _commitmentNonce: nonce,
                    _deadline: CommitmentDeadline.NO_EXPIRY
                })
            )
        );
        OwnableMulticall otherAccount = destinationRouter
            .getLocalInterchainAccount(
                ORIGIN,
                address(this).addressToBytes32(),
                otherSender,
                address(0),
                bytes32(0)
            );
        assertTrue(_isPending(otherAccount, commitment, nonce), "pending");

        // verify rejects the REVEAL before running any calls
        vm.expectCall(address(counter), abi.encodeCall(CallCounter.hit, ()), 0);
        _deliverExpectRevert(
            ERR_INVALID_ACCOUNT,
            r,
            _metadata(address(otherAccount), salt, calls)
        );

        assertFalse(_delivered(r));
        assertTrue(_isPending(otherAccount, commitment, nonce), "pending");
        assertTrue(_isPending(ica, commitment, nonce), "pending");
        assertEq(counter.count(address(otherAccount)), 0);
        assertEq(counter.count(address(ica)), 0);
    }

    /// @dev The derived account was never deployed and the metadata
    /// names an address without code. The account check comes before the
    /// code check, so other metadata gets "Invalid account" (matching metadata
    /// gets "ICA: Invalid Reveal", see
    /// test_revealBeforeCommitment_accountNotDeployed_revertsInvalidReveal_thenSucceeds).
    function test_derivedAccountNotDeployed_metadataNamesAddressWithoutCode_revertsInvalidAccount()
        public
    {
        CallLib.Call[] memory calls = _hitCalls();
        bytes32 salt = keccak256("salt");
        bytes32 commitment = _hash(salt, calls);
        address withoutCode = address(0xDEAD);
        assertEq(withoutCode.code.length, 0, "named address has no code");

        (, uint32 r, ) = _dispatch(commitment);
        OwnableMulticall ica = _account();
        assertEq(address(ica).code.length, 0, "derived account not deployed");

        _deliverExpectRevert(
            ERR_INVALID_ACCOUNT,
            r,
            _metadata(withoutCode, salt, calls)
        );

        assertFalse(_delivered(r));
        assertEq(address(ica).code.length, 0, "derived account not deployed");
        assertEq(counter.count(address(ica)), 0);
    }

    /// @dev The derived account was never deployed and the metadata
    /// names a contract with code. The named contract is never called.
    function test_derivedAccountNotDeployed_metadataNamesOtherContract_revertsInvalidAccount()
        public
    {
        CallLib.Call[] memory calls = _hitCalls();
        bytes32 salt = keccak256("salt");
        bytes32 commitment = _hash(salt, calls);
        NoopAccount noopAccount = new NoopAccount(address(destinationRouter));
        assertGt(
            address(noopAccount).code.length,
            0,
            "named contract has code"
        );

        (, uint32 r, ) = _dispatch(commitment);
        OwnableMulticall ica = _account();
        assertEq(address(ica).code.length, 0, "derived account not deployed");

        vm.expectCall(
            address(noopAccount),
            abi.encodeWithSelector(NoopAccount.revealAndExecute.selector),
            0
        );
        _deliverExpectRevert(
            ERR_INVALID_ACCOUNT,
            r,
            _metadata(address(noopAccount), salt, calls)
        );

        assertFalse(_delivered(r));
        assertEq(noopAccount.received(), 0);
        assertEq(address(ica).code.length, 0, "derived account not deployed");
        assertEq(counter.count(address(ica)), 0);
    }

    /// @dev The derived account is deployed and has no record for
    /// (hash, nonce).
    function test_derivedAccountDeployed_noRecord_metadataNamesOtherContract_revertsInvalidAccount()
        public
    {
        CallLib.Call[] memory calls = _hitCalls();
        bytes32 salt = keccak256("salt");
        bytes32 commitment = _hash(salt, calls);
        NoopAccount noopAccount = new NoopAccount(address(destinationRouter));
        OwnableMulticall ica = destinationRouter.getDeployedInterchainAccount(
            ORIGIN,
            address(this).addressToBytes32(),
            address(originRouter).addressToBytes32(),
            address(0),
            bytes32(0)
        );
        assertEq(address(ica), address(_account()));
        assertGt(address(ica).code.length, 0, "derived account deployed");

        // COMMITMENT is not delivered
        (, uint32 r, uint256 nonce) = _dispatch(commitment);
        assertTrue(_hasNoRecord(ica, commitment, nonce), "no record");

        _deliverExpectRevert(
            ERR_INVALID_ACCOUNT,
            r,
            _metadata(address(noopAccount), salt, calls)
        );

        assertFalse(_delivered(r));
        assertTrue(_hasNoRecord(ica, commitment, nonce), "no record");
        assertEq(counter.count(address(ica)), 0);
    }

    /// @dev The derived record is already executed; the named account
    /// holds a pending record with the same hash and nonce. That record is not
    /// run, and the REVEAL is delivered only with matching metadata.
    function test_derivedRecordExecuted_metadataNamesOtherAccountWithPendingRecord_revertsInvalidAccount()
        public
    {
        CallLib.Call[] memory calls = _hitCalls();
        bytes32 salt = keccak256("salt");
        bytes32 commitment = _hash(salt, calls);
        bytes32 otherSender = address(0xCAFE).addressToBytes32();

        (uint32 c, uint32 r, uint256 nonce) = _dispatch(commitment);
        _deliver(c, bytes(""));
        OwnableMulticall ica = _account();

        destinationMailbox.process(
            bytes(""),
            _handMadeMessage(
                500,
                otherSender,
                InterchainAccountMessage.encodeCommitment({
                    _owner: address(this).addressToBytes32(),
                    _ism: bytes32(0),
                    _commitment: commitment,
                    _userSalt: bytes32(0),
                    _commitmentNonce: nonce,
                    _deadline: CommitmentDeadline.NO_EXPIRY
                })
            )
        );
        OwnableMulticall otherAccount = destinationRouter
            .getLocalInterchainAccount(
                ORIGIN,
                address(this).addressToBytes32(),
                otherSender,
                address(0),
                bytes32(0)
            );
        assertTrue(address(otherAccount) != address(ica));

        ica.revealAndExecute(calls, salt, nonce);
        assertEq(counter.count(address(ica)), 1);
        assertTrue(_isExecuted(ica, commitment, nonce), "executed");
        assertTrue(_isPending(otherAccount, commitment, nonce), "pending");

        _deliverExpectRevert(
            ERR_INVALID_ACCOUNT,
            r,
            _metadata(address(otherAccount), salt, calls)
        );
        assertFalse(_delivered(r));
        assertTrue(_isPending(otherAccount, commitment, nonce), "pending");
        assertEq(counter.count(address(otherAccount)), 0);

        // With matching metadata the REVEAL is delivered without running the
        // derived account's calls again
        _deliver(r, _metadata(address(ica), salt, calls));
        assertTrue(_delivered(r));
        assertEq(counter.count(address(ica)), 1);
        assertEq(counter.count(address(otherAccount)), 0);
    }

    /// @dev The derived record is expired; the named contract accepts
    /// revealAndExecute without executing. The REVEAL is delivered only with
    /// matching metadata.
    function test_derivedRecordExpired_metadataNamesOtherContract_revertsInvalidAccount()
        public
    {
        CallLib.Call[] memory calls = _hitCalls();
        bytes32 salt = keccak256("salt");
        bytes32 commitment = _hash(salt, calls);
        NoopAccount noopAccount = new NoopAccount(address(destinationRouter));
        uint256 deadline = block.timestamp + 10;

        (uint32 c, uint32 r, uint256 nonce) = _dispatch(
            commitment,
            address(0),
            deadline
        );
        _deliver(c, bytes(""));
        OwnableMulticall ica = _account();

        vm.warp(deadline + 1);
        assertTrue(_isExpired(ica, commitment, nonce), "expired");

        _deliverExpectRevert(
            ERR_INVALID_ACCOUNT,
            r,
            _metadata(address(noopAccount), salt, calls)
        );
        assertFalse(_delivered(r));

        _deliver(r, _metadata(address(ica), salt, calls));
        assertTrue(_delivered(r));
        assertEq(noopAccount.received(), 0);
        assertEq(counter.count(address(ica)), 0);
        assertTrue(_isExpired(ica, commitment, nonce), "expired");
    }

    /// @dev Second router on the destination, with its own
    /// lookup ISM. A REVEAL to the first router that names the second lookup
    /// ISM is checked against the first router's account: the account comes
    /// from the recipient, not from the lookup ISM that verifies.
    function test_revealNamingLookupIsmOfOtherRouter_executesOnRecipientAccount()
        public
    {
        CallLib.Call[] memory calls = _hitCalls();
        bytes32 salt = keccak256("salt");
        bytes32 commitment = _hash(salt, calls);
        InterchainAccountRouter otherRouter = new InterchainAccountRouter(
            address(destinationMailbox),
            address(0),
            address(this),
            COMMIT_GAS,
            urls
        );
        CommitmentReadIsm otherLookupIsm = otherRouter.CCIP_READ_ISM();
        assertTrue(
            address(otherLookupIsm) !=
                address(destinationRouter.CCIP_READ_ISM())
        );

        (uint32 c, uint32 r, uint256 nonce) = _dispatch(
            commitment,
            address(otherLookupIsm),
            CommitmentDeadline.NO_EXPIRY
        );
        _deliver(c, bytes(""));
        OwnableMulticall ica = _account();
        address otherRouterAccount = address(
            otherRouter.getLocalInterchainAccountFromSalt(_accountSalt())
        );
        assertTrue(otherRouterAccount != address(ica));

        _deliverExpectRevert(
            ERR_INVALID_ACCOUNT,
            r,
            _metadata(otherRouterAccount, salt, calls)
        );

        _deliver(r, _metadata(address(ica), salt, calls));
        assertTrue(_delivered(r));
        assertEq(counter.count(address(ica)), 1);
        assertTrue(_isExecuted(ica, commitment, nonce), "executed");
    }

    /// @dev A recipient that is not an ICA router and names the lookup ISM as
    /// its ISM. The REVEAL-shaped body has a valid preimage for a pending
    /// record of a real account, but the lookup ISM cannot get the account
    /// from the recipient, so it does not run that record.
    function test_nonRouterRecipientWithLookupIsm_revealShapedBody_notDelivered_recordStaysPending()
        public
    {
        CallLib.Call[] memory calls = _hitCalls();
        bytes32 salt = keccak256("salt");
        bytes32 commitment = _hash(salt, calls);
        (uint32 c, , uint256 nonce) = _dispatch(commitment);
        _deliver(c, bytes(""));
        OwnableMulticall ica = _account();

        TestRecipient recipient = new TestRecipient();
        recipient.setInterchainSecurityModule(
            address(destinationRouter.CCIP_READ_ISM())
        );
        bytes memory message = _handMadeMessage(
            ORIGIN,
            800,
            address(originRouter).addressToBytes32(),
            address(recipient),
            InterchainAccountMessage.encodeReveal({
                _ism: bytes32(0),
                _commitment: commitment,
                _accountSalt: _accountSalt(),
                _commitmentNonce: nonce
            })
        );

        // The recipient has no getLocalInterchainAccountFromSalt, so the
        // getter call reverts without data
        vm.expectRevert();
        destinationMailbox.process(
            _metadata(address(ica), salt, calls),
            message
        );

        assertFalse(destinationMailbox.delivered(keccak256(message)));
        assertTrue(_isPending(ica, commitment, nonce), "pending");
        assertEq(counter.count(address(ica)), 0);
    }

    /// @dev A REVEAL to a minimal router that names the lookup ISM in its
    /// reveal ISM field. The minimal router has no REVEAL path: its route reads
    /// the ISM at body bytes [33:65], which is the commitment of a REVEAL, and
    /// rejects it as an address because its upper 12 bytes are not zero.
    function test_revealToMinimalRouter_namingLookupIsm_rejectedByRoute()
        public
    {
        CallLib.Call[] memory calls = _hitCalls();
        bytes32 salt = keccak256("salt");
        bytes32 commitment = _hash(salt, calls);
        MinimalInterchainAccountRouter minimal = new MinimalInterchainAccountRouter(
                address(destinationMailbox),
                address(0),
                address(this)
            );
        CommitmentReadIsm lookupIsm = destinationRouter.CCIP_READ_ISM();

        uint32 c = destinationMailbox.inboundUnprocessedNonce();
        originRouter.callRemoteCommitReveal(
            DESTINATION,
            address(minimal).addressToBytes32(),
            bytes32(0),
            address(lookupIsm).addressToBytes32(),
            bytes(""),
            IPostDispatchHook(address(0)),
            bytes32(0),
            commitment
        );
        assertTrue(uint256(commitment) >> 160 != 0, "upper bytes not zero");
        bytes memory md = _metadata(address(_account()), salt, calls);
        _deliverExpectRevert("TypeCasts: bytes32ToAddress overflow", c + 1, md);
        assertFalse(_delivered(c + 1));
    }

    function test_customRevealIsmWithoutExecution_revealNotDeliveredUntilExecuted()
        public
    {
        CallLib.Call[] memory calls = _hitCalls();
        bytes32 salt = keccak256("salt");
        bytes32 commitment = _hash(salt, calls);
        TestIsm passIsm = new TestIsm();

        (uint32 c, uint32 r, uint256 nonce) = _dispatch(
            commitment,
            address(passIsm),
            CommitmentDeadline.NO_EXPIRY
        );
        _deliver(c, bytes(""));
        OwnableMulticall ica = _account();

        _deliverExpectRevert("ICA: Commitment not executed", r, bytes(""));
        assertFalse(_delivered(r));
        assertTrue(_isPending(ica, commitment, nonce), "pending");

        vm.prank(address(0xBEEF));
        ica.revealAndExecute(calls, salt, nonce);
        assertEq(counter.count(address(ica)), 1);

        _deliver(r, bytes(""));
        assertTrue(_delivered(r));
        assertEq(counter.count(address(ica)), 1);
    }

    function test_customRevealIsmWithoutExecution_commitmentUndelivered_revertsInvalidReveal()
        public
    {
        bytes32 commitment = _hash(keccak256("salt"), _hitCalls());
        TestIsm passIsm = new TestIsm();
        (, uint32 r, ) = _dispatch(
            commitment,
            address(passIsm),
            CommitmentDeadline.NO_EXPIRY
        );

        // Account not deployed yet
        _deliverExpectRevert("ICA: Invalid Reveal", r, bytes(""));
        assertFalse(_delivered(r));
    }

    /// @dev handle's record check: the account is deployed and has no record
    /// for (hash, nonce)
    function test_customRevealIsmWithoutExecution_accountDeployedNoRecord_revertsInvalidReveal()
        public
    {
        bytes32 commitment = _hash(keccak256("salt"), _hitCalls());
        TestIsm passIsm = new TestIsm();
        OwnableMulticall ica = destinationRouter.getDeployedInterchainAccount(
            ORIGIN,
            address(this).addressToBytes32(),
            address(originRouter).addressToBytes32(),
            address(0),
            bytes32(0)
        );
        assertEq(address(ica), address(_account()));

        // COMMITMENT is not delivered
        (, uint32 r, uint256 nonce) = _dispatch(
            commitment,
            address(passIsm),
            CommitmentDeadline.NO_EXPIRY
        );
        _deliverExpectRevert(ERR_INVALID_REVEAL, r, bytes(""));
        assertFalse(_delivered(r));
        assertTrue(_hasNoRecord(ica, commitment, nonce), "no record");
    }

    /// @dev handle checks the record of the REVEAL's own nonce: with nonce 0
    /// executed and nonce 1 pending, REVEAL(1) is not delivered
    function test_customRevealIsmWithoutExecution_revealChecksItsOwnNonce()
        public
    {
        CallLib.Call[] memory calls = _hitCalls();
        bytes32 salt = keccak256("salt");
        bytes32 commitment = _hash(salt, calls);
        TestIsm passIsm = new TestIsm();

        (uint32 c0, uint32 r0, uint256 nonce0) = _dispatch(
            commitment,
            address(passIsm),
            CommitmentDeadline.NO_EXPIRY
        );
        (uint32 c1, uint32 r1, uint256 nonce1) = _dispatch(
            commitment,
            address(passIsm),
            CommitmentDeadline.NO_EXPIRY
        );
        assertEq(nonce0, 0);
        assertEq(nonce1, 1);
        _deliver(c0, bytes(""));
        _deliver(c1, bytes(""));
        OwnableMulticall ica = _account();

        ica.revealAndExecute(calls, salt, nonce0);
        assertTrue(_isExecuted(ica, commitment, nonce0), "nonce 0 executed");
        assertTrue(_isPending(ica, commitment, nonce1), "nonce 1 pending");

        _deliverExpectRevert(ERR_NOT_EXECUTED, r1, bytes(""));
        assertFalse(_delivered(r1));
        assertTrue(_isPending(ica, commitment, nonce1), "nonce 1 pending");

        _deliver(r0, bytes(""));
        assertTrue(_delivered(r0));
        assertEq(counter.count(address(ica)), 1);
    }

    function test_directExecutionFirst_thenRevealDeliveredWithoutRerun()
        public
    {
        CallLib.Call[] memory calls = _hitCalls();
        bytes32 salt = keccak256("salt");
        bytes32 commitment = _hash(salt, calls);

        (uint32 c, uint32 r, uint256 nonce) = _dispatch(commitment);
        _deliver(c, bytes(""));
        OwnableMulticall ica = _account();

        vm.prank(address(0xA11CE));
        ica.revealAndExecute(calls, salt, nonce);
        assertEq(counter.count(address(ica)), 1);

        _deliver(r, _metadata(address(ica), salt, calls));
        assertTrue(_delivered(r));
        assertEq(counter.count(address(ica)), 1);
        assertTrue(_isExecuted(ica, commitment, nonce), "executed");
    }

    function test_deadline_executesUpToAndIncludingDeadline() public {
        CallLib.Call[] memory calls = _hitCalls();
        bytes32 salt = keccak256("salt");
        bytes32 commitment = _hash(salt, calls);
        uint256 deadline = block.timestamp + 100;

        (uint32 c, uint32 r, uint256 nonce) = _dispatch(
            commitment,
            address(0),
            deadline
        );
        _deliver(c, bytes(""));
        OwnableMulticall ica = _account();

        vm.warp(deadline);
        assertTrue(_isPending(ica, commitment, nonce), "pending");
        _deliver(r, _metadata(address(ica), salt, calls));
        assertEq(counter.count(address(ica)), 1);
        assertTrue(_isExecuted(ica, commitment, nonce), "executed");
    }

    function test_deadline_afterDeadline_callsDoNotRun_revealDelivered()
        public
    {
        CallLib.Call[] memory calls = _hitCalls();
        bytes32 salt = keccak256("salt");
        bytes32 commitment = _hash(salt, calls);
        uint256 deadline = block.timestamp + 100;

        (uint32 c, uint32 r, uint256 nonce) = _dispatch(
            commitment,
            address(0),
            deadline
        );
        _deliver(c, bytes(""));
        OwnableMulticall ica = _account();

        vm.warp(deadline + 1);
        assertTrue(_isExpired(ica, commitment, nonce), "expired");

        // Direct execution is a no-op too
        ica.revealAndExecute(calls, salt, nonce);
        assertEq(counter.count(address(ica)), 0);

        _deliver(r, _metadata(address(ica), salt, calls));
        assertTrue(_delivered(r));
        assertEq(counter.count(address(ica)), 0);
        assertTrue(_isExpired(ica, commitment, nonce), "expired");
    }

    function test_deadline_commitmentDeliveredAfterDeadline_acceptedAndRevealDeliverable()
        public
    {
        CallLib.Call[] memory calls = _hitCalls();
        bytes32 salt = keccak256("salt");
        bytes32 commitment = _hash(salt, calls);
        uint256 deadline = block.timestamp + 100;

        (uint32 c, uint32 r, uint256 nonce) = _dispatch(
            commitment,
            address(0),
            deadline
        );
        vm.warp(deadline + 1000);

        _deliver(c, bytes(""));
        assertTrue(_delivered(c));
        OwnableMulticall ica = _account();
        assertTrue(_isExpired(ica, commitment, nonce), "expired");

        _deliver(r, _metadata(address(ica), salt, calls));
        assertTrue(_delivered(r));
        assertEq(counter.count(address(ica)), 0);
    }

    function test_deadline_noExpiry_neverExpires() public {
        CallLib.Call[] memory calls = _hitCalls();
        bytes32 salt = keccak256("salt");
        bytes32 commitment = _hash(salt, calls);

        (uint32 c, uint32 r, uint256 nonce) = _dispatch(commitment);
        _deliver(c, bytes(""));
        OwnableMulticall ica = _account();
        assertEq(
            ica.commitments(commitment, nonce),
            CommitmentDeadline.NO_EXPIRY
        );

        vm.warp(type(uint64).max);
        assertTrue(_isPending(ica, commitment, nonce), "pending");
        _deliver(r, _metadata(address(ica), salt, calls));
        assertEq(counter.count(address(ica)), 1);
    }

    function test_callRemoteCommitReveal_eightArguments_commitmentCarriesNoExpiry()
        public
    {
        bytes32 commitment = _hash(keccak256("salt"), _hitCalls());
        (uint32 c, , uint256 nonce) = _dispatch(commitment);
        assertEq(
            destinationMailbox.inboundMessages(c),
            _handMadeMessage(
                c,
                address(originRouter).addressToBytes32(),
                InterchainAccountMessage.encodeCommitment({
                    _owner: address(this).addressToBytes32(),
                    _ism: bytes32(0),
                    _commitment: commitment,
                    _userSalt: bytes32(0),
                    _commitmentNonce: nonce,
                    _deadline: CommitmentDeadline.NO_EXPIRY
                })
            )
        );
    }

    /// @dev Calls `callRemoteCommitRevealWithDeadline` with `_deadline` and
    /// expects it to revert without taking a nonce or dispatching.
    function _assertDeadlineRejectedAtOrigin(uint256 _deadline) internal {
        uint256 commitmentNonceBefore = originRouter.commitmentNonce();
        uint32 dispatchedBefore = originMailbox.nonce();
        vm.expectRevert("ICA: Invalid deadline");
        originRouter.callRemoteCommitRevealWithDeadline(
            DESTINATION,
            address(destinationRouter).addressToBytes32(),
            bytes32(0),
            bytes32(0),
            bytes(""),
            IPostDispatchHook(address(0)),
            bytes32(0),
            keccak256("commitment"),
            _deadline
        );
        assertEq(originRouter.commitmentNonce(), commitmentNonceBefore);
        assertEq(originMailbox.nonce(), dispatchedBefore);
    }

    function test_callRemoteCommitRevealWithDeadline_zeroDeadline_reverts()
        public
    {
        _assertDeadlineRejectedAtOrigin(CommitmentDeadline.NONE);
    }

    function test_callRemoteCommitRevealWithDeadline_executedDeadline_reverts()
        public
    {
        _assertDeadlineRejectedAtOrigin(CommitmentDeadline.EXECUTED);
    }

    /// @dev Delivers a hand-made COMMITMENT with `_deadline` to the deployed
    /// account of this test contract and expects it to be rejected.
    function _assertDeadlineRejectedAtDestination(uint256 _deadline) internal {
        bytes32 commitment = _hash(keccak256("salt"), _hitCalls());
        OwnableMulticall ica = destinationRouter.getDeployedInterchainAccount(
            ORIGIN,
            address(this).addressToBytes32(),
            address(originRouter).addressToBytes32(),
            address(0),
            bytes32(0)
        );
        bytes memory message = _handMadeMessage(
            503,
            address(originRouter).addressToBytes32(),
            InterchainAccountMessage.encodeCommitment({
                _owner: address(this).addressToBytes32(),
                _ism: bytes32(0),
                _commitment: commitment,
                _userSalt: bytes32(0),
                _commitmentNonce: 0,
                _deadline: _deadline
            })
        );
        vm.expectRevert("ICA: Invalid deadline");
        destinationMailbox.process(bytes(""), message);
        assertFalse(destinationMailbox.delivered(keccak256(message)));
        assertTrue(_hasNoRecord(ica, commitment, 0), "no record");
    }

    function test_handMadeCommitment_zeroDeadline_notDelivered() public {
        _assertDeadlineRejectedAtDestination(CommitmentDeadline.NONE);
    }

    function test_handMadeCommitment_executedDeadline_notDelivered() public {
        _assertDeadlineRejectedAtDestination(CommitmentDeadline.EXECUTED);
    }

    function test_deadline_expiredRecord_keepsDeadlineAfterExecutionAttempts()
        public
    {
        CallLib.Call[] memory calls = _hitCalls();
        bytes32 salt = keccak256("salt");
        bytes32 commitment = _hash(salt, calls);
        uint256 deadline = block.timestamp + 100;

        (uint32 c, uint32 r, uint256 nonce) = _dispatch(
            commitment,
            address(0),
            deadline
        );
        _deliver(c, bytes(""));
        OwnableMulticall ica = _account();
        vm.warp(deadline + 1);

        assertEq(ica.revealAndExecute(calls, salt, nonce), commitment);
        assertEq(ica.commitments(commitment, nonce), deadline);

        _deliver(r, _metadata(address(ica), salt, calls));
        assertTrue(_delivered(r));
        assertEq(ica.commitments(commitment, nonce), deadline);
        assertEq(counter.count(address(ica)), 0);
    }

    function test_revealBeforeCommitment_accountNotDeployed_revertsInvalidReveal_thenSucceeds()
        public
    {
        CallLib.Call[] memory calls = _hitCalls();
        bytes32 salt = keccak256("salt");
        bytes32 commitment = _hash(salt, calls);

        (uint32 c, uint32 r, ) = _dispatch(commitment);
        OwnableMulticall ica = _account();
        bytes memory md = _metadata(address(ica), salt, calls);

        // The metadata names the derived account, which has no code yet: the
        // same reason as a deployed account without the record
        _deliverExpectRevert(ERR_INVALID_REVEAL, r, md);
        assertFalse(_delivered(r));
        assertEq(address(ica).code.length, 0, "account code");

        _deliver(c, bytes(""));
        _deliver(r, md);
        assertTrue(_delivered(r));
        assertEq(counter.count(address(ica)), 1);
    }

    function test_revealBeforeCommitment_accountDeployed_revertsInvalidReveal_thenSucceeds()
        public
    {
        CallLib.Call[] memory calls = _hitCalls();
        bytes32 salt = keccak256("salt");
        bytes32 commitment = _hash(salt, calls);

        // A first commit-reveal deploys the account
        (uint32 c1, uint32 r1, ) = _dispatch(commitment);
        _deliver(c1, bytes(""));
        OwnableMulticall ica = _account();
        bytes memory md = _metadata(address(ica), salt, calls);
        _deliver(r1, md);

        (uint32 c2, uint32 r2, ) = _dispatch(commitment);
        _deliverExpectRevert("ICA: Invalid Reveal", r2, md);

        _deliver(c2, bytes(""));
        _deliver(r2, md);
        assertEq(counter.count(address(ica)), 2);
    }

    function test_revertingCalls_recordStaysPending_laterDeliverySucceeds()
        public
    {
        CallLib.Call[] memory calls = new CallLib.Call[](1);
        calls[0] = CallLib.build(
            address(counter),
            1 ether,
            abi.encodeCall(CallCounter.hit, ())
        );
        bytes32 salt = keccak256("salt");
        bytes32 commitment = _hash(salt, calls);

        (uint32 c, uint32 r, uint256 nonce) = _dispatch(commitment);
        _deliver(c, bytes(""));
        OwnableMulticall ica = _account();
        bytes memory md = _metadata(address(ica), salt, calls);

        _deliverExpectRevert("Address: insufficient balance for call", r, md);
        assertFalse(_delivered(r));
        assertTrue(_isPending(ica, commitment, nonce), "pending");

        vm.deal(address(ica), 1 ether);
        _deliver(r, md);
        assertTrue(_delivered(r));
        assertEq(counter.count(address(ica)), 1);
        assertEq(address(counter).balance, 1 ether);
        assertTrue(_isExecuted(ica, commitment, nonce), "executed");
    }

    function test_handMadeReveal_correctNonce_executesRealCommitment_dispatchedRevealNoop()
        public
    {
        CallLib.Call[] memory calls = _hitCalls();
        bytes32 salt = keccak256("salt");
        bytes32 commitment = _hash(salt, calls);

        (uint32 c, uint32 r, uint256 nonce) = _dispatch(commitment);
        _deliver(c, bytes(""));
        OwnableMulticall ica = _account();
        bytes memory md = _metadata(address(ica), salt, calls);

        bytes memory handMade = _handMadeMessage(
            999,
            address(originRouter).addressToBytes32(),
            InterchainAccountMessage.encodeReveal({
                _ism: bytes32(0),
                _commitment: commitment,
                _accountSalt: _accountSalt(),
                _commitmentNonce: nonce
            })
        );
        destinationMailbox.process(md, handMade);
        assertEq(counter.count(address(ica)), 1);
        assertTrue(_isExecuted(ica, commitment, nonce), "executed");

        _deliver(r, md);
        assertTrue(_delivered(r));
        assertEq(counter.count(address(ica)), 1);
    }

    function test_handMadeReveal_wrongNonce_reverts() public {
        CallLib.Call[] memory calls = _hitCalls();
        bytes32 salt = keccak256("salt");
        bytes32 commitment = _hash(salt, calls);

        (uint32 c, , uint256 nonce) = _dispatch(commitment);
        _deliver(c, bytes(""));
        OwnableMulticall ica = _account();

        bytes memory handMade = _handMadeMessage(
            999,
            address(originRouter).addressToBytes32(),
            InterchainAccountMessage.encodeReveal({
                _ism: bytes32(0),
                _commitment: commitment,
                _accountSalt: _accountSalt(),
                _commitmentNonce: nonce + 1
            })
        );
        vm.expectRevert("ICA: Invalid Reveal");
        destinationMailbox.process(
            _metadata(address(ica), salt, calls),
            handMade
        );
        assertTrue(_isPending(ica, commitment, nonce), "pending");
    }

    /// @dev A REVEAL from another origin sender, naming the account salt,
    /// commitment and nonce of the original record, with a reveal ISM that
    /// accepts without executing.
    function _otherSenderReveal(
        uint32 _msgNonce,
        bytes32 _commitment,
        uint256 _commitmentNonce
    ) internal returns (bytes memory) {
        return
            _handMadeMessage(
                _msgNonce,
                address(0xCAFE).addressToBytes32(),
                InterchainAccountMessage.encodeReveal({
                    _ism: address(new TestIsm()).addressToBytes32(),
                    _commitment: _commitment,
                    _accountSalt: _accountSalt(),
                    _commitmentNonce: _commitmentNonce
                })
            );
    }

    function test_revealFromOtherSender_recordPending_revertsNotExecuted_thenDispatchedExecutesOnce()
        public
    {
        CallLib.Call[] memory calls = _hitCalls();
        bytes32 salt = keccak256("salt");
        bytes32 commitment = _hash(salt, calls);

        (uint32 c, uint32 r, uint256 nonce) = _dispatch(commitment);
        _deliver(c, bytes(""));
        OwnableMulticall ica = _account();

        bytes memory otherReveal = _otherSenderReveal(700, commitment, nonce);
        vm.expectRevert(ERR_NOT_EXECUTED);
        destinationMailbox.process(bytes(""), otherReveal);
        assertFalse(destinationMailbox.delivered(keccak256(otherReveal)));
        assertTrue(_isPending(ica, commitment, nonce), "pending");
        assertEq(counter.count(address(ica)), 0);

        _deliver(r, _metadata(address(ica), salt, calls));
        assertTrue(_delivered(r));
        assertEq(counter.count(address(ica)), 1);
        assertTrue(_isExecuted(ica, commitment, nonce), "executed");
    }

    function test_revealFromOtherSender_recordExecuted_deliveredWithoutRerun()
        public
    {
        CallLib.Call[] memory calls = _hitCalls();
        bytes32 salt = keccak256("salt");
        bytes32 commitment = _hash(salt, calls);

        (uint32 c, uint32 r, uint256 nonce) = _dispatch(commitment);
        _deliver(c, bytes(""));
        OwnableMulticall ica = _account();
        ica.revealAndExecute(calls, salt, nonce);
        assertEq(counter.count(address(ica)), 1);

        bytes memory otherReveal = _otherSenderReveal(701, commitment, nonce);
        destinationMailbox.process(bytes(""), otherReveal);
        assertTrue(destinationMailbox.delivered(keccak256(otherReveal)));
        assertEq(counter.count(address(ica)), 1);

        // The dispatched REVEAL is still deliverable, as a no-op
        _deliver(r, _metadata(address(ica), salt, calls));
        assertTrue(_delivered(r));
        assertEq(counter.count(address(ica)), 1);
        assertTrue(_isExecuted(ica, commitment, nonce), "executed");
    }

    function test_revealFromOtherSender_recordExpired_deliveredCallsNeverRun()
        public
    {
        CallLib.Call[] memory calls = _hitCalls();
        bytes32 salt = keccak256("salt");
        bytes32 commitment = _hash(salt, calls);
        uint256 deadline = block.timestamp + 10;

        (uint32 c, uint32 r, uint256 nonce) = _dispatch(
            commitment,
            address(0),
            deadline
        );
        _deliver(c, bytes(""));
        OwnableMulticall ica = _account();
        vm.warp(deadline + 1);

        bytes memory otherReveal = _otherSenderReveal(702, commitment, nonce);
        destinationMailbox.process(bytes(""), otherReveal);
        assertTrue(destinationMailbox.delivered(keccak256(otherReveal)));

        _deliver(r, _metadata(address(ica), salt, calls));
        assertTrue(_delivered(r));
        assertEq(counter.count(address(ica)), 0);
        assertTrue(_isExpired(ica, commitment, nonce), "expired");
    }

    /// @dev The dispatched REVEAL at `_msgNonce` is the expected one, with
    /// commitment nonce 0
    function _assertRevealBody(
        uint32 _msgNonce,
        address _originRouter,
        address _revealIsm,
        bytes32 _commitment,
        bytes32 _expectedAccountSalt
    ) internal view {
        assertEq(
            destinationMailbox.inboundMessages(_msgNonce),
            _handMadeMessage(
                _msgNonce,
                _originRouter.addressToBytes32(),
                InterchainAccountMessage.encodeReveal({
                    _ism: _revealIsm.addressToBytes32(),
                    _commitment: _commitment,
                    _accountSalt: _expectedAccountSalt,
                    _commitmentNonce: 0
                })
            )
        );
    }

    function test_twoOriginRouters_sameOwnerCommitmentAndNonce_eachRevealChecksOwnRecord()
        public
    {
        CallLib.Call[] memory calls = _hitCalls();
        bytes32 salt = keccak256("salt");
        bytes32 commitment = _hash(salt, calls);
        TestIsm passIsm = new TestIsm();
        InterchainAccountRouter otherRouter = new InterchainAccountRouter(
            address(originMailbox),
            address(0),
            address(this),
            COMMIT_GAS,
            urls
        );

        (uint32 c, uint32 r, ) = _dispatch(
            commitment,
            address(passIsm),
            CommitmentDeadline.NO_EXPIRY
        );
        uint32 otherCommit = destinationMailbox.inboundUnprocessedNonce();
        otherRouter.callRemoteCommitRevealWithDeadline(
            DESTINATION,
            address(destinationRouter).addressToBytes32(),
            bytes32(0),
            address(passIsm).addressToBytes32(),
            bytes(""),
            IPostDispatchHook(address(0)),
            bytes32(0),
            commitment,
            CommitmentDeadline.NO_EXPIRY
        );
        // Both routers took nonce 0
        assertEq(originRouter.commitmentNonce(), 1);
        assertEq(otherRouter.commitmentNonce(), 1);

        // Each REVEAL carries the account salt of its own origin router
        bytes32 otherSalt = _accountSalt(
            address(this).addressToBytes32(),
            address(otherRouter).addressToBytes32(),
            address(0),
            bytes32(0)
        );
        assertTrue(otherSalt != _accountSalt(), "different account salts");
        _assertRevealBody(
            r,
            address(originRouter),
            address(passIsm),
            commitment,
            _accountSalt()
        );
        _assertRevealBody(
            otherCommit + 1,
            address(otherRouter),
            address(passIsm),
            commitment,
            otherSalt
        );

        _deliver(c, bytes(""));
        _deliver(otherCommit, bytes(""));
        OwnableMulticall ica = _account();
        OwnableMulticall otherAccount = destinationRouter
            .getLocalInterchainAccount(
                ORIGIN,
                address(this).addressToBytes32(),
                address(otherRouter).addressToBytes32(),
                address(0),
                bytes32(0)
            );
        assertTrue(address(otherAccount) != address(ica));

        // Neither REVEAL is deliverable while its own record is pending
        _deliverExpectRevert(ERR_NOT_EXECUTED, otherCommit + 1, bytes(""));
        _deliverExpectRevert(ERR_NOT_EXECUTED, r, bytes(""));
        // Executing the other record does not let this REVEAL through
        otherAccount.revealAndExecute(calls, salt, 0);
        _deliverExpectRevert(ERR_NOT_EXECUTED, r, bytes(""));
        _deliver(otherCommit + 1, bytes(""));
        assertTrue(_delivered(otherCommit + 1));
        assertFalse(_delivered(r));
        assertTrue(_isPending(ica, commitment, 0), "pending");

        ica.revealAndExecute(calls, salt, 0);
        _deliver(r, bytes(""));
        assertTrue(_delivered(r));
        assertEq(counter.count(address(ica)), 1);
        assertEq(counter.count(address(otherAccount)), 1);
    }

    /// @dev A second origin domain with the same origin router address and
    /// owner has its own account and record; neither REVEAL passes on the
    /// other's record.
    function test_secondOriginDomain_sameRouterAndOwner_separateRecords()
        public
    {
        uint32 otherOrigin = 3;
        CallLib.Call[] memory calls = _hitCalls();
        bytes32 salt = keccak256("salt");
        bytes32 commitment = _hash(salt, calls);
        TestIsm passIsm = new TestIsm();

        // Real commit-reveal from ORIGIN, commitment nonce 0
        (uint32 c, uint32 r, ) = _dispatch(
            commitment,
            address(passIsm),
            CommitmentDeadline.NO_EXPIRY
        );
        _deliver(c, bytes(""));

        // Hand-made COMMITMENT from the other origin domain with the same
        // router, owner, commitment and commitment nonce
        destinationMailbox.process(
            bytes(""),
            _handMadeMessage(
                otherOrigin,
                600,
                address(originRouter).addressToBytes32(),
                InterchainAccountMessage.encodeCommitment({
                    _owner: address(this).addressToBytes32(),
                    _ism: bytes32(0),
                    _commitment: commitment,
                    _userSalt: bytes32(0),
                    _commitmentNonce: 0,
                    _deadline: CommitmentDeadline.NO_EXPIRY
                })
            )
        );
        OwnableMulticall ica = _account();
        OwnableMulticall otherAccount = destinationRouter
            .getLocalInterchainAccount(
                otherOrigin,
                address(this).addressToBytes32(),
                address(originRouter).addressToBytes32(),
                address(0),
                bytes32(0)
            );
        assertTrue(address(otherAccount) != address(ica));
        assertTrue(_isPending(otherAccount, commitment, 0), "pending");

        // Executing the other domain's record does not let ORIGIN's REVEAL
        // through
        otherAccount.revealAndExecute(calls, salt, 0);
        _deliverExpectRevert(ERR_NOT_EXECUTED, r, bytes(""));

        // The other domain's REVEAL is delivered; ORIGIN's record stays pending
        bytes32 otherAccountSalt = _accountSalt(
            otherOrigin,
            address(this).addressToBytes32(),
            address(originRouter).addressToBytes32(),
            address(0),
            bytes32(0)
        );
        bytes memory otherReveal = _handMadeMessage(
            otherOrigin,
            601,
            address(originRouter).addressToBytes32(),
            InterchainAccountMessage.encodeReveal({
                _ism: address(passIsm).addressToBytes32(),
                _commitment: commitment,
                _accountSalt: otherAccountSalt,
                _commitmentNonce: 0
            })
        );
        destinationMailbox.process(bytes(""), otherReveal);
        assertTrue(destinationMailbox.delivered(keccak256(otherReveal)));
        assertTrue(_isPending(ica, commitment, 0), "pending");

        // ORIGIN's REVEAL is delivered once its own record is executed
        ica.revealAndExecute(calls, salt, 0);
        _deliver(r, bytes(""));
        assertTrue(_delivered(r));
        assertEq(counter.count(address(ica)), 1);
        assertEq(counter.count(address(otherAccount)), 1);
    }

    function test_commitmentFromOtherSender_landsOnOtherAccount() public {
        CallLib.Call[] memory calls = _hitCalls();
        bytes32 salt = keccak256("salt");
        bytes32 commitment = _hash(salt, calls);

        // Real dispatch by another router on the origin, aimed at the
        // destination router. It takes nonce 0, the same nonce the real router uses.
        InterchainAccountRouter otherRouter = new InterchainAccountRouter(
            address(originMailbox),
            address(0),
            address(this),
            COMMIT_GAS,
            urls
        );
        uint32 otherCommit = destinationMailbox.inboundUnprocessedNonce();
        otherRouter.callRemoteCommitReveal(
            DESTINATION,
            address(destinationRouter).addressToBytes32(),
            bytes32(0),
            bytes32(0),
            bytes(""),
            IPostDispatchHook(address(0)),
            bytes32(0),
            commitment
        );
        assertEq(otherRouter.commitmentNonce(), 1);
        _deliver(otherCommit, bytes(""));

        OwnableMulticall otherAccount = destinationRouter
            .getLocalInterchainAccount(
                ORIGIN,
                address(this).addressToBytes32(),
                address(otherRouter).addressToBytes32(),
                address(0),
                bytes32(0)
            );
        OwnableMulticall ica = _account();
        assertTrue(address(otherAccount) != address(ica));
        assertTrue(_isPending(otherAccount, commitment, 0), "pending");
        assertEq(address(ica).code.length, 0, "real account untouched");

        // The real REVEAL for (commitment, 0) is not deliverable yet, also
        // when its metadata names the other account: verify rejects any
        // account other than the real one, so the other record does not run.
        (, uint32 r, uint256 nonce) = _dispatch(commitment);
        assertEq(nonce, 0);
        _deliverExpectRevert(
            ERR_INVALID_ACCOUNT,
            r,
            _metadata(address(otherAccount), salt, calls)
        );
        assertFalse(_delivered(r));
        assertTrue(_isPending(otherAccount, commitment, nonce), "pending");
        assertEq(counter.count(address(otherAccount)), 0);
        assertEq(address(ica).code.length, 0, "real account untouched");
    }

    function test_handMadeCommitment_otherSenderAddress_landsOnOtherAccount()
        public
    {
        bytes32 commitment = _hash(keccak256("salt"), _hitCalls());
        bytes32 otherSender = address(0xCAFE).addressToBytes32();
        bytes memory body = InterchainAccountMessage.encodeCommitment({
            _owner: address(this).addressToBytes32(),
            _ism: bytes32(0),
            _commitment: commitment,
            _userSalt: bytes32(0),
            _commitmentNonce: 1,
            _deadline: CommitmentDeadline.NO_EXPIRY
        });
        destinationMailbox.process(
            bytes(""),
            _handMadeMessage(500, otherSender, body)
        );

        OwnableMulticall otherAccount = destinationRouter
            .getLocalInterchainAccount(
                ORIGIN,
                address(this).addressToBytes32(),
                otherSender,
                address(0),
                bytes32(0)
            );
        assertTrue(_isPending(otherAccount, commitment, 1), "pending");
        assertEq(address(_account()).code.length, 0, "real account untouched");
    }

    function test_handMadeCommitment_otherCommitIsm_landsOnOtherAccount()
        public
    {
        bytes32 commitment = _hash(keccak256("salt"), _hitCalls());
        // An ISM that accepts the message; named as commit ISM in the body
        TestIsm acceptingIsm = new TestIsm();
        bytes memory body = InterchainAccountMessage.encodeCommitment({
            _owner: address(this).addressToBytes32(),
            _ism: address(acceptingIsm).addressToBytes32(),
            _commitment: commitment,
            _userSalt: bytes32(0),
            _commitmentNonce: 1,
            _deadline: CommitmentDeadline.NO_EXPIRY
        });
        destinationMailbox.process(
            bytes(""),
            _handMadeMessage(
                501,
                address(originRouter).addressToBytes32(),
                body
            )
        );

        OwnableMulticall otherAccount = destinationRouter
            .getLocalInterchainAccount(
                ORIGIN,
                address(this).addressToBytes32(),
                address(originRouter).addressToBytes32(),
                address(acceptingIsm),
                bytes32(0)
            );
        assertTrue(address(otherAccount) != address(_account()));
        assertTrue(_isPending(otherAccount, commitment, 1), "pending");
        assertEq(address(_account()).code.length, 0, "real account untouched");
    }

    function test_handMadeCommitment_trailingBytes_ignored() public {
        bytes32 commitment = _hash(keccak256("salt"), _hitCalls());
        uint256 deadline = block.timestamp + 1 days;
        bytes memory body = bytes.concat(
            InterchainAccountMessage.encodeCommitment({
                _owner: address(this).addressToBytes32(),
                _ism: bytes32(0),
                _commitment: commitment,
                _userSalt: bytes32(0),
                _commitmentNonce: 1,
                _deadline: deadline
            }),
            hex"deadbeef"
        );
        destinationMailbox.process(
            bytes(""),
            _handMadeMessage(
                502,
                address(originRouter).addressToBytes32(),
                body
            )
        );

        assertTrue(_isPending(_account(), commitment, 1), "pending");
        assertEq(_account().commitments(commitment, 1), deadline);
    }

    function test_reentry_planCallsAccountExecute_callsRunOnce() public {
        ReentryProbe probe = new ReentryProbe();
        CallLib.Call[] memory calls = new CallLib.Call[](2);
        calls[0] = CallLib.build(
            address(counter),
            0,
            abi.encodeCall(CallCounter.hit, ())
        );
        calls[1] = CallLib.build(
            address(probe),
            0,
            abi.encodeCall(ReentryProbe.reenterAccount, ())
        );
        bytes32 salt = keccak256("salt");
        bytes32 commitment = _hash(salt, calls);

        (uint32 c, uint32 r, uint256 nonce) = _dispatch(commitment);
        _deliver(c, bytes(""));
        OwnableMulticall ica = _account();
        probe.arm(ica, calls, salt, nonce);

        _deliver(r, _metadata(address(ica), salt, calls));
        assertTrue(_delivered(r));
        assertEq(counter.count(address(ica)), 1);
        assertTrue(_isExecuted(ica, commitment, nonce), "executed");
    }

    function test_reentry_planCallsMailboxProcessForSameReveal_callsRunOnce()
        public
    {
        ReentryProbe probe = new ReentryProbe();
        CallLib.Call[] memory calls = new CallLib.Call[](2);
        calls[0] = CallLib.build(
            address(counter),
            0,
            abi.encodeCall(CallCounter.hit, ())
        );
        calls[1] = CallLib.build(
            address(probe),
            0,
            abi.encodeCall(ReentryProbe.reenterMailbox, ())
        );
        bytes32 salt = keccak256("salt");
        bytes32 commitment = _hash(salt, calls);

        (uint32 c, uint32 r, uint256 nonce) = _dispatch(commitment);
        _deliver(c, bytes(""));
        OwnableMulticall ica = _account();
        bytes memory md = _metadata(address(ica), salt, calls);
        probe.armMailbox(
            destinationMailbox,
            md,
            destinationMailbox.inboundMessages(r)
        );

        _deliver(r, md);
        assertTrue(_delivered(r));
        assertEq(counter.count(address(ica)), 1);
        // The inner process stopped at the delivered check
        assertEq(
            probe.mailboxRevertData(),
            abi.encodeWithSignature(
                "Error(string)",
                "Mailbox: already delivered"
            )
        );
        assertTrue(_isExecuted(ica, commitment, nonce), "executed");
    }

    function _aggregationMetadata(
        bytes memory _first,
        bool _includeSecond,
        bytes memory _second
    ) internal pure returns (bytes memory) {
        // Two modules: 16 bytes of (start, end) ranges, then the metadata
        uint32 start0 = 16;
        uint32 end0 = start0 + uint32(_first.length);
        uint32 start1 = _includeSecond ? end0 : 0;
        uint32 end1 = _includeSecond ? end0 + uint32(_second.length) : 0;
        return
            abi.encodePacked(
                start0,
                end0,
                start1,
                end1,
                _first,
                _includeSecond ? _second : bytes("")
            );
    }

    function test_lookupIsmUnderAggregation_executesAndDelivers() public {
        CallLib.Call[] memory calls = _hitCalls();
        bytes32 salt = keccak256("salt");
        bytes32 commitment = _hash(salt, calls);

        StaticAggregationIsmFactory factory = new StaticAggregationIsmFactory();
        address[] memory modules = new address[](2);
        modules[0] = address(destinationRouter.CCIP_READ_ISM());
        modules[1] = address(new TestIsm());
        address aggregation = factory.deploy(modules, 2);

        (uint32 c, uint32 r, uint256 nonce) = _dispatch(
            commitment,
            aggregation,
            CommitmentDeadline.NO_EXPIRY
        );
        _deliver(c, bytes(""));
        OwnableMulticall ica = _account();

        _deliver(
            r,
            _aggregationMetadata(
                _metadata(address(ica), salt, calls),
                true,
                bytes("")
            )
        );
        assertTrue(_delivered(r));
        assertEq(counter.count(address(ica)), 1);
        assertTrue(_isExecuted(ica, commitment, nonce), "executed");
    }

    function test_aggregationThatSkipsLookupIsm_revealNotDelivered() public {
        CallLib.Call[] memory calls = _hitCalls();
        bytes32 salt = keccak256("salt");
        bytes32 commitment = _hash(salt, calls);

        // 1 of 2: the aggregation can verify through the TestIsm alone
        StaticAggregationIsmFactory factory = new StaticAggregationIsmFactory();
        address[] memory modules = new address[](2);
        modules[0] = address(destinationRouter.CCIP_READ_ISM());
        modules[1] = address(new TestIsm());
        address aggregation = factory.deploy(modules, 1);

        (uint32 c, uint32 r, uint256 nonce) = _dispatch(
            commitment,
            aggregation,
            CommitmentDeadline.NO_EXPIRY
        );
        _deliver(c, bytes(""));
        OwnableMulticall ica = _account();

        // Metadata only for the TestIsm (module 1)
        bytes memory md = abi.encodePacked(
            uint32(0),
            uint32(0),
            uint32(16),
            uint32(16)
        );
        _deliverExpectRevert("ICA: Commitment not executed", r, md);
        assertFalse(_delivered(r));
        assertTrue(_isPending(ica, commitment, nonce), "pending");
    }

    // Caller's view of the existing overloads
    function test_existingOverloads_stillDispatchCommitReveal() public {
        CallLib.Call[] memory calls = _hitCalls();
        bytes32 salt = keccak256("salt");
        bytes32 commitment = _hash(salt, calls);
        OwnableMulticall ica = _account();
        bytes memory md = _metadata(address(ica), salt, calls);

        // 3-argument overload
        uint32 n = destinationMailbox.inboundUnprocessedNonce();
        originRouter.callRemoteCommitReveal(DESTINATION, commitment, 100_000);
        _deliver(n, bytes(""));
        _deliver(n + 1, md);
        assertEq(counter.count(address(ica)), 1);

        // 7-argument overload
        n = destinationMailbox.inboundUnprocessedNonce();
        originRouter.callRemoteCommitReveal(
            DESTINATION,
            address(destinationRouter).addressToBytes32(),
            bytes32(0),
            bytes(""),
            IPostDispatchHook(address(0)),
            bytes32(0),
            commitment
        );
        _deliver(n, bytes(""));
        _deliver(n + 1, md);
        assertEq(counter.count(address(ica)), 2);
        assertEq(originRouter.commitmentNonce(), 2);
    }

    function test_setCommitment_executedRecord_reverts() public {
        CallLib.Call[] memory calls = _hitCalls();
        bytes32 salt = keccak256("salt");
        bytes32 commitment = _hash(salt, calls);
        (uint32 c, , uint256 nonce) = _dispatch(commitment);
        _deliver(c, bytes(""));
        OwnableMulticall ica = _account();
        ica.revealAndExecute(calls, salt, nonce);
        assertTrue(_isExecuted(ica, commitment, nonce), "executed");

        vm.prank(address(destinationRouter));
        vm.expectRevert("ICA: Commitment already set");
        ica.setCommitment(commitment, nonce, CommitmentDeadline.NO_EXPIRY);
        assertTrue(_isExecuted(ica, commitment, nonce), "executed");
    }

    function test_setCommitment_expiredRecord_reverts() public {
        bytes32 commitment = _hash(keccak256("salt"), _hitCalls());
        uint256 deadline = block.timestamp + 10;
        (uint32 c, , uint256 nonce) = _dispatch(
            commitment,
            address(0),
            deadline
        );
        _deliver(c, bytes(""));
        OwnableMulticall ica = _account();
        vm.warp(deadline + 1);
        assertTrue(_isExpired(ica, commitment, nonce), "expired");

        vm.prank(address(destinationRouter));
        vm.expectRevert("ICA: Commitment already set");
        ica.setCommitment(commitment, nonce, CommitmentDeadline.NO_EXPIRY);
        assertEq(ica.commitments(commitment, nonce), deadline);
    }

    /// @dev Called on the account directly, with no record for (hash, nonce):
    /// reverts before running any call
    function test_revealAndExecute_deployedAccountNoRecord_revertsInvalidReveal()
        public
    {
        CallLib.Call[] memory calls = _hitCalls();
        bytes32 salt = keccak256("salt");
        bytes32 commitment = _hash(salt, calls);
        OwnableMulticall ica = destinationRouter.getDeployedInterchainAccount(
            ORIGIN,
            address(this).addressToBytes32(),
            address(originRouter).addressToBytes32(),
            address(0),
            bytes32(0)
        );
        assertTrue(_hasNoRecord(ica, commitment, 0), "no record");

        vm.expectCall(address(counter), abi.encodeCall(CallCounter.hit, ()), 0);
        vm.expectRevert(ERR_INVALID_REVEAL);
        ica.revealAndExecute(calls, salt, 0);
        assertEq(counter.count(address(ica)), 0);
        assertTrue(_hasNoRecord(ica, commitment, 0), "no record");
    }

    function _verifyExpectInvalidMessageType(bytes memory _body) internal {
        assertEq(_body.length, InterchainAccountMessage.REVEAL_MESSAGE_LENGTH);
        CallLib.Call[] memory calls = _hitCalls();
        bytes32 salt = keccak256("salt");
        bytes memory message = _handMadeMessage(
            600,
            address(originRouter).addressToBytes32(),
            _body
        );
        bytes memory md = _metadata(address(_account()), salt, calls);
        CommitmentReadIsm lookupIsm = destinationRouter.CCIP_READ_ISM();
        vm.expectRevert("ICA: Invalid message type");
        lookupIsm.verify(md, message);
    }

    function test_lookupIsmVerify_commitmentBodyOfRevealLength_revertsInvalidMessageType()
        public
    {
        bytes32 salt = keccak256("salt");
        // A COMMITMENT body without nonce and deadline has the REVEAL length
        _verifyExpectInvalidMessageType(
            abi.encodePacked(
                InterchainAccountMessage.MessageType.COMMITMENT,
                address(this).addressToBytes32(),
                bytes32(0),
                bytes32(0),
                _hash(salt, _hitCalls())
            )
        );
    }

    function test_lookupIsmVerify_callsBodyOfRevealLength_revertsInvalidMessageType()
        public
    {
        _verifyExpectInvalidMessageType(
            abi.encodePacked(
                InterchainAccountMessage.MessageType.CALLS,
                new bytes(InterchainAccountMessage.REVEAL_MESSAGE_LENGTH - 1)
            )
        );
    }

    /// @dev Every type byte above the enum range (3 to 255) panics in the enum
    /// conversion of `messageType`, in route (through the mailbox) and in handle
    function test_unknownTypeByte_notDelivered_revertsEnumConversion() public {
        bytes32 sender = address(originRouter).addressToBytes32();
        for (uint256 t = 3; t <= 255; t++) {
            bytes memory body = abi.encodePacked(uint8(t), new bytes(128));
            bytes memory message = _handMadeMessage(900, sender, body);

            vm.expectRevert(stdError.enumConversionError);
            destinationMailbox.process(bytes(""), message);
            assertFalse(destinationMailbox.delivered(keccak256(message)));

            vm.prank(address(destinationMailbox));
            vm.expectRevert(stdError.enumConversionError);
            destinationRouter.handle(ORIGIN, sender, body);
        }
    }

    // ============ Short and over-long bodies ============

    /// @dev Processes a hand-built message and expects empty revert data, as
    /// from reading a body field past the end of the body
    function _processExpectEmptyRevert(
        bytes memory _message,
        bytes memory _md
    ) internal {
        try destinationMailbox.process(_md, _message) {
            fail();
        } catch (bytes memory reason) {
            assertEq(reason.length, 0, "revert data");
        }
        assertFalse(destinationMailbox.delivered(keccak256(_message)));
    }

    /// @dev COMMITMENT body without nonce and deadline
    function _shortCommitmentBody() internal view returns (bytes memory) {
        return
            abi.encodePacked(
                InterchainAccountMessage.MessageType.COMMITMENT,
                address(this).addressToBytes32(),
                bytes32(0),
                bytes32(0),
                keccak256("commitment")
            );
    }

    /// @dev REVEAL body without account salt and nonce, default lookup ISM
    function test_shortRevealBody_rejectedByLookupIsm() public {
        CallLib.Call[] memory calls = _hitCalls();
        bytes32 salt = keccak256("salt");
        bytes memory body = abi.encodePacked(
            InterchainAccountMessage.MessageType.REVEAL,
            bytes32(0),
            _hash(salt, calls)
        );
        assertEq(body.length, 65);
        bytes memory message = _handMadeMessage(
            700,
            address(originRouter).addressToBytes32(),
            body
        );
        bytes memory md = _metadata(address(_account()), salt, calls);
        vm.expectRevert("ICA: Invalid message length");
        destinationMailbox.process(md, message);
        assertFalse(destinationMailbox.delivered(keccak256(message)));
    }

    /// @dev REVEAL body of a pending commitment with one trailing byte,
    /// default lookup ISM
    function test_overLongRevealBody_rejectedByLookupIsm() public {
        CallLib.Call[] memory calls = _hitCalls();
        bytes32 salt = keccak256("salt");
        bytes32 commitment = _hash(salt, calls);
        (uint32 c, , uint256 nonce) = _dispatch(commitment);
        _deliver(c, bytes(""));
        bytes memory body = abi.encodePacked(
            InterchainAccountMessage.MessageType.REVEAL,
            bytes32(0),
            commitment,
            _accountSalt(),
            nonce,
            uint8(0)
        );
        assertEq(
            body.length,
            InterchainAccountMessage.REVEAL_MESSAGE_LENGTH + 1
        );
        bytes memory message = _handMadeMessage(
            701,
            address(originRouter).addressToBytes32(),
            body
        );
        bytes memory md = _metadata(address(_account()), salt, calls);
        vm.expectRevert("ICA: Invalid message length");
        destinationMailbox.process(md, message);
        assertFalse(destinationMailbox.delivered(keccak256(message)));
        assertTrue(_isPending(_account(), commitment, nonce), "pending");
        assertEq(counter.count(address(_account())), 0);
    }

    function test_shortCommitmentBody_accountDeployed_notDelivered() public {
        // Deployed up front: with tracing on (-vvv), forge replaces the empty
        // revert data after a zero code-size check with a diagnostic string
        OwnableMulticall ica = destinationRouter.getDeployedInterchainAccount(
            ORIGIN,
            address(this).addressToBytes32(),
            address(originRouter).addressToBytes32(),
            address(0),
            bytes32(0)
        );
        bytes memory body = _shortCommitmentBody();
        assertEq(body.length, 129);
        // Reading the nonce past the end of the body reverts without data
        _processExpectEmptyRevert(
            _handMadeMessage(
                702,
                address(originRouter).addressToBytes32(),
                body
            ),
            bytes("")
        );
        assertTrue(_hasNoRecord(ica, keccak256("commitment"), 0), "no record");
    }

    function test_shortCommitmentBody_accountNotDeployed_notDelivered() public {
        bytes memory body = _shortCommitmentBody();
        assertEq(body.length, 129);
        bytes memory message = _handMadeMessage(
            703,
            address(originRouter).addressToBytes32(),
            body
        );
        // Any revert is accepted: with tracing on (-vvv), forge replaces the
        // empty revert data after a zero code-size check with a string
        vm.expectRevert();
        destinationMailbox.process(bytes(""), message);
        assertFalse(destinationMailbox.delivered(keccak256(message)));
        assertEq(address(_account()).code.length, 0, "account code");
    }

    function test_commitmentBodyWithoutDeadline_accountDeployed_notDelivered()
        public
    {
        OwnableMulticall ica = destinationRouter.getDeployedInterchainAccount(
            ORIGIN,
            address(this).addressToBytes32(),
            address(originRouter).addressToBytes32(),
            address(0),
            bytes32(0)
        );
        bytes memory body = abi.encodePacked(
            _shortCommitmentBody(),
            uint256(0)
        );
        assertEq(body.length, 161);
        // Reading the deadline past the end of the body reverts without data
        _processExpectEmptyRevert(
            _handMadeMessage(
                704,
                address(originRouter).addressToBytes32(),
                body
            ),
            bytes("")
        );
        assertTrue(_hasNoRecord(ica, keccak256("commitment"), 0), "no record");
    }

    /// @dev REVEAL body without account salt and nonce, verified by an ISM
    /// that accepts
    function test_shortRevealBody_customIsm_notDelivered() public {
        TestIsm passIsm = new TestIsm();
        bytes memory body = abi.encodePacked(
            InterchainAccountMessage.MessageType.REVEAL,
            address(passIsm).addressToBytes32(),
            keccak256("commitment")
        );
        assertEq(body.length, 65);
        // Reading the account salt past the end of the body reverts without data
        _processExpectEmptyRevert(
            _handMadeMessage(
                705,
                address(originRouter).addressToBytes32(),
                body
            ),
            bytes("")
        );
    }

    /// @dev REVEAL body without nonce, verified by an ISM that accepts
    function test_revealBodyWithoutNonce_customIsm_accountDeployed_notDelivered()
        public
    {
        TestIsm passIsm = new TestIsm();
        destinationRouter.getDeployedInterchainAccount(
            ORIGIN,
            address(this).addressToBytes32(),
            address(originRouter).addressToBytes32(),
            address(0),
            bytes32(0)
        );
        bytes memory body = abi.encodePacked(
            InterchainAccountMessage.MessageType.REVEAL,
            address(passIsm).addressToBytes32(),
            keccak256("commitment"),
            _accountSalt()
        );
        assertEq(body.length, 97);
        // Reading the nonce past the end of the body reverts without data
        _processExpectEmptyRevert(
            _handMadeMessage(
                706,
                address(originRouter).addressToBytes32(),
                body
            ),
            bytes("")
        );
    }
}

/// @dev Full and minimal routers, CALLS in both directions
contract IcaFullMinimalCallsTest is IcaCommitRevealBase {
    using TypeCasts for address;

    function test_calls_fullToMinimal_accountMatchesPrediction() public {
        MinimalInterchainAccountRouter minimalDestination = new MinimalInterchainAccountRouter(
                address(destinationMailbox),
                address(0),
                address(this)
            );
        address predicted = originRouter.getRemoteInterchainAccount(
            address(this),
            address(minimalDestination),
            address(0),
            bytes32(0)
        );
        uint32 n = destinationMailbox.inboundUnprocessedNonce();
        originRouter.callRemoteWithOverrides(
            DESTINATION,
            address(minimalDestination).addressToBytes32(),
            bytes32(0),
            _hitCalls()
        );
        _deliver(n, bytes(""));
        assertEq(counter.count(predicted), 1);
    }

    function test_calls_minimalToFull_accountMatchesPrediction() public {
        MinimalInterchainAccountRouter minimalOrigin = new MinimalInterchainAccountRouter(
                address(originMailbox),
                address(0),
                address(this)
            );
        address predicted = minimalOrigin.getRemoteInterchainAccount(
            address(this),
            address(destinationRouter),
            address(0),
            bytes32(0)
        );
        uint32 n = destinationMailbox.inboundUnprocessedNonce();
        minimalOrigin.callRemoteWithOverrides(
            DESTINATION,
            address(destinationRouter).addressToBytes32(),
            bytes32(0),
            _hitCalls(),
            bytes("")
        );
        _deliver(n, bytes(""));
        assertEq(counter.count(predicted), 1);
    }
}

/// @dev The origin hook starts another commit-reveal on the router during
/// the outer COMMITMENT dispatch, or during the outer REVEAL dispatch.
contract IcaCommitRevealHookReentryTest is IcaCommitRevealBase {
    using TypeCasts for address;

    bytes32 internal constant OUTER_COMMITMENT = keccak256("outer");
    uint256 internal constant PRE_EXISTING_BALANCE = 3 ether;

    receive() external payable {}

    /// @dev Dispatches the outer commit-reveal with 1 ether and returns the
    /// hook and the origin mailbox nonce of the first dispatch.
    function _dispatchWithReenteringHook(
        uint256 _reenterAt
    ) internal returns (ReenteringCommitRevealHook hook, uint32 firstNonce) {
        hook = new ReenteringCommitRevealHook();
        vm.deal(address(hook), 1 ether);
        hook.arm(
            originRouter,
            DESTINATION,
            address(destinationRouter).addressToBytes32(),
            _reenterAt,
            0.1 ether
        );
        vm.deal(address(originRouter), PRE_EXISTING_BALANCE);
        firstNonce = originMailbox.nonce();

        uint256 balanceBefore = address(this).balance;
        originRouter.callRemoteCommitRevealWithDeadline{value: 1 ether}(
            DESTINATION,
            address(destinationRouter).addressToBytes32(),
            bytes32(0),
            bytes32(0),
            bytes(""),
            IPostDispatchHook(address(hook)),
            bytes32(0),
            OUTER_COMMITMENT,
            CommitmentDeadline.NO_EXPIRY
        );

        assertEq(
            address(originRouter).balance,
            PRE_EXISTING_BALANCE,
            "pre-existing router balance"
        );
        assertEq(originRouter.commitmentNonce(), 2);
        // The hook refunds half of what it gets. The COMMITMENT's 0.5 ether
        // refund funds the REVEAL, whose 0.25 ether refund returns to the
        // caller.
        assertEq(
            balanceBefore - address(this).balance,
            0.75 ether,
            "caller net cost"
        );
    }

    function _outerCommitmentBody() internal view returns (bytes memory) {
        return
            InterchainAccountMessage.encodeCommitment({
                _owner: address(this).addressToBytes32(),
                _ism: bytes32(0),
                _commitment: OUTER_COMMITMENT,
                _userSalt: bytes32(0),
                _commitmentNonce: 0,
                _deadline: CommitmentDeadline.NO_EXPIRY
            });
    }

    function _outerRevealBody() internal view returns (bytes memory) {
        return
            InterchainAccountMessage.encodeReveal({
                _ism: bytes32(0),
                _commitment: OUTER_COMMITMENT,
                _accountSalt: _accountSalt(),
                _commitmentNonce: 0
            });
    }

    function _innerCommitmentBody(
        ReenteringCommitRevealHook _hook
    ) internal view returns (bytes memory) {
        return
            InterchainAccountMessage.encodeCommitment({
                _owner: address(_hook).addressToBytes32(),
                _ism: bytes32(0),
                _commitment: _hook.INNER_COMMITMENT(),
                _userSalt: _hook.INNER_USER_SALT(),
                _commitmentNonce: 1,
                _deadline: CommitmentDeadline.NO_EXPIRY
            });
    }

    function _innerRevealBody(
        ReenteringCommitRevealHook _hook
    ) internal view returns (bytes memory) {
        return
            InterchainAccountMessage.encodeReveal({
                _ism: bytes32(0),
                _commitment: _hook.INNER_COMMITMENT(),
                _accountSalt: _accountSalt(
                    address(_hook).addressToBytes32(),
                    address(originRouter).addressToBytes32(),
                    address(0),
                    _hook.INNER_USER_SALT()
                ),
                _commitmentNonce: 1
            });
    }

    /// @dev The inbound message at `_inboundIndex` is the message from the
    /// origin router with origin mailbox nonce `_originNonce` and `_body`.
    function _assertInbound(
        uint32 _inboundIndex,
        uint32 _originNonce,
        bytes memory _body
    ) internal view {
        assertEq(
            destinationMailbox.inboundMessages(_inboundIndex),
            _handMadeMessage(
                _originNonce,
                address(originRouter).addressToBytes32(),
                _body
            )
        );
    }

    // The mock mailbox queues a message for the destination after its hooks
    // ran, so a message dispatched from a hook is queued before the message
    // whose hook dispatched it.

    function test_hookReentersDuringCommitment_eachPairKeepsItsNonceAndSalt()
        public
    {
        uint32 i = destinationMailbox.inboundUnprocessedNonce();
        (
            ReenteringCommitRevealHook hook,
            uint32 n
        ) = _dispatchWithReenteringHook(1);

        _assertInbound(i, n + 1, _innerCommitmentBody(hook));
        _assertInbound(i + 1, n + 2, _innerRevealBody(hook));
        _assertInbound(i + 2, n, _outerCommitmentBody());
        _assertInbound(i + 3, n + 3, _outerRevealBody());
        assertEq(destinationMailbox.inboundUnprocessedNonce(), i + 4);
    }

    function test_hookReentersDuringReveal_eachPairKeepsItsNonceAndSalt()
        public
    {
        uint32 i = destinationMailbox.inboundUnprocessedNonce();
        (
            ReenteringCommitRevealHook hook,
            uint32 n
        ) = _dispatchWithReenteringHook(2);

        _assertInbound(i, n, _outerCommitmentBody());
        _assertInbound(i + 1, n + 2, _innerCommitmentBody(hook));
        _assertInbound(i + 2, n + 3, _innerRevealBody(hook));
        _assertInbound(i + 3, n + 1, _outerRevealBody());
        assertEq(destinationMailbox.inboundUnprocessedNonce(), i + 4);
    }
}

/// @dev Gas of the destination legs. Run with --isolate so every top-level
/// call is its own transaction. Numbers are logged.
contract IcaCommitRevealGasTest is IcaCommitRevealBase {
    using TypeCasts for address;

    function _commitmentBody(
        bytes32 _commitment,
        uint256 _commitmentNonce,
        uint256 _deadline
    ) internal view returns (bytes memory) {
        return
            InterchainAccountMessage.encodeCommitment({
                _owner: address(this).addressToBytes32(),
                _ism: bytes32(0),
                _commitment: _commitment,
                _userSalt: bytes32(0),
                _commitmentNonce: _commitmentNonce,
                _deadline: _deadline
            });
    }

    function _handleGas(
        address _router,
        bytes memory _body
    ) internal returns (uint256) {
        vm.prank(address(destinationMailbox));
        InterchainAccountRouter(payable(_router)).handle(
            ORIGIN,
            address(originRouter).addressToBytes32(),
            _body
        );
        return vm.lastCallGas().gasTotalUsed;
    }

    function test_gas_handleCommitment() public {
        uint256 fresh = _handleGas(
            address(destinationRouter),
            _commitmentBody(keccak256("a"), 1, CommitmentDeadline.NO_EXPIRY)
        );
        uint256 existing = _handleGas(
            address(destinationRouter),
            _commitmentBody(keccak256("b"), 2, CommitmentDeadline.NO_EXPIRY)
        );
        uint256 existingDeadline = _handleGas(
            address(destinationRouter),
            _commitmentBody(keccak256("c"), 3, block.timestamp + 1 days)
        );
        emit log_named_uint("COMMIT_TX_GAS_USAGE (production)", COMMIT_GAS);
        emit log_named_uint(
            "handle(COMMITMENT), account deployed in call",
            fresh
        );
        emit log_named_uint("handle(COMMITMENT), account exists", existing);
        emit log_named_uint(
            "handle(COMMITMENT), account exists, deadline",
            existingDeadline
        );
    }

    function test_gas_processReveal() public {
        CallLib.Call[] memory calls = _hitCalls();
        bytes32 salt = keccak256("salt");
        bytes32 commitment = _hash(salt, calls);

        (uint32 c, uint32 r, ) = _dispatch(commitment);
        _deliver(c, bytes(""));
        uint256 commitProcess = vm.lastCallGas().gasTotalUsed;
        _deliver(r, _metadata(address(_account()), salt, calls));
        uint256 revealProcess = vm.lastCallGas().gasTotalUsed;

        // Second COMMITMENT on the account that now exists
        (uint32 c2, , ) = _dispatch(keccak256("second"));
        _deliver(c2, bytes(""));
        uint256 commitExisting = vm.lastCallGas().gasTotalUsed;

        emit log_named_uint(
            "process(COMMITMENT), account exists",
            commitExisting
        );
        emit log_named_uint("process(REVEAL), one call", revealProcess);
        emit log_named_uint(
            "process(COMMITMENT), account deployed",
            commitProcess
        );
    }
}
