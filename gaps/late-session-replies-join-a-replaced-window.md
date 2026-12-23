# A late session reply can join a window that has been replaced

An older page is prepended to whatever window is loaded when it arrives. If the
window was replaced meanwhile, for example after a rewind or a missed catch-up,
and now begins later, the rows between the page and the new window are missing
without any sign of it. **Load older** also applies a page and requests the next
one after the view closed. A slow first or cached-session refresh likewise
replaces a newer window. A catch-up queued behind another still runs after the
view closed, and can change the transcript kept for the next visit.

The paths are `runExclusiveFetchNewMessages`, `loadOlderHistory` in
[olderHistoryLoad.ts](../packages/client/src/lib/sessionDetail/olderHistoryLoad.ts)
and `applyInitialLoad`, `applyWarmRefresh` and `applyOlderPage` in
[sessionDetailCoordinator.ts](../packages/client/src/lib/sessionDetail/sessionDetailCoordinator.ts).

A view that has used trimmed loading checks every reply with `isCurrent`. The
same method accepts everything for other views, because the experiment must not
change them. The cheap fix is to remove that exception once the check has proved
itself.

Found 2026-12-23 while reviewing trimmed conversation loading (plan 199, step 3).
