# Antigravity quota exhaustion is hidden as a normal idle turn with `providerRuntimeStatus: null`

When an Antigravity (`agy acp`) session hits HTTP 429 `RESOURCE_EXHAUSTED` /
`QUOTA_EXHAUSTED`, Yep Anywhere surfaces no terminal runtime status, composer
banner, inbox/sidebar warning, or `/api/processes` / `/v0` error signal. Every
affected session transitions cleanly to `state: "idle"` /
`liveness.derivedStatus: "verified-idle"` with `providerRuntimeStatus: null`,
indistinguishable from a turn that completed normally. Finding and resuming
seven quota-stopped Antigravity sessions required scanning every session's
transcript messages for `⚠ Individual quota reached`.

This violates the contract in
[provider-runtime-status.md](../topics/provider-runtime-status.md): terminal
provider failures must remain distinguishable from assistant transcript content,
survive the lifecycle that owns them, and tell the user that the turn stopped
and will not retry automatically.

## Where and what happens

1. **Live turn-end DB error recovery is skipped because `agy acp` emits the
   quota warning as `agent_message_chunk`.**
   - In `conversations/<nativeId>.db`, `agy` writes a structured
     `step_type = 17` (`ERROR_MESSAGE`) row whose `step_payload` protobuf
     contains `code: 429`, `status: "RESOURCE_EXHAUSTED"`,
     `reason: "QUOTA_EXHAUSTED"`, `model`, `quotaResetDelay`,
     `quotaResetTimeStamp`, `retryDelay`, and the user message
     (`"Individual quota reached. Please upgrade your subscription to increase your limits. Resets in ..."`).
     It does not append that error to
     `brain/<nativeId>/.system_generated/logs/transcript.jsonl`.
   - On ACP, however, `agy acp` also streams
     `\n⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in ...\n`
     as an `agent_message_chunk` and resolves `session/prompt` without a
     JSON-RPC error.
   - `antigravity-transcript.ts` converts `agent_message_chunk` into a plain
     `type: "assistant"` message and sets `transcript.endedWithAssistantText = true`.
   - `packages/server/src/sdk/providers/antigravity.ts` (lines 1415–1428) gates
     `publishUnloggedAntigravityTurnErrors(...)` on
     `!transcript.endedWithAssistantText`, so the live turn never reads or
     publishes the `step_type = 17` error row. The quota failure remains only as
     an ordinary assistant chat bubble.
2. **`Process.observeProviderRuntimeStatus` ignores Antigravity.**
   - `packages/server/src/supervisor/Process.ts` (lines 2008–2076) handles
     `ProviderRuntimeStatus` only for Claude (`claude.system.api_retry`,
     `claude.assistant.api_error`, `claude.system.local_command.compaction`) and
     Codex (`codex.error`, `codex.app_server_process`).
   - Even when `antigravity.ts` (line 1456) or
     `packages/server/src/sessions/antigravity-db-errors.ts` (line 431) yields
     `type: "error"`, `Process` leaves `providerRuntimeStatus` as `null` — so
     `MessageInputToolbar.tsx`, `InboxSessionMetadata.tsx`,
     `ProcessInfoModal.tsx`, `RestartSessionModal.tsx`, `/api/processes`, and
     `provider-runtime-status-changed` SSE events never show `"Stopped · Rate limit"`
     (`kind: "terminal"`, `reason: "rate_limit"`).
   - Related: [antigravity-outage-ends-turn.md](antigravity-outage-ends-turn.md)
     covers missing `retrying` status during network/AAR outages, but not
     terminal `QUOTA_EXHAUSTED` / `step_type = 17` reporting.
3. **`decodeAntigravityErrorStepPayload` discards structured quota metadata.**
   - `packages/server/src/sessions/antigravity-db-errors.ts` (lines 195–261,
     430–437) decodes only a flat error string and emits
     `{ type: "error", error: row.error }`, dropping HTTP status (`429`),
     Google RPC reason (`QUOTA_EXHAUSTED` / `RESOURCE_EXHAUSTED`), and reset
     timestamp (`quotaResetTimeStamp` / `quotaResetDelay`) even though all of
     them are present in the `step_type = 17` protobuf payload.
4. **Terminal quota status is lost on server restart and absent from list/v0
   surfaces.**
   - `Supervisor.terminalProviderStatuses`
     (`packages/server/src/supervisor/Supervisor.ts`, lines 733–736, 4575–4605)
     is an in-memory LRU map. When the server restarted 10 minutes after the
     quota hit and reattached idle Antigravity processes, there was no cold
     rehydration from the latest native `step_type = 17` step (unlike Codex's
     native DB check in `packages/server/src/sessions/codex-hardware-key-status.ts`).
   - `packages/server/src/routes/inbox.ts` (lines 563–591) attaches
     `providerRuntimeStatus` to inbox rows, but only `pendingInputType` enters
     Tier 1 (`needsAttention`), so rate-limited sessions sink out of view once
     their turn stops. Neither `/api/sessions`
     (`packages/server/src/routes/global-sessions.ts`) nor `/v0/servers/self/sessions`
     (`packages/server/src/core-api/`) exposes `providerRuntimeStatus`.

Not fixed in place because this task was operational recovery of the stopped
sessions plus gap capture; a clean fix spans `antigravity-db-errors.ts`,
`antigravity.ts`, `Process.ts`, `Supervisor.ts` restart rehydration, and
inbox/list/v0 surfaces.

## Likely fix

1. **Always check for new `step_type = 17` DB error rows at turn end** in
   `packages/server/src/sdk/providers/antigravity.ts` (remove or narrow the
   `!transcript.endedWithAssistantText` guard when the trailing text starts with
   `⚠` or unconditionally query `afterStep` for `step_type = 17`, which is a
   cheap bounded index range read on `<id>.db`). Avoid duplicating the warning
   text in the transcript if the `agent_message_chunk` already rendered it, or
   classify/tag the emitted SDK event with structured error metadata.
2. **Parse structured error fields in `antigravity-db-errors.ts`**
   (`code`, `status`, `reason`, `quotaResetTimeStamp` / `quotaResetDelay`) and
   carry normalized metadata on the emitted Antigravity error message so
   `Process.observeProviderRuntimeStatus` does not have to regex-match localized
   or changeable `⚠` assistant text.
3. **Add `buildAntigravityTerminalStatus` in `Process.ts`** mapping
   `QUOTA_EXHAUSTED` / `RESOURCE_EXHAUSTED` / HTTP `429` to
   `{ kind: "terminal", provider: "antigravity", reason: "rate_limit", ... }`
   (and carrying reset timestamp/details so the composer banner and inbox badge
   show `"Stopped · Rate limit"` and when quota resets).
4. **Rehydrate latest-turn terminal Antigravity error on cold load / restart**
   (mirroring `codex-hardware-key-status.ts` when the latest step in `<id>.db`
   after the last `USER_INPUT` is `step_type = 17`, superseded once a newer user
   turn starts), and decide whether terminal `rate_limit` / error status should
   surface in `/v0` session summaries and Inbox visibility.

Found 2026-12-10 while recovering seven active Antigravity sessions after a
quota exhaustion + reset (`0fdf940b`, `0e206860`, `ebbfdf0e`, `7803143d`,
`30f4b8b7`, `f012f169`, `1c8581f6`).
