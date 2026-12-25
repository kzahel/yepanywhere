# Oversized hub modules keep absorbing features without a split

Four client/server hubs kept growing because nearby features continued to land
inside them: `Process.ts` (4,650+ lines), `MessageInput.tsx` (3,000+),
`clientSummaryState.ts` (2,000+), and `SessionPage.tsx` (sizes observed
2026-07-25). The issue is mixed ownership, not a line-count threshold.

By 2026-11-06 they had grown to 6,582, 4,781, 2,302 and 7,773 lines. The
[growth guard](../../topics/typescript-module-boundary-refactor.md#growth-guard)
now constrains oversized source totals so further growth fails `pnpm lint`;
this gap still records the remaining ownership debt (`Process.ts`). Three of
the four hubs were retired below 1,500 lines on 2026-12-25:
`clientSummaryState.ts` (`cb3da06a8`, `d91da271e`, 1,884 → 1,170 lines),
`MessageInput.tsx` (`51f079f62`, 3,172 → 1,314 lines), and `SessionPage.tsx`
(`310d5f98d`, 3,494 → 1,315 lines).

Each new feature pass (harsh-review 1c157030..4ae53adf and its fix pass)
added to all four without attempting a split; none of those diffs opened a
seam wide enough to force it, so this records the debt instead.

The seam choices, tripwires, and disposition rule are maintained under
[`docs/tactical/058-typescript-module-boundary-refactor.md` § Open seam inventory](../../docs/tactical/058-typescript-module-boundary-refactor.md#open-seam-inventory-later-hub-growth).
This gap remains the concise defect ledger; suggested module movement belongs
in that tactical plan.

Remove this file in the commit(s) that perform the split(s).
