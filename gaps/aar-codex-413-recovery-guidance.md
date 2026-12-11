# Routed Codex body-limit failures lack recovery guidance

A loopback AAR-style HTTP 413 made Codex 0.175.0 resend the same body five
times. It reported `responseStreamDisconnected.httpStatusCode = 413` during
retries and `httpConnectionFailed.httpStatusCode = 413` on the terminal
failure. YA's `packages/server/src/sdk/providers/codex-live-event-conversion.ts:414`
forwards these fields and the raw text, confirmed by running YA's Codex
adapter against the mock. The classification in
`packages/server/src/supervisor/provider-runtime-status.ts:247` is network error.
The raw error identifies the size limit but gives no recovery step for a
session whose existing image history already exceeds it.

Use the structured 413 on an AAR-routed turn to explain that the limit
applies to the whole request and that the router's request budget or a
smaller context is needed. Preserve the provider details. Codex owns the
retries, which need a separate upstream fix. The Codex WebSocket transport
negotiation leaves the turn error path alone.

Found 2026-12-11 while reproducing AAR-routed Codex HTTP 413 failures.
