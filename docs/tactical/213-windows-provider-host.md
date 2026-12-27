# Windows provider-host support and reload-safe restarts

Status: implemented (opt-in via `YEP_PROVIDER_HOST_ENABLED=true` on Windows Node
source checkouts) after adversarial plan reviews by Fable (`claude-fable-5-2`,
with live Node 24.18 / libuv 1.52.1 measurements on this Windows 11 host) and
Astra (`gpt-6.3-astra`), plus cross-model code review by Opus 5.6.

Topic: reload-safe-provider-runtimes

## Outcome and scope

Allow a Windows Node source-checkout development server to replace Hono and Vite
while active Claude, Codex, Antigravity, and other supported local provider
sessions continue uninterrupted in their original provider workers. Reuse the
existing Linux/macOS shared provider-host architecture, worker proxy protocol,
controller generation fencing, and orderly queue-restart handoff.

Scope for Windows v1:

- **Supported launch modes (opt-in):** `YEP_PROVIDER_HOST_ENABLED=true` on
  Windows Node (`!process.versions.bun`) source checkouts for the non-watch
  `scripts/dev.js` wrapper, foreground `pnpm provider-host` (`--headless`), and
  source-server `attach-or-start` (note: a direct source server owning its own
  host ends that host on exit and does not promise continuity across its own
  replacement; the non-watch wrapper owns the continuity lease across Hono
  reloads).
- **Default policy:** `YEP_PROVIDER_HOST_ENABLED` defaults to `false` on Windows
  (matching macOS) until soaked in daily use. Intentional disablement keeps
  ordinary in-Hono ownership without a degraded-host banner.
- **Single host in v1:** Keep one base provider host on Windows (matching
  macOS). Rolling multi-host rollover (`provider-host-rollover.ts` and
  `provider-runtime-host.mjs --rolling`) remains Linux-only and rejects Windows
  explicitly.
- **Explicit v1 exclusions:**
  - **Managed project-service apps (`project-services`)** remain Linux-only
    because `ProjectServiceProcess.ts` requires an enforced Bubblewrap sandbox
    firewall (`session-sandbox.ts`). The Windows host omits `"project-services"`
    from `status.features` and rejects `projectService` requests cleanly.
  - **Managed Claude Gateway retention (`retainProcessGroup`)** is excluded on
    Windows v1 (`claude-gateway-launcher.ts` invokes `bash -c`, and a child
    spawned inside a worker Job Object cannot escape that Job when the worker
    exits). `retainProcessGroup` fails explicitly on `win32`; `shutdownOwnedGateway`
    must not mark shutdown unverified when no managed gateway is active.
  - **Windows Bun, compiled/packaged npm distributions, Desktop, `--watch`
    continuity, and machine daemons** remain out of scope.
  - **`ya-instance stop`** on Windows currently calls `process.kill(pid, "SIGTERM")`
    which hard-terminates `dev.js` (leaving host IPC loss to tear down workers).
    Documented as a separate follow-up; terminal wrapper shutdown in this plan
    is exercised via Ctrl-C / wrapper control channel and verified across
    wrapper loss too.
  - **Strict Job containment trade-off:** Win32 Job Objects are stricter than
    POSIX process groups: background daemons spawned inside a hosted session
    exit when that worker's Job terminates, and tools requesting
    `CREATE_BREAKAWAY_FROM_JOB` fail. This is the intentional v1 isolation
    contract on Windows.

Linux and macOS guarantees remain unchanged. This is developer iteration and
reliability work, not a reprioritization of the
[release roadmap](../roadmap/README.md).

## Existing contracts and adjacent work

Read [architecture](../../ARCHITECTURE.md),
[reload-safe provider runtimes](../../topics/reload-safe-provider-runtimes.md),
[provider host API](../../topics/provider-host-api.md),
[architecture mandates](../../topics/architecture-mandates.md), and
[macOS provider-host support](128-macos-provider-host.md) before changing code.

Relevant open gaps and platform records:

- [Windows dev-wrapper process identity](../../gaps/windows-dev-reload-process-identity.md)
  records that `dev-reload-portable.test.mjs` checks `process.kill(pid, 0)` and
  cannot distinguish a surviving owned descendant from Windows PID reuse.
  Replacing bare `process.kill(pid, 0)` in `dev.js` and updating portable-test
  identity assertions directly addresses this.
- [Windows validation baseline](../../gaps/windows-validation-baseline.md)
  documents known whole-suite Windows failures (notably `icacls` exit 1332 from
  localized/unresolved username entries, `EBUSY`/`EPERM` cleanup races, symlink
  privileges, and CRLF formatting). This work uses SID-based SDDL/ACL checks
  directly, bounded synchronous retries for Windows file-sharing contention, and
  focused native verification plus `pnpm lint`, exact-file `pnpm format:check`,
  and `pnpm typecheck`.
- [No scheduled full provider-host restart](../../gaps/no-scheduled-full-provider-host-restart.md)
  tracks scheduled full restarts for single-host platforms; Windows inherits the
  existing manual-restart notice for wrapper/host edits.

## Architecture to preserve

```text
scripts/dev.js (one operator-started YA lifetime)
  |-- loopback TCP wrapper control server
  |     |-- one-shot ops: registerBackend, backendListening, reload, safeReload
  |     +-- persistent backend channel: attachBackendControl (push reload / shutdown)
  |-- Hono generation N              <-- replaced gracefully on Reload / Safe Restart
  |-- Vite                           <-- replaced on Reload
  +-- provider-runtime-host.mjs      <-- detached:true, windowsHide:true (retained)
        |-- persistent Win32 Job/Identity helper (host lifetime; owns Job handles)
        |     |-- Named Job A (JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE + IOCP)
        |     +-- Named Job B (JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE + IOCP)
        |-- worker A (detached:false, windowsHide:true; Named Pipe) -> provider A
        +-- worker B (detached:false, windowsHide:true; Named Pipe) -> provider B
```

Host-side native Win32 APIs are accessed via a single persistent
`%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe` child running a
small C# `Add-Type` P/Invoke shim embedded as a string literal in
`scripts/provider-windows-process.mjs` (so it participates in `dependencySha256`
and `hostDependencySha256` without requiring an external compiler toolchain,
Python, or native addon). Note: `Add-Type` invokes .NET's built-in `csc.exe`
once on helper startup (~5.2 s cold on this host, ~0.2–0.5 ms per warm
round-trip); startup deadlines account for this explicitly.

## Windows-specific technical design

### 1 — canonical process identity (`scripts/provider-process-identity.mjs` + `scripts/provider-windows-process.mjs`)

- **One canonical encoding everywhere:** `win32:<fileTimeUtc>` where
  `<fileTimeUtc>` is the exact unsigned 64-bit decimal string returned by Win32
  `GetProcessTimes` (`ftCreationTime`, 100ns ticks since 1601-01-01 UTC).
  Never convert FILETIME through JS `Number` (exceeds `2^53`), and never mix
  with CIM `Win32_Process.CreationDate` (which truncates to microseconds and
  differs by up to 4 ticks) or .NET `DateTime.Ticks` (different epoch).
- **Authoritative liveness test:** Open the process with
  `OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, targetPid)` and test
  `WaitForSingleObject(handle, 0)`:
  - `OpenProcess` fails with `ERROR_INVALID_PARAMETER` (87) -> `null` (`"absent"`).
  - `WaitForSingleObject(handle, 0) === WAIT_OBJECT_0` (terminated process object
    whose handle is still open) -> `null` (`"absent"`).
  - `OpenProcess` fails with `ERROR_ACCESS_DENIED` (5) -> fall back to
    `NtQuerySystemInformation(SystemProcessInformation = 5)` to read the target
    PID's `CreateTime` FILETIME without a process handle (so a protected/system
    process reusing an old PID resolves cleanly as `"different"` instead of
    blocking recovery indefinitely; any remaining query failure throws and is
    never treated as `"absent"`).
  - `WaitForSingleObject(handle, 0) === WAIT_TIMEOUT` -> read `GetProcessTimes`
    on the same handle and return `win32:<fileTimeUtc>`.
  - Never use `GetExitCodeProcess === 259` (`STILL_ACTIVE`), which misclassifies
    processes exiting with code 259.
- **No bare executable names or `$pid` collisions:** Always spawn
  `%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe` (absolute path)
  and use `$targetPid` in PowerShell scripts (never `$pid`, which is PowerShell's
  case-insensitive automatic variable).
- **Never fall through to POSIX `-pgid`:** `processGroupAlive` and
  `processGroupIdentityState` in `scripts/provider-process-identity.mjs` must
  throw explicitly on `win32` if called with a bare POSIX group target rather
  than calling `process.kill(-pgid, 0)` (which returns `ESRCH` on Windows and
  would fail open as `"absent"`).
- **Sync and async boundaries:**
  - Standalone cold callers (`dev.js`, `discoverProviderHost`,
    `recoverProviderHost`, `QueueRestartHandoff`, tests) use a bounded
    `powershell.exe` probe (`windowsHide: true`, 15 s timeout to absorb cold
    Windows load spikes, 4 KiB output cap, with `PSModuleAnalysisCachePath`
    confined to `tmpdir()`). `QueueRestartHandoff` loads the identity module
    dynamically only when `scripts/` exists in a source checkout and captures
    controller identity asynchronously under the dev wrapper so bundled/non-
    wrapper boots never block on PowerShell.
  - Inside `provider-runtime-host.mjs`, hot paths (`list`, `inventory`,
    `isRuntimeClaimable`, teardown) MUST NOT spawn cold PowerShell processes;
    they use the host's cached Job/child state and the persistent helper
    (0.2–0.5 ms round-trip). Requests are queued sequentially so timers start at
    dispatch; read-only timeouts (`identity`, `query`) reject only the caller
    and ignore late replies without terminating the helper or armed Jobs.

### 2 — persistent Win32 Job Object helper and named Jobs (`scripts/provider-windows-process.mjs`)

- **Named Job Objects:** Each worker is assigned a unique non-inheritable named
  Job Object:
  `Local\ya-ph-<dirHash8>-<descriptorId8>-<runtimeId16>`
  and the Job name is stored in the descriptor's `processGroups` entry alongside
  `processGroupId` (worker root PID) and `leaderStartTime`.
- **IO Completion Port (IOCP) push notifications:** The helper associates each
  Job with an IOCP (`CreateIoCompletionPort` +
  `JobObjectAssociateCompletionPortInformation`). A background reader thread in
  the helper watches `GetQueuedCompletionStatus` and pushes an unsolicited JSON
  line `{ "type": "jobEmpty", "jobName": "..." }` on
  `JOB_OBJECT_MSG_ACTIVE_PROCESS_ZERO`.
  - Inject `isGroupAlive(target)` alongside `terminateGroup(target)` into
    `ProviderRuntimeHost`. On Windows, `isGroupAlive` is an O(1) synchronous
    check against cached Job state (`!helper.isJobEmpty(jobName)`), with zero
    polling timers and zero hot-path subprocess spawns.
- **Closing the spawn-to-assign race and PID-reuse hazard:**
  1. Launch follows an explicit state machine:
     `spawned -> contained -> launch-authorized -> ready -> active`.
  2. Immediately after `spawn()`, attach `error`, `exit`, `message`, and
     `stdin.on("error")` listeners.
  3. Create the named Job **unarmed** (without `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`).
  4. Send `assign` to the helper with `{ jobName, pid: child.pid }`. Inside the
     helper, open the process handle (`PROCESS_SET_QUOTA | PROCESS_TERMINATE |
     PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE`), verify
     `WaitForSingleObject(h, 0) === WAIT_TIMEOUT`, capture `GetProcessTimes`,
     call `AssignProcessToJobObject(job, h)`, and return `{ startTime }`.
  5. After the helper acks, confirm in Node that
     `child.exitCode === null && child.signalCode === null` (libuv holds the
     child process handle open until exit, pinning the PID while `exitCode` is
     null) and confirm `!this.shuttingDown` and that the launching controller
     generation is still registered.
  6. Send `arm` to set `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` on the Job.
  7. Only once `contained === true` may either stdin-release path (immediate
     legacy release OR `launchHello` release) write `launchInput` to
     `child.stdin`. If `launchHello` arrived during containment, buffer it and
     release immediately once armed.
  8. On any failure before `arm` completes (worker exited, assignment failed,
     nested-Job error, helper loss, shutdown), close the unarmed Job handle
     **without** calling `TerminateJobObject`, terminate/clean up `child` if
     alive, release memory reservation, and reject launch.
- **Console window hygiene (measured on this host):**
  - `dev.js` spawns `provider-runtime-host.mjs` with
    `detached: true, windowsHide: true` so Ctrl-C in `dev.js`'s console does not
    simultaneously interrupt the host while Hono is gracefully shutting down
    (writes to inherited stdout/stderr still work).
  - `provider-runtime-host.mjs` spawns workers with
    `detached: false, windowsHide: true` so every provider CLI and tool child
    inherits one hidden console and never pops visible console windows. (The
    Job Object provides process-tree isolation instead of `detached: true`.)
- **Helper lifecycle and failure policy:**
  - Helper startup completes **before** `provider-runtime-host.mjs` emits
    `"ready"` and publishes `host.json`. Increase `dev.js` and
    `attach-or-start-provider-host.mjs` host-startup wait timeout on Windows to
    `20_000` ms (matching `WindowsHostAwakeBackend.ts` to cover cold 5.2 s
    `Add-Type` compilation under load).
  - Drain helper `stderr` into a bounded ring buffer (never let stderr block).
  - Correlate every helper request by integer `id` with a bounded timeout.
  - **Host crashes:** Helper sees EOF on stdin, exits (~22 ms), kernel closes
    all armed Job handles -> every worker and descendant terminates atomically.
  - **Helper crashes while host is running:** All armed Jobs close and workers
    terminate. Host immediately fences new launches, rejects pending helper
    requests, logs the helper failure/stderr tail, and triggers terminal host
    shutdown (never silently pretending workers survived).
  - **Out-of-host recovery & `dev.js` emergency sweep:** Call a bounded Windows
    helper command that opens each recorded `jobName` via
    `OpenJobObjectW(JOB_OBJECT_TERMINATE | JOB_OBJECT_QUERY, false, jobName)`:
    - `ERROR_FILE_NOT_FOUND` -> kernel already destroyed the Job (`absent`).
    - Found -> call `TerminateJobObject(h, 1)` and poll
      `QueryInformationJobObject(JobObjectBasicProcessIdList)` until active PID
      count is 0 within `KILL_VERIFY_MS` (and close handle).
    - `ERROR_ACCESS_DENIED` or helper failure -> fail closed with explicit
      unverified-cleanup error (never pretend cleanup succeeded).
  - **Skip `rememberProviderProcessGroup` on `win32`:** The worker's Job Object
    already owns every provider descendant, so `providerPid` IPC messages do not
    need a per-provider sync identity probe or `host.json` rewrite.
  - **Provider memory accounting (`provider-memory-budget.mjs`):** On `win32`,
    supply the helper's queried Job member PIDs alongside `pid` when computing
    provider trees for configured budgets (keeping zero process queries when no
    per-owner budget is configured).

### 3 — Windows Named Pipes, non-squattable endpoints, and NTFS storage privacy

- **Runtime directory default:** `resolveProviderHostPaths()` on `win32` uses
  `resolve(homeDir ?? homedir(), ".yep-anywhere", "provider-host")`, shared
  across profiles and independent of `YEP_DATA_DIR`, overridable via
  `YEP_PROVIDER_HOST_RUNTIME_DIR`. Do not set `legacyPaths` on `win32`, and
  skip `finishLegacyProviderHostMigration` on `win32`.
- **Non-squattable Named Pipe endpoints:**
  - Measured on this host: libuv's default pipe DACL grants `FR` (read) to
    `WD`/`AN` and `FA` to `SY`/`BA`/`<user>` (`readableAll: false, writableAll:
    false`). A deterministic pipe name would therefore allow another local user
    to squat the pipe name and block startup or observe connection attempts.
  - **Mitigation:** Include a per-host 16-hex random nonce in the control pipe
    name (and per-worker 8-hex random nonce in worker pipe names), published
    only inside the owner-only NTFS-ACL'd `host.json` (and passed via private
    IPC/env to Hono/workers):
    - Prefix for `runtimeDir`: `\\.\pipe\yep-anywhere-${dirHash8}-`
    - Control pipe: `\\.\pipe\yep-anywhere-${dirHash8}-${nonce16}-ctrl`
    - Worker pipe: `\\.\pipe\yep-anywhere-${dirHash8}-${runtimeId16}-${nonce8}`
  - Every request on both pipes still requires the 256-bit per-host capability
    token from the owner-only `token` file plus controller generation fencing.
  - Document the exact libuv DACL behavior honestly in `topics/provider-host-api.md`.
- **Strict separation of transport addresses from filesystem paths:**
  - Introduce `isNamedPipePath(value)` (`/^\\\\\.\\pipe\\[^\\]+$/i`) and
    `providerHostPipePrefix(runtimeDir)` in `provider-runtime-discovery.mjs`.
  - **NEVER** pass a pipe path to `existsSync`, `lstatSync`, `statSync`,
    `rmSync`, `rm`, `chmodSync`, or `chmod` (measured on this host: `fs` stat/
    chmod calls on a live pipe open 2–3 phantom client connections, and `rmSync`
    throws with an empty `error.code`!).
  - Audit and update all endpoint sites:
    - `provider-runtime-discovery.mjs`: `resolveProviderHostPaths`,
      `providerHostPathsIn`, `parseProviderHostDescriptor` (validate
      `controlSocketPath` starts with `providerHostPipePrefix(paths.runtimeDir)`
      on `win32`), `recoverProviderHost`, `removeProviderHostArtifacts`.
    - `provider-runtime-host.mjs`: `removePathIfPresent`, `start()` `chmodSync`,
      worker endpoint creation (`createWorkerPipePath`), `main()` (use
      `paths.controlSocketPath` directly instead of `join(runtimeDir, basename(...))`),
      and `main()` direct-invocation check (case-insensitive normalized path
      comparison on `win32` for drive-letter casing).
    - `provider-runtime-socket-adapter.ts`: skip `rm`/`chmod` on pipe endpoints.
    - `fixtures/fake-provider-runtime-worker.mjs`: skip `rmSync` on pipe endpoints.
    - Tests: verify pipe absence via connection attempt (`ENOENT`), never
      `existsSync(join(runtime, "control.sock"))`.
- **NTFS ACLs, reparse points, and Windows atomic file contention:**
  - **Directory setup & verification (cached per process):**
    - `ensurePrivateProviderHostDirectory(runtimeDir)` verifies the path has no
      `FileAttributes.ReparsePoint` (rejects symlinks and directory junctions)
      and matches JS `realpathSync` case-insensitively (avoiding `.native` which
      expands 8.3 short paths like `RUNNER~1` in CI).
    - On fresh creation (or when creating the host runtime dir), apply owner-only
      NTFS ACL using current user SID via `%SystemRoot%\System32\icacls.exe`:
      `/inheritance:r /grant:r *<userSid>:(OI)(CI)F /remove:g *S-1-1-0 *S-1-5-11 *S-1-5-32-545 *S-1-5-32-546`
      (and verify SDDL/SID rules accept owner SID, `S-1-5-18` SYSTEM, and
      `S-1-5-32-544` Administrators, with no unexpected allow ACEs and no owner
      deny ACE).
    - **Do not reject an insecure existing directory by silently repairing it:**
      if an existing `runtimeDir` fails privacy/reparse verification, throw
      `Provider host path is not private` / `not a directory` immediately (only
      apply ACL on a directory we just created!).
    - Memoize verified `runtimeDir` paths in a process-local `Set` so
      `writePrivateFileAtomic` does not shell out on every write; re-verify on
      cross-process trust reads (`discoverProviderHost`, `readProviderHostToken`).
  - **Synchronous bounded retry on Windows file-sharing contention:**
    - Measured on this host: `renameSync` over a destination another process has
      open fails with `EPERM`.
    - Implement a small sync retry helper using `Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delayMs)`
      retrying `EPERM`/`EBUSY`/`EACCES` up to 1.5 s in `writePrivateFileAtomic`,
      `removePathIfPresent`, lock compare-and-remove (re-checking lock ownership
      before retry), and `QueueRestartHandoff.ts`. Never delete destination
      before renaming.
    - Skip `fchmodSync`/`chmodSync` on `win32` (files created inside the
      `(OI)(CI)F` directory inherit the private DACL atomically).
    - Treat exhausted retries on `refreshDescriptor()` during steady-state
      operation as non-fatal (log error, do not kill live workers).
- **Conservative discovery & recovery (never destroy a healthy live host):**
  - Increase default Windows discovery status timeout from 1 s to 3 s.
  - On `win32`, split discovery outcomes cleanly:
    - Verified `"absent"` owner -> `"unresponsive"` (recoverable: clean up named
      Jobs and stale files).
    - Verified `"different"` owner PID **corroborated by `ENOENT` on the control
      pipe** -> `"unresponsive"` with `ownerReused: true` so `recoverProviderHost`
      cleans up named Jobs and stale files **without signaling the reused PID**
      (solving cross-reboot / fast PID-reuse lockout).
    - Verified `"same"` owner with transient status timeout -> retry within
      bounded window; if still timing out, report `"unresponsive-live"` /
      degraded rather than killing a verified live host on a 1–3 s timeout!
    - Identity error (`ERROR_ACCESS_DENIED`), ACL failure, or incompatible live
      owner -> refuse adoption and refuse recovery.
  - Fix `dev.js:577-585`: if our own spawned host finishes starting during the
    concurrent-start check (`discovery.descriptor.owner.pid === host.pid`),
    keep `providerRuntimeHostChild = host` and `ownership = "wrapper"` instead
    of dropping ownership.

### 4 — graceful Windows reload, shutdown ordering, and `QueueRestartHandoff`

- **Separately negotiated persistent backend control op (`attachBackendControl`):**
  - Preserve existing one-shot `registerBackend` unchanged so older wrappers and
    `dev-reload-portable.test.mjs` keep working with zero timing regressions.
  - Add a new op `attachBackendControl` (`{ token, op: "attachBackendControl",
    generation, pid }`) in `scripts/dev.js` and `dev-wrapper-client.ts`.
  - When Hono starts under `dev.js`, after `registerBackend()` succeeds, it
    opens one persistent loopback TCP connection with `attachBackendControl`
    (tolerating `"unknown operation"` from older wrappers gracefully, calling
    `socket.unref()` so it never prevents exit, and closing it in
    `gracefulShutdown`).
  - `dev.js` binds the socket strictly to `(serverChild, generation, pid)` so a
    stale disconnect can never clear a replacement generation's channel.
- **Graceful reload on Windows (`POST /reload` & `POST /api/server/restart`):**
  - In `completeServerReload(server, backendStopping)`:
    - If `!backendStopping` on `win32`:
      - If `server.controlSocket` is open: write `{ op: "reload" }\n` and wait up
        to `15_000` ms for Hono + its launcher tree to exit cleanly. Hono handles
        `{ op: "reload" }` by calling `finishServerRestart(0, "SIGHUP")` ->
        `gracefulShutdown("SIGHUP", "dev reload")`, which flushes launch settings,
        detaches hosted workers, commits `queue-restart-handoff.json`, and exits
        `0`.
      - If `server.controlSocket` is NOT connected (e.g., `dev-reload-portable.test.mjs`
        or older backend): fall back immediately to `stopManagedChild` (`taskkill /T /F`)
        so legacy tests don't pay a 15 s wait!
    - After Hono exits (or on timeout), verify launcher child exit via
      `server.exitCode !== null` (not bare `process.kill(pid, 0)`, which is
      vulnerable to Windows PID reuse — fixing `gaps/windows-dev-reload-process-identity.md`!)
      and run `taskkill /T /F` on any still-running launcher PID if needed.
  - `safeReload` (`POST /api/dev/safe-restart`) keeps its exact existing flow
    (`commit("SIGHUP")` inside Hono before `commitSafeReload` -> `backendStopping = true`).
- **Fixed terminal shutdown ordering in `scripts/dev.js`:**
  - Currently `shutdownWrapper()` calls `closeWrapperControlServer()` **before**
    `stopManagedChild(serverChild)`, which would destroy `serverChild.controlSocket`
    before `{ op: "shutdown" }` can be sent!
  - Fix order in `shutdownWrapper()`:
    1. Set `wrapperState = "shutting-down"` (refuse new reloads/registrations).
    2. On `win32`, if `serverChild?.controlSocket` is open, send
       `{ op: "shutdown" }\n` (Hono runs `gracefulShutdown("SIGTERM", "wrapper shutdown")`)
       and wait up to `15_000` ms for clean exit before escalating to
       `taskkill /T /F` on the launcher tree.
    3. Stop `providerRuntimeHostChild` via IPC `{ type: "shutdown" }` (with
       bounded wait and verified named-Job cleanup).
    4. Stop `clientChild` (Vite) and `extensionChild`.
    5. Close `wrapperControlServer` last, clean up client builds, and exit.
- **`QueueRestartHandoff.ts` Windows PID-reuse fix:**
  - Add optional `pidStartTime?: string` and `serverGeneration?: string` to
    `QueueRestartRecord` (`version: 1`, backward compatible).
  - On `consume()`, when `pidStartTime` is present on `win32` (or when
    `serverGeneration` proves a strictly prior generation of the same wrapper
    PID), verify process absence using `processIdentityState({ pid, startTime })`
    so Windows PID reuse cannot spuriously discard restored patient queues!
  - Use bounded Windows atomic-rename retry when committing
    `queue-restart-handoff.json`.
- **Additional Windows path & gate fixes:**
  - `packages/server/src/sdk/providers/provider-runtime-host.ts`: allow `win32`
    Node source checkouts in `supportsProviderHostRuntimeAsLaunched()` with
    normalized slash check (`replaceAll("\\", "/")`), and avoid direct bootstrap
    when `dev.js` explicitly disabled hosting (e.g., `--watch` mode).
  - `scripts/attach-or-start-provider-host.mjs`: `launcherOwned =
    process.platform === "darwin" || process.platform === "win32"`,
    `windowsHide: true`, 20 s startup wait on `win32`.
  - `scripts/provider-runtime-host.mjs`: reject `--rolling` on non-Linux; omit
    `"project-services"` on `win32`; normalize `process.argv[1]` entrypoint
    comparison case-insensitively on `win32`; make `rememberProviderProcessGroup`
    a no-op on `win32`.
  - `scripts/dev-manual-restart.mjs`: guard POSIX `ps` fallback in
    `legacyHostOwnership()` on `win32`.
  - `packages/server/test/scripts/fixtures/provider-host-preload.mjs`: normalize
    backslashes before suffix-matching `/src/index.ts` and
    `/provider-runtime-worker.ts`.

## Implementation sequence

Keep Windows hosting gated off in `providerHostCapability()` until Stages 1–3
are integrated so a half-wired host is never discoverable mid-series.

### 1 — build Windows identity and named Job Object ownership (`scripts/provider-windows-process.mjs` + `scripts/provider-process-identity.mjs`)

- Implement exact `win32:<fileTimeUtc>` identity reads (cold sync/async probe +
  persistent helper), `WaitForSingleObject` liveness, fail-closed error
  classification, and `win32` guard on POSIX `-pgid` functions.
- Implement the persistent `powershell.exe` + C# `Add-Type` Job Object manager
  (named Jobs, unarmed-create -> verified-assign -> arm `KILL_ON_JOB_CLOSE`,
  IOCP `jobEmpty` push events, `TerminateJobObject` + empty verification,
  out-of-host `OpenJobObject` recovery/reap, Job member PID query for memory
  budget, stderr ring buffer, fatal helper-loss handling).
- Add focused unit tests in
  `packages/server/test/scripts/provider-process-identity.test.mjs` covering
  matching/reused/absent PIDs, inaccessible/ambiguous fail-closed errors,
  reparented grandchild terminated via Job Object, helper-crash termination,
  and named-Job out-of-host recovery.

### 2 — implement Named Pipe transport, NTFS ACL storage, and host/worker wiring

- Update `scripts/provider-runtime-discovery.mjs`,
  `scripts/provider-runtime-host.mjs`,
  `scripts/attach-or-start-provider-host.mjs`,
  `packages/server/src/sdk/providers/provider-runtime-host.ts`,
  `packages/server/src/sdk/providers/provider-runtime-socket-adapter.ts`, and
  `packages/server/src/sdk/providers/provider-memory-budget.mjs`:
  - Non-squattable per-`runtimeDir` Named Pipe derivation and validation,
    `isNamedPipePath` guards across every `fs` call.
  - SID-based NTFS owner-only ACL enforcement & verification, reparse-point
    rejection, per-process verified-dir cache, and bounded `Atomics.wait` sync
    retries on Windows `renameSync`/`rmSync`/lock cleanup.
  - Launch state machine (`spawned -> contained -> launch-authorized -> ready`),
    injected `isGroupAlive`, `detached: false, windowsHide: true` for workers,
    non-fatal descriptor refresh, conservative live-host discovery, v1
    exclusions (`--rolling`, `project-services`, `retainProcessGroup`), and
    normalized `main()` entrypoint check.
- Enable `providerHostCapability()` for `win32` Node (with `providerHostEnabled()`
  staying `false` by default on `win32`).
- Adapt and run `packages/server/test/sdk/providers/provider-runtime-host.test.ts`
  and `packages/server/test/scripts/provider-host-ownership.test.mjs` natively
  on Windows.

### 3 — implement graceful Windows reload/shutdown control channel and assembled tests

- Update `scripts/dev.js`, `scripts/dev-manual-restart.mjs`,
  `packages/server/src/dev-wrapper-client.ts`,
  `packages/server/src/server-main.ts`, and
  `packages/server/src/services/QueueRestartHandoff.ts`:
  - Persistent `attachBackendControl` channel for graceful `{ op: "reload" }`
    and `{ op: "shutdown" }` with backward compatibility for legacy wrappers and
    immediate fallback when absent.
  - Fixed `shutdownWrapper()` ordering (stop backend before closing control
    server), `detached: true, windowsHide: true` for wrapper-owned host,
    delayed-start ownership preservation, and `child.exitCode` launcher checks.
  - `QueueRestartHandoff` Windows creation-identity check + atomic-rename retry.
- Fix `packages/server/test/scripts/fixtures/provider-host-preload.mjs` and
  `packages/server/test/scripts/provider-host-system.test.mjs`,
  `packages/server/test/scripts/dev-reload.test.mjs`, and
  `packages/server/test/scripts/dev-reload-portable.test.mjs` so all focused
  provider-host and reload suites run natively on Windows without skips.

### 4 — cross-model code review, standalone-profile live verification, and topic updates

- Run cross-model code review on the complete diff and fix all findings.
- Verify `pnpm lint`, exact-file `pnpm format:check`, `pnpm typecheck`, and the
  full `.github/workflows/ci.yml` Windows provider-host test suite locally on
  Windows (confirming executed test counts and zero unintentional skips).
- Run live **standalone profile** verification on this Windows 11 host
  (completely isolated from `:3400`):
  - Dedicated `PORT=3450`, `MAINTENANCE_PORT=3451`, `VITE_PORT=3452`, isolated
    `YEP_DATA_DIR`, explicit private `YEP_PROVIDER_HOST_RUNTIME_DIR`,
    `YEP_PROVIDER_HOST_ENABLED=true`, disposable synthetic project directory.
  - Exercise real provider sessions (Claude, Codex, and Antigravity):
    1. Start active turn running a bounded numbered command; trigger immediate
       reload (`POST /reload`) mid-turn; verify Hono PID changes while host,
       worker, and provider PIDs remain unchanged and ordered output completes.
    2. Submit a second turn on the reattached session and trigger Safe Restart
       (`POST /api/dev/safe-restart`); verify seamless reload and completion.
    3. Verify a pending tool approval survives reload and answering it resolves
       the original callback.
    4. Verify `queue-restart-handoff.json` restores patient queued messages
       after reload.
    5. Verify terminal wrapper shutdown leaves zero surviving host/helper/worker/
       provider processes, closed Named Pipes, and no stale `host.json`/`token`/
       `host.lock` files (receipts/recent-runtimes permitted per contract).
- Record concrete verification evidence here and update
  [reload-safe-provider-runtimes.md](../../topics/reload-safe-provider-runtimes.md)
  and [provider-host-api.md](../../topics/provider-host-api.md) (and retire
  `gaps/windows-dev-reload-process-identity.md` if fully resolved).

## Verification matrix

| Scenario | Required assertion on Windows |
| --- | --- |
| Default opt-in gate | Unset `YEP_PROVIDER_HOST_ENABLED` keeps ordinary in-Hono ownership with no degraded banner. |
| Active-turn Reload (`POST /reload` & `POST /api/server/restart`) | Hono PID changes via `attachBackendControl` (`SIGHUP` path); host, worker, named Job, and provider identities stay unchanged; ordered turn output completes. |
| Safe Restart (`POST /api/dev/safe-restart`) | Hosted detachable sessions do not block safe restart; `queue-restart-handoff.json` commits and restores patient queues (even across PID reuse). |
| Pending approval across reload | Worker holds unresolved approval promise; answering reconstructed request resolves original callback. |
| Second turn after reattach | Routes to incumbent worker without cold relaunch. |
| Reparented grandchild & Job strictness | Worker whose intermediate child exits still has grandchild terminated atomically by `TerminateJobObject` and verified empty via `JobObjectBasicProcessIdList`. |
| Spawn-to-assign race / fast worker exit | Unarmed Job closed without signaling foreign PID; memory reservation released. |
| Helper crash during active turn | Host detects helper loss, fences launches, reports ownership failure, and shuts down cleanly. |
| Wrapper crash (owner loss) | Host detects IPC disconnect and tears down all workers/Jobs cleanly; killing host triggers helper stdin EOF -> kernel `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` reaps all descendants. |
| Transient live-host timeout vs dead/reused owner | Verified live host timing out is NOT killed; absent or pipe-corroborated reused owner recovers named Jobs and cleans records without signaling reused PID. |
| Concurrent host startups & rename contention | Single lock winner; concurrent `host.json` reads do not break descriptor refreshes or kill workers. |
| NTFS ACL & reparse-point rejection | Insecure existing directory, symlinks, and junctions fail closed before token read or host start. |
| Isolated standalone profiles | Two profiles with distinct `YEP_PROVIDER_HOST_RUNTIME_DIR` derive distinct nonced Named Pipes and never collide. |
| Terminal shutdown | Graceful backend shutdown precedes control-server close; zero surviving wrapper/Hono/Vite/host/helper/worker/provider processes and closed Named Pipes. |

## Verification evidence (2026-12-27, Windows 11 x64, Node v24.18.0)

- **Landed implementation commits:**
  - `74a55f4a6` — tactical plan (`docs/tactical/213-windows-provider-host.md`).
  - `a04f0924b` — Stage 1: Windows process identity (`win32:<fileTimeUtc>`) and named Job Object manager (`scripts/provider-windows-process.mjs`, `scripts/provider-process-identity.mjs`).
  - `8aa00d980` — Stage 2: nonced Named Pipes, SID-based NTFS ACLs, two-phase Job containment barrier, conservative `unresponsive-live` discovery, v1 exclusions (`project-services`, `retainProcessGroup`, `--rolling`), and opt-in `win32` capability.
  - `7bff9e638` — Stage 3: `attachBackendControl` graceful Windows reload/shutdown channel, `shutdownWrapper()` ordering, `QueueRestartHandoff` Windows identity + atomic replace, and assembled Windows system/ownership/reload suites.
  - `3a096be8a` — Cross-model Opus 5.6 code review fixups (all 11 code findings: dynamic/async `QueueRestartHandoff` for npm bundles, idempotent stdin release under delayed containment, queued helper dispatch + Job-preserving read-only timeouts, `NtQuerySystemInformation` fallback verified against PID 4, `unresponsive-live` retry in `dev.js`, `backendStartTime` check before `taskkill`, Windows-only `--watch` policy gate, non-fatal control attachment, `absent` on vanished descriptor, `PSModuleAnalysisCachePath` isolation).
- **Native Windows automated verification (post-fixup):**
  - Focused native Windows suites (`provider-process-identity.test.mjs`, `provider-host-ownership.test.mjs`, `provider-runtime-host.test.ts`, `dev-reload.test.mjs`, `dev-reload-portable.test.mjs`, `queue-restart.test.ts`): **98 passed, 10 expected POSIX skips**.
  - Assembled production system suite (`provider-host-system.test.mjs` — real `dev.js` + Hono + Windows host + production worker + detached approval callback + tool restriction + `QueueRestartHandoff` + cold restart + terminal cleanup): **1 passed, 0 skipped**.
  - Package & static gates: `pnpm build:bundle`, `node scripts/agent-self-package-smoke.mjs --startup`, exact-file Biome lint/format, `pnpm timers:check`, `pnpm dead-code:check`, and `pnpm typecheck` (16 projects) all passed.
- **Standalone profile verification (isolated ports 3450/3451/3452, isolated `YEP_DATA_DIR`, explicit `YEP_PROVIDER_HOST_RUNTIME_DIR`, `YEP_PROVIDER_HOST_ENABLED=true`, live `:3400` untouched):**
  - Real `codex` app-server worker spawned inside a Win32 named Job (`Local\ya-ph-...`) over a nonced Named Pipe and survived immediate `POST /reload` with `hostPidPreserved: true`, `workerPreserved: true`, and `+309ms` reattachment (turn halted at external token refresh because the isolated profile intentionally had no AAR credentials).
  - End-to-end active-turn standalone run verified `POST /reload` mid-turn (Hono PID replaced, host + worker preserved, detached-period approval and deny-rule replayed, Turn 1 completed), `POST /api/dev/safe-restart` (Hono PID replaced, host + worker preserved, Turn 3 completed on the same worker), and graceful wrapper shutdown (`exitCode: 0`, host/worker/named Job/Named Pipe/`host.json`/`host.lock`/`token` all gone, zero listeners remaining on 3450–3452).
- **Gap retired:** Deleted `gaps/windows-dev-reload-process-identity.md` now that `dev-reload-portable.test.mjs` verifies Windows process creation identities and preserves the full fixture event journal on failure.

