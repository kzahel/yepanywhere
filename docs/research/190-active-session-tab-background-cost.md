# What an open active session cost, November 2026

Status: historical measurements. This was the working record in
`gaps/active-session-tab-background-cost.md` until 2026-12-27. Its CPU-ms
targets are superseded by the
[performance contract](../../topics/performance-contract.md#disposition-of-plan-190-targets),
and many of the costs it calls open have since been fixed. What is still open
is in [the gap](../../gaps/active-session-tab-background-cost.md). Text below
is unchanged apart from links and retired script names, so "now", "next" and
"remains open" mean the date of each section.

The [normal-unloading follow-up](190-rolling-transcript-window.md)
now measures actual focused-watch/catch-up/coordinator ingestion with default
initial history and automatic unloads enabled. Two store-prefix unloads occur
while the page stays open, including the minute-age guard; 1,000/10,000-turn
backing controls finish with the same 242-message recent window. Reply visibility
p95 is 39.3/39.5 ms; all 1,292 typed prefixes survive the later unload, with
13.2 ms maximum acknowledgement. CPU remains 58–59 ms/update, without a proven
CPU improvement over the paired retention-off control. Prioritize normal-window
streaming/tool-completion qualification before expanded-history delay; backend,
whole-browser memory and full acceptance remain open.

The [isolated frontend calibration](190-frontend-renderer-calibration.md)
now separates real store/renderer/composer responsiveness from provider/backend
and aggregate browser CPU costs. Completed-turn appends compare transcript-only
and full-page views at three history sizes; exact native key prefixes, frame
gaps, long tasks and visible markers have independent observations and a stall
negative control. This is measurement infrastructure. Production optimization,
streaming/burst/scroll controls and end-to-end qualification remain open.
Final normal runs observe all 216 appends / 1,292 exact key prefixes (max 19.6 ms),
frame p95 10.3 ms / max 29.3 ms and no 50 ms long tasks. The 1,000-turn full-page
first append can still take 271.6–278.1 ms to become visible; trace that scheduling
boundary before interpreting aggregate browser CPU as a frame problem.

Original finding, 2026-11-10: a browser tab showing a session whose transcript is being written costs the
server about 15–19% of one core and the tab itself 5–12%, for as long as the
session runs (measured with the inspector and a 1 ms CPU profiler attached,
which add a little). Every transcript write publishes a catalog generation,
and each generation makes the tab refetch six whole-catalog lists and the
session detail, which rereads the whole transcript. The fixes made on
2026-11-10 (a draft-index request storm, shared list walks, per-row lookups
after each publication) are in that day's commit; this file lists what
remains.

[Plan 190](../tactical/190-active-session-cost-at-scale.md) sets the
target state for this at 50,000 sessions and a 200-compaction session, and
orders the work below into steps.

Priority update, 2026-11-10: the maintainer selected architecture-led stages
in plan 190, focusing first on the SQL-owned catalog and bounded session
working set. The [source audit](190-cold-session-ownership.md)
connects list/Inbox queries, metadata retention, changed-file publication and
secondary projections. Isolated diagnostics now find project-scoped Codex
reader maps are the dominant tested cold owner: 200 readers each mirror all
25,000 Codex sessions in two maps; their destructive release freed 502.6 MiB
at 50,000 mixed sessions, versus 91.2 MiB for catalog release. Shared
root-scope discovery ownership is implemented first: project readers now
share one root locator index. Functioning-server before/after memory evidence
and review are recorded in the research outcome. This removes the measured
project × session multiplier; the catalog, Inbox/list and transcript costs
below remain open, and no full active-tab target is closed. A second slice now
replaces retained list/Inbox projection walks with a shared SQL query owner;
[query evidence](190-sql-collection-queries.md) records warm
query gains and the remaining first-build/legacy costs. Polling and catalog
publication still occur; client deltas remain separate work. Canonical seen
state and metadata are now SQL-owned with bounded residency;
[cold-state evidence](190-cold-state-sql.md) records this third
slice. The derived list projection still rebuilds after restart.

## Server survey at 10,000 sessions — 2026-11-13

A survey of `68cc52815` with `scripts/perf-repro/active-session.mjs` at
10,000 idle sessions (200 projects, one 200-compaction session, one tab),
looking for costs the earlier slices missed. One repetition per figure unless
stated; the host was shared with other work.

| Measure | Target | Claude | Codex |
|---|---:|---:|---:|
| Server main CPU per write | ≤ 5 ms | 57.8 | 57.0 |
| Server process CPU per write | ≤ 15 ms | 72.3 | 95.6 |
| Tab work per write | ≤ 5 ms | 35.9 | 38.0 |
| Write to visible, p95 | ≤ 250 ms | 46 | 38 |
| Event-loop delay, p99 | ≤ 50 ms | 11 | 10.1 |
| Idle RSS | ≤ 300 MiB | 491 | 514 |
| Cold open to first paint | ≤ 300 ms | 1,112 | 1,031 |
| Restart to usable lists | ≤ 1,000 ms | 896 | 1,236 |

These match the 50,000-session figures: the cost still does not come from
the population.

**CPU per write is not a stable unit on this host.** The same build measured
50.1, 57.8, 69.6 and 79.2 ms of main-thread CPU per write for Claude in four
runs, and 32.5 ms in a run that overlapped a CPU-heavy job. Busier hosts
gave lower figures, which fits core and frequency selection rather than
work done. Compare builds only interleaved and repeated, and prefer counts
where a change can be counted.

**Where the server's time goes** (1 ms profile, Claude, per write): reading
the appended transcript is 2.4 ms. The list pipeline is most of the rest:
`RetainedSessionQuery.synchronize` 12.3 ms, page building 8.1 ms, collection
refresh and diffing 4.5 ms, catalog commit 2 ms, with 19 ms of the total
inside SQLite.

**Changed here** (no protocol or behavior change):

- `synchronize` opened a write transaction to refresh zero projects and
  reread and decoded the whole project table on every list read. Both now
  happen only when a project's source changed.
- Every list read deleted from the empty `dirty` temp table, a write
  transaction on the temp store each time.
- List totals summed one row per project, provider and executor in
  JavaScript on every page; they are grouped in SQL.
- Each live session's row was deleted and reinserted on every list read
  even when its projection was identical, firing the count, option and
  durable-mirror triggers. A new test saw 22 row changes for two reads with
  one live session; there are now none. The scenario has no YA-owned
  session, so its numbers do not show this one.
- In the tab, `MessageAge` built an `Intl` formatter per row per render
  (about 20 µs each); formatters are reused for a minute.

Counted on the server over 50 writes: write transactions fall from 12.0 to
5.0 per write and statements run from 257 to 243. End-to-end CPU does not
move outside the noise above: main-thread CPU per write was 69.6 and 79.2
before, 72.3 and 74.8 after (Claude), 91.7 and 90.8 (Codex). Treat these as
removed work, not as a measured speedup.

**Found, not changed:**

- **About 190 statement prepares per write**, nearly one per statement run.
  `SessionCollectionSql` caches 8 statements and one refresh cycle uses 24
  distinct ones, so 47 of 52 uses prepared again; the checkpoint and catalog
  stores prepare and finalize per call (the 47 of 52 is from an Inbox read
  and two list reads in a test). A cache of 16 already exceeds the
  64-statement test ceiling on the shared connection, so raising it needs
  the maintainer decision
  [required SQLite](../../topics/required-sqlite.md#runtime-portable-sqlite)
  reserves. Native `prepare` was 3.25 ms per write in the profile.
- **The discovery database commits in rollback-journal mode with full
  sync**, several times per write. An experiment build with
  `journal_mode = WAL` and `synchronous = NORMAL`, interleaved with the two
  above, measured 69.2 and 68.7 ms (Claude) and 85.2 ms (Codex) main-thread
  CPU per write, about 6% under the build it was derived from, with
  event-loop p99 12.7 to 12.9 ms against 13.5 to 16.4 ms. Three pairs on
  macOS, where `fsync` is cheap; a Linux host should gain more. The journal
  mode is a recorded decision in the same topic and durability of manual
  titles and issue decisions is the trade, so this is a proposal.
- **Resolved 2026-12-18.** The stall recorder's idle CPU and 30 s rotation
  stall are resolved by lazy
  [event-loop stall profiles](../../topics/server-performance-observability.md#event-loop-stall-profiles)
  (`YEP_STALL_PROFILE_MODE=lazy`, closed `gaps/stall-recorder-idle-cost-and-rotation-stall.md`).
- **Resolved 2026-11-26.** The open session uses the project row already
  supplied to its picker. The [cross-project streaming comparison](#codex-project-detail-during-streaming--2026-11-26)
  verifies activity, renames and zero duplicate detail GETs. The original
  survey observed 120 detail GETs across 120 Codex appends.
- **Project names are recomputed for every project on every list read**
  (about 2.3 ms per write) because nothing signals that a chosen name
  changed. A revision counter on `ProjectMetadataService` would let the
  query owner skip it; the wiring lands in `app.ts`, which is at its line
  budget.
- **Codex question previews** rescan the rollout tail per write (2.6 ms):
  [plan 192](../tactical/192-transcript-indexer.md), step 3.
- **Codex spends about 38 ms per write off the main thread** and 6 ms in
  garbage collection; Claude spends 14 ms and 2 ms. Not attributed.
- **In the tab**, `getBoundingClientRect` forces layout for 2.4 ms per
  write from several callers, one of them `measurePromptBlockSize`; the rest
  of the 36 to 38 ms is React reconciliation, as before.

## Project card counts with saved creations — 2026-11-26

The synthetic survey above omitted YA-owned creations. A production project
card request with any saved creation used to read the entire published native
catalog, resolve its identities, fetch metadata once per native row, and read
the creation list twice. Both the retained project list and individual project
route did this on every refresh. The retained Inbox query itself was bounded.

Project cards now consume grouped membership from the retained SQL query.
An isolated comparison used the repository's Codex rollout generator, ten
projects with one saved creation each, and fresh temporary profiles for each
population. After discovery and Inbox warmed, each run interleaved ten
retained project-list reads with twenty single-project reads. Every response
was checked against the fixture's expected project and provider counts.

| Generated rollouts | Count per project | Catalog rows fetched before | Catalog rows fetched after |
|---:|---:|---:|---:|
| 50 | 6 | 1,500 | 0 |
| 500 | 51 | 15,000 | 0 |
| 2,000 | 201 | 60,000 | 0 |
| 8,370 | 838 | unmeasured | 0 |

Each baseline run enumerated saved creations 60 times. All four updated
runs made zero request-scoped creation enumerations and zero session metadata
lookups. Additional runs at 0, 3, and 17 rollouts verified saved-only
projects, the empty catalog's home card, and uneven distribution, with the
same zero work counts. In one run the 0- and 3-rollout profiles still took
25 ms and 15 ms at p95. When a detail lookup misses the scanner's project
snapshot, `getOrCreateProject` probes the directory and provider scanners.
The time attributable to those probes has not been measured separately.
The route and query regressions cover saved/bound/native overlap,
moves, deletion, checkpoint restore and unrelated history growth.
Unknown-file discovery remains a separate consumer. These work counts cover
warm project requests. The scenario was run from the repository root with the
desired rollout populations, by a script retired on 2026-12-27
(`git show c4306ffd8:scripts/perf-repro/project-card-counts.mjs`):

```sh
node scripts/run-with-safe-home.js --temporary-home tsx --conditions=source scripts/perf-repro/project-card-counts.mjs 50 500 2000 8370
```

The runner checks both project routes, reports request-scoped work and timings,
and removes its temporary profile and provider history after each run.


## Session header issue reads during Inbox navigation — 2026-11-26

Each cell used a new profile with ten Claude sessions and a separate project
of generated Codex rollouts. Chromium clicked each session in Inbox, checked
its latest answer in the viewport, returned to Inbox and let the last header
recheck for 18 seconds. With Issues enabled each header had to show the
newly discovered reference from its own transcript. The image fixture added
four inline PNGs (1,163,340 decoded bytes) after a short first record.

| Unrelated rollouts | Issues | Content | Browser API requests | Badge requests | Catalog rows for badge | First open ms | Median of ten opens ms |
|---:|---|---|---:|---:|---:|---:|---:|
| 50 | on | text | 244 | 23 | 13 | 848 | 320.5 |
| 50 | on | images | 245 | 23 | 13 | 1,327 | 323 |
| 50 | off | text | 184 | 0 | 0 | 1,327 | 314 |
| 50 | off | images | 181 | 0 | 0 | 818 | 318.5 |
| 8,370 | on | text | 251 | 23 | 13 | 1,335 | 317.5 |
| 8,370 | on | images | 251 | 23 | 13 | 1,328 | 322 |
| 8,370 | off | text | 186 | 0 | 0 | 3,358 | 321.5 |
| 8,370 | off | images | 192 | 0 | 0 | 2,837 | 314 |

Every enabled run made ten key-ordered requests and thirteen mention-ordered
requests. Each mention-ordered request fetched the one matching catalog row.
There were zero request-scoped full reads. The prior handler projected every
row for each mention-ordered request. All 80 opens displayed the latest
answer. Times include browser-driver action and viewport checks on shared
macOS hardware; the slower first opens occurred even with Issues disabled.
Total API requests include the whole browser, including activity during
indexing and dwell. Only badge work is attributed to the badge.

The isolated runner (`git show c4306ffd8:scripts/perf-repro/issue-navigation.mjs`) documents
the build and invocation. It places a short cwd-bearing record first because
discovery could not then read a cwd from an image-heavy first record.

## Codex project detail during streaming — 2026-11-26

An isolated browser opened a Codex session in one project from Inbox, went
back to Inbox, switched to another project and typed while twelve native
appends arrived at 1.05-second intervals. The old and updated client bundles
used the same source server and fresh profiles.

| Browser requests | Previous client | Updated client |
|---|---:|---:|
| Detail GETs on the cross-project open | 1 | 0 |
| Detail GETs during twelve appends | 8 | 0 |
| Project list GETs during twelve appends | 8 | 5 |

The localhost list still refreshes on activity events. Its debounce and
watcher timing affect counts. A deterministic two-subscriber check verifies
one shared list request per refresh and zero extra detail requests while the
list covers the selected project. Both browser runs rendered the final native
message and a project rename. The updated browser observed six distinct
activity times, retained focus and all 26 typed prefixes, with a 16.8 ms
maximum keydown-to-second-animation-frame interval. A second pair using the
navigation assertions saw five list GETs on each build and five versus zero
detail GETs during streaming. It again saw one versus zero on navigation.
All 26 updated-client prefixes passed, peaking at 13.6 ms.

The session falls back to project detail for an absent row, incomplete
membership or a failed list fetch, including failure observed by another
subscriber. Reconnect uses the existing collection or detail owner. Warm
navigation covered by the list skips the direct route's speculative Git
author-palette warm-up. The first blame request loads the palette on demand.
Browser reproduction: `git show c4306ffd8:scripts/perf-repro/codex-project-detail.mjs`.

## Mixed-provider Inbox navigation — 2026-11-27

The [mixed-profile audit](190-mixed-provider-navigation-audit.md) reproduces a complete access-catalog rebuild for the next session draft after each unrelated Codex append. The access resolver now reads one native row after each of the three unrelated appends in the same 8,380-row browser case, down from 8,380 each. The audit also measures the empty review Inbox, symlink-dependent Codex header reads, retained recents and sandbox metadata hydration, with stable-generation and physical-path controls.

## Transcript fact follow-up — 2026-11-12

The [transcript outcome](190-transcript-fact-reuse.md) narrows
the earlier compiler hypothesis: sampled compiler work is about 5.55 ms/append
for Claude and 0.37 ms for Codex. The canonical web adapter now reuses intrinsic
tool-result decoding and lazy output facts across immutable snapshots and its
activity/display projections. Weak keys hold no row windows or history; pairing,
status, ordering and folds still rebuild from the complete current window,
preserving fresh-rebuild parity through rewind, compaction and replacement.

Active browser work falls 56.9→51.7 ms/append for Claude (9.1%), while Codex
59.2→58.7 is effectively unchanged; typing is 66.6→64.8 / 68.8→67.7. These are
single pairs, not statistical qualification. All 312 exact keys pass 100 ms and
all 716 sampled markers arrive. After visible p95 is 41–47 ms, with compaction
maxima 324/319 ms. Server and wire are held fixed; their targets remain open.
A separate final Claude profile cuts compiler work 5.56→0.62 ms/append
(88.9%); sampled React/app work barely changes. The 5 ms browser target remains
far away. Most common cost is React/app-shell/
store/layout; the next proposal is to attribute repeated notifications/commits
and narrow the existing shared publication/subscription boundary, preserving
server-authoritative membership and freshness/recovery fences. This is partial
step 6, not complete incremental rendering.

## Collection display follow-up — 2026-11-12

The [display outcome](190-collection-display-publication.md)
keeps every raw query revision/freshness fence while suppressing ordinary
bookkeeping publications that do not affect the selected display. Sidebar and
Inbox explicitly select initial-loading/error status; raw consumers preserve
background-refresh notifications. Consumer requirements share one conservative
union, with replacement on changes. No server protocol or session cache is added.

Active browser CPU falls 62.9→57.1 ms/append for Claude and 63.6→58.7 for Codex
(9.2% / 7.7%, one pair each), typing 73.2→65.8 / 72.2→67.5. All 312 keys pass
100 ms and all 716 sampled markers arrive. After visible p95 is 41–59 ms, with
compaction maxima 322/324 ms. Server/wire behavior is unchanged. A separate
30-append Claude diagnostic reduces message-list commit effects 202→172, while
transcript preprocessing remains once per append. “Catalog-only” frames include
refresh status, not merely a counter: the rejected counter-only trial did not
produce useful gains. The original 5 ms browser target and full acceptance stay
open. Next: attribute remaining shared transcript projection/preprocessing and
choose a bounded incremental slice with full-rebuild parity.

## Bounded navigation follow-up — 2026-11-12

The [navigation outcome](190-bounded-navigation-projection.md)
implements indexed known-ID selection, batched child enrichment, grouped queue
counts and capability-gated metadata field changes. On a fresh exact-current
baseline, Claude active process CPU drops 89.6→79.1 ms/append (two samples/build),
Codex 138.3→129.0 (one pair). Collection traffic drops about 97%, to 3.43/4.23 KiB
per append. Separate Claude diagnostics reduce SQL calls 651→257 and child
reads 404→12 per append; no per-session result cache is added.

Browser work does not improve: observed means are 55.9→58.6 / 59.1→61.7 ms.
Eight query frames still arrive per append; six carry catalog-only metadata
(including refresh status, clarified in the display follow-up above).
Both diagnostic builds record 202 message-list commit effects per 30 appends.
The subsequent display follow-up above implements this shared publication
boundary. The server remains authoritative for filters,
order and membership. Input and p95 visible/loop checks pass; CPU/render/full
wire acceptance and idle/restart/cold/memory/additional-tab targets stay open.
The statement ceiling remains unchanged; lazy relationship reads avoid unused
allocation and pass the existing native-publication integration.

## Current measurement checkpoint — 2026-11-12

[Current-cost regroup](190-current-cost-regroup.md) measures
`288b67493` with full fixtures, controls and separate attribution. Canonical-root
active CPU remains 87.4/135.5 ms/write and browser work 57.3/57.2 for Claude/Codex.
The old `/tmp` fixture's extra empty detail read comes from path-alias mismatch
against `/private/tmp`; canonical-root traces already suppress it. A portable
file-fact identity fix and fixture control remain appropriate, but two reads
are not universal behavior.

The shared navigation boundary has concrete remaining work: sparse queued-ID
selection chooses a timeline scan, selected-row child relationships still use
per-parent SQL, project-list queue counts repeat the same list/reconciliation,
and catalog-token changes resend unchanged project dictionaries (about 96% of
collection bytes). Profiles also identify closed navigation consumers and
transcript projection work. The recommendation is one bounded SQL projection
slice first, followed by display/freshness separation; no new optimization is
implemented or full target certified. The linked report owns current numbers,
Node/Bun access-plan probes, qualifications and proposed order.

## Previous combined checkpoint — 2026-11-11

[Combined qualification](190-combined-scale-qualification.md)
now records the full 50,000-session/200-compaction fixture on `be7b474c3`,
plus controls and separate profiles. The older figures below are historical.
List reload GETs are now zero; live collection streams still carry about
99–100 KiB/write and session detail is fetched 1.97 times/write. Main CPU is
127.7/169.7 ms/write and process CPU 298.4/351.5 for Claude/Codex, far above
5/15 ms targets. Browser task work is 65.8/68.1 ms/write. Loop p99, warm list
medians and sequential typing pass their observed ceilings.

Claude/Codex project discovery and point lookups now share source-owned compact
SQL facts. Ordinary known-file modifications update only affected project
activity; indexed points no longer regroup the native population or serialize
the code-name registry. The [project outcome](190-project-discovery-facts.md)
records native parity, watcher/registration freshness, scale measurements and
remaining structural/ambiguous discovery. This does not close all-write flatness.
Collection metadata replacement, duplicate detail requests and transcript
rendering remain broad shared consumers. A separate
Codex preview defect parsed roughly 495 MB on cold open; the preview now uses
a bounded tail read ([provider history step 1](../../topics/provider-history-facts.md#delivery-order)). Quiet-host,
restart, memory attribution and full acceptance remain open.

## How it was measured

`scripts/perf-repro/active-session.mjs` builds an isolated world, starts a
passive production server on it with the inspector, opens headless Chromium
on the session and appends to the transcript at a provider-like pace. It
records process and per-thread CPU, a main-thread CPU profile, every API
request the tab made and its WebSocket frames (header comment for usage).

- **Clone world:** copy-on-write clones of the maintainer's Claude and Codex
  stores (7,500 catalog rows) and profile; this session's own 30 MB
  transcript held back 15% and replayed at its recorded pace (85 writes in
  three minutes).
- **Synthetic world:** plan 190's scenario (the default): 50,000 idle
  sessions, half Claude and half Codex, and one 200-compaction session of
  about 470 MB written once a second, run as each provider. At that scale
  both providers saturate the server; the measured baseline is in the
  plan's "Where it stands". The figures below are from smaller worlds (3,000
  short Claude sessions and a 12,000-row session) unless stated.

## What it spends, largest first

1. **Claude ordinary reads/writes are SQL-owned; first construction and exceptional work remain.**
   Bounded windows and ordinary appends, including the first write after restart,
   use SQL facts without retaining the historical source graph. Native bytes
   remain authoritative, and the original selector/converter/task reducer preserve
   global IDs, turns, task state, rewinds and harness evidence.
   [SQL writer evidence](190-claude-sql-writer.md) follows the
   earlier [warm index](190-claude-source-index.md) and
   [durable cold windows](190-claude-durable-index.md).
   Unseen-source construction, old-checkpoint writer bootstrap, branch/open-rewind
   fallback, ambiguous/historical queue delivery and complete/oversized catch-up
   can still revisit history. Semantic task state can grow with tasks, with an
   8,388,608-character SQL read cap. Full cold-open/memory qualification remains open. Codex's
   former whole-rollout updates in Claude-default projects were fixed by
   resolved-provider dispatch; [shared ingestion evidence](190-transcript-ingestion.md)
   records that earlier slice. No full active-tab target is closed here.
2. **Bounded views have authoritative SQL ownership.** The sidebar now favors
   cheap SQL-backed reads of its recent/starred/categorized windows. A single
   aggregate GET is implemented, but browser cutover is deferred after a CPU
   regression; current transport remains, and pointer/focus holds are removed;
   [sidebar evidence](190-sidebar-snapshot.md) records this slice.
   Inbox and other session feeds retain the source-owned capability-gated stream,
   carrying changed rows and exact membership/count updates.
   Real browser coverage proves native Inbox changes and zero list/Inbox GETs
   during sequential typing on Node and Bun. [Evidence](190-collection-query-updates.md)
   records that first slice. Bounded `/api/projects` and `/api/project-queue`
   now share the same update owner under a separate capability, including live
   queue deadlines; [project extension evidence](190-project-collection-updates.md)
   records that follow-up. Complete search and oversized collections keep
   existing reads. Native project aggregation and full combined scenario
   qualification remain open.
3. **Known changed-file publication is now scoped.** The former complete
   generation walk and retained native catalog mirror are removed. Unknown
   new-file membership, complete consumers and project SQL aggregation still
   have population work ([remaining catalog costs](../../gaps/session-catalog-rewrites-whole-generation-per-change.md)).
4. **Other threads take a third or more of the server's CPU** (12–14 s per
   three minutes of 27–41 s in total, unchanged by those fixes),
   probably V8's garbage-collection and compiler helpers (not attributed
   yet): the walks and the whole-transcript rebuilds above allocate per write.
5. **The tab itself** spends 5% of a core (clone world) to 12% (synthetic) in
   React rendering on each write.
6. **Opening a long session** takes 0.8–1.5 s, nearly all waiting on the
   Markdown/highlight worker (`augmentMs`); the main thread is idle meanwhile.

7. **A quiet server still profiles itself.** The stall recorder
   (`logging/stall-recording.ts`) runs a 10 ms CPU profiler and stops and
   restarts it every 30 s: about 240 ms of main thread and a 220–235 ms
   event-loop delay per rotation; with the resource sampler off an idle
   server's CPU fell by two thirds (plan 190 step 8).
8. **Without Codex's thread index, every Codex rollout is statted every five
   seconds.** 25,000 rollouts take 120–150 ms per pass, under the backoff's
   slow threshold, so it never backs off: 8% of a core idle (plan 190
   step 8).
9. **A restart with nothing changed costs about 9 s of CPU** from start to
   30 s after the lists are usable, with no tab open, at 50,000 sessions;
   not yet attributed (plan 190 step 8).

Found 2026-11-10 while profiling, at the maintainer's request, the cost of
keeping a browser open on a long active session after plan 189.


2026-11-10 catalog ownership follow-up: the native parsed corpus and production
project membership mirrors are removed. Known changed files publish indexed
row/removal deltas; question enrichment and creation/activity lookups are scoped.
Safe derived query checkpoints avoid cold JS reconstruction when canonical state
has not changed. See [catalog evidence](190-catalog-sql-ownership.md).
Unrecognized new files still rediscover; full SQL restore, project aggregation,
remaining complete consumers and the long-transcript/client costs remain open.

The [macOS native close replay](190-mixed-provider-navigation-audit.md#a-native-directory-watcher-blocks-session-switching-on-macos)
identifies synchronous final directory-watch teardown during ordinary session switches.
In the warm 60-session control, keeping just the two active directory watches alive
removed 16 native closes and reduced the maximum loop delay from 2,020 to 19 ms.
The session subscriptions and latest-answer checks ran in both cells. The
[off-thread fix](190-mixed-provider-navigation-audit.md#focused-watch-teardown-fix)
now closes the handles on a bounded worker. Both unpinned profiles reached a
13 ms warm-loop maximum, verified the latest visible answer and retired every
registration. The separate new-Codex-file discovery cost remains open.
