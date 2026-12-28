---
title: Providers
description: "Supported coding agent providers in Yep Anywhere: Claude Code, Codex, and Antigravity, plus experimental Grok Build, pi, and OpenCode integrations, advanced routes, and read-only history viewers."
---

Yep Anywhere detects installed agent providers and presents them through one
session interface. Provider support is not binary: each upstream exposes
different control, history, approval, and model primitives.

## Primary providers

| Provider | Status | Expected workflow |
| --- | --- | --- |
| Claude Code | Stable | Sessions, streaming, approvals, diffs, steering, recaps, model and permission controls |
| Codex | Stable | Sessions, streaming, approvals, apply-patch diffs, steering, recaps, model and effort controls |
| Antigravity | Stable | ACP sessions via `agy acp` (1.5.13+), paged native history with `session/resume`, reload survival via Provider Host, model and thinking controls, approvals, subagents, detached work, `/compact`, quota (`agy usage` 1.5.22+), and Agent Auth Router routing |

Authenticate with each provider's official CLI. Yep Anywhere uses the official
provider harness or protocol and does not intercept OAuth tokens.

For Antigravity, `agy` 1.5.13 or later is listed automatically (run `agy update`
on older versions), and permission modes follow what `agy` advertises (Auto
since 1.5.18). macOS and Linux x64 are qualified, and Windows support is new
*(upcoming 0.15.2 / source; npm 0.15.1 is macOS and Linux only)*. Fork, rewind,
and inline images or documents are not yet supported.

## Use your subscription plan

Yep Anywhere supports subscription-plan access through Claude Code and Codex.
It launches and resumes the official provider process using the account that
process already has. Sign Claude Code into an eligible Claude plan or Codex into
an eligible ChatGPT plan, and Yep Anywhere uses that provider-managed access.

When Claude Code or Codex exposes subscription limits, Yep Anywhere shows the
applicable usage windows and reset times in the model controls. The provider
still owns plan eligibility, limits, credits, and billing. If the provider is
configured with an API key or pay-as-you-go account, it may bill that route
instead; Yep Anywhere does not choose or change the billing method.

See the providers' current guidance for
[Claude Code subscription access](https://support.claude.com/en/articles/11145838-use-claude-code-with-your-pro-or-max-plan)
and [Codex access through a ChatGPT plan](https://help.openai.com/en/articles/11369540-using-codex-with-your-chatgpt-plan).

To use several accounts, see [Agent Auth Router](/docs/agent-auth-router). It
can pool Claude, Codex, and Antigravity accounts and pin each new session to
one of them.

## Experimental providers

| Provider | Current shape |
| --- | --- |
| Grok Build | ACP-based sessions through the Grok Build CLI with approvals, prompt suggestions, effort, and steering where upstream supports them |
| pi | Headless RPC sessions with streaming, tool rendering, model/thinking controls, compaction, forks, and durable history. Yep Anywhere permission modes, tool approvals, and steering ship in upcoming 0.15.2 / source (npm 0.15.1 runs pi tools without a Yep Anywhere approval bridge) |
| OpenCode | Start/resume, history, permissions/questions, tools, thinking, and images through OpenCode's native server; capability parity varies |

Experimental means the integration ships and can be used, but it may require
extra setup, expose fewer controls, or change as its upstream protocol evolves.

## Advanced routes

**Claude Gateway** is an advanced, default-off route for an operator-configured,
Anthropic-compatible endpoint. It runs the Claude Code harness against that
endpoint without rerouting regular Claude sessions or editing your Claude
settings. Gateway sessions stay separate from regular Claude sessions and use
only the models the endpoint advertises. Per-endpoint API keys and a vision
override ship in upcoming 0.15.2 / source.

**CodexOSS** runs the Codex CLI against local models served by Ollama or
LM Studio, or a configured compatible endpoint. Steering and permission-mode
controls ship in upcoming 0.15.2 / source (npm 0.15.1 runs CodexOSS without
steering or permission-mode controls).

## Read-only history

These sessions appear in Yep Anywhere's lists, but Yep Anywhere does not start
or drive them:

- **GitHub Copilot CLI.** Unless external session discovery is turned off,
  Yep Anywhere lists native Copilot CLI sessions from the server's
  `~/.copilot/session-state/` (or `COPILOT_SESSIONS_DIR`), shows their user and
  assistant text, and follows new transcript writes. The Copilot CLI keeps
  owning the session; Yep Anywhere cannot send messages to it.

Gemini CLI is no longer supported (and on `main` / upcoming 0.15.2, past
Gemini CLI history viewing is also fully removed); use Antigravity instead. If
your server sets `ENABLED_PROVIDERS`, replace any `gemini` or `gemini-acp`
entries with `antigravity` and restart the server and its provider host.

## Session interoperability

Every Claude Code and Codex session appears in Yep Anywhere history, including
sessions started in a terminal, VS Code, or a first-party desktop application.
You can inspect and resume them without importing them into a new database.

Yep Anywhere URLs retain a stable YA session id. Provider-native resume handles
remain an implementation detail unless a provider contract explicitly exposes
a mapping.

## Models and effort

Model and thinking controls appear only when the provider reports support.
Changing model or effort does not imply that every provider applies the change
at the same lifecycle point. If a control is absent, check the provider status
and server version before assuming detection failed.

## Limit provider visibility

An operator can restrict exposed providers:

```bash
ENABLED_PROVIDERS=claude,codex yepanywhere
```

This is useful for shared or focused installations. It does not install,
authenticate, or remove provider software.
