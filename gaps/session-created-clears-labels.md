# A session-created event clears labels it never carries

`applySessionCollectionCreated` in
`packages/client/src/lib/clientSummaryState.ts` passes the event's session
through `wholeRowSessionLabelFields`, which reads missing labels and Inbox
visibility as cleared. No server emitter puts either field on that event
(`Supervisor.emitSessionCreated`, `ExternalSessionTracker`,
`SessionIndexService.emitBackgroundIndexChanges`), so an event for a session
already known to have labels removes them until the next list or Inbox read. A
background index pass can emit one for an existing session. The row
`useGlobalSessionsFeed` prepends for the same event has the same effect.

Custom titles already treat this source as unknown
(`CUSTOM_TITLE_COMPLETE_SOURCES` in `clientSummaryMetadataMerge.ts`). The cheap
fix is to decide label omission by the same source set. It was left alone
because the adjacent work was limited to custom titles.

Found 2026-12-23 while fixing cleared custom titles in the client summary store.
