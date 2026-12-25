# A running session keeps its old project after being moved

Filing a session under another project saves the new one in its metadata, but a
process already running keeps the `projectId` it started with. Most readers
prefer the saved project. Process counts, status events and the filter that
decides which events a limited user gets (`auth/activityEventAccess.ts`) take
the process's own, so they go by the old project until the process ends. The
next launch is right.

Fix: update the running process's project when the session is moved
(`PUT /api/projects/:projectId/sessions/:sessionId/project`), or have those
readers ask the saved metadata first.

Found 2026-12-25 by an independent review of the moved-session resume fix.
