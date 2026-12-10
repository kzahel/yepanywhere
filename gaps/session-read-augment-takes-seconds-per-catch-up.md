# A catch-up session read spends seconds augmenting, cached or not

A session read that returns rows spends nearly all its time in the phase the
route reports as `augment` (`packages/server/src/routes/session-detail-routes.ts`,
between `sliceEndMs` and `augmentEndMs`), which covers tool-result media
materialization, projection detachment, `augmentPersistedSessionMessages`
and overlay merging. Measured on 2026-12-10 against the live server at load
average about 33, repeating one incremental read from an hour-old cursor:

| Session | Messages | Body | Read | Augment | Augment cache |
|---|---|---|---|---|---|
| Codex, in turn | 231 | 0.94 MB | 18 ms | 2.5 s | 0 hit, 21 miss |
| same, repeated | 231 | 0.94 MB | 16 ms | 8.0 s | 22 hit, 1 miss |
| Claude, in turn | 244 | 1.19 MB | 2.0 s | 11.2 s | 0 hit, 10 miss |
| same, repeated | 244 | 1.19 MB | 4.3 s | 7.8 s | 0 hit, 10 miss |

Two things are unexplained. The Codex repeat was served almost entirely from
the augment cache and still took three times longer, so the time is not in
the cached work. The Claude repeat misses the same ten entries every time,
so those are either not retained or keyed on something that changes between
identical requests. Earlier totals of 14 to 25 s for the same requests were
observed minutes after a reload.

A tab catching up after a server reload, a sleep or a reconnect makes this
request, and several tabs make it together, which is the remaining cost of
the reconnect herd in `sidebar-slow-after-server-restart.md`. Identical
concurrent reads now share one run, which bounds the herd but not one read.

Not investigated further: profile the phase under load to separate CPU from
event-loop wait, then check why the Claude entries are never hits.

Found 2026-12-10 while re-timing session reads after making no-change reads
cheap.
