# v0 conversations order unsaved live rows by arrival

`experimental/conversation-source.ts` appends live rows the file read lacks in
the order `Process` emitted them. That is wrong in two cases:

- **A steer shown before the reply it interrupted (all providers).**
  `Process.queuePreparedMessage` publishes the steer's echo before calling the
  provider's steer function. A reply already being generated arrives after it,
  so v0 returns that reply under `agent:<steer id>` until the turn settles and
  the file is read again. Nothing `Process` publishes says when a provider took
  a steer: Pi's `onNativeInputConsumed` reports that Pi accepted it into its
  queue, and a repeated echo is swallowed as a duplicate. The rows alone cannot
  tell a reply already in flight from an answer to the steer.
- **Rows from before a compaction shown after it (Claude, Codex).** With
  `tailCompactions=1` the durable window starts at the boundary, so replayed
  rows older than it are not listed there and are appended after it. This
  lasts while they are in the replay window or an open follow holds them. Pi
  avoids it by placing rows by time (`experimental/pi-live-handoff.ts`).

For the first, publish steer consumption from each provider through `Process`
(Pi reports a user `message_start`) and order the echo there. This belongs with
[durable user-turn identity](provider-user-turn-durable-identity.md), since the
event has to name the YA prompt it consumed; Pi's now does (`yaMessageId`). For the second, leave out rows
older than a window whose prefix was omitted; check provider timestamps first.

Found 2026-12-22 while fixing Pi's live-to-saved handoff.
