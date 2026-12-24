import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { clearGitRepositoryEnv } from "./lib/git-repository-env.mjs";
import { removeFixtureDirectory } from "./remove-fixture-directory.mjs";

const script = fileURLToPath(new URL("./worktree-open.mjs", import.meta.url));

function createFixture(t) {
  const root = realpathSync.native(
    mkdtempSync(join(tmpdir(), "yep-worktree-open-")),
  );
  t.after(() => removeFixtureDirectory(root));
  const repo = join(root, "demo");
  const env = clearGitRepositoryEnv({
    ...process.env,
    // Absent file: keep the user's hooks, signing and templates out.
    GIT_CONFIG_GLOBAL: join(root, "no-global-config"),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@example.invalid",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@example.invalid",
  });
  const git = (cwd, ...args) =>
    execFileSync("git", args, { cwd, env, encoding: "utf8" }).trim();
  const run = (cwd, ...args) =>
    spawnSync(process.execPath, [script, ...args], {
      cwd,
      env,
      encoding: "utf8",
    });
  const commit = (cwd, name) => {
    writeFileSync(join(cwd, name), name);
    git(cwd, "add", name);
    git(cwd, "commit", "-m", name);
  };
  mkdirSync(repo);
  git(repo, "init", "-b", "main");
  commit(repo, "first");
  return {
    repo,
    git,
    run,
    commit,
    worktree: (slug) => join(root, `demo-${slug}`),
    branches: () =>
      git(repo, "branch", "--list", "work/*", "--format=%(refname:short)"),
  };
}

test("opens siblings of the main checkout, also from a worktree", (t) => {
  const { repo, git, run, commit, worktree } = createFixture(t);
  const first = git(repo, "rev-parse", "HEAD");
  commit(repo, "second");

  const opened = run(repo, "alpha", "--skip-install");
  assert.equal(opened.status, 0, opened.stderr);
  assert.ok(opened.stdout.includes(worktree("alpha")));
  assert.equal(
    git(worktree("alpha"), "branch", "--show-current"),
    "work/alpha",
  );
  assert.equal(
    git(worktree("alpha"), "rev-parse", "HEAD"),
    git(repo, "rev-parse", "main"),
  );

  const nested = run(
    worktree("alpha"),
    "beta",
    "--base",
    first,
    "--skip-install",
  );
  assert.equal(nested.status, 0, nested.stderr);
  assert.equal(git(worktree("beta"), "rev-parse", "HEAD"), first);

  const duplicate = run(repo, "alpha", "--skip-install");
  assert.equal(duplicate.status, 1);
  assert.match(duplicate.stderr, /already exists/);
  assert.equal(run(repo, "../escape", "--skip-install").status, 1);
});

test("removes a merged worktree and its branch", (t) => {
  const { repo, git, run, commit, worktree, branches } = createFixture(t);
  run(repo, "done", "--skip-install");
  commit(worktree("done"), "feature");
  git(repo, "merge", "--ff-only", "work/done");

  const inside = run(worktree("done"), "--remove", "done");
  assert.equal(inside.status, 1);
  assert.match(inside.stderr, /running inside/);

  const removed = run(repo, "--remove", "done");
  assert.equal(removed.status, 0, removed.stderr);
  assert.equal(existsSync(worktree("done")), false);
  assert.equal(branches(), "");

  // Someone deleted the directory by hand; Git still has it registered.
  run(repo, "gone", "--skip-install");
  rmSync(worktree("gone"), { recursive: true });
  const cleaned = run(repo, "--remove", "gone");
  assert.equal(cleaned.status, 0, cleaned.stderr);
  assert.equal(branches(), "");
});

test("keeps untracked files that the user's Git config hides", (t) => {
  const { repo, git, run, worktree } = createFixture(t);
  run(repo, "hidden", "--skip-install");
  git(repo, "config", "status.showUntrackedFiles", "no");
  const draft = join(worktree("hidden"), "draft");
  writeFileSync(draft, "draft");

  const refused = run(repo, "--remove", "hidden");
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /untracked/);
  assert.ok(existsSync(draft));
});

test("refuses a worktree that no longer has its branch checked out", (t) => {
  const { repo, git, run, worktree, branches } = createFixture(t);
  run(repo, "moved", "--skip-install");

  git(worktree("moved"), "switch", "--detach");
  const detached = run(repo, "--remove", "moved", "--force");
  assert.equal(detached.status, 1);
  assert.match(detached.stderr, /detached HEAD/);

  git(worktree("moved"), "switch", "-c", "other");
  const switched = run(repo, "--remove", "moved");
  assert.equal(switched.status, 1);
  assert.match(switched.stderr, /has other checked out/);

  assert.ok(existsSync(worktree("moved")));
  assert.equal(branches(), "work/moved");
});

test("keeps unmerged or uncommitted work unless forced", (t) => {
  const { repo, git, run, commit, worktree, branches } = createFixture(t);
  run(repo, "wip", "--skip-install");
  writeFileSync(join(worktree("wip"), "draft"), "draft");

  const dirty = run(repo, "--remove", "wip");
  assert.equal(dirty.status, 1);
  assert.match(dirty.stderr, /untracked/);

  commit(worktree("wip"), "draft");
  const tip = git(repo, "rev-parse", "work/wip");
  const unmerged = run(repo, "--remove", "wip");
  assert.equal(unmerged.status, 1);
  assert.match(unmerged.stderr, /not in main/);
  assert.ok(existsSync(join(worktree("wip"), "draft")));
  assert.equal(branches(), "work/wip");

  const forced = run(repo, "--remove", "wip", "--force");
  assert.equal(forced.status, 0, forced.stderr);
  assert.ok(forced.stdout.includes(tip));
  assert.equal(existsSync(worktree("wip")), false);
  assert.equal(branches(), "");
});
