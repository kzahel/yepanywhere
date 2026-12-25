# v0 `delivery: "patient"` (and any Hono `queuePush`) silently dropped when provider-host `session-turn` is active

Noticed 2026-12-25 while a project boss queued a `delivery: "patient"` prompt
onto active Codex session `23352e72-5844-4a7f-8cfa-4ce5132abd22`
(`gpt-6.3-astra`). Root-caused 2026-12-25 against live receipt state,
`.agentctl/messages/`, the Codex rollout, and server/provider-host source.

## Verified timeline & evidence

- **Prior `provider-host` `session-turn` backlog:** Eight peer coordination
  messages (`Coordination request from session ...`, `transport: "provider-host"`,
  `delivery: "queued"`, runtime `4b6dd9f6-aebc-4ca3-9622-c866b0bdfe68`) were
  queued onto `23352e72` via `agentctl` between `20:53:03Z` and `21:11:23Z`
  (six before `eedb521f` at `20:53:03Z`–`21:04:42Z`, two after at `21:10:31Z`
  and `21:11:23Z`, recorded in
  `.agentctl/messages/23352e72-5844-4a7f-8cfa-4ce5132abd22/*.json`), sitting in
  `ProviderSessionOwner.deferredSubmissions`.
- **Boss input queued:** `2026-12-25T21:06:57.804Z` via
  `POST /v0/servers/self/sessions/23352e72-5844-4a7f-8cfa-4ce5132abd22/inputs`
  (`type: "prompt"`, `delivery: "patient"`, receipt
  `eedb521f-6e34-4ddf-8ff1-9074342a482f`, `requestId:
  "boss-ya-queue-gaps-and-rename-20261225-01"`, creator session
  `43417733-1896-4f83-ae59-827872aa6b39`). Held in Hono's
  `ProcessDeferredQueue`.
- **Turn end & release:** `23352e72` finished its active turn in Codex rollout
  `/home/graehl/.codex/sessions/2026/12/25/rollout-2026-12-25T20-29-40-01a2aee5-1e2f-7570-96f0-a0cde7599e34.jsonl`
  at `2026-12-25T21:19:49.167Z` (`L2695`, assistant message completed) /
  `21:19:49.306Z` (`L2698`, `event_msg/task_complete`). At
  `2026-12-25T21:19:49.543Z`, receipt `eedb521f` updated to:
  - `state: "accepted"`
  - `input: { type: "prompt", delivery: "patient", status: "released" }`
  - **`delivery: "unknown"`**, `completion: "unknown"`
  and `GET .../inputs` became empty (`{"items": []}`).
- **Silent loss:** Beginning two seconds later (`21:19:51.109Z` `L2700`
  `task_started` / `21:19:51.762Z` `L2702` first user message), all **8**
  queued peer coordination messages ran sequentially on `23352e72` through
  `21:23:43.792Z` (`L2917` assistant message, `L2920` `task_complete`).
  The boss prompt `eedb521f` **never reached Codex** (the `User
  representative:` turn at `L2927`, `21:41:25.369Z`, is a later manual resend).
  No error was logged, and `eedb521f` stayed permanently at
  `status: "released", delivery: "unknown"`.

## Root cause

Three interacting defects make any Hono-side `queuePush` racing against a
provider-host `session-turn` (`auxiliarySubmission`) drop silently:

1. **Provider worker deterministically wins the turn-end race:**
   In `packages/server/src/sdk/providers/provider-session-owner.ts:616-620`,
   when `drainProviderIterator()` receives `message.type === "result"`, it
   writes the event to the Hono socket (`this.bufferEvent(message)`) and
   **immediately** sets `this.activeProviderTurn = false` and calls
   `this.drainDeferredSubmissions()` (`provider-session-owner.ts:907-925`).
   `drainDeferredSubmissions()` shifts the first queued `session-turn` and
   calls `startAuxiliarySubmission()` (`provider-session-owner.ts:927-942`),
   which **synchronously** sets `this.auxiliarySubmission = auxiliarySubmission`
   before Hono can receive `result` and promote its deferred queue.

2. **Fire-and-forget `queuePush` is rejected by the worker and swallowed by Hono:**
   - When Hono receives `result` (`21:19:49.543Z`),
     `ProcessTurnBoundary.continueAfterTurnBoundary()`
     (`packages/server/src/supervisor/process-turn-boundary.ts:214-219`) calls
     `ProcessDeferredQueue.promoteEligibleDeferredAfterTurn()`
     (`packages/server/src/supervisor/process-deferred-queue.ts:482-507`). On
     Codex, `usesPatientDeliveryPath` is `false` so `deliversAtTurnEnd` is
     `true` (`packages/server/src/supervisor/deferred-queue-entries.ts:48-68`).
   - `deliverDeferredGroup()` (`process-deferred-queue.ts:518-545`) calls
     `ProcessInputDelivery.queuePreparedMessage()`
     (`packages/server/src/supervisor/process-input-delivery.ts:448-455`),
     which calls `HostedMessageQueue.push()`
     (`packages/server/src/sdk/providers/hosted-message-queue.ts:50-55`).
   - `HostedMessageQueue.push()` sends a **fire-and-forget**
     `{ type: "queuePush", message }` frame (no RPC `id`, no acknowledgement)
     and synchronously returns `{ success: true, position }`. `deliverDeferredGroup()`
     immediately removes the entry from `this.entries`, deletes its persisted
     row, and emits `deferred-queue` (`reason: "promoted"`).
   - When `{ type: "queuePush", message }` arrives at the worker,
     `ProviderSessionOwner.handleControllerRequest()`
     (`packages/server/src/sdk/providers/provider-session-owner.ts:546-552`)
     sees `this.auxiliarySubmission !== null` and throws
     `new Error("A provider-host session turn is already active")`.
   - `ProviderRuntimeSocketAdapter`
     (`packages/server/src/sdk/providers/provider-runtime-socket-adapter.ts:71-73`)
     catches the throw and calls `owner.emitControllerError(request, error)`
     (`provider-session-owner.ts:588-596`), which emits
     `{ type: "rpcResult", id: undefined, ok: false, error: ... }` because
     `queuePush` has no numeric `id`.
   - `HostedAgentSession.resolveRpc()`
     (`packages/server/src/sdk/providers/hosted-agent-session.ts:461-465`)
     computes `Number(undefined)` (`NaN`), misses `this.pendingRpc`, and
     returns silently — no log, no retry, no failure signal. (The rejected
     message also stays stranded in `HostedMessageQueue.pending`, and its
     optimistic user echo was already emitted to `transcript.replay`/SSE.)

3. **Premature receipt release:**
   Because `queuePreparedMessage()` synchronously recorded `eedb521f` in
   `acceptedApiInputs` (`process-input-delivery.ts:454`), `observeQueuedInput()`
   (`packages/server/src/core-api/native-session-inputs.ts:147-148`) sees
   `process.hasAcceptedApiInput(tempId)` on the `"promoted"` event, marks
   `input: { status: "released" }`, and unsubscribes. Because the worker never
   enqueued or yielded the message, `observeApiInputConsumed`
   (`packages/server/src/core-api/native-session-commands.ts:192-194`) never
   fires, leaving `delivery: "unknown"` and `completion: "unknown"` forever.

**Broader scope:** This is not specific to `delivery: "patient"` or Codex. Any
Hono-originated `HostedMessageQueue.push()` (`deferred`, `patient` on turn-end
or quiet-interval release, idle `queueMessage`, or refused-steer fallback) sent
while `ProviderSessionOwner.auxiliarySubmission` is active — or racing against
`drainDeferredSubmissions()` at turn end — is silently dropped by the same path.

## Proposed fix

1. **Eliminate silent `queuePush` drops in the worker/controller protocol:**
   - In `packages/server/src/sdk/providers/provider-session-owner.ts:546-552`,
     either buffer/queue `queuePush` behind the active `auxiliarySubmission`
     (draining in FIFO/priority order once the auxiliary turn finishes) instead
     of throwing while `this.auxiliarySubmission` is set, **and/or** give
     `queuePush` an acknowledged rejection path (RPC or explicit
     `queuePushRejected` frame) rather than a fire-and-forget frame.
   - In `packages/server/src/sdk/providers/hosted-agent-session.ts:461-472`,
     log/surface unmatched `rpcResult` errors (`id === undefined` / `NaN`,
     `ok: false`) instead of silently ignoring them.
2. **Keep deferred/persisted input and receipt durability until worker acceptance:**
   - In `packages/server/src/supervisor/process-deferred-queue.ts:518-545`,
     `packages/server/src/supervisor/process-input-delivery.ts:448-455`, and
     `packages/server/src/core-api/native-session-inputs.ts:147-148`, do not
     discard the persisted deferred entry or settle `input.status: "released"`
     on a rejection; on worker-side refusal, re-queue the entry (or transition
     the receipt to a terminal error state and notify the creator).

Found 2026-12-25 while a project boss queued a `delivery: "patient"` prompt onto Codex session `23352e72`.
Contributing-model: 4-neon-high
Contributing-model: 4-neon
