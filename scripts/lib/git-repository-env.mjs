/**
 * Variables that choose which repository Git works on. They win over the
 * current directory and `git -C <dir>`, so a test fixture that inherits them
 * writes to that repository instead of its own temporary one. Git sets GIT_DIR
 * itself for hooks run from a linked worktree.
 *
 * GIT_CONFIG_PARAMETERS carries the `-c` options of the Git command that ran a
 * hook. They were meant for that command only: `-c remote.origin.pushurl=<url>`
 * would redirect the push of a fixture that names its own remote `origin`.
 *
 * This is `git rev-parse --local-env-vars` plus GIT_NAMESPACE. It leaves out
 * GIT_CONFIG_COUNT with its KEY/VALUE pairs, which people and CI set on purpose
 * (safe.directory, credentials).
 */
const GIT_REPOSITORY_ENV_VARS = new Set([
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_COMMON_DIR",
  "GIT_CONFIG",
  "GIT_CONFIG_PARAMETERS",
  "GIT_DIR",
  "GIT_GRAFT_FILE",
  "GIT_IMPLICIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_NAMESPACE",
  "GIT_NO_REPLACE_OBJECTS",
  "GIT_OBJECT_DIRECTORY",
  "GIT_PREFIX",
  "GIT_REPLACE_REF_BASE",
  "GIT_SHALLOW_FILE",
  "GIT_WORK_TREE",
]);

/**
 * Remove them from `env` in place and return it. Names are compared without
 * case because Windows ignores it, also for a plain copy of `process.env`.
 *
 * @param {NodeJS.ProcessEnv} env
 */
export function clearGitRepositoryEnv(env) {
  for (const name of Object.keys(env)) {
    if (GIT_REPOSITORY_ENV_VARS.has(name.toUpperCase())) delete env[name];
  }
  return env;
}
