import {
  type ChildProcess,
  type ChildProcessWithoutNullStreams,
  spawn,
} from "node:child_process";
import type {
  SpawnOptions,
  SpawnedProcess,
} from "@anthropic-ai/claude-agent-sdk";
import { getLogger } from "../../logging/logger.js";
import type { SessionSandboxRuntime } from "../../session-sandbox.js";
import { spawnCliProcess } from "../../utils/cliProcessLaunch.js";
import { processTreeSpawnOptions } from "../../utils/processTree.js";
import { claudeChildDiagnostics } from "./claude-child-diagnostics.js";
import { ownedClaudeProcess } from "./claude-child-process.js";
import type { StartSessionOptions } from "./types.js";

type ClaudeSpawn = (options: SpawnOptions) => SpawnedProcess;

/** Launch a helper query's Claude inside its session's sandbox. */
export function createSandboxedClaudeSpawn(
  sessionSandbox: SessionSandboxRuntime,
): ClaudeSpawn {
  return (options) => {
    const sandboxed = sessionSandbox.wrapSpawn(
      options.command,
      options.args,
      options.env as NodeJS.ProcessEnv,
    );
    const child = (() => {
      try {
        return spawn(sandboxed.command, sandboxed.args, {
          ...processTreeSpawnOptions,
          cwd: sandboxed.cwd,
          env: sandboxed.env,
          stdio: sandboxed.stdio,
          shell: false,
        }) as ChildProcessWithoutNullStreams;
      } finally {
        sandboxed.release();
      }
    })();
    return ownedClaudeProcess(child, options.signal);
  };
}

/**
 * Launch a live session's Claude here, not in the SDK, to log its lifecycle
 * and hand the child to `onChild` for liveness checks.
 */
export function createClaudeSessionSpawn({
  routerLaunch,
  sessionSandbox,
  resolvedExecutable: pathToClaudeCodeExecutable,
  onChild,
}: {
  routerLaunch: StartSessionOptions["routerLaunch"];
  sessionSandbox: SessionSandboxRuntime | undefined;
  resolvedExecutable: string | undefined;
  onChild: (child: ChildProcess) => void;
}): ClaudeSpawn {
  const log = getLogger();
  return (spawnOpts) => {
    const diagnostics = claudeChildDiagnostics(routerLaunch, spawnOpts.env);
    const sandboxed = sessionSandbox?.wrapSpawn(
      spawnOpts.command,
      spawnOpts.args,
      spawnOpts.env as NodeJS.ProcessEnv,
    );
    const proc = (() => {
      try {
        return (sandboxed ? spawn : spawnCliProcess)(
          sandboxed?.command ?? spawnOpts.command,
          sandboxed?.args ?? spawnOpts.args,
          {
            ...processTreeSpawnOptions,
            cwd: sandboxed?.cwd ?? spawnOpts.cwd,
            env: sandboxed?.env ?? (spawnOpts.env as NodeJS.ProcessEnv),
            stdio: sandboxed?.stdio ?? ["pipe", "pipe", "pipe"],
          },
        ) as ChildProcessWithoutNullStreams;
      } finally {
        sandboxed?.release();
      }
    })();

    log.info(
      {
        event: "claude_child_spawn_start",
        command: spawnOpts.command,
        args: sandboxed || diagnostics.sensitive ? undefined : spawnOpts.args,
        cwd: spawnOpts.cwd,
        resolvedExecutable: pathToClaudeCodeExecutable,
        sandboxed: Boolean(sandboxed),
      },
      "Starting Claude child process",
    );

    proc.once("spawn", () => {
      log.info(
        {
          event: "claude_child_spawned",
          pid: proc.pid,
          command: spawnOpts.command,
          cwd: spawnOpts.cwd,
          resolvedExecutable: pathToClaudeCodeExecutable,
        },
        "Claude child process spawned",
      );
    });

    proc.once("error", (error) => {
      log.error(
        {
          event: "claude_child_spawn_error",
          error: diagnostics.redact(error.message),
          command: spawnOpts.command,
          cwd: spawnOpts.cwd,
          resolvedExecutable: pathToClaudeCodeExecutable,
        },
        "Claude child process spawn error",
      );
    });

    proc.stdin?.on("error", (error) => {
      log.error(
        {
          event: "claude_child_stdin_error",
          pid: proc.pid,
          error: diagnostics.redact(error.message),
          code:
            error && typeof error === "object" && "code" in error
              ? (error as { code?: unknown }).code
              : undefined,
        },
        "Claude child stdin error",
      );
    });

    proc.stderr?.setEncoding("utf8").on("data", (stderr: string) => {
      diagnostics.append(stderr);
      const trimmed = stderr.trim();
      if (trimmed && !diagnostics.sensitive) {
        log.debug(
          {
            event: "claude_child_stderr",
            pid: proc.pid,
            stderr: trimmed.slice(0, 2000),
          },
          "Claude child stderr",
        );
      }
    });

    proc.once("close", (code, signal) => {
      log.info(
        {
          event: "claude_child_exit",
          pid: proc.pid,
          code,
          signal,
          command: spawnOpts.command,
          cwd: spawnOpts.cwd,
          resolvedExecutable: pathToClaudeCodeExecutable,
          stderrTail: diagnostics.tail(),
        },
        "Claude child process exited",
      );
    });

    onChild(proc);
    return ownedClaudeProcess(proc, spawnOpts.signal);
  };
}
