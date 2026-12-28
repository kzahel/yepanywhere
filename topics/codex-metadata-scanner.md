# Codex Metadata Scanner

> The Codex metadata scanner is the YA subsystem that maps date-bucketed Codex
> rollout files to projects and session summaries by reading rollout head
> metadata; its current shortcut caches and durable discovery index help common
> navigation, but date-bucket scheduling, dirty-scope precision, and
> same-identity overwrite validation still have known scale gaps.

Topic: codex-metadata-scanner

Related topics: [codex-sessions](codex-sessions.md),
[provider-refresh](provider-refresh.md),
[session-liveness](session-liveness.md),
[architecture-mandates](architecture-mandates.md).

Implementation plan:
[`docs/tactical/019-codex-metadata-scanner-index.md`](../docs/tactical/019-codex-metadata-scanner-index.md).

Research:
[Codex's native thread index](../docs/research/codex-native-thread-index.md)
records how Codex maintains its `state_5.sqlite` `threads` table, the audit
showing it matches the rollout tree, and the proposed further steps. The
watcher's use of it as a change signal and point lookups of one thread
(below) are adopted; listing from it is still a proposal.

## Why It Exists

Codex stores local rollouts by time, not by project:

```text
~/.codex/sessions/YYYY/MM/DD/rollout-....jsonl
```

YA's project and session lists are project-oriented. To build those lists,
the server must learn each rollout's cwd from `session_meta`. The metadata
scanner exists to bridge that mismatch without spawning a Codex runtime.

The important invariant: `session_meta` is head metadata. After the first
successful parse for a rollout, its id/cwd/timestamp should be treated as
stable unless there is evidence the file was replaced or corrupted. Ordinary
append activity should not force repeated metadata reads.

## Current Implementation Shape

Current Codex discovery uses layered caches plus a provider-neutral discovery
index:

- `CodexSessionScanner` recursively finds rollout files, reads first-line
  `session_meta`, groups by cwd, and caches the result; see
  [Watcher-trusted enumeration](#watcher-trusted-enumeration) for how long.
- `CodexSessionReader` has a shared scan cache keyed by sessions
  directory and active-window scope. Every project reader of one tree shares
  an enumeration: a cache hit on an unchanged enumeration copies nothing and
  re-merges nothing, a reader a few changes behind applies only the changed
  sessions (from a bounded change log; beyond it, one full re-merge), and
  project filtering reads a per-project partition built once per enumeration
  change, so listing every project costs one pass over the tree's sessions,
  not one per project. Reader scans record cache status,
  duration, directories walked, rollout counts, plain/zstd precedence
  filtering, discovery-index behavior, first-line reads by representation,
  skipped metadata files, and subagent sessions filtered from ordinary lists.
  Only misses (debug) and slow scans (warn) are logged; hits and in-flight
  joins update `getLastScanMetrics()` without a log line.
- `.jsonl.zst` support is a runtime capability. The active runtime must expose native
  `node:zlib` zstd APIs; unavailable implementations skip compressed rollouts
  cleanly and count them as unsupported. The main server runtime floor is
  documented in [server runtimes](server-runtime.md).
- `SessionDiscoveryIndex` persists normalized provider head metadata under
  `{dataDir}/indexes/session-discovery/<provider>/<source-root-hash>/...`.
  Codex uses date-bucket shards such as `2026/06/25.json` and stores a small
  source fingerprint to distinguish ordinary append growth from common
  same-path replacement cases. Startup supplies one process-local registry to
  scanners, readers, and watcher-side resolution, so one logical durable index
  has one mutable owner. Concurrent misses for the same cold shard join one
  load before any caller mutates it.
- `CodexSessionScanner` records per-scan metrics for duration, directories
  walked, rollout counts, plain/zstd precedence filtering, discovery-index
  hits/misses/suspect records, first-line reads by representation, and
  cache-backed compressed discovery. Normal scans log these metrics at debug;
  slow scans warn.
- `ProjectScanner` uses profile-owned SQL project facts in production and
  coalesces concurrent structural scans. Ordinary known Claude/Codex modifications
  update only affected activity rows after indexed membership/version checks;
  project points use identity lookups. Exact-root observation epochs certify
  cache reuse; unobserved nonempty roots keep TTL discovery. Prior epoch evidence
  survives invalidation, and proof capture precedes the reuse decision. Structural
  or ambiguous changes retain native enumeration. Standalone consumers may still
  opt into the serialized/coalesced JSON snapshot writer. The
  [project owner contract](session-catalog-observation.md#retained-project-discovery-owner)
  owns the bounds, registration checks and remaining fallback.
- `SessionIndexService` persists normalized session summaries and avoids
  reparsing unchanged sessions, but full validation still enumerates files
  through the reader and stats discovered paths.
- `FileWatcher` marks Codex scopes dirty when rollout files change; because a
  raw file event does not identify the owning project scope cheaply, loaded
  Codex scopes are marked dirty broadly. Rescans record duration, files scanned,
  emitted create/modify/delete counts, and overlap skips.

These layers are useful for normal navigation and request bursts. The discovery
index now avoids rereading `session_meta` for observed known rollouts, including
ordinary append/mtime/size changes. It does not change the underlying
enumeration cost: discovering an uncached or invalidated Codex tree still walks
provider-owned rollout files.

Discovered-file and immutable-rollout lookup belong to the existing store-root
cache, shared by project readers. A reader keeps its project selector and
detail/parsed-transcript state, but no complete copies of the store's session
or rollout-path maps. Lists return project-filtered views of the shared
enumeration. Sharing native facts does not grant access: the existing scoped
native/public identity and project checks remain at their owning boundaries.

The lookup index retains one winning compact record per observed session and
one locator per known active/archived rollout in that root cache's lifetime:
O(sessions + rollouts) per source root, without a project-count multiplier.
Validated competing files retain one compact candidate per path until the
next authoritative replacement, which clears them; root invalidation releases
the owner. This remains linear in known files, with no project multiplier.
Proof and enumeration/version keys are weak; expired cutoff maps are not
retained by the lookup index. Unknown ids do not create negative-cache entries.
Cached lineage paths check plain/compressed representation precedence, and
moved/missing locators are discarded before searching active and archived
roots. All enumerated rollout paths are refreshed, including ancestors that
are not the winning head of a logical session. Root invalidation
replaces the owner and fences old asynchronous completions; closing one
project reader does not erase state or finite work shared by siblings.

Accepted exact-file observations join compatible enumeration scopes without
certifying their completeness or freshness. They publish the validated file,
never a different cached incumbent. Fresh enumeration records acquisition
sequence; exact points record publication sequence. Weak per-file proofs
retain newer positive evidence even when the winning path is unchanged or a
validated fallback initially loses to the cached winner or is displaced later.
Ordinary cache hits cannot refresh that proof. Watcher rereads use the same
point publication boundary.

Only a complete, unfiltered scan proves absence. It can retire missing heads
and select older surviving files while preserving individually newer validated
facts. The resulting enumeration and root lookups agree. Authoritative
replacement advances read authority and drops older filtered/pending scopes;
their callers retry rather than resurrecting deleted winners. Exact-file and
child observations capture the owner/read version before asynchronous
validation and publish only while it remains current. Root `ENOENT` proves
absence; other root-stat failures propagate and preserve accepted facts.
Path-read sequence fences prevent older enumeration from replacing newer exact
path evidence. Native watcher epochs, archive lineage, filename/representation precedence
and existing root-alias observation behavior are preserved.

The [plan 190 ownership audit](../docs/research/190-cold-session-ownership.md#isolated-ownership-measurements)
records the former per-reader mirrors and their attribution. Implementation
qualification and before/after evidence are recorded with that plan.

Cached Codex metadata is treated as suspect and reread when the file identity
changes for the same representation, when a plain file shrinks below the
cached observation, or when compressed size changes for an indexed compressed
rollout. A same-path overwrite that preserves file identity and non-shrinking
size remains a known gap because stat metadata alone cannot prove line 1
changed.

The discovery index is derived and non-authoritative. YA must enumerate
provider files first and then consult the cache only for those observed files.
A missing provider file is hidden immediately even if its discovery record
still exists on disk.

## Watcher-trusted enumeration

Configured filesystem aliases and canonical native identity roots share the
same observation epoch after internal reconciliation. Resolution occurs only
on explicit child acquisition or real native events and is bounded per epoch;
it does not probe never-used stores at startup. File events invalidate lexical
and canonical reader caches once each, while their wire payload remains
unchanged. A watcher recovery cannot certify the physical alias until its
configured root is revalidated.

While the server's Codex `FileWatcher` observes the sessions tree, an
enumeration of that tree stays current until the watcher reports a change.
With no Codex activity, list, Inbox, and project reads perform no directory
walks and no rollout `stat`s, however much history exists. Without that
observation, a cached enumeration expires after 5 seconds, which bounds
duplicate walks within one request burst and nothing more.

- **Observation epoch.** `FileWatcher.getObservationEpoch()` names one
  uninterrupted observation: it is null until the watcher's initial baseline
  completes, and becomes null again after a watcher error or stop. An
  enumeration is trusted only under the epoch read before its walk began, so
  changes made before the watcher started, or across a failure, can never be
  hidden by a trusted cache.
- **Reported changes.** A reported rollout path is re-read on the next read of
  the cache (the scanner via `ProjectScanner`'s file events, the reader's
  shared cache via `observeCodexRolloutTree`), not by a new walk. A reported
  deletion that removes a cached session forces one fresh enumeration, since
  another file may still carry that session.
- **Platforms.** On Linux, Node's recursive watch registers new date
  directories and reports files created in them immediately. On macOS and
  Windows the watcher's periodic check reports what native events miss (see
  [Thread-index change hints](#thread-index-change-hints)), and trusted
  caches see those reports like any other.

## Thread-Index Change Hints

Where the Codex watcher runs a periodic check (macOS and Windows by default,
`CODEX_WATCH_PERIODIC_RESCAN_MS`), Codex's own thread index stands in for the
full-tree walk:

- Each hint check stats `state_5.sqlite` beside the sessions root and its
  `-wal`. When neither changed, the hint check ends after those two stats.
- When either changed, one short read-only connection selects rows whose
  `updated_at` falls after the previous read, less a 60-second overlap for
  out-of-order commits, and the watcher re-checks only those rows' rollouts
  through its ordinary fingerprinted event path. Rows naming files outside
  the sessions tree are ignored; a plain path whose file was compressed
  resolves to its `.zst`.
- The first successful read of a database can hint validated paths from the
  60-second overlap, including older rollouts resumed just after startup. An
  empty initial read, a missing or unreadable database, or a schema without
  the pinned `idx_threads_updated_at` index falls back to the recent date
  buckets. Transient failures preserve the last successful cursor and
  deduplication state so the next good read catches up across the gap. A
  different database identity starts a fresh overlap.
- SQLite hint checks keep the configured cadence independently of filesystem
  backoff. The progressive backup below also runs with healthy hints to
  detect missed native renames or deletions, which can leave a thread row's
  `updated_at` unchanged.
- Codex records canonical paths. A sessions root reached through an alias is
  also matched by its real path and mapped back under the watched root. A
  row whose file lies physically outside the root through a symlink below it
  is skipped, as enumeration would skip it. A
  changed row naming a rollout outside both roots (other than
  `archived_sessions/`) means the index describes another tree, and that tick
  falls back to recent-bucket reconciliation.
- Hint state changes (active, or unavailable with a reason) are logged once
  per transition as `codex_thread_index_hints`.

Codex patches a thread's row when it persists that thread's rollout, so the
index names the rollouts Codex itself writes. Non-metadata appends touch the
row at most every five seconds and later appends in that window wait for a
subsequent write or flush, so a hint can trail an active turn by more than
five seconds; native events remain the prompt path. The location follows the same scope rule as
the child-session locator: `state_5.sqlite` beside a conventional `sessions/`
root, never an ambient `CODEX_SQLITE_HOME`. Writers that skip the index —
`codex exec` when its database cannot open, Codex builds older than
2026-02-23, or a Codex configured to keep its database elsewhere while an
old `state_5.sqlite` remains beside `sessions/` — are seen through native
events, with progressive filesystem reconciliation as the backstop.

Inactive rollouts stay in the enumeration because the session lists show all
Codex history (no hidden sessions by default; see Non-Goals). The cost
removed is re-proving that unchanged history is unchanged.

## Thread Point Lookups

A known Codex thread is located without enumerating its root.
`locateCodexThread` (`sessions/codex-thread-locator.ts`) serves both
`CodexSessionReader.findSessionFile`, which every reader point method uses,
and `CodexSessionScanner.getSessionProjectPath`, which serves legacy
native-address project resolution. Codex OSS cold resume, new-thread catalog
arrival and launch-settings reads call it too. Its order:

1. The accepted root index (`codexRootFileIndex`) for this root string.
2. The YA fork hint, validated and project-filtered as before.
3. Codex's own `threads` row, through one finite read-only statement
   (`SELECT rollout_path ... WHERE id = ?`, the same order as upstream
   `find_thread_path_by_id_str_in_subdir` at `rust-v0.169.0`).
4. Otherwise the existing enumeration, with today's result.

The row is trusted only after validation:

- The thread id must be a UUID.
- The row path must map under the configured root or its realpath, with
  plain preferred over `.zst`. Archived and outside paths are not active hits.
- The candidate's canonical path must equal the canonical root plus the same
  suffix. A symlinked directory or file below the root is physically
  elsewhere, and enumeration follows neither, so it is `escaped`. A
  configured root that is itself an alias (a symlink, or macOS `/var`) still
  resolves.
- The filename thread id and the head `session_meta.id` must name the
  thread. The head may come from a discovery record proven by file stamp.

The database is `state_5.sqlite` beside a conventional `sessions/` root,
never `CODEX_SQLITE_HOME`, opened through the same lease helper as the child
locator. There is no busy timeout, because the adapter is synchronous. The
watcher's change hints share the path mapping. They skip an escaped row
rather than report it or declare the index foreign.

Every other outcome falls back to enumeration: no database, unsupported
schema, busy/locked, missing row, stale path, escaped, filename or head
mismatch, archived, outside, or a non-UUID id. SQL absence is never native
absence. A debug event `codex_thread_locator` records the outcome without
ids or paths.

A closed reader is fenced. It opens no SQL, does not publish a fork-hint or
row result read before it closed, and does not fall back to enumeration; its
lookup returns no session. Root-index hits still answer it, as before.

A validated row is published through the exact-point boundary. The root's
read version is captured before SQL; a lookup that crosses an invalidation
or authoritative enumeration retries instead of publishing. Because points
merge under `isNewerCodexSessionFile`, a row cannot displace a newer file the
root already knows. The result is root-wide and includes subagents. The
scanner reports none for a subagent, and physical ancestor lookup by rollout
id (`findRolloutPathById`) never uses the row. Listing,
`getNativeSessionRefs` and the watcher's enumeration are unchanged.

Limits of a point-only root:

- **A lagging row.** The row cannot prove that no filename-newer rollout of
  the same thread exists. Before this locator, a cold root always enumerated
  and chose the newest file. Now a row that lags (during a revert's window,
  after a crash between persisting a replacement and swapping the row, or
  from a stale `state_5.sqlite` left beside the root while Codex keeps its
  database elsewhere) is published and served from the root index.
- **Convergence.** A lagging row is corrected only by a complete enumeration
  or invalidation of the same root key, for example a listing through a
  reader with that key. A key that only ever receives point lookups can serve
  the row-named rollout until then.
- **Separate root keys.** Bound readers key the root by `native.storageScope`
  (a realpath) while catalog readers use the configured `sessionDir`. Where
  those strings differ, the bound key may never be enumerated. On the
  maintainer's host they are equal.
- **The scanner.** `getSessionProjectPath` now consults the shared root index
  before its own scan cache, so it inherits that index's staleness (for
  example a deleted rollout) until a reader re-enumerates.
- **Cost of a miss.** A thread absent from the index (a `codex exec` thread
  with no row, a new thread before its row persists, or another provider's
  UUID probed for legacy project resolution) now pays one short SQL read,
  about a millisecond, before the existing scan answers.

Canonicalizing root keys, which would let one enumeration converge every
reader of a store, is a recorded follow-up rather than part of this slice.

Qualified on macOS with Node only. The busy or locked fallback has no test, and
Bun, Linux and Windows path forms were not exercised.

## Compression Gate

Codex may compress older rollouts to `.jsonl.zst`. YA should support those
files eventually, but compressed discovery has a stricter performance bar than
plain JSONL.

Plain `.jsonl` first-line reads can use a partial file read and stop once a
newline is found. A naive `.jsonl.zst` implementation that reads and
decompresses the whole file just to find the first line is not acceptable for
default scanner paths.

Default `.jsonl.zst` discovery is gated on native runtime zstd support plus at
least one of:

- a durable metadata cache hit from the earlier plain `.jsonl`
  representation;
- a streaming zstd first-line reader that stops after decoding the first JSONL
  record;
- an explicit opt-in slow path for users who accept whole-file decompression
  during discovery.

As of 2026-06-25, YA satisfies this gate with a streaming zstd first-line
reader in `readFirstLine()` when Node exposes native zstd APIs. On runtimes
without native zstd, YA skips `.jsonl.zst` rollouts rather than crashing or
falling back to whole-file decompression. Keep that separation intact: full
compressed session detail loads may read the full transcript on supported
runtimes, but scanner metadata discovery must not depend on whole-file zstd
decompression.

## Periodic Filesystem Reconciliation

Codex uses local calendar dates for `sessions/YYYY/MM/DD`. A recent scan
checks tomorrow, today, the two preceding days, and files directly under
`sessions`. Tomorrow covers rollouts created before a clock or time zone
change.
When hints are unavailable, recent scans start at the configured interval.
With usable hints, recent scans start at one per minute to catch dropped
native events. Startup and recovery baselines, explicit full rescans, and
rescans requested by a native observation gap still cover the whole tree.

The watcher advances one backup slice at a time, initially every 30 seconds
or at the configured interval if longer. Each slice selects at most four
targets. It discovers older date directories through shallow reads and
prioritizes newer cold buckets. It walks selected day buckets recursively
and uses shallow reads for directories outside the date layout. After
reaching the end, the next sweep starts at the root and picks up imports
that appeared after discovery. At the default quiet pace, a sweep through
about 90 date buckets over a few months takes roughly 15 minutes including
directory discovery. The time varies with the tree shape and backoff.

During a SQLite read cooldown, the interval between recent walks is at least
30 seconds and the interval between backup slices is at least one minute.
A scan costing at least 20% of its base interval or 250 ms, whichever is
lower, requests a delay of ten times the scan duration with a floor of
twice the base interval. Overlap uses the same delay rule. Recent scans cap
the adaptive delay at one minute and backup slices cap it at five minutes.
The configured interval still sets the minimum. With the default 5-second
interval, a steady 300 ms recent scan runs about every 10 seconds while
hints are unavailable and SQLite is outside its cooldown. Cheap passes
reduce the adaptive delay toward the base interval. The watcher uses its
existing periodic timer, and a scope that overlaps an in-flight scan waits
for a later tick.

A scoped walk compares fingerprints and proves file absence only in the
selected scope. It retains known files outside that scope and in directories
whose contents could not be read. A missing selected bucket can prove
absence for its files, including when an entire month disappeared. Creates,
modifies and deletes publish through the existing watcher event path and
keep the same observation epoch.

The `file_watcher_rescan` event reports `scanMode` (`full`, `codex-recent`
or `codex-backup`) alongside `directoriesVisited` and `filesScanned`.
Scoped scans also report `dateBucketsVisited`, `knownDateBuckets` (buckets with
tracked fingerprints), and the scope's delay and backoff reason. The periodic
timer fields continue to describe the timer used to check hints.

Known gaps include the reader's walk for an uncached rollout lineage ancestor,
the absence of a date-bucket high-water mark in active-list discovery, and
broad dirty marking across Codex project lists.

## Performance Failure Modes

The main costs are filesystem and metadata costs, not full transcript parsing:

- recursive `readdir` over the sessions tree;
- `stat` calls during validation and watcher rescans. Periodic Codex
  reconciliation limits this to the selected scope;
- first-line reads for new, suspect, or unindexed rollouts;
- replacement validation gaps for same-path files whose first line changes
  without changing source identity or shrinking below the cached observation;
- full decompression if compressed files are read without streaming
  first-line support;
- compressed sessions being hidden on Node runtimes without native zstd
  support;
- route fan-out that asks for global, project, inbox, and provider-catalog
  views close together.

Turning `SESSION_AUTO_ARCHIVE_DAYS` off makes default lists complete, which is
the correct user-visible default, but it also removes the old active-window
shortcut that skipped old Codex files during default scans. Completeness and
scanner cost need to be reconciled through better indexing, not hidden
session filtering.

## Required Near-Term Fixes

Before broadening Codex history discovery further, especially around compressed
transitions and very large trees, the scanner should gain:

1. An explicit validation strategy for same-identity, non-shrinking header
   overwrites; current source-fingerprint and shrink checks cover common
   replacement/truncation cases without rereading ordinary appends.
2. Add dirty-scope metrics so broad Codex invalidation is visible before
   changing the dirty-marking strategy.
3. Keep streaming zstd first-line reads covered by tests so scanner discovery
   does not regress to full compressed transcript decompression.

## Non-Goals

- Do not spawn Codex just to list local sessions.
- Do not forge or rewrite rollout files to make scanning easier.
- Do not hide old sessions by default as a substitute for a bounded scanner.
- Do not make `.jsonl.zst` default discovery depend on whole-file
  decompression.
- Do not silently replace YA-visible session ids with provider-native ids while
  refactoring the scanner.
