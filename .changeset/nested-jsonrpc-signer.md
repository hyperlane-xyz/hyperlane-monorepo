---
'@hyperlane-xyz/sdk': minor
'@hyperlane-xyz/cli': minor
---

A `jsonRpc` submitter signed with its own `privateKey` at any depth of a submission strategy, on EVM and AltVM chains. Before, only a chain's top-level `jsonRpc` `submitter` used its `privateKey`. A `jsonRpc` `feeSubmitter` and the nested ones (the internal submitter of an interchain account, the proposer of a timelock or AccessManager, and the children and fallback of a `routingSender`) silently signed with the CLI signer of the chain. A `jsonRpc` submitter without a `privateKey` still signed with the chain's signer.

For a `jsonRpc` submitter with a `privateKey`:
- On EVM chains, its signer was built like the CLI signer of a chain, including Tron and zkSync wallets.
- On AltVM chains, the chain's signer was reused for a submitter with the same `privateKey` as the chain's top-level `jsonRpc` submitter, and on Starknet the same account too. On a Starknet chain, any other submitter sent from its `accountAddress`, else its `userAddress`, like a top-level one, and was rejected without either, so two accounts sharing a key got one signer each. A submitter with both was still rejected when its `userAddress` was not the address it signed as.
- The submitter, including a chain's top-level `jsonRpc` submitter, was rejected when its `privateKey` was not the key of its `userAddress`.
- A `routingSender` rejected a `jsonRpc` child whose `privateKey` was not the key of its sender, before any of its transactions were submitted. `warp apply` checked this for the submitters it used on the route's chains before planning anything.

A top-level AltVM `routingSender` still required `--key`.

The errors of signers that could not be created from a private key no longer quoted the key. On EVM chains, an invalid key failed with an error naming only the chain, and any other failure of a Tron or zkSync wallet kept its own error. On AltVM chains, the error of the protocol SDK was kept with the key redacted.

A `jsonRpc` submitter, at any depth of a submission strategy and including a chain's top-level one, signed with the HTTP signer of its `signerUrl`, on EVM chains other than Tron and zkSync and on Sealevel chains. A `routingSender` could have several children, each signing with its own `privateKey` or its own HTTP signer. A top-level `signerUrl` took precedence over `--key`. On other chains, a `signerUrl` was rejected with an error naming the chain or protocol. Every HTTP signer was sent the same `HYP_HTTP_SIGNER_TOKEN`.

Before planning anything, `warp apply` checked every `jsonRpc` submitter with a `privateKey` or `signerUrl` of the route's chains it applied, at any depth (the chains it skipped as non-compatible, without a CLI signer, were skipped by these checks too): that its signer could be built, that it signed as its `userAddress`, and that a `routingSender` child signed as its sender. It then asked each HTTP signer for its account once and rejected one that did not sign as the address of its `signerUrl`. A chain the apply extended the route to submitted its main transactions through the deployer, so its main `submitter` was only checked when it was a `jsonRpc` one with a `privateKey` or `signerUrl`, which the deployer was built from; its `feeSubmitter` was checked, and so were the sender keys of its `routingSender` submitters. The submissions of every command checked the same before building their submitters, and `hook apply` checked them before reading its config or deploying anything.

A strategy `privateKey` holding an HTTP signer URL was rejected with an error asking for the `signerUrl` instead. Before, it was only accepted by accident, when the URL happened to pass the address format check: always for a Sealevel signer URL and for some EVM ones. `--key` still accepted an HTTP signer URL.

A `jsonRpc` submitter signing with its own `privateKey` or `signerUrl` signed through a `SeismicSigner` on Seismic chains, like the chain's signer, so its owner-gated transactions without a `gasLimit` had their gas estimated as their sender.

The default `jsonRpc` submitter factory of `getSubmitter` rejected a `privateKey` that was not the key of the chain's signer. It failed with an error naming the chain and both addresses, instead of silently signing with the chain's signer. An invalid `privateKey` failed with an error naming the chain, without quoting the key. The submitter still signed with the chain's signer, and a `jsonRpc` submitter without a `privateKey` was unaffected.

`eqSenderAddress(protocol, a, b)` was exported. It compared two transaction senders of a chain the way `RoutingSenderSubmitter` matched its sender keys: by the chain's protocol, so EVM addresses matched regardless of casing, Starknet addresses regardless of padding, and base58 Tron addresses their EVM hex form.

A `jsonRpc` submitter accepted a `signerUrl`, the loopback HTTP signer to sign with instead of a `privateKey` (`http://127.0.0.1:<port>/#<address>` or `http://[::1]:<port>/#<address>`, with the signer address as the fragment). The strategy schemas rejected a `jsonRpc` submitter with both a `privateKey` and a `signerUrl`, and a `signerUrl` that was not such a URL, at any depth. The default `jsonRpc` submitter factory rejected a `signerUrl` whose address was not the one of the chain's signer, like a `privateKey`.

`parseHttpSignerUrl`, the `HttpSignerUrl` type it returned, `isHttpSignerUrl` and `assertJsonRpcSignerSettings` were exported.

`EV5JsonRpcTxSubmitter` wrapped the signer it was given in a `SeismicSigner` on Seismic chains, as the chain's signer was, so owner-gated transactions without a `gasLimit` no longer failed during gas estimation. The chain's signer was left unchanged. `MultiProvider.wrapSeismicSigner` was added; it wrapped a signer for a chain like `maybeWrapSeismicSigner` without making it the chain's signer.
