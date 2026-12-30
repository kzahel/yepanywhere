# Cancelling all of an unread turn can leave the session busy with nothing to do

At a turn's end YA hands the next queued message to the provider and marks the
session in-turn. If every message of that new turn is cancelled before the provider
reads it, no turn starts and no result follows. The session stays in-turn, and
messages still in YA's queue wait for a turn end that does not come.

`ProcessInputDelivery.cancelUnconfirmedSteerMessage`
(`packages/server/src/supervisor/process-input-delivery.ts`) releases only a turn
end that `SteerHandoff` held for a steer. The window is short, since a provider at
rest reads its queue at once.

Possible fix: hold the boundary in `SteerHandoff` while a turn-end delivery is
unread, so that taking it back releases it. A worker that refuses the delivery must
not release it that way: the message is queued again, and it would be offered and
refused without pause.

Found 2026-12-30 by the independent review of steering queued messages; older than
that change.
Contributing-model: opus-5.6
