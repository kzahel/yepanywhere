import { type ChildProcess, spawn } from "node:child_process";

const MAX_OUTPUT = 8 * 1024;

export interface CommandResult {
  /** Null when the command was stopped or could not start. */
  code: number | null;
  timedOut: boolean;
  stdout: string;
  stderr: string;
}

function stop(child: ChildProcess) {
  try {
    // The command leads its own group, so an ssh it started ends with it.
    if (process.platform !== "win32" && child.pid)
      process.kill(-child.pid, "SIGKILL");
    else child.kill("SIGKILL");
  } catch {
    /* Already gone. */
  }
}

/** Run one configured shell command with bounded time and output. */
export function runCommand(
  command: string,
  environment: NodeJS.ProcessEnv,
  timeoutMs: number,
): Promise<CommandResult> {
  return new Promise((resolve) => {
    const child = spawn(command, {
      shell: true,
      detached: process.platform !== "win32",
      env: environment,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      stdout = (stdout + chunk).slice(-MAX_OUTPUT);
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr = (stderr + chunk).slice(-MAX_OUTPUT);
    });
    const timer = setTimeout(() => {
      timedOut = true;
      stop(child);
    }, timeoutMs);
    const settle = (code: number | null) => {
      clearTimeout(timer);
      child.stdout.destroy();
      child.stderr.destroy();
      resolve({ code: timedOut ? null : code, timedOut, stdout, stderr });
    };
    child.once("error", (error) => {
      stderr = error.message;
      settle(null);
    });
    // `exit`, not `close`: a multiplexed ssh left in the background keeps the
    // pipes open for the whole window.
    child.once("exit", (code) => setImmediate(settle, code));
  });
}
