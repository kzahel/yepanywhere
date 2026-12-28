import { EventEmitter } from "node:events";
import { tmpdir } from "node:os";
import { afterEach, expect, it, vi } from "vitest";
import { ProviderRuntimeHost } from "../../../../scripts/provider-runtime-host.mjs";

const options = {
  runtimeDir: tmpdir(),
  controlSocketPath: "unused",
  token: "test",
};

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

it("gives Windows a longer attach window and honors explicit overrides", () => {
  const key = "YEP_PROVIDER_RUNTIME_ATTACH_TIMEOUT_MS";
  const expected = process.platform === "win32" ? 90_000 : 30_000;
  vi.stubEnv(key, undefined);
  expect(new ProviderRuntimeHost(options).attachTimeoutMs).toBe(expected);
  vi.stubEnv(key, "2147483648");
  expect(new ProviderRuntimeHost(options).attachTimeoutMs).toBe(expected);
  vi.stubEnv(key, "120");
  expect(new ProviderRuntimeHost(options).attachTimeoutMs).toBe(120);
  expect(
    new ProviderRuntimeHost({ ...options, attachTimeoutMs: 50 })
      .attachTimeoutMs,
  ).toBe(50);
});

it("renews only claimable detached workers on each owning wrapper reload message", async () => {
  vi.useFakeTimers();
  const host = new ProviderRuntimeHost({ ...options, attachTimeoutMs: 100 });
  const wrapper = new EventEmitter();
  host.watchWrapper(wrapper, vi.fn());
  const reap = vi.spyOn(host, "terminateRuntime").mockResolvedValue(undefined);
  for (const runtimeId of ["bound", "unbound", "auxiliary"]) {
    host.runtimes.set(runtimeId, {
      runtimeId,
      attachedServerGeneration: "old",
      providerSessionId: runtimeId === "unbound" ? undefined : runtimeId,
      auxiliaryOwned: runtimeId === "auxiliary",
    });
  }
  host.detachGeneration("old");
  vi.advanceTimersByTime(75);
  wrapper.emit("message", { type: "reloadInProgress" });
  vi.advanceTimersByTime(75);
  expect(reap.mock.calls.map(([id]) => id)).toEqual(["unbound", "auxiliary"]);
  wrapper.emit("message", { type: "reloadInProgress" });
  vi.advanceTimersByTime(75);
  expect(reap).toHaveBeenCalledTimes(2);
  await expect(
    host.handleRequest(
      {
        token: options.token,
        protocolVersion: 3,
        op: "reloadInProgress",
      },
      {},
    ),
  ).rejects.toThrow("Unknown provider runtime host operation");
  vi.advanceTimersByTime(25);
  expect(reap).toHaveBeenLastCalledWith("bound", "server owner disconnected");
});
