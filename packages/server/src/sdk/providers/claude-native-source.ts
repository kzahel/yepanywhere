import { realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { claudeCwdProjectDirectory } from "../../projects/claude-project-directory.js";
import type { SessionSandboxRuntime } from "../../session-sandbox.js";
import { assertSoleClaudeTranscript } from "../../sessions/claude-relocation.js";
import type { ProviderSessionSource } from "./types.js";

/** Keep account-home selection unchanged while addressing one captured root. */
export async function claudeNativeSourceEnvironment(
  source: ProviderSessionSource,
  cwd: string,
  sessionSandbox: SessionSandboxRuntime | undefined,
  env: NodeJS.ProcessEnv,
): Promise<string> {
  let nativeCwd = cwd;
  const scope = source.native.storageScope;
  if (sessionSandbox) {
    if ((await realpath(sessionSandbox.transcriptDir)) !== scope)
      throw new Error(
        "Claude native source does not match the inherited private transcript root",
      );
  } else {
    // A child runs in the physical directory, including when its supplied
    // cwd is a symlink. Resolve that before interpreting a relative home.
    const physicalCwd = await realpath(nativeCwd).catch(() => null);
    if (!physicalCwd)
      throw new Error(
        "Claude native source has no available native project cwd",
      );
    nativeCwd = physicalCwd;
    // Do not change the home spelling: it can select the operator's account.
    const projects = await realpath(
      resolve(
        nativeCwd,
        env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude"),
        "projects",
      ),
    ).catch(() => null);
    if (projects !== dirname(scope))
      throw new Error(
        "Claude native source is outside the launch transcript store; scoped resume is not qualified",
      );
    const name = basename(scope);
    if (
      env.CLAUDE_CONFIG_DIR &&
      /^[A-Za-z0-9_-]{1,64}$/.test(name) &&
      !/^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])$/i.test(name)
    ) {
      env.CLAUDE_CODE_PROJECT_DIR_NAME = name;
    } else {
      // Selector-free, Claude searches cwd's folder before others (where a
      // worktree move leaves it): only a sole copy cannot resolve elsewhere.
      env.CLAUDE_CODE_PROJECT_DIR_NAME = undefined;
      if (claudeCwdProjectDirectory(nativeCwd) !== name)
        await assertSoleClaudeTranscript(scope, source.native.id);
    }
  }
  return sessionSandbox?.projectPath ?? nativeCwd;
}
