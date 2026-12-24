# Limited users receive cross-session sender ids outside session messages

The [per-turn sender link](../topics/inbox.md#per-turn-sender-link) withholds
sender ids from limited users in session-detail messages. Two older paths still
send them the raw id, without its title or project:

- The session stream relays user echoes with `messageMetadata.sourceSessionId`
  (`supervisor/Process.ts`, `subscriptions.ts`).
- The pending `nonHumanUserTurn` receipt includes `sourceSessionId` in session
  detail, session lists, Inbox and `session-metadata-changed` events.

A sender can belong to a project the limited user cannot read. Access to that
session is still refused, so the exposure is the opaque id, not its content.
The client shows neither value to a limited user.

The stream fix needs the connection's principal passed from
`routes/ws-relay-handlers.ts` to the session subscription in
`routes/ws-relay-subscriptions.ts`. The receipt needs a `sourceSessionId` that
is optional for limited readers; no client reads it.

Found 2026-12-22 while adding the per-turn sender link.
