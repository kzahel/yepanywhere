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

## What exists

`scripts/relocate-provider-store.py` (`plan`, `apply`, `undo`) does the move
and the rewrite together, with the server and provider stopped. It names no
table: it scans every text column of every database and every JSON file
under the data directory, rewrites values where the old directory starts a
path (a whole value, a part of a composite key, or a whole JSON string), and
leaves prose that mentions it. It backs up each file it rewrites, keeps the
original directory beside the link, and `undo` restores both.

Smoked 2026-12-10 on snapshot copies of this host's databases and a
stand-in store: 1,084 references rewritten in 19 columns of two databases
and one JSON file, none left; `undo` restored all three files to their
prior checksums; `apply` refused while a process held a file in the store.

## What is still unproven

- The real move has not been run, so nothing shows YA starting and resuming
  an Antigravity session afterwards.
- A scan cannot find a reference stored as a hash of the path. None is
  known.
- Values that record the configured spelling rather than the physical path
  (the Gemini directory in `project_discovery_state.source_key` and
  `indexes/project-scanner-cache.json`) are rewritten too. That is the safe
  direction: the mismatch makes YA rediscover once.
- Hosted provider runtimes outlive a server stop and keep the store open;
  `apply` refuses until they are stopped as well.
- Whether this belongs in the server, as a startup step that recognizes a
  relocated store, is undecided.

Opened 2026-12-10.

Contributing-model: claude-fable-5-2
