# Provider adapters stop their child processes in different ways

Provider adapters stop their own child processes in several different ways,
checked against `packages/server/src/sdk/providers/` on 2026-12-24:

- `codex-app-server-client.ts` keeps a private `terminateChildProcess`. It spawns the
  app-server `detached` on POSIX and sends the group SIGTERM, then SIGKILL
  after a grace period. On Windows it uses `taskkill /T /F`.
- `acp/client.ts` (Gemini ACP, Grok ACP) uses the shared
  `signalProcessTree`, SIGTERM then SIGKILL.
- `antigravity-runtime.ts` now uses the shared process group on POSIX and
  awaits the shared Windows tree termination for a live root.
- `opencode-process.ts` sends the child alone SIGTERM, then SIGKILL after two
  seconds.
- `claude.ts` (both the routed and local provider abort paths), `pi.ts` and
  `pi-rpc-client.ts` send a plain `child.kill("SIGTERM")` and never escalate.

Neither OpenCode nor the last group spawns a process group. A provider CLI
that started its own helpers, or in the last group one that ignores SIGTERM,
can outlive the stop.

`utils/processTree.ts` is the obvious owner; bang commands, readiness checks
and gateway start commands already use it. Not fixed in place: this was found
during a move-only split of `codex.ts` (058 slice 4.4), and each provider's
stop timing interacts with its own abort and turn contracts. Move one provider
at a time onto `processTreeSpawnOptions` and `signalProcessTree` with an
escalation timeout. Start with opencode and pi, which own long-lived server
or RPC processes. For each one, add a native-provider scenario that stops a
turn and checks that no child outlives it.

Found 2026-11-08 while splitting `codex.ts` (058 slice 4.4). Split out
2026-12-24 when the non-provider launchers moved onto `utils/processTree.ts`.
