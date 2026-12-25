# Opening a file waits for the whole session catalog to reconcile

`ProjectScanner.listProjects` awaits `catalogProjects.read(true)`, which waits
for a running session-catalog reconcile. After a restart on a loaded host the
first one took 248 s (27 adapters, 3,655 rows). Link discovery no longer waits
for it, but `resolveAllowedFilePath` and `resolveAllowedDirectory`
(`packages/server/src/routes/local-resource-policy.ts`) still do, so opening a
linked file in that period can pass the client's two-minute request deadline.
Other request paths call `listProjects` too, among them `inbox.ts`,
`recents.ts`, `global-sessions.ts` and `file-owner.ts`; which of them can block
a visible view has not been checked.

Possible fix: accept a file inside a retained project at once, and wait for
complete discovery only before refusing one. That changes an access decision's
evidence, so it needs its own review.

Found 2026-12-25 while fixing session loads that waited on the same reconcile.
