# Codex delivers patient input after `/done` paused automation

[Session liveness](../topics/session-liveness.md#contracts) says patient queue
promotion stops once `/done` persists `automationPausedUntilUserTurn`. The
verified-idle path (Claude, Antigravity) checks that in
`Supervisor.queuePatientDeferredMessagesForProcess`. Providers that promote
patient input at the turn end do not: `Process.completePendingYaCommand`
resumes delivery through `promoteEligibleDeferredAfterTurn`, which never
consults `isAutomationPaused`. A patient message queued on Codex before
`/done` therefore starts a new turn right after the session was marked done.

Established by reading the code, not by a live run. Not fixed in place: it
predates Codex child retention and needs a decision on whether regular
deferred input should pause too. Likely fix: treat patient entries as not
deliverable in `deliversAtTurnEnd` while automation is paused, and deliver
them after the next user turn.

Found 2026-12-23 while making running Codex children retain their session.
