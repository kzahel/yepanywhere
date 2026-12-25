# Content search misses what the user typed while Claude was working

Claude Code saves a prompt it takes in the middle of a turn only as an
`attachment` row of type `queued_command`, not as a `user` row. The text reader
behind content search and issue discovery
(`packages/server/src/sessions/issue-text-reader.ts`) skips those rows, so a word
the user typed only in such a message is not found.

The reader behind the [conversation file](../topics/http-api-v0.md#session-scope)
(`midTurnUserEntry` in `sessions/conversation-rows.ts`) already returns them.
Search does not use it because the text already indexed would lack them: it
needs a new index version and a rebuild for Claude transcripts, and a check
that opening such a match lands on the message.

Neither reader returns a prompt saved only as `queue-operation` records with no
attachment, which the conversation view does show. Current Claude always writes
the attachment (936 of 936 such prompts in the 174 newest transcripts here), so
this matters only for old ones.

Found 2026-12-25 while adding the scope read.
