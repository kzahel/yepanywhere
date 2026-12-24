import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  processTreeSpawnOptions,
  signalProcessTree,
  stopProcessTree,
} from "../../src/utils/processTree.js";

const IDLE = "setInterval(() => {}, 1000)";
const IGNORE_SIGTERM = 'process.on("SIGTERM", () => {})';

/**
 * A command that starts a helper running `helper`, prints the helper's pid once
 * that is set up, then runs `rest`.
 */
function commandWithHelper(rest: string, helper: string): ChildProcess {
  return spawn(
    process.execPath,
    [
      "-e",
      `const helper = require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(`${helper}; ${IDLE}; console.log("up")`)}], { stdio: ["ignore", "pipe", "ignore"] });
       helper.stdout.once("data", () =>
         process.stdout.write(helper.pid + "\\n", () => { ${rest} }));`,
    ],
    { ...processTreeSpawnOptions, stdio: ["ignore", "pipe", "inherit"] },
  );
}

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe("process trees", () => {
  let helperPid: number | undefined;

  afterEach(() => {
    if (helperPid && isRunning(helperPid)) process.kill(helperPid, "SIGKILL");
    helperPid = undefined;
  });

  async function start(rest: string, helper = ""): Promise<ChildProcess> {
    const child = commandWithHelper(rest, helper);
    const [data] = (await once(child.stdout!, "data")) as [Buffer];
    helperPid = Number(data.toString().trim());
    expect(isRunning(helperPid)).toBe(true);
    return child;
  }

  it("stops the command and the helper it started", async () => {
    const child = await start(IDLE);
    const exited = once(child, "exit");
    signalProcessTree(child, "SIGTERM");
    await exited;
    await vi.waitFor(() => expect(isRunning(helperPid!)).toBe(false));
  });

  // Windows can only walk the tree from a live root.
  it.skipIf(process.platform === "win32")(
    "reaches a helper that outlived its command",
    async () => {
      const child = await start("process.exit(0)");
      if (child.exitCode === null) await once(child, "exit");
      expect(isRunning(helperPid!)).toBe(true);
      signalProcessTree(child, "SIGKILL");
      await vi.waitFor(() => expect(isRunning(helperPid!)).toBe(false));
      // A tree with nobody left is not an error.
      expect(() => signalProcessTree(child, "SIGKILL")).not.toThrow();
    },
  );

  it.skipIf(process.platform === "win32")(
    "forces a helper that ignored the stop after its command exited",
    async () => {
      const child = await start(IDLE, IGNORE_SIGTERM);
      const exited = once(child, "exit");
      stopProcessTree(child, 100);
      await exited;
      expect(child.signalCode).toBe("SIGTERM");
      await vi.waitFor(() => expect(isRunning(helperPid!)).toBe(false));
    },
  );

  it("does not signal the pid of a command that already exited", async () => {
    const child = await start("process.exit(0)");
    if (child.exitCode === null) await once(child, "exit");
    const kill = vi.spyOn(process, "kill");
    try {
      stopProcessTree(child, 0);
      expect(kill).not.toHaveBeenCalled();
    } finally {
      kill.mockRestore();
    }
  });
});
