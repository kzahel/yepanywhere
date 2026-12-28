import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";

it("flushes the final buffered file logs before immediate process exit", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ya-shutdown-log-"));
  try {
    const url = new URL("../../src/logging/logger.ts", import.meta.url);
    execFileSync(process.execPath, [
      "--import",
      "tsx",
      "--input-type=module",
      "-e",
      `import { initLogger, flushLogger, interceptConsole } from ${JSON.stringify(url.href)};
       initLogger({ logToFile: true, logDir: ${JSON.stringify(dir)}, logFile: "server.log",
         consoleLevel: "warn", prettyPrint: false, fileLevel: "info" });
       interceptConsole();
       for (let i = 0; i < 100; i++) console.log("buffered", i);
       console.log("[Shutdown] Detached worker");
       console.log("[Shutdown] Cleanup complete, exiting");
       await flushLogger();
       process.exit(0);`,
    ]);
    const lines = (await readFile(join(dir, "server.log"), "utf8"))
      .trim()
      .split("\n");
    expect(lines).toHaveLength(102);
    expect(lines.slice(-2).map((line) => JSON.parse(line).msg)).toEqual([
      "[Shutdown] Detached worker",
      "[Shutdown] Cleanup complete, exiting",
    ]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

describe("logger auto-init defaults", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.doUnmock("node:fs");
    vi.resetModules();
  });

  it("keeps auto-initialized test logging warning-only and file-free", async () => {
    vi.stubEnv("NODE_ENV", "test");
    vi.stubEnv("VITEST", "true");
    vi.stubEnv("LOG_TO_FILE", undefined);

    const createWriteStream = vi.fn();
    vi.doMock("node:fs", async () => {
      const actual = await vi.importActual<typeof import("node:fs")>("node:fs");
      return {
        ...actual,
        createWriteStream,
      };
    });

    const loggerModule = await import("../../src/logging/logger.js");
    const logger = loggerModule.getLogger();

    expect(logger.level).toBe("warn");
    expect(createWriteStream).not.toHaveBeenCalled();
  });

  it("still honors explicit initLogger file config when requested", async () => {
    const createWriteStream = vi.fn();
    vi.doMock("node:fs", async () => {
      const actual = await vi.importActual<typeof import("node:fs")>("node:fs");
      return {
        ...actual,
        createWriteStream: vi.fn(() => {
          createWriteStream();
          return new PassThrough();
        }),
      };
    });

    const loggerModule = await import("../../src/logging/logger.js");
    loggerModule.initLogger({ logToFile: true });

    expect(createWriteStream).toHaveBeenCalledTimes(1);
    expect(loggerModule.getLogFilePath()).toContain("server.log");
  });
});
