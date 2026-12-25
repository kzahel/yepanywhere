# Inotify exhaustion at startup leaves every transcript watcher off

Linux allows `fs.inotify.max_user_instances` (512 on this host) inotify
instances per user. When none is free as the backend starts, `fs.watch` fails
with `EMFILE` for each provider directory and for the source watcher.
`canRecoverWatch` (`packages/server/src/watcher/FileWatcher.ts`) deliberately
does not retry `EMFILE`, so those watchers stay off until another restart, even
after instances free up. The only sign is an error in the server log.

Observed 2026-12-25 17:27 UTC: 509 of 512 instances in use, 489 of them held by
82 idle `agy` processes at about six each. `idleReapHours` was 12, and YA listed
161 idle Antigravity sessions. Watching failed for the Claude, Codex,
Antigravity, Grok, OpenCode, Pi and Copilot directories.

The same shortage makes the project path index unable to retain facts, so
`test/perf-budgets/augment-cache-retention-budget.test.ts` fails with
`unretainedCount: 2` on such a host.

Workaround: raise `fs.inotify.max_user_instances`. Possible fixes: retry
`EMFILE` slowly with a bound, show the degraded state in the UI, and count
inotify instances when deciding how many idle `agy` processes to keep.

Found 2026-12-25 while diagnosing session content that did not load after a
restart.
