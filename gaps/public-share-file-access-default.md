# Public session shares lack a server switch for linked files

Intended behavior (owner direction, 2026-10-15): by default a session share
lets its viewers open everything the transcript shows as viewable — user
attachments, agent-viewed images, and project path links — with a server
setting to turn file access off.

The [public projection](../topics/project-path-links.md#public-shares)
now supplies the file grants. There is still no server setting to disable
them. A live file request checks at most 16 older pages beyond the recent
window. A viewer reading further back can see a link that no longer opens.

Reported but not yet reproduced: on kzahel's yepanywhere.com shares, project
relative links do not open for graehl as a viewer. Possibly a server setting on
that instance or a version difference. Diagnose against a
real share before changing the rule. Widening authorization is
security-relevant, so it needs its own commit and reasoning in
`topics/relay-origin-and-share-gating.md`.

Found 2026-10-15 while fixing public-share attachment thumbnails.
