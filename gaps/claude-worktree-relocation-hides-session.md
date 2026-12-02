# Claude worktree moves hide the session and break its resume

Claude Code keeps a session's transcript in the project folder named after its
working directory (`~/.claude/projects/<cwd with / and . as ->/<id>.jsonl`).
When a session enters a worktree (the `EnterWorktree` tool or `-w`), Claude
renames the file into the worktree's folder. Leaving the worktree renames it
back. After each move Claude appends a `relocated` record naming the new
directory. It repeats that record in its per-turn metadata block, so most
`relocated` lines are not moves. Claude keeps no second copy.

YA binds each Claude session to the folder it first observed and never changes
that binding ([session identity](../topics/session-identity.md): "a binding is
never changed or removed"). `projectCatalogIdentityResult`
(`packages/server/src/sessions/catalog-identity.ts`) treats the moved file as a
second claim on the session ID and withholds it.

- **Visibility:** while the session works in a worktree, it disappears from
  the Inbox and All Sessions. The catalogue reports
  `CATALOG_IDENTITY_CONFLICT_MESSAGE`, so the Inbox shows "Some Inbox entries
  may be missing or out of date". The conflict is not logged, and the banner
  names no session. Leaving the worktree restores the row.
- **Resume:** YA starts Claude in the session's working directory. Without
  `CLAUDE_CONFIG_DIR`, the default install, `nativeSourceEnvironment`
  (`packages/server/src/sdk/providers/claude.ts`) refuses unless that
  directory's folder is the bound folder: "Claude native source cannot be
  addressed by the native project selector or cwd". With `CLAUDE_CONFIG_DIR`,
  YA sets `CLAUDE_CODE_PROJECT_DIR_NAME` and the resume proceeds. Claude
  honours that selector only with `CLAUDE_CONFIG_DIR`, and setting the variable
  can change which account Claude uses.
- **Manual repair makes it permanent.** Rebinding to the worktree folder
  restores the row but triggers the resume refusal. A resume with the worktree
  as working project then succeeds and records that project
  (`session_metadata.working_project_id`). Once Claude leaves the worktree and
  deletes it, the row is withheld again and resume answers 409 "This session's
  folder no longer exists". No refresh or restart recovers it.

## Observed Claude Code behaviour (2.1.332)

`node scripts/probe-claude-worktree-relocation.mjs --real-claude` runs the
bundled CLI with Haiku in scratch repositories and removes their folders:

1. Resuming by ID from the main checkout while the file is in the worktree's
   folder finds that file, re-enters the worktree and appends there.
2. If the worktree was deleted outside Claude, resume from the main checkout
   prints "the worktree … no longer exists; continuing in the current
   directory", clears `worktree-state` and keeps appending to the file in the
   **worktree's folder**. Folder and working directory then differ
   permanently. The last `relocated` record still names the folder's directory.
3. If a stale copy with the same ID is in the folder of the directory Claude
   starts in, Claude silently resumes that copy. It searches other folders only
   when that folder has none. This is the hazard YA's addressing check guards.

Claude locks the worktree with its pid (`git worktree list` shows `locked`), so
a plain `git worktree remove --force` is refused. Claude can still remove it.

## Reproduction

`node scripts/probe-claude-worktree-relocation.mjs [--store home|config-dir]`
starts an isolated source server on synthetic transcripts. It renames the file
the way Claude does and prints, after each step, the file location, the
binding, the working project, the listing and the banner. It then resumes the
session. `--store home` (the default) omits `CLAUDE_CONFIG_DIR` and reproduces
both resume failures. `config-dir` shows the selector path accepting step 4.

## Proposed direction

1. **Follow a verified Claude relocation.** Rebind the native folder of an
   existing Claude binding, keeping the public ID and saved project, when:
   - the bound file is gone and exactly one same-ID transcript exists in the
     same Claude store;
   - its latest `relocated` record names the directory whose folder now holds
     it;
   - that directory is the saved project or a worktree whose `worktree-state`
     `originalCwd` is the saved project.

   Keep the conflict for duplicates, unrelated projects and unverified moves.
   This changes the never-rebind contract in
   [session identity](../topics/session-identity.md).
2. **Resume where Claude can find the bound file unambiguously.** Replace the
   folder-equals-cwd test with: no other same-ID transcript exists in the
   folder of the launch directory or anywhere else in the store. Under that
   rule Claude's ID search reaches the bound file (observations 1 and 2).
   When the recorded working directory no longer exists, launch from the saved
   project instead of answering 409; Claude clears its worktree binding itself.
3. **Name withheld sessions.** Log each withheld conflict once, with the
   session ID and the bound and observed folders. Expose the affected sessions
   so the banner can name them and link to them.

Qualify with the probe in both store modes and a real-Claude resume after
enter, after exit, and after deletion. Retain a server integration test over
the retained catalogue and resume admission rather than mocked projection
tests.
The disk-exhaustion investigation on the same date found the same withheld
session; it was this move, not storage damage.

Found 2026-12-02 while diagnosing a persistent Inbox warning after disk
exhaustion.
