---
'@hyperlane-xyz/sealevel-sdk': patch
---

Sealevel reads were made resilient to RPC throttling and outages:

- Artifact managers created by `SvmProtocolProvider` were switched to a read client that fails over across every configured RPC URL instead of using only the first.
- HTTP 429/502/503/504 responses, network failures and 20s attempt timeouts were made retryable, up to 4 attempts within a 60s per-request deadline.
- A failed URL was put on cooldown for the wait the server asks for (`Retry-After`, else `RateLimit-Reset` / `X-RateLimit-Reset`, else 15s, capped at 1 minute), shared by the clients of one provider instance.
- A URL answering 401/403 was made to be skipped for the rest of the request; other errors and caller aborts propagate unchanged.
- Retry logs were made to identify a URL only by its index and host, never its path, query or credentials.
- The first RPC URL was required to be a valid http(s) URL without embedded credentials; invalid backup URLs are skipped with a warning and duplicate URLs are kept once.
- Low-level writers were changed to read through the signer's RPC. deploy-sdk writer orchestration still reads through the failover client; that was deferred to a separate change.
- Program version queries were changed to use the fallback simulation payer only when the owner-paid simulation itself fails, not on RPC errors.
- Warp token type detection was changed to fetch its four type-specific PDAs with one `getMultipleAccounts` call.
