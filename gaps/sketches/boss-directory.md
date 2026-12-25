# Bosses that know of each other

Status: sketch, for consideration (graehl, 2026-12-25).

graehl wants several bosses, each keeping its context on one topic, that know of
one another. Putting every session under one research boss is tempting, but it
loads that boss with context it does not need, even if some unforeseen advantage
comes of it. He does not want the alternative of a fast model acting as the user
interface above everything.

So there is no boss of bosses. The user picks the boss to talk to, and a boss
asked about something outside its topic can say which boss has it.

## What has to change first

A project has one boss today, and its roster belongs to the project
([contract](../../topics/project-boss.md#contract)). Topic bosses need several in
one project, so the roster would belong to the boss. That raises questions the
present rule avoids: which boss **Add to boss** means, and who gets the sessions
of a boss that ends. Bosses of different projects can know of each other without
this change.

## A directory of bosses

graehl suggests a simple rendezvous, either a directory of files like
`.agentctl/active/` or a YA database route that can be queried.

| | Files | YA route |
|---|---|---|
| Who the bosses are, their sessions and live state | Each boss must write it, and it goes stale | YA already has it |
| Reach | One working directory | Every project on the server |
| Needs the API connection | No | Yes |
| What a boss covers | The boss writes it | The boss writes it |

**Preferred: the route.** YA records everything except what the boss covers, so
only that has to be written by the boss:

- `GET /v0/servers/self/bosses`: for each boss its session id, title, project,
  live state, scope and when that was written, and the ids and titles of its
  sessions.
- `PUT` its own scope: two or three lines on what it covers and what it does not.
  A boss can write only its own. The user can read and edit it in the boss's
  panel, since it decides where work goes.

If bosses without the connection
([gap](../project-boss-without-api-connection.md)) turn out to matter, YA can also
write the same answer to a file, as it does for conversations. YA stays the only
writer.

## How a boss uses it

- Its start prompt says the directory exists and to write its scope once the
  user agrees to it. It does not include the other bosses, which would spend
  context on every boss for something rarely needed.
- It looks when a request seems outside its scope, before it starts a session
  that another boss may already have, and when files or machines may collide.
- YA does not announce changes to other bosses. A wake costs a turn and rereads
  the context, so the directory is only read on demand.
- To learn more it reads the other boss's
  [conversation file](../../topics/http-api-v0.md#session-scope), which does not
  interrupt it.
- It tells the user which boss has the matter. Offering to hand over the request,
  or moving a session between bosses, waits for the user's agreement. A message
  from another boss is a peer's input, never the user's approval, and bosses do
  not pass requests along in a chain.

## Try before building

Two bosses in different projects need no new code: each can already list sessions
and read a conversation file. Give each a line naming the other and see whether
they ever look. If the user always knows which boss to ask, only the scope line
in the panel is worth building.

Open questions:

- Is a scope written by the boss kept accurate, or should it be drawn from the
  titles of its sessions?
- Can a session be under two bosses? Assume not: two would give it conflicting
  instructions.
- Does the directory cover other hosts? Leave that to
  [federated super sessions](../../topics/federated-super-sessions.md).

Contributing-model: claude-opus-5-6
