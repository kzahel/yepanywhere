# An open child page stops following a child that is resumed after it settled

`useProviderChildSessionContent`
([hook](../packages/client/src/hooks/useProviderChildSessionContent.ts))
listens for changes only while the loaded child reports running or pending.
When a parent gives a finished child more work (a Codex follow-up turn, a
resumed Claude subagent), a page that is already open keeps showing the
settled transcript until it is reloaded.

The server reports the change: the child summary's live `status` returns to
`running`. The cheap fix is for the page to request one read when that status
turns to `running`, after which its ordinary watching resumes. It was not
fixed in place because plan 208 step 1 covers the server; the client reads the
summary status from step 3 on.

Found 2026-12-23 while correcting child page status (plan 208 step 1).
