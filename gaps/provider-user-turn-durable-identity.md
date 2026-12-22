# Some providers do not retain YA's user-turn identity

Grok saves a user row under its own ID and accepts no client ID, so YA's queued
UUID exists only in the live echo. OpenCode, Gemini and other ACP adapters with
provider-assigned user IDs need the same audit before promising stable
live-to-saved user-turn links.

This affects exact-turn links, including [cross-session delivery
attention](../topics/inbox.md#cross-session-delivery-attention): a receipt can
outlive its live echo yet fail to resolve after reload. The client keeps the
flag and reports that the turn is unavailable (offering an explicit Dismiss
action) instead of acknowledging an unrelated message.

These providers have an explicit identity path and are not part of this gap:

- Claude keeps YA's UUID, and Codex keeps it as `clientUserMessageId`.
- Antigravity uses its verified `USER_INPUT` step ID
  (`<conversationId>:step-<n>`, upgraded when `AntigravitySubagentTracker`
  verifies the live prompt's disk step).
- Pi saves YA's UUID with the message, through YA's extension
  ([user-turn identity](../topics/pi-provider.md#user-turn-identity)). Turns
  typed in Pi's own terminal UI, or saved before 2026-12-22, keep Pi's node ID.
  So does a turn that cannot be told from another extension's message waiting
  beside it; it is never given the wrong UUID.

Fix at the provider identity boundary: preserve the queued UUID in the native
record where supported, or retain a verified mapping from an authoritative
native user-message receipt. Matching arbitrary transcript text is not an
identity contract. This is left separate from adding the attention mechanism
because it requires provider-specific native protocol work.

Found 2026-09-14 while implementing cross-session delivery attention.
