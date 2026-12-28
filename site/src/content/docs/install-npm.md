---
title: Install from npm
description: Install Yep Anywhere from npm or source on macOS, Windows, or Linux and launch the local dashboard.
---

The npm installation is the established path for terminals, Linux machines,
remote servers, and setups that need environment-level configuration.

## Requirements

- Node.js `^22.16 || ^23.11 || >=24.10` (a maintained LTS is recommended).
- npm, or a source checkout with pnpm.
- Claude Code, Codex CLI, or another configured provider.

## Global npm install

```bash
npm i -g yepanywhere
yepanywhere
```

Open `http://localhost:3400` in a browser. Yep Anywhere detects installed
Claude Code and Codex applications and reads all of their existing session
history.

## Install from source

Use a source checkout when contributing, maintaining a fork, customizing the
code, or deliberately following unreleased work:

```bash
git clone https://github.com/kzahel/yepanywhere.git
cd yepanywhere
pnpm install
pnpm build
pnpm start
```

For local development with live client/server rebuilds, use `pnpm dev` instead
of the production build/start pair.

## Ports and profiles

The main server defaults to port `3400`. Related maintenance and development
ports are derived from the same `PORT` value:

```bash
PORT=4000 YEP_PROFILE=dev yepanywhere
```

A profile stores state in a separate data directory. Use profiles when a
development instance must not share settings and uploads with the normal
installation.

The default data directory is `~/.yep-anywhere/` on macOS and Linux and
`%USERPROFILE%\.yep-anywhere\` on Windows. Set `YEP_DATA_DIR` to use an
explicit location. `YEP_PROFILE=dev` uses the suffixed directory
`.yep-anywhere-dev` under the same user home directory.

### Keep the data directory on local disk

Yep Anywhere keeps a SQLite database in its data directory, and SQLite takes a
file lock per transaction. On local disk that lock is fast, whereas on a
network home directory (NFS, SMB, or any mounted share) every lock is a network
round trip and can stall the server. At startup Yep Anywhere checks the
filesystem and leaves the database closed on a network share rather than
stalling (which disables issue associations and learned speech vocabulary until
moved). Point `YEP_DATA_DIR` at local disk:

```bash
YEP_DATA_DIR=/scratch/$USER/.yep-anywhere yepanywhere
```

## Provider setup

Authenticate providers using their official CLI. Yep Anywhere does not collect
provider credentials or intercept OAuth tokens. Provider-specific API keys and
experimental integrations may require explicit environment or Settings values;
see [Providers](/docs/providers).
