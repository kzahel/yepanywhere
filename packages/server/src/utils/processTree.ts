import { type ChildProcess, execFile } from "node:child_process";
import { join } from "node:path";
import { getLogger } from "../logging/logger.js";
import { stripYaControlPlaneCredentials } from "../sdk/providers/env-filter.js";

/**
 * Process-tree termination for a command YA launched: the command plus the
 * processes it started (a build tool's compilers, a shell's pipeline).
 *
 * Spawn with {@link processTreeSpawnOptions} so the command leads its own
 * process group on POSIX; {@link signalProcessTree} then signals that group.
 * A process that started its own group or session has left the tree and is
 * not reached. Windows has no process groups: every signal becomes a forced
 * `taskkill /T` of the tree rooted at the command.
 */
export const processTreeSpawnOptions = {
  detached: process.platform !== "win32",
} as const;

/**
 * Loaded Windows hosts take seconds to start and run taskkill. Most provider
 * stops begin one at once, so this stays under `PROCESS_ABORT_TIMEOUT_MS`
 * (5 s) for the fallback to land before the stop is reported as failed.
 */
const TASKKILL_TIMEOUT_MS = 4000;
const TASKKILL_RETRY_DELAY_MS = 100;
/** With less time than this left, a second taskkill would only time out. */
const TASKKILL_MIN_RETRY_MS = 500;

export async function terminateWindowsProcessTree(
  child: ChildProcess,
  timeoutMs = TASKKILL_TIMEOUT_MS,
): Promise<void> {
  // taskkill walks the tree from a live root only.
  if (!child.pid || child.exitCode !== null || child.signalCode !== null)
    return;
  const taskkill = join(
    process.env.SystemRoot ?? "C:\\Windows",
    "System32",
    "taskkill.exe",
  );
  await new Promise<void>((resolve, reject) => {
    execFile(
      taskkill,
      ["/PID", String(child.pid), "/T", "/F"],
      {
        timeout: timeoutMs,
        killSignal: "SIGKILL",
        maxBuffer: 64 * 1024,
        windowsHide: true,
        env: stripYaControlPlaneCredentials(process.env),
      },
      (error, _stdout, stderr) => {
        if (!error) return resolve();
        const detail = error.killed
          ? `taskkill did not finish within ${timeoutMs}ms`
          : stderr.trim().slice(0, 400) || `taskkill error ${error.code}`;
        reject(
          new Error(`Windows process tree termination failed (${detail})`),
        );
      },
    );
  });
}

const forcing = new WeakSet<ChildProcess>();

/**
 * Force a Windows command's tree to stop within about `timeoutMs`. Joins a
 * stop already in flight, since a second taskkill would only add load. A quick
 * failure is retried while the command still runs; after that only the command
 * itself is killed, and its descendants may survive. Failures are logged,
 * never thrown.
 */
export async function forceWindowsProcessTree(
  child: ChildProcess,
  timeoutMs = TASKKILL_TIMEOUT_MS,
): Promise<void> {
  if (!isChildRunning(child) || forcing.has(child)) return;
  forcing.add(child);
  const deadline = Date.now() + timeoutMs;
  try {
    for (let attempt = 1; ; attempt++) {
      try {
        await terminateWindowsProcessTree(child, deadline - Date.now());
        return;
      } catch (error) {
        // taskkill also fails when the tree exits under it, and can report
        // that before Node delivers the command's exit.
        await new Promise((resolve) =>
          setTimeout(resolve, TASKKILL_RETRY_DELAY_MS),
        );
        const running = isChildRunning(child);
        const retry =
          running &&
          attempt === 1 &&
          deadline - Date.now() >= TASKKILL_MIN_RETRY_MS;
        getLogger().warn(
          {
            event: "windows_process_tree_kill_failed",
            pid: child.pid,
            attempt,
            next: retry ? "retry" : running ? "kill-command-only" : "exited",
            error: error instanceof Error ? error.message : String(error),
          },
          "Windows process tree kill failed; descendants may still be running",
        );
        if (retry) continue;
        if (running) child.kill("SIGKILL");
        return;
      }
    }
  } finally {
    forcing.delete(child);
  }
}

/** Signal a command spawned with {@link processTreeSpawnOptions} and its descendants. */
export function signalProcessTree(
  child: ChildProcess,
  signal: NodeJS.Signals,
): void {
  const pid = child.pid;
  if (!pid) return;
  if (process.platform === "win32") {
    void forceWindowsProcessTree(child);
    return;
  }
  try {
    // The group outlives its leader, so signal it even after the command exits.
    process.kill(-pid, signal);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") {
      child.kill(signal);
    }
  }
}

/** A signalled leader keeps a null exit code, so both fields decide. */
export function isChildRunning(child: ChildProcess): boolean {
  return (
    typeof child.pid === "number" &&
    child.exitCode === null &&
    child.signalCode === null
  );
}

const STOP_GRACE_MS = 2000;

const stopping = new WeakSet<ChildProcess>();

/**
 * Ask a running command's tree to exit, then force what is left of it after
 * `graceMs`. Repeated calls join the first. A command that already exited is
 * left alone: its pid, and so its group id, may belong to someone else by now.
 */
export function stopProcessTree(
  child: ChildProcess,
  graceMs = STOP_GRACE_MS,
): void {
  if (!isChildRunning(child) || stopping.has(child)) return;
  stopping.add(child);
  signalProcessTree(child, "SIGTERM");
  const deadline = setTimeout(
    () => signalProcessTree(child, "SIGKILL"),
    graceMs,
  );
  deadline.unref();
  child.once("exit", () => {
    // A helper that ignores SIGTERM can outlive its command.
    if (!hasProcessGroup(child)) clearTimeout(deadline);
  });
}

function hasProcessGroup(child: ChildProcess): boolean {
  if (!child.pid || process.platform === "win32") return false;
  try {
    process.kill(-child.pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

const stopAtExit = new Set<ChildProcess>();

function stopTreesAtExit(): void {
  for (const child of stopAtExit) signalProcessTree(child, "SIGTERM");
}

/**
 * Ask a command's tree to exit if this process exits first; leading its own
 * group, it no longer ends with ours. Best effort: nothing runs here when this
 * process is killed, and nobody is left to force a tree that ignores SIGTERM.
 */
export function stopProcessTreeAtExit(child: ChildProcess): void {
  if (!child.pid) return;
  if (stopAtExit.size === 0) process.on("exit", stopTreesAtExit);
  stopAtExit.add(child);
  child.once("exit", () => {
    stopAtExit.delete(child);
    if (stopAtExit.size === 0) process.off("exit", stopTreesAtExit);
  });
}
