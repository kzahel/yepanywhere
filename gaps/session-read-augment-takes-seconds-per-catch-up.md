# Live catch-up spends seconds in the augment phase on cache hits

A session read that returns rows spends nearly all its time in the phase the
route reports as `augment` (`packages/server/src/routes/session-detail-routes.ts`,
between `sliceEndMs` and `augmentEndMs`), which covers tool-result media
materialization, projection detachment, `augmentPersistedSessionMessages`
and overlay merging. Measured on 2026-12-10 against the live server at load
average about 33, repeating one incremental read from an hour-old cursor:

| Session | Messages | Body | Read | Augment | Augment cache |
|---|---|---|---|---|---|
| Codex, in turn | 231 | 0.94 MB | 18 ms | 2.5 s | 0 hit, 21 miss |
| same, repeated | 231 | 0.94 MB | 16 ms | 8.0 s | 22 hit, 1 miss |
| Claude, in turn | 244 | 1.19 MB | 2.0 s | 11.2 s | 0 hit, 10 miss |
| same, repeated | 244 | 1.19 MB | 4.3 s | 7.8 s | 0 hit, 10 miss |

The Codex repeat took 8 s in the augment phase with 22 Markdown cache hits
and one miss. The route timing covers more than the work measured by those
counters, so the remaining latency is still unattributed.

[Plan 204 Stage 4.1](../docs/tactical/204-performance-lock-in-and-cleanup.md#4--close-tier-1-hot-path-defects-with-paired-layer-1-work-budget-tests)
fixed a cause of the Claude repeat misses. Absolute and `~/` file probes
used to make the entire Markdown augment unretainable. The byte-bounded
cache now retains the Markdown and Shiki HTML before those probes. The
persisted-augment [work-budget test](../packages/server/test/perf-budgets/augment-cache-retention-budget.test.ts)
verifies byte-identical HTML, zero Markdown misses, and zero Shiki jobs on
the second Claude and Codex pass. Links disappear and reappear as the
external files are removed and recreated at the same project index revision.

A tab catching up after a server reload, a sleep or a reconnect makes this
request, and several tabs make it together, which is the remaining cost of
the reconnect herd in `sidebar-slow-after-server-restart.md`. Identical
concurrent reads now share one run, which bounds the herd but not one read.

Event-loop contention was a candidate explanation on that host. Three
stall profiles in `{dataDir}/logs/stalls/` from 01:20–01:21 that night (60 s
of main-thread samples, captured only around stalls of a second or more, so
biased toward bad moments) put about half the main thread inside synchronous
SQLite calls, attributed by nearest application caller:

- `AntigravitySummariesReader.readColumns` 13.8% and
  `readRelationshipSnapshot` 6.6% (`sessions/antigravity-summaries.ts`).
  Antigravity's `conversation_summaries.db` is in the home directory, which
  is NFS here, so each `PRAGMA schema_version` and read transaction takes a
  file lock over the network on the event loop: the cost
  [required SQLite](../topics/required-sqlite.md) § Data directory placement
  documents for YA's own databases, which are on local disk. The reader runs
  on every Antigravity session read (`antigravity-reader.ts`) and child
  lookup.
- `synchronize` in `services/retained-session-query.ts` 14.1%.
- `save` in `services/session-query-checkpoint.ts` 12.1%.

Retiming live cache-hit catch-up remains open. Correlate the augment phase
with event-loop stalls and distinguish wait time from the work in message
detachment, media materialization, path linking, and overlay merging.

Found 2026-12-10 while re-timing session reads after making no-change reads
cheap.
