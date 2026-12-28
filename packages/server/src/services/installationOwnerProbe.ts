import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { win32 } from "node:path";
import { promisify } from "node:util";

/** Process identity checks used to reject stale installation records safely. */
export interface InstallationOwnerProbe {
  /** Whether any process currently occupies the PID. */
  aliveState(pid: number): "alive" | "missing" | "other-user";
  /**
   * Platform start identity for the PID; null when the platform answered but
   * supplied no usable identity. A failed probe rejects, for every PID and on
   * every platform, so each caller decides whether it can proceed without one.
   */
  startId(pid: number): Promise<string | null>;
}

interface DefaultOwnerProbeOptions {
  platform?: NodeJS.Platform;
  execFile?: (
    command: string,
    args: string[],
    options: { encoding: "utf8"; timeout: number; windowsHide?: boolean },
  ) => Promise<{ stdout: string }>;
}

const execFileAsync = promisify(execFile);

export function createDefaultOwnerProbe(
  options: DefaultOwnerProbeOptions = {},
): InstallationOwnerProbe {
  const platform = options.platform ?? process.platform;
  const runFile =
    options.execFile ??
    (async (command, args, commandOptions) => {
      const { stdout } = await execFileAsync(command, args, commandOptions);
      return { stdout: String(stdout) };
    });

  return {
    aliveState(pid: number): "alive" | "missing" | "other-user" {
      try {
        process.kill(pid, 0);
        return "alive";
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EPERM") {
          return "other-user";
        }
        return "missing";
      }
    },

    async startId(pid: number): Promise<string | null> {
      if (platform === "linux") {
        const statLine = await readFile(`/proc/${pid}/stat`, "utf8");
        // Fields after the parenthesized comm: overall field 22 is the
        // process start time in clock ticks since boot.
        const afterComm = statLine.slice(statLine.lastIndexOf(")") + 2);
        const startTime = afterComm.split(" ")[19];
        return startTime || null;
      }
      if (platform !== "win32") {
        // macOS and other POSIX hosts have no /proc; ps runs only on the rare
        // stale-cleanup path, never per admission.
        const { stdout } = await runFile(
          "ps",
          ["-p", String(pid), "-o", "lstart="],
          { encoding: "utf8", timeout: 5_000 },
        );
        return stdout.trim() || null;
      }
      // Avoid Get-Process module auto-loading during isolated Windows startup.
      // Cold PowerShell under runner load can exceed the POSIX probe budget.
      const { stdout } = await runFile(
        win32.join(
          process.env.SystemRoot ?? "C:\\Windows",
          "System32",
          "WindowsPowerShell",
          "v1.0",
          "powershell.exe",
        ),
        [
          "-NoLogo",
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          `[System.Diagnostics.Process]::GetProcessById(${pid}).StartTime.ToUniversalTime().Ticks`,
        ],
        { encoding: "utf8", timeout: 15_000, windowsHide: true },
      );
      const startId = stdout.trim();
      return /^\d+$/.test(startId) ? startId : null;
    },
  };
}

export const defaultOwnerProbe = createDefaultOwnerProbe();
