# Collapsed "Boss of" rail placement beside composer minimize pill (or left margin)

2026-12-30. Contributing-model: 4-neon. Captured from graehl (non-urgent UI exploration).

## Problem

In a project-boss session, the collapsed rail (`ComposerSubagentsBar.tsx`,
`projectBossRail` = `"Boss of n active · m idle >"`) currently occupies its own
full horizontal strip stacked above the composer (`MessageInput.tsx`), eating
vertical space even when collapsed and when there is unused horizontal room on
the composer's top edge or in wide-window side margins.

## Options to explore (mockup + sequential desktop/mobile captures per `ui-design.md` / `ui-testing.md`)

1. **Primary (try first — mockup to evaluate) — pilled with the composer minimize down-arrow:**
   - Place the collapsed boss control on the composer's top edge beside (or
     flanking) the similarly outlined composer minimize down-arrow: e.g.,
     `Boss` to the left of the minimize button and the counts + upward-pointing
     expand chevron (`^` / `>` rotated up) to the right, or combined as a
     single pill adjacent to the minimize button (mockup both to judge
     visually).
   - Expanding still shifts the viewport (which already happens today when
     expanded) and opens the full roster drawer above the composer.
2. **Secondary (initial wide-window thought; fallback if option 1 is too clunky) — left-margin resting spot:**
   - When the viewport is wide enough that the max-width centered content has
     left/right margin, let the collapsed `"Boss of n active · m idle >"` chip
     rest in the left margin aligned near the top line of the composer.
   - Explore later if option 1 feels too clunky visually.

## Relevant files

- `packages/client/src/components/ComposerSubagentsBar.tsx`
- `packages/client/src/components/MessageInput.tsx`
- `packages/client/src/i18n/en.json` (`projectBossRail`)
