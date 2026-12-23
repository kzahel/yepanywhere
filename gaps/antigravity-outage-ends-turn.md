# Antigravity turns and wakes end after ~2.5 min when AAR or the network goes offline

Running AAR-routed Antigravity (`agy acp`) sessions do not survive a hosted
AAR machine going offline (for example, a laptop sleeping in a backpack) for
more than ~2.3 minutes. Two active sessions with periodic `schedule` wakes
failed with:

```text
⚠ request failed (code 502): {"error":"Upstream router unavailable"}
```

and went idle until manually prompted with `continue`, dropping their
scheduled monitoring loops. Direct `agy` has nearly the same finite ceiling
(~2.8 minutes) on raw connection failure.

## Where and what happens

- `packages/server/src/sdk/providers/router-loopback-proxy.ts`
  (`startRouterLoopbackProxy`, lines 344–352) streams each `agy` request once
  and immediately replies `502 {"error":"Upstream router unavailable"}` on
  `upstreamReq` `"error"` (and relays reverse-proxy `502`/`503`/`504`
  unchanged). It has no retry/wait loop and no separate connect timeout
  distinct from `UPSTREAM_HEADER_TIMEOUT_MS` (120 s).
- `packages/server/src/sdk/providers/antigravity.ts` and
  `packages/server/src/supervisor/Process.ts` emit no live `retrying`
  `providerRuntimeStatus` for Antigravity, so outages look stuck until `agy`
  gives up.
- Black-box probes against real `agy` `1.5.24` (`agy acp --cloud_code_endpoint`)
  with a local scripted Cloud Code server established:
  - **HTTP `502` (`Upstream router unavailable`):** ~11 retries over
    **137.5 s (~2.3 min)** with backoff capping near ~20–25 s, then
    `agent_message_chunk` `⚠ request failed (code 502): ...` and
    `stopReason: "end_turn"`. `503`, `503` + `Retry-After`, `429` +
    `Retry-After`, and mid-connect TCP reset followed the same backoff curve.
  - **Raw `ECONNREFUSED` (mock server closed right after `session/new`, no
    proxy):** retried over **169.8 s (~2.8 min)**, then `agent_message_chunk`
    `⚠ There was a network issue connecting to the server, please try again.`
    and `stopReason: "end_turn"`.
  - **Held connection (no response headers sent):** `agy` kept both
    `POST /v1internal:streamGenerateContent?alt=sse` calls open past **194 s
    (>3 min)** without timing out; a 10 s hold succeeded cleanly once `200`
    SSE arrived.
  - **Silent stream, `agy` 1.6.2 and 1.6.3 (2026-12-23):** during partial
    stalls of `daily-cloudcode-pa.googleapis.com`, `agy` logged `stream idle
    timeout (5m0s)` and retried after 4 s, 16 times that morning in ACP and
    TUI logs. Until then a new session shows its prompt and no reply, and YA
    shows no reason. Session opening has its own retry
    ([Antigravity](../topics/antigravity.md)); a prompted turn does not.
  - `agy acp` exposes no `MAX_RETRIES`-style flag or env override.
- By contrast, Claude launches set `CLAUDE_CODE_RETRY_WATCHDOG=1` and
  `CLAUDE_CODE_MAX_RETRIES=2147483647` in
  `packages/server/src/sdk/providers/env-filter.ts` (streaming `system/api_retry`
  status; see `topics/claude-api-failures-and-retries.md`), and Codex surfaces
  native `willRetry: true` stream reconnects plus YA's 16-retry / ~40.5 min
  overload retry in `packages/server/src/sdk/providers/codex-turn-consumer.ts`.

Not fixed in place because direct vs. routed `agy` parity and direct-login
token-boundary tradeoffs are not yet decided, and true OS interface-down
behavior has not been checked yet.

## Options

### Option A — Absorb AAR-hop outages in `router-loopback-proxy.ts` (routed only)

Because YA hosts the per-session loopback proxy for routed `agy`
(`packages/server/src/sdk/providers/antigravity.ts`, lines 644–655), retrying
pre-headers upstream failures inside the proxy transparently covers foreground
turns, detached `schedule` wakes, and `invoke_subagent` children with zero
synthetic user prompts:

- Pass an inference-only retry matcher from `antigravity.ts` (e.g.,
  `streamGenerateContent`) so `router-loopback-proxy.ts` stays
  provider-neutral and background 60 s `listExperiments` calls fail fast
  instead of accumulating toward `MAX_CONNECTIONS = 64`.
- Buffer POST bodies up to AAR's `32 MiB` (`maxBodyBytes`) cap for replay,
  freeing the buffer once upstream headers arrive (fall back to direct
  streaming above the cap).
- Separate a short connect/TLS deadline (~10–15 s for blackholed sleeping
  hosts) from `UPSTREAM_HEADER_TIMEOUT_MS` (120 s model TTFT), and avoid
  reusing stale pooled keep-alive sockets after an error.
- Retry pre-headers network/DNS/TLS/connect errors and reverse-proxy
  `502`/`503`/`504`; fail fast on `4xx` (`400`/`401`/`403`/`404`/`409`/`429`).
  Keep mid-stream `res.destroy()` after `200` headers so `agy`'s follow-up
  retry enters the pre-headers wait loop.
- Clear timers and abort upstream attempts immediately on `req` abort / `res`
  close (`session/cancel`) and `bridge.close()` (`topics/architecture-mandates.md`).
- Emit an `onUpstreamRetry` callback into `antigravity.ts` → `Process` so the
  UI shows yellow `retrying` status (`topics/provider-runtime-status.md`).
- Keep cold resume (`AgentAuthRouter.launch`) fail-fast so starting a stopped
  session while AAR is offline reports unavailability immediately.

*Tradeoff:* Preserves `topics/antigravity.md`'s boundary that YA never sees
direct `agy`'s Google OAuth tokens or hardcodes Google's Cloud Code URL, but
leaves direct `agy` with the native ~2.8 min ceiling if the YA host itself
loses internet.

### Option B — Route direct `agy` through the same loopback retry proxy

Launch direct `agy` with `--cloud_code_endpoint http://127.0.0.1:<port>` as
well (opt-in or default), forwarding `Authorization` untouched to
`https://daily-cloudcode-pa.googleapis.com` with the same retry/backoff and
`retrying` status.

*Tradeoff:* Gives identical outage handling across direct and routed `agy` with
zero synthetic prompts, at the cost of putting YA in transit for direct Google
OAuth bearer headers and hardcoding Google's default Cloud Code endpoint
(fragile if Google changes the host, adds cert pinning, or the user relies on
`--is_google3_workspace` / `CLOUD_CODE_URL`).

### Option C — Adapter-level auto-`"continue"` in `antigravity.ts`

Not recommended. Unlike Codex (`turn/start` with `input: []` resamples without
a user message), `agy` ACP has no empty-input resample RPC. Resuming after
`end_turn` would require injecting synthetic `"continue"` prompts (polluting
native transcripts and conflicting with `topics/core-house-cleaning.md`),
matching changeable `⚠` message text, and still missing failed native
subagents.

## Reproduction and testbed plan

1. **Native OS-network-down & hold-limit characterization (one-time +
   upgrade-candidate check):**
   - Run direct `agy` inside a `~/kzahel/machine-control` VM (or Linux
     `ip netns` / `iptables DROP`) with real interface-down (`ENETUNREACH` /
     DNS `no such host` + interface restore) to confirm whether `agy` hooks OS
     reachability events or uses the same ~2.8 min retry loop as
     `ECONNREFUSED`.
   - Measure `agy`'s exact upper per-request HTTP header timeout (beyond the
     194 s already observed) to size any proxy hold budget accurately.
   - Retain an opt-in native characterization test under
     `topics/native-provider-testing.md#checking-an-antigravity-upgrade-candidate`
     asserting `agy`'s native outage behavior without proxy retries, so a
     future `agy` release that adds persistent offline retry or a retry
     setting is noticed and any YA workaround can be retired.
2. **Fast deterministic proxy unit tests
   (`packages/server/test/antigravity-router.test.ts`):**
   - Injectable clock/backoff against a controllable loopback fake AAR
     toggling closed port (`ECONNREFUSED`), blackholed connect timeout,
     reverse-proxy `502`/`503`/`504`, mid-stream drop, and `200` SSE.
   - Verify POST body replay, fail-fast on `401`/`403`/`429` and
     `listExperiments`, immediate Stop/abort cancellation with no leaked
     timers/sockets, and `onUpstreamRetry` state transitions.
3. **Real-`agy` routed native testbed
   (`packages/server/test/native-provider/`):**
   - Launch real `agy acp` via `AntigravityProvider` + `routerLaunch` +
     `startRouterLoopbackProxy` against a controllable scripted Cloud Code
     server:
     - *Foreground outage:* take fake AAR offline before prompt, hold past
       `agy`'s native limit (or accelerated test window), bring fake AAR back,
       assert the original turn completes with no `⚠` row and no synthetic
       user turn in `transcript_full.jsonl`.
     - *Detached `schedule` wake (exact live repro):* script a 2 s `schedule`
       call, take fake AAR offline before it fires, bring fake AAR back while
       the wake's `streamGenerateContent` is held, assert the wake completes.
     - *Stop during outage:* `interrupt()` / `abort()` while offline finishes
       in `< 1 s` with proxy closed.
4. **AAR cross-repo wake + expired token test
   (`agent-auth-router/integration/yepanywhere`):**
   - Stop AAR, expire the mock Antigravity OAuth token, restart AAR while the
     proxy is retrying, and verify coordinated renewal (`coordinator.ts`)
     completes the held turn without manual intervention.

Found 2026-12-04 while investigating two AAR-routed Antigravity sessions that
failed to resume after the hosted AAR MacBook went offline.
