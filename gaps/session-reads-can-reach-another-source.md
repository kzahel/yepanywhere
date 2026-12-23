# A session read can go to another source than its session

`getSession` in
[sourceRuntime.ts](../packages/client/src/lib/sourceRuntime.ts) asks whichever
source is selected when it runs, unless it is given a transport. A read started
just after the reader switched hosts can therefore ask host B for a session of
host A. Its reply, or B's error, is applied to A's session.

Views that use trimmed conversation loading pass their own transport. All other
session detail reads keep the old behavior, because that experiment must change
nothing while it is off. Version requests had the same defect and are bound to
their source since 2026-12-23.

The cheap fix is to pass the runtime's own transport in every read of
`SessionDetailCoordinator.request` and in the other `sourceApi.getSession`
callers.

Found 2026-12-23 while reviewing trimmed conversation loading (plan 199, step 3).
