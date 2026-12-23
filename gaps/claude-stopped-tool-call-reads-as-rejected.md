# A Claude tool call stopped while running reads as rejected

When a turn is interrupted, Claude answers the running call with the text of a
refused one. The structured copy is only "User rejected tool use", and the row
prefers it. The full text corrects itself further on: "this call was stopped
while running, not refused before it ran". The saved record also has
`toolCallEnded: "stopped_during_run"`.

Launch rows read the correction (`wasStoppedWhileRunning` in
[agentResults.ts](../packages/shared/src/transcript/agentResults.ts)). Every
other tool still shows the short copy as an error. Recorded for `Bash` in Claude
2.1.354: the command may have run in part, but its row says that the user
rejected it. `isInterruptedToolResult` in
[messageProjection.ts](../packages/shared/src/transcript/messageProjection.ts)
looks for other words, so the row is not marked as interrupted either.

It was not fixed in place because it changes the status of every tool's row. The
cheap fix is to read the correction there for every tool and give the item the
`aborted` status.

Found 2026-12-23 while fixing interrupted subagent launch rows (plan 208
step 4).
