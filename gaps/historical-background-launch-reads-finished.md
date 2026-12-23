# A past background launch reads Finished although its outcome is recorded

After a restart, or for a session no process owns, nothing reports on a Claude
subagent that was launched in the background, so its launch row reads
**Finished**. The parent transcript often says more: the harness appends a
`<task-notification>` with the launch's `tool-use-id` and a `status` such as
`completed` or `failed`, which YA shows only as its own event chip.

The transcript projection already pairs notifications with their calls
(`runningLaunchIds` in `packages/shared/src/transcript/shellFolding.ts`). It
could also hand the notified outcome to the launch row, below any live report.
A resumed child can be running again after such a notification, so the rule
needs the live record to win.


Found 2026-12-23 while building plan 208 step 4.
