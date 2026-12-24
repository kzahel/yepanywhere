# Reading saved session rows blocks the event loop, so every route waits

A small static artifact (one self-contained HTML file) took about 10 s to
appear on 2026-12-24. The page itself renders in 0.1–0.2 s and asks for
nothing else; the wait is for the first byte. Host load average was 55–73 on
16 cores.

| First byte | p50 | p90 | max |
|---|--:|--:|--:|
| Artifact page | 295 ms | 1,059 ms | 3,326 ms |
| `/health` at the same time | 95 ms | | 293 ms |

`/health` does no work, so its delay is the event loop's. Over 49 minutes the
server logged 245 `server_event_loop_stall` events: median 373 ms, worst
6,868 ms, with 431 slow session details and 169 slow session lists. The main
thread used 55–93% of a core.

In three stall profiles, 37–52% of the time was synchronous SQLite reads of
catalog rows: `RetainedSessionCollections.readRow` calls
`SessionCatalogService.readRow`
(`packages/server/src/services/SessionCatalogService.ts`), whose `withStore`
builds a new `SessionCatalogSqliteStore` for each row and prepares its SQL
again. The hot cache holds 256 rows, so a full list misses for most rows. The
stall profiler's own inspector `post` took another 18–46%, so profiling makes
stalls longer.

The 10 s case was reported, not captured; the worst measured stall was 6.9 s.
Host load adds to it, but the synchronous reads are ours.

Cheap fixes, in order: keep one store with its statements prepared; read the
rows of a list with one query instead of one each; then measure whether the
artifact route still waits. Not fixed in place because the work was on talk
pages in another project, and a restart is the user's to choose.

Related: `sidebar-slow-after-server-restart.md`,
`session-catalog-rewrites-whole-generation-per-change.md`.

Found 2026-12-24 while asking why a built talk was slow to open.
