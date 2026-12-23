# A source's version and session reads can go to another source

`versionFetcher` in
[useVersion.ts](../packages/client/src/hooks/useVersion.ts) asks whichever
source is selected when its queued fetch starts, but the answer is stored under
the source that asked. Selecting host B between the two stores B's version and
capabilities under A's key, until the next refresh. Session detail reads have
the same shape: `getSession` in
[sourceRuntime.ts](../packages/client/src/lib/sourceRuntime.ts) uses the
selected source unless it is given a transport, so a read started just after a
switch can fetch A's session from B.

Trimmed conversation loading binds its own requests, and all version requests
while its developer flag is on. With the flag off nothing changed, because that
flag must not alter other readers.

The cheap fix is to bind both by source key for everyone, and to drop the flag
check in `versionFetcher`.

Found 2026-12-23 while reviewing trimmed conversation loading (plan 199, step 3).
