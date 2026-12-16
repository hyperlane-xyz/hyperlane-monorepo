// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.24;

import "forge-std/Test.sol";

import {IAvatar, IAvatarV130, IAvatarV141, IZodiacModifier, IModuleGuard} from "../../contracts/interfaces/zodiac/IAvatar.sol";
import {IZodiacHyperlaneModule} from "../../contracts/interfaces/zodiac/IZodiacHyperlaneModule.sol";
import {ISafe} from "../../contracts/interfaces/ISafe.sol";
import {IGasOracle} from "../../contracts/interfaces/IGasOracle.sol";
import {IInterchainSecurityModule} from "../../contracts/interfaces/IInterchainSecurityModule.sol";
import {IPostDispatchHook} from "../../contracts/interfaces/hooks/IPostDispatchHook.sol";
import {ZodiacHyperlaneMessage} from "../../contracts/middleware/zodiac/libs/ZodiacHyperlaneMessage.sol";
import {ZodiacHyperlaneModule} from "../../contracts/middleware/zodiac/ZodiacHyperlaneModule.sol";
import {ReentrancyGuardTransient} from "../../contracts/libs/ReentrancyGuardTransient.sol";
import {MinimalProxy} from "../../contracts/libs/MinimalProxy.sol";
import {Message} from "../../contracts/libs/Message.sol";
import {TypeCasts} from "../../contracts/libs/TypeCasts.sol";
import {StandardHookMetadata} from "../../contracts/hooks/libs/StandardHookMetadata.sol";
import {StaticAggregationHookFactory} from "../../contracts/hooks/aggregation/StaticAggregationHookFactory.sol";
import {InterchainGasPaymaster} from "../../contracts/hooks/igp/InterchainGasPaymaster.sol";
import {StorageGasOracle} from "../../contracts/hooks/igp/StorageGasOracle.sol";
import {MerkleTreeHook} from "../../contracts/hooks/MerkleTreeHook.sol";
import {DomainRoutingHook} from "../../contracts/hooks/routing/DomainRoutingHook.sol";
import {MockMailbox} from "../../contracts/mock/MockMailbox.sol";
import {MockToken} from "../../contracts/mock/MockToken.sol";
import {TestIsm} from "../../contracts/test/TestIsm.sol";
import {TestPostDispatchHook} from "../../contracts/test/TestPostDispatchHook.sol";
import {TransparentUpgradeableProxy} from "../../contracts/upgrade/TransparentUpgradeableProxy.sol";
import {ProxyAdmin} from "../../contracts/upgrade/ProxyAdmin.sol";
import {IERC165} from "@openzeppelin/contracts/utils/introspection/IERC165.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

contract MockZodiacSafe is IAvatarV141 {
    address internal constant SENTINEL_MODULES = address(0x1);

    mapping(address module => address nextModule) internal _modules;
    uint256 public counter;
    bytes32 public delegatedSlot;

    constructor() {
        _modules[SENTINEL_MODULES] = SENTINEL_MODULES;
    }

    receive() external payable {}

    function enableModule(address _module) external override {
        require(
            _module != address(0) && _module != SENTINEL_MODULES,
            "Invalid module"
        );
        require(_modules[_module] == address(0), "Already enabled");
        _modules[_module] = _modules[SENTINEL_MODULES];
        _modules[SENTINEL_MODULES] = _module;
        emit EnabledModule(_module);
    }

    function disableModule(
        address _prevModule,
        address _module
    ) external override {
        require(
            _module != address(0) && _module != SENTINEL_MODULES,
            "Invalid module"
        );
        require(_modules[_prevModule] == _module, "Invalid prevModule");
        _modules[_prevModule] = _modules[_module];
        _modules[_module] = address(0);
        emit DisabledModule(_module);
    }

    function isModuleEnabled(
        address _module
    ) public view override returns (bool) {
        return _module != SENTINEL_MODULES && _modules[_module] != address(0);
    }

    function getModulesPaginated(
        address _start,
        uint256 _pageSize
    ) external view override returns (address[] memory _array, address _next) {
        _array = new address[](_pageSize);
        uint256 count = 0;
        _next = _modules[_start];
        while (
            _next != address(0) &&
            _next != SENTINEL_MODULES &&
            count < _pageSize
        ) {
            _array[count] = _next;
            _next = _modules[_next];
            count++;
        }
        assembly {
            mstore(_array, count)
        }
    }

    function execTransactionFromModule(
        address _to,
        uint256 _value,
        bytes memory _data,
        ISafe.Operation _operation
    ) public override returns (bool _success) {
        (_success, ) = execTransactionFromModuleReturnData(
            _to,
            _value,
            _data,
            _operation
        );
    }

    function execTransactionFromModuleReturnData(
        address _to,
        uint256 _value,
        bytes memory _data,
        ISafe.Operation _operation
    ) public override returns (bool _success, bytes memory _returnData) {
        require(isModuleEnabled(msg.sender), "Module not authorized");
        if (_operation == ISafe.Operation.DelegateCall) {
            (_success, _returnData) = _to.delegatecall(_data);
        } else {
            (_success, _returnData) = _to.call{value: _value}(_data);
        }
        if (_success) {
            emit ExecutionFromModuleSuccess(msg.sender);
        } else {
            emit ExecutionFromModuleFailure(msg.sender);
        }
    }

    function execDirect(
        address _to,
        uint256 _value,
        bytes calldata _data
    ) external payable returns (bytes memory _returnData) {
        bool ok;
        (ok, _returnData) = _to.call{value: _value}(_data);
        if (!ok) {
            assembly {
                revert(add(_returnData, 0x20), mload(_returnData))
            }
        }
    }
}

contract MockZodiacModifier is IZodiacModifier, IAvatarV130 {
    address public override avatar;
    address public override target;
    mapping(address module => bool enabled) public override isModuleEnabled;
    uint256 public forwardedCount;

    constructor(address _avatar, address _target) {
        avatar = _avatar;
        target = _target;
    }

    function setAvatar(address _avatar) external {
        avatar = _avatar;
    }

    function setTarget(address _target) external {
        target = _target;
    }

    function enableModule(address _module) external override {
        isModuleEnabled[_module] = true;
        emit EnabledModule(_module);
    }

    function disableModule(address, address _module) external override {
        isModuleEnabled[_module] = false;
        emit DisabledModule(_module);
    }

    function getModulesPaginated(
        address,
        uint256
    ) external pure override returns (address[] memory, address) {
        return (new address[](0), address(0x1));
    }

    function execTransactionFromModule(
        address _to,
        uint256 _value,
        bytes memory _data,
        ISafe.Operation _operation
    ) external override returns (bool _success) {
        require(isModuleEnabled[msg.sender], "Modifier: unauthorized module");
        forwardedCount++;
        return
            IAvatar(target).execTransactionFromModule(
                _to,
                _value,
                _data,
                _operation
            );
    }

    function execTransactionFromModuleReturnData(
        address _to,
        uint256 _value,
        bytes memory _data,
        ISafe.Operation _operation
    ) external override returns (bool _success, bytes memory _returnData) {
        require(isModuleEnabled[msg.sender], "Modifier: unauthorized module");
        forwardedCount++;
        return
            IAvatar(target).execTransactionFromModuleReturnData(
                _to,
                _value,
                _data,
                _operation
            );
    }
}

contract MockZodiacDelayModifier is IZodiacModifier, IAvatarV130 {
    address public override avatar;
    address public override target;
    uint256 public txCooldown = 3600;
    uint256 public txNonce;
    uint256 public queueNonce;
    mapping(address module => bool enabled) public override isModuleEnabled;
    mapping(uint256 nonce => bytes32 txHash) public txHashes;

    constructor(address _avatar, address _target) {
        avatar = _avatar;
        target = _target;
    }

    function enableModule(address _module) external override {
        isModuleEnabled[_module] = true;
        emit EnabledModule(_module);
    }

    function disableModule(address, address _module) external override {
        isModuleEnabled[_module] = false;
        emit DisabledModule(_module);
    }

    function getModulesPaginated(
        address,
        uint256
    ) external pure override returns (address[] memory, address) {
        return (new address[](0), address(0x1));
    }

    function execTransactionFromModule(
        address _to,
        uint256 _value,
        bytes memory _data,
        ISafe.Operation _operation
    ) public override returns (bool) {
        require(isModuleEnabled[msg.sender], "Delay: unauthorized module");
        txHashes[txNonce] = keccak256(
            abi.encode(_to, _value, _data, _operation)
        );
        txNonce++;
        return true;
    }

    function execTransactionFromModuleReturnData(
        address _to,
        uint256 _value,
        bytes memory _data,
        ISafe.Operation _operation
    ) external override returns (bool, bytes memory) {
        return (execTransactionFromModule(_to, _value, _data, _operation), "");
    }
}

contract MockCustomQueueModifier is IZodiacModifier, IAvatarV130 {
    address public override avatar;
    address public override target;
    uint256 public queuedCount;
    mapping(address module => bool enabled) public override isModuleEnabled;
    mapping(uint256 index => bytes32 digest) public queuedDigests;

    constructor(address _avatar, address _target) {
        avatar = _avatar;
        target = _target;
    }

    function enableModule(address _module) external override {
        isModuleEnabled[_module] = true;
        emit EnabledModule(_module);
    }

    function disableModule(address, address _module) external override {
        isModuleEnabled[_module] = false;
        emit DisabledModule(_module);
    }

    function getModulesPaginated(
        address,
        uint256
    ) external pure override returns (address[] memory, address) {
        return (new address[](0), address(0x1));
    }

    function execTransactionFromModule(
        address _to,
        uint256 _value,
        bytes memory _data,
        ISafe.Operation _operation
    ) public override returns (bool) {
        require(isModuleEnabled[msg.sender], "Queue: unauthorized module");
        queuedDigests[queuedCount++] = keccak256(
            abi.encode(_to, _value, _data, _operation)
        );
        return true;
    }

    function execTransactionFromModuleReturnData(
        address _to,
        uint256 _value,
        bytes memory _data,
        ISafe.Operation _operation
    ) external override returns (bool, bytes memory) {
        return (execTransactionFromModule(_to, _value, _data, _operation), "");
    }
}

contract MockRetargetingModuleGuard is IModuleGuard {
    MockZodiacModifier public immutable modifierToRetarget;
    address public immutable newTarget;

    constructor(MockZodiacModifier _modifier, address _newTarget) {
        modifierToRetarget = _modifier;
        newTarget = _newTarget;
    }

    function supportsInterface(
        bytes4 _interfaceId
    ) external pure override returns (bool) {
        return
            _interfaceId == type(IModuleGuard).interfaceId ||
            _interfaceId == type(IERC165).interfaceId;
    }

    function checkModuleTransaction(
        address,
        uint256,
        bytes memory,
        ISafe.Operation,
        address
    ) external override returns (bytes32) {
        modifierToRetarget.setTarget(newTarget);
        return bytes32(uint256(1));
    }

    function checkAfterModuleExecution(bytes32, bool) external override {}
}

contract MockUnsupportedAmountRoutingHook is IPostDispatchHook {
    function hookType() external pure override returns (uint8) {
        return uint8(IPostDispatchHook.HookTypes.AMOUNT_ROUTING);
    }

    function supportsMetadata(
        bytes calldata
    ) external pure override returns (bool) {
        return true;
    }

    function quoteDispatch(
        bytes calldata,
        bytes calldata
    ) external pure override returns (uint256) {
        return 5 ether;
    }

    function postDispatch(
        bytes calldata,
        bytes calldata
    ) external payable override {}
}

contract MockUsdtLikeToken is MockToken {
    function approve(
        address spender,
        uint256 amount
    ) public override returns (bool) {
        if (amount != 0 && allowance(msg.sender, spender) != 0) {
            revert("USDT: non-zero to non-zero approve");
        }
        return super.approve(spender, amount);
    }
}

contract MockModuleGuard is IModuleGuard {
    address public blockedTarget;
    bool public failPostCheck;
    uint256 public preChecks;
    uint256 public postChecks;
    bytes32 public lastGuardHash;

    function setBlockedTarget(address _blocked) external {
        blockedTarget = _blocked;
    }

    function setFailPostCheck(bool _fail) external {
        failPostCheck = _fail;
    }

    function supportsInterface(
        bytes4 _interfaceId
    ) external pure override returns (bool) {
        return
            _interfaceId == type(IModuleGuard).interfaceId ||
            _interfaceId == type(IERC165).interfaceId;
    }

    function checkModuleTransaction(
        address _to,
        uint256 _value,
        bytes memory _data,
        ISafe.Operation _operation,
        address _module
    ) external override returns (bytes32 _moduleTxHash) {
        require(_to != blockedTarget, "Guard: target blocked");
        preChecks++;
        _moduleTxHash = keccak256(
            abi.encode(_to, _value, _data, _operation, _module, preChecks)
        );
        lastGuardHash = _moduleTxHash;
    }

    function checkAfterModuleExecution(
        bytes32 _txHash,
        bool _success
    ) external override {
        require(!failPostCheck, "Guard: post-check failed");
        require(_txHash == lastGuardHash && _success, "Guard: hash mismatch");
        postChecks++;
    }
}

contract NonGuardContract {
    function supportsInterface(bytes4) external pure returns (bool) {
        return false;
    }
}

contract RevertingTarget {
    uint256 public valueRecorded;
    address public lastCaller;

    function record(uint256 _val) external payable {
        valueRecorded += _val;
        lastCaller = msg.sender;
    }

    function alwaysRevert() external pure {
        revert("Target reverted");
    }
}

contract DelegateCallWriter {
    mapping(address module => address nextModule) internal _dummyModules;
    uint256 public dummyCounter;
    bytes32 public delegatedSlot;

    function writeSlot(bytes32 _tag) external {
        delegatedSlot = _tag;
    }
}

contract MockReentrantMailbox {
    ZodiacHyperlaneModule public module;
    uint32 public origin;
    bytes32 public sender;
    bytes public payload;

    function localDomain() external pure returns (uint32) {
        return 42161;
    }

    function configure(
        ZodiacHyperlaneModule _module,
        uint32 _origin,
        bytes32 _sender,
        bytes memory _payload
    ) external {
        module = _module;
        origin = _origin;
        sender = _sender;
        payload = _payload;
    }

    function triggerInitial() external {
        module.handle(origin, sender, payload);
    }

    function reenterFromAvatar() external {
        module.handle(origin, sender, payload);
    }
}

contract RevertingGuardContract {
    function supportsInterface(bytes4) external pure returns (bool) {
        revert("ERC165 reverted");
    }
}

contract MockERC20FeeHook is IPostDispatchHook {
    using StandardHookMetadata for bytes;
    using Message for bytes;

    IERC20 public immutable feeToken;
    uint256 public immutable flatFee;
    uint256 public lastObservedAllowance;
    uint256[] public observedAllowances;

    constructor(IERC20 _feeToken, uint256 _flatFee) {
        feeToken = _feeToken;
        flatFee = _flatFee;
    }

    function observedAllowanceCount() external view returns (uint256) {
        return observedAllowances.length;
    }

    function hookType() external pure override returns (uint8) {
        return uint8(IPostDispatchHook.HookTypes.INTERCHAIN_GAS_PAYMASTER);
    }

    function supportsMetadata(
        bytes calldata
    ) external pure override returns (bool) {
        return true;
    }

    function quoteDispatch(
        bytes calldata,
        bytes calldata
    ) external view override returns (uint256) {
        return flatFee;
    }

    function postDispatch(
        bytes calldata _metadata,
        bytes calldata _message
    ) external payable override {
        require(_metadata.feeToken() == address(feeToken), "wrong fee token");
        address sender = _message.senderAddress();
        uint256 currentAllowance = feeToken.allowance(sender, address(this));
        lastObservedAllowance = currentAllowance;
        observedAllowances.push(currentAllowance);
        require(
            feeToken.transferFrom(sender, address(this), flatFee),
            "transferFrom failed"
        );
    }
}

contract ZodiacHyperlaneModuleTest is Test {
    using TypeCasts for address;
    using TypeCasts for bytes32;
    using Message for bytes;

    uint32 internal constant ORIGIN_DOMAIN = 1;
    uint32 internal constant DEST_DOMAIN = 42161;
    uint32 internal constant ALT_VM_DOMAIN = 1399811149;

    MockMailbox internal originMailbox;
    MockMailbox internal destMailbox;
    MockMailbox internal altMailbox;

    MockZodiacSafe internal originSafe;
    MockZodiacSafe internal destSafe;
    ZodiacHyperlaneModule internal originModule;
    ZodiacHyperlaneModule internal destModule;

    TestPostDispatchHook internal originHook;
    TestIsm internal defaultModuleIsm;
    RevertingTarget internal callTarget;
    MockToken internal token;

    function setUp() public {
        originMailbox = new MockMailbox(ORIGIN_DOMAIN);
        destMailbox = new MockMailbox(DEST_DOMAIN);
        altMailbox = new MockMailbox(ALT_VM_DOMAIN);

        originMailbox.addRemoteMailbox(DEST_DOMAIN, destMailbox);
        destMailbox.addRemoteMailbox(ORIGIN_DOMAIN, originMailbox);
        altMailbox.addRemoteMailbox(DEST_DOMAIN, destMailbox);

        originSafe = new MockZodiacSafe();
        destSafe = new MockZodiacSafe();

        originHook = new TestPostDispatchHook();
        defaultModuleIsm = new TestIsm();
        callTarget = new RevertingTarget();
        token = new MockToken();

        originModule = new ZodiacHyperlaneModule(address(originMailbox));
        destModule = new ZodiacHyperlaneModule(address(destMailbox));

        IZodiacHyperlaneModule.ControllerConfig[]
            memory originInit = new IZodiacHyperlaneModule.ControllerConfig[](
                0
            );
        originModule.initialize(
            address(this),
            address(originSafe),
            address(originSafe),
            address(originHook),
            address(defaultModuleIsm),
            originInit
        );

        IZodiacHyperlaneModule.ControllerConfig[]
            memory destInit = new IZodiacHyperlaneModule.ControllerConfig[](2);
        destInit[0] = IZodiacHyperlaneModule.ControllerConfig({
            domain: ORIGIN_DOMAIN,
            controller: address(originSafe).addressToBytes32()
        });
        destInit[1] = IZodiacHyperlaneModule.ControllerConfig({
            domain: ORIGIN_DOMAIN,
            controller: address(originModule).addressToBytes32()
        });
        destModule.initialize(
            address(destSafe),
            address(destSafe),
            address(destSafe),
            address(0),
            address(defaultModuleIsm),
            destInit
        );

        originSafe.enableModule(address(originModule));
        destSafe.enableModule(address(destModule));

        originModule.setRemoteModule(
            DEST_DOMAIN,
            address(destModule).addressToBytes32()
        );
    }

    function formatRawMessage(
        uint8 _version,
        uint32 _nonce,
        uint32 _origin,
        bytes32 _sender,
        uint32 _destination,
        bytes32 _recipient,
        bytes calldata _body
    ) external pure returns (bytes memory) {
        return
            Message.formatMessage(
                _version,
                _nonce,
                _origin,
                _sender,
                _destination,
                _recipient,
                _body
            );
    }

    function test_initializationAndMetadata() public view {
        assertEq(originModule.owner(), address(this));
        assertEq(destModule.owner(), address(destSafe));
        assertEq(destModule.avatar(), address(destSafe));
        assertEq(destModule.target(), address(destSafe));
        assertFalse(destModule.paused());
        assertFalse(destModule.delegateCallAllowed());
        assertEq(
            address(destModule.interchainSecurityModule()),
            address(destModule)
        );
        assertEq(
            destModule.moduleType(),
            uint8(IInterchainSecurityModule.Types.ROUTING)
        );
        assertTrue(bytes(destModule.PACKAGE_VERSION()).length > 0);
        assertTrue(
            destModule.isAuthorizedController(
                ORIGIN_DOMAIN,
                address(originSafe)
            )
        );
        assertTrue(
            destModule.isAuthorizedController(
                ORIGIN_DOMAIN,
                address(originModule).addressToBytes32()
            )
        );
        bytes32[] memory ctrls = destModule.controllers(ORIGIN_DOMAIN);
        assertEq(ctrls.length, 2);
        uint32[] memory configuredDomains = destModule.domains();
        assertEq(configuredDomains.length, 1);
        assertEq(configuredDomains[0], ORIGIN_DOMAIN);
    }

    function test_zodiacFactoryCloneSetUpAndTransparentProxy() public {
        ZodiacHyperlaneModule masterCopy = new ZodiacHyperlaneModule(
            address(destMailbox)
        );

        // Deploy EIP-1167 MinimalProxy (Zodiac ModuleProxyFactory pattern)
        bytes memory cloneCode = MinimalProxy.bytecode(address(masterCopy));
        address cloneAddr;
        assembly {
            cloneAddr := create(0, add(cloneCode, 0x20), mload(cloneCode))
        }
        ZodiacHyperlaneModule zodiacClone = ZodiacHyperlaneModule(cloneAddr);

        IZodiacHyperlaneModule.ControllerConfig[]
            memory ctrls = new IZodiacHyperlaneModule.ControllerConfig[](1);
        ctrls[0] = IZodiacHyperlaneModule.ControllerConfig({
            domain: ORIGIN_DOMAIN,
            controller: address(originSafe).addressToBytes32()
        });
        bytes memory initParams = abi.encode(
            address(destSafe),
            address(destSafe),
            address(destSafe),
            address(0),
            address(defaultModuleIsm),
            ctrls
        );
        zodiacClone.setUp(initParams);
        assertEq(zodiacClone.owner(), address(destSafe));
        assertEq(zodiacClone.avatar(), address(destSafe));
        assertTrue(
            zodiacClone.isAuthorizedController(
                ORIGIN_DOMAIN,
                address(originSafe)
            )
        );

        // Re-initialization must fail
        vm.expectRevert("Initializable: contract is already initialized");
        zodiacClone.setUp(initParams);

        // Deploy behind TransparentUpgradeableProxy
        ProxyAdmin proxyAdmin = new ProxyAdmin();
        TransparentUpgradeableProxy tup = new TransparentUpgradeableProxy(
            address(masterCopy),
            address(proxyAdmin),
            abi.encodeCall(
                ZodiacHyperlaneModule.initialize,
                (
                    address(this),
                    address(destSafe),
                    address(destSafe),
                    address(0),
                    address(0),
                    ctrls
                )
            )
        );
        ZodiacHyperlaneModule proxied = ZodiacHyperlaneModule(address(tup));
        assertEq(proxied.avatar(), address(destSafe));
        assertEq(address(proxied.mailbox()), address(destMailbox));
    }

    function test_initializeValidationReverts() public {
        IZodiacHyperlaneModule.ControllerConfig[]
            memory empty = new IZodiacHyperlaneModule.ControllerConfig[](0);

        ZodiacHyperlaneModule m1 = new ZodiacHyperlaneModule(
            address(destMailbox)
        );
        vm.expectRevert(IZodiacHyperlaneModule.InvalidOwner.selector);
        m1.initialize(
            address(0),
            address(destSafe),
            address(destSafe),
            address(0),
            address(0),
            empty
        );

        vm.expectRevert(IZodiacHyperlaneModule.InvalidAvatar.selector);
        m1.initialize(
            address(this),
            address(0),
            address(destSafe),
            address(0),
            address(0),
            empty
        );

        // EOA avatar (even when target == avatar) must be rejected at setup
        address eoaAvatar = address(0xE0A1);
        vm.expectRevert(IZodiacHyperlaneModule.InvalidAvatar.selector);
        m1.initialize(
            address(this),
            eoaAvatar,
            eoaAvatar,
            address(0),
            address(0),
            empty
        );

        vm.expectRevert(IZodiacHyperlaneModule.InvalidTarget.selector);
        m1.initialize(
            address(this),
            address(destSafe),
            address(0),
            address(0),
            address(0),
            empty
        );

        vm.expectRevert(
            abi.encodeWithSelector(
                IZodiacHyperlaneModule.InvalidIsm.selector,
                address(m1)
            )
        );
        m1.initialize(
            address(this),
            address(destSafe),
            address(destSafe),
            address(0),
            address(m1),
            empty
        );
    }

    function test_directSafeMailboxDispatchSingleAndBatch() public {
        token.mint(address(destSafe), 1000 ether);
        vm.deal(address(destSafe), 5 ether);

        address recipient = address(0xBEEF);

        IZodiacHyperlaneModule.Tx[]
            memory txs = new IZodiacHyperlaneModule.Tx[](2);
        txs[0] = IZodiacHyperlaneModule.Tx({
            to: address(token),
            value: 0,
            data: abi.encodeCall(token.transfer, (recipient, 250 ether)),
            operation: ISafe.Operation.Call
        });
        txs[1] = IZodiacHyperlaneModule.Tx({
            to: address(callTarget),
            value: 1.5 ether,
            data: abi.encodeCall(RevertingTarget.record, (42)),
            operation: ISafe.Operation.Call
        });

        bytes memory body = destModule.encodeMessage(
            address(destSafe).addressToBytes32(),
            txs
        );

        originSafe.execDirect(
            address(originMailbox),
            0,
            abi.encodeWithSignature(
                "dispatch(uint32,bytes32,bytes)",
                DEST_DOMAIN,
                address(destModule).addressToBytes32(),
                body
            )
        );

        destMailbox.processNextInboundMessage();

        assertEq(token.balanceOf(recipient), 250 ether);
        assertEq(token.balanceOf(address(destSafe)), 750 ether);
        assertEq(callTarget.valueRecorded(), 42);
        assertEq(callTarget.lastCaller(), address(destSafe));
        assertEq(address(callTarget).balance, 1.5 ether);
        assertEq(destModule.executedBatchCount(), 1);
    }

    function test_bidirectionalSafeModuleDispatchAndQuoting() public {
        originHook.setFee(0.05 ether);
        vm.deal(address(originSafe), 1 ether);
        token.mint(address(destSafe), 500 ether);

        IZodiacHyperlaneModule.Tx[]
            memory txs = new IZodiacHyperlaneModule.Tx[](1);
        txs[0] = IZodiacHyperlaneModule.Tx({
            to: address(token),
            value: 0,
            data: abi.encodeCall(token.transfer, (address(0xCAFE), 125 ether)),
            operation: ISafe.Operation.Call
        });

        uint256 fee = originModule.quoteDispatch(DEST_DOMAIN, txs);
        assertEq(fee, 0.05 ether);

        // Unauthorized caller cannot dispatch through originModule
        vm.deal(address(0xBAD), 1 ether);
        vm.prank(address(0xBAD));
        vm.expectRevert(
            abi.encodeWithSelector(
                IZodiacHyperlaneModule.UnauthorizedDispatcher.selector,
                address(0xBAD)
            )
        );
        originModule.dispatchTransactions{value: fee}(DEST_DOMAIN, txs);

        // Unconfigured destination reverts cleanly
        vm.expectRevert(
            abi.encodeWithSelector(
                IZodiacHyperlaneModule.NoRemoteModuleConfigured.selector,
                uint32(9999)
            )
        );
        originModule.quoteDispatch(9999, txs);

        vm.expectRevert(
            abi.encodeWithSelector(
                IZodiacHyperlaneModule.NoRemoteModuleConfigured.selector,
                uint32(9999)
            )
        );
        originModule.dispatchTransactions(9999, txs);

        // Origin Safe dispatches single transaction via dispatchTransaction
        originSafe.execDirect(
            address(originModule),
            fee,
            abi.encodeCall(
                ZodiacHyperlaneModule.dispatchTransaction,
                (
                    DEST_DOMAIN,
                    address(token),
                    0,
                    abi.encodeCall(
                        token.transfer,
                        (address(0xCAFE), 125 ether)
                    ),
                    ISafe.Operation.Call
                )
            )
        );

        destMailbox.processNextInboundMessage();
        assertEq(token.balanceOf(address(0xCAFE)), 125 ether);

        // Owner can also dispatch batch via dispatchTransactions
        vm.deal(address(this), fee);
        originModule.dispatchTransactions{value: fee}(DEST_DOMAIN, txs);
        destMailbox.processNextInboundMessage();
        assertEq(token.balanceOf(address(0xCAFE)), 250 ether);
        assertEq(destModule.executedBatchCount(), 2);
    }

    function test_erc20FeeTokenDispatchPreservesPreExistingBalance() public {
        MockToken feeToken = new MockToken();
        MockERC20FeeHook erc20Hook = new MockERC20FeeHook(
            IERC20(address(feeToken)),
            10 ether
        );

        // Pre-seed originModule with unrelated feeToken balance to verify balance preservation
        // without granting any standing unlimited approval beforehand
        feeToken.mint(address(originModule), 77 ether);
        feeToken.mint(address(this), 50 ether);
        feeToken.approve(address(originModule), type(uint256).max);
        assertEq(
            feeToken.allowance(address(originModule), address(erc20Hook)),
            0
        );

        IZodiacHyperlaneModule.Tx[]
            memory txs = new IZodiacHyperlaneModule.Tx[](1);
        txs[0] = IZodiacHyperlaneModule.Tx({
            to: address(callTarget),
            value: 0,
            data: abi.encodeCall(RevertingTarget.record, (9)),
            operation: ISafe.Operation.Call
        });

        bytes memory hookMetadata = StandardHookMetadata.formatWithFeeToken(
            0,
            200_000,
            address(this),
            address(feeToken)
        );

        uint256 quoted = originModule.quoteDispatch(
            DEST_DOMAIN,
            address(destModule).addressToBytes32(),
            bytes32(0),
            txs,
            hookMetadata,
            erc20Hook
        );
        assertEq(quoted, 10 ether);

        originModule.dispatchTransactions(
            DEST_DOMAIN,
            address(destModule).addressToBytes32(),
            bytes32(0),
            txs,
            hookMetadata,
            erc20Hook
        );

        assertEq(feeToken.balanceOf(address(originModule)), 77 ether);
        assertEq(feeToken.balanceOf(address(this)), 40 ether);
        assertEq(
            feeToken.allowance(address(originModule), address(erc20Hook)),
            0
        );

        destMailbox.processNextInboundMessage();
        assertEq(callTarget.valueRecorded(), 9);
    }

    function test_nonEvmBytes32ControllerAuthorizationAndDomainCleanup()
        public
    {
        // 32-byte non-EVM controller (non-zero upper 12 bytes, e.g. Solana/CosmWasm)
        bytes32 solanaMultisig = keccak256("solana.squads.vault.authority");

        vm.startPrank(address(destSafe));
        destModule.authorizeController(ALT_VM_DOMAIN, solanaMultisig);
        vm.stopPrank();

        assertTrue(
            destModule.isAuthorizedController(ALT_VM_DOMAIN, solanaMultisig)
        );
        assertEq(destModule.domains().length, 2);

        IZodiacHyperlaneModule.Tx[]
            memory txs = new IZodiacHyperlaneModule.Tx[](1);
        txs[0] = IZodiacHyperlaneModule.Tx({
            to: address(callTarget),
            value: 0,
            data: abi.encodeCall(RevertingTarget.record, (777)),
            operation: ISafe.Operation.Call
        });
        bytes memory body = ZodiacHyperlaneMessage.encodeMemory(
            bytes32(0),
            txs
        );
        bytes memory rawMsg = this.formatRawMessage(
            destMailbox.VERSION(),
            0,
            ALT_VM_DOMAIN,
            solanaMultisig,
            DEST_DOMAIN,
            address(destModule).addressToBytes32(),
            body
        );
        destMailbox.process("", rawMsg);
        assertEq(callTarget.valueRecorded(), 777);

        // Revoking removes ALT_VM_DOMAIN from domains()
        vm.prank(address(destSafe));
        destModule.revokeController(ALT_VM_DOMAIN, solanaMultisig);
        assertFalse(
            destModule.isAuthorizedController(ALT_VM_DOMAIN, solanaMultisig)
        );
        assertEq(destModule.domains().length, 1);

        // Subsequent message from revoked non-EVM controller must revert
        bytes memory rawMsg2 = this.formatRawMessage(
            destMailbox.VERSION(),
            1,
            ALT_VM_DOMAIN,
            solanaMultisig,
            DEST_DOMAIN,
            address(destModule).addressToBytes32(),
            body
        );
        vm.expectRevert(
            abi.encodeWithSelector(
                IZodiacHyperlaneModule.UnauthorizedController.selector,
                ALT_VM_DOMAIN,
                solanaMultisig
            )
        );
        destMailbox.process("", rawMsg2);
    }

    function test_delegateCallPolicyDefaultDenyAndExplicitOptIn() public {
        DelegateCallWriter writer = new DelegateCallWriter();
        bytes32 tag = keccak256("safe.delegatecall.tag");

        IZodiacHyperlaneModule.Tx[]
            memory txs = new IZodiacHyperlaneModule.Tx[](1);
        txs[0] = IZodiacHyperlaneModule.Tx({
            to: address(writer),
            value: 0,
            data: abi.encodeCall(DelegateCallWriter.writeSlot, (tag)),
            operation: ISafe.Operation.DelegateCall
        });

        originModule.dispatchTransactions(DEST_DOMAIN, txs);

        // Blocked by default!
        vm.expectRevert(
            abi.encodeWithSelector(
                IZodiacHyperlaneModule.DelegateCallNotAllowed.selector,
                0,
                address(writer)
            )
        );
        destMailbox.processInboundMessage(0);

        // Safe explicitly enables DelegateCall
        vm.prank(address(destSafe));
        destModule.setDelegateCallAllowed(true);
        assertTrue(destModule.delegateCallAllowed());

        // Now message 0 executes cleanly in Safe's storage context
        destMailbox.processInboundMessage(0);
        assertEq(destSafe.delegatedSlot(), tag);
    }

    function test_stackedZodiacModifierAndModuleGuard() public {
        MockZodiacModifier rolesMod = new MockZodiacModifier(
            address(destSafe),
            address(destSafe)
        );
        destSafe.enableModule(address(rolesMod));
        rolesMod.enableModule(address(destModule));

        MockModuleGuard moduleGuard = new MockModuleGuard();
        NonGuardContract badGuard = new NonGuardContract();

        vm.startPrank(address(destSafe));
        destModule.setTarget(address(rolesMod));

        // Reject EOA and non-IModuleGuard contracts
        vm.expectRevert(
            abi.encodeWithSelector(
                IZodiacHyperlaneModule.InvalidModuleGuard.selector,
                address(0x1234)
            )
        );
        destModule.setGuard(address(0x1234));

        vm.expectRevert(
            abi.encodeWithSelector(
                IZodiacHyperlaneModule.InvalidModuleGuard.selector,
                address(badGuard)
            )
        );
        destModule.setGuard(address(badGuard));

        destModule.setGuard(address(moduleGuard));
        vm.stopPrank();

        assertEq(destModule.guard(), address(moduleGuard));

        IZodiacHyperlaneModule.Tx[]
            memory txs = new IZodiacHyperlaneModule.Tx[](1);
        txs[0] = IZodiacHyperlaneModule.Tx({
            to: address(callTarget),
            value: 0,
            data: abi.encodeCall(RevertingTarget.record, (55)),
            operation: ISafe.Operation.Call
        });

        originModule.dispatchTransactions(DEST_DOMAIN, txs);

        // Block target in guard -> reverts
        moduleGuard.setBlockedTarget(address(callTarget));
        vm.expectRevert("Guard: target blocked");
        destMailbox.processInboundMessage(0);

        // Unblock target, fail post-check -> reverts
        moduleGuard.setBlockedTarget(address(0));
        moduleGuard.setFailPostCheck(true);
        vm.expectRevert("Guard: post-check failed");
        destMailbox.processInboundMessage(0);

        // Allow both -> flows through ZodiacHyperlaneModule -> MockZodiacModifier -> MockZodiacSafe!
        moduleGuard.setFailPostCheck(false);
        destMailbox.processInboundMessage(0);
        assertEq(rolesMod.forwardedCount(), 1);
        assertEq(moduleGuard.preChecks(), 1);
        assertEq(moduleGuard.postChecks(), 1);
        assertEq(callTarget.valueRecorded(), 55);

        // Clearing guard with address(0) works
        vm.prank(address(destSafe));
        destModule.setGuard(address(0));
        assertEq(destModule.guard(), address(0));
    }

    function test_atomicBatchRollbackAndNativeValueForwarding() public {
        IZodiacHyperlaneModule.Tx[]
            memory failingBatch = new IZodiacHyperlaneModule.Tx[](2);
        failingBatch[0] = IZodiacHyperlaneModule.Tx({
            to: address(callTarget),
            value: 1 ether,
            data: abi.encodeCall(RevertingTarget.record, (100)),
            operation: ISafe.Operation.Call
        });
        failingBatch[1] = IZodiacHyperlaneModule.Tx({
            to: address(callTarget),
            value: 0,
            data: abi.encodeCall(RevertingTarget.alwaysRevert, ()),
            operation: ISafe.Operation.Call
        });

        originModule.dispatchTransactions(DEST_DOMAIN, failingBatch);

        vm.deal(address(this), 2 ether);
        vm.expectRevert(
            abi.encodeWithSelector(
                IZodiacHyperlaneModule.ModuleTransactionFailed.selector,
                1,
                address(callTarget),
                0,
                ISafe.Operation.Call
            )
        );
        destMailbox.processInboundMessage{value: 1 ether}(0);

        // Entire batch rolled back: Tx[0] state & ETH not persisted
        assertEq(callTarget.valueRecorded(), 0);
        assertEq(address(destSafe).balance, 0);
        assertEq(address(destModule).balance, 0);

        // Valid value-forwarding batch leaves 0 ETH in module and funds Safe execution
        IZodiacHyperlaneModule.Tx[]
            memory validBatch = new IZodiacHyperlaneModule.Tx[](1);
        validBatch[0] = IZodiacHyperlaneModule.Tx({
            to: address(callTarget),
            value: 1 ether,
            data: abi.encodeCall(RevertingTarget.record, (100)),
            operation: ISafe.Operation.Call
        });
        originModule.dispatchTransactions(DEST_DOMAIN, validBatch);
        destMailbox.processInboundMessage{value: 1 ether}(1);

        assertEq(callTarget.valueRecorded(), 100);
        assertEq(address(callTarget).balance, 1 ether);
        assertEq(address(destModule).balance, 0);
    }

    function test_reentrancyGuardAndSelfGovernanceMidBatchPause() public {
        MockReentrantMailbox reentrantMailbox = new MockReentrantMailbox();
        MockZodiacSafe reentrantAvatar = new MockZodiacSafe();
        ZodiacHyperlaneModule guardedMod = new ZodiacHyperlaneModule(
            address(reentrantMailbox)
        );
        IZodiacHyperlaneModule.ControllerConfig[]
            memory initC = new IZodiacHyperlaneModule.ControllerConfig[](1);
        initC[0] = IZodiacHyperlaneModule.ControllerConfig({
            domain: ORIGIN_DOMAIN,
            controller: address(originModule).addressToBytes32()
        });
        guardedMod.initialize(
            address(this),
            address(reentrantAvatar),
            address(reentrantAvatar),
            address(0),
            address(0),
            initC
        );
        reentrantAvatar.enableModule(address(guardedMod));

        IZodiacHyperlaneModule.Tx[]
            memory attackBatch = new IZodiacHyperlaneModule.Tx[](1);
        attackBatch[0] = IZodiacHyperlaneModule.Tx({
            to: address(reentrantMailbox),
            value: 0,
            data: abi.encodeCall(MockReentrantMailbox.reenterFromAvatar, ()),
            operation: ISafe.Operation.Call
        });
        bytes memory reenterPayload = ZodiacHyperlaneMessage.encodeMemory(
            bytes32(0),
            attackBatch
        );
        reentrantMailbox.configure(
            guardedMod,
            ORIGIN_DOMAIN,
            address(originModule).addressToBytes32(),
            reenterPayload
        );

        // Reentrant handle() from the mailbox itself fails inside Avatar call -> ModuleTransactionFailed
        vm.expectRevert(
            abi.encodeWithSelector(
                IZodiacHyperlaneModule.ModuleTransactionFailed.selector,
                0,
                address(reentrantMailbox),
                0,
                ISafe.Operation.Call
            )
        );
        reentrantMailbox.triggerInitial();

        IZodiacHyperlaneModule.Tx[]
            memory dummy = new IZodiacHyperlaneModule.Tx[](1);
        dummy[0] = IZodiacHyperlaneModule.Tx({
            to: address(callTarget),
            value: 0,
            data: abi.encodeCall(RevertingTarget.record, (1)),
            operation: ISafe.Operation.Call
        });

        // Cross-chain Safe self-governance: Tx[0] authorizes a new controller, Tx[1] pauses module!
        address newController = address(0x7777);
        IZodiacHyperlaneModule.Tx[]
            memory govBatch = new IZodiacHyperlaneModule.Tx[](2);
        govBatch[0] = IZodiacHyperlaneModule.Tx({
            to: address(destModule),
            value: 0,
            data: abi.encodeWithSignature(
                "authorizeController(uint32,address)",
                ORIGIN_DOMAIN,
                newController
            ),
            operation: ISafe.Operation.Call
        });
        govBatch[1] = IZodiacHyperlaneModule.Tx({
            to: address(destModule),
            value: 0,
            data: abi.encodeCall(ZodiacHyperlaneModule.pause, ()),
            operation: ISafe.Operation.Call
        });
        originModule.dispatchTransactions(DEST_DOMAIN, govBatch);
        destMailbox.processInboundMessage(0);

        assertTrue(
            destModule.isAuthorizedController(ORIGIN_DOMAIN, newController)
        );
        assertTrue(destModule.paused());

        // While paused, inbound messages revert ModulePaused
        originModule.dispatchTransactions(DEST_DOMAIN, dummy);
        vm.expectRevert(IZodiacHyperlaneModule.ModulePaused.selector);
        destMailbox.processInboundMessage(1);

        // Mid-batch pause: if Tx[0] pauses, Tx[1] in the SAME batch immediately reverts!
        vm.prank(address(destSafe));
        destModule.unpause();
        assertFalse(destModule.paused());

        IZodiacHyperlaneModule.Tx[]
            memory midPauseBatch = new IZodiacHyperlaneModule.Tx[](2);
        midPauseBatch[0] = IZodiacHyperlaneModule.Tx({
            to: address(destModule),
            value: 0,
            data: abi.encodeCall(ZodiacHyperlaneModule.pause, ()),
            operation: ISafe.Operation.Call
        });
        midPauseBatch[1] = IZodiacHyperlaneModule.Tx({
            to: address(callTarget),
            value: 0,
            data: abi.encodeCall(RevertingTarget.record, (999)),
            operation: ISafe.Operation.Call
        });
        originModule.dispatchTransactions(DEST_DOMAIN, midPauseBatch);
        vm.expectRevert(IZodiacHyperlaneModule.ModulePaused.selector);
        destMailbox.processInboundMessage(2);
        assertFalse(destModule.paused());
    }

    function test_fourTierIsmRoutingHierarchyAndGuards() public {
        TestIsm senderIsm = new TestIsm();
        TestIsm domainIsm = new TestIsm();

        IZodiacHyperlaneModule.Tx[]
            memory txs = new IZodiacHyperlaneModule.Tx[](1);
        txs[0] = IZodiacHyperlaneModule.Tx({
            to: address(callTarget),
            value: 0,
            data: abi.encodeCall(RevertingTarget.record, (1)),
            operation: ISafe.Operation.Call
        });
        bytes memory body = ZodiacHyperlaneMessage.encodeMemory(
            bytes32(0),
            txs
        );
        bytes memory sampleMsg = originMailbox.buildMessage(
            address(originSafe),
            DEST_DOMAIN,
            address(destModule).addressToBytes32(),
            body
        );

        // Tier 3 initially active (defaultModuleIsm)
        assertEq(
            address(destModule.route(sampleMsg)),
            address(defaultModuleIsm)
        );

        // Clear module ISM -> Tier 4 fallback to destMailbox.defaultIsm()
        vm.startPrank(address(destSafe));
        destModule.setInterchainSecurityModule(address(0));
        assertEq(
            address(destModule.route(sampleMsg)),
            address(destMailbox.defaultIsm())
        );

        // Self-address ISM set via MailboxClient safely falls back to mailbox.defaultIsm() (no recursion)
        destModule.setInterchainSecurityModule(address(destModule));
        assertEq(
            address(destModule.route(sampleMsg)),
            address(destMailbox.defaultIsm())
        );
        destModule.setInterchainSecurityModule(address(defaultModuleIsm));

        // Tier 2: domainIsm overrides module ISM
        IZodiacHyperlaneModule.DomainIsmConfig[]
            memory dConfigs = new IZodiacHyperlaneModule.DomainIsmConfig[](1);
        dConfigs[0] = IZodiacHyperlaneModule.DomainIsmConfig({
            domain: ORIGIN_DOMAIN,
            ism: address(domainIsm)
        });
        destModule.setDomainIsms(dConfigs);
        assertEq(address(destModule.route(sampleMsg)), address(domainIsm));

        // Tier 1: senderIsm overrides domainIsm
        IZodiacHyperlaneModule.SenderIsmConfig[]
            memory sConfigs = new IZodiacHyperlaneModule.SenderIsmConfig[](1);
        sConfigs[0] = IZodiacHyperlaneModule.SenderIsmConfig({
            domain: ORIGIN_DOMAIN,
            sender: address(originSafe).addressToBytes32(),
            ism: address(senderIsm)
        });
        destModule.setSenderIsms(sConfigs);
        assertEq(address(destModule.route(sampleMsg)), address(senderIsm));

        // Reject invalid ISMs (self or EOA) and zero sender
        vm.expectRevert(
            abi.encodeWithSelector(
                IZodiacHyperlaneModule.InvalidIsm.selector,
                address(destModule)
            )
        );
        destModule.setDomainIsm(ORIGIN_DOMAIN, address(destModule));

        vm.expectRevert(
            abi.encodeWithSelector(
                IZodiacHyperlaneModule.InvalidIsm.selector,
                address(0x9999)
            )
        );
        destModule.setSenderIsm(
            ORIGIN_DOMAIN,
            address(originSafe).addressToBytes32(),
            address(0x9999)
        );

        vm.expectRevert(IZodiacHyperlaneModule.InvalidController.selector);
        destModule.setSenderIsm(ORIGIN_DOMAIN, bytes32(0), address(senderIsm));
        vm.stopPrank();

        // Failing senderIsm blocks Mailbox.process
        senderIsm.setVerify(false);
        originSafe.execDirect(
            address(originMailbox),
            0,
            abi.encodeWithSignature(
                "dispatch(uint32,bytes32,bytes)",
                DEST_DOMAIN,
                address(destModule).addressToBytes32(),
                body
            )
        );
        vm.expectRevert("Mailbox: ISM verification failed");
        destMailbox.processInboundMessage(0);

        senderIsm.setVerify(true);
        destMailbox.processInboundMessage(0);
        assertEq(callTarget.valueRecorded(), 1);

        // Replay of already-delivered message rejected by Mailbox
        vm.expectRevert("Mailbox: already delivered");
        destMailbox.processInboundMessage(0);
    }

    function test_adminSettersAndWireValidationReverts() public {
        // Non-mailbox handle revert
        vm.expectRevert("MailboxClient: sender not mailbox");
        destModule.handle(ORIGIN_DOMAIN, bytes32(uint256(1)), hex"01");

        // Admin setters: avatar, target, batch authorize/revoke, error paths
        MockZodiacSafe altSafe = new MockZodiacSafe();
        vm.startPrank(address(destSafe));

        vm.expectRevert(IZodiacHyperlaneModule.InvalidAvatar.selector);
        destModule.setAvatar(address(0));

        vm.expectRevert(IZodiacHyperlaneModule.InvalidAvatar.selector);
        destModule.setAvatar(address(0xE0A2));

        // setAvatar alone rejects leaving target bound to the previous Safe
        vm.expectRevert(
            abi.encodeWithSelector(
                IZodiacHyperlaneModule.TargetAvatarMismatch.selector,
                address(destSafe),
                address(altSafe),
                address(0)
            )
        );
        destModule.setAvatar(address(altSafe));

        // Atomic setAvatarAndTarget updates both consistently
        destModule.setAvatarAndTarget(address(altSafe), address(altSafe));
        assertEq(destModule.avatar(), address(altSafe));
        assertEq(destModule.target(), address(altSafe));

        // Individual setAvatar works when existing modifier target already resolves to new avatar
        MockZodiacModifier sharedMod = new MockZodiacModifier(
            address(altSafe),
            address(altSafe)
        );
        destModule.setTarget(address(sharedMod));
        sharedMod.setAvatar(address(destSafe));
        sharedMod.setTarget(address(destSafe));
        destModule.setAvatar(address(destSafe));
        assertEq(destModule.avatar(), address(destSafe));
        destModule.setTarget(address(destSafe));
        assertEq(destModule.target(), address(destSafe));

        vm.expectRevert(IZodiacHyperlaneModule.InvalidTarget.selector);
        destModule.setTarget(address(0));

        vm.expectRevert(IZodiacHyperlaneModule.InvalidController.selector);
        destModule.authorizeController(ORIGIN_DOMAIN, bytes32(0));

        vm.expectRevert(
            abi.encodeWithSelector(
                IZodiacHyperlaneModule.ControllerAlreadyAuthorized.selector,
                ORIGIN_DOMAIN,
                address(originSafe).addressToBytes32()
            )
        );
        destModule.authorizeController(ORIGIN_DOMAIN, address(originSafe));

        vm.expectRevert(
            abi.encodeWithSelector(
                IZodiacHyperlaneModule.ControllerNotAuthorized.selector,
                ORIGIN_DOMAIN,
                bytes32(uint256(12345))
            )
        );
        destModule.revokeController(ORIGIN_DOMAIN, bytes32(uint256(12345)));

        IZodiacHyperlaneModule.ControllerConfig[]
            memory batch = new IZodiacHyperlaneModule.ControllerConfig[](2);
        batch[0] = IZodiacHyperlaneModule.ControllerConfig({
            domain: 10,
            controller: address(0x1111).addressToBytes32()
        });
        batch[1] = IZodiacHyperlaneModule.ControllerConfig({
            domain: 10,
            controller: address(0x2222).addressToBytes32()
        });
        destModule.authorizeControllers(batch);
        assertEq(destModule.controllers(10).length, 2);
        destModule.revokeControllers(batch);
        assertEq(destModule.controllers(10).length, 0);

        destModule.authorizeController(ORIGIN_DOMAIN, address(0x9876));
        destModule.revokeController(ORIGIN_DOMAIN, address(0x9876));
        vm.stopPrank();
    }

    function test_wireCodecErrorBranches() public {
        bytes32 sender = address(originSafe).addressToBytes32();

        // Short message (< 33 bytes)
        vm.prank(address(destMailbox));
        vm.expectRevert(
            abi.encodeWithSelector(
                IZodiacHyperlaneModule.InvalidMessageLength.selector,
                10
            )
        );
        destModule.handle(ORIGIN_DOMAIN, sender, new bytes(10));

        // Bad version
        bytes memory badVer = new bytes(65);
        badVer[0] = bytes1(uint8(99));
        vm.prank(address(destMailbox));
        vm.expectRevert(
            abi.encodeWithSelector(
                IZodiacHyperlaneModule.UnsupportedMessageVersion.selector,
                uint8(99)
            )
        );
        destModule.handle(ORIGIN_DOMAIN, sender, badVer);

        // Dirty upper bits in targetAvatar
        IZodiacHyperlaneModule.Tx[]
            memory oneTx = new IZodiacHyperlaneModule.Tx[](1);
        oneTx[0] = IZodiacHyperlaneModule.Tx({
            to: address(callTarget),
            value: 0,
            data: "",
            operation: ISafe.Operation.Call
        });
        bytes32 dirtyAvatar = bytes32(uint256(1) << 200) |
            address(destSafe).addressToBytes32();
        vm.expectRevert(
            abi.encodeWithSelector(
                IZodiacHyperlaneModule.InvalidTargetAvatar.selector,
                dirtyAvatar
            )
        );
        destModule.encodeMessage(dirtyAvatar, oneTx);

        bytes memory rawDirty = bytes.concat(
            bytes1(uint8(1)),
            dirtyAvatar,
            abi.encode(oneTx)
        );
        vm.prank(address(destMailbox));
        vm.expectRevert(
            abi.encodeWithSelector(
                IZodiacHyperlaneModule.InvalidTargetAvatar.selector,
                dirtyAvatar
            )
        );
        destModule.handle(ORIGIN_DOMAIN, sender, rawDirty);

        // Wrong expected avatar (confused-deputy protection across multiple Safes)
        address wrongSafe = address(0xDEAD);
        bytes memory wrongAvatarBody = ZodiacHyperlaneMessage.encodeMemory(
            wrongSafe.addressToBytes32(),
            oneTx
        );
        vm.prank(address(destMailbox));
        vm.expectRevert(
            abi.encodeWithSelector(
                IZodiacHyperlaneModule.UnexpectedAvatar.selector,
                wrongSafe,
                address(destSafe)
            )
        );
        destModule.handle(ORIGIN_DOMAIN, sender, wrongAvatarBody);

        // Empty batch
        IZodiacHyperlaneModule.Tx[]
            memory emptyTxs = new IZodiacHyperlaneModule.Tx[](0);
        bytes memory rawEmpty = bytes.concat(
            bytes1(uint8(1)),
            bytes32(0),
            abi.encode(emptyTxs)
        );
        vm.prank(address(destMailbox));
        vm.expectRevert(IZodiacHyperlaneModule.EmptyTransactionBatch.selector);
        destModule.handle(ORIGIN_DOMAIN, sender, rawEmpty);

        // Zero target address in batch (decoded)
        oneTx[0].to = address(0);
        bytes memory rawZeroTo = bytes.concat(
            bytes1(uint8(1)),
            bytes32(0),
            abi.encode(oneTx)
        );
        vm.prank(address(destMailbox));
        vm.expectRevert(
            abi.encodeWithSelector(
                IZodiacHyperlaneModule.InvalidTransactionTarget.selector,
                0
            )
        );
        destModule.handle(ORIGIN_DOMAIN, sender, rawZeroTo);

        // Calldata encode empty batch & zero target branches
        vm.expectRevert(IZodiacHyperlaneModule.EmptyTransactionBatch.selector);
        destModule.encodeMessage(bytes32(0), emptyTxs);

        vm.expectRevert(
            abi.encodeWithSelector(
                IZodiacHyperlaneModule.InvalidTransactionTarget.selector,
                0
            )
        );
        destModule.encodeMessage(bytes32(0), oneTx);

        // 6-arg quoteDispatch and dispatchTransactions with bytes32(0) recipientModule
        oneTx[0].to = address(callTarget);
        vm.expectRevert(
            abi.encodeWithSelector(
                IZodiacHyperlaneModule.NoRemoteModuleConfigured.selector,
                DEST_DOMAIN
            )
        );
        originModule.quoteDispatch(
            DEST_DOMAIN,
            bytes32(0),
            bytes32(0),
            oneTx,
            "",
            IPostDispatchHook(address(0))
        );

        vm.expectRevert(
            abi.encodeWithSelector(
                IZodiacHyperlaneModule.NoRemoteModuleConfigured.selector,
                DEST_DOMAIN
            )
        );
        originModule.dispatchTransactions(
            DEST_DOMAIN,
            bytes32(0),
            bytes32(0),
            oneTx,
            "",
            IPostDispatchHook(address(0))
        );

        // Reverting ERC-165 guard contract & clearing domainIsm with address(0) & defaultHook resolution
        RevertingGuardContract revGuard = new RevertingGuardContract();
        vm.startPrank(address(destSafe));
        vm.expectRevert(
            abi.encodeWithSelector(
                IZodiacHyperlaneModule.InvalidModuleGuard.selector,
                address(revGuard)
            )
        );
        destModule.setGuard(address(revGuard));
        destModule.setDomainIsm(991, address(defaultModuleIsm));
        assertEq(destModule.domainIsms(991), address(defaultModuleIsm));
        destModule.setDomainIsm(991, address(0));
        assertEq(destModule.domainIsms(991), address(0));
        vm.stopPrank();

        // Dispatch with explicit zero hook falls back cleanly to mailbox.defaultHook()
        originModule.dispatchTransactions(
            DEST_DOMAIN,
            address(destModule).addressToBytes32(),
            bytes32(0),
            oneTx,
            "",
            IPostDispatchHook(address(0))
        );
    }

    function testFuzz_roundTripBatchExecutionAndUnauthorizedRejection(
        uint32 wrongOrigin,
        bytes32 wrongSender,
        uint96 ethAmount,
        uint128 valA,
        uint128 valB,
        bool pinAvatar
    ) public {
        vm.assume(
            wrongOrigin != ORIGIN_DOMAIN ||
                (wrongSender != address(originSafe).addressToBytes32() &&
                    wrongSender != address(originModule).addressToBytes32())
        );

        IZodiacHyperlaneModule.Tx[]
            memory txs = new IZodiacHyperlaneModule.Tx[](2);
        txs[0] = IZodiacHyperlaneModule.Tx({
            to: address(callTarget),
            value: ethAmount,
            data: abi.encodeCall(RevertingTarget.record, (uint256(valA))),
            operation: ISafe.Operation.Call
        });
        txs[1] = IZodiacHyperlaneModule.Tx({
            to: address(callTarget),
            value: 0,
            data: abi.encodeCall(RevertingTarget.record, (uint256(valB))),
            operation: ISafe.Operation.Call
        });

        bytes32 targetAvatar = pinAvatar
            ? address(destSafe).addressToBytes32()
            : bytes32(0);
        bytes memory body = destModule.encodeMessage(targetAvatar, txs);

        // Unauthorized origin/sender always reverts
        vm.prank(address(destMailbox));
        vm.expectRevert(
            abi.encodeWithSelector(
                IZodiacHyperlaneModule.UnauthorizedController.selector,
                wrongOrigin,
                wrongSender
            )
        );
        destModule.handle(wrongOrigin, wrongSender, body);

        // Authorized execution with exact value forwarding leaves 0 stranded balance
        vm.deal(address(destMailbox), ethAmount);
        vm.prank(address(destMailbox));
        destModule.handle{value: ethAmount}(
            ORIGIN_DOMAIN,
            address(originModule).addressToBytes32(),
            body
        );

        assertEq(callTarget.valueRecorded(), uint256(valA) + uint256(valB));
        assertEq(address(callTarget).balance, ethAmount);
        assertEq(address(destModule).balance, 0);
    }

    function test_avatarEventLayoutsV130AndV141() public {
        MockZodiacSafe safeV141 = new MockZodiacSafe();
        MockZodiacModifier modV130 = new MockZodiacModifier(
            address(safeV141),
            address(safeV141)
        );
        address sampleModule = address(0xBEEF);

        // Safe v1.4.1+ indexes `module` in topic[1]
        vm.expectEmit(true, false, false, true, address(safeV141));
        emit IAvatarV141.EnabledModule(sampleModule);
        safeV141.enableModule(sampleModule);

        vm.expectEmit(true, false, false, true, address(safeV141));
        emit IAvatarV141.DisabledModule(sampleModule);
        safeV141.disableModule(address(0x1), sampleModule);

        // Safe v1.3.0 / Zodiac Modifier emits unindexed `module` in data
        vm.expectEmit(false, false, false, true, address(modV130));
        emit IAvatarV130.EnabledModule(sampleModule);
        modV130.enableModule(sampleModule);

        vm.expectEmit(false, false, false, true, address(modV130));
        emit IAvatarV130.DisabledModule(sampleModule);
        modV130.disableModule(address(0x1), sampleModule);
    }

    function test_directDeploymentInitializerBoundToDeployer() public {
        IZodiacHyperlaneModule.ControllerConfig[]
            memory empty = new IZodiacHyperlaneModule.ControllerConfig[](0);
        bytes memory initParams = abi.encode(
            address(destSafe),
            address(destSafe),
            address(destSafe),
            address(0),
            address(defaultModuleIsm),
            empty
        );

        address deployer = address(0xA11CE);
        address attacker = address(0xBAD);

        vm.prank(deployer);
        ZodiacHyperlaneModule directMod = new ZodiacHyperlaneModule(
            address(destMailbox)
        );
        assertEq(directMod.owner(), deployer);

        // Untrusted third party cannot hijack initialize() or setUp() on direct instance
        vm.startPrank(attacker);
        vm.expectRevert(
            abi.encodeWithSelector(
                IZodiacHyperlaneModule.UnauthorizedInitializer.selector,
                attacker
            )
        );
        directMod.initialize(
            attacker,
            address(destSafe),
            address(destSafe),
            address(0),
            address(0),
            empty
        );

        vm.expectRevert(
            abi.encodeWithSelector(
                IZodiacHyperlaneModule.UnauthorizedInitializer.selector,
                attacker
            )
        );
        directMod.setUp(initParams);
        vm.stopPrank();

        // Intended deployer finishes setup in a separate transaction
        vm.prank(deployer);
        directMod.initialize(
            address(destSafe),
            address(destSafe),
            address(destSafe),
            address(0),
            address(defaultModuleIsm),
            empty
        );
        assertEq(directMod.owner(), address(destSafe));

        // Direct setUp() by deployer also works on another direct instance
        vm.prank(deployer);
        ZodiacHyperlaneModule directSetUpMod = new ZodiacHyperlaneModule(
            address(destMailbox)
        );
        vm.prank(deployer);
        directSetUpMod.setUp(initParams);
        assertEq(directSetUpMod.owner(), address(destSafe));
    }

    function test_convenienceDispatchNativeOverpaymentRefundsAvatarWithDefaultGasLimit()
        public
    {
        InterchainGasPaymaster igp = new InterchainGasPaymaster();
        igp.initialize(address(this), address(0xFEE));

        StorageGasOracle oracle = new StorageGasOracle();
        oracle.setRemoteGasData(
            StorageGasOracle.RemoteGasDataConfig({
                remoteDomain: DEST_DOMAIN,
                tokenExchangeRate: 1e10,
                gasPrice: 2 gwei
            })
        );

        InterchainGasPaymaster.GasParam[]
            memory gasParams = new InterchainGasPaymaster.GasParam[](1);
        gasParams[0] = InterchainGasPaymaster.GasParam({
            remoteDomain: DEST_DOMAIN,
            config: InterchainGasPaymaster.DomainGasConfig({
                gasOracle: IGasOracle(address(oracle)),
                gasOverhead: 30_000
            })
        });
        igp.setDestinationGasConfigs(gasParams);
        originModule.setHook(address(igp));

        IZodiacHyperlaneModule.Tx[]
            memory txs = new IZodiacHyperlaneModule.Tx[](1);
        txs[0] = IZodiacHyperlaneModule.Tx({
            to: address(callTarget),
            value: 0,
            data: abi.encodeCall(RevertingTarget.record, (12)),
            operation: ISafe.Operation.Call
        });

        // Quote must preserve IGP default 50,000 gas limit (+ 30,000 overhead = 80,000 * 2 gwei)
        uint256 expectedQuote = (50_000 + 30_000) * 2 gwei;
        uint256 quoted = originModule.quoteDispatch(DEST_DOMAIN, txs);
        assertEq(quoted, expectedQuote);

        // Simulate gas price drop before dispatch so msg.value > required payment:
        // excess must refund cleanly to avatar (originSafe) instead of reverting on originModule
        oracle.setRemoteGasData(
            StorageGasOracle.RemoteGasDataConfig({
                remoteDomain: DEST_DOMAIN,
                tokenExchangeRate: 1e10,
                gasPrice: 1 gwei
            })
        );
        uint256 actualCost = (50_000 + 30_000) * 1 gwei;
        uint256 expectedRefund = expectedQuote - actualCost;

        uint256 safeBalBefore = address(originSafe).balance;
        vm.deal(address(this), expectedQuote * 2);

        originModule.dispatchTransactions{value: expectedQuote}(
            DEST_DOMAIN,
            txs
        );
        assertEq(address(originSafe).balance, safeBalBefore + expectedRefund);

        originModule.dispatchTransaction{value: expectedQuote}(
            DEST_DOMAIN,
            address(callTarget),
            0,
            abi.encodeCall(RevertingTarget.record, (34)),
            ISafe.Operation.Call
        );
        assertEq(
            address(originSafe).balance,
            safeBalBefore + expectedRefund * 2
        );

        destMailbox.processNextInboundMessage();
        destMailbox.processNextInboundMessage();
        assertEq(callTarget.valueRecorded(), 46);
    }

    function test_pinnedBatchRejectsMidBatchTargetAvatarAndExternalModifierSwitch()
        public
    {
        MockZodiacSafe otherSafe = new MockZodiacSafe();
        otherSafe.enableModule(address(destModule));
        token.mint(address(otherSafe), 500 ether);

        // 1. Direct setTarget to another Safe fails immediately outside handle()
        vm.prank(address(destSafe));
        vm.expectRevert(
            abi.encodeWithSelector(
                IZodiacHyperlaneModule.TargetAvatarMismatch.selector,
                address(otherSafe),
                address(destSafe),
                address(0)
            )
        );
        destModule.setTarget(address(otherSafe));

        // 2. Prove a valid replacement modifier bound to destSafe succeeds outside handle(),
        //    then verify the exact same setTarget call is blocked inside handle() by nonReentrant
        MockZodiacModifier validReplacementMod = new MockZodiacModifier(
            address(destSafe),
            address(destSafe)
        );
        vm.startPrank(address(destSafe));
        destModule.setTarget(address(validReplacementMod));
        assertEq(destModule.target(), address(validReplacementMod));
        destModule.setTarget(address(destSafe));
        assertEq(destModule.target(), address(destSafe));
        vm.stopPrank();

        IZodiacHyperlaneModule.Tx[]
            memory midSetTarget = new IZodiacHyperlaneModule.Tx[](2);
        midSetTarget[0] = IZodiacHyperlaneModule.Tx({
            to: address(destModule),
            value: 0,
            data: abi.encodeCall(
                ZodiacHyperlaneModule.setTarget,
                (address(validReplacementMod))
            ),
            operation: ISafe.Operation.Call
        });
        midSetTarget[1] = IZodiacHyperlaneModule.Tx({
            to: address(token),
            value: 0,
            data: abi.encodeCall(token.transfer, (address(0xBEEF), 100 ether)),
            operation: ISafe.Operation.Call
        });
        bytes memory pinnedBody1 = destModule.encodeMessage(
            address(destSafe).addressToBytes32(),
            midSetTarget
        );
        vm.prank(address(destMailbox));
        vm.expectRevert(
            abi.encodeWithSelector(
                IZodiacHyperlaneModule.ModuleTransactionFailed.selector,
                0,
                address(destModule),
                0,
                ISafe.Operation.Call
            )
        );
        destModule.handle(
            ORIGIN_DOMAIN,
            address(originSafe).addressToBytes32(),
            pinnedBody1
        );
        assertEq(token.balanceOf(address(otherSafe)), 500 ether);

        // 3. Mid-batch setAvatarAndTarget / setAvatar attempts in Tx[0] also revert (blocked by nonReentrant)
        midSetTarget[0].data = abi.encodeCall(
            ZodiacHyperlaneModule.setAvatarAndTarget,
            (address(otherSafe), address(otherSafe))
        );
        bytes memory pinnedBody2 = destModule.encodeMessage(
            address(destSafe).addressToBytes32(),
            midSetTarget
        );
        vm.prank(address(destMailbox));
        vm.expectRevert(
            abi.encodeWithSelector(
                IZodiacHyperlaneModule.ModuleTransactionFailed.selector,
                0,
                address(destModule),
                0,
                ISafe.Operation.Call
            )
        );
        destModule.handle(
            ORIGIN_DOMAIN,
            address(originSafe).addressToBytes32(),
            pinnedBody2
        );

        // 4. Mid-batch retargeting of an external Zodiac Modifier in Tx[0] is caught before Tx[1]!
        MockZodiacModifier rolesMod = new MockZodiacModifier(
            address(destSafe),
            address(destSafe)
        );
        destSafe.enableModule(address(rolesMod));
        otherSafe.enableModule(address(rolesMod));
        rolesMod.enableModule(address(destModule));
        vm.prank(address(destSafe));
        destModule.setTarget(address(rolesMod));

        IZodiacHyperlaneModule.Tx[]
            memory modifierSwapBatch = new IZodiacHyperlaneModule.Tx[](2);
        modifierSwapBatch[0] = IZodiacHyperlaneModule.Tx({
            to: address(rolesMod),
            value: 0,
            data: abi.encodeCall(
                MockZodiacModifier.setTarget,
                (address(otherSafe))
            ),
            operation: ISafe.Operation.Call
        });
        modifierSwapBatch[1] = IZodiacHyperlaneModule.Tx({
            to: address(token),
            value: 0,
            data: abi.encodeCall(token.transfer, (address(0xBEEF), 100 ether)),
            operation: ISafe.Operation.Call
        });
        bytes memory pinnedBody3 = destModule.encodeMessage(
            address(destSafe).addressToBytes32(),
            modifierSwapBatch
        );
        vm.prank(address(destMailbox));
        vm.expectRevert(
            abi.encodeWithSelector(
                IZodiacHyperlaneModule.TargetAvatarMismatch.selector,
                address(otherSafe),
                address(destSafe),
                address(0)
            )
        );
        destModule.handle(
            ORIGIN_DOMAIN,
            address(originSafe).addressToBytes32(),
            pinnedBody3
        );
        assertEq(rolesMod.target(), address(destSafe));
        assertEq(token.balanceOf(address(otherSafe)), 500 ether);

        // 5. Guard-induced modifier retargeting inside checkModuleTransaction is caught BEFORE execTransactionFromModule!
        MockRetargetingModuleGuard retargetGuard = new MockRetargetingModuleGuard(
                rolesMod,
                address(otherSafe)
            );
        vm.prank(address(destSafe));
        destModule.setGuard(address(retargetGuard));

        IZodiacHyperlaneModule.Tx[]
            memory singlePinnedTx = new IZodiacHyperlaneModule.Tx[](1);
        singlePinnedTx[0] = IZodiacHyperlaneModule.Tx({
            to: address(token),
            value: 0,
            data: abi.encodeCall(token.transfer, (address(0xBEEF), 100 ether)),
            operation: ISafe.Operation.Call
        });
        bytes memory pinnedBody4 = destModule.encodeMessage(
            address(destSafe).addressToBytes32(),
            singlePinnedTx
        );
        vm.prank(address(destMailbox));
        vm.expectRevert(
            abi.encodeWithSelector(
                IZodiacHyperlaneModule.TargetAvatarMismatch.selector,
                address(otherSafe),
                address(destSafe),
                address(0)
            )
        );
        destModule.handle(
            ORIGIN_DOMAIN,
            address(originSafe).addressToBytes32(),
            pinnedBody4
        );
        assertEq(token.balanceOf(address(otherSafe)), 500 ether);
    }

    function test_asyncDelayModifierRejectedAcrossSetupSetTargetAndChain()
        public
    {
        MockZodiacDelayModifier delayMod = new MockZodiacDelayModifier(
            address(destSafe),
            address(destSafe)
        );
        IZodiacHyperlaneModule.ControllerConfig[]
            memory empty = new IZodiacHyperlaneModule.ControllerConfig[](0);

        // 1. Rejected in initialize()
        ZodiacHyperlaneModule freshMod = new ZodiacHyperlaneModule(
            address(destMailbox)
        );
        vm.expectRevert(
            abi.encodeWithSelector(
                IZodiacHyperlaneModule.AsyncModifierNotSupported.selector,
                address(delayMod)
            )
        );
        freshMod.initialize(
            address(this),
            address(destSafe),
            address(delayMod),
            address(0),
            address(0),
            empty
        );

        // 2. Rejected in setAvatar() and setTarget()
        vm.startPrank(address(destSafe));
        vm.expectRevert(
            abi.encodeWithSelector(
                IZodiacHyperlaneModule.AsyncModifierNotSupported.selector,
                address(delayMod)
            )
        );
        destModule.setAvatar(address(delayMod));

        vm.expectRevert(
            abi.encodeWithSelector(
                IZodiacHyperlaneModule.AsyncModifierNotSupported.selector,
                address(delayMod)
            )
        );
        destModule.setTarget(address(delayMod));

        // 3. Rejected when hidden behind a synchronous modifier (rolesMod -> delayMod -> destSafe)
        MockZodiacModifier outerRoles = new MockZodiacModifier(
            address(destSafe),
            address(delayMod)
        );
        vm.expectRevert(
            abi.encodeWithSelector(
                IZodiacHyperlaneModule.AsyncModifierNotSupported.selector,
                address(delayMod)
            )
        );
        destModule.setTarget(address(outerRoles));

        // 4. Multi-hop synchronous modifier chain (outerRoles -> innerRoles -> destSafe) succeeds
        MockZodiacModifier innerRoles = new MockZodiacModifier(
            address(destSafe),
            address(destSafe)
        );
        outerRoles.setTarget(address(innerRoles));
        destSafe.enableModule(address(innerRoles));
        innerRoles.enableModule(address(outerRoles));
        outerRoles.enableModule(address(destModule));
        destModule.setTarget(address(outerRoles));
        vm.stopPrank();

        IZodiacHyperlaneModule.Tx[]
            memory txs = new IZodiacHyperlaneModule.Tx[](1);
        txs[0] = IZodiacHyperlaneModule.Tx({
            to: address(callTarget),
            value: 0,
            data: abi.encodeCall(RevertingTarget.record, (88)),
            operation: ISafe.Operation.Call
        });
        originModule.dispatchTransactions(DEST_DOMAIN, txs);
        destMailbox.processNextInboundMessage();
        assertEq(outerRoles.forwardedCount(), 1);
        assertEq(innerRoles.forwardedCount(), 1);
        assertEq(callTarget.valueRecorded(), 88);

        // 5. Unapproved downstream retargeting into a custom queueing modifier lacking Delay's
        //    txNonce/queueNonce getters is rejected on-chain via the pinned _bindingHash!
        MockCustomQueueModifier customQueue = new MockCustomQueueModifier(
            address(destSafe),
            address(destSafe)
        );
        customQueue.enableModule(address(outerRoles));
        outerRoles.setTarget(address(customQueue));

        originModule.dispatchTransactions(DEST_DOMAIN, txs);
        vm.expectRevert(IZodiacHyperlaneModule.InvalidTarget.selector);
        destMailbox.processNextInboundMessage();
        assertEq(customQueue.queuedCount(), 0);
        assertEq(callTarget.valueRecorded(), 88);
    }

    function test_erc20FeeTokenCompositeHooksAndRequiredHookBoundedAllowances()
        public
    {
        MockToken feeToken = new MockToken();
        MockERC20FeeHook childHookA = new MockERC20FeeHook(
            IERC20(address(feeToken)),
            3 ether
        );
        MockERC20FeeHook childHookB = new MockERC20FeeHook(
            IERC20(address(feeToken)),
            10 ether
        );

        // Configure zero-fee DomainRoutingHook -> MerkleTreeHook as originMailbox.requiredHook
        MerkleTreeHook merkleReqHook = new MerkleTreeHook(
            address(originMailbox)
        );
        DomainRoutingHook zeroFeeReqRouter = new DomainRoutingHook(
            address(originMailbox),
            address(this)
        );
        zeroFeeReqRouter.setHook(DEST_DOMAIN, address(merkleReqHook));
        originMailbox.setRequiredHook(address(zeroFeeReqRouter));

        // Pre-seed originModule with 77 ether to verify pre-existing balance safety
        feeToken.mint(address(originModule), 77 ether);
        feeToken.mint(address(this), 100 ether);
        feeToken.approve(address(originModule), type(uint256).max);

        IZodiacHyperlaneModule.Tx[]
            memory txs = new IZodiacHyperlaneModule.Tx[](1);
        txs[0] = IZodiacHyperlaneModule.Tx({
            to: address(callTarget),
            value: 0,
            data: abi.encodeCall(RevertingTarget.record, (21)),
            operation: ISafe.Operation.Call
        });
        bytes memory hookMetadata = StandardHookMetadata.formatWithFeeToken(
            0,
            200_000,
            address(this),
            address(feeToken)
        );

        // 1. StaticAggregationHook + zero-fee routed requiredHook: quotes 3 + 10 = 13 ether,
        //    sets exact bounded allowances during postDispatch, and resets all allowances to 0
        {
            TestPostDispatchHook zeroFeeHook = new TestPostDispatchHook();
            StaticAggregationHookFactory aggFactory = new StaticAggregationHookFactory();
            address[] memory children = new address[](3);
            children[0] = address(zeroFeeHook);
            children[1] = address(childHookA);
            children[2] = address(childHookB);
            address aggHook = aggFactory.deploy(children);

            uint256 quoted = originModule.quoteDispatch(
                DEST_DOMAIN,
                address(destModule).addressToBytes32(),
                bytes32(0),
                txs,
                hookMetadata,
                IPostDispatchHook(aggHook)
            );
            assertEq(quoted, 13 ether);

            originModule.dispatchTransactions(
                DEST_DOMAIN,
                address(destModule).addressToBytes32(),
                bytes32(0),
                txs,
                hookMetadata,
                IPostDispatchHook(aggHook)
            );
            assertEq(merkleReqHook.count(), 1);
            assertEq(childHookA.lastObservedAllowance(), 3 ether);
            assertEq(childHookB.lastObservedAllowance(), 10 ether);
            assertEq(feeToken.balanceOf(address(childHookA)), 3 ether);
            assertEq(feeToken.balanceOf(address(childHookB)), 10 ether);
            assertEq(feeToken.balanceOf(address(originModule)), 77 ether);
            assertEq(feeToken.allowance(address(originModule), aggHook), 0);
            assertEq(
                feeToken.allowance(
                    address(originModule),
                    address(zeroFeeReqRouter)
                ),
                0
            );
            assertEq(
                feeToken.allowance(
                    address(originModule),
                    address(merkleReqHook)
                ),
                0
            );
            assertEq(
                feeToken.allowance(address(originModule), address(childHookA)),
                0
            );
            assertEq(
                feeToken.allowance(address(originModule), address(childHookB)),
                0
            );
        }

        // 2. Duplicate spender inside StaticAggregationHook accumulates exact bounded allowance (6 ether -> 3 ether -> 0)
        {
            StaticAggregationHookFactory dupFactory = new StaticAggregationHookFactory();
            address[] memory dupChildren = new address[](2);
            dupChildren[0] = address(childHookA);
            dupChildren[1] = address(childHookA);
            address dupAggHook = dupFactory.deploy(dupChildren);

            uint256 dupQuoted = originModule.quoteDispatch(
                DEST_DOMAIN,
                address(destModule).addressToBytes32(),
                bytes32(0),
                txs,
                hookMetadata,
                IPostDispatchHook(dupAggHook)
            );
            assertEq(dupQuoted, 6 ether);

            originModule.dispatchTransactions(
                DEST_DOMAIN,
                address(destModule).addressToBytes32(),
                bytes32(0),
                txs,
                hookMetadata,
                IPostDispatchHook(dupAggHook)
            );
            assertEq(childHookA.observedAllowances(1), 6 ether);
            assertEq(childHookA.observedAllowances(2), 3 ether);
            assertEq(feeToken.balanceOf(address(childHookA)), 9 ether);
            assertEq(feeToken.balanceOf(address(originModule)), 77 ether);
            assertEq(
                feeToken.allowance(address(originModule), address(childHookA)),
                0
            );
        }

        // 3. Nonzero requiredHook quote is rejected identically in both quoteDispatch and dispatchTransactions
        {
            originHook.setFee(0.05 ether);
            originMailbox.setRequiredHook(address(originHook));

            vm.expectRevert(
                abi.encodeWithSelector(
                    IZodiacHyperlaneModule.UnsupportedFeeTokenHook.selector,
                    address(originHook)
                )
            );
            originModule.quoteDispatch(
                DEST_DOMAIN,
                address(destModule).addressToBytes32(),
                bytes32(0),
                txs,
                hookMetadata,
                childHookB
            );

            vm.expectRevert(
                abi.encodeWithSelector(
                    IZodiacHyperlaneModule.UnsupportedFeeTokenHook.selector,
                    address(originHook)
                )
            );
            originModule.dispatchTransactions(
                DEST_DOMAIN,
                address(destModule).addressToBytes32(),
                bytes32(0),
                txs,
                hookMetadata,
                childHookB
            );

            originHook.setFee(0);
        }

        // 4. Unsupported positive-fee composite hooks (ROUTING, AMOUNT_ROUTING) rejected at quote time & dispatch time
        {
            DomainRoutingHook routingHook = new DomainRoutingHook(
                address(originMailbox),
                address(this)
            );
            routingHook.setHook(DEST_DOMAIN, address(childHookA));
            vm.expectRevert(
                abi.encodeWithSelector(
                    IZodiacHyperlaneModule.UnsupportedFeeTokenHook.selector,
                    address(routingHook)
                )
            );
            originModule.quoteDispatch(
                DEST_DOMAIN,
                address(destModule).addressToBytes32(),
                bytes32(0),
                txs,
                hookMetadata,
                routingHook
            );

            MockUnsupportedAmountRoutingHook unsupportedHook = new MockUnsupportedAmountRoutingHook();
            vm.expectRevert(
                abi.encodeWithSelector(
                    IZodiacHyperlaneModule.UnsupportedFeeTokenHook.selector,
                    address(unsupportedHook)
                )
            );
            originModule.quoteDispatch(
                DEST_DOMAIN,
                address(destModule).addressToBytes32(),
                bytes32(0),
                txs,
                hookMetadata,
                unsupportedHook
            );

            vm.expectRevert(
                abi.encodeWithSelector(
                    IZodiacHyperlaneModule.UnsupportedFeeTokenHook.selector,
                    address(unsupportedHook)
                )
            );
            originModule.dispatchTransactions(
                DEST_DOMAIN,
                address(destModule).addressToBytes32(),
                bytes32(0),
                txs,
                hookMetadata,
                unsupportedHook
            );

            // 5. USDT-style token (reverts on non-zero -> non-zero approve) & missing-approval revert with funded caller
            MockUsdtLikeToken usdt = new MockUsdtLikeToken();
            MockERC20FeeHook usdtHook = new MockERC20FeeHook(
                IERC20(address(usdt)),
                4 ether
            );
            bytes memory usdtMeta = StandardHookMetadata.formatWithFeeToken(
                0,
                200_000,
                address(this),
                address(usdt)
            );

            // Fund caller first while keeping allowance at 0 to isolate missing-approval failure
            usdt.mint(address(this), 20 ether);
            assertEq(usdt.allowance(address(this), address(originModule)), 0);

            vm.expectRevert(
                abi.encodeWithSelector(
                    IZodiacHyperlaneModule.FeeTokenTransferFailed.selector,
                    address(usdt)
                )
            );
            originModule.dispatchTransactions(
                DEST_DOMAIN,
                address(destModule).addressToBytes32(),
                bytes32(0),
                txs,
                usdtMeta,
                usdtHook
            );

            // Pre-seed residual non-zero allowance on originModule -> usdtHook to exercise 0-reset path
            usdt.approve(address(originModule), 20 ether);
            vm.prank(address(originModule));
            usdt.approve(address(usdtHook), 1);

            originModule.dispatchTransactions(
                DEST_DOMAIN,
                address(destModule).addressToBytes32(),
                bytes32(0),
                txs,
                usdtMeta,
                usdtHook
            );
            assertEq(usdtHook.lastObservedAllowance(), 4 ether);
            assertEq(
                usdt.allowance(address(originModule), address(usdtHook)),
                0
            );
            assertEq(usdt.balanceOf(address(usdtHook)), 4 ether);
        }
    }
}
