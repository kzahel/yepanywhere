# Search can index a new Codex session's first prompt twice

Codex saves a prompt as a user row and then an event that marks it as the
user's. Until a session's first such event, `readIssueTextBatch`
(`packages/server/src/sessions/issue-text-reader.ts`) takes every user row for
the user's. If a read ends between the first row and its event, the next batch
returns the event as a second message, and context rows read earlier stay in the
index. The window is short and only in a new session.

`readConversationRows` had the same fault and now reads the file again from the
start when the first event appears. Search could do that by returning
`restarted: true`.

Found 2026-12-25 by review of the conversation file.
