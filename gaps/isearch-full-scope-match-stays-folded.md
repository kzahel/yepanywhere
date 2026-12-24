# A Full session search match can still land on a folded row

In the Full session scope (Ctrl+Alt+S), search reads the text of tool rows and
thinking. A jump to a match inside a collapsed tool row, or inside a thinking
preview in Conversation View, lands on the row without showing the match.

Compaction summaries and long prompts had the same defect and now open on
landing: `unfoldMatch` in `packages/client/src/hooks/useSearchMatchHighlight.ts`
opens the `<details>` that holds the match, then clicks `data-reveals-text`
controls. A collapsed tool row does not render its body at all, so there is
nothing for that function to look in.

Likely fix: let a tool row or thinking preview mark its expand control with
`data-reveals-text`, after checking that it renders its body synchronously. One
that loads its body later needs the highlight to wait for it.

Read from the code, not reproduced in a browser.

Found 2026-12-24 while fixing jumps to folded compaction summaries.
