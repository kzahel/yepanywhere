# Withhold MCP servers from agent-created sessions on every provider

Status: proposal only; graehl asked for a sketch, 2026-12-29.

Contributing-model: opus-5.6

The server setting `agentSessionsWithoutMcp`
([contract](../../topics/http-api-v0.md#mcp-servers-in-agent-created-sessions))
covers Claude only. An agent-created Codex, Pi or other session still loads the
operator's MCP servers. `sessionMcpAccess` already decides provider-neutrally and
puts `withoutMcpServers` in `StartSessionOptions`; the other providers ignore it.

## What each harness offers

Read from `--help` on 2026-12-29. Nothing here has been tried in a YA launch.

| Provider | Candidate | Open question |
|---|---|---|
| Pi 1.12.0 | `--no-mcp` disables built-in MCP support | Do extensions add MCP tools another way? |
| Codex 0.180.0 | No app-server flag found (`codex exec` has `--ignore-user-config`, which drops far more than MCP); per-server config overrides at app-server start or per thread | Can one override empty the whole table, connectors and plugins included? YA shares an app-server across sessions, so it may have to be per thread |
| Copilot 1.0.129 | `--disable-builtin-mcps`, and `--disable-mcp-server <name>` for each configured server | Needs the names listed first; a server added in between leaks |
| Grok 1.0.121, OpenCode 1.19.6 | No launch flag found; possibly a config overlay | Does an ACP session with `mcpServers: []` add to or replace the user's servers? |
| Antigravity | YA sends `mcpServers: []`; `agy mcp disable` changes shared state, so it is unsuitable | Same question as above |

## Shape

- Each provider declares whether it can withhold MCP servers. The setting's
  description names the ones that can, so the switch never promises more than it
  does.
- An unsupported provider launches as today. Refusing the launch would break
  existing agent workflows.
- Start with Pi, which has a direct flag, then Codex, the most used for delegated
  work.

## Acceptance

For each provider, ask a live agent-created session for its MCP status several
seconds after start: none connected with the setting on, the operator's own with it
off. Servers can attach late, so a count at startup proves nothing (seen with
Claude Code 2.1.358). A person's session must be unchanged.
