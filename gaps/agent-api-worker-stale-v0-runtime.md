# Surviving provider-runtime-worker pins running sessions to stale v0 routes, schemas, and response shapes

Safe Restart replaces the main YA server while keeping `provider-host` and
existing `provider-runtime-worker` processes alive so active agent sessions
survive reloads. Because each worker hosts the session's `AGENT_YA_V0_SOCKET`
HTTP adapter (`createAgentApiRuntime` in
`packages/server/src/agent-api/runtime.ts`), a worker started before a server
upgrade stays pinned to its startup-time `createV0Routes`, `CoreApi`, and Zod
schemas in three ways even after the upgraded main YA server re-attaches:

1. **Local short-circuit for `independent` operations:** `runtime.ts`
   (lines 28–39, 100–131) always serves `describe`, `help`, `schema`,
   `targetHelp`, `targetSchema`, `me`, `servers`, `server`, `access`, and
   `capabilities` from the worker's own startup-time `own = new CoreApi(...)`
   instead of forwarding to the attached controller. Running sessions therefore
   keep seeing stale `/v0/schema`, `/v0/help`, `/v0/servers/self/capabilities`,
   and `/v0/servers/self/access`.
2. **Response re-parsing strips new fields:** forwarded operations such as
   `selection` and `session` pass through `parseAgentCatalogReply`
   (`packages/server/src/sdk/providers/provider-session-owner.ts:1364-1370`,
   `packages/server/src/agent-api/controller-protocol.ts:95-102`), which
   validates the controller's reply against the worker's startup-time Zod
   object schema. Because Zod strips unknown keys by default, newly added
   response fields from the upgraded main server (such as multi-router
   `defaultRouterId`, `routers`, `pools[].routerId`, `pools[].routerLabel`,
   `accounts[].routerId`, and `routing.routerLabel`) are silently deleted
   before reaching the agent.
3. **Static route table and operation allowlist in the worker:**
   `packages/server/src/routes/v0/index.ts:159-163` registers routes from the
   worker's startup `operations` array, and
   `packages/server/src/agent-api/controller-protocol.ts:10-51` restricts IPC
   forwarding to a hardcoded `agentCatalogRequest.operation` enum. Newly added
   v0 routes hit `routes.all("*")` -> `unknownRoute: true` -> local `404`
   without ever reaching the upgraded controller, and version skew on newly
   added operations fails with `503 controller_unavailable`
   (`packages/server/src/sdk/providers/provider-runtime-host.ts:1626-1631`).

Observed 2026-12-17 after landing multi-router server APIs (`fa8144427`) and
restarting YA: a session whose `provider-runtime-worker` started earlier the
same day still received the pre-multi-router `/v0/schema` (missing `routerId`)
and stripped `/v0/servers/self/selection` replies until the session was stopped
and resumed to spawn a new worker.

Likely fix: turn the worker's `AGENT_YA_V0_SOCKET` adapter into a thin
authenticated opaque HTTP forwarder (reusing the `httpRequestSchema` /
`httpReplySchema` pattern from `packages/server/src/core-api/http-contracts.ts`
already used for peer forwarding). Keep bearer auth, lease lifecycle,
`Origin`/Host checks, body/concurrency bounds, trusted `launch` identity
stamping, and detached-only fallback (`/v0/me`, `/v0`) in the worker; when a
controller is attached, forward the raw HTTP request + trusted `launch`
context over the worker control socket so the attached main YA server executes
it through its own current `createV0Routes` / `CoreApi` and returns an opaque
`{ status, headers, body }` reply. Retain the existing `agentApiRead` handler
on the server side so already-running pre-change workers remain compatible
across upgrades.

Found 2026-12-17 while investigating why a session surviving Safe Restart could
not see newly added multi-router v0 schema and selection fields.
