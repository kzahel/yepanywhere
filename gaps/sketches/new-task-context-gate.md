# `/new-task` conditional context gate, `/clear` with body, and future task-budget / `after-done` notes

Sketch for a lightweight semantic task-boundary command (`/new-task`) and
body-carrying `/clear`, reusing YA's existing
[SessionCompactionCoordinator](../../packages/server/src/supervisor/SessionCompactionCoordinator.ts)
(`topics/patient-topic-shift.md`) so bosses and users can assign new work to
an existing idle session without manually checking context size.

## 1. Core syntax & semantics (v1)

### `/new-task` (conditional compact or clear before delivery)

```text
/new-task [compact|clear] [150k|60%|always]
<prompt lines for the new task...>
```

- **Defaults:** action = **`compact`**, threshold = **`150k`** tokens (also
  accepts `%` of effective context window, or `0` / `always`).
- **Behavior when session is `idle`:**
  1. Read live context usage at delivery time (same rules as
     `topics/patient-topic-shift.md`: unknown or stale post-compaction usage
     counts as below threshold).
  2. If below threshold: strip the `/new-task ...` header and deliver the
     trailing body immediately on the warm cache (zero extra latency).
  3. If at or above threshold: run the requested action (`compact` or
     `clear`), then deliver the trailing body automatically once settled.
- **Provider-specific compaction dispatch:**
  - Claude (`/compact`) and Codex (`thread/compact/start`): compact first,
    then deliver the trailing body as the next prompt.
  - Antigravity (`compaction.continuesWithInstructions`): pass the trailing
    body as the compact continuation instructions with
    `afterCompaction: "continue"` (`packages/server/src/core-api/contracts.ts`).
- **Boss `ya-v0` ergonomics:** Support both the `/new-task` first line (parsed
  before `User representative: `) and structured flags on `ya-v0 send`
  (`--new-task [--above 150k] [--on-exceed compact|clear]`) backed by the same
  server gate, avoiding prefix ordering mistakes.

### Unconditional `/clear` with trailing body

- Extend `/clear` (`packages/shared/src/session-rewind.ts`) so line 1 stays
  `/clear [N]` and any lines 2+ are delivered immediately after the clear
  settles.
- Harness boot (`AGENTS.boot.*.md`) is injected outside conversation history,
  so `/clear\n<body>` preserves boot while dropping prior turns — fastest and
  cheapest reset for truly unrelated reuse.

## 2. Idle-only safety boundary (v1)

- **Require `idle` (or `not-running`) for `/new-task` and `/clear`+body:**
  Refuse (409) if queued onto an active turn with `delivery: "deferred"`.
  Queueing a context reset onto an arbitrary intermediate turn boundary risks
  compacting or wiping in-flight work.
- With `[YA-DONE scope=all]` waking the boss in 5 s, the boss digests the
  finished turn, confirms the worker is idle, and sends `/new-task` cleanly.

## 3. Boss prompt integration (semi-default, zero extra reasoning)

One concise bullet in `DEFAULT_PROJECT_BOSS_PROMPTS.start`:

- When assigning a distinct new task to an idle session, lead with
  `/new-task` (compacts automatically if context > 150k, else continues warm);
  omit `/new-task` for follow-ups or minor tweaks to the current task.

## 4. Future / sketch-only extensions (do NOT build in v1)

1. **`delivery: "after-done"` queue class:** Hold a pre-assigned next task
   until the worker emits `[YA-DONE scope=all]` (not merely any turn end),
   then evaluate `/new-task`'s context threshold and deliver. Deferred because
   bosses usually need to inspect the completed result before dispatching the
   next step.
2. **Optional task-budget token estimate (`--need <Nk>`):** Let a boss
   optionally pass a rough expected token footprint for the upcoming task and
   trigger compaction when `current_tokens + need > headroom_limit` (e.g.
   85% of context window) instead of a fixed 150k cutoff. Kept sketch-only so
   bosses do not spend more reasoning tokens estimating task size than
   compaction would save.

Contributing-model: 4-neon
