# Source and dependency change notices can miss a write on macOS

`fs.watch` on a macOS directory returns before libuv starts its FSEvents
stream, and every main-loop directory watch that opens or closes restarts that
stream from "now". A write made meanwhile is never reported. Under heavy load a
raw `fs.watch` probe lost 4 of 60 writes made directly after attaching.

`SourceWatcher` therefore shows no "source changed" notice for a backend edit
or a lockfile change lost this way, until the next one. Its recursive `src`
watch and `watchDevDependencies` ignore the `observation-gap` event that
`SharedDirectoryWatcher` sends for restarts. The manual restart notice was
repaired by rescanning while its watches settle, because it compares content.
These two notices report events and keep no earlier state to compare, so they
need a baseline first: a source fingerprint, or `getDevDependencyDrift()`
before and after the gap.

Code: [`SourceWatcher`](../packages/server/src/watcher/SourceWatcher.ts),
[`watchDevInputs`](../packages/server/src/watcher/DevDependencyWatcher.ts).

Found 2026-12-25 while fixing the `dev-manual-restart.test.mjs` load flake.
