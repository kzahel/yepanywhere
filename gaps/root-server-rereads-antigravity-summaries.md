# A server run as root rereads the Antigravity index for every eight sessions

Opening a WAL database as root on Linux makes SQLite `fchown` the `-wal` file,
which changes its ctime even though nothing was written. `cliSummary` in
`packages/server/src/sessions/antigravity-metadata.ts` keys its shared read of
`conversation_summaries.db` on a version that includes that ctime
(`catalogFileVersion`), so YA's own read invalidates it. A store-wide pass
checks eight sessions at a time and then reads the whole index 179 times for
1,430 sessions instead of once. Under an ordinary user the version is stable,
on Linux and macOS alike, and so it is in YA's Docker image, which has one.

Not fixed in place because ctime is also what reveals a rewrite that keeps its
mtime. Reading the version again after the bulk read, and keeping the entry
when only the WAL's ctime moved, would stop a pass from invalidating itself.

`population.change.antigravity.providerSqliteJobs` in the
[nightly profile](../topics/performance-regression-suite.md#layer-2-nightly-profile)
fails when it runs as root.

Found 2026-12-26 while rehearsing that profile in a root container.
