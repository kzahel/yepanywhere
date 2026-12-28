import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ClaudeProvider } from "../../../src/sdk/providers/claude.js";
import {
  PROCESS_ABORT_TIMEOUT_MS,
  waitForLocalPidExit,
} from "../../../src/supervisor/provider-abort-verification.js";
import { processTreeSpawnOptions } from "../../../src/utils/processTree.js";

const { spawnCliProcess } = vi.hoisted(() => ({ spawnCliProcess: vi.fn() }));
vi.mock("../../../src/utils/cliProcessLaunch.js", async (original) => ({
  ...(await original<
    typeof import("../../../src/utils/cliProcessLaunch.js")
  >()),
  spawnCliProcess,
}));

const HELPER = 'console.log("up"); setInterval(() => {}, 1000)';

/** Stands in for Claude Code with one running tool process. */
function claudeWithTool(onStdinEnd: string): string {
  return `
    const helper = require("node:child_process").spawn(
      process.execPath, ["-e", ${JSON.stringify(HELPER)}],
      { stdio: ["ignore", "pipe", "ignore"], windowsHide: true },
    );
    process.stdin.resume().on("end", () => { ${onStdinEnd} });
    helper.stdout.once("data", () => process.stderr.write("tool:" + helper.pid + "\\n"));
    setInterval(() => {}, 1000);
  `;
}

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

// The real Agent SDK runs here: its Windows shutdown delay is the subject.
describe.runIf(process.platform === "win32")("Claude abort on Windows", () => {
  let child: ChildProcess;
  let toolPid: number | undefined;

  beforeEach(() => {
    toolPid = undefined;
  });

  afterEach(() => {
    for (const pid of [child?.pid, toolPid])
      if (pid && isRunning(pid)) process.kill(pid, "SIGKILL");
    spawnCliProcess.mockReset();
  });

  async function startSession(onStdinEnd: string) {
    let toolReady!: (pid: number) => void;
    const ready = new Promise<number>((resolve) => {
      toolReady = resolve;
    });
    spawnCliProcess.mockImplementation(() => {
      const spawned = spawn(
        process.execPath,
        ["-e", claudeWithTool(onStdinEnd)],
        {
          ...processTreeSpawnOptions,
          stdio: ["pipe", "pipe", "pipe"],
          windowsHide: true,
        },
      );
      child = spawned;
      spawned.stderr.on("data", (data: Buffer) => {
        const pid = /tool:(\d+)/.exec(data.toString())?.[1];
        if (pid) toolReady(Number(pid));
      });
      return spawned;
    });
    const session = await new ClaudeProvider().startSession({
      cwd: tmpdir(),
      initialMessage: { text: "hello" },
    });
    const drained = (async () => {
      for await (const _message of session.iterator);
    })().catch(() => {});
    toolPid = await ready;
    return { session, drained };
  }

  it("stops a Claude that ignores its closed input, with its tools, in time to verify", async () => {
    const { session, drained } = await startSession("");
    const pid = child.pid!;
    expect(isRunning(toolPid!)).toBe(true);
    await session.abort();
    expect(await waitForLocalPidExit(pid, PROCESS_ABORT_TIMEOUT_MS)).toBe(true);
    expect(session.isProcessAlive?.()).toBe(false);
    await vi.waitFor(() => expect(isRunning(toolPid!)).toBe(false));
    await drained;
  });

  it("lets Claude exit by itself and then drops the forced stop", async () => {
    const { session, drained } = await startSession(
      "helper.kill(); setTimeout(() => process.exit(0), 200)",
    );
    const exited = once(child, "exit");
    const setTimer = vi.spyOn(globalThis, "setTimeout");
    const clearTimer = vi.spyOn(globalThis, "clearTimeout");
    try {
      await session.abort();
      const forced = setTimer.mock.calls.findIndex(
        ([, delay]) => delay === 1500,
      );
      expect(forced).toBeGreaterThanOrEqual(0);
      const [code] = await exited;
      expect(code).toBe(0);
      expect(clearTimer).toHaveBeenCalledWith(
        setTimer.mock.results[forced]?.value,
      );
    } finally {
      setTimer.mockRestore();
      clearTimer.mockRestore();
    }
    await drained;
  });
});
