# HTTP v0 API cannot resume stopped sessions

`POST /v0/servers/{serverId}/sessions/{sessionId}/inputs` (`createInput`) only
delivers input to an incumbent active native owner and returns
`409 session_not_running` when the session is stopped
(`packages/server/src/core-api/session-commands.ts:393-398`,
`packages/server/src/core-api/native-session-inputs.ts:236-242`,
`packages/server/src/core-api/contracts.ts:583`). `createSession` only creates
new sessions, and `/v0` exposes no resume operation.
[HTTP API v0](../topics/http-api-v0.md#remaining-decisions) currently defers
this as a remaining decision (*"Stopped sessions keep `409 session_not_running`
unless a later decision allows patient input with explicit resume."*).

Because of this, an operator or orchestrating agent with explicit management
authority (`management: true`) cannot continue sessions that stopped due to a
server crash, failed reload, idle reap, or hard abort (see also
[v0-blocking-questions-need-a-launch-policy.md](v0-blocking-questions-need-a-launch-policy.md))—even
though it can already inspect those sessions, read their transcripts, and send
prompts while they are running.

What a v0 resume path needs to settle:

- **Explicit resume intent.** Either a dedicated
  `POST /v0/servers/{serverId}/sessions/{sessionId}/resume` operation or an
  explicit opt-in field on `createInput` so callers that require incumbent-owner
  delivery still receive `409 session_not_running` unless they ask to resume.
- **Preserved session settings and routing.** Resuming through v0 should inherit
  the session's stored provider, project, model, thinking, permission mode, and
  direct/AAR routing rather than silently falling back (see
  [resume-without-provider-falls-back-to-default.md](resume-without-provider-falls-back-to-default.md));
  any disallowed or unimplemented overrides should fail explicitly before
  admission.
- **Idempotency, capacity, and receipts.** Share `Idempotency-Key`,
  process-lifetime receipt tracking, and native admission/capacity checks so
  retries do not double-resume a session or bypass launch limits.
- **Authority and peer capability gating.** Require the same explicit
  session-command/management authority as `createSession`/`createInput`, and
  advertise the operation in `capabilities.operations` for peer routing.

Found 2026-12-09 while trying to continue three in-turn sessions stopped by a
dev-reload startup crash.
