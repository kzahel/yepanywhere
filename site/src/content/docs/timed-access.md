---
title: Hosts that need a one-time code
description: Enter the code for a time-limited SSH host in the session page, see the time left, and let waiting commands continue.
---

Some hosts ask for a one-time code from an authenticator app, and then stay
open for a few hours. **Timed access** asks for that code in the session page
as soon as an agent's command needs the host. The command waits, and continues
once you have typed the code. The agent never sees it.

It is off by default, and nothing is required on the remote host beyond what it
already has. The examples call the host `my-server`; use your own name from
`~/.ssh/config`. All commands and files are on the machine that runs Yep
Anywhere.

## Which setup is yours?

| How the host works | Use |
| --- | --- |
| It asks for a code at every connection (Google Authenticator and similar) | [A shared connection](#a-shared-connection) |
| A code gives you an SSH certificate that expires | [A certificate](#a-certificate) |
| Your own script, a VPN, a cloud login | [Your own commands](#your-own-commands) |

## A shared connection

OpenSSH can open one connection with the code and let every later `ssh`, `git`
or `rsync` use it. Yep Anywhere opens it; it stays for the hours you choose.

1. Share connections to this host, in `~/.ssh/config`:

   ```sshconfig
   Host my-server
     HostName server.example.com
     User me
     ControlMaster auto
     ControlPath ~/.ssh/cm-%C
   ```

2. Connect once in a terminal with `ssh my-server`, to accept the host key and
   confirm that your key and code work. Then run `ssh -O exit my-server`.

3. Save this as `~/.local/bin/open-access` and run
   `chmod +x ~/.local/bin/open-access`:

   ```sh
   #!/bin/sh
   # Usage: open-access <host>
   host=$1
   # Renewing starts a new connection; commands already running keep the old one.
   ssh -O stop "$host" 2>/dev/null
   seconds=$((YEP_ACCESS_HOURS * 3600))
   ssh -f -o NumberOfPasswordPrompts=1 "$host" "sleep $seconds" || exit 1
   echo $(($(date +%s) + seconds)) >"$HOME/.ssh/$host.until"
   ```

   `NumberOfPasswordPrompts=1` matters: without it, ssh sends a mistyped code
   three times, which can use up the attempts the host allows.

4. In **Settings → Timed access**, turn it on and add an access:

   | Field | Value |
   | --- | --- |
   | Name in commands | `my-server` |
   | Command that opens it | `~/.local/bin/open-access my-server` |
   | Command that revokes it | `ssh -O exit my-server` |
   | How to tell it is open | Check command |
   | Check command | `ssh -O check my-server && cat ~/.ssh/my-server.until` |

5. [Make ssh ask by itself](#make-ssh-ask-by-itself).

If you do not need the time left, skip the script: open with
`ssh -fN -o NumberOfPasswordPrompts=1 my-server` and check with
`ssh -O check my-server`. The access then shows as open until the connection
ends, whatever duration you choose.

## A certificate

Use this when a command of yours already exchanges a code for an OpenSSH
certificate. Enter that command, choose **SSH certificate dates**, and give the
certificate file, such as `~/.ssh/id_ed25519-cert.pub`. Yep Anywhere reads the
end date from the file, so there is nothing else to configure.

To be able to revoke it, set the revoking command to remove the file, for
example `rm ~/.ssh/id_ed25519-cert.pub`. This machine can then open no new
connection. Connections already open continue, and a copy of the certificate
elsewhere stays valid until its end date, unless your command handles those too.

If the command asks for the code through ssh, it receives it by itself.
Otherwise it reads the variables below.

## Your own commands

The opening command can be any shell command. It receives:

- `YEP_ACCESS_CODE`, the code. If your script expects another variable, name
  it in **Also pass the code as**.
- `YEP_ACCESS_HOURS`, the duration you chose.

It must finish within two minutes and exit with 0 on success. When it fails,
the end of its output is shown in the panel with the code masked.

The revoking command is optional and receives no code. It must leave the access
closed: the check command has the last word.

The check command exits with 0 while the access is open. It can print the end
date on its last line, as seconds since 1970 or a date like
`2030-01-31T18:00:00Z`. It runs often and has ten seconds, so keep it light and
never let it ask for a code.

## Make ssh ask by itself

Add the line shown under your access in Settings to `~/.ssh/config`. The name
after `originalhost` is the one you type after `ssh`; the name after `wait` is
the access's **Name in commands**:

```sshconfig
Match originalhost my-server exec "yepanywhere access wait my-server --session-only"
```

Any agent's `ssh my-server` now opens the panel and waits up to 100 seconds.
If you answer later, the agent can run its command again. With
`--session-only`, your own terminals and scheduled jobs never ask.

A command that does not use ssh can wait the same way:

```sh
yepanywhere access wait my-server && ./deploy.sh
```

## Try it

Open a session and select the access in its header. Type a code: the header
shows the time left. Then close the access and ask the agent to run
`ssh my-server hostname`. The panel opens by itself.

## Revoke it early

Select the access in the session header and choose **Revoke access**. Commands
using it may be cut off. The button appears once **Command that revokes it** is
set. If an agent needs the host again, the panel asks for a new code; **Not
now** refuses.

## If something does not work

- **The panel never opens by itself.** Run `yepanywhere access wait my-server`
  in the agent's shell; it says what is wrong. If the command is not found,
  write its full path in `~/.ssh/config`.
- **"The command succeeded, but the access still reads as closed."**
  Run the check command in a terminal. It must exit with 0.
- **The right code is refused.** Most hosts accept a code once, so wait for the
  next one. Check the clocks of the host and of your phone too.
- **The host asks for a password and a code.** Every question from ssh gets the
  code, except key passphrases, security key PINs and host key confirmations.
  Use an SSH key instead of the password.
- **The key has a passphrase.** Load it in an ssh-agent the server can reach.
- **The access closes when Yep Anywhere restarts.** A service manager can stop
  the shared connection together with the server. Enter a new code.
- **Windows.** The panel works, but commands cannot wait.

## What happens to the code

It goes from your browser to your Yep Anywhere server, which passes it to the
opening command. It is not saved, logged, or given to the agent. Yep Anywhere
does not store your authenticator secret and cannot create codes itself.

An open access is open to every program of that account, including all its
agents, until it ends. Only the owner can configure, see and open accesses;
[limited users](/docs/limited-users) cannot.
