# A server reload can lose a steer that is on its way to the worker

A reload detaches from hosted workers and leaves their turns running. A steer that
the server has sent and the worker has not yet answered is lost if the detach lands
in between, usually well under a second.

- Regular (not patient) input has no durable copy at any time. Once steered it also
  leaves the queue that `ProcessDeferredQueue.hasVolatileMessages` counts, so
  `Process.canDetachForServerReload` allows the detach.
- Hosted Claude steers through the worker's queue, so
  `ProcessInputDelivery.steerUnanswered` is false for them, and a patient message's
  durable copy goes before the worker has replied.
- A patient message handed over at a turn's end loses its durable copy then, before
  the worker has read it, with any provider.

This holds for the user's own steers too. Refusing to detach is not the fix: the
server would then stop the worker and its turn.

Cheap fix: `shutdownProviderSessions` waits a few seconds for outstanding steers to
be answered before it detaches, as it does for queue writes. For hosted Claude,
count a steer as unanswered until the worker's RPC returns.

Found 2026-12-30 by the independent review of delivery deadlines.
Contributing-model: opus-5.6
