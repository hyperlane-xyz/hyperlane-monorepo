---
'@hyperlane-xyz/utils': minor
'@hyperlane-xyz/forking-sdk': patch
---

`sleep` gained an optional `AbortSignal` parameter: when the signal is already aborted or aborts during the wait, the timer is cleared and the returned promise rejects with the signal's reason unchanged. Calls without a signal behave as before. The forking SDK's readiness polling now waits through this shared `sleep` instead of a private copy, and still rejects with an `Error` when aborted with a non-`Error` reason.
