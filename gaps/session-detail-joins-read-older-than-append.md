# A session-detail catch-up can be answered from before the append it follows

`sharedConcurrentGet` (`packages/server/src/routes/shared-concurrent-get.ts`),
which wraps the session-detail route, joins any identical request to the read
already in flight. It does not compare source versions. If the transcript grows
after that read loaded it, a client that asks next, for example because it was
told about the append, receives the older body with no new messages. It then
stays behind until something else makes it read again.

Reproduced at the route: hold the first client's `ClaudeSessionReader.getSession`
after it returns, append one row, then request the same
`?tailTurns=5&afterMessageId=...`. The late client gets an empty delta. Each
retained list route instead starts a second run for callers that arrive after
the first began, and answers them correctly.

This also misses the reload criterion in `topics/performance-contract.md`, one
execution per key *and source version*. `BoundSessionReads` underneath already
keys its reads by file version, but the outer wrapper hides that from the
joining request. Fix: let callers join only a read that has not started, as
`RetainedSessionQuery.runShared` does, or add the source version to the key.
Then extend the session-detail case in
`packages/server/test/perf-budgets/reconnect-herd-coalescing.test.ts` with an
append during the held read. Not fixed here because the session-detail route
belonged to a parallel Plan 204 slice.

Found 2026-12-24 while adding reconnect-herd coalescing tests (Plan 204 Stage 4.2).
