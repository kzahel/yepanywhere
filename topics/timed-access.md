# Timed access

> Some hosts open only for a few hours, against a one-time code. The user types
> that code into the session page, never into a conversation; commands that need
> the host wait for it and then continue.

Topic: timed-access

Setup instructions for users are in the
[guide](../site/src/content/docs/timed-access.md).

## Why

An agent that meets a closed host has to notice the failure, ask for a code in
chat, wait for the answer and pass it on. One-time codes change every 30
seconds, so the code often expires on the way, and it stays in the transcript
and the provider's history. Here the browser sends it to the YA server, which
runs the configured command at once.

## Contract

- **Default-off.** With no configuration there is no header control, panel,
  socket or helper file. Settings → Timed access enables it and lists the
  accesses. The setting is shared by every browser of this server.
- **An access** is a name, a shell command that opens it, a way to tell it is
  open, a code length and a usual and maximum number of hours.
- **Open** comes from the host's own evidence: the validity dates inside an
  OpenSSH certificate, or a check command's exit status with an optional end
  date on its last output line (epoch seconds or an ISO date). YA never infers
  it from having run the opening command. An opening command that succeeds
  while the access still reads as closed is reported as a failure, and a check
  that began before the command ended never decides it.
- **Revoking** is offered when a closing command is configured. The panel asks
  for confirmation, because whatever uses the access may be cut off, then runs
  the command without a code. An access that still reads as open afterwards is
  reported as a failure. Commands that need the host later ask again.
- **Time left** is in the session header: hours and minutes, then minutes, then
  seconds, with a warning color for the last 15 minutes. An unknown end shows
  only "Open".
- **The panel** sits beside the transcript on wide pages and over its top on
  narrow ones. It opens by itself, once per question, in the session whose
  command asked; a command that names no session asks in every open session
  page. Another session's question only changes the header control. A panel
  that opened by itself closes shortly after the access opens. One the user
  closed stays closed for that question.
- **Typing is never interrupted.** The code field takes focus only when no
  other field holds text being edited.
- **The last digit sends the code.** The field is cleared at the same moment,
  whatever the outcome. One code is in flight per access; a second is refused.

## The code

It travels in the body of one authenticated request and reaches the opening
command through its environment: `YEP_ACCESS_CODE`, and the optional extra
variable an existing script expects. `YEP_ACCESS_HOURS` carries the duration.
It is never a command argument, a setting, an event, a log line or part of a
response; command output shown after a failure has it masked.

`ssh` started by the command obtains the code through `SSH_ASKPASS`, so
`ssh -fN host` is enough for a host that asks for one. The helper refuses key
passphrase, security key PIN and host key questions. It answers every other
prompt with the same code, so opening commands should limit ssh to one prompt
(`-o NumberOfPasswordPrompts=1`); a mistyped code is otherwise sent three times.

Commands run as the server account with its environment, like other configured
server commands. Configuring, reading and opening accesses are the superuser's:
limited users' requests are refused and the event is withheld from them.

## Commands that wait

`yepanywhere access wait <id>` returns 0 when the access is open and 1 when it
is still closed after `--timeout` (100 seconds by default, under common agent
tool limits). An unanswered question stays on screen for an hour after its
command gave up, so the command can be run again. "Not now" releases every
waiting command at once. While commands wait, the access is checked once a
minute, so one opened outside the panel releases them too.

`--session-only` asks nobody outside a YA-launched session, which keeps timers
and background mounts from raising questions. With it, one line of
`~/.ssh/config` makes `ssh`, `git`, `rsync` and `scp` wait by themselves,
whichever agent runs them:

```sshconfig
Match originalhost dev exec "yepanywhere access wait dev --session-only"
```

OpenSSH evaluates `Match exec` before it reads the certificate, so the same
invocation uses the new one. A failed wait leaves ssh to fail as it would have.

The opening and check commands read the same `ssh_config`. They run with
`YEP_ACCESS_COMMAND` set, which makes `access wait` return 1 at once: an access
must not wait for itself.

The command reaches the server through a socket in the YA data directory with
owner-only permissions. It can ask, and nothing else: no message on it carries
or requests a code. Where no such socket can exist (Windows, a path over the
platform limit) the panel works and the command reports the server unreachable.
It is unavailable to sandboxed sessions that cannot reach the data directory.

## Not covered

No push notification is sent for a question; it is visible in open session
pages only. YA does not store a TOTP secret and will not generate codes: that
would remove the second factor.
