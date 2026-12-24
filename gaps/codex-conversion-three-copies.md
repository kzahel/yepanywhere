# Codex live and durable item conversion still assemble tool rows separately

Codex live app-server notifications and durable rollout JSONL still assemble
some message shapes separately. The live path is in
`codex-item-conversion.ts` and `codex-live-event-conversion.ts`; the durable
path is in `sessions/codex-entry-conversion.ts`. They share
`codexToolMessageId` and the tool normalizers in `codex/normalization.ts`.

The Codex OSS migration removed the third, exec-JSON converter. The remaining
differences concern code-mode context and tool-row assembly:

- Only the durable path stamps `codeModeTurnId` into `exec` tool-call context.
  The durable reader joins code-mode turns.
- Live and durable paths separately choose tool-result UUIDs and assemble the
  `-result` suffix.

Compare each difference through a render-parity case before consolidating its
shape assembly. Codex protocol edits follow the audit approval rule in
`docs/development/providers.md`.

Found 2026-11-08 while splitting Codex live event conversion out of
`codex.ts` (058 slice 4.4); the differences above came from a cross-provider
duplication sweep and were then checked by hand against the code.
