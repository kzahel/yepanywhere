# Issue and PR background indexing is unsupported for Antigravity sessions

Background issue/PR reference scanning (`IssueIndexer`) only supports Claude and
Codex transcripts. Antigravity sessions are immediately marked
`unsupported` (`"Background acquisition unavailable"`), so Jira tickets, GitHub
PRs/issues, and Slack links mentioned in those sessions rarely show up in the
Chrome extension sidebar or Issues search unless their persisted transcript
happens to be fetched through `GET /api/projects/:projectId/sessions/:sessionId`
after the mention is written.

## Where

- `packages/server/src/services/issues/IssueIndexer.ts` (`drain`, lines 448–460):
  calls `this.deps.read(row, ...)` (`resolved?.source.reader.readIssueTextBatch?.(...) ?? null` in `packages/server/src/app.ts`, lines 3491–3503) and marks jobs `unsupported` when `readIssueTextBatch` is absent.
- `packages/server/src/sessions/issue-text-reader.ts` (`readIssueTextBatch`, lines 60–64):
  accepts only `provider: "claude" | "codex"`. Only `packages/server/src/sessions/reader.ts` (lines 320–324) and `packages/server/src/sessions/codex-reader.ts` (lines 811–832) implement `readIssueTextBatch`; `packages/server/src/sessions/antigravity-reader.ts` and the other non-Claude/Codex readers do not.
- `packages/server/src/routes/session-detail-routes.ts` (lines 1092–1100 and 762–913):
  viewed-window capture (`deps.onIssueWindow` → `issueIndexer.observe`) is the only fallback path and runs only on the file-backed `GET /sessions/:id` branch (not on the early `if (!session && process)` return and not on live SSE/WebSocket message streams).
- `packages/client/src/hooks/useSession.ts` (lines 1608–1622):
  owned live sessions stream messages over SSE/WebSocket and intentionally skip `GET /sessions/:id` refetches, so active Antigravity conversations are not indexed until reloaded or reopened later; sessions never opened in YA (CLI/IDE runs, spawned workers/subagents) and older messages outside the default 2-compaction tail window are never scanned at all.
- `packages/server/src/routes/session-content-search.ts` (lines 133–146):
  All Sessions content search depends on the same `reader.readIssueTextBatch` method and shares this Claude/Codex-only gap.
- `topics/issue-session-associations.md` (lines 55–58):
  currently documents background acquisition as Claude/Codex-only with viewed-window fallback for other providers.

## Observed evidence

In a live `discovery.sqlite` database with recent-sessions indexing enabled,
all 51 recent Antigravity index jobs were in state `unsupported`
(`"Background acquisition unavailable"`), and only 23 of those 51 had any
captured links (132 links, captured incidentally on later `GET /sessions/:id`
reads), compared to 1,763 indexed/partial Claude jobs and 696 indexed/partial
Codex jobs. `packages/server/src/sessions/antigravity-log-projection.ts`
(lines 851–887) already emits standard `user`/`assistant` messages that `visibleMessageText`
(`packages/server/src/sessions/message-text.ts`) extracts cleanly once loaded.

## Proposed fix

`readAntigravitySearchText` in
`packages/server/src/sessions/antigravity-search-text.ts` already does the
reading in step 1 for the v0 session search. It is not on the reader, so that
neither issue indexing nor All Sessions search changed with it.

1. Implement `readIssueTextBatch` on `AntigravitySessionReader` over
   `brain/<id>/.system_generated/logs/transcript_full.jsonl` using
   `readAppendSourceBatch` (with `parseAntigravityLogRecord` /
   `parseAntigravityUserRequest` projecting visible `USER_INPUT` and
   `PLANNER_RESPONSE` text), reusing the existing incremental byte-offset cursor
   and bounded read budgets.
2. Update `topics/issue-session-associations.md` (and `topics/all-session-content-search.md`
   if shared) once supported, and verify that existing `unsupported` jobs
   re-admit cleanly when `sourceVersion` advances or on an explicit/startup
   migration if needed.

Found 2026-12-10 while investigating why Jira issues and GitHub PRs from Antigravity sessions rarely appeared in the Chrome extension sidebar.
