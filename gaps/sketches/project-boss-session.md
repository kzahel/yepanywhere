# Make one session that runs a project comfortable to work with

Status: sketch, not urgent (graehl, 2026-12-25). Nothing here is implemented.

graehl works in task-sized sessions and gets no help moving between them. This
sketches the Claude Code Projects style: one session per project takes whatever
the user types and hands work to other sessions. The name follows
[boss mode](../../topics/boss-mode.md), which owns the general proposal and
stays deferred under
[core house cleaning](../../topics/core-house-cleaning.md). Scope here is one
project on one host, and how it feels to use. Out of scope: Kyle's single
principal session across everything
([his framing](../../docs/ecosystem/gas-city.md#the-useful-tension)) and moving
one session between hosts
([federated super sessions](../../topics/federated-super-sessions.md)).

[Inbox rows that say what each session wants](inbox-what-sessions-want.md)
helps with no boss at all and should come first. A boss adds judgement: routing,
merging related work, and remembering why.

## What exists

- The [Subagents rail](../../topics/provider-child-sessions.md#unified-composer-rail)
  above the composer lists native subagents and v0-created sessions together.
  A native child is read-only. A v0 child is an ordinary session the user can
  steer, with a **Created by** link back.
- Inbox **Grouped** and optional sidebar nesting show the same tree.
- `ya-v0` creates, messages, follows and stops workers on any provider.

So the first choice costs no code: **a worker the user might want to talk to
should be a v0 session, and native subagents are for lookups.**

## What feels rough, and the affordance

In proposed order:

1. **Looking at a worker leaves the boss.** Open a rail row in the
   [session right pane](../../topics/session-right-pane.md) with its own
   composer, boss still beside it; on a phone, a covering view with Back. The
   focused `/btw` aside already splits a session this way.
2. **The boss learns results by watching.** `ya-v0 follow` holds a background
   command per worker. Instead deliver a short report when a worker finishes,
   fails or blocks: `notifyParentOn` in
   [the supervisor API sketch](v0-supervisor-friendly-api.md), owned by the
   provider host per [session wake](../../topics/session-wake.md). Show it as a
   worker report, never as a user bubble. Batch reports, because each wake
   rereads the boss's context; offer "hold until I next write".
3. **Launches read as shell commands.** The client has no special rendering for
   `ya-v0`. Give an accepted creation a row like a native subagent's: title,
   model, live status, Open.
4. **Answering means opening the worker.** Put Allow/Deny and question choices
   on the rail row. The answer goes from the user to the worker. The boss never
   answers for the user.
5. **Work started elsewhere is invisible to it.** "Add to boss" on an ordinary
   session, so starting task-first stays normal. See
   [how the boss learns who has joined](#how-the-boss-learns-who-has-joined).
6. **Finding the boss.** The project's name or a pinned row opens it.
7. **A direct line.** Address a worker from the boss's composer (`@worker …`),
   skipping the boss's turn and leaving it a note.

Workers that edit in parallel need
[a worktree target at creation](../v0-create-session-worktree-target.md).

## Establishing and ending the relation

Settled with graehl, 2026-12-25: no skill install is required, YA sends the
prompts, the prompts are edited in a settings section, the server records the
relations, and there is an action that ends one. The recorded relation is an
exception to [boss mode](../../topics/boss-mode.md)'s "no boss flag"; it selects
messages and display and grants nothing. Update that topic when this is built.

### Where the user does it

Proposed ([mockup](../../packages/client/design/scenes/BossSession.specimen.tsx),
`pnpm -s design:shot scenes-boss-session --phone`). `SessionMenu` is one
component used by sidebar rows, session lists and the session header, so one
entry serves all of them. It changes with the session's role:

| The session | Entry | Effect |
|---|---|---|
| Project has no boss | **Make project boss** | Sends the boss instructions and roster as its next turn |
| Project has no boss | **Assign boss…**, then **New session** | Starts a boss with this session on its roster ([more](#gathering-sessions-already-in-flight)) |
| Project has a boss | **Add to boss**, naming it | Records the relation and queues the joining note |
| Already added | **Remove from boss** | Ends the relation; the session keeps running |
| Is the boss | **Stop being boss** | Sends the ending line; reports stop |

- **Several at once:** the existing Select mode's action bar gains **Add to boss**.
- **From the boss:** the Subagents rail ends with **Add session…**, a picker of the
  project's recent sessions. For a boss the rail shows even when empty.
- **From an added session:** the bar that now says **Created by** says **Boss:**,
  links to it, and offers **Remove**.
- **New boss from nothing:** typing `/boss` as the first message in New Session.
  It is a [YA-emulated command](../../topics/emulated-slash-commands.md) with
  the same text, giving way to a native command of that name.
- The boss's row carries a **Boss** badge.

Rules:

- One boss per project, and one boss per session. To change bosses, stop the
  current one and make another.
- The roster belongs to the project, so a new boss receives the old one's
  sessions with its instructions.
- A session the boss creates is on the roster from the start. Removing it ends
  the membership and leaves the `created_session` fact alone.
- Sent prompts show in the transcript as YA actions, not as typed text.

### Gathering sessions already in flight

Raised by graehl, 2026-12-25, and left open: it needs more thought. The case is
too many independent sessions in a project to track. The user wants a boss
dropped in on top of them, with no goal of its own, to work out what is in
flight and coordinate overlap, resources and priorities. Making a boss and then
adding about four sessions one at a time is too many steps.

Options, which can share one server operation that takes a list of sessions:

- **Select, then assign a boss.** Select sessions and choose **Assign boss…**,
  which offers the project's boss, or **New session** when it has none (graehl's
  suggestion). **New session** starts the boss at once with the
  [saved boss launch settings](#settings) and records all of them, with no form.
  **New session with options…** opens the ordinary form with those sessions
  listed and the prompt optional; it is the only choice until launch settings
  are saved. The same entry works from one session's menu. All Sessions can already filter to a
  project and select several, also on a phone;
  [sidebar multi-select](sidebar-multi-select.md) would bring that beside the
  open session. Preferred: it needs no separate flow, and the selection is
  useful without a boss.
- **Checklist in New Session.** Choosing boss lists the project's sessions,
  starred first, with recent ones ticked. Fewest steps, and works on a phone. In
  YA's own project, 12 of the latest 100 sessions changed within 3 days and only
  3 had a live process, so recency is the better guess at what to tick.
- **The sidebar as New Session's picker.** graehl's first idea: checkboxes and a
  temporary project filter. It does not suit a phone, and it takes over
  navigation while it is open.

In each, the boss gets one first message with its instructions and the whole
roster, not a note per session. A variant of the boss prompt for this case asks
it to read the sessions, report what each is doing and where they collide, and
message none of them until the user agrees.

### Filing an added session under the boss's project

An added session may belong to another project. When the boss is a project boss,
offer to file it there too: a checkbox shown only when the projects differ, so
the user can decline. That is the one case where starting a boss without the
form still asks something first. Removing it from the boss leaves the
filing alone.

Do not implement this by writing `workingProjectId`. That is the session's
actual working directory, and resume and
access checks for limited users read it. Filing needs its own field that affects
grouping and filters only. Changing it must never widen who can open a session.

A boss over all projects is a natural later experiment. It never refiles
anything, so record on the boss whether it covers one project or all. The rules
of one boss per project, and a roster owned by the project, then apply only to
project bosses.

### Settings

One section, marked `shared` because it changes what the server sends: an enable
switch, off by default ([vanilla defaults](../../topics/vanilla-defaults.md)),
and the editable prompts, each with Reset: becoming boss, session joined,
session removed, no longer boss. While it is off, no entry, badge or command
appears. After a compaction YA sends the boss prompt and roster again.

The section also holds the **boss launch settings**: provider, model, effort,
permission mode and the rest of what New Session offers, because graehl expects
to use the same ones every time. They have the shape of the existing
[new session defaults](../../topics/session-defaults.md), and anything left
unset follows those. They apply only to a session started as a boss; making a
running session the boss leaves its settings alone. If the saved provider or
model is unavailable, open the form instead of substituting another.

## How the boss learns who has joined

YA keeps the roster; messages to the boss only announce changes to it. A boss
that was compacted, restarted or replaced asks for the roster again, so nothing
depends on it remembering an announcement.

- **It created the worker:** it already has the id from the creation reply.
- **The user adds a session:** YA records the relation, separate from
  `created_session` because the boss did not start it, and queues one short note
  to the boss: session id, title, provider, state, and its last status line. The
  note points to the session, says in a few words what joining means, so it
  makes sense even if the boot text was lost, and the boss runs `ya-v0 read` if
  it needs more. It
  does not wake the boss by default. It arrives with the user's next message or
  the next batch of reports.
- **The user removes one:** same path, and its reports stop.
- **A session starts in the project without joining:** no announcement. The boss
  can list the project's sessions when it needs to, as the boot text asks before
  it creates a worker. Announcing every session would spend its context on work
  the user chose to run directly.

Only the user adds a session that the boss did not create, and a session has one
boss at a time. Joining does not interrupt the session or tell it anything. If
the boss later messages it, that input is marked as coming from an agent and
carries no approval authority.

Reading the roster needs one call that returns created and joined sessions with
their state; it could be a `ya-v0 workers` verb. Before any of this is built, the
user can paste a session link to the boss and say "take this on". The boss reads
it and lists it in its brief, but gets no reports unless it follows the session.

## Boot text

Only the boss needs it, so it is sent to that session alone, not put in boot
text every session pays for. Until YA sends it, a `/boss` skill carries it.
Draft:

```markdown
You are this project's boss session: the user brings all its work to you.

- Answer quick questions here. Give work that edits files, or runs longer than
  the user would wait, to a worker made with `ya-v0 new`, so they can open and
  steer it. Use native subagents only for read-only lookups.
- Send a follow-up to the worker that already has the context. Check
  `ya-v0 sessions` before creating another.
- When told a session has joined, treat it as a worker you did not brief: read
  its recent messages before you send it work.
- Brief each worker with the goal, what is ruled out, the paths it owns and the
  check that proves it done. Parallel workers own disjoint paths or worktrees.
- Say in one line which worker took a request. After that report only results,
  decisions and blockers, not progress.
- Leave a worker's approvals, and questions meant for the user, to the user.
- Check a worker's claimed result before you repeat it.
- Keep goal, decisions and open workers in the project's boss brief, and reread
  it after compaction.
```

The brief is the boss's own file. Boss mode already says YA never writes it; YA
could show it in the right pane. It is also what makes compaction, or replacing
the boss, cheap.

## Costs to watch

- Every request passes through a second model that can misroute or paraphrase
  it. Direct access to workers (1, 4, 7) limits the damage.
- The boss's context grows with every report, and a wake after the prompt cache
  expires pays for all of it.
- Workers at the boss's level multiply usage.

## Order, when picked up

1. Write the skill and use it on one project for a week. No YA change.
2. If the user keeps opening workers, build 1 and 3. If the boss keeps missing
   endings, build 2.
3. The rest on evidence.

Stop if the user mostly goes straight to workers: then the improved Inbox is
the feature, and the boss is overhead.

Contributing-model: claude-opus-5-6
