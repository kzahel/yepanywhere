import { execFileSync, spawn } from "node:child_process";
import {
  chmod,
  copyFile,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { createConnection, createServer } from "node:net";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { expect, it, vi } from "vitest";
import { processIdentityState } from "../../../../scripts/provider-process-identity.mjs";
import { connectDevWrapperControl } from "../../src/dev-wrapper-client.js";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "../../../..");
const isWindows = process.platform === "win32";

function alive({ pid, startTime }) {
  try {
    process.kill(pid, 0);
    return !startTime || processIdentityState({ pid, startTime }) === "same";
  } catch (error) {
    if (error.code === "ESRCH") return false;
    throw error;
  }
}

function forceStop(target) {
  if (!alive(target)) return;
  if (!isWindows) {
    process.kill(target.pid, "SIGKILL");
    return;
  }
  try {
    execFileSync("taskkill.exe", ["/PID", String(target.pid), "/T", "/F"], {
      windowsHide: true,
      stdio: "pipe",
      timeout: 10_000,
    });
  } catch (error) {
    if (alive(target)) throw error;
  }
}

// A reload reply waits for the wrapper's backend preflight, itself limited to
// 10 seconds in scripts/dev.js; slow hosts take several.
const REQUEST_TIMEOUT_MS = 15_000;

function request(port, message) {
  return new Promise((resolveRequest, reject) => {
    const socket = createConnection({ host: "127.0.0.1", port: Number(port) });
    let response = "";
    socket.setTimeout(REQUEST_TIMEOUT_MS, () =>
      socket.destroy(new Error("request timeout")),
    );
    socket.on("error", reject);
    socket.on("connect", () => socket.end(`${JSON.stringify(message)}\n`));
    socket.on("data", (chunk) => {
      response += chunk;
    });
    socket.on("end", () =>
      resolveRequest(response ? JSON.parse(response) : null),
    );
  });
}

it("starts beneath an older wrapper that declines the persistent channel", async () => {
  const legacy = createServer((socket) => {
    socket.once("data", () => {
      socket.end('{"ok":false,"error":"unknown operation"}\n');
    });
  });
  await new Promise((resolve) => legacy.listen(0, "127.0.0.1", resolve));
  vi.stubEnv("YEP_DEV_WRAPPER_PORT", String(legacy.address().port));
  vi.stubEnv("YEP_DEV_WRAPPER_TOKEN", "legacy-token");
  vi.stubEnv("YEP_SERVER_GENERATION", "legacy-1");
  const onReload = vi.fn();
  const onShutdown = vi.fn();
  try {
    const close = await connectDevWrapperControl({ onReload, onShutdown });
    close();
    expect(onReload).not.toHaveBeenCalled();
    expect(onShutdown).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllEnvs();
    await new Promise((resolve) => legacy.close(resolve));
  }
});

it.each(isWindows ? ["legacy", "persistent"] : ["legacy"])(
  "restarts and reaps launcher descendants with %s backend control",
  async (mode) => {
    const graceful = mode === "persistent";
    const directory = await mkdtemp(join(tmpdir(), "ya-dev-portable-"));
    const eventsFile = join(directory, "events.jsonl");
    const fixture = join(here, "fixtures/dev-wrapper-registered-child.mjs");
    if (isWindows) {
      const tsx = pathToFileURL(
        createRequire(import.meta.url).resolve("tsx"),
      ).href;
      await writeFile(
        join(directory, "pnpm.cmd"),
        `@echo off\r\n"${process.execPath}" ${graceful ? `--import "${tsx}" ` : ""}"${fixture}" ${graceful ? "--linger-launcher " : ""}%*\r\n`,
      );
    } else {
      await copyFile(fixture, join(directory, "pnpm"));
      await chmod(join(directory, "pnpm"), 0o755);
    }
    const env = { ...process.env };
    // Windows environment names are case insensitive; an ambient Path can win
    // over a second PATH entry when Node constructs the native environment.
    for (const key of Object.keys(env)) {
      if (
        key.toLowerCase() === "path" ||
        /^YEP_(DEV_|SERVER_GENERATION|PROVIDER_)/.test(key)
      ) {
        delete env[key];
      }
    }
    Object.assign(env, {
      PATH: `${directory}${delimiter}${process.env.PATH}`,
      USE_MOCK_SDK: "true",
      // The suite launcher supplies a disposable HOME. This fixture deliberately
      // starts `pnpm dev` from another disposable directory under the same temp
      // root, which a host-level repository marker may otherwise make suspicious.
      YEP_ALLOW_SUSPICIOUS_HOME: "true",
      YEP_DATA_DIR: join(directory, "profile"),
      YEP_DEV_RELOAD_SKIP_PREFLIGHT: "1",
      YA_TEST_WRAPPER_EVENTS: eventsFile,
      YA_TEST_GRACEFUL_CONTROL: graceful ? "1" : "0",
      PORT: "3499",
      VITE_PORT: "3501",
    });
    const wrapper = spawn(
      process.execPath,
      [
        "--import",
        pathToFileURL(join(here, "fixtures/dev-wrapper-delayed-exit.mjs")).href,
        join(root, "scripts/dev.js"),
      ],
      { cwd: directory, env, stdio: ["ignore", "pipe", "pipe"] },
    );
    let output = "";
    wrapper.stdout.on("data", (chunk) => {
      output += chunk;
    });
    wrapper.stderr.on("data", (chunk) => {
      output += chunk;
    });
    async function events() {
      try {
        return (await readFile(eventsFile, "utf8"))
          .trim()
          .split("\n")
          .filter(Boolean)
          .map(JSON.parse);
      } catch (error) {
        if (error.code === "ENOENT") return [];
        throw error;
      }
    }
    const targets = (entries) =>
      entries
        .filter((event) => event.role !== "graceful-exit")
        .flatMap((event) =>
          [
            event.identity ?? { pid: event.pid },
            event.descendantIdentity ??
              (event.descendantPid && { pid: event.descendantPid }),
            event.launcherIdentity,
          ].filter(Boolean),
        );
    try {
      await expect
        .poll(async () => (await events()).length, {
          timeout: isWindows ? 30_000 : 10_000,
        })
        .toBe(2);
      if (graceful) {
        const first = (await events()).find((event) => event.role === "server");
        expect(
          await request(first.port, { token: "wrong", op: "shutdown" }),
        ).toMatchObject({ ok: false, error: "unauthorized" });
        for (const change of [
          { generation: "stale" },
          { pid: first.pid + 1 },
        ]) {
          expect(
            await request(first.port, {
              token: first.token,
              op: "attachBackendControl",
              generation: first.generation,
              pid: first.pid,
              ...change,
            }),
          ).toMatchObject({
            ok: false,
            error: "stale backend control attachment",
          });
        }
        expect(
          await request(first.port, { token: first.token, op: "reload" }),
        ).toEqual({ ok: true });
        await expect
          .poll(
            async () =>
              (await events()).filter((event) => event.role === "server")
                .length,
            { timeout: 10_000 },
          )
          .toBe(2);
        const second = (await events())
          .filter((event) => event.role === "server")
          .at(-1);
        expect(second.handoff).toMatchObject({
          pid: second.pid,
          pidStartTime: first.identity.startTime,
          serverGeneration: first.generation,
          patientIds: ["patient"],
        });
        expect(second.refusedLiveHandoff).toBe(true);
        expect(alive(first.launcherIdentity)).toBe(false);
        expect(
          await request(second.port, { token: second.token, op: "shutdown" }),
        ).toEqual({ ok: true });
        await expect.poll(() => wrapper.exitCode, { timeout: 15_000 }).toBe(0);
        const all = await events();
        expect(all.filter((event) => event.role === "graceful-exit")).toEqual([
          { role: "graceful-exit", pid: first.pid, op: "reload" },
          { role: "graceful-exit", pid: second.pid, op: "shutdown" },
        ]);
        expect(targets(all).filter(alive)).toEqual([]);
        return;
      }
      for (let round = 1; round <= 3; round++) {
        const before = await events();
        const backend = before
          .filter((event) => event.role === "server")
          .at(-1);
        const responses = await Promise.all([
          request(backend.port, { token: backend.token, op: "reload" }),
          request(backend.port, { token: backend.token, op: "reload" }),
        ]);
        expect(responses.every((response) => response.ok)).toBe(true);
        await expect
          .poll(async () => (await events()).length, { timeout: 10_000 })
          .toBe(2 * (round + 1));
        // Let the deliberately late exit and both coalesced requests arrive.
        await new Promise((resolveWait) => setTimeout(resolveWait, 1_000));
        expect((await events()).length).toBe(2 * (round + 1));
        expect(wrapper.exitCode ?? wrapper.signalCode).toBeNull();
        expect(targets(before).filter(alive)).toEqual([]);
        expect(output).not.toContain("[Recovery]");
        expect(output).not.toContain("invalid backend registration");
      }
      // A backend exit the wrapper did not request (another process signalled
      // it, or it crashed) is replaced while Vite and the wrapper keep running,
      // up to the crash-loop budget. Exhausting the budget runs the wrapper's
      // terminal cleanup, which on Windows a signal from here would bypass.
      const servers = async () =>
        (await events()).filter((event) => event.role === "server");
      for (let exit = 1; exit <= 3; exit++) {
        const backend = (await servers()).at(-1);
        const count = (await servers()).length;
        await request(backend.controlPort, { exit: true });
        await expect
          .poll(async () => (await servers()).length, { timeout: 10_000 })
          .toBe(count + 1);
        expect(wrapper.exitCode ?? wrapper.signalCode).toBeNull();
        expect(alive(backend.identity ?? { pid: backend.pid })).toBe(false);
      }
      expect(output).toContain(
        "[Recovery] Backend exited without a wrapper request",
      );
      const all = await events();
      await request((await servers()).at(-1).controlPort, { exit: true });
      await expect.poll(() => wrapper.exitCode, { timeout: 10_000 }).toBe(1);
      expect(output).toContain("restarts within 60s; giving up");
      expect(targets(all).filter(alive)).toEqual([]);
    } catch (error) {
      const journal = (await events()).map(({ token, ...event }) => event);
      throw new Error(
        `${error.message}\n${output}\n${JSON.stringify(journal, null, 2)}`,
        { cause: error },
      );
    } finally {
      // Emergency cleanup is scoped to this test's wrapper and recorded children.
      const runningWrapper =
        wrapper.exitCode === null && wrapper.signalCode === null;
      for (const target of [
        ...(runningWrapper ? [{ pid: wrapper.pid }] : []),
        ...targets(await events()),
      ])
        forceStop(target);
      await rm(directory, { recursive: true, force: true, maxRetries: 3 });
    }
  },
  60_000,
);
