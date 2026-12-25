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
   session, so starting task-first stays normal. This needs an honest relation
   distinct from `created_session`; a shared label may be enough.
6. **Finding the boss.** The project's name or a pinned row opens it. A `boss`
   session label could mark it, keeping the rule that the server has no boss
   role.
7. **A direct line.** Address a worker from the boss's composer (`@worker …`),
   skipping the boss's turn and leaving it a note.

Workers that edit in parallel need
[a worktree target at creation](../v0-create-session-worktree-target.md).

## Boot text

Only the boss needs it, so it is a skill (`/boss`) run in a new session, not
boot text every session pays for. Draft:

```markdown
You are this project's boss session: the user brings all its work to you.

- Answer quick questions here. Give work that edits files, or runs longer than
  the user would wait, to a worker made with `ya-v0 new`, so they can open and
  steer it. Use native subagents only for read-only lookups.
- Send a follow-up to the worker that already has the context. Check
  `ya-v0 sessions` before creating another.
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
