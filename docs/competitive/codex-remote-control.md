# Codex Remote Control

Checked **2026-12-06** against OpenAI's
[Remote connections documentation][remote-docs] (the former
`developers.openai.com/codex/remote-control` URL redirects to the ChatGPT
docs). This is a documentation review: no host was paired and no controller
was exercised. It is the dated source behind the `/compare` column.

## What Remote Control is

Remote connections let a ChatGPT device control Codex work running on another
machine. The page is titled "Remote connections"; the admin toggle that may
need enabling is "Remote Control", and the mobile entry point is labeled
"Codex" ("Remote" in older app versions). It is Codex only.

- **Hosts.** "Remote access supports hosts running the ChatGPT desktop app on
  macOS and Windows." Linux is not named as a desktop host. The desktop app can
  also use SSH "to start and manage the remote Codex app server" on an SSH
  host. Setup is not available from the Codex CLI or IDE extension.
- **Controllers.** ChatGPT on iOS or Android, and "another Mac or Windows
  device when Control other devices is available"; availability "can vary by
  rollout". A device can allow remote access and control another device at
  the same time. The web is not listed as a controller.
- **Sessions.** "Start new chats in projects on the host, or continue existing
  ones."
- **Transport.** "A secure relay layer keeps trusted machines reachable across
  your authorized ChatGPT devices" without exposing them to the public
  internet. The page does not describe end-to-end encryption.
- **Eligibility.** Codex access in the ChatGPT account and workspace; an admin
  may need to enable Remote Control. No specific plans are named.
- **Lifetime and limits.** If the host "sleeps, loses network access, or closes
  the app, remote access stops until it's available again." Each phone or
  desktop controller must be paired with every host it controls. Connections
  unused since June 8, 2026 require updating both apps and pairing again.
  Handoff to a Codex cloud environment is not supported.

## Comparison with Yep Anywhere

| Area | Codex Remote Control | Yep Anywhere |
| --- | --- | --- |
| Providers | Codex | Claude Code and Codex stable; Antigravity, Grok Build, pi and OpenCode experimental; read-only Copilot CLI history |
| Hosts | ChatGPT desktop app on macOS or Windows; SSH hosts it manages | Server on macOS, Windows or Linux; signed desktop beta on macOS and Windows |
| Controllers | ChatGPT iOS/Android apps; another Mac or Windows desktop where rolled out | Any modern browser; Chrome Web Store extension; Android Open testing; iOS internal TestFlight |
| Remote transport | OpenAI relay between authorized ChatGPT devices; encryption not described | Direct LAN/Tailscale, or SRP-6a + NaCl end-to-end encrypted relay; relay is self-hostable |
| Account | Codex access in a ChatGPT workspace | No YA account; provider CLIs use their own sign-in or API key |
| Several machines | Pair each controller with every host | Server Connections and the alpha HTTP v0 Agent API |
| Host lifetime | Desktop app must stay open and the host awake | Server-owned provider processes survive closed clients; the host must stay on |

Codex Remote Control's strengths are that it lives inside the ChatGPT apps
users already have, needs no separate server, supports desktop-to-desktop
control where rolled out, and starts new chats on the host. Durable Yep
Anywhere distinctions are provider breadth, browser controllers, Linux hosts,
cross-machine coordination and the end-to-end encrypted, self-hostable relay.
Describe the first-party option positively, per
[website product communication](../../topics/website-product-communication.md#cross-device-and-first-party-positioning).

[remote-docs]: https://learn.chatgpt.com/docs/remote-connections
