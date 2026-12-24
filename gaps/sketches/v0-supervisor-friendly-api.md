# Make Yep Anywhere and HTTP v0 APIs friendlier for supervising agents

Supervising agents coordinating cross-provider and cross-machine workers through
Yep Anywhere v0 currently need significant prompt scaffolding, ad-hoc `curl`
boilerplate, and out-of-band polling scripts (such as `ya-wait.py` in dotfiles)
to avoid burning supervisor turns, bloating context overnight, or silently
stalling. Several targeted improvements to the v0 API and agent runtime
environment would make multi-agent supervision first-class and unambiguous
across Antigravity, Claude Code, and Codex.

## High-leverage improvements

### 1. Event-driven child-session wakeups and blocking multi-session wait

*Partial progress (2026-12-14, revision `2026-12-14.1`):*
`GET /v0/servers/{serverId}/sessions/{sessionId}/follow` now provides
transcript-free bounded state following across local and peer sessions
(covering `launching`, `in-turn`, `waiting-input`, `background`, `compacting`,
`idle`, and `not-running`), avoiding `/conversation/follow` transcript I/O and
`503 conversation_unavailable` under heavy build load. `ya-wait.py` uses it by
default with an automatic fallback for older servers.

Remaining longer-term options (if we ever want to eliminate client-side
background wait loops altogether):

- **Server-pushed parent wakeup (`notifyParentOn`):** Yep Anywhere already
  tracks parent/child `created_session` edges
  (`packages/server/src/core-api/relationship-graph-contracts.ts`). Allow
  `createSession` (or an explicit subscription endpoint) to opt into server-side
  notifications (e.g., `notifyParentOn: ["idle", "waiting-input", "error", "rate-limit"]`)
  that queue a compact `deferred` status update into the owning supervisor
  session when a child reaches a wake state. This needs zero background
  processes, works identically across all provider harnesses, survives
  supervisor compaction/restarts, and directly eliminates the abandoned-timer
  failure mode in [premature-idle-turn-watchdog.md](premature-idle-turn-watchdog.md).
- **First-party parent-watching script / helper (`ya-wait` built in):**
  First-party and extend the `ya-wait.py` pattern directly inside YA (bundled
  with the v0 agent runtime) so any supervising harness can invoke a single
  supported helper to monitor one or more local/peer workers, surface pending
  `/requests` details (`requestId`, `canRespond`, tool/question summary) on
  `waiting-input`, and consume future child signals cleanly through tool output
  instead of relying on an out-of-band dotfiles script.
- **Blocking multi-session wait / SSE endpoint:** Add a single-request
  multi-session wait endpoint (or SSE stream over `$AGENT_YA_V0_SOCKET` / HTTP,
  e.g. `GET /v0/wait?targets=self:<id>,peer:<id>&mode=any|all&until=idle,attention,error&timeoutMs=...`)
  that supports local and peer sessions without the 4 s cap and returns
  authoritative `session.state`, `pendingRequests`, and a compact last-turn
  summary. Any harness's native background-command runner can then block on a
  single command and wake immediately with zero client loop.

### 2. Expose context usage on `/v0/me` and session detail

Supervisors manage both their own context (compacting mid-run around ~50% or
end-of-run around ~20–25% while prompt cache is still warm so later follow-ups
do not pay cold uncached prefill) and worker context (< ~60%). Today neither
`GET /v0/me` nor `GET /v0/servers/{serverId}/sessions/{sessionId}` surfaces
current context window usage.

- Add bounded, optional `contextUsage` fields (`usedTokens`, `windowTokens`,
  `percent`, `source` / `freshness`) to session detail (and `/v0/me` session
  summary) where the backing provider exposes them.

### 3. First-party agent CLI wrapper alongside `$AGENT_YA_V0_*`

Agents regularly trip over transport and schema boilerplate when driving v0 via
raw `curl` or ad-hoc Python:

- Generating unique `Idempotency-Key` headers for every write.
- Preserving the `$AGENT_YA_V0_URL` `Host` header when connecting over
  `$AGENT_YA_V0_SOCKET` (using `localhost` fails with
  `403 forbidden: Invalid agent endpoint host`).
- Discovering `projectId` and `routerPoolId` by name before every launch.
- Remembering provider-specific compaction rules (`afterCompaction: "stop"` vs.
  `"continue"` and whether `instructions` is allowed).

Bundling a tiny, stable CLI exposed to spawned sessions (e.g., `ya-v0` on `PATH`
or pointed to by an `AGENT_YA_V0_CLI` env var) with subcommands like
`me`, `select`, `launch`, `wait`, `inspect`, `send`, `compact`, and `stop` would
cut skill/prompt overhead and remove recurring transport/quoting bugs across
macOS, Linux, and Windows.

### 4. Uniform compaction ergonomics for handoff vs. end-of-run idle

`POST /inputs` with `type: "compact"` currently splits behavior across providers
(`packages/server/src/core-api/input-contracts.ts`): Antigravity requires
`afterCompaction: "continue"` whenever `instructions` is present (returning
`409 compaction_continuation_unsupported` with `"stop"`), while Claude honors
`instructions` with `"stop"` and Codex ignores `instructions`.

- Document the two canonical supervisor recipes directly in `/v0/help`:
  mid-run compact-and-continue vs. end-of-run compact-and-stop (warm-cache
  wrap-up before going idle).
- If Antigravity adds focus-only compaction without starting a follow-up turn,
  relax `instructions` + `"afterCompaction": "stop"` uniformly.
- Optionally consider a session-level opt-in for warm-cache compaction on idle
  above a configured context threshold.

### 5. Child-to-parent side channel (tagged signals / outbox)

v0 sessions are intentionally independent today, which makes cross-machine
supervision cleanly one-way (`topics/peer-access.md`: A → B does not imply
B → A) but leaves spawned workers without a lightweight way to message their
parent mid-turn (for example, to flag a blocker, ask a clarifying question,
report an out-of-scope permission snag, or share a discovery that affects a
parallel sibling worker).

- **Session-local outbox (`signals`) over existing one-way `/follow`:** A
  bounded, append-only per-session outbox on the worker's own server (e.g.
  `POST /v0/servers/self/sessions/{selfId}/signals` with monotonic `seq`,
  `kind`/tags such as `question`, `blocked`, `finding`, `progress`, and short
  text) surfaced via `signalSeq` / latest signal metadata on
  `GET .../sessions/{id}/follow`. Workers need no parent session ID, no broad
  `management` authority, and no reverse peer credentials; the parent's watcher
  (`ya-wait` / first-party helper) receives signals through the exact tool-call
  channel the supervisor already orchestrates, keeping supervisor context
  explicit and avoiding injected fake-human turns.
- **Hierarchy first, swarm-compatible later:** Start with parent/child
  hierarchy where the supervisor routes relevant findings between workers via
  `POST .../inputs`. If peer-to-peer broadcast ("swarm") is ever needed across
  machines, the same bounded append-only + `afterSeq` follow primitive
  generalizes to a hub-hosted channel/board without requiring N×N peer pairing.

### 6. Required empirical research before designing the API

Before selecting routes, schemas, or launch policies, ground the design in
direct observation rather than assumptions:

- **Harness behavior & source inspection:** Run targeted experiments, inspect
  process lifecycles and logs, and read upstream CLI source (especially Codex
  CLI) to understand exact mechanics across Codex, Claude Code, and Antigravity:
  - How Codex's soft/inline question prompts behave (currently feel hint-like
    and may not be handled accurately in YA), versus hard permission prompts
    (e.g. reading outside the workspace folder).
  - How Claude Code's `AskUserQuestion`, tool approvals, and local
    IPC/channels/teams behave compared to v0's cross-machine model.
  - How Antigravity behaves both as worker and as supervisor (background work,
    questions, wakeups).
- **Rollout audit of existing `ya-supervisor` runs:** Inspect real transcripts
  and logs from our own supervisor rollouts across harnesses to measure how
  well `ya-wait.py` is working in practice, where workers stall or hit
  unexpected permission/question prompts, and how different harnesses perform as
  supervisors coordinating parallel sessions.
- **Permission & question handling in v0:** Reconcile `tool-approval`
  (`canRespond: true` today), soft/blocking provider questions
  ([v0-blocking-questions-need-a-launch-policy.md](../v0-blocking-questions-need-a-launch-policy.md)),
  and explicit child signals so they compose cleanly without duplicating state.

### 7. Related open v0 supervisor gaps

These existing concrete gaps directly affect supervisor workflows and should be
considered together when prioritizing v0 usability:

- [v0-selection-quota-headroom.md](../v0-selection-quota-headroom.md) — expose
  cached AAR 5h/weekly quota headroom and reset windows on `/selection` so
  supervisors route proactively instead of discovering limits reactively.
- [terminal-runtime-status-missing-from-list-and-v0.md](../terminal-runtime-status-missing-from-list-and-v0.md)
  — expose structured retry/rate-limit/terminal status (and cooldown reset time)
  in v0 so supervisors can immediately distinguish a brief retry from a 5h/7d
  bailout.
- [v0-blocking-questions-need-a-launch-policy.md](../v0-blocking-questions-need-a-launch-policy.md)
  — explicit policy for handling blocking worker questions/approvals.
- [v0-conversation-unavailable-for-long-claude-session.md](../v0-conversation-unavailable-for-long-claude-session.md)
  — keep `/conversation` readable for long-running worker sessions.
- [v0-create-session-worktree-target.md](../v0-create-session-worktree-target.md)
  — allow `createSession` to target a verified git worktree of an authorized
  project directly so workers start in their worktree `cwd`.

## Why not fixed in place

These are cross-cutting API and runtime design improvements spanning v0 HTTP
contracts, session relationships/notification delivery, provider context
reporting, and an optional agent CLI surface. Capturing them together keeps
prioritization aligned across future v0 work while `ya-wait.py` covers immediate
reactive waiting in `dotfiles`.

Found 2026-12-13 while refining `ya-supervisor` workflow ergonomics (warm-cache
end-of-run self-compaction and reactive worker waiting).
Updated 2026-12-19 to capture child-to-parent side-channel ideas, first-party
`ya-wait` bundling, and the empirical harness/rollout research prerequisite.
