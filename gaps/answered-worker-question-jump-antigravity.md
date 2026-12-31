# Following the icon of an answered Antigravity or Grok question does not scroll to it

The question icon on a boss's page opens the worker with `?ask=<messageId>:<index>`.
Antigravity and Grok previews take that id from the provider's log, and a live
transcript names the same message otherwise. `findQuestionTarget` in
`packages/client/src/lib/asyncQuestions.ts` bridges the two with the title and
time that `questionTarget` in `lib/workerQuestions.ts` copies from the session's
question preview. The preview is gone once the question is answered, so the link
then opens the session at its end instead of at the question.

Hovering is not affected: the server finds the message by the title in the log
(`packages/server/src/sessions/logged-ask-title.ts`).

Not fixed in place because it needs the id of the live row in the client.
`ask-context` already returns it as the matched message's `id`; the link could
use it once the context was read.

Found 2026-12-31 while giving an icon to boss questions that name a session only
in words.
