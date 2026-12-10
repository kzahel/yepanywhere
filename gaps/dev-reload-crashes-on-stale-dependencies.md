# Dev reload tears down a healthy backend when dependencies or imports are broken

Pulling source changes that also update `pnpm-lock.yaml` and clicking **Reload**
in the UI before running `pnpm install` kills the running dev server and exits
the entire wrapper—stopping Vite, any wrapper-owned provider host, and active
sessions.

Observed 2026-12-09 after pulling `17029f8e6`, which bumped
`@agentclientprotocol/sdk` and imported `@agentclientprotocol/sdk/unstable` in
`packages/server/src/sdk/providers/acp/client.ts`:

1. `SourceWatcher` (`packages/server/src/watcher/SourceWatcher.ts`) saw `.ts`
   edits and marked `backendDirty = true`, presenting the Reload banner.
2. `POST /api/server/restart` (`packages/server/src/routes/server-admin.ts:91-106`)
   requested a reload from `scripts/dev.js`, which acked `{ ok: true }` before
   checking anything (`scripts/dev.js:807-810`) and stopped the healthy backend
   before starting the replacement (`scripts/dev.js:845-934`).
3. The replacement crashed immediately with `ERR_MODULE_NOT_FOUND` on
   `@agentclientprotocol/sdk/unstable`. `recoverUnexpectedServer`
   (`scripts/dev.js:936-970`) retried 3 times within 60s and then called
   `shutdownWrapper(..., 1)`.

Note that `scripts/dev.js` already follows a prepare-before-stop pattern for
`--built-client` (`scripts/dev.js:874-886`), keeping the incumbent backend alive
when `prepareBuiltClient` fails, and `scripts/dev-built-client.mjs:80-94`
already reads both `pnpm-lock.yaml` and `node_modules/.pnpm/lock.yaml`. The
backend reload path has no equivalent gate.

Recommended fix (two layers, keeping the incumbent backend alive on failure):

1. **Lockfile / `node_modules` drift detection (UI + API gate):**
   - Compare the core sections of `pnpm-lock.yaml` (`importers` for `.`,
     `packages/server`, `packages/shared`, `packages/client`, plus `overrides`
     and `patchedDependencies`) and core `package.json` specifiers against
     `node_modules/.pnpm/lock.yaml` so both full `pnpm install` and filtered
     `pnpm setup:core` checkouts work accurately.
   - Expose drift in `GET /api/dev/status` (`packages/server/src/routes/dev.ts`)
     and `SafeRestartService.getBlockers()`
     (`packages/server/src/services/SafeRestartService.ts:143-170`), and gate
     `ReloadBanner` (`packages/client/src/components/ReloadBanner.tsx`) with a
     clear prompt to run `pnpm install` before reloading. Once `pnpm install`
     updates `node_modules/.pnpm/lock.yaml`, the banner becomes reloadable
     again.
2. **Wrapper backend preflight before stopping the incumbent backend:**
   - In `scripts/dev.js` (`requestServerReload`, before acking `op: "reload"` or
     stopping the running server), run the lockfile drift check plus a fast,
     side-effect-free syntax and import resolution preflight on
     `packages/server/src/index.ts` (for example in-memory `esbuild` traversal
     with an `onResolve` plugin that checks bare/subpath specifiers through
     Node's resolver—plain `--packages=external` skips validating subpath
     exports like `@agentclientprotocol/sdk/unstable`).
   - On failure, keep the running backend and active sessions alive and return a
     concise error (e.g. HTTP 409) to the UI rather than entering a crash loop.
   - Avoid auto-running `pnpm install` inside reload: it mutates `node_modules`
     unexpectedly, depends on network access, and cannot assume full install vs
     `pnpm setup:core`.

Found 2026-12-09 after pulling commit `17029f8e6` and clicking Reload in the UI
before running `pnpm install`.
