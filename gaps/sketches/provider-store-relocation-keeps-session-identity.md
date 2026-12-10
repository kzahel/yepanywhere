# Moving a provider's store to another disk orphans its saved sessions

Status: sketch; nothing implemented. Raised 2026-12-10 when the user
proposed moving Antigravity's storage from an NFS home to local disk behind
a same-path symlink, to end file-lock round trips on the event loop
([blocking work](blocking-work-off-the-event-loop.md)).

## Why the symlink alone is not enough

YA identifies a native session by family, id and the store's physical
directory, resolved through symlinks so that a mutable link cannot redirect
a launch ([session identity](../../topics/session-identity.md)). A moved
store therefore has a new scope even when the old path still reaches it:

- `session_identities.native_scope` holds the old directory for every bound
  Antigravity session (118 rows on this host, all
  `/home/graehl/.gemini/antigravity-cli/conversations`), and
  `session_catalog.location_path` holds 80 file paths under it.
  `native_session_allocations` and `session_summary_scopes` carry scopes
  too.
- `validateAntigravityResumeSource`
  (`packages/server/src/sdk/providers/antigravity-resume.ts`) rejects a resume whose saved `storageScope` differs from the
  current one: "Antigravity continuation requires its original native store
  and project".
- Discovery under the new scope would meet ids already bound under the old
  one, the conflict shape fixed for link-spelled projects in `fb8716bc0`.

Launch pinning adds a layout rule: the physical scope must end in
`antigravity-cli/conversations`, and its grandparent is passed to `agy` as
`--gemini-dir` and `GEMINI_HOME` (`pinAntigravityLaunchToScope`). Linking
only `antigravity-cli` would start `agy` in a profile directory that lacks
the rest of `~/.gemini`. The whole `~/.gemini` has to move together (17 GB
here).

## What is needed

A server-owned relocation step that, with the server stopped or at startup,
proves the old scope now resolves to the new one and rewrites every stored
scope and path for that family in one transaction, with the database backed
up first. Then the filesystem move is a short script: refuse while any `agy`
process or job under the store is running, copy, verify, rename the
original aside, link.

Until that exists, the move trades slow reads for sessions that cannot be
resumed and may be duplicated or withheld in lists.

Opened 2026-12-10.

Contributing-model: claude-fable-5-2
