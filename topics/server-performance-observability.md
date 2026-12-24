# Server performance observability

> Server performance observability gives an authenticated operator bounded
> current metrics and searchable diagnostic events, and gives YA enough
> process-local memory-pressure awareness to shed rebuildable caches before
> V8 exhaustion without treating eviction as a substitute for fixing
> duplicated or unbounded work.

Topic: server-performance-observability

Status: Draft proposal, with implemented resource samples, bounded Node
stall profiles and maintenance `GET /status` counters under *Server metrics*
below, and the always-on *Slow-work and fallback warnings* under *Performance
events*. No operator route, general event recorder, cache
registry, pressure coordinator, or client panel described here is implemented
or approved for implementation yet. The *Bounded retention* rule is a
decision, implemented for the owners named there (tactical 149).

## Vocabulary

Use two exact names rather than bare *telemetry*:

- **Server metrics** are query-time counters and gauges describing current
  process and subsystem state. They are not retained samples.
- **Performance events** are bounded, timestamped diagnostic records for
  significant work, pressure transitions, evictions, and failures. They are
  local operator observability, not outbound analytics.

Qualify cache and liveness names by their owner. `codex_entry_cache_miss`,
`prompt_cache_expected_hit`, `session_detail_cache_hit`, and
`provider_runtime_idle` remain meaningful in a mixed event stream; bare
`cache_miss` and `idle` do not.

## Motivation from the 2026-08-04 incident

YA's Node server stopped answering and then aborted with `SIGABRT`. The old
process had recently reached about 3.82 GiB V8 heap and 5.12 GiB resident set
size against a measured 4.19 GiB V8 heap limit. The kernel recorded neither an
OOM kill nor contemporaneous swapping. V8 heap exhaustion is therefore a
strong inference, not a proven fatal string: core storage was disabled and the
terminal history containing fatal stderr was gone.

The same interval also demonstrated work amplification. Multiple overlapping
requests parsed the same unchanged roughly 40 MB Codex transcript, while a
growing roughly 277 MB transcript was parsed repeatedly. A bounded tail of the
server log represented hundreds of logical GiB of transcript input. This is a
fix lead at the read/coalescing owner, independent of memory-pressure cache
eviction.

The completed live measurement makes the owner exact. From 22:44–22:54 UTC,
37–47 minutes after restart, the Hono PID averaged 246.6% CPU (218.3% user,
28.2% system) and 107.3 MiB/s of `rchar`, while physical storage reads averaged
only 0.02 MiB/s. RSS oscillated from 3.56–5.01 GiB and VIRT from 46.59–48.03
GiB; the process incurred about 100,500 minor faults/s, zero major faults, no
swap-out, and 0.256% host I/O wait. Its four V8 workers used 152.3% CPU
combined and the OS-named `MainThread` 91.0%, identifying allocation, parsing,
and garbage collection rather than disk wait.

Source and structured logs locate the repeating call chain. The retained
process query revalidates on `session-updated`; `createProcessesRoutes` enriches
each active and recently terminated process with provider children; and
`CodexSessionReader.listProviderChildSessions` full-parses the parent rollout
with `cache: false`. By 23:04 UTC that generation had recorded 1,707 such
agent-mapping misses and 273.55 logical GiB of input. One unchanged 264.27 MiB
snapshot alone was parsed 656 times over 34 minutes. The process-list child
projection is therefore the first owning invariant. Scanner coalescing,
summary-worker isolation, and pressure eviction do not correct that call site.

The full incident evidence and completed investigation are kept in
[`docs/tactical/089-main-thread-startup-cpu-investigation.md`](../docs/tactical/089-main-thread-startup-cpu-investigation.md).

### Address space is not heap

The development Hono process's roughly 47 GiB VIRT is mostly stable V8
WebAssembly guard reservation, not live JavaScript objects or committed RAM.
A 30-minute census found five anonymous `PROT_NONE` mappings of exactly
8,589,996,032 bytes, totaling about 40.96 GiB. Direct VIRT began at 47.56 GiB,
ended at 47.47 GiB, and stayed within 46.87-48.65 GiB while `VmSwap` remained
zero. Development module loading creates several backing stores; a built server
had fewer and still reserved roughly 20 GiB.

Server metrics must therefore show at least V8 heap used/limit, RSS, external
memory, and VIRT as separate facts. A large stable VIRT reservation is not a
heap-pressure alarm. A rising heap near the measured 4.19 GiB limit or RSS
growth is.

### Canonical public-share state is not a cache

The 502 MB aggregate public-share file retained about 1.66 GiB V8 heap after
parsing in isolation. Pretty-stringifying the unchanged state raised live heap
to about 2.66 GiB and peak RSS near 3.76 GiB. This is a demonstrated
heap-exhaustion path when combined with transcript caches or parse transients.

Frozen share content and active-link authorization are canonical state. A
pressure coordinator may not discard them as if they were a cache. Persistence
must instead be sharded and gated by active, unrevoked links so loading or
saving one session/link never materializes the aggregate. See
[Public Share Persistence](public-share-persistence.md).

### Cold display is a server scheduling contract

The built server's late internal timer reported 36-42 ms and listener `onReady`
at 40-47 ms, but that timer begins after module evaluation and synchronous
provider-watcher setup. An external clock measured 1,859 ms from process spawn
to first successful static response; static HTML itself took about 4 ms after
the listener was ready. The four current provider-root initial scans plus
recursive watcher attachments directly took about 0.46 seconds on warm
host caches. Full cold-start instrumentation must begin at process entry and
include this pre-timer work.

A warm built-entrypoint probe located the rest of the pre-timer shape. The
server module graph and top-level setup took about 566 ms before the first
Codex discovery subprocess; the CLI detector then took about 155 ms in
isolation. The `NO_BACKEND_RELOAD` source watcher added about 39 ms. Move
advisory CLI probing and source watching after bind, activate provider watches
asynchronously only for install-eligible families, and compare a bundled or
lazily imported production server graph. A useful-ready metric includes the
selected-session API, not only static HTML.

The statically reachable built entry contains 305 internal server modules,
including 69 route modules and about 3.84 MB of input source; an internal-only
bundle was about 2.96 MB before external packages. `index.ts`, `app.ts`, the
provider index, the service barrel, and the root `@yep-anywhere/shared` export
make optional provider SDKs, rendering, sharing/review, speech, push, and
diagnostic modules reachable before a route selects them. Production Node ESM
evaluates modules reached through these static barrels; it does not run the
browser bundler's unused-export elimination at startup.

Useful readiness therefore needs module-owner evidence as well as a timer:
evaluated module count, module-graph heap/resident delta, secured-bind time, and
first useful projects/New Session/selected-session route. Narrow shared subpath
exports and demand-loaded provider/route groups must preserve authentication
and middleware before accepting traffic. Background imports cannot simply move
the same main-thread spike just after bind. The implementation handoff is
[`docs/tactical/097-server-bootstrap-module-staging.md`](../docs/tactical/097-server-bootstrap-module-staging.md).

A fresh browser's selected 44 MB Codex session did not commit until 3.27 s
because its 477 ms transcript read competed with global Inbox work. Route
isolation found `/api/projects` caused no transcript work, while `/api/inbox`
took 4.108 s and launched all-project/all-provider summary enumeration.

Opening an ordinary page must not become the trigger that discovers the global
session corpus. Startup owns an eager but asynchronous reconciliation: scan
each install-eligible provider store once, group results into canonical project
shards, and publish each completed shard into the retained Inbox snapshot.
Eligibility means this YA install has successfully started that provider;
never-used adapters are not queried until first successful use. Routes read the
best completed snapshot and must not await unfinished shards. Main-thread JSON
parsing in the reconciler must yield between bounded units or run in the parser
worker.

Provider-global stores must not be rescanned per project. At a supported
10,000-project scale, live memory is bounded by measured bytes and rebuild cost;
project count is a discovery/navigation requirement, not permission for a
project-by-provider Cartesian scan.

A fresh production New Session also issued 21 API fetches in its first roughly
650 ms. Most represented distinct retained owners, but selected provider,
settings, project, and version work immediately competed with global/starred
sessions, Inbox, processes, queue, usage, and development-reload status. Cold
provider and both initial session-list requests took about 5.21 and 3.56
seconds respectively in that disposable-data run. Client observability should
therefore record request start priority and exact query identity, not only
completion duration. Tactical 031 owns the source-level coordinator and its
located duplicate reload-status read; tactical 093 owns server-side global
session reconciliation.

## Server metrics

One process-wide collector should expose a cheap current snapshot. At minimum:

- process uptime, CPU, resident set size, and event-loop delay;
- V8 used/total heap, `heap_size_limit`, external memory, array-buffer memory,
  and allocator/native figures available from Node;
- registered cache entry counts and estimated retained bytes, split by cache
  owner and project where safe;
- active and queued work counts for transcript reads, project/session scans,
  file-watcher reconciliation, glossary compilation, and provider lifecycle
  work; and
- cumulative owner-qualified outcomes such as requests, cache hits/misses,
  in-flight coalescing, evictions, failures, and abandoned work.

The snapshot must not scan projects or sessions in order to answer. Owners
maintain their counters as work occurs. Reading metrics must remain useful when
the ordinary HTTP server is impaired; the maintenance listener and its default
configuration therefore belong to the implementation investigation.

### Maintenance status counters

The maintenance server's `GET /status` answers with `diagnostics`, built by
`packages/server/src/maintenance/diagnostics.ts` from counters its owners
already hold. Reading it opens no file, starts no scan and starts no worker.

| Field | Source |
|---|---|
| `caches.claudeTranscript`, `caches.codexEntries`, `caches.markdownAugments`, `caches.projectPaths` | Retained entries and bytes with cumulative hit, miss and eviction counts |
| `caches.highlightCache` | In-process Shiki results: `cacheSize`, `cacheBytes`, `maxBytes` |
| `caches.highlightWorker`, `caches.providerSqliteWorker` | Worker liveness, `pendingJobs`, `completedJobs`, and workers started, retired and failed |
| `caches.sessionIndex` | Session summary index: `requests`, `fastHits`, `incrementalRuns`, `fullScans`, `statCalls`, `parseCalls`, `avgDurationMs`, and dirty scopes |
| `caches.sessionCatalogWorkingSet` | Catalog rows held in memory against their row and byte budgets |
| `sessionCatalog` | Reconciliation, publication and reset counts, `lastWrite`, `legacyImport`, generation and `rowCount`. The reason for a reset is left out because it can quote a damaged row |
| `relay.responseSerialization`, `background.*` | Relay serialization, provider watchers (a failed one by error code), external-session tracking and live worktrees |

### The periodic resource sample

A query-time snapshot answers nothing about a server that has already stopped
answering, and nothing at all after it restarts. The first row above is
therefore also written to the server log once a minute as
`server_resource_sample`, from process start until shutdown, whatever the
ordinary HTTP server is doing. `YEP_RESOURCE_SAMPLE_SECONDS` changes the
period; `0` disables resource sampling (and omits default stall watching so
quiet or Android host profiles keep zero diagnostic timers unless
`YEP_STALL_PROFILE_MODE` explicitly opts into `lazy` or `always`).

Each line carries uptime, CPU share of one core since the previous line,
resident set size, V8 used/total heap against `heap_size_limit`, external and
array-buffer memory, and the maximum, 99th-percentile, and mean event-loop
delay since the previous line. It also times one `stat` of the data directory.
Reading the pair matters: a large event-loop delay can mean JavaScript work,
garbage collection, a synchronous native/I/O wait, or process descheduling;
it does not identify the blocker. A slow data-directory `stat` beside a
healthy delay means filesystem or libuv threadpool saturation, which is the
shape a network-mounted data directory produces.

Healthy samples log at `info`. `server_resource_sample` escalates to `warn`
whenever `loopDelayMaxMs >= 250`, V8 `heapUsed / heapLimit >= 0.85`, or
`dataDirStatMs >= 250`.

Resource sampling stays one process-wide interval that allocates nothing per session,
project, or client, so it can be left on permanently. The reported memory
figures are the ones *Address space is not heap* above distinguishes: resident
set size and heap are separate facts, and VIRT is deliberately absent because a
large stable reservation is not a pressure signal.

### Event-loop stall profiles

Stall watching and V8 CPU profiling are configured independently of
`YEP_RESOURCE_SAMPLE_SECONDS` through `YEP_STALL_PROFILE_MODE` (`lazy`,
`always`, or `off`; default `lazy`):

- **`lazy` (default):** runs only the lightweight event-loop delay watcher on
  a single unref'd 100 ms check interval (created outside request context).
  While **unarmed** (the healthy steady state), V8 `Profiler` is never started
  — eliminating idle profiler CPU and the ~100 ms synchronous 30 s
  `Profiler.stop`/`start` rotation pause. On Node, detecting a `>= 1 s` stall
  arms the in-process V8 CPU profiler (10 ms sampling) for a bounded 5-minute
  monotonic window or until a follow-up `>= 1 s` stall before expiry captures
  a `.cpuprofile`. One recording runs for the whole armed period, because
  `Profiler.start` walks every compiled function (0.2–0.3 s on a large heap,
  against about 0.01 s for a stop) and restarting it each window would itself
  stall the server. The saved file keeps only the samples of its last window,
  at most 30 s. Capture or expiry disarms profiling back to zero-overhead
  watch mode. Expiry takes precedence over capture once the monotonic
  deadline is reached.
- **`always`:** keeps the rolling 30 s in-process V8 CPU profiler active from
  startup on Node (sampled every 10 ms) for operators explicitly investigating
  a first-occurrence stall, accepting the idle profiler CPU and periodic 30 s
  rotation cost. If initial V8 profiler setup fails, lightweight stall
  warnings remain active.
- **`off`:** never starts V8 `Profiler`. Lightweight stall warnings
  (`server_event_loop_stall`) still emit whenever resource sampling is enabled.

Operational semantics:

- **First-stall trade-off:** in default `lazy` mode, V8 profiling arms after
  the first detected `>= 1 s` stall, so CPU stacks are captured starting from
  a subsequent stall within the armed window unless `YEP_STALL_PROFILE_MODE=always`
  is explicitly opted in.
- **Node vs. Bun differences:** Node supports in-process V8 `inspector` CPU
  profiles (with no inspector network listener opened) and uses an independent
  10 ms `monitorEventLoopDelay()` histogram (created outside request context,
  subtracting the 10 ms sampling interval, and reset only after consuming a
  stall or completing V8 profiler IPC so timer phase does not undercount or
  drop `>= 1 s` blocks). Bun does not implement Node's V8 CPU profiler contract
  and returns a process-wide singleton from `monitorEventLoopDelay()`, so Bun
  runs monotonic timer-lateness warnings without allocating a second histogram
  or starting V8 `Profiler` (preserving `server_resource_sample`'s histogram;
  this coarse check on Bun can undercount a stall by up to one 100 ms check
  interval). All cooldown, rotation, and arm-expiry timers use monotonic clocks,
  and delay incurred inside V8 `Profiler` IPC cannot rearm lazy profiling.
- **Moderate stalls (`250–999 ms`):** emit rate-limited `warn`
  `server_event_loop_stall` (`severity: "moderate"`) with stall duration and
  loop metrics without arming V8 profiling.
- **Stalls `>= 1 s`:** always emit a high-severity `warn`
  `server_event_loop_stall` (`severity: "high"`) with stall duration and loop
  metrics, and write a `.cpuprofile` whenever profiling is armed (`lazy`
  follow-up) or explicitly enabled (`always`, at most once per 30 s window).

Profiles occupy three rotating files under `{dataDir}/logs/stalls/`, each
capped at 8 MiB and written atomically via temp-file rename. They contain
sampled function names/source locations, timing, PID, Node version and CPU
totals, not transcript bodies or request arguments. The `server_stall_profile`
warning logs the slot filename (`event-loop-stall-{0,1,2}.cpuprofile`) and
affected interval without emitting raw filesystem paths; the file opens as a
standard `.cpuprofile` in developer tools. Healthy windows write nothing.
Capture/storage failures disable V8 profiling with a
`server_stall_recording_failed` warning carrying only a bounded error code
(never raw paths) while keeping lightweight stall warnings intact; oversized
profiles are skipped with a `server_stall_profile_too_large` warning. Shutdown
awaits profiler teardown, disables the resource-sample delay histogram, and
clears the timers.

This is diagnostic evidence, not a CPU-only diagnosis: synchronous I/O or
descheduling can produce delay with little CPU use, and native waits may not
resolve to a useful JavaScript frame. Profiles are saved after recovery, so
an unrecovered hang or termination before the next capture check can lose the
current window. A suspended event loop can also extend a profile window.

The 2026-09-14 direct-client loading incident recorded 22,599 ms maximum
event-loop delay, 7.8% process CPU over its resource interval, and a roughly
25-second log gap before a user restart. These locate a stall but do not
establish its cause; vocabulary scanning remains unproven. This recorder is
the next-occurrence diagnostic, not a claim that the stall is fixed.

## Performance events

Events should answer *what expensive work happened, for whom, for how long,
and with what outcome* without retaining transcript content. A common record
needs:

- timestamp, monotonic duration, owner-qualified event name, and outcome;
- a correlation identifier for overlapping work and coalesced callers;
- bounded numeric dimensions such as bytes read, entries visited, cache mode,
  heap before/after, and estimated bytes reclaimed; and
- optional stable project/session identifiers only when necessary for an
  authenticated operator to locate the workload.

Do not persist command lines, environment values, credentials, prompt or
transcript text, or arbitrary filesystem paths. Storage belongs in bounded
YA app data, never in a selected project or its Git metadata. Retention needs a
fixed byte/age budget and rotation so the recorder cannot become the next
resource problem. A small persisted tail is justified because a process-local
buffer disappears in the crash it is meant to explain.

### Slow-work and fallback warnings

These structured `warn` records are always on, so a slow live host explains
itself without a debug build. They go to the server log. No payload carries a
filesystem path, SQL, an error message or transcript text: an error is reduced
to `errorCode` and `errorName` by `boundedErrorMetadata`, a provider database
to a fixed name, and a route to its template. Session IDs are kept, to locate
the work; so is the project ID on `session_detail_slow`, which encodes the
project's directory and should be removed before sharing a log.

A condition that can repeat faster than anyone reads it is marked *throttled*:
one record per kind per minute, with `suppressed` counting those held back
(`logging/warning-throttle.ts`).

| Event | Emitted when | Beyond the duration |
|---|---|---|
| `session_detail_slow` | A detail request takes 250 ms | `timings` per phase, `readMode`, `augmentDiagnostics` |
| `session_list_slow` | An Inbox, session-list, project or v0 read takes 1 s, or fails unexpectedly | `route`, `path` template, `outcome`, `legacyFallback`, `syncMs`, `selectMs`, `hydrateMs` |
| `session_list_pending` | The same request is unanswered after 10 s | `legacyFallback` |
| `conversation_unavailable` | A v0 conversation read hits its 4 s acquisition deadline and answers `503` | `reason: "acquisition_timeout"`, `follow`, `anchored`, window size |
| `claude_full_read_fallback` | A windowed read, a [resume guard](provider-history-facts.md#claude-resume-guard) or a changed known transcript reads a file over 2 MiB whole. A resume guard whose bounded walk failed is reported at any size | `reason`, `fileSize`; for the guard, `consumer` and `errorCode` |
| `codex_full_read_fallback` | A windowed read reads a rollout over 2 MiB per requested compaction whole | `reason`, `fileSize`, `tailCompactions` |
| `antigravity_log_read_slow` | One log window takes 250 ms | `reason` (the requested window), `status`, `fileSize`, `bytesRead` |
| `antigravity_read_capacity_rejected` | A history read is refused because 8 are pending (throttled) | `pendingReads`, `limit` |
| `antigravity_summaries_truncated` | A bounded summary read left rows out (throttled) | `op`, `rowsRead`, `bound` (`seeds`, `depth`, `rows` or `scan_rows`), `limit` |
| `provider_sqlite_worker_slow` | A worker query takes 250 ms once started | `op`, `database`, `queuedMs`, `pendingJobs`, `ok` |
| `provider_sqlite_worker_failed` | A query fails (throttled), or the worker stalls, crashes or exits | `op`, `database`, `reason`, `errorCode` |
| `session_catalog_reconcile_slow`, `session_catalog_projection_slow` | A catalog reconciliation or project projection takes 250 ms | Scan and write counts |
| `session_catalog_refresh_failed`, `session_catalog_changes_fallback`, `session_catalog_reset`, `session_catalog_created_check_failed`, `session_catalog_legacy_cleanup_failed` | The catalog recovers from an error by retrying, reading every row, or rebuilding | `errorCode` |
| `session_query_checkpoint_slow`, `session_query_checkpoint_unreadable` | A list checkpoint step takes 250 ms, or its saved state cannot be parsed | `op` |

Reading them:

- **`readMode`** is what the reader returned: `indexed` (a Claude index
  selection), `compact-tail` (a Codex byte window), `log-window` (an
  Antigravity or Pi page) or `full-fallback` (no window). A request that asked
  for full history is also `full-fallback`; `fullHistory` tells them apart. Pi
  can read a file whole and still return a page of it.
- **`augmentDiagnostics`** counts Markdown cache hits, joins and misses.
  `unretainedReasons` divides `unretainedCount`, the misses that will render
  again on the next read: `inline_local_images`, `no_path_index`,
  `path_index_unavailable`, `unversioned_lookup`, `degraded_highlight`,
  `source_changed` or `over_budget`. It is `null` for a public share.
- **List phases** cover only the query's own turn. `durationMs` well above
  their sum means the request waited for other list reads. `hydrateMs` is
  everything after the last row selection, stats included.
  `legacyFallback: true` means a walk over provider history answered, which
  has no phases.
- **Full-read reasons.** Claude: `index_disabled`, `window_unavailable`,
  `source_replaced`, `source_truncated`, `source_rewritten`,
  `append_unverified`. Codex: `missing_summary_hint`, `stale_summary_hint`,
  `reference_backed`, `compressed`, `tail_window_unavailable`,
  `page_window_unavailable`, `catch_up_window_unavailable`. Several are
  [permitted](performance-contract.md); the warning makes their frequency
  visible. A Claude transcript counts as known when its saved index outlived a
  restart or eviction. The first index build of an unseen one, retained
  transcripts and explicit full-history requests do not warn.
- **`database`** is `antigravity-summaries`, `antigravity-conversation`,
  `codex-state`, `codex-thread-history`, `opencode-db` or `other`. A database
  file that does not exist is not a failure: that provider is not installed or
  has no history. `queuedMs` separates a slow query from one that waited
  behind it on the single worker.

Search should filter by time, owner, event name, outcome, minimum duration,
project/session identity when recorded, and free text over the bounded
structured fields. Query limits and pagination protect both server and client;
they must not impose arbitrary limits on unrelated product APIs.

### Retained-list and discovery warnings

These `warn` events mark work of 250 ms or more, and answers served from less
than the complete index. They carry counts, durations and bounded error codes,
never paths, session ids or error messages.

- `retained_query_slow`: one query on the shared retained index. `operation`
  names it. `queuedMs` is time behind earlier queries and does not count toward
  the threshold; `synchronizeMs` is the share spent bringing the index up to
  date, and `rebuilt` says whether that was a complete rebuild.
- `retained_query_fallback`: `project_cards_from_saved_creations` (card counts
  without the index), `lineage_withheld` (Inbox rows without creator lineage),
  or `dirty_mark_failed` (the next read rebuilds the index).
- `project_scanner_slow`: one project discovery, excluding `observeMs`, the time
  spent waiting for watcher startup. `handoverDiscards` counts the handover
  attempts (`handover` other than `none`) discarded because a change arrived
  while they ran, since a discovery was last accepted and including this one.
  Discarded discoveries that were not handovers are not counted. A rising count
  means a busy host is not completing a watcher handover.

## Bounded retention

**Decision (2026-10-07):** every process-lifetime collection whose key space
grows with sessions, projects, files, requests, or time declares one bound:

- a byte or entry LRU (`createLruMap`/`refreshLruMap`, retouched on hit);
- a TTL released on access and by the process-wide idle sweep;
- lifecycle deletion tied to the owning object;
- a fixed key space; or
- an accepted small per-entry cost whose growth is documented, such as one
  session ID per session seen since process start.

A plain `Map` or `Set` field on a long-lived service carries a comment naming
its bound. Semantic sets, where an entry's absence changes behavior, are not
caches: bound them by lifecycle or durable state, never by blind eviction.

`lib/processIdleSweep.ts` owns the only idle-release interval: one unref'd
60-second timer that runs while at least one owner holds releasable state.
Owners register a sweep while they hold such state and unregister when empty.
A Codex session retained by a running subagent joins it too, to find a lost
ending ([contract](provider-wait-and-background-work.md#recorded-work)).

Two retention hazards found by the 2026-10-07 heap-snapshot investigation
(tactical 149):

- **Request context captured by long-lived resources.** A native watch
  created while a request's `AsyncLocalStorage` store is active retains that
  context frame, and through closures the request's data, until the watch
  closes. About 100 directory watches created during message augmentation
  each pinned one request's augmented messages (1–185 MB each).
  `SharedDirectoryWatcher`, the highlight worker, and the idle-sweep
  interval are created through `lib/outsideRequestContext.ts`, an
  `AsyncLocalStorage.snapshot()` taken at module load. Create other
  long-lived async resources (intervals, sockets, workers) the same way.
- **Shiki WebAssembly memory.** Oniguruma WebAssembly memory grows and never
  shrinks, and a highlighter dropped without `dispose()` strands its scanners
  there (6–30 MB each); the per-stream augment generator created one per
  stream. All highlighting now runs in one recyclable worker
  (`highlighting/highlight-worker-host.ts`) that the host retires past
  192 MB of isolate external memory (`YEP_HIGHLIGHT_WORKER_MAX_MB`), 10,000
  jobs, or 5 idle minutes. Jobs queue on the main thread and the worker runs
  one at a time, so retirement follows the job that crossed the budget and
  only one worker is alive. Terminating the worker releases its whole
  isolate. A crash or a 30-second stall rejects only the running job, and
  the queue continues on a fresh worker; that fallback is plain output that
  the Markdown cache does not retain. An unknown language falls back to plain
  output for good. Worker stats appear under the maintenance diagnostics'
  `caches.highlightWorker`.

## Memory-pressure containment

V8 offers a queryable heap limit and current heap statistics, but YA should not
depend on a last-moment JavaScript callback at allocation failure. A single
process-wide monitor may sample heap headroom, resident set size, and external
memory. It must not create a timer per session, project, cache, or client.

Pressure handling uses watermarks and hysteresis:

1. Crossing a high watermark emits one transition event and starts eviction.
2. The coordinator asks registered rebuildable caches to reclaim enough
   estimated bytes to return below a lower watermark.
3. It does not repeat notifications or thrash entries while remaining within
   the same pressure state.
4. A critical watermark may use a more aggressive eligible set, but it still
   must not discard canonical provider state, pending writes, active protocol
   ownership, or the only copy of user data.

The exact watermarks require a controlled measurement. They must leave room
for one large in-flight parse and garbage collection rather than aiming at the
V8 hard limit.

## Cache registration and eviction order

An evictable cache registers one small descriptor with the process-wide
coordinator:

- owner and scope (global, project, session, or file);
- estimated retained bytes and entry count;
- last access or most recent project view;
- rebuild-cost class and whether rebuilding is currently in flight;
- protected current work, if any; and
- a bounded eviction operation that reports estimated and observed reclaim.

Evict the cheapest state to rebuild first. Within the same rebuild-cost class,
prefer the least recently viewed project and least recently used entries.
Active-session state should lose to cold project state only at the critical
watermark. A cache without a defensible byte estimate or safe eviction
contract does not silently register as evictable.

The 2026-08-05 audit supplies the initial registry backlog:

| Owner | Current risk | Required pressure contract |
|---|---|---|
| App session readers | 500-entry LRU with hit retouch since 2026-10-07; individual Codex readers retain mapping/file caches. Codex detail updates added per-session in-flight ownership, bounded plain-file reads, and invalidation-fenced publication on 2026-08-24, then append-aware normalized projection reuse on 2026-08-28 | Byte/rebuild-cost bound and access retouch; close and release cold project readers without interrupting active owners |
| Codex parsed transcripts | Bounded 2026-10-07 (`codex-entry-cache-budget.ts`): every reader's detail entry cache is admitted to one process-wide source-byte LRU (default 256 MB, `YEP_CODEX_PARSE_CACHE_MB`), charged decoded JSONL bytes (zstd rollouts and lineage segments included, since 2026-10-21), with retouch on hit and growth re-admission; a file over the whole budget is served uncached | Register with a future pressure coordinator as rebuildable; entries plus WeakMap-linked normalized copies release together |
| Claude parsed transcripts | Added 2026-08-07 (`claude-transcript-cache.ts`): process-wide, source-byte LRU (default 192 MB, `YEP_CLAUDE_PARSE_CACHE_MB`), in-flight coalescing, incremental append parsing; a file over the whole budget is never retained | Register with a future pressure coordinator as rebuildable; entries plus WeakMap-linked normalized copies release together |
| Pi parsed transcripts | Resolved 2026-08-07: one current version per file, 64-file LRU with access retouch | One current version per canonical file plus byte-bounded LRU |
| Session summary index | Cold loads now share one mutable scope and validation cannot erase a newer dirty revision; 10,000 scopes bounded by an LRU with hit retouch whose eviction also drops the scope's validation times, persisted-scope flag, and (when clean) dirty revision (2026-10-07) | Cap live bytes; release disk-rebuildable cold scopes |
| Codex shared session scans | Resolved 2026-10-07: per sessions directory, only the unfiltered scan, the latest settled cutoff, and in-flight scans are retained | Entry/byte LRU if many sessions directories appear |
| Session discovery shards | Scanner, reader, and watcher paths now share one process owner per root and one cold load per shard; each loaded shard still stays in memory for that owner's lifetime | Release cold root indexes and byte/LRU-release clean shards; retain dirty/saving shards until durable |
| Project path indexes | Resolved 2026-08-05: demand hydration, refcounted project claims, and 4 MiB per-project / 32 MiB process byte LRU (`project-path-links.md`) | Sparse demand hydration plus project byte/LRU release |
| Glossary service | 512 parsed files, 128 graphs, and unbounded observed-path maps | Project/byte release; lower priority at typical sub-1,000-entry closure |
| Git author palettes | Every touched project's author map remains process-global | Byte/LRU-release cold projects; reload durable app-data state on demand |
| Review project stores | Clean stores past 8 MiB retained or 10 idle minutes are released and reload on demand (`maxRetainedStoreBytes`, `maxRetainedStoreAgeMs`) | Register with the pressure coordinator |
| External-session tracker | Process-lifetime `createdSessions` and state maps (about 0.5–2 KB per external session seen); **Decision (deferred 2026-10-07):** documented growth, reset on restart | Delete on session removal or archive, never blind eviction |
| Shiki highlighting | Resolved 2026-10-07: one recyclable worker retired by isolate external memory, job count, or idle time (see Bounded retention) | Main-thread highlight cache stays byte-bounded (32 MB) |
| Project file completion inventories | 128 MiB / 1M paths per project plus a 256 MiB process-wide byte LRU; one-week unused expiry also runs from the idle sweep (2026-10-07, `project-path-links.md`) | Register with the pressure coordinator |
| Git untracked snapshots | 16-project LRU of idle states since 2026-10-07; evicted projects reload the persisted snapshot | Byte bound if snapshots near the 50,000-path cap are common |
| Linked-site walks, vocabulary session tops | 64-walk and 256-session LRUs since 2026-10-07 | — |
| Transient tool-result media | 64 MB byte bound plus 30-minute TTL, pruned on insert, read, and the idle sweep since 2026-10-07 | — |

Shedding order begins with inactive glossary/path/query state and cold provider
readers, continues to parsed detail arrays for inactive sessions and then
disk-backed summary scopes, and touches active-session rebuildable detail only
at the critical watermark. Never evict the current parse, pending writes,
active protocol ownership, or canonical share/session state.

Eviction is containment. Identical snapshot reads must still share one
in-flight parse; growing transcripts need incremental or otherwise bounded
read work; abandoned generations must become collectible. Pressure events
should make those defects visible instead of normalizing continual eviction.

For the Codex detail entry cache, cache-miss ownership is now process-local to
each reader and session. Equivalent overlapping detail requests share the
physical append read, waiters recheck the accepted byte boundary, and cache
invalidation prevents an older completion from repopulating retained entries.
Strict file growth keeps the same normalization identity, so the normalized
message projection converts only appended entries while carrying forward
user-turn and tool-lifecycle state. Stateful prior tool rows are copy-on-write,
and compaction or a non-append source change rebuilds the projection. This
removes whole-transcript normalization from routine incremental refreshes
without making an earlier response projection mutable.
Retention is bounded separately by the shared Codex parsed-transcript budget.
Before it, a full-history sweep of 564 sessions (an agent-sessions audit)
left one reader holding 165 parsed Codex sessions, 1.16 GB of source JSONL, as
about 2.4 GB of live heap until the process restarted. Eviction calls the
owning reader, which drops its map entry so the parsed entries and their
normalized projection become collectable together. A read whose entry the
budget declined or evicted still returns that read's snapshot, and a stale
entry evicted during its own re-parse does not void the replacement; only
invalidation or a concurrent replacement does. After the bound, the same sweep
retained 256 MB of Codex source as about 270 MB of live heap, and repeated
sweeps stayed flat. Roughly 700 MB of post-sweep heap outside this cache
remains unattributed.
The budget first charged each entry its file size. Once most rollouts were
zstd-compressed (2–8x), that understated retention: on 2026-10-19 and
2026-10-21 two back-to-back audit sweeps aborted the dev server on the
4.2 GB heap limit, and one 740-session sweep left 3.04 GB live after forced
GC (2.77 GB with only the Codex cache enabled). Entries are now charged the
decoded bytes they were parsed from, including inherited lineage segments;
the same sweep then left about 956 MB live, flat across a second sweep. This owner does not resolve the reader FIFO in the
table above or the distinct read-only summary/projection coordination tracked
by tacticals 038 and 056.

The 2026-08-24 mutable-store slice also gave Codex discovery shards one shared
process owner, made summary-index dirty acknowledgement revision-aware, and fenced
project-snapshot publication against invalidation. These are correctness owners, not memory-pressure
limits; their remaining retention work stays in the table above. The durable
contract and deterministic test requirements live in
[`server-cache-publication.md`](server-cache-publication.md).

## Cache-event distinctions

The existing Cache Billing feature observes provider prompt-cache accounting.
It is not a detector for YA's transcript, session-detail, summary-index, or
projection caches. The 2026-08-04 logs contain profuse Codex entry-cache misses
even though the operator reports that Cache Billing has effectively never
surfaced an outcome.

That report was confirmed on 2026-08-17 and traced to two shape mismatches in
`extractCacheMissBillingObservation`, which rejected every real Claude and
Codex message before classification. The setting had in fact been enabled on
that host, with an aggressive 500-token threshold, and still recorded nothing.
Both mismatches and the expected-cost contract behind the classifier were
fixed the same day; the contract now lives in
[`cache-miss-accounting.md`](cache-miss-accounting.md).

The stage counters proposed below remain unbuilt, and would have named that
defect in one session instead of by code reading.

A prompt-cache investigation needs stage counters rather than only final
hit/miss records: usage-bearing provider message observed, expected-warm state
entered, provider usage fields absent, threshold left the observation
unclassified, and final record emitted. This distinguishes an eligibility or
normalization gap from a genuine provider cache miss.

## Proposed operator surface and compatibility boundary

An advanced YA panel may show the current server-metrics snapshot and a
searchable performance-event table. It should re-query on demand and may
subscribe to new events while open; it must not keep a sampling loop alive
solely because a client once visited it. Public shares cannot access it.

This would be an optional client/server feature. The inspected stable releases
`0.7.0` and `0.6.2` have no performance routes or capability metadata for
them. A future implementation should advertise a new transitional
`server-performance-events` capability before a client calls proposed
`GET /api/performance/summary` or `GET /api/performance/events`. Without the
capability, the client hides the panel and sends no unsupported request.
Existing capability meanings and the remote-compatibility level remain
unchanged. Route names, capability name, client visibility, and retention
defaults remain proposals pending maintainer approval.

## Implementation acceptance

Before this draft becomes a shipped contract, demonstrate:

- a controlled duplicate server on disposable app data can reproduce and then
  eliminate identical overlapping transcript parses;
- server-metrics reads remain bounded and do not recursively discover state;
- performance-event retention survives a server restart within its byte/age
  budget and exposes no transcript or credential content;
- synthetic pressure evicts only registered rebuildable state in documented
  order, settles below the low watermark, and does not oscillate;
- a fresh session route remains responsive while boot Inbox shards reconcile,
  and reading Inbox never starts a second global scan; and
- an older capable/uncapable server receives no unsupported client request.
