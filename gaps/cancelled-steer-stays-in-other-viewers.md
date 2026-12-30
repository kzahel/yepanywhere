# A cancelled steer stays on screen in a second viewer of the session

Cancelling an unread steer emits `inputs-cancelled`, which `packages/server/src/subscriptions.ts`
does not forward. Only the page that cancelled removes the row. Another open page
keeps it until a reload. When the steer was one of several joined in a turn, that
page shows the old turn and also what remains of it.

The remaining turn's echo is also appended to the replay buffer, after input sent
later, until the provider reads each and `InputOrder` places them.

Possible fix: forward `inputs-cancelled` with its ids and have
`packages/client/src/lib/sessionDetail/sessionStreamEvents.ts` drop those rows.
Older clients ignore an unknown event, so no capability is needed.

Found 2026-12-30 by the independent review of steering queued messages.
Contributing-model: opus-5.6
