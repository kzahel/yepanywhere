# A session can be made boss without the API connection it needs

The boss prompt tells the session to use `$AGENT_YA_V0_URL` and its two
companions. **Make project boss** accepts a session that does not have them and
says nothing. That happens when:

- the session was launched before Agent API discovery was turned on;
- it is a Codex session outside Bypass permissions, whose sandbox blocks the
  socket; or
- it is sandboxed.

The prompt then gives the boss the reason and the remedy to pass on, but only
after the user has set it up. With agent server access on, a boss can also find another way in: seen
2026-12-25, an Antigravity boss used `ya-v0` over `$AGENT_SERVER_URL`. That route
does not say which session is calling, so a session it starts has no creator, is
**not listed under the boss**, and does not get the worker launch defaults.
(Antigravity outside Bypass permissions was refused the connection then; it no
longer is.)

Fix: when a session without the connection is made boss, say so there, with the
reason, and offer to stop and resume it where that would help.

Contributing-model: claude-opus-5-6
