# Claude Gateway passes service-qualified model IDs to Claude Code on multi-service setups

When two configured gateway services advertise the same model ID (for example
`thor-04` and `thor-05` both serving `Qwen/Qwen4-35B-A3B-FP8`), Yep Anywhere
disambiguates them as `<serviceId>::<modelId>` (e.g.
`thor-05::Qwen/Qwen4-35B-A3B-FP8`).

`ClaudeGatewayProvider.getSettings()` and `getEnv()` in
`packages/server/src/sdk/providers/claude-gateway.ts` (lines 1106–1150) strip
the service prefix via `route?.modelId` when setting `ANTHROPIC_MODEL`, **but**
`ClaudeProvider` still passes `normalizeClaudeLaunchModel(options.model)`
directly to the Claude Agent SDK (`packages/server/src/sdk/providers/claude.ts`
lines 1353, 1519, 1960, 2110, 2205). Claude Code therefore sends
`"model": "thor-05::Qwen/Qwen4-35B-A3B-FP8"` in `/v1/messages`, and vLLM
rejects the request immediately with *"There's an issue with the selected model
(thor-05::Qwen/Qwen4-35B-A3B-FP8). It may not exist or you may not have access
to it."*

Attempting to work around this by passing the bare model ID
(`"Qwen/Qwen4-35B-A3B-FP8"`) to `POST /v0/servers/self/sessions` fails opaquely
with `state: "uncertain"` / `code: "launch_uncertain"` because
`resolveServiceForModel()` only finds qualified keys in `snapshot.routes` when
two services collide, rather than returning a clear validation error or routing
deterministically.

Not fixed in place because we hit this mid-experiment while running live local
sessions on this server (cannot rebuild/restart YA mid-run).

Cheap fix:
1. Add a protected `resolveLaunchModel(model?: string)` hook on
   `ClaudeProvider` (defaulting to `normalizeClaudeLaunchModel(model)`) and
   override it in `ClaudeGatewayProvider` to return
   `route?.modelId ?? model` so Claude Code receives the upstream model ID
   while `getSettings`/`getEnv` still route to the qualified service's
   `baseUrl`.
2. Return an explicit `400` validation error (listing the qualified model IDs)
   if a caller passes an ambiguous bare model ID when multiple services
   advertise it, instead of failing with `launch_uncertain`.

Found 2026-12-21 while launching a dual-Thor (`thor-04` + `thor-05`) A/B test
of `pi` vs `claude-gateway` through v0 `createSession`.
