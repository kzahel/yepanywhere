import type { ChildProcess } from "node:child_process";

export function isOpenCodeProcessAlive(child: ChildProcess): boolean {
  return (
    typeof child.pid === "number" &&
    child.exitCode === null &&
    child.signalCode === null
  );
}

export function stopOpenCodeProcess(child: ChildProcess): void {
  if (!isOpenCodeProcessAlive(child) || child.killed) return;
  child.kill("SIGTERM");
  // OpenCode 1.19.6 can hang during shutdown with an active HTTP request.
  const deadline = setTimeout(() => {
    if (isOpenCodeProcessAlive(child)) child.kill("SIGKILL");
  }, 2000);
  deadline.unref();
  child.once("exit", () => clearTimeout(deadline));
}
