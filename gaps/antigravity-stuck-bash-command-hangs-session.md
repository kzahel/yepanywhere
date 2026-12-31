# Stuck Antigravity `run_command` tasks hold sessions open indefinitely

Antigravity (`agy` v1.6.2) sessions frequently stall in backgrounded shell
commands—especially with Gemini 4 Neon—leaving the Yep Anywhere session
retained indefinitely until the child process is manually killed or the
session is stopped. Other harnesses (Claude Code, Codex) do not hit this
failure mode nearly as often.

## What is wrong

1. **Unbounded background command lifetime with no default wake:**
   `agy` automatically backgrounds any `run_command` that exceeds
   `WaitMsBeforeAsync` (5–10s) with no hard upper timeout and no default
   `NotificationTimeoutSeconds`. If the model omits
   `NotificationTimeoutSeconds` and ends its turn waiting reactively, a
   looping or wedged command runs forever and never wakes the model.
   `AntigravityBackground`
   ([antigravity-background.ts](../packages/server/src/sdk/providers/antigravity-background.ts))
   faithfully retains the session for the active `antigravity-acp-tool-call`
   `shell` item, so the session stays held indefinitely.
2. **Real PTY stdin (`/dev/pts/N`) blocks interactive reads instead of EOF:**
   `agy` spawns every `run_command` attached to a PTY (`fd 0, 1, 2 ->
   /dev/pts/N`) so `manage_task` `send_input` can feed stdin. Unlike Claude
   Code (where stdin is `/dev/null` / immediate EOF), any command that reads
   stdin or probes `isatty(0)` (`ssh`, `git` credential prompts, `sudo`,
   `read`, package-manager prompts, `cat` missing an argument, malformed
   heredocs) blocks forever waiting on the PTY.
3. **Missing non-interactive environment defaults:**
   `agy` sets `TERM=dumb`, `PAGER=cat`, `GIT_PAGER=cat`, and
   `GIT_EDITOR=false`, but does not set `GIT_TERMINAL_PROMPT=0`,
   `DEBIAN_FRONTEND=noninteractive`, `GH_PROMPT_DISABLED=1`,
   `PIP_NO_INPUT=1`, `NPM_CONFIG_YES=true`, or `SSH_ASKPASS_REQUIRE=never`.
   `AntigravityRuntime.connect`
   ([antigravity-runtime.ts](../packages/server/src/sdk/providers/antigravity-runtime.ts))
   does not currently inject those defaults either.

## Concrete incident

Observed on 2026-12-30/31 with an Antigravity Gemini 4 Neon session
(`d07756d2` / YA `2d4ea194`): `task-7160` launched a `bash -c` loop using
`while pgrep -f "<script-name>" >/dev/null 2>&1; do sleep 5; done`, which
matched its own `bash -c` command line forever. Because
`NotificationTimeoutSeconds` was omitted, the command ran for 10h 53m with a
0-byte log while holding the session active; killing the bash process group
immediately returned the session to `idle`.

## Why not fixed in place

Choosing the right combination of non-interactive stdin/env policy, `agy`
hook defaults, and YA-side stale-task watchdog UX (without breaking
legitimate long-running waiters like `ya-wait.py` or `IsDaemon` commands)
deserves a deliberate design pass rather than an ad-hoc patch while
unsticking a live session.

## Potential ideas

1. **`agy` global `PreToolUse` hook (`hooks.json`):**
   Use `agy`'s `PreToolUse` hook `"overwrite"` capability on `run_command` to
   inject a default `NotificationTimeoutSeconds` (e.g., 300s for ordinary
   commands, longer for explicit waiter commands) whenever the model omits it
   and `IsDaemon` is not `true`, so hung commands wake the agent instead of
   sleeping forever. Can optionally warn or deny obvious footguns such as
   unguarded `while ... pgrep -f` self-matches.
2. **Non-interactive env defaults in `AntigravityRuntime` (or shared
   provider launch env):**
   Inject `GIT_TERMINAL_PROMPT=0`, `DEBIAN_FRONTEND=noninteractive`,
   `GH_PROMPT_DISABLED=1`, `PIP_NO_INPUT=1`, `NPM_CONFIG_YES=true`, and
   `SSH_ASKPASS_REQUIRE=never` when spawning `agy acp`.
3. **Close PTY stdin in the `BASH_ENV` bridge for non-interactive shells:**
   In [agentctl-session-env.ts](../packages/server/src/sdk/providers/agentctl-session-env.ts),
   adding `[ -t 0 ] && exec </dev/null` (guarded by `-t 0` so real pipes and
   heredocs stay intact) makes `bash -c` invocations on `agy`'s PTY receive
   immediate EOF instead of blocking on stdin. Trade-offs: disables
   `manage_task` `send_input` for `bash -c` commands and does not cover simple
   commands that `agy` execs directly without `bash`.
4. **Yep Anywhere stale-command watchdog in `AntigravityBackground`:**
   YA already tracks active `antigravity-acp-tool-call` `shell` items (`id`,
   `command`, `startedAt`) in
   [antigravity-background.ts](../packages/server/src/sdk/providers/antigravity-background.ts).
   Monitoring task output progress (e.g., `task-<step>.log` mtime/size or ACP
   activity for non-daemon, non-waiter commands) could surface a "silent /
   possibly stuck command" indicator in the UI after a threshold and
   optionally offer one-click termination or auto-nudge.

Found 2026-12-31 while investigating an Antigravity Gemini 4 Neon session
wedged for ~11 hours on a backgrounded `run_command`.
