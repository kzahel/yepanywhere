import { execFileSync, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import {
  mkdtemp,
  mkdir,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { requestProviderHost } from "../../../../scripts/provider-runtime-discovery.mjs";
import {
  captureProcessIdentity,
  processGroupAlive,
} from "../../../../scripts/provider-process-identity.mjs";
import {
  ensurePrivateWindowsDirectory,
  isNamedWindowsJobAlive,
} from "../../../../scripts/provider-windows-process.mjs";
import { claudeCwdProjectDirectory } from "../../src/projects/claude-project-directory.ts";
import {
  endpointClosed,
  shutdownTestWrapper,
  windowsOwnedProcessGone,
} from "./fixtures/wrapper-shutdown.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
const tsxLoader = createRequire(import.meta.url).resolve("tsx");
const preloadPath = join(
  root,
  "packages/server/test/scripts/fixtures/provider-host-preload.mjs",
);
const isWindows = process.platform === "win32";
async function freePort() {
  const server = createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}
// The first Windows assembly run exhausted 60s during cold backend startup.
async function waitFor(fn, timeout = isWindows ? 120_000 : 60_000) {
  const deadline = Date.now() + timeout;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("Assembled provider-host barrier timed out", {
    cause: lastError,
  });
}

describe.skipIf(!["linux", "darwin", "win32"].includes(process.platform))(
  "assembled production provider worker",
  () => {
    // Intel CI 43617217632 exhausted 150s, then passed unchanged in 136.4s.
    // Allow 2x that observed limit for the complete multi-restart scenario;
    // individual readiness, ownership and shutdown barriers stay bounded below.
    it("retains the original callback, provider and worker across real Hono/wrapper replacement", async () => {
      const temp = await mkdtemp(
        join(process.platform === "darwin" ? "/tmp" : tmpdir(), "ya-system-"),
      );
      // Windows TEMP can contain 8.3 aliases. Use the physical spelling for
      // both the watcher root and the preload, whose realpathSync keeps aliases
      // that Claude's async namespace lookup expands before encoding the cwd.
      const directory = isWindows ? await realpath(temp) : temp;
      const projectPath = join(directory, "project");
      await mkdir(projectPath);
      const dataDir = join(directory, "data");
      const port = await freePort();
      const vitePort = await freePort();
      const env = {
        ...process.env,
        NODE_OPTIONS: `--import ${pathToFileURL(tsxLoader).href} --import ${pathToFileURL(preloadPath).href}`,
        YA_HOST_TEST_ROOT: directory,
        YEP_DATA_DIR: dataDir,
        YEP_PROVIDER_HOST_ENABLED: "true",
        YEP_ALLOW_SUSPICIOUS_HOME: "true",
        YEP_DEV_RELOAD_SKIP_PREFLIGHT: "1",
        YEP_PROVIDER_HOST_RUNTIME_DIR: join(directory, "host"),
        CLAUDE_CONFIG_DIR: join(directory, "claude"),
        CODEX_HOME: join(directory, "codex"),
        ENABLED_PROVIDERS: "claude",
        AUTH_DISABLED: "true",
        LOG_PRETTY: "false",
        LOG_TO_FILE: "true",
        LOG_FILE_LEVEL: "info",
        PORT: String(port),
        VITE_PORT: String(vitePort),
        YEP_VITE_CACHE_DIR: join(directory, "vite", "node_modules", ".vite"),
        MAINTENANCE_PORT: "0",
        VITE_DISABLE_ONBOARDING: "true",
        VITE_DISABLE_CLI_UPDATE_NOTIFICATIONS: "true",
        NO_BACKEND_RELOAD: "true",
        USE_MOCK_SDK: "false",
      };
      for (const name of Object.keys(env))
        if (/^(npm_|PNPM_)/i.test(name)) delete env[name];
      delete env.VITEST;
      delete env.YEP_PROVIDER_RUNTIME_WORKER_PATH;
      if (isWindows) {
        // Keep the fresh profile from inheriting unrelated ACL entries from
        // the host's temporary directory before the real peer store opens it.
        ensurePrivateWindowsDirectory(dataDir);
        // The scenario drives explicit restarts, so omit the Vite and source
        // scans while Windows starts native helpers.
        const bin = join(directory, "bin");
        const server = join(root, "packages/server");
        await mkdir(bin);
        await writeFile(
          join(bin, "pnpm.cmd"),
          [
            "@echo off",
            'if "%2"=="@yep-anywhere/server" goto server',
            `"${process.execPath}" -e "setInterval(() => {}, 1000)"`,
            "exit /b %errorlevel%",
            ":server",
            "set NO_BACKEND_RELOAD=",
            `cd /d "${server}"`,
            `"${process.execPath}" --conditions=source src/index.ts`,
            "",
          ].join("\r\n"),
        );
        for (const name of Object.keys(env)) {
          if (name.toLowerCase() === "path") delete env[name];
        }
        env.PATH = `${bin}${delimiter}${process.env.PATH}`;
      }
      let output = "";
      const startWrapper = () => {
        const child = spawn(process.execPath, [join(root, "scripts/dev.js")], {
          cwd: root,
          env,
          stdio: ["ignore", "pipe", "pipe"],
        });
        child.stdout.on("data", (c) => {
          output += c;
        });
        child.stderr.on("data", (c) => {
          output += c;
        });
        return child;
      };
      let wrapper = startWrapper();
      const readDescriptor = async () =>
        JSON.parse(await readFile(join(directory, "host/host.json"), "utf8"));
      const stopWrapper = async () => {
        const descriptor = await readDescriptor().catch((error) => {
          if (error.code !== "ENOENT") throw error;
          return undefined;
        });
        const control =
          isWindows && wrapper.exitCode === null
            ? await waitFor(
                async () =>
                  JSON.parse(
                    await readFile(
                      join(directory, `wrapper-${wrapper.pid}.json`),
                      "utf8",
                    ),
                  ),
                5_000,
              )
            : undefined;
        await shutdownTestWrapper(wrapper, control);
        await waitFor(
          () => wrapper.exitCode !== null || wrapper.signalCode !== null,
          isWindows ? 25_000 : 15_000,
        );
        expect(wrapper.exitCode).toBe(0);
        if (!descriptor) return;
        await waitFor(
          () => endpointClosed(descriptor.controlSocketPath),
          5_000,
        );
        for (const path of ["host.json", "host.lock", "token"]) {
          expect(existsSync(join(directory, "host", path))).toBe(false);
        }
        if (isWindows) {
          expect(windowsOwnedProcessGone(descriptor.owner)).toBe(true);
          for (const {
            jobName,
            processGroupId,
            leaderStartTime,
          } of descriptor.processGroups) {
            expect(await isNamedWindowsJobAlive(jobName)).toBe(false);
            expect(
              windowsOwnedProcessGone({
                pid: processGroupId,
                startTime: leaderStartTime,
              }),
            ).toBe(true);
          }
        } else {
          for (const { processGroupId } of descriptor.processGroups)
            expect(processGroupAlive(processGroupId)).toBe(false);
        }
      };
      const api = async (path, body, method) => {
        const response = await fetch(`http://127.0.0.1:${port}/api${path}`, {
          method: method ?? (body === undefined ? "GET" : "POST"),
          headers: {
            "Content-Type": "application/json",
            "X-Yep-Anywhere": "true",
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          signal: AbortSignal.timeout(30_000),
        });
        if (!response.ok)
          throw new Error(
            `${path}: ${response.status} ${await response.text()}`,
          );
        return response.json();
      };
      const barriers = async () =>
        (await readFile(join(directory, "barriers.jsonl"), "utf8"))
          .trim()
          .split("\n")
          .map(JSON.parse);
      let occupied;
      let worker;
      let lastPendingStatus;
      const failures = [];
      try {
        await waitFor(() => api("/project-queue"));
        const project = await api("/projects", { path: projectPath });
        const session = await api(
          `/projects/${project.project.id}/session-creations`,
          {
            requestId: crypto.randomUUID(),
            message: "hold verify-rule",
            permissions: { deny: ["Bash(echo forbidden)"] },
            provider: "claude",
            mode: "bypassPermissions",
          },
        );
        await waitFor(async () =>
          (await barriers()).find((e) => e.type === "turn-started"),
        );
        // Cold recovery can only read the transcript in the bound namespace.
        const transcript = join(
          env.CLAUDE_CONFIG_DIR,
          "projects",
          claudeCwdProjectDirectory(await realpath(projectPath)),
          `${session.sessionId}.jsonl`,
        );
        expect(existsSync(transcript), transcript).toBe(true);
        const descriptor = await readDescriptor();
        const connection = {
          controlSocketPath: descriptor.controlSocketPath,
          token: (await readFile(join(directory, "host/token"), "utf8")).trim(),
          protocolVersion: 3,
        };
        // Inventory verifies worker identity through the native process probe,
        // bounded at 3s on macOS. Intel CI 36820386055 exhausted this helper's
        // default 1s status budget; allow 4x that observed limit for inventory.
        const inventory = () =>
          requestProviderHost(connection, { op: "inventory" }, 4_000);
        const before = await inventory();
        worker = before.runtimes?.[0] ?? before[0];
        expect(worker.pid).toBeGreaterThan(1);
        expect(worker.workerProtocolVersion).toBe(2);
        expect(worker.creation).toMatchObject({
          identity: { sessionId: session.sessionId },
          nativeSessionId: session.sessionId,
          initialInputConsumed: true,
        });
        // An older or stale controller must fail before changing host ownership.
        const claim = {
          op: "claim",
          generation: worker.attachedServerGeneration,
          sessionId: session.sessionId,
        };
        await expect(requestProviderHost(connection, claim)).rejects.toThrow(
          "exact creation identity",
        );
        await expect(
          requestProviderHost(connection, {
            ...claim,
            workerProtocolVersion: 2,
            creation: {
              ...worker.creation.identity,
              attemptId: "stale-attempt",
            },
          }),
        ).rejects.toThrow("exact creation identity");
        await expect(
          requestProviderHost(connection, {
            op: "bind",
            runtimeId: worker.runtimeId,
            sessionId: session.sessionId,
          }),
        ).rejects.toThrow("worker evidence");
        const afterRefusal = await inventory();
        expect((afterRefusal.runtimes ?? afterRefusal)[0]).toMatchObject({
          runtimeId: worker.runtimeId,
          pid: worker.pid,
          state: "attached",
          attachedServerGeneration: worker.attachedServerGeneration,
          providerSessionId: session.sessionId,
        });
        const pendingSession = await api(
          `/projects/${project.project.id}/session-creations`,
          {
            requestId: crypto.randomUUID(),
            message: "defer-confirmation",
            provider: "claude",
            mode: "bypassPermissions",
          },
        );
        await waitFor(async () =>
          (await barriers()).some(
            (row) =>
              row.type === "input-pulled-unconfirmed" &&
              row.id === pendingSession.sessionId,
          ),
        );
        const pendingInventory = await inventory();
        const pendingWorker = (
          pendingInventory.runtimes ?? pendingInventory
        ).find((row) => row.sessionId === pendingSession.sessionId);
        expect(pendingWorker.creation.initialInputConsumed).toBe(false);
        await api(
          `/sessions/${session.sessionId}/mode`,
          { mode: "default" },
          "PUT",
        );
        const backlog = await api(`/projects/${project.project.id}/queue`, {
          target: { type: "existing-session", sessionId: session.sessionId },
          message: { text: "project backlog after patient work" },
        });
        const patient = await api(`/sessions/${session.sessionId}/messages`, {
          message: "patient backlog across reload",
          deferred: true,
          tempId: "reload-patient",
          messageMetadata: { deliveryIntent: "patient", patienceSeconds: 3600 },
        });
        expect(patient.deferredMessages).toHaveLength(1);
        const oldGeneration = worker.attachedServerGeneration;
        // Stop Hono consumption at the actual detach boundary. The worker emits
        // output and asks for approval while no replacement owns its callback.
        await api("/server/restart", {});
        await waitFor(async () => {
          const list = await inventory();
          return (list.runtimes?.[0] ?? list[0])?.state === "detached";
        });
        await writeFile(join(directory, "emit-detached"), "go");
        await waitFor(async () => {
          const list = await inventory();
          const current = list.runtimes?.[0] ?? list[0];
          const pending = (list.runtimes ?? list).find(
            (row) => row.sessionId === pendingSession.sessionId,
          );
          return (
            current?.attachedServerGeneration &&
            current.attachedServerGeneration !== oldGeneration &&
            pending?.attachedServerGeneration &&
            pending.attachedServerGeneration !== oldGeneration
          );
        });
        // Reattachment happens during startup, before Hono binds its HTTP
        // listener. Host ownership alone is not an HTTP readiness barrier.
        await waitFor(() => api("/project-queue"));
        expect(
          (await barriers()).filter(
            (event) => event.type === "reloadInProgress",
          ),
        ).toHaveLength(2);
        expect(
          await readFile(join(dataDir, "logs/server.log"), "utf8"),
        ).toContain("[Shutdown] Cleanup complete, exiting");
        expect((await api("/project-queue")).dispatchState).toEqual({
          status: "running",
        });
        const recoveredQueue = (
          await api(
            `/projects/${project.project.id}/sessions/${session.sessionId}`,
          )
        ).deferredMessages;
        expect(recoveredQueue).toEqual([
          expect.objectContaining({
            tempId: "reload-patient",
            status: "queued",
          }),
        ]);
        await api(
          `/sessions/${session.sessionId}/deferred/reload-patient`,
          undefined,
          "DELETE",
        );
        await api(
          `/projects/${project.project.id}/queue/${backlog.item.id}`,
          undefined,
          "DELETE",
        );
        const pendingStatus = await api(
          `/projects/${project.project.id}/sessions/${pendingSession.sessionId}`,
        );
        expect(pendingStatus.session.creation).toMatchObject({
          state: "uncertain",
          delivery: "uncertain",
        });
        await writeFile(join(directory, "confirm-initial"), "confirm");
        await waitFor(async () => {
          const status = await api(
            `/projects/${project.project.id}/sessions/${pendingSession.sessionId}`,
          );
          lastPendingStatus = status;
          return status.session.creation?.delivery === "consumed";
        });
        await waitFor(async () => {
          const value = await api(`/sessions/${session.sessionId}/process`);
          return JSON.stringify(value).includes("waiting-input") && value;
        });
        const pending = (
          await api(`/sessions/${session.sessionId}/pending-input`)
        ).request;
        expect(pending?.id ?? pending?.requestId).toBeTruthy();
        await api(`/sessions/${session.sessionId}/input`, {
          requestId: pending.id ?? pending.requestId,
          response: "approve",
        });
        await waitFor(async () =>
          (await barriers()).find(
            (e) => e.type === "turn-complete" && e.id === session.sessionId,
          ),
        );
        await api(`/sessions/${session.sessionId}/messages`, {
          message: "second turn",
        });
        await waitFor(
          async () =>
            (await barriers()).filter(
              (e) => e.type === "turn-complete" && e.id === session.sessionId,
            ).length === 2,
        );
        const facts = await barriers();
        expect(
          facts.find(
            (event) =>
              event.type === "restricted-approval" &&
              event.id === session.sessionId,
          )?.result.behavior,
        ).toBe("deny");
        expect(
          facts.filter(
            (e) => e.type === "provider-started" && e.id === session.sessionId,
          ),
        ).toHaveLength(1);
        expect(
          facts.filter(
            (e) =>
              e.type === "provider-started" &&
              e.id === pendingSession.sessionId,
          ),
        ).toHaveLength(1);
        expect(
          facts.filter(
            (e) =>
              e.type === "turn-started" && e.id === pendingSession.sessionId,
          ),
        ).toHaveLength(1);
        expect(facts.find((e) => e.type === "approval-resolved").pid).toBe(
          worker.pid,
        );
        const providerIdentities = isWindows
          ? facts
              .filter((event) => event.type === "provider-started")
              .map((event) => captureProcessIdentity(event.providerPid))
          : [];
        const after = await inventory();
        expect((after.runtimes?.[0] ?? after[0]).pid).toBe(worker.pid);
        expect(
          facts.filter(
            (e) => e.type === "module" && e.target.endsWith("/src/index.ts"),
          ).length,
        ).toBeGreaterThanOrEqual(2);
        // An orderly full wrapper/host stop has no surviving provider worker.
        // Its successor must reactivate the conversation and restore the queue.
        await waitFor(
          async () =>
            (await api(`/sessions/${pendingSession.sessionId}/process`)).process
              ?.state === "idle",
        );
        await api(`/sessions/${session.sessionId}/messages`, {
          message: "patient across full restart",
          deferred: true,
          tempId: "cold-patient",
          messageMetadata: { deliveryIntent: "patient", patienceSeconds: 3600 },
        });
        await api(`/projects/${project.project.id}/queue`, {
          target: { type: "existing-session", sessionId: session.sessionId },
          message: { text: "project after cold restart" },
        });
        await stopWrapper();
        for (const identity of providerIdentities) {
          expect(windowsOwnedProcessGone(identity)).toBe(true);
        }
        expect(
          existsSync(join(directory, "data/queue-restart-handoff.json")),
        ).toBe(true);
        wrapper = startWrapper();
        await waitFor(() => api("/project-queue"));
        expect((await api("/project-queue")).dispatchState).toEqual({
          status: "running",
        });
        const coldStatus = await api(
          `/projects/${project.project.id}/sessions/${session.sessionId}`,
        );
        expect(coldStatus.deferredMessages).toEqual([
          expect.objectContaining({ tempId: "cold-patient", status: "queued" }),
        ]);
        expect(
          (await barriers()).filter(
            (e) => e.type === "provider-started" && e.id === session.sessionId,
          ),
        ).toHaveLength(2);
        // Stopping an active non-surviving turn must not authorize replay.
        const interrupted = await api(
          `/projects/${project.project.id}/session-creations`,
          {
            requestId: crypto.randomUUID(),
            message: "hold",
            provider: "claude",
            mode: "default",
          },
        );
        await waitFor(
          async () =>
            (await api(`/sessions/${interrupted.sessionId}/process`)).process
              ?.state === "waiting-input",
        );
        await stopWrapper();
        expect(
          existsSync(join(directory, "data/queue-restart-handoff.json")),
        ).toBe(false);
        wrapper = startWrapper();
        await waitFor(() => api("/project-queue"));
        expect((await api("/project-queue")).dispatchState).toMatchObject({
          status: "paused",
          reason: "restart",
        });
        const interruptedStatus = await api(
          `/projects/${project.project.id}/sessions/${session.sessionId}`,
        );
        expect(interruptedStatus.deferredMessages).toEqual([
          expect.objectContaining({
            tempId: "cold-patient",
            status: "paused-after-restart",
          }),
        ]);
        expect(
          (await api(`/sessions/${session.sessionId}/process`)).process,
        ).toBeNull();
        const recoveredItem = interruptedStatus.deferredMessages[0];
        await api(
          `/sessions/${session.sessionId}/recovered-queue/${recoveredItem.id}/resume`,
          {},
        );
        await api("/project-queue/resume", {});
        await stopWrapper();
        expect(
          existsSync(join(directory, "data/queue-restart-handoff.json")),
        ).toBe(true);
        // A successor that cannot bind must neither start queued work nor
        // grant another successor permission to continue it.
        occupied = createServer();
        await new Promise((resolve) =>
          occupied.listen(port, "127.0.0.1", resolve),
        );
        const beforeFailedStart = (await barriers()).filter(
          (e) => e.type === "provider-started",
        ).length;
        const outputStart = output.length;
        wrapper = startWrapper();
        await waitFor(() =>
          output.slice(outputStart).includes(`Port ${port} is already in use`),
        );
        await stopWrapper();
        expect(
          (await barriers()).filter((e) => e.type === "provider-started"),
        ).toHaveLength(beforeFailedStart);
        expect(
          existsSync(join(directory, "data/queue-restart-handoff.json")),
        ).toBe(false);
        await new Promise((resolve) => occupied.close(resolve));
        occupied = undefined;
        wrapper = startWrapper();
        await waitFor(() => api("/project-queue"));
        expect((await api("/project-queue")).dispatchState).toMatchObject({
          status: "paused",
          reason: "restart",
        });
        expect(
          (await api(`/sessions/${session.sessionId}/process`)).process,
        ).toBeNull();
      } catch (error) {
        failures.push(
          new Error(
            `${error.stack}\n${JSON.stringify({ lastPendingStatus, barriers: await barriers().catch(() => []) }, null, 2)}\n${output.slice(-16000)}`,
            { cause: error },
          ),
        );
      }
      try {
        if (occupied) await new Promise((resolve) => occupied.close(resolve));
        try {
          if (wrapper.exitCode === null && wrapper.signalCode === null)
            await stopWrapper();
        } catch (error) {
          if (wrapper.exitCode === null && wrapper.signalCode === null) {
            if (isWindows) {
              execFileSync(
                "taskkill.exe",
                ["/PID", String(wrapper.pid), "/T", "/F"],
                {
                  windowsHide: true,
                  stdio: "ignore",
                },
              );
            } else wrapper.kill("SIGKILL");
          }
          await waitFor(
            () => wrapper.exitCode !== null || wrapper.signalCode !== null,
            5_000,
          );
          failures.push(error);
        }
      } finally {
        await rm(directory, { recursive: true, force: true, maxRetries: 5 });
      }
      if (failures.length === 1) throw failures[0];
      if (failures.length > 1)
        throw new AggregateError(failures, failures[0].message);
    }, 300_000);
  },
);
