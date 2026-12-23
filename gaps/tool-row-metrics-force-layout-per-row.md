# Every tool row forces a layout of the whole page as it mounts

Showing many tool rows at once freezes the page for a time that grows with the
square of their number. `useDeferredPreviewTypographyMetrics`
(`packages/client/src/components/blocks/toolRowPreviewMetrics.ts`, used by
`ToolCallRow`) measures the preview font per row, in the state initializer and
again in a mount effect. Each measurement appends a probe element and reads its
rectangle, which makes the browser lay out all rows added so far.

Expanding one autonomous Claude turn in Conversation View, with complete
messages, on an M-series laptop:

| Messages in the turn | Frozen for |
| ---: | ---: |
| 300 | 1.6 s |
| 600 | 6.6 s |
| 1,200 | 27 s |

A CPU profile puts nearly all of it in that `getBoundingClientRect` call.
Switching such a session to the full transcript costs the same. With trimmed
loading the rows appear first and pay when their bodies mount, so about 200 rows
showed "Loading…" for 10-14 s although the server had answered in 76 ms.

In the recorded run of plan 199, a 500-message turn took 3-5 s to expand with
complete messages and 8-12 s with trimmed ones. This has to be fixed before
trimmed loading can become the default.

Likely cheap fix: measure once, share the result between rows, and measure again
only when the font settings or the viewport class change. Not fixed here because
the work was measurement only and had to leave product code alone.

`pnpm perf:trimmed-detail` skips expansion of turns over 600 messages for this
reason (`MAX_ROW_MESSAGES` in
`packages/client/scripts/trimmed-detail-browser.ts`); lift that with the fix.

Found 2026-12-23 while measuring trimmed session loading.
