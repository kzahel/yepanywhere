# Queued input gets past `/done`

[Session liveness](../topics/session-liveness.md#contracts) says patient queue
promotion stops once `/done` persists `automationPausedUntilUserTurn`. Two
paths let queued input through while a `/done` is pending or just completed.

**Patient input runs right after `/done` completes (Codex and every other
provider without a quiet window).** The verified-idle path (Claude,
Antigravity) checks the pause in
`Supervisor.queuePatientDeferredMessagesForProcess`. Providers that promote
patient input at the turn end do not: `Process.completePendingYaCommand`
resumes delivery through `promoteEligibleDeferredAfterTurn`, which never
consults `isAutomationPaused`. A patient message queued on Codex before
`/done` therefore starts a new turn right after the session was marked done.
Reproduced in a controlled Supervisor on 2026-12-23.

**Regular queued input overtakes a pending `/done` (every provider).** While
only background work holds the session, `/done` waits for it, but
`Process.deferMessage` with `promoteIfReady` (the composer and v0) checks only
that no turn runs, and sends the message at once. Reproduced on 2026-12-23 on
main at `ec487620b`, before Codex children retained their session, with a
Claude session retaining a background task: the message started a turn and
`/done` stayed pending. Codex children now make the same state reachable on
Codex. This one may be intended, because the message is a user turn sent after
`/done` and such a turn lifts the pause.

Not fixed in place: both predate Codex child retention, and they need one
decision on what `/done` holds back. Likely fix for the first: treat patient
entries as not deliverable in `deliversAtTurnEnd` while automation is paused,
and deliver them after the next user turn.

Found 2026-12-23 while making running Codex children retain their session.
