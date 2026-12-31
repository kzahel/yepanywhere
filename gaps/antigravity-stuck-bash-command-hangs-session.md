# An Antigravity `run_command` that never ends holds its session

Antigravity (`agy`) sessions stall in shell commands that never finish,
especially with Gemini 4 Neon. The session stays held until someone kills the
process or stops the session. Claude Code and Codex hit this far less often.
YA now prevents one common cause and shows the rest; the causes that remain are
in `agy`.

## What is still wrong, in `agy`

1. **No default wake.** `agy` sends a command to the background after
   `WaitMsBeforeAsync` with no upper limit and, unless the model asks, no
   `NotificationTimeoutSeconds`. A looping or wedged command then never wakes
   the agent.
2. **Terminal stdin never ends.** Every command gets a PTY on stdin so that
   `manage_task` can send it input. Whatever reads it waits forever, where
   Claude Code's commands get end of file at once. Verified through YA on
   2026-12-31 with 1.6.7: a bare `cat` and `read x` both blocked until killed,
   and so did `ssh` at its host-key question. `SSH_ASKPASS_REQUIRE=never` stops
   only the askpass program; ssh still asks on the terminal. Pipes and heredocs
   work normally.

## What YA does about it

Contracts: [provider waits and background work](../topics/provider-wait-and-background-work.md#contracts).

- **Non-interactive defaults** in the environment of `agy acp`
  ([noninteractive-env.ts](../packages/server/src/sdk/providers/noninteractive-env.ts)).
  In a real session `git ls-remote` of a missing GitHub repository failed in
  210 ms with "terminal prompts disabled"; with `GIT_TERMINAL_PROMPT` unset, the
  same command waited at "Username for" until killed. A bare `npx` of a missing
  package likewise fails instead of waiting at "Ok to proceed?".
- **A warning for silent commands.** After ten minutes without output, Inbox
  and the session page say how long the command has been silent, and the
  session page also says whether the agent asked for a wake. `agy` 1.6.2 and
  1.6.7 report nothing over ACP while a command runs, even one that prints, so
  YA reads the output time from the task's log
  ([evidence](../topics/provider-wait-and-background-work.evidence.md#2026-12-31--antigravity-commands)).
  Identical commands running at the same time get no warning, because their logs
  cannot be told apart.

## Rejected

- **Releasing the session after a silent period.** `t3code` does this
  (`postSettleCommandHold`). The session then looks idle, which would deliver
  patient input in the middle of the command and let YA reap the process that
  owns a legitimate ten-hour job. YA keeps the session retained and warns.
- **An `agy` `PreToolUse` hook (`hooks.json`)** that overwrites `run_command`
  with a default `NotificationTimeoutSeconds`. `agy` adds a notice about the
  overwrite to every command's result, which costs context on each call, and
  the hook would be a user configuration file that YA has to install.

- **`NPM_CONFIG_YES=true`.** It also ends the npx prompt, but by installing and
  running the package unasked.

## Ideas left

- Closing a terminal stdin from the `BASH_ENV` bridge
  ([agentctl-session-env.ts](../packages/server/src/sdk/providers/agentctl-session-env.ts))
  with `[ -t 0 ] && exec </dev/null`. It would break `manage_task` input for
  `bash -c` commands and miss commands that `agy` runs without bash.
- `GIT_SSH_COMMAND="ssh -oBatchMode=yes"` would make git over ssh fail instead
  of asking. It overrides the user's `core.sshCommand`, so it is not a safe
  default as it stands.
- `npm init` without `-y` still asks its questions with `NPM_CONFIG_YES=false`.
- A one-click stop for a single command.

## Concrete incident

2026-12-30/31, Gemini 4 Neon, `agy` 1.6.2 (`d07756d2` / YA `2d4ea194`):
`task-7160` ran `while pgrep -f "<script-name>" >/dev/null 2>&1; do sleep 5;
done`, which matched its own `bash -c` command line. Without
`NotificationTimeoutSeconds` it ran for 10 h 53 min with an empty log. Killing
the bash process group returned the session to `idle` at once. The defaults
above would not have prevented this; the warning would have shown it after ten
minutes.

Found 2026-12-31 while investigating an Antigravity Gemini 4 Neon session
wedged for ~11 hours on a backgrounded `run_command`.
