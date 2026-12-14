# Antigravity `ask_question` tool calls are not bridged to `AskUserQuestion`

Antigravity CLI (`agy acp` 1.5.30) delivers interactive `ask_question` tool
calls over ACP via `elicitation/create` when the client advertises
`clientCapabilities.elicitation.form` in `initialize`. YA currently sends
`clientCapabilities: {}` ([antigravity-runtime.ts](../packages/server/src/sdk/providers/antigravity-runtime.ts#L446))
and rejects every inbound JSON-RPC method except `session/request_permission`
([antigravity-runtime.ts](../packages/server/src/sdk/providers/antigravity-runtime.ts#L550)).

As a result:

- `agy` falls back to its chat prompt path, ends the foreground turn while
  leaving the `ask_question` step pending, and never opens YA's
  `QuestionAnswerPanel` (even in bypass mode). When the idle process is later
  reaped, `agy` records the unanswered step as `CANCELED` (`Step was canceled`).
- YA's existing `AskUserQuestion` mapping in
  [antigravity.ts](../packages/server/src/sdk/providers/antigravity.ts#L508)
  only triggers for `session/request_permission` requests whose `toolCallId`
  starts with `interaction_`.
- Neither [antigravity-transcript.ts](../packages/server/src/sdk/providers/antigravity-transcript.ts)
  nor [antigravity-log-projection.ts](../packages/server/src/sessions/antigravity-log-projection.ts)
  normalizes `ask_question` tool calls or `A1:` / `A2:` results into YA's
  `AskUserQuestion` display shape, so the transcript renders raw JSON (or
  `ask_question Incomplete` / `(result unavailable)` once canceled).

Fix:

1. Advertise `clientCapabilities: { elicitation: { form: {} } }` on ACP
   `initialize`, accept inbound `elicitation/create` requests under the same
   lifecycle owner as `session/request_permission`, and bridge form schemas
   through `onToolApproval("AskUserQuestion", ...)` to `{ action: "accept",
   content }` / `{ action: "decline" }` / `{ action: "cancel" }`.
2. Normalize `ask_question` tool calls and results to `AskUserQuestion` in both
   live ACP transcripts and persisted brain-log projection.

Found 2026-12-14 while investigating an unanswered `ask_question` tool call in
Antigravity session `255afc63-f42a-4e4c-99c0-daae7e902931`.
