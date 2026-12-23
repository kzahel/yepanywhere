# Tactical 209: Rolling Provider Host Rollover and Eager Idle Migration

Status: **slices A, B and C implemented; standalone dry run and live rollout
pending**

The current contract is [rolling provider-host
rollover](../../topics/reload-safe-provider-runtimes.md#rolling-provider-host-rollover)
and [moving idle
sessions](../../topics/reload-safe-provider-runtimes.md#moving-idle-sessions-to-the-active-host).
Slice C differs from the design below in one way: a session wake reaches
`resumeOrDeliver` without launch settings, so it stays on the draining worker
instead of losing its global instructions in a relaunch.

Related:
- [gaps/no-scheduled-full-provider-host-restart.md](../../gaps/no-scheduled-full-provider-host-restart.md)
- [topics/reload-safe-provider-runtimes.md](../../topics/reload-safe-provider-runtimes.md)
- [topics/provider-host-api.md](../../topics/provider-host-api.md)
- [topics/provider-memory-admission.md](../../topics/provider-memory-admission.md)

## Problem

On a continuously busy Linux host (30+ concurrent Claude, Codex, and Antigravity
sessions), `scripts/provider-runtime-host.mjs` is never idle. Safe Reload
(`SIGHUP` / `POST /api/dev/safe-restart`) reloads Hono and Vite while leaving
the provider host running forever. As a result, a running host stays pinned on
stale code for weeks — for example, a Dec 14 provider host (`8aaa05162`) under a
Dec 14 `dev.js` (`ccd6c739b`) missing `admission-tier-v1` continued enforcing
the retired 50% RAM budget (`47,906 MiB` on a 93 GiB host) and refused
interactive launches even with ~40 GiB available, despite Hono already running
the tiered memory admission fix (`7e9fb3da3`).

A full wrapper restart (`systemctl --user restart yepanywhere.service` or
Ctrl-C) stops every active provider turn. Scheduled wait-for-idle full restart
([gaps/no-scheduled-full-provider-host-restart.md](../../gaps/no-scheduled-full-provider-host-restart.md))
still blocks indefinitely on a machine that never reaches zero active turns.

## Goals

1. **Zero-interruption rolling provider-host upgrade via Hono Safe Reload (Linux v1):**
   A reloaded Hono server keeps an outdated incumbent provider host alive as a
   **draining** host (preserving all existing live workers with zero
   interruption) while launching a fresh, current-code `--headless --rolling`
   provider host in a content-addressed slot as the **active** host for all new
   launches and cold resumes.
2. **Works immediately on an older running `scripts/dev.js` wrapper (e.g. `ccd6c739b`):**
   Works purely from reloaded `packages/server` code without first restarting
   the running `dev.js` wrapper or incumbent `provider-runtime-host.mjs`.
3. **Bounded host sprawl (`MAX_CONCURRENT_PROVIDER_HOSTS = 2`):**
   At most 1 active + 1 populated draining host; content-addressed slots
   (`r-<digest8>`) dedupe double-spawns via `host.lock`.
4. **Eager `idle -> resume` migration off draining hosts:**
   When a verified-idle, cold-resumable session sitting on a draining host
   receives turn input (`configureAndQueue` / `resumeOrDeliver`), YA preflights
   cold-resume qualification and active-host capacity under a per-session
   single-flight lock, verifies teardown on the draining host, and resumes onto
   the active host.
5. **Host-owned `retire` & orphan self-exit, never touching the base dir:**
   Rolling hosts accept an authenticated `retire` op (refuse new launches, exit
   cleanly once truly idle, remove their slot dir) and self-exit after ~60s if
   orphaned with 0 runtimes and no registered server. Hono **never** signals or
   shuts down any host in the base runtime directory (preventing `dev.js:620`
   wrapper teardown).
6. **Safe 3-step rollout:**
   Controlled by a server setting (`providerHostAutoRollover`, default `false`
   — manual rollover first via `POST /api/dev/provider-host/rollover`), so the
   multi-host client can be verified single-host against live sessions before
   triggering the first rollover.

## Non-Goals

- macOS rolling rollover in v1 (macOS deliberately gives Hono-started hosts an
  IPC owner; gated to Linux with `deferredReason: "unsupported-platform"`).
- Migrating an active `in-turn` or `waiting-input` provider connection across
  host processes.
- Changing the wire protocol on already-running legacy hosts (Dec 14 host speaks
  protocol v3 unchanged).
- Accelerated 30-minute unviewed-idle draining reap (deferred to a follow-up
  slice once migration is proven in production).

## Design (Revised After Fable Review)

### 1. What Counts as a Provider-Host Change

Reuse the exact existing source-identity boundary maintained by
`scripts/dev-runtime-source.mjs`:

- Compute `expected = readDevRuntimeSource(projectRoot, "provider-host")`
  (`entrySha256` and `dependencySha256` over `scripts/provider-runtime-host.mjs`
  and its statically imported local dependency graph).
- Unrelated Hono, client, or provider-adapter edits do **not** change this
  digest.
- A live host is classified as **stale** if:
  1. Its descriptor's `sourceIdentity.hostSha256 !== expected.entrySha256`, OR
  2. Its descriptor's `sourceIdentity.hostDependencySha256` is absent (predating
     dependency-graph hashing, such as the Dec 14 host) OR differs from
     `expected.dependencySha256`.
- (Feature-list staleness is redundant with the digests and omitted.)
- After spawning a new rolling host, trust the spawned host's recorded
  descriptor digest rather than re-comparing against a pre-spawn expectation
  that could race with concurrent edits.

### 2. Content-Addressed Slots, Discovery, Spawn Environment, and Sandbox Masking

Rolling hosts live in content-addressed subdirectories inside the base provider
host runtime directory (`baseRuntimeDir = YEP_PROVIDER_RUNTIME_DIR`):

```text
<baseRuntimeDir>/                      # e.g. /run/user/1000/yep-anywhere/provider-host
  control.sock                         # base / wrapper-owned incumbent host (NEVER signaled by Hono)
  host.json
  token
  provider-*.sock
  r-<8hex>/                            # rolling host slot (8-hex prefix of hostDependencySha256)
    control.sock
    host.json
    token
    host.lock                          # dedupes concurrent spawns of the same digest
    turn-receipts.json
    provider-*.sock
```

**Slot invariants:**
1. **Short socket paths:** Adds only 11 bytes (`/r-01234567`) to
   `baseRuntimeDir`. Validate with `assertSocketPathFits` before spawning; if
   too long, fail closed with `deferredReason = "socket-path-too-long"`.
2. **Exact spawn specification (prevents colliding with base host or dying on `SIGHUP`):**
   - `detached: true`, `stdio: ["ignore", "inherit", "inherit"]` (NO IPC
     channel), `cwd: projectRoot`, `shell: false`, `host.unref()`.
   - Arguments: `[hostEntrypoint, "--headless", "--rolling"]`.
   - Environment built cleanly (like `scripts/attach-or-start-provider-host.mjs:97-108`):
     - Explicitly set ALL 8 path variables to the slot:
       `YEP_PROVIDER_HOST_RUNTIME_DIR`, `YEP_PROVIDER_RUNTIME_DIR`,
       `YEP_PROVIDER_RUNTIME_SOCKET`, `YEP_PROVIDER_RUNTIME_DESCRIPTOR`,
       `YEP_PROVIDER_RUNTIME_TOKEN_FILE`, `YEP_PROVIDER_RUNTIME_LOCK`,
       `YEP_PROVIDER_RUNTIME_RECOVERY_LOCK`, `YEP_PROVIDER_RUNTIME_RECEIPTS`.
     - Set `YEP_PROVIDER_HOST_RUNTIME_ROOT=<baseRuntimeDir>` (for sandbox
       masking).
     - Delete `YEP_PROVIDER_RUNTIME_TOKEN` (must never inherit base token or
       store rolling tokens in `process.env`; keep rolling tokens in memory
       only!).
     - Scrub wrapper/pnpm/server variables: `YEP_DEV_WRAPPER_*`,
       `YEP_SERVER_GENERATION`, `YEP_DEV_INSTANCE_*`, `YEP_DEV_BIND_KEY`,
       `NODE_ENV`, `npm_*`, `PNPM_*`.
3. **Adoption inspector (separate from `discoverProviderHost`):**
   - `discoverProviderHost` rejects hosts whose full worker/`dev.js` identity
     differs (`provider-runtime-discovery.mjs:1075-1085`), which would fail to
     adopt a rolling host after any ordinary server edit and reap its workers at
     30 s!
   - Add `inspectRollingProviderHost(paths, { expectedProjectRoot })` in
     `scripts/provider-runtime-discovery.mjs`:
     - Verifies `descriptor.sourceIdentity.projectRoot === expectedProjectRoot`.
     - Verifies owner process identity via `isSameProviderProcess` (and boot
       scope — updating `isHomeScopedProviderHost` so `r-*` slots under the home
       runtime dir inherit the home boot-scope rule!).
     - Reads the mode-0600 token file and performs a bounded `status` handshake
       (generous timeout, e.g. 5 s).
     - **NEVER treats a live owner that misses a status timeout as dead** (fail
       closed / retry later; only reap a slot directory whose owner PID is
       positively verified absent by the OS!).
4. **Sandbox isolation (`packages/server/src/session-sandbox.ts`):**
   - `resolveProviderHostRuntimeMask` masks
     `YEP_PROVIDER_HOST_RUNTIME_ROOT || YEP_PROVIDER_RUNTIME_DIR || YEP_PROVIDER_HOST_RUNTIME_DIR`.
   - Add `YEP_PROVIDER_HOST_RUNTIME_ROOT` to bwrap's `--unsetenv` list.
   - Base workers already mask `<baseRuntimeDir>` (covering `r-*`), and rolling
     workers mask `<baseRuntimeDir>` via `YEP_PROVIDER_HOST_RUNTIME_ROOT`
     (covering both base and sibling slots).

### 3. Boot Order and Per-Host Fault Isolation

Boot order in `server-main.ts` MUST NEVER delay reattach:

1. **Register all existing hosts** (`base` + any live `r-*` slots discovered via
   `inspectRollingProviderHost`) concurrently with bounded per-host timeouts.
2. **Reattach retained workers immediately** (`reattachProviderRuntimes`),
   listing and reattaching each registered host **independently** so one slow or
   failed host cannot starve another host's 30 s attach deadline or make `list`
   return `[]` for everything.
3. **Only after reattach completes**, run background rollover check (if
   `providerHostAutoRollover` is enabled).

### 4. Bounded Rollover Policy, `retire`, and Lifetime

- **Platform gate:** Linux only in v1 (`process.platform === "linux"`). On
  other platforms, rollover returns `deferredReason: "unsupported-platform"`.
- **Kill switch / default mode:** Server setting `providerHostAutoRollover`
  (boolean, default `false` = manual trigger via
  `POST /api/dev/provider-host/rollover`, persisted in server settings so it
  can be toggled without restarting the wrapper!).
- **Hard cap (`MAX_CONCURRENT_PROVIDER_HOSTS = 2`):**
  - A host is **populated** if it has `>= 1` non-closing OR closing runtime,
    active launch in flight, active `sessionTurn`, or retained process group.
  - Before checking the cap, retire any stale **rolling** host (`r-*`) that is
    already empty.
  - If a live `current` host already exists in `r-<digest8>`:
    - Make it `active`; demote all others to `draining` (calling `retire` on
      any older rolling hosts, NEVER on `base`).
    - Tie-break if >1 current host exists (e.g. from an unexpected race): prefer
      the one with the most live runtimes, then newest `startedAt`, and `retire`
      the other.
  - Else if populated stale hosts `<= 1`:
    - Spawn (or adopt if `host.lock` already started it) `r-<digest8>`.
    - Register server, promote to `active`, demote others to `draining`, call
      `retire` on any older rolling host (never `base`).
  - Else (`>= 2` populated stale hosts):
    - Do **not** spawn a 3rd host. Keep the newest live host as `active` and
      older host(s) as `draining` (so sessions on the oldest host still migrate
      forward onto the newer host, resolving the cap naturally!).
    - Record `deferredReason = "at-host-limit"`.
- **Host-side `retire` op & orphan self-exit (`scripts/provider-runtime-host.mjs`):**
  - Gated behind `--rolling` CLI flag (wrapper-owned and plain `--headless`
    hosts refuse `retire`!).
  - When a `--rolling` host receives authenticated `op: "retire"`:
    - Marks `this.retired = true` and immediately refuses new `launch` /
      `launchOrClaim` requests (`outcome: "host_retired"`).
    - Checks `isTrulyIdle()`: `this.runtimes.size === 0` (including closing
      runtimes!), `this.activeLaunchCount === 0`,
      `this.retainedProcessGroups.size === 0`, no active `sessionTurn`
      submissions, and no project service worker.
    - If truly idle now, replies `{ ok: true, retired: true, exiting: true }`
      and cleanly runs `this.shutdown("retired rolling host drained")` + removes
      its own `r-<digest8>` directory (note: when empty, `turn-receipts.json`
      is kept only while unexpired receipts exist or cleaned up on slot removal
      after 24 h / no live receipts — wait: if unexpired receipts exist, we can
      either wait or remove on slot cleanup; for v1, `isTrulyIdle()` checks
      live runtimes/launches/retainedGroups/activeTurns so slots reclaim
      promptly without waiting 24 h, while `sessionTurnStatus` fans out across
      live hosts).
    - If not yet idle, replies `{ ok: true, retired: true, exiting: false }` and
      re-checks `isTrulyIdle()` whenever a runtime finishes closing, a launch
      settles, or a sessionTurn completes — exiting cleanly the moment it hits
      idle! This survives Hono reloads without any Hono-side polling or timers.
  - **Orphan self-exit on `--rolling` hosts:**
    - When a `--rolling` host has `0` registered servers AND `isTrulyIdle()`,
      arm a single-shot 60 s timer (cleared immediately on `registerServer` or
      new activity). If no server registers within 60 s, the rolling host exits
      cleanly and removes its slot dir.
  - **Wrapper terminal shutdown (`scripts/dev.js`):**
    - Update `stopProviderRuntimeHost()` in `scripts/dev.js` so future wrapper
      restarts also sweep and shut down any `<baseRuntimeDir>/r-*` rolling host
      slots cleanly during terminal shutdown. (Under `systemd` on
      `work-desktop`, `KillMode=control-group` already reaps the entire cgroup.)
  - **Hono NEVER shuts down or signals any host in the base dir (`baseRuntimeDir`),
    and NEVER shuts down rolling hosts on `SIGHUP` or stray `SIGTERM`!**

### 5. Multi-Host Routing (`provider-host-pool.ts` & `provider-host-rollover.ts`)

Extract multi-host transport and rolling lifecycle out of
`provider-runtime-host.ts` (frozen at 1,861 lines) into two domain-named
modules:

- `packages/server/src/sdk/providers/provider-host-pool.ts`
- `packages/server/src/sdk/providers/provider-host-rollover.ts`

Routing table:

| Operation | Target Host(s) |
| --- | --- |
| `registerServer` | All discovered live hosts (`base` + `r-*`), in parallel with per-host fault isolation. |
| `list` / `inventory` | Fan out to all registered hosts independently (one host failure does NOT discard healthy hosts' results); annotate each runtime with `hostId` and `hostRole` (`"active" \| "draining"`). |
| `claim` | Check mapped host for `sessionId` (or scan all registered hosts if unmapped). If a session appears on two hosts at boot (edge case), prefer the non-closing runtime on the active/newer host and log a warning. |
| `launch` | Always `active` host. Confirm no other registered host holds a live or closing runtime for `sessionId` (retain `runtimeId -> hostId` until termination is verified!). |
| Per-runtime ops (`confirmAttach`, `setViewerPresence`, `release`, `terminate`, `HostedAgentSession.connect`) | Route to the exact host owning `runtime.runtimeId`, using **that host's in-memory `token` and `socketPath`**. |
| `projectService` & `retainProcessGroup` | **Pinned to `base` host** (prevents split-brain duplicate project apps and prevents rolling-host retirement from killing wrapper-lifetime Claude Gateway groups). |
| `revokeAgentApi` / `revokePeerAgentApi` | Broadcast to ALL registered hosts that advertise the feature. |
| `sessionTurnStatus` / `interruptSessionTurn` | Fan out across all registered hosts to find the submission; return first match. |
| `sessionTurn` | First fan out `sessionTurnStatus` across all hosts for `submissionId` idempotency; if incumbent runtime exists on any host, route to that host; else route cold launch to `active` host. |
| Feature checks for new launches (`assertHostedCreationSupport`, `assertHostBootSupport`, `agentApi*`, `nativeBinding`, `warnOfHostWithoutAdmissionTiers`) | Check **`active` host**. |
| `closeProviderRuntimeHostRegistration` | Close registration sockets on ALL registered hosts without signaling them. |

### 6. Eager `idle -> resume` Migration & Reclaim Priority

Extract migration logic into `packages/server/src/supervisor/draining-host-transition.ts`
(keeping `Supervisor.ts` at or under its 6,671-line budget):

1. **Hook points:**
   - `configureAndQueue` (`Supervisor.ts:4527`) — covers UI message sends.
   - Live-process branch of `resumeOrDeliver` (`Supervisor.ts:3181-3329`) —
     covers Project Queue, review, v0 `/resume`, and `app.ts`.
   - Do **NOT** hook `reactivateSession` (called by boot reattach, recap
     revival, fork sources, and recovered-queue), steers, provider commands, or
     rendezvous.
2. **Per-session single-flight lock (`migratingSessions: Map<string, Promise<...>>`):**
   - Serializes concurrent sends during the abort-and-relaunch window so a
     second message cannot race onto the dying process.
3. **Preflight-then-abort (migration is strictly an optimization — any failed
   preflight silently skips migration and delivers to the existing draining
   worker without failing the message!):**
   - Process is hosted on a **draining** host, and a distinct healthy **active**
     host is registered (`isSessionOnDrainingProviderHost(sessionId)`).
   - Provider eligible: `claude`, `claude-gateway`, `claude-ollama`,
     `antigravity` (plus `codex` / `codex-oss` only if we verify no background
     work — in v1, allow `claude*` and `antigravity` cleanly, and keep Codex
     either conservative or opt-in since Codex background terminals aren't
     tracked in `providerRetention`).
   - `process.state.type === "idle"` (verified idle), not steering,
     `queueDepth === 0`, `deferredQueueDepth === 0`,
     `!process.queuedCompactionBlocksInput`, `!process.isRetainingProviderWork()`,
     `!process.viewerLifecycle.hasUnverifiedProviderOwnership`.
   - Cold-resume qualification preflight passes **before** aborting:
     - Not an unsettled saved creation (`creations` state is `bound` with
       `consumed` or `intent`, or no saved creation exists).
     - Exact native source resolves cleanly via `resolveNativeSessionSource`
       (when `isYaSessionId(sessionId)` and `provider.supportsNativeResumeSource`),
       never falling back to `retainedRuntimeOnly`.
     - Active host `status` handshake succeeds (healthy) and has system memory
       headroom (and not at `MAX_WORKERS` capacity after freeing this worker).
   - If preflight passes:
     1. Log `draining_host_idle_transition` (`sessionId`, `processId`,
        `fromHostId`, `toHostId`, `provider`).
     2. `await process.abort()` (waits for verified teardown; if abort fails,
        do NOT unregister or launch a duplicate).
     3. `this.unregisterProcess(process)`.
     4. Resume onto the active host via `resumeSession` / fall-through in
        `resumeOrDeliver`, preserving `QueuedResponse` handling cleanly.
4. **Budget-aware / draining-aware reclaim (`idle-worker-reclaim.ts`):**
   - On a system-headroom refusal, prefer reclaimable idle workers on draining
     hosts first (longest-idle tie-break).
   - On a host-budget refusal (`"provider budget"`), prefer reclaimable idle
     workers on the **launching** host first (stopping workers on a different
     host frees nothing the launching host's budget counts!).

### 7. Observability & Manual Restart Notice

- `GET /api/provider-host/status`: keeps active host fields at top level; adds
  `rollover: { activeHostId, maxConcurrentHosts, autoRollover, deferredReason, hosts: [...] }`.
- `GET /api/provider-host/runtimes`: merged runtimes across all hosts, each
  annotated with `hostId` and `hostRole`.
- `POST /api/dev/provider-host/rollover`: explicit manual rollover trigger
  (returns updated `rollover` status).
- Server setting `providerHostAutoRollover` (default `false`), exposed via
  server settings so it can be toggled live without restarting `dev.js`.
- `DevManualRestartWatcher` / `GET /api/dev/status`: driven by pool state —
  once the **active** host matches current `provider-host` source digests,
  clear `provider-host` from `manualRestartNotice` (only keeping `wrapper` if
  `scripts/dev.js` changed).

## Implementation Plan & Verification

- **Slice A (Host + Discovery + Sandbox + Dev Wrapper):**
  `scripts/provider-runtime-host.mjs` (`--rolling`, `retire`, orphan 60s
  self-exit, `activeLaunchCount`/`retainedGroupCount` in status),
  `scripts/provider-runtime-discovery.mjs` (`inspectRollingProviderHost`, home
  boot-scope for `r-*`), `packages/server/src/session-sandbox.ts`
  (`YEP_PROVIDER_HOST_RUNTIME_ROOT` mask + `--unsetenv`), `scripts/dev.js`
  (sweep `r-*` slots on terminal shutdown), plus unit tests.
- **Slice B (Multi-Host Pool + Rollover + Routes + Notice):**
  `provider-host-pool.ts`, `provider-host-rollover.ts`, minimal wiring in
  `provider-runtime-host.ts` / `server-main.ts` / `server-provider-reattach.ts`
  / `routes/provider-host.ts` / `routes/dev.ts` / `ServerSettingsService` /
  `DevManualRestartWatcher`, plus unit & integration tests.
- **Slice C (Eager `idle -> resume` Migration + Reclaim + Docs):**
  `draining-host-transition.ts`, minimal wiring in `Supervisor.ts` &
  `idle-worker-reclaim.ts`, contract updates in
  `topics/reload-safe-provider-runtimes.md`, `topics/provider-host-api.md`,
  `topics/provider-memory-admission.md`, and
  `gaps/no-scheduled-full-provider-host-restart.md`, plus tests.
- **Standalone Dry-Run Verification:**
  Isolated YA profile (`PORT`, `YEP_DATA_DIR`, `YEP_PROVIDER_HOST_RUNTIME_DIR`):
  1. Start an intentionally stale incumbent host (simulating Dec 14 50% cap /
     stale digest) with a live worker.
  2. Reload Hono with rollover off → verify live worker reattaches cleanly.
  3. Trigger `POST /api/dev/provider-host/rollover` → verify fresh `r-<digest8>`
     rolling host launches with `admission-tier-v1` while incumbent stays
     draining with live worker intact.
  4. Launch a new session → verify it lands on the active rolling host.
  5. Safe-reload Hono a second time (`SIGHUP`) → verify BOTH hosts reattach
     with zero dropped workers.
  6. Send a new turn to the verified-idle worker on the draining host → verify
     eager migration terminates it on draining and resumes it on active.
  7. Verify `retire` self-exit on empty rolling hosts and terminal shutdown
     cleanup.
- **Live Server 3-Step Rollout (`work-desktop`):**
  1. Safe-reload Hono with `providerHostAutoRollover: false` → verify all ~30
     Dec 14 sessions reattach cleanly.
  2. Call `POST /api/dev/provider-host/rollover` → verify fresh rolling host
     active with `admission-tier-v1` and Dec 14 host draining intact.
  3. Safe-reload once more → confirm both hosts reattach cleanly; verify new
     sessions and idle->resumed sessions land on the new rolling host.
