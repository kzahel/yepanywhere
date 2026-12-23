# Some Git commands still run programs a sandboxed session can choose

`buildGitProcessArgs` in `packages/server/src/git/gitExec.ts` turns off
repository hooks, `core.fsmonitor` and commit signature verification
(`log.showSignature`, which would run `gpg.program`), and diff views pass
`--no-ext-diff --no-textconv`. Git 2.53.0 still runs these from a project's
`.git`, outside the sandbox of the session that may have written it:

- `filter.<driver>.clean` (or `.process`), when `git diff` or `git status`
  compares a modified worktree file whose attributes name the driver. Any
  principal who may view the project triggers this. Git has no switch for it,
  and overriding every configured driver with an empty command would break Git
  LFS diffs.
- Repository hooks, on the superuser's own Pull and Push. They are allowed there
  on purpose, for pre-push checks and Git LFS, so a hook a sandboxed session
  wrote runs with the server account's access when the superuser presses either.
- Remote commands and credential helpers (`core.sshCommand`,
  `credential.helper`, `remote.<name>.uploadpack` and similar), on the
  superuser's fetch, pull and push. Limited users cannot start those.

Not fixed here: Git cannot switch filters off, and the rest are what the
superuser's operations need. A complete fix keeps `.git/config` and `.git/hooks`
read-only to sandboxed sessions, or runs these commands inside a sandbox. Either
changes the sandbox, which was out of scope.

Found 2026-12-23 while confining Git routes for limited users.
