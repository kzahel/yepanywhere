import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";
import {
  captureProcessIdentity,
  createProviderHostToken,
  ensurePrivateProviderHostDirectory,
  readProviderHostDescriptor,
  resolveProviderHostPaths,
  resolveRollingSlotPaths,
  stopRollingProviderHosts,
  writeProviderHostDescriptor,
} from "../../../../../scripts/provider-runtime-discovery.mjs";
import { readDevRuntimeSource } from "../../../../../scripts/dev-runtime-source.mjs";
import { ProviderRuntimeHost } from "../../../../../scripts/provider-runtime-host.mjs";
import { createDevRoutes } from "../../../src/routes/dev.js";
import { createProviderHostRoutes } from "../../../src/routes/provider-host.js";
import { MockServerClaudeProvider } from "../../../src/sdk/mock.js";
import { Supervisor } from "../../../src/supervisor/Supervisor.js";
import { EventBus } from "../../../src/watcher/EventBus.js";
import { reattachProviderRuntimes } from "../../../src/server-provider-reattach.js";
import {
  closeProviderRuntimeHostRegistration,
  initializeProviderRuntimeHost,
  getProviderHostStatus,
  listHostedProviderRuntimes,
  revokeHostedAgentApiAccess,
  revokeHostedPeerAgentApiAccess,
  requestHostedProjectService,
  retainProviderRuntimeProcessGroup,
  startHostedProviderSession,
  streamProviderHostSessionTurn,
  getProviderHostSessionTurnStatus,
  interruptProviderHostSessionTurn,
} from "../../../src/sdk/providers/provider-runtime-host.js";
import {
  getActiveProviderHostId,
  getProviderHostPoolState,
  getSessionProviderHostId,
  isDiscoveryUncertain,
  sessionTurnHost,
  isSessionOnDrainingProviderHost,
  requestHost,
} from "../../../src/sdk/providers/provider-host-pool.js";
import {
  rollingHostEnvironment,
  runProviderHostRollover,
} from "../../../src/sdk/providers/provider-host-rollover.js";

const project = fileURLToPath(
  new URL("../../../../../", import.meta.url),
).slice(0, -1);
const workerPath = join(
  project,
  "packages/server/test/sdk/providers/fixtures/fake-provider-runtime-worker.mjs",
);
const digest = readDevRuntimeSource(project, "provider-host");
const slot = "r-" + digest.dependencySha256.slice(0, 8);
let root, base, rolling;
function makeHost(paths, id) {
  ensurePrivateProviderHostDirectory(paths.runtimeDir);
  const token = createProviderHostToken(paths.tokenPath);
  const isBase = id === "base";
  writeProviderHostDescriptor(paths, {
    descriptorId: id,
    hostProtocolVersion: 3,
    features: [],
    owner: captureProcessIdentity(),
    startedAt: new Date(isBase ? 0 : 1).toISOString(),
    controlSocketPath: paths.controlSocketPath,
    tokenFilePath: paths.tokenPath,
    sourceIdentity: {
      projectRoot: project,
      hostSha256: digest.entrySha256,
      ...(!isBase && { hostDependencySha256: digest.dependencySha256 }),
    },
    buildIdentity: "test",
  });
  return new ProviderRuntimeHost({
    ...paths,
    workerPath,
    token,
    rolling: !isBase,
  });
}
const launch = (id, retainedRuntimeOnly = false) =>
  startHostedProviderSession(
    "claude",
    { cwd: root, resumeSessionId: id, retainedRuntimeOnly },
    {},
  );
async function register(generation) {
  vi.stubEnv("YEP_SERVER_GENERATION", generation);
  expect(await initializeProviderRuntimeHost()).toBe(true);
}
// The original protocol 3 host counts every runtime but only lists bound,
// claimable ones. It has neither a registration snapshot nor runtimeOwnership.
function legacyBase({ transient = false } = {}) {
  base.runtimes.set("hidden", {
    state: "closing",
    providerProcessGroups: new Map(),
  });
  const handle = base.handleRequest.bind(base);
  return vi
    .spyOn(base, "handleRequest")
    .mockImplementation(async (request, socket) => {
      if (request.op === "runtimeOwnership")
        throw new Error("Unknown operation");
      const result = await handle(request, socket);
      if (request.op === "registerServer") delete result.ownership;
      if (request.op === "status") {
        delete result.closingRuntimeCount;
        result.features = result.features.filter(
          (f) => f !== "runtime-ownership",
        );
      }
      if (request.op === "list" && transient) base.runtimes.delete("hidden");
      return result;
    });
}
describe.skipIf(process.platform !== "linux")(
  "rolling provider host pool",
  () => {
    beforeEach(async () => {
      root = mkdtempSync(join(tmpdir(), "pool-"));
      base = makeHost(
        resolveProviderHostPaths({ YEP_PROVIDER_HOST_RUNTIME_DIR: root }),
        "base",
      );
      await base.start();
      vi.stubEnv("YEP_PROVIDER_RUNTIME_DIR", root);
      vi.stubEnv("YEP_PROVIDER_RUNTIME_WORKER_PATH", workerPath);
      vi.stubEnv("YEP_PROVIDER_RUNTIME_SOCKET", base.controlSocketPath);
      vi.stubEnv("YEP_PROVIDER_RUNTIME_TOKEN", base.token);
    });
    afterEach(async () => {
      vi.useRealTimers();
      base.runtimes.delete("hidden");
      closeProviderRuntimeHostRegistration();
      if (rolling) {
        await rolling.shutdown();
        rolling = undefined;
      } else await stopRollingProviderHosts(root, project);
      await base.shutdown();
      rmSync(root, { recursive: true, force: true });
      vi.unstubAllEnvs();
      vi.restoreAllMocks();
    });

    it("keeps base registration, status and list through multi-second boot stalls", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const handle = base.handleRequest.bind(base);
      vi.spyOn(base, "handleRequest").mockImplementation(
        async (request, socket) => {
          const result = await handle(request, socket);
          vi.advanceTimersByTime(5000);
          return result;
        },
      );
      await register("slow-boot");
      await expect(listHostedProviderRuntimes()).resolves.toEqual([]);
      await expect(getProviderHostStatus()).resolves.toMatchObject({
        runtimeCount: 0,
      });
    });

    it("retries mismatched legacy snapshots before promoting a new host", async () => {
      const requests = legacyBase({ transient: true });
      await register("transient");
      expect(await runProviderHostRollover({ manual: true })).toMatchObject({
        activeHostId: slot,
        deferredReason: null,
      });
      expect(requests.mock.calls.filter(([r]) => r.op === "list")).toHaveLength(
        2,
      );
      // Boots a real host process: 2.3-3.9s on five passing CI runs, and past
      // the default 5s on a sixth whose runner was about 1.5x slower.
    }, 15_000);

    it("keeps the legacy host active when it cannot expose every runtime", async () => {
      legacyBase();
      await register("hidden");
      expect(await runProviderHostRollover({ manual: true })).toMatchObject({
        activeHostId: "base",
        deferredReason: "hidden-runtime-ownership",
      });
      expect(existsSync(join(root, slot))).toBe(false);
      const session = await launch("still-on-base");
      await session.abort();
    });

    it("shares non-spawning recovery across launches and submission lookups after a failed check", async () => {
      await register("blip");
      await listHostedProviderRuntimes();
      const handle = base.handleRequest.bind(base);
      let probes = 0;
      vi.spyOn(base, "handleRequest").mockImplementation(
        async (request, socket) => {
          if (request.op === "status" && ++probes === 1)
            throw new Error("transient");
          return handle(request, socket);
        },
      );
      expect(
        (await runProviderHostRollover({ manual: true })).deferredReason,
      ).toBe("host-unavailable");
      expect(isDiscoveryUncertain()).toBe(true);
      const [session, missing] = await Promise.all([
        launch("recovered"),
        getProviderHostSessionTurnStatus("unknown"),
        getProviderHostSessionTurnStatus("other"),
      ]);
      expect(missing).toBeNull();
      expect(probes).toBe(2);
      expect(isDiscoveryUncertain()).toBe(false);
      expect(getProviderHostPoolState().deferredReason).toBeNull();
      expect(existsSync(join(root, slot))).toBe(false);
      await session.abort();
    });

    it("keeps failed recovery fenced until a turn retries after the cooldown", async () => {
      await register("cooldown");
      await listHostedProviderRuntimes();
      vi.useFakeTimers({ toFake: ["Date"] });
      const handle = base.handleRequest.bind(base);
      let probes = 0;
      vi.spyOn(base, "handleRequest").mockImplementation(
        async (request, socket) => {
          if (request.op === "status" && ++probes <= 2)
            throw new Error("offline");
          return handle(request, socket);
        },
      );
      await runProviderHostRollover({ manual: true });
      await expect(
        requestHost("launch", { sessionId: "blocked" }),
      ).rejects.toThrow("Cannot verify");
      await expect(getProviderHostSessionTurnStatus("unknown")).rejects.toThrow(
        "uncertain",
      );
      expect(probes).toBe(2);
      vi.advanceTimersByTime(2000);
      const host = await sessionTurnHost({
        submissionId: "next",
        target: { harness: "claude", providerSessionId: "next" },
      });
      expect(host.id).toBe("base");
      expect(isDiscoveryUncertain()).toBe(false);
    });

    it("drops dead slot pins and recovers on the next launch", async () => {
      const paths = resolveRollingSlotPaths(root, slot);
      rolling = makeHost(paths, slot);
      await rolling.start();
      await rolling.launch({
        providerName: "claude",
        sessionId: "lost",
        auxiliaryOwned: true,
        options: { resumeSessionId: "lost" },
        projectPath: root,
      });
      await register("lost");
      expect(getSessionProviderHostId("lost")).toBe(slot);
      await rolling.shutdown();
      rmSync(paths.runtimeDir, { recursive: true, force: true });
      await expect.poll(isDiscoveryUncertain).toBe(true);
      expect(getSessionProviderHostId("lost")).toBeUndefined();
      const resumed = await launch("lost");
      expect(getSessionProviderHostId("lost")).toBe("base");
      expect(isDiscoveryUncertain()).toBe(false);
      await resumed.abort();
    });

    it("promotes a real detached slot and reattaches both workers on the next generation", async () => {
      await register("first");
      expect(
        (await runProviderHostRollover({ autoRolloverEnabled: false }))
          .activeHostId,
      ).toBe("base");
      const incumbent = await launch("incumbent");
      const routes = createDevRoutes({ eventBus: new EventBus() });
      const trigger = async () =>
        (
          await (
            await routes.request("/provider-host/rollover", { method: "POST" })
          ).json()
        ).rollover;
      const [first, second] = await Promise.all([trigger(), trigger()]);
      expect(first).toEqual(second);
      expect(first).toMatchObject({
        activeHostId: slot,
        maxConcurrentHosts: 2,
        autoRollover: false,
        deferredReason: null,
      });
      expect(process.env.YEP_PROVIDER_RUNTIME_TOKEN).toBeUndefined();
      expect(isSessionOnDrainingProviderHost("incumbent")).toBe(true);
      expect(getSessionProviderHostId("incumbent")).toBe("base");
      await expect(
        requestHost("launch", { sessionId: "incumbent" }),
      ).rejects.toThrow("live or closing");
      const fresh = await launch("fresh");
      expect(getSessionProviderHostId("fresh")).toBe(slot);
      const api = createProviderHostRoutes();
      const status = await (await api.request("/status")).json();
      expect(status).toMatchObject({
        rolling: true,
        runtimeCount: 1,
        rollover: { activeHostId: slot },
      });
      expect(JSON.stringify(status)).not.toContain(base.token);
      const list = async () =>
        (await (await api.request("/runtimes")).json()).runtimes;
      const before = await list();
      expect(before).toMatchObject([
        { sessionId: "fresh", hostId: slot, hostRole: "active" },
        { sessionId: "incumbent", hostId: "base", hostRole: "draining" },
      ]);
      const turn = {
        submissionId: "once",
        target: { harness: "claude", providerSessionId: "incumbent" },
        message: { text: "hello" },
      };
      const send = async () =>
        Array.fromAsync(streamProviderHostSessionTurn(turn));
      expect((await send()).at(-1)).toMatchObject({ outcome: "completed" });
      expect((await send()).at(-1)).toMatchObject({ outcome: "completed" });
      expect(await getProviderHostSessionTurnStatus("once")).toMatchObject({
        outcome: "completed",
      });
      expect(await interruptProviderHostSessionTurn("once")).toMatchObject({
        requested: false,
        status: { outcome: "completed" },
      });
      await Promise.all([
        fresh.detachForServerReload(),
        incumbent.detachForServerReload(),
      ]);
      closeProviderRuntimeHostRegistration();
      await register("second");
      expect(getActiveProviderHostId()).toBe(slot);
      const reattached = [];
      expect(
        await reattachProviderRuntimes(
          {
            reactivateSession: async (_, id) => {
              reattached.push(await launch(id, true));
            },
          },
          { getEffectiveLaunchSettings: () => undefined },
        ),
      ).toBe(true);
      expect(reattached).toHaveLength(2);
      expect((await list()).map((r) => r.pid)).toEqual(
        before.map((r) => r.pid),
      );
      await Promise.all(reattached.map((s) => s.abort()));
      expect(base.runtimes.size).toBe(0);
      await stopRollingProviderHosts(root, project);
      expect(existsSync(join(root, slot))).toBe(false);
      expect(existsSync(base.controlSocketPath)).toBe(true);
      // Spawns a detached host and two workers. CI took 3,078 ms in one run
      // and passed the 5,000 ms default in run 51372221927; this is 3x that.
    }, 15_000);

    it("keeps healthy reattach independent, pins wrapper resources and bounds two populated stale hosts", async () => {
      const paths = resolveRollingSlotPaths(root, "r-11111111");
      rolling = makeHost(paths, "older");
      const desc = readProviderHostDescriptor(paths);
      desc.sourceIdentity.hostDependencySha256 = "older";
      writeProviderHostDescriptor(paths, desc);
      await rolling.start();
      await Promise.all(
        [base, rolling].map((host, i) =>
          host.launch({
            providerName: "claude",
            sessionId: "session" + i,
            auxiliaryOwned: true,
            options: { resumeSessionId: "session" + i },
            projectPath: root,
          }),
        ),
      );
      await register("multi");
      const state = await runProviderHostRollover({ manual: true });
      expect(state).toMatchObject({
        activeHostId: "r-11111111",
        deferredReason: "at-host-limit",
      });
      expect(state.hosts).toHaveLength(2);
      expect(existsSync(join(root, slot))).toBe(false);
      const gate = Promise.withResolvers();
      const healthy = Promise.withResolvers();
      const handle = base.handleRequest.bind(base);
      const baseOps = vi
        .spyOn(base, "handleRequest")
        .mockImplementation(async (request, socket) => {
          if (request.op === "list") return gate.promise;
          if (["retainProcessGroup", "projectService"].includes(request.op))
            return {};
          return handle(request, socket);
        });
      const rollingOps = vi.spyOn(rolling, "handleRequest");
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      const reattach = reattachProviderRuntimes(
        { reactivateSession: async (_, id) => healthy.resolve(id) },
        { getEffectiveLaunchSettings: () => undefined },
      );
      expect(await healthy.promise).toBe("session1");
      gate.reject(new Error("list offline"));
      expect(await reattach).toBe(false);
      expect(error).toHaveBeenCalled();
      expect(await listHostedProviderRuntimes()).toMatchObject([
        { sessionId: "session1" },
      ]);
      await requestHostedProjectService({});
      await retainProviderRuntimeProcessGroup(42);
      await revokeHostedAgentApiAccess("server");
      await revokeHostedPeerAgentApiAccess("server", "grant");
      await getProviderHostSessionTurnStatus("unknown");
      const ops = (spy) => spy.mock.calls.map(([request]) => request.op);
      for (const spy of [baseOps, rollingOps])
        expect(ops(spy)).toEqual(
          expect.arrayContaining([
            "revokeAgentApi",
            "revokePeerAgentApi",
            "sessionTurnStatus",
          ]),
        );
      for (const op of ["projectService", "retainProcessGroup"]) {
        expect(ops(baseOps)).toContain(op);
        expect(ops(rollingOps)).not.toContain(op);
      }
      expect(getProviderHostPoolState().activeHostId).toBe("r-11111111");
    });

    it("leaves an empty active slot running when its replacement exits early", async () => {
      const paths = resolveRollingSlotPaths(root, "r-33333333");
      rolling = makeHost(paths, "old");
      const stale = readProviderHostDescriptor(paths);
      stale.sourceIdentity.hostDependencySha256 = "old";
      writeProviderHostDescriptor(paths, stale);
      await rolling.start();
      await register("early-exit");
      vi.stubEnv(
        "NODE_OPTIONS",
        "--import=data:text/javascript,process.exit(17)",
      );
      expect(await runProviderHostRollover({ manual: true })).toMatchObject({
        activeHostId: "r-33333333",
        deferredReason: "host-unavailable",
      });
      expect(rolling.retired).toBe(false);
    });

    it("elects an occupied stale slot and ignores pinned base services at the cap", async () => {
      await register("collision");
      const paths = resolveRollingSlotPaths(root, slot);
      rolling = makeHost(paths, "collision");
      const stale = readProviderHostDescriptor(paths);
      stale.sourceIdentity.hostDependencySha256 = "old";
      writeProviderHostDescriptor(paths, stale);
      await rolling.start();
      await rolling.launch({
        providerName: "claude",
        sessionId: "held",
        auxiliaryOwned: true,
        options: { resumeSessionId: "held" },
        projectPath: root,
      });
      const handle = base.handleRequest.bind(base);
      vi.spyOn(base, "handleRequest").mockImplementation(
        async (request, socket) => {
          const result = await handle(request, socket);
          if (request.op === "status")
            Object.assign(result, {
              retainedProcessGroupCount: 1,
              retainedGroupCount: 1,
              projectServiceWorker: true,
            });
          return result;
        },
      );
      expect(await runProviderHostRollover({ manual: true })).toMatchObject({
        activeHostId: slot,
        deferredReason: "slot-occupied",
      });
      expect(rolling.retired).toBe(false);
    });

    it("runs automatic retirement only after reattach, then drains the last worker", async () => {
      const basePaths = resolveProviderHostPaths({
        YEP_PROVIDER_HOST_RUNTIME_DIR: root,
      });
      const current = readProviderHostDescriptor(basePaths);
      current.sourceIdentity.hostDependencySha256 = digest.dependencySha256;
      writeProviderHostDescriptor(basePaths, current);
      const paths = resolveRollingSlotPaths(root, "r-22222222");
      rolling = makeHost(paths, "old");
      const stale = readProviderHostDescriptor(paths);
      stale.sourceIdentity.hostDependencySha256 = "old";
      writeProviderHostDescriptor(paths, stale);
      await rolling.start();
      const old = await rolling.launch({
        providerName: "claude",
        sessionId: "held",
        auxiliaryOwned: true,
        options: { resumeSessionId: "held" },
        projectPath: root,
      });
      await register("auto");
      const entered = Promise.withResolvers();
      const release = Promise.withResolvers();
      const restoring = reattachProviderRuntimes(
        {
          reactivateSession: async () => {
            entered.resolve();
            await release.promise;
          },
        },
        { getEffectiveLaunchSettings: () => undefined },
        undefined,
        { getSetting: () => true, onSettingsChanged: () => {} },
      );
      await entered.promise;
      expect(rolling.retired).toBe(false);
      release.resolve();
      expect(await restoring).toBe(true);
      await expect.poll(() => rolling.retired).toBe(true);
      expect(getProviderHostPoolState()).toMatchObject({
        autoRollover: true,
        activeHostId: "base",
      });
      expect(rolling.runtimes.has(old.runtimeId)).toBe(true);
      await requestHost("terminate", { runtimeId: old.runtimeId });
      await expect.poll(() => rolling.server).toBeNull();
      expect(base.server.listening).toBe(true);
    });

    it("holds the dying owner's route until process group termination is verified", async () => {
      const paths = resolveRollingSlotPaths(root, slot);
      rolling = makeHost(paths, slot);
      await rolling.start();
      const old = await base.launch({
        providerName: "claude",
        sessionId: "owned",
        auxiliaryOwned: true,
        options: { resumeSessionId: "owned" },
        projectPath: root,
      });
      await register("closing");
      const started = Promise.withResolvers();
      const release = Promise.withResolvers();
      const terminate = base.terminateGroup;
      base.terminateGroup = async (target) => {
        started.resolve();
        await release.promise;
        await terminate(target);
      };
      const stopping = requestHost("terminate", { runtimeId: old.runtimeId });
      try {
        await started.promise;
        expect(await listHostedProviderRuntimes()).toEqual([]);
        expect(getSessionProviderHostId("owned")).toBe("base");
        await expect(
          requestHost("launch", { sessionId: "owned" }),
        ).rejects.toThrow("live or closing");
      } finally {
        release.resolve();
        await stopping;
      }
      expect(getSessionProviderHostId("owned")).toBeUndefined();
      const replacement = await launch("owned");
      expect(getSessionProviderHostId("owned")).toBe(slot);
      await replacement.abort();
    });

    it.each([false, true])(
      "moves an idle session only with verifiable draining ownership (hidden=%s)",
      async (hidden) => {
        await register("before");
        const seed = await launch("idle");
        await seed.detachForServerReload();
        closeProviderRuntimeHostRegistration();
        const paths = resolveRollingSlotPaths(root, slot);
        rolling = makeHost(paths, slot);
        await rolling.start();
        if (hidden) legacyBase();
        await register("after");
        await listHostedProviderRuntimes();
        expect(isSessionOnDrainingProviderHost("idle")).toBe(true);
        const provider = Object.assign(new MockServerClaudeProvider(), {
          runtimeOwner: "host",
          supportsNativeResumeSource: true,
          isInstalled: async () => true,
          startSession: ({ resumeSessionId, permissionMode, onToolApproval }) =>
            startHostedProviderSession(
              "claude",
              { cwd: root, resumeSessionId, permissionMode, onToolApproval },
              {},
            ),
        });
        const supervisor = new Supervisor({
          provider,
          idleTimeoutMs: -1,
          resolveNativeSessionSource: async (id) => ({
            native: { id, family: "claude", storageScope: root },
          }),
        });
        try {
          // Reattaching keeps the retained worker, as at every server reload.
          const old = await supervisor.reactivateSession(
            root,
            "idle",
            "bypassPermissions",
          );
          expect(old.pid).toBe(seed.pid);
          await expect.poll(() => old.state.type).toBe("idle");
          const abort = vi.spyOn(old, "abort");
          const sent = await supervisor.queueMessageToSession(
            "idle",
            root,
            { text: "continue" },
            undefined,
            {},
          );
          if (hidden) {
            expect(sent.success).toBe(true);
            expect(sent.process).toBe(old);
            expect(abort).not.toHaveBeenCalled();
            expect(getSessionProviderHostId("idle")).toBe("base");
            expect(rolling.runtimes.size).toBe(0);
            return;
          }
          expect(sent).toMatchObject({ success: true, restarted: true });
          expect(sent.process.pid).not.toBe(seed.pid);
          expect(getSessionProviderHostId("idle")).toBe(slot);
          expect(base.runtimes.size).toBe(0);
          expect(rolling.runtimes.size).toBe(1);
        } finally {
          await Promise.all(supervisor.getAllProcesses().map((p) => p.abort()));
          await supervisor.stopBackgroundTasks();
        }
      },
    );

    it("scrubs wrapper and generation credentials before spawning", () => {
      const paths = resolveRollingSlotPaths(root, slot);
      for (const key of [
        "YEP_DEV_WRAPPER_TOKEN",
        "YEP_SERVER_GENERATION",
        "YEP_DEV_INSTANCE_ID",
        "YEP_DEV_BIND_KEY",
        "PNPM_TEST",
        "npm_mock",
        "NODE_PATH",
        "INIT_CWD",
      ])
        vi.stubEnv(key, "secret");
      vi.stubEnv("NPM_TOKEN", "keep");
      const env = rollingHostEnvironment(paths, root);
      expect(
        Object.keys(env).filter((k) =>
          /^(YEP_DEV_WRAPPER_|YEP_SERVER_GENERATION|YEP_DEV_INSTANCE_|YEP_DEV_BIND_KEY|NODE_ENV|NODE_PATH|INIT_CWD|npm_|PNPM_|YEP_PROVIDER_RUNTIME_TOKEN$)/.test(
            k,
          ),
        ),
      ).toEqual([]);
      expect(env).toMatchObject({
        NPM_TOKEN: "keep",
        YEP_PROVIDER_HOST_RUNTIME_ROOT: root,
        YEP_PROVIDER_HOST_RUNTIME_DIR: paths.runtimeDir,
        YEP_PROVIDER_RUNTIME_DIR: paths.runtimeDir,
        YEP_PROVIDER_RUNTIME_SOCKET: paths.controlSocketPath,
        YEP_PROVIDER_RUNTIME_DESCRIPTOR: paths.descriptorPath,
        YEP_PROVIDER_RUNTIME_TOKEN_FILE: paths.tokenPath,
        YEP_PROVIDER_RUNTIME_LOCK: paths.lockPath,
        YEP_PROVIDER_RUNTIME_RECOVERY_LOCK: paths.recoveryLockPath,
        YEP_PROVIDER_RUNTIME_RECEIPTS: paths.receiptPath,
      });
    });
  },
);
