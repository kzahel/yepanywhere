import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { AntigravityRuntime } from "../../../src/sdk/providers/antigravity-runtime.js";

it.runIf(process.platform === "win32")(
  "closes an active ACP request and reaps the leader, helper and detached grandchild",
  async () => {
    const directory = await mkdtemp(join(tmpdir(), "ya-agy-win-"));
    const marker = join(directory, "pids.json");
    const runtime = new AntigravityRuntime();
    const helperCode = `
      const grandchild = require("node:child_process").spawn(
        process.execPath, ["-e", "setInterval(() => {}, 1000)"],
        { detached: true, stdio: "ignore", windowsHide: true },
      );
      process.send(grandchild.pid);
      setInterval(() => {}, 1000);
    `;
    const peerCode = `
      const helper = require("node:child_process").spawn(
        process.execPath, ["-e", ${JSON.stringify(helperCode)}],
        { stdio: ["ignore", "ignore", "ignore", "ipc"], windowsHide: true },
      );
      const grandchild = new Promise((resolve) => helper.once("message", resolve));
      const lines = require("node:readline").createInterface({ input: process.stdin });
      lines.on("line", async (line) => {
        const request = JSON.parse(line);
        if (request.method !== "initialize") return;
        require("node:fs").writeFileSync(
          ${JSON.stringify(marker)}, JSON.stringify([process.pid, helper.pid, await grandchild]),
        );
        console.log(JSON.stringify({
          jsonrpc: "2.0", id: request.id, result: { agentInfo: { version: "1.5.25" } },
        }));
      });
    `;
    let pids: number[] = [];
    try {
      await runtime.connect(process.execPath, directory, ["-e", peerCode]);
      pids = JSON.parse(await readFile(marker, "utf8")) as number[];
      expect(pids).toHaveLength(3);
      expect(runtime.ownsProcessTree).toBe(true);
      for (const pid of pids) expect(() => process.kill(pid, 0)).not.toThrow();
      const pending = expect(
        runtime.call("session/prompt", {}, 0),
      ).rejects.toThrow("Antigravity runtime closed");
      await Promise.all([runtime.close(), runtime.close(), pending]);
      expect(runtime.ownsProcessTree).toBe(false);
      for (const pid of pids) expect(() => process.kill(pid, 0)).toThrow();
    } finally {
      try {
        await runtime.close();
      } finally {
        for (const pid of pids) {
          try {
            process.kill(pid, "SIGKILL");
          } catch {
            // Already reaped.
          }
        }
        // Windows can hold a dead process's working directory briefly.
        await rm(directory, {
          recursive: true,
          force: true,
          maxRetries: 5,
          retryDelay: 50,
        });
      }
    }
  },
);

it.runIf(process.platform === "win32")(
  "falls back to SIGKILL on the leader and rethrows when Windows tree termination fails",
  async () => {
    const directory = await mkdtemp(join(tmpdir(), "ya-agy-win-fallback-"));
    const runtime = new AntigravityRuntime();
    const peerCode = `
      const lines = require("node:readline").createInterface({ input: process.stdin });
      lines.on("line", (line) => {
        const request = JSON.parse(line);
        if (request.method !== "initialize") return;
        console.log(JSON.stringify({
          jsonrpc: "2.0", id: request.id, result: { agentInfo: { version: "1.5.25" } },
        }));
      });
    `;
    let pid: number | undefined;
    try {
      await runtime.connect(process.execPath, directory, ["-e", peerCode]);
      pid = runtime.pid;
      expect(pid).toBeTypeOf("number");
      expect(() => process.kill(pid!, 0)).not.toThrow();

      // Force terminateWindowsProcessTree() to fail immediately (missing taskkill.exe).
      vi.stubEnv("SystemRoot", directory);
      await expect(runtime.close()).rejects.toThrow(
        "Windows process tree termination failed",
      );
      expect(runtime.ownsProcessTree).toBe(true);
      await runtime.closed;
      await vi.waitFor(() => expect(() => process.kill(pid!, 0)).toThrow());
    } finally {
      vi.unstubAllEnvs();
      if (pid) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // Already reaped.
        }
      }
      await rm(directory, {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 50,
      });
    }
  },
);
