# Public session shares lack a server switch for linked files

Intended behavior (owner direction, 2026-10-15): by default a session share
lets its viewers open everything the transcript shows as viewable — user
attachments, agent-viewed images, and project path links — with a server
setting to turn file access off.

The [public projection](../topics/project-path-links.md#public-shares)
now supplies the file grants. There is still no server setting to disable
them. A live file request checks at most 16 older pages beyond the recent
window. A viewer reading further back can see a link that no longer opens.

Diagnosed (2026-12-27): on macOS (`darwin`, including kzahel's MacBook) and
Windows (`win32`), project-relative public-share file reads (`strictProjectFileAccess: true`),
live render-asset reads, and live file shares all return `404` by design because
`openProjectRelativeFile()` in `packages/server/src/utils/projectFileAccess.ts`
uses Linux `/proc/self/fd` directory-descriptor traversal and fails closed
elsewhere (see [path-check-races-folder-swap.md](path-check-races-folder-swap.md)).
Enabling project-relative public-share file reads on macOS or Windows requires
either native `openat(2)`-equivalent traversal or an explicitly reviewed
containment design documented in `topics/relay-origin-and-share-gating.md`.

Found 2026-10-15 while fixing public-share attachment thumbnails.
