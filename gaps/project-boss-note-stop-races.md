# Stop can lose a boss note, or deliver one that is out of date

Three short races remain in [what the boss is told](../topics/project-boss.md#what-the-boss-is-told):

- **Lost, Antigravity only.** The adapter takes a message off its queue and then
  waits for a read position, a configuration hold or a compaction before
  `session/prompt`. Stop in that time discards the message
  (`packages/server/src/sdk/providers/antigravity.ts`, "Stopped before it was
  sent"), but `Process` already counted its note as read. A boss start lost
  this way leaves a boss without instructions until its next compaction.
- **Out of date.** Stop being boss takes the start back only from YA's own
  queue. Once it is in the provider's queue, the session still reads that it is
  boss; its next message then says that it no longer is.
- **One empty turn.** The boss setting turned off while YA is starting a stopped
  boss to tell it news: the provider still gets the bare message, without the
  news, which stays owed (`Supervisor` asks again only before provider startup).

Fix for the first: have the adapter report the discarded input, and settle its
note as unread. The second would need removal from the provider queue, where the
start may already be joined to the user's text.

Found 2026-12-25 by an independent review of project boss sessions, which
reproduced both.
