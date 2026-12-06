import { type ChildProcess, execFile } from "node:child_process";
import { join } from "node:path";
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

const TASKKILL_TIMEOUT_MS = 1000;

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

/** Signal a command spawned with {@link processTreeSpawnOptions} and its descendants. */
export function signalProcessTree(
  child: ChildProcess,
  signal: NodeJS.Signals,
): void {
  const pid = child.pid;
  if (!pid) return;
  if (process.platform === "win32") {
    void terminateWindowsProcessTree(child).catch(() => child.kill("SIGKILL"));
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
