# A structurally unknown Antigravity log hides the readable records around it

Since 2026-12-08 a record YA cannot read but whose `step_index` reads holds
its place, and the records around it are shown
([contract](../topics/antigravity.md#history-ya-cannot-show)). What remains:
a page is still validated as a whole for the shapes that break the log's
structure, and the page that reads one is answered with one row saying the
history cannot be shown, and no older-page cursor, so paging back stops
there. The readable records on that page, and every older page behind it,
are hidden. When the bad record is inside the latest page, the conversation
shows only the row. Those shapes are:

- a `step_index` that does not increase, which is what a second `agy`
  writing the same conversation produces near the end of the log
  ([measured](../topics/antigravity-native-storage.md#the-replay-fallback--plan-195-step-8));
- a line whose step cannot be read (not beginning `{"step_index":<n>,`, or
  empty);
- a record the tool-group rule allows nowhere: a result no group owns, more
  results than calls, or another record inside a group's calls.

Not fixed with unreadable records because these break what places a record:
the step order that `findStep`'s binary search, page cursors and message IDs
rely on, or the group a result belongs to. Showing the records after a break
needs a placement for them (by byte offset, say) that every window computes
alike, and the resume point and live join would have to accept a page that
is known only around a break.

The real causes so far: a second `agy` (not designed for by plan 195); a
1.5.25 network outage that put retries inside a failed planner's group
(fixed 2026-12-05 by closing a failed planner's calls); and a 1.5.26
`CANCELED` result, an unrecognized status (fixed 2026-12-08: a known shape,
and any other unreadable record now holds its place).

Found 2026-11-23 while removing the Antigravity ACP replay fallback (plan
195 step 8).
