# The Inbox warning names no withheld session

When the catalogue withholds a native observation that conflicts with a saved
binding, the Inbox, All Sessions and recents only report `complete: false`
and the generic `refreshError` ("Some Inbox entries may be missing or out of
date"). The warning persists until the conflict is resolved, and nothing in
the UI says which session is affected or offers a way to open it. The server
log now records each withheld observation once
(`session_identity_observation_withheld`, with native id, observed and bound
folders and reason), so an operator can find it there.

A verified Claude worktree move, the common cause, no longer conflicts
([Claude transcript relocation](../topics/session-identity.md#claude-transcript-relocation)).
Remaining causes are duplicate same-id transcripts, a stale copy left beside
the bound one, and Claude moving a transcript to a directory unrelated to the
saved project (for example `/cd`).

Naming the sessions needs a response field older clients ignore and a client
fallback. That is a [compatibility review](../topics/server-capabilities.md#minimum-compatibility-horizons)
needing maintainer approval of the release corpus, gate and fallback before
the contract changes. Expose the public id, title and saved project of each
affected session (never raw native paths), let the banner link to it, and keep
the generic text for servers without the field.

Found 2026-12-03 while making YA follow Claude worktree moves.
