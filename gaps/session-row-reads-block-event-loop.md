# Slow transcript polls and a cold index still hold up every other route

A small static artifact took about 10 s to appear on 2026-12-24, with host
load 55–73 on 16 cores. Its page asks for nothing else, so the wait was for the
first byte: p50 295 ms, p90 1,059 ms, max 3,326 ms, while `/health`, which does
no work, took 95 ms. The routes waited for the event loop.

The first reading blamed one SQL statement per catalog row. That was true of
the server measured then, but its statements have since been cached: all 2,124
rows now take 25 ms one at a time and 22 ms in one query, so batching them was
not worth doing. What profiles and a copy of that database showed instead is
fixed: billing events read with every list row (migration 48), all draft
receipts counted on every draft save (one 2.2 s stall), and the stall
profiler restarting every 30 s while armed (0.2–0.3 s each).

At load 1.5, on the build from before those three fixes, the artifact route
answered in 0.6 ms p50, 0.7 ms p90, 26 ms p99 and 269 ms max over 437 requests.
**Still to measure:** the same at a load like the first one, after a restart
onto the fixes.

Still open, from the same logs:

- **Transcript polls that return nothing.** From 2026-12-23 17:00 to
  2026-12-24 20:45, 4,745 Antigravity detail requests from 11 sessions were
  logged as slow (median 966 ms, p90 3.8 s), and 3,578 returned no message.
  Claude had 2,075, of which 1,297 returned none. Most of the time is `readMs`
  or `augmentMs`. A poll with nothing new should not reread the transcript.
  The timings include waiting for the event loop, so profile one before
  choosing a fix.
- **Startup.** In the first 20 s after a restart the list index is rebuilt if
  its checkpoint is not valid: claiming it took 1.1 s and replacing it 1.3 s,
  each in one step, mostly waiting for the disk (135 ms with warm pages). See
  `sidebar-slow-after-server-restart.md`.

Found 2026-12-24 while asking why a built talk was slow to open.
