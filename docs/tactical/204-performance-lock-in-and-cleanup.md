# Performance lock-in and cleanup

Topic: performance-contract

Status: approved direction (2026-12-18). Implements the
[performance contract](../../topics/performance-contract.md), replaces
[Plan 190](190-active-session-cost-at-scale.md#targets)'s superseded CPU-ms
micro-targets with asymptotic flatness and user-visible budgets, closes
remaining Tier-1 hot-path and Tier-2 non-toxicity defects, locks them in across
Layers 1–3, and consolidates ad-hoc performance scripts.

Terminology matches [performance-contract.md](../../topics/performance-contract.md):
**Tier 1 / Tier 2** refer strictly to provider classes; **Layer 1 / Layer 2 /
Layer 3** refer strictly to PR, nightly, and live-host enforcement layers.

Stages are ordered so shared instrumentation lands first and every subsequent
production fix ships with its deterministic Layer-1 regression test, upholding
the regression-response rule. Each stage is independently landable; Stage 7
script retirement is gated on Stages 1–6 landing equivalent automated coverage.

## Stages

### 1 — Add shared work-budget test helpers, fix SQLite test coverage, and add static structural guards

Land shared test instrumentation, lightweight reader counters/reason tags, and
low-risk static guards first so every subsequent fix ships alongside
deterministic work-count and SQL-plan tests.

1. **Add reusable test-only instrumentation helpers and tiny reader counters:**
   - Zero-production-diff test helpers: `instrumentSqliteDatabase(db)` /
     `instrumentSqliteDriver()` wrapping all six `SqliteDatabase` methods
     (`exec`, `prepare`, `cached`, `transaction`, `readTransaction`, `close`)
     via existing `loadDriver` injection; `withFsCounters({ root })` using
     `syncBuiltinESMExports()` from `node:module` (proven in
     `scripts/perf-repro/mixed-navigation-probe.mjs`); and a shared
     `EXPLAIN QUERY PLAN` assertion helper modeled on
     [test-discovery-sqlite.mjs](../../scripts/test-discovery-sqlite.mjs) so
     Layer-1 SQL budget tests verify index-backed plans and reject full-table
     `SCAN`s (which call counts and returned rows alone cannot detect).
   - Small production counter addition: extend `ClaudeTranscriptCache.getStats()`
     with `{ hits, incremental, full, misses }` counters alongside its existing
     budget/retention fields.
2. **Fix existing test blind spots and wire harness tests into `pnpm test`:**
   - Fix [sidebar-snapshot.test.ts](../../packages/server/test/routes/sidebar-snapshot.test.ts)
     to wrap both `db.prepare()` and `db.cached()` (currently wraps only
     `prepare()` and silently misses `SessionCollectionSql` `db.cached()` calls).
   - Wire `scripts/perf-suite/*.test.mjs` (~1 s) into root `pnpm test`.
3. **Add static structural guards and typed acquisition-reason boundaries:**
   - **Narrow shrink-only hot-path synchronous fs/subprocess ledger (`pnpm lint`):**
     cover provider readers/adapters, watch callbacks, list/detail paths, and
     server-reachable synchronous subprocess calls (~41 hot-path/watcher/log
     sites out of 207 direct `*Sync` calls across 1,271 server files, leaving
     startup/CLI init unencumbered). Key exceptions by
     `file + owner/function + imported API`, resolve import aliases and escaped
     bindings, and ban new hot-path entries.
   - **Typed acquisition-mode and reason boundary (small production typing +
     static check):** require explicit acquisition mode and reason tags at
     Tier-1 complete-read choke points (`ClaudeTranscriptCache.fullParse` +
     `claude-summary.ts` full stream, `CodexSessionReader.readEntrySnapshot`
     fallback, and `antigravity-log-history.ts` / `antigravity-log-window.ts`
     `complete`), covering every enumerated exception in
     [performance-contract.md](../../topics/performance-contract.md#eligible-ordinary-paths-versus-permitted-exceptional-reads).
   - **Prepare the provider-SQLite worker boundary guard script:** scan
     provider-owned server modules for builtin SQLite imports and
     `loadSqliteDriver`/`openSqliteOrThrow` calls (allowing only
     `packages/server/src/storage/provider-sqlite-worker.mjs` and explicit
     YA-owned databases); activate it as a hard `pnpm lint` failure in Stage 2
     once the last three direct opens move off-thread.

**Verification:** `pnpm test`, `pnpm lint`, `pnpm typecheck`, and unit tests
for the SQLite/fs counter helpers and static ledger checkers.

### 2 — Move remaining provider-SQLite opens off the event loop and activate the boundary guard

Eliminate all three remaining direct production provider-SQLite opens, prove
main-event-loop and non-provider-DB progress under slow storage with controlled
barriers, and lock the boundary in `pnpm lint`.

1. **Migrate the three remaining direct production provider-SQLite opens onto
   `ProviderSqliteWorkerHost` /
   [provider-sqlite-worker.mjs](../../packages/server/src/storage/provider-sqlite-worker.mjs):**
   - [antigravity-summaries.ts](../../packages/server/src/sessions/antigravity-summaries.ts)
     (direct synchronous reader open): migrate all synchronous call sites in
     [antigravity-subagent-tracker.ts](../../packages/server/src/sdk/providers/antigravity-subagent-tracker.ts)
     (`readRow`, `supportsRootSettlement`, `readRelationshipSnapshot`,
     `readActiveDirectChildren`, and `readChildStatuses` across all eight call
     sites) to async worker-backed reads and remove the direct production open.
   - [antigravity-db-errors.ts](../../packages/server/src/sessions/antigravity-db-errors.ts)
     (direct per-conversation SQLite open reached from
     [session-detail-routes.ts](../../packages/server/src/routes/session-detail-routes.ts)):
     move error-range splicing and latest terminal-status reads into the worker
     while preserving scope verification, WAL handling, and cold immutable-open
     behavior.
   - [codex-thread-index.ts](../../packages/server/src/sessions/codex-thread-index.ts)
     (direct `state_5.sqlite` open for
     [codex-spawn-index.ts](../../packages/server/src/sessions/codex-spawn-index.ts),
     called by [codex-reader.ts](../../packages/server/src/sessions/codex-reader.ts)):
     route parent lookup through the worker host while preserving indexed
     lookup and before/after source verification.
   - Add optional `workerHost?: ProviderSqliteWorkerHost` constructor injection
     to [opencode-db-reader.ts](../../packages/server/src/sessions/opencode-db-reader.ts)
     so Layer-1 tests can inject an isolated host.
2. **Land `packages/server/test/perf-budgets/provider-sqlite-event-loop-budget.test.ts`:**
   - Exercise real provider callers (`AntigravitySummariesReader`,
     `OpenCodeDbReader`, Codex `state_5`, and `antigravity-subagent-tracker`)
     against a slow SQLite query/lock behind a **controlled barrier** proving
     that the **main event loop and non-provider-DB / retained routes** make
     immediate independent progress before barrier release.
   - Honestly test the single-worker FIFO contract of
     [provider-sqlite-worker-host.ts](../../packages/server/src/storage/provider-sqlite-worker-host.ts)
     (15 s stall recycle): submit distinct provider-DB requests behind a held
     job, assert bounded `monitorEventLoopDelay`, verify stall-timeout recycle,
     and confirm queued provider-DB jobs complete cleanly after release or
     recycle. (Per-provider worker isolation is not claimed today and remains
     an explicit follow-up only if measured cross-provider-DB contention
     warrants it.)
3. **Activate the static provider-SQLite worker boundary guard in `pnpm lint`**
   so no future PR can reintroduce a main-thread provider-SQLite open.

**Verification:** `pnpm lint`, `pnpm typecheck`, and `pnpm test` (including
`provider-sqlite-event-loop-budget.test.ts` and existing Antigravity/Codex/
OpenCode reader suites).

### 3 — Repair stall recorder and add always-on Layer-3 live-host tripwires

Remove the stall recorder's self-induced 30 s rotation pause and complete
privacy-safe live-host tripwires plus missing maintenance `/status` metrics.

1. **Decouple and repair stall recording
   ([stall-recording.ts](../../packages/server/src/logging/stall-recording.ts),
   [resource-sample.ts](../../packages/server/src/logging/resource-sample.ts)):**
   - Add an independent documented setting in `envSettings.ts` decoupling stall
     recording from `YEP_RESOURCE_SAMPLE_SECONDS`.
   - Replace always-on 30 s synchronous V8 `Profiler.stop`/`start` rotations
     with a lightweight `monitorEventLoopDelay` / loop-check watcher emitting
     `warn` `server_event_loop_stall` for 250–999 ms stalls and escalating
     `server_resource_sample` to `warn` when `loopDelayMaxMs >= 250`,
     `heapUsed / heapLimit >= 0.85`, or `dataDirStatMs >= 250`, plus lazy or
     explicitly opted-in V8 CPU profiling.
   - Explicitly document three operational semantics in `stall-recording.ts` and
     [server-performance-observability.md](../../topics/server-performance-observability.md):
     - **First-stall trade-off:** lazy profiling arms after the first detected
       stall, so CPU stacks are captured starting from the next stall unless
       always-on profiling is explicitly opted in.
     - **Node vs. Bun differences:** Node supports V8 `inspector` CPU profiles;
       Bun runs the lightweight loop-delay watcher and structured slow-op
       warnings without V8 `Profiler`.
     - **Stalls `>= 1 s`:** always emit a high-severity `warn` event with stall
       duration and loop metrics, writing a CPU profile whenever profiling is
       armed or explicitly enabled.
2. **Add remaining always-on Layer-3 tripwires (privacy-safe per
   [server-performance-observability.md](../../topics/server-performance-observability.md#performance-events)):**
   - **Status:** implemented. The events and `/status` fields are listed in
     [Slow-work and fallback warnings](../../topics/server-performance-observability.md#slow-work-and-fallback-warnings).
   - Include `readMode` (`indexed` / `compact-tail` / `log-window` /
     `full-fallback`) and `augmentDiagnostics` (hits/joins/misses plus
     unretained count and reason breakdown) in the `session_detail_slow` warn
     payload in [session-detail-routes.ts](../../packages/server/src/routes/session-detail-routes.ts).
   - Emit structured `warn` logs with reason and `fileSize` (no raw paths) for
     unexpected full-read fallbacks: `claude_full_read_fallback`,
     `codex_full_read_fallback`, and `antigravity_log_read_slow` (plus capacity
     rejection and truncated summary warnings).
   - Mount [sessionListTiming](../../packages/server/src/routes/session-list-timing.ts)
     on [routes/projects.ts](../../packages/server/src/routes/projects.ts) and
     [routes/v0/index.ts](../../packages/server/src/routes/v0/index.ts); log the
     currently silent 4,000 ms `503 conversation_unavailable` timeout in
     [core-api/conversation.ts](../../packages/server/src/core-api/conversation.ts);
     attach phase breakdown (`syncMs`, `selectMs`, `hydrateMs`,
     `legacyFallback`) to `session_list_slow` on `/api/inbox`, `/api/sessions`,
     and `/api/sessions/sidebar`.
   - Emit `warn` `provider_sqlite_worker_slow` at `>= 250 ms` and structured
     failure metadata (`event`, `op`, `durationMs`, and a **bounded logical
     provider/database identifier** such as `antigravity-summaries`,
     `antigravity-conversation`, `codex-state`, or `opencode-db` — **never raw
     `databasePath`**) in
     [provider-sqlite-worker-host.ts](../../packages/server/src/storage/provider-sqlite-worker-host.ts).
   - Promote slow (`>= 250 ms`) catalog reconcile/projection logs and silent
     fallback catches to `warn` in
     [SessionCatalogService.ts](../../packages/server/src/services/SessionCatalogService.ts),
     [RetainedSessionCollections.ts](../../packages/server/src/services/RetainedSessionCollections.ts),
     `retained-session-query.ts`, and `session-query-checkpoint.ts`; add `warn`
     `project_scanner_slow` (`>= 250 ms`) with handover discard count in
     [projects/scanner.ts](../../packages/server/src/projects/scanner.ts).
   - Wire the **missing** in-memory stats into maintenance `GET /status` in
     [server-main.ts](../../packages/server/src/server-main.ts) (`highlightWorker.getStats()`
     is already wired): expose `getProviderSqliteWorker().getStats()`,
     `SessionCatalogService.getMetrics()`,
     `SessionCatalogService.getWorkingSetMetrics()`, `SessionIndexService` cache
     stats, and in-process `highlightCache` (`cacheSize`/`cacheBytes` from
     `packages/server/src/highlighting/index.ts`).

**Verification:** `pnpm test`, `pnpm lint`, `pnpm typecheck`, plus unit tests
verifying stall-recorder defaults/opt-in, zero raw paths in worker warning
payloads, and maintenance `/status` output. Close
`gaps/stall-recorder-idle-cost-and-rotation-stall.md`
in the commit that lands the fix and test.

### 4 — Close Tier-1 hot-path defects with paired Layer-1 work-budget tests (implemented)

Land each Tier-1 fix as a focused slice paired with its deterministic Layer-1
regression test under `packages/server/test/perf-budgets/`.

1. **Claude augment cache retention + `augment-cache-retention-budget.test.ts` (implemented):**
   - Fix `renderMarkdownToHtmlUncached` in
     [markdown-augments.ts](../../packages/server/src/augments/markdown-augments.ts)
     clearing `retainable = false` whenever
     [project-path-links.ts](../../packages/server/src/augments/project-path-links.ts)
     triggers `onUnversionedLookup` on absolute or `~/` paths (cache the
     Markdown/highlight stage separately from unversioned path probes or key
     retention cleanly).
   - Land `augment-cache-retention-budget.test.ts`: two consecutive catch-up
     reads on Claude and Codex transcripts containing absolute/`~/` paths and
     code blocks must report `cacheMisses === 0` and zero `highlightWorker` jobs
     on the second read. Narrow
     [session-read-augment-takes-seconds-per-catch-up.md](../../gaps/session-read-augment-takes-seconds-per-catch-up.md)
     (retaining any unresolved slow **cache-hit** augment attribution until
     verified on live catch-up).
2. **Retained Inbox coalescing + `reconnect-herd-coalescing.test.ts` (implemented):**
   - Add `runShared` coalescing to `RetainedSessionQuery.inbox()` in
     [retained-session-query.ts](../../packages/server/src/services/retained-session-query.ts)
     (matching `sidebar()`) while preserving per-principal grants
     (`accessibleProjectIds`), `queueIds` identity, `includeHidden`, and
     time-dependent membership (`now` isolation/bucketing).
   - Land `reconnect-herd-coalescing.test.ts`: test 20 concurrent identical
     requests against `/api/inbox?summaryMode=retained`,
     `/api/sessions/sidebar`, and session detail catch-up; explicitly cover
     **staggered arrivals** and **source-version changes** (since `runShared`
     removes its shared entry when execution starts, so a pre-queued barrier
     alone can hide duplicate in-flight work); assert 1× SQL and fs work per
     coalesced wave, plus a negative test proving distinct principal grants or
     `queueIds` never coalesce together.
3. **Antigravity scoped catalog reconciliation and live-window coverage (implemented):**
   - Implement `forChangedPaths` in
     [antigravity-catalog-adapter.ts](../../packages/server/src/sessions/catalog-adapters/antigravity-catalog-adapter.ts)
     wired through
     [collection-catalog-adapters.ts](../../packages/server/src/sessions/catalog-adapters/collection-catalog-adapters.ts),
     including WAL-only (`-wal`) updates, so a single changed conversation does
     not enumerate every `.db` file.
   - Avoid bulk-loading all summaries in `cliSummary`
     ([antigravity-metadata.ts](../../packages/server/src/sessions/antigravity-metadata.ts))
     on single-conversation version changes, and add a Layer-1 test asserting
     bounded metadata visits on one changed conversation.
   - Add Layer-1 tests covering Antigravity live-owner window advancement, the
     8 MiB / 10,000-row cap, and replacement catch-up after retirement.
4. **Bounded `/btw` aside polling (preserving earlier turns) (implemented):**
   - Switch [useBtwAsides.ts](../../packages/client/src/hooks/useBtwAsides.ts)
     from `fullHistory: true` to `tailTurns` / `afterMessageId` while
     **preserving earlier displayed turns across incremental responses**
     (fixing the current full-transcript offset replacement logic) with a client
     unit test verifying multi-turn preservation and bounded fetch params,
     closing `gaps/btw-aside-poll-reads-full-history.md`.
5. **`ProjectScanner` scoped handover invalidation and unserialized background
   validation (implemented):**
   - Stop [projects/scanner.ts](../../packages/server/src/projects/scanner.ts)
     from unconditionally calling `geminiScanner.invalidateCache()` and
     `resetClaudeDiscovery()` on discarded handovers during active writes.
   - Allow independent scopes in
     `SessionIndexService.scheduleBackgroundValidation`
     ([SessionIndexService.ts](../../packages/server/src/indexes/SessionIndexService.ts))
     to run without serializing all scopes behind one slow scope.
6. **SQL hot-path & Codex/Antigravity history-budget lock-in (implemented):**
   - Land `sqlite-hot-path-budget.test.ts` (N=20 vs. N=500 sessions + 20 live:
     0 write txs / 0 write calls / 0 row changes on unchanged polls, identical
     `O(1)` reads/rows, bounded append statements, and `EXPLAIN QUERY PLAN`
     assertions confirming index-backed plans with zero full-table `SCAN`s).
   - Land `tier1-bounded-history-budget.test.ts` for Codex, Antigravity
     (including **Antigravity v0 conversation window** reads through
     `provider-conversation-source.ts`), and already-bounded Claude paths: 1×
     vs. 10× history size (`ratio <= 1.2×` on eligible warm tail open, 1 KB
     append catch-up, and hover excerpt), plus reason-specific regression tests
     for every permitted exceptional read (including Codex `<= 4 MiB` small
     rollouts, missing/stale summary hints, and oversized final-turn
     launch-settings recovery).
7. **Claude forward-parent index tip and safe bounded resume guard (implemented):**
   - Track durable unresolved forward-referenced parent UUIDs in
     [claude-source-index.ts](../../packages/server/src/sessions/claude-source-index.ts)
     and [claude-linear-writer.ts](../../packages/server/src/sessions/claude-linear-writer.ts),
     verifying progress-row parity against `buildDag` on real and synthesized
     out-of-order transcripts.
   - Bound `getClaudeResumeBlockerFromReader` in
     [session-claude-resume-guard.ts](../../packages/server/src/routes/session-claude-resume-guard.ts)
     via bounded branch traversal that locates both the latest assistant **and**
     the preceding successful assistant across an API-error tail
     (`resumeAtMessageId`), taking an explicit deliberate complete-read fallback
     with structured reason logging (`claude_full_read_fallback`,
     `consumer: resume_guard`) whenever bounded traversal cannot establish
     safety. Extended `tier1-bounded-history-budget.test.ts` with Claude
     resume-guard byte-budget and fallback tests, and closed
     `gaps/claude-index-tip-diverges-from-dag-on-forward-parent.md`.
8. **Statement-ceiling loud failure and cached-statement retention +
   `statement-ceiling-loud-failure.test.ts` (implemented):**
   - Stopped [RetainedSessionCollections.ts](../../packages/server/src/services/RetainedSessionCollections.ts)
     from silently swallowing reconcile or `YEP_SQLITE_STATEMENT_CEILING`
     errors.
   - Migrated repeat hot-path `prepare()` callers in `SessionCatalogSqliteStore`,
     `SqliteSessionSummaryIndex`, and `IssueStore` to `db.cached()`, while
     **preserving** the unique-live statement ceiling for detecting non-cached
     leaks and adding separate retention-bound tests for `db.cached()` (since
     `packages/shared/src/sqlite.ts` bypasses the live-statement counter for
     cached statements).
   - Landed `statement-ceiling-loud-failure.test.ts` asserting a ceiling breach
     surfaces loudly rather than silently returning empty lists, and narrowed
     [server-sqlite-statement-ceiling-has-no-headroom.md](../../gaps/server-sqlite-statement-ceiling-has-no-headroom.md).
9. **Watcher freshness and large-first-record Claude discovery (implemented):**
   - Fixed continuous-write trailing-debounce starvation and macOS sibling-watch
     dropped writes (narrowing
     [transcript-watcher-delayed-publication.md](../../gaps/transcript-watcher-delayed-publication.md)
     to the unreproduced native delay), fixed `readCwdFromSessionFile`'s 256 KiB
     prefix cap (closing `gaps/claude-discovery-large-first-record.md`), and
     closed `gaps/session-detail-joins-read-older-than-append.md` across
     `sharedConcurrentGet`, Claude, Codex, and Antigravity single-flight reads,
     each with deterministic Layer-1 regression tests.

**Verification:** `pnpm test`, `pnpm lint`, `pnpm typecheck`, and parity checks
on real local transcripts for Claude forward-parent and resume-guard slices.

### 5 — Close Tier-2 non-toxicity defects with paired Layer-1 tests (implemented)

Copilot, OpenCode and Grok uphold the Tier-2 non-toxicity contract across
populated and empty projects, enforced on every PR. Two providers this stage
first covered no longer need it: Pi was promoted to Tier 1 with its shared
directory scan and `forChangedPaths`, and legacy Gemini was removed in
[Plan 210](210-end-of-year-housecleaning-burndown.md) Slice 9 with its per-project scan
multiplier, unbounded parses and `gemini-project-map.json`.

1. **Grok N×M scan:** every project's `GrokSessionReader` shares one bounded
   walk per sessions directory
   ([grok-session-scan.ts](../../packages/server/src/sessions/grok-session-scan.ts)).
   It is reused for five seconds whatever it found, and a later walk reads
   only summaries whose file changed. A session newer than the walk is found
   by its own directory. One whose id is not its directory's name takes
   another walk, shared by every lookup waiting for it. Absent ids look the
   same, so lookups that miss cost a store at most one such walk in five
   seconds; after it, a session of that kind can go unseen until the five
   seconds pass. Readers keep no copy of a walk; the process keeps those of
   eight directories at most, and releases one unused for five minutes.
2. **Scoped `forChangedPaths` and `ownsPath` for Grok and OpenCode:** one
   changed Grok session reads its summary and its `subagents` list, and a
   change to its transcript reads nothing. An OpenCode database, WAL or
   shared-memory change queries the database only and publishes the rows that
   differ; a changed legacy file reads itself and queries nothing. Each
   catalog owner holds one index per store of what its published rows were
   made from
   ([accepted-store-index.ts](../../packages/server/src/sessions/catalog-adapters/accepted-store-index.ts)),
   which settles removals, hidden children, contested ids and a legacy file
   whose database row is gone. It advances only when the catalog accepts the
   publication. Changes that can affect sessions they do not name still scan
   the store.
   Paths are placed whether they name a store by its configured or physical
   path, for Copilot too.
3. **Copilot initial scan:** sixteen sessions at once, in directory order,
   stopping on abort.
4. **`packages/server/test/perf-budgets/tier2-non-toxicity-budget.test.ts`**
   holds these work counts, checks each scoped update against a rebuild, and
   requires the same work for one change in a store of 5 sessions as of 50.
   `test/sessions/native-store-index.test.ts` covers the index's ownership and
   OpenCode's database outcomes, a restart onto an unreadable database, and
   paths reported in another case.
5. **YA activity on an OpenCode session** reports its database, so production
   refreshes take the scoped path without the legacy tree.

Remaining: the scoped path serves Grok only for changes reported by path, and
nothing in production reports them yet. YA activity on a Grok session still
scans its whole store, which is also what reveals sessions started outside YA
until Grok's watcher events reach the catalog. Activity on a session kept only
in OpenCode's legacy tree scans that store too. The [catalog gap](../../gaps/session-catalog-rewrites-whole-generation-per-change.md)
holds that decision.

**Verification:** `pnpm test`, `pnpm lint`, and `pnpm typecheck`.

### 6 — Add Layer-2 nightly GitHub Actions scale workflow and runtime/platform matrix coverage

Extend [.github/workflows/performance.yml](../../.github/workflows/performance.yml)
and `scripts/perf-suite/` for nightly hosted scale/chaos enforcement, and cover
runtime and OS paths that Ubuntu/Node cannot qualify alone.

**Status (2026-12-27):** items 1–4 and the three runtime and platform lanes of
item 5 are implemented and have passed on GitHub Actions; [Layer-2 nightly
profile](../../topics/performance-regression-suite.md#layer-2-nightly-profile)
describes them. All five jobs passed on the first hosted run,
[52008652775](https://github.com/kzahel/yepanywhere/actions/runs/52008652775)
(2026-12-26), including the Windows checks on both Node and Bun. The same
section records its measurements and the ceilings set from them: startup 60 →
30 s, catalog build 180 → 60 s, request 30 → 15 s. The 5 s drain and the 15- and
10-minute job timeouts stay. Building the profile found one amplification,
fixed with a Layer-1 test: retained lists treated every OpenCode row as
unsettled and resolved each again on every read.

**Only controlled-host restart verification remains open** before this stage is
done. [sidebar-slow-after-server-restart.md](../../gaps/sidebar-slow-after-server-restart.md)
stays open until it passes.

1. **Schedule and profile selection in `.github/workflows/performance.yml`:**
   - Add a daily off-hour `schedule:` cron (for example `23 3 * * *`) and a
     `workflow_dispatch` profile selector (`nightly-scale` vs. the four existing
     manual timing arms).
   - Keep standard `ubuntu-24.04` hosted runners, dependency caching, short
     artifact retention, zero paid provider calls, and ~10-minute target budgets
     per nightly job.
2. **Headless mixed-provider scale, reload-herd, and slow-storage job:**
   - In `scripts/perf-suite/layer2-*.mjs`, beside the timing drivers, keep
     offered work fixed (fixed page sizes, fixed detail IDs, one changed
     session per phase) as unrelated population scales.
   - Generate a fixed, versioned multi-provider native fixture covering Claude,
     Codex, Antigravity, Pi, Copilot, OpenCode, and Grok; verify:
     - Population axis: ~1k → 10k unrelated sessions at fixed windows.
     - History axis: ~1 → 100 MiB selected Tier-1 history at fixed population.
     - Genuine persisted-state backend restart followed by ~20 reconnecting
       clients carrying saved cursors across identical and distinct keys
       (retained sidebar, retained Inbox, session detail).
     - Explicit slow-storage barrier holding one provider discovery or
       SQLite-worker op, proving independent non-provider-DB / retained requests
       complete before release and queued updates drain within a `<= 5 s`
       deadline after release.
     - Retention check across `>= 3` repeated open/append/evict cycles asserting
       flat post-GC cache retention within declared ceilings.
3. **Compact built-client browser job:**
   - Drive one real Chromium built-client page alongside the headless herd to
     verify usable retained sidebar content, catch-up, bounded DOM/cache
     retention across `>= 3` repeated cycles, and sequential typing under
     concurrent updates.
4. **Noise-tolerant gating and reporting:**
   - Hard-fail on correctness, missed/duplicate updates, work counts (native
     bytes, fs walks, SQL queries/writes, request-amplified scans, herd
     coalescing, DOM/cache retention, surviving processes, missing evidence),
     and coarse hang ceilings (30 s startup, 60 s catalog build and 15 s request,
     set from the first hosted run).
   - Decouple work-count pass/fail from noisy-runner host-eligibility checks so
     an ineligible runner still enforces hard work-count failures while marking
     wall-clock timing comparisons diagnostic-grade. Upload compact results,
     seed/config, phase counts, and logs on both outcomes.
5. **Runtime, platform, and controlled-host qualification beyond Ubuntu/Node:**
   - **Bun SQLite parity:** run the existing SQLite runtime matrix
     (`scripts/test-discovery-sqlite.mjs`) and
     `scripts/perf-suite/runtime-provider-sqlite-parity.mjs`, the provider
     worker host's contract, on both Node and Bun.
   - **macOS focused-watch lane:** retain and run
     `scripts/perf-repro/focused-watch-runtime.mjs` on macOS.
   - **Windows watcher and locking lane:** run
     `scripts/perf-suite/runtime-windows-watch-locking.mjs` on Windows while
     explicitly preserving the documented Windows Antigravity cold-history
     limitation.
   - **Controlled-host restart verification:** run controlled-host acceptance on
     a registered measurement host to certify the ~1 s / < 4 s restart budgets
     before closing
     [sidebar-slow-after-server-restart.md](../../gaps/sidebar-slow-after-server-restart.md)
     (hosted runner diagnostic timings alone do not certify latency budgets).

**Verification:** run the nightly profile locally and via `workflow_dispatch` on
GitHub Actions, confirm artifact upload and clean process teardown on pass and
injected-failure runs, calibrate final job timeouts and queue-drain deadlines
from hosted samples, and record controlled-host restart acceptance before
closing `sidebar-slow-after-server-restart.md`.

### 7 — Consolidate ad-hoc performance scripts and narrow or retire gaps

Clean up the 91 ad-hoc perf/benchmark/repro scripts **only after** Stages 1–6
have landed and verified equivalent automated assertions. Preserve all
`docs/research/190-*.evidence.json` files untouched as historical evidence.

**Status (2026-12-27): done.** The [script summary](#script-consolidation-summary)
and [gap table](#gap-disposition) record the outcome of each group. Retired
scripts can be read with `git show c4306ffd8:<path>`. Three results differ from
the plan below:

- One more server benchmark was retired than planned
  (`benchmark-source-versioned-single-flight.ts`). Six targeted ones stay,
  because no work budget covers what they measure.
- No client benchmark assertion needed moving. Unit tests already held each one.
- The controlled-host profiles were not run after the move. Their syntax and
  imports were checked.

1. **Delete hardcoded personal probe (done 2026-12-24):** removed
   `packages/client/scripts/long-session-perf-probe.ts`
   (1,490 lines with a hardcoded personal session URL).
2. **Consolidate shared helpers under `scripts/perf-suite/` and drop legacy CPU
   and RSS pass/fail gates:**
   - Merge reusable fixture, build-identity, metric, and browser-sampling
     modules from `scripts/perf-repro/` (`scenario-transcripts.mjs`,
     `active-session-build.mjs`, `active-session-metrics.mjs`,
     `mixed-navigation-fixture.mjs`, `transcript-browser-probe.mjs`,
     `transcript-browser-metrics.mjs`, `transcript-browser-integrity.mjs`).
   - Remove the superseded `<= 5 ms` main, `<= 15 ms` process, `<= 1 ms`
     extra-tab, `<= 5 ms` browser-tab CPU gates **and** the hard `idle.rssMiB`
     gate from `scripts/perf-repro/active-session-metrics.mjs`, keeping CPU-ms
     and RSS as diagnostic telemetry, and update
     `active-session-metrics.test.mjs`.
3. **Retire completed-plan A/B models and superseded probes (preserving live
   dependencies):**
   - **Keep `antigravity-probe-support.mjs`** alongside
     `antigravity-log-census.mjs` (which dynamically imports it) unless/until
     the census dependency is migrated.
   - **Do not delete `conversation-acquisition.ts` in isolation:**
     `packages/server/src/conversation/conversation-reader.ts`,
     `conversation-source.ts`, and two test files depend on it. Retiring that
     legacy fallback remains outside the done bar (if done later, retire the
     complete legacy path and migrate unique test assertions together).
   - Retire the 9 client Plan 031 A/B benchmark models, 4 superseded server A/B
     benchmarks, and 16 remaining superseded one-off Plan 190 / Plan 195
     `scripts/perf-repro/` probes once Stages 1–6 lock in every retained
     assertion; clean up removed script entries in `package.json`.
4. **Keep canonical opt-in tools and controlled-host profiles:** preserve
   `scripts/perf-suite/`, `antigravity-log-census.mjs` +
   `antigravity-probe-support.mjs` + `antigravity-store-staging.{mjs,d.mts}`,
   `codex-complete-read-fallbacks.mjs`, `focused-watch-runtime.mjs` (macOS),
   `benchmark-safe-markdown.ts`, `benchmark-relay-json.ts`,
   `transcript-projection-benchmark.ts`, `request-census.mjs`, and the
   consolidated controlled-host scale/calibration profiles (`active-session`,
   `mixed-navigation`, `v0-scale`, `transcript-browser`).
5. **Narrow or retire stale gaps and scrub broken doc references:** update
   active doc links and narrow/close gaps per [Gap disposition](#gap-disposition)
   without prematurely closing gaps that retain unverified residuals.

**Verification:** `pnpm test`, `pnpm lint`, `pnpm typecheck`, and a link check
confirming no active doc, test, or `package.json` script points at a deleted
file.

## Gap disposition

Audit baseline: HEAD `002deb3a2` (rebased onto `ad098d494`). Gaps with remaining
residuals are explicitly **narrowed** rather than prematurely closed:

| Gap | Classification | Owner stage & action |
| --- | --- | --- |
| [sqlite-backed-cold-storage-startup.md](../../gaps/sqlite-backed-cold-storage-startup.md) | Narrowed (residual open) | Stage 7 (done): narrowed to the `SessionDiscoveryIndex` day files and startup reconciliation (two Codex store walks, provider reattachment, first wrapper build). |
| [session-catalog-rewrites-whole-generation-per-change.md](../../gaps/session-catalog-rewrites-whole-generation-per-change.md) | Narrowed (residual open) | Stages 4 & 5 (done): Tier-1 Antigravity and Tier-2 `forChangedPaths` landed. Stage 7 (done): narrowed to full rebuilds, checkpoint reconstruction, Grok activity's whole-store scan, and the provider lookups and grouping that still visit a whole store, some of them allowed by the nightly profile. |
| [active-session-tab-background-cost.md](../../gaps/active-session-tab-background-cost.md) | Narrowed (residual open) | Stage 7 (done): CPU-ms targets marked superseded by [performance-contract.md](../../topics/performance-contract.md); measurements moved to [a research record](../research/190-active-session-tab-background-cost.md); narrowed to whole-browser retention and six other unverified costs. |
| [blocking-work-off-the-event-loop.md](../../gaps/sketches/blocking-work-off-the-event-loop.md) | 3 direct SQLite opens; Shapes 2–4 deferred | Stage 2: close all three remaining main-thread provider-SQLite opens (`antigravity-summaries.ts`, `antigravity-db-errors.ts`, `codex-thread-index.ts` / `codex-spawn-index.ts`); keep Shapes 2–4 and per-provider worker pools explicitly deferred. |
| [sidebar-slow-after-server-restart.md](../../gaps/sidebar-slow-after-server-restart.md) | Hot-path blocker | Stages 4 & 5 (done): fixed `ProjectScanner` handover invalidation, unserialized `scheduleBackgroundValidation`, added retained Inbox coalescing, and ended Tier-2 sequential and per-project scans (Gemini's went with its removal in Plan 210); Stage 6: close once both nightly restart-herd gating and controlled-host restart verification pass. |
| [session-read-augment-takes-seconds-per-catch-up.md](../../gaps/session-read-augment-takes-seconds-per-catch-up.md) | Hot-path blocker (narrow after fix) | Stages 3 & 4: fix Claude augment cache misses on absolute/`~/` paths, emit unretained-miss diagnostics, and lock in `augment-cache-retention-budget.test.ts`; narrow to track slow **cache-hit** augment reads until verified clean. |
| `gaps/stall-recorder-idle-cost-and-rotation-stall.md` (closed) | Hot-path blocker (closed) | Stage 3: decoupled env switch (`YEP_STALL_PROFILE_MODE`), replaced always-on 30 s V8 rotation with lightweight watcher + lazy/opt-in profiling, and closed with deterministic + real-inspector tests. |
| [server-sqlite-statement-ceiling-has-no-headroom.md](../../gaps/server-sqlite-statement-ceiling-has-no-headroom.md) | Guardrail fix (narrowed) | Stage 4 (done): migrated catalog, summary, and issue stores to bounded `db.cached()`, preserved unique-live statement leak detection, added `db.cached()` retention tests and `statement-ceiling-loud-failure.test.ts`, and narrowed the gap to remaining fixed-set ceiling policy and `retained-session-query.ts` degrade paths. |
| `gaps/claude-index-tip-diverges-from-dag-on-forward-parent.md` (closed) | Hot-path blocker (closed) | Stage 4 (done): tracked durable unresolved forward parent UUIDs with progress-row parity, bounded `session-claude-resume-guard.ts` with structured fallback logging, and closed with tests. |
| `gaps/btw-aside-poll-reads-full-history.md` (closed) | Hot-path blocker (closed) | Stage 4 (done): switched `useBtwAsides.ts` to bounded `tailTurns` / `afterMessageId` preserving earlier turns, and closed with unit tests. |
| [transcript-watcher-delayed-publication.md](../../gaps/transcript-watcher-delayed-publication.md) | Hot-path blocker (narrowed) | Stage 4 (done): fixed continuous-write trailing-debounce starvation and macOS sibling-watch dropped writes, and narrowed the gap to the unreproduced native first-event delay. |
| `gaps/claude-discovery-large-first-record.md` (closed) | Hot-path blocker (closed) | Stage 4 (done): replaced the 256 KiB prefix cap in `readCwdFromSessionFile` with bounded streaming extraction up to 32 MiB and closed with tests. |
| `gaps/speech-vocabulary-scan-per-catalog-publication.md` (closed) / [vocabulary-learning-has-no-live-tail.md](../../gaps/vocabulary-learning-has-no-live-tail.md) | Outside done bar (opt-in) | Stage 7 (done): the first was already deleted by `170eaf5dc`; confirmed in code that the catalog walk reads only `readChanges` since its saved mark. Live tail stays deferred. |
| [conversation-window-acquisition-cost.md](../../gaps/conversation-window-acquisition-cost.md) | Narrowed (deferred except Antigravity v0 check) | Stage 4 verifies Antigravity v0 bounded window coverage; post-normalization slicing, `AbortSignal` plumbing, Tier-2 v0 acquisition, and coordinated retirement of `conversation-acquisition.ts` / `conversation-reader.ts` stay deferred outside the done bar. |
| [sqlite-cleanup-and-wins.md](../../gaps/sqlite-cleanup-and-wins.md), [all-sessions-search-index.md](../../gaps/all-sessions-search-index.md), [global-activity-stream-file-fanout.md](../../gaps/global-activity-stream-file-fanout.md), client typing polish gaps, research sketches | Outside done bar | Explicitly excluded in [performance-contract.md](../../topics/performance-contract.md#explicitly-outside-the-done-bar) (`gemini-project-map.json` bloat went with legacy Gemini in Plan 210). |

## Script consolidation summary

Audit baseline: 91 perf/benchmark/repro code and config files across four
directories (`scripts/perf-repro/`: 41, `scripts/perf-suite/`: 24 code/config
plus `README.md`, `packages/server/scripts/benchmark-*`: 14,
`packages/client/scripts/` perf/benchmark/probe/census: 12). Historical
`docs/research/190-*.evidence.json` files are preserved untouched.

| Directory & group | Count | Action | Unlocking stage |
| --- | ---: | --- | --- |
| `scripts/perf-suite/` core harness, drivers, config, ratchets, module tests | 24 | **Keep & extend:** wire `*.test.mjs` into `pnpm test`; add nightly mixed-provider scale, reload-herd, and barrier profiles. | Stages 1 & 6 |
| `scripts/perf-repro/` reusable fixtures, build identity, browser samplers, and controlled-host profiles | 20 | **Done:** seven shared modules and their two test files moved to `scripts/perf-suite/`, without the legacy CPU and `idle.rssMiB` gates. The controlled-host profiles (`active-session`, `mixed-navigation*`, `v0-scale`, `transcript-browser`) and `focused-watch-runtime.mjs` (macOS) stay. | Stages 6 & 7 |
| `scripts/perf-repro/` canonical opt-in compatibility & census tools (`antigravity-log-census.mjs`, `antigravity-probe-support.mjs`, `antigravity-store-staging.{mjs,d.mts}`, `codex-complete-read-fallbacks.mjs`) | 5 | **Keep** as opt-in local compatibility/census tools (`antigravity-probe-support.mjs` stays with `antigravity-log-census.mjs` until migrated); consolidate fallback matrix fixtures into Layer-1 tests. | Stage 7 |
| `scripts/perf-repro/` Plan 190 & Plan 195 one-off subsystem/discovery probes (`sidebar-refresh.mjs`, `session-collection-query.mjs`, `session-cold-state.mjs`, `project-card-counts.mjs`, `claude-durable-index.mjs`, `session-catalog-ownership.mjs`, `transcript-ingestion.mjs`, `transcript-replay-parity.mjs`, `issue-navigation*.mjs`, `codex-project-detail.mjs`, `antigravity-{native,writer,turn-end,long-input,scale-log}*.mjs`) | 16 | **Retired 2026-12-27.** The Antigravity log generator that server tests use stays in `packages/server/test/utils/`. | Done |
| `packages/client/scripts/long-session-perf-probe.ts` | 1 | **Deleted 2026-12-24:** hardcoded personal local session probe (1,490 lines). | Done |
| `packages/client/scripts/*benchmark*.ts` Plan 031 A/B models (9 files) | 9 | **Retired 2026-12-27.** Client unit tests already held each assertion. | Done |
| `packages/client/scripts/` active utilities (`transcript-projection-benchmark.ts`, `request-census.mjs`) | 2 | **Keep** (and carry projection work-count checks into transcript tests). | Stage 7 |
| `packages/server/scripts/benchmark-*` completed-plan A/B models (`benchmark-inbox-collection-walk.ts`, `benchmark-session-collection-generation.ts`, `benchmark-provider-catalog-adapters.ts`, `benchmark-version-route.ts`) | 4 | **Retired 2026-12-27.** | Done |
| `packages/server/scripts/benchmark-*` active PR gate & diagnostic utilities | 10 | **Audited 2026-12-27:** `benchmark-source-versioned-single-flight.ts` retired. `benchmark-safe-markdown.ts` (PR gate), `benchmark-relay-json.ts` and the targeted `catalog-identity`, `codex-child-projection`, `provider-model-route`, `provider-watch-startup`, `review-inbox` and `session-catalog` benchmarks stay; no work budget covers those six. | Done |
