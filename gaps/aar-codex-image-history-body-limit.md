# Large Codex image histories still resend full payloads on reconnect or fallback

On 2026-12-11, two Codex 0.175.0 sessions accumulated 34.55 MiB across 38
images and 32.39 MiB across 27 images (base64 alone) and hit AAR's former
32 MiB HTTP body limit (`413 request body too large`).

The router and YA transport fixes are merged and verified locally and over a
reverse-proxied hosted HTTPS AAR deployment:

- AAR `4a9016a`, `0dff29c`, and `cd7985c` raised `DEFAULT_LIMITS.maxBodyBytes`
  in `src/types.ts` from 32 MiB to 128 MiB, added Codex Responses WebSocket
  proxying with graceful idle-socket drain (`1001`) and `101` message-size
  clamping, and verified the YA↔AAR WebSocket path in AAR's cross-repo
  integration suite (`integration/yepanywhere/integration.test.mjs`).
- YA `01084d909` and `9456f3199` opt into Codex WebSockets when the committed
  binding advertises support ([binding opt-in](../topics/agent-auth-router.md#binding-transport-2026-11-25))
  and classify structured Codex HTTP 413 errors as "Request too large" with
  recovery guidance instead of generic network failures.

Remaining narrow gaps:

- Only turns on a warm WebSocket that reuse `previous_response_id` avoid
  re-sending prior images. Cold reconnects and HTTP fallback after an upgrade
  refusal still resend the full history and stay bounded by `maxBodyBytes`,
  upstream limits, and any reverse-proxy body limits (not yet stress-tested
  with synthetic >32 MiB payloads through hosted HTTPS reverse proxies).
- Codex still resends the same oversized body on each automatic retry after a
  413, which requires an upstream Codex fix.
- Published npm YA releases still need the next release cut to pick up
  `01084d909` and `9456f3199`.

Found 2026-12-11 while probing AAR-routed Codex image-heavy turns; narrowed
after AAR `cd7985c` / YA `9456f3199` rollout and hosted HTTPS WS verification.
