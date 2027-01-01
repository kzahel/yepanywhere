---
title: Multiple servers and the Agent API
description: Pair Yep Anywhere servers with Server Connections, monitor every machine in Fleet Inbox, schedule runs, and let agents start, message, approve, and follow sessions across providers and machines through the alpha HTTP v0 API.
---

Yep Anywhere can run on several machines at once. Three features connect them:

- **Server Connections** pairs one server with another so it can act there on
  your behalf.
- **Fleet Inbox** combines this server and every paired server into one Inbox
  with inline tool approvals.
- The **Agent API (HTTP v0)** lets an agent running inside a Yep Anywhere
  session discover projects and providers, start new sessions, resume stopped
  ones, send messages, answer approvals, attach files, schedule work, and
  follow results, on this server or a paired one.

Together they let you monitor every host at once and let one agent hand work to
another provider or another machine without you copying prompts between windows.

> **The Agent API is alpha.** `/v0` is deliberately unstable: routes, fields,
> and behavior may change or disappear between releases. Pair servers running
> the same release when you can.

## Fleet Inbox

Once you have paired at least one server, switch the Inbox toolbar from
**Local** to **Fleet** to watch this server and all paired servers in one
view. A host strip at the top shows each server's connection state, attention
and active counts, and CPU load.

![Fleet Inbox grouping coding agent sessions from three servers, with approvals to allow or deny inline](/screenshots/desktop-fleet-inbox.png)

- **Inline tool approvals.** Allow or deny pending tool approval requests on
  paired servers without leaving the Inbox. Questions cannot be answered inline
  and still open on that server.
- **Grouped or Flat.** Fleet Inbox starts **Grouped** (nesting worker sessions
  under the session that created them) and can switch to **Flat**.
- **Stale row retention.** If a paired server temporarily disconnects, Fleet
  Inbox keeps its last known rows and marks them stale instead of wiping the
  list.
- **Peer links.** Selecting a session on a paired server opens that server's
  own page in a new tab; Fleet Inbox does not merge remote transcripts into one
  local view.

![Fleet Inbox on a phone with approvals from several servers](/screenshots/mobile-fleet-inbox.png)

Limits to keep in mind:

- Fleet Inbox is **owner-only** and requires at least one paired server.
  Limited users cannot see it.
- Fleet view does not include the label filter, **Started via** filter, row
  menu, or multi-select.
- A paired server running an older release that lacks an operation shows
  `unsupported`.
- Fleet Inbox is separate from the older browser-side **Multi-Host Workspace
  (Experimental)** toggle.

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
- **Agent session commands** additionally allows creating and resuming
  sessions, sending input, answering requests, updating metadata, switching
  router accounts, scheduling runs, cancelling, stopping, and uploading
  attachments.

Eligible launches are local Claude-family, Antigravity, and pi sessions in any
mode, and Codex sessions in Bypass permissions mode. Grok Build and OpenCode
sessions can be launched as workers, but do not receive the API themselves.
Sandboxed and remote-executor launches never receive a connection, and limited
users cannot use the command surface. Turning a setting off revokes access for
running sessions; turning it on applies to new launches. A paired server's own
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
- **Create sessions** in a catalog project for Claude Code, Codex,
  Antigravity, or direct-only providers (pi, Grok Build, OpenCode, Claude
  Gateway, and CodexOSS)—with model (including short model names like `opus` or
  `sol`), thinking, and permission mode. Pass `worktreePath` (or
  `ya-v0 new --worktree <path>`) to target an **existing** linked Git worktree;
  Yep Anywhere does not create or remove worktrees. Send an `Idempotency-Key`;
  retrying with the same key and an identical body returns the original receipt
  instead of starting a second session, for as long as the target retains that
  receipt. A target restart or receipt eviction can make the same key a new
  request, so check the session list before retrying after one.
- **Resume a stopped session** via
  `POST /v0/servers/<serverId>/sessions/<sessionId>/resume` using the session's
  saved provider, model, permission mode, sandbox, and router pin.
- **Send input** to a running session: a prompt queued for the next turn,
  a steer into the current turn where the provider supports it, or an
  explicit compaction. Pending input can be listed and cancelled.
- **Update metadata and router account**: rename a
  session (`ya-v0 title`), set labels (`ya-v0 label`), set Inbox visibility
  (`ya-v0 inbox-visibility`), manage boss rosters, or switch a running or
  stopped Claude, Codex, or routed Antigravity session's router account
  (`ya-v0 router-account`).
- **Answer approvals and questions**, cancel a turn, or stop a session.
- **Attach files** by uploading them to a project and passing the returned
  attachment IDs with a new session or prompt.
- **Follow** a conversation with bounded long-polling until prose, pending
  attention, or activity changes, without streaming every token—or use
  lightweight transcript-free **session-state follow** (`GET .../follow`) and
  **Inbox snapshots and following** (`ya-v0 inbox`).
- **Check direct-login subscription limits** with
  `ya-v0 usage [--provider <id>]`.
- **Find text in recent sessions** with
  `ya-v0 search <text> [--since 3d] [--provider <id>]`.
- **Trace work.** Sessions record who created them; the `relationships`
  resource shows creation provenance and related sessions. Boss sessions can
  also query `?boss=caller` over v0 (there is no boss filter in the Inbox web UI).

Yep Anywhere includes `ya-v0.mjs` (in `scripts/` in the source repository, in
`dist/agent-api/` in the npm package), a small command-line driver for these
calls (`status`, `servers`, `projects`, `models`, `new`, `send`, `follow`,
`inbox`, `label`, `inbox-visibility`, `router-account`, `usage`, `schedule`,
and more). New eligible agents are pointed at the
CLI automatically when discovery is enabled. It uses the same environment
variables and never guesses a port.

### Working with `ya-v0`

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

A follow-up from `ya-v0 send ID` steers a working session at once
(`--delivery steer`, the default) so it does not sit unread behind a long turn.
When a message should wait for the current turn to end instead:

- `--steer-after 60` queues for turn end and steers if the turn is still
  running after 60 seconds.
- `--delivery deferred` waits until the current turn ends (and `--delivery patient`
  waits until background work finishes too).

Steering follows your settings for your own steers and does not stop a running command.
Claude Code moves the command to the background, reads the message, and can then
wait for the command again.

Your earlier queued messages go first, in order; servers too old for
`--steer-after` let a steer pass them. Providers that cannot steer
keep the message until the turn ends. `ya-v0 roster` and `ya-v0 sessions` show
how long each turn has run and how many messages wait. List them with
`ya-v0 inputs ID`, and drop one a newer message replaces with
`ya-v0 cancel-input ID INPUT_ID`.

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

## Schedules

*Alpha · HTTP v0 API and `ya-v0 schedule` CLI only.*

Schedules run user-requested one-shot (`once`) or recurring (`cron`) work on
the target server, either starting a new session or sending a prompt to an
already running session.

**There is no Schedules web UI and no event triggers.** Schedules are created,
inspected, paused, resumed, run manually, and deleted solely through the HTTP
v0 API and the `ya-v0 schedule` CLI:

```sh
ya-v0 schedule create <<'EOF'
{
  "name": "Morning dependency check",
  "reason": "User asked to check outdated dependencies every weekday morning",
  "when": {
    "kind": "cron",
    "expression": "0 9 * * 1-5",
    "timezone": "America/Los_Angeles"
  },
  "target": {
    "kind": "new_session",
    "projectId": "<projectId>",
    "provider": "claude",
    "prompt": "Check for outdated dependencies and summarize any security advisories."
  }
}
EOF

ya-v0 schedules
ya-v0 schedule runs <scheduleId> --limit 10
```

Key boundaries:

- **Authority.** Requires both **Agent session commands** and the
  `agentApiSchedulingEnabled` server setting (defaults to `true`, so it takes
  effect once session commands are on; can be toggled independently via
  `/api/settings`).
- **Cadence and limits.** IANA time zone aware, at least 5 minutes between
  runs, and at most 50 active schedules per server.
- **Missed and overlapping runs.** Missed ticks while offline or paused are
  recorded as `missed` and never backfilled. A tick while the previous run is
  still pending or busy is recorded as `skipped_overlap`.
- **Existing sessions.** An `existing_session` target must already have a live
  process; a schedule never resumes a stopped session.
- **Worktrees.** Schedules do not accept `worktreePath`.

For queue-based follow-ups that wait for a project to go quiet instead of a
clock, see [Project Queue](/docs/project-queue).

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
