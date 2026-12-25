# YA's facilities as MCP tools

Status: sketch (asked for by graehl, 2026-12-25). Not proposed for now: for most
sessions it does what a command and instructions already do.

MCP (Model Context Protocol) is the common way to give a harness extra tools. A
server program describes each tool by name, purpose and typed arguments, the
harness shows those to its model, and a call returns text or structured data. The
model needs no shell command and no instructions on how to form one.

## Compared with `ya-v0` and a prompt

| | Command and prompt | MCP tools |
|---|---|---|
| Which harnesses | Any with a shell | Those with MCP: Claude Code, Codex, Antigravity and others through ACP |
| Platform and quoting | YA must write the right command for each | None |
| Access from a sandboxed shell | Blocked where the sandbox has no network, as in Codex outside Bypass permissions | Likely works, because the harness runs the server itself; to be tested |
| Permission | A shell command to approve | Each tool can be allowed by name |
| Context | Only in sessions that are told | Tool descriptions in every session that has them, unless the harness loads them on demand |
| Hearing that something finished | A background command wakes harnesses that support that | No better: a tool answers only when called, and waiting in one holds up the turn |

So the gains are a boss in Codex outside Bypass permissions, Windows, and finer
permission. It does **not** give the boss notice of changes; that needs
[YA to deliver a report](project-boss-session.md).

## How YA would provide it

- `ya-v0 mcp` would serve over standard input and output, using the connection
  the command already has. The service stays one, with MCP a thin adapter over
  it, as [agent session access](../../topics/agent-session-access.md) decides.
- YA passes the server in each launch: the `mcpServers` launch option for Claude,
  configuration overrides for Codex, and `session/new` for ACP harnesses, where
  YA sends an empty list today. The user's own MCP configuration is not edited.
- Only sessions that need a tool set get it. Adding tools to a running session
  can invalidate its prompt cache, so the set is chosen at launch. A session made
  boss later would get its tools when it is next resumed.
- Sandboxed Claude sessions have MCP switched off, so they would need
  [an exception](sandbox-mcp-allowlist.md).

## Tool sets to consider

1. **Boss:** list sessions, read a scope, start, send, and
   [the directory of bosses](boss-directory.md).
2. **Attention:** a session states what it wants from the user, as structured data
   in place of a reply format
   ([Inbox](inbox-what-sessions-want.md)).
3. **Showing things:** present an image, file or report to the user, in place of a
   helper script.
4. **What the user sees:** [the session view](agent-visible-session-view.md).

Each should beat the command it replaces before it is added.

## First test

Give a Codex session outside Bypass permissions a trial server with one tool that
calls `/v0/me`. If it answers, set 1 is worth building for Codex. If it does not,
the main reason is gone.

Contributing-model: claude-opus-5-6
