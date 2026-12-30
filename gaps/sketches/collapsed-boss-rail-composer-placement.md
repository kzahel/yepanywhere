# Collapsed "Boss of" rail placement beside composer minimize pill (or left margin)

2026-12-30. Contributing-model: 4-neon. Captured from graehl (non-urgent UI exploration).

## Problem

In a project-boss session, the collapsed rail (`ComposerSubagentsBar.tsx`,
`projectBossRail` = `"Boss of n active · m idle >"`) currently occupies its own
full horizontal strip stacked above the composer (`MessageInput.tsx`), eating
vertical space even when collapsed and when there is unused horizontal room on
the composer's top edge or in wide-window side margins.

## Options to explore (mockup + sequential desktop/mobile captures per `ui-design.md` / `ui-testing.md`)

1. **Primary (try first) — pilled beside the composer minimize down-arrow:**
   - Place the collapsed boss pill directly alongside the similarly outlined
     composer minimize down-arrow on the top edge of the composer shell.
   - Compact pill copy: e.g. `Boss` to the left, counts + upward-pointing
     expand chevron (`^` / `›` rotated up, signaling it expands upward) to the
     right.
   - Expanding still shifts the viewport (which already happens today when
     expanded) and opens the full roster drawer above the composer.
2. **Secondary (optional wide-window follow-up) — left-margin resting spot:**
   - When the viewport is wide enough that the centered composer has generous
     left/right margin, let the collapsed `"Boss of n active · m idle >"` chip
     rest in the left margin aligned near the top line of the composer.
   - Defer this if it feels clunky, breaks optical alignment, or fights
     sidebar/narrow breakpoints; validate option 1 first.

## Relevant files

- `packages/client/src/components/ComposerSubagentsBar.tsx`
- `packages/client/src/components/MessageInput.tsx`
- `packages/client/src/i18n/en.json` (`projectBossRail`)
