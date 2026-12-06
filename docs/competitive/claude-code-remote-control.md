# Claude Code Remote Control

Checked **2026-12-06** against Anthropic's
[Remote Control documentation][rc-docs]. This is a documentation review: no
Remote Control session, plan tier, or mobile client was exercised. It is the
dated source behind the `/compare` column and supersedes the February 2026
[launch post](../../site/src/pages/claude-code-remote-control.astro), which
remains published as dated history.

## What Remote Control is

Remote Control connects claude.ai/code or the Claude iOS and Android apps to a
Claude Code process running on the user's machine. Execution, files, MCP
servers and project configuration stay local; the conversation is mirrored to
every connected device. It is Claude Code only.

- **Two modes.** An interactive session can be published with `/rc` or
  `/remote-control`, or set to connect automatically from `/config` (one
  remote session per interactive process). `claude remote-control` instead
  runs a **server mode** that creates sessions on demand from connected
  devices, with a default capacity of 32 concurrent sessions.
- **Workspaces.** Server mode spawns sessions in the same directory or, with
  `--spawn worktree`, in a per-session Git worktree. The spawn mode can be
  saved per project.
- **Controls from the device.** Model and effort changes, file and image
  attachments, forwarded permission prompts and `AskUserQuestion` questions,
  and a subset of slash commands with argument forms. Terminal-only commands
  such as `/plugin` and `/resume` stay local. Forking is available from
  claude.ai/code.
- **Push notifications** through the Claude mobile app, for finished
  long-running work and required actions, configured in `/config`.
- **Transport.** "All traffic travels through the Anthropic API over TLS",
  with multiple short-lived, single-purpose credentials. The docs describe no
  application-layer end-to-end encryption between device and machine.
  Optional Trusted Devices adds device verification.
- **Eligibility.** Pro, Max, Ultra, Team and Enterprise plans; API keys are not
  supported, nor are Bedrock, Google Cloud's Agent Platform or Microsoft
  Foundry. Team and Enterprise owners must enable it.
- **Lifetime.** The local `claude` process must keep running; closing the
  terminal, Desktop app or VS Code host takes the session offline. Server mode
  can bring back a stopped server's session for about four hours. A crashed
  server-mode session restarts when a device sends it a message.

## Comparison with Yep Anywhere

| Area | Claude Code Remote Control | Yep Anywhere |
| --- | --- | --- |
| Providers | Claude Code | Claude Code and Codex stable; Antigravity, Grok Build, pi and OpenCode experimental; read-only Copilot CLI history |
| Clients | Claude iOS/Android apps, claude.ai/code | Any modern browser; Chrome Web Store extension; Android Open testing in supported regions; iOS internal TestFlight |
| Start sessions remotely | Yes, in server mode | Yes |
| Existing sessions | Sessions published from a running process; server mode can resume its own recent sessions | Discovers provider-native history, including sessions started in CLIs, IDEs and first-party apps, without publishing them first |
| Concurrency | One per interactive process; server mode defaults to 32 | All sessions on each server, in one inbox |
| Worktrees | Optional per-session worktree in server mode | Runs in the chosen folder; no managed worktrees |
| Remote transport | Anthropic API over TLS | Direct LAN/Tailscale, or SRP-6a + NaCl end-to-end encrypted relay; relay is self-hostable |
| Account | Claude subscription plan; no API keys | No YA account; provider CLI uses its own sign-in or API key |
| Several machines | Discovery and messaging between eligible Claude sessions connected through Remote Control; remote or web sessions can reply but not initiate ([cross-session messaging](../../topics/claude-cross-session-messaging.md)) | Authorized cross-provider session commands across paired servers through Server Connections and the alpha HTTP v0 Agent API |
| Process lifetime | Local `claude` process must keep running | Server-owned provider processes survive closed clients; the host must stay on |

Remote Control's strengths are real: no extra install for Claude Code users,
mobile apps people already have, conversation, subagent and dynamic-workflow
progress kept in sync across terminal, browser and phone, messaging between
eligible Claude sessions, and a server mode that now covers on-demand
multi-session work. The
February post's "cannot create sessions" and "Pro plan unsupported" claims no
longer describe current Remote Control. Durable Yep Anywhere distinctions are
provider breadth, automatic native-history discovery, a browser-first client
across the user's hosts, authorized cross-provider session commands across
paired servers, and the end-to-end encrypted, self-hostable relay. Keep public copy positive about the
first-party option, per
[website product communication](../../topics/website-product-communication.md#cross-device-and-first-party-positioning).

[rc-docs]: https://code.claude.com/docs/en/remote-control
