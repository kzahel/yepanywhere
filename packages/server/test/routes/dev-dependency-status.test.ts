import { fileURLToPath } from "node:url";
import type { DevDependencyDrift } from "@yep-anywhere/shared/safe-restart";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  coverDevDependencyDrift,
  getDevDependencyDriftAsync,
  getLatestDevDependencyDrift,
} from "../../src/dev-reload-dependencies.js";
import { createDevRoutes } from "../../src/routes/dev.js";
import {
  createServerAdminRoutes,
  type ServerAdminDeps,
} from "../../src/routes/server-admin.js";
import { SafeRestartService } from "../../src/services/SafeRestartService.js";
import { DevDependencyBaseline } from "../../src/watcher/DevDependencyWatcher.js";
import { EventBus } from "../../src/watcher/EventBus.js";

const check = vi.hoisted(() =>
  vi.fn<() => Promise<DevDependencyDrift | undefined>>(),
);
const skipCheck = vi.hoisted(() => vi.fn<() => Promise<boolean>>());
const syncRead = vi.hoisted(() =>
  vi.fn(() => {
    throw new Error("A server path read dependency inputs synchronously");
  }),
);
vi.mock("../../../../scripts/dev-reload-dependencies.mjs", () => ({
  shouldSkipDevReloadPreflight: syncRead,
  checkDevDependencyDrift: syncRead,
  loadDevDependencyParsers: async () => {},
  shouldSkipDevReloadPreflightAsync: skipCheck,
  checkDevDependencyDriftAsync: check,
}));

const drift = (path: string): DevDependencyDrift => ({
  issues: [{ kind: "importer", path }],
  error: "Development dependencies are stale or missing.",
  hint: "Run pnpm install, then reload.",
});

let safeRestartService: SafeRestartService;
let routes: ReturnType<typeof createDevRoutes>;
let releaseWatch: (() => void) | undefined;

beforeEach(() => {
  vi.stubEnv(
    "YEP_DEV_SOURCE_ROOT",
    fileURLToPath(new URL("../../../..", import.meta.url)),
  );
  check.mockReset().mockResolvedValue(undefined);
  skipCheck.mockReset().mockResolvedValue(false);
  const eventBus = new EventBus();
  safeRestartService = new SafeRestartService({
    eventBus,
    getWorkerActivity: () => ({
      activeWorkers: 0,
      queueLength: 0,
      hasActiveWork: false,
    }),
    restart: vi.fn(),
  });
  routes = createDevRoutes({ eventBus, safeRestartService });
});

afterEach(() => {
  releaseWatch?.();
  releaseWatch = undefined;
  safeRestartService.dispose();
  vi.unstubAllEnvs();
  expect(syncRead).not.toHaveBeenCalled();
});

const get = async (path: string) => (await routes.request(path)).json();

it("shares one check among concurrent polls and rereads for the next without a watcher", async () => {
  const slow = Promise.withResolvers<DevDependencyDrift>();
  check.mockReturnValueOnce(slow.promise);
  const polls = Promise.all([
    get("/status"),
    get("/status"),
    get("/safe-restart"),
  ]);
  await vi.waitFor(() => expect(check).toHaveBeenCalled());
  slow.resolve(drift("first"));
  const [first, second, restart] = await polls;
  expect(first.dependencyDrift).toEqual(drift("first"));
  expect(second.dependencyDrift).toEqual(drift("first"));
  expect(restart).toMatchObject({
    canRestartNow: false,
    blockers: [{ type: "stale-dependencies", count: 1 }],
  });
  expect(check).toHaveBeenCalledTimes(1);
  expect(await get("/status")).not.toHaveProperty("dependencyDrift");
});

it("answers polls from the watched result while a check is stalled", async () => {
  check.mockResolvedValueOnce(drift("before the watch"));
  await getDevDependencyDriftAsync();
  const recheck = vi.fn();
  releaseWatch = coverDevDependencyDrift(recheck);
  // A write between that check and the watch would have gone unnoticed.
  check.mockResolvedValueOnce(drift("watched"));
  expect((await get("/status")).dependencyDrift).toEqual(drift("watched"));
  expect(recheck).not.toHaveBeenCalled();
  const stalled = Promise.withResolvers<undefined>();
  check.mockReturnValueOnce(stalled.promise);
  const stalledCheck = getDevDependencyDriftAsync();

  expect((await get("/status")).dependencyDrift).toEqual(drift("watched"));
  expect((await get("/safe-restart")).blockers).toEqual([
    { type: "stale-dependencies", count: 1 },
  ]);
  expect(recheck).toHaveBeenCalledTimes(2);
  stalled.resolve(undefined);
  await stalledCheck;
  expect(await get("/status")).not.toHaveProperty("dependencyDrift");
  expect(check).toHaveBeenCalledTimes(3);

  // A lost watch leaves nobody to refresh the result.
  releaseWatch();
  check.mockResolvedValueOnce(drift("unwatched"));
  expect((await get("/status")).dependencyDrift).toEqual(drift("unwatched"));
});

it("does not let a slow check replace the result of a later one", async () => {
  const slow = Promise.withResolvers<DevDependencyDrift>();
  check.mockReturnValueOnce(slow.promise);
  const older = getDevDependencyDriftAsync();
  await vi.waitFor(() => expect(check).toHaveBeenCalledTimes(1));
  await getDevDependencyDriftAsync();
  slow.resolve(drift("older"));
  expect(await older).toEqual(drift("older"));
  expect(getLatestDevDependencyDrift()).toBeUndefined();
});

it("keeps a check that follows a gap over a watcher check that began before it", async () => {
  const environment = Promise.withResolvers<boolean>();
  skipCheck.mockReturnValueOnce(environment.promise);
  const { signal } = new AbortController();
  const baseline = new DevDependencyBaseline("/nonexistent", signal);
  const older = baseline.takeChanges();
  await vi.waitFor(() => expect(skipCheck).toHaveBeenCalledTimes(1));

  releaseWatch = coverDevDependencyDrift();
  check.mockResolvedValueOnce(drift("after the gap"));
  expect((await get("/status")).dependencyDrift).toEqual(
    drift("after the gap"),
  );
  environment.resolve(false);
  await older;
  expect(baseline.currentDrift).toEqual(drift("after the gap"));
  expect((await get("/status")).dependencyDrift).toEqual(
    drift("after the gap"),
  );
  expect(check).toHaveBeenCalledTimes(2);
});

it("refuses an immediate restart from the current files, not the watched result", async () => {
  releaseWatch = coverDevDependencyDrift();
  await getDevDependencyDriftAsync();
  check.mockResolvedValueOnce(drift("changed"));
  const beforeRestart = vi.fn();
  const response = await createServerAdminRoutes({
    supervisor: {} as ServerAdminDeps["supervisor"],
    beforeRestart,
  }).request("/restart", { method: "POST" });
  expect(response.status).toBe(409);
  expect(await response.json()).toMatchObject({ code: "stale-dependencies" });
  expect(beforeRestart).not.toHaveBeenCalled();
});
