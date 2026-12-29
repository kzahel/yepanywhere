# Long Claude and Codex sessions sort by when they were created

The sidebar orders sessions by the reader's last message
([ordering](../topics/sidebar-session-ordering.md)). For a long transcript the
server often has no `lastHumanTurnAt`, because the list reads only the ends of
the file (`packages/server/src/sessions/claude-summary.ts:289`,
[contract](../topics/session-catalog-observation.md)) and the last human turn
lies in the middle. A browser that did not send that message then falls back to
`createdAt` (`packages/client/src/hooks/useSidebarSessionOrder.ts:62`).

On graehl's server, of the newest 500 rows, 32 of 43 Claude rows and all 28
Codex rows had no `lastHumanTurnAt`. A session its boss was working with that
day (`6c952cfa`) sat at the bottom of the boss's folder.

Likely fix: keep the time of a human turn when YA delivers it, in the session's
metadata or catalog row, so no transcript has to be searched. Not done here
because it changes what the catalog stores.

Found 2026-12-29 while making a boss's folder list its whole roster.
