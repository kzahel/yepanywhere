# A Claude reminder row shows as a prompt that the user wrote

When a background subagent or task ends, Claude Code can start the next turn
with a user row of its own beside the task notification:

```text
<system-reminder>
<tools-used-before-summary>Bash</tools-used-before-summary>
</system-reminder>
```

The transcript shows it as an ordinary user bubble. The saved row has
`isMeta: true` and `turnCompanion: true` (Claude Code 2.1.354). Seen after a
reload in both Claude sessions checked on 2026-12-23 whose background child
ended after the first reply.

`isUserPromptMessage` in
[messageProjection.ts](../packages/shared/src/transcript/messageProjection.ts)
excludes only the kinds of `isMeta` rows that it knows: skill bodies and
local-command caveats. This row matches none of them, so it also counts as the
last user prompt. The rule it breaks is stated in
[injected-message visibility](../topics/injected-message-visibility.md#invariant)
for text that YA injects; that contract does not cover a provider's own rows.

It was not fixed in place because it is separate from subagent status, and
hiding every `isMeta` row could hide text that readers need. The cheap fix is
to treat a user row that is only `<system-reminder>` blocks and has
`isMeta: true` as provider bookkeeping, live and saved.

Found 2026-12-23 while verifying native subagent status with real sessions.
