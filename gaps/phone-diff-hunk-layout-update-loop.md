# Phone diff modal crashes with a DiffHunk layout update loop

Opening `src/routes/orders.ts` (two hunks) from Source Control at 375 × 812
with touch emulation
(`isMobile`, `hasTouch`) renders the error boundary with React error #185
("Maximum update depth exceeded"). The stack is
`DiffHunk` → its `useLayoutEffect` `measure()` →
`setLayout((previous) => ({ ...previous, tall, reserved: [] }))` in
`packages/client/src/pages/DiffHunk.tsx`: the hunk's `tall` decision
oscillates. Instrumented on 2026-12-06, the second hunk measured 743 px of
rows against 812 px available; its header measured 73 px in the short layout
(743 + 73 > 812, so it switches to tall) and 51 px in the tall layout
(743 + 51 < 812, so it switches back). Any hunk whose rows land within that
header difference of the available height loops, on any screen size.

Reproduced 2026-12-06 against the real client and the marketing fixture server
(`packages/client/scripts/marketing-screenshots.ts` with `--hold`, then
`/git-status?projectId=<acme-api>` and a tap on `orders.ts`), and in the
static demo before its fixture took the workaround below. Desktop widths and
the shorter `mobile-kit` `loadImage.ts` diff are unaffected.

Not fixed in place: the measurement and its scroll modes belong to the diff
renderer, outside the demo slice that found it. A likely fix is hysteresis on
the `tall` decision (decide once per content/viewport size, or ignore a flip
back within the same size) and a regression case for a hunk taller than the
modal's scrollport on a phone.

The static demo works around it in data, not code: `packages/client/scripts/demo-fixtures.ts`
writes a compact `orders.ts` change so every acme-api hunk stays far from a
phone's height, and `packages/client/e2e/demo.spec.ts` opens every changed
acme-api file at 375 × 812. The 38-line new `rateLimit.ts` hunk (906 px with
its header) is stable at 812 px but could still loop on a phone whose diff
area is about that tall; the renderer fix removes that residual risk.

Found 2026-12-06 while building the static interactive demo (plan 202 step 6).
