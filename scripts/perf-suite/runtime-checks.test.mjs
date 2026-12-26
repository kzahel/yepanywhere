import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import {
  portableAnswer,
  settleAnswers,
} from "./runtime-provider-sqlite-parity.mjs";
import { openWritable, startWriterProcess } from "./runtime-sqlite-writer.mjs";
import { createChangeLog } from "./runtime-windows-watch-locking.mjs";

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
