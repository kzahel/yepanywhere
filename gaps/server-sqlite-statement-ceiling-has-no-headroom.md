# The server's test statement ceiling still counts its fixed statement set

`packages/server/vitest.config.ts` sets `YEP_SQLITE_STATEMENT_CEILING=64`
(`topics/required-sqlite.md`). It exists to catch SQL prepared once per call,
but it counts every live `prepare()` statement, so a store that correctly keeps
one per SQL spends it too. The largest fixed sets left on the discovery
connection are `SessionCreationStore`, `SessionIdentityStore`,
`SessionRelationshipStore`, `vocabulary-database` and `session-last-seen`.

`test/sessions/session-native-allocation.test.ts` once sat at exactly 64. It
now passes at 56 and fails at 50, because the catalog, summary and issue stores
use the connection's bounded `cached()` statements. Eight or more spare slots
is margin, not a rule: enough new fixed statements will reach 64 again without
any defect. The remedy then is `cached()`, not a higher ceiling. Making the
ceiling fire on repeated SQL instead of on the total stays a maintainer choice.

A breach during a catalog refresh now fails every later retained list read
(`statement-ceiling-loud-failure.test.ts`). Consumers with their own
catch-and-degrade path outside that owner, such as
`reportRetainedQueryFallback` callers in `retained-session-query.ts`, still
log a warning and answer from less.

Found 2026-11-11 while diagnosing the CI failure of
session-native-allocation.test.ts on 8e0e5e279. Narrowed 2026-12-24 by Plan 204
Stage 4.8.
