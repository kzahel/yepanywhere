# Windows Claude abort outlasts teardown verification and can orphan child trees

On Windows, aborting a busy or rate-limited Claude session (including during a
router account switch via `POST /api/agent-auth-router/sessions/:id/switch`)
deterministically fails teardown verification and can leave background child
processes orphaned:

1. **7-second Windows SDK shutdown vs. 5-second YA verification budget.**
   `ClaudeSession.abort()` (`packages/server/src/sdk/providers/claude-session.ts:411-414`)
   only calls `this.abortController.abort()`. In `@anthropic-ai/claude-agent-sdk`
   (`sdk.mjs`), closing a query waits 2 s after stdin closes, and on `win32`
   skips `SIGTERM` and schedules a second 5 s timer before calling `kill("SIGKILL")`
   and aborting `spawnOpts.signal` (~7 s total, as noted in
   `packages/server/src/sdk/providers/claude-child-process.ts:14-18` and
   `topics/provider-abstraction.md:181-186`). Meanwhile,
   `ProcessTeardown.abortAndVerify()` (`packages/server/src/supervisor/process-teardown.ts:342-352`)
   enforces `PROCESS_ABORT_TIMEOUT_MS = 5_000`
   (`packages/server/src/supervisor/provider-abort-verification.ts:1`). At ~5 s,
   `abortAndVerify` throws `Provider PID <pid> is still running after abort`,
   `retainLifecycleTeardownFailure` keeps the process registered with
   `hasUnverifiedProviderOwnership = true` until it finally exits ~3 s later,
   and `AgentAuthRouter.switchBinding()` (`packages/server/src/services/AgentAuthRouter.ts:946-953`)
   returns HTTP 409 `RouterSwitchShutdownFailed` even though the new pin is
   already persisted. During that unverified window, immediate resume/send
   attempts are rejected (`prior provider teardown is in progress or unverified`).
2. **Client skips refresh on `RouterSwitchShutdownFailed`.**
   `SessionRouterAccountPane.tsx:177-186` only calls `onSwitched()` in the
   success branch; on 409 it shows an error toast without refreshing the binding
   that the server already saved.
3. **`taskkill` 1 s timeout falls back to leader-only `SIGKILL`, orphaning descendants.**
   When the SDK finally calls `kill("SIGKILL")` at ~7 s, `ownedClaudeProcess`
   calls `signalProcessTree(child, "SIGKILL")` (`packages/server/src/utils/processTree.ts:58-66`),
   which calls `terminateWindowsProcessTree(child)` with default
   `TASKKILL_TIMEOUT_MS = 1000` (`processTree.ts:19`) and falls back on failure
   to `child.kill("SIGKILL")`. Under heavy host load, `taskkill.exe /PID <pid> /T /F`
   exceeds 1000 ms, so the fallback kills only `claude.exe` (observed at +8.037 s
   in `server.log`) and leaves descendant shell/build trees (`bash.exe` ->
   `cargo.exe` -> `rustc.exe`) alive as orphans holding locks in the repo.

Not fixed in place because this session was scoped to diagnosing and recovering
a live rate-limited session while sibling sessions were actively editing the
working tree.

Cheap fix:
- In `ClaudeSession.abort()` (`claude-session.ts`), don't rely solely on the
  SDK's 7 s Windows timer: on `win32`, schedule `stopProcessTree(this.capturedProcess)`
  after a short stdin-close grace (e.g. 2 s, matching POSIX's ~4 s total stop)
  so teardown completes inside `PROCESS_ABORT_TIMEOUT_MS`.
- Raise `TASKKILL_TIMEOUT_MS` in `packages/server/src/utils/processTree.ts`
  (1 s is too tight under Windows CPU/disk contention) and avoid silently
  masking tree-kill failure with leader-only `SIGKILL` without logging or
  retrying descendant cleanup.
- Refresh session/account state in `SessionRouterAccountPane.tsx` when a switch
  fails after persisting the new binding (or surface that the pin changed and
  stop is settling).

Found 2026-12-27 while investigating session `e757fe9a-fc50-4b2c-9a58-908eccb8a14a`
after a live router account switch during a 429 rate-limit retry loop on Windows.
