# Saving a project's code name waits for the session catalog to reconcile

`codeNameScope` (`packages/server/src/routes/projects.ts`) calls
`ProjectScanner.listProjects`, which waits for a running session-catalog
reconcile. After a restart on a loaded host that took 248 s, so changing a code
name, or adding a project with one, can pass the client's two-minute request
deadline. The change is still saved when the wait ends.

Not fixed with the other waits because the list is not only display: code names
are kept unique across it, and `setProjectCodeName` reassigns the projects a new
name collides with. A project missing from a retained list could keep a
duplicate. Possible fix: use the retained list when it is complete without a
refresh error, once reassignment is shown to converge for projects found later.

Found 2026-12-26 while making file opens answer during the same reconcile.
