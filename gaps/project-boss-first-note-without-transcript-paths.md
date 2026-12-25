# A boss's first note can lack file paths after a restart

`ProjectBossService.list` prints the paths it has looked up. The lookups run when
a client reads the roster, when a boss is made from a menu, and after a
compaction. A `/boss` message sent after a server restart, before any client has
read the roster, composes its note without the conversation and transcript
paths. The note still has each session's id, and the
[scope read](../topics/http-api-v0.md#session-scope) gives them.

Preparing an input is synchronous (`prepareInput`), so waiting for the lookup
there is not a small change. Cheap fix: look up the members of every project
with a roster once the server has started, while the setting is on.

Found 2026-12-25 by an independent review of the scope read.
