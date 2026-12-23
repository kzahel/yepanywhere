# A moved session's old URL loses the child in both agent routes

`GET /sessions/:sessionId/agents` and `/agents/:agentId` answer a request under
a project the session has moved from with a 307 to the session itself. They pass
an empty suffix to `buildSessionProjectRedirectPath`, where `/metadata` and
`/messages/hydrate` pass their own. The client follows it and reads a session
detail response as a child: the child page can show the parent's messages, and
the launch lookup finds no mappings, so a row that depends on it has no Open.

Only an address that still names the old project is affected, such as a bookmark
or a tab open since before the move. A limited user gets 404 there instead.

Pass `/agents` and `/agents/${encodeURIComponent(agentId)}`, and cover both
beside the metadata redirect.

Found 2026-12-23 while checking launch row links under the child access rules.
