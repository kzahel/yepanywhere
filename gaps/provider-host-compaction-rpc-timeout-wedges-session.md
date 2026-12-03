# Provider Host RPC timeout fails slow compactions and wedges Process

Running synchronous provider compaction (`runProviderCommand("compact", ...)`)
through the Provider Host hits a hardcoded 30-second worker RPC timeout, marking
a live compaction as failed while the provider is still compacting, and then
leaves `Process` permanently wedged in `in-turn` with an uncancellable queue
blocker.

## What is wrong

1. **Blanket 30 s worker RPC timeout on `runProviderCommand`:**
   [provider-runtime-host.ts](../packages/server/src/sdk/providers/provider-runtime-host.ts)
   sets `WORKER_RPC_TIMEOUT_MS = 30_000` (line 68) and applies it to every
   worker RPC in `rpc()` (lines 1483–1500), including `runProviderCommand`
   (lines 1954–1959). Both hosted providers that run compaction synchronously
   inside `runProviderCommand` intentionally expect much longer calls:
   - [antigravity-compaction.ts](../packages/server/src/sdk/providers/antigravity-compaction.ts)
     calls `runtime.call("session/prompt", ..., 0)` (no timeout) because `agy`
     performs full-context summarization (`CHECKPOINT`) and, when instructions
     are supplied, a second post-checkpoint continuation turn before returning
     `end_turn`.
   - [pi.ts](../packages/server/src/sdk/providers/pi.ts) calls
     `client.request({ type: "compact", ... }, 120000)` (120 s).
   - [Process.ts](../packages/server/src/supervisor/Process.ts) gives queued
     compaction a 180 s timer before marking it `unconfirmed` (lines 6009–6017).

   Since Antigravity moved into the Provider Host (`f21907dfd`), any compaction
   taking >30 s rejects with `Provider worker runProviderCommand timed out`.
   Observed live on 2026-12-02 (session `8de71db8-f57f-4e84-8368-34455279e269`,
   native Antigravity session `4eba8b81-d424-4fe8-a2cf-58ee87102e61`, receipt
   `67b1b9fb-3f71-44af-832a-081d80db2e4c`): compacting a 319k-token session took
   48 s for `CHECKPOINT` plus 26 s for `agy`'s post-checkpoint turn (~73 s
   total). The RPC timed out at 30.003 s (`08:19:27.945Z` → `08:19:57.948Z`),
   even though `agy` finished compacting cleanly to 19,757 tokens (2%) and
   emitted `compact_boundary` at `08:20:41.384Z`.

2. **`Process` wedges permanently in `in-turn` when `runProviderCommandFn` throws:**
   In [Process.ts](../packages/server/src/supervisor/Process.ts)
   `dispatchQueuedCompaction` (lines 6036–6109), `operation.started = true` is
   set before awaiting `runProviderCommandFn`. When the RPC times out and
   throws, the `catch` block (lines 6097–6108) marks the entry failed, sees
   `operation.started === true`, skips `operation.ready = true` and
   `transitionToIdle()`, and waits for `{ type: "result" }` in
   `observeQueuedCompaction` (lines 6125–6152) to release `this.queuedCompaction`.
   Because [antigravity.ts](../packages/server/src/sdk/providers/antigravity.ts)
   (lines 1053–1062) and [pi.ts](../packages/server/src/sdk/providers/pi.ts)
   complete synchronously via `{ handled: true, completion: "completed" }` and
   only publish `compact_boundary` (never `{ type: "result" }`), the late
   `compact_boundary` sets `operation.boundary = true` but never sets
   `operation.ready = true`. `this.queuedCompaction` is never released,
   `cancellable` stays `false` (line 4555), `Process` remains stuck in `in-turn`
   (`long-silent-unverified`), and all subsequent deferred user input is blocked
   until the process is stopped.

3. **Adjacent live-view quirk during `agy` compaction (worth checking while in seam):**
   [antigravity.ts](../packages/server/src/sdk/providers/antigravity.ts) drops
   live updates while `compacting === true` (line 1118, `else if (!compacting)`),
   so `agy`'s post-checkpoint continuation turn (steps 221–223) did not stream
   into the live transcript even after `compact_boundary` was emitted; those
   steps only appear on a cold read of `transcript.jsonl`.

## Proposed solution

1. **Exempt long-running `runProviderCommand` calls from the 30 s control RPC timeout:**
   - Give `HostedWorkerSession.rpc()` in
     [provider-runtime-host.ts](../packages/server/src/sdk/providers/provider-runtime-host.ts)
     a per-method (or parameterised) timeout so short control RPCs (`interrupt`,
     `setModel`, `supportedModels`, etc.) keep the 30 s bound, while
     `runProviderCommand` either has no client-side RPC timer (`0`) or a budget
     strictly greater than `Process`'s compaction window (e.g. `>= 240_000` ms,
     or no timeout, relying on worker socket disconnect, `Process`'s 180 s
     `unconfirmed` timer, and provider-native timeouts).
   - Check direct/non-queued `runProviderCommand` callers as well so manual
     `/compact` through the hosted worker also doesn't fail at 30 s.

2. **Make `Process` recover cleanly if `runProviderCommandFn` throws or times out on a non-`result` provider:**
   - Decide explicitly how `dispatchQueuedCompaction` handles an uncertain/thrown
     `runProviderCommandFn` error after `started = true`:
     - Do not leave `this.queuedCompaction` waiting forever for a `{ type: "result" }`
       message that a synchronous-completion provider (`antigravity`, `pi`) will
       never emit.
     - Either settle on a late `compact_boundary` when the provider signals
       synchronous completion (while keeping the existing Claude/Codex invariant
       in [process.queued-compaction.test.ts](../packages/server/test/process.queued-compaction.test.ts)
       that turn-based providers wait for *both* `compact_boundary` and `result`),
       or have `antigravity.ts`/`pi.ts` publish an explicit terminal completion
       marker when a background compaction finishes, and ensure definitive
       failures release `this.queuedCompaction`, restore `cancellable: true`,
       and transition back to `idle`.

## Validation plan

Existing [native-compact.test.ts](../packages/server/test/native-provider/native-compact.test.ts)
passed because it uses in-process `nativeFixture()` (bypassing Provider Host
RPC) and completes the synthetic model calls immediately.

1. **Fast unit/integration tests (no 31 s sleeps in CI):**
   - [provider-runtime-host.test.ts](../packages/server/test/sdk/providers/provider-runtime-host.test.ts):
     parameterise/inject a short control RPC timeout (e.g. `100 ms`) in test and
     verify a hosted `runProviderCommand("compact", ...)` that resolves after
     `> controlTimeoutMs` succeeds instead of rejecting with
     `Provider worker runProviderCommand timed out`, while an ordinary control
     RPC still respects the short timeout.
   - [process.queued-compaction.test.ts](../packages/server/test/process.queued-compaction.test.ts):
     cover `runProviderCommandFn` rejecting after `started = true` for a
     synchronous-completion provider (no `{ type: "result" }` event), verifying
     `Process` does not wedge permanently in `in-turn` with `cancellable: false`
     and recovers cleanly when the late `compact_boundary` arrives (or allows
     cancellation on real failure).

2. **Real `agy` + synthetic inference through the Provider Host:**
   - The repo already supports synthetic inference with the real pinned `agy`
     binary (`1.5.13`) via
     [model-server.ts](../packages/server/test/native-provider/model-server.ts)
     (`ModelWire = "gemini"`) and full-server + Provider Host harness
     [app-fixture.ts](../packages/server/test/native-provider/app-fixture.ts)
     (`providerHost: true` by default).
   - Add a hosted compaction test using `app-fixture.ts` (for `antigravity`,
     and optionally `pi`) where the synthetic model server holds the compaction
     `summary` (and/or `nativeContinuation`) response open past a configured
     short control RPC timeout before calling `finish(...)`, and verify:
     - deferred `/compact` completes cleanly (`completion: "compacted"`),
     - follow-up deferred message delivers automatically after compaction,
     - session returns to `idle` with an empty deferred queue.

3. **Real-model manual verification (cheap model):**
   - On a live local YA server with Provider Host enabled, start an Antigravity
     session on a cheap model (or a session large enough that `/compact` takes
     >30 s), queue a deferred `/compact <instructions>` followed by a deferred
     follow-up prompt (via v0 API or UI), and confirm the compaction completes
     past 30 s, the UI does not show `Compaction failed; waiting`, the follow-up
     prompt delivers automatically, and the post-compaction transcript updates
     cleanly.

Found 2026-12-02 while triaging stuck Antigravity session `8de71db8-f57f-4e84-8368-34455279e269` (native `4eba8b81-d424-4fe8-a2cf-58ee87102e61`) whose self-compaction succeeded in `agy` but timed out at 30 s over Provider Host RPC and wedged the UI.
