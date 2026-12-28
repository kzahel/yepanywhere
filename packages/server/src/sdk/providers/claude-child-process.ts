import type {
  ChildProcess,
  ChildProcessWithoutNullStreams,
} from "node:child_process";
import type { SpawnedProcess } from "@anthropic-ai/claude-agent-sdk";
import {
  forceWindowsProcessTree,
  isChildRunning,
  signalProcessTree,
  stopProcessTree,
} from "../../utils/processTree.js";

/**
 * Hand a child spawned with `processTreeSpawnOptions` to the Agent SDK. The
 * SDK stops a process through `kill` when a query closes and through the
 * launch signal when it aborts; both reach the child's whole tree here.
 *
 * On POSIX the SDK gives Claude 2 s to exit after closing stdin before it asks
 * for SIGTERM, so the default grace forces the tree before `Process` gives up
 * at 5 s. On Windows it waits 5 s more and asks only for SIGKILL, too late for
 * `Process`, so a session abort there also calls
 * {@link forceAbortedClaudeOnWindows}.
 */
export function ownedClaudeProcess(
  child: ChildProcessWithoutNullStreams,
  signal: AbortSignal,
): SpawnedProcess {
  let killed = false;
  const kill = (requested: NodeJS.Signals): boolean => {
    // The SDK's own SIGKILL timer also fires after a child died by signal.
    if (!isChildRunning(child)) return false;
    killed = true;
    if (requested === "SIGTERM") stopProcessTree(child);
    else signalProcessTree(child, requested);
    return true;
  };
  const abort = () => kill("SIGTERM");
  signal.addEventListener("abort", abort, { once: true });
  child.once("exit", () => signal.removeEventListener("abort", abort));
  return {
    stdin: child.stdin,
    stdout: child.stdout,
    get killed() {
      return killed;
    },
    get exitCode() {
      return child.exitCode;
    },
    get signalCode() {
      return child.signalCode;
    },
    kill,
    on: child.on.bind(child),
    once: child.once.bind(child),
    off: child.off.bind(child),
  };
}

/**
 * Time Claude gets to save its transcript and exit once an abort closes its
 * stdin. This, the taskkill limit and the command-only fallback together must
 * end inside `PROCESS_ABORT_TIMEOUT_MS` (5 s).
 */
const WINDOWS_ABORT_GRACE_MS = 1500;
const WINDOWS_ABORT_TASKKILL_TIMEOUT_MS = 3000;

/** Force an aborted Claude's tree on Windows if it does not exit by itself. */
export function forceAbortedClaudeOnWindows(child: ChildProcess | null): void {
  if (process.platform !== "win32" || !child || !isChildRunning(child)) return;
  const deadline = setTimeout(
    () =>
      void forceWindowsProcessTree(child, WINDOWS_ABORT_TASKKILL_TIMEOUT_MS),
    WINDOWS_ABORT_GRACE_MS,
  );
  deadline.unref();
  child.once("exit", () => clearTimeout(deadline));
}
