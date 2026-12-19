# Stop immediately after Enter can fail with HTTP 500

In the isolated Codex browser fixture, clicking Stop as soon as it appeared
after sending a second turn returned HTTP 500 from the process interrupt
endpoint. The composer still showed an active turn. Waiting for the peer to
observe the second `turn/start` before clicking made the check pass.

Reproduce in `packages/client/e2e/provider-steering.spec.ts` by removing the
second-start wait in the interruption case. Capture the response body and
compare the process ID with the current owner before changing cancellation
timing. The failing trace establishes the HTTP error, not its underlying
cause. This is separate from attributing a confirmed interruption and
requires checking the interrupt-to-abort fallback during startup.

Found 2026-12-19 while checking Codex Stop attribution.
Contributing-model: 6.3-Astra
