# Volatile deferred messages block safe reload and surface as opaque double blockers

Safe reload (`POST /api/dev/safe-restart`) keeps active turns alive across all
providers (Antigravity, Claude, Codex, Gemini, Grok, OpenCode, Pi) inside the
external reload-safe provider host, but a single queued non-patient deferred
message in Hono memory blocks reload for the entire server.

## What is wrong

1. **Non-patient deferred messages are volatile across backend reload:**
   `ProcessDeferredQueue.preserveForRestart()`
   (`packages/server/src/supervisor/process-deferred-queue.ts:177-190`) only
   persists entries with `metadata.deliveryIntent === "patient"`
   (`hasPatientQueueIntent` in
   `packages/server/src/supervisor/deferred-queue-entries.ts:39-44`). Ordinary
   turn-end deferred follow-ups live only in Hono memory, so
   `Process.canDetachForServerReload()`
   (`packages/server/src/supervisor/Process.ts:1468-1475`) returns `false`
   whenever `queueDepth > 0 || hasVolatileDeferredMessages()`.
2. **One queued follow-up looks like two unrelated opaque blockers:**
   Because `countInterruptibleRestartWorkers()`
   (`packages/server/src/supervisor/restart-work.ts:12-21`) counts any active
   worker where `!process.canDetachForServerReload()`, and
   `SupervisorEventPublisher.getQueuedSessionMessageCount()`
   (`packages/server/src/supervisor/SupervisorEventPublisher.ts:323-331`) counts
   `queueDepth + getDeferredQueueSummary().length`, a single session with one
   volatile deferred message causes `GET /api/dev/safe-restart` to report both
   `{"type":"active-sessions","count":1}` and `{"type":"session-queue","count":1}`
   with no session ID or reason explaining that all 19 active turns are
   reload-safe and only one queued message is holding the reload.

## Concrete incident

During a fleet rollout on 2026-12-28, `work-desktop` had 19 `in-turn` sessions
(14 Antigravity, 4 Claude, 1 Codex) all hosted in the external reload-safe
provider host, yet `GET /api/dev/safe-restart` stayed blocked with
`[{"type":"active-sessions","count":1},{"type":"session-queue","count":1}]`
because a single Antigravity session (`deferredQueueDepth: 1`) held one
non-patient deferred follow-up in memory.

## Why not fixed in place

Persisting and automatically reattaching non-patient deferred messages across
Hono reload (without pausing them for manual resume like patient
`paused-after-restart` items) needs handoff semantics between the restarting
backend, the detached provider runtime's turn-end boundary, and race handling
if the turn finishes during reload.

## Direction

1. **Preserve and auto-reattach volatile deferred messages across safe reload:**
   Persist in-memory turn-end deferred entries into the restart handoff state
   before `SIGHUP`, reload them onto the reattached `Process` on startup, and
   let them auto-deliver when the hosted turn settles (or immediately if the
   turn already finished during the reload window), so ordinary deferred
   follow-ups no longer block `canDetachForServerReload()`.
2. **Make safe-restart blockers self-explaining:** Surface the blocking session
   IDs and exact non-detachable reason (e.g., queued input vs. in-process
   runtime) on `GET /api/dev/safe-restart`, and avoid double-counting a single
   queued-input session as an unexplained `active-sessions` blocker.

Found 2026-12-28 while rolling out Yep Anywhere updates across the fleet via `scripts/fleet-update-ya`.
