# Claude session lifecycle split

Topic: typescript-module-boundary-refactor

Status: implemented 2026-12-25, pending integration. Plans row 4.13 of
[058](058-typescript-module-boundary-refactor.md), following the shape
[186](186-codex-session-lifecycle.md) gave Codex. `claude.ts` went from 2,343
to 780 lines; the largest new module is 551.

## Goal

Make the live Claude session an explicit object instead of the closure bag
that `ClaudeProvider.startSessionInternal` built, and put the helper queries
and transcript fork behind a stated provider contract. `claude.ts` keeps what
the provider itself owns: installation, sign-in, the model catalog, and the
hooks its subclasses override.

Non-goals:

- No behaviour change, and no known defect fixed in passing.
- No new event vocabulary, and no change to `AgentSession`, the hosted-runtime
  seam, the SDK options sent, settings or UI.
- No common provider host with Codex. The two contracts share only a pattern.
- Moving installation, sign-in or the model catalog and its control probe out
  of `claude.ts`.

## Modules

| File | Owns |
|---|---|
| `claude-provider-host.ts` | `ClaudeProviderHost`, and the tool options and system prompt built from its hooks |
| `claude-helper-sessions.ts` | Side-session recap, fork-backed summary, prompt-cache keepalive, and their prompts |
| `claude-fork.ts` | Transcript fork and its no-follow session store |
| `claude-session.ts` | `ClaudeSession`: one live query, the state its controls share, `toAgentSession()`; and `ClaudeSessionHost` |
| `claude-message-stream.ts` | Live SDK stream conversion and goal observation |
| `claude-child-spawn.ts` | Launching Claude for sessions and sandboxed helper queries, with lifecycle logging |
| `claude-session-options.ts` | Launch-only session options and the auto-compact override |
| `claude-control-liveness.ts` | The control-request timeout and liveness probe |
| `claude-native-source.ts` | Pinning a launch to one captured transcript root |

The live converter is not named `claude-message-conversion.ts` because
`sessions/` already has a file of that name for persisted records.

None of these modules imports `claude.ts`. Tests and callers import moved
symbols from their new module; there is no re-export.

## Provider host contract

`ClaudeGatewayProvider` and `ClaudeOllamaProvider` extend `ClaudeProvider` and
change its behaviour only through overrides. Moved code reaches those through
the host, never through a captured value or a base-class function.

| Host member | Gateway | Ollama | Used by |
|---|---|---|---|
| `getEnv` | overrides | overrides | recap, fork summary, fork |
| `getSettings` | overrides | — | fork summary, keepalive, session |
| `getDisallowedTools` | overrides | — | fork summary, keepalive, session |
| `modelForClaudeCode` | overrides | — | all queries, `setModel` |
| `getHelperToolOptions` | — | — | recap |
| `getSystemPrompt` | — | overrides | keepalive, session |
| `providerName` | overrides | overrides | fork, fork summary |
| `sessionEnvironment` | through `getEnv` | through `getEnv` | session |
| `getAvailableModels` | overrides | overrides | per-turn effort |
| `normalizeSupportedModels` | overrides | — | session catalog |
| `refreshPromptCache` | — | — | session keepalive |

The last four belong to `ClaudeSessionHost`, which extends
`ClaudeProviderHost`. Three rules hold:

- **Late binding.** The provider builds the host once, from arrows that call
  `this.x()` when invoked. Settings changed, and methods spied on, after
  construction still take effect.
- **The name is a function.** A subclass assigns its `name` field after the
  base constructor has built the host, so a plain property would always read
  `"claude"`.
- **Routes travel with the model.** Session and keepalive queries pass
  `gatewayRoute` to `getSettings`, `getDisallowedTools` and
  `modelForClaudeCode`; `sessionEnvironment` passes it to `getEnv`. A re-keyed
  catalog can otherwise send a running session's keepalive to another service.

`getSubagentDepthEnvironment` is not on the host. Only `getEnv` and Gateway's
`getSettings` call it, both on the provider.

## Invariants

- **Start order:** session options are validated, then the environment is
  resolved, then the agentctl bridge is created. A refused launch leaves no
  bridge directory behind, and a failed `query()` cleans its bridge up.
- **Child capture:** the SDK may launch the child before `query()` returns, so
  the captured-process field is initialised first. `onProviderSpawned` runs
  before the SDK receives the child.
- **`AgentSession` surface:** members and the `pid` getter are unchanged.
  `setEffort` refuses an unavailable level synchronously, as before.
- **Abort:** the controller aborts, then the bridge is cleaned up. The
  iterator's `finally` cleans it up too; both calls stay.
- **Turn effort:** a one-turn effort is restored before its `result` is
  yielded.
- **Goals:** `/goal` commands run one at a time. A goal update is yielded after
  the message that revealed it.
- **Keepalive:** it reuses the session's own system prompt, setting sources,
  environment and sandbox, or it would miss the cache it refreshes.

## Slices

These landed as one commit, because the session, its helpers and the host are
only independently testable together.

1. **Provider host and helper queries.** Add the host; move the recap, fork
   summary and keepalive.
2. **Transcript fork.** Move the fork store, the fork, and the native-source
   check that resume and fork summary share.
3. **Session options, liveness and child launch.** Move the functions the
   session needs, so it does not import `claude.ts`.
4. **Message stream.** Move the iterator wrapper, converter and goal
   observation. Tests that reached private methods through casts now call the
   module.
5. **Session object.** Closure locals become fields of `ClaudeSession`, and the
   longer controls become methods.

## Verification

`test/sdk/providers/claude-provider-host.test.ts` sends real Gateway and Ollama
providers through the recap, fork summary, keepalive and live session, and
asserts on the options the SDK receives. Replacing any protected hook's arrow with
a base-class call, or dropping the route from the hooks that take one, fails it.

Before commit: lint, format, typecheck, import cycles, the focused Claude
tests, and `pnpm test:providers` limited to Claude, Gateway and Ollama, which
runs the pinned Claude executable against a scripted local model API.

Row 4.13 asks for Tier 3. The full unit suite and `pnpm test:e2e:sdk` run at
integration.
