# CLI-launched session idle reaping & KV-cache-bounded retention

- **Date:** 2026-12-26
- **Contributing-model:** 4-neon
- **Status:** Sketch (awaiting user confirmation to queue for implementation)

## Problem

On 2026-12-26, a single bulk audio-listening script (`listen.py` in `~/draft`)
launched ~255 single-turn Antigravity sessions via `ya-v0 new` without calling
`ya-v0 stop`. Because `~/.yep-anywhere/server-settings.json` sets
`"idleReapHours": 12`, YA kept all 255 finished unsupervised processes alive for
up to 12 hours, consuming ~489/512 inotify instances and degrading live YA
updates (including boss-session watcher updates).

Keeping an idle provider process alive past the LLM server's prefix/KV-cache
retention window buys little warmth when no user viewer, active job, pending
input, or keepalive lease needs it, while holding OS processes, RSS, and
inotify watchers.

## Proposal

1. **Per-session idle-reap controls on `ya-v0 new` / Agent API v0 `createSession`:**
   - `--stop-on-idle` (API field `stopOnIdle?: boolean`, or `idleTimeoutSeconds: 0`):
     stop the provider process as soon as the turn settles to `idle` and no
     human viewer, pending queued input, approval request, or active keepalive
     lease holds it.
   - `--idle-timeout <seconds>` (API field `idleTimeoutSeconds?: number`):
     override `ProcessViewerLifecycle`'s per-process `idleTimeoutMs` (already a
     per-process field in `packages/server/src/supervisor/ProcessViewerLifecycle.ts`).

2. **KV-cache-bounded default idle reaping:**
   - For **CLI/API-launched sessions** (`ya-v0 new` / Agent API `createSession`)
     that do not pass an explicit `--idle-timeout`: default idle reaping to the
     provider's server-side prefix/KV-cache retention window (reusing
     `CacheMissBillingMonitor.promptCacheExpiresAt(process)` / `retentionMinutes`
     in `packages/server/src/services/CacheMissBillingMonitor.ts`: ~5 min
     Antigravity, ~10 min Codex, ~60 min Claude, plus a short grace such as
     60 s), clamped to `<= server idleTimeoutMs`, rather than inheriting a 12 h
     interactive `idleReapHours`.
   - **Open option for user:** extend the same KV-cache-TTL cap (when unviewed
     and no jobs/leases/keepalive are active) to **all** sessions (or as a
     settings mode `"kvCache"` alongside numeric `idleReapHours`), since an
     unviewed idle session whose server-side KV cache has already expired has
     minimal reason to hold a live provider process and inotify watchers.

3. **Safety invariants (unchanged):**
   - Never reap while `hasViewers()`, pending user/queued input, active
     tool/approval request, prompt-cache keepalive lease, or active background
     job / provider retention lock holds the process.
   - Reaping stops the provider process cleanly; session history stays resumable
     on disk as usual.
   - Update `ya-v0 --help` and `~/agents/topics/helper-scripts.md` once shipped.
