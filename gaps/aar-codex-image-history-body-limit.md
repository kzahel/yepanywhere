# AAR rejects large Codex image histories on HTTP

AAR's `origin/main` and released builds still enforce the 32 MiB HTTP request
limit and lack Codex WebSocket proxying. The parallel AAR fix branch is
pending merge and release. On 2026-12-11, two Codex 0.175.0 sessions had
34.55 MiB across 38 images and 32.39 MiB across 27 images, counting base64
alone. AAR's `readBody` in `src/server.ts` rejected their next Responses POSTs
with `413 request body too large`. The default budget is
`DEFAULT_LIMITS.maxBodyBytes` in `src/types.ts`.

The [YA binding opt-in](../topics/agent-auth-router.md#binding-transport-2026-11-25)
needs an AAR release and rollout, followed by live qualification against
`wss://chatgpt.com`. In a local probe, an open WebSocket sent only new input
with `previous_response_id`. Codex resent the full history on HTTP fallback
after an upgrade refusal and on the first WebSocket request after a forced
disconnect. Those resends remain bounded by AAR's `maxBodyBytes`. Qualify
both paths with synthetic large histories on the AAR side.

Found 2026-12-11 while probing AAR-routed Codex image-heavy turns.
