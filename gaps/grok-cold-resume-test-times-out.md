# The Grok cold-resume test can exceed its time limit

`packages/server/test/sessions/session-identity-acp-resume.test.ts` allows
15 s. On the development host on 2026-12-23, at load averages of 8 to 25 on
16 cores, it took between 9 and 25 s across eight runs with a 90 s limit,
passing every time. Under its own limit it failed three times out of three,
one of them alongside other suites.

Not diagnosed: which step takes the time. One session-detail request in a
failed run spent 2.1 s in `projectMs`, which may be a project scan.

Next: time the steps before raising the limit, since a slow project lookup
would also slow a real resume.

Contributing-model: claude-opus-5-6
