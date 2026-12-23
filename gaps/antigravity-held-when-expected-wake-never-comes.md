# An Antigravity session can stay held after its last child ended

When detached Antigravity work ends, YA expects the root to wake and reply, and
it holds the session with the reason `antigravity-detached-reply` until a fresh,
fully idle native summary settles that reply (`AntigravityRootActivity` in
[antigravity-root-activity.ts](../packages/server/src/sdk/providers/antigravity-root-activity.ts)).
If no wake comes, nothing writes a newer summary and nothing else ends the
wait. The session stays under Background with "Still running", its `agy` is not
reaped, and patient messages wait. The children themselves read correctly.

Seen with real sessions on 2026-12-23 (Gemini 4 Neon):

- Interrupting the parent while its only child ran: held in all three runs,
  once for more than 20 minutes.
- Without an interrupt: held at the end of three of eleven runs whose children
  all ended normally, one of them with a server restart in the middle.

Stopping the session ends it. The rule dates from f05d3d341 and was not changed
by the subagent status work. It was not fixed in place because dropping the
hold too early loses a real wake, which is what it protects
([overlapping wakes](antigravity-overlapping-wake-inbox.md)). An interrupt is
the clear case: the user stopped the turn, so a reply that YA only expects, and
has not seen begin, need not hold the session. The other case needs the native
summary's times compared with the expected wake first.

Found 2026-12-23 while verifying native subagent status with real sessions.
