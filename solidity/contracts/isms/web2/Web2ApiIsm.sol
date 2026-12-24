// SPDX-License-Identifier: MIT OR Apache-2.0
pragma solidity >=0.8.0;

import {IInterchainSecurityModule} from "../../interfaces/IInterchainSecurityModule.sol";
import {Message} from "../../libs/Message.sol";
import {Web2ApiMessage} from "../../middleware/libs/Web2ApiMessage.sol";

/**
 * @title Web2ApiIsm
 * @notice Interchain Security Module authenticating Web2 HTTP responses and webhooks
 *         via M-of-N attester quorum, endpoint allowlists, and freshness bounds (#4703).
 */
contract Web2ApiIsm is IInterchainSecurityModule {
    using Message for bytes;

    bytes32 private constant SECP256K1N_HALF =
        0x7FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF5D576E7357A4501DDFE92F46681B20A0;

    uint32 public immutable web2Domain;
    address public owner;
    uint8 public threshold;
    uint64 public maxAttestationAge;

    mapping(address => bool) public isAttester;
    uint256 public attesterCount;

    // recipient => endpointId (bytes32(0) means wildcard if enabled) => allowed
    mapping(address => mapping(bytes32 => bool)) public allowedEndpoints;
    mapping(address => bool) public allowAnyEndpoint;

    event AttesterUpdated(address indexed attester, bool allowed);
    event ThresholdUpdated(uint8 threshold);
    event EndpointPermissionUpdated(
        address indexed recipient,
        bytes32 indexed endpointId,
        bool allowed
    );

    modifier onlyOwner() {
        require(msg.sender == owner, "Web2ApiIsm: not owner");
        _;
    }

    constructor(
        uint32 _web2Domain,
        address[] memory _attesters,
        uint8 _threshold,
        uint64 _maxAttestationAge
    ) {
        require(_threshold > 0 && _threshold <= _attesters.length, "Web2ApiIsm: threshold");
        web2Domain = _web2Domain;
        owner = msg.sender;
        threshold = _threshold;
        maxAttestationAge = _maxAttestationAge;

        for (uint256 i = 0; i < _attesters.length; i++) {
            address att = _attesters[i];
            require(att != address(0) && !isAttester[att], "Web2ApiIsm: attester");
            isAttester[att] = true;
            attesterCount++;
        }
    }

    function moduleType() external pure override returns (uint8) {
        return uint8(Types.MESSAGE_ID_MULTISIG);
    }

    function setEndpointAllowed(
        address _recipient,
        bytes32 _endpointId,
        bool _allowed
    ) external onlyOwner {
        allowedEndpoints[_recipient][_endpointId] = _allowed;
        emit EndpointPermissionUpdated(_recipient, _endpointId, _allowed);
    }

    function setAllowAnyEndpoint(
        address _recipient,
        bool _allowed
    ) external onlyOwner {
        allowAnyEndpoint[_recipient] = _allowed;
    }

    function attestationDigest(
        bytes32 _messageId,
        uint32 _originDomain,
        bytes32 _endpointId,
        uint16 _statusCode,
        uint64 _attestedTimestamp
    ) public pure returns (bytes32) {
        bytes32 structHash = keccak256(
            abi.encodePacked(
                "HYPERLANE_WEB2_ISM_V1",
                _messageId,
                _originDomain,
                _endpointId,
                _statusCode,
                _attestedTimestamp
            )
        );
        return
            keccak256(
                abi.encodePacked("\x19Ethereum Signed Message:\n32", structHash)
            );
    }

    function verify(
        bytes calldata _metadata,
        bytes calldata _message
    ) external view override returns (bool) {
        if (_message.origin() != web2Domain) return false;

        bytes32 senderEndpoint = _message.sender();
        address recipient = _message.recipientAddress();
        if (
            !allowAnyEndpoint[recipient] &&
            !allowedEndpoints[recipient][senderEndpoint]
        ) {
            return false;
        }

        bytes calldata body = _message.body();
        Web2ApiMessage.Response memory res = Web2ApiMessage.decodeResponse(body);
        if (maxAttestationAge > 0) {
            if (res.attestedTimestamp > block.timestamp + 60) return false;
            if (block.timestamp > res.attestedTimestamp + maxAttestationAge) {
                return false;
            }
        }

        uint256 sigCount = _metadata.length / 65;
        if (_metadata.length % 65 != 0 || sigCount < threshold) return false;

        bytes32 digest = attestationDigest(
            keccak256(_message),
            web2Domain,
            senderEndpoint,
            res.statusCode,
            res.attestedTimestamp
        );

        address lastSigner = address(0);
        uint256 valid = 0;
        for (uint256 i = 0; i < sigCount; i++) {
            uint256 offset = i * 65;
            bytes32 r = bytes32(_metadata[offset:offset + 32]);
            bytes32 s = bytes32(_metadata[offset + 32:offset + 64]);
            uint8 v = uint8(_metadata[offset + 64]);
            if (v < 27) v += 27;
            if ((v != 27 && v != 28) || uint256(s) > uint256(SECP256K1N_HALF)) {
                return false;
            }
            address signer = ecrecover(digest, v, r, s);
            if (signer <= lastSigner || !isAttester[signer]) return false;
            lastSigner = signer;
            valid++;
            if (valid >= threshold) return true;
        }
        return false;
    }
}
