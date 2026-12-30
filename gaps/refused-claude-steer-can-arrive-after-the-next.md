# A refused Claude steer can arrive after the one sent behind it

Claude's steers go to the worker at once, without waiting for each other. If the
worker refuses the first and accepts the second, YA queues the first again and it
arrives last. The user's queued messages now go as separate steers, so more than one
is often on its way.

The worker refuses only while it runs an auxiliary turn (`auxiliarySubmission` in
`packages/server/src/sdk/providers/provider-session-owner.ts`), so that turn has to
end between two calls sent back to back. The review reproduced the order with a
controlled refusal, never in a live session.

Sending one at a time is not the fix: the first steer ends the running step, and the
rest would miss it. A single worker call that takes several messages would fix it.

Found 2026-12-30 by the independent review of queued steers.
Contributing-model: opus-5.6
