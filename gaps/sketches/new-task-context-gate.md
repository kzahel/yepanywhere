# Future task budgets and completion-triggered delivery

The idle-only [task commands](../../topics/session-rewind.md#task-boundaries)
and CLI flags have shipped. Two extensions remain open.

## Deferred extensions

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
