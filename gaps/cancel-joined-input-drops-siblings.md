# Cancelling one message of a joined turn also drops the others

With a batch window above 0, messages from one sender join into one provider
message. While Claude has not read it, cancelling one of them removes the whole
joined message. `POST /inputs/{id}/cancel` answers with only the id that was
named, so its caller does not learn that the siblings are gone too.

- `ProcessInputDelivery.cancelUnconfirmedSteerMessage`
  (`packages/server/src/supervisor/process-input-delivery.ts`) removes by
  `tempId`, and `MessageQueue.removeByTempId` matches any member of the join.
- `prepareCancel` (`packages/server/src/core-api/native-session-inputs.ts`)
  returns `{ cancelled, inputId }`.

A joined turn-end delivery already did this before delivery deadlines existed, so
it was left out of that change. The composer's cancel shares the code and may rely
on removing the whole bubble.

Cheap fix: `ProcessDeferredQueue.recentlyPromoted` still holds the original
entries until the provider reads them. For a v0 cancel, put the siblings back at
the front of the queue and drop only the named one.

Found 2026-12-30 by the independent review of delivery deadlines.
Contributing-model: opus-5.6
