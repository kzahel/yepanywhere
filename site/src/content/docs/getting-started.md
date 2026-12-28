---
title: Getting started
description: Choose how to run Yep Anywhere, open the local dashboard, and start or resume your first agent session.
---

Yep Anywhere runs coding agents on a computer you control and gives you a
responsive browser interface for supervising them. The browser can disconnect;
the server keeps active agent processes and session history on the host.

## Before you install

You need Claude Code, Codex, or Antigravity (`agy` 1.5.13+) installed and
signed in on the same computer. The easiest path is the provider's desktop app
or official CLI.

Yep Anywhere's desktop app does not install or sign in to a provider for you.

Subscription plans are supported. Sign the official provider tool into an
eligible Claude or ChatGPT plan and Yep Anywhere uses that provider-managed
access. API-key and pay-as-you-go configurations remain billed by the provider;
see [Providers](/docs/providers#use-your-subscription-plan) for details.

## Choose an installation

| Installation | Best for | Status |
| --- | --- | --- |
| [Desktop app](/download) | A one-click app, tray controls, and bundled updates on macOS or Windows | Beta |
| [npm install](/docs/install-npm) | Linux, servers, terminals, and full configuration control | Available |
| Source checkout | Contributors and anyone who wants to fork, customize, or follow `main` | Available, development-oriented |

The complete client works in a mobile browser, and native apps are live on the
[Apple App Store](https://apps.apple.com/us/app/yep-anywhere/id6818832768)
(173 countries and regions, excluding France and China mainland; iOS 17+) and
[Google Play](https://play.google.com/store/apps/details?id=com.yepanywhere.mobile)
(177 countries and regions, excluding France). See
[mobile companion apps](/docs/remote-access#mobile-companion-apps) for mobile
setup and browser options.

## Open Yep Anywhere

The npm installation starts with:

```bash
npm i -g yepanywhere
yepanywhere
```

Then open `http://localhost:3400` on the host computer. A desktop installation
opens its bundled dashboard for you.

Yep Anywhere detects installed providers. If Claude Code, Codex, or Antigravity
is missing, install and authenticate it using that provider's official setup,
then restart or recheck Yep Anywhere.

## Start or resume a session

Use **New session** to choose a project, provider, model, and permission mode.
You can also open every Claude Code and Codex session that already exists in a
CLI, VS Code, or a first-party desktop application. Yep Anywhere uses its own
stable session URL while retaining the provider's native resume identity behind
the scenes.

The ordinary workflow is intentionally familiar:

1. Send a prompt.
2. Watch the response and tool activity stream.
3. Approve or reject actions that require permission.
4. Queue a follow-up or steer a compatible provider when needed.
5. Leave the browser; return later without losing the server-owned session.

Continue with [Sessions and approvals](/docs/sessions-and-approvals), or set up
[remote access](/docs/remote-access) before leaving the host computer.

## Access from another device

Anything with a modern web browser can be the controller—for example, another
computer, a tablet, or a phone. For a quick same-network check, open the server
from a trusted LAN or private network. For access over the internet without
port forwarding, configure the public relay in **Settings → Remote Access**, then use
[yepanywhere.com/remote](https://yepanywhere.com/remote).

The public-relay path requires no manual device pairing or VPN. Install Yep
Anywhere, set the Remote Access username and password once, then sign in from
any browser.

Do not expose an unauthenticated local server directly to the public internet.
