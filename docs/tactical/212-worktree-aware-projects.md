# Worktree-Aware Projects

Topic: worktree-aware-projects

Status: active — Phase 1 implemented (2026-12-26); Phases 2–5 open.

Related contracts and gaps:
- [topics/project-paths.md](../../topics/project-paths.md)
- [topics/session-identity.md](../../topics/session-identity.md)
- [topics/http-api-v0.md](../../topics/http-api-v0.md)
- [gaps/session-worktree-file-links.md](../../gaps/session-worktree-file-links.md)
- [gaps/v0-create-session-worktree-target.md](../../gaps/v0-create-session-worktree-target.md)

## Goal

Make a Yep Anywhere project aware of its linked Git worktrees across
discovery, session execution/resume, file viewers, HTTP API v0, and Source
Control without spawning `git` per project during catalog scans and without
cluttering the sidebar with ephemeral worktree cards.

## Architectural Model

1. **Separate owning project from execution folder:**
   - `session_identities.project_id` keeps the provider's native transcript
     folder (`encodeProjectId(worktreePath)`), matching how Claude, Codex,
     Antigravity, Pi, and Grok store transcripts on disk.
   - `session_metadata.working_project_id` records the owning YA project
     (`encodeProjectId(mainRepoPath)`), which drives sidebar grouping, inbox,
     queues, access checks, and v0 `projectId`.
   - `session_metadata.worktreePath` records the session's execution root so
     resumes, file links, viewers, and v0 know the real working tree even for
     providers that are not folder-bound (`claude`, `codex`) and even after a
     worktree is removed.
2. **Bidirectional zero-subprocess Git worktree verification:**
   - Pure filesystem `.git` / `gitdir:` / `commondir` inspection with a
     mandatory back-pointer check (`<commonDir>/worktrees/<name>/gitdir`
     points back to `<worktree>/.git`), non-bare main-checkout check, and
     submodule exclusion (`gitDir === commonDir`).
   - Prevents forged `.git` files from widening limited-user or peer access,
     keeps bare-repo worktrees independent, and preserves subfolder projects.
3. **Locked-in product decisions:**
   - **Add Project redirect:** Adding a linked worktree of a non-bare repo via
     `POST /api/projects` folds/redirects to the owning main project (like
     symlinks in `topics/project-paths.md`).
   - **Deleted worktrees:** History stays readable across all providers
     (including Antigravity). Resuming a stopped session whose worktree was
     removed refuses cleanly with `project-folder-missing` naming the missing
     worktree path rather than silently mutating `main`.
   - **v0 ergonomics:** `POST /v0/servers/{serverId}/sessions` adds one
     optional verified `worktreePath` field; `ApiSession` exposes optional
     `worktreePath`; v0 `resumeSession` resumes in `worktreePath`.

## Phases

1. **Git worktree core and session execution root**
   - Shared zero-subprocess bidirectional helper in `packages/server/src/git/worktrees.ts`
     (reused by `headSha.ts`).
   - Durable `worktreePath` on `SessionMetadata`; split native
     `session_identities.project_id` vs owning `working_project_id` in
     `SessionCreationStore.admit`; honor `worktreePath` in `sessionLaunchPlace`,
     `SessionResumeCoordinator`, web resume, and v0 resume.
   - Fix `AntigravitySessionReader.metadata()` so deleted worktree history
     stays readable.
2. **Project discovery folding and UI worktree indicator**
   - Persist observed `worktreePath -> ownerProjectId` links in SQLite so
     deleted worktrees never resurrect as ghost project cards.
   - Fold linked worktrees into their owning project in `ProjectScanner`,
     `ProjectDiscoveryFacts`, `RetainedSessionQuery`, `GET /api/projects/:id/sessions`,
     `getProjectActivityCounts`, and `POST /api/projects` redirect.
   - Display a subtle worktree indicator on sessions running in a linked
     worktree.
3. **Session-scoped worktree file links and viewers**
   - Route transcript linkification, `/api/projects/:projectId/files`,
     `/api/local-file`, `session-path-scope.ts`, and inline diff badges through
     the session's verified worktree root (with `projectRoot` containment for
     limited users).
   - Close `gaps/session-worktree-file-links.md`.
4. **HTTP API v0 `createSession` worktree target**
   - Add verified optional `worktreePath` to `createSession`, expose optional
     `worktreePath` on `ApiSession`, wire v0 `resumeSession` and peer/limited-user
     authorization, and update `/v0/schema`, `/v0/help`, `topics/http-api-v0.md`,
     and `ya-supervisor`.
   - A launch keeps its worktree only when it passes `worktreePath` in
     `SessionLaunchOptions`, equal to its `projectPath`. The store checks only
     that equality: callers must pass `isLinkedWorktreeOf` first and send the
     physical path, since Codex rows match a binding only by exact folder.
   - Decide successors before exposing the field. Fork, clone, restart and
     stale handoff take their folder from the owning project
     (`sandboxWorkingProjectPath`), so they leave the worktree; `/clear` stays.
   - Decide sandboxed worktree sessions: `sandboxProjectPath` decides where
     they run, and their identity stays on the owning project.
   - Close `gaps/v0-create-session-worktree-target.md`.
5. **Source Control worktree switcher**
   - Add a worktree selector beside the branch bar in `GitStatusPage` (shown
     when a project has linked worktrees, pre-selected when jumping from a
     worktree session) and pass the verified worktree coordinate through
     Source Control git status/diff/working-tree routes and live watchers.
