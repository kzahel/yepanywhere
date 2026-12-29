# Question and completion scanners miss a code fence opened in a list item

A `[YA-ASK]` or `[YA-DONE]` example inside a fence opened as `` - ```text ``,
with its body indented two spaces, counts as a real block. `FENCE` in
`packages/shared/src/transcript/yaAskBlocks.ts` and `yaDoneBlocks.ts` accepts
only leading spaces before the fence. A project boss can then be told a session
finished, or a question card can appear, for text that only shows the format.
The transcript's completion row is unaffected: it uses the Markdown parser.

Not fixed in place because both scanners share the behavior and question
handling was out of scope. Likely fix: let the opening fence follow a list
marker, accept its closing fence at any indentation, and refuse a backtick in a
backtick fence's info string so inline code spans do not open one.

Found 2026-12-29 while reviewing the rendering of completion blocks.
