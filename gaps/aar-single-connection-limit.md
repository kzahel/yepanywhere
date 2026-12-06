# YA allows only one Agent Auth Router connection per installation

A Yep Anywhere installation can pair with only one Agent Auth Router (AAR) at
a time (local or hosted). Switching between a local router and a hosted router,
or pairing a second AAR instance (for example, separate work and personal
routers), requires disconnecting the current router first, leaving existing
routed sessions unable to resume on the new pairing. This was an explicit v1
scope limit in `docs/tactical/143-agent-auth-router-integration.md` and
`topics/agent-auth-router.md`.

The underlying provider execution and binding layers do not impose this limit:
each launched session receives a self-contained `RouterLaunch` (`baseUrl`,
`token`, `bindingId`, `accountId`), `SessionMetadata.routerBinding` already
stores `routerId` (`packages/server/src/metadata/SessionMetadataService.ts`),
each private `Allocation` already stores `connectionId`
(`packages/server/src/services/AgentAuthRouter.ts`), the provider host tracks
only `routerBindingId`, and AAR integrations are independent per-client
credentials.

The limitation goes deeper than UX because singleton assumptions are baked
into the control plane, schemas, and REST/v0 contracts:

- **Singleton server state and serialization:**
  `packages/server/src/services/AgentAuthRouter.ts` persists a single
  `PrivateState.connection`, rejects connecting a second router in `connect()`
  and `connectHosted()`, routes every operation (`launch`, `switchBinding`,
  `inheritBinding`, `validateSessionSettings`, `cancel`, `retire`,
  `flushCancellations`, `overview`, `selection`) through `this.connection()`,
  and serializes all router I/O behind one global promise queue (`this.tail`),
  which would let one slow or unreachable hosted router stall another.
  `packages/server/src/services/agent-auth-router-hosted.ts`
  (`HostedRouterPairing`) likewise owns a single polling timer for one
  connection.
- **Router identity omitted from selection and launch contracts:**
  Pool and account IDs are local to each AAR instance, but none of the launch
  or saved-selection payloads carry `routerId` or `connectionId`:
  - `packages/server/src/routes/session-launch-request.ts`
    (`StartSessionBody`, `CreateSessionBody`)
  - `packages/server/src/routes/agent-auth-router-session-switch.ts`
  - `packages/server/src/routes/settings-parsers.ts`
    (`newSessionDefaults.providers[provider]`)
  - `packages/shared/src/project-queue.ts` (queued new-session router fields)
  - `packages/server/src/services/AgentAuthRouter.ts`
    (`routerSelectionFromBinding` drops `binding.routerId`)
  - `packages/server/src/core-api/selection-contracts.ts` and
    `packages/server/src/core-api/command-contracts.ts` (v0 `selection` and
    `createSession`)
- **Singleton REST surface and client discovery:**
  `/api/agent-auth-router/*` (`packages/server/src/routes/agent-auth-router.ts`
  and its sub-modules) assumes one status, one recovery snapshot, and one
  overview/selection payload (`packages/shared/src/agent-auth-router.ts`).
  `packages/client/src/components/AgentAuthRouterControls.tsx` models one
  local-or-hosted card, and `packages/client/src/hooks/useRouterDiscovery.ts`
  expects a single `AgentAuthRouterOverview` per provider.

Not fixed in place because supporting multiple simultaneous routers requires a
cross-cutting change across private state migration, per-connection
serialization and hosted-pairing timers, router-qualified selection/launch/
defaults/queue/v0 contracts, a new optional server capability for backward
compatibility, and multi-router Settings and picker UX (including partial
failure handling when one router is unreachable and disambiguating identically
named pools/accounts across routers).

Found 2026-12-06 while auditing whether connecting to multiple AAR servers is
purely a UX limitation.
