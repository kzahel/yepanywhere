# Unfreeze active-window trim when `MessageList` commit latency degrades

## Context

After commit `2aab68dc3`, `SessionDetailCoordinator`
(`packages/client/src/lib/sessionDetail/sessionDetailCoordinator.ts:201,885-887`)
re-arms default-on active-window trimming (`activeWindowHistoryExpanded = false`)
once the next real user turn arrives, using the courtesy 30-turn retained target
(`EXPANDED_HISTORY_COURTESY_TURN_TARGET` at line 183, 45-turn trigger).

One residual case remains: a user expands a long history via `Load older`,
returns to the bottom (`followingBottom: true`), and watches a long autonomous
stream with many tool calls without sending another user turn.

## Sketch

Reuse the existing `MessageList` commit-duration measurement
(`packages/client/src/components/MessageList.tsx:1412,2234-2238`,
`transcriptRenderStartedAtMs` → `highResolutionNowMs() - transcriptRenderStartedAtMs`
inside the existing `useLayoutEffect`, currently gated on
`isBrowserDebugPerformanceRecording()`) rather than adding a new timer or
observer:

- Keep a cheap time-decayed EMA of `MessageList` commit duration (half-life
  ~10 s, i.e., median weight 10 s ago: decay weight \(2^{-\Delta t / 10\,\text{s}}\)
  per update — or an equivalent sliding-window average over the last ~15–20 s)
  inside the existing render/`useLayoutEffect` path whenever
  `activeWindowHistoryExpanded` is true (zero timers; negligible cost).
- Trigger unfreeze when that smoothed commit/frame time stays worse than
  `200 ms` across a minimum sample count (e.g., ≥3 commits spanning ≥5 s),
  calling the same unfreeze path that a new user turn already triggers
  (`activeWindowHistoryExpanded = false` on `SessionDetailCoordinator`).
- **Temporary grace allowance for window-activation lag:** suppress or down-weight
  samples for a brief cooldown (e.g., 2–3 s) after `visibilitychange` →
  `visible`, `window` `focus`, or a long idle gap so host bring-window-to-top /
  tab-thaw stalls do not false-trigger unfreeze.
- Because this only clears the suppression latch—leaving the existing
  `followingBottom`, 60 s minimum boundary age, and courtesy 30-turn / 45-trigger
  guards intact—it cannot yank scroll position while the user is scrolled up
  reading older history.

## When to act

Defer unless slow-frame bursts recur in long autonomous sessions after
`2d11b2e2b` + `2aab68dc3` (memoized `queuedEffortContext` + next-user-turn
re-arm).

Found 2026-12-17 while diagnosing long-session frame latency in YA (graehl;
Contributing-model: 4-neon-high).
