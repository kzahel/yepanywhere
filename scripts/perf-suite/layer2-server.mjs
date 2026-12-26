/**
 * The nightly profile's server: the production build over one fixture's
 * private stores, started, stopped and started again on the same data.
 */
import { spawn } from "node:child_process";
import { createWriteStream } from "node:fs";
import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { performance } from "node:perf_hooks";
import {
  MEASURED_SERVER_LOG_LEVEL,
  collectGarbage,
  findPortPair,
  openInspector,
  requestJson,
  stopServer,
  wait,
} from "./process-fixture.mjs";
import {
  nativeStoreEnvironment,
  nativeStoreLayout,
} from "./layer2-native-stores.mjs";

const PROBE = new URL("./layer2-probe.mjs", import.meta.url).href;
/** All the harness passes down; nothing else of the caller's reaches YA. */
const INHERITED = [
  "PATH",
  "Path",
  "PATHEXT",
  "LANG",
  "LC_ALL",
  "SHELL",
  "SystemRoot",
  "ComSpec",
  "USER",
  "LOGNAME",
];

/** Every directory the probe attributes to a provider. */
export function nativeRoots(home) {
  return {
    claude: path.join(home, ".claude"),
    codex: path.join(home, ".codex"),
    antigravity: path.join(home, ".gemini"),
    pi: path.join(home, ".pi"),
    copilot: path.join(home, ".copilot"),
    opencode: nativeStoreLayout(home).opencode,
    grok: path.join(home, ".grok"),
  };
}

export function layer2ServerEnvironment({
  barrierDir,
  cacheBudgetMiB,
  checkout,
  fixture,
  parent = process.env,
  port,
  runMarker,
}) {
  const inherited = Object.fromEntries(
    INHERITED.filter((name) => parent[name] !== undefined).map((name) => [
      name,
      parent[name],
    ]),
  );
  const temporary = path.join(fixture.root, "tmp");
  return {
    ...inherited,
    ...nativeStoreEnvironment(fixture.home),
    TMPDIR: temporary,
    TMP: temporary,
    TEMP: temporary,
    AUTH_DISABLED: "true",
    CLIENT_DIST_PATH: path.join(checkout, "packages/client/dist"),
    // macOS and Windows re-walk Codex on a timer that Linux does not need.
    CODEX_WATCH_PERIODIC_RESCAN_MS: "0",
    // No provider can be started, so nothing here can reach a paid service.
    ENABLED_PROVIDERS: "perf-fixture-none",
    USE_MOCK_SDK: "true",
    HOST: "127.0.0.1",
    LOG_LEVEL: MEASURED_SERVER_LOG_LEVEL,
    LOG_TO_FILE: "false",
    MAINTENANCE_PORT: String(port + 1),
    NODE_ENV: "production",
    NO_BACKEND_RELOAD: "true",
    OPEN_BROWSER: "false",
    PERF_RUN_ID: runMarker,
    PORT: String(port),
    VOICE_INPUT: "false",
    YA_PERF_LAYER2_NATIVE_ROOTS: JSON.stringify(nativeRoots(fixture.home)),
    YEP_DATA_DIR: fixture.dataDir,
    YEP_PROVIDER_HOST_ENABLED: "false",
    YEP_SCRATCH_DIR: path.join(fixture.root, "scratch"),
    // Small enough that the retention cycles have something to evict.
    ...(cacheBudgetMiB
      ? {
          YEP_CLAUDE_PARSE_CACHE_MB: String(cacheBudgetMiB),
          YEP_CODEX_PARSE_CACHE_MB: String(cacheBudgetMiB),
        }
      : {}),
    ...(barrierDir ? { YA_PERF_PROVIDER_SQLITE_BARRIER: barrierDir } : {}),
  };
}

export async function startLayer2Server({
  barrierDir,
  cacheBudgetMiB,
  checkout,
  fixture,
  port,
  runMarker,
  startupTimeoutMs,
  requestTimeoutMs,
}) {
  const env = layer2ServerEnvironment({
    barrierDir,
    cacheBudgetMiB,
    checkout,
    fixture,
    port,
    runMarker,
  });
  await mkdir(env.TMPDIR, { recursive: true });
  await mkdir(env.YEP_SCRATCH_DIR, { recursive: true });
  const logPath = path.join(fixture.root, "server.log");
  const log = createWriteStream(logPath, { flags: "a" });
  const spawnedAt = performance.now();
  const child = spawn(
    process.execPath,
    [
      "--import",
      PROBE,
      path.join(checkout, "packages/server/dist/index.js"),
      "--perf-run-id",
      runMarker,
    ],
    { cwd: checkout, detached: true, env, stdio: ["ignore", "pipe", "pipe"] },
  );
  child.stdout.pipe(log);
  child.stderr.pipe(log);
  const baseUrl = `http://127.0.0.1:${port}`;
  const maintenanceUrl = `http://127.0.0.1:${port + 1}`;
  let inspectorUrl = null;
  const server = {
    baseUrl,
    child,
    logPath,
    spawnedAt,
    async status() {
      const { body } = await requestJson(`${maintenanceUrl}/status`, {
        timeoutMs: requestTimeoutMs,
      });
      return body;
    },
    /** The work since the last call; attributes nothing to the call itself. */
    async takeWork() {
      const { body } = await requestJson(`${baseUrl}/__ya_perf_layer2/sample`, {
        timeoutMs: requestTimeoutMs,
      });
      return body;
    },
    /** Start the next `count` requests together, when all have arrived. */
    gather: (count) =>
      requestJson(`${baseUrl}/__ya_perf_layer2/gather?count=${count}`, {
        timeoutMs: requestTimeoutMs,
      }),
    async collectGarbage() {
      inspectorUrl ??= await openInspector(
        maintenanceUrl,
        requestTimeoutMs,
        await findPortPair(port + 1_000),
      );
      await collectGarbage(inspectorUrl, requestTimeoutMs);
    },
    async stop() {
      try {
        await stopServer(child);
      } finally {
        log.end();
      }
    },
  };
  try {
    const deadline = spawnedAt + startupTimeoutMs;
    while (true) {
      if (child.exitCode !== null)
        throw new Error(`Server exited at startup with ${child.exitCode}`);
      const healthy = await requestJson(`${baseUrl}/api/version`, {
        timeoutMs: 1_000,
      }).then(
        () => true,
        () => false,
      );
      if (healthy) break;
      if (performance.now() > deadline)
        throw new Error(`Server not listening after ${startupTimeoutMs} ms`);
      await wait(25);
    }
    server.listeningMs = performance.now() - spawnedAt;
    return server;
  } catch (error) {
    await server.stop();
    const output = await readFile(logPath, "utf8").catch(() => "");
    throw new Error(`${error.message}\n${output.slice(-4_000)}`);
  }
}
