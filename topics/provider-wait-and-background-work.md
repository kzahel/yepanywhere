# Provider Waits And Background Work

> How Claude and Codex wait, keep work running after a turn, and wake
> themselves, and the provider-neutral record of that work YA keeps for the
> sessions it owns, and the inbox indicators built on it.

Related topics: [session liveness](session-liveness.md) owns liveness
statuses, retention and idle reaping; [Claude provider control](claude.md)
owns the Claude background-task retention contract.
Dated observations, prompts, versions and source citations:
[evidence](provider-wait-and-background-work.evidence.md).

Provider behavior below was observed on 2026-10-15 with Claude Agent SDK
0.3.296 / CLI 2.1.296 (`claude-sonnet-5-5`) and Codex CLI 0.160.0
(`gpt-6.1-sol`), and checked against Codex source `rust-v0.162.1`. Codex
subagent endings were observed on 2026-12-23 with Codex CLI 0.179.0 and
checked against `rust-v0.179.0`. It is provider behavior, not YA contract,
and can change with any provider release. Recheck it during a [provider refresh](provider-refresh.md) and add
a new dated section to the evidence file rather than editing old ones.

## Vocabulary

- **Foreground wait** — the provider turn is still active, but the model is
  not generating: it is sleeping, waiting on a running command, or waiting on
  a subagent. The session is genuinely `in-turn`.
- **Background work** — the turn has ended and something the session started
  is still alive: a shell or monitor process, a background subagent or
  workflow.
- **Scheduled wake** — a provider-owned timer that will start a new turn
  without user input (Claude session crons and `ScheduleWakeup`).
- **Self-started turn** — a turn the provider begins without a YA
  `turn/start` or user message: a finished Claude background task, a fired
  Claude cron, a Codex goal or thread-queue continuation.

## Provider Behavior (observed 2026-10-15)

| Situation | Claude | Codex |
|---|---|---|
| "Check in with me in N minutes" | Background Bash `sleep`, turn ends; the task's completion wakes a new turn | Turn stays active, chaining `clock.sleep` items (≤60 s observed) between model steps |
| "Remind me in N minutes" | One-shot `CronCreate`, turn ends; the cron fires a new turn | Same as check-in |
| "Check back in N minutes" | Background task plus `ScheduleWakeup`, turn ends | Sleeps inside the active turn |
| "Let me know when the build finishes" | Background Bash; completion wakes a new turn | Turn stays active and polls the running command |
| Dev server left running | Background Bash task retains the session; a `nohup … &` launch escapes tracking entirely | Turn ends `idle`; the process is visible only through `thread/backgroundTerminals/list` |
| Background process exits after the turn | `task_notification` and a new turn | Late `item/completed`; no new turn |
| Subagent | `local_agent` task; foreground in the probe, backgrounding possible | Separate child thread with its own turns; the parent waits in its turn or ends it and leaves the child running |
| Subagent ends after the turn | `task_notification` and a new turn | The child's own thread reports it; the parent is told only of a success, and starts no new turn |
| Provider status while waiting in the background | SDK reports idle; `background_tasks_changed` lists tasks; crons only in Stop-hook input | `ThreadStatus` `idle` with no flags; no change notification |
| Process teardown | Kills tracked background tasks | Kills all background terminals (`killpg`) |

Three provider facts matter for any later design:

- Claude session crons, including `ScheduleWakeup`, were held back while a
  background task was running; a check-in scheduled beside a running dev
  server did not fire on time.
- Codex's `clock.sleep` is offered only for models whose catalog lists the
  `clock` tool (bundled gpt-6 models), and a single sleep may last up to
  12 hours.
- Codex reports a child's `completed` activity on the parent's thread only
  when the child succeeded, and `interrupted` only for an `interrupt_agent`
  call. A child that fails or is aborted any other way ends only on its own
  thread. Interrupting the parent's turn leaves its children running, and a
  follow-up task restarts a finished child without a new `started`.

## Recorded Work

YA records provider-held work for the sessions it owns as two optional lists
on the liveness snapshot's `providerRetention` (`ProviderWorkItem` in
`packages/shared/src/session-liveness.ts`). Each item has an `id`, a `kind`
(`shell`, `monitor`, `subagent`, `workflow`, `mcp`, `cron`, `sleep`,
`other`), a `label`, the raw `providerType`, and the `source` evidence it
came from, plus `command`, `startedAt`, `until`, `schedule`, `recurring`,
`parentId`, `lastProgressAt` or `notificationTimeoutSeconds` when known.

- **Foreground waits** are what an active turn is blocked on. Claude reports
  the main thread's blocking tasks from `task_started`
  (`is_backgrounded: false`, not owned by a subagent): foreground Bash calls
  that run long enough for the CLI to announce them (about 6.5 s), and
  foreground subagents. They clear on the task's notification or terminal
  update, on a move to the background, or at `result`. Codex reports the
  turn's `clock.sleep` item with its `until` time; it clears on the item's
  completion or at `turn/completed`. A `wait_agent` wait is named after the
  agents it waits for: the receivers when the item carries them, otherwise
  the session's running children, otherwise `wait_agent`.
- **Background work** is work that runs independently of model steps.
  Claude reports the latest `background_tasks_changed` level (excluding
  `ambient` tasks; older CLIs fall back to task edges and Stop-hook input),
  enriched with the Stop hook's shell command, plus Stop-hook
  `session_crons` with schedule, prompt and `recurring`. Codex reports
  unified-exec processes (`source: "unifiedExecStartup"`) from
  `item/started` until their `item/completed`, during and after the turn,
  for the session's own thread only. It also reports the session's running
  subagents, including those a subagent started (with `parentId`), labelled
  with the last segment of their `agent_path`.
- Each run of a Codex child has its own identity
  (`codex-subagent-run.ts`). A run opens at the launch, when the child's
  thread turns active after it was idle or had ended, or at the `turn/started`
  of another turn. Its turn is unknown until the thread's own `turn/started`.
- Evidence that names a turn, from the child's thread or as the parent's
  `completed` activity, counts only for the run known to have that turn. An
  earlier turn changes nothing, and while the current run's turn is unknown,
  no named turn proves its end. A reported turn's run ends at that turn's
  completion, not at the `idle` or `systemError` before it; a run without a
  reported turn ends there, unexplained. A closed thread ends either. The
  parent's `interrupted` is not an ending; the child's thread reports the
  interrupted turn. The `idle` a new thread reports before its first turn is
  not one either. Threads that no agent item of the session
  or of its children names are ignored; v1 agents, nested ones included, are
  named by the receivers of `collabAgentToolCall`.
- Codex notifications are observed as they arrive, so a process that exits
  between turns clears immediately. At each `turn/completed` YA reconciles
  once with `thread/backgroundTerminals/list`; an item that ends while that
  request is in flight is not resurrected. A replaced app-server process
  clears the record, because its terminals and subagents died with it.
- A lost ending is found by asking Codex for the child's status
  (`thread/read` without turns): for every running child at each
  `turn/completed` of the parent, and once five minutes have passed since the
  last check. While a child retains the session, the tracker is registered
  with the process-wide sweep (`lib/processIdleSweep.ts`), and it leaves on
  release, app-server replacement and session end. The sweep runs in the
  process that owns the app-server, so a provider-host worker checks its
  children without a backend. Reading the snapshot never asks Codex anything,
  because `thread/read` can open the child's rollout. A child has at most one
  unanswered request; it times out after five seconds, which leaves the child
  running until the next check. A failed request does the same, and a thread
  Codex no longer has is released. A child that never reported a turn and is
  still `idle` after a full interval lost its turn's notifications, and is
  released.
- A follow-up whose start was lost is found the same way. A parent's message
  to a settled child (`interacted`, or a v1 agent call) does not mean that it
  runs, so it only marks the child for one check at the next of these points,
  answered or not.
- The tracker remembers 64 threads beside the running ones, marked or not,
  and forgets the longest settled first.
- Antigravity CLI 1.5.x records the root session's ACP execution, schedule, and
  `invoke_subagent` events. Active shell commands and spawned subagents move
  from foreground waits to background work when the prompt settles. Scheduled
  wakes are background work from their start. Terminal tool events remove shell
  and schedule items; subagent items clear when `conversation_summaries.db`
  reports the child settled (idle or killed), reconciled at turn settlement,
  passive updates, retention queries, and changes from the shared provider
  root watcher. A detached completion can wake the root after its last
  work item clears. YA retains the owner through that handoff and through
  the unsolicited ACP output. It requires a root summary newer than the
  wake boundary with native status idle and `not_fully_idle = 0` before
  clearing detached-reply retention. Missing or older summary evidence
  leaves the wake unsettled. The DB and WAL observation also covers a
  quiet reply ending without further text. Liveness queries can recover a
  missed notification with a point read. The native root check requires
  the summaries observer and a compatible summary schema.
- For a non-daemon Antigravity command, `lastProgressAt` is the time of its
  newest output, or of its start when it has printed nothing, and
  `notificationTimeoutSeconds` is the wake the agent asked for, or null when it
  asked for none. `agy` sends nothing over ACP between a command's start and its
  end, whether or not the command prints
  ([evidence](provider-wait-and-background-work.evidence.md#2026-12-31--antigravity-commands)),
  so the output time is read from the log `agy` keeps for the task
  (`antigravity-command-output.ts`). Its transcript names that log beside the
  exact command line. Daemons get neither field.
- `agy` gives no id shared by an ACP command and its log, so they are matched by
  command line and log creation time, among tasks the transcript does not say
  have ended. The transcript's `created_at` is the step allocation time and
  can precede execution by many seconds. If ACP marks a command pending for
  approval, YA waits for the next `in_progress` before looking for its log.
  Two running commands, or two candidate logs, with the same command line
  cannot be told apart, and neither is matched. Without reliable log creation
  evidence, or if the log has gone, the command has no `lastProgressAt`. Its
  output is unknown, and nothing may call it silent.
- Those logs are checked from the process-wide sweep (`lib/processIdleSweep.ts`),
  joined only while such a command runs and left at once when the session stops.
  Each publication makes clients refetch Inbox, so newer output is published
  only once the published time is five minutes old; `lastProgressAt` may trail
  by that much, well inside the ten-minute warning below. The first time found
  and the loss of a log are published at once. New output does not move the
  snapshot's `lastUpdatedAt`, which readers take as the session's own progress.
- The Info tab of the session model panel (`ProcessInfoBody`) lists both,
  under **Waiting on** and **Background work**, from the live session
  stream; a liveness update is published on every change.
- Lists are bounded to 64 items and 500 characters per text field. They
  describe what the provider reported; untracked descendants (a Claude
  `nohup … &` launch, daemons a command forks) never appear, and YA must not
  present the list as a complete process inventory.

### Subagent states

`providerRetention.subagents` lists the latest state of subagents the process
reported on: the native child id and `running`, `completed`, `failed`,
`interrupted`, or `settled` when the provider said that the child stopped but
not how. It supplements the work lists, which drop a child as soon as it ends.
[Provider child sessions](provider-child-sessions.md#status-contract) derives
child status from it.

An entry is evidence; a missing entry or list is not. The list holds 32
entries. Ended children leave first, and a child that left is unknown again.

- **Claude** keeps a child `running` from its launch or resume until that run
  ends, across a move from foreground to background. Outcomes come from
  `task_updated` and `task_notification` for `local_agent` tasks; `killed` and
  `stopped` are `interrupted`. A frame with a `run_id` older than the child's
  current run is ignored here and in the work lists, so a late notification
  cannot end a resumed child. `running` rests on the work Claude lists. A
  child that a background level, a Stop hook's task list or the parent's
  `result` no longer accounts for, without a reported end, is unknown rather
  than finished. A level does not list blocking children, so it ends none of
  them. A child just sent to the background survives one `result` while the
  list that names it is on its way.
- **Codex** publishes the state its per-thread tracker also derives the work
  items and retention from, so the three cannot disagree. A child is `running`
  from its launch or restart until [that run ends](#recorded-work). The
  outcome is the status of the child's own turn, or the parent's `completed`
  for that turn. A child is `settled` when a status check found it stopped
  (also with `systemError`, which can belong to a turn that ends otherwise),
  its thread closed, or its app-server was replaced. A later completion of the
  same run's turn still supplies the outcome.
- **Antigravity** reads `conversation_summaries.db`. A running child has its
  work item, a killed child is `interrupted`, and an idle child is `settled`,
  because the summaries do not say how it went.

A read of the record can start native reconciliation (Antigravity). Callers
that only display it pass `reconcile: false`; every provider must honor that.

## Contracts

- Recording work and retaining a session are separate. Claude background
  tasks and session crons retain the session and defer idle reaping, as
  before. Codex background terminals never retain the session or defer idle
  reaping, and reaping ends them. A future setting may change that; until
  then it is deliberate. (Decided 2026-10-15.)
- A running Codex subagent retains its session, with the reason
  `codex-running-subagents:N`, because reaping the app-server would end it.
  (Decided 2026-12-23, narrowing the 2026-10-15 decision, which had covered
  all Codex work and now covers its terminals.) The session is released when
  its last child ends, whatever the outcome, and a full idle grace starts
  then.
- Retained work holds only what waits for the agent to be done. On every
  provider, including Codex with a running child:
  - a sent message starts a turn at once, beside the background work;
  - regular queued input and regular compaction go at the turn end, or at
    once when no turn runs, even past a pending `/done`
    ([gap](../gaps/codex-patient-input-ignores-done-pause.md));
  - patient input waits for the release. Codex then delivers it at once, or
    at the end of a turn that is running; it has no quiet window to add;
  - `/done`, threshold compaction and post-compact replay wait for the
    release, which completes a pending `/done` before it delivers anything.
- Antigravity retains its owner while observed non-daemon background work is
  active or the resulting root reply is unsettled. Daemons are visible in the
  work list without retaining the owner.
  The v0 session state reports `background` for a retained idle Antigravity
  owner, and its compact conversation reports `working`.
- The v0 session state also reports `background` for an idle Codex session
  retained by a child. Its compact conversation stays `idle`: the turn has
  ended, and the child's end starts no new one. A retained idle Claude session
  still reports `idle`, because a cron or dev server can hold it for as long
  as its process lives.
- A provider snapshot change that does not flip `retained` refreshes
  liveness only. It must not restart the idle grace, emit row activity or
  rerun idle-boundary work (done finalization, threshold compaction,
  post-compact replay). A process compares its first change with what its
  provider retained when the process was created, so a first change that
  retains nothing is no release, and an adopted owner's release is one.
- Codex terminals are reconciled only at turn boundaries. No timer polls an
  idle session for them, per the
  [architecture mandates](architecture-mandates.md). Running children, which
  retain the session, are also checked from the process-wide sweep.
- Row activity is unchanged: an idle process that retains provider work
  still reports `activity: "in-turn"`, so queued messages keep waiting.
  Inbox rows add an optional `providerPhase` beside it: `generating` (in a
  turn, no foreground wait), `waiting` (in a turn with foreground waits) or
  `background` (an ended turn held by retained work), with up to three of
  those work items and `workCount` when there are more. It is absent for
  idle, waiting-input and unowned sessions, and on older servers, where the
  client keeps the plain activity dot.
- The phase is derived only from event-driven state; no timer recomputes it.
  A provider snapshot change that moves it publishes
  `session-provider-phase-changed`, a row-only event that carries no
  activity and drives no turn, idle, queue or webhook work. The inbox
  refetches on it. It does not invalidate the shared session-collection walk,
  because rows take the phase and child states per request, but it advances
  the token that conditional collection reads compare. The event also fires
  when a subagent's state changes without moving the phase, and it lists the
  [subagent states](provider-child-sessions.md#what-a-client-shows).
- A `shell` item whose `lastProgressAt` is at least ten minutes old gets a
  warning, in a turn or after it. The pill turns to the warning tone, leads with
  "10h no output", and names that command even when other work is listed first;
  its tooltip says the command may be stuck or just quiet. The expanded bar and
  the Info tab add "no output for 10h, possibly stuck" to the item. Both also
  show "no timeout" or "timeout 5m" when the provider reported it, at any age.
  The
  client applies the threshold on its shared minute clock, so the server needs
  no timer or event for it. Work without `lastProgressAt`, which includes every
  Claude and Codex item and every item from an older server, never gets the
  warning.
- The warning changes nothing else. A silent command keeps its session retained
  for as long as it runs, because a ten-hour command can be legitimate.
  Releasing it would let the session look idle, deliver patient input in the
  middle of the command and reap the process that owns it.
  (Decided 2026-12-31.)
- `agy` runs commands on a terminal nobody watches, so YA starts it with
  `GIT_TERMINAL_PROMPT=0`, `DEBIAN_FRONTEND=noninteractive`,
  `GH_PROMPT_DISABLED=1`, `PIP_NO_INPUT=1`, `NPM_CONFIG_YES=false` and
  `SSH_ASKPASS_REQUIRE=never`. A value already set by the operator or the
  launch wins, even an empty one, and so does a launch that removes the
  variable. No default may approve anything for the user: npm's `true` would
  install and run whatever package a bare `npx` names. `false` refuses it, also
  where stdin is not a terminal and npx would have installed it, and it
  overrides `yes=true` in `.npmrc`; `npx -y` still installs. YA does not set
  `CI`, which changes what test runners and build tools do. The defaults make those tools fail where they
  would prompt; a command that reads the terminal itself still waits
  ([gap](../gaps/antigravity-stuck-bash-command-hangs-session.md)).
- Inbox shows the pulsing dot for `generating`, an orange ring and pill
  naming the first foreground wait for `waiting`, and a gray ring and pill
  for `background`. Pills lead with elapsed time or the wake time so
  truncation drops the label; ages are as of the last row refresh. Pills are
  text only, with no per-kind glyph. Sessions in `background` leave Active
  for a Background tier that appears only while it has rows. Its title has a
  "?" that opens on click or tap, not hover, a plain explanation: the turn
  ended with something still running, the agent may pick back up when it
  finishes or a timer fires, and the session shows or stops it. The sidebar
  keeps the plain dot.
- The session page shows the same mark and pill above the composer, led by
  "Waiting on" or "Still running". An owned turn shows reported foreground
  waits first and can show recorded background work while the turn is open.
  Once the process is idle, the bar requires explicit provider retention,
  like the inbox. An idle process can retain a session even with an empty
  work list, for example while its detached reply settles.
- The bar leaves out work that the
  [subagents rail](provider-child-sessions.md#unified-composer-rail) below it
  shows as running at that moment: work items and pending launch calls, matched
  by child id or launching call. A Codex `wait_agent` wait names no child. It is
  left out only when the work record holds at least one subagent item and the
  rail shows every one of them running. In doubt the bar shows the work, because
  twice is better than nowhere: a child the rail shows as ended, holds back or
  has not discovered stays in the bar. When children shown running are the only
  work, the bar is absent rather than empty.
- When a stoppable owned turn reports no other work, the bar can name pending
  tools from the transcript. It includes pending calls before a steer when
  the prompt and tool timestamps place them inside the current provider
  turn. Without that evidence it uses the latest prompt's pending calls.
  A verified-idle or unowned session never uses this fallback.
- The bar shares the transcript's 30-second quiet threshold and output
  evidence ([session liveness](session-liveness.md#contracts)). The start of
  the current process state floors the quiet period, including the transition
  to idle for retained work. If no usable timestamp exists, the quiet period
  starts when the client sees the wait or background work. New output, the
  phase ending, or an open approval or question panel hides the bar.
- A row with work opens via click, tap, Enter, or Space. The details list
  refreshes item ages and shows the available command text without visual
  truncation, subject to the provider work field limit above. Long commands
  wrap, and long lists can scroll with a keyboard or touch. The bar is always
  on and describes provider state already available from the session.
- Codex self-started turns (goals, thread queue) carry no trigger field over
  app-server; YA can record that a turn began without a YA `turn/start`, not
  why.

## External API-registered waits (v0)

Status: implemented in the server and `ya-v0`; the client UI is not. The API
contract is in [HTTP API v0](http-api-v0.md#session-waits).

Provider-reported work (`providerRetention` above) only sees tasks held inside
a live provider process; out-of-process jobs such as `agentctl --user-service`
runs, Spot workers, and async peer RPC calls survive provider teardown and YA
restarts without appearing in any provider SDK snapshot.

External waits fill that gap as durable SQLite metadata (`session_waits`)
attached to the YA session id rather than to a live provider process:

- **No provider retention by default.** A pending external wait does not retain
  an idle provider process or defer idle reaping unless it was registered with
  [`keepAlive`](http-api-v0.md#keeping-an-idle-session-alive); the session may close its provider
  process and later wake on a new input (`createInput` with
  `resolvesWaitIds`), clearing the wait atomically.
- **No background polling.** Expiry (`expiresAt`) and overdue status
  (`expectedAt`) evaluate lazily on read; no repeating timer polls idle
  sessions ([architecture mandates](architecture-mandates.md)).
- **UI surface (future client follow-up).** Session detail and Inbox rows
  receive `pendingWaitCount` (and bounded `pendingWaits` on session detail),
  letting the UI show an expandable `"Awaiting N notifications"` drawer with
  on-demand `inspect` links (`log`, `json`, `file`) alongside provider waits
  without injecting token overhead into the model context.
