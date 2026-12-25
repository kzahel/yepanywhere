# Content search misses what the user typed while Claude was working

Claude Code saves a prompt it takes in the middle of a turn only as an
`attachment` row of type `queued_command`, not as a `user` row. The text reader
behind content search and issue discovery
(`packages/server/src/sessions/issue-text-reader.ts`) skips those rows, so a word
the user typed only in such a message is not found.

The reader can return them with its `midTurn` option, which the
[v0 scope read](../topics/http-api-v0.md#session-scope) uses. Turning it on for
search is not done here because the text already indexed would lack them:
it needs a new index version and a rebuild for Claude transcripts, and a check
that opening such a match lands on the message.

Found 2026-12-25 while adding the scope read.
