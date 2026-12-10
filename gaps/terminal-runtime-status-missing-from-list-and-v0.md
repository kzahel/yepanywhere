# Terminal `providerRuntimeStatus` is omitted from `/api/sessions`, `/v0`, and Inbox `needsAttention`

Live and cold-recovered terminal `ProviderRuntimeStatus` (such as HTTP 429
`rate_limit` / quota exhaustion for Claude, Codex, and Antigravity) is surfaced
on session detail (`GET /api/projects/:projectId/sessions/:sessionId`),
`/api/processes`, SSE `provider-runtime-status-changed`, and live/retained
`/api/inbox` rows, but remains invisible on three list/automation surfaces:

- `/api/sessions` (`packages/server/src/routes/global-sessions.ts`) does not
  expose `providerRuntimeStatus`, so sidebar / All Sessions rows cannot badge
  rate-limited or failed sessions.
- `/v0/servers/{serverId}/sessions` (`packages/server/src/core-api/`) does not
  expose `providerRuntimeStatus`, so API supervisors and recovery scripts
  cannot query which sessions stopped due to quota exhaustion without scanning
  individual conversation transcripts.
- `/api/inbox` (`packages/server/src/routes/inbox.ts`, lines 563–591) only
  places `pendingInputType` in Tier 1 (`needsAttention`) and reads
  `providerRuntimeStatus` from `Supervisor`'s in-memory map
  (`packages/server/src/supervisor/Supervisor.ts`, lines 733–736), so
  quota-stopped sessions sink out of Tier 1 and lose their inbox badge after a
  server restart (cold DB recovery only runs per-session in
  `session-detail-routes.ts`).

Not fixed alongside Antigravity terminal status reporting because extending
`/v0` contracts, sidebar item payloads, and Inbox tiering involves cross-provider
API/compatibility and UX decisions.

Found 2026-12-10 as the narrower cross-provider remainder when closing
`gaps/antigravity-quota-exhausted-unreported.md`.
