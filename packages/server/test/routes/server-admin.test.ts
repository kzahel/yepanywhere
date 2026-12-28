import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createServerAdminRoutes,
  type ServerAdminDeps,
  triggerServerRestart,
} from "../../src/routes/server-admin.js";

describe("server admin routes", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("returns the wrapper's 409 refusal without disposing readers or exiting", async () => {
    const failure = {
      ok: false,
      code: "backend-preflight-failed",
      error: 'Cannot resolve "sdk/unstable"',
      hint: "Fix the backend source, then reload.",
    };
    const wrapper = createServer((socket) => {
      socket.once("data", (bytes) => {
        expect(JSON.parse(bytes.toString())).toMatchObject({
          op: "reload",
          token: "owned-test-token",
        });
        socket.end(`${JSON.stringify(failure)}\n`);
      });
    });
    await new Promise<void>((resolve) =>
      wrapper.listen(0, "127.0.0.1", resolve),
    );
    const address = wrapper.address();
    if (!address || typeof address === "string")
      throw new Error("Expected TCP address");
    vi.stubEnv("YEP_DEV_WRAPPER_PORT", String(address.port));
    vi.stubEnv("YEP_DEV_WRAPPER_TOKEN", "owned-test-token");
    vi.useFakeTimers();
    const exit = vi.spyOn(process, "exit").mockImplementation(() => {
      throw new Error("Unexpected process exit");
    });
    const beforeRestart = vi.fn();
    const routes = createServerAdminRoutes({
      supervisor: {} as ServerAdminDeps["supervisor"],
      beforeRestart,
    });
    try {
      const response = await routes.request("/restart", { method: "POST" });
      expect(response.status).toBe(409);
      expect(await response.json()).toEqual(failure);
      await vi.advanceTimersByTimeAsync(200);
      expect(beforeRestart).not.toHaveBeenCalled();
      expect(exit).not.toHaveBeenCalled();
    } finally {
      await new Promise<void>((resolve) => wrapper.close(() => resolve()));
    }
  });

  it("runs restart cleanup before scheduling process exit", async () => {
    vi.useFakeTimers();
    const order: string[] = [];
    const beforeRestart = vi.fn(async () => {
      order.push("cleanup");
    });
    const exit = vi.fn((code: number) => {
      order.push(`exit:${code}`);
    });

    await triggerServerRestart({
      beforeRestart,
      exit,
      exitDelayMs: 10,
      requestWrapperReload: async () => false,
    });

    expect(beforeRestart).toHaveBeenCalledTimes(1);
    expect(exit).not.toHaveBeenCalled();
    expect(order).toEqual(["cleanup"]);

    await vi.advanceTimersByTimeAsync(10);

    expect(exit).toHaveBeenCalledWith(0);
    expect(order).toEqual(["cleanup", "exit:0"]);
  });

  it("writes the wrapper's reload marker before it schedules the exit", async () => {
    const directory = await mkdtemp(join(tmpdir(), "ya-reload-marker-"));
    const marker = join(directory, "reload");
    vi.stubEnv("YEP_DEV_RELOAD_SIGNAL_FILE", marker);
    vi.useFakeTimers();
    try {
      await triggerServerRestart({
        exit: vi.fn(),
        requestWrapperReload: async () => false,
      });
      expect(existsSync(marker)).toBe(true);
      expect(vi.getTimerCount()).toBe(1);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("continues restart after cleanup timeout", async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const exit = vi.fn();
    const cleanupStarted = Promise.withResolvers<void>();

    const restart = triggerServerRestart({
      beforeRestart: () => {
        cleanupStarted.resolve();
        return new Promise(() => {});
      },
      beforeRestartTimeoutMs: 5,
      exit,
      exitDelayMs: 10,
      requestWrapperReload: async () => false,
    });

    await cleanupStarted.promise;
    await vi.advanceTimersByTimeAsync(5);
    await restart;

    expect(warn).toHaveBeenCalledWith(
      "[ServerAdmin] Restart cleanup timed out",
    );
    expect(exit).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(10);

    expect(exit).toHaveBeenCalledWith(0);
  });

  it("uses the acknowledged wrapper reload path without scheduling exit", async () => {
    vi.useFakeTimers();
    const exit = vi.fn();
    const requestWrapperReload = vi.fn(async () => true);

    await triggerServerRestart({
      exit,
      exitDelayMs: 10,
      requestWrapperReload,
    });
    await vi.advanceTimersByTimeAsync(20);

    expect(requestWrapperReload).toHaveBeenCalledTimes(1);
    expect(exit).not.toHaveBeenCalled();
  });
});
