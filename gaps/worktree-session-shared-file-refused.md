# A limited user is refused a project file through a worktree's session

`packages/server/test/auth/project-creation-app.test.ts` ("reads through a
worktree's session only the folders the user may use", line 369) gets
`{"error":"File not found"}` for `shared.txt` in the main project, where the
user has a grant, when it asks through a session that ran in the worktree. The
refusal is on the safe side: the worktree's own `secret.txt` stays refused.

It failed on CI for `fc5f5d491` and `af818e59c`, and on graehl's Linux host
both in the full suite and with only two files run. Whether the route or the
test's setup is at fault has not been looked into. Start from
`packages/server/src/routes/session-local-files.ts` and the change that added
the case.

`test/projects/project-discovery-facts.test.ts` ("a codex append in a worktree
updates and announces the main project without discovery", and on `af818e59c`
the claude case too) fails on the same CI runs, but passed locally when run
with the file above.

Found 2026-12-27 in the checks after a publish of unrelated changes.
Contributing-model: opus-5.6
