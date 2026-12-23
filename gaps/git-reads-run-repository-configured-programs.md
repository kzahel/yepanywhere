# Some Git reads still run programs named by the repository's configuration

`buildGitProcessArgs` in `packages/server/src/git/gitExec.ts` turns off
repository hooks and `core.fsmonitor`, and diff views pass `--no-ext-diff
--no-textconv`. Git 2.53.0 still runs these from a project's `.git/config`,
outside the sandbox of the session that may have written it:

- `filter.<driver>.clean` (or `.process`), when `git diff` or `git status`
  compares a modified worktree file whose attributes name the driver. Git has
  no switch for this. Overriding every configured driver to an empty command
  would also break Git LFS diffs.
- `gpg.program`, when `log.showSignature=true` and YA runs `git log`. Passing
  `-c log.showSignature=false` stops it.
- Remote commands and credential helpers (`core.sshCommand`,
  `credential.helper`, `remote.<name>.uploadpack` and similar), on the owner's
  own fetch, pull and push. Limited users cannot start those.

Not fixed here: the slice hardened a stated set of switches, and filters need a
decision. A complete fix would stop trusting repository config, for example by
running these reads inside a sandbox, or by keeping `.git/config` and
`.git/hooks` read-only to sandboxed sessions.

Found 2026-12-23 while confining Git routes for limited users.
