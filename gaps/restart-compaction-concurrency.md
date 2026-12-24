# Restart compaction can race a new turn or a second attempt

`tryRestartCompact` (`packages/server/src/supervisor/restart-compaction.ts`)
checks that the source is idle, then awaits `supportedCommands()` and queues
`/compact` without checking again, so a turn that starts during discovery goes
unnoticed. Attempts are also not serialized per process: overlapping handoff
previews, or a preview overlapping a handoff restart, can each send a
compaction (both in
`packages/server/src/routes/session-restart-routes.ts`).

Found by reading the code; neither is reproduced. Reproduce both before
choosing a second idle check or one shared in-flight attempt. Keep
[resume compaction's separate policy](../topics/restart-handoff-template.md#restart-compaction-observation-lifetime).

Found 2026-10-27 while extracting restart compaction from the HTTP routes
(plan 163, now retired).
