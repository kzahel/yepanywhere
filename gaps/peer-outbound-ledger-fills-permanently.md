# The outbound peer ledger fills permanently

`peer_api_outbound` keeps every command sent to a paired server and refuses new
ones at 10,000 rows with `503 receipt_capacity`
(`packages/server/src/peer-api/outbound-store.ts`). Nothing deletes rows, so a
long-lived profile eventually cannot create or control sessions on any peer.
[HTTP v0](../topics/http-api-v0.md) documents the cap but no way out of it.

Retention needs a decision: it must keep uncertain commands, retry identity and
source-side session relationships. Export policy is also undecided.

Found by reading the code 2026-12-24, while retiring plan 167, which listed
receipt retention as a follow-up.
