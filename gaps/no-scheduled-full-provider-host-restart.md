# No scheduled full restart to roll an outdated provider runtime host

Safe reload (`POST /api/dev/safe-restart`) only reloads Hono/Vite via `SIGHUP`
and intentionally leaves `provider-runtime-host` running forever
(`packages/server/src/routes/dev.ts:72-88`,
`packages/server/src/services/SafeRestartService.ts`,
`packages/server/src/safe-server-restart.ts`,
`scripts/dev.js:767-794`). Because reload-safe hosted sessions are treated as
preserved rather than blockers, `SafeRestartService` commits immediately while
sessions are active, and `scripts/dev.js` exposes only `safeReload` and
`reload` control ops—neither of which restarts `provider-runtime-host`.

On a busy host that is rarely idle, there is no way to queue a full restart
that waits for a safe idle point and then replaces `provider-runtime-host`
cleanly. In practice, a server can stay pinned on a stale provider host daemon
indefinitely after host-side fixes land.

## Concrete incident

Commit `8aaa05162` (2026-12-10) fixed the 30-second safe-restart reattach
deadline race by adding `refreshDetachedAttachDeadlines()` on `registerServer`
in `scripts/provider-runtime-host.mjs:553-565` and `1755-1770`. Because the
running `provider-runtime-host` process on the dev host had been started on
2026-12-05 (`hostSha256: ce7323fd...` vs on-disk `b933f061...`) and no full
restart had ever found an idle window, two subsequent safe reloads on
2026-12-11 (`21:33:57Z` with 20 sessions; `22:43:26Z` with 17 sessions) still
hit the pre-fix 30s attach timeout—compounded by ~7.5s spent on startup
`CodexScanner` (4,280 `.jsonl` files) and catalog reconciliation—and reaped 8
and 11 active sessions respectively (`Failed to reattach session ...: Retained
provider owner is unavailable; hosted cold continuation is not qualified`),
interrupting in-turn Codex, Claude, and Antigravity sessions.

## Progress: rolling rollover on Linux

[Tactical 209](../docs/tactical/209-rolling-provider-host-rollover.md) removes
the need for a full restart when only the provider host changed on Linux. A
reloaded server starts a current host beside the outdated one, and the old
host's workers finish there. It never waits for zero active turns, and it works
under an older running wrapper. The contract is in
[rolling provider-host rollover](../topics/reload-safe-provider-runtimes.md#rolling-provider-host-rollover).
It is triggered by hand unless `providerHostAutoRollover` is on.

This gap stays open for what a rollover cannot replace:

- changes to `scripts/dev.js` itself, on every platform; and
- provider-host changes on macOS, which keeps a single host.

Direction 1 below is covered by the existing manual-restart notice, which
clears its provider-host entry once the active host is current. Directions 2
and 3 remain.

## Why not fixed in place

Adding a full-restart mode requires coordinating `SafeRestartService` blocker
semantics, a new `dev.js` wrapper control op, orderly provider-host shutdown
and respawn, and UI/status surfacing across server and client.

## Direction

1. **Detect stale provider host:** `scripts/dev.js:216-224` already computes
   `expectedProviderHostIdentity` (`hostSha256`, `workerSha256`,
   `dependencySha256`) and `host.json` records the running daemon's
   `sourceIdentity`. Expose `providerHostDirty` (and running vs expected build
   / host age) on `GET /api/dev/status` so the UI and CLI warn when the running
   `provider-runtime-host` predates on-disk code.
2. **Scheduled full restart mode:** Add `scope: "full"` (or
   `includeProviderHost: true`) to `POST /api/dev/safe-restart` that pauses new
   project-queue dispatches (already supported by `SafeRestartService`), treats
   **all** active `in-turn` and retained-background hosted sessions as blockers
   rather than preserved work, and waits for 0 active turns.
3. **Orderly host rollover:** Once idle, invoke a `fullRestart` control op on
   `scripts/dev.js` that performs an orderly shutdown of
   `provider-runtime-host` (preserving 5-minute lazy-resume recipes per
   `topics/reload-safe-provider-runtimes.md`), then respawns both
   `provider-runtime-host` and Hono using `dev.js`'s own `process.execPath` and
   inherited `env` (no login-shell re-sourcing).
4. **Hybrid mode & in-process parity:** Keep fast Hono/Vite safe reload as the
   day-to-day default when `YEP_PROVIDER_HOST_ENABLED=true`, paired with
   scheduled full restart for `provider-runtime-host` rollovers, while ensuring
   the in-process (`YEP_PROVIDER_HOST_ENABLED=false`) path—used by npm,
   desktop, compiled, and Windows distributions
   (`packages/server/src/sdk/providers/provider-runtime-host.ts:239-277`)—stays
   exercised by real-CLI tests. Today
   `packages/server/test/native-provider/app-fixture.ts:226` defaults
   `providerHost ?? true`, so daily hosted dogfooding plus mostly-hosted native
   tests risk hosted/in-process drift unless key restart and lifecycle checks
   also run with `providerHost: false`.

Found 2026-12-12 while investigating active Codex, Claude, and Antigravity
sessions reaped during safe restarts by a stale Dec 5 `provider-runtime-host`.
