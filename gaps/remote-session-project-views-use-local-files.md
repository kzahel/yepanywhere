# File links in a retired SSH session open local files

SSH execution was removed on 2026-10-26, so no new session can hit this. A
session that ran over SSH before then stays readable, keeps its saved
`executor`, and refuses execution with HTTP 410. Its file links do not know
that: `SessionFilePathLink` passes only `sessionMetadata.projectId` to
`FilePathLink`, and `/api/projects/:projectId/files` reads the local
`project.path`. A path printed by the remote session therefore opens whatever
local file has the same path, with nothing saying it came from another machine.
Raw media, downloads, diffs, blame and copied viewer links start from the same
local project.

Reading the remote tree is no longer wanted; the SSH transport is gone. The
remaining fix is to be explicit: when the session has an `executor`, render its
paths as plain copyable text, as `SessionFilePathLink` already does without a
project, or open the viewer with a clear "this file was on `<executor>`"
refusal. Cover a retired session whose path also exists locally with different
contents. Project-level Source Control may stay local
([remote executors](../docs/project/remote-executors.md)).

Not fixed during the removal because it concerns old transcripts, not
execution.

Found 2026-08-20 while verifying provider-gated remote executor options.
Narrowed 2026-12-24 to retired sessions after the SSH removal.
