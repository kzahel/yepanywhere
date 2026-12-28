# Codex Remote Control

Checked **2026-12-28** against OpenAI's [Remote connections][remote-docs],
[CLI command reference][cli-docs], [Linux app][linux-docs],
[worktrees][worktree-docs] and [scheduled tasks][schedule-docs] pages, plus
public issues in `openai/codex`. This is a documentation review: no host was
paired and no controller was exercised. It is the dated source behind the
`/compare` column.

## What Remote Control is

Remote connections let a ChatGPT device control Codex work running on another
machine. The admin toggle that may need enabling is "Remote Control", and the
mobile entry point is labeled "Codex" ("Remote" in older app versions). It is
Codex only.

- **Hosts.** "Remote access supports hosts running the ChatGPT desktop app on
  macOS and Windows." The desktop app can also start and manage a Codex app
  server on an SSH host; the phone still connects through the desktop app.
- **Controllers.** ChatGPT on iOS or Android, and "another Mac or Windows
  device when Control other devices is available"; availability "can vary by
  rollout". The web is not listed as a controller.
- **Sessions.** Start new chats in projects on the host or continue existing
  ones, steer active work, approve actions, and review diffs, test results,
  terminal output and screenshots.
- **Notifications.** "Get notified when ChatGPT completes a task or needs your
  attention."
- **Handoff.** The desktop app moves a chat and its Git state between the
  computer and a connected remote host, creating or reusing a worktree there.
  Handoff to a Codex cloud environment is not supported.
- **Transport.** "A secure relay layer keeps trusted machines reachable across
  your authorized ChatGPT devices" without exposing them to the public
  internet. The page does not describe end-to-end encryption.
- **Eligibility.** Codex access in the ChatGPT account and workspace; an admin
  may need to enable Remote Control. No specific plans are named.
- **Lifetime and limits.** If the host "sleeps, loses network access, or closes
  the app, remote access stops until it's available again." Each phone or
  desktop controller must be paired with every host it controls. Connections
  unused since June 8, 2026 require updating both apps and pairing again.

## Linux and headless hosts

OpenAI's pages do not agree, so do not claim that Codex Remote Control cannot
run on Linux or without a desktop.

- The setup page names only macOS and Windows hosts, and says mobile setup
  can't be started from the Codex CLI or IDE extension.
- The CLI reference documents `codex remote-control`, a managed background
  daemon with `start`, `stop` and `pair`, where `pair` prints a short-lived
  pairing code. It says "managed remote-control clients and SSH remote
  workflows use these commands". It names no supported operating systems. The
  terminal UI gained `/rc` in November 2026 ([changelog][changelog]).
- The ChatGPT desktop app for Linux has been in preview since August 2026. Its
  page does not mention remote control. A user reports that it can be
  controlled but cannot control other devices ([#39793][issue-39793]).
- Linux users report running the daemon, including under systemd
  ([#47844][issue-47844]), and also report failures: a permissions error with a
  common default `umask` (#47844) and a daemon crash on Ubuntu Server
  ([#63521][issue-63521]). All three issues were open on the review date.

The supportable statement is that OpenAI's setup guide covers macOS and Windows
hosts, and that Linux use is possible but not listed as supported.

## Comparison with Yep Anywhere

| Area | Codex Remote Control | Yep Anywhere |
| --- | --- | --- |
| Providers | Codex | Claude Code, Codex and Antigravity stable; Grok Build, pi and OpenCode experimental; read-only Copilot CLI history |
| Hosts | ChatGPT desktop app on macOS or Windows; SSH hosts it manages; a CLI daemon with no stated OS support | Server on macOS, Windows or Linux, headless or not; signed desktop beta on macOS and Windows |
| Controllers | ChatGPT iOS/Android apps; another Mac or Windows desktop where rolled out | Any modern browser; Chrome Web Store extension; iOS app on the Apple App Store (173 countries and regions, excluding France and China mainland; iOS 17+); Android app on Google Play (177 countries and regions, excluding France) |
| Existing sessions | Continue chats in projects on the host | Discovers Codex history on the host, including sessions started in the CLI, VS Code and the desktop app |
| Remote transport | OpenAI relay between authorized ChatGPT devices; encryption not described | Direct LAN/Tailscale, or SRP-6a + NaCl end-to-end encrypted relay; relay is self-hostable |
| Account | Codex access in a ChatGPT workspace | No YA account; Codex uses its own ChatGPT sign-in or API key |
| Several machines | Pair each controller with every host; hand a chat from one host to another | Pair servers with Server Connections; agents work across them through the alpha HTTP v0 Agent API. No chat handoff between hosts |
| Worktrees | New chats and Handoff can use a managed worktree | No managed worktrees; sessions can run in ones you create |
| Scheduling | Scheduled tasks in the desktop app, in the project or a worktree | Project Queue; alpha cron and one-shot Schedules are API/CLI-only (no web UI) |
| Host lifetime | The desktop app must stay open and the host awake | The server owns the agent processes, so closing the client is fine; the host must stay on |

## What Yep Anywhere adds for Codex users

Source material for public copy. Each point is a documented YA capability; the
limits belong with the claim.

1. **Linux and headless servers are a standard install.** `npm i -g
   yepanywhere` runs on Linux, macOS and Windows with no desktop app, and
   remote access can be set up from the command line
   ([README](../../README.md#remote-access)).
2. **Codex beside your other agents.** One inbox on each server covers Codex,
   Claude Code, Antigravity and the experimental providers, sorted by what
   needs attention ([inbox](../../topics/inbox.md)).
3. **You choose the network path.** Connect over LAN or Tailscale, use the free
   relay, or host the relay yourself. The relay carries SRP-6a-authenticated,
   NaCl-encrypted traffic that it cannot read
   ([security](../../topics/security.md#authenticated-remote-access-and-the-relay)).
   Public share links are a separate opt-in that the relay operator can read.
4. **Any browser is a full client.** That includes Linux desktops, Chromebooks
   and tablets, with no per-device pairing for relay login.
5. **Agents can work with other agents.** With the opt-in, alpha
   [HTTP v0 Agent API](../../topics/http-api-v0.md), a Codex session can start,
   message, approve and follow sessions of other providers, including on paired
   servers. Codex gets this connection only in Bypass permissions mode.
6. **Optional account pools.** [Agent Auth Router](../../topics/agent-auth-router.md)
   can pool Codex accounts and move a session to another one, on macOS and
   Linux servers (and hosted HTTPS routers on Windows) for local, unsandboxed
   sessions.
7. **Multi-machine triage and scheduling.** [Fleet Inbox](../../topics/inbox.md#fleet-inbox)
   combines paired servers with inline tool approvals,
   [Project Boss](../../topics/project-boss.md) tracks workers across projects,
   session labels organize busy queues, and alpha
   [Schedules](../../topics/http-api-v0.md#schedules) run one-shot or cron
   prompts via API/CLI (no management UI).

## Where Codex Remote Control is ahead

It lives inside the ChatGPT apps people already have, with production iOS and
Android apps. It needs no separate server, supports desktop-to-desktop control
where rolled out, moves a chat and its Git state between hosts, manages
worktrees, and has a scheduling interface. Describe the first-party option
positively, per
[website product communication](../../topics/website-product-communication.md#cross-device-and-first-party-positioning).

[remote-docs]: https://learn.chatgpt.com/docs/remote-connections
[cli-docs]: https://learn.chatgpt.com/docs/developer-commands?surface=cli
[linux-docs]: https://learn.chatgpt.com/docs/linux/linux-app
[worktree-docs]: https://learn.chatgpt.com/docs/environments/git-worktrees
[schedule-docs]: https://learn.chatgpt.com/docs/automations
[changelog]: https://learn.chatgpt.com/docs/changelog
[issue-39793]: https://github.com/openai/codex/issues/39793
[issue-47844]: https://github.com/openai/codex/issues/47844
[issue-63521]: https://github.com/openai/codex/issues/63521
