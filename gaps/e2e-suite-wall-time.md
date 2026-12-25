# Client E2E suite time is dominated by growth, failures and retries

The full client Playwright suite has nearly doubled since the
[ratchet plan](../docs/tactical/135-e2e-suite-cost-ratchet.md) baseline: 348
listed cases on 2026-09-30, 601 on 2026-11-09. CI runs every case on every
pull request and `main` push. Before 2026-11-09 the gate took about 17
minutes, because Playwright's `--shard` split files by case count and gave
one shard 29.7 of 43 case-minutes. Local runs defaulted to one worker,
roughly an hour of serial case time, and reportedly reached two hours with
failures and reruns.

## Addressed

The [ledger](../docs/testing/e2e-ci-cost-ledger.md#time-planned-shards--2026-11-09)
records the measurements.

- CI now runs four time-planned shards with two workers each
  (`scripts/e2e-shard-plan.mjs`); the slower shard took 7.1m and 7.9m in two
  fixed-source runs.
- The local default is four workers: 7.6 minutes for the full suite on a
  14-core Mac. [E2E testing](../topics/e2e-testing.md#local-validation) owns
  local validation guidance.
- Global setup builds the two clients concurrently.
- `rendez-composer.spec.ts` no longer sleeps 10.5s to restate a fake-timer
  unit contract.
- The three cases that failed every attempt on `main` pass: the account-chip
  and long-context effort assertions now follow the Account tab and the effort
  radio group, and the correction-attachment case was repaired separately in
  `55b466d50`. The model switch modal's thinking heading no longer shows a raw
  `{mode}` placeholder.
- `budgetSeconds` in the durations record fails CI planning when the suite's
  planned case time exceeds 50 minutes
  ([suite time budget](../topics/e2e-testing.md#suite-time-budget)).
- November 10 repairs preserve turn-narrowed indexed transcript cursors, follow
  the account chip's direct Account tab, and reveal the copy control again after
  its earlier copied state expires. The Hono adapter patch also fixes the
  in-process proxy's premature empty response. The full macOS run passes 592
  cases with 14 skips and no retries in 7.0 minutes; hosted acceptance remains
  pending.
- The sidebar performance harness retains mounted-session lifecycle state across
  timing-buffer resets. Its Linux run passes the unchanged 200 ms switch p95
  ceiling at 26.8 ms and verifies cleanup; this is local ARM64 evidence.
- 2026-12-24: 53 specs lost dead or avoidable waits. No onboarding dialog can
  appear in a suite build, yet 34 copied helpers waited up to 2s per call for
  one. Six specs that started a cold Vite server now use the invocation's
  built client, lazy sleeps became waits on conditions, and duplicated
  session-creation variants were removed. The 49 specs with a before-and-after
  measurement went from 626 to 430 case-seconds on one busy 14-core Mac (one
  run before, the mean of two after). Biome now rejects `networkidle` and
  forced clicks.
- 2026-12-25: the browser specs that pinned SessionPage and New Session behavior
  for finished plans 179-182, 187 and 188 are gone, except their sequential
  typing cases. Four specs that repeated component tests are gone too, and the
  ACLI, workflow, reveal and file-viewer matrices are smaller. The deleted specs
  held 167 of 2,907 planned seconds. The trimmed specs keep their old weights
  until the record is next refreshed from a green `main` run.

November 11 hosted follow-up: source `23021f5e6` confirms the account and
copy-control repairs, but still fails removed menu/retained-layer selectors,
the former grant-specific bootstrap preview, and a stale desktop action-grid
expectation. Those assertions now follow the emitted state hooks, stable
`/v0/me` bootstrap, and measured two-column packing. Six focused browser
cases pass locally without retries. The native-allocation route fixture now
explicitly admits its Claude catalog family, preserving the quarantine and
public-identity assertions; the full workspace suite passes. Source `ae932ec61`
passes all 26 jobs in [CI 42966233783](https://github.com/kzahel/yepanywhere/actions/runs/42966233783)
and all nine jobs in [runtime/SQLite 42966233796](https://github.com/kzahel/yepanywhere/actions/runs/42966233796).
The browser shards pass 602 cases with 12 skips. Three unrelated cases need
retries: remote creation draft handoff, attachment drop and diff scrolling.
The repaired cases pass first attempt; repeated first-attempt suite reliability
remains open.

The later docs-only repeat exposes remote draft suffix loss and a missing
incoming-share chip; twenty focused local repetitions pass unchanged. The
remote case led to a deterministic draft-key handoff regression: an edit in
the new editor's layout phase writes under the previous key, then passive
hydration erases it. Hydration/identity handoff now runs before interaction.
The hook regression fails on the previous code; 22 hook checks, ten cross-host
browser repetitions with the accepted reply released during sequential typing,
and nine broader draft/scroll browser cases pass locally. Each browser key
retains the unchanged 100 ms acknowledgement ceiling. The share upload succeeds
in the captured trace, but delaying the session read did not reproduce its
later chip loss, so no speculative attachment change was made.

Source `3bd3414e9` passes all 26 [CI jobs](https://github.com/kzahel/yepanywhere/actions/runs/42973315052)
and nine [runtime jobs](https://github.com/kzahel/yepanywhere/actions/runs/42973315142),
but the remote-creation retry report still records a lost first key. A second
deterministic regression exposes the relay gate committing host B's document
under host A's stale connected state, before the disconnect effect removes it.
Only the route-confirmed connected branch now admits a page; a different host
stays in the existing startup shell until its first connection succeeds. The
regression fails on the previous code, and all nine gate checks pass locally.
This is presentation admission under existing connection ownership, with no
new identity, authorization or protocol boundary.

## Remaining

1. **First-attempt reliability under hosted load (ongoing verification).**
   - 2026-12-10 follow-up: Rebalanced `shard-durations.json` from green CI run
     `48640845774` (`703s × 4` exact shard split). Fixed remaining test-side
     timing/typing cliffs across `limited-instructions.spec.ts` (added 60s
     file/`beforeAll` timeouts, 20s cold-load expect, browser-side
     `startTypingDiagnostics`/`typingAckLimitMs`),
     `limited-browser-defaults.spec.ts` (`beforeAll` timeout, 20s cold-load
     expect, browser-side typing diagnostics),
     `session-creation-remote-qualification.spec.ts` (shared one remote-client
     Vite server across both cases and replaced controller-IPC typing checks
     with `startTypingDiagnostics`/`typingAckLimitMs`), `mockup-export.spec.ts`
     (20s cold Vite button/heading waits), `session-creation-recovery.spec.ts`
     (15s post-recovery waits), `acli-commentary.spec.ts` (20s cold-load wait),
     and `new-session-draft-windows.spec.ts` (15s sibling-tab sync waits).
   - Accelerated `antigravity-log-history.spec.ts` live-memory move cases via a
     coherent test-only `YEP_TEST_PROCESS_REPLAY_BUCKET_MS=2000` override
     (cutting the two 50s real-time waits to 20.5s local / 32.6s Provider Host).
   - Hosted repeat reliability across multiple CI runs remains to be observed.
   - 2026-12-24: the record understates the suite. Its last full refresh was
     2026-12-10; nine entries were updated on 2026-12-24 from medians of the
     last 16 completed `main` runs (`opencode-session-creation.spec.ts` from
     local timing, because CI has not run its re-enabled cases). It plans
     2,837s, but those 16 runs measured 2,880-3,498s, median about 3,163s, and
     the latest green run, `51427152989`, measured 3,020s. A full
     `record --run` refresh would therefore probably exceed the 3,000s budget
     and fail CI planning. Trim the suite or raise the budget deliberately
     before that refresh.
   - 2026-12-24, later: 27 entries were scaled by their local before-and-after
     ratio, because CI has not run the faster specs. The record now plans
     2,593s. Taking the same saving from the 3,163s hosted median would put a
     full refresh near 2,920s, inside the budget but with little room. Refresh
     from a green `main` run to replace both estimates.
2. **Session creation consolidations (most completed 2026-12-10):**
   - Done: moved `opencode-session-creation.spec.ts` HTTP-only refusal/fileless
     cases into `packages/server/test/sessions/session-identity-opencode-creation-refusal.test.ts`,
     moved the 3 Pi native-file layout cases into
     `packages/server/test/sessions/session-identity-pi-store-layout.test.ts`,
     dropped the duplicate hosted HTTP-only variant in
     `project-queue-session-creation.spec.ts`, made the hosted Pi variant
     HTTP-only, and shared one remote-client Vite server in
     `session-creation-remote-qualification.spec.ts`.
   - Done 2026-12-24: dropped the hosted variant of
     `codex-session-creation.spec.ts`. `session-creation-attachments.spec.ts`
     already takes an auto-started provider host through the browser New Session
     form and a restart, and now also checks that the hosted reply reaches the
     open page; `session-creation-callers.spec.ts` covers a browser's cold
     continuation under that host. Two `session-creation-client.spec.ts` cases
     no longer repeat at a second width.
   - Kept in the default suite: `mockup-export.spec.ts` and
     `design-playground.spec.ts`. The first has caught product regressions, and
     no other CI job would run either.

Found 2026-11-08 while answering why a full local E2E run could take two hours.
