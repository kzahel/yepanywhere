# v0 `createSession` cannot target a sibling git worktree directly

`POST /v0/servers/{serverId}/sessions` (`createSession`) requires an
already-registered `projectId` from `GET /v0/servers/{serverId}/projects`.
A freshly created sibling git worktree (for example `../yepanywhere-<slug>`
created via `pnpm worktree:open <slug>`) does not appear in `/projects` until
a session already exists there.

As a result, supervisor-launched workers start with `cwd` in the primary
checkout and must remember to `cd ../yepanywhere-<slug>` on every command.
Any slipped command or tool invocation without an explicit worktree path
reads or mutates the primary `main` checkout instead of the isolated worktree.

## Cheap direction

Allow `createSession` to accept an optional verified worktree target (for
example a `worktreePath` or `cwd` field validated via `git worktree list` to
belong to the authorized `projectId` repository and pass existing local path
policy), or expose a project-scoped worktree registration/resolution path so
the launched worker starts directly with `cwd` inside its worktree.

## Why not fixed in place

Requires a v0 contract, OpenAPI schema, authorization check, and peer-routing
decision rather than a local refactor.

Found 2026-12-24 while supervising multi-worktree Wave 1–4 housecleaning
slices through `ya-supervisor` (Plan 210).
