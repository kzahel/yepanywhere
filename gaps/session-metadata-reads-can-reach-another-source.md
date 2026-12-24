# A session metadata read can go to another source than its session

`getSessionMetadata` in
[sourceRuntime.ts](../packages/client/src/lib/sourceRuntime.ts) takes no
transport, so it asks whichever source is selected when it is sent. A read
started just after the reader switched hosts can ask host B about a session of
host A. `useSessionMessages` uses it through the runtime's `api`; `useSession`
(two reads) and `useSessionQueuedMessageActions` call the global `api` client,
which has the same effect. Session detail reads always name their transport.

The cheap fix is an optional `transport` on `GetSessionMetadataInput`, as
`getSession` has, given by all of these callers. It was left alone because
`sourceRuntime.ts` had concurrent changes under Plan 210.

Found 2026-12-24 while binding session detail reads to their own source.
