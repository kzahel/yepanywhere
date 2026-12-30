# Queued messages (server-authoritative)

> Queued ("deferred") messages are server-owned state. The client renders the
> server's list and issues add/cancel requests. It never keeps its own copy of
> the queue or reconciles by text. Long-lived patient entries are durable
> server state while queued; short-term direct/deferred entries remain
> process-local. YA-local command chips may reuse this projection without
> entering any provider-delivery queue.

Topic: queued-messages

This note defines the intended design for queued messages. It is a deliberate
simplification back toward the original, working implementation. The current
code diverges from it — it mirrors the queue into `localStorage`, layers on
client-only delivery states, and reconciles the two stores by fuzzy text
matching. That divergence is the source of a large, untrustworthy class of
split-brain bugs (see "What we are removing" below) and is being corrected.

Provider-level delivery facts (Claude `now/next/later` lanes, Codex
`turn/steer`, end-of-turn boundaries) live in
[steer-queue-provider-differences.md](steer-queue-provider-differences.md). The
busy/idle composer contract lives in
[message-control-steer-queue-btw-later-interrupt.md](message-control-steer-queue-btw-later-interrupt.md).
This note is narrower: it governs *where queued-message state lives and how the
client learns about it*.

Terminology warning: current code stores both short-term `deferred` entries and
long-lived `patient` entries in `Process.deferredQueue`. In product discussion,
"the queued messages worth preserving" usually means the patient queue: visible,
cancellable entries that wait for verified idle and can remain pending for many
minutes.

## Principles

1. **Server-authoritative.** Live queue state is owned by the in-process queue
   on `Process` (`deferredQueue`), while restart-recovered patient entries are
   owned by the server persistence service. Every client renders exactly the
   server's canonical projection of those two stores. There is no client-side
   queue model, merge step, or reconciliation pass.
2. **There is one composer draft, and it is the only client-persisted state.**
   Queued messages introduce no draft of their own. The only thing persisted on
   the client is the existing main session composer draft — the text you are
   typing — using the same draft persistence the composer already has. "Queue"
   versus "send now" is a routing decision made at submit time on that single
   composer's content (the steering mechanism), not a separate editor or a
   separate draft store. The queue itself is never written to `localStorage`.
3. **Identity is a server-owned id, never text.** Messages are addressed by id.
   Three queued messages that all say "proceed" are three distinct ids and are
   never collapsed, matched, or de-duplicated by their content.
4. **Patient persistence only.** Short-term deferred and direct queues live in
   the Process and die when the process restarts or the session stops. Patient
   entries are durable server state while queued on every provider. Delivery
   timing remains provider-specific: Claude and Antigravity also wait out a
   quiet window, and other providers promote patient intent at the ordinary
   turn-end boundary. On every provider a patient entry first waits for
   [retained provider work](provider-wait-and-background-work.md#contracts),
   such as a running Codex subagent, to end. None of this may weaken its
   restart durability. An orderly reload/restart automatically
   restores previously running patient entries through their usual delivery
   path, preserving order, patience and compaction gates. Crash/interrupted
   recovery and entries already paused before reload surface as
   `paused-after-restart` chips and require Resume, Steer now or Delete. See
   [orderly queue recovery](reload-safe-provider-runtimes.md#orderly-queue-recovery).
5. **YA commands are explicitly tagged controls.** A queued YA-routed command
   uses the Process-local `pendingYaCommands` lane and a `kind: "ya-command"`
   summary. It is never inferred from slash-shaped queued text and never enters
   deferred, patient, direct, or provider delivery. This preserves provider
   skills with colliding command names. The `/done` chip itself stays
   Process-local; its automation pause is durable session metadata written at
   request time (see [session-context-actions](session-context-actions.md)).
6. **No optimism.** Queuing and cancelling behave exactly like sending a normal
   session message: the composer disables, the request goes to the server, and
   the UI only changes when confirmed server state comes back. No optimistic
   chip, no optimistic removal, no revert path.

## Behavior contract

- **Refresh / any tab / any machine → identical state.** Because every client
  renders the server's list, there is nothing to diverge. Open the session in
  two tabs and you see the same queue.
- **Queue (add).** Only offered while a turn is active (`in-turn`). The composer
  disables on submit; the chip appears when the server's updated queue is
  delivered. Queuing is meaningless when idle.
- **Idle send.** When the session is idle the queue affordance is not shown; a
  send goes straight through as a normal message. Nothing is queued.
- **Cancel (delete).** Issue the delete request; the chip disappears only when
  the next server state no longer contains it. A delete of an already-gone id is
  a no-op.
- **Composer recall never unqueues.** Queuing leaves focus in the emptied
  composer, so ↑ and Ctrl+P there are easily pressed by accident. While the
  last submission is still queued they do nothing; the message stays queued
  and only the chip's explicit Edit or cancel controls remove it.
- **Process restart / session stop.** Short-term direct/deferred queue state is
  gone. Patient entries initially load paused. A verified orderly handoff can
  restore only those still waiting and previously running; uncertain or already
  dispatched operations are never replayed. Clients render the resulting
  server projection and never resurrect queue state locally.
- **YA-local command boundary.** An accepted command may use the same queued
  chip while an agent turn remains active. The control lane resolves locally at
  the first safe boundary, and ordinary queued provider work stays held until
  that resolution commits. It neither consumes a patient/regular queue
  position nor exposes provider-queue edit, steer, or cancel actions.

## Delivery deadline

Queued input waits for the running turn to end, and one turn can run for 40
minutes. An agent's queued message can therefore carry a deadline (v0
`steerAfterSeconds`, stored as the message's `deliveryDeadlineAt`). It is
separate from the two older waits: the batch window compares compose times, and
patience counts quiet time after verified idle.

- When the deadline passes during a turn, YA steers the entry into it by the
  same lane, under the same settings, as the user's own Send: **Steer now** for
  that provider, the Claude foreground-Bash policy, and the Codex steering mode.
  Its text is unchanged. With the defaults the agent reads it before its next
  action, or on Codex after the tool call it is making, and no running command is
  stopped. Claude Code moves a foreground Bash command to the background, keeps
  its output, and can go back to waiting for it after reading the message.
- Earlier queued entries from the same sender go first, in queue order, whether
  regular or patient. Later ones and other senders' entries keep their places.
  Entries from one sender composed within the batch window of each other join
  into one steer; with a window of 0 each is its own steer.
- It holds while the session waits for an approval or answer, and behind a
  compaction that the same sender queued or that is due at the turn's end. It is
  steered once that clears, if a turn is still running.
- A turn that ends first delivers it the usual way. The deadline never starts a
  turn, so patient input still waits for background work in a session at rest.
- Where the provider cannot steer, the entry stays in YA's queue, editable, until
  the turn ends.
- One timer per process serves the earliest deadline, only while a turn can take
  input. Input that a provider worker refuses is queued again; neither it nor what
  must follow it is steered for another 30 seconds.
- Codex and others answer each steer. YA offers one at a time and keeps the rest
  in its queue, durable and cancellable, until that answer. A patient message on
  offer stays durable until it is answered. A server reload in between leaves it
  paused for the user, since the turn may have taken it already. A steer the turn
  refuses goes to the provider's queue for the next turn, and what follows it
  waits until that turn has taken it.

The composer sets no deadlines. A v0 `steer` follows the same order rule at once:
when it cannot go yet, it waits in the queue under a deadline already past. If the
turn ends first, its sender's earlier patient input goes ahead of it then too.
What a user's own steer takes along is a choice, as below.

## Steering queued messages

A user can put queued messages into the running turn in two ways. Both keep queue
order, across the regular and patient lanes and across senders, so a boss's
queued messages go too.

- **Steer now on a queued card** steers that message and every live one ahead of
  it. It is offered on every card whose provider can steer, except a compaction, a
  message that changes effort, and anything queued behind one of those; the
  server answers 409 for these.
- **A steer from the composer** takes along what **Steer With Queued Messages**
  (`composerSteerTakes`) says: nothing, regular messages, or patient ones too.
  Unset (**Automatic**), it follows the batch window: nothing at 0, else regular messages. A
  window of 0 asks for one turn per message, and patient messages wait by choice.
  It applies while a turn runs. A Send that starts a turn takes nothing, and an
  agent's steer keeps to its own sender's messages, as above.

The messages go as one turn joined by `--------`, whatever the join window, with
the composer's text last. The turn counts as the user's when any part is their own
words, so it carries no "Sent by" link then. Some messages cannot share a turn and
go as separate steers in the same order: another limited user's, one that starts
with a slash command, and one with a different permission mode or visibility.

Turning off **Combine Steered Messages** (`combineSteeredMessages`, default on)
sends every message as its own steer, in the same order. It exists to test whether
joining is needed, since some harnesses read several waiting messages in one turn.
With it off, Claude Haiku took two boss messages, a patient one and the user's
steer together at the next step and answered them in one reply (live run,
2026-12-30). Codex answers every steer, so there it means one answer per message.

A provider that answers each steer, such as Codex, gets one at a time. What is
left, later composer steers included, stays queued and follows in order: once the
turn answers, once an approval it waits for is given, or at the turn's end if that
comes first. A patient message on offer to such a provider keeps its durable copy
until it is answered and, if refused, until the provider reads it. After an offer
fails, the message waits 30 seconds, but a new steer by the user retries it at once.

Cancelling one message of a joined turn that the agent has not read leaves the
others in its place. The provider's worker confirms that the turn was still unread;
one started by an older server cannot, so there the cancel is refused.

The capability `steer-queued-messages` covers the regular cards and both settings.
With an older server only patient cards offer Steer now, and the settings are hidden.

## Explicit queued compaction

On a server advertising `queued-session-compaction`, Queueing `/compact`
creates one separately identified operation for an existing Claude, Codex,
Antigravity or Pi session. It follows the selected regular or patient boundary. Earlier regular
work keeps its order; waiting patient work retains its existing readiness
policy. Native Codex and Pi compaction use their RPCs, while Claude receives its exact
command and optional instructions. The command never joins prose batches,
steers into an active turn, or becomes text on an interrupt-drain batch.
Queue the follow-up as a separate message. Agents queue the same operation
through the v0 [`createInput`](http-api-v0.md#attributed-queued-input-and-consumption)
`type:"compact"`, which shares the composer's admission code and reports the
outcome on its receipt.

Compaction uses its boundary exactly as a message would. A regular compaction
starts at turn end, or at once when idle, even while provider-retained
background work continues; only a patient compaction waits for that work to
end. Regular input never overtakes a regular compaction that has not started.
A Claude background-task notification that arrives during compaction stays in
Claude's own queue and runs after it (live Claude Haiku runs, 2026-11-17).
Claude's fallback ignores results until its exact command input has been
consumed.
After compact reserves execution, later input is held in YA, including an
ordinary Send; sending cannot restart the compacting provider. The composer's primary
action is Queue while a queued compaction is waiting or running. An automatic compaction
keeps Queue available but leaves the primary action
[a steer](message-control-steer-queue-btw-later-interrupt.md#compact-aware-state-transitions). A compact boundary alone is insufficient:
YA waits for provider turn completion and a successful compact observation
before releasing later work. A provider whose compaction is one atomic command
that no turn result follows (Antigravity without instructions) marks its
boundary `compact_settled`, which is both. Antigravity with instructions
compacts and then answers them in the same turn; its settled boundary at the
native checkpoint releases the compaction, while the turn stays in progress
and later work waits for its result as after any turn. A delayed dispatch
reply also holds the reservation. Hosted
provider commands carry no worker RPC deadline, as in process; a worker
disconnect still ends them.
Pending commands can be cancelled. Dispatched commands cannot be edited,
steered or cancelled as though provider execution were undone; Stop/Kill remains
a verified process-stop action and never automatically replays compaction.

A definitive native refusal becomes an idle, cancellable failed operation;
a lost transport reply remains unconfirmed until actual completion or Stop.
Retrying provider errors do not fail an operation that subsequently succeeds.
A failure retains the command with **Compaction failed; waiting**, its reason,
and all following work. The user can cancel a failed command after its provider
turn settles to continue without it. The three-minute observation deadline
reports **Compaction outcome unconfirmed; waiting**; it neither retries nor
releases input. Later successful completion releases work normally. If the
provider never settles, Stop/Kill ends that owner. Failed operation recovery
never means sending `/compact` as a model prompt.

### Sends behind a queued compaction

A Send is input with `steer` or `direct` intent and no effort modifier. Sends
reach the agent in the order sent:

- A Send waits behind any compaction queued before it, regular or patient, and
  keeps its own intent, so the patient default never applies to it. An explicit
  Queue press still follows that default.
- Delivery follows queue order. Adjacent waiting Sends go together as one turn,
  whatever the join window; a queued message between them keeps its own turn.
  Later Sends join the waiting ones and never pass them.
- Cancelling the compaction mid-turn steers its waiting Sends into that turn.
- With no Send waiting, a new Send passes the ordinary queued or patient messages
  that [it does not take along](#steering-queued-messages).

The client submits such a Send as `deferred: true` with
`deliveryIntent: "steer"`. This needs no capability: older servers already
accept the pair and deliver it as an ordinary queued message, which may run
before a patient compaction and goes one per turn unless joined.

Regular entries retain their process-local lifetime. Pending patient compact
commands use the existing patient persistence and resume paused after restart.
Hard-abort recovery reactivates the existing conversation without using a
compact as its launch prompt, then restores and dispatches the ordered queue.
Before provider dispatch, YA removes their replayable durable entry; a command
already handed to the provider is never silently replayed on restart. This does
not add durable regular queues, composer receipts for compaction (v0 input
receipts observe it while their owner runs), or automatic recovery
of uncertain operations. A retained worker may finish after its controller
leaves; an old callback cannot dispatch into a departed controller.

The additive queue summary marks `operation: "compact"` and publishes
`cancellable: false` while execution is unconfirmed. Older clients can render
the existing content/status fields. New clients without scheduling support
refuse Queue `/compact` locally and preserve the draft, while retaining idle
manual Compact. No unsupported delayed command is sent to an older server.
Project Queue's separate compact restriction is unchanged.

## Canonical queue projection

Every complete wire snapshot is produced by `sessionQueueSummaries()`. It
combines the active `Process` deferred and YA-command projections with
persisted `paused-after-restart` patient entries, orders the result
chronologically, and removes a
resume-transition duplicate by durable queue id. A resumed live patient entry
carries the same durable id as its persisted representation and wins while both
stores briefly contain it.

The initial session `connected` event, every `deferred-queue` event, session
detail reads, and queue mutation responses all publish this same projection.
An internal `Process` `deferred-queue` event is only a change signal; the
transport queries the projection when it emits rather than forwarding a
process-local list. Consequently, replacing the client's last snapshot remains
correct: an empty authoritative list removes deleted work, while a stream event
cannot erase a recovered chip that still exists on the server.

## Surface

Labeled Copy controls align the visible label optically with the copy icon
inside their button bounds, including the confirmation state.
Session and project queue bubbles balance their text optically within the
background, preserving total height and the distinct queue accent colors.

- **List:** the client receives the queue from the server only — the `connected`
  event payload on (re)connect and `deferred-queue` subscription events on
  change. Session detail/metadata responses use the same canonical projection
  for initial load after a server restart.
- **Add:** `POST` a queue request; the server appends and returns/broadcasts the
  new canonical list.
- **Cancel:** `DELETE` by id; the server removes and returns/broadcasts the new
  canonical list.
- **Draft:** the main composer's existing single draft, persisted in
  `localStorage` per session and cleared on a confirmed send. Queue and send-now
  share this one draft; there is no queued-message-specific draft.

The client holds no queued-message React state of its own beyond rendering the
last server-reported list; it does not maintain `deliveryState`,
`recovered`/`verifying` flags, client `tempId` reconciliation, or any text-match
removal logic.

## Non-goals (explicitly deferred)

These are intentionally out of scope for the core. Reordering and inline editing
are reasonable future features and can be layered on **once the basic
queue/cancel functionality is bug-free and trustworthy** — they are deferred,
not rejected. The point of this note is to ship a correct minimum first.

- **Editing a queued message.** To change a queued message, cancel it and queue
  a new one. (Future: in-place edit can be added on top of the server model.)
- **Reordering / reshuffling the queue.** (Future: server-side reorder by id.)
- **"Jump to context" / nearest-timestamp navigation** from a queued chip.
- **Disk persistence of short-term direct/deferred queues.** A planned durable
  slice is patient-only; direct `MessageQueue` entries and short-term
  `deliveryIntent: "deferred"` entries only exist while a session is active, and
  active sessions already block safe restart until those entries drain.
- **Optimistic UI** for add or delete.
- **Any fuzzy or content-based matching**, ordering inference, or client merge.

## Patient persistence revision

`docs/tactical/037-session-queue-persistence-prep.md` tracks the planned
revision. The agreed live persistence shape is intentionally narrow:

- persist every `deliveryIntent: "patient"` entry, independently of whether the
  provider can wait for verified background quiet or uses ordinary turn-end
  delivery;
- load persisted patient entries after server restart as paused-after-restart,
  never auto-send them on startup;
- continue rendering queue state from server-owned state, not browser storage;
- keep short-term `deliveryIntent: "deferred"` entries ephemeral because they
  are tied to an active session and should promote before safe restart is
  possible;
- keep direct `MessageQueue` entries ephemeral for the same restart semantics;
- do not use text matching to recover, deduplicate, or remove entries.

Status as of 2026-06-30 (revised 2026-07-20): live patient queue write/delete
is wired into `Process`/Supervisor. A queued patient entry is written to the
server persistence service for every provider, and cancel/promotion/drain
removes it — including Codex's ordinary turn-end promotion and the
promote-straight-through path, which consumes the entry's durable row even
though no queue entry exists to drain later. Startup-loaded paused entries are
surfaced through session detail/metadata responses and can be deleted by
durable queue id. Per-entry resume resumes *through* the clicked entry: a
non-head resume also resumes every recovered entry before it, so compose order
is preserved rather than rejected. Recovered chips also expose `Steer now`
(`POST /sessions/:id/recovered-queue/:queueId/steer`), which resumes-through
and then steers the group into the session immediately. Both actions reject
only when a live patient entry *newer* than the clicked entry exists
(delivering older recovered content behind it would break compose order);
regular-lane deferred entries never block recovered work, since that lane may
pass patient work by design. Safe restart
reports recovered patient entries as preserved work, not blockers, and converts
live patient entries to `paused-after-restart` once active sessions plus
short-term/direct queue blockers have drained. Project Queue promotion treats
persisted recovered patient entries as project-busy so project-level work
cannot jump ahead of preserved per-session work. The Projects page groups
recovered entries by session and offers per-row Resume and Delete through the
same session-scoped routes as the session page. Those actions remain
server-confirmed and id-addressed: Resume preserves resume-through ordering,
and Delete removes only the selected durable id. Full context and Steer now
remain on the session page; there is no project-level Resume all control.

A session page can show a recovered chip whose entry the server no longer
holds. When Delete, Resume, or Steer now reports the entry missing, the page
rereads the session's queue so the chip goes. Delete then reports nothing,
since the entry is gone as asked; Resume and Steer now still report that they
did not run.

## What we are removing and why

Each removed piece maps to a concrete bug class it produced:

- **`localStorage` mirror of the queue** → split-brain between the persistent
  client copy and the ephemeral server queue: ghost chips that look queued but
  will never send, and chips that send twice.
- **Client `deliveryState` (`queued`/`sending`/`recovered`/`verifying`) and
  the connected-event merge** → "recovered" scratchpad entries the server has
  no record of, kept alive locally and never delivered.
- **Fuzzy text matching (`userTextContainsDeferredContent`, time-marker
  stripping, transcript/echo removal)** → identical or similar messages (the
  "proceed / proceed / proceed" case) collapsing into each other or being
  removed before they are actually delivered.
- **Client `tempId` re-threading and the edit barrier** → fragile id churn and
  an orphaned server-side barrier that silently blocks delivery of everything
  behind it.
- **Optimistic add/remove with revert paths** → transient failures that reorder
  the queue or leave the UI inconsistent with the server.

The original simple implementation — render the server's queue, add, cancel —
worked. This note codifies returning to that and keeping richer features off the
critical path until the base is solid.
