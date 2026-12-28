<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="site/public/branding/lockup-dark.svg">
    <source media="(prefers-color-scheme: light)" srcset="site/public/branding/lockup-light.svg">
    <img src="site/public/branding/lockup-light.svg" alt="Yep Anywhere" height="60">
  </picture>
</p>

<p align="center">
  <em>All your coding agents. Every device. Self-hosted and open source.</em>
</p>

<p align="center">
  <a href="https://yepanywhere.com">yepanywhere.com</a> ·
  <a href="https://yepanywhere.com/demo/">Try the interactive demo</a> ·
  <a href="https://yepanywhere.com/download">Desktop &amp; Android apps</a> ·
  <a href="https://yepanywhere.com/compare">Compare</a>
</p>

A complete browser workspace and Android app for coding agents. Yep Anywhere runs
Claude Code, Codex, Antigravity, and more (including experimental Grok Build, pi,
and OpenCode integrations) on the machines you control. Start, supervise, and
coordinate sessions—approvals, diffs, files, and paired servers—from any modern
web browser or the [Android app on Google Play](https://play.google.com/store/apps/details?id=com.yepanywhere.mobile).
The server owns each agent process, so work keeps running when you close the tab
or switch devices.

### Quick Start

```bash
npm i -g yepanywhere
yepanywhere
```

Open `http://localhost:3400` in your browser (requires Node.js `^22.16 || ^23.11 || >=24.10`).
Prefer an installer? Grab the [signed macOS/Windows desktop beta](https://yepanywhere.com/download),
the [Android app on Google Play](https://play.google.com/store/apps/details?id=com.yepanywhere.mobile)
(supported regions, excluding France; iOS is in internal TestFlight), or try the
[zero-install interactive demo](https://yepanywhere.com/demo/).

- **Private by architecture.** No hosted product account. Ordinary sessions run
  the official provider CLIs directly with their own login, with no provider
  proxy; only the optional Agent Auth Router forwards inference, for sessions
  you route through it. Connect directly over your LAN or Tailscale, or through
  the free public relay, where SRP-6a authentication and NaCl end-to-end
  encryption keep Remote Access messages unreadable to the relay. Public share
  links are a separate opt-in path readable by the relay operator.
- **Your existing subscriptions.** Use an eligible Claude or ChatGPT plan
  through the account already signed in to the official provider tool, and see
  its usage limits when the provider exposes them.
- **Open source.** MIT licensed, with a deliberately narrow runtime dependency
  surface.

See [runtime upgrade guidance](topics/server-runtime.md) if upgrading an older
Node.js installation.

## Features

- **All your sessions, in one place** — Automatically discover and resume every
  Claude Code and Codex session, including those started from CLIs, VS Code,
  and first-party desktop apps. Disconnect or switch devices without
  interrupting active work.
- **Fleet Inbox &amp; multi-machine coordination** — Pair servers with Server
  Connections, watch every paired server in **Fleet Inbox** with inline tool
  approvals, appoint a **Project Boss** to track workers across providers and
  projects, and let authorized agents start, resume, message, approve, schedule,
  and follow sessions across providers and machines via the opt-in, alpha
  [HTTP v0 Agent API](https://yepanywhere.com/docs/multi-server-and-agent-api)
  (`ya-v0`). *(Fleet Inbox, Project Boss, v0 `resume`, and API/CLI Schedules
  ship in upcoming 0.15.2 / source; npm `latest` is 0.15.1.)*
- **Keep many agents organized** — Triage by attention tier, steer active
  work, queue follow-ups or wait for a quiet repo with Project Queue, ask `/btw`
  side questions, rewind Claude sessions in place, search older sessions, catch
  up with recaps, and fork or clone conversations—plus session labels (up to 16
  per session), Inbox visibility (`active-only` or `attention-only`), Grouped
  Inbox, and bulk actions with Undo *(upcoming 0.15.2 / source)*.
- **See the whole session** — Follow the complete conversation, tool calls, and
  available thinking, or use Conversation view when you only need the result.
- **Work comfortably from a phone** — Approve tools, answer questions, upload
  files and photos, dictate with browser, hosted, or local speech models, and
  receive Web Push or native Android push notifications.
- **Review and ship** — Browse files, diffs, and blame; switch between linked
  Git worktrees you create *(upcoming 0.15.2 / source; Yep Anywhere does not
  create or remove worktrees)*; send line-comment reviews to an agent;
  explicitly check remotes, fast-forward pull, or push.
- **Pool provider accounts** — Connect one or more optional, open-source
  [Agent Auth Routers](https://github.com/kzahel/agent-auth-router) to pool
  Claude, Codex, and Antigravity accounts, compare quota on `/routers`, and
  switch Claude, Codex, or routed Antigravity sessions to another account
  *(multiple routers, `/routers`, Windows hosted routers, and routed
  Antigravity switching ship in upcoming 0.15.2 / source)*.
- **Preview and share safely** — Run agent-built HTML in an isolated,
  credential-free viewer, and publish deliberate read-only live or frozen
  session links (including chosen workers and subagents in upcoming 0.15.2 /
  source) or file links you can revoke.
- **Let agents and you see a screen** — Offer the separately installed,
  signature-verified Machine Control app to eligible agents, and stream Android
  devices, emulators, and iOS Simulators to your browser with touch control.
- **Share with people you trust** — Limited users (preview) get their own
  login and selected projects, with Linux Bubblewrap sandboxed sessions.

Server Connections is available to the owner but grants nothing until you pair
a server. Agent API discovery and session commands, Machine Control, Device
Bridge, the Agent Auth Router, public sharing, and limited users each need an
explicit opt-in. Managed HTML previews run automatically when you open a
preview on an eligible hosted client. See the
[complete feature catalog](https://yepanywhere.com/features) and
[public documentation](https://yepanywhere.com/docs) for availability and setup.

## Supported Providers

| Provider | Status | Notes |
|----------|--------|-------|
| Claude Code | Stable | Primary provider: streaming, approvals, diffs, steering, model controls |
| Codex | Stable | Streaming, approvals, apply-patch diffs, steering, effort controls |
| Antigravity | Stable | Through `agy acp` 1.5.13+ on macOS and Linux x64 (Windows support is new in upcoming 0.15.2 / source); paged native history, quota, subagents; no fork, rewind, or inline images |
| Grok Build, pi, OpenCode | Experimental | Capabilities vary by upstream; pi permission modes, tool approvals, and steering ship in upcoming 0.15.2 / source (npm 0.15.1 runs pi tools without a YA approval bridge) |
| GitHub Copilot CLI | Read-only | Lists and follows existing Copilot CLI sessions; does not start or drive them |

Claude Gateway (an Anthropic-compatible endpoint) and CodexOSS (local models,
with steering and permission-mode controls in upcoming 0.15.2 / source) are
advanced opt-in routes. See the
[provider guide](https://yepanywhere.com/docs/providers).

## Screenshots

<p align="center">
  <img src="site/public/screenshots/desktop-fleet-inbox.png" width="400" alt="Fleet Inbox grouping coding agent sessions from three servers, with approvals to allow or deny inline">
  <img src="site/public/screenshots/desktop-agent-coordination.png" width="400" alt="A boss session coordinating Claude Code and Codex workers, with each worker's live status">
</p>
<p align="center">
  <img src="site/public/screenshots/desktop.png" width="400" alt="Desktop session view with the session sidebar">
  <img src="site/public/screenshots/desktop-diff.png" width="400" alt="Source Control showing changed files and a syntax-highlighted diff">
</p>

**Full workflow on phones too:**

<p align="center">
  <img src="site/public/screenshots/mobile-fleet-inbox.png" width="210" alt="Fleet Inbox on a phone with approvals from several servers">
  <img src="site/public/screenshots/session-view.png" width="210" alt="Session view with tool calls and the agent's summary">
  <img src="site/public/screenshots/approval.png" width="210" alt="Command approval request on a phone">
  <img src="site/public/screenshots/conversation.png" width="210" alt="Multi-turn agent conversation with a code block">
</p>
<p align="center">
  <img src="site/public/screenshots/navigation.png" width="210" alt="Inbox showing sessions that need attention and active work">
  <img src="site/public/screenshots/new-session.png" width="210" alt="New session provider picker">
  <img src="site/public/screenshots/mobile-diff.png" width="210" alt="A code diff rendered on a phone">
  <img src="site/public/screenshots/device-stream.png" width="210" alt="An Android emulator controlled from a phone">
</p>

## Getting Started

If you can install Claude Code, Codex, or Antigravity, you can install this.
The runtime has a narrow dependency surface.

**Desktop apps (beta):** Signed macOS and Windows installers are
available on [yepanywhere.com/download](https://yepanywhere.com/download) and
[GitHub Releases](https://github.com/kzahel/yepanywhere/releases).

**npm (established path):**

```bash
npm i -g yepanywhere
yepanywhere
```

Or, from source:

```bash
git clone https://github.com/kzahel/yepanywhere.git
cd yepanywhere
pnpm install
pnpm build
pnpm start
```

Open `http://localhost:3400` in your browser. The app auto-detects installed
CLI agents. Keep the `~/.yep-anywhere` SQLite data directory on local disk
rather than a network home share (`YEP_DATA_DIR=...`); see
[Install from npm](https://yepanywhere.com/docs/install-npm#keep-the-data-directory-on-local-disk)
for details.

The responsive browser client supports the full phone and tablet workflow.
The Android app is live on
[Google Play](https://play.google.com/store/apps/details?id=com.yepanywhere.mobile)
in 177 countries and regions (France excluded); iOS is in internal TestFlight
testing. The free
[Chrome extension](https://yepanywhere.com/docs/chrome-extension) on the Chrome
Web Store finds sessions related to the GitHub issue, pull request, or Jira
ticket you are viewing. See the
[getting-started guide](https://yepanywhere.com/docs/getting-started) for all
platform choices.

## Updating

For the npm-global install:

```bash
npm update -g yepanywhere
```

Then restart `yepanywhere`.

For a source checkout:

```bash
git fetch origin
git merge origin/main
pnpm install
pnpm build
```

Then restart the server with `pnpm start`.

## Remote Access

**Easiest:** Use our free public relay when you want passworded,
end-to-end encrypted access from any browser. Configure it in Settings, or via
CLI for headless setups:

```bash
yepanywhere --setup-remote-access --username myserver --password "secretpass123"
```

Then connect from anywhere at [yepanywhere.com/remote](https://yepanywhere.com/remote).

Remote Access application traffic is end-to-end encrypted, so the relay
cannot read session contents. Public session shares are a separate opt-in path:
the current relay operator can read shared content. No accounts are required.

Direct browser access has its own password under **Settings → Local Access**,
or `yepanywhere --setup-auth "<password>"` for headless setup and recovery. See
[Local access and passwords](https://yepanywhere.com/docs/local-access).

**Private network:** If you only need to reach a solo install from your phone,
a VPN such as Tailscale is usually simpler than deploying your own relay: put
the phone and dev machine on the same private network, then open the Yep
Anywhere server from the phone (or use Direct-only Remote Access in upcoming
0.15.2 / source).

**Self-hosted web access:** Prefer to run your own public infrastructure? Use
Caddy or any reverse proxy with SSL termination. See the
[remote access guide](https://yepanywhere.com/docs/remote-access) for details.

## Why not just use the terminal?

You *can* use the terminal on your phone — but monospace text is painful on a small screen, there's no file upload, no push notifications, and no way to see all your sessions at once. This gives you a proper UI while keeping everything self-hosted and running your code locally.

## Comparison to Other Tools

There are a lot of projects in this space. **[yepanywhere.com/compare](https://yepanywhere.com/compare)**
compares Yep Anywhere with Claude Code and Codex Remote Control, T3 Code,
Paseo, Warp, Paradev, Happy and CosmoRemote, including where each of them is ahead, with a
dated source for every column. Also see our dedicated
**[Codex Remote Control](https://yepanywhere.com/codex-remote-control)** and
**[Claude Code Remote Control](https://yepanywhere.com/claude-code-remote-control)**
comparisons, and the wider landscape in
**[docs/competitive/all-projects.md](docs/competitive/all-projects.md)**.

## Development

Focused pull requests are welcome; see [CONTRIBUTING.md](CONTRIBUTING.md) for
scope, checks, and commit attribution. See [DEVELOPMENT.md](DEVELOPMENT.md)
for build instructions, configuration options, and contributor guidance. For
deeper technical context, see the
[project architecture](ARCHITECTURE.md) and
[client rendering and performance guide](packages/client/RENDERING_PERFORMANCE.md).

## TOS Compliance

Yep Anywhere uses the official [`@anthropic-ai/claude-agent-sdk`](https://www.npmjs.com/package/@anthropic-ai/claude-agent-sdk) published by Anthropic. We don't handle authentication, spoof headers, or manipulate OAuth tokens. You authenticate via your own Claude CLI — we're just a remote interface to your sessions.

Read more: [How we use the SDK](https://yepanywhere.com/tos-compliance.html) | [Feb 2026 auth clarification](https://yepanywhere.com/sdk-auth-clarification.html)

## Star History

<!-- Chart images come from star-history.dera.page, a third-party fork of
     star-history.com (source: https://github.com/Mubelotix/simrepo). The
     original stopped rendering when GitHub shut down its stargazer API. -->
<a href="https://star-history.dera.page/#kzahel/yepanywhere&type=date&legend=top-left">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://star-history.dera.page/svg?repos=kzahel/yepanywhere&type=date&legend=top-left&theme=dark" />
    <source media="(prefers-color-scheme: light)" srcset="https://star-history.dera.page/svg?repos=kzahel/yepanywhere&type=date&legend=top-left" />
    <img alt="Star History Chart" src="https://star-history.dera.page/svg?repos=kzahel/yepanywhere&type=date&legend=top-left" />
  </picture>
</a>

## License

[MIT](LICENSE)
