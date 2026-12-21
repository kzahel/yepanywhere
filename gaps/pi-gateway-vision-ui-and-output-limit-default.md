# Pi gateway exports lack UI toggle for supportsVision and safe output cap default

Two small ergonomics gaps remain around `piModelExport.ts`
(`packages/server/src/sdk/providers/piModelExport.ts`) and gateway settings:

1. `GatewayService.supportsVision` (added in `dba7fa707` so stock vLLM
   endpoints that omit image modalities from `/v1/models` still export
   `"input": ["text", "image"]` into `~/.pi/agent/models.json`) is not exposed
   in `packages/client/src/pages/settings/GatewayServicesSettings.tsx`
   (unlike `maxOutputTokens` at line 747). Users must edit server settings JSON
   by hand to enable vision for vLLM services.
2. When `maxOutputTokens` is unset on a gateway service and stock vLLM omits
   `max_output_tokens`, `piModelExport.ts` omits `maxTokens` from
   `~/.pi/agent/models.json`. `pi` then falls back to `16384`, which silently
   clips reasoning models inside `<think>` (`stopReason: "length"`, zero text
   and zero tool calls) whenever thinking effort is above `low`.

Not fixed in place because they were observed alongside the live dual-Thor
experiment rather than during a UI/settings slice.

Cheap fix: add a `Supports vision` checkbox in `GatewayServicesSettings.tsx`
alongside `maxOutputTokens`, and either default `maxOutputTokens` higher (e.g.
`32768`) for reasoning-capable gateway models or surface a settings hint when
unset.

Found 2026-12-21 while configuring `thor-04` and `thor-05` vLLM services for
`pi` vision runs.
