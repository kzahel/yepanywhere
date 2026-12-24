# End-of-year 2026 housecleaning burndown

Topic: end-of-year-housecleaning

Status: active burndown (opened 2026-12-24). Maintainer-approved cleanup,
linting/complexity ratcheting, dead-code and stale-surface removal, test
hygiene, and worktree-verification friction reduction. Executed via
`ya-supervisor` using Opus (`claude-opus-5-6`) for implementation and
independent Opus review in isolated worktrees, verifying full checks
(including client E2E) before each merge to `main`.

## Standing scope decisions (2026-12-24)

- **Retain `claude-ollama`:** keep `packages/server/src/sdk/providers/claude-ollama.ts`
  and its wiring; do not retire it in this campaign.
- **Retain `codex-oss`:** actively serves OpenAI-compatible/vLLM/gateway
  services; do not treat as legacy Ollama-only.
- **Rip out legacy Gemini entirely:** superseded by Antigravity (`agy`).
  Remove legacy Gemini execution remnants, mocks, readers, scanners, project
  maps, live file watchers, process classifiers, and client/shared surfaces in
  a dedicated slice while **preserving** Antigravity's `~/.gemini` home and
  `gemini-*` AAR quota buckets/model names.
- **Remove experimental conversation preview UIs, retain v0 backend:** delete
  `/-/preview`, `/api/experimental/conversation`, client/Android experimental
  preview surfaces, preview E2E specs, and Kotlin codegen while retaining and
  promoting the v0 Core API backend modules out of `experimental/`.
- **Respect compatibility horizons:** keep unexpired gates in
  `scripts/compatibility-sunsets.json` (`providers-before-descriptors` expires
  2027-01-18; Plan 190 fallbacks expire 2027-02-09/10) until their sunset dates
  unless explicitly accelerated.
- **Track and fix worktree + YA verification friction as we go:** record every
  snag hit when creating worktrees, installing dependencies, launching workers,
  or running E2E/unit verification in parallel worktrees, and land durable
  fixes alongside the burndown.

## Execution discipline

- Every slice runs in an isolated git worktree (`../yepanywhere-<slug>` on
  `work/<slug>`), branched from fresh `main`.
- Implementors commit on their worktree branch and never merge to `main` or
  push.
- Every slice gets an independent Opus review before integration.
- Before merging a slice to `main`, verify `pnpm lint`, `pnpm format:check`,
  `pnpm typecheck`, `pnpm test`, and client E2E
  (`pnpm --filter client test:e2e --grep-invert "physical Android"`), then
  rebase/merge onto `main`, push to `origin/main`, and retire the worktree.

## Burndown slices

### 1 — Biome strictness, desktop lint re-admission, TypeScript flags, and check wiring

Status: **done 2026-12-24** (`bbe3a35d2`..`579c03248`, Opus impl + Opus review + full test & E2E verified)

- Formatted 11 drifting `packages/desktop` files (recorded in
  `.git-blame-ignore-revs`), removed `!**/packages/desktop` from
  `biome.json`, and aligned both desktop tsconfigs with `tsconfig.base.json`.
- Enabled `noFallthroughCasesInSwitch`, `noUnusedParameters`,
  `noUnusedLocals`, and `noImplicitOverride` in `tsconfig.base.json`.
- Promoted all 13 `"warn"` rules in `biome.json` to `"error"`, enabled 10
  zero-hit Biome rules/domains, and enforced `--error-on-warnings` in
  `pnpm lint`.
- Wired `pnpm i18n:check`, `pnpm find-agent:check`, `pnpm console:scan`, and
  `scripts/ya-v0.test.mjs` into root `lint`/`test`, keeping
  `capabilities:audit` CI-only so calendar expiry never breaks unchanged local
  checkouts; lowered `console-chatter-baseline.json` (`warn` 60→59, `error`
  90→85).
- Closed all four blind spots in `unassertedDiagnostics.ts` via
  `AsyncLocalStorage` + `aroundEach`, deleted the empty allowlist, fixed 3
  newly caught React test diagnostics, and deleted
  `gaps/unasserted-diagnostics-gate-blind-spots.md`.

### 2 — Dead scripts, proof package retirement, dead Gemini mocks, and vestigial executor plumbing

Status: **done 2026-12-24** (`29658e5bf`..`414228ea8`, Opus impl + Opus review + E2E verified)

- Retired `packages/mobile-core-proof/` after moving its two JSON test vectors
  into `packages/mobile-core/test-vectors/` (37 Rust tests + clippy pass).
- Deleted six dead scripts (`long-session-perf-probe.ts`,
  `compare-list-responses.mjs`, `probe-{claude,ya}-session-id.*`,
  `prepare-sidecar.{sh,bat}`), retired Gemini execution mocks and launcher
  copy, and stripped unreachable live-process `executor` plumbing across
  `Process.ts`, `Supervisor.ts`, `routes/sessions.ts`, and provider adapters
  while keeping every HTTP 410 and Supervisor refusal intact.
- Lowered 12 entries in `scripts/source-file-budgets.json` (113 files changed,
  +287/-5,915).

### 3 — E2E sharding/budget repair, dead Playwright configs, Vite cache leak, and disabled flaky tests

Status: queued (Wave 1) · Branch: `work/eoy-e2e-hygiene`

- Fix `scripts/e2e-shard-plan.mjs` to exclude `playwright.config.ts`
  `testIgnore` entries (`demo.spec.ts`, `native-app-reload.spec.ts`,
  `native-input-identity.spec.ts`) from unrecorded counts and budget math.
- Refresh `packages/client/e2e/shard-durations.json` (especially unrecorded
  specs and `antigravity-log-history.spec.ts`, still recorded at 222.9s).
- Delete unreferenced `packages/client/playwright.*.config.ts` configs after
  verifying zero references.
- Fix `gaps/vite-per-port-cache-dirs-accumulate.md` (route ephemeral
  `app-fixture.ts` Vite cache into fixture temp root) and delete the gap.
- Fix `gaps/e2e-ui-captures-presented-twice.md` (keep `global-teardown.ts` as
  sole presenter) and delete the gap.
- Fix and re-enable the only two disabled flaky tests in the repo:
  `packages/client/e2e/opencode-session-creation.spec.ts:16` (`test.fixme`,
  closing `gaps/opencode-session-creation-e2e-flake.md`) and
  `packages/server/test/e2e/ws-secure.e2e.test.ts:1716` (`it.skip`, replacing
  `setTimeout` waits with readiness events).

### 4 — Stale gaps sweep, triage refresh, and completed tactical plan retirement

Status: **done 2026-12-24** (`170eaf5dc`..`8d382e2c5`, Opus impl + Opus review)

- Closed 18 verified fixed/obsolete entries in `gaps/` and repaired broken
  paths in 9 still-open gaps (narrowing `native-select-popup-not-themed` and
  `vocabulary-scratch-placement-is-never-surfaced`).
- Migrated durable contracts into `topics/*.md` and retired 27 completed
  Kyle-authored tactical plans (`160`–`170`, `172`–`174`, `183`, `185`, `191`,
  `192-v0`, `193`–`197`, `200`, `202`, `205`, `206`). Kept 10 finished plans
  (`171`, `178`–`182`, `184`, `186`–`188`) pending topic ownership and filed
  7 newly surfaced gaps (3 latent defects + 4 follow-ups).
- Refreshed `gaps/triage.md` to the 2026-12-24 snapshot (321 open gaps).

### 5 — Unused exports and types burn-down (`knip`)

Status: pending (Wave 2)

- Burn down unused exported values (748), unused exported types (589),
  duplicate exports (5), and unlisted dependencies/binaries across `shared`,
  `server`, and `client`.
- Expand `pnpm dead-code:check` to enforce `exports,types,duplicates,unlisted`.

### 6 — Complexity, import-cycle, async-safety, and double-cast ratchets

Status: pending (Wave 2)

- Add a shrink-only per-function cognitive complexity ratchet
  (`scripts/check-function-complexity.mjs`, mirroring
  `scripts/check-source-file-budgets.mjs`) to freeze mega-functions (796 > 25,
  45 > 100 today) and prevent regressions inside <1,500-line files.
- Break the client API import cycle (`sourceApiFetch.ts` → `sourceRuntime.ts`
  → `client.ts` → `*Client.ts`) and enable `suspicious/noImportCycles`.
- Add a shrink-only production `as unknown as` ledger (68 prod sites today).
- Burn down and gate `noImplicitReturns` (91), `useArraySortCompare` (122),
  `noFloatingPromises` (154), and `noMisusedPromises` (158).

### 7 — Client & server utility deduplication and timer / sync-I/O / console-chatter burn-downs

Status: pending (Wave 2)

- Client timers & dedup: close `copied-flash-timers-have-private-copies.md`,
  `one-second-clocks-have-private-intervals.md`,
  `fixed-font-math-panel-duplicates.md`, `duplicate-token-count-formatters.md`,
  `transcript-search-highlight-duplicates-find-engine.md`.
- Server utility & ratchet burn-down: close
  `atomic-file-writes-have-many-private-copies.md`,
  `process-group-signalling-copies.md`,
  `replay-bucket-swap-is-a-per-session-interval.md`, and burn down the 26
  legacy async-migratable `hotPathFs` entries + `DeviceBridgeService`
  `execSync` in `scripts/sync-io-ownership.json`.
- Client `console.log` chatter burn-down: gate/route the 92 ungated sites
  (`SecureConnection.ts` 27, `useEmulatorStream.ts` 20,
  `RelayConnectionGate.tsx` 8, `RemoteConnectionContext.tsx` 6, etc.) and
  ratchet `scripts/console-chatter-baseline.json` toward 0.

### 8 — Test suite speed, sleep removal, giant-file decomposition, and mocked-E2E pruning

Status: pending (Wave 2)

- Replace fixed real-clock sleeps in unit/native tests
  (`app-antigravity-hosted-reload.test.ts` 51s,
  `native-antigravity-external-writer.test.ts` 45.5s, `compactThresholdLoop`,
  `RendezWatchService`, `multiHostWorkspaceRecent`) and E2E `waitForTimeout`s
  (64 calls across 43 specs); enable/ratchet `noPlaywrightNetworkidle`,
  `noPlaywrightForceOption`, `noPlaywrightWaitForTimeout`.
- Split and de-bloat the 5 giant test files (39.7k LoC): isolate fake timers in
  `supervisor.test.ts`, untangle mis-nested tests & prune brittle `vi.mock`
  wiring in `MessageInput.test.tsx` & `NewSessionForm.test.tsx`, decompose
  `sessions-metadata.test.ts` (1,025 `vi.fn`), split `codex.test.ts`, and
  rename `codex-reader-oss.test.ts`.
- Audit the 47 heavily `page.route()`-mocked E2E specs (824.7s / ~30% of E2E
  runtime) and consolidate/demote pure-UI mocked coverage out of Chromium per
  `docs/development/testing.md#test-value-and-ci-cost`.
- Add a platform-sensitive server subset to macOS/Windows CI
  (`gaps/ci-platform-coverage-holes.md`).

### 9 — Full legacy Gemini removal

Status: pending (Wave 3)

- Maintainer-authorized 2026-12-24 (superseded by Antigravity `agy`).
- Remove legacy Gemini readers, scanners, project map, schema, live file
  watchers, OS process classifier, retired provider stubs, and client/shared
  Gemini provider entries.
- Strictly preserve Antigravity (`~/.gemini` home, `gemini-*` AAR quota
  buckets and model names) and shared ACP (`acp/client.ts` used by Grok).
- Update `topics/antigravity.md` and `topics/core-house-cleaning.md`.

### 10 — Remove experimental conversation preview UIs and promote v0 Core API backend

Status: pending (Wave 3)

- Maintainer-authorized 2026-12-24.
- Remove `/-/preview`, `ConversationPreviewPage.tsx`,
  `packages/client/src/lib/experimental/`,
  `packages/server/src/routes/experimental-conversation.ts`,
  `conversation-relay.ts`, Android `experimental/` preview code, the 2 preview
  E2E specs, `benchmark-simple-client.mjs`, and unused Kotlin codegen.
- Retain and promote the backend modules consumed by `core-api/conversation.ts`
  and `sessions/conversation-window.ts` out of `experimental/`.

### 11 — Plan 058 hub splits & crisp diagnosed `gaps/` fixes

Status: pending (Wave 3)

- Retire the 5 files within <90 lines of the 1,500-line budget
  (`ProjectQueueService.ts`, `useSessionMessages.ts`, `UserTurnNavigator.tsx`,
  `session-sandbox.ts`, `RelayProtocol.ts`), then continue priority hub splits
  (`app.ts` 1.8b–1.8d, `sessions.ts` 1.4–1.5, `codex-reader.ts`, `Supervisor.ts`,
  `Process.ts`).
- Land the ~12 crisp already-diagnosed correctness fixes in `gaps/`
  (`port-listener-exit-race`, `agent-routes-redirect-to-the-session`,
  `compact-window-fallback-models-unreachable`, `login-recovery-hint-unstyled`,
  `session-created-clears-labels`, `session-reads-can-reach-another-source`,
  `late-session-replies-join-a-replaced-window`,
  `claude-stopped-tool-call-reads-as-rejected`,
  `claude-turn-companion-reminder-shows-as-user-prompt`,
  `codex-linked-command-shows-live-and-saved-copies`,
  `conversation-activity-toggle-drops-focus`,
  `issue-settings-fetches-credentials-before-opt-in`).

## Worktree & YA verification friction log

Record friction encountered during this burndown and fix it durably as we go:

- **Fresh worktrees aren't registered in `/v0/servers/self/projects`:**
  `createSession` requires an existing project id, so workers launch with
  `cwd = /Users/kgraehl/code/yepanywhere` and must explicitly `cd` into their
  sibling worktree on every shell command. Worth adding a small worktree-open
  helper or allowing v0 `createSession` to target a verified git worktree of an
  authorized project.
- **Worktree bootstrap (`node_modules`):** every new git worktree needs
  `pnpm install --frozen-lockfile --prefer-offline` (~5–15s); skipping it for
  a docs worktree still forced the worker to install before running `pnpm lint`.
- **Burst launches pin the same AAR account:** launching 4 sessions within
  35 ms landed all 4 on the same `work-claude` account before reservation
  counts updated (spacing launches slightly or reserving earlier in AAR would
  spread load).
- **Full `pnpm lint` took ~78 s on a docs-only worktree:** `pnpm verify`
  skips untouched packages, whereas full `pnpm lint` runs every JS/CSS/knip
  check even when only Markdown changed.
- **No automated 72-column commit-body check or Markdown link checker:**
  workers caught wrapped lines by hand.
- **Fresh worktrees lack built `@yep-anywhere/shared`:** running client/server
  `tsc` directly fails until `pnpm --filter shared build` runs. A small
  `worktree-open` helper should run `git worktree add` + `pnpm install
  --frozen-lockfile --prefer-offline` + `pnpm --filter @yep-anywhere/shared
  build` in one command.
- **Sequential `pnpm typecheck` takes ~96–111 s vs ~30–33 s in parallel:**
  root `typecheck` runs independent `tsc --noEmit` projects sequentially.
- **macOS E2E portability bug in `settings-provider-layout.spec.ts` (fixed
  2026-12-24):** used `page.keyboard.press("Home")` to jump to start of an
  `<input>`, which works on Linux CI but fails on macOS Chromium; switched to
  `Meta+ArrowLeft` on Darwin.
- **Direct `vitest` calls inside `packages/server` touch real `$HOME`:**
  running `vitest run` without `scripts/run-with-safe-home.js --temporary-home`
  uses the user's real home directory and fails `session-identity*.test.ts`.
- **`.husky/pre-push` reruns full touched-package suites after worktree
  verification:** pushing already-verified ff-merged branches can use
  `YEP_PRE_PUSH_VERIFY=0` while still running commit-attribution checks.
- **Parallel heavy test suites contend on CPU (load 25–40 on 14 cores):**
  running multiple workers' full server/browser suites simultaneously induces
  timing flakes (`supervisor`, `stall-recording`, `FileWatcher-observation`,
  `viteDependencyCache`). Queueing heavy suites serially avoids false failures.
