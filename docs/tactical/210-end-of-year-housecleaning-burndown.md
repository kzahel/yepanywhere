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

Status: **done 2026-12-24** (Opus impl + Opus review + blocking fix + full E2E verified)

- Fixed the real OpenCode event-stream connect race (`opencode-event-stream.ts`
  readiness barrier with turn-abort cancellation), fixed fake-peer ordering,
  and re-enabled both `opencode-session-creation.spec.ts` variants (closing
  `gaps/opencode-session-creation-e2e-flake.md`).
- Replaced fixed `setTimeout` waits in `ws-secure.e2e.test.ts` with server
  start-ack / subscription readiness barriers and re-enabled the chunked
  encrypted upload test (0 skipped in `ws-secure.e2e.test.ts`).
- Removed duplicate per-spec `presentUiCaptures()` calls (and fixed
  `session-menu-visibility.spec.ts` env mutation), added `globalTeardown` to
  secondary Playwright configs, pruned 9 unreferenced Playwright configs,
  routed fixture Vite caches out of `node_modules` (closing
  `gaps/vite-per-port-cache-dirs-accumulate.md` and
  `gaps/e2e-ui-captures-presented-twice.md`), and fixed `e2e-shard-plan.mjs`
  to exclude `testIgnore` specs (211 specs, 0 unrecorded, 2,837s/3,000s).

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

Status: **done 2026-12-24** (5A, 5B, 5C all landed, Opus impl + Opus review + full test & E2E verified; `dead-code:check` permanently gates unused exports/types/duplicates/unlisted)

- **5A (`shared`, `relay`, `push-broker`) — done 2026-12-24** (`90e1b47fa`..`e16603b8d`,
  Opus impl + Opus review + full test & E2E verified): `shared` 115/46/1 → 0/0/0,
  `relay` 1/9 → 0/0, `push-broker` 1/3 → 0/0.
- **5B (`packages/server`) — done 2026-12-24** (6 commits, Opus impl + Opus
  review + full test & E2E verified): 328/295/1 → 2/0/0 (plus Codex protocol
  generator trimmed so unused types stay out).
- **5C (client, desktop, last server export) & `dead-code:check` expansion —
  done 2026-12-24** (Opus impl + Opus review + full test & E2E verified):
  exports 302, types 233, duplicates 3 and unlisted 5 → 0 across the workspace.
  The client's knip globs had excluded `__tests__`, `__fixtures__` and `lib/e2e`
  helpers from the default pass as well as from production, hiding their
  imports and findings; they are now excluded from production only.
  `dead-code:check` enforces `exports,types,duplicates,unlisted` in its
  default pass. The production pass stays at `files,dependencies`: without
  tests in its graph it reports 643 exports and 125 types that tests import
  directly, and clearing those would mean tagging each one or giving up the
  unit tests that use them.

### 6 — Complexity, import-cycle, async-safety, and double-cast ratchets

Status: **done 2026-12-24** (6A core gates + 6B-1 & 6B-2 strictness & async-safety gates all landed, Opus impl + Opus review + full test & E2E verified)

- **6A (Core ratchets & cycles) — done 2026-12-24:**
  - Shrink-only per-function cognitive complexity ratchet
    (`scripts/check-function-complexity.mjs`, threshold 50: 203 functions in
    164 files, wired into `pnpm lint`, rejects all Biome complexity-hiding
    suppression comments).
  - Shrink-only production AST `as unknown as` ledger
    (`scripts/check-double-casts.mjs`, wired into `pnpm lint`, already
    ratcheted from 68 → 64 after Slice 7C retired `StreamingMarkdownContext`).
  - Broke all 7 client import cycles with zero suppressions and enabled
    `suspicious/noImportCycles: "error"` in `biome.json`.
- **6B-1 (`noImplicitReturns` + `useArraySortCompare`) — done 2026-12-24**
  (`611616dfe`..`65de049a6`, Opus impl + Opus review + full test, SDK E2E &
  client E2E verified): enabled `noImplicitReturns: true` in `tsconfig.base.json`
  (79 sites fixed; made `CoreApi.dispatch` compile-time exhaustive) and
  `useArraySortCompare: "error"` in `biome.json` (124 sites fixed, preserving
  UTF-16 code-unit order and fixing numeric sort in `provider-memory-budget.test.ts`;
  zero suppressions).
- **6B-2 (`noFloatingPromises` + `noMisusedPromises`) — done 2026-12-24**
  (`88e58321e`..`00593b86d`, Opus impl + Opus review + full test, SDK E2E &
  client E2E verified): enabled `nursery/noFloatingPromises: "error"` (156 → 0)
  and `nursery/noMisusedPromises: "error"` (157 → 0) in `biome.json` with zero
  suppressions; fixed 5 real async bugs (`useEmulators` polling leak after
  unmount, upload WS hanging / `INTERNAL_ERROR` on rejected validation,
  `AntigravitySessionReader.close()` returning before releasing SQLite handles,
  desktop output unmount error, and extension options error handling).

### 7 — Client & server utility deduplication and timer / sync-I/O / console-chatter burn-downs

Status: **done 2026-12-24** (7A, 7B, 7C, and 7D all landed, Opus impl + Opus review + full test & E2E verified)

- **7A (Client timers & dedup) — done 2026-12-24** (`16d55ed51`..`e34520df5`,
  Opus impl + Opus review + full test & E2E verified): closed
  `copied-flash-timers-have-private-copies.md`,
  `one-second-clocks-have-private-intervals.md`,
  `fixed-font-math-panel-duplicates.md`, `duplicate-token-count-formatters.md`,
  and `transcript-search-highlight-duplicates-find-engine.md` (`timer-ownership`
  detached 14→10, recurring 63→55).
- **7B (Server utils & 3 server bug fixes) — done 2026-12-24**
  (`713c00705`..`a14f252c2`, Opus impl + Opus review + full test & E2E
  verified): closed `atomic-file-writes-have-many-private-copies.md` (24 writers
  unified), `process-group-signalling-copies.md`, `port-listener-exit-race.md`,
  `agent-routes-redirect-to-the-session.md`, and
  `compact-window-fallback-models-unreachable.md`.
- **7C (Client `console.log` chatter) — done 2026-12-24** (`a25641e09`, Opus
  impl + Opus review + full test & E2E verified): burned ungated client
  `console.log` warnings down from **92 → 0** via `lib/diagnostics/debugLog.ts`
  and ratcheted `scripts/console-chatter-baseline.json` `limits.warnings` to `0`.
- **7D (Replay timer & sync I/O) — done 2026-12-24** (`6170224f4`..`5fbfea16b`,
  Opus impl + Opus review + full test & E2E verified): closed `replay-bucket-swap-is-a-per-session-interval.md`
  (recurring timers 55→54), made `DeviceBridgeService`'s `pgrep` asynchronous
  and took `sync-io-ownership` from 48 to 26 hot-path calls (38→21 entries).
  What stays synchronous needs its answer in the same step as what follows, has
  synchronous callers, or runs once or rarely; the ledger says which. Also
  closed the step 11 follow-ups
  `session-metadata-reads-can-reach-another-source.md` and
  `sessions-route-passes-ignored-compact-models.md`.
- **7E (Provider child-process teardown unification & Windows CI fix) — done
  2026-12-24** (`5e2f7cbb4`..`aaa141717`, Opus impl + Opus review + blocking
  startup-orphan fix + full test, SDK E2E & client E2E verified): closed
  `gaps/provider-child-stop-copies.md` by adding `stopProcessTree` and
  `stopProcessTreeAtExit` to `utils/processTree.ts`, unifying OpenCode, Pi,
  Claude (with `SpawnedProcess` tree wrapper and signal-code liveness check),
  and Codex onto shared process-tree teardown, reporting spawned CLI PIDs to
  the Provider Host right at spawn (`onProviderSpawned` + late-report cleanup),
  and adding real child+helper escalation and startup-teardown tests. Also
  closed `gaps/windows-ci-cli-detection-short-path.md` (`realpathSync.native`
  in `cli-detection.test.ts`; verified green on `persistence-native (windows-latest)`).

### 8 — Test suite speed, sleep removal, giant-file decomposition, and mocked-E2E pruning

Status: **done 2026-12-24** (8A & 8B both landed, Opus impl + Opus review + full test & E2E verified)

- **8A (Unit/native sleep removal & giant test splits) — done 2026-12-24**
  (8 commits, Opus impl + Opus review + full test & E2E verified): replaced
  real-clock sleeps (`compactThresholdLoop` 2.2s→0.02s, `patientCompactionGate`
  3.1s→0.04s, `ClearloopService` 4.4s→0.06s, `multiHostWorkspaceRecent`
  2.3s→0.06s, `native-antigravity-external-writer` 36s blind sleep → real DB
  close check), extracted `supervisor-fake-clock.test.ts` (hook-owned clock) +
  `supervisor-recaps.test.ts`, split `codex-event-normalization.test.ts` +
  renamed `codex-reader.test.ts`, extracted `MessageInputToolbar.test.tsx`
  (-1,389L from `MessageInput.test.tsx`), and grouped `NewSessionForm.test.tsx`
  by domain.
- **8B (E2E `waitForTimeout` / Playwright flake rules, budget recovery, CI
  platform subset) — done 2026-12-24** (`a92f6da18`..`c0e24e903`, Opus impl +
  Opus review + Windows hardening + full test & E2E verified): removed 37 dead
  onboarding waits (fixing a real race in `source-control-clean-landing`),
  cut spec `waitForTimeout`s `64 -> 36`, enforced `noPlaywrightNetworkidle`
  and `noPlaywrightForceOption` as errors in `biome.json`, moved 6 cold-Vite
  specs onto the built client, dropped the redundant hosted Codex variant,
  lowered E2E suite plan `2,837s -> 2,559s` of `3,000s` (local wall time
  `14.6m -> 10.9m`), and wired a 14-file platform-sensitive server subset into
  Ubuntu/Windows/macOS CI.

### 9 — Full legacy Gemini removal

Status: **done 2026-12-24** (`00ceb6b31`..`5751ab500`, Opus impl + Opus review + 2 blocking upgrade fixes + `site:build`, full test & E2E verified)

- Maintainer-authorized 2026-12-24 (superseded by Antigravity `agy`).
- Removed the Gemini CLI reader, scanner, path map, transcript schema, watcher,
  process classification, tool normalization, and shared/client/site provider
  entries. `GEMINI_SESSIONS_DIR` has no effect.
- Replaced the Gemini-specific retirement refusal with a general contract for
  [records of a removed provider](../../topics/provider-abstraction.md#records-of-a-removed-provider),
  so saved rows, settings and older clients that still name it stay inert.
- Preserved Antigravity (`~/.gemini` home, `gemini-*` quota buckets and model
  names) and shared ACP (`acp/client.ts`, used by Grok).
- Rewrote the project discovery handover race tests on Codex, which now is the
  second native store that discovery reads.

### 10 — Remove experimental conversation preview UIs and promote v0 Core API backend

Status: **done 2026-12-24** (`8fc1bba13`..`b7dfefed2`, Opus impl + Opus review + Rust/Android/full test & E2E verified)

- Maintainer-authorized 2026-12-24.
- Removed `/-/preview` and its client state machine, the
  `/api/experimental/conversation` HTTP, SSE and WebSocket operations, the
  Android preview models and connection binding, the shared Rust core's
  reconnect case for that channel, the 2 preview E2E specs,
  `benchmark-simple-client.mjs`, and the JSON Schema with its TypeScript/Kotlin
  generator. Capability ID 69 stays reserved and is marked retired.
- Promoted the backend that `core-api/conversation.ts` consumes to
  `packages/server/src/conversation/`, and its schemas to the hand-written
  `packages/shared/src/conversation-snapshot.ts`.
- v0's OpenAPI document, help text and conversation follow results over the
  recorded Claude/Codex captures are byte-identical before and after.

### 11 — Plan 058 hub splits & crisp diagnosed `gaps/` fixes

Status: **done 2026-12-24** (11B, 11A Tier 1, and 11A Tier 2 `app.ts` & `sessions.ts` all landed, Opus impl + Opus review + full test, SDK E2E & client E2E verified; remaining large hubs tracked in Plan 058)

- **11B (9 diagnosed client/transcript correctness fixes) — done 2026-12-24:**
  closed `login-recovery-hint-unstyled.md`, `session-created-clears-labels.md`,
  `session-reads-can-reach-another-source.md` (with follow-up
  `session-metadata-reads-can-reach-another-source.md`),
  `late-session-replies-join-a-replaced-window.md`,
  `claude-stopped-tool-call-reads-as-rejected.md`,
  `claude-turn-companion-reminder-shows-as-user-prompt.md` (with
  `claude-durable-index.ts` `FORMAT = 5` rebuild + `messageProjection.ts`
  complexity ratcheted `239 -> 238`),
  `codex-linked-command-shows-live-and-saved-copies.md`,
  `conversation-activity-toggle-drops-focus.md`, and
  `issue-settings-fetches-credentials-before-opt-in.md` (and ratcheted
  `SessionPage.tsx` budget `3495 -> 3494`). The other 3 diagnosed server bugs
  (`port-listener-exit-race`, `agent-routes-redirect-to-the-session`,
  `compact-window-fallback-models-unreachable`) landed in Slice 7B.
- **11A Tier 1 (retire 5 files just above 1,500L) — done 2026-12-24**
  (`e9ef6c1ae`..`96d739047`, Opus impl + Opus review + full test, SDK E2E &
  client E2E verified): retired all 5 entries from `scripts/source-file-budgets.json`
  (`ProjectQueueService.ts` 1,530→1,221, `session-sandbox.ts` 1,574→1,429,
  `useSessionMessages.ts` 1,540→1,489, `RelayProtocol.ts` 1,562→1,454,
  `UserTurnNavigator.tsx` 1,562→1,308).
- **11A Tier 2 (`app.ts` 1.8b–1.8d & `routes/sessions.ts` 1.4–1.5) — done
  2026-12-24** (`530df946e`..`9ff87e8c6`, Opus impl + Opus review + full test,
  SDK E2E & client E2E verified): landed `app.ts` slices 1.8b–1.8d (4,157→3,595,
  −562 lines) and revived/landed `routes/sessions.ts` slices 1.4a–1.4c &
  1.5a–1.5b / SRR-027..SRR-031 (**5,127→1,250, −3,877 lines**, retiring
  `routes/sessions.ts` from `scripts/source-file-budgets.json`; 34 over-threshold
  files remain, down from 40). Further hub splits (`codex-reader.ts`,
  `Supervisor.ts`, `Process.ts`, `MessageList.tsx`, `SessionPage.tsx`) remain
  owned by Plan 058.

## Worktree & YA verification friction log

Record friction encountered during this burndown and fix it durably as we go:

- **Fresh worktrees aren't registered in `/v0/servers/self/projects` (gap filed
  2026-12-24, `gaps/v0-create-session-worktree-target.md`):**
  `createSession` requires an existing project id, so workers launch with
  `cwd = /Users/kgraehl/code/yepanywhere` and must explicitly `cd` into their
  sibling worktree on every shell command. Recorded as a gap to allow v0
  `createSession` to target a verified git worktree of an authorized project.
- **Worktree bootstrap (`node_modules` + unbuilt `@yep-anywhere/shared`) (fixed
  2026-12-24, `7b85bd977` / `0ccb8ffe2`):** added `pnpm worktree:open <slug>`
  (and `--remove <slug>`) to create the sibling worktree, install offline deps,
  and build `@yep-anywhere/shared` in one command with safe removal guards.
- **Sequential `pnpm typecheck` took ~90–111 s (fixed 2026-12-24, `a4735d128`):**
  replaced with `scripts/run-typecheck.mjs`, running all 16 projects in
  parallel (~30–35 s) with memory-aware concurrency and full failure reporting.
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
