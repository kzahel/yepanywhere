# Glossary activation-settlement test counts four observations on macOS

`packages/server/test/projects/projectGlossarySubscriptionManager.test.ts`,
case `drains an observation queued at activation settlement before readiness`,
fails deterministically on a macOS workstation: line 954 expects
`glossaryIndexService.getObservedGlossaryPaths` to be called 2 times and it is
called 4 times. It failed in the full `pnpm test` run and in three isolated
runs of that file at `08beb6d22`. The same commit's Linux main CI passed the
server unit suite, so the extra observations look platform- or
environment-dependent (for example a real watcher or path event the fixture
does not isolate) rather than a change in the subscription manager.

Not fixed in place: it was found while releasing the Android app, which does
not touch server code. Start by logging the call sites of the two extra
observations on macOS; keep the assertion that a queued observation drains
before readiness.

Found 2026-12-07 while running the full unit suite for the Android production
release.
