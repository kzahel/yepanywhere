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

2. **`POST /inputs` with `delivery: "steer"` bypasses preceding queued entries instead of flushing/coalescing them**
   (`packages/server/src/core-api/native-session-inputs.ts:512-531`,
   `packages/server/src/supervisor/process-deferred-queue.ts:192-225,712-745`):
   - `request.delivery === "steer"` calls `process.queueMessage(message)`
     directly, which only checks `waitsBehindHeldSends` and otherwise jumps
     ahead of `this.entries`, delivering the new steer out of order while
     leaving earlier `deferred` and `patient` messages stuck behind it.
   - Only the UI-side `steerPatientDeferredMessagesThrough(tempId)` flushes
     preceding `patient` entries (joining adjacent same-sender entries when
     `joinWindowSeconds > 0`), and even that explicitly leaves regular
     `deferred` entries behind (`process-deferred-queue.ts:716`).
   - A soft-steer (non-tool-interrupting) coordination message sent behind
     already-queued `deferred`/`patient` messages from the same sender should
     optionally flush/coalesce preceding queued entries (respecting join/batch
     concatenation when enabled) so steering never arrives out of order.

3. **Boss API instructions omit queue hygiene, delivery verification, and steering guidance**
   (`packages/server/src/agent-api/command-instructions.ts:98-135`):
   - `bossApiInstructions` says only that `ya-v0 send ID --detach` delivers
     "when its turn ends", with no rule to:
     - check session `state` and `queuedInputs` (via `ya-v0 roster` /
       `/sessions/{id}` / `/inputs`) before stacking more follow-ups onto an
       `in-turn` session;
     - never claim a session "has" or "received" a message when the receipt
       still says `delivery=unknown` / `status=queued` (admission ≠ delivery);
     - cancel/coalesce superseded queued follow-ups into one prompt rather than
       queuing 8 incremental amendments;
     - use soft-steer (`--delivery steer`, once wired) when an active turn
       needs mid-turn course correction instead of waiting for a 30-minute turn
       to finish on stale instructions;
     - always refresh via `ya-v0 scope ID` (never read raw
       `~/.yep-anywhere/conversations/<id>.md`, which can lag hours behind the
       native rollout).

## Cheap next fixes

1. Add `--delivery deferred|patient|steer`, `ya-v0 inputs <id>`, and
   `ya-v0 cancel-input <id> <inputId>` to `scripts/ya-v0.mjs`, and print live
   `state` + `queuedInputs` count in `ya-v0 send --detach` output whenever the
   target is `in-turn` or already has queued inputs.
2. Add an explicit flush-preceding option (or default same-sender flush with
   concatenation when `joinWindowSeconds > 0`) when steering over queued
   `deferred`/`patient` inputs in `process-deferred-queue.ts` and
   `native-session-inputs.ts`, preserving non-tool-interrupting soft-steer
   semantics.
3. Update `bossApiInstructions` in
   `packages/server/src/agent-api/command-instructions.ts` with the queue
   hygiene, receipt-vs-delivery distinction, and soft-steer rules above.

Found 2026-12-30 while bossing session `0b47f04e-4533-4e86-b324-1d9dbf734a0d`
in `/local/graehl/trtllm-speculative/draft` (Contributing-model: 4-neon).
