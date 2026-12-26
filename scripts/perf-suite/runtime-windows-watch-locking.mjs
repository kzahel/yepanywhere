/**
 * Checks what Windows does differently to the files YA shares with a running
 * provider: how a native watch reports another process's writes, and which
 * open handles stop that process replacing or deleting its own files.
 *
 *   node scripts/perf-suite/runtime-windows-watch-locking.mjs
 *
 * Needs a built server, and no YA instance or provider. Every check also holds
 * on macOS and Linux, where a pass says nothing about Windows.
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import {
  appendFileSync,
  mkdirSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs, promisify } from "node:util";
import { runOwned } from "./runtime-cleanup.mjs";
import { openWritable, startWriterProcess } from "./runtime-sqlite-writer.mjs";

const EVENT_LIMIT_MS = 15_000;
const RUN_LIMIT_MS = 90_000;
const OUTSIDE_LIMIT_MS = 15_000;
/** Known outside Windows; there, the checks say whether it is so too. */
const BUN_MISSES_FILES = !!process.versions.bun && process.platform !== "win32";
const NOT_QUALIFIED =
  "Not covered: scripted Antigravity turns can still lack cold history after " +
  "Stop on Windows (gaps/antigravity-windows-scripted-cold-history.md).";

const FILE_OPERATIONS = {
  append: (file, text) => appendFileSync(file, text),
  create: (file, text) => {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, text);
  },
  delete: (file) => unlinkSync(file),
  replace: (file, text) => {
    writeFileSync(`${file}.tmp`, text);
    renameSync(`${file}.tmp`, file);
  },
  rename: (file, target) => renameSync(file, target),
};

const runFile = promisify(execFile);
/** Do one file operation in another process, as a provider would. */
function outside(operation, file, argument = "") {
  return runFile(
    process.execPath,
    [fileURLToPath(import.meta.url), "--outside", operation, file, argument],
    { killSignal: "SIGKILL", timeout: OUTSIDE_LIMIT_MS },
  );
}

/** Collects published changes; `next(match)` waits for one, seen or coming. */
export function createChangeLog(limitMs = EVENT_LIMIT_MS) {
  const changes = [];
  const waiting = new Set();
  return {
    changes,
    accept(change) {
      changes.push(change);
      for (const check of waiting) check();
    },
    next(label, match) {
      return new Promise((resolve, reject) => {
        const settle = (finish, value) => {
          clearTimeout(timer);
          waiting.delete(check);
          finish(value);
        };
        const timer = setTimeout(
          () =>
            settle(
              reject,
              new Error(
                `${label} was not reported in ${limitMs} ms; saw ${JSON.stringify(changes)}`,
              ),
            ),
          limitMs,
        );
        const check = () => {
          const found = changes.find(match);
          if (found) settle(resolve, found);
        };
        waiting.add(check);
        check();
      });
    },
  };
}

/** Native watch only: no periodic rescan stands in for a missed event. */
async function checkWatcher({ EventBus, FileWatcher }, root, own) {
  const watched = path.join(root, "projects 项目");
  const session = path.join(watched, "C--fixture", "session.jsonl");
  mkdirSync(path.dirname(session), { recursive: true });
  writeFileSync(session, "first\n");
  const log = createChangeLog();
  const eventBus = new EventBus();
  eventBus.subscribe((event) => {
    if (event.type !== "file-change") return;
    const { changeType, relativePath, size } = event;
    log.accept({ changeType, relativePath, size });
  });
  let watcher;
  await new Promise((resolve) => {
    watcher = new FileWatcher({
      watchDir: watched,
      provider: "claude",
      eventBus,
      debounceMs: 50,
      onInitialBaseline: resolve,
    });
    own("the watcher", async () => watcher.stop());
    watcher.start();
  });
  // A system may still be reporting the fixture's own creation, so what an
  // event calls a change to it matters less than the size it brings.
  const expect = (label, file) => {
    const relativePath = path.relative(watched, file);
    const { size } = statSync(file);
    return log.next(
      label,
      (change) =>
        change.changeType !== "delete" &&
        path.normalize(change.relativePath) === relativePath &&
        change.size === size,
    );
  };
  const checked = [];
  await outside("append", session, "second 项目\n");
  await expect("an append", session);
  checked.push("append");
  const added = path.join(path.dirname(session), "added.jsonl");
  await outside("create", added, "new\n");
  await expect("a new file", added);
  checked.push("create");
  if (BUN_MISSES_FILES) {
    console.log(
      "SKIP replace, new directory: gaps/bun-watch-misses-replaced-and-nested-files.md",
    );
  } else {
    await outside("replace", session, "a replacement of another length\n");
    await expect("an atomic replacement", session);
    const nested = path.join(watched, "C--later", "nested.jsonl");
    await outside("create", nested, "in a new directory\n");
    await expect("a file in a new directory", nested);
    checked.push("replace", "new directory");
  }
  await outside("delete", added);
  await log.next(
    "a deletion",
    ({ changeType, relativePath }) =>
      changeType === "delete" &&
      path.normalize(relativePath) === path.relative(watched, added),
  );
  checked.push("delete");
  watcher.stop();
  // Windows keeps a watched directory from being replaced until it is let go.
  await outside("rename", watched, `${watched}-moved`);
  return [...checked, "release"];
}

function seedStore(file, journalMode) {
  const database = openWritable(file);
  database.exec(`PRAGMA journal_mode=${journalMode};
    CREATE TABLE items(id INTEGER PRIMARY KEY); INSERT INTO items VALUES (1);`);
  database.close();
}

export async function checkLocking({ ProviderSqliteWorkerHost }, root, own) {
  const wal = path.join(root, "wal 项目.db");
  const rollback = path.join(root, "rollback.db");
  seedStore(wal, "WAL");
  seedStore(rollback, "DELETE");
  const host = new ProviderSqliteWorkerHost({ stallMs: 5_000 });
  own("the worker host", () => host.close());
  const count = async (file) => {
    const { results } = await host.run({
      op: "batchQuery",
      path: file,
      transactional: true,
      keepOpen: true,
      steps: [{ mode: "get", sql: "SELECT count(*) AS total FROM items" }],
    });
    return results[0].total;
  };
  const startWriter = (file) => {
    const writer = startWriterProcess(file);
    own("an outside writer", () => writer.close());
    return writer;
  };
  const walWriter = startWriter(wal);
  const rollbackWriter = startWriter(rollback);

  // YA's kept-open reader must not stop the provider writing, nor see early.
  assert.equal(await count(wal), 1);
  await walWriter.run("BEGIN IMMEDIATE; INSERT INTO items VALUES (2)");
  assert.equal(await count(wal), 1, "an uncommitted row was read");
  await walWriter.run("COMMIT; PRAGMA wal_checkpoint(TRUNCATE)");
  assert.equal(await count(wal), 2, "a checkpointed row was missed");

  // Without WAL, an exclusive lock fails the read; its end heals the reader.
  assert.equal(await count(rollback), 1);
  await rollbackWriter.run("BEGIN EXCLUSIVE; INSERT INTO items VALUES (2)");
  await assert.rejects(count(rollback), /locked/);
  await rollbackWriter.run("COMMIT");
  assert.equal(await count(rollback), 2);
  assert.equal(host.getStats().workersFailed, 0);
  await Promise.all([walWriter.close(), rollbackWriter.close()]);

  // An open handle blocks replacement on Windows; `closePath` must drop it.
  for (const file of [wal, rollback]) {
    await host.closePath(file);
    await outside("rename", file, `${file}.old`);
    await outside("delete", `${file}.old`);
    seedStore(file, "WAL");
    assert.equal(await count(file), 1, "the replacement was not read");
  }
  await host.close();
  for (const file of [wal, rollback]) await outside("delete", file);
  return [
    "open transaction",
    "checkpoint",
    "exclusive lock",
    "replacement",
    "release",
  ];
}

async function main() {
  const { values } = parseArgs({
    options: { dist: { type: "string", default: "packages/server/dist" } },
  });
  const load = (file) =>
    import(pathToFileURL(path.resolve(values.dist, file)).href);
  const [bus, watcher, storage] = await Promise.all([
    load("watcher/EventBus.js"),
    load("watcher/FileWatcher.js"),
    load("storage/provider-sqlite-worker-host.js"),
  ]);
  const runtime = process.versions.bun
    ? `Bun ${process.versions.bun}`
    : `Node ${process.versions.node}`;
  await runOwned(RUN_LIMIT_MS, async (own) => {
    const root = await realpath(
      await mkdtemp(path.join(tmpdir(), "ya-watch-locking-")),
    );
    own("the fixture", () =>
      rm(root, { recursive: true, force: true, maxRetries: 5 }),
    );
    const watched = await checkWatcher({ ...bus, ...watcher }, root, own);
    console.log(`PASS file watching: ${watched.join(", ")}`);
    const locked = await checkLocking(storage, root, own);
    console.log(`PASS SQLite locking: ${locked.join(", ")}`);
  });
  console.log(
    process.platform === "win32"
      ? `Qualified on Windows with ${runtime}. ${NOT_QUALIFIED}`
      : `Shared logic passed on ${process.platform} with ${runtime}; this does not qualify Windows. ${NOT_QUALIFIED}`,
  );
}

if (process.argv[2] === "--outside") {
  const [operation, file, argument] = process.argv.slice(3);
  FILE_OPERATIONS[operation](file, argument);
} else if (import.meta.main ?? process.argv[1] === import.meta.filename) {
  await main();
}
