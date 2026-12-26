/**
 * Preloaded (`--import`) in the nightly profile's disposable server only. It
 * counts the work the server does on provider files, on SQLite and through the
 * provider SQLite worker, split by whether a request, a collection stream or
 * nothing in particular asked for it. It holds no paths, SQL or transcript text.
 *
 * `GET /__ya_perf_layer2/sample` answers with the work since the last sample.
 * After `GET /__ya_perf_layer2/gather?count=N`, the next N API requests start
 * together once the last has arrived, so whether they share work is not left
 * to how fast the runner delivers them.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import fs from "node:fs";
import fsp from "node:fs/promises";
import { Server } from "node:http";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { DatabaseSync, StatementSync } from "node:sqlite";
import threads from "node:worker_threads";
import {
  createWorkSample,
  nativeRootMatcher,
  sqlKind,
} from "./layer2-work-counts.mjs";

const SAMPLE_PATH = "/__ya_perf_layer2/sample";
const GATHER_PATH = "/__ya_perf_layer2/gather";
if (!process.env.PERF_RUN_ID?.startsWith("ya-perf-suite-"))
  throw new Error("The Layer-2 probe requires a tracked performance run");

const providerOf = nativeRootMatcher(
  JSON.parse(process.env.YA_PERF_LAYER2_NATIVE_ROOTS ?? "{}"),
);
const loopDelay = monitorEventLoopDelay({ resolution: 10 });
loopDelay.enable();
const requestContext = new AsyncLocalStorage();
let sample = createWorkSample();
let cpu = process.cpuUsage();
let startedAt = performance.now();
let inFlight = 0;

function count(metric, amount = 1) {
  const request = requestContext.getStore();
  sample.count(
    request && !request.finished ? request.lane : "background",
    metric,
    amount,
  );
}

function countNative(file, metric, amount = 1) {
  const provider = providerOf(file);
  if (!provider) return null;
  count(`${metric}`, amount);
  count(`${provider}.${metric}`, amount);
  return provider;
}

const ASYNC_OPERATIONS = {
  stat: "nativeStats",
  lstat: "nativeStats",
  access: "nativeStats",
  realpath: "nativeStats",
  readdir: "nativeDirectoryReads",
  opendir: "nativeDirectoryReads",
};
for (const [name, metric] of Object.entries(ASYNC_OPERATIONS)) {
  const original = fsp[name];
  fsp[name] = function (file, ...args) {
    countNative(file, metric);
    return original.call(this, file, ...args);
  };
  for (const syncName of [name, `${name}Sync`]) {
    const originalSync = fs[syncName];
    if (typeof originalSync !== "function") continue;
    const wrapped = function (file, ...args) {
      countNative(file, metric);
      return originalSync.call(this, file, ...args);
    };
    fs[syncName] = Object.assign(wrapped, originalSync);
  }
}

const sizeOf = (value) =>
  typeof value === "string" ? Buffer.byteLength(value) : value.byteLength;

const readFile = fsp.readFile;
fsp.readFile = async function (file, ...args) {
  const value = await readFile.call(this, file, ...args);
  if (typeof file === "string") countNative(file, "nativeBytes", sizeOf(value));
  return value;
};
const readFileSync = fs.readFileSync;
fs.readFileSync = function (file, ...args) {
  const value = readFileSync.call(this, file, ...args);
  countNative(file, "nativeBytes", sizeOf(value));
  return value;
};

const openFile = fsp.open;
fsp.open = async function (file, ...args) {
  const handle = await openFile.call(this, file, ...args);
  if (!countNative(file, "nativeOpens")) return handle;
  const read = handle.read;
  handle.read = async function (...readArgs) {
    const result = await read.apply(this, readArgs);
    countNative(file, "nativeBytes", result.bytesRead);
    return result;
  };
  const readWhole = handle.readFile;
  handle.readFile = async function (...readArgs) {
    const value = await readWhole.apply(this, readArgs);
    countNative(file, "nativeBytes", sizeOf(value));
    return value;
  };
  return handle;
};

const descriptors = new Map();
const openSync = fs.openSync;
fs.openSync = function (file, ...args) {
  const descriptor = openSync.call(this, file, ...args);
  if (countNative(file, "nativeOpens")) descriptors.set(descriptor, file);
  return descriptor;
};
const readSync = fs.readSync;
fs.readSync = function (descriptor, ...args) {
  const bytes = readSync.call(this, descriptor, ...args);
  const file = descriptors.get(descriptor);
  if (file) countNative(file, "nativeBytes", bytes);
  return bytes;
};
const closeSync = fs.closeSync;
fs.closeSync = function (descriptor) {
  descriptors.delete(descriptor);
  return closeSync.call(this, descriptor);
};

const createReadStream = fs.createReadStream;
fs.createReadStream = function (file, options) {
  const stream = createReadStream.call(this, file, options);
  // A stream over an opened handle reads through the handle counted above.
  if (options?.fd === undefined && countNative(file, "nativeOpens"))
    stream.on("data", (chunk) =>
      countNative(file, "nativeBytes", sizeOf(chunk)),
    );
  return stream;
};

const kinds = new WeakMap();
const prepare = DatabaseSync.prototype.prepare;
DatabaseSync.prototype.prepare = function (sql, ...args) {
  const statement = prepare.call(this, sql, ...args);
  kinds.set(statement, sqlKind(sql));
  return statement;
};
const execute = DatabaseSync.prototype.exec;
DatabaseSync.prototype.exec = function (sql) {
  if (sqlKind(sql) === "write") count("sqlWrites");
  return execute.call(this, sql);
};
for (const method of ["all", "get", "run"]) {
  const original = StatementSync.prototype[method];
  StatementSync.prototype[method] = function (...args) {
    const result = original.apply(this, args);
    if (kinds.get(this) === "write") {
      count("sqlWrites");
      count("sqlRowsWritten", method === "run" ? Number(result.changes) : 1);
    } else {
      count("sqlQueries");
      count(
        "sqlRowsRead",
        method === "all" ? result.length : Number(result !== undefined),
      );
    }
    return result;
  };
}

threads.Worker = class extends threads.Worker {
  constructor(url, options) {
    super(url, options);
    if (!/provider-sqlite[a-z-]*worker\.mjs$/.test(String(url))) return;
    const post = this.postMessage;
    this.postMessage = function (message, ...args) {
      sample.count("providerSqlite", "jobs");
      sample.count("providerSqlite", `op.${message.op}`);
      return post.call(this, message, ...args);
    };
    this.on("message", ({ result }) => {
      const value = result?.value ?? result?.results ?? result;
      sample.count(
        "providerSqlite",
        "rows",
        Array.isArray(value) ? value.length : 1,
      );
    });
  }
};
syncBuiltinESMExports();

function answerSample(response) {
  const usage = process.cpuUsage(cpu);
  response.setHeader("Content-Type", "application/json");
  response.end(
    JSON.stringify({
      ...sample.snapshot(),
      inFlight,
      diagnostic: {
        elapsedMs: Math.round(performance.now() - startedAt),
        cpuMs: Math.round((usage.user + usage.system) / 1000),
        eventLoopDelayP99Ms: loopDelay.percentile(99) / 1e6,
        eventLoopDelayMaxMs: loopDelay.max / 1e6,
      },
    }),
  );
  sample = createWorkSample();
  cpu = process.cpuUsage();
  startedAt = performance.now();
  loopDelay.reset();
}

let gathering = null;
/** Start `begin` now, or with the rest of the gathered requests. */
function admit(begin) {
  if (!gathering) return begin();
  gathering.waiting.push(begin);
  if (gathering.waiting.length < gathering.count) return true;
  const { waiting } = gathering;
  gathering = null;
  for (const start of waiting) start();
  return true;
}

const emit = Server.prototype.emit;
Server.prototype.emit = function (name, ...args) {
  if (name !== "request") return emit.call(this, name, ...args);
  const [request, response] = args;
  const { pathname, searchParams } = new URL(request.url, "http://localhost");
  if (pathname === SAMPLE_PATH) {
    answerSample(response);
    return true;
  }
  if (pathname === GATHER_PATH) {
    gathering = { count: Number(searchParams.get("count")), waiting: [] };
    response.end("{}");
    return true;
  }
  if (!pathname.startsWith("/api/")) return emit.call(this, name, ...args);
  const state = {
    // A stream lives across phases; its reads answer changes, not a request.
    lane: pathname.startsWith("/api/activity/") ? "stream" : "request",
    finished: false,
  };
  sample.request(
    `${request.method} ${path.posix.normalize(pathname).replace(/[\w-]{26,}/g, "@")}`,
  );
  if (state.lane === "request") inFlight += 1;
  response.once("close", () => {
    state.finished = true;
    if (state.lane === "request") inFlight -= 1;
  });
  return admit(() =>
    requestContext.run(state, () => emit.call(this, name, ...args)),
  );
};
