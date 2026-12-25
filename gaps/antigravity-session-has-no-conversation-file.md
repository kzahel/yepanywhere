# A boss cannot read a whole Antigravity session

[Session scope](../topics/http-api-v0.md#session-scope) gives Claude, Codex and Pi
sessions a readable file with the whole conversation. For Antigravity
`conversationFile` is null, because `hasConversationFile`
(`packages/server/src/conversation/conversation-files.ts`) accepts only JSONL
transcripts, and Antigravity saves a SQLite database. The native record is of no
more use to the boss, which cannot read it as text.

What is left is the conversation read, which returns at most the latest 100
messages, within the last 2 compactions unless asked for more (up to 20). A boss therefore judges a long Antigravity
session by its end, where the original request is usually missing.

Fix: write the file from the rows the Antigravity reader already gives the
interface. Line references (`L120`) have no meaning there, so the file needs
another way to name an item, or none.

Seen 2026-12-25 by a boss with an Antigravity session under it.

Contributing-model: claude-opus-5-6
