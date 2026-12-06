<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="site/public/branding/lockup-dark.svg">
    <source media="(prefers-color-scheme: light)" srcset="site/public/branding/lockup-light.svg">
    <img src="site/public/branding/lockup-light.svg" alt="Yep Anywhere" height="60">
  </picture>
</p>

<p align="center">
  <em>Mobile-first. End-to-end encrypted. Open source.</em>
</p>

<p align="center">
  <a href="https://yepanywhere.com">yepanywhere.com</a> ·
  <a href="https://yepanywhere.com/demo/">Try the interactive demo</a>
</p>

A complete browser workspace for coding agents. Yep Anywhere runs Claude Code
and Codex, plus experimental Antigravity, Grok Build, pi, and OpenCode
integrations, on the machines you control. Start and supervise them—sessions,
approvals, diffs, files—from any modern web browser on another computer, a
tablet, or a phone. The server owns each agent process, so work keeps running
when you close the tab or switch devices.

Signed desktop apps for macOS and Windows are in beta. The Android companion is
in Google Play Open testing in supported regions, and the iOS companion is in
internal TestFlight.

- **Private by architecture.** No hosted product account. Ordinary sessions run
  the official provider CLIs directly with their own login, with no provider
  proxy; only the optional Agent Auth Router forwards inference, for sessions
  you route through it. Connect directly over your LAN or Tailscale, or through
  the free public relay, where SRP-6a authentication and NaCl end-to-end
  encryption keep session contents unreadable to the relay.
- **Your existing subscriptions.** Use an eligible Claude or ChatGPT plan
  through the account already signed in to the official provider tool, and see
  its usage limits when the provider exposes them.
- **Open source.** MIT licensed, with a deliberately narrow runtime dependency
  surface.

New server releases require Node.js `^22.16 || ^23.11 || >=24.10`. Existing
servers remain usable with the hosted client. See [runtime upgrade guidance](topics/server-runtime.md).

## Features

- **All your sessions, in one place** — Find and resume every Claude Code and
  Codex session, including those started from CLIs, VS Code, and first-party
  desktop apps. Disconnect or switch devices without interrupting active work.
- **See the whole session** — Follow the complete conversation, tool calls, and
  available thinking, or use a condensed view when you only need the result.
- **Work comfortably from a phone** — Approve tools, answer questions, upload
  files and photos, dictate with browser, hosted, or local speech models, and
  receive attention notifications.
- **Keep many agents organized** — See every project in one inbox, steer active
  work, queue follow-ups or schedule them with Project Queue, ask `/btw`
  side questions, rewind Claude sessions in place, search older sessions,
  catch up with recaps, and fork or clone conversations.
- **Review and ship** — Browse files, diffs, and blame; send line-comment
  reviews to an agent; check remotes, fast-forward pull, or push.
- **Preview and share safely** — Run agent-built HTML in an isolated,
  credential-free viewer, and publish deliberate read-only live or frozen
  session links or file links you can revoke.
- **Connect machines and agents** — Pair your servers with Server Connections,
  and let agents start, message, approve, and follow sessions across providers
  and machines through the alpha [HTTP v0 Agent API](https://yepanywhere.com/docs/multi-server-and-agent-api).
- **Pool provider accounts** — Connect the optional, open-source
  [Agent Auth Router](https://github.com/kzahel/agent-auth-router) to pool
  Claude, Codex, and Antigravity accounts, compare quota, and switch a Claude
  or Codex session to another account.
- **Let agents and you see a screen** — Offer the separately installed,
  signature-verified Machine Control app to agents, and stream Android devices,
  emulators, and iOS Simulators to your browser with touch control.
- **Share with people you trust** — Limited users (preview) get their own
  login and selected projects, with sandboxed sessions on Linux hosts.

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
| Antigravity | Experimental | Through `agy acp` 1.5.13+; no fork, rewind, or inline images; macOS qualified, Linux unqualified, no Windows yet |
| Grok Build, pi, OpenCode | Experimental | Capabilities vary by upstream; pi tools run without a YA approval bridge |
| GitHub Copilot CLI | Read-only | Lists and follows existing Copilot CLI sessions; does not start or drive them |

Claude Gateway (an Anthropic-compatible endpoint) and CodexOSS (local models)
are advanced opt-in routes. Claude + Ollama remains only for legacy
compatibility, and retired Gemini CLI history stays readable. See the
[provider guide](https://yepanywhere.com/docs/providers).

## Screenshots

<p align="center">
  <img src="site/public/screenshots/session-view.png" width="250" alt="Session view with tool calls and the agent's summary">
  <img src="site/public/screenshots/conversation.png" width="250" alt="Multi-turn conversation with a code block">
  <img src="site/public/screenshots/approval.png" width="250" alt="Command approval on a phone">
</p>
<p align="center">
  <img src="site/public/screenshots/navigation.png" width="250" alt="Inbox across Claude Code, Codex and Antigravity sessions">
  <img src="site/public/screenshots/new-session.png" width="250" alt="New session provider picker">
  <img src="site/public/screenshots/mobile-diff.png" width="250" alt="Git diff on a phone">
  <img src="site/public/screenshots/device-stream.png" width="250" alt="Remote device control">
</p>

**Works great on desktop too!**

<p align="center">
  <img src="site/public/screenshots/desktop.png" width="400" alt="Desktop session view with the session sidebar">
  <img src="site/public/screenshots/desktop-diff.png" width="400" alt="Desktop source control diff">
</p>

## Getting Started

If you can install Claude Code or Codex, you can install this. The runtime has a
narrow dependency surface.

**Desktop apps (beta):** Signed macOS and Windows installers are
available on [GitHub Releases](https://github.com/kzahel/yepanywhere/releases).
They are available now while release-readiness work continues.

**npm (established path):**

```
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

Open http://localhost:3400 in your browser. The app auto-detects installed CLI agents.

**Keep the data directory on local disk.** YA keeps a SQLite database in
`~/.yep-anywhere`, and SQLite takes a file lock per transaction. On a local disk
that lock is free. On a network home directory (NFS, SMB, or any mounted share)
each one is a network round trip, slow enough to stall the server. YA checks at
startup and leaves the database closed on a share rather than stall, which costs
you issue associations and learned speech vocabulary until you move it. Point
`YEP_DATA_DIR` at local disk:

```bash
YEP_DATA_DIR=/scratch/$USER/.yep-anywhere yepanywhere
```

The responsive browser client supports the full phone and tablet workflow.
The Android companion is available through
[Google Play Open testing](https://play.google.com/apps/testing/com.yepanywhere.mobile)
in 177 countries and regions (France excluded); iOS is in internal TestFlight
testing. The free
[Chrome extension](https://yepanywhere.com/docs/chrome-extension) on the Chrome
Web Store finds sessions related to the GitHub issue, pull request, or Jira
ticket you are viewing. See the
[getting-started guide](https://yepanywhere.com/docs/getting-started) for the
current platform choices.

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
Anywhere server from the phone.

**Self-hosted web access:** Prefer to run your own public infrastructure? Use
Caddy or any reverse proxy with SSL termination. See the
[remote access guide](https://yepanywhere.com/docs/remote-access) for details.

## Why not just use the terminal?

You *can* use the terminal on your phone — but monospace text is painful on a small screen, there's no file upload, no push notifications, and no way to see all your sessions at once. This gives you a proper UI while keeping everything self-hosted and running your code locally.

## Comparison to Other Tools

There are a lot of projects in this space. **[yepanywhere.com/compare](https://yepanywhere.com/compare)**
compares Yep Anywhere with Claude Code and Codex Remote Control, T3 Code,
Paseo, Warp, Paradev, Happy and CosmoRemote, including where each of them is ahead, with a
dated source for every column. We track the wider landscape in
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
