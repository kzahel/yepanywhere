# Codex discovery keeps JSON day files, and startup still rewalks stores

The large startup costs this entry was opened for are gone. Provider summaries,
session metadata, seen state and the session catalog are in SQLite, and
`SessionMetadataService.initialize()` no longer loads every row
([cold state in SQL](../docs/research/190-cold-state-sql.md)). Two parts remain.

## Codex discovery day files

`SessionDiscoveryIndex` (`packages/server/src/indexes/SessionDiscoveryIndex.ts`)
still keeps one pretty-printed JSON file for each day of Codex rollouts, about
220 files and 3.4 MB on the maintainer's Mac:

- changing one record rewrites that whole day (`writeShard`);
- a loaded day is never evicted (`shardCache`), so the first full walk leaves
  every day in memory; and
- the files are read one day at a time instead of queried.

The cost is small today, so this is low priority. The files are derived data
and can be rebuilt. Rows in the discovery database would replace them, or
[Codex's own thread index](../docs/research/codex-native-thread-index.md)
(step 2) could make them unnecessary. Item 20 of the
[SQLite sweep](sqlite-cleanup-and-wins.md) is the same finding.

## Reconciliation at startup

- **Two walks of the Codex store.** The project scanner
  (`projects/codex-scanner.ts`) and the session reader
  (`sessions/codex-session-enumeration.ts`) each list and stat every rollout
  after a restart. They share the day files, so neither rereads headers.
- **Reattaching retained providers.** `reattachProviderRuntimes` is awaited
  during startup. It took 6.3 s of a 10.4 s startup with eight runtimes on
  2026-11-04, and 8.9 s for 20 on 2026-12-10, when the server listened 19 s
  after the reload signal
  ([slow sidebar after restart](sidebar-slow-after-server-restart.md)). Both
  hosts were busy, so neither figure is a baseline for an idle one.
- **First build in a new wrapper.** An unchanged client build is reused within
  one wrapper, but a fresh wrapper still builds once, about 16–22 s when
  measured.

A saved size and mtime cannot show what changed while YA was not running, so a
cheaper startup must still notice replaced, truncated, deleted, new and
compressed rollouts, and missed file events
([Codex scanner](../topics/codex-metadata-scanner.md),
[index validation](../topics/session-index-validation.md)). Do not hide old
sessions to make discovery faster.

The catalog's own restart reads are in
[session catalog work](session-catalog-rewrites-whole-generation-per-change.md).
What a user sees after a restart is in
[slow sidebar after restart](sidebar-slow-after-server-restart.md). Measure
these phases there before choosing what to change.

Found 2026-09-08 while implementing persistent speech vocabulary. Narrowed
2026-12-27 by
[Plan 204](../docs/tactical/204-performance-lock-in-and-cleanup.md) Stage 7;
earlier measurements are in this file's Git history.
