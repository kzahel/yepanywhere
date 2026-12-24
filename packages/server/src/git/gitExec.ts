import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/**
 * Prepend before any git subcommand that emits paths (`status`, `diff`, `log`,
 * `ls-files`, `blame`, `diff-tree`) so non-ASCII paths are not octal-escaped.
 */
export const GIT_DECODE_PATHS_ARGS = ["-c", "core.quotePath=false"];

/**
 * Pass to `diff`, `diff-tree`, `show`, `log -G` and `blame` so viewing changes
 * or history never runs the repository's `diff.external`,
 * `diff.<driver>.command` or `diff.<driver>.textconv` programs.
 */
export const GIT_NO_EXTERNAL_DIFF_ARGS = ["--no-ext-diff", "--no-textconv"];

/**
 * Reading a repository must not make the server run programs its own config
 * names: a sandboxed session can write `.git/config` and `.git/hooks`, and
 * these commands run outside its sandbox. `log.showSignature` would run the
 * configured signature verifier for every commit a history read prints.
 */
const GIT_HOST_SAFETY_ARGS = [
  "-c",
  "core.fsmonitor=false",
  "-c",
  "log.showSignature=false",
];
const GIT_NO_HOOKS_ARGS = ["-c", "core.hooksPath=/dev/null"];

export interface GitProcessOptions {
  /**
   * Run the repository's hooks. Only for the superuser's own pull, push and
   * commit, where the repository's checks and Git LFS depend on them.
   */
  allowRepoHooks?: boolean;
}

const DEFAULT_MAX_BUFFER = 1024 * 1024;

/** Add the process-wide Git invariants to arbitrary Git arguments. */
export function buildGitProcessArgs(
  args: readonly string[],
  options?: GitProcessOptions,
): string[] {
  return [
    "--no-optional-locks",
    ...GIT_HOST_SAFETY_ARGS,
    ...(options?.allowRepoHooks ? [] : GIT_NO_HOOKS_ARGS),
    ...args,
  ];
}

/** Build Git arguments scoped to one working tree without optional locks. */
export function buildGitArgs(
  cwd: string,
  args: readonly string[],
  options?: GitProcessOptions,
): string[] {
  return buildGitProcessArgs(["-C", cwd, ...args], options);
}

/**
 * Run `git <args>` in `cwd` under the {@link buildGitProcessArgs} invariants
 * and resolve its `{ stdout, stderr }`. The shared git exec primitive disables opportunistic
 * index refreshes and maintenance so observation never briefly locks a
 * project against concurrent user or agent Git work. Explicit mutations still
 * take their required locks. No shell — args are passed as an array, so there
 * is no quoting/injection surface. stdout is NOT trimmed; callers trim as
 * needed.
 *
 * `maxBuffer` defaults to 1 MB (fine for status/diff); pass a larger value for
 * `log`/`blame`/`show` whose output can exceed it.
 *
 * Aborting `signal` terminates the child, closes its output pipes and rejects;
 * a signal that has already aborted starts no child. Pass one only for reads:
 * an accepted mutation outlives the client that asked for it.
 */
export async function runGit(
  cwd: string,
  args: readonly string[],
  options?: {
    timeout?: number;
    disableTerminalPrompt?: boolean;
    maxBuffer?: number;
    input?: string;
    env?: NodeJS.ProcessEnv;
    signal?: AbortSignal;
  } & GitProcessOptions,
): Promise<{ stdout: string; stderr: string }> {
  // execFile would spawn first and only then notice the aborted signal.
  options?.signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const timeout = options?.timeout ?? 10_000;
    const child = execFile(
      "git",
      buildGitArgs(cwd, args, options),
      {
        maxBuffer: options?.maxBuffer ?? DEFAULT_MAX_BUFFER,
        timeout,
        signal: options?.signal,
        env: {
          ...process.env,
          ...options?.env,
          ...(options?.disableTerminalPrompt
            ? { GIT_TERMINAL_PROMPT: "0" }
            : {}),
        },
      },
      (error, stdout, stderr) => {
        if (error) {
          // execFile's timeout otherwise looks like an unexplained command
          // failure. Preserve the bound in the existing stderr/detail channel.
          const timedOut =
            timeout > 0 &&
            error.killed &&
            error.signal === "SIGTERM" &&
            error.code === null;
          reject(
            Object.assign(error, {
              stdout,
              stderr: timedOut
                ? `Git operation timed out after ${timeout / 1000} seconds.\n${stderr}`
                : stderr,
            }),
          );
        } else resolve({ stdout, stderr });
      },
    );
    child.stdin?.on("error", (error: NodeJS.ErrnoException) => {
      if (error.code !== "EPIPE") reject(error);
    });
    child.stdin?.end(options?.input);
  });
}

/**
 * Binary-safe counterpart to {@link runGit}. Use for blob content that must
 * be classified before any UTF-8 decoding replaces malformed bytes.
 */
export async function runGitBytes(
  cwd: string,
  args: readonly string[],
  options?: {
    timeout?: number;
    disableTerminalPrompt?: boolean;
    maxBuffer?: number;
  },
): Promise<{ stdout: Buffer; stderr: Buffer }> {
  return (await execFileAsync("git", buildGitArgs(cwd, args), {
    encoding: "buffer",
    maxBuffer: options?.maxBuffer ?? DEFAULT_MAX_BUFFER,
    timeout: options?.timeout ?? 10_000,
    ...(options?.disableTerminalPrompt
      ? { env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } }
      : {}),
  })) as unknown as { stdout: Buffer; stderr: Buffer };
}
