# Source Control mixes two roots when a project is a subfolder of a repository

`POST /git/diff` reads a file and its `HEAD` or index version from the project's
directory. The views around it do not agree on where a path starts:

- `git status` in `packages/server/src/routes/git-status.ts` lists changes in
  the rest of the repository as `../name`. Opening one answers 400. Line counts
  come from `git diff --numstat`, whose paths start at the repository's top
  level, so they are missing for the project's own files.
- `showAt` in `git-file-projections.ts`, `git-projection-diff.ts` and
  `git-browse.ts`, and `objectSpec` in
  `packages/server/src/review/ReviewCaptureService.ts`, read `<revision>:<path>`
  from the top level. In a projection the old side can then come from a
  different file than the worktree side.

The second also lets a limited user with a grant on the subfolder read committed
files elsewhere in the repository. Commit browsing shows whole-repository
commits by design, so what such a grant should cover is a product decision, and
this was not changed with the working-tree diff. If the answer is the subfolder
only, pass `-- .` to `status`, `--relative` to `diff`, `log` and `diff-tree`,
and read blobs as `<revision>:./<path>`.

Found 2026-12-23 while scoping working-tree diffs to the project.
