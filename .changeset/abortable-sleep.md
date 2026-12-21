---
'@hyperlane-xyz/utils': minor
'@hyperlane-xyz/forking-sdk': patch
---

A `sleepWithSignal(ms, signal?)` helper was added alongside `sleep`: when the signal is already aborted or aborts during the wait, the timer is cleared and the returned promise rejects with the signal's reason unchanged. `sleep` itself is unchanged. The forking SDK's readiness polling now waits through `sleepWithSignal` instead of a private copy, and still rejects with an `Error` when aborted with a non-`Error` reason.
