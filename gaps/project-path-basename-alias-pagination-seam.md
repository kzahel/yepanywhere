# Unloaded path links cannot seed basename aliases below the page seam

The browser derives recent basename targets only from the loaded transcript
window in `applyRecentProjectPathLinks()`. A confirmed full-path link just above
the unloaded older-page seam can therefore be absent from replay while a bare
basename just below **Load older** is visible. That basename remains plain or
uses another target already present in the loaded prefix until the older page
is loaded.

The edge is innocuous and lowest priority. Closing it would require a bounded
server/compiler prefix fact or retained alias state that survives semantic
prefix trimming; it must not scan hidden history or let a later transcript link
retarget an earlier occurrence. Loading older should continue to recompile the
expanded window and may then supply the missing earlier target.

**Trimmed pages (accepted 2026-12-23).** With
[trimmed session detail](../topics/conversation-view.md#what-the-server-sends)
on, loading the older page is not always enough. The server keeps, on a trimmed
command or result, only the paths that a later bare filename *in the same page*
uses. It cannot know which filenames an already loaded newer page mentions, so a
path named only in the older page's omitted output does not seed them. The
filename stays plain until that older message is hydrated, by expanding its turn
or showing the full transcript; replay then links it as two complete pages
would. This is covered by `session-trimmed-detail.test.ts`. Carrying every path
of an omitted body would bring back the lookup work and bytes trimming removes.
The closing fact is the same one as above: a bounded list of known targets that
does not depend on which pages are loaded.

Found 2026-08-30 while adding prefix-causal basename aliases for project-file
links.
