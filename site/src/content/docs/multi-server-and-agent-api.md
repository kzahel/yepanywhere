---
title: Multiple servers and the Agent API
description: Pair Yep Anywhere servers with Server Connections and let agents start, message, approve, and follow sessions across providers and machines through the alpha HTTP v0 API.
---

Yep Anywhere can run on several machines at once. Two features connect them:

- **Server Connections** pairs one server with another so it can act there on
  your behalf.
- The **Agent API (HTTP v0)** lets an agent running inside a Yep Anywhere
  session discover projects and providers, start new sessions, send messages,
  answer approvals, attach files, and follow results, on this server or a
  paired one.

Together they let one agent hand work to another provider or another machine
without you copying prompts between windows.

> **The Agent API is alpha.** `/v0` is deliberately unstable: routes, fields,
> and behavior may change or disappear between releases. Pair servers running
> the same release when you can.

## Pair servers with Server Connections

Server Connections is available by default for the server owner, but no
machine gains access until you pair it. Open **Settings → Server
Connections**. The page lists **Devices you can access** and **Devices with
access to this server**.

To connect to another server:

1. On the other server, set up [Remote Access](/docs/remote-access) so it has
   a Remote Access username and password. On this server, pairing requires an
   owner sign-in: if it has no Local Access password yet, set one first
   ([Local access and passwords](/docs/local-access)).
2. On this server, open **Settings → Server Connections** and connect, giving
   the other server's Remote Access username and password plus either its
   direct address or its relay registration.
3. This server signs in with SRP, verifies the other server's identity, and
   records the pairing. Nothing else needs approving on the other machine; the
   owner login is the approval. The password is not stored.

Connections are **directional**. Pairing gives this server access to the
other one; access in the reverse direction is a separate choice, available
during setup or later with **Set up access from this device**. Removing one
direction leaves the other in place.

A pairing uses one of two transports, with the same protections as Remote
Access:

- **Direct SRP with encrypted messages**, to the other server's direct
  HTTP/WebSocket address.
- **End-to-end encrypted relay**, through a dedicated relay registration, when
  the other server is not directly reachable.

### What a pairing grants

A normal pairing is trusted control: it covers all current and future
projects and operations on the other server. Creating or messaging an
unsandboxed session there runs code as that server's operating-system
account; project filters choose resources but are not a sandbox. Pair only
machines you would trust with that authority. The other server's own settings
and provider permission or sandbox policy still apply.

### Sign-in renewal

With automatic sign-in (the default), each pairing refreshes its own
short-lived credentials in the background and expires only after 90 days
without a successful refresh. Unchecking automatic sign-in creates a fixed
30-day grant instead. If a connection needs a fresh owner login, Settings says
so and keeps its history visible.

### Review and remove access

Select a device name to see its stable server ID, credentials, a **Test
connection** action, renewal and reverse setup, recent audit events, and up to
20 recently created sessions per direction. A creation whose reply never
arrived is listed as uncertain, so work that may exist on the other server is
not hidden. Removing an incoming direction takes effect immediately; removing
an outgoing one deletes only this server's credential, and the other server
still shows its incoming grant until removed there.

Already accepted agent work keeps running after access is revoked. Revoking
is not rollback.

## Turn on the Agent API

A signed-in owner can already read `/v0` on the normal server address with
their ordinary login. Giving agents their own access takes two separate
settings in **Settings → Local Access**, both off by default:

- **Agent API discovery** gives new eligible agent launches a private,
  per-launch connection to the read-only catalog: servers, projects,
  providers, sessions, and compact conversations.
- **Agent session commands** additionally allows creating sessions, sending
  input, answering requests, cancelling, stopping, and uploading attachments.

Eligible launches are local Claude-family, Antigravity and Pi sessions, and
Codex sessions in Bypass permissions mode. Sandboxed and remote-executor
launches receive no connection, and limited users cannot use
the command surface. Turning a setting off revokes access for running
sessions; turning it on applies to new launches. A paired server's own
settings decide what it accepts.

The agent receives connection details in its environment
(`AGENT_YA_V0_URL`, `AGENT_YA_V0_AUTHORIZATION`, and on macOS and Linux
`AGENT_YA_V0_SOCKET`) plus a short instruction to start with `/v0/me`. No
credential appears in prompt text.

On macOS and Linux the connection is a private Unix socket:

```sh
curl --unix-socket "$AGENT_YA_V0_SOCKET" \
  -H "Authorization: $AGENT_YA_V0_AUTHORIZATION" \
  "$AGENT_YA_V0_URL/v0/me"
```

On Windows it is a random loopback port that requires the same header:

```powershell
curl.exe -H "Authorization: $env:AGENT_YA_V0_AUTHORIZATION" "$env:AGENT_YA_V0_URL/v0/me"
```

## What agents can do

Every resource names its target server, so the same calls work locally
(`/v0/servers/self/...`) or on a paired server
(`/v0/servers/<serverId>/...`).

- **Discover.** `GET /v0` lists links; `GET /v0/help` returns readable
  Markdown with examples; `GET /v0/schema` returns OpenAPI. `/v0/me` describes
  the caller, and each server's `access` and `capabilities` say what this
  caller may do there. A paired server can offer operations this server does
  not know, so read the target's own
  `/v0/servers/<serverId>/help` and `/v0/servers/<serverId>/schema` before
  calling it.
- **Create sessions** for Claude Code, Codex, or Antigravity in a catalog
  project, with model, thinking, and permission mode. Send an
  `Idempotency-Key`; retrying with the same key and an identical body returns
  the original receipt instead of starting a second session, for as long as
  the target retains that receipt. A target restart or receipt eviction can
  make the same key a new request, so check the session list before retrying
  after one.
- **Send input** to a running session: a prompt queued for the next turn,
  a steer into the current turn where the provider supports it, or an
  explicit compaction. Pending input can be listed and cancelled.
- **Answer approvals and questions**, cancel a turn, or stop a session.
- **Attach files** by uploading them to a project and passing the returned
  attachment IDs with a new session or prompt.
- **Follow** a conversation with bounded long-polling until prose, pending
  attention, or activity changes, without streaming every token.
- **Trace work.** Sessions record who created them; the `relationships`
  resource shows creation provenance and related sessions.

Yep Anywhere includes `ya-v0.mjs` (in `scripts/` in the source repository, in
`dist/agent-api/` in the npm package), a small command-line driver for these calls (`status`, `servers`, `projects`, `models`, `new`,
`send`, and more). It uses the same environment variables and never guesses a
port.

With session management access, use `ya-v0 new --title "Parser tests"`
when starting a worker, or `ya-v0 title ID "Parser tests"` to rename one.
`ya-v0 title ID --clear` restores its underlying title. Check
`hasCustomTitle` before renaming. A generated or provider-chosen title can
already be meaningful.

For one-shot work, use `ya-v0 new --stop-on-idle` to release the provider
process as soon as it settles. Use `--idle-timeout 90` to keep it available
for 90 seconds instead. The corresponding `createSession` field is
`idleTimeoutSeconds` (zero for immediate cleanup). The session keeps its
timeout when you resume it from history.

By default, API launches use the server's idle limit or one minute past
estimated prompt cache expiry, whichever comes first. If YA has no cache
estimate, the server limit applies. In **Settings → Providers**, enable
**Limit idle time to prompt cache life** to apply the same cap to interactive
sessions. **Never** disables automatic timeouts unless you give a launch an
explicit timeout.

YA waits for viewers to leave, queued inputs and approval requests to clear,
and provider jobs and keepalive leases to finish before it stops the process.
With the cache cap, YA allows up to a minute for a viewer to reconnect
after the cache expires, within the server limit.

For a distinct assignment, use `ya-v0 send ID --new-task --prompt "Check mobile layout"`.
Add `--above 60%` or `--on-exceed clear` to change the
[task boundary](/docs/sessions-and-approvals#give-an-idle-session-a-new-task).
The CLI places the header before the prompt. If clearing starts a fresh
session, use the session ID in the receipt for follow-ups.

`ya-v0 read ID` returns a bounded conversation snapshot. For longer
sessions, `ya-v0 scope ID` refreshes the readable conversation file where
available and returns its path. Check `complete` before treating the file
as the full conversation.

A session routed through the [Agent Auth Router](/docs/agent-auth-router)
passes its routing on only when it creates a session for the **same
provider on the same server** without naming its own routing. The new session
then gets a fresh pick from the caller's pool and policy, which can select a
different account, or a new pin to the caller's explicitly chosen account; it
never shares the caller's allocation. Creating a session for another provider
requires choosing that provider's pool, account, or direct login explicitly.
Sessions created on a paired server use that server's own routing selection.

## Limits

- `/v0` is alpha and has no compatibility promise.
- Created sessions run independently. A [project boss](/docs/project-boss)
  can receive automatic updates from workers on its roster. Other callers
  can use `follow` to wait for progress. Cancellation and repository
  contents don't propagate automatically.
- The API is authenticated access, not a shell sandbox; a full-shell agent can
  read its own environment.
- Peer connections do not chain: a paired server cannot route onward to a
  third server.

See also [Remote access](/docs/remote-access) and
[Security and privacy](/docs/security-and-privacy).
