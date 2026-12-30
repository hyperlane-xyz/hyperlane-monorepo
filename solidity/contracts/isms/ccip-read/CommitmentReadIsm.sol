// SPDX-License-Identifier: MIT OR Apache-2.0
pragma solidity >=0.8.0;

// ============ Internal Imports ============
import {Mailbox} from "../../Mailbox.sol";
import {AbstractCcipReadIsm} from "./AbstractCcipReadIsm.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {InterchainAccountMessage, InterchainAccountMessageReveal} from "../../middleware/libs/InterchainAccountMessage.sol";
import {CallLib} from "../../middleware/libs/Call.sol";
import {Message} from "../../libs/Message.sol";
import {TypeCasts} from "../../libs/TypeCasts.sol";
import {OwnableMulticall} from "../../middleware/libs/OwnableMulticall.sol";
import {MailboxClient} from "../../client/MailboxClient.sol";

interface CommitmentReadIsmService {
    function getCallsFromRevealMessage(
        bytes memory _message
    )
        external
        view
        returns (address ica, bytes32 salt, CallLib.Call[] memory _calls);
}

/// @dev The getter of the ICA router that gives the account a REVEAL names
interface IRevealAccountRouter {
    function getLocalInterchainAccountFromSalt(
        bytes32 _accountSalt
    ) external view returns (address);
}

contract CommitmentReadIsm is AbstractCcipReadIsm {
    using InterchainAccountMessage for bytes;
    using InterchainAccountMessageReveal for bytes;
    using Message for bytes;
    using TypeCasts for bytes32;

    constructor(address _owner, string[] memory _urls) {
        _transferOwnership(msg.sender);
        setUrls(_urls);
        _transferOwnership(_owner);
    }

    function _offchainLookupCalldata(
        bytes calldata _message
    ) internal pure override returns (bytes memory) {
        return
            abi.encodeCall(
                CommitmentReadIsmService.getCallsFromRevealMessage,
                (_message)
            );
    }

    /**
     * @notice Verifies the commitment by comparing the calldata hash to the
     * commitment, then executes it on the account of the REVEAL
     * @dev Keeps no commitment state and does not check its caller, so it also
     * works when called by another ISM. It only executes on the account that
     * the message's recipient router derives from the REVEAL's account salt,
     * and reverts if the metadata names any other address. It therefore only
     * works for recipients that expose `getLocalInterchainAccountFromSalt`,
     * such as `InterchainAccountRouter`. It also reverts when that account has
     * no code, has no record for (hash, nonce), or its calls fail. Whatever ISM
     * verified the REVEAL, `handle` still requires the record to be executed
     * or past its deadline. Called outside a mailbox delivery, the account is
     * whatever the message's recipient reports, which allows no more than a
     * direct `revealAndExecute` by a preimage holder.
     * @param _metadata The encoded (ica, salt, calls)
     * @param _message The reveal Hyperlane message
     * @return true when none of the reverts listed above applies.
     */
    function verify(
        bytes calldata _metadata,
        bytes calldata _message
    ) external returns (bool) {
        bytes calldata _body = _message.body();
        require(
            _body.length == InterchainAccountMessage.REVEAL_MESSAGE_LENGTH,
            "ICA: Invalid message length"
        );
        require(
            _body.messageType() == InterchainAccountMessage.MessageType.REVEAL,
            "ICA: Invalid message type"
        );

        // This is hash(salt, calls). The ica address is excluded
        bytes32 revealedHash = keccak256(_metadata[20:]);
        require(
            revealedHash == _body.revealCommitment(),
            "Commitment ISM: Revealed Hash Invalid"
        );

        // The account is the one the recipient router derives from the
        // REVEAL, never one the metadata or the named account reports.
        address _ica = address(bytes20(_metadata[:20]));
        address _expected = IRevealAccountRouter(_message.recipientAddress())
            .getLocalInterchainAccountFromSalt(_body.revealAccountSalt());
        require(_ica == _expected, "Commitment ISM: Invalid account");
        // An account that was never deployed holds no record.
        require(_ica.code.length != 0, "ICA: Invalid Reveal");
        OwnableMulticall ica = OwnableMulticall(payable(_ica));

        bytes32 salt = bytes32(_metadata[20:52]);

        CallLib.Call[] memory calls = abi.decode(
            _metadata[52:],
            (CallLib.Call[])
        );

        // The ica reverts if there is no record for (hash, nonce), and returns
        // without running the calls if the record is executed or past its
        // deadline.
        ica.revealAndExecute(calls, salt, _body.revealCommitmentNonce());

        return true;
    }
}
