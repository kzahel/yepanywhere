import assert from "node:assert/strict";
import test from "node:test";
import { duringUpdates } from "./layer2-browser-typing.mjs";

const pause = () => new Promise((resolve) => setTimeout(resolve, 5));

test("updates go on until the typing ends", async () => {
  const updates = [];
  await duringUpdates(
    async (n) => {
      updates.push(n);
      await pause();
    },
    async () => {
      while (updates.length < 3) await pause();
    },
  );
  assert.deepEqual(updates, [0, 1, 2]);
});

test("a failed update waits for the typing instead of ending the process", async () => {
  const unhandled = [];
  const onUnhandled = (error) => unhandled.push(error);
  process.on("unhandledRejection", onUnhandled);
  try {
    let typed = false;
    const refuse = async () => {
      throw new Error("the append failed");
    };
    const type = async () => {
      // Long enough for a rejection nobody handles to be reported.
      for (let turn = 0; turn < 5; turn += 1) await pause();
      typed = true;
    };
    await assert.rejects(duringUpdates(refuse, type), /^Error: the append/);
    assert.equal(typed, true);
    await assert.rejects(
      duringUpdates(refuse, async () => {
        await type();
        throw new Error("the page closed");
      }),
      /the append failed; the page closed/,
    );
    assert.deepEqual(unhandled, []);
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});
