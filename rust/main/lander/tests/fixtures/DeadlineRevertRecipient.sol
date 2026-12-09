// SPDX-License-Identifier: MIT OR Apache-2.0
pragma solidity ^0.8.13;

/**
 * @notice Message recipient for the Lander Ethereum integration tests.
 * @dev The message body is
 * `abi.encode(uint256 deadline, bool onlyWhenProcessedDirectly, uint32 nonce, string reason)`,
 * where `nonce` is the message's own nonce. `handle` succeeds while
 * `block.timestamp < deadline`. Afterwards it reverts with `reason`. With
 * `onlyWhenProcessedDirectly`, it only reverts when the Mailbox was called by
 * an account without code, so it succeeds when processed through a batching
 * contract. The contract is also its own ISM and accepts every message, so
 * messages need no ISM metadata.
 *
 * DeadlineRevertRecipient.json holds the ABI and bytecode the tests deploy. It
 * was produced with solc 0.8.33:
 *   solc --combined-json abi,bin --optimize --optimize-runs 200 \
 *     --evm-version cancun --metadata-hash none DeadlineRevertRecipient.sol
 * keeping this contract's `abi` and `bin` entries as `{"abi": ..., "bin": ...}`,
 * the shape `abigen!` reads bytecode from.
 */
interface IMailboxDeliveries {
    function VERSION() external view returns (uint8);

    function localDomain() external view returns (uint32);

    function processor(bytes32 id) external view returns (address);
}

contract DeadlineRevertRecipient {
    /// @notice `IInterchainSecurityModule.Types.NULL`.
    uint8 public constant moduleType = 6;

    function interchainSecurityModule() external view returns (address) {
        return address(this);
    }

    function verify(
        bytes calldata,
        bytes calldata
    ) external pure returns (bool) {
        return true;
    }

    function handle(
        uint32 _origin,
        bytes32 _sender,
        bytes calldata _body
    ) external payable {
        (
            uint256 deadline,
            bool onlyWhenProcessedDirectly,
            uint32 nonce,
            string memory reason
        ) = abi.decode(_body, (uint256, bool, uint32, string));
        if (block.timestamp < deadline) return;
        if (
            onlyWhenProcessedDirectly &&
            _processedByContract(_origin, _sender, nonce, _body)
        ) {
            return;
        }
        revert(reason);
    }

    function _processedByContract(
        uint32 _origin,
        bytes32 _sender,
        uint32 _nonce,
        bytes calldata _body
    ) internal view returns (bool) {
        IMailboxDeliveries mailbox = IMailboxDeliveries(msg.sender);
        bytes32 id = keccak256(
            abi.encodePacked(
                mailbox.VERSION(),
                _nonce,
                _origin,
                _sender,
                mailbox.localDomain(),
                bytes32(uint256(uint160(address(this)))),
                _body
            )
        );
        return mailbox.processor(id).code.length > 0;
    }
}
