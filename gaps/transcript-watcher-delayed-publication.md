# macOS can deliver the first event for a transcript seconds late

After cold Inbox discovery, the first event for a known Claude append reached
YA's watcher entry point 0.30–9.3 seconds after the write in eight early
mixed-profile runs, and not within 12 seconds in four windows from overlapping
runs. That measurement starts where YA receives the event, so the delay is
before any YA debounce, in native delivery. A Claude store has no periodic
rescan, so an event that never arrives leaves its row stale until the file's
next write.

The delay did not recur on 2026-12-24 with 8,370 unrelated sessions on a busy
macOS 26 host. In four sequential and two overlapping freshness replays the
first event arrived 1–183 ms after the write, and the catalog had it within
0.71 seconds. A raw recursive watch over 8,000 fresh files took 11–14 ms.

One native cause of a missing event was found and is repaired: attaching or
closing another main-loop directory watch rebuilds the shared FSEvents stream
and drops writes in flight, so each surviving watcher rescans once. It does not
explain the original delays. The traced replays opened their only two such
watches at least 12 seconds before the write. `RendezObserver` opens its watches
outside `SharedDirectoryWatcher`, so its changes are not repaired.

If it recurs, record raw `fs.watch` callbacks beside the existing freshness
probe to separate a late FSEvents delivery from a lost one. [Controlled replay
and recipe](../docs/research/190-mixed-provider-navigation-audit.md#delayed-notifications-and-continuous-writes) ·
[Shared watcher](../packages/server/src/watcher/SharedDirectoryWatcher.ts)

Found 2026-11-27 while profiling the first Claude append after mixed-provider
Inbox discovery. Narrowed 2026-12-24 (Plan 204 Stage 4.9).
