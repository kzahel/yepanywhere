# A follow-up sent behind a queued `/compact` can be overtaken

While a `/compact` sits in YA's queue, the composer's primary action is Queue
(`packages/client/src/lib/composerDelivery.ts`,
`resolvePrimaryComposerAction`). With `patientQueueDefault` on, that press is
recorded as `patient`, although the user pressed the ordinary Send. On Claude
and Antigravity the message then waits for verified idle, not only for the
compaction. If background work keeps the session from verified idle, or the
user sends again inside the quiet interval, later direct sends and steers reach
the agent first.

Desired: messages sent with the same control and settings reach the agent in
the order sent. A likely repair is to submit this primary press as regular
`deferred`, keeping `patient` for an explicit Queue press, and to hold later
sends behind any such message still waiting.

The automatic-compaction form of this defect is fixed; see
[compact-aware state transitions](../topics/message-control-steer-queue-btw-later-interrupt.md#compact-aware-state-transitions).
Found 2026-12-23 by reading the route code; not reproduced.
