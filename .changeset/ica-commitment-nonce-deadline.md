---
'@hyperlane-xyz/core': major
---

The ICA commit-reveal flow changes:

- Each commitment is now identified by its hash and a per-router nonce, with an optional deadline.
- The COMMITMENT body gains two fields:
  - `nonce`: identifies this commit-reveal, so the same salt and calls can be committed again.
  - `deadline`: the time after which the calls no longer run (`type(uint256).max` for none).
- The REVEAL body gains two fields:
  - `account salt`: names the account the commitment was made for.
  - `nonce`: links the REVEAL to its COMMITMENT.
- `OwnableMulticall.setCommitment`, `commitments` and `revealAndExecute` now take the nonce.
- `CommitmentReadIsm` now only executes on the account named by the REVEAL.
- `InterchainAccountRouter` adds `callRemoteCommitRevealWithDeadline`, `commitmentNonce`, `getRemoteInterchainAccountSalt` and `getLocalInterchainAccountFromSalt`.
