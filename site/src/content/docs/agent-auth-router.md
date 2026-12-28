---
title: Agent Auth Router
description: Pool several Claude, Codex, or Antigravity accounts with the optional Agent Auth Router companion, see their quotas, and pin each session to an account.
---

[Agent Auth Router](https://github.com/kzahel/agent-auth-router) (AAR) is a
separate open-source companion app. It holds the logins for several provider
accounts and lets Yep Anywhere start each new session on a chosen account or
on an account picked by a pool policy. Yep Anywhere never copies those
credentials; the browser never sees them.

It is optional. Without a router, sessions use each provider CLI's normal
login exactly as before.

## What it is good for

- **Several accounts, one workspace.** Keep personal, team, or spare
  subscriptions available and choose one per session.
- **Pools with a selection policy.** Group accounts for one provider into a
  pool and let the router choose: the router lists its policies, currently
  **Manual**, **Round robin**, **Most remaining**, and **Weekly pace**.
- **Quota at a glance.** See each account's usage windows, remaining
  percentage, reset times, and when that reading was taken.
- **Change accounts mid-conversation.** Move an existing Claude, Codex, or
  routed Antigravity session to another account; the next message resumes the
  same transcript on the new account (routed Antigravity switching ships in
  upcoming 0.15.2 / source).
- **Standalone `/routers` dashboard.** Compare live streams, cache hit rate,
  cost, and quota windows across connected routers in one place *(upcoming
  0.15.2 / source)*.

## Requirements and limits

- Native **Claude Code**, **Codex**, and **Antigravity** sessions. Antigravity
  routing needs a router version that supports it; the router reads each
  Antigravity account's quota with `agy usage`, which needs `agy` 1.5.22 or
  later on the router host.
- **Local-socket routers** require a **macOS or Linux** server. **Hosted HTTPS
  routers** also work in New Session on **Windows** *(upcoming 0.15.2 /
  source; on npm 0.15.1, router controls are macOS and Linux only)*.
- Routed sessions must be **local, unsandboxed launches**. Remote executors
  and Yep Anywhere project-write sandboxes are refused.
- Only the server owner configures routers or chooses accounts. Limited
  users cannot.

## Connect a router

1. Install AAR, enroll your accounts in its app or CLI, and start the router.
2. In Yep Anywhere, open **Settings → Providers → Agent Auth Router**.
3. Choose how to reach it:
   - **On this computer** connects to the router's private local socket
     (`~/.agent-auth-router/control.sock` by default). Choose
     **Connect local router**, optionally giving a different socket path.
   - **Hosted** connects to a router you run behind an HTTPS reverse proxy
     with a valid certificate (see
     [AAR's hosted setup](https://github.com/kzahel/agent-auth-router/blob/main/docs/remote.md)).
     Enter its bare HTTPS origin and choose **Connect**. Yep Anywhere shows a
     pairing code with a countdown and an **Open router dashboard** link; enter
     the code in the router's dashboard to approve this installation. Closing
     the tab or restarting Yep Anywhere keeps waiting until the code expires.
4. In AAR, grant this integration permission to use one or more pools. A new
   pairing starts with no accounts. Granted pools appear without restarting or
   pairing again.

Socket paths and hosted addresses refer to the **server's** machine, even when
you are viewing Settings from another device.

## Start a session on an account

1. Open **New Session** and choose Claude, Codex, or Antigravity.
2. Expand the advanced options and keep your normal model and thinking choices.
3. Choose a **Pool**. It uses the pool's default policy; the router account
   menu can choose another policy or a specific account. A Manual pool with
   more than one fitting account asks you to pick one.

The session header shows a chip with the pinned pool and account. Existing
sessions keep their account; the router never silently moves them. A session
whose account is disabled, signed out, or removed fails with a message naming
that account instead of falling back to your direct login.

Clones, turn forks, and `/btw` asides of a routed session stay on the parent's
account. Restart/handoff, fork with summary, and automatic title or recap
helpers are refused for routed sessions in this release.

## Switch an existing session's account

For Claude, Codex, and routed Antigravity sessions, open the session's model
controls and choose the **Account** tab (on phones, tap the model pill, then
**Account**). Pick a pool and account—or **This computer (direct login)** for
Claude and Codex—then **Apply account change**.

- **Routed Antigravity switching** *(upcoming 0.15.2 / source)* moves between
  router accounts only. Moving directly to or from a direct local Antigravity
  login is refused because direct and routed Antigravity sessions use separate
  stores. (On npm 0.15.1, Antigravity sessions show their pinned account
  read-only.)
- **Not seamless / no automatic failover.** Applying a switch stops the
  provider immediately and can interrupt an active turn. The conversation
  resumes on the new account when you send the next message; prompt cache is
  lost. There is no automatic failover and no queued switch at the end of a
  turn.

## Standalone `/routers` dashboard and quota

*The `/routers` dashboard and multiple routers per server ship in upcoming
0.15.2 / source.*

![Router dashboard comparing remaining quota across Claude, Codex and Antigravity accounts](/screenshots/desktop-account-quota.png)

*Agent Auth Router is optional and separately installed; ordinary direct
provider sessions use no proxy.*

Open `/routers` (or **Settings → Providers → Pools and usage**) to view live
streams, cache hit rate, cost, quota windows, pace lines, reset times, and
telemetry across every connected router when the router reports them. Pools are
grouped by router when more than one router is connected.

Opening the view reads the router's cached evidence; **Refresh usage** on an
account explicitly asks the router for fresh catalog and quota readings. Yep
Anywhere does no background polling.

Automatic policies only pick accounts with fresh, applicable quota headroom.
Displayed windows are the provider's account limits, not Yep Anywhere quotas,
and a passed reset time does not prove quota was restored. Note also that
Claude's model-scoped weekly limits are not currently read separately, so an
account can look healthy overall even when one specific model is exhausted.
Manage pools, membership, and grants in AAR itself.

## Status and disconnecting

**Check status** tests a saved connection and rereads pools and usage. It
reports an unavailable, revoked, incompatible, or insecure router without
showing raw router responses or file paths.

**Disconnect** revokes that router integration and its session credentials. If
a router is offline, Yep Anywhere blocks new routed launches to it and offers
**Finish disconnecting** until the router acknowledges. On `main` (upcoming
0.15.2), a Yep Anywhere server can connect to **several routers at once**
(for example, both a local router and a hosted team router), with pools grouped
by router. (On npm 0.15.1, only one router is configured per installation.)
Sessions started under an old pairing do not move to a new one.

## Security boundaries

- AAR owns provider credentials, renewal, account catalogs, quotas, and
  inference forwarding. Yep Anywhere keeps only its own integration credential
  and per-session tokens in a private file in its data directory.
- The browser talks only to Yep Anywhere; it never contacts the router or
  receives credentials.
- Selecting a router never changes a provider CLI's own login.

See also [Providers](/docs/providers) and
[Security and privacy](/docs/security-and-privacy).
