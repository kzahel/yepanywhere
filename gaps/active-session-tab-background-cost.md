# Parts of an open active session's cost are still unverified

A tab open on a session that is being written used to refetch six catalog
lists and the whole transcript on every write. Those costs are fixed.
[The measurements](../docs/research/190-active-session-tab-background-cost.md)
record what was found and changed.

**The CPU targets no longer apply.** Plan 190's 5 ms main-thread, 15 ms process,
1 ms per extra tab and 5 ms browser-tab CPU targets are superseded by the
[performance contract](../topics/performance-contract.md#disposition-of-plan-190-targets).
CPU per write and idle RSS are recorded as diagnostics only, so a high figure
does not keep this gap open.

Still open:

- **Browser memory over a long stay is unmeasured.** The nightly profile checks
  mounted rows and cache entries over repeated cycles. Nothing has checked that
  the whole tab's memory stays flat while a session streams for hours.
- **Streaming in the normal window is only partly measured.** Completed-turn
  appends were measured with automatic unloading on. Streaming text, tool
  completion, bursts and scrolling were not
  ([renderer calibration](../docs/research/190-frontend-renderer-calibration.md)).
- **The first append to a 1,000-turn page took 272–278 ms to appear**, over the
  250 ms budget, without a long task to explain it. The scheduling step
  responsible was not traced.
- **Cold open of a long session** took about 1.1 s to first paint in the
  2026-11-13 survey. An earlier profile attributed most of that wait to the
  Markdown and highlight worker. It has not been measured again against the
  300 ms server budget.
- **A restart with nothing changed used about 9 s of CPU** in its first 30 s at
  50,000 sessions. That was never attributed. The
  [controlled-host restart check](sidebar-slow-after-server-restart.md) is the
  place to measure it again.
- **Without Codex's thread index, every rollout is statted every five seconds.**
  A pass over 25,000 rollouts takes 120–150 ms, below the 250 ms at which
  `watcher/FileWatcher.ts` starts to back off, so an idle host keeps paying it.
- **Every list read recomputes the display name of every project**
  (`refreshProjectNames` in `services/retained-session-query.ts`, 2.3 ms per
  write at 200 projects), because nothing signals that a chosen name changed. A
  revision counter on `ProjectMetadataService` would let it skip the work.

Found 2026-11-10 while profiling the cost of keeping a browser open on a long
active session. Narrowed 2026-12-27 by
[Plan 204](../docs/tactical/204-performance-lock-in-and-cleanup.md) Stage 7.
