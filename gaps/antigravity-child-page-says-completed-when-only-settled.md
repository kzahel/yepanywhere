# An Antigravity child page says Completed when only its end is known

Antigravity reports that a child stopped, but not how. The composer bar,
launch row, session cards and Agents therefore say Finished. The child page
says Completed for the same child, also for one that ended because its parent
was interrupted.

`GET .../agents/:agentId` keeps the status its reader took from the native
summary, and a child reported stopped without an outcome keeps a finished
transcript's status
([child page status](../topics/provider-child-sessions.md#child-page-status)).
For Antigravity that reader status means only that the child is idle, so it is
no evidence of success.

It was not fixed in place because the page's status field has no value for
"settled" and older clients read it. The cheap fix is to send the settled state
beside it and show Finished, as the other surfaces do.

Found 2026-12-23 while verifying native subagent status with real sessions.
