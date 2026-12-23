# A delayed first read can show a replayed Codex command twice

Trimmed conversation loading only. The server keeps the last two minutes of a
window whole, because a live stream may still deliver those calls again and a
Codex call has other IDs live than saved. The client opens its stream before it
reads the window, and keeps what the stream replays until the window is loaded.
The server measures the two minutes from the newest message at the time of the
read. So if a call finished 25 seconds before the view opened, and the read is
answered 100 seconds later while the turn goes on, the client holds the replayed
call and receives the saved one trimmed.

`reconcileCodexToolMessages` in
[codexToolReconciliation.ts](../packages/client/src/lib/codexToolReconciliation.ts)
never pairs a call that was loaded trimmed, because a live call that looks the
same is normally another run. Both rows then show, each with its own correct
output. Hydrating the saved one does not help: `_loadedTrimmed` stays on it. The
duplicate lasts until the live copy is dropped, as when the session is opened
afresh.

A longer live edge only makes this rarer. Before the experiment is qualified,
use evidence instead: the boundary at which the stream's replay began, sent with
the window request so that the server keeps everything after it whole, or an
identity the provider gives both copies.

The rule is `LIVE_EDGE_MS` in
[conversation-window-trim.ts](../packages/server/src/sessions/conversation-window-trim.ts).

Found 2026-12-23 in an independent review of plan 199, step 3.
