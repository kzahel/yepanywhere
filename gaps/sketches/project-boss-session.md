# More for a project's boss session

Status: sketch, not urgent (graehl, 2026-12-25). The boss itself is built:
[project boss](../../topics/project-boss.md) owns what a boss is, how a session
becomes or joins one, what it is told and its settings. This keeps what is not.

Scope is one project on one host. Out of scope: Kyle's single principal session
across everything ([his framing](../../docs/ecosystem/gas-city.md#the-useful-tension))
and moving one session between hosts
([federated super sessions](../../topics/federated-super-sessions.md)).
[Several bosses that know of each other](boss-directory.md) is its own sketch.
[Inbox rows that say what each session wants](inbox-what-sessions-want.md) helps
with no boss at all.

## What feels rough, and the affordance

In proposed order:

1. **Looking at a worker leaves the boss.** Open a rail row in the
   [session right pane](../../topics/session-right-pane.md) with its own
   composer, boss still beside it; on a phone, a covering view with Back. The
   focused `/btw` aside already splits a session this way.
2. **The boss learns results by watching.** YA tells it only who joined and left.
   It is told to hold `ya-v0 follow` in the background for a worker it needs to
   hear of; otherwise it finds out when it next looks. Nothing is sent to the
   worker, and nothing should be (graehl, 2026-12-25): YA already sees every
   session finish, fail and block. Instead deliver a short report when a worker finishes,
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
5. **A direct line.** Address a worker from the boss's composer (`@worker …`),
   skipping the boss's turn and leaving it a note.
6. **The boss cannot ask for its roster.** It has what YA sent and `ya-v0
   sessions`. One v0 call would return the sessions under it with their state.
   What one session is about is built:
   [conversation file](../../topics/http-api-v0.md#session-scope).

Workers that edit in parallel need
[a worktree target at creation](../v0-create-session-worktree-target.md).

## Gathering sessions already in flight

Raised by graehl, 2026-12-25, and left open: it needs more thought. The case is
too many independent sessions in a project to track. The user wants a boss
dropped in on top of them, with no goal of its own, to work out what is in
flight and coordinate overlap, resources and priorities. Today that is
**Assign boss…** on one session, then **Add session…** in the boss's rail for
the others.

Options, which can share one server operation that takes a list of sessions:

- **Select, then assign a boss.** Select sessions and choose **Assign boss…**,
  which offers what the single-session entry does (graehl's suggestion). All
  Sessions can already filter to a project and select several, also on a phone;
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

## Filing an added session under the boss's project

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

## Whose voice the boss uses

Raised by graehl, 2026-12-25, undecided. Today a boss's message reaches the other
session's model as its bare text, so the session takes it for the user's. YA
marks it as coming from another session only in its own records.

- **As the user.** The boss is trusted to send turns as graehl.
- **As his representative.** Each message starts with a plain prefix such as
  `User representative:`, which invites the session to ask back where it should.

Prompt wording is enough to enforce either; it need not be perfect. Proposed
default: representative. A session that takes the boss's text for the user's can
also take it for the user's approval of a push, a deletion or a spend, and it has
no reason to question a paraphrase that went wrong. The voice could then be a
choice in the boss settings, filled in like `{{api}}`. Editing the boss prompt
tries it with no new code.

Telling a session that it now has a boss, and what the prefix means, could
establish the convention. graehl does not want that yet, so the prefix has to
explain itself.

## Costs to watch

- Every request passes through a second model that can misroute or paraphrase
  it. Direct access to workers (1, 4, 5) limits the damage.
- The boss's context grows with every report, and a wake after the prompt cache
  expires pays for all of it.
- Workers at the boss's level multiply usage.

## Order, when picked up

Use the boss on one project for a week first. If the user keeps opening workers,
build 1 and 3. If the boss keeps missing endings, build 2. The rest on evidence.

Stop if the user mostly goes straight to workers: then the improved Inbox is
the feature, and the boss is overhead.

Contributing-model: claude-opus-5-6
