---
title: Remote access
description: Choose direct access, the free end-to-end encrypted public relay, or self-hosted infrastructure.
---

Yep Anywhere runs on your development machine. Remote access changes how a
browser reaches that server; it does not move provider processes or session
storage into a hosted account.

## Any controller, any host

Anything with a modern web browser can be the control surface—for example,
another computer, a tablet, or a phone. The host computer keeps the code,
provider credentials, sessions, and agent processes.

Claude Remote Control and Codex Remote Control provide useful first-party
paths inside their respective products. Yep Anywhere is provider-neutral and
browser-first: the same interface supervises Claude Code, Codex, and
Antigravity across the machines you control, without requiring a native
controller app or a particular controller operating system.

## Choose a connection method

| Method | Best for | Trade-off |
| --- | --- | --- |
| Direct LAN/private network | Trusted local networks or an existing Tailscale setup | You manage reachability |
| Direct-only Remote Access | An SRP login from the mobile app or hosted web client | You provide a reachable server address |
| Public relay | Fast access from any browser without port forwarding | Connection metadata reaches the relay; application traffic is end-to-end encrypted |
| Self-hosted relay/reverse proxy | Operators who want full infrastructure control | More deployment and security responsibility |

## Public relay

This is the no-network-setup path. There is no manual device pairing, VPN, or
port forwarding: install Yep Anywhere, choose a username and strong password,
enable the relay, then sign in from any browser.

In **Settings → Remote Access**, choose a username and a strong password, then
enable the relay. For a headless setup:

```bash
yepanywhere --setup-remote-access --username myserver --password "use-a-long-unique-password"
```

As with `--setup-auth`, the password can stay out of the process list and
shell history: use `--password-file <path>` (or `-` for standard input), or a
bare `--password` with `YEP_REMOTE_ACCESS_PASSWORD` set, which Yep Anywhere
removes from its environment at startup. `--password=-the-password` accepts a
password that begins with `-`.

Connect at [yepanywhere.com/remote](https://yepanywhere.com/remote). The browser
and server authenticate with SRP and encrypt application messages before they
cross the relay. The relay sees connection metadata and encrypted traffic, not
the session contents or password.

Public read-only sharing is opt-in because it uses a different trust boundary.
The current public-share relay path is readable by a relay operator and must not
be described as equivalent to an end-to-end encrypted Remote Access session.
See [Security and privacy](/docs/security-and-privacy).

## Direct access

For a trusted LAN or private network, open the server using the host's reachable
address and configured port. Tailscale is a common way to give the host and
phone a private address without exposing a public port.

Do not publish an unauthenticated local listener directly to the internet.
Terminate HTTPS and require authentication when using your own public reverse
proxy. [Local access and passwords](/docs/local-access) covers setting the
password, limited users, and recovery.

### Direct-only Remote Access

In **Settings → Remote Access**, set **Relay Server** to **None (Direct only)**.
Enter a username and password if you are setting up the account, then save.
This mode uses SRP and end-to-end encryption over `/api/ws` without a relay.
Use the mobile app’s **Direct** route or the hosted web client’s **Direct**
login with your server address. Hosted web login requires HTTPS (`wss://`)
and the hosted client’s hostname in **Settings → Local Access → Allowed
Hosts**. The server’s own web UI still uses the Local Access password.

For headless setup, supply the password through standard input. Restart YA
after setup if it is already running.

```bash
yepanywhere --setup-remote-access --no-relay --username myserver --password-file -
```

Public links need a relay. To use one again, choose **Default** or **Custom**
in **Relay Server**. If you used a custom relay before, its URL is prefilled.

## Self-hosted infrastructure

You can run your own relay or place Yep Anywhere behind an HTTPS reverse proxy.
This is an operator workflow: you are responsible for certificates,
authentication, updates, origin restrictions, logs, and abuse controls.

The public [relay design](https://github.com/kzahel/yepanywhere/blob/main/docs/project/relay-design.md)
documents the protocol and deployment components for self-hosting.

<span id="why-no-native-mobile-app-yet"></span>

## Mobile companion apps

The responsive browser client supports the full workflow on phones and
tablets, including approvals, diffs, uploads, voice input, notifications,
session history, and new sessions.

The iOS app is live on the
[Apple App Store](https://apps.apple.com/us/app/yep-anywhere/id6818832768) in
173 countries and regions (excluding France and China mainland; iOS 17+), and
the Android app is live on
[Google Play](https://play.google.com/store/apps/details?id=com.yepanywhere.mobile)
in 177 countries and regions (excluding France). Both companions bundle the
full client and provide native sign-in, Keychain/Keystore-protected saved
hosts, and optional push notifications. If you are in an excluded region or
prefer no install, the responsive mobile browser works anywhere—on iPhone and
iPad, you can also [add Yep Anywhere to your Home Screen](/docs/home-screen)
from Safari.

## Connection troubleshooting

Check these in order:

1. Confirm the Yep Anywhere server is running locally.
2. Open the local dashboard on the host.
3. Verify the username and exact remote URL.
4. Check **Settings → Remote Access** for the selected mode and status.
5. Look at the server log for reconnect or authentication errors.

Continue with [Troubleshooting](/docs/troubleshooting) for log locations and
safe issue-report evidence.
