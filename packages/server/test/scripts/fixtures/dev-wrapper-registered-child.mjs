#!/usr/bin/env node
import { execFileSync, spawn } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { createConnection, createServer } from "node:net";
import { join } from "node:path";

const role = process.argv[process.argv.indexOf("--filter") + 1]
  .split("/")
  .pop();
const generation = process.env.YEP_SERVER_GENERATION;
const token = process.env.YEP_DEV_WRAPPER_TOKEN;
const port = Number(process.env.YEP_DEV_WRAPPER_PORT);
const graceful = process.env.YA_TEST_GRACEFUL_CONTROL === "1";
if (process.argv.includes("--linger-launcher")) {
  spawn(
    process.execPath,
    [
      ...process.execArgv,
      process.argv[1],
      ...process.argv.slice(2).filter((arg) => arg !== "--linger-launcher"),
    ],
    { stdio: "inherit" },
  );
  setInterval(() => {}, 1000);
  await new Promise(() => {});
}
// Vite has a child (for example esbuild) in addition to the shell/pnpm chain.
const descendant =
  role === "client"
    ? spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
        stdio: "ignore",
      })
    : undefined;
if (descendant && process.platform !== "win32") {
  process.on("SIGTERM", () => {
    descendant.once("exit", () => process.exit(0));
    descendant.kill("SIGTERM");
  });
}
const control = createServer((socket) => {
  socket.on("data", () => {
    socket.end();
    socket.once("close", () => process.exit(0));
  });
});
await new Promise((resolve) => control.listen(0, "127.0.0.1", resolve));
if (role === "server") {
  await new Promise((resolve, reject) => {
    const socket = createConnection({ host: "127.0.0.1", port });
    let response = "";
    socket.setTimeout(2_000, () =>
      socket.destroy(new Error("register timeout")),
    );
    socket.on("error", reject);
    socket.on("connect", () => {
      socket.write(
        `${JSON.stringify({
          op: "registerBackend",
          token,
          generation,
          pid: process.pid,
        })}\n`,
      );
    });
    socket.on("data", (chunk) => {
      response += chunk;
      if (!response.includes("\n")) return;
      socket.destroy();
      const result = JSON.parse(response);
      if (result.ok) resolve();
      else reject(new Error(result.error));
    });
  });
}
let identity;
let descendantIdentity;
let launcherIdentity;
if (process.platform === "win32") {
  const { windowsPowerShellPath } = await import(
    "../../../../../scripts/provider-windows-process.mjs"
  );
  const pids = [
    process.pid,
    descendant?.pid,
    graceful && role === "server" ? process.ppid : undefined,
  ];
  // A single test-side probe records creation times without compiling the
  // production helper on every fixture launch.
  const times = execFileSync(
    windowsPowerShellPath(),
    [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      `$ErrorActionPreference='Stop'; @(${pids.filter(Boolean).join(",")}) | % { (Get-Process -Id $_).StartTime.ToFileTimeUtc() }`,
    ],
    {
      encoding: "utf8",
      windowsHide: true,
      timeout: 15_000,
      stdio: ["ignore", "pipe", "pipe"],
    },
  )
    .trim()
    .split(/\r?\n/);
  let next = 0;
  [identity, descendantIdentity, launcherIdentity] = pids.map((pid) =>
    pid ? { pid, startTime: `win32:${times[next++]}` } : undefined,
  );
}
let handoff;
let refusedLiveHandoff;
if (graceful && role === "server") {
  const { connectDevWrapperControl } = await import(
    "../../../src/dev-wrapper-client.ts"
  );
  const { QueueRestartHandoff } = await import(
    "../../../src/services/QueueRestartHandoff.ts"
  );
  const dataDir = process.env.YEP_DATA_DIR;
  mkdirSync(dataDir, { recursive: true });
  const queue = new QueueRestartHandoff(
    dataDir,
    { listAll: () => [], getDispatchState: () => ({ status: "running" }) },
    {
      list: () => [
        {
          id: "patient",
          sessionId: "session",
          kind: "patient",
          status: "queued",
        },
      ],
    },
  );
  const file = join(dataDir, "queue-restart-handoff.json");
  if (existsSync(file)) {
    const prior = JSON.parse(readFileSync(file, "utf8"));
    // Substitute a live PID to reproduce reuse deterministically while
    // retaining the previous controller's actual creation identity.
    writeFileSync(file, JSON.stringify({ ...prior, pid: process.pid }));
    handoff = await queue.consume();
    writeFileSync(
      file,
      JSON.stringify({
        ...prior,
        pid: process.pid,
        pidStartTime: identity.startTime,
      }),
    );
    refusedLiveHandoff = (await queue.consume()) === undefined;
  }
  const stop = async (op) => {
    await queue.prepare();
    queue.commit();
    appendFileSync(
      process.env.YA_TEST_WRAPPER_EVENTS,
      `${JSON.stringify({ role: "graceful-exit", pid: process.pid, op })}\n`,
    );
    close();
    process.exit(0);
  };
  const close = await connectDevWrapperControl({
    onReload: () => void stop("reload"),
    onShutdown: () => void stop("shutdown"),
  });
}
appendFileSync(
  process.env.YA_TEST_WRAPPER_EVENTS,
  `${JSON.stringify({
    role,
    pid: process.pid,
    descendantPid: descendant?.pid,
    identity,
    descendantIdentity,
    launcherIdentity,
    handoff,
    refusedLiveHandoff,
    generation,
    port,
    token,
    controlPort: control.address().port,
  })}\n`,
);
