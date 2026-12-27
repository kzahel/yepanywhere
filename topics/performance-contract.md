# Performance Contract

Topic: performance-contract

Status: active contract (adopted 2026-12-18). This document owns Yep Anywhere's
durable performance stance, provider tier boundaries, finite "definition of
done" bar, and three-layer enforcement model. Concrete implementation slices,
test file paths, internal symbols, and rollout choreography live in
[Plan 204](../docs/tactical/204-performance-lock-in-and-cleanup.md).

Terminology used throughout performance documentation:

- **Tier 1 / Tier 2** refer strictly to **provider classes** (bounded full
  contract vs. non-toxicity contract).
- **Layer 1 / Layer 2 / Layer 3** refer strictly to **enforcement layers**
  (PR gates, nightly hosted scale checks, and live-host tripwires).

## Stance and supersession

Yep Anywhere's binding performance invariant is **asymptotic flatness paired with
user-visible responsiveness and retention budgets**:

> Answering an eligible question about a session's history costs in proportion
> to the answer, not the session's length. Keeping lists, indexes, and live
> views current costs in proportion to what changed, not to how many sessions or
> projects exist. Slow or hostile provider storage must never stall the event
> loop or unrelated user traffic.

Measured surveys showed per-write CPU fluctuating by roughly 2× with host load
and fixed framework/React overhead, and 60 Hz presentation (`16.7 ms`) does not
require aggregate browser CPU per append to fit inside 5 ms. Real user pain
comes from `O(corpus)` or `O(history)` work amplification, main-event-loop
stalls, uncoalesced reconnect herds, and storage contention blocking unrelated
views.

### Disposition of Plan 190 targets

Every target in [Plan 190](../docs/tactical/190-active-session-cost-at-scale.md#targets)
has an explicit status under this contract:

| Plan 190 target | Status under this contract |
| --- | --- |
| Server main-thread CPU per write (`<= 5 ms`) | **Superseded** — diagnostic attribution telemetry only. |
| Server process CPU per write (`<= 15 ms`) | **Superseded** — diagnostic attribution telemetry only. |
| Each further open tab (`<= 1 ms` more per write) | **Superseded** — diagnostic attribution telemetry only. |
| Browser tab work per write (`<= 5 ms` / `<= 1%` core) | **Superseded** — diagnostic attribution telemetry only. |
| Requests per write per tab (0 list reloads; <= 1 pushed change or small incremental fetch) | **Retained** as work-amplification budget. |
| Event-loop delay p99 (`<= 50 ms`) | **Retained** as controlled-host responsiveness budget. |
| Write to visible in open tab (`<= 250 ms` p95, 0 missing) | **Retained** as controlled-host interaction budget. |
| Sequential typing (`<= 100 ms` per key) | **Retained** on controlled hosts; exact prefix retention, focus, and input identity mandatory in all environments ([sequential typing latency](ui-testing.md#sequential-typing-latency)). |
| Warm list page or Inbox (`<= 10 ms` server time, paged) | **Retained** as controlled-host server budget. |
| Cold open of a long session (`<= 300 ms` server time) | **Retained** for eligible indexed/bounded Tier-1 history on a controlled host (see [Provider tiers](#provider-tiers)). |
| Restart with nothing changed (~1 s usable lists; 0 rescan) | **Retained** as controlled-host target, alongside a separate **under 4 s recovery budget** for already-known facts under load. |
| Idle server memory (~300 MiB at 50,000 sessions) | **Diagnostic RSS baseline** on the controlled-host fixture; separated from enforceable cache/DOM retention bounds below. |

Legacy pass/fail threshold checks (including the four CPU targets and idle RSS)
remain in the opt-in Plan 190 metrics helper until updated by
[Plan 204](../docs/tactical/204-performance-lock-in-and-cleanup.md).

## Provider tiers

Providers are governed by two explicit tiers:

| Tier | Providers | Binding contract |
| --- | --- | --- |
| **Tier 1** | Claude, Codex, Antigravity, Pi (eligible history paths) | **Full bounded contract on eligible ordinary paths:** bounded history windows (`O(window)` for tail/older pages and previews; `O(delta)` for unchanged/append catch-up; zero unrelated transcript-body reads on warm open, unchanged follow, or known-file append), store-scoped discovery and keyed SQL catalog updates (including scoped change reconciliation and bounded live-owner windows), all provider-owned SQLite reads/writes off the main event loop, shared work per request key and source version, explicit named-reason complete reads recorded in [provider history facts](provider-history-facts.md#consumers), and scale-invariant work budgets enforced on every PR. |
| **Tier 2** | Copilot, OpenCode, Grok | **Non-toxicity contract:** must never block server startup, retained sidebar/Inbox readiness, or Tier-1 operations; must never multiply scans by project count across populated or empty projects (`O(sessions)` per store, never `O(projects × sessions)`); must never rescan a whole store on unrelated writes or single-file edits (empty scopes reuse settled results, changed paths drive scoped updates); must never freeze the main event loop (off-thread SQLite where applicable, bounded read concurrency); and reconnect herds must not multiply scans or queue work by client count. User-opened Tier-2 session detail and hover-preview reads may remain whole-file unless that provider is promoted to Tier 1. |

### Eligible ordinary paths versus permitted exceptional reads

Tier-1 guarantees distinguish three acquisition states:

1. **Warm process or cold process with existing on-disk cache/index (eligible
   ordinary path):** warm open, unchanged follow, known-file append, and
   cold-process open of already-indexed Claude transcripts, eligible uncompressed
   Codex rollouts above the small-rollout threshold with sufficient compaction
   boundaries and a valid summary hint, or Antigravity brain logs must scale as
   `O(window)` / `O(delta)` with zero unrelated transcript-body reads and zero
   full-catalog materializations.
   Pi qualifies bounded tail opens, turn selection, recent-anchor catch-up
   and same-version older pages on verifiable linear stretches. A catch-up
   reads through the anchor's preceding user turn or compaction to reconstruct
   tool state. Model and context usage can extend that walk within its existing
   budget. Byte cuts preserve an older cursor even when fewer compactions fit.
   Known Pi file changes publish point catalog updates with zero unrelated
   header reads. This history qualification uses deterministic work counts.
2. **Cold index or genuinely unseen history (permitted one-time build):** the
   first read of an unseen Claude file streams once to build its durable index;
   a cold-process open of an unmemoized Codex rollout with fewer than the
   requested compaction boundaries scans once to memoize its boundary positions.
3. **Permitted deliberate complete reads:**
   - Explicit `fullHistory=1` requests, public shares, exports, and maintenance
     diagnostics.
   - Instruction restoration on resumed launches, and explicit fork/clone
     copies.
   - Explicit user restart and handoff source loading.
   - Claude exceptional rewind/branch selection, and Claude resume-guard safety
     fallback when bounded branch traversal cannot certify safety.
   - Codex rollouts at or below the small-rollout threshold (`<= 4 MiB`),
     missing or stale Codex summary hints, Codex reference-backed forks,
     rollouts with fewer than the requested compaction boundaries, old or
     unknown cursors, results needing omitted tool context, oversized final-turn
     launch-settings recovery (beyond the tail byte budget), and compressed
     Codex rollouts (streamed line-by-line, still `O(history)`).
   - Pi transcripts at or below 256 KiB, stale or unobserved page anchors,
     layouts with branch jumps, effort retries, unresolved tool dependencies
     or no safe boundary inside the page budget, unresolved model, usage or
     title evidence within the bounded reads, and rewind projections.
     A Pi preview may return unknown after 4 MiB and has no complete fallback.

Every permitted exceptional or complete read must carry an explicit acquisition
mode and reason at the reader boundary, appear in
[provider history facts](provider-history-facts.md#consumers), and carry
reason-specific regression coverage so an ordinary path cannot silently fall
back to a full read.

## Definition of done

Performance work for the current scale-ownership effort is **done** when all four
measurable criteria below hold simultaneously:

### 1. Zero unapproved `O(corpus)` or `O(history)` hot-path violators

- Every eligible Tier-1 ordinary path scales with the requested window or
  changed bytes/records across independent session-population and history-length
  axes, verified by both work counts and index-backed SQL query plans.
- Every permitted exceptional or complete read is enumerated in
  [provider history facts](provider-history-facts.md#consumers) and tagged with
  its acquisition mode and reason at the reader boundary.
- Every Tier-2 provider satisfies the [non-toxicity contract](#provider-tiers).
- Zero production provider-owned SQLite opens run on the main event loop.

### 2. Measurable acceptance budgets across five operational regimes

| Regime | Measurable acceptance criteria |
| --- | --- |
| **Startup and reload** | Controlled-host restart with unchanged stores reaches usable retained lists within ~1 s with zero full-store rescan; restart recovery under load returns already-known facts within 4 s (certified on a controlled host, not from noisy hosted-runner diagnostic timings). Across a 20-client reconnect herd carrying saved cursors, identical request keys coalesce to a single execution per key and source version across retained sidebar, retained Inbox, and session detail catch-up, including staggered arrivals and source-version transitions. |
| **Session open and switch** | Retained sidebar switch stays `<= 200 ms` p95 with reused retained layer identity. Warm paged list and Inbox server time stays `<= 10 ms` on controlled hosts. Eligible Tier-1 cold-process open stays `<= 300 ms` server time on controlled hosts and maintains a `<= 1.2×` native-byte scaling ratio across 1× vs. 10× backing history length. |
| **Active streaming, typing, and retention** | Controlled-host write-to-visible stays `<= 250 ms` p95 with zero missed or duplicate markers, zero list reloads, at most one incremental fetch or pushed update per write, and event-loop p99 `<= 50 ms`. Sequential typing stays `<= 100 ms` per keystroke on controlled hosts with zero dropped or corrupted prefixes, stable focus, and stable input identity in all environments. Enforceable retention bounds (distinct from the ~300 MiB diagnostic RSS baseline): on the fixed qualification fixture across `>= 3` repeated open/append/evict cycles, process caches stay within declared entry/byte ceilings with flat post-GC retention (zero monotonic growth), active-window trimming keeps mounted DOM rows within the render-window ceiling, and repeated identical catch-up reads produce zero unexpected augment cache misses. |
| **Idle quiescence** | Over a settled 30–60 s idle observation window with zero file or client activity: zero full-store scans, zero SQLite write transactions, zero per-session or per-project timers ([architecture mandates](architecture-mandates.md)), zero self-induced periodic profiler stalls, and quiet-host maximum event-loop delay `< 50 ms`. |
| **Hostile or slow storage** | While one provider discovery pass or provider-SQLite query is held behind an explicit barrier, the **main event loop and all non-provider-DB / retained list and detail requests** still complete before barrier release without event-loop freeze. Because provider-owned SQLite currently shares a single-worker FIFO with a 15 s stall recycle, distinct queued provider-DB jobs complete cleanly after barrier release or worker recycle (cross-provider-DB worker isolation is not claimed today and remains an explicit follow-up only if measured contention warrants it). Once storage unblocks, queued updates drain to fresh state within a `<= 5 s` deadline (784 ms at most in the first hosted run) with zero leaked processes or handles. |

Every controlled-host qualification run must use a fixed, versioned fixture and
record host capacity, CPU pressure, memory/swap headroom, phase work counts,
latency distributions, and RSS attribution
([measurement hosts](performance-regression-suite.md#performance-measurement-hosts)).

### 3. Always-on Layer-3 live-host tripwires

Live servers continuously emit lightweight, structured warnings for slow routes
and phases, unexpected full-read fallbacks, unretained augment misses, slow
provider-SQLite worker jobs, and event-loop stalls without self-induced 30 s
profiling pauses, and expose existing in-memory cache/worker/catalog metrics on
maintenance `GET /status`. All diagnostics obey the privacy contract in
[server performance observability](server-performance-observability.md#performance-events):
never persist raw filesystem paths, command lines, credentials, or transcript
content; identify provider databases by bounded logical identifiers.

### 4. Automated Layer-1 and Layer-2 lock-in plus runtime/platform qualification

Deterministic Layer-1 work-budget tests, SQL plan assertions, and static
structural guards run on every PR; the scheduled Layer-2 mixed-provider scale,
reload-herd, and slow-storage workflow runs nightly on GitHub Actions free
hosted runners; and focused runtime/platform qualification covers Node and Bun
SQLite parity, macOS focused-watch behavior, and Windows watcher/locking
behavior (preserving the documented Windows Antigravity cold-history
limitation). Remaining blockers tracked in
[Plan 204](../docs/tactical/204-performance-lock-in-and-cleanup.md) are closed or
explicitly narrowed with verified evidence.

## Explicitly outside the done bar

Stop here once the four criteria above hold. Do not block completion on:

- **Superseded Plan 190 CPU-ms micro-targets:** `<= 5 ms` server main-thread
  CPU/write, `<= 15 ms` process CPU/write, `<= 1 ms` per extra tab, and
  `<= 5 ms` browser tab work/write remain diagnostic telemetry only.
- **Explicit user restart and handoff source loading:** low-frequency
  user-initiated actions (restart, fork, handoff, rewind, clearloop); the
  associated hover-preview fallback applies only to Tier-2 readers without a
  bounded latest-excerpt path.
- **Opt-in speech vocabulary re-paging and live-tail ingestion:** default-off
  feature whose catalog walk is already incremental from its saved cursor
  ([vocabulary live tail](../gaps/vocabulary-learning-has-no-live-tail.md)).
- **All-sessions full-text search index:** separate downstream project
  ([all-sessions search index](../gaps/all-sessions-search-index.md)).
- **Post-normalization v0 slicing, cancellation plumbing, Tier-2 v0 bounded
  acquisition, and retiring the legacy conversation-acquisition fallback:**
  Claude and Codex v0 conversation reads are already bounded upstream, and
  Antigravity v0 conversation window behavior is verified under Plan 204; these
  remaining follow-ups stay deferred
  ([conversation acquisition](../gaps/conversation-window-acquisition-cost.md)).
- **Whole-file Tier-2 session detail and hover-preview reads:** Copilot,
  OpenCode and Grok may read whole transcripts on explicit user open unless promoted to Tier 1.
- **Compressed Codex compact-tail windows:** compressed rollouts already stream
  line-by-line; a compact-tail index is deliberately not built
  ([provider history facts](provider-history-facts.md#delivery-order)).
- **YA-owned SQLite worker/process splits (Shapes 2–4) and per-provider SQLite
  worker pools:** WAL+NORMAL, zero-write unchanged polls, and the shared
  off-loop provider-SQLite worker satisfy the bar unless live-host tripwires
  demonstrate YA-DB or cross-provider-DB contention
  ([blocking-work sketch](../gaps/sketches/blocking-work-off-the-event-loop.md)).
- **Client typing edge-case polish outside the server-scale bar** (early typing
  before transcript load, older-page prepend, queued compaction, large-draft CI
  latency, settings-search reconnect, Android emulator input budgets) and
  routine storage/JSON hygiene ([sqlite cleanup](../gaps/sqlite-cleanup-and-wins.md))
  unless an item violates Tier-1 flatness or Tier-2 non-toxicity.

## Three-layer lock-in architecture

Performance is enforced across three complementary layers. Each layer states
what is **enforced today** separately from **pending work tracked in
[Plan 204](../docs/tactical/204-performance-lock-in-and-cleanup.md)**.

### Layer 1 — Every PR (fast, deterministic, zero timing flake)

- **Enforced today:**
  - Static guardrails in `pnpm lint`: timer-ownership ledger
    ([architecture mandates](architecture-mandates.md#timer-ownership)),
    provider-SQLite worker boundary guard (`pnpm provider-sqlite:check`), and
    the shrink-only hot-path synchronous fs/subprocess ledger
    (`pnpm sync-io:check`).
  - Performance-suite harness module unit tests wired into root `pnpm test`.
  - Deterministic Layer-1 work-budget and invariant suites in `pnpm test`
    (`packages/server/test/perf-budgets/` and `packages/shared/test/`):
    - `sqlite-hot-path-budget.test.ts` (N=20 vs. N=500 + 20 live: zero write
      locks/transactions on unchanged polls, O(1) reads, bounded appends,
      index-backed `EXPLAIN QUERY PLAN` with zero full-table `SCAN`s),
      `statement-ceiling-loud-failure.test.ts`, and
      `sqlite-cached-retention.test.ts`.
    - `tier1-bounded-history-budget.test.ts` (1× vs. 10× history `<= 1.2×` on
      Codex, Antigravity including v0 conversation window, and Claude warm
      tail/catch-up/hover/bounded resume guard, plus reason-specific
      exceptional-read regression coverage).
    - `reconnect-herd-coalescing.test.ts` (20-client coalescing across
      retained sidebar, retained Inbox, and session detail including staggered
      arrivals, source-version changes, append-during-held-read, and distinct
      principal/queue isolation).
    - `augment-cache-retention-budget.test.ts` (Claude augment retention on
      absolute and `~/` paths), `provider-sqlite-off-loop-budget.test.ts`
      (controlled-barrier off-loop provider SQLite progress and shared-FIFO
      recovery), `antigravity-catalog-change-budget.test.ts`, and
      `antigravity-live-window-budget.test.ts`.
    - `tier2-non-toxicity-budget.test.ts` (Grok, OpenCode and Copilot with 50
      sessions per store and 20 empty projects: zero provider file calls,
      database queries and repeated row resolutions on warm retained
      sidebar/Inbox reads, one Grok store walk for all project readers and one
      more for ids it does not have,
      bounded Copilot scan concurrency, and reported single-session changes
      that equal a full rebuild and cost the same in a store of 5 sessions as
      of 50, except that an OpenCode database change compares every session one
      query returns). It also covers YA activity as production reports it: on
      an OpenCode session it reads only the database, and on a Grok session it
      still scans the whole store
      ([gap](../gaps/session-catalog-rewrites-whole-generation-per-change.md)).
  - Fast UI and rendering PR gates in CI: retained-sidebar switching (retained
    layer identity and `<= 200 ms` p95 switch), safe Markdown scaling (`< 40×`
    median growth 16→256 KiB), E2E and Vitest browser sequential-typing gates,
    and client render-window/active-window trim unit tests.

### Layer 2 — Nightly GitHub Actions free runners and manual dispatch

- **Enforced today:**
  - The [nightly profile](performance-regression-suite.md#layer-2-nightly-profile),
    scheduled daily and available as `profile: nightly-scale`. All five jobs
    passed on their first hosted run,
    [52008652775](https://github.com/kzahel/yepanywhere/actions/runs/52008652775)
    (2026-12-26), which set their hang ceilings:
    - Mixed-provider scale across all Tier-1 and Tier-2 providers with fixed
      offered work across 1k→10k sessions and 1→100 MiB history, a genuine
      persisted-state backend restart with a 20-client reconnect herd, an explicit
      slow-storage barrier with `<= 5 s` queue-drain verification, `>= 3`
      repeated retention cycles, and a compact built-client Chromium leg.
    - Noise-tolerant gating: **hard-fail** on correctness, missed/duplicate
      updates, work counts, retention bounds, surviving processes, missing
      evidence, and coarse hang ceilings, whether or not the runner qualifies for
      timing; record wall-clock latency, CPU, event-loop delay, capacity, and RSS
      as **trend/advisory telemetry**.
    - Focused runtime and platform qualification covering Node and Bun SQLite
      parity, macOS focused-watch behavior, and Windows watcher/locking behavior.
  - Manual dispatch runs of the performance workflow's four timing ratchets
    (`profile: manual-ratchets`), plus opt-in controlled-host qualification
    runs on registered
    [performance measurement hosts](performance-regression-suite.md#performance-measurement-hosts).
- **Pending in Plan 204 (Stage 6):** controlled-host restart verification.
  Hosted timings do not certify the restart budgets.

### Layer 3 — Live-host dogfood and production tripwires

- **Enforced today:**
  - Slow-route warnings on Inbox, global sessions, and session detail;
    `Server-Timing` clocks on sidebar and session detail (`ya-trim` when a
    trimmed window was served, excluded from `ya-augment`); reader/watcher slow
    warnings; 60 s resource-sample telemetry; decoupled stall recording
    (`YEP_STALL_PROFILE_MODE`) using a lightweight event-loop delay watcher plus
    lazy/opt-in V8 CPU profiling (Node) without 30 s rotation pauses;
    stall-timeout recycles on the provider-SQLite and highlight workers; and
    baseline cache/worker/watcher/relay metrics on maintenance `GET /status`.
  - The always-on
    [slow-work and fallback warnings](server-performance-observability.md#slow-work-and-fallback-warnings):
    phase breakdowns on Inbox and session lists, slow project and v0 reads,
    logged `503` conversation timeouts, read mode and unretained augment
    causes on slow details, full-read fallbacks with their reason, slow and
    failed provider-SQLite work under logical database names, slow project
    discovery (`project_scanner_slow`), slow or recovered retained list queries
    (`retained_query_slow`), and slow or recovered catalog work; with worker,
    catalog, index and highlight-cache counters on maintenance `GET /status`.

### Regression-response rule

Whenever a real-world stall, Layer-3 tripwire, or user-reported performance
incident is diagnosed, **add a deterministic Layer-1 work-budget or invariant
regression test** reproducing the root work amplification or event-loop block
before closing its `gaps/` entry. A one-off timing measurement does not close a
performance regression.

## Related documents

- [Plan 204 — Performance lock-in and cleanup](../docs/tactical/204-performance-lock-in-and-cleanup.md)
- [Provider history facts and queries](provider-history-facts.md)
- [Performance regression suite](performance-regression-suite.md)
- [Server performance observability](server-performance-observability.md)
- [Architecture mandates](architecture-mandates.md)
- [UI testing — sequential typing latency](ui-testing.md#sequential-typing-latency)
