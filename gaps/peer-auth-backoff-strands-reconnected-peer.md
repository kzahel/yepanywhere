# Peer auth backoff strands a reconnected peer until manual owner retry

`PeerAuthentication.run()` (`packages/server/src/peer-api/authentication.ts:318-331`)
handles transient refresh failures against an offline peer by persisting
exponential backoff (`60s * 2^(failures - 1)`, capped at 6 hours) in both
in-memory `cooldowns` and durable `PeerAccessStore` (`retryAt`, `failures`).
While `Math.max(auth?.retryAt, cooldown?.retryAt) > now()` (`authentication.ts:138-145`),
`PeerAuthentication.refresh()` immediately rejects every v0 request to that
peer with `503 peer_unavailable` ("Server authentication is temporarily
unavailable; automatic retry is scheduled") without attempting to connect.

In practice, when a laptop peer sleeps or reboots for a few hours and comes
back online (reachable over Tailscale and registered on the relay), the
calling server keeps rejecting all v0 traffic to it for up to 6 hours. The
only way to clear the cooldown early is `PeerConnections.test()`
(`packages/server/src/peer-api/connections.ts:808-812`) via
`POST /api/peers/connections/:id/test` (`packages/server/src/peer-api/routes.ts:297-304`),
which requires interactive `ownerProof` — so neither agent supervisors nor
automated fleet recovery can unstick the peer without a human clicking
Test/Retry in the UI.

Not fixed in place because this was noticed while recovering an offline peer
against the live running `work-desktop` server checkout.

Possible fixes:
- Cap transient `unavailable` retry backoff much lower (e.g., 2–5 minutes
  instead of 6 hours; keep longer backoff only for non-transient failures),
  and/or
- Allow a rate-limited on-demand probe (e.g., at most once per 30–60 seconds)
  when an active v0 call explicitly targets an `unavailable` peer, rather than
  short-circuiting for hours behind the background timer's `retryAt`.
- Reset transient `unavailable` cooldowns if the peer is observed re-registering
  on the relay or succeeding on a transport health check.

Found 2026-12-27 while recovering `personal-macbook` after a ~4.5h power-off / FileVault outage.
