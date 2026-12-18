# The server does blocking storage work on its one request thread

Status: Shape 1 completed 2026-12-18. Shapes 2–4 remain deferred pending
post-fix stall evidence (user-directed, 2026-12-10).

## Problem

Every request, stream frame, timer and promise continuation in the server
runs on one thread. The SQLite adapter is synchronous by contract
([required SQLite](../../topics/required-sqlite.md)), so a statement holds
that thread until SQLite returns, and so does every `*Sync` filesystem call
(118 call sites in `packages/server/src`). While one runs, nothing else in
the server runs.

Two effects make this worse than the blocked time itself:

- An `await` resumes when the loop next reaches it, not when its I/O
  finishes. A handler written as hundreds of sequential awaits pays the
  current loop delay once per step, so a 30 ms mean delay turns half a
  second of work into many seconds.
- A blocking call that sleeps (a file lock on a network filesystem) costs
  wall time with almost no CPU, so the process looks idle while it is
  saturated.

Evidence, 2026-12-10, load average 27–67 on 16 cores, several clients
catching up after a server reload. The three stall profiles under
`{dataDir}/logs/stalls/` hold 60 s of main-thread samples, captured only
around stalls of a second or more, so they describe bad moments:

| Main-thread share | Caller | Database |
|---|---|---|
| 20% | `AntigravitySummariesReader` (`readColumns`, `readRelationshipSnapshot`) | provider's, on NFS |
| 14% | `synchronize` in `services/retained-session-query.ts` | YA's, local disk |
| 12% | `save` in `services/session-query-checkpoint.ts` | YA's, local disk |
| 2–3% | `accessSync` | filesystem |

Session reads whose content was already known to the server took 7–25 s in
that window
([augment gap](../session-read-augment-takes-seconds-per-catch-up.md)). The
target the user set the same day: facts the server already holds are
returned in under 4 s.

## What has been done instead

Point fixes that keep work off the thread by not doing it: reuse of
Antigravity lineage snapshots while the database files are unchanged
(`c09e99925`), one shared Pi directory scan (`1342d92e6`), polled reads that
no longer call the provider (`35617c74e`). Each removes one caller. None
changes the rule that any new synchronous query lands on the request
thread, which is how the next one will arrive.

## Candidate shapes

Not exclusive, and ordered by how much they restructure.

1. **Worker for provider-owned databases.** One worker thread owns the
   read-only connections to Antigravity, Codex state and OpenCode stores.
   The request thread sends a named query and awaits rows. These readers
   suit it: they never write, they share no transaction with YA's own
   database, and they sit wherever the provider put them, which YA cannot
   require to be local disk. The existing synchronous functions move as
   whole units, so "one snapshot, no intervening await" still holds inside
   the worker.
2. **Read worker for YA's own database.** WAL allows reader connections
   beside the single writer, so list and catalog reads could run on a
   worker's own connection while writes stay where they are. The request
   thread stops paying for `synchronize`-style reads but still pays for
   writes such as checkpoint `save`.
3. **Storage service.** All SQLite access behind an asynchronous message
   interface; the request thread opens no database. Transactions become
   procedures that run inside the service. The largest change: every
   caller of the synchronous adapter changes shape.
4. **A second process.** Catalog, discovery and scanning in their own
   process beside the one that serves requests and streams, as provider
   runtimes already are
   ([reload-safe provider runtimes](../../topics/reload-safe-provider-runtimes.md)).
   Isolates CPU as well as blocking, and survives a request-server reload.

Yielding between slices on the same thread is not on the list: it bounds
CPU bursts but cannot interrupt a call that is asleep on a lock.

## Constraints a design has to meet

- A database handle belongs to one thread. Each worker opens its own
  connection and prepares its own statements, which bears on
  [statement ceiling headroom](../server-sqlite-statement-ceiling-has-no-headroom.md).
- Results cross threads by copy. Large row sets need paging or a transfer
  format, or the copy becomes the new cost.
- Several readers rely on a synchronous check-then-read with no await in
  between, for example `readVerifiedDescendantsSync` in
  `sessions/antigravity-reader.ts`, which verifies storage scope and reads
  lineage in one step. Moving the read behind an await must not reopen that
  window: the scope check has to travel with the read.
- Caches on the request thread are invalidated by events on that thread. A
  worker's answer can be older than an invalidation that arrived while it
  ran, so answers need a version the caller can compare.
- The adapter runs on Node, Bun and the desktop runtime. Worker support and
  SQLite availability inside a worker must hold on each.
- Existing precedents for worker hosts: `highlighting/highlight-worker-host.ts`
  and `watcher/FocusedDirectoryWorker.ts`.

## What this does not fix

- A host with more runnable work than cores still deschedules the request
  thread. That stretches everything and needs no blocking call.
- Long sequential await chains still multiply whatever loop delay remains.
  They need batching where they are found, as the Pi scan did.

## Landed 2026-12-10 (highest-value slice)

1. **WAL + `synchronous=NORMAL` and SQLite API ergonomics (`9d1087dba`).**
   `discovery.sqlite` and `cache.sqlite` previously ran in rollback-journal
   (`DELETE`) + `synchronous=FULL`, taking 2–3 synchronous `fsync()` calls per
   commit on the event loop. Switching to WAL + `NORMAL` (safe on local disk,
   which startup already enforces) cut 100 local-disk write transactions from
   64.0 ms to 0.5 ms (128×). Added connection-owned LRU statement caching
   (`db.cached(sql)`) and `db.readTransaction()` (`BEGIN DEFERRED`) to
   `@yep-anywhere/shared/sqlite`.
2. **Eliminated per-read write churn in `RetainedSessionQuery` and
   `SessionQueryCheckpoint` (`773d6dfef`).** Unchanged live-session list/inbox
   reads previously opened a write transaction, ran `api.set` writes, and
   ran a separate `checkpoint.save` write on every poll, plus awaited
   `readRow` + `projectCatalogIdentities` serially per live session. Skipping
   unchanged writes before opening a transaction, skipping unchanged
   checkpoint saves, caching checkpoint statements, and batching live-session
   row/identity reads cut 50 unchanged `sidebar()` polls (500 sessions, 20
   live) from 50 write transactions / 2,050 write statements (248.9 ms) to 0
   write transactions / 0 write statements (77.4 ms).
3. **Shape 1 — dedicated provider SQLite worker (`93d9aabef`).** Added
   `storage/provider-sqlite-worker-host.ts` and `storage/provider-sqlite-worker.mjs`
   (Node `node:sqlite` + Bun `bun:sqlite`, built-ins only, stall-recycled and
   idle-retired) and moved request-thread reads for Antigravity
   (`conversation_summaries.db`, keeping directory scope check + single-snapshot
   traversal atomic inside the worker), Codex (`state_5.sqlite` change hints
   and thread locator, `thread_history_1.sqlite` hardware-key status), and
   OpenCode (`opencode.db`) off the event loop. Under a simulated ~68 ms slow
   provider query, main-thread 5 ms timer ticks rose from 0 to 15 with 2.1 ms
   p99 event-loop delay; 5 cold reads of the live NFS Antigravity DB dropped
   max event-loop delay from 5.1 ms to 2.4 ms.
4. **Async executable probes (`5fcb100a8`).** Replaced `accessSync` on async
   Claude and Antigravity PATH/executable checks with `fs.promises.access`,
   and added a 2 s env-keyed cache for Antigravity runtime resolution.

## Remaining provider reads moved off-thread (2026-12-18)

[Plan 204 Stage 2](../../docs/tactical/204-performance-lock-in-and-cleanup.md)
moved the live Antigravity summaries tracker, per-conversation error and
terminal reads, and Codex spawn-edge lookups to the shared SQLite worker.
The [barrier test](../../packages/server/test/perf-budgets/provider-sqlite-event-loop-budget.test.ts)
holds a SQLite query while retained requests complete. Other provider queries
wait in FIFO order until release or the 15-second stall recycle.

## Deferred (Shapes 2–4)

Shapes 2 (read worker for YA's own DB), 3 (full async storage service), and 4
(second process) remain deferred to avoid cross-thread cache-coherency and
async-transaction complexity while local NVMe reads are sub-millisecond.
Revisit only if post-restart stall profiles still show YA-local SQLite scans
or CPU-bound discovery dominating main-thread samples.

Opened 2026-12-10 after profiling slow session reads during a reload
catch-up.

Contributing-model: claude-fable-5-2
Contributing-model: 4-neon-high
