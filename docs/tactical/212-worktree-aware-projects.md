# Worktree-Aware Projects

Topic: worktree-aware-projects

Status: complete — Phases 1–5 implemented (2026-12-26). The topics below own
the behavior; this plan records how it was built and where that differs from
what was first planned.

Related contracts:
- [topics/project-paths.md](../../topics/project-paths.md)
- [topics/session-identity.md](../../topics/session-identity.md)
- [topics/http-api-v0.md](../../topics/http-api-v0.md)
- [topics/source-control.md](../../topics/source-control.md#worktree-switcher)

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

1. **Git worktree core and session execution root** — done
   - Shared zero-subprocess bidirectional helper in `packages/server/src/git/worktrees.ts`
     (reused by `headSha.ts`).
   - Durable `worktreePath` on `SessionMetadata`; split native
     `session_identities.project_id` vs owning `working_project_id` in
     `SessionCreationStore.admit`; honor `worktreePath` in `sessionLaunchPlace`,
     `SessionResumeCoordinator`, web resume, and v0 resume.
   - Fix `AntigravitySessionReader.metadata()` so deleted worktree history
     stays readable.
2. **Project discovery folding and UI worktree indicator** — done
   - Persist observed `worktreePath -> ownerProjectId` links in SQLite so
     deleted worktrees never resurrect as ghost project cards.
   - Fold linked worktrees into their owning project in `ProjectScanner`,
     `ProjectDiscoveryFacts`, `RetainedSessionQuery`, `GET /api/projects/:id/sessions`,
     `getProjectActivityCounts`, and `POST /api/projects` redirect.
   - Display a subtle worktree indicator on sessions running in a linked
     worktree.
   - Implemented as
     [project paths](../../topics/project-paths.md#a-worktrees-sessions-are-listed-under-its-project)
     describes. Two choices differ from the plan above. The owner is not saved
     as `working_project_id` for a session YA did not create: it is looked up
     from the link on every read, so removing a link needs no repair. And a
     worktree's transcript folder is not merged into its owner's, because
     sessions found that way would be adopted by the owner and resume in the
     main checkout. Each folder is read as itself and the results are filed.
   - Code that starts, resumes or opens transcripts needs the folder's own
     project (`sessionWorkProjectId`, `inOwnFolder`); code that lists, counts
     or authorizes needs `filedProjectId`. A saved `workingProjectId` is never a
     looked-up owner.
   - Anything that asks whether two rows are one session compares
     `folderProjectId`; the filed project cannot tell two worktrees apart.
3. **Session-scoped worktree file links and viewers** — done
   - Route transcript linkification, `/api/projects/:projectId/files`,
     `/api/local-file`, `session-path-scope.ts`, and inline diff badges through
     the session's verified worktree root (with `projectRoot` containment for
     limited users).
   - Implemented as
     [project paths](../../topics/project-paths.md#files-opened-from-a-worktrees-session)
     describes. A file request names the worktree folder's own project id
     instead of adding a worktree parameter, so an older server answers 404
     rather than main's file. `findFileProject` accepts a worktree no scan has
     seen after checking it for that request.
   - The gap about these file links is closed.
4. **HTTP API v0 `createSession` worktree target** — done
   - Add verified optional `worktreePath` to `createSession`, expose optional
     `worktreePath` on `ApiSession`, wire v0 `resumeSession` and peer/limited-user
     authorization, and update `/v0/schema`, `/v0/help`, `topics/http-api-v0.md`,
     and `ya-supervisor`.
   - A launch keeps its worktree only when it passes `worktreePath` in
     `SessionLaunchOptions`, equal to its `projectPath`. The store checks only
     that equality: callers must pass `isLinkedWorktreeOf` first and send the
     physical path, since Codex rows match a binding only by exact folder.
   - Implemented as
     [HTTP API v0](../../topics/http-api-v0.md#run-in-a-git-worktree) describes.
     A fork or handoff of a session created this way starts in the project's
     folder; `/clear` stays in the worktree. Schedules do not take the field.
   - The gap about this field is closed.
5. **Source Control worktree switcher** — done
   - Add a worktree selector beside the branch bar in `GitStatusPage` (shown
     when a project has linked worktrees, pre-selected when jumping from a
     worktree session) and pass the verified worktree coordinate through
     Source Control git status/diff/working-tree routes and live watchers.
   - `ProjectWorktreeLinks.worktreesOf` includes deleted worktrees and only
     folders that hold sessions or were added; use `listLinkedWorktrees` for
     what a repository has now.
   - Implemented as
     [Source Control](../../topics/source-control.md#worktree-switcher)
     describes. Phase 3's rule carries over: every Git route and live
     subscription takes the worktree folder's own project id, and only the page
     address has a `worktree` parameter. The list of worktrees is shared
     between readers for a few seconds and filtered by grants per request.
