#!/usr/bin/env node

import { spawnSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
} from "node:path";
import { parseArgs } from "node:util";
import { clearGitRepositoryEnv } from "./lib/git-repository-env.mjs";

const USAGE = `Usage:
  pnpm worktree:open <slug> [--base <ref>] [--skip-install]
  pnpm worktree:open --remove <slug> [--base <ref>] [--force]

Creates ../<repo-name>-<slug> on branch work/<slug> from <ref> (default: main),
installs dependencies and builds @yep-anywhere/shared. --remove deletes the
worktree and branch once work/<slug> is merged into <ref>; --force also discards
unmerged commits and uncommitted files.`;

const env = clearGitRepositoryEnv({ ...process.env });

class CommandError extends Error {}

function git(cwd, args) {
  const result = spawnSync("git", args, { cwd, env, encoding: "utf8" });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new CommandError(
      result.stderr.trim() || `git ${args.join(" ")} failed`,
    );
  }
  return result.stdout.trim();
}

function listWorktrees(cwd) {
  return git(cwd, ["worktree", "list", "--porcelain"])
    .split(/\r?\n\r?\n/)
    .map((entry) => ({
      path: /^worktree (.+)$/m.exec(entry)?.[1],
      branch: /^branch refs\/heads\/(.+)$/m.exec(entry)?.[1],
    }));
}

/** Resolve names against the main checkout, also when run from a worktree. */
function describeTarget(slug) {
  if (!/^[A-Za-z0-9]+(?:[._-][A-Za-z0-9]+)*$/.test(slug)) {
    throw new CommandError(
      `Invalid slug "${slug}": use letters and digits separated by "-", "_" or "."`,
    );
  }
  const worktrees = listWorktrees(process.cwd());
  // Git always lists the main worktree first.
  const main = resolve(worktrees[0].path);
  return {
    main,
    worktrees,
    branch: `work/${slug}`,
    path: join(dirname(main), `${basename(main)}-${slug}`),
  };
}

function open(slug, { base, skipInstall }) {
  const { main, branch, path } = describeTarget(slug);
  // --no-track: with --base origin/main, a bare push or pull must not use main.
  git(main, ["worktree", "add", "--no-track", "-b", branch, path, base]);

  if (!skipInstall) {
    const steps = [
      "pnpm install --frozen-lockfile --prefer-offline",
      "pnpm --filter @yep-anywhere/shared build",
    ];
    for (const [index, step] of steps.entries()) {
      console.log(`[worktree] $ ${step}`);
      // One constant string: Windows needs a shell to run the pnpm shim.
      const { status } = spawnSync(step, {
        cwd: path,
        env,
        shell: true,
        stdio: "inherit",
      });
      if (status !== 0) {
        throw new CommandError(
          `"${step}" failed. The worktree was kept; finish with:\n  cd "${path}"\n  ${steps.slice(index).join("\n  ")}`,
        );
      }
    }
  }

  console.log(`
Worktree ready${skipInstall ? " (dependencies not installed)" : ""}
  path:   ${path}
  branch: ${branch} (from ${base})

Server tests, without touching your real home directory:
  cd "${join(path, "packages", "server")}"
  node ../../scripts/run-with-safe-home.js --temporary-home vitest run <test file>

Remove it once merged:
  pnpm worktree:open --remove ${slug}`);
}

function isAncestor(cwd, commit, base) {
  const { status, stderr } = spawnSync(
    "git",
    ["merge-base", "--is-ancestor", commit, base],
    { cwd, env, encoding: "utf8" },
  );
  if (status === 0) return true;
  if (status === 1) return false;
  throw new CommandError(stderr.trim() || "git merge-base failed");
}

function isInside(path, directory) {
  const route = relative(
    realpathSync.native(directory),
    realpathSync.native(path),
  );
  // Absolute when the two are on different Windows drives.
  return !isAbsolute(route) && !/^\.\.(?:[\\/]|$)/.test(route);
}

function remove(slug, { base, force }) {
  const { main, worktrees, branch, path } = describeTarget(slug);
  const commit = git(main, ["rev-parse", "--verify", `refs/heads/${branch}`]);
  // Look it up by branch, so a checkout that switched to other work is safe.
  const worktree = worktrees.find((entry) => entry.branch === branch);

  // Deleting only the branch would strand this directory, and a detached HEAD
  // (including a rebase in progress) may hold commits no branch has.
  const occupant = worktrees.find((entry) => resolve(entry.path) === path);
  if (!worktree && occupant && existsSync(path)) {
    throw new CommandError(
      `${path} has ${occupant.branch ?? "a detached HEAD"} checked out, not ${branch}. Run "git switch ${branch}" there first, or remove that worktree yourself.`,
    );
  }

  if (!force && !isAncestor(main, commit, base)) {
    throw new CommandError(
      `${branch} has commits that are not in ${base}. Merge it first, or use --force to discard them.`,
    );
  }
  if (worktree) {
    if (existsSync(worktree.path) && isInside(process.cwd(), worktree.path)) {
      throw new CommandError(
        `This command is running inside ${worktree.path}. Run it from another checkout, such as ${main}.`,
      );
    }
    git(main, [
      // Git's own check skips untracked files when the user's config hides them.
      "-c",
      "status.showUntrackedFiles=normal",
      "worktree",
      "remove",
      ...(force ? ["--force"] : []),
      worktree.path,
    ]);
    console.log(`Removed worktree ${worktree.path}`);
  }
  // -d would compare with the current HEAD or an upstream instead of <base>.
  git(main, ["branch", "-D", branch]);
  console.log(`Deleted branch ${branch} (was ${commit})`);
}

function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      base: { type: "string", default: "main" },
      force: { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
      remove: { type: "string" },
      "skip-install": { type: "boolean", default: false },
    },
  });
  if (values.help) {
    console.log(USAGE);
    return;
  }
  if (values.remove !== undefined) {
    if (positionals.length > 0 || values["skip-install"]) {
      throw new CommandError(USAGE);
    }
    remove(values.remove, values);
    return;
  }
  if (positionals.length !== 1 || values.force) throw new CommandError(USAGE);
  open(positionals[0], {
    base: values.base,
    skipInstall: values["skip-install"],
  });
}

try {
  main();
} catch (error) {
  const expected =
    error instanceof CommandError ||
    error.code?.startsWith("ERR_PARSE_ARGS_") === true;
  console.error(expected ? error.message : error);
  process.exitCode = 1;
}
