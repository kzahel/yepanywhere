# AAR's larger Codex body budget is not rolled out or hosted-qualified

On 2026-12-11, two Codex 0.175.0 sessions had 34.55 MiB across 38 images and
32.39 MiB across 27 images, counting base64 alone. Released AAR builds
enforced a 32 MiB HTTP request limit. AAR's `readBody` in `src/server.ts`
rejected the sessions' next Responses POSTs with `413 request body too large`.

The fix is merged on `main` in both repositories. AAR `4a9016a` raised
`DEFAULT_LIMITS.maxBodyBytes` in `src/types.ts` from 32 MiB to 128 MiB and
added Codex Responses WebSocket proxying. AAR `0dff29c` hardened that
implementation. YA `01084d909` enables Codex WebSockets only when the
committed binding advertises support; see the
[binding opt-in](../topics/agent-auth-router.md#binding-transport-2026-11-25).
The combination was verified locally against `wss://chatgpt.com`. Only
requests on an open WebSocket that reuse `previous_response_id` send just the
new input. Any other request carries the full history and stays bounded by
`maxBodyBytes`.

Two gaps remain:

- Fleet AAR hosts still need the release rolled out. Until then, routed
  image-heavy sessions keep hitting the old 32 MiB limit.
- WebSocket upgrades through hosted HTTPS AAR deployments are not yet
  qualified. Codex resends the full history over HTTP when an upgrade is
  refused, and on the first WebSocket request after a disconnect. Qualify
  both paths there with synthetic large histories.

YA now labels a structured Codex HTTP 413 as "Request too large" and shows
recovery guidance; it no longer reports it as a network failure. Codex still
resends the same oversized body on each automatic retry, which needs an
upstream fix.

Found 2026-12-11 while probing AAR-routed Codex image-heavy turns.
