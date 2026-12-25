# Formal `[YA-DONE]` completion blocks and near-0s boss wakes

Status: **core shipped** (`c64db04a9` + follow-on wiring commit) — shared
`yaDoneBlocks.ts` parser, cross-provider transcript tail extraction
(`asyncQuestions.latestDone`), `doneAfterMinutes` (default `0` → 5 s
`SETTLE_MS` wake on `scope=all`, `scope=step` on `newsAfterMinutes`), inline
`Summary:` in `<ya-boss>` news, `/v0` session detail schema, and the boss
delegation prompt bullet are all implemented.

Remaining optional follow-ons (if needed):
- Per-member `ya-v0 watch <id> --on all|step` subscription for milestone wakes.
- Subtle `Done` badge / tooltip in `ComposerSubagentsBar.tsx` for idle workers
  whose latest turn ended with `scope=all`.
- Persisting pending `latestDone` metadata across server restarts (currently
  in-memory in `SessionTurns`, matching `PendingAsk`).

---

Sketch for subscribing Project Boss sessions (and optionally the UI) to formal
task-completion signals emitted by workers, complementing `[YA-ASK]`
(`468c2b33e`).

## Motivation

`ProjectBossService` currently treats every ended worker turn uniformly with
`DEFAULT_PROJECT_BOSS_NEWS_MINUTES = 30`. When a boss is coordinating queued
multi-step work (or needs to digest a worker's result before dispatching the
next step, rather than blindly pre-queueing with `delivery: "patient"`), a
30-minute delay wastes wall time; conversely, lowering `newsAfterMinutes`
globally would wake the boss on every intermediate or conversational turn.

A one-way structured completion channel (`[YA-DONE]`, paired with `[YA-ASK]`
for blocking/async questions) solves this cleanly without giving workers a
free-form "message my boss" channel, which risks unnecessary bidirectional
chatter and boss context churn.

## Shared format & parser (`packages/shared/src/transcript/yaDoneBlocks.ts`)

Mirror `yaAskBlocks.ts` (`468c2b33e`) verbatim in syntax and parsing rules
(standalone block on its own lines; ignore fenced code blocks and inline code;
never treat prose discussion of the tag as a signal):

```text
[YA-DONE scope=all|step]
Summary: <one-line outcome>
[/YA-DONE]
```

- `scope: "all" | "step"` — `all` means all requested work in the current
  assignment is finished (no pending background work needed to finish it);
  `step` means one milestone/subtask finished while more requested work or
  background jobs remain.
- `summary: string` — trimmed one-line summary (capped like `MAX_ASK_TEXT`,
  e.g. 300 chars).
- Global instruction already landed in `~/agents/AGENTS.global.md` § Signaling
  task completion.

## Transcript extraction & session summary

piggyback on the existing cross-provider transcript tail scan (`yaAskBlocks`
in `claude-ask-questions.ts`, `antigravity-ask-questions.ts`,
`codex-async-questions.ts`, `open-question-scan.ts`) so there is zero extra
file I/O:

- Record `latestDone?: { scope: "all" | "step"; summary: string; messageId: string; age: number }`
  on the session summary / `session-updated` event (`age === 0` means emitted
  in the latest assistant turn after the last non-automatic user message).
- Ignore automatic boss wake messages via `isAutomaticBossMessage` just like
  `yaAskBlocks`.

## Boss wake scheduling & subscription (`ProjectBossService`)

1. **Immediate default wake on `scope=all`:**
   - Add `doneAfterMinutes?: number | null` to `ProjectBossSettings`
     (default `0`, which uses `SETTLE_MS = 5_000` in `dueAfter()` — near-0s
     delay while still coalescing bursts).
   - When a member's turn ends (or its `session-updated` arrives for the ended
     turn) with `latestDone.age === 0 && latestDone.scope === "all"`, schedule
     the boss wake using `doneAfterMinutes` instead of `newsAfterMinutes`
     (30 min).
   - Keep `scope=step` on `newsAfterMinutes` by default so intermediate
     progress updates do not interrupt the boss unless subscribed.
2. **Optional explicit boss subscription (`ya-v0 watch` / per-member interest):**
   - For bosses coordinating tightly coupled follow-up tasks, allow optional
     per-member watch state (e.g. `ya-v0 watch <id> --on all|step`, cleared once
     delivered or on `release`):
     - `--on all` (default if `doneAfterMinutes` is set higher globally):
       wakes at `SETTLE_MS` on `[YA-DONE scope=all]` (and also on plain turn
       end if the worker predates `[YA-DONE]`).
     - `--on step`: also wakes at `SETTLE_MS` on `[YA-DONE scope=step]`.
   - Avoids needing background `ya-v0 follow ID` processes held open across
     turns or harness restarts.
3. **Include `Summary:` in `<ya-boss>` news:**
   - Render `- <title> (session <id>, <provider>, idle): done (all) just now — <summary>`
     (or `done (step)`) in `ProjectBossService.news()`, giving the boss an
     immediate digest before deciding whether to open `/scope`.

## Boss prompt update (`packages/shared/src/projectBoss.ts`)

Add one concise bullet to `DEFAULT_PROJECT_BOSS_PROMPTS.start`:

- Tell bosses that when delegating work they expect to follow up on, they
  should ask workers (especially older sessions or sessions without the global
  boot) to close with `[YA-DONE scope=all]` (or `scope=step` for a milestone)
  and `Summary: ...`, which wakes the boss promptly, rather than instructing
  workers to message the boss directly (keeping worker→boss communication to
  one-way `[YA-ASK]` and `[YA-DONE]` channels).

## UI affordance (optional follow-on)

- In `ComposerSubagentsBar.tsx`, show a subtle green/muted `Done` indicator (or
  tooltip with `latestDone.summary`) on bossed member rows whose latest turn
  ended with `scope=all` and has not yet been followed up.

## Open choices before implementation

1. Should `doneAfterMinutes` default to `0` (5s `SETTLE_MS` wake on any
   bossed member's `[YA-DONE scope=all]`), or only wake at near-0s when the
   boss opted in via a watch/subscription (or when the boss sent the last
   message to that worker)?
   - *Recommendation:* Default `doneAfterMinutes = 0` for any bossed member's
     `scope=all` (since the user already put the session under the boss and
     `scope=all` is an intentional assignment-complete signal), plus optional
     per-member `--on step` watch when a boss wants milestone wakes.

Contributing-model: 4-neon
