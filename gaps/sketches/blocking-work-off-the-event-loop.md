# The server does blocking storage work on its one request thread

Status: sketch; no design chosen and nothing implemented. User-directed,
2026-12-10: "we will definitely want a fundamental improvement /
restructuring."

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

## First step, if this is taken up

Shape 1, measured by the share of main-thread samples inside SQLite in the
stall profiles and by session-read time for an unchanged transcript, before
and after, under several catching-up clients. It is the smallest change that
establishes the worker interface, and it covers the databases whose
placement YA does not control. Shapes 2–4 are then a choice about how far to
take the same interface.

Opened 2026-12-10 after profiling slow session reads during a reload
catch-up.

Contributing-model: claude-fable-5-2
