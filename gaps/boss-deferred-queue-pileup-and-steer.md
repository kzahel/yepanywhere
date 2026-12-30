# Boss follow-ups pile up unread in deferred queue during long turns, with no soft-steer or queue-coalesce path in `ya-v0`

During a 22+ minute continuous Claude Opus 5.6 turn on session
`0b47f04e-4533-4e86-b324-1d9dbf734a0d` (started `2026-12-30T03:52:27Z`,
auto-compacted mid-turn at `03:57:18Z`, still `state: "in-turn"` at `04:14:49Z`),
8 consecutive coordination follow-ups sent by the project boss via
`ya-v0 send --detach` between `03:52:49Z` and `04:06:03Z` sat completely
undelivered (`delivery: "deferred"`, `status: "queued"`). Because a single
Claude turn can span 20–40+ minutes, the worker kept executing the superseded
first prompt while the boss treated `accepted receipt=... delivery=unknown` as
delivered and failed to inspect `queuedInputs` or refresh the conversation file
via `ya-v0 scope`.

## Concrete defects found in code

1. **`ya-v0 send` cannot soft-steer or inspect/cancel queued inputs**
   (`scripts/ya-v0.mjs:2158-2266`):
   - `ya-v0 send` always posts `{ type: "prompt", text }` with no `--delivery`
     flag, so every follow-up defaults to `delivery: "deferred"` (wait until
     full turn end).
   - `ya-v0 send --detach` returns `accepted receipt=... delivery=unknown`
     without surfacing the target's `state` or `queuedInputs` depth (e.g.
     warning when `queuedInputs > 0` on an `in-turn` session).
   - `ya-v0` exposes no `inputs` / `cancel-input` subcommands for a boss to
     list, cancel, or coalesce superseded queued follow-ups before piling up a
     stack of redundant messages.

2. **No delivery deadline to escalate `patient`/`deferred` into provider-safe soft-steer, and direct `steer` bypasses preceding queued entries**
   (`packages/server/src/core-api/native-session-inputs.ts:512-531`,
   `packages/server/src/supervisor/process-deferred-queue.ts:192-225,712-745`,
   `packages/server/src/supervisor/deferred-queue-entries.ts:105-115`,
   `packages/server/src/supervisor/deferredDeliverySettings.ts:17-22`):
   - The existing `Batch Window (Seconds)` (`deferredJoinWindowSeconds`) only
     controls whether messages whose **compose times** are close get joined at
     a delivery boundary (`0 = never batch`), and `patienceSeconds` only
     controls quiet-interval waiting **after** verified idle — neither bounds
     how long a queued message rots behind a 20–40 min running turn.
   - `POST /inputs` with `delivery: "steer"` calls `process.queueMessage(message)`
     directly, jumping ahead of `this.entries` out of order while leaving
     earlier `deferred`/`patient` messages behind it. Only the UI-side
     `steerPatientDeferredMessagesThrough(tempId)` flushes preceding `patient`
     entries (joining adjacent same-sender entries when `joinWindowSeconds > 0`),
     and even that skips regular `deferred` entries (`process-deferred-queue.ts:716`).
   - **Target design (graehl, 2026-12-30):** support a **delivery deadline**
     (max-wait timer while busy) on `patient`/`deferred` queued messages that
     automatically escalates the entry — and preceding same-sender queued
     entries in order (with concatenation if batch-joining applies) — into the
     default **provider-safe soft-steer** (respecting provider-specific
     tool-call protection, i.e., non-tool-interrupting steer). Bosses should
     use this delivery mode by default when changing the course of an active
     session.

3. **No cheap busyness / responsiveness query in session inspection or `ya-v0`**
   (`packages/server/src/core-api/session-inspection.ts:10-51`):
   - `inspectApiSession` exposes only a bare `queuedInputs` count (and zeroes
     it out when a compaction gate is `failed`/`unconfirmed`!), with no cheap
     busyness indicator showing inability to respond to regular `deferred` /
     `patient` queued messages: no `turnStartedAt` / `inTurnDurationMs`, no
     `oldestQueuedAt` or breakdown by delivery mode, no `compactionBlocked` /
     `providerRetainingWork` / active tool-call state.
   - A boss needs one lightweight query (`ya-v0 roster` / `GET /sessions/{id}`
     / `ya-v0 send --detach`) to see immediately whether a worker is busy on a
     long turn and unable to consume regular queued messages, without parsing
     raw native JSONL rollouts.

4. **Boss API instructions omit queue hygiene, busyness checks, and course-change steering**
   (`packages/server/src/agent-api/command-instructions.ts:98-135`):
   - `bossApiInstructions` says only that `ya-v0 send ID --detach` delivers
     "when its turn ends", with no rule to:
     - check session busyness (`state`, turn duration, `queuedInputs`) before
       sending follow-ups or judging a worker's progress;
     - never claim a session "has" or "received" a message when the receipt
       still says `delivery=unknown` / `status=queued` (admission ≠ delivery);
     - cancel/coalesce superseded queued follow-ups into one prompt rather than
       queuing 8 incremental amendments;
     - use deadline-backed soft-steer by default when changing the course of an
       active session;
     - always refresh via `ya-v0 scope ID` (never read raw
       `~/.yep-anywhere/conversations/<id>.md`, which can lag hours behind the
       native rollout).

## Cheap next fixes

1. Add a **delivery deadline** (`steerAfterSeconds` / `deliveryDeadlineAt`) to
   queued `patient`/`deferred` inputs in `deferred-queue-entries.ts`,
   `process-deferred-queue.ts`, and `native-session-inputs.ts` that escalates
   expired entries (flushing preceding same-sender queued entries in order,
   with concatenation when enabled) into provider-safe soft-steer (respecting
   provider-specific tool-call protection).
2. Expose lightweight busyness/responsiveness telemetry in
   `inspectApiSession` (`session-inspection.ts`) — `turnStartedAt`,
   `inTurnDurationMs`, `oldestQueuedAt`, `queuedByDelivery`,
   `providerRetainingWork`, `compactionBlocked` — and surface it in
   `ya-v0 roster`, `ya-v0 send --detach`, and new `ya-v0 inputs` /
   `ya-v0 cancel-input` commands in `scripts/ya-v0.mjs` alongside
   `--delivery` / `--steer-after`.
3. Update `bossApiInstructions` in
   `packages/server/src/agent-api/command-instructions.ts` to require busyness
   checks, receipt-vs-delivery honesty, queue coalescing, and deadline-backed
   soft-steer by default on course changes.

Found 2026-12-30 while bossing session `0b47f04e-4533-4e86-b324-1d9dbf734a0d`
in `/local/graehl/trtllm-speculative/draft` (Contributing-model: 4-neon).
