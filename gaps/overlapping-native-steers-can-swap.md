# Two quick Codex steers from the composer can arrive in reverse

A steer that names a skill first refreshes Codex's skill list
(`packages/server/src/sdk/providers/codex-session.ts`, `steer`). A plain steer sent
meanwhile skips that step and can reach the turn first.
`ProcessInputDelivery.sendSteer` offers each one as it comes.

v0 steers do not have this problem: `ProcessDeferredQueue.steerInOrder` waits for
each answer. The composer's Send is allowed to pass queued messages and does not go
through it.

Cheap fix: a composer steer waits while `ProcessInputDelivery.steerUnsettled` is
true, in the order sent. Check first that this does not leave a user's message
waiting up to 30 seconds behind a steer that the provider never answers.

Found 2026-12-30 by the independent review of delivery deadlines.
Contributing-model: opus-5.6
