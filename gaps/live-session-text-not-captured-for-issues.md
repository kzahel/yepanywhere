# Live session text gets no issue links until its transcript is read again

In the default **Viewed session windows** scope, `IssueIndexer.observe`
(`packages/server/src/services/issues/IssueIndexer.ts`) captures references
only from `GET /api/projects/:projectId/sessions/:sessionId`. A session YA owns
streams its new messages and does not repeat that read, so an issue first named
in a live reply or a live blocking question stays plain text until the session
is opened again. An issue the session already named links at once, and
**Sessions active recently** scope captures the saved transcript soon after.

It matters most for a blocking question, which the user reads and answers while
nothing else triggers a read. The independent review of the question links
reproduced it: the pending-input route returned a question naming a new key and
no evidence was stored until the same tool call passed through `observe`.

Possible fix: queue the session's saved tail for capture when an owned turn
ends or starts waiting for input. Reading the saved copy keeps message identity
the same as in a later read, so mentions are not counted twice. The client must
then recheck, since `useSessionIssues` stops after a bounded number of tries.

Related: [Antigravity background indexing](issue-indexing-unsupported-for-antigravity.md).

Found 2026-12-30 while linking issues in question text.

Contributing-model: opus-5.6
