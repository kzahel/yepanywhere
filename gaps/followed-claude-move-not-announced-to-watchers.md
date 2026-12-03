# Followed Claude moves: unannounced to watchers, unindexed lookup

When the catalogue follows Claude's move of a transcript into or out of a
worktree's folder ([Claude transcript relocation](../topics/session-identity.md#claude-transcript-relocation)),
only the identity binding changes, and two consumers lag it. A focused
session watch that reattaches to the new file snapshots it without emitting a
change, so an open viewer can miss the update that coincided with the move
until the next append. A pending nested-harness hint keyed by its saved source folder stops
progressing when that folder changes. Publish a binding-change notification
to both (`FocusedSessionWatchManager`, `NestedHarnessRelationshipService`).

Discovery of a Claude row with no binding in its own folder looks up that
native id across the family (`lookupViewerNative`), which the existing
`(native_family, native_scope, native_id)` index serves only by family. A
review measured 3.4s for 1,000 such rows against 20,000 bindings, a one-time
cost when a large external store is first imported. An
`(native_family, native_id)` index needs a discovery schema migration, which
an older server refuses to open, so it was not added with this change.

Found 2026-12-03 by review of the change that follows Claude worktree moves.
