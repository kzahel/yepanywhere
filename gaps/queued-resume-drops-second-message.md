# A second message to a session waiting for a worker is dropped

With every worker busy, sending to a stopped session queues a resume. Sending to
it again returns the first request's queue id and discards the new text:
`resumeColdWorker` in `packages/server/src/supervisor/session-worker-launches.ts`
finds the queued request and returns it without using `message`. The sender is
told that the message was queued. It needs a worker limit (`maxWorkers`) that is
reached, so most installations never see it.

Not fixed in place: joining the texts must also keep attachments, temporary ids
and API receipts, and settle what a changed model or permission mode means.
`concatUserMessages` already joins the first two.

Found 2026-12-25 by an independent review of project boss sessions, whose own
start message no longer enters that queue.
