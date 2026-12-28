import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import {
  chmod,
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
  readdir,
  symlink,
} from "node:fs/promises";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { attachOrStartProviderHost } from "../../../../scripts/attach-or-start-provider-host.mjs";
import { requestProviderHost } from "../../../../scripts/provider-runtime-discovery.mjs";
import { readDevRuntimeSource } from "../../../../scripts/dev-runtime-source.mjs";
import { shutdownTestWrapper } from "./fixtures/wrapper-shutdown.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "../../../..");
const isWindows = process.platform === "win32";

async function fixturePnpmEnv(bin) {
  await mkdir(bin);
  const fixture = join(here, "fixtures/dev-wrapper-child.mjs");
  if (isWindows) {
    await writeFile(
      join(bin, "pnpm.cmd"),
      `@echo off\r\n"${process.execPath}" "${fixture}" %*\r\n`,
    );
  } else {
    await copyFile(fixture, join(bin, "pnpm"));
    await chmod(join(bin, "pnpm"), 0o755);
  }
  return {
    ...Object.fromEntries(
      Object.entries(process.env).filter(
        ([key]) => key.toLowerCase() !== "path",
      ),
    ),
    PATH: `${bin}${delimiter}${process.env.PATH}`,
    YEP_ALLOW_SUSPICIOUS_HOME: "true",
  };
}

async function readEvents(path) {
  try {
    return (await readFile(path, "utf8")).trim().split("\n").map(JSON.parse);
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
}

async function stopFixtureWrapper(wrapper, eventsFile) {
  const connection = (await readEvents(eventsFile)).find(
    (event) => event.port && event.token,
  );
  try {
    await shutdownTestWrapper(wrapper, connection);
  } catch (error) {
    if (isWindows && wrapper.exitCode === null && wrapper.signalCode === null) {
      execFileSync("taskkill.exe", ["/PID", String(wrapper.pid), "/T", "/F"], {
        windowsHide: true,
        stdio: "ignore",
        timeout: 10_000,
      });
    }
    throw error;
  }
}

function reload(
  { port, token, httpPort },
  request = { op: "reload" },
  commit = false,
) {
  return new Promise((resolveRequest, reject) => {
    const socket = createConnection({ host: "127.0.0.1", port: Number(port) });
    socket.setEncoding("utf8");
    socket.setTimeout(15000, () =>
      socket.destroy(new Error("reload timed out")),
    );
    let response = "";
    socket.on("error", reject);
    socket.on("connect", () => {
      const line = `${JSON.stringify({ token, ...request })}\n`;
      if (request.op === "safeReload") socket.write(line);
      else socket.end(line);
    });
    socket.on("data", (chunk) => {
      response += chunk;
      if (commit && response.includes("\n") && JSON.parse(response).ok) {
        socket.end(`${JSON.stringify({ token, op: "commitSafeReload" })}\n`);
      }
    });
    socket.on("end", () => {
      try {
        const result = JSON.parse(response);
        if (commit && result.ok) {
          void fetch(`http://127.0.0.1:${httpPort}/fixture/safe-exit`).then(
            () => resolveRequest(result),
            reject,
          );
        } else resolveRequest(result);
      } catch (error) {
        reject(error);
      }
    });
  });
}

async function makeReloadCheckout(directory) {
  const checkout = join(directory, "checkout");
  const placeSource = isWindows ? copyFile : symlink;
  const entry = join(checkout, "packages/server/src/index.ts");
  await mkdir(join(checkout, "scripts"), { recursive: true });
  await mkdir(join(checkout, "packages/client/src"), { recursive: true });
  await mkdir(join(checkout, "packages/shared"), { recursive: true });
  await mkdir(dirname(entry), { recursive: true });
  await mkdir(join(checkout, "node_modules/.pnpm"), { recursive: true });
  const baseLock = `lockfileVersion: '9.0'
importers:
  .: {}
  packages/client: {}
  packages/server: {}
  packages/shared: {}
`;
  for (const folder of [
    "",
    "packages/client",
    "packages/server",
    "packages/shared",
  ]) {
    await writeFile(
      join(checkout, folder, "package.json"),
      '{"type":"module"}',
    );
  }
  await writeFile(join(checkout, "pnpm-lock.yaml"), baseLock);
  await writeFile(join(checkout, "node_modules/.pnpm/lock.yaml"), baseLock);
  await writeFile(entry, "export {};");
  await writeFile(join(checkout, "packages/client/src/app.js"), "before");
  await copyFile(
    join(root, "scripts/dev.js"),
    join(checkout, "scripts/dev.js"),
  );
  const host = "scripts/provider-runtime-host.mjs";
  const sources = new Set([
    ...readDevRuntimeSource(root, "wrapper").paths,
    ...readDevRuntimeSource(root, "provider-host").paths,
    "scripts/dev-reload-preflight.mjs",
  ]);
  sources.delete("scripts/dev.js");
  sources.delete(host);
  await copyFile(join(root, host), join(checkout, host));
  for (const name of sources) {
    const target = join(checkout, name);
    await mkdir(dirname(target), { recursive: true });
    await placeSource(join(root, name), target);
  }
  for (const name of isWindows
    ? ["tsx", "typescript", "esbuild", "yaml", "semver"]
    : ["tsx"]) {
    await symlink(
      await realpath(join(root, "node_modules", name)),
      join(checkout, "node_modules", name),
      isWindows ? "junction" : "dir",
    );
  }
  return { checkout, entry, baseLock };
}

// Preloaded into the real host. `crash` dies right after publishing and sending
// `ready`; `hold` owns the host lock but publishes only once a gate file exists;
// `mark-exit` records when the host is gone.
const HOST_FAULT = `
import { existsSync, writeFileSync, writeSync } from "node:fs";
import { Server } from "node:net";
import { join } from "node:path";
const mode = process.env.YA_TEST_HOST_FAULT;
const directory = process.env.YA_TEST_HOST_FAULT_DIR;
if (/provider-runtime-host\\.mjs$/.test(process.argv[1] ?? "")) {
  if (mode === "crash") {
    const write = process.stdout.write;
    process.stdout.write = function (chunk, ...rest) {
      if (!String(chunk).includes("host listening"))
        return write.call(this, chunk, ...rest);
      writeSync(2, "first stderr line".padEnd(9000, ".") + "\\n");
      writeSync(2, "fixture crash at " + Date.now() + "\\n");
      process.exit(1);
    };
  } else if (mode === "hold") {
    const listen = Server.prototype.listen;
    Server.prototype.listen = function (...args) {
      const timer = setInterval(() => {
        if (!existsSync(join(directory, "gate"))) return;
        clearInterval(timer);
        listen.apply(this, args);
      }, 25);
      return this;
    };
  } else if (mode === "mark-exit") {
    process.on("exit", () =>
      writeFileSync(join(directory, "exit-" + process.pid), ""));
  }
}
`;

async function hostFaultFixture() {
  const directory = await mkdtemp(
    join(process.platform === "darwin" ? "/tmp" : tmpdir(), "ya-host-fault-"),
  );
  const fault = join(directory, "fault.mjs");
  await writeFile(fault, HOST_FAULT);
  const eventsFile = join(directory, "events.jsonl");
  const runtime = join(directory, "host");
  const base = await fixturePnpmEnv(join(directory, "bin"));
  const env = (mode) => ({
    ...base,
    NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --import=${pathToFileURL(fault).href}`,
    PORT: "3498",
    YA_TEST_HOST_FAULT: mode,
    YA_TEST_HOST_FAULT_DIR: directory,
    YA_TEST_WRAPPER_EVENTS: eventsFile,
    YEP_PROVIDER_HOST_ENABLED: "true",
    YEP_PROVIDER_HOST_RUNTIME_DIR: runtime,
    YEP_PROVIDER_RUNTIME_WORKER_PATH: join(
      here,
      "../sdk/providers/fixtures/fake-provider-runtime-worker.mjs",
    ),
  });
  return { directory, env, eventsFile, runtime };
}

function startScript(name, args, env, ipc = false) {
  const child = spawn(
    process.execPath,
    [join(root, "scripts", name), ...args],
    {
      cwd: root,
      env,
      stdio: ["ignore", "pipe", "pipe", ...(ipc ? ["ipc"] : [])],
      windowsHide: true,
    },
  );
  const started = { child, output: "", exited: once(child, "exit") };
  for (const stream of [child.stdout, child.stderr])
    stream.on("data", (chunk) => {
      started.output += chunk;
    });
  return started;
}

async function servedPid(event) {
  const response = await fetch(`http://127.0.0.1:${event.httpPort}/health`);
  return response.json();
}

describe.skipIf(!["linux", "darwin", "win32"].includes(process.platform))(
  "development wrapper reload",
  () => {
    it("builds before replacing the backend and retains the last client on failure", async () => {
      const directory = await mkdtemp(join(tmpdir(), "ya-built-client-test-"));
      const bin = join(directory, "bin");
      const eventsFile = join(directory, "events.jsonl");
      const fixtureEnv = await fixturePnpmEnv(bin);
      const { checkout } = await makeReloadCheckout(directory);
      const wrapper = spawn(
        process.execPath,
        [join(checkout, "scripts/dev.js"), "--built-client"],
        {
          cwd: root,
          env: {
            ...fixtureEnv,
            PORT: "3497",
            YA_TEST_WRAPPER_EVENTS: eventsFile,
            YEP_PROVIDER_HOST_ENABLED: "false",
          },
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      let output = "";
      wrapper.stdout.on("data", (chunk) => {
        output += chunk;
      });
      wrapper.stderr.on("data", (chunk) => {
        output += chunk;
      });
      const servers = async () =>
        (await readEvents(eventsFile)).filter(
          (event) => event.role === "server",
        );
      try {
        await expect
          .poll(async () => (await servers()).length, { timeout: 10000 })
          .toBe(1);
        const first = (await servers())[0];
        expect(first.nodeEnv).toBe("production");
        expect(
          await readFile(join(first.distPath, "index.html"), "utf8"),
        ).toContain("built");
        const firstAssets = await readdir(join(first.distPath, "assets"));
        expect(await reload(first)).toEqual({ ok: true });
        await expect
          .poll(async () => (await servers()).length, { timeout: 10000 })
          .toBe(2);
        const unchanged = (await servers())[1];
        expect(unchanged.distPath).toBe(first.distPath);
        expect(
          (await readEvents(eventsFile)).filter(
            (event) => event.role === "build",
          ),
        ).toHaveLength(1);
        expect(output).toContain("Reused unchanged bundled client");
        await writeFile(join(checkout, "packages/client/src/app.js"), "after");
        await writeFile(`${eventsFile}.fail`, "fail build");
        expect(await reload(unchanged)).toMatchObject({
          ok: false,
          code: "client-build-failed",
        });
        expect(await servedPid(unchanged)).toBe(unchanged.pid);
        expect(await servers()).toHaveLength(2);
        expect(() => process.kill(unchanged.pid, 0)).not.toThrow();
        await rm(`${eventsFile}.fail`);
        expect(await reload(unchanged)).toEqual({ ok: true });
        await expect
          .poll(async () => (await servers()).length, { timeout: 10000 })
          .toBe(3);
        const second = (await servers())[2];
        expect(second.distPath).not.toBe(first.distPath);
        expect(await readdir(join(second.distPath, "assets"))).toEqual(
          expect.arrayContaining(firstAssets),
        );
        expect(() => process.kill(first.pid, 0)).toThrow();
        expect(
          (await readEvents(eventsFile)).some(
            (event) => event.role === "client",
          ),
        ).toBe(false);
        await expect
          .poll(async () => {
            try {
              await readdir(first.distPath);
              return true;
            } catch (error) {
              if (error.code === "ENOENT") return false;
              throw error;
            }
          })
          .toBe(false);
      } catch (error) {
        throw new Error(`${error.message}\n${output}`, { cause: error });
      } finally {
        await stopFixtureWrapper(wrapper, eventsFile);
        await expect
          .poll(() => wrapper.exitCode ?? wrapper.signalCode, {
            timeout: 10000,
          })
          .not.toBeNull();
        for (const event of await readEvents(eventsFile)) {
          expect(() => process.kill(event.pid, 0)).toThrow();
          if (event.distPath)
            await expect(readdir(event.distPath)).rejects.toMatchObject({
              code: "ENOENT",
            });
        }
        await rm(directory, { recursive: true });
      }
    }, 30000);

    it.each(["disabled policy", "watch mode"])(
      "preserves the backend provider-host policy in %s",
      async (mode) => {
        const directory = await mkdtemp(
          join(
            process.platform === "darwin" ? "/tmp" : tmpdir(),
            "ya-dev-no-provider-host-",
          ),
        );
        const bin = join(directory, "bin");
        const runtime = join(directory, "host");
        const eventsFile = join(directory, "events.jsonl");
        const fixtureEnv = await fixturePnpmEnv(bin);
        const wrapper = spawn(
          process.execPath,
          [
            join(root, "scripts/dev.js"),
            mode === "watch mode" ? "--watch" : "--no-frontend-reload",
          ],
          {
            cwd: root,
            env: {
              ...fixtureEnv,
              PORT: "3498",
              YA_TEST_WRAPPER_EVENTS: eventsFile,
              YEP_PROVIDER_HOST_ENABLED: String(mode === "watch mode"),
              YEP_PROVIDER_HOST_RUNTIME_DIR: runtime,
            },
            stdio: ["ignore", "pipe", "pipe"],
          },
        );
        let output = "";
        wrapper.stdout.on("data", (chunk) => {
          output += chunk;
        });
        wrapper.stderr.on("data", (chunk) => {
          output += chunk;
        });
        try {
          await expect
            .poll(async () => (await readEvents(eventsFile)).length, {
              timeout: 10000,
            })
            .toBe(2);
          const enabled = mode === "watch mode" && !isWindows;
          expect(output).toContain(
            `Provider host: ${enabled ? "ENABLED" : "DISABLED"}`,
          );
          expect(
            (await readEvents(eventsFile)).find(
              (event) => event.role === "server",
            ).providerHostEnabled,
          ).toBe(String(enabled));
          expect(() => process.kill(wrapper.pid, 0)).not.toThrow();
          await expect(
            readFile(join(runtime, "host.json"), "utf8"),
          ).rejects.toMatchObject({ code: "ENOENT" });
        } catch (error) {
          throw new Error(`${error.message}\n${output}`, { cause: error });
        } finally {
          await stopFixtureWrapper(wrapper, eventsFile);
          await expect
            .poll(() => wrapper.exitCode ?? wrapper.signalCode, {
              timeout: isWindows ? 25_000 : 10_000,
            })
            .not.toBeNull();
          for (const event of await readEvents(eventsFile)) {
            expect(() => process.kill(event.pid, 0)).toThrow();
          }
          await rm(directory, { recursive: true });
        }
      },
      30000,
    );

    it("replaces frontend and backend while preserving a live provider worker", async () => {
      const directory = await mkdtemp(
        join(
          process.platform === "darwin" ? "/tmp" : tmpdir(),
          "ya-dev-reload-",
        ),
      );
      const bin = join(directory, "bin");
      const runtime = join(directory, "host");
      const eventsFile = join(directory, "events.jsonl");
      const fixtureEnv = await fixturePnpmEnv(bin);
      const { checkout, entry, baseLock } = await makeReloadCheckout(directory);
      const wrapper = spawn(
        process.execPath,
        [join(checkout, "scripts/dev.js"), "--no-frontend-reload"],
        {
          cwd: root,
          env: {
            ...fixtureEnv,
            YEP_DEV_RELOAD_SKIP_PREFLIGHT: undefined,
            PORT: "3499",
            YA_TEST_WRAPPER_EVENTS: eventsFile,
            YEP_PROVIDER_HOST_ENABLED: "true",
            YEP_PROVIDER_HOST_RUNTIME_DIR: runtime,
            YEP_PROVIDER_RUNTIME_WORKER_PATH: join(
              here,
              "../sdk/providers/fixtures/fake-provider-runtime-worker.mjs",
            ),
          },
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      let output = "";
      wrapper.stdout.on("data", (chunk) => {
        output += chunk;
      });
      wrapper.stderr.on("data", (chunk) => {
        output += chunk;
      });
      try {
        await expect
          .poll(async () => (await readEvents(eventsFile)).length, {
            timeout: isWindows ? 40_000 : 10_000,
          })
          .toBe(2);
        const before = await readEvents(eventsFile);
        const descriptor = JSON.parse(
          await readFile(join(runtime, "host.json"), "utf8"),
        );
        const connection = {
          controlSocketPath: descriptor.controlSocketPath,
          token: (await readFile(join(runtime, "token"), "utf8")).trim(),
          protocolVersion: descriptor.hostProtocolVersion,
        };
        const worker = await requestProviderHost(
          connection,
          {
            op: "launch",
            auxiliaryOwned: true,
            providerName: "codex",
            projectPath: directory,
            sessionId: "reload-worker",
            options: {},
          },
          isWindows ? 15_000 : 5_000,
        );
        expect(worker.pid).toBeGreaterThan(1);
        const backend = before.find((event) => event.role === "server");
        const frontend = before.find((event) => event.role === "client");
        const desired = `overrides:\n  example: 1.0.0\n${baseLock}`;
        await writeFile(join(checkout, "pnpm-lock.yaml"), desired);
        expect(await reload(backend)).toMatchObject({
          ok: false,
          code: "stale-dependencies",
          hint: expect.stringContaining("pnpm setup:core"),
        });
        expect(await servedPid(backend)).toBe(backend.pid);
        expect(await servedPid(frontend)).toBe(frontend.pid);
        await writeFile(
          join(checkout, "node_modules/.pnpm/lock.yaml"),
          desired,
        );

        await writeFile(entry, 'import "missing-backend-package/unstable";');
        expect(await reload(backend)).toMatchObject({
          ok: false,
          code: "backend-preflight-failed",
          error: expect.stringContaining("missing-backend-package/unstable"),
        });
        expect(
          await reload(backend, {
            op: "safeReload",
            generation: backend.generation,
            pid: backend.pid,
          }),
        ).toMatchObject({ ok: false, code: "backend-preflight-failed" });
        expect(await servedPid(backend)).toBe(backend.pid);
        expect(await servedPid(frontend)).toBe(frontend.pid);
        expect(await readEvents(eventsFile)).toHaveLength(2);
        expect(
          await requestProviderHost(connection, { op: "inventory" }),
        ).toEqual([expect.objectContaining({ pid: worker.pid })]);
        await writeFile(entry, "export {};");
        const responses = await Promise.all([reload(backend), reload(backend)]);
        expect(responses.every((response) => response.ok)).toBe(true);
        await expect
          .poll(
            async () =>
              (await readEvents(eventsFile)).filter(
                (event) => event.role === "server",
              ).length,
            { timeout: 10000 },
          )
          .toBe(2);
        await expect
          .poll(
            async () =>
              (await readEvents(eventsFile)).filter(
                (event) => event.role === "client",
              ).length,
            { timeout: 2000 },
          )
          .toBe(2);
        const after = await readEvents(eventsFile);
        for (const role of ["server", "client"]) {
          const pids = after
            .filter((event) => event.role === role)
            .map((event) => event.pid);
          expect(new Set(pids).size).toBe(2);
          expect(() => process.kill(pids[0], 0)).toThrow();
        }
        expect(
          JSON.parse(await readFile(join(runtime, "host.json"), "utf8")),
        ).toMatchObject({
          descriptorId: descriptor.descriptorId,
          owner: descriptor.owner,
          startedAt: descriptor.startedAt,
        });
        const inventory = await requestProviderHost(connection, {
          op: "inventory",
        });
        expect(inventory).toEqual([
          expect.objectContaining({
            pid: worker.pid,
            sessionId: "reload-worker",
          }),
        ]);
        expect(() => process.kill(worker.pid, 0)).not.toThrow();
        // A frontend crash must not turn a recoverable reload into provider loss.
        process.kill(
          after.filter((event) => event.role === "client").at(-1).pid,
          "SIGTERM",
        );
        await expect
          .poll(() => output)
          .toContain("backend and provider host remain running");
        expect(wrapper.exitCode ?? wrapper.signalCode).toBeNull();
        await writeFile(
          join(checkout, "node_modules/.pnpm/lock.yaml"),
          baseLock,
        );
        await writeFile(entry, 'import "missing-backend-package/unstable";');
        await writeFile(
          join(checkout, ".env"),
          "YEP_DEV_RELOAD_SKIP_PREFLIGHT=1\n",
        );
        if (!isWindows) {
          wrapper.kill("SIGHUP");
          await expect
            .poll(
              async () =>
                (await readEvents(eventsFile)).filter(
                  (event) => event.role === "client",
                ).length,
              { timeout: 10000 },
            )
            .toBe(3);
        } else {
          const incumbent = after
            .filter((event) => event.role === "server")
            .at(-1);
          expect(
            await reload(
              incumbent,
              {
                op: "safeReload",
                generation: incumbent.generation,
                pid: incumbent.pid,
              },
              true,
            ),
          ).toEqual({ ok: true });
        }
        await expect
          .poll(
            async () =>
              (await readEvents(eventsFile)).filter(
                (event) => event.role === "server",
              ).length,
            { timeout: 10_000 },
          )
          .toBe(3);
        const bypassed = (await readEvents(eventsFile))
          .filter((event) => event.role === "server")
          .at(-1);
        await rm(join(checkout, ".env"));
        expect(await reload(bypassed)).toMatchObject({
          ok: false,
          code: "stale-dependencies",
        });
        expect(await servedPid(bypassed)).toBe(bypassed.pid);

        expect(
          await requestProviderHost(connection, { op: "inventory" }),
        ).toEqual(inventory);
      } catch (error) {
        throw new Error(`${error.message}\n${output}`, { cause: error });
      } finally {
        await stopFixtureWrapper(wrapper, eventsFile);
        await expect
          .poll(() => wrapper.exitCode ?? wrapper.signalCode, {
            timeout: 10000,
          })
          .not.toBeNull();
        for (const event of await readEvents(eventsFile)) {
          expect(() => process.kill(event.pid, 0)).toThrow();
        }
        await rm(directory, { recursive: true });
      }
    }, 60_000);

    // Waiting out the status deadline instead takes 10 to 40 seconds.
    const FAIL_FAST_MS = 3_000;

    it.each(["attach-or-start-provider-host.mjs", "dev.js"])(
      "%s reports a host that dies right after ready",
      async (launcher) => {
        const { directory, env } = await hostFaultFixture();
        let wrapper;
        try {
          let report;
          let output = "";
          let failedAt;
          if (launcher === "dev.js") {
            wrapper = startScript(
              launcher,
              ["--no-frontend-reload"],
              env("crash"),
            );
            await expect
              .poll(() => wrapper.output, { timeout: 40_000, interval: 20 })
              .toContain("[Startup]");
            failedAt = Date.now();
            expect((await wrapper.exited)[0]).toBe(1);
            output = wrapper.output;
            report = output.slice(output.indexOf("[Startup]"));
          } else {
            const result = await attachOrStartProviderHost({
              env: env("crash"),
            });
            failedAt = Date.now();
            expect(result.state).toBe("failed");
            report = result.error;
          }
          expect(report).toContain(
            "host exited during startup (code=1, signal=null)",
          );
          // Elsewhere the host writes straight to the launcher's own stderr.
          if (isWindows) {
            expect(report).toContain("fixture crash at");
            expect(report).not.toContain("first stderr line");
          }
          const crashedAt = /fixture crash at (\d+)/.exec(report + output)?.[1];
          if (crashedAt)
            expect(failedAt - Number(crashedAt)).toBeLessThan(FAIL_FAST_MS);
        } finally {
          if (wrapper?.child.exitCode === null) wrapper.child.kill("SIGKILL");
          await wrapper?.exited;
          await rm(directory, { recursive: true, force: true, maxRetries: 5 });
        }
      },
      60_000,
    );

    it("attaches to a concurrent winner that publishes after our own host lost", async () => {
      const { directory, env, eventsFile, runtime } = await hostFaultFixture();
      const winner = startScript(
        "provider-runtime-host.mjs",
        ["--headless"],
        env("hold"),
        isWindows,
      );
      let wrapper;
      try {
        await expect
          .poll(() => existsSync(join(runtime, "host.lock")), {
            timeout: 30_000,
          })
          .toBe(true);
        wrapper = startScript(
          "dev.js",
          ["--no-frontend-reload"],
          env("mark-exit"),
        );
        const attaching = attachOrStartProviderHost({ env: env("mark-exit") });
        await expect
          .poll(
            async () =>
              (await readdir(directory)).filter((name) =>
                name.startsWith("exit-"),
              ).length,
            { timeout: 30_000 },
          )
          .toBe(2);
        // Both launchers see their own host gone while nothing is published.
        expect(
          await Promise.race([attaching, sleep(500, "still waiting")]),
        ).toBe("still waiting");
        await writeFile(join(directory, "gate"), "");
        expect(await attaching).toMatchObject({
          state: "attached",
          discovery: { descriptor: { owner: { pid: winner.child.pid } } },
        });
        await expect
          .poll(async () => (await readEvents(eventsFile)).length, {
            timeout: 30_000,
          })
          .toBe(2);
        expect(wrapper.output).toContain("Attached after a concurrent start");
        await stopFixtureWrapper(wrapper.child, eventsFile);
        await wrapper.exited;
        expect(winner.child.exitCode).toBeNull();
      } catch (error) {
        throw new Error(
          `${error.message}\nwinner: ${winner.output}\nwrapper: ${wrapper?.output}`,
          { cause: error },
        );
      } finally {
        if (wrapper?.child.exitCode === null) wrapper.child.kill("SIGKILL");
        await wrapper?.exited;
        if (winner.child.exitCode === null) {
          // Windows signals terminate a host before it can clean up.
          if (isWindows)
            winner.child.send({ type: "shutdown", reason: "test stop" });
          else winner.child.kill("SIGTERM");
        }
        await winner.exited;
        await rm(directory, { recursive: true, force: true, maxRetries: 5 });
      }
    }, 90_000);
  },
);
