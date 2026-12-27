import { spawn } from "node:child_process";
import {
  chmod,
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { existsSync } from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { requestProviderHost } from "../../../../scripts/provider-runtime-discovery.mjs";
import {
  processGroupAlive,
  processIdentityState,
} from "../../../../scripts/provider-process-identity.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "../../../..");
const isWindows = process.platform === "win32";

/** Windows workers have a Job rather than a process group, so ask by PID. */
function workerAlive(pid) {
  if (!isWindows) return processGroupAlive(pid);
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code === "ESRCH") return false;
    throw error;
  }
}

function endpointClosed(path) {
  if (!isWindows) return !existsSync(path);
  return new Promise((resolve) => {
    const socket = createConnection(path);
    socket.once("connect", () => {
      socket.destroy();
      resolve(false);
    });
    socket.once("error", (error) => resolve(error.code === "ENOENT"));
  });
}

async function waitFor(fn) {
  const deadline = Date.now() + (isWindows ? 30_000 : 20_000);
  while (Date.now() < deadline) {
    try {
      const result = await fn();
      if (result) return result;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("Ownership barrier timed out");
}

describe.skipIf(!["linux", "darwin", "win32"].includes(process.platform))(
  "provider host terminal ownership",
  () => {
    it.each([
      // The Windows dev wrapper does not own a provider host yet.
      ...(isWindows ? [] : ["wrapper-loss"]),
      "foreground",
      ...(process.platform === "linux" ? [] : ["source-owner"]),
    ])(
      "reaps only the tree owned by %s",
      async (mode) => {
        const directory = await mkdtemp(
          join(process.platform === "darwin" ? "/tmp" : tmpdir(), "ya-owner-"),
        );
        const runtime = join(directory, "host");
        const bin = join(directory, "bin");
        const events = join(directory, "events.jsonl");
        await mkdir(bin);
        const fixture = join(here, "fixtures/dev-wrapper-child.mjs");
        if (isWindows)
          await writeFile(
            join(bin, "pnpm.cmd"),
            `@echo off\r\n"${process.execPath}" "${fixture}" %*\r\n`,
          );
        else {
          await copyFile(fixture, join(bin, "pnpm"));
          await chmod(join(bin, "pnpm"), 0o755);
        }
        // Windows names are case-insensitive; an ambient Path could win over
        // the PATH set here.
        const inherited = Object.fromEntries(
          Object.entries(process.env).filter(
            ([name]) => name.toLowerCase() !== "path",
          ),
        );
        const env = {
          ...inherited,
          PATH: `${bin}${delimiter}${process.env.PATH}`,
          PORT: "3498",
          YA_TEST_WRAPPER_EVENTS: events,
          YEP_PROVIDER_HOST_ENABLED: "true",
          YEP_PROVIDER_HOST_RUNTIME_DIR: mode === "source-owner" ? "" : runtime,
          ...(mode === "source-owner"
            ? { YEP_PROVIDER_RUNTIME_DIR: runtime }
            : {}),
          YEP_PROVIDER_RUNTIME_WORKER_PATH: join(
            here,
            "../sdk/providers/fixtures/fake-provider-runtime-worker.mjs",
          ),
        };
        const children = [];
        let output = "";
        const start = (args, ipc = false) => {
          const child = spawn(process.execPath, args, {
            cwd: root,
            env,
            stdio: ["ignore", "pipe", "pipe", ...(ipc ? ["ipc"] : [])],
            windowsHide: true,
          });
          child.stdout.on("data", (c) => {
            output += c;
          });
          child.stderr.on("data", (c) => {
            output += c;
          });
          children.push(child);
          return child;
        };
        const descriptor = async () =>
          JSON.parse(await readFile(join(runtime, "host.json"), "utf8"));
        let worker;
        let cleanupError;
        try {
          let owner;
          if (mode === "foreground") {
            owner = start(
              [join(root, "scripts/provider-runtime-host.mjs"), "--headless"],
              isWindows,
            );
            await waitFor(descriptor);
          }
          const wrapper =
            mode === "source-owner"
              ? start([
                  "--input-type=module",
                  "-e",
                  `import {attachOrStartProviderHost} from ${JSON.stringify(pathToFileURL(join(root, "scripts/attach-or-start-provider-host.mjs")).href)}; const result = await attachOrStartProviderHost(); if (result.state !== "started") throw new Error(JSON.stringify(result)); setInterval(()=>{},1000);`,
                ])
              : start([join(root, "scripts/dev.js")]);
          const host = await waitFor(descriptor);
          const recordMode = process.platform === "linux" ? 0o1600 : 0o600;
          for (const name of isWindows
            ? []
            : ["host.json", "host.lock", "token"]) {
            expect((await stat(join(runtime, name))).mode & 0o7777).toBe(
              recordMode,
            );
          }
          if (mode !== "source-owner")
            await waitFor(
              async () =>
                (await readFile(events, "utf8")).trim().split("\n").length ===
                2,
            );
          const connection = {
            controlSocketPath: host.controlSocketPath,
            token: (await readFile(join(runtime, "token"), "utf8")).trim(),
            protocolVersion: host.hostProtocolVersion,
          };
          worker = await requestProviderHost(
            connection,
            {
              op: "launch",
              auxiliaryOwned: true,
              providerName: "codex",
              projectPath: directory,
              sessionId: "ownership",
              options: {},
            },
            10_000,
          );
          expect(workerAlive(worker.processGroupId)).toBe(true);
          wrapper.kill(
            mode === "wrapper-loss" || mode === "source-owner"
              ? "SIGKILL"
              : "SIGTERM",
          );
          await waitFor(
            () => wrapper.exitCode !== null || wrapper.signalCode !== null,
          );
          if (mode === "foreground") {
            expect(
              (await requestProviderHost(connection, { op: "inventory" }))[0]
                .pid,
            ).toBe(worker.pid);
            expect(workerAlive(worker.processGroupId)).toBe(true);
            // Windows signals terminate a host before it can clean up.
            if (isWindows)
              owner.send({ type: "shutdown", reason: "test stop" });
            else owner.kill("SIGHUP");
          }
          await waitFor(() => !workerAlive(worker.processGroupId));
          await waitFor(
            async () =>
              (await endpointClosed(host.controlSocketPath)) &&
              !existsSync(join(runtime, "host.json")),
          );
          if (isWindows)
            await waitFor(() => processIdentityState(host.owner) === "absent");
        } catch (error) {
          throw new Error(`${error.stack}\n${output}`);
        } finally {
          for (const child of children)
            if (child.exitCode === null && child.signalCode === null)
              child.kill("SIGTERM");
          await Promise.all(
            children.map((child) =>
              waitFor(
                () => child.exitCode !== null || child.signalCode !== null,
              ).catch(() => child.kill("SIGKILL")),
            ),
          );
          // Fixture backend/frontend descendants have no IPC parent lease; the
          // wrapper-loss case deliberately kills their owner before it can reap them.
          if (existsSync(events))
            for (const event of (await readFile(events, "utf8"))
              .trim()
              .split("\n")
              .map(JSON.parse)) {
              try {
                process.kill(event.pid, "SIGTERM");
              } catch (error) {
                if (error.code !== "ESRCH") cleanupError ??= error;
              }
            }
          if (worker) await waitFor(() => !workerAlive(worker.processGroupId));
          await rm(directory, { recursive: true, force: true, maxRetries: 5 });
        }
        if (cleanupError) throw cleanupError;
      },
      60_000,
    );
  },
);
