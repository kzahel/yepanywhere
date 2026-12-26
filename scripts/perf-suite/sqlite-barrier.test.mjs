import assert from "node:assert/strict";
import {
  chmod,
  link,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { Worker } from "node:worker_threads";
import { openSqliteBarrier } from "./sqlite-barrier.mjs";

const posix = { skip: process.platform === "win32" };

const withBarrier = async (operation) => {
  const root = await realpath(
    await mkdtemp(path.join(tmpdir(), "sqlite-barrier-")),
  );
  const directory = path.join(root, "barrier");
  await mkdir(directory, { mode: 0o700 });
  try {
    await operation({ root, directory });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
};

/** A worker that echoes each job, stopped by the barrier in `directory`. */
function heldWorker(directory, maxHoldMs) {
  const barrier = new URL("./sqlite-barrier.mjs", import.meta.url).href;
  const worker = new Worker(
    `(async () => {
      const { parentPort } = require("node:worker_threads");
      const { holdJobs } = await import(${JSON.stringify(barrier)});
      holdJobs(parentPort, ${JSON.stringify(directory)}, ${maxHoldMs});
      parentPort.on("message", ({ op }) => parentPort.postMessage(op));
    })();`,
    { eval: true },
  );
  const answers = [];
  worker.on("message", (op) => answers.push(op));
  return { worker, answers };
}

const until = async (holds) => {
  const deadline = performance.now() + 5_000;
  while (!(await holds())) {
    assert.ok(performance.now() < deadline, "waited too long");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
};

test("jobs stop while the barrier is held, and go on once it is not", () =>
  withBarrier(async ({ directory }) => {
    const { worker, answers } = heldWorker(directory);
    const held = () =>
      readFile(path.join(directory, "held"), "utf8").catch(() => "");
    try {
      worker.postMessage({ op: "open" });
      await until(() => answers.length === 1);
      assert.equal(await held(), "");
      await writeFile(path.join(directory, "hold"), "");
      worker.postMessage({ op: "first" });
      worker.postMessage({ op: "second" });
      await until(async () => /^first on worker \d+\n$/.test(await held()));
      await new Promise((resolve) => setTimeout(resolve, 60));
      assert.deepEqual(answers, ["open"]);
      await rm(path.join(directory, "hold"));
      await until(() => answers.length === 3);
      assert.match(await held(), /^first on worker \d+\n$/);
    } finally {
      await worker.terminate();
    }
  }));

test("a barrier nobody lets go of says that it expired", () =>
  withBarrier(async ({ directory }) => {
    await writeFile(path.join(directory, "hold"), "");
    const { worker, answers } = heldWorker(directory, 50);
    try {
      worker.postMessage({ op: "abandoned" });
      await until(() => answers.length === 1);
      assert.match(
        await readFile(path.join(directory, "held"), "utf8"),
        /^abandoned on worker \d+\nexpired\n$/,
      );
    } finally {
      await worker.terminate();
    }
  }));

test("a barrier must be a private directory, reached by no link", posix, () =>
  withBarrier(async ({ root, directory }) => {
    const refuses = (candidate, reason) =>
      assert.throws(() => openSqliteBarrier(candidate), reason);
    refuses("barrier", /absolute/);
    refuses(path.join(root, "absent"), /must exist/);
    const file = path.join(root, "file");
    await writeFile(file, "");
    refuses(file, /must exist/);
    const linked = path.join(root, "linked");
    await symlink(directory, linked);
    refuses(linked, /not be a link/);
    const parent = path.join(root, "parent");
    await symlink(root, parent);
    refuses(path.join(parent, "barrier"), /through a link/);
    await chmod(directory, 0o755);
    refuses(directory, /closed to other users/);
  }),
);

test("a barrier never writes through a link", posix, () =>
  withBarrier(async ({ root, directory }) => {
    const barrier = openSqliteBarrier(directory);
    const outside = path.join(root, "outside");
    await writeFile(outside, "untouched");
    const held = path.join(directory, "held");
    await symlink(outside, held);
    assert.throws(() => barrier.record("job"), /is a link/);
    await rm(held);
    await link(outside, held);
    assert.throws(() => barrier.record("job"), /not its own file/);
    assert.equal(await readFile(outside, "utf8"), "untouched");
    await symlink(outside, path.join(directory, "hold"));
    assert.throws(() => barrier.isHeld(), /not a plain file/);
  }),
);
