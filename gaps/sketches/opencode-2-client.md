# Choose a client for OpenCode 2

OpenCode 2 may let YA attach directly to its background daemon. It may also
expose a non-console API through a regular OpenCode client process. Find out
which responsibilities the official client handles before choosing. Among
paths that reliably preserve session behavior, prefer the one that leaves
less code in YA. A process per session is acceptable.

The [2.2.5 probe](../../topics/provider-refresh.md#opencode) observed a
background service and an asynchronous prompt receipt. It did not establish
how a third-party client should discover or authenticate to an existing
service. Check the current 2.x release in an isolated profile. For each
supported interface, identify who handles event subscription, replay after
disconnect, pending permission requests and cancellation.

Run a scripted turn with a real tool call, then disconnect after prompt
acceptance. On reconnect, check that YA can tell whether the input ran,
recover the output once, answer a pending request, and resume the same
native session. Interrupt one of two active sessions and close YA's
connection while the other client continues. For a shared daemon, also
verify that stopping YA leaves the daemon and its other sessions running.

Keep the [1.x compatibility defect](../opencode-2-unsupported.md) separate
from this integration choice. The existing 1.x provider uses its own server.

Requested 2026-12-09 during the provider refresh.
Contributing-model: 6.2-Astra
