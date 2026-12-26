import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import {
  portableAnswer,
  settleAnswers,
} from "./runtime-provider-sqlite-parity.mjs";
import { openWritable, startWriterProcess } from "./runtime-sqlite-writer.mjs";
import { runOwned } from "./runtime-cleanup.mjs";
import {
  checkLocking,
  createChangeLog,
} from "./runtime-windows-watch-locking.mjs";

const inTemporaryDirectory = async (operation) => {
  const root = await mkdtemp(path.join(tmpdir(), "runtime-checks-"));
  try {
    await operation(root);
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  }
};

test("answers compare by content, not by what one open decided", () => {
  assert.deepEqual(
    portableAnswer({
      openId: 4,
      dataVersion: 2,
      rows: [{ body: new Uint8Array([0, 255]), b: undefined, a: null }],
    }),
    { rows: [{ a: null, body: { blob: "00ff" } }] },
  );
});

test("the second runtime must repeat the first one's answers", () =>
  inTemporaryDirectory((root) => {
    const file = path.join(root, "answers.json");
    assert.equal(settleAnswers(file, "Node", { a: 1 }), null);
    assert.equal(settleAnswers(file, "Bun", { a: 1 }), "Node");
    assert.throws(
      () => settleAnswers(file, "Bun", { a: 2 }),
      /Bun answers differ from Node/,
    );
  }));

test("the outside writer holds a transaction until it is told to end it", () =>
  inTemporaryDirectory(async (root) => {
    const file = path.join(root, "store.db");
    const reader = openWritable(file);
    reader.exec("CREATE TABLE items(id INTEGER)");
    const writer = startWriterProcess(file);
    try {
      await writer.run("BEGIN EXCLUSIVE; INSERT INTO items VALUES (1)");
      assert.throws(() => reader.prepare("SELECT * FROM items").all(), /lock/);
      await writer.run("COMMIT");
      assert.equal(reader.prepare("SELECT * FROM items").all().length, 1);
      await assert.rejects(writer.run("NOT SQL"), /The writer failed/);
    } finally {
      await writer.close();
      reader.close();
    }
  }));

test("a change is found whether it came before or after the wait", async () => {
  const log = createChangeLog(200);
  log.accept({ path: "a" });
  assert.deepEqual(await log.next("a", (c) => c.path === "a"), { path: "a" });
  const later = log.next("b", (change) => change.path === "b");
  log.accept({ path: "b" });
  assert.deepEqual(await later, { path: "b" });
  await assert.rejects(
    createChangeLog(10).next("c", () => false),
    /c was not reported in 10 ms/,
  );
});

test("a writer that stops answering is killed, not waited for", () =>
  inTemporaryDirectory(async (root) => {
    const writer = startWriterProcess(path.join(root, "store.db"), {
      command: ["-e", "setInterval(() => {}, 1_000)"],
      limitMs: 200,
    });
    await assert.rejects(writer.run("SELECT 1"), /The writer did not finish/);
    if (writer.child.exitCode === null && writer.child.signalCode === null)
      await once(writer.child, "exit");
    assert.notEqual(writer.child.signalCode, null);
  }));

test("whatever a check opened is closed, newest first, however it ends", async () => {
  const outcomes = {
    "it failed": async () => {
      throw new Error("it failed");
    },
    "did not finish within 50 ms": () => new Promise(() => {}),
  };
  for (const [reason, end] of Object.entries(outcomes)) {
    const closed = [];
    await assert.rejects(
      runOwned(50, (own) => {
        own("the root", async () => closed.push("root"));
        own("a broken one", async () => {
          closed.push("broken");
          throw new Error("would not close");
        });
        own("the host", async () => closed.push("host"));
        return end();
      }),
      (error) =>
        error.message.includes(reason) &&
        error.message.includes("would not close"),
    );
    assert.deepEqual(closed, ["host", "broken", "root"]);
  }
  assert.equal(await runOwned(50, async () => "answer"), "answer");
});

test("a check that passed still fails when something would not close", async () => {
  const closed = [];
  await assert.rejects(
    runOwned(5_000, async (own) => {
      own("the root", async () => closed.push("root"));
      own("a broken one", () => {
        throw new Error("would not close");
      });
      return "answer";
    }),
    /^Error: would not close$/,
  );
  assert.deepEqual(closed, ["root"]);
});

test("what an overdue check opens after its deadline is closed at once", async () => {
  // When the check goes on: while the rest is closed, once that is done, and
  // after nobody waits for it any more.
  for (const resumes of ["closing", "closed", "settled"]) {
    const closed = [];
    const resume = Promise.withResolvers();
    const registered = Promise.withResolvers();
    const run = runOwned(50, async (own) => {
      own("the root", async () => {
        closed.push("root");
        if (resumes === "settled") return;
        if (resumes === "closed") setImmediate(resume.resolve);
        else {
          resume.resolve();
          await registered.promise;
        }
      });
      await resume.promise;
      own("a late host", async () => closed.push("late host"));
      if (resumes !== "settled")
        own("a late broken one", async () => {
          throw new Error("late would not close");
        });
      registered.resolve();
    });
    await assert.rejects(
      run,
      resumes === "settled"
        ? /did not finish within 50 ms$/
        : /did not finish within 50 ms; late would not close$/,
      resumes,
    );
    resume.resolve();
    await registered.promise;
    assert.deepEqual(closed, ["root", "late host"], resumes);
  }
});

test("a failed locking assertion still closes its host and writers", () =>
  inTemporaryDirectory(async (root) => {
    let closed = 0;
    class MiscountingHost {
      async run() {
        return { results: [{ total: 99 }] };
      }
      async close() {
        closed += 1;
      }
    }
    const owned = [];
    await assert.rejects(
      runOwned(10_000, (own) =>
        checkLocking(
          { ProviderSqliteWorkerHost: MiscountingHost },
          root,
          (label, close) => {
            owned.push(label);
            own(label, close);
          },
        ),
      ),
      /99/,
    );
    assert.equal(closed, 1);
    assert.deepEqual(owned, [
      "the worker host",
      "an outside writer",
      "an outside writer",
    ]);
  }));
